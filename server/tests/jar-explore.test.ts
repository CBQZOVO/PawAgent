// jar_explore 外部插件验收与回归测试。
//
// 验证 ~/.paw/plugins/paw-plugin-jar-explore/ 插件可正常加载、暴露 jar_explore 工具、
// 执行全部动作并正确释放缓存句柄；插件未安装时整组跳过，不阻塞 CI。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getWorkspaceRoot, resolveToolPath } from '../src/workspace.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const PLUGIN_ENTRY = path.join(os.homedir(), '.paw', 'plugins', 'paw-plugin-jar-explore', 'index.mjs');
const SAMPLE_JAR = path.join(REPO_ROOT, 'server', 'vendor', 'cfr-0.152.jar');

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try {
    await fn();
    pass++;
    console.log('✓', label);
  } catch (e) {
    console.error('✗', label, '\n  ', (e as Error).message);
    process.exitCode = 1;
  }
};

if (!existsSync(PLUGIN_ENTRY) || !existsSync(SAMPLE_JAR)) {
  console.log(`- 跳过 jar_explore 测试：缺少外部插件或样例 jar（${PLUGIN_ENTRY}）`);
} else {
  const mod = (await import(pathToFileURL(PLUGIN_ENTRY).href)) as {
    default: (host: Record<string, unknown>) => {
      name: string;
      tools: Array<{
        schema: { name: string; parameters: { required: string[] } };
        meta?: { readOnly?: boolean; prunable?: boolean };
        available?: (ctx: unknown) => boolean;
        execute: (args: Record<string, unknown>, id: string, ctx: Record<string, unknown>) => Promise<string>;
      }>;
      hooks?: { onDispose?: () => Promise<void> };
    };
  };

  const plugin = mod.default({
    dataDir: os.tmpdir(),
    pluginDir: path.dirname(PLUGIN_ENTRY),
    config: {},
    resolveToolPath,
    getWorkspaceRoot,
  });
  const tool = plugin.tools[0]!;
  const exec = (args: Record<string, unknown>) => tool.execute(args, 'test-call', {});

  await test('插件注册：jar_explore 只读且可裁剪', () => {
    assert.equal(plugin.name, 'jar-explore');
    assert.equal(tool.schema.name, 'jar_explore');
    assert.equal(tool.meta?.readOnly, true);
    assert.equal(tool.meta?.prunable, true);
    assert.deepEqual(tool.schema.parameters.required, ['action', 'paths']);
    assert.equal(tool.available?.({}), true);
  });

  await test('happy path：outline 返回容器摘要与包层级', async () => {
    const out = await exec({ action: 'outline', paths: [SAMPLE_JAR], limit: 5 });
    assert.match(out, /outline：/);
    assert.match(out, /org\.benf\.cfr\.reader/);
  });

  await test('happy path：find 命中 canonical id，且可回填给 class / bytecode', async () => {
    const found = await exec({
      action: 'find',
      paths: [SAMPLE_JAR],
      query: 'CfrDriver',
      kind: 'class',
      limit: 5,
    });
    const idMatch = /jar:\/\/[^\s]+CfrDriver\b/.exec(found);
    assert.ok(idMatch, `find 应返回 canonical id，实际：${found.slice(0, 200)}`);

    const classOut = await exec({
      action: 'class',
      paths: [SAMPLE_JAR],
      target: idMatch![0],
      limit: 5,
    });
    assert.match(classOut, /analyse|字段|方法/);

    // 接口没有字节码：应明确提示，而不是渲染出 0--1 这种错误区间
    const ifaceBytecode = await exec({
      action: 'bytecode',
      paths: [SAMPLE_JAR],
      target: idMatch![0],
      limit: 1,
    });
    assert.match(ifaceBytecode, /共 0 个方法（该类没有带字节码的方法/);
    assert.match(ifaceBytecode, /当前页无结果/);

    // 有实现的方法：正常反汇编
    const bytecode = await exec({
      action: 'bytecode',
      paths: [SAMPLE_JAR],
      target: 'org.benf.cfr.reader.CfrDriverImpl',
      limit: 1,
    });
    assert.match(bytecode, /method /);
  });

  await test('method：返回带 fidelity 标注的反编译结果或字节码降级', async () => {
    const out = await exec({
      action: 'method',
      paths: [SAMPLE_JAR],
      target: 'org.benf.cfr.reader.Main#main',
      limit: 1,
    });
    assert.match(out, /fidelity=(structured|goto-fallback|bytecode-fallback|source)/);
  });

  await test('strings / annotations / refs / hierarchy 均可返回结果', async () => {
    const strings = await exec({ action: 'strings', paths: [SAMPLE_JAR], query: 'http', limit: 3 });
    assert.match(strings, /strings「http」/);

    const annotations = await exec({
      action: 'annotations',
      paths: [SAMPLE_JAR],
      annotation: 'Deprecated',
      limit: 3,
    });
    assert.match(annotations, /annotations @Deprecated/);

    const refs = await exec({
      action: 'refs',
      paths: [SAMPLE_JAR],
      target: 'org.benf.cfr.reader.api.CfrDriver',
      direction: 'in',
      limit: 3,
    });
    assert.match(refs, /refs（in）/);

    const hierarchy = await exec({
      action: 'hierarchy',
      paths: [SAMPLE_JAR],
      target: 'org.benf.cfr.reader.api.CfrDriver',
      limit: 5,
    });
    assert.match(hierarchy, /hierarchy/);
  });

  await test('resource：列出非 class 条目', async () => {
    const out = await exec({ action: 'resource', paths: [SAMPLE_JAR], limit: 5 });
    assert.match(out, /resource：/);
  });

  await test('参数校验：未知 action / 缺 paths / 路径不存在都要报错', async () => {
    await assert.rejects(() => exec({ action: 'nope', paths: [SAMPLE_JAR] }), /未知 action/);
    await assert.rejects(() => exec({ action: 'outline' }), /缺少 paths/);
    await assert.rejects(
      () => exec({ action: 'outline', paths: ['/definitely/not/here.jar'] }),
      /路径不存在/,
    );
  });

  await test('回归：同一组 paths 复用工作区缓存，onDispose 正常释放', async () => {
    await plugin.hooks?.onDispose?.();
    const first = await exec({ action: 'outline', paths: [SAMPLE_JAR], limit: 1 });
    const second = await exec({ action: 'outline', paths: [SAMPLE_JAR], limit: 1 });
    assert.equal(first.split('\n')[0], second.split('\n')[0]);
    await plugin.hooks?.onDispose?.();
  });

  console.log(`\njar_explore: ${pass}/${total} 通过`);
}

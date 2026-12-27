import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PluginRegistry } from '@paw/kernel';
import {
  loadExternalPluginsFromDir,
  updatePluginConfigEntry,
  getPluginInventory,
  type ServerToolExecCtx,
} from '../src/plugins/index.js';
import { dockerPlugin } from '../src/plugins/docker.js';
import { k8sPlugin } from '../src/plugins/k8s.js';

const root = await mkdtemp(path.join(tmpdir(), 'paw-ext-plugins-'));
try {
  // 1. 工厂函数插件（带 package.json main 与 host.config 注入）
  const p1 = path.join(root, 'demo-alpha');
  await mkdir(p1);
  await writeFile(path.join(p1, 'package.json'), JSON.stringify({ name: 'demo-alpha', version: '1.2.3', main: 'entry.mjs' }));
  await writeFile(path.join(p1, 'entry.mjs'), `
    export default (host) => ({
      name: 'demo-alpha',
      pages: [
        { id: 'home', label: '测试页', icon: 'briefcase', order: 0, entry: 'ui/index.html' },
        { id: 'escape', label: '越界页', entry: '../../etc/passwd' },
      ],
      widgets: [
        { id: 'card', title: '数据卡', entry: 'ui/card.html?script=./dist/w.js', defaultHeight: 300, sameOrigin: true },
        { id: 'escape', entry: '../../etc/passwd' },
        { id: 'remote', entry: 'https://example.com/w.html', sameOrigin: true },
      ],
      routes(router) {
        router.get('/hello', async (c) => {
          const pingRes = await host.tools.execute('alpha_ping', {});
          return c.json({
            ok: true,
            token: host.config.token || '',
            ping: pingRes.content,
            hasMcp: typeof host.mcp.callTool === 'function',
            hasConnCall: typeof host.connections.call === 'function',
            hasMemory: typeof host.memory.list === 'function',
            hasWorklog: typeof host.worklog.list === 'function',
            hasSessions: typeof host.sessions.list === 'function',
            hasTasks: typeof host.tasks.list === 'function',
            hasSkills: typeof host.skills.list === 'function',
            hasNotify: typeof host.notify === 'function',
          });
        });
      },
      tools: [{
        schema: { name: 'alpha_ping', description: 'ping', parameters: { type: 'object', properties: {} } },
        meta: { readOnly: true },
        execute: () => 'pong:' + String(host.config.token || ''),
      }],
    });
  `);

  // 2. 被 plugins.json 禁用的插件
  const p2 = path.join(root, 'demo-disabled');
  await mkdir(p2);
  await writeFile(path.join(p2, 'index.mjs'), `export default { name: 'demo-disabled', tools: [] };`);

  // 3. 损坏插件（抛异常，不能拖垮其他插件）
  const p3 = path.join(root, 'demo-broken');
  await mkdir(p3);
  await writeFile(path.join(p3, 'index.mjs'), `throw new Error('boom during load');`);

  await writeFile(path.join(root, 'plugins.json'), JSON.stringify({
    'demo-alpha': { enabled: true, config: { token: 'secret-42' } },
    'demo-disabled': { enabled: false },
  }));

  const reg = new PluginRegistry<ServerToolExecCtx>();
  const report = await loadExternalPluginsFromDir(reg, root);

  assert.equal(report.loaded.length, 1);
  assert.equal(report.loaded[0].name, 'demo-alpha');
  assert.equal(report.loaded[0].version, '1.2.3');
  assert.deepEqual(report.loaded[0].tools, ['alpha_ping']);
  assert.equal(report.loaded[0].pages.length, 1, '越界页面入口应被过滤');
  assert.equal(report.loaded[0].pages[0].url, '/api/plugins/demo-alpha/ui/ui/index.html');
  assert.equal(report.loaded[0].pages[0].order, 0);
  const widgets = report.loaded[0].widgets;
  assert.equal(widgets.length, 2, '越界部件入口应被过滤');
  assert.equal(widgets[0].key, 'demo-alpha:card');
  assert.equal(widgets[0].url, '/api/plugins/demo-alpha/ui/ui/card.html?script=./dist/w.js', 'entry 的 query 要原样保留');
  assert.equal(widgets[0].defaultHeight, 300);
  assert.equal(widgets[0].sameOrigin, true);
  assert.equal(widgets[1].url, 'https://example.com/w.html');
  assert.equal(widgets[1].sameOrigin, false, '远程部件强制受限沙箱');
  const subRouter = report.routers?.get('demo-alpha');
  assert.ok(subRouter, '应注册插件专属路由');
  const routeRes = await subRouter!.fetch(new Request('http://localhost/hello'));
  assert.deepEqual(await routeRes.json(), {
    ok: true,
    token: 'secret-42',
    ping: 'pong:secret-42',
    hasMcp: true,
    hasConnCall: true,
    hasMemory: true,
    hasWorklog: true,
    hasSessions: true,
    hasTasks: true,
    hasSkills: true,
    hasNotify: true,
  });
  assert.deepEqual(report.skipped, ['demo-disabled']);
  assert.equal(report.disabled.length, 1);
  assert.equal(report.disabled[0].dir, 'demo-disabled');
  assert.equal(report.failed.length, 1);
  assert.match(report.failed[0].error, /boom during load/);

  assert.equal(reg.isReadOnly('alpha_ping'), true);
  // 回归：未显式声明 deferTools 的外部扩展插件默认按需延迟加载，避免撑爆每轮常驻工具 Schema
  assert.ok(reg.getDeferredToolNames().includes('alpha_ping'), '外部插件未显式设置 deferTools: false 时应默认延迟加载');
  const res = await reg.execute('alpha_ping', {}, 'call-1', { depth: 0, emit: () => {} });
  assert.equal(res?.content, 'pong:secret-42');
  assert.equal(res?.isError, false);

  // 4. 更新配置并重新加载（禁用 alpha，启用 disabled，并修改 config）
  await updatePluginConfigEntry('demo-alpha', { enabled: false }, root);
  await updatePluginConfigEntry('demo-disabled', { enabled: true, config: { mode: 'on' } }, root);
  reg.unregister('demo-alpha');
  const report2 = await loadExternalPluginsFromDir(reg, root, undefined, { bustCache: true });
  assert.deepEqual(report2.loaded.map((p) => p.name), ['demo-disabled']);
  assert.deepEqual(report2.disabled.map((p) => p.dir), ['demo-alpha']);
  assert.equal(reg.hasTool('alpha_ping'), false);

  // 5. 内置 Docker/K8s 插件：别名背后的命令面、静态校验与写操作授权
  const devopsCtx = { depth: 0, emit: () => {}, workspace: root } as ServerToolExecCtx;
  const dockerNames = (dockerPlugin.tools || []).map((t) => t.schema.name);
  const k8sNames = (k8sPlugin.tools || []).map((t) => t.schema.name);
  for (const name of ['docker_container_query', 'docker_container_manage', 'docker_image_query',
    'docker_image_manage', 'docker_network_manage', 'docker_volume_manage', 'docker_system_prune',
    'docker_compose_query', 'docker_compose_manage', 'docker_validate']) {
    assert.ok(dockerNames.includes(name), `缺少 ${name}`);
  }
  for (const name of ['k8s_get', 'k8s_describe', 'k8s_logs', 'k8s_events', 'k8s_config_query',
    'k8s_rollout_query', 'k8s_validate', 'k8s_apply', 'k8s_delete', 'k8s_patch', 'k8s_exec',
    'k8s_port_forward', 'k8s_cp', 'k8s_context', 'k8s_scale', 'k8s_rollout', 'k8s_set_env']) {
    assert.ok(k8sNames.includes(name), `缺少 ${name}`);
  }
  const readOnly = (dockerPlugin.tools || []).filter((t) => t.meta?.readOnly).map((t) => t.schema.name);
  assert.ok(readOnly.includes('docker_container_query'));
  assert.ok(!readOnly.includes('docker_compose_manage'));
  const builtinNames = getPluginInventory().builtin.map((p) => p.name);
  assert.ok(builtinNames.includes('docker') && builtinNames.includes('k8s'));

  await writeFile(path.join(root, 'Dockerfile'), 'RUN echo bad\n');
  await writeFile(path.join(root, 'bad.yaml'), 'metadata:\n  name: demo\n');
  const dv = dockerPlugin.tools?.find((t) => t.schema.name === 'docker_validate');
  const kv = k8sPlugin.tools?.find((t) => t.schema.name === 'k8s_validate');
  assert.ok(dv && kv);
  assert.match(await dv.execute({ file: 'Dockerfile' }, 'dv1', devopsCtx) as string, /第一条非 ARG 有效指令必须是 FROM/);
  assert.match(await kv.execute({ file: 'bad.yaml' }, 'kv1', devopsCtx) as string, /缺少 apiVersion/);
  // 合法边界：FROM 前允许 ARG；Secret 可以用 stringData 代替 data/spec
  await writeFile(path.join(root, 'Dockerfile'), 'ARG VERSION=latest\nFROM alpine:$VERSION\n');
  await writeFile(path.join(root, 'secret.yaml'), 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: demo\nstringData:\n  key: value\n');
  assert.match(await dv.execute({ file: 'Dockerfile' }, 'dv2', devopsCtx) as string, /校验通过/);
  assert.match(await kv.execute({ file: 'secret.yaml' }, 'kv2', devopsCtx) as string, /校验通过/);
  // command 必须真正被消费，不能把 args 当命令执行；但 docker run 允许省略 command（使用镜像默认 CMD）
  const containerManage = dockerPlugin.tools?.find((t) => t.schema.name === 'docker_container_manage');
  assert.ok(containerManage);
  await assert.rejects(() => containerManage.execute({ action: 'exec', target: 'web', args: ['-la'] }, 'dm1', devopsCtx), /缺少 命令/);
  const runErr = await containerManage
    .execute({ action: 'run', image: 'nonexistent-paw-image:0', target: 'paw-test-c', detach: true }, 'dm2', devopsCtx)
    .then(() => '')
    .catch((e: Error) => e.message);
  assert.ok(!/缺少 命令/.test(runErr), `回归：docker_container_manage run 不应因省略 command 报缺少命令，实际：${runErr}`);

  // 回归：git_log 传入单个文件路径时应自动拆成父目录 + 目标文件，不再报 spawn ENOTDIR
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execAsync = promisify(execFile);
  const gitRepo = path.join(root, 'git-file-log');
  await mkdir(gitRepo, { recursive: true });
  await execAsync('git', ['init', '-q', gitRepo]);
  await execAsync('git', ['-C', gitRepo, 'config', 'user.email', 'test@paw.local']);
  await execAsync('git', ['-C', gitRepo, 'config', 'user.name', 'paw-test']);
  const demoFile = path.join(gitRepo, 'Service.java');
  await writeFile(demoFile, 'class Service {}\n');
  await execAsync('git', ['-C', gitRepo, 'add', '.']);
  await execAsync('git', ['-C', gitRepo, 'commit', '-m', 'init service']);
  const { executeGitTool } = await import('../src/tools/git.js');
  const logOut = await executeGitTool('git_log', { path: demoFile, count: 5 }, gitRepo);
  assert.match(logOut, /init service/);

  // 回归：load_skill 返回必须包含技能绝对目录 base_dir，避免模型猜错 ~/.paw/skills 触发 ENOENT
  const skillDir = path.join(root, '.paw', 'skills', 'demo-skill');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: Demo Skill\ndescription: demo\n---\n详见 references/guide.md');
  const { executeSkillTool } = await import('../src/tools/skills.js');
  const skillOut = await executeSkillTool('load_skill', { name: 'demo-skill' }, root);
  assert.match(skillOut, new RegExp(`base_dir="${skillDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.match(skillOut, /技能目录：/);

  const { evaluateToolPermissionVerdict } = await import('../src/agent/permission.js');
  for (const name of ['docker_compose_manage', 'docker_system_prune', 'k8s_apply', 'k8s_delete']) {
    const verdict = evaluateToolPermissionVerdict(name, {}, { mode: 'default', allow: [], deny: [] });
    assert.equal(verdict.effect, 'ask', `${name} 在默认模式也必须走授权卡片`);
  }

  console.log('✓ 外部插件动态加载、启停配置、热重载与容错隔离测试通过');
  console.log('✓ Docker/K8s 内置插件命令覆盖、静态校验与写操作授权测试通过');
} finally {
  await rm(root, { recursive: true, force: true });
}

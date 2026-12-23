// 逻辑审查（logic review）契约测试：
// 1) code-review 子代理按 MR / 本地两种模式定 diff 基准，沿调用链做语义推理，按四维度分级；
// 2) 门禁模式只产出 logic-review.json，字段由内置 JSON Schema 约束，且审查代理全程只读。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadSubagentsFromDirs, runSubagent, validateSchema } from '@paw/kernel';
import {
  LOGIC_REVIEW_DIMENSIONS,
  LOGIC_REVIEW_SCHEMA,
  LOGIC_REVIEW_SEVERITIES,
  resolveOutputSchemaPreset,
  resolveSubagentOutputSchema,
} from '../src/agent/logic-review.js';
import { executeTool } from '../src/tools/index.js';

const loadBuiltinAgents = () => loadSubagentsFromDirs([fileURLToPath(new URL('../agents/', import.meta.url))]);

let pass = 0;
const atest = async (label: string, fn: () => Promise<void> | void) => {
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await atest('happy：内置 code-review 认两种 diff 基准、走调用链推理、按四维度分级', async () => {
  const reviewer = (await loadBuiltinAgents()).find((d) => d.name === 'code-review');
  assert.ok(reviewer, '应有内置 code-review');

  // 两种输入模式：MR 以 base_commit 为基准，本地模式对基线分支
  assert.match(reviewer.prompt, /MR 模式/);
  assert.match(reviewer.prompt, /base_commit/);
  assert.match(reviewer.prompt, /本地模式/);
  assert.match(reviewer.prompt, /test` → `master` → `main`/);
  // 基准缺失时必须认「证据不足」，不能拿工作区 diff 顶包
  assert.match(reviewer.prompt, /证据不足：缺少 base_commit/);

  // 沿调用链逐函数分析语义影响
  assert.match(reviewer.prompt, /语义影响链/);
  assert.match(reviewer.prompt, /analyze_code_impact/);
  assert.ok(reviewer.tools.includes('analyze_code_impact'), '调用链分析工具应在白名单里');

  // 四维度（安全 / 逻辑 / 基础设施 / 规范）
  for (const d of LOGIC_REVIEW_DIMENSIONS) {
    assert.ok(reviewer.prompt.includes(`### ${d}`), `审查维度缺失：${d}`);
  }
  // 分级口径与门禁枚举一致
  for (const s of LOGIC_REVIEW_SEVERITIES) {
    assert.ok(reviewer.prompt.includes(s), `严重度口径缺失：${s}`);
  }
  assert.match(reviewer.prompt, /P0 阻断/);
  // 门禁模式：只出结构化结果，不追问不改码
  assert.match(reviewer.prompt, /mode=gate/);
  assert.match(reviewer.prompt, /logic-review\.json/);
  assert.match(reviewer.prompt, /不追问/);

  // 规则库优先：能载技能、也能读仓库规范
  assert.ok(reviewer.tools.includes('load_skill'));
  assert.match(reviewer.prompt, /AGENTS\.md/);
});

await atest('happy：logic-review 预设 schema 能校验门禁产物，非法维度/严重度被拒', async () => {
  const schema = resolveOutputSchemaPreset('logic-review');
  assert.ok(schema, '预设应解析出 schema');
  assert.deepEqual(schema, LOGIC_REVIEW_SCHEMA);

  const ok = {
    mode: 'mr',
    base: 'abc123',
    head: 'def456',
    verdict: '不通过',
    summary: '有一处越权读取',
    findings: [{
      severity: 'P0',
      dimension: '安全',
      title: '按 id 读记录未校验归属',
      location: 'server/api/user.ts:42',
      trigger: '任意租户 id',
      impact: '跨租户读取用户资料',
      fix: '查询条件带上当前主体 tenantId',
    }],
    uncovered: [],
  };
  assert.deepEqual(validateSchema(ok, schema), []);

  // 严重度 / 维度必须落在枚举内
  const badSeverity = structuredClone(ok);
  badSeverity.findings[0].severity = 'P9';
  assert.ok(validateSchema(badSeverity, schema).length > 0, '越界的 severity 应被拒');

  const badDimension = structuredClone(ok);
  badDimension.findings[0].dimension = '性能';
  assert.ok(validateSchema(badDimension, schema).length > 0, '未知 dimension 应被拒');

  // 必填字段缺失应被拒
  const { location: _location, ...findingWithoutLocation } = ok.findings[0];
  const missing = { ...ok, findings: [findingWithoutLocation] };
  assert.ok(validateSchema(missing, schema).length > 0, '缺 location 应被拒');

  // 未知预设不静默兜底
  assert.equal(resolveOutputSchemaPreset('nope'), undefined);
  assert.equal(resolveOutputSchemaPreset(undefined), undefined);
});

await atest('happy：派单参数归一化——预设能套上 Schema，显式 Schema 优先', async () => {
  // 只给预设：套用内置 Schema
  assert.deepEqual(resolveSubagentOutputSchema({ output_schema_preset: 'logic-review' }), LOGIC_REVIEW_SCHEMA);
  // 两个都给：以显式 Schema 为准，不静默覆盖调用方的意图
  const custom = { type: 'object', properties: { ok: { type: 'boolean' } } };
  assert.deepEqual(
    resolveSubagentOutputSchema({ output_schema: custom, output_schema_preset: 'logic-review' }),
    custom,
  );
  // 都没给：不塞空 Schema
  assert.equal(resolveSubagentOutputSchema({}), undefined);
  // 预设名写错：不塞 Schema，由子代理按普通文本产出
  assert.equal(resolveSubagentOutputSchema({ output_schema_preset: 'logic_review' }), undefined);
});

await atest('happy：门禁派单让 code-review 提交 logic-review JSON，结论里能读到结构化结果', async () => {
  const schema = resolveOutputSchemaPreset('logic-review')!;
  const payload = {
    mode: 'local',
    base: 'main',
    head: 'HEAD',
    verdict: '证据不足',
    summary: '缺少 base_commit，无法确认 MR 范围',
    findings: [],
    uncovered: ['未能确认 MR base_commit'],
  };
  let systemSeen = '';
  const result = await runSubagent({
    subagent_name: 'code-review',
    prompt: 'mode=gate 审查当前分支相对 main 的改动，只产出 logic-review.json',
    output_schema: schema,
  }, 'gate-test', {
    loadDefs: loadBuiltinAgents,
    createStreamChat: () => ({
      model: 'demo',
      streamChat: async function* ({ messages }) {
        systemSeen = String(messages.find((m) => m.role === 'system')?.content);
        yield {
          toolCalls: [{
            index: 0,
            id: 'so1',
            name: 'structured_output',
            arguments: JSON.stringify({ data: payload }),
          }],
          finishReason: 'tool_calls',
        };
      },
    }),
    tools: {
      getSchemas: () => [],
      execute: async () => ({ tool_call_id: 'so1', content: 'ok' }),
    },
  });
  assert.equal(result.isError, false, result.content);
  // 系统提示带上 schema 与门禁约束
  assert.match(systemSeen, /structured_output/);
  assert.match(systemSeen, /logic-review/);
  assert.match(systemSeen, /mode=gate/);
  // 回给主代理的是结构化 JSON
  assert.ok(result.content.includes('"mode": "local"'), result.content);
  assert.ok(result.content.includes('证据不足'), result.content);
});

await atest('回归：门禁模式的审查代理仍是只读，写工具与 shell 被白名单拒绝', async () => {
  const reviewer = (await loadBuiltinAgents()).find((d) => d.name === 'code-review');
  assert.ok(reviewer);
  for (const t of ['write_file', 'edit_file', 'delete_file', 'run_command', 'subagent']) {
    assert.ok(!reviewer.tools.includes(t), `审查代理不应有 ${t}`);
  }
  const w = await executeTool('write_file', { path: '/tmp/logic-review-should-not-write.txt', content: 'x' }, 'w1', {
    allowedTools: reviewer.tools,
  });
  assert.equal(w.isError, true);
  assert.match(w.content, /白名单/);
  const sh = await executeTool('run_command', { cmd: 'echo hi' }, 's1', { allowedTools: reviewer.tools });
  assert.equal(sh.isError, true);
  assert.match(sh.content, /白名单/);
});

console.log(`\n逻辑审查契约：${pass} 条通过`);

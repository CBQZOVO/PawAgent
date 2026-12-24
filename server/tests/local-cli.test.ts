import assert from 'node:assert/strict';
import {
  buildCliArgs,
  detectLocalAgentClis,
  expandCliModelsForPicker,
  formatMessagesForLocalCli,
  getCachedLocalAgentClis,
  isLocalCliModel,
  parseAgyModelsOutput,
  parseClaudeSettingsModels,
  parseCliStreamLine,
  parseCodeBuddyHelpModels,
  parseCodexModelsFromConfig,
  parseLocalCliId,
  parseLocalCliTarget,
} from '../src/gateway/local-cli.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}\n`, err);
    process.exitCode = 1;
  }
}

await test('happy：识别并解析四个本地 Agent CLI 模型 ID 及具体子模型', () => {
  assert.equal(isLocalCliModel('cli:claude'), true);
  assert.equal(isLocalCliModel('cli:agy:gemini-4-neon-high'), true);
  assert.equal(isLocalCliModel('gpt-6.3-astra'), false);
  assert.equal(parseLocalCliId('cli:claude'), 'claude');
  assert.equal(parseLocalCliId('cli:codex'), 'codex');
  assert.equal(parseLocalCliId('cli:codebuddy'), 'codebuddy');
  assert.equal(parseLocalCliId('cli:agy'), 'agy');
  assert.equal(parseLocalCliId('cli:qoder'), 'qoder');
  assert.equal(parseLocalCliId('cli:unknown'), null);
  assert.deepEqual(parseLocalCliTarget('cli:agy:gemini-4-neon-high'), { id: 'agy', model: 'gemini-4-neon-high' });
  assert.deepEqual(parseLocalCliTarget('cli:claude'), { id: 'claude' });
});

await test('happy：解析 agy / codebuddy / claude / codex 的真实可用模型列表及内置思考档位', () => {
  assert.deepEqual(
    parseAgyModelsOutput(
      'Fetching available models...\ngemini-4-neon-low\tGemini Neon (Low)\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n',
    ),
    [
      {
        id: 'gemini-4-neon',
        label: 'Gemini Neon',
        efforts: ['low', 'high'],
        defaultEffort: 'high',
        effortModelIds: { low: 'gemini-4-neon-low', high: 'gemini-4-neon-high' },
      },
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        efforts: ['medium'],
        defaultEffort: 'medium',
        effortModelIds: { medium: 'claude-opus-5-5-medium' },
      },
    ],
  );
  assert.deepEqual(
    parseCodeBuddyHelpModels(
      '  --model <model>  Currently supported: (default-model, deepseek-v4.1-flash, glm-5.3-flash)\n  --effort <level>  Reasoning effort level (minimal, low, medium, high, xhigh, max)',
    ),
    [
      { id: 'default-model', label: 'default-model', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
      { id: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
      { id: 'glm-5.3-flash', label: 'glm-5.3-flash', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
    ],
  );
  const claudeModels = parseClaudeSettingsModels({
    env: { ANTHROPIC_MODEL: 'claude-opus-5-5', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5' },
    model: 'haiku',
  });
  assert.deepEqual(claudeModels.map((m) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5', 'haiku']);
  assert.deepEqual(claudeModels[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);

  assert.deepEqual(
    parseCodexModelsFromConfig(
      'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n',
      { models: [{ slug: 'gemini-4-argon', display_name: 'Gemini 4 Argon', supported_reasoning_levels: [{ effort: 'none' }, { effort: 'high' }], default_reasoning_level: 'high' }] },
    ),
    [
      { id: 'gpt-6.3-astra', label: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['none', 'high'], defaultEffort: 'high' },
    ],
  );
});

await test('happy：expandCliModelsForPicker 按 CLI 分组展开真实模型', () => {
  const expanded = expandCliModelsForPicker([{
    id: 'agy',
    label: 'AntiGravity',
    modelId: 'cli:agy',
    description: 'agy',
    available: true,
    enabled: true,
    autoApprove: true,
    bin: 'agy',
    path: '/usr/local/bin/agy',
    version: '1.5.18',
    models: [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }],
  }]);
  assert.deepEqual(expanded.map((x) => ({ id: x.id, group: x.group, label: x.label })), [
    { id: 'cli:agy:gemini-4-neon-high', group: 'AntiGravity', label: 'Gemini Neon (High)' },
  ]);
});

await test('happy：单轮直传正文，多轮附带简短对话历史', () => {
  assert.equal(formatMessagesForLocalCli([{ role: 'user', content: '你好' }]), '你好');
  const multi = formatMessagesForLocalCli([
    { role: 'system', content: 'sys' },
    { role: 'user', content: '上一轮问题' },
    { role: 'assistant', content: '上一轮回答' },
    { role: 'user', content: '继续' },
  ]);
  assert.match(multi, /<conversation_history>/);
  assert.ok(multi.endsWith('继续'));
});

await test('happy：parseCliStreamLine 解析正文、思维链、工具调用进度与纯文本行', () => {
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'stream_event', event: { delta: { text: '你好' } } })),
    { text: '你好' },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'stream_event', event: { delta: { thinking: '先分析' } } })),
    { reasoning: '先分析' },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: '检查目录' },
          { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'SKILL.md' } },
          { type: 'text', text: '完整回答' },
        ],
      },
    })),
    {
      text: '完整回答',
      reasoning: '检查目录',
      toolEvents: [{ phase: 'start', id: 'tu-1', name: 'Read', summary: 'Read SKILL.md', args: { file_path: 'SKILL.md' } }],
      isSnapshot: true,
    },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: '文件内容', is_error: false }],
      },
    })),
    { toolEvents: [{ phase: 'done', id: 'tu-1', name: '', ok: true, output: '文件内容' }] },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'result', result: '最终结论' })),
    { text: '最终结论', isFinal: true },
  );
  // Codex exec --json 事件
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'ls -la' } })),
    { toolEvents: [{ phase: 'start', id: 'cmd-1', name: 'shell', summary: 'shell ls -la', args: { command: 'ls -la' } }] },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: 'ls -la', exit_code: 0, aggregated_output: 'a.txt' } })),
    { toolEvents: [{ phase: 'done', id: 'cmd-1', name: 'shell', ok: true, output: 'a.txt' }] },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: '正在检查文件' } })),
    { reasoning: '正在检查文件' },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 最终答复' } })),
    { text: 'Codex 最终答复', isSnapshot: true },
  );
  // AntiGravity (`agy --output-format stream-json`) 使用 event 字段
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '好的\n' } })),
    { text: '好的\n' },
  );
  // 回归：agy 真实工具字段在 tool_info.parameters 与 tool_info.error.message（此前读错字段导致卡片全空）
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-123',
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', parameters: { Path: '/tmp/a.ts' } },
      },
    })),
    {
      conversationId: 'conv-123',
      toolEvents: [{
        phase: 'start',
        id: 'agy-step-3',
        name: 'read_file',
        summary: 'read_file /tmp/a.ts',
        args: { Path: '/tmp/a.ts', path: '/tmp/a.ts' },
      }],
    },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-123',
        step_index: 3,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', error: { type: 'TOOL_ERROR', message: 'permission denied' } },
      },
    })),
    {
      conversationId: 'conv-123',
      toolEvents: [{
        phase: 'done',
        id: 'agy-step-3',
        name: 'read_file',
        ok: false,
        output: 'permission denied',
      }],
    },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '最终回复' } })),
    { text: '最终回复', isFinal: true },
  );
  assert.equal(
    parseCliStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } })),
    null,
  );
  assert.deepEqual(parseCliStreamLine('plain stdout line'), { text: 'plain stdout line\n' });
  assert.equal(parseCliStreamLine('   '), null);
});

await test('happy：各 CLI 参数拼装支持 --model / -m 且本机探测返回模型清单', async () => {
  assert.deepEqual(buildCliArgs('claude', 'hi', 'claude-opus-5-5'), ['-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--model', 'claude-opus-5-5', 'hi']);
  assert.deepEqual(buildCliArgs('codex', 'hi', 'gpt-6.3-astra'), ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', 'gpt-6.3-astra', 'hi']);
  assert.deepEqual(buildCliArgs('codebuddy', 'hi', 'deepseek-v4.1-flash'), ['-p', '--output-format', 'stream-json', '--permission-mode', 'bypassPermissions', '--model', 'deepseek-v4.1-flash', 'hi']);
  assert.deepEqual(buildCliArgs('agy', 'hi', 'gemini-4-neon-high'), ['--output-format', 'stream-json', '--dangerously-skip-permissions', '--model', 'gemini-4-neon-high', '-p', 'hi']);
  assert.deepEqual(buildCliArgs('qoder', 'hi', 'qoder-pro'), ['-p', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--model', 'qoder-pro', 'hi']);
  // 关闭 autoApprove 时不注入跳过权限参数
  assert.ok(!buildCliArgs('codebuddy', 'hi', 'deepseek-v4.1-flash', undefined, false).includes('bypassPermissions'));

  const items = await detectLocalAgentClis(true);
  assert.equal(items.length, 5);
  assert.deepEqual(items.map((x) => x.id), ['claude', 'codex', 'codebuddy', 'agy', 'qoder']);
  for (const item of items) {
    if (item.available && item.id !== 'qoder') assert.ok(item.models.length > 0, `${item.label} 应探测到可用模型`);
  }
});

await test('回归：getCachedLocalAgentClis 同步返回缓存，绝不阻塞网关 /api/models', () => {
  const t0 = Date.now();
  const cached = getCachedLocalAgentClis();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 50, `读取缓存必须同步立即返回，实际耗时 ${elapsed}ms`);
  assert.ok(Array.isArray(cached));
});

console.log(`\nlocal-cli tests: ${passed} passed`);

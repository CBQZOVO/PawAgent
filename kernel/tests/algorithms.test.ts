import assert from 'node:assert/strict';
import {
  compactMessages,
  createRepetitionLoopDetector,
  isModelRepetitionLoopError,
  MICROCOMPACT_CLEARED_PLACEHOLDER,
  microcompactMessages,
  runAgent,
  searchToolCatalog,
  selectHeadTailUserMessages,
  splitDeferredTools,
  TOOL_SEARCH_NAME,
  type ChatMessage,
  type StreamChatFn,
  type ToolRuntime,
  type ToolSchema,
} from '../src/index.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}\n `, err);
    process.exitCode = 1;
  }
}

await test('repetition：正常长代码与表格不误报，复读机死循环被压缩比窗口捕获', () => {
  const det = createRepetitionLoopDetector();
  // 正常多样的代码文本（约 6,000 字符）不应触发
  const diverse = Array.from({ length: 120 }, (_, i) => (
    `export function handler_${i}(input_${i}: number): string { return \`val_\${input_${i} * ${i + 3}}_\${Math.sin(${i})}\`; }\n`
  )).join('');
  assert.equal(det.observeDelta('text', 'main', diverse), undefined);

  // 退化成复读机：重复同一短句直到超过 4,000 字符窗口
  const detLoop = createRepetitionLoopDetector();
  const hit = detLoop.observeDelta('text', 'main', '好的我马上处理这个问题。'.repeat(500));
  assert.ok(hit, '复读机文本应被捕获');
  assert.equal(hit.kind, 'compressible_tail');
  assert.equal(hit.stream, 'text');
  assert.ok((hit.compressionRatio ?? 1) < 0.08);
});

await test('repetition：单响应内相同工具调用重复 5 次触发检测', () => {
  const det = createRepetitionLoopDetector();
  for (let i = 0; i < 4; i++) {
    assert.equal(det.observeToolCall('read_file', 'read_file:{"path":"a.ts"}'), undefined);
  }
  const hit = det.observeToolCall('read_file', 'read_file:{"path":"a.ts"}');
  assert.ok(hit);
  assert.equal(hit.kind, 'duplicate_tool_calls');
  assert.equal(hit.toolName, 'read_file');
});

await test('repetition：runAgent 检测到复读机流后自动中断并重试成功', async () => {
  let calls = 0;
  const streamChat: StreamChatFn = async function* ({ signal }) {
    calls++;
    if (calls === 1) {
      // 模拟复读机发疯吐出大量重复文本
      for (let i = 0; i < 20; i++) {
        if (signal?.aborted) return;
        yield { content: '重复输出片段 '.repeat(60) };
      }
      yield { finishReason: 'stop' };
      return;
    }
    yield { content: '恢复正常的回答', finishReason: 'stop' };
  };
  const tools: ToolRuntime = {
    getSchemas: () => [],
    execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok' }),
  };
  const events: string[] = [];
  for await (const ev of runAgent({
    streamChat,
    model: 'test-model',
    tools,
    input: [{ role: 'user', content: '你好' }],
  })) {
    if (ev.type === 'text') events.push(ev.delta);
  }
  assert.equal(calls, 2, '首次复读应中断并自动重试一次');
  assert.ok(events.join('').includes('恢复正常的回答'));
});

await test('repetition：连续两次复读时抛出 ModelRepetitionLoopError 防止死循环', async () => {
  const streamChat: StreamChatFn = async function* ({ signal }) {
    for (let i = 0; i < 20; i++) {
      if (signal?.aborted) return;
      yield { content: '死循环文本 '.repeat(80) };
    }
    yield { finishReason: 'stop' };
  };
  const tools: ToolRuntime = {
    getSchemas: () => [],
    execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok' }),
  };
  await assert.rejects(async () => {
    for await (const _ev of runAgent({
      streamChat,
      model: 'test-model',
      tools,
      input: [{ role: 'user', content: '你好' }],
    })) { /* consume */ }
  }, (err) => isModelRepetitionLoopError(err));
});

await test('microcompact：保留最近 5 组工具结果并清理更早的大结果，且低于最小收益门控不动历史', () => {
  const msgs: ChatMessage[] = [{ role: 'user', content: '查日志' }];
  for (let i = 0; i < 7; i++) {
    msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, name: 'read_file', arguments: '{}' }] });
    msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: `内容_${i}_` + 'x'.repeat(2000) });
  }
  const res = microcompactMessages(msgs, []);
  assert.equal(res.clearedCount, 2, '7 组保留最近 5 组，应清理最早 2 组');
  assert.ok(res.tokensSaved >= 256);
  const toolMsgs = res.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs[0].content, MICROCOMPACT_CLEARED_PLACEHOLDER);
  assert.equal(toolMsgs[1].content, MICROCOMPACT_CLEARED_PLACEHOLDER);
  assert.notEqual(toolMsgs[2].content, MICROCOMPACT_CLEARED_PLACEHOLDER);

  // 最小收益门控：旧工具结果很短时不应白打碎 KV Cache
  const tiny: ChatMessage[] = [{ role: 'user', content: '小查' }];
  for (let i = 0; i < 6; i++) {
    tiny.push({ role: 'assistant', content: '', tool_calls: [{ id: `t${i}`, name: 'read_file', arguments: '{}' }] });
    tiny.push({ role: 'tool', tool_call_id: `t${i}`, content: `ok_${i}` });
  }
  const tinyRes = microcompactMessages(tiny, []);
  assert.equal(tinyRes.clearedCount, 0);
  assert.equal(tinyRes.messages, tiny);
});

await test('compactMessages：自动压缩优先走零成本微压缩，降到阈值下不调 LLM', async () => {
  const msgs: ChatMessage[] = [{ role: 'user', content: '任务' }];
  for (let i = 0; i < 7; i++) {
    msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: `m${i}`, name: 'read_file', arguments: '{}' }] });
    msgs.push({ role: 'tool', tool_call_id: `m${i}`, content: i < 2 ? '大块旧日志'.repeat(900) : '精简结果' });
  }
  let llmCalls = 0;
  const streamChat: StreamChatFn = async function* () {
    llmCalls++;
    yield { content: '摘要', finishReason: 'stop' };
  };
  const res = await compactMessages(streamChat, msgs, [], { windowTokens: 8_000 });
  assert.equal(llmCalls, 0, '微压缩已降到阈值下，不应触发 LLM 摘要');
  assert.equal(res.microcompacted, true);
  assert.equal(res.clearedToolResults, 2);
});

await test('Head-Tail 原话保留：按预算保留最早目标与最新指令并统计省略量', () => {
  const users: ChatMessage[] = [
    { role: 'user', content: '原始总目标：必须保持零外部依赖' },
    { role: 'user', content: '中间讨论1：' + '背景材料'.repeat(120) },
    { role: 'user', content: '中间讨论2：' + '更多细节'.repeat(120) },
    { role: 'user', content: '最新补充：顺便跑完单测' },
  ];
  const sel = selectHeadTailUserMessages(users, 120, 40);
  assert.equal(sel.head.length, 1);
  assert.match(sel.head[0].content, /原始总目标/);
  assert.equal(sel.tail.length, 1);
  assert.match(sel.tail[0].content, /最新补充/);
  assert.equal(sel.omittedCount, 2);
  assert.ok(sel.omittedTokens > 0);
});

await test('tool-search：支持 select、MCP 前缀、+必选词与加权词法排序', () => {
  const catalog = [
    { name: 'harbor__list_projects', description: 'List Harbor container registry projects', deferred: true },
    { name: 'harbor__delete_artifact', description: 'Delete artifact tag in Harbor', deferred: true },
    { name: 'jira__search_issues', description: 'Search Jira issues by JQL', deferred: true },
    { name: 'crm__query_customer', description: '查询客户资料与合同列表', deferred: true },
  ];
  assert.deepEqual(searchToolCatalog('select:list_projects,jira__search_issues', catalog), [
    'harbor__list_projects',
    'jira__search_issues',
  ]);
  assert.deepEqual(searchToolCatalog('harbor__', catalog), [
    'harbor__list_projects',
    'harbor__delete_artifact',
  ]);
  const harborDel = searchToolCatalog('+harbor delete', catalog);
  assert.equal(harborDel[0], 'harbor__delete_artifact');
  assert.deepEqual(searchToolCatalog('+harbor +delete', catalog), ['harbor__delete_artifact']);
  assert.deepEqual(searchToolCatalog('客户', catalog), ['crm__query_customer']);
});

await test('tool-search：runAgent 超过阈值自动延迟 MCP 工具并在 tool_search 后动态水合调用', async () => {
  const schemas: ToolSchema[] = [
    { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } },
    { name: 'harbor__list_projects', description: 'List Harbor projects', parameters: { type: 'object', properties: {} } },
    { name: 'jira__search_issues', description: 'Search Jira issues', parameters: { type: 'object', properties: {} } },
  ];
  const { eager, deferred } = splitDeferredTools(schemas, 2);
  assert.deepEqual(eager.map((t) => t.name), ['read_file']);
  assert.equal(deferred.length, 2);

  let round = 0;
  const seenToolNamesPerRound: string[][] = [];
  const streamChat: StreamChatFn = async function* ({ tools }) {
    seenToolNamesPerRound.push(tools.map((t) => t.name));
    round++;
    if (round === 1) {
      yield {
        toolCalls: [{ index: 0, id: 'call_s', name: TOOL_SEARCH_NAME, arguments: '{"query":"harbor"}' }],
        finishReason: 'tool_calls',
      };
      return;
    }
    if (round === 2) {
      yield {
        toolCalls: [{ index: 0, id: 'call_h', name: 'harbor__list_projects', arguments: '{}' }],
        finishReason: 'tool_calls',
      };
      return;
    }
    yield { content: '已查到 Harbor 项目列表', finishReason: 'stop' };
  };
  let harborExecuted = false;
  const tools: ToolRuntime = {
    getSchemas: () => schemas,
    execute: async (name, _args, id) => {
      if (name === 'harbor__list_projects') {
        harborExecuted = true;
        return { tool_call_id: id, content: '["proj-a"]' };
      }
      return { tool_call_id: id, content: 'ok' };
    },
  };
  const out: string[] = [];
  for await (const ev of runAgent({
    streamChat,
    model: 'test-model',
    tools,
    input: [{ role: 'user', content: '查一下 harbor 项目' }],
    deferToolsThreshold: 2,
  })) {
    if (ev.type === 'text') out.push(ev.delta);
  }
  assert.ok(seenToolNamesPerRound[0].includes(TOOL_SEARCH_NAME));
  assert.ok(!seenToolNamesPerRound[0].includes('harbor__list_projects'));
  assert.ok(seenToolNamesPerRound[1].includes('harbor__list_projects'), '水合后第 2 轮应可见 harbor__list_projects');
  assert.equal(harborExecuted, true);
  assert.ok(out.join('').includes('已查到 Harbor 项目列表'));
});

console.log(`\nkernel algorithms tests: ${passed} passed`);

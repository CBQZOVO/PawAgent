import assert from 'node:assert/strict';
import {
  compactMessages,
  createRepetitionLoopDetector,
  isModelRepetitionLoopError,
  MICROCOMPACT_CLEARED_PLACEHOLDER,
  microcompactMessages,
  PluginRegistry,
  runAgent,
  runSubagent,
  searchToolCatalog,
  selectHeadTailUserMessages,
  splitDeferredTools,
  TOOL_SEARCH_NAME,
  type ChatMessage,
  type CheckpointStore,
  type StreamChatFn,
  type SubagentTrace,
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

// 回归：插件声明 deferTools 的工具族（如 k8s_*/docker_*）不进常驻清单，
// 必须经 tool_search 检索后水合才能调用；否则这批 schema 每个请求都要重发却几乎不被调用。
await test('tool-search：插件声明 deferTools 的工具族按需加载，检索后才可调用', async () => {
  const schemas: ToolSchema[] = [
    { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } },
    { name: 'k8s_get', description: 'Get k8s resource', parameters: { type: 'object', properties: {} } },
    { name: 'k8s_logs', description: 'Get k8s logs', parameters: { type: 'object', properties: {} } },
    { name: 'docker_container_query', description: 'Query docker containers', parameters: { type: 'object', properties: {} } },
  ];
  const deferredNames = ['k8s_get', 'k8s_logs', 'docker_container_query'];
  // 工具总数没超阈值也照样延迟：延迟与否由插件声明决定，不看工具总数
  const { eager, deferred } = splitDeferredTools(schemas, 45, { deferredNames });
  assert.deepEqual(eager.map((t) => t.name), ['read_file']);
  assert.deepEqual(deferred.map((t) => t.name), deferredNames);

  // 白名单里点名的工具必须常驻：调用方点名要了就直接可见
  const named = splitDeferredTools(schemas, 45, { deferredNames, eagerNames: ['k8s_get'] });
  assert.ok(named.eager.some((t) => t.name === 'k8s_get'), '白名单点名的工具不应被延迟');
  assert.ok(!named.deferred.some((t) => t.name === 'k8s_get'));

  // deferThreshold = 0 是总开关：连插件点名的也不延迟
  const off = splitDeferredTools(schemas, 0, { deferredNames });
  assert.equal(off.deferred.length, 0);
  assert.equal(off.eager.length, schemas.length);

  let round = 0;
  const seenPerRound: string[][] = [];
  const streamChat: StreamChatFn = async function* ({ tools }) {
    seenPerRound.push(tools.map((t) => t.name));
    round++;
    if (round === 1) {
      yield { toolCalls: [{ index: 0, id: 'call_s', name: TOOL_SEARCH_NAME, arguments: '{"query":"k8s"}' }], finishReason: 'tool_calls' };
      return;
    }
    if (round === 2) {
      yield { toolCalls: [{ index: 0, id: 'call_k', name: 'k8s_get', arguments: '{}' }], finishReason: 'tool_calls' };
      return;
    }
    yield { content: '已查到 k8s 资源', finishReason: 'stop' };
  };
  let k8sExecuted = false;
  const tools: ToolRuntime = {
    getSchemas: () => schemas,
    getDeferredToolNames: () => deferredNames,
    execute: async (name, _args, id) => {
      if (name === 'k8s_get') {
        k8sExecuted = true;
        return { tool_call_id: id, content: '{"items":[]}' };
      }
      return { tool_call_id: id, content: 'ok' };
    },
  };
  const out: string[] = [];
  for await (const ev of runAgent({
    streamChat,
    model: 'test-model',
    tools,
    input: [{ role: 'user', content: '查一下 k8s 资源' }],
  })) {
    if (ev.type === 'text') out.push(ev.delta);
  }
  assert.ok(seenPerRound[0].includes(TOOL_SEARCH_NAME), '延迟工具存在时应提供 tool_search');
  assert.ok(!seenPerRound[0].includes('k8s_get'), '延迟工具不得在首轮常驻');
  assert.ok(seenPerRound[0].some((n) => n === TOOL_SEARCH_NAME), 'tool_search 应常驻');
  assert.ok(seenPerRound[1].includes('k8s_get'), '检索水合后第 2 轮应可见 k8s_get');
  assert.equal(k8sExecuted, true);
  assert.ok(out.join('').includes('已查到 k8s 资源'));
});

await test('回归：延迟加载插件的 promptBlocks 不进常驻系统提示，仅在 tool_search 命中水合时按需附带', async () => {
  const reg = new PluginRegistry();
  reg.register({
    name: 'eager-core',
    promptBlocks: () => '<core-sop>always</core-sop>',
    tools: [{
      schema: { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } },
      execute: () => 'ok',
    }],
  });
  reg.register({
    name: 'deferred-k8s',
    deferTools: true,
    promptBlocks: () => '<k8s-sop>only-after-search</k8s-sop>',
    tools: [{
      schema: { name: 'k8s_get', description: 'Get pod', parameters: { type: 'object', properties: {} } },
      execute: () => 'pods',
    }],
  });

  const eagerBlocks = await reg.collectPromptBlocks();
  assert.deepEqual(eagerBlocks, ['<core-sop>always</core-sop>'], '延迟插件的 SOP 不应混入常驻系统提示');

  const runtime = reg.toToolRuntime();
  let round = 0;
  let searchToolOutput = '';
  const streamChat: StreamChatFn = async function* ({ messages }) {
    round++;
    if (round === 1) {
      yield { toolCalls: [{ index: 0, id: 's1', name: TOOL_SEARCH_NAME, arguments: '{"query":"k8s"}' }], finishReason: 'tool_calls' };
      return;
    }
    searchToolOutput = String(messages.find((m) => m.role === 'tool' && m.tool_call_id === 's1')?.content ?? '');
    yield { content: 'done', finishReason: 'stop' };
  };
  for await (const _ev of runAgent({
    streamChat,
    model: 'test-model',
    tools: runtime,
    input: [{ role: 'user', content: '查 pod' }],
  })) { /* drain */ }
  assert.match(searchToolOutput, /<k8s-sop>only-after-search<\/k8s-sop>/, 'tool_search 命中延迟工具时应按需附带该插件 SOP');
});

await test('回归：子代理通过 onTrace 落库并记录准确轮次、firstTextMs、自定义 budgetTokens 与独立 sampleSessionId', async () => {
  let subRound = 0;
  const sampledSessions: Array<{ sessionId: string; thresholdTokens?: number }> = [];
  const store: CheckpointStore = {
    getCheckpoint: () => null,
    saveCheckpoint: () => true,
    addSample: (sessionId, sample) => {
      sampledSessions.push({ sessionId, thresholdTokens: (sample as { thresholdTokens?: number }).thresholdTokens });
    },
  };
  const tools: ToolRuntime = {
    getSchemas: () => [{ name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } }],
    execute: async (_name, _args, id) => ({ tool_call_id: id, content: 'file-content' }),
  };
  let capturedTrace: SubagentTrace | undefined;
  const res = await runSubagent(
    { subagent_name: 'explorer', prompt: '读取文件并总结' },
    'tc-sub',
    {
      loadDefs: () => [{ name: 'explorer', description: 'explore', tools: ['read_file'], prompt: '你是探查子代理', source: 'builtin' }],
      createStreamChat: () => ({
        model: 'sub-model',
        streamChat: async function* () {
          subRound++;
          if (subRound === 1) {
            yield { toolCalls: [{ index: 0, id: 'r1', name: 'read_file', arguments: '{}' }], finishReason: 'tool_calls', usage: { prompt: 100, completion: 10 } };
            return;
          }
          yield { content: '最终结论', finishReason: 'stop', usage: { prompt: 120, completion: 20 } };
        },
      }),
      tools,
      store,
      budgetTokens: 64_000,
      parentSessionId: 'parent-sess',
      onTrace: (trace) => { capturedTrace = trace; },
    },
  );
  assert.equal(res.isError, false);
  assert.ok(capturedTrace, 'onTrace 必须被调用');
  assert.equal(capturedTrace.rounds, 2, '1 轮工具 + 1 轮最终回答应记为 2 轮而非 1 轮');
  assert.equal(capturedTrace.model, 'sub-model');
  assert.equal(typeof capturedTrace.firstTextMs, 'number', '应记录子代理首字耗时 firstTextMs');
  assert.deepEqual(capturedTrace.usage, { prompt: 220, completion: 30 });
  assert.equal(sampledSessions.length, 2);
  assert.ok(sampledSessions.every((s) => s.sessionId === capturedTrace!.turnId && s.sessionId !== 'parent-sess'),
    '子代理的 context_samples 必须归属子会话 ID，不能污染父会话');
  assert.ok(sampledSessions.every((s) => s.thresholdTokens === 64_000),
    '子代理必须继承调用方传入的 budgetTokens');
});

// 回归：宿主点名的工具必须常驻——用户本轮明确选了某个 MCP 服务时，
// 它的工具不该还藏在延迟清单里逼模型先 tool_search 一轮。
await test('tool-search：宿主声明的常驻工具覆盖延迟清单，直接可见可调用', async () => {
  const schemas: ToolSchema[] = [
    { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } },
    { name: 'tfs__tfs_get_workitem', description: 'Get workitem', parameters: { type: 'object', properties: {} } },
    { name: 'tfs__tfs_update_workitem', description: 'Update workitem', parameters: { type: 'object', properties: {} } },
    { name: 'k8s_get', description: 'Get k8s resource', parameters: { type: 'object', properties: {} } },
  ];
  const deferredNames = ['tfs__tfs_get_workitem', 'tfs__tfs_update_workitem', 'k8s_get'];
  const split = splitDeferredTools(schemas, 45, {
    deferredNames,
    eagerNames: ['tfs__tfs_get_workitem'],
  });
  assert.ok(split.eager.some((t) => t.name === 'tfs__tfs_get_workitem'), '点名的工具必须常驻');
  assert.ok(split.deferred.some((t) => t.name === 'tfs__tfs_update_workitem'), '同服务未点名的工具仍走延迟');

  let round = 0;
  const seenPerRound: string[][] = [];
  const streamChat: StreamChatFn = async function* ({ tools }) {
    seenPerRound.push(tools.map((t) => t.name));
    round++;
    if (round === 1) {
      yield { toolCalls: [{ index: 0, id: 'call_k', name: 'tfs__tfs_get_workitem', arguments: '{}' }], finishReason: 'tool_calls' };
      return;
    }
    yield { content: '已取到工作项', finishReason: 'stop' };
  };
  let called = false;
  const tools: ToolRuntime = {
    getSchemas: () => schemas,
    getDeferredToolNames: () => deferredNames,
    getEagerToolNames: () => ['tfs__tfs_get_workitem'],
    execute: async (name, _args, id) => {
      if (name === 'tfs__tfs_get_workitem') called = true;
      return { tool_call_id: id, content: '{"id":1492656}' };
    },
  };
  for await (const ev of runAgent({
    streamChat,
    model: 'test-model',
    tools,
    input: [{ role: 'user', content: '查工作项 1492656' }],
  })) {
    if (ev.type === 'text') void ev.delta;
  }
  assert.ok(seenPerRound[0].includes('tfs__tfs_get_workitem'), '首轮就应可见该工具');
  assert.equal(called, true, '模型应能直接调用，不必先 tool_search');
});

console.log(`\nkernel algorithms tests: ${passed} passed`);

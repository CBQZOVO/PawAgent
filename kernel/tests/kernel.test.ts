import assert from 'node:assert/strict';
import {
  runAgent,
  pruneToolResult,
  isConversationHistory,
  canonicalToolKey,
  parseToolArguments,
  detectUnsupportedClaim,
  detectReasoningLeak,
  detectPrematureStop,
  collectLoadedSkillsInContext,
  inspectContext,
  compactMessages,
  deriveSubagentDisplayName,
  isToolAllowed,
  runSubagent,
  PluginRegistry,
  buildToolSearchSchema,
  type AgentEvent,
  type ChatMessage,
  type StreamChatFn,
  type ToolRuntime,
} from '../src/index.js';

// 1. 纯内存工具运行时：零宿主依赖跑通 ReAct 并发只读 + 裁剪 + 最终收尾
let callRound = 0;
const streamChat: StreamChatFn = async function* ({ messages }) {
  callRound++;
  if (callRound === 1) {
    yield {
      toolCalls: [
        { index: 0, id: 'c1', name: 'echo_read', arguments: JSON.stringify({ id: 'a' }) },
        { index: 1, id: 'c2', name: 'echo_read', arguments: JSON.stringify({ id: 'b' }) },
      ],
      finishReason: 'tool_calls',
    };
    return;
  }
  const toolMsgs = messages.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs.length, 2, '应按原序回填 2 条 tool 结果');
  assert.match(toolMsgs[0].content, /已精简/, '大输出应经过 pruneToolResult 裁剪');
  yield { content: 'kernel ok', finishReason: 'stop', usage: { prompt: 42, completion: 5 } };
};

const executed: string[] = [];
const tools: ToolRuntime = {
  getSchemas: () => [{
    name: 'echo_read',
    description: 'read test',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  }],
  isReadOnly: (name) => name === 'echo_read',
  isPrunable: (name) => name === 'echo_read',
  execute: async (_name, args, id) => {
    executed.push(String(args.id));
    return { tool_call_id: id, content: `${args.id}:` + 'x'.repeat(20_000), isError: false };
  },
};

const events: AgentEvent[] = [];
for await (const ev of runAgent({
  streamChat,
  model: 'mock-model',
  tools,
  input: [{ role: 'user', content: 'run test' }],
})) {
  events.push(ev);
}

assert.equal(executed.length, 2);
assert.ok(events.some((e) => e.type === 'text' && e.delta === 'kernel ok'));
assert.ok(events.some((e) => e.type === 'done' && e.usage?.prompt === 42));

// 2. 工具函数基础校验
assert.equal(parseToolArguments('[]').bad, true);
assert.equal(canonicalToolKey('read_file', '{"b":2,"a":1,"summary":"foo"}'), canonicalToolKey('read_file', '{"a":1,"b":2,"summary":"bar"}'));
assert.equal(isConversationHistory([
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: '', tool_calls: [{ id: '1', name: 't', arguments: '{}' }] },
  { role: 'tool', tool_call_id: '1', content: 'ok' },
]), true);
assert.match(pruneToolResult('z'.repeat(20_000), 5, 'read_file'), /已精简/);

// onTruncate：裁剪发生时同步回调拿全文，返回文本拼进裁剪提示；未裁剪不回调
let truncatedFull = '';
const prunedWithNote = pruneToolResult('y'.repeat(20_000), 1, 'search_content', {
  onTruncate: (full) => { truncatedFull = full; return `完整输出已保存到 /tmp/full.txt`; },
});
assert.equal(truncatedFull.length, 20_000, 'onTruncate 应拿到未裁剪的全文');
assert.match(prunedWithNote, /完整输出已保存到 \/tmp\/full\.txt/);
let called = false;
assert.equal(pruneToolResult('short', 1, 'x', { onTruncate: () => { called = true; } }), 'short');
assert.equal(called, false, '未触发裁剪时不应回调 onTruncate');

// 3. PluginRegistry：注册工具元信息、动态可用性、自定义历史裁剪与直接转 ToolRuntime
const { PluginRegistry } = await import('../src/index.js');
const reg = new PluginRegistry();
let inited = false;
reg.register({
  name: 'demo-plugin',
  tools: [
    {
      schema: { name: 'demo_read', description: 'read', parameters: { type: 'object', properties: {} } },
      meta: { readOnly: true, prunable: true, pruneHint: '请缩小查询范围' },
      execute: () => 'A'.repeat(20_000),
    },
    {
      schema: { name: 'demo_write', description: 'write', parameters: { type: 'object', properties: { dry_run: { type: 'boolean' } } } },
      meta: { mutating: (args) => args.dry_run === false },
      available: (ctx) => Boolean(ctx.allowWrite),
      execute: () => 'written',
    },
  ],
  promptBlocks: () => '<demo_plugin>active</demo_plugin>',
  hooks: { onInit: () => { inited = true; } },
});
await reg.initAll();
assert.equal(inited, true);
assert.deepEqual(reg.getSchemas({}).map((s) => s.name), ['demo_read']);
assert.deepEqual(reg.getSchemas({ allowWrite: true }).map((s) => s.name), ['demo_read', 'demo_write']);
assert.equal(reg.isReadOnly('demo_read'), true);
assert.equal(reg.isMutating('demo_write', { dry_run: true }), false);
assert.equal(reg.isMutating('demo_write', { dry_run: false }), true);
assert.match(reg.formatHistoryResult('demo_read', 'A'.repeat(20_000), 1)!, /请缩小查询范围/);
// 注册表级 onTruncate：prunable 工具裁剪时经注册表钩子拿到全文并拼提示
reg.onTruncate = (full, name) => `落盘(${name}:${full.length})`;
assert.match(reg.formatHistoryResult('demo_read', 'A'.repeat(20_000), 1)!, /落盘\(demo_read:20000\)/);
reg.onTruncate = undefined;
assert.deepEqual(await reg.collectPromptBlocks(), ['<demo_plugin>active</demo_plugin>']);
const rt = reg.toToolRuntime({ pluginCtx: { allowWrite: true } });
const rtRes = await rt.execute('demo_write', {}, 'id-1', { depth: 0, emit: () => {} });
assert.equal(rtRes.content, 'written');
assert.equal(rtRes.isError, false);

// drainSteering：本轮即将收尾时若有用户强行提醒，注入并续跑一轮
{
  let turn = 0;
  let sawSteerInPrompt = false;
  const steers = ['改用中文简洁回答'];
  const steerEvents: string[] = [];
  const steerStream: StreamChatFn = async function* ({ messages }) {
    turn++;
    if (turn === 1) {
      yield { content: 'first draft' };
      return;
    }
    sawSteerInPrompt = messages.some((m) => typeof m.content === 'string' && m.content.includes('改用中文简洁回答'));
    yield { content: '已按提醒调整' };
  };
  for await (const ev of runAgent({
    streamChat: steerStream,
    model: 'demo-model',
    tools: { getSchemas: () => [], execute: async () => ({ tool_call_id: '', content: '' }) },
    input: [{ role: 'user', content: 'hi' }],
    drainSteering: () => steers.splice(0),
  })) {
    if (ev.type === 'tool_start') steerEvents.push(ev.name);
  }
  assert.equal(turn, 2, '强行提醒应触发续跑第 2 轮');
  assert.equal(sawSteerInPrompt, true, '第 2 轮消息应包含强行提醒内容');
  assert.deepEqual(steerEvents, ['user_steer']);
}

// context_usage：预估事件与拿到真实 usage.prompt 的二次事件均必须携带 byCategory
{
  const readings: Array<{ tokens: number; estimated: boolean; byCategory?: Record<string, number> }> = [];
  const usageStream: StreamChatFn = async function* () {
    yield { content: 'ok', usage: { prompt: 321, completion: 12 } };
  };
  for await (const ev of runAgent({
    streamChat: usageStream,
    model: 'demo-model',
    tools: { getSchemas: () => [], execute: async () => ({ tool_call_id: '', content: '' }) },
    input: [{ role: 'user', content: 'hello context breakdown' }],
    systemPrompt: 'you are paw',
  })) {
    if (ev.type === 'context_usage') readings.push(ev.reading);
  }
  assert.equal(readings.length, 2, '应依次产出预估与实测两次 context_usage');
  assert.equal(readings[0].estimated, true);
  assert.ok(readings[0].byCategory, '预估事件应携带 byCategory');
  const estSum = Object.values(readings[0].byCategory!).reduce((a, b) => a + b, 0);
  assert.equal(estSum, readings[0].tokens, 'estimated=true 时 byCategory 之和应等于 tokens');
  assert.equal(readings[1].estimated, false);
  assert.equal(readings[1].tokens, 321);
  assert.deepEqual(readings[1].byCategory, readings[0].byCategory, '真实 usage 事件不得冲掉 byCategory');
}

// authorize：允许/拒绝决策、rejectedByUser 豁免 errorRounds 失败护栏，以及 done.rounds
{
  let roundNum = 0;
  let sawFailureReminder = false;
  let executedCount = 0;
  let doneRounds: number | undefined;
  const authStream: StreamChatFn = async function* ({ messages }) {
    roundNum++;
    if (roundNum === 1) {
      yield {
        toolCalls: [{ index: 0, id: 'auth-deny-1', name: 'danger_op', arguments: '{"path":"a.txt"}' }],
        finishReason: 'tool_calls',
      };
      return;
    }
    if (roundNum === 2) {
      sawFailureReminder = messages.some((m) => m.role === 'tool' && m.content.includes('本轮工具失败'));
      yield {
        toolCalls: [{ index: 0, id: 'auth-allow-2', name: 'safe_op', arguments: '{}' }],
        finishReason: 'tool_calls',
      };
      return;
    }
    yield { content: '已按权限决策完成' };
  };
  for await (const ev of runAgent({
    streamChat: authStream,
    model: 'demo-model',
    tools: {
      getSchemas: () => [
        { name: 'danger_op', description: 'd', parameters: { type: 'object', properties: {} } },
        { name: 'safe_op', description: 's', parameters: { type: 'object', properties: {} } },
      ],
      authorize: async (name) => name === 'danger_op'
        ? { decision: 'deny', reason: '测试拒绝', rejectedByUser: true }
        : { decision: 'allow' },
      execute: async (name, _args, id) => {
        executedCount++;
        return { tool_call_id: id, content: `ran:${name}` };
      },
    },
    input: [{ role: 'user', content: 'test auth' }],
  })) {
    if (ev.type === 'done') doneRounds = ev.rounds;
  }
  assert.equal(executedCount, 1, '被拒绝的工具不得真正执行');
  assert.equal(sawFailureReminder, false, '用户主动拒绝不应触发 errorRounds 失败重试提醒');
  assert.equal(doneRounds, 3, 'done 事件应上报准确的模型轮次数');
}

// 5. Fork Tree LCA、Predicate Policy、DAG 拓扑及无冲突文件并发调度单测
{
  const {
    computeForkLCA,
    buildSessionForkTree,
    pred,
    evaluatePermissionPolicy,
    verifyPolicyRuleTable,
    DEFAULT_PERMISSION_RULES,
    parsePermissionRule,
    matchRuleGlob,
    matchesPermissionRules,
    recommendPermissionRule,
    topologicalLayers,
    scheduleToolBatches,
    bfsReachableClosure,
  } = await import('../src/index.js');

  // 5a. 多层分叉树 LCA：root -> branchA(t=10) -> leafA1(t=30) 与 root -> branchB(t=20)
  const nodes = new Map([
    ['root', { id: 'root' }],
    ['branchA', { id: 'branchA', forkFrom: { sessionId: 'root', messageId: 'm1', ts: 10 } }],
    ['leafA1', { id: 'leafA1', forkFrom: { sessionId: 'branchA', messageId: 'm2', ts: 30 } }],
    ['branchB', { id: 'branchB', forkFrom: { sessionId: 'root', messageId: 'm3', ts: 20 } }],
    ['isolated', { id: 'isolated' }],
  ]);
  const lca = computeForkLCA('leafA1', 'branchB', (id) => nodes.get(id));
  assert.ok(lca);
  assert.equal(lca.lcaSessionId, 'root');
  assert.equal(lca.pivotTs, 10, '共享截止时间应取 min(10, 20) = 10');
  assert.deepEqual(lca.fromChain, ['leafA1', 'branchA', 'root']);
  assert.deepEqual(lca.toChain, ['root', 'branchB']);
  assert.equal(computeForkLCA('leafA1', 'isolated', (id) => nodes.get(id)), null, '不同源会话返回 null');

  const forest = buildSessionForkTree([...nodes.values()]);
  assert.equal(forest.length, 2);

  // 5b. 形式化规则表矛盾检测：人为注入同优先级冲突规则必须被检出
  const brokenReport = verifyPolicyRuleTable([
    ...DEFAULT_PERMISSION_RULES,
    {
      id: 'contradictory-deny-in-default',
      description: '故意与 default-mode-allow 同优先级冲突',
      priority: 100,
      when: pred('mode=default', (x) => x.permission.mode === 'default'),
      effect: 'deny',
    },
  ]);
  assert.equal(brokenReport.valid, false);
  assert.ok(brokenReport.contradictions.length > 0, '同优先级矛盾规则必须被真值表检验捕获');

  // 5c. DAG 拓扑波次 + runAgent 无冲突写并发 & 同文件写后读保序
  const topo = topologicalLayers(
    [
      { id: 'a', deps: [] },
      { id: 'b', deps: ['a'] },
      { id: 'c', deps: ['a'] },
      { id: 'd', deps: ['b', 'c'] },
    ],
    (x) => x.id,
    (x) => x.deps,
  );
  assert.deepEqual(topo.layers.map((w) => w.map((x) => x.id)), [['a'], ['b', 'c'], ['d']]);

  const batches = scheduleToolBatches(
    [
      { id: '1', path: 'a.ts', op: 'write' },
      { id: '2', path: 'b.ts', op: 'write' },
      { id: '3', path: 'a.ts', op: 'read' },
    ],
    (x) => x.op === 'write'
      ? { reads: [x.path], writes: [x.path] }
      : { reads: [x.path], writes: [] },
  );
  assert.deepEqual(batches.map((b) => b.items.map((x) => x.id)), [['1', '2'], ['3']]);

  // 验证在 runAgent 中 write(a.ts) 与 write(b.ts) 真正并发重叠，且 read(a.ts) 在 write(a.ts) 完成后才启动
  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  const orderLog: string[] = [];
  let rIdx = 0;
  for await (const _ev of runAgent({
    streamChat: async function* () {
      if (++rIdx === 1) {
        yield {
          toolCalls: [
            { index: 0, id: 'w1', name: 'scoped_write', arguments: '{"path":"a.ts"}' },
            { index: 1, id: 'w2', name: 'scoped_write', arguments: '{"path":"b.ts"}' },
            { index: 2, id: 'r1', name: 'scoped_read', arguments: '{"path":"a.ts"}' },
          ],
          finishReason: 'tool_calls',
        };
        return;
      }
      yield { content: 'done' };
    },
    model: 'm',
    tools: {
      getSchemas: () => [
        { name: 'scoped_write', description: 'w', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'scoped_read', description: 'r', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      ],
      getResourceAccess: (name, args) => name === 'scoped_write'
        ? { reads: [String(args.path)], writes: [String(args.path)] }
        : { reads: [String(args.path)], writes: [] },
      execute: async (name, args, id) => {
        if (name === 'scoped_write') {
          activeWrites++;
          maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
          orderLog.push(`start:${name}:${args.path}`);
          await new Promise((r) => setTimeout(r, 25));
          orderLog.push(`end:${name}:${args.path}`);
          activeWrites--;
        } else {
          orderLog.push(`read:${args.path}`);
        }
        return { tool_call_id: id, content: 'ok' };
      },
    },
    input: [{ role: 'user', content: 'go' }],
  })) { /* drain */ }
  assert.equal(maxConcurrentWrites, 2, '互不冲突的两个文件写入应当并发执行');
  assert.ok(
    orderLog.indexOf('end:scoped_write:a.ts') < orderLog.indexOf('read:a.ts'),
    '同文件的读取必须在写入完成后才执行（RAW 因果依赖）',
  );

  // 5d. BFS 可达闭包
  const g = new Map<string, string[]>([['A', ['B', 'C']], ['B', ['D']], ['C', ['D']], ['D', ['E']]]);
  const closure = bfsReachableClosure(['A'], (u) => g.get(u) ?? [], 2);
  assert.deepEqual(closure.map((x) => [x.node, x.depth]), [['B', 1], ['C', 1], ['D', 2]]);
  assert.equal(evaluatePermissionPolicy({
    tool: 'read_file',
    args: {},
    permission: { mode: 'plan', allow: [], deny: [] },
    isInternalSafe: false,
    isPluginReadOnly: true,
    isMcpReadOnly: false,
    isMutatingApi: false,
    isReadOnlyShell: false,
  }).effect, 'allow');

  // 5e. 模式规则语法、边界安全通配与分段 Shell 全称匹配
  assert.deepEqual(parsePermissionRule(' write_file '), { raw: 'write_file', tool: 'write_file' });
  assert.deepEqual(parsePermissionRule('run_command( pnpm * )'), { raw: 'run_command(pnpm *)', tool: 'run_command', spec: 'pnpm *' });
  assert.equal(parsePermissionRule('run_command()'), null);
  assert.equal(matchRuleGlob('pnpm *', 'pnpm'), true);
  assert.equal(matchRuleGlob('pnpm *', 'pnpm --filter @paw/server test'), true);
  assert.equal(matchRuleGlob('pnpm *', 'pnpm_evil'), false, '空格星号不得误匹配同前缀其它程序');
  assert.equal(
    matchesPermissionRules(['run_command(pnpm *)'], 'run_command', { cmd: 'git status && pnpm test' }, 'allow'),
    true,
    '只读段 + 命中模式段应整体放行',
  );
  assert.equal(
    matchesPermissionRules(['run_command(pnpm *)'], 'run_command', { cmd: 'pnpm test && rm -rf dist' }, 'allow'),
    false,
    '串联未授权写命令段必须拦截',
  );
  assert.equal(
    matchesPermissionRules(['run_command(pnpm *)'], 'run_command', { cmd: 'pnpm test > /tmp/out' }, 'allow'),
    false,
    '带重定向的命令不得被普通前缀规则自动放行',
  );
  assert.equal(
    matchesPermissionRules(['run_command(pnpm *)'], 'run_command', { cmd: 'cd server && pnpm test' }, 'allow'),
    true,
    '回归：cd 切换子目录后串联白名单命令应放行',
  );
  assert.equal(recommendPermissionRule('run_command', { cmd: 'cd web && pnpm --filter @paw/web test' }), 'run_command(pnpm *)');
  assert.equal(recommendPermissionRule('run_command', { cmd: 'python3 -c "import os"' }), undefined, '回归：内联代码执行参数不得推荐为通配规则');
  assert.equal(recommendPermissionRule('run_command', { cmd: 'node -e "process.exit(0)"' }), undefined);
  assert.equal(recommendPermissionRule('run_command', { cmd: 'docker exec db sh -c "ls"' }), undefined);
  assert.equal(recommendPermissionRule('run_command', { cmd: 'pnpm --filter @paw/web test' }), 'run_command(pnpm *)');
  assert.equal(recommendPermissionRule('run_command', { cmd: 'git commit -m "feat"' }), 'run_command(git commit *)');
  assert.equal(
    recommendPermissionRule('docker_container_manage', { action: 'exec', target: 'pg', command: 'psql', args: ['-c', 'SELECT 1'] }),
    'docker_container_manage(exec:psql *)',
  );
  assert.equal(recommendPermissionRule('docker_container_manage', { action: 'restart', target: 'api' }), 'docker_container_manage(action:restart)');
  assert.equal(recommendPermissionRule('call_api', { connection: 'crm-dev', method: 'post', path: '/v1/orders' }), 'call_api(crm-dev:POST *)');

  // 6. runSubagent：最终结论仅取最后一轮正文，不被中间探查旁白挤占 500 字摘要
  const { runSubagent } = await import('../src/subagent.js');
  let subRound = 0;
  let doneSummary = '';
  const subRes = await runSubagent(
    { subagent_name: 'reviewer', description: '审查实现', prompt: '审查代码' },
    'sub-tc-1',
    {
      loadDefs: () => [{ name: 'reviewer', description: 'review', tools: ['read_file'], prompt: 'review' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* () {
          subRound++;
          if (subRound === 1) {
            yield { content: '我先检查一下工作区状态和文件列表。' };
            yield { toolCalls: [{ index: 0, id: 't1', name: 'read_file', arguments: '{}' }] };
            return;
          }
          yield { content: '最终结论：发现 2 个边界问题并已定位到具体行号。' };
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'file body' }),
      },
      emit: (ev) => {
        if (ev.type === 'subagent_done') doneSummary = ev.summary;
      },
    },
  );
  assert.equal(subRes.isError, false);
  assert.match(subRes.content, /最终结论：发现 2 个边界问题/);
  assert.ok(!subRes.content.includes('我先检查一下工作区状态'), '不应把中间旁白混进最终结论');
  assert.match(doneSummary, /^最终结论：发现 2 个边界问题/, '前端 500 字摘要应直接展示最终结论');

  // 回归：子代理的 reasoning 必须经 subagent_event 透传给前端
  // （此前 forward 白名单只放行 text/tool_start/tool_done，思考被丢弃，
  //   子代理在界面上只剩一串工具调用，看起来像不思考只会无脑铺开搜索）
  let subRound2 = 0;
  const forwarded: AgentEvent[] = [];
  const subRes2 = await runSubagent(
    { subagent_name: 'reviewer', description: '探边界', prompt: '探查' },
    'sub-tc-2',
    {
      loadDefs: () => [{ name: 'reviewer', description: 'review', tools: ['read_file'], prompt: 'review' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* () {
          subRound2++;
          if (subRound2 === 1) {
            yield { reasoning: '先看整体结构，再定位实现。' };
            yield { toolCalls: [{ index: 0, id: 't1', name: 'read_file', arguments: '{}' }] };
            return;
          }
          yield { content: '结论：边界在 kernel 层。' };
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'file body' }),
      },
      emit: (ev) => {
        if (ev.type === 'subagent_event') forwarded.push(ev.event);
      },
    },
  );
  assert.equal(subRes2.isError, false);
  const reasoningEvents = forwarded.filter((e) => e.type === 'reasoning');
  assert.equal(reasoningEvents.length, 1, '子代理思考必须透传，不能被 forward 白名单丢掉');
  assert.equal(
    (reasoningEvents[0] as Extract<AgentEvent, { type: 'reasoning' }>).delta,
    '先看整体结构，再定位实现。',
    '思考内容原样透传',
  );
  assert.ok(forwarded.some((e) => e.type === 'tool_start'), '工具事件仍正常透传');

  // 回归：子代理未传 description 或与代理名相同时自动从 prompt 首句提取短标题，避免满屏 code-review · code-review
  assert.equal(deriveSubagentDisplayName(undefined, 'code-review', '【审查】核对补丁包 XML 与事务边界。顺便看下日志'), '核对补丁包 XML 与事务边界');
  assert.equal(deriveSubagentDisplayName('code-review', 'code-review', '# 检查算税取数接口\n详细内容'), '检查算税取数接口');
  assert.equal(deriveSubagentDisplayName('自定义标题', 'code-review', '任意任务'), '自定义标题');

  // 验收：子代理启动即落初始子会话，运行过程中也同步中间快照（支持运行中点开查看实时详情）
  const savedSnapshots: Array<{ msgCount: number; blocks: number; hasFinalText: boolean }> = [];
  let sawInitialSaveBeforeTool = false;
  let subRound3 = 0;
  const subRes3 = await runSubagent(
    { subagent_name: 'reviewer', description: '实时详情', prompt: '实时核对' },
    'sub-tc-3',
    {
      loadDefs: () => [{ name: 'reviewer', description: 'review', tools: ['read_file'], prompt: 'review' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* () {
          subRound3++;
          if (subRound3 === 1) {
            sawInitialSaveBeforeTool = savedSnapshots.length >= 1;
            yield { toolCalls: [{ index: 0, id: 't1', name: 'read_file', arguments: '{}' }] };
            return;
          }
          yield { content: '实时核对完成。' };
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok' }),
      },
      onSessionSave: (rec) => {
        const last = rec.messages[rec.messages.length - 1];
        const blocks = last?.content.length ?? 0;
        const hasFinalText = last?.content.some((b) => b.type === 'text' && b.text.includes('实时核对完成')) ?? false;
        savedSnapshots.push({ msgCount: rec.messages.length, blocks, hasFinalText });
      },
    },
  );
  assert.equal(subRes3.isError, false);
  assert.equal(sawInitialSaveBeforeTool, true, '子代理启动后在首轮模型调用前就应落盘初始子会话');
  assert.ok(savedSnapshots.length >= 2, '至少应有初始快照与结束最终快照');
  assert.equal(savedSnapshots[savedSnapshots.length - 1].hasFinalText, true, '最终快照应包含完整结论');

  // 回归：子代理会话落盘时，思考（reasoning）与工具调用（tool-call）必须按轮次交错写入 content，
  // 不能拼进扁平 assistant.reasoning 导致展开子会话时所有思考堆在顶部、所有工具堆在底部
  let interleavedRound = 0;
  let savedInterleaved: Array<{ type: string; text?: string; name?: string }> = [];
  let savedFlatReasoning: string | undefined;
  const subRes4 = await runSubagent(
    { subagent_name: 'reviewer', description: '交错思考', prompt: '核对两轮' },
    'sub-tc-4',
    {
      loadDefs: () => [{ name: 'reviewer', description: 'review', tools: ['read_file'], prompt: 'review' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* () {
          interleavedRound++;
          if (interleavedRound === 1) {
            yield { reasoning: '第一轮思考：先读 A 文件。' };
            yield { toolCalls: [{ index: 0, id: 't-a', name: 'read_file', arguments: '{}' }] };
            return;
          }
          if (interleavedRound === 2) {
            yield { reasoning: '第二轮思考：再读 B 文件。' };
            yield { toolCalls: [{ index: 0, id: 't-b', name: 'read_file', arguments: '{}' }] };
            return;
          }
          yield { reasoning: '第三轮思考：汇总结论。' };
          yield { content: '核对完毕。' };
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok' }),
      },
      onSessionSave: (rec) => {
        const last = rec.messages[rec.messages.length - 1];
        savedInterleaved = (last?.content || []).map((b) => ({
          type: b.type,
          text: 'text' in b ? b.text : undefined,
          name: 'name' in b ? b.name : undefined,
        }));
        savedFlatReasoning = last?.reasoning;
      },
    },
  );
  assert.equal(subRes4.isError, false);
  assert.equal(savedFlatReasoning, undefined, '子代理不再写入扁平 assistant.reasoning');
  assert.deepEqual(
    savedInterleaved.map((b) => b.type),
    ['reasoning', 'tool-call', 'reasoning', 'tool-call', 'reasoning', 'text'],
    '思考与工具块必须按实际执行顺序交错排列',
  );

  // 回归：子代理前几轮输出过旁白后发生上游/超时错误，回传主代理与卡片摘要必须置顶包含真实错误，不能被旁白掩盖
  let errRound = 0;
  let errDoneSummary = '';
  const subRes5 = await runSubagent(
    { subagent_name: 'reviewer', description: '异常透传', prompt: '核对' },
    'sub-tc-5',
    {
      loadDefs: () => [{ name: 'reviewer', description: 'review', tools: ['read_file'], prompt: 'review' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* () {
          errRound++;
          if (errRound === 1) {
            yield { content: '我先检查人员模块校验逻辑。' };
            yield { toolCalls: [{ index: 0, id: 't1', name: 'read_file', arguments: '{}' }] };
            return;
          }
          throw new Error('上游服务开小差了，换个模型或稍后重试就好');
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok' }),
      },
      emit: (ev) => {
        if (ev.type === 'subagent_done') errDoneSummary = ev.summary;
      },
    },
  );
  assert.equal(subRes5.isError, true);
  assert.match(subRes5.content, /失败原因：上游服务开小差了/, '回传给主代理的正文必须包含真实错误原因');
  assert.match(errDoneSummary, /^失败原因：上游服务开小差了/, '卡片摘要必须优先展示真实错误而非前几轮旁白');
}

// 7. 完成性声明护栏：无写入/验证证据时强制重述，有证据或将来时不误伤
{
  const claim = '4 个问题全修了，编译 + 自测都过 ✅';
  assert.deepEqual(detectUnsupportedClaim(claim, { wrote: false, verified: false }).length, 2);
  assert.deepEqual(detectUnsupportedClaim(claim, { wrote: true, verified: true }), []);
  assert.deepEqual(detectUnsupportedClaim('改完编译 + 重跑自测', { wrote: false, verified: false }), [], '将来时不算完成声明');
  assert.deepEqual(detectUnsupportedClaim('编译验证全过', { wrote: false, verified: false }).length, 1);
  assert.deepEqual(detectUnsupportedClaim('编译验证全过', { wrote: false, verified: true }), []);
  assert.deepEqual(detectUnsupportedClaim('把上一步的状态交接一下：编译 BUILD SUCCESS，11/11 PASS', { wrote: false, verified: false }), [], '交接上一轮结果不算本轮虚报');

  assert.equal(detectReasoningLeak('pass through. Good.').length, 1);
  assert.equal(detectReasoningLeak('Hmm, wait. The last paragraph got garbled.').length, 1);
  assert.equal(detectReasoningLeak('编译 BUILD SUCCESS，12 个文件全扫。').length, 0, '正常技术表述不得误伤');

  let round = 0;
  let sawGuard = false;
  let sawCorrection = false;
  const guardStream: StreamChatFn = async function* ({ messages }) {
    round++;
    if (round === 1) {
      yield { content: claim };
      return;
    }
    sawGuard = messages.some((m) => typeof m.content === 'string' && m.content.includes('上一条正文已被系统判定不可信'));
    yield { content: '实际未修改文件，也未跑过验证' };
  };
  let text = '';
  for await (const ev of runAgent({
    streamChat: guardStream,
    model: 'demo-model',
    tools: { getSchemas: () => [], execute: async () => ({ tool_call_id: '', content: '' }) },
    input: [{ role: 'user', content: '检查订单计算代码' }],
  })) {
    if (ev.type === 'text') {
      text += ev.delta;
      if (ev.delta.includes('[系统校正')) sawCorrection = true;
    }
  }
  assert.equal(round, 2, '虚报完成应触发续跑一轮');
  assert.equal(sawGuard, true, '续跑轮必须看到系统校正指令');
  assert.equal(sawCorrection, true, '用户应看到可见的校正标记');
  assert.match(text, /实际未修改文件，也未跑过验证/);
}

// 8. 回归：read_image 新图就近追加桥接消息（不回改旧 user 消息以保 Prompt Cache），
// 重复读取同一张图时去重并把 tool 回执改为显式指路，避免空转连调
{
  const U1 = 'data:image/png;base64,VXNlcg==';
  const T1 = 'data:image/png;base64,VG9vbDE=';
  const T2 = 'data:image/png;base64,VG9vbDI=';
  const snapshotsByRound: ChatMessage[][] = [];
  let round = 0;
  const readStream: StreamChatFn = async function* ({ messages, images }) {
    round++;
    assert.equal(images, undefined, '图片已绑定到各自消息，不再走顶层 images 旁路');
    snapshotsByRound.push(messages.map((m) => ({ ...m, images: m.images ? [...m.images] : undefined })));
    if (round === 1) {
      yield {
        toolCalls: [
          { index: 0, id: 'r1', name: 'read_image', arguments: '{"path":"/a.png"}' },
          { index: 1, id: 'r2', name: 'read_image', arguments: '{"path":"/b.png"}' },
          { index: 2, id: 'r3', name: 'read_image', arguments: '{"path":"/a_copy.png"}' },
          { index: 3, id: 'r4', name: 'read_image', arguments: '{"path":"/user_img.png"}' },
        ],
      };
      return;
    }
    if (round === 2) {
      // 跨轮换个 question 重读同一张 /a.png（与 r1 同 dataUrl）
      yield {
        toolCalls: [
          { index: 0, id: 'r5', name: 'read_image', arguments: '{"path":"/a.png","question":"再确认一下按钮"}' },
        ],
      };
      return;
    }
    yield { content: '图都看到了', finishReason: 'stop' };
  };
  for await (const _ of runAgent({
    streamChat: readStream,
    model: 'mock-model',
    tools: {
      getSchemas: () => [{ name: 'read_image', description: 'read', parameters: { type: 'object', properties: {} } }],
      execute: async (_n, _a, id) => {
        if (id === 'r1') return { tool_call_id: id, content: '已读取 a.png', images: [{ url: T1, label: 'read_image: a.png' }], isError: false };
        if (id === 'r2') return { tool_call_id: id, content: '已读取 b.png', images: [{ url: T2, label: 'read_image: b.png' }], isError: false };
        if (id === 'r3') return { tool_call_id: id, content: '已读取 a_copy.png', images: [{ url: T1, label: 'read_image: a_copy.png' }], isError: false };
        if (id === 'r4') return { tool_call_id: id, content: '已读取 user_img.png', images: [{ url: U1, label: 'read_image: user_img.png' }], isError: false };
        return { tool_call_id: id, content: '已读取 a.png', images: [{ url: T1, label: 'read_image: a.png' }], isError: false };
      },
    },
    input: [{ role: 'user', content: '看图' }],
    images: [U1],
  })) { /* 消费完即可 */ }

  // 第 1 轮：初始用户图绑定在原始 user 消息上
  assert.deepEqual(snapshotsByRound[0][0].images, [{ url: U1, label: '@image#1' }], '第 1 轮原 user 消息自带用户上传图');

  // 第 2 轮：原始 user 消息前缀丝毫未改（保 Prompt Cache），新图在 tool 之后以独立桥接 user 消息呈现
  const r2Msgs = snapshotsByRound[1];
  assert.deepEqual(r2Msgs[0].images, [{ url: U1, label: '@image#1' }], '原 user 消息不被回填改写');
  const bridge1 = r2Msgs[r2Msgs.length - 1];
  assert.equal(bridge1.role, 'user', '新图应通过紧随 tool 之后的 user 桥接消息送达');
  assert.deepEqual(
    bridge1.images,
    [
      { url: T1, label: 'read_image: a.png' },
      { url: T2, label: 'read_image: b.png' },
    ],
    '同一轮内重复的 T1 与已有用户图 U1 均不重复附加，且保留清晰标签',
  );
  const r3Tool = r2Msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'r3');
  const r4Tool = r2Msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'r4');
  assert.match(r3Tool?.content || '', /\[read_image: a\.png\]/, '重复图 tool 回执应明确指路到已有标签');
  assert.match(r4Tool?.content || '', /\[@image#1\]/, '重复读用户已上传图时应指路到原用户图标签');

  // 第 3 轮：跨轮换 question 重读 T1，不应再追加桥接消息，且触发重复读图提醒
  const r3Msgs = snapshotsByRound[2];
  const r5Tool = r3Msgs[r3Msgs.length - 1];
  assert.equal(r5Tool.role, 'tool', '跨轮重复读图不应追加多余桥接 user 消息');
  assert.match(r5Tool.content, /\[read_image: a\.png\]/, '跨轮重复读图仍应指路到已有标签');
  assert.match(r5Tool.content, /停止调用 read_image/, '累计多次重复读图应注入显式停止提醒');
}

// 9. 回归：内核注入合成 user 提醒消息（todo 催办）后，原 user 消息上的图片不漂移
{
  const U1 = 'data:image/png;base64,U3BlYw==';
  const snapshots: ChatMessage[][] = [];
  let round = 0;
  const todoStream: StreamChatFn = async function* ({ messages }) {
    round++;
    snapshots.push(messages.map((m) => ({ ...m, images: m.images ? [...m.images] : undefined })));
    if (round === 1) {
      yield {
        toolCalls: [{
          index: 0,
          id: 'td1',
          name: 'todo_write',
          arguments: JSON.stringify({ todos: [{ content: '核对截图', status: 'in_progress' }] }),
        }],
      };
      return;
    }
    if (round === 2) {
      // 未标完成就尝试收尾，触发内核注入 todoNudged 合成 user 消息
      yield { content: '先说一下进展', finishReason: 'stop' };
      return;
    }
    yield { content: '已核对完成', finishReason: 'stop' };
  };
  for await (const _ of runAgent({
    streamChat: todoStream,
    model: 'mock-model',
    tools: {
      getSchemas: () => [{ name: 'todo_write', description: 'todo', parameters: { type: 'object', properties: {} } }],
      execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok', isError: false }),
    },
    input: [{ role: 'user', content: '对照 @image#1:spec.png 改一下', images: [{ url: U1, label: '@image#1: spec.png' }] }],
  })) { /* 消费完即可 */ }

  assert.equal(round, 3, '应触发一次 todo 催办续跑');
  const round3Msgs = snapshots[2];
  assert.deepEqual(round3Msgs[0].images, [{ url: U1, label: '@image#1: spec.png' }], '原 user 消息上的图片保持原地不漂移');
  assert.equal(round3Msgs[round3Msgs.length - 1].role, 'user', '末尾是内核注入的 todo 催办消息');
  assert.equal(round3Msgs[round3Msgs.length - 1].images, undefined, '合成 user 提醒消息不应劫持原图');
}

// 10. 回归：上下文估算与压缩剥离消息内联 base64 图片（不撑爆文本 token，也不把 base64 喂进摘要请求）
{
  const bigBase64 = `data:image/png;base64,${'Z'.repeat(60_000)}`;
  const msgs: ChatMessage[] = [
    { role: 'user', content: '第一张图', images: [{ url: bigBase64, label: '@image#1: huge.png' }] },
    { role: 'assistant', content: '这是一段足够长的助手回复文本，用来确保手动压缩能有效缩减 token。'.repeat(8) },
    { role: 'user', content: '继续分析' },
  ];
  const insight = inspectContext(msgs, [], [], 20_000);
  assert.equal(insight.byCategory.images, 1024, '消息内联图片按张计入 images 分项');
  assert.ok(insight.byCategory.dialog < 500, `内联 base64 不应计入 dialog 文本 token（实测 ${insight.byCategory.dialog}）`);

  let summaryPromptSeen = '';
  const summaryStream: StreamChatFn = async function* ({ messages }) {
    summaryPromptSeen += messages.map((m) => m.content).join('\n');
    yield { content: '摘要：用户发过第一张图并要求继续分析', finishReason: 'stop' };
  };
  const compacted = await compactMessages(summaryStream, msgs, [], { manual: true, windowTokens: 20_000 });
  assert.ok(compacted.summary, '手动压缩应成功产出摘要');
  assert.ok(!summaryPromptSeen.includes('ZZZZZZ') && !summaryPromptSeen.includes('data:image/png;base64'), '压缩摘要请求里绝不能把 base64 数据序列化进去');
  assert.equal(compacted.insight.byCategory.images, 0, '旧图所在消息被折叠进摘要后，图片 token 应同步释放');
}

// 11. 回归：模型无工具调用却以征询继续或口头预告停手时，主循环自动续跑一轮；高风险操作与正常业务提问不误触发
{
  assert.equal(detectPrematureStop('库里有 27 列。\n\n要我继续吗？'), '结尾在征询是否继续');
  assert.equal(detectPrematureStop('主数据源查完了。要我现在查吗？'), '结尾在征询是否继续');
  assert.equal(detectPrematureStop('日志已定位。\n\n接下来我先去查一下源码里的状态流转。'), '承诺下一步操作但本轮未发出工具调用');
  assert.equal(detectPrematureStop('补丁装完服务自动停了。\n\n要我现在重启服务验证吗？'), null, '高风险操作征询不得误拦');
  assert.equal(detectPrematureStop('你想把导出文件放到哪个目录？'), null, '正常业务澄清问句不得误拦');
  assert.equal(detectPrematureStop('全部修改并验证完成。'), null, '正常收尾不得误拦');

  let round = 0;
  let toolCalled = false;
  const nudgeStream: StreamChatFn = async function* ({ messages }) {
    round++;
    if (round === 1) {
      yield { content: '库里有 27 列，下一步需要查明细表。\n\n要我现在查吗？', finishReason: 'stop' };
      return;
    }
    if (round === 2) {
      assert.ok(
        messages.some((m) => typeof m.content === 'string' && m.content.includes('不要停下来征询')),
        '续跑轮必须收到自动续跑提醒',
      );
      yield { toolCalls: [{ index: 0, id: 'c1', name: 'sql_query', arguments: '{"sql":"select 1"}' }], finishReason: 'tool_calls' };
      return;
    }
    yield { content: '明细表已查完，共 1 条记录。', finishReason: 'stop' };
  };
  for await (const _ of runAgent({
    streamChat: nudgeStream,
    model: 'mock-model',
    tools: {
      getSchemas: () => [{ name: 'sql_query', description: 'query', parameters: { type: 'object', properties: {} } }],
      execute: async (_n, _a, id) => { toolCalled = true; return { tool_call_id: id, content: '1', isError: false }; },
    },
    input: [{ role: 'user', content: '查一下表结构并核对明细' }],
  })) { /* 消费完即可 */ }
  assert.equal(round, 3, '假停手后应在同一轮内自动续跑并完成工具调用');
  assert.equal(toolCalled, true, '续跑后应实际执行工具');
}

// 12. 回归：长会话历史压缩时模型输出略超旧 1600-token 阈值或严重超长，不应因「摘要超过输出预算」失败
{
  const longHistory: ChatMessage[] = [
    { role: 'user', content: '请审查并重构订单结算核心逻辑，涉及 6 个 Java 文件。' },
    { role: 'assistant', content: '已完成全部改动与 36/36 用例验证。'.repeat(1200) },
    { role: 'user', content: '继续处理下一步' },
  ];

  // 12a. 2500 字中文摘要（高于旧 1600 阈值，在合理硬上限内）：应直接完整接受，不抛错也不多发请求
  let calls = 0;
  const mediumSummary = '已修改 DraftService.java 并通过全部回归校验。'.repeat(120); // ~2640 汉字
  const mediumStream: StreamChatFn = async function* () {
    calls++;
    yield { content: mediumSummary, finishReason: 'stop' };
  };
  const mediumRes = await compactMessages(mediumStream, longHistory, [], { manual: true, windowTokens: 1_000_000 });
  assert.equal(calls, 1, '合理长度的中文摘要应一次通过，不额外重跑');
  assert.ok(mediumRes.summary?.includes('DraftService.java'), '应保留完整摘要内容');
  assert.ok(mediumRes.insight.estimatedTokens < mediumRes.beforeTokens, '压缩后 token 应明显下降');

  // 12b. 极端超长摘要（> 硬上限）：自动触发一次精简请求，精简成功后采用精简版
  let shrinkCalls = 0;
  const hugeStream: StreamChatFn = async function* () {
    shrinkCalls++;
    if (shrinkCalls === 1) {
      yield { content: '超长详细记录。\n'.repeat(2000), finishReason: 'stop' };
      return;
    }
    yield { content: '精简后摘要：DraftService 等 6 个文件已完成修改并通过 36/36 测试。', finishReason: 'stop' };
  };
  const shrunkRes = await compactMessages(hugeStream, longHistory, [], { manual: true, windowTokens: 1_000_000 });
  assert.equal(shrinkCalls, 2, '超硬上限时应自动发一次精简请求');
  assert.ok(shrunkRes.summary?.includes('精简后摘要'), '应采纳精简后的摘要');

  // 12c. 极端超长且精简也失败：降级为安全截断，仍能完成压缩而不报「摘要超过输出预算」
  let fallbackCalls = 0;
  const runawayStream: StreamChatFn = async function* () {
    fallbackCalls++;
    if (fallbackCalls === 1) {
      yield { content: '失控复读内容😀\n'.repeat(5000), finishReason: 'stop' };
      return;
    }
    throw new Error('精简请求超时');
  };
  const fallbackRes = await compactMessages(runawayStream, longHistory, [], { manual: true, windowTokens: 1_000_000 });
  assert.equal(fallbackCalls, 2, '应先尝试一次精简再降级截断');
  assert.ok(fallbackRes.summary?.includes('摘要过长已截断'), '精简失败时应降级为安全截断并附注提示');
  assert.ok(fallbackRes.insight.estimatedTokens < fallbackRes.beforeTokens, '降级截断后仍应有效缩减上下文');
}

// 13. 中途提醒提速：多批次工具执行期间收到提醒时，跳过尚未启动的后续批次并立刻将提醒与附图直达模型
{
  const executed: string[] = [];
  const pendingSteers: Array<{ text: string; images?: Array<{ url: string; label?: string }> }> = [];
  const roundSnapshots: ChatMessage[][] = [];
  let round = 0;
  const steerStream: StreamChatFn = async function* ({ messages }) {
    round++;
    roundSnapshots.push(messages.map((m) => ({ ...m, images: m.images ? [...m.images] : undefined })));
    if (round === 1) {
      // 两个写操作工具会被 DAG 拆成 2 个串行批次
      yield {
        toolCalls: [
          { index: 0, id: 'w1', name: 'write_file', arguments: '{"path":"/tmp/a.txt","content":"v1"}' },
          { index: 1, id: 'w2', name: 'write_file', arguments: '{"path":"/tmp/a.txt","content":"v2"}' },
        ],
        finishReason: 'tool_calls',
      };
      return;
    }
    yield { content: '已按中途提醒调整方案', finishReason: 'stop' };
  };

  for await (const _ of runAgent({
    streamChat: steerStream,
    model: 'mock-model',
    tools: {
      getSchemas: () => [{ name: 'write_file', description: 'write', parameters: { type: 'object', properties: {} } }],
      classifyAccess: () => ({ reads: [], writes: ['file:/tmp/a.txt'] }),
      execute: async (_n, _a, id) => {
        executed.push(id);
        if (id === 'w1') {
          pendingSteers.push({
            text: '先别写第二版，按这张原型图来',
            images: [{ url: 'data:image/png;base64,U1RF', label: '中途提醒图片: proto.png' }],
          });
        }
        return { tool_call_id: id, content: 'ok', isError: false };
      },
    },
    input: [{ role: 'user', content: '改一下文件' }],
    hasSteering: () => pendingSteers.length > 0,
    drainSteering: () => pendingSteers.splice(0),
  })) { /* 消费完即可 */ }

  assert.deepEqual(executed, ['w1'], '收到中途提醒后应跳过尚未启动的后续批次 w2');
  assert.equal(round, 2);
  const r2 = roundSnapshots[1];
  const w2Tool = r2.find((m) => m.role === 'tool' && m.tool_call_id === 'w2');
  assert.match(w2Tool?.content || '', /已跳过.*中途提醒/, '被跳过的工具调用应补齐占位回执保持协议完整');
  const bridgeImgMsg = r2.find((m) => m.role === 'user' && m.images?.some((img) => img.label === '中途提醒图片: proto.png'));
  assert.ok(bridgeImgMsg, '中途提醒附带的图片应直接随本轮送达模型，无需再调 read_image');
}

// 14. 回归：默认不设 200 轮硬上限（长程无人值守任务超过 205 轮仍可自然完成），显式传 maxRounds 时仍按上限拦截
{
  let rounds = 0;
  const longStream: StreamChatFn = async function* () {
    rounds++;
    if (rounds <= 205) {
      yield {
        toolCalls: [{ index: 0, id: `c-${rounds}`, name: 'step', arguments: JSON.stringify({ n: rounds }) }],
        finishReason: 'tool_calls',
      };
      return;
    }
    yield { content: '205 步全部完成', finishReason: 'stop' };
  };
  const events: AgentEvent[] = [];
  for await (const ev of runAgent({
    streamChat: longStream,
    model: 'mock-model',
    tools: {
      getSchemas: () => [{ name: 'step', description: 'step', parameters: { type: 'object', properties: { n: { type: 'number' } } } }],
      execute: async (_n, a, id) => ({ tool_call_id: id, content: `ok-${a.n}`, isError: false }),
    },
    input: [{ role: 'user', content: '执行长程无人值守任务' }],
  })) {
    events.push(ev);
  }
  assert.equal(rounds, 206, '默认不应在 200 轮截断长程任务');
  assert.ok(events.some((e) => e.type === 'done'), '应正常收尾 done');
  assert.ok(!events.some((e) => e.type === 'error' && e.message.includes('工具轮次预算')), '不应触发轮次预算错误');

  // 显式传 maxRounds（如 /btw 或受限子代理）仍生效
  let cappedRounds = 0;
  const cappedStream: StreamChatFn = async function* () {
    cappedRounds++;
    yield {
      toolCalls: [{ index: 0, id: `k-${cappedRounds}`, name: 'step', arguments: JSON.stringify({ n: cappedRounds }) }],
      finishReason: 'tool_calls',
    };
  };
  const cappedEvents: AgentEvent[] = [];
  // 回归：最后一轮工具执行期间收到的提醒不能在模型未收到时确认消费
  const pendingSteers: { text: string }[] = [];
  for await (const ev of runAgent({
    streamChat: cappedStream,
    model: 'mock-model',
    maxRounds: 2,
    drainSteering: () => pendingSteers.splice(0),
    tools: {
      getSchemas: () => [{ name: 'step', description: 'step', parameters: { type: 'object', properties: { n: { type: 'number' } } } }],
      execute: async (_n, a, id) => {
        if (a.n === 2) pendingSteers.push({ text: '先停一下' });
        return { tool_call_id: id, content: `ok-${a.n}`, isError: false };
      },
    },
    input: [{ role: 'user', content: '限轮测试' }],
  })) {
    cappedEvents.push(ev);
  }
  assert.deepEqual(pendingSteers, [{ text: '先停一下' }], '回归：限轮退出时保留未送达的提醒供宿主退回');
  assert.ok(!cappedEvents.some(e => e.type === 'tool_start' && e.name === 'user_steer'));
  assert.equal(cappedRounds, 2);
  assert.ok(cappedEvents.some((e) => e.type === 'error' && e.message.includes('工具轮次预算（2 轮）')));
}

// 回归：网关跨轮复用调用 ID 时，工具卡片、执行结果和后续请求必须一一对应
{
  const starts: string[] = [];
  const finishes: string[] = [];
  let round = 0;
  for await (const ev of runAgent({
    model: 'mock-model',
    input: [{ role: 'user', content: '分两轮读取' }],
    tools: { ...tools, execute: async (_, args, id) => ({ tool_call_id: id, content: String(args.id), isError: false }) },
    streamChat: async function* ({ messages }) {
      if (++round <= 2) {
        yield { toolCalls: [{ index: 0, id: 'call_0', name: 'echo_read', arguments: JSON.stringify({ id: round }) }], finishReason: 'tool_calls' };
        return;
      }
      assert.deepEqual(messages.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), starts);
      assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), starts);
      yield { content: '读取完毕', finishReason: 'stop' };
    },
  })) {
    if (ev.type === 'tool_start') starts.push(ev.id);
    if (ev.type === 'tool_done') finishes.push(ev.id);
  }
  assert.equal(starts[0], 'call_0');
  assert.equal(new Set(starts).size, 2, '回归：跨轮复用工具 ID 不能覆盖旧卡片');
  assert.deepEqual(finishes, starts);
}

// 回归：子代理 allowedTools 支持 mcp:* 与 <server>__* 通配，可通过 tool_search 加载并调用 MCP 工具，同时拒绝未授权内置工具
{
  assert.equal(isToolAllowed('tfs__tfs_get_workitem', ['read_file', 'mcp:*']), true);
  assert.equal(isToolAllowed('tfs__tfs_get_workitem', ['read_file', 'tfs__*']), true);
  assert.equal(isToolAllowed('crm__list_orders', ['read_file', 'tfs__*']), false);
  assert.equal(isToolAllowed('run_command', ['read_file', 'mcp:*']), false, 'mcp:* 不能意外放行内置工具');
  assert.equal(isToolAllowed('subagent', ['read_file', 'mcp:*']), false, 'mcp:* 不能意外放行 subagent');

  let round = 0;
  let mcpCalled = false;
  let seenImagesOnRound3 = 0;
  const subMcpRes = await runSubagent(
    { subagent_name: 'explorer', description: '查 TFS 截图', prompt: '查 1492063 附件' },
    'sub-tc-mcp',
    {
      loadDefs: () => [{ name: 'explorer', description: 'explore', tools: ['read_file', 'mcp:*'], enabled: true, prompt: 'explore', file: 'explorer.md' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* ({ messages, tools: visible }) {
          round++;
          if (round === 1) {
            assert.ok(visible.some((t) => t.name === 'tfs__tfs_get_attachment'), 'mcp:* 应暴露 tfs MCP 工具');
            assert.ok(!visible.some((t) => t.name === 'run_command'), '未授权的 run_command 不可见');
            yield {
              toolCalls: [{ index: 0, id: 'm1', name: 'tfs__tfs_get_attachment', arguments: '{"id":1492063}' }],
              finishReason: 'tool_calls',
            };
            return;
          }
          seenImagesOnRound3 = messages.reduce((sum, m) => sum + (m.images?.length ?? 0), 0);
          yield { content: '已通过 MCP 读取附件截图', finishReason: 'stop' };
        },
      }),
      tools: {
        getSchemas: () => [
          { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
          { name: 'run_command', description: 'shell', parameters: { type: 'object', properties: {} } },
          { name: 'tfs__tfs_get_attachment', description: '[tfs] 获取附件', parameters: { type: 'object', properties: {} } },
        ],
        execute: async (name, _args, id, ctx) => {
          if (!isToolAllowed(name, ctx.allowedTools)) {
            return { tool_call_id: id, content: 'denied', isError: true };
          }
          if (name === 'tfs__tfs_get_attachment') {
            mcpCalled = true;
            return {
              tool_call_id: id,
              content: '已附带 1 张图片',
              images: [{ url: 'data:image/png;base64,iVBORw0KGgo=', label: 'tfs__tfs_get_attachment#1' }],
            };
          }
          return { tool_call_id: id, content: 'ok' };
        },
      },
    },
  );
  assert.equal(mcpCalled, true, '子代理应成功调用 MCP 工具');
  assert.equal(seenImagesOnRound3, 1, 'MCP 返回的图片应透传到子代理下一轮视觉上下文');
  assert.equal(subMcpRes.isError, false);
  assert.match(subMcpRes.content, /已通过 MCP 读取附件截图/);
}

// 回归：子代理单独停止时应返回 aborted 而非 timeout 且不影响父会话 signal
{
  const parentCtrl = new AbortController();
  let registeredId = '';
  let unregistered = false;
  let doneStatus = '';
  const res = await runSubagent(
    { subagent_name: 'explorer', description: '长任务', prompt: '一直等' },
    'sub-tc-abort',
    {
      parentSignal: parentCtrl.signal,
      loadDefs: () => [{ name: 'explorer', description: 'explore', tools: ['read_file'], enabled: true, prompt: 'explore', file: 'explorer.md' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* ({ signal }) {
          await new Promise<void>((_, reject) => {
            if (signal?.aborted) return reject(new Error('aborted'));
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
          yield { content: 'unreachable' };
        },
      }),
      tools: { getSchemas: () => [], execute: async () => ({ tool_call_id: 'x', content: 'ok' }) },
      emit: (ev) => {
        if (ev.type === 'subagent_done') doneStatus = ev.status;
      },
      registerRun: (id, controls) => {
        registeredId = id;
        setTimeout(() => controls.abort(), 20);
        return () => { unregistered = true; };
      },
    },
  );
  assert.ok(registeredId.startsWith('sub-'), '应注册子代理 runId');
  assert.equal(unregistered, true, '结束后应注销控制句柄');
  assert.equal(parentCtrl.signal.aborted, false, '单独停止子代理不应取消父会话');
  assert.equal(doneStatus, 'aborted', '手动停止应标记为 aborted 而非 timeout');
  assert.equal(res.isError, true);
  assert.match(res.content, /被停止/);
}

// 回归：子代理运行中注入中途提醒应被消费并透传 user_steer
{
  const steerQueues = new Map<string, Array<{ text: string }>>();
  let round = 0;
  let sawSteerEvent = false;
  let seenSteerText = '';
  const res = await runSubagent(
    { subagent_name: 'explorer', description: '可提醒任务', prompt: '先查一下' },
    'sub-tc-steer',
    {
      loadDefs: () => [{ name: 'explorer', description: 'explore', tools: ['read_file'], enabled: true, prompt: 'explore', file: 'explorer.md' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* ({ messages }) {
          round++;
          if (round === 1) {
            yield {
              toolCalls: [{ index: 0, id: 'r1', name: 'read_file', arguments: '{}' }],
              finishReason: 'tool_calls',
            };
            return;
          }
          seenSteerText = messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
          yield { content: '已收到提醒并切换路线', finishReason: 'stop' };
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_name, _args, id) => {
          for (const q of steerQueues.values()) q.push({ text: '直接看第3版大纲' });
          return { tool_call_id: id, content: 'ok' };
        },
      },
      registerRun: (id) => {
        steerQueues.set(id, []);
        return () => { steerQueues.delete(id); };
      },
      drainSteering: (id) => {
        const q = steerQueues.get(id);
        return q && q.length ? q.splice(0) : [];
      },
      hasSteering: (id) => Boolean(steerQueues.get(id)?.length),
      emit: (ev) => {
        if (ev.type === 'subagent_event' && ev.event.type === 'tool_start' && ev.event.name === 'user_steer') {
          sawSteerEvent = true;
        }
      },
    },
  );
  assert.equal(res.isError, false, res.content);
  assert.equal(sawSteerEvent, true, '子代理应透传 user_steer 事件');
  assert.match(seenSteerText, /直接看第3版大纲/, '子代理下一轮应看到中途提醒');
}

// 回归：同会话上下文中已存在未清理的 load_skill 全文时去重避免重复灌入，被清理后重新加载
{
  const priorHistory: ChatMessage[] = [
    { role: 'user', content: '修个 bug' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'sk-old', name: 'load_skill', arguments: '{"name":"defect-fix"}' }] },
    { role: 'tool', tool_call_id: 'sk-old', content: '<skill name="defect-fix" base_dir="/tmp/defect-fix">\n# 规则全文\n</skill>' },
    { role: 'assistant', content: '第一轮修好了' },
    { role: 'user', content: '再修一个' },
  ];
  assert.ok(collectLoadedSkillsInContext(priorHistory).has('defect-fix'), '应识别未清理上下文中的已加载技能');
  const clearedHistory: ChatMessage[] = [
    ...priorHistory.slice(0, 2),
    { role: 'tool', tool_call_id: 'sk-old', content: '[旧工具结果已清理]' },
    ...priorHistory.slice(3),
  ];
  assert.equal(collectLoadedSkillsInContext(clearedHistory).has('defect-fix'), false, '已被微压缩清理的技能不能误判为仍在上下文');

  let execCalls = 0;
  let round = 0;
  let secondRoundToolContent = '';
  for await (const _ev of runAgent({
    model: 'demo',
    input: priorHistory,
    streamChat: async function* ({ messages }) {
      round++;
      if (round === 1) {
        yield {
          toolCalls: [{ index: 0, id: 'sk-dup', name: 'load_skill', arguments: JSON.stringify({ name: 'defect-fix' }) }],
          finishReason: 'tool_calls',
        };
        return;
      }
      secondRoundToolContent = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'sk-dup')?.content || '';
      yield { content: '复用已加载规则完成', finishReason: 'stop' };
    },
    tools: {
      getSchemas: () => [{ name: 'load_skill', description: 'load', parameters: { type: 'object', properties: { name: { type: 'string' } } } }],
      execute: async (_n, _a, id) => {
        execCalls++;
        return { tool_call_id: id, content: '<skill name="defect-fix">\n# 规则全文\n</skill>' };
      },
    },
  })) { /* consume */ }
  assert.equal(execCalls, 0, '上下文已存在未清理的技能全文时应直接短路，不重复执行 load_skill');
  assert.match(secondRoundToolContent, /已在当前会话上下文中/, '重复 load_skill 应返回短指路回执');
}

// 回归：PluginRegistry.getDeferredToolNames 应同时收集插件级 deferTools 与工具级 meta.deferred
{
  const reg = new PluginRegistry();
  reg.register({
    name: 'mixed-plugin',
    tools: [
      { schema: { name: 'hot_tool', description: 'hot', parameters: { type: 'object', properties: {} } }, execute: () => 'ok' },
      { schema: { name: 'cold_tool', description: 'cold', parameters: { type: 'object', properties: {} } }, meta: { deferred: true }, execute: () => 'ok' },
    ],
  });
  const deferred = reg.getDeferredToolNames();
  assert.ok(deferred.includes('cold_tool'), '工具级 meta.deferred=true 应进入延迟加载清单');
  assert.ok(!deferred.includes('hot_tool'), '未声明 deferred 的工具应保持常驻');
}

// 回归：子代理允许 load_skill 时应注入 skillsPrompt，未允许时不注入；且 tool_search 误搜 subagent / skill 给出明确纠偏提示
{
  let seenSystemWithSkill = '';
  let seenSystemNoSkill = '';
  let seenSubagentSearchHint = '';
  let seenSkillSearchHint = '';
  let round = 0;
  const skillsPrompt = '<available_skills>\n- **defect-fix**: 缺陷修复 [id: defect-fix]\n</available_skills>';
  await runSubagent(
    { subagent_name: 'general', description: '带技能子代理', prompt: '干活' },
    'sub-tc-skills',
    {
      loadDefs: () => [
        { name: 'general', description: 'g', tools: ['read_file', 'load_skill', 'mcp:*'], enabled: true, prompt: 'general', file: 'general.md' },
      ],
      skillsPrompt,
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* ({ messages }) {
          round++;
          if (round === 1) {
            seenSystemWithSkill = String(messages.find((m) => m.role === 'system')?.content || '');
            yield {
              toolCalls: [
                { index: 0, id: 'ts-sub', name: 'tool_search', arguments: JSON.stringify({ query: 'subagent code-review' }) },
                { index: 1, id: 'ts-sk', name: 'tool_search', arguments: JSON.stringify({ query: 'skill' }) },
              ],
              finishReason: 'tool_calls',
            };
            return;
          }
          seenSubagentSearchHint = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'ts-sub')?.content || '';
          seenSkillSearchHint = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'ts-sk')?.content || '';
          yield { content: 'done', finishReason: 'stop' };
        },
      }),
      tools: {
        getSchemas: () => [
          { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
          { name: 'load_skill', description: 'skill', parameters: { type: 'object', properties: {} } },
          { name: 'tfs__get', description: 'tfs', parameters: { type: 'object', properties: {} } },
        ],
        getDeferredToolNames: () => ['tfs__get'],
        execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok' }),
      },
    },
  );
  assert.match(seenSystemWithSkill, /<available_skills>/, '允许 load_skill 的子代理应收到 <available_skills>');
  assert.match(seenSubagentSearchHint, /禁止递归派生子代理/, '子代理 tool_search("subagent") 应提示禁止递归');
  assert.match(seenSkillSearchHint, /<available_skills>/, 'tool_search("skill") 应引导直接看 <available_skills> 并调 load_skill');

  await runSubagent(
    { subagent_name: 'eval', description: '无技能子代理', prompt: '评分' },
    'sub-tc-noskills',
    {
      loadDefs: () => [
        { name: 'eval', description: 'e', tools: ['read_file'], enabled: true, prompt: 'eval', file: 'eval.md' },
      ],
      skillsPrompt,
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* ({ messages }) {
          seenSystemNoSkill = String(messages.find((m) => m.role === 'system')?.content || '');
          yield { content: 'done', finishReason: 'stop' };
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_n, _a, id) => ({ tool_call_id: id, content: 'ok' }),
      },
    },
  );
  assert.doesNotMatch(seenSystemNoSkill, /<available_skills>/, '不允许 load_skill 的子代理不应白白注入 <available_skills>');
}

// 回归：buildToolSearchSchema 同时展示非 MCP 扩展工具与 MCP 服务前缀
{
  const schema = buildToolSearchSchema(3, ['jar_explore', 'tfs__get_item', 'heimdall__list']);
  assert.match(schema.description, /jar_explore/);
  assert.match(schema.description, /tfs__/);
  assert.match(schema.description, /heimdall__/);
}

// 回归：子代理运行期间应将自身 runId 透传为工具 ctx.turnId，并在结束时调用 onCleanup(runId) 回收静默浏览器等资源
{
  let toolSeenTurnId = '';
  let cleanedRunId = '';
  let round = 0;
  const res = await runSubagent(
    { subagent_name: 'general', description: '清理验证', prompt: '做完就清理' },
    'sub-tc-cleanup',
    {
      loadDefs: () => [{ name: 'general', description: 'g', tools: ['read_file'], enabled: true, prompt: 'g', file: 'g.md' }],
      createStreamChat: () => ({
        model: 'demo',
        streamChat: async function* () {
          round++;
          if (round === 1) {
            yield {
              toolCalls: [{ index: 0, id: 'r-clean', name: 'read_file', arguments: '{}' }],
              finishReason: 'tool_calls',
            };
            return;
          }
          yield { content: '完成', finishReason: 'stop' };
        },
      }),
      tools: {
        getSchemas: () => [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
        execute: async (_n, _a, id, ctx) => {
          toolSeenTurnId = ctx.turnId || '';
          return { tool_call_id: id, content: 'ok' };
        },
      },
      onCleanup: (runId) => { cleanedRunId = runId; },
    },
  );
  assert.equal(res.isError, false, res.content);
  assert.ok(toolSeenTurnId.startsWith('sub-'), '子代理工具应收到唯一的 sub-xxx turnId');
  assert.equal(cleanedRunId, toolSeenTurnId, 'onCleanup 应使用与工具 turnId 一致的 runId 回收资源');
}

console.log('✓ @paw/kernel standalone tests passed');

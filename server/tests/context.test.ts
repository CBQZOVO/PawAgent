import assert from 'node:assert/strict';
import type { ChatMessage } from '@paw/shared';
import { compactMessages, inspectContext } from '../src/agent/context.js';
import type { streamChat } from '../src/gateway/client.js';

const cfg = { baseUrl: '', apiKey: '', model: '' };
const originalWindow = process.env.PAW_CONTEXT_WINDOW_TOKENS;
const call = (id: string): ChatMessage => ({ role: 'assistant', content: '', tool_calls: [{ id, name: 'read', arguments: '{}' }] });
const result = (id: string, content: string): ChatMessage => ({ role: 'tool', content, tool_call_id: id });
try {
  process.env.PAW_CONTEXT_WINDOW_TOKENS = '800';
  const estimate = inspectContext([{ role: 'user', content: '问题' }], [], ['data:image/...']);
  assert.equal(estimate.windowTokens, 1_000_000);
  // 压缩触发线取「硬窗口 80%」与「软预算 128K」的较小值：软预算才是真正起作用的那条线
  assert.equal(estimate.budgetTokens, 128_000);
  assert.equal(estimate.thresholdTokens, 128_000);
  assert.equal(estimate.estimatedTokens, estimate.byCategory.dialog + 1024);

  // 7 类分项拆分：<available_skills> + <selected_skills> → skills；call_api + srv__tool → mcp；各项之和严格等于 estimatedTokens
  const detailed = inspectContext(
    [
      { role: 'system', content: '系统人设\n<available_skills>\n- demo: 描述\n</available_skills>' },
      { role: 'user', content: '<selected_skills>\n<skill name="demo">完整技能指令内容</skill>\n</selected_skills>\n\n帮我执行' },
      call('t1'),
      result('t1', '工具返回结果文本'),
    ],
    [
      { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
      { name: 'call_api', description: 'conn', parameters: { type: 'object', properties: {} } },
      { name: 'harbor__list', description: 'mcp', parameters: { type: 'object', properties: {} } },
    ],
  );
  assert.ok(detailed.byCategory.system > 0);
  assert.ok(detailed.byCategory.skills > 0);
  assert.ok(detailed.byCategory.dialog > 0);
  assert.ok(detailed.byCategory.toolResult > 0);
  assert.ok(detailed.byCategory.agentTools > 0);
  assert.ok(detailed.byCategory.mcp > 0);
  assert.equal(
    Object.values(detailed.byCategory).reduce((a, b) => a + b, 0),
    detailed.estimatedTokens,
    'byCategory 7 项之和必须严格等于 estimatedTokens',
  );
  const messages: ChatMessage[] = [
    { role: 'system', content: '原始规则' }, { role: 'user', content: '最新问题' },
    call('a'), result('a', '文件内容😀'.repeat(150_001)), call('b'), result('b', '新结果'),
  ];
  let requests = 0;
  const stream: typeof streamChat = async function* (_, input, tools) {
    assert.deepEqual(tools, []);
    assert.ok(inspectContext(input, []).estimatedTokens <= 800_000);
    if (requests++) assert.ok(input[1].content.includes('记录摘要'));
    yield { content: '记录摘要', finishReason: 'stop' };
  };
  const compact = await compactMessages(cfg, messages, [], { stream });
  assert.ok(requests > 1);
  assert.deepEqual(compact.messages, [...messages.slice(0, 2), { role: 'assistant', content: compact.summary }, ...messages.slice(4)]);
  assert.equal(compact.cut, 4);
  assert.ok(compact.insight.estimatedTokens < compact.beforeTokens);
  assert.equal((await compactMessages(cfg, messages, [], { historyEnd: 3, stream })).messages, messages);
  const interrupted: typeof streamChat = async function* () { yield { content: '半截摘要' }; };
  assert.equal((await compactMessages(cfg, messages, [], { stream: interrupted })).messages, messages);
  const abort = new AbortController();
  const cancelled: typeof streamChat = async function* () { abort.abort(); yield { content: '片段', finishReason: 'stop' }; };
  await assert.rejects(compactMessages(cfg, messages, [], { signal: abort.signal, stream: cancelled }), { name: 'AbortError' });
  const failing: typeof streamChat = async function* () { throw new Error('断网'); };
  const failed = await compactMessages(cfg, messages, [], { stream: failing });
  assert.equal(failed.messages, messages);
  assert.equal(failed.failure, '断网');
  await assert.rejects(compactMessages(cfg, messages, [], { manual: true, stream: failing }), /断网/);
  await assert.rejects(compactMessages(cfg, messages, [], { manual: true, stream: interrupted }), /缺少结束标记/);
  const empty: typeof streamChat = async function* () { yield { finishReason: 'stop' }; };
  await assert.rejects(compactMessages(cfg, messages, [], { manual: true, stream: empty }), /空摘要/);
  const short: ChatMessage[] = [{ role: 'user', content: '任务' }, { role: 'assistant', content: '旧记录'.repeat(60) }, { role: 'user', content: '继续' }];
  assert.equal((await compactMessages(cfg, short, [], { stream })).messages, short);
  requests = 0;
  assert.equal((await compactMessages(cfg, short, [], { manual: true, historyEnd: 2, stream })).cut, 2);
  const boundary = short.map(message => ({ ...message }));
  boundary[2].content += '字'.repeat(127_999 - inspectContext(boundary, []).estimatedTokens);
  assert.equal((await compactMessages(cfg, boundary, [], { stream })).messages, boundary);
  boundary[2].content += '字';
  requests = 0;
  assert.equal((await compactMessages(cfg, boundary, [], { stream })).cut, 2);
  const noGain: typeof streamChat = async function* () { yield { content: '历史摘要'.repeat(20), finishReason: 'stop' }; };
  const tiny: ChatMessage[] = [{ role: 'user', content: '旧' }, { role: 'user', content: '新' }];
  assert.equal((await compactMessages(cfg, tiny, [], { manual: true, stream: noGain })).messages, tiny);

  // 回归：上下文超过软预算（128K）就必须自动压缩，不能一直等到硬窗口的 80%
  // （实测线上 5 天一次都没压缩过，上下文一路涨到 290K，首字等待被拖到 100s+）
  {
    let budgetSummaries = 0;
    const budgetStream: typeof streamChat = async function* () {
      budgetSummaries++;
      yield { content: '历史摘要正文', finishReason: 'stop' };
    };
    const history = (repeats: number): ChatMessage[] => [
      { role: 'user', content: '最初的任务' },
      { role: 'assistant', content: '历史记录'.repeat(repeats) },
      { role: 'user', content: '最新指令' },
    ];
    const under = history(20_000);   // ≈80K tokens
    const over = history(40_000);    // ≈160K tokens
    assert.ok(inspectContext(under, []).estimatedTokens < 128_000, '样本必须落在软预算之下');
    assert.ok(inspectContext(over, []).estimatedTokens > 128_000, '样本必须落在软预算之上');

    const underResult = await compactMessages(cfg, under, [], { stream: budgetStream });
    assert.equal(underResult.summary, undefined, '未超软预算时不应触发压缩');
    assert.equal(budgetSummaries, 0, '未超软预算时不应调用摘要模型');

    const overResult = await compactMessages(cfg, over, [], { stream: budgetStream });
    assert.ok(overResult.summary, '超过软预算必须触发压缩');
    assert.equal(budgetSummaries, 1, '压缩应只调用一次摘要模型');
    assert.ok(overResult.insight.estimatedTokens < overResult.beforeTokens, '压缩后上下文必须变小');

    // 软预算可用环境变量覆盖（PAW_CONTEXT_BUDGET_TOKENS），且压缩后返回的 insight 必须保留该预算值
    process.env.PAW_CONTEXT_BUDGET_TOKENS = '1000';
    try {
      const tuned = await compactMessages(cfg, under, [], { stream: budgetStream });
      assert.ok(tuned.summary, 'PAW_CONTEXT_BUDGET_TOKENS 调低后应立刻触发压缩');
      assert.equal(tuned.insight.budgetTokens, 1000, '回归：压缩后 insight 不能丢掉自定义 budgetTokens');
      assert.equal(tuned.insight.thresholdTokens, 1000, '回归：压缩后 insight.thresholdTokens 必须与自定义预算一致');
    } finally {
      delete process.env.PAW_CONTEXT_BUDGET_TOKENS;
    }

    // 回归：微压缩若只把上下文压到触发线的 85%~100% 之间，不应短路，而应直接做完整摘要避免贴线反复抖动打碎缓存
    process.env.PAW_CONTEXT_BUDGET_TOKENS = '2000';
    try {
      const hoverMsgs: ChatMessage[] = [
        { role: 'user', content: '任务开始' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'old-1', name: 'read_file', arguments: '{}' }] },
        { role: 'tool', tool_call_id: 'old-1', content: '旧结果'.repeat(160) },
        ...Array.from({ length: 5 }, (_, i): ChatMessage[] => [
          { role: 'assistant', content: '', tool_calls: [{ id: `recent-${i}`, name: 'read_file', arguments: '{}' }] },
          { role: 'tool', tool_call_id: `recent-${i}`, content: '近结果'.repeat(120) },
        ]).flat(),
        { role: 'user', content: '继续' },
      ];
      const hoverBefore = inspectContext(hoverMsgs, []).estimatedTokens;
      assert.ok(hoverBefore > 2000, `前置条件：样本应超过 2000（实际 ${hoverBefore}）`);
      let hoverSummaries = 0;
      const hoverRes = await compactMessages(cfg, hoverMsgs, [], {
        stream: async function* () { hoverSummaries++; yield { content: '完整摘要', finishReason: 'stop' }; },
      });
      assert.equal(hoverSummaries, 1, '微压缩未能压到 85% 以下时应走完整摘要');
      assert.ok(hoverRes.summary, '应返回完整摘要而非仅贴线微压缩');
    } finally {
      delete process.env.PAW_CONTEXT_BUDGET_TOKENS;
    }
  }
  console.log('context tests passed');
} finally {
  if (originalWindow === undefined) delete process.env.PAW_CONTEXT_WINDOW_TOKENS;
  else process.env.PAW_CONTEXT_WINDOW_TOKENS = originalWindow;
}

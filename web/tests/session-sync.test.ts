// 启动合并测试：服务端为真相源，本地新建保留，已删会话不复活。
// 运行：pnpm --filter @paw/web test
import ts from 'typescript';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AgentHud from '../src/components/AgentHud.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { messageText, type ContentBlock, type Session, type ViewMessage } from '@paw/shared';
import { applyEventsToMessage, applyToolDone, createEventBuffer, interleavePermissionAsks, isSubagentSessionRunning, mergeSessions, resolveSubagentCardVisible, stopRunningSubagents, visibleSubagentSteps } from '../src/lib/session-sync.js';
import { browserTabAfterClose } from '../src/components/BrowserPanel.js';
import { formatMessageTime, formatMessageTimeFull } from '../src/lib/tool-execution.js';
import { resolveStickOnScroll } from '../src/hooks/useStickToBottom.js';
import { lastMessageModel, loadLastModel, loadSessionModels, resolvePreferredModel, resolveRewindModel, resolveSessionModel, saveLastModel, saveSessionModels } from '../src/lib/store.js';
import { computeFloatingMenuPosition } from '../src/lib/floating-menu.js';
import { parseToolSearchOutput } from '../src/lib/tool-search-view.js';

let pass = 0;
const test = (label: string, fn: () => void) => {
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};
const s = (id: string): Session => ({ id, title: id, messages: [], updatedAt: 1 });

const hud = (message: ViewMessage, running: boolean) => renderToStaticMarkup(createElement(AgentHud, { message, running }));

test('happy：Agent HUD 按本轮工具块统计并行调用、子代理耗时和最新清单', () => {
  const m = applyEventsToMessage({ id: 'm', role: 'assistant', ts: Date.now(), content: [] }, [
    { type: 'tool_start', id: 't1', name: 'todo_write', args: { todos: [{ content: '旧清单', status: 'in_progress' }] } },
    { type: 'tool_done', id: 't1', name: 'todo_write', ok: true, output: 'ok' },
    { type: 'tool_start', id: 't2', name: 'todo_write', args: { todos: [{ content: '读需求', status: 'completed' }, { content: '写测试', status: 'in_progress' }] } },
    { type: 'tool_done', id: 't2', name: 'todo_write', ok: true, output: 'ok' },
    { type: 'subagent_start', id: 'a', name: '探查', agentName: 'general', task: 'x' },
    { type: 'subagent_start', id: 'b', name: '审查', agentName: 'code-review', task: 'y' },
    { type: 'subagent_done', id: 'a', status: 'completed', seconds: 65, rounds: 1, summary: 'ok' },
  ]);
  const html = hud(m, true);
  assert.match(html, /<details class="agent-hud"><summary/);
  assert.match(html, /工具 4/);
  assert.match(html, /todo_write × 2/);
  assert.match(html, /子代理 2/);
  assert.match(html, /已完成 1m5s/);
  assert.match(html, /运行中 约 \d+s/);
  assert.match(html, /任务 1\/2/);
  assert.match(html, /进行中：写测试/);
  assert.doesNotMatch(html, /旧清单/);
  assert.match(hud({ ...m, todos: undefined }, true), /任务 1\/2/);
});

test('回归：Agent HUD 排除 user_steer 合成提醒', () => {
  const html = hud({ id: 'm', role: 'assistant', ts: 1, content: [
    { type: 'tool-call', id: 's', name: 'user_steer', ok: true },
    { type: 'tool-call', id: 'r', name: 'read_file', ok: true },
  ] }, false);
  assert.match(html, /本轮工具 1 次/);
  assert.doesNotMatch(html, /user_steer/);
});

test('回归：Agent HUD 排除被拒绝和未确认的清单，回放保留最近成功清单', () => {
  const m = applyEventsToMessage({ id: 'm', role: 'assistant', ts: Date.now(), content: [] }, [
    { type: 'tool_start', id: 't1', name: 'todo_write', args: { todos: [{ content: '有效任务', status: 'in_progress' }] } },
    { type: 'tool_done', id: 't1', name: 'todo_write', ok: true, output: 'ok' },
    { type: 'tool_start', id: 't2', name: 'todo_write', args: { todos: [{ content: '拒绝任务', status: 'in_progress' }] } },
    { type: 'tool_done', id: 't2', name: 'todo_write', ok: false, output: 'error' },
  ]);
  for (const snapshot of [m, { ...m, todos: undefined }]) {
    assert.match(hud(snapshot, true), /进行中：有效任务/);
    assert.doesNotMatch(hud(snapshot, true), /拒绝任务/);
  }
  assert.doesNotMatch(hud({ ...m, content: m.content.slice(1) }, true), /任务/);
  assert.match(hud({ ...m, content: [] }, true), /任务 0\/1/);
  const pending = applyEventsToMessage(m, [
    { type: 'tool_start', id: 't3', name: 'todo_write', args: { todos: [{ content: '待确认', status: 'in_progress' }] } },
  ]);
  assert.match(hud(pending, true), /进行中：有效任务/);
});

test('Agent HUD：终态优先于滞后的运行标记，缺少开始事件不猜耗时，空轮无历史数据', () => {
  const m: ViewMessage = { id: 'm', role: 'assistant', ts: 1, content: [
    { type: 'tool-call', name: 'subagent', id: 't', subagent: { id: 'a', name: '探查', agentName: 'general', status: 'running', steps: [] } },
  ] };
  assert.doesNotMatch(hud(m, true), /约 /);
  const html = hud({ ...m, stopped: true, durationMs: 3210 }, true);
  assert.match(html, /已停止 · 耗时 3s/);
  assert.match(html, /未返回结果/);
  assert.doesNotMatch(html, /运行中|run-status-dot/);
  assert.match(hud({ ...m, error: 'err' }, true), /出错/);
  assert.equal(hud({ ...m, id: 'next', content: [] }, false), '');
});

test('两边都有 → 服务端版本胜出', () => {
  const server = [{ ...s('a'), title: '服务端标题' }];
  const local = [s('a')];
  const merged = mergeSessions(server, local, new Set());
  assert.equal(merged.length, 1);
  assert.equal(merged[0].title, '服务端标题');
});

test('启动竞态：拉取完成前新建的会话不丢', () => {
  const server = [s('old')];
  const local = [s('fresh'), s('old')]; // fresh 是拉取返回前用户刚建的
  const merged = mergeSessions(server, local, new Set(['fresh']));
  assert.deepEqual(merged.map((x) => x.id), ['fresh', 'old']);
});

test('服务端已删除的会话：旧缓存不得复活', () => {
  const server = [s('a')];
  const local = [s('ghost'), s('a')]; // ghost 只存在于旧缓存
  const merged = mergeSessions(server, local, new Set());
  assert.deepEqual(merged.map((x) => x.id), ['a']);
});

test('成功拉到空列表 → 如实清空（除本次新建）', () => {
  const merged = mergeSessions([], [s('ghost'), s('fresh')], new Set(['fresh']));
  assert.deepEqual(merged.map((x) => x.id), ['fresh']);
});

test('并行子代理共用 tool_call id：外层 tool_done 不得覆盖对方卡片正文', () => {
  const blocks: ContentBlock[] = [
    { type: 'tool-call', id: 'same-id', name: 'subagent', summary: '探模块 A', subagent: { id: 'sub-a', name: '探模块 A', agentName: 'code-explorer', status: 'running', steps: [] } },
    { type: 'tool-call', id: 'same-id', name: 'subagent', summary: '探模块 B', subagent: { id: 'sub-b', name: '探模块 B', agentName: 'code-explorer', status: 'running', steps: [] } },
  ];
  const next = applyToolDone(blocks, { type: 'tool_done', id: 'same-id', name: 'subagent', ok: true, output: '模块 B 的结论（后完成）' });
  const a = next[0] as Extract<ContentBlock, { type: 'tool-call' }>;
  assert.equal(a.output, undefined, '第一张卡片正文不能被覆盖');
  assert.equal(a.ok, true, '状态仍要更新');
});

test('普通工具：tool_done 照常写 output', () => {
  const blocks: ContentBlock[] = [{ type: 'tool-call', id: 't1', name: 'read_file', summary: '读文件' }];
  const next = applyToolDone(blocks, { type: 'tool_done', id: 't1', name: 'read_file', ok: true, output: '内容' });
  assert.equal((next[0] as Extract<ContentBlock, { type: 'tool-call' }>).output, '内容');
});

test('applyEventsToMessage：并行子代理乱序到达 subagent_start 时按 toolCallId 精确归位，内部步骤按 id 配对', () => {
  const init: ViewMessage = { id: 'm1', role: 'assistant', content: [], ts: 1 };
  const updated = applyEventsToMessage(init, [
    { type: 'reasoning', delta: '先拆两个探查' },
    { type: 'text', delta: '开始' },
    { type: 'text', delta: '并行探查：' },
    { type: 'tool_start', id: 'call-1', name: 'subagent', summary: '探后端' },
    { type: 'tool_start', id: 'call-2', name: 'subagent', summary: '探前端' },
    // 第二个子代理先返回 subagent_start：不能错挂到第一张卡片上
    { type: 'subagent_start', id: 'sub-2', toolCallId: 'call-2', name: '探前端', agentName: 'code-explorer', task: 'web' },
    { type: 'subagent_start', id: 'sub-1', toolCallId: 'call-1', name: '探后端', agentName: 'code-explorer', task: 'server' },
    // 子代理内部并行两个同名 read_file，第二个先失败返回
    { type: 'subagent_event', id: 'sub-1', event: { type: 'tool_start', id: 'in-1', name: 'read_file', summary: '读 a.ts' } },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'tool_start', id: 'in-2', name: 'read_file', summary: '读 b.ts' } },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'tool_done', id: 'in-2', name: 'read_file', ok: false, output: 'err' } },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'tool_done', id: 'in-1', name: 'read_file', ok: true, output: 'ok' } },
    { type: 'subagent_done', id: 'sub-2', status: 'completed', summary: '前端结论', seconds: 2, rounds: 1 },
    { type: 'subagent_done', id: 'sub-1', status: 'completed', summary: '后端结论', seconds: 3, rounds: 2 },
  ]);

  assert.equal(updated.content[0]?.type, 'reasoning');
  if (updated.content[0]?.type === 'reasoning') assert.equal(updated.content[0].text, '先拆两个探查');
  assert.equal(updated.content[1]?.type, 'text');
  if (updated.content[1]?.type === 'text') assert.equal(updated.content[1].text, '开始并行探查：');
  const card1 = updated.content[2] as Extract<ContentBlock, { type: 'tool-call' }>;
  const card2 = updated.content[3] as Extract<ContentBlock, { type: 'tool-call' }>;
  assert.equal(card1.subagent?.id, 'sub-1', 'call-1 应绑定 sub-1');
  assert.equal(card2.subagent?.id, 'sub-2', 'call-2 应绑定 sub-2');
  assert.equal(card1.output, '后端结论');
  assert.equal(card2.output, '前端结论');
  assert.equal(card1.subagent?.steps[0]?.ok, true, 'in-1 应保持成功');
  assert.equal(card1.subagent?.steps[1]?.ok, false, 'in-2 应精确标记失败');
});

test('回归：子代理超出 40 步后，已裁掉的工具结果不能误标同名步骤', () => {
  const init: ViewMessage = { id: 'm', role: 'assistant', content: [], ts: 1 };
  const updated = applyEventsToMessage(init, [
    { type: 'subagent_start', id: 'sub', name: '探查', agentName: 'code-explorer', task: 'x' },
    ...Array.from({ length: 41 }, (_, i) => ({
      type: 'subagent_event', id: 'sub', event: { type: 'tool_start', id: String(i), name: 'read_file', summary: '读文件' },
    } as const)),
    { type: 'subagent_event', id: 'sub', event: { type: 'tool_done', id: '0', name: 'read_file', ok: false, output: 'err' } },
    { type: 'subagent_event', id: 'sub', event: { type: 'tool_done', id: '2', name: 'read_file', ok: true, output: 'ok' } },
  ]);
  const card = updated.content[0];
  assert.ok(card.type === 'tool-call' && card.subagent);
  assert.equal(card.subagent.steps.length, 40);
  assert.equal(card.subagent.steps[0].id, '1');
  assert.equal(card.subagent.steps[0].ok, undefined, '已裁掉的调用 0 不能把调用 1 标为失败');
  assert.equal(card.subagent.steps[1].ok, true);
});

test('回归：子代理连续思考不逐条提交，工具边界立即按序提交且不重复刷新', () => {
  const batches: string[][] = [];
  const buffer = createEventBuffer(batch => batches.push(batch.map(ev =>
    ev.type === 'subagent_event' && ev.event.type === 'reasoning' ? ev.event.delta : ev.type)));
  buffer.push({ type: 'text', delta: '主回答' });
  const parts = Array.from({ length: 20 }, (_, i) => String(i));
  for (const delta of parts) buffer.push({ type: 'subagent_event', id: 'sub', event: { type: 'reasoning', delta } });
  assert.equal(batches.length, 0, '思考增量不能抢先冲刷同一帧的正文');
  buffer.push({ type: 'tool_start', id: 't', name: 'read_file', summary: '读文件' });
  assert.deepEqual(batches, [['text', parts.join(''), 'tool_start']], '同一子代理连续增量只需更新一次卡片');
  buffer.flush();
  assert.equal(batches.length, 1);
});

test('回归：并行子代理按来源和类型分别合并，结束时刷新尾段', () => {
  const batches: string[][] = [];
  const buffer = createEventBuffer(batch => batches.push(batch.map(ev =>
    ev.type === 'subagent_event' && (ev.event.type === 'reasoning' || ev.event.type === 'text')
      ? `${ev.id}:${ev.event.type}:${ev.event.delta}` : ev.type)));
  buffer.push({ type: 'subagent_event', id: 'a', event: { type: 'text', delta: '甲' } });
  buffer.push({ type: 'subagent_event', id: 'a', event: { type: 'text', delta: '乙' } });
  buffer.push({ type: 'subagent_event', id: 'b', event: { type: 'text', delta: '丙' } });
  buffer.push({ type: 'subagent_event', id: 'b', event: { type: 'reasoning', delta: '丁' } });
  buffer.push({ type: 'done' });
  assert.deepEqual(batches, [['a:text:甲乙', 'b:text:丙', 'b:reasoning:丁', 'done']]);
});

// 回归：子代理的思考过程（reasoning）必须作为独立步骤进卡片，且与工具步骤按顺序交错
// （此前 runSubagent 的 forward 白名单只放行 text/tool_start/tool_done，reasoning 被丢弃，
//   子代理在界面上只剩一串工具调用，看起来像不思考只会无脑铺开搜索）
test('回归：子代理 reasoning 事件进卡片并与工具步骤按顺序交错', () => {
  const init: ViewMessage = { id: 'm1', role: 'assistant', content: [], ts: 1 };
  const updated = applyEventsToMessage(init, [
    { type: 'tool_start', id: 'call-1', name: 'subagent', summary: '探边界' },
    { type: 'subagent_start', id: 'sub-1', toolCallId: 'call-1', name: '探边界', agentName: 'code-explorer', task: 'x' },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'reasoning', delta: '先看整体结构，' } },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'reasoning', delta: '再定位工具实现。' } },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'tool_start', id: 'in-1', name: 'list_dir', summary: '列根目录' } },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'tool_done', id: 'in-1', name: 'list_dir', ok: true, output: 'ok' } },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'reasoning', delta: '目录已清楚，够用了。' } },
    { type: 'subagent_done', id: 'sub-1', status: 'completed', summary: '结论', seconds: 1, rounds: 2 },
  ]);
  const card = updated.content[0] as Extract<ContentBlock, { type: 'tool-call' }>;
  const steps = card.subagent?.steps ?? [];
  assert.deepEqual(steps.map((s) => s.kind), ['reasoning', 'tool', 'reasoning'], '思考与工具按发生顺序交错');
  assert.equal(steps[0].text, '先看整体结构，再定位工具实现。', '连续 reasoning 合并成一段');
  assert.equal(steps[1].tool, 'list_dir');
  assert.equal(steps[1].ok, true);
  assert.equal(steps[2].text, '目录已清楚，够用了。', '工具之后的思考另起一段，不与前一段合并');
});

test('回归：子代理正文（text）步骤也保留，不被丢弃', () => {
  const init: ViewMessage = { id: 'm1', role: 'assistant', content: [], ts: 1 };
  const updated = applyEventsToMessage(init, [
    { type: 'tool_start', id: 'call-1', name: 'subagent', summary: '探' },
    { type: 'subagent_start', id: 'sub-1', toolCallId: 'call-1', name: '探', agentName: 'code-explorer', task: 'x' },
    { type: 'subagent_event', id: 'sub-1', event: { type: 'text', delta: '我先看结构。' } },
    { type: 'subagent_done', id: 'sub-1', status: 'completed', summary: '结论', seconds: 1, rounds: 1 },
  ]);
  const card = updated.content[0] as Extract<ContentBlock, { type: 'tool-call' }>;
  assert.equal(card.subagent?.steps[0]?.kind, 'text');
  assert.equal(card.subagent?.steps[0]?.text, '我先看结构。');
});

test('回归：子代理完成后末尾与结论摘要重复的 text 步骤不重复渲染，中间旁白仍保留', () => {
  const steps = [
    { kind: 'text' as const, text: '先查看目录结构' },
    { kind: 'tool' as const, id: 't1', tool: 'list_dir', text: '列目录', ok: true },
    { kind: 'text' as const, text: '最终结论：一切正常' },
  ];
  assert.deepEqual(
    visibleSubagentSteps(steps, '最终结论：一切正常', false).map((s) => s.text),
    ['先查看目录结构', '列目录'],
  );
  // 运行中仍实时展示所有步骤
  assert.equal(visibleSubagentSteps(steps, '', true).length, 3);
});

test('applyEventsToMessage：思考与正文按事件顺序交错，连续思考合并', () => {
  const init: ViewMessage = { id: 'm1', role: 'assistant', content: [], ts: 1 };
  const updated = applyEventsToMessage(init, [
    { type: 'text', delta: '先说结论。' },
    { type: 'reasoning', delta: '再想想边界' },
    { type: 'reasoning', delta: '条件。' },
    { type: 'text', delta: '补一段正文。' },
    { type: 'reasoning', delta: '最后检查一下。' },
  ]);
  assert.deepEqual(updated.content.map((b) => b.type), ['text', 'reasoning', 'text', 'reasoning']);
  if (updated.content[1].type === 'reasoning') assert.equal(updated.content[1].text, '再想想边界条件。');
  assert.equal(messageText(updated), '先说结论。\n\n补一段正文。', '思考不能混进正文/模型历史');
});

test('widget 事件落成消息块，widget_update 按 id 增量更新且不污染正文', () => {
  const init: ViewMessage = { id: 'm1', role: 'assistant', content: [], ts: 1 };
  const updated = applyEventsToMessage(init, [
    { type: 'widget', id: 'w1', widgetId: 'chart:card', data: { n: 1 }, connectionCode: 'crm' },
    { type: 'widget', id: 'w1', widgetId: 'chart:card', data: { n: 99 } }, // 同 id 重复发射不建两张卡
    { type: 'widget_update', id: 'w1', data: { n: 2 }, status: 'ready' },
    { type: 'text', delta: '已完成' },
  ]);
  assert.equal(updated.content.length, 2);
  const b = updated.content[0];
  assert.equal(b.type, 'widget');
  if (b.type === 'widget') {
    assert.deepEqual(b.data, { n: 2 });
    assert.equal(b.status, 'ready');
    assert.equal(b.connectionCode, 'crm');
  }
  if (updated.content[1].type === 'text') assert.equal(updated.content[1].text, '已完成');
  assert.equal(messageText(updated), '已完成', '部件数据不能进正文/模型历史');
});

test('done 后未显式 ready 的部件自动收尾', () => {
  const init: ViewMessage = { id: 'm1', role: 'assistant', content: [], ts: 1 };
  const updated = applyEventsToMessage(init, [
    { type: 'widget', id: 'w1', widgetId: 'chart:card' },
    { type: 'done' },
  ]);
  const b = updated.content[0];
  assert.equal(b.type, 'widget');
  if (b.type === 'widget') assert.equal(b.status, 'ready');
});

test('widget_update 找不到块时静默忽略', () => {
  const init: ViewMessage = { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hi' }], ts: 1 };
  const updated = applyEventsToMessage(init, [{ type: 'widget_update', id: 'ghost', data: 1 }]);
  assert.equal(updated.content.length, 1);
});

test('回归：重开会话要恢复该会话上次选的模型', () => {
  const g = globalThis as unknown as { localStorage?: Storage };
  const prev = g.localStorage;
  const mem = new Map<string, string>();
  g.localStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  } as Storage;
  try {
    saveSessionModels({ s1: 'glm-4.7', s2: 'deepseek-v3' });
    assert.deepEqual(loadSessionModels(), { s1: 'glm-4.7', s2: 'deepseek-v3' });
    // 模型从网关列表里挑：记住的仍在用就恢复；已下线就回退，不让选择器挂空模型
    assert.equal(resolveSessionModel(loadSessionModels().s1, ['glm-4.7', 'deepseek-v3'], 'deepseek-v3'), 'glm-4.7');
    assert.equal(resolveSessionModel('retired-model', ['glm-4.7', 'deepseek-v3'], 'deepseek-v3'), 'deepseek-v3');
  } finally {
    if (prev) g.localStorage = prev;
    else delete g.localStorage;
  }
});

test('回归：重开 Agent 冷启动与切换历史会话时记住上次使用的模型，不回退到列表第一个', () => {
  const g = globalThis as unknown as { localStorage?: Storage };
  const prev = g.localStorage;
  const mem = new Map<string, string>();
  g.localStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  } as Storage;
  try {
    const available = ['first-model', 'claude-sonnet', 'deepseek-v3'];
    const pinned = { model: 'claude-sonnet', modelChannel: 'B / 原值' };
    saveLastModel(pinned);
    saveSessionModels({ old: pinned.model, current: pinned, auto: { model: pinned.model } });
    assert.deepEqual(loadSessionModels().auto, { model: pinned.model });
    assert.deepEqual(loadLastModel(), pinned);
    assert.deepEqual(loadSessionModels().current, pinned);
    const options = ['A', pinned.modelChannel].map((group) => ({ id: pinned.model, group }));
    assert.equal(resolvePreferredModel([loadSessionModels().old, pinned], options, ''), pinned.model);
    assert.deepEqual(resolvePreferredModel([pinned], options, ''), pinned);
    saveLastModel('claude-sonnet');
    assert.equal(loadLastModel(), 'claude-sonnet');

    // 冷启动（无 activeId、无 currentModel）：优先恢复上次选的全局模型，不选列表第一个
    assert.equal(
      resolvePreferredModel([undefined, undefined, '', loadLastModel(), 'first-model'], available, available[0]),
      'claude-sonnet',
    );
    // 上次全局模型已下线 → 再回退到网关默认/列表第一个
    assert.equal(
      resolvePreferredModel([undefined, undefined, '', 'retired', 'first-model'], available, available[0]),
      'first-model',
    );

    // 切到旧会话（localStorage 里没记过，但历史消息里有 model）：从最后一条带 model 的消息恢复
    const history: ViewMessage[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], ts: 1 },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], ts: 2, model: 'first-model' },
      { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'ok2' }], ts: 3, model: 'deepseek-v3' },
    ];
    assert.equal(lastMessageModel(history), 'deepseek-v3');
    assert.equal(
      resolvePreferredModel([undefined, lastMessageModel(history), 'claude-sonnet', loadLastModel()], available, available[0]),
      'deepseek-v3',
    );
    // 若用户已为该会话显式改选新模型（saved），优先于历史消息模型
    assert.equal(
      resolvePreferredModel(['claude-sonnet', lastMessageModel(history), 'first-model', loadLastModel()], available, available[0]),
      'claude-sonnet',
    );
    // 模型列表尚未加载完（available 为空）时保持现状不误改
    assert.equal(
      resolvePreferredModel(['deepseek-v3'], [], 'claude-sonnet'),
      'claude-sonnet',
    );
  } finally {
    if (prev) g.localStorage = prev;
    else delete g.localStorage;
  }
});

test('回归：停止后编辑气泡并切换模型/渠道重发时必须使用新选模型，而不是沿用原消息旧模型', () => {
  const originalMsg = { model: 'glm-5.3-flash', modelChannel: '渠道A' };
  // 切换为新模型时，不得被原消息里的 glm-5.3-flash 覆盖
  assert.deepEqual(
    resolveRewindModel({ model: 'gpt-6.3-astra' }, originalMsg),
    { model: 'gpt-6.3-astra' },
  );
  // 同模型切换渠道时也必须使用新渠道
  assert.deepEqual(
    resolveRewindModel({ model: 'glm-5.3-flash', modelChannel: '渠道B' }, originalMsg),
    { model: 'glm-5.3-flash', modelChannel: '渠道B' },
  );
  // 仅当当前未选中任何模型时才回退到原消息模型
  assert.deepEqual(
    resolveRewindModel({ model: '' }, originalMsg),
    { model: 'glm-5.3-flash', modelChannel: '渠道A' },
  );
});

test('回归：侧栏底部会话菜单高度超过剩余视口时自动向上翻转，不裁切末尾的删除按钮', () => {
  // 模拟 9 项会话菜单（实际高 380px），按钮距底部仅剩 280px（此前写死 240px 误判为放得下而向下裁切）
  const flipped = computeFloatingMenuPosition(
    { top: 492, bottom: 520, right: 240 },
    { width: 180, height: 380 },
    { width: 1200, height: 800 },
  );
  assert.equal(flipped.top, 492 - 4 - 380, '下方放不下且上方放得下时应贴按钮上方展开');
  assert.ok(flipped.top >= 8 && flipped.top + 380 <= 800 - 8, '菜单整体必须完整落在视口内');

  // 下方空间充足时正常向下展开
  const down = computeFloatingMenuPosition(
    { top: 100, bottom: 128, right: 240 },
    { width: 180, height: 380 },
    { width: 1200, height: 800 },
  );
  assert.equal(down.top, 132);

  // 极矮视口上下都放不下时，钳制在视口内避免顶出或底出
  const cramped = computeFloatingMenuPosition(
    { top: 200, bottom: 228, right: 240 },
    { width: 180, height: 380 },
    { width: 1200, height: 320 },
  );
  assert.equal(cramped.top, 8);
});

test('happy：tool_search 输出解析拆分 MCP 服务名、剥离重复前缀并忽略尾部 SOP 块', () => {
  const sample = [
    '已加载 2 个新工具（共命中 2 个，下一轮可直接调用）：',
    '- heimdall__deployment_create: [heimdall] 按 YAML 创建 Deployment。',
    '- k8s_get: 查询集群资源',
    '',
    '<devops-k8s-sop>',
    '排查 Pod 问题按顺序：k8s_get → k8s_describe',
    '</devops-k8s-sop>',
  ].join('\n');
  const parsed = parseToolSearchOutput(sample);
  assert.equal(parsed.loadedCount, 2);
  assert.equal(parsed.matchedCount, 2);
  assert.equal(parsed.items.length, 2);
  assert.deepEqual(parsed.items[0], {
    fullName: 'heimdall__deployment_create',
    server: 'heimdall',
    displayName: 'deployment_create',
    description: '按 YAML 创建 Deployment。',
  });
  assert.deepEqual(parsed.items[1], {
    fullName: 'k8s_get',
    server: undefined,
    displayName: 'k8s_get',
    description: '查询集群资源',
  });

  const empty = parseToolSearchOutput('未找到与「foo」匹配的延迟工具（共 29 个延迟工具可用）。');
  assert.equal(empty.matchedCount, 0);
  assert.equal(empty.items.length, 0);
  assert.match(empty.emptyMessage ?? '', /未找到/);
});

test('回归：权限卡插在触发它的工具块后面，不被后续工具顶到底部', () => {
  const blocks = [
    { id: 't1', name: '先写文件' },
    { id: 't2', name: '待授权操作' },
    { id: 't3', name: '后续查询' },
  ];
  const ordered = interleavePermissionAsks(blocks, [{ toolCallId: 't2', id: 'ask1' }]);
  assert.deepEqual(ordered.map((x) => x.kind === 'block' ? x.block.name : `ASK:${x.asks.map((a) => a.id).join()}`), [
    '先写文件', '待授权操作', 'ASK:ask1', '后续查询',
  ]);
  // 找不到对应工具块的卡仍要兜底显示，不能丢
  const orphan = interleavePermissionAsks(blocks, [{ toolCallId: 'gone', id: 'ask2' }]);
  assert.equal(orphan[orphan.length - 1].kind, 'asks');
});

// 回归：内置浏览器关闭最后一个标签时必须收起右侧面板
// （此前 closeTab 只清 tabs，面板留在原地显示空态，占着右侧区域；文件预览面板早已按 onClosePanel 模式修过）
test('回归：关闭最后一个网页标签时通知宿主收起面板，关非末尾标签时不通知', () => {
  const tabs = [
    { id: 'a', dedupeKey: 'http://a', url: 'http://a', title: 'A', history: ['http://a'], index: 0 },
    { id: 'b', dedupeKey: 'http://b', url: 'http://b', title: 'B', history: ['http://b'], index: 0 },
  ];
  // 关掉一个还剩别的：正常切 active，不收面板
  const mid = browserTabAfterClose(tabs, 'a', 'a');
  assert.deepEqual(mid.next.map((t) => t.id), ['b']);
  assert.equal(mid.nextActiveId, 'b', '关掉当前标签应切到相邻标签');
  assert.equal(mid.shouldClosePanel, false, '还有标签时不能收面板');

  // 关掉的不是当前标签：active 不变
  const other = browserTabAfterClose(tabs, 'b', 'a');
  assert.deepEqual(other.next.map((t) => t.id), ['a']);
  assert.equal(other.nextActiveId, 'a');
  assert.equal(other.shouldClosePanel, false);

  // 关掉最后一个：通知宿主收面板
  const last = browserTabAfterClose([tabs[0]], 'a', 'a');
  assert.deepEqual(last.next, []);
  assert.equal(last.nextActiveId, '');
  assert.equal(last.shouldClosePanel, true, '最后一个标签关闭必须收起面板');
});

// 回归：SSO 页面在新标签页里粘贴 URL 打开仍是未登录。
// 根因是 partition（persist:conn-xxx）只跟着 request 走，新建标签页不带 partition 就退回默认 session，
// cookie / localStorage / sessionStorage 全读不到。新标签页与页面内弹窗都必须继承 partition。
test('回归：新建标签页与 target=_blank 弹窗标签必须继承 partition，否则 SSO 登录态丢失', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/components/BrowserPanel.tsx', import.meta.url)), 'utf-8');

  // 新标签页继承当前标签的 partition
  assert.match(
    src,
    /const newTab = \(\) => \{[\s\S]*?partition: active\?\.partition/,
    'newTab 必须继承当前标签的 partition，否则新标签页丢失 SSO 登录态',
  );

  // 弹窗标签：按来源 webContents id 找回归属标签并继承 partition
  assert.match(src, /const openPopupTab = useCallback/, '必须有 openPopupTab 处理页面内 target=_blank / window.open');
  assert.match(
    src,
    /getWebContentsId\?\.\(\) === tabId[\s\S]*?openPopupTab\(url, source \? source\.partition : active\?\.partition\)/,
    '弹窗标签必须按来源 tabId 继承 partition，且普通页弹窗不误串 SSO partition',
  );

  // 回归：React 18 会剥离 <webview allowpopups /> 的布尔属性，导致 Electron 静默吞掉所有弹窗
  // （连主进程 setWindowOpenHandler 都不触发）；必须以字符串 'true' 传入。
  assert.match(
    src,
    /<webview[^>]*allowpopups=\{'true' as unknown as boolean\}/,
    'webview 的 allowpopups 必须传字符串 true，否则 React 18 会剥离该属性导致无法打开新窗口/Tab',
  );

  // Electron 33 的 <webview> 已无 new-window 事件，不能再监听它（永远不触发）
  assert.doesNotMatch(src, /'new-window'/, 'Electron 33 已移除 webview 的 new-window 事件，不应再监听');
});

// 主路径：工具栏「控制台」按钮能拉起抽屉，结构与「改包」抽屉一致。
test('主路径：控制台按钮可拉起底部抽屉，与改包抽屉互斥', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/components/BrowserPanel.tsx', import.meta.url)), 'utf-8');

  assert.match(src, /const canConsole = isDesktop && typeof desktop\(\)\?\.consoleList === 'function'/, '必须按 consoleList 能力决定按钮是否显示');
  assert.match(src, /onClick=\{\(\) => \{ setConsoleOpen\(\(v\) => !v\); setInterceptOpen\(false\); \}\}/, '点控制台必须切换抽屉并收起改包抽屉');
  assert.match(src, /<BrowserConsoleDrawer[\s\S]*?wcId=\{activeWcId\}/, '抽屉必须挂载并传入当前 tab 的 webContents id');

  // 抽屉组件本身：拉取、过滤、清空能力齐全
  const drawer = readFileSync(fileURLToPath(new URL('../src/components/BrowserConsoleDrawer.tsx', import.meta.url)), 'utf-8');
  assert.match(drawer, /api\.consoleList\(wcId, \{ limit: 100, level, pattern/, '抽屉必须按当前级别与关键字拉取日志');
  assert.match(drawer, /api\.consoleList\(wcId, \{ clear: true \}\)/, '抽屉必须支持清空');
  assert.match(drawer, /className="bp-ic-drawer"/, '抽屉沿用改包抽屉的容器样式');
});

// 回归：抽屉拖拽粘连（0374f82 修过改包抽屉）。console 抽屉是后加的，容易漏掉同一套防粘措施，
// 鼠标滑进 webview 后松手会丢 mouseup，面板粘在拖拽态拉不动。四个要点必须齐全：
// body 加 paw-resizing-v（配合 CSS 禁用 webview 指针事件）、buttons 位兜底、window.blur、卸载清理。
test('回归：console 抽屉拖拽必须带齐防粘连四项（paw-resizing-v / buttons 兜底 / blur / 卸载清理）', () => {
  const drawer = readFileSync(fileURLToPath(new URL('../src/components/BrowserConsoleDrawer.tsx', import.meta.url)), 'utf-8');

  // 1. 拖拽期间给 body 加类，配合 CSS `body.paw-resizing-v webview { pointer-events: none }` 防 webview 吞事件
  assert.match(drawer, /document\.body\.classList\.add\('paw-resizing-v'\)/, '拖拽必须加 paw-resizing-v 让 CSS 禁用 webview 指针事件');
  assert.match(drawer, /document\.body\.classList\.remove\('paw-resizing-v'\)/, '结束拖拽必须移除 paw-resizing-v，否则鼠标一直禁用');

  // 2. mouseup 丢失时靠 buttons 位兜底退出拖拽态
  assert.match(drawer, /\(ev\.buttons & 1\) === 0\) \{ stop\(\); return; \}/, '必须靠 buttons 位兜底，否则松手后粘在拖拽态');

  // 3. 窗口失焦也要收尾
  assert.match(drawer, /window\.addEventListener\('blur', stop\)/, '窗口失焦必须结束拖拽');
  assert.match(drawer, /window\.removeEventListener\('blur', stop\)/, '收尾必须摘掉 blur 监听');

  // 4. 组件卸载时清理，避免 body 类与监听悬挂
  assert.match(drawer, /const resizeCleanupRef = useRef/, '必须有 resizeCleanupRef 存收尾函数');
  assert.match(drawer, /useEffect\(\(\) => \(\) => resizeCleanupRef\.current\?\.\(\), \[\]\)/, '卸载时必须执行收尾');
  assert.match(drawer, /if \(e\.button !== 0\) return;/, '只响应左键，避免右键菜单触发拖拽');

  // CSS 侧的 webview 指针事件禁用对竖向拖拽同样生效
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  assert.match(css, /body\.paw-resizing-v webview,\s*body\.paw-resizing-v iframe \{ pointer-events: none !important; \}/, '竖向拖拽时必须禁用 webview/iframe 指针事件');
});

// 回归：内置浏览器工具栏必须暴露独立网页缩放控件并订阅 onBrowserZoom，
// 否则用户无法单独缩放 <webview> 内部页面。
test('回归：BrowserPanel 工具栏支持独立网页缩放并同步缩放百分比', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/components/BrowserPanel.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  assert.match(src, /const canZoom = isDesktop && typeof desktop\(\)\?\.browserZoom === 'function'/);
  assert.match(src, /bridge\.onBrowserZoom/);
  assert.match(src, /className="bp-zoom-group"/);
  assert.match(src, /className="bp-zoom-reset"/);
  assert.match(src, /一键还原网页缩放为 100%/);
  assert.match(css, /\.bp-zoom-group\s*\{/);
  assert.match(css, /\.bp-zoom-reset\s*\{/);
});

// 回归：子代理运行中点击折叠按钮必须能收起卡片
// （此前 SubagentCard 写死 `const visible = open || running`，导致运行中点击折叠无效）
test('回归：子代理运行中点击头部可正常折叠与再展开', () => {
  // 默认态：运行中自动展开，完成后自动收起
  assert.equal(resolveSubagentCardVisible(null, true), true);
  assert.equal(resolveSubagentCardVisible(null, false), false);
  // 运行中手动点收起：必须立刻折叠
  assert.equal(resolveSubagentCardVisible(false, true), false);
  // 运行中再点展开：恢复展开
  assert.equal(resolveSubagentCardVisible(true, true), true);
  // 结束后手动展开/收起同样正常
  assert.equal(resolveSubagentCardVisible(true, false), true);
  assert.equal(resolveSubagentCardVisible(false, false), false);

  const src = readFileSync(fileURLToPath(new URL('../src/components/tool-cards/SubagentCard.tsx', import.meta.url)), 'utf-8');
  assert.match(src, /resolveSubagentCardVisible\(userOpen, running\)/, 'SubagentCard 必须使用 resolveSubagentCardVisible 决定展开态');
  assert.doesNotMatch(src, /open\s*\|\|\s*running/, '不能写死 open || running 阻断运行中折叠');
});

test('子代理运行中支持点开查看完整过程并识别实时运行态', () => {
  const parent: Session = {
    id: 'p1',
    title: '主会话',
    updatedAt: 1,
    messages: [{
      id: 'a1',
      role: 'assistant',
      ts: 1,
      content: [
        { type: 'tool-call', id: 'tc1', name: 'subagent', summary: '复核', subagent: { id: 'sub-run', name: '复核', agentName: 'code-review', status: 'running', steps: [] } },
        { type: 'tool-call', id: 'tc2', name: 'subagent', summary: '完成', subagent: { id: 'sub-done', name: '完成', agentName: 'code-review', status: 'completed', steps: [] } },
      ],
    }],
  };
  assert.equal(isSubagentSessionRunning('sub-run', parent, true), true, '运行中的子代理应判定为 live');
  assert.equal(isSubagentSessionRunning('sub-done', parent, true), false, '已完成的并行子代理不应误判为 live');
  assert.equal(isSubagentSessionRunning('sub-run', parent, false), false, '父会话停止后子代理不再 live');

  const cardSrc = readFileSync(fileURLToPath(new URL('../src/components/tool-cards/SubagentCard.tsx', import.meta.url)), 'utf-8');
  assert.match(cardSrc, /\{!summary && onOpenSession &&/, '运行中底部状态条也应显示查看完整过程按钮');
});

// 回归：隐藏内置浏览器或切换其他侧栏菜单时，不能卸载 BrowserPanel 导致已开标签页全部丢失
test('回归：隐藏内置浏览器或切换菜单时保持 BrowserPanel 挂载不关闭标签页', () => {
  const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8');
  assert.match(appSrc, /const \[browserMounted, setBrowserMounted\] = useState\(false\);/, '首次打开后应通过 browserMounted 保活 BrowserPanel');
  assert.match(appSrc, /style=\{page === 'chat' \? undefined : \{ display: 'none' \}\}/, '切到其他侧栏菜单时应通过 display:none 隐藏 chat-layout 而不是卸载');
  assert.match(appSrc, /style=\{browserOpen \? \(browserModal \? undefined : \{ display: 'contents' \}\) : \{ display: 'none' \}\}/, '隐藏浏览器面板时应通过 display:none 保活标签页');
});

// 回归：父会话手动停止时，仍在运行的子代理卡片必须同步标为 aborted，避免落库后永久卡在 status=running
test('回归：停止主会话时将运行中的子代理卡片收敛为 aborted，已完成的不受影响', () => {
  const blocks: ContentBlock[] = [
    { type: 'tool-call', id: 'tc1', name: 'subagent', summary: '探查', subagent: { id: 'sub-1', name: '探查', agentName: 'code-explorer', status: 'running', steps: [] } },
    { type: 'tool-call', id: 'tc2', name: 'subagent', summary: '复核', ok: true, subagent: { id: 'sub-2', name: '复核', agentName: 'code-review', status: 'completed', steps: [] } },
  ];
  const next = stopRunningSubagents(blocks);
  assert.equal(next[0].type === 'tool-call' && next[0].subagent?.status, 'aborted', '运行中的子代理应标为 aborted');
  assert.equal(next[0].type === 'tool-call' && next[0].ok, false);
  assert.equal(next[1].type === 'tool-call' && next[1].subagent?.status, 'completed', '已完成的子代理状态保持不变');
});

test('回归：查看后台运行中的派生并行会话时按 allRunningIds 展示运行态、定时拉取最新消息并支持输入框与侧栏一键停止', () => {
  const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8');
  const sideSrc = readFileSync(fileURLToPath(new URL('../src/components/Sidebar.tsx', import.meta.url)), 'utf-8');
  assert.match(appSrc, /const viewingBgRunning = Boolean\(active && bgRunningIds\.has\(active\.id\) && !runningIds\.has\(active\.id\)\);/);
  assert.match(appSrc, /const viewingLiveRemote = viewingRunningSubagent \|\| viewingBgRunning;/);
  assert.match(appSrc, /const activeStreaming = allRunningIds\.has\(activeId\) \|\| viewingRunningSubagent;/);
  assert.match(appSrc, /streaming=\{activeStreaming && gi === msgTotal - 1 && m\.role === 'assistant'\}/);
  assert.match(appSrc, /busy=\{allRunningIds\.has\(activeId\)\}/);
  assert.match(appSrc, /stopSessionApi\(sid\)/);
  assert.match(sideSrc, /task-stop-btn/);
});

test('回归：查看运行中的子代理会话时应展示生成中标识，工具卡片和底部状态条不误判为已停止', () => {
  const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8');
  assert.match(appSrc, /const activeStreaming = allRunningIds\.has\(activeId\) \|\| viewingRunningSubagent;/);
  assert.match(appSrc, /streaming=\{activeStreaming && gi === msgTotal - 1 && m\.role === 'assistant'\}/);
  assert.match(appSrc, /<AgentHud[^>]*running=\{activeStreaming\}/);
  assert.match(appSrc, /viewingRunningSubagent && lastMessage\?\.role !== 'assistant'/);
});

test('happy：每轮对话常驻显示具体时间，当天显示 HH:mm，跨天显示 YYYY-MM-DD HH:mm', () => {
  const now = new Date(2026, 11, 18, 10, 0, 0).getTime();
  const sameDay = new Date(2026, 11, 18, 9, 3, 5).getTime();
  const prevDay = new Date(2026, 11, 17, 22, 15, 9).getTime();
  assert.equal(formatMessageTime(sameDay, now), '09:03');
  assert.equal(formatMessageTime(prevDay, now), '2026-12-17 22:15');
  assert.equal(formatMessageTimeFull(sameDay), '2026-12-18 09:03:05');
  assert.equal(formatMessageTime(0, now), '');
  const cssSrc = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  const userMetaRule = cssSrc.split('\n.user-meta {')[1]?.split('}')[0] ?? '';
  assert.doesNotMatch(userMetaRule, /opacity:\s*0/, '用户消息时间所在 .user-meta 应常驻显示，不再默认透明隐藏');
});

test('回归：不 hover 时用户消息时间应贴齐右边，按钮组不能靠占位把时间顶离右边缘', () => {
  const cssSrc = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  const actionsRule = cssSrc.split('\n.user-meta-actions {')[1]?.split('}')[0] ?? '';
  // 只用 opacity:0 隐藏时按钮仍占宽度，时间右边会留一段空位；display:none 才完全不生成盒子
  assert.match(actionsRule, /display:\s*none/, '按钮组默认应 display:none，不占位');
  assert.doesNotMatch(actionsRule, /opacity:\s*0/, '不能只靠 opacity:0 隐藏：那样按钮仍占宽度');
  const hoverRule = cssSrc.split('\n.user-bubble-wrap:hover .user-meta-actions,')[1]?.split('}')[0] ?? '';
  assert.match(hoverRule, /display:\s*inline-flex/, 'hover/聚焦时按钮组应显示出来');
});

test('回归：点开子代理再返回主会话时，切会话保护窗口屏蔽伪 scroll，确保同步并持续滚到底部', () => {
  // 模拟从子代理切回长主会话：scrollHeight 突增而 scrollTop 仍在顶部，保护窗口内不能把 stick 置为 false
  const guarded = resolveStickOnScroll({ scrollHeight: 12000, scrollTop: 0, clientHeight: 800 }, true, true);
  assert.equal(guarded.ignored, true);
  assert.equal(guarded.stick, true, 'reset 保护窗口内的伪 scroll 不得打断粘底');
  assert.equal(guarded.away, false);
  // 保护窗口结束后用户真正上翻才退出粘底
  const userUp = resolveStickOnScroll({ scrollHeight: 12000, scrollTop: 4000, clientHeight: 800 }, false, true);
  assert.equal(userUp.ignored, false);
  assert.equal(userUp.stick, false);
  assert.equal(userUp.away, true);
  // 接线检查：reset 同步置底并开启保护窗口，App 用 useLayoutEffect 在绘制前触发 reset
  const hookSrc = readFileSync(fileURLToPath(new URL('../src/hooks/useStickToBottom.ts', import.meta.url)), 'utf-8');
  const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8');
  assert.match(hookSrc, /resettingRef\.current = true/);
  assert.match(hookSrc, /if \(el\) el\.scrollTop = el\.scrollHeight/);
  assert.match(appSrc, /useLayoutEffect\(\(\) => \{\s*bottom\.reset\(\);\s*setLoadedFrom\(null\);[\s\S]*?\}, \[activeId\]\)/);
});

test('回归：Electron 冷启动限制单实例并先展示 Loading 窗口再等 server 就绪', () => {
  const mainSrc = readFileSync(fileURLToPath(new URL('../../desktop/src/main.cjs', import.meta.url)), 'utf-8');
  assert.match(mainSrc, /app\.requestSingleInstanceLock\(\)/, '必须启用单实例锁防止连点 Dock 弹出多个应用');
  assert.match(mainSrc, /app\.on\('second-instance'/, '重复启动时应聚焦已有窗口');
  const loadingIdx = mainSrc.indexOf('startupLoadingHtml()');
  const startServerIdx = mainSrc.indexOf('await startServer(');
  assert.ok(loadingIdx > 0 && startServerIdx > loadingIdx, '应先创建窗口并加载 Loading 页，再等待 server 启动');
  assert.match(mainSrc, /if \(creatingWindow\) return creatingWindow;/, '防止启动期间并发重入创建多窗口');
  assert.match(mainSrc, /app\.on\('activate',\s*\(\)\s*=>\s*\{[\s\S]*?if \(!app\.isReady\(\)\) return;/, '回归：macOS 冷启动连点 Dock 时 activate 早于 ready 触发不得提前调用 screen/BrowserWindow');
  assert.match(mainSrc, /creatingWindow = \(async \(\) => \{\s*await app\.whenReady\(\);/, 'createWindow 内部兜底等待 app.whenReady()');
});

test('happy：对话内消息支持单条与多选删除，全链路接线完整', () => {
  const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8');
  const rowSrc = readFileSync(fileURLToPath(new URL('../src/components/MessageRow.tsx', import.meta.url)), 'utf-8');
  const clientSrc = readFileSync(fileURLToPath(new URL('../src/api/client.ts', import.meta.url)), 'utf-8');

  // 单条：hover 出的删除按钮 → 确认弹窗 → 删除接口
  assert.match(rowSrc, /className="user-act danger" onClick=\{onDelete\} title="删除此消息"/, '用户消息应有单条删除入口');
  assert.match(rowSrc, /className="action-btn danger" onClick=\{onDelete\} title="删除此回复"/, '助手回复应有单条删除入口');
  assert.match(rowSrc, /Boolean\(a\.onDelete\) === Boolean\(b\.onDelete\)/, 'memo 比较必须纳入 onDelete，否则按钮状态不刷新');
  assert.match(appSrc, /onDelete=\{!activeStreaming \? \(\) => setDeleteMsgsAsk\(\{ sid: active\.id, messageIds: \[m\.id\] \}\) : undefined\}/,
    '单条删除应在流式期间禁用，其余时候走确认弹窗');
  // 多选：底部操作条删除已选
  assert.match(appSrc, /onClick=\{\(\) => setDeleteMsgsAsk\(\{ sid: active\.id, messageIds: \[\.\.\.selectedMsgIds\] \}\)\}/,
    '多选模式应能删除已选消息');
  assert.match(appSrc, /disabled=\{selectedMsgIds\.size === 0 \|\| activeStreaming \|\| deleteMsgsBusy \|\| pdfExportBusy\}/,
    '运行中或无选中时删除按钮应禁用');
  // 确认后必须落库并退出多选
  assert.match(appSrc, /const \{ session: updated, deletedCount \} = await deleteSessionMessagesApi\(sid, messageIds\);/);
  assert.match(appSrc, /setSessions\(\(prev\) => prev\.map\(\(s\) => \(s\.id === sid \? updated : s\)\)\);/, '删除后应用服务端返回的会话覆盖本地');
  assert.match(appSrc, /if \(msgSelectMode\) exitMsgSelectMode\(\);/, '删除成功后应退出多选模式');
  assert.match(clientSrc, /\/api\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/messages\/delete/, '前端应调用删除接口');
});

test('回归：删除消息接口漏导入运行态守卫会让整条路由 500', () => {
  const indexSrc = readFileSync(fileURLToPath(new URL('../../server/src/index.ts', import.meta.url)), 'utf-8');
  assert.match(indexSrc, /import \{[^}]*\bisSpawnedSessionRunning\b[^}]*\} from '\.\/spawn\.js';/,
    '删除路由引用的 isSpawnedSessionRunning 必须从 spawn.js 导入，否则运行期 ReferenceError → 500');
  assert.match(indexSrc, /if \(isSpawnedSessionRunning\(id\) \|\| activeSteerQueues\.has\(id\) \|\| hasPendingApproval\(id\)\)/,
    '运行中或有未决审批时必须 409 拦住，否则会把正在等待裁决的工具块删掉');
});

test('回归：中断待发期间追加提醒或触发旧点击会丢失另一条排队消息', () => {
  const src = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const steer = src.slice(src.indexOf('const steerQueued ='), src.indexOf('const interruptSendQueued ='));
  const prop = src.match(/onSteerQueued=\{([^}]+)\}/)![1];
  const pending = new Map<string, object>();
  const popped: string[] = [];
  const render = runInNewContext(ts.transpile(`
    (function render(activeId) {
      ${steer}
      return (${prop});
    })
  `, { target: ts.ScriptTarget.ES2022 }), {
    pendingInterruptSendRef: { current: pending },
    popQueuedItem: (sid: string, id: string) => { popped.push(`${sid}:${id}`); },
  });
  const staleClick = render('s');
  pending.set('s', { id: 'b' });
  staleClick('a');
  assert.deepEqual(popped, [], '旧点击不能出队');
  assert.equal(render('s'), undefined, '等待解锁时隐藏提醒入口');
  render('other')('c');
  pending.delete('s');
  render('s')('a');
  assert.deepEqual(popped, ['other:c', 's:a']);
});

test('回归：同一会话连续中断发送会弹出第二条并覆盖待发消息', () => {
  const src = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const send = src.slice(src.indexOf('const interruptSendQueued ='), src.indexOf('const editQueued ='));
  assert.match(send, /if \(pendingInterruptSendRef\.current\.has\(sid\)\) return;\s*const item = popQueuedItem\(sid, id\);/, '同会话已有待发消息时必须在出队前返回');
});

test('回归：中断后停止会话时控制器已移除，未消费消息仍应只恢复一次到队首', () => {
  const src = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const stop = src.slice(src.indexOf('const stopSessionById ='), src.indexOf('const stop = () =>'));
  const beforeCtrl = stop.split('if (ctrl)')[0];
  assert.match(beforeCtrl, /const pending = pendingInterruptSendRef\.current\.get\(sid\);\s*if \(pending\) \{\s*pendingInterruptSendRef\.current\.delete\(sid\);/, '先取走 pending，重复停止不能再次恢复');
  assert.match(beforeCtrl, /setQueues\(\(prev\) => \{\s*const next = new Map\(prev\);\s*next\.set\(sid, \[pending, \.\.\.\(next\.get\(sid\) \|\| \[\]\)\]\);/, '按最新队列恢复整条消息');
});

test('回归：中断等待旧流解锁时两处仍可停止，重复停止只恢复一次且解锁后不误发', () => {
  const src = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const section = (start: string, end: string) => {
    const i = src.indexOf(start);
    const j = src.indexOf(end, i);
    assert.ok(i >= 0 && j > i, start);
    return src.slice(i, j);
  };
  // 执行 App 的真实事件和消费逻辑，只替换 React 调度，手动控制旧流解锁时机。
  const callbacks = [
    section('const interruptSendQueued =', '/** 从队列点编辑'),
    section('const stopSessionById =', 'const stop = () =>'),
    section('useEffect(() => {\n    if (pendingInterruptSendRef', '// eslint-disable-next-line react-hooks/exhaustive-deps'),
    '});',
  ].join('\n');
  const sidebar = section('<Sidebar', 'waitingPermIds={').match(/runningIds=\{([^}]+)\}/)![1];
  const composer = section('<Composer\n', 'model={model}').match(/busy=\{([^}]+)\}/)![1];
  const display = src.match(/const stoppableIds = [^;]+;/)?.[0] ?? '';
  const code = ts.transpile(`
    let drain;
    function useEffect(fn) { drain = fn; }
    function setRunningIds(fn) { runningIds = fn(runningIds); }
    ${callbacks}
    interruptSendQueued('b');
    drain();
    function visible() {
      const allRunningIds = runningIds;
      const activeStreaming = allRunningIds.has(activeId);
      ${display}
      return [${composer}, (${sidebar}).has(activeId)];
    }
    check(...visible(), true);
    if (cancel) {
      stopSessionById(activeId);
      stopSessionById(activeId);
      check(...visible(), false);
    }
    dispatchingIdsRef.current.clear();
    drain(); drain();
    check(...visible(), false);
  `, { target: ts.ScriptTarget.ES2022 });
  for (const cancel of [true, false]) {
    const a = { text: 'a' }, b = { text: 'b' };
    let queue = new Map([['s', [a, b]]]);
    const sent: string[] = [];
    const noop = () => {};
    const ref = <T,>(current: T) => ({ current });
    runInNewContext(code, {
      cancel, activeId: 's', runningIds: new Set(['s']), bgRunningIds: new Set(),
      dispatchingIdsRef: ref(new Set(['s'])), abortMap: ref(new Map([['s', new AbortController()]])),
      pendingInterruptSendRef: ref(new Map()), autoDrainIdsRef: ref(new Set()), manualStopRef: ref(new Set()),
      useCallback: (fn: Function) => fn,
      markStreamStopped: noop, syncBackgroundSessions: noop, setInterruptSendTick: noop, modelChoice: noop,
      popQueuedItem: () => queue.get('s')!.pop(), setQueues: (fn: Function) => { queue = fn(queue); },
      dispatch: (text: string) => sent.push(text),
      check: (composer: boolean, sidebar: boolean, expected: boolean) => {
        assert.equal(composer, expected, 'Composer 停止入口');
        assert.equal(sidebar, expected, 'Sidebar 停止入口');
      },
    });
    assert.deepEqual(Array.from(queue.get('s')!), cancel ? [b, a] : [a]);
    assert.deepEqual(sent, cancel ? [] : ['b']);
  }
});

console.log(`\n${pass} 通过`);

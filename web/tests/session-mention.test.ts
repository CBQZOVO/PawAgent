import assert from 'node:assert/strict';
import type { ViewMessage } from '@paw/shared';
import {
  filterSessionCandidates,
  findAtSessionTrigger,
  fuzzyMatchIndices,
  type SessionOption,
} from '../src/lib/session-mention';
import { toChatMessages } from '../src/lib/store';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('findAtSessionTrigger 在行首、空格后、中文后与附件占位符后正常触发', () => {
  assert.deepEqual(findAtSessionTrigger('@'), { atOffset: 0, query: '' });
  assert.deepEqual(findAtSessionTrigger('帮我参考 @登录'), { atOffset: 5, query: '登录' });
  assert.deepEqual(findAtSessionTrigger('参考@oauth'), { atOffset: 2, query: 'oauth' });
  assert.deepEqual(findAtSessionTrigger('\0@接口'), { atOffset: 1, query: '接口' });
});

test('findAtSessionTrigger 不会对邮箱、附件占位符或带空格的文本误触发', () => {
  assert.equal(findAtSessionTrigger('alice@example.com'), null);
  assert.equal(findAtSessionTrigger('@"report.pdf"'), null);
  assert.equal(findAtSessionTrigger('@skill:git'), null);
  assert.equal(findAtSessionTrigger('@image:a.png'), null);
  assert.equal(findAtSessionTrigger('@登录 后续问题'), null);
});

test('filterSessionCandidates 排除当前会话与子代理会话，按未归档优先且时间倒序', () => {
  const sessions: SessionOption[] = [
    { id: 'cur', title: '当前会话', updatedAt: 9000 },
    { id: 'sub', title: '子代理探查', updatedAt: 8000, source: 'subagent' },
    { id: 'arch', title: '登录老会话', updatedAt: 7000, archived: true },
    { id: 's1', title: '登录接口联调', updatedAt: 5000, workspace: '/repo/paw' },
    { id: 's2', title: 'OAuth 登录改造', updatedAt: 6000, workspace: '/repo/auth' },
  ];
  const all = filterSessionCandidates(sessions, '', 'cur');
  assert.deepEqual(all.map((s) => s.id), ['s2', 's1', 'arch']);

  const byWs = filterSessionCandidates(sessions, 'paw', 'cur');
  assert.deepEqual(byWs.map((s) => s.id), ['s1']);
});

test('回归：@会话支持跳字模糊搜索、按匹配度排序且默认展示超过 12 条历史会话', () => {
  const many: SessionOption[] = Array.from({ length: 25 }, (_, i) => ({
    id: `sess-${i + 1}`,
    title: i === 20 ? '完善派生会话实时同步与通知点击直达' : `常规会话 ${i + 1}`,
    updatedAt: 1000 + i,
    workspace: '/repo/paw',
  }));
  // 默认不再截断在 12 条，25 条全部可选
  const all = filterSessionCandidates(many, '', 'other');
  assert.equal(all.length, 25);

  // 跳字模糊搜索命中第 21 条
  const fuzzy = filterSessionCandidates(many, '派生同步', 'other');
  assert.equal(fuzzy[0]?.id, 'sess-21');
  assert.deepEqual(fuzzyMatchIndices('完善派生会话实时同步', '派生同步'), [2, 3, 8, 9]);

  // 也支持按会话 ID 匹配
  const byId = filterSessionCandidates(many, 'sess-21', 'other');
  assert.equal(byId[0]?.id, 'sess-21');
});

test('toChatMessages 在历史用户消息上保留引用会话 ID 锚点，最后一条留给服务端注入', () => {
  const msgs: ViewMessage[] = [
    {
      id: 'u1',
      role: 'user',
      ts: 1,
      content: [{ type: 'text', text: '参考 @「登录接口联调」' }],
      referencedSessions: [{ sessionId: 'sess-1', title: '登录接口联调' }],
    },
    {
      id: 'a1',
      role: 'assistant',
      ts: 2,
      content: [{ type: 'text', text: '好的，我看完了。' }],
    },
    {
      id: 'u2',
      role: 'user',
      ts: 3,
      content: [{ type: 'text', text: '再查一下里面的报错码' }],
    },
  ];
  const out = toChatMessages(msgs);
  assert.ok(out[0].content.includes('session_id=sess-1'));
  assert.ok(!out[2].content.includes('session_id=sess-1'));
});

test('回归：@引用会话只保留普通对话，排除定时任务与子代理会话', () => {
  const sessions: SessionOption[] = [
    { id: 'cur', title: '当前会话', updatedAt: 9000 },
    { id: 'task-1', title: '每日工作日志汇总', updatedAt: 8900, source: 'task' },
    { id: 'task-2', title: '记忆自动整理', updatedAt: 8800, source: 'task' },
    { id: 'sub-1', title: '子代理探查', updatedAt: 8700, source: 'subagent' },
    { id: 'sub-2', title: '旧版子代理', updatedAt: 8600, parentId: 'cur' },
    { id: 'chat-1', title: '登录接口联调', updatedAt: 8500, workspace: '/repo/paw' },
  ];
  const all = filterSessionCandidates(sessions, '', 'cur');
  assert.deepEqual(all.map((s) => s.id), ['chat-1']);
  // 即使按定时任务标题关键词搜索也不会混入候选列表
  assert.deepEqual(filterSessionCandidates(sessions, '工作日志', 'cur'), []);
  assert.deepEqual(filterSessionCandidates(sessions, '记忆', 'cur'), []);
});

console.log(`\nsession-mention: ${pass}/${total} passed`);

import assert from 'node:assert/strict';
import type { ViewMessage } from '@paw/shared';
import {
  filterSessionCandidates,
  findAtSessionTrigger,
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

console.log(`\nsession-mention: ${pass}/${total} passed`);

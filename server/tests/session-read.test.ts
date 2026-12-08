// @会话 引用注入与 read_session 工具单测
import assert from 'node:assert/strict';
import type { Session } from '@paw/shared';
import { buildReferencedSessionsBlock, executeReadSession } from '../src/tools/session-read.js';
import { composeChatMessages } from '../src/chat-input.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const shortSession: Session = {
  id: 'sess-short',
  title: '登录接口联调',
  workspace: '/repo/paw',
  updatedAt: 1000,
  messages: [
    { id: 'u1', role: 'user', ts: 1000, content: [{ type: 'text', text: '帮我查一下登录接口 401 的原因' }] },
    {
      id: 'a1',
      role: 'assistant',
      ts: 1001,
      content: [
        {
          type: 'tool-call',
          id: 't1',
          name: 'read_file',
          args: { path: 'src/auth.ts' },
          ok: true,
          output: 'TOKEN_EXPIRED_CODE = 40102',
        },
        { type: 'text', text: '原因是 access_token 过期返回 40102，刷新后恢复。' },
      ],
    },
  ],
};

const longMessages: Session['messages'] = [];
for (let i = 1; i <= 16; i++) {
  longMessages.push({
    id: `m-${i}`,
    role: i % 2 === 1 ? 'user' : 'assistant',
    ts: 2000 + i,
    content: [{ type: 'text', text: `第 ${i} 条消息内容：` + '详细排查记录。'.repeat(70) }],
  });
}
const longSession: Session = {
  id: 'sess-long',
  title: '线上慢查询排查',
  workspace: '/repo/db',
  updatedAt: 3000,
  messages: longMessages,
};

const store = new Map<string, Session>([
  [shortSession.id, shortSession],
  [longSession.id, longSession],
]);
const lookup = (id: string) => store.get(id) ?? null;

test('短会话通过 buildReferencedSessionsBlock 完整内联并注入到 composeChatMessages', () => {
  const block = buildReferencedSessionsBlock(
    [{ sessionId: 'sess-short', title: '登录接口联调' }],
    lookup,
  );
  assert.ok(block);
  assert.ok(block.includes('<referenced_sessions>'));
  assert.ok(block.includes('id="sess-short"'));
  assert.ok(block.includes('帮我查一下登录接口 401 的原因'));
  assert.ok(block.includes('access_token 过期返回 40102'));
  assert.ok(!block.includes('truncated="true"'));

  const composed = composeChatMessages({
    messages: [{ role: 'user', content: '参考 @「登录接口联调」 写个文档' }],
    skillBlocks: [],
    referencedSessionsBlock: block,
    attachments: [],
    canSeeImages: true,
  });
  assert.ok(composed.messages[0].content.includes('<referenced_sessions>'));
  assert.ok(composed.messages[0].content.includes('参考 @「登录接口联调」 写个文档'));
});

test('长会话只内联开篇与最近几轮摘要并提示调用 read_session', () => {
  const block = buildReferencedSessionsBlock(
    [{ sessionId: 'sess-long', title: '线上慢查询排查' }],
    lookup,
  );
  assert.ok(block);
  assert.ok(block.includes('truncated="true"'));
  assert.ok(block.includes('#1 [用户]'));
  assert.ok(block.includes('#16 [助手]'));
  assert.ok(block.includes('read_session'));
  assert.ok(!block.includes('#5 [用户]'));
});

test('read_session 支持按 start/limit 分页顺序阅读', () => {
  const res = executeReadSession({ session_id: 'sess-long', start: 3, limit: 2 }, ['sess-long'], lookup);
  assert.ok(res.includes('第 3~4 条 / 共 16 条'));
  assert.ok(res.includes('#3 [用户]'));
  assert.ok(res.includes('#4 [助手]'));
  assert.ok(res.includes('start=5'));
});

test('read_session 支持关键词检索（含工具输出）与单引用默认 session_id', () => {
  const res = executeReadSession({ query: '40102' }, ['sess-short'], lookup);
  assert.ok(res.includes('TOKEN_EXPIRED_CODE = 40102'));
  assert.ok(res.includes('#2 [助手]'));
});

test('read_session 在多引用未传 session_id 或会话不存在时给出明确提示', () => {
  const multi = executeReadSession({}, ['sess-short', 'sess-long'], lookup);
  assert.ok(multi.includes('sess-short') && multi.includes('sess-long'));

  const missing = executeReadSession({ session_id: 'no-such-id' }, ['no-such-id'], lookup);
  assert.ok(missing.includes('不存在或已被删除'));
});

console.log(`\nsession-read: ${pass}/${total} passed`);

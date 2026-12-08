import assert from 'node:assert/strict';
import type { Session } from '@paw/shared';
import { buildInboxItems, hasPersistedUnread } from '../src/lib/inbox.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const mkSession = (overrides: Partial<Session> & { id: string }): Session => ({
  title: overrides.id,
  messages: [],
  updatedAt: 2000,
  ...overrides,
});

test('回归：存量老会话缺少 lastReadAt 时默认已读，不会误涌入收件箱', () => {
  const legacy = mkSession({ id: 'legacy', updatedAt: 5000 });
  assert.equal(hasPersistedUnread(legacy), false);
  const items = buildInboxItems([legacy], { runningIds: new Set() });
  assert.equal(items.length, 0);
});

test('buildInboxItems 按「审批 > 待回复 > 出错 > 定时任务 > 后台完成」排序并支持跨重启未读', () => {
  const sessions: Session[] = [
    mkSession({ id: 'doneBg', updatedAt: 9000, lastReadAt: 1000, lastFinishStatus: 'done' }),
    mkSession({ id: 'cronOk', source: 'task', updatedAt: 8000, lastReadAt: 0, lastFinishStatus: 'done' }),
    mkSession({ id: 'cronErr', source: 'task', updatedAt: 7000, lastReadAt: 0, lastFinishStatus: 'error' }),
    mkSession({ id: 'permWait', updatedAt: 1000 }),
    mkSession({ id: 'askWait', updatedAt: 2000, lastReadAt: 1000, lastFinishStatus: 'ask' }),
    mkSession({ id: 'runningOnly', updatedAt: 9500 }),
    mkSession({ id: 'archivedUnread', updatedAt: 9999, lastReadAt: 0, archived: true }),
    mkSession({ id: 'sub', source: 'subagent', updatedAt: 9999, lastReadAt: 0 }),
  ];

  const items = buildInboxItems(sessions, {
    runningIds: new Set(['permWait', 'runningOnly']),
    waitingPermIds: new Set(['permWait']),
  });

  assert.deepEqual(
    items.map((i) => [i.session.id, i.kind, i.canMarkRead]),
    [
      ['permWait', 'approval', false],
      ['askWait', 'ask', true],
      ['cronErr', 'error', true],
      ['cronOk', 'task', true],
      ['doneBg', 'done', true],
    ],
  );
});

test('正在前台查看的会话不重复推送完成提醒，但挂着审批卡仍保留', () => {
  const s1 = mkSession({ id: 'viewing', updatedAt: 5000, lastReadAt: 1000, lastFinishStatus: 'done' });
  const s2 = mkSession({ id: 'viewingPerm', updatedAt: 5000 });
  const items = buildInboxItems([s1, s2], {
    runningIds: new Set(['viewingPerm']),
    waitingPermIds: new Set(['viewingPerm']),
    viewingSessionId: 'viewing',
  });
  assert.deepEqual(items.map((i) => i.session.id), ['viewingPerm']);
});

console.log(`\n${pass}/${total} 通过`);

// 异步收件箱阅读水位（lastReadAt / lastFinishStatus）持久化测试。
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataDir = await mkdtemp(path.join(tmpdir(), 'paw-session-inbox-test-'));
process.env.PAW_DATA_DIR = dataDir;

const {
  getSession,
  listSessionSummaries,
  markSessionsRead,
  updateSessionReadState,
  upsertSession,
} = await import('../src/db.js');

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('定时任务 lastReadAt=0 持久化保留，单条已读与一键全部已读不破坏消息正文', () => {
  upsertSession({
    id: 'cron-1',
    title: '早报汇总',
    source: 'task',
    updatedAt: 5000,
    lastReadAt: 0,
    lastFinishStatus: 'done',
    messages: [{ id: 'm1', role: 'assistant', ts: 5000, content: [{ type: 'text', text: 'ok' }] }],
  });
  upsertSession({
    id: 'bg-err',
    title: '后台构建',
    updatedAt: 6000,
    lastReadAt: 2000,
    lastFinishStatus: 'error',
    messages: [{ id: 'm2', role: 'assistant', ts: 6000, content: [], error: 'boom' }],
  });
  upsertSession({
    id: 'legacy-no-read',
    title: '历史老会话',
    updatedAt: 3000,
    messages: [],
  });

  const before = listSessionSummaries();
  const c1 = before.find((s) => s.id === 'cron-1');
  assert.equal(c1?.lastReadAt, 0);
  assert.equal(c1?.lastFinishStatus, 'done');

  // 单条标为已读
  assert.equal(updateSessionReadState('cron-1', { lastReadAt: 7000 }), true);
  assert.equal(updateSessionReadState('missing-id', { lastReadAt: 7000 }), false);
  assert.equal(listSessionSummaries().find((s) => s.id === 'cron-1')?.lastReadAt, 7000);
  assert.equal(getSession('cron-1')?.messages.length, 1);

  // 一键全部已读：只处理仍有未读水位的 bg-err，不误改 legacy-no-read
  const changed = markSessionsRead(null, 8000);
  assert.equal(changed, 1);
  assert.equal(listSessionSummaries().find((s) => s.id === 'bg-err')?.lastReadAt, 8000);
  assert.equal(listSessionSummaries().find((s) => s.id === 'legacy-no-read')?.lastReadAt, undefined);
});

console.log(`\nsession-inbox: ${pass}/${total} passed`);

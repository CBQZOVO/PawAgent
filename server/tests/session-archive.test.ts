// 会话归档持久化测试：使用临时 PAW_DATA_DIR，不碰真实用户库。
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataDir = await mkdtemp(path.join(tmpdir(), 'paw-session-archive-test-'));
process.env.PAW_DATA_DIR = dataDir;

const {
  getSession,
  listSessionSummaries,
  updateSessionArchived,
  updateSessionPinned,
  upsertSession,
} = await import('../src/db.js');

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('归档与取消归档仅更新 meta.archived，不破坏历史消息与其他元数据', () => {
  upsertSession({
    id: 'arch-s1',
    title: '老项目排查',
    workspace: '/repo/demo',
    updatedAt: 1000,
    messages: [
      { id: 'm1', role: 'user', ts: 1000, content: [{ type: 'text', text: 'hello' }] },
    ],
  });

  // 不存在的会话返回 false
  assert.equal(updateSessionArchived('not-exists', true), false);

  // 归档成功，列表摘要与详情均带 archived: true，且消息和 workspace 保持完整
  assert.equal(updateSessionArchived('arch-s1', true), true);
  const summary1 = listSessionSummaries().find((s) => s.id === 'arch-s1');
  assert.equal(summary1?.archived, true);
  assert.equal(summary1?.workspace, '/repo/demo');

  const full1 = getSession('arch-s1');
  assert.equal(full1?.archived, true);
  assert.equal(full1?.messages.length, 1);

  // 取消归档后恢复为未归档（字段省略）
  assert.equal(updateSessionArchived('arch-s1', false), true);
  const summary2 = listSessionSummaries().find((s) => s.id === 'arch-s1');
  assert.equal(summary2?.archived, undefined);
  assert.equal(getSession('arch-s1')?.messages.length, 1);
});

test('置顶与取消置顶仅更新 meta.pinned，不破坏历史消息与其他元数据', () => {
  upsertSession({
    id: 'pin-s1',
    title: '常用会话',
    workspace: '/repo/demo',
    updatedAt: 2000,
    messages: [
      { id: 'm1', role: 'user', ts: 2000, content: [{ type: 'text', text: 'pinned hello' }] },
    ],
  });

  assert.equal(updateSessionPinned('not-exists', true), false);
  assert.equal(updateSessionPinned('pin-s1', true), true);
  const summary1 = listSessionSummaries().find((s) => s.id === 'pin-s1');
  assert.equal(summary1?.pinned, true);
  assert.equal(summary1?.workspace, '/repo/demo');

  const full1 = getSession('pin-s1');
  assert.equal(full1?.pinned, true);
  assert.equal(full1?.messages.length, 1);

  assert.equal(updateSessionPinned('pin-s1', false), true);
  assert.equal(listSessionSummaries().find((s) => s.id === 'pin-s1')?.pinned, undefined);
  assert.equal(getSession('pin-s1')?.messages.length, 1);
});

console.log(`\nsession-archive: ${pass}/${total} passed`);

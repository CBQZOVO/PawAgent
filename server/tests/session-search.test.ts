// 历史消息全文检索（FTS5 trigram + 轻量纯文本索引）单测与性能回归
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataDir = await mkdtemp(path.join(tmpdir(), 'paw-session-search-test-'));
process.env.PAW_DATA_DIR = dataDir;

const {
  db,
  deleteSession,
  searchSessions,
  upsertSession,
} = await import('../src/db.js');

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('英文长词（>=3 字符走 FTS5 trigram）与中文短词（<3 字符回退轻量索引）均能准确命中且忽略工具输出与内部会话', () => {
  upsertSession({
    id: 's-hit',
    title: '缓存清理排查',
    workspace: '/repo/app',
    updatedAt: 2000,
    messages: [
      { id: 'm1', role: 'user', ts: 2000, content: [{ type: 'text', text: '帮我查一下 removeCache 为什么不生效' }] },
      {
        id: 'm2',
        role: 'assistant',
        ts: 2001,
        content: [
          { type: 'tool-call', id: 't1', name: 'read_file', output: 'ONLY_IN_TOOL_OUTPUT_TOKEN' },
          { type: 'text', text: '找到原因了，缓存键前缀不一致导致 removeCache 未命中。' },
        ],
      },
    ],
  });
  upsertSession({
    id: 's-sub',
    title: '子代理内部会话',
    source: 'subagent',
    updatedAt: 3000,
    messages: [
      { id: 'ms1', role: 'user', ts: 3000, content: [{ type: 'text', text: 'removeCache 子代理不应出现在搜索结果中' }] },
    ],
  });

  // 大小写不敏感匹配 >=3 字符
  const hits = searchSessions('removecache');
  assert.equal(hits.length, 2);
  assert.equal(hits[0].sessionId, 's-hit');
  assert.equal(hits[0].messageId, 'm2');
  assert.equal(hits[1].messageId, 'm1');

  // 2 字中文短词
  const cnHits = searchSessions('缓存');
  assert.equal(cnHits.length, 1);
  assert.equal(cnHits[0].messageId, 'm2');

  // 忽略工具输出
  assert.equal(searchSessions('ONLY_IN_TOOL_OUTPUT_TOKEN').length, 0);

  // 工作区过滤
  assert.equal(searchSessions('removeCache', { workspace: '/repo/app' }).length, 2);
  assert.equal(searchSessions('removeCache', { workspace: '/repo/other' }).length, 0);
});

test('旧库直接写入 sessions（未经过 upsertSession 建索引）时首次搜索自动增量补齐，删会话后同步清理索引', () => {
  db.prepare('INSERT INTO sessions(id,title,messages,updated_at,meta) VALUES(?,?,?,?,?)').run(
    's-legacy',
    '历史旧会话',
    JSON.stringify([
      { id: 'ml1', role: 'user', ts: 1500, content: [{ type: 'text', text: 'legacyTokenBeforeIndex 历史记录' }] },
    ]),
    1500,
    JSON.stringify({ workspace: '/repo/legacy' }),
  );

  const hits = searchSessions('legacyTokenBeforeIndex');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sessionId, 's-legacy');

  deleteSession('s-legacy');
  assert.equal(searchSessions('legacyTokenBeforeIndex').length, 0);
});

test('回归：存在大量含超大工具输出的会话时，检索仍保持毫秒级不扫描大 JSON', () => {
  const bigBlob = 'X'.repeat(200_000);
  for (let i = 0; i < 30; i++) {
    upsertSession({
      id: `s-bulk-${i}`,
      title: `大体积会话 ${i}`,
      updatedAt: 1000 + i,
      messages: [
        { id: `bu-${i}`, role: 'user', ts: 1000 + i, content: [{ type: 'text', text: `批量测试消息 ${i}` }] },
        {
          id: `ba-${i}`,
          role: 'assistant',
          ts: 1001 + i,
          content: [
            { type: 'tool-call', id: `bt-${i}`, name: 'run_command', output: bigBlob },
            { type: 'text', text: i === 15 ? '目标定位：removeCacheFastCheck 已修复' : `普通回复 ${i}` },
          ],
        },
      ],
    });
  }
  const t0 = performance.now();
  const res = searchSessions('removeCacheFastCheck');
  const elapsedMs = performance.now() - t0;
  assert.equal(res.length, 1);
  assert.equal(res[0].sessionId, 's-bulk-15');
  assert.ok(elapsedMs < 100, `检索耗时过长：${elapsedMs.toFixed(1)}ms`);
});

console.log(`\nsession-search: ${pass}/${total} passed`);

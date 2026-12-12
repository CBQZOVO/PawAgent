// 历史消息全文检索（FTS5 trigram + 轻量纯文本索引）单测与性能回归
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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

test('回归：db.ts 启动迁移按 PRAGMA user_version 门控且增量索引对未改动消息保留原 rowid 不重建 FTS', () => {
  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.ok(versionRow.user_version >= 1, '启动迁移完成后 PRAGMA user_version 必须 >= 1');

  upsertSession({
    id: 's-inc',
    title: '增量索引测试',
    updatedAt: 5000,
    messages: [
      { id: 'mi1', role: 'user', ts: 5000, content: [{ type: 'text', text: '第一条保持不变的消息 incrementalKeepA' }] },
      { id: 'mi2', role: 'assistant', ts: 5001, content: [{ type: 'text', text: '第二条保持不变的回复 incrementalKeepB' }] },
    ],
  });
  const before = db.prepare('SELECT rowid, message_id FROM session_search_index WHERE session_id = ? ORDER BY msg_idx').all('s-inc') as Array<{ rowid: number; message_id: string }>;
  assert.equal(before.length, 2);

  // 追加第三条消息并改写第二条的工具输出（正文不变）：前两条索引行应原地保留 rowid，不被删插重建
  upsertSession({
    id: 's-inc',
    title: '增量索引测试',
    updatedAt: 5002,
    messages: [
      { id: 'mi1', role: 'user', ts: 5000, content: [{ type: 'text', text: '第一条保持不变的消息 incrementalKeepA' }] },
      {
        id: 'mi2',
        role: 'assistant',
        ts: 5001,
        content: [
          { type: 'tool-call', id: 'tc1', name: 'read_file', output: 'ignored' },
          { type: 'text', text: '第二条保持不变的回复 incrementalKeepB' },
        ],
      },
      { id: 'mi3', role: 'user', ts: 5002, content: [{ type: 'text', text: '新增第三条消息 incrementalNewC' }] },
    ],
  });
  const after = db.prepare('SELECT rowid, message_id FROM session_search_index WHERE session_id = ? ORDER BY msg_idx').all('s-inc') as Array<{ rowid: number; message_id: string }>;
  assert.equal(after.length, 3);
  assert.equal(after[0].rowid, before[0].rowid, '未改动消息 1 的 rowid 不应重建');
  assert.equal(after[1].rowid, before[1].rowid, '仅工具输出变化的消息 2 rowid 不应重建');
  assert.equal(searchSessions('incrementalNewC').length, 1);
});

const {
  hydrateAttachmentsForModel,
  offloadSessionAttachments,
  resolveAttachmentFile,
} = await import('../src/attachments.js');

const atest = async (label: string, fn: () => Promise<void>) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await atest('回归：offloadSessionAttachments 将大体积 base64 图片与 PDF 落盘为轻量 /api/attachments URL，且可无损还原与防路径穿越', async () => {
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(3000, 0x41)]);
  const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3000, 0x42)]);
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const pdfDataUrl = `data:application/pdf;base64,${pdfBytes.toString('base64')}`;

  const rawMessages = [
    {
      id: 'm-att-1',
      role: 'user' as const,
      ts: 6000,
      content: [{ type: 'text' as const, text: '请看截图和 PDF' }],
      attachments: [
        { name: 'shot.png', size: pngBytes.length, mime: 'image/png', kind: 'image' as const, content: pngDataUrl },
        { name: 'manual.pdf', size: pdfBytes.length, mime: 'application/pdf', kind: 'file' as const, content: pdfDataUrl },
      ],
    },
  ];

  const { messages: slimmed, changed, offloaded } = await offloadSessionAttachments('sess-heavy', rawMessages);
  assert.equal(changed, true);
  assert.equal(offloaded.length, 2);
  const slimImg = slimmed[0].attachments![0];
  const slimPdf = slimmed[0].attachments![1];
  assert.match(slimImg.content, /^\/api\/attachments\/sess-heavy\/[0-9a-f]{12}-shot\.png$/);
  assert.match(slimPdf.content, /^\/api\/attachments\/sess-heavy\/[0-9a-f]{12}-manual\.pdf$/);
  assert.ok(slimImg.localPath && slimPdf.localPath);

  // 再次 offload 幂等，不再重复改写
  const second = await offloadSessionAttachments('sess-heavy', slimmed);
  assert.equal(second.changed, false);

  // resolveAttachmentFile 正常返回文件与正确 MIME，且严格拒绝路径穿越
  const imgFile = slimImg.content.split('/').pop()!;
  const pdfFile = slimPdf.content.split('/').pop()!;
  const resolvedImg = await resolveAttachmentFile('sess-heavy', imgFile);
  const resolvedPdf = await resolveAttachmentFile('sess-heavy', pdfFile);
  assert.equal(resolvedImg?.mime, 'image/png');
  assert.equal(resolvedPdf?.mime, 'application/pdf');
  assert.equal(await resolveAttachmentFile('sess-heavy', '../secrets.json'), null);
  assert.equal(await resolveAttachmentFile('../etc', 'passwd'), null);
  assert.equal(await resolveAttachmentFile('sess-heavy', 'a/b.png'), null);

  // 编辑重发时 hydrateAttachmentsForModel 将轻量 URL 无损还原为多模态 data URL
  const toModel = [{ ...slimImg, localPath: undefined }];
  await hydrateAttachmentsForModel(toModel);
  assert.equal(toModel[0].content, pngDataUrl);
});

await rm(dataDir, { recursive: true, force: true }).catch(() => {});
console.log(`\nsession-search: ${pass}/${total} passed`);

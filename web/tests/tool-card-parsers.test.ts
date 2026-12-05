import assert from 'node:assert/strict';
import { formatBytes, parseFileListOutput } from '../src/lib/file-list.js';
import { parseGitLogOutput, parseGitStatusOutput } from '../src/lib/git-output.js';
import { looksLikeRichMarkdown, tokenizeJsonLine, tryFormatJson } from '../src/lib/format-output.js';
import {
  parseArchiveListOutput,
  parseArchiveReadOutput,
  parseCliFixedTable,
  parseMemorySearchOutput,
  parseUserSteer,
} from '../src/lib/extra-cards.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('list_dir 按目录优先排序、去掉重复路径前缀并格式化体积', () => {
  const raw = [
    '/Users/bollo/proj/README.md (2048B)',
    '/Users/bollo/proj/src/',
    '/Users/bollo/proj/package.json (512B)',
  ].join('\n');
  const res = parseFileListOutput('list_dir', raw, '/Users/bollo/proj');
  assert.ok(res);
  assert.equal(res.dirCount, 1);
  assert.equal(res.fileCount, 2);
  assert.equal(res.rootDisplay, '~/proj');
  assert.equal(res.entries[0].name, 'src');
  assert.equal(res.entries[0].isDir, true);
  assert.equal(res.entries[1].name, 'package.json');
  assert.equal(res.entries[1].sizeLabel, '512 B');
  assert.equal(res.entries[2].sizeLabel, '2.0 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
});

test('search_file 提取相对目录并保留截断提示', () => {
  const raw = [
    '/Users/bollo/proj/web/src/a.tsx',
    '/Users/bollo/proj/web/src/sub/b.tsx',
    '… 命中超过 200 条，已截断',
  ].join('\n');
  const res = parseFileListOutput('search_file', raw, '/Users/bollo/proj/web');
  assert.ok(res);
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].name, 'a.tsx');
  assert.equal(res.entries[0].dirDisplay, 'src');
  assert.equal(res.entries[1].dirDisplay, 'src/sub');
  assert.ok(res.truncatedNote?.includes('200'));
});

test('git_status 与 git_log 结构化解析', () => {
  const st = parseGitStatusOutput('## main...origin/main [ahead 1]\n M web/src/styles.css\n?? new.ts\n');
  assert.ok(st);
  assert.equal(st.branch, 'main');
  assert.equal(st.tracking, 'origin/main');
  assert.equal(st.aheadBehind, 'ahead 1');
  assert.equal(st.entries.length, 2);
  assert.equal(st.entries[0].tone, 'mod');
  assert.equal(st.entries[1].tone, 'untracked');

  const log = parseGitLogOutput('609bb4b 2026-12-05 CBQZOVO feat(tools): 优化卡片\n591c9db 2026-12-04 CBQZOVO feat(vision): 动态判定');
  assert.ok(log);
  assert.equal(log.length, 2);
  assert.equal(log[0].hash, '609bb4b');
  assert.equal(log[0].author, 'CBQZOVO');
  assert.equal(log[0].subject, 'feat(tools): 优化卡片');
});

test('JSON 识别美化与词法切分，以及富 Markdown 判定', () => {
  const formatted = tryFormatJson('{"ok":true,"count":3,"msg":"hi","err":null}');
  assert.ok(formatted);
  const tokens = tokenizeJsonLine('  "ok": true,');
  assert.ok(tokens.some((t) => t.type === 'key' && t.text === '"ok"'));
  assert.ok(tokens.some((t) => t.type === 'bool' && t.text === 'true'));
  assert.equal(tryFormatJson('plain text'), null);

  assert.equal(looksLikeRichMarkdown('## 标题\n- 条目'), true);
  assert.equal(looksLikeRichMarkdown('ok'), false);
});

test('回归：memory_search / archive_list / archive_read / user_steer / docker ps 固定列表解析', () => {
  const mem = parseMemorySearchOutput('[mem-123] 皮肤路线 (IDP,leeui,farris)\n正文第一行\n正文第二行');
  assert.ok(mem);
  assert.equal(mem.length, 1);
  assert.equal(mem[0].id, 'mem-123');
  assert.deepEqual(mem[0].tags, ['IDP', 'leeui', 'farris']);
  assert.equal(mem[0].body, '正文第一行\n正文第二行');

  const arcList = parseArchiveListOutput('归档: /tmp/demo.zip\n条目 2 (文件 1, 目录 1)\n-   112B  config/env.json\nd      -  igix/');
  assert.ok(arcList);
  assert.equal(arcList.archiveName, 'demo.zip');
  assert.equal(arcList.entries.length, 2);
  assert.equal(arcList.entries[0].name, 'env.json');
  assert.equal(arcList.entries[0].dir, 'config');
  assert.equal(arcList.entries[1].isDir, true);

  const arcRead = parseArchiveReadOutput('[archive_read] /tmp/demo.zip ! config/env.json (184 字节)\n{"ok":true}');
  assert.ok(arcRead);
  assert.equal(arcRead.archiveName, 'demo.zip');
  assert.equal(arcRead.entryPath, 'config/env.json');
  assert.equal(arcRead.sizeLabel, '184 字节');
  assert.equal(arcRead.body, '{"ok":true}');

  const steer = parseUserSteer('@"image.png"好了好了\n\n[附带图片: image.png (/Users/bollo/.paw/attachments/1.png, 需要查看画面)]');
  assert.equal(steer.text, '@"image.png"好了好了');
  assert.deepEqual(steer.attachments, ['image.png']);

  const cliTbl = parseCliFixedTable([
    'CONTAINER ID   IMAGE          STATUS         NAMES',
    '22198e104628   paw-rag:2.0    Up 10 days     paw-rag',
    '5c29f6971341   qdrant:latest  Up 10 days     paw-rag-qdrant',
  ].join('\n'));
  assert.ok(cliTbl);
  assert.deepEqual(cliTbl.headers, ['CONTAINER ID', 'IMAGE', 'STATUS', 'NAMES']);
  assert.equal(cliTbl.rows.length, 2);
  assert.equal(cliTbl.rows[0][3], 'paw-rag');
});

console.log(`\n${pass}/${total} 通过`);

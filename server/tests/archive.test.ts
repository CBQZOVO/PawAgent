// zip/jar 归档工具测试：列条目、读文本条目、安全解压、jar 同链路、路径穿越防护。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { executeArchiveTool } from '../src/tools/archive.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

function makeZip(entries: { name: string; text?: string; buf?: Buffer; method?: 0 | 8; versionMadeBy?: number; extAttr?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const content = e.buf ?? Buffer.from(e.text ?? '', 'utf8');
    const raw = e.method === 8 ? deflateRawSync(content) : content;
    const flags = 0x0800; // UTF-8 文件名，覆盖会话里 unzip 中文乱码的场景

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(e.method ?? 0, 8);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(((e.versionMadeBy ?? 0) << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(e.method ?? 0, 10);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    if (e.extAttr !== undefined) central.writeUInt32LE(e.extAttr >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, raw);
    centrals.push(central, name);
    offset += local.length + name.length + raw.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

const root = await mkdtemp(path.join(tmpdir(), 'paw-archive-test-'));
const zipPath = path.join(root, '样例.zip');
const jarPath = path.join(root, 'sample.jar');
const skillPath = path.join(root, 'demo.skill');
const zipBytes = makeZip([
  { name: 'docs/readme.txt', text: 'hello archive' },
  { name: '中文/说明.txt', text: '中文内容 OK', method: 8 },
]);
await writeFile(zipPath, zipBytes);
await writeFile(jarPath, zipBytes);
await writeFile(skillPath, zipBytes);

try {
  await test('archive_list 能列出 zip 条目与中文文件名', async () => {
    const out = await executeArchiveTool('archive_list', { path: zipPath }, root);
    assert.match(out, /docs\/readme\.txt/);
    assert.match(out, /中文\/说明\.txt/);
    assert.match(out, /条目 2/);
  });

  await test('archive_read 能读 store 与 deflate 的文本条目', async () => {
    const a = await executeArchiveTool('archive_read', { path: zipPath, entry: 'docs/readme.txt' }, root);
    const b = await executeArchiveTool('archive_read', { path: zipPath, entry: '说明.txt' }, root);
    assert.match(a, /hello archive/);
    assert.match(b, /中文内容 OK/);
  });

  await test('archive_extract 能安全解压 zip，默认拒绝覆盖', async () => {
    const target = path.join(root, 'out-zip');
    const out = await executeArchiveTool('archive_extract', { path: zipPath, target }, root);
    assert.match(out, /解压完成/);
    assert.equal(await readFile(path.join(target, 'docs/readme.txt'), 'utf8'), 'hello archive');
    assert.equal(await readFile(path.join(target, '中文/说明.txt'), 'utf8'), '中文内容 OK');
    await assert.rejects(
      executeArchiveTool('archive_extract', { path: zipPath, target }, root),
      /已存在且非空/,
    );
  });

  await test('jar 与 zip 走同一条解压链路', async () => {
    const target = path.join(root, 'out-jar');
    const out = await executeArchiveTool('archive_extract', { path: jarPath, target }, root);
    assert.match(out, /解压完成/);
    assert.equal(await readFile(path.join(target, 'docs/readme.txt'), 'utf8'), 'hello archive');
  });

  await test('.skill 与 zip 走同一条列表/读取/解压链路（含默认目标目录）', async () => {
    const listed = await executeArchiveTool('archive_list', { path: skillPath }, root);
    assert.match(listed, /docs\/readme\.txt/);
    const content = await executeArchiveTool('archive_read', { path: skillPath, entry: 'readme.txt' }, root);
    assert.match(content, /hello archive/);
    const out = await executeArchiveTool('archive_extract', { path: skillPath }, root);
    assert.match(out, /解压完成/);
    assert.equal(await readFile(path.join(root, 'demo_extracted', 'docs/readme.txt'), 'utf8'), 'hello archive');
  });

  await test('archive_extract 拒绝路径穿越条目', async () => {
    const evil = path.join(root, 'evil.zip');
    await writeFile(evil, makeZip([{ name: '../evil.txt', text: 'should not escape' }]));
    await assert.rejects(
      executeArchiveTool('archive_extract', { path: evil, target: path.join(root, 'out-evil') }, root),
      /越出目标目录/,
    );
  });

  await test('archive_extract 拒绝借已有软链越出目标目录', async () => {
    const target = path.join(root, 'out-symlink');
    const outside = path.join(root, 'outside');
    await mkdir(outside, { recursive: true });
    await mkdir(target, { recursive: true });
    await symlink(outside, path.join(target, 'docs'), 'dir');
    await assert.rejects(
      executeArchiveTool('archive_extract', { path: zipPath, target, overwrite: true }, root),
      /软链越出目标目录/,
    );
  });

  await test('回归：Maven JAR 目录项携带非标准 0o170000 或非 UNIX versionMadeBy 时，archive_list/archive_read/archive_extract 不应误报特殊文件类型', async () => {
    const mavenJar = path.join(root, 'maven-style.jar');
    await writeFile(mavenJar, makeZip([
      { name: 'BOOT-INF/', text: '', versionMadeBy: 3, extAttr: (0o170755 << 16) >>> 0 },
      { name: 'BOOT-INF/classes/', text: '', versionMadeBy: 0, extAttr: (0o170000 << 16) >>> 0 },
      { name: 'BOOT-INF/classes/application.yml', text: 'server:\n  port: 8080\n', method: 8, versionMadeBy: 0, extAttr: (0o170644 << 16) >>> 0 },
    ]));
    const listed = await executeArchiveTool('archive_list', { path: mavenJar }, root);
    assert.match(listed, /application\.yml/);
    const content = await executeArchiveTool('archive_read', { path: mavenJar, entry: 'BOOT-INF/classes/application.yml' }, root);
    assert.match(content, /port: 8080/);
    const target = path.join(root, 'out-maven');
    const extracted = await executeArchiveTool('archive_extract', { path: mavenJar, target }, root);
    assert.match(extracted, /解压完成/);
    assert.match(await readFile(path.join(target, 'BOOT-INF/classes/application.yml'), 'utf8'), /port: 8080/);

    // 安全基线不回退：真正的 UNIX 软链（versionMadeBy=3, mode=0o120777）解压仍拒绝，但 archive_list 不崩溃
    const symZip = path.join(root, 'symlink-entry.zip');
    await writeFile(symZip, makeZip([
      { name: 'link.txt', text: '/etc/passwd', versionMadeBy: 3, extAttr: (0o120777 << 16) >>> 0 },
    ]));
    const symList = await executeArchiveTool('archive_list', { path: symZip }, root);
    assert.match(symList, /link\.txt/);
    await assert.rejects(
      executeArchiveTool('archive_extract', { path: symZip, target: path.join(root, 'out-sym-entry') }, root),
      /特殊文件类型（120000）/,
    );
  });

  await test('回归：archive_read 遇到超过 max_bytes 的大文本条目时返回截断预览与 offset/limit 续读提示，并支持分页读取', async () => {
    const bigLines = Array.from({ length: 300 }, (_, i) => `LINE-${String(i + 1).padStart(4, '0')}: ${'x'.repeat(40)}`).join('\n');
    const bigZip = path.join(root, 'big-text.zip');
    await writeFile(bigZip, makeZip([{ name: 'data/big.json', text: bigLines, method: 8 }]));

    const preview = await executeArchiveTool('archive_read', { path: bigZip, entry: 'data/big.json', max_bytes: 2048 }, root);
    assert.match(preview, /LINE-0001/);
    assert.match(preview, /已按 max_bytes=2048 截断/);
    assert.match(preview, /offset=/);

    const paged = await executeArchiveTool('archive_read', { path: bigZip, entry: 'data/big.json', offset: 120, limit: 5 }, root);
    assert.match(paged, /120\tLINE-0120/);
    assert.match(paged, /124\tLINE-0124/);
    assert.ok(!paged.includes('LINE-0119'));
    assert.ok(!paged.includes('LINE-0125'));
  });

  await test('主路径：archive_search 支持不解压直接按正则与 entry_filter 检索归档文本内容', async () => {
    const searchZip = path.join(root, 'search-demo.jar');
    await writeFile(searchZip, makeZip([
      { name: 'config/app.yml', text: 'service:\n  mode: SYNC_BATCH\n  retry: 3\n', method: 8 },
      { name: 'docs/notes.txt', text: 'other SYNC_BATCH mention\n', method: 8 },
      { name: 'bin/data.bin', text: '\0\0SYNC_BATCH\0\0' },
    ]));
    const allHits = await executeArchiveTool('archive_search', { path: searchZip, pattern: 'SYNC_BATCH' }, root);
    assert.match(allHits, /config\/app\.yml:2:/);
    assert.match(allHits, /docs\/notes\.txt:1:/);
    assert.ok(!allHits.includes('bin/data.bin'), '二进制条目不应混入文本检索');

    const filtered = await executeArchiveTool('archive_search', {
      path: searchZip,
      pattern: 'mode:\\s+sync_batch',
      entry_filter: '\\.yml$',
      case_sensitive: false,
    }, root);
    assert.match(filtered, /config\/app\.yml:2:/);
    assert.ok(!filtered.includes('docs/notes.txt'));
  });

  await test('回归：UTF-16LE BOM 文本（如 patch.xml）在 archive_read 与 read_file 中正常解码而非误判为二进制', async () => {
    const xml = '<?xml version="1.0" encoding="utf-16"?>\r\n<Patch name="算税底稿补丁" />\r\n';
    const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
    const utf16Zip = path.join(root, 'bundle.zip');
    await writeFile(utf16Zip, makeZip([{ name: 'patch.xml', buf: utf16Buf }]));
    const arcOut = await executeArchiveTool('archive_read', { path: utf16Zip, entry: 'patch.xml', offset: 1, limit: 5 }, root);
    assert.match(arcOut, /算税底稿补丁/);

    const diskXml = path.join(root, 'patch.xml');
    await writeFile(diskXml, utf16Buf);
    const { workspaceFsPlugin } = await import('../src/plugins/workspace-fs.js');
    const readTool = workspaceFsPlugin.tools?.find((t) => t.schema.name === 'read_file');
    assert.ok(readTool);
    const fsOut = await readTool.execute({ path: diskXml, limit: 5 }, 'rf-utf16', { workspace: root });
    assert.match(String(fsOut), /算税底稿补丁/);
  });
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`archive.test: ${pass}/${total} passed`);

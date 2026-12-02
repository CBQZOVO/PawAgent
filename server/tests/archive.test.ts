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

function makeZip(entries: { name: string; text: string; method?: 0 | 8 }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const content = Buffer.from(e.text, 'utf8');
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
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(e.method ?? 0, 10);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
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
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`archive.test: ${pass}/${total} passed`);

// 通用 zip/jar 归档工具：纯 Node 实现，不依赖系统 unzip/jar，也不落中间目录。
// jar 本身就是 zip，因此同一套实现同时覆盖 zip 与 jar；不支持 ZIP64/加密项，遇到明确报错。
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { ToolSchema } from '@paw/shared';
import { resolveToolPath } from '../workspace.js';

const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 80 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;
const MAX_READ_BYTES = 1024 * 1024;

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

interface ZipEntry {
  name: string;
  size: number;
  compressedSize: number;
  method: number;
  flags: number;
  mode: number;
  localOffset: number;
  isDir: boolean;
}

const ARCHIVE_LIST_SCHEMA: ToolSchema = {
  name: 'archive_list',
  description: 'List entries inside a .zip/.jar/.skill archive without extracting. .skill files are zip packages. Handles Chinese filenames reliably. Use this before archive_read/archive_extract; do not read archives with read_file or document_text.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Archive path (.zip/.jar/.skill), absolute or relative to workspace' },
      filter: { type: 'string', description: 'Optional substring filter for entry names' },
      max_entries: { type: 'number', description: 'Max entries to return (default 200, max 1000)' },
      encoding: { type: 'string', description: 'Filename encoding when the archive has no UTF-8 flag, e.g. gbk (default auto)' },
      summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
    },
    required: ['path'],
  },
};

const ARCHIVE_READ_SCHEMA: ToolSchema = {
  name: 'archive_read',
  description: 'Read one text entry from a .zip/.jar/.skill archive without extracting the whole archive. Binary entries return base64. Use archive_list first to get exact entry names.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Archive path (.zip/.jar/.skill), absolute or relative to workspace' },
      entry: { type: 'string', description: 'Exact entry name, or a unique suffix/substring' },
      max_bytes: { type: 'number', description: 'Max bytes to return (default 65536, max 1048576)' },
      encoding: { type: 'string', description: 'Text/filename encoding when not UTF-8, e.g. gbk (default auto)' },
      summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
    },
    required: ['path', 'entry'],
  },
};

const ARCHIVE_EXTRACT_SCHEMA: ToolSchema = {
  name: 'archive_extract',
  description: 'Safely extract a .zip/.jar/.skill archive to a directory. Refuses path traversal and symlink entries; defaults to a sibling *_extracted directory and never overwrites existing files unless overwrite=true. For jar class decompilation use java_decompile instead.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Archive path (.zip/.jar/.skill), absolute or relative to workspace' },
      target: { type: 'string', description: 'Target directory; default is <archive>_extracted' },
      filter: { type: 'string', description: 'Optional substring: extract only matching entries' },
      overwrite: { type: 'boolean', description: 'Allow overwriting existing files (default false)' },
      encoding: { type: 'string', description: 'Filename encoding when the archive has no UTF-8 flag, e.g. gbk (default auto)' },
      summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
    },
    required: ['path'],
  },
};

export const ARCHIVE_TOOL_SCHEMAS: ToolSchema[] = [
  ARCHIVE_LIST_SCHEMA,
  ARCHIVE_READ_SCHEMA,
  ARCHIVE_EXTRACT_SCHEMA,
];

function findEocd(buf: Buffer): number {
  if (buf.length < 22) throw new Error('不是有效的 zip/jar/skill 文件：文件太短');
  const floor = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen <= buf.length) return i;
  }
  throw new Error('不是有效的 zip/jar/skill 文件：找不到中央目录结束标记');
}

function decodeName(raw: Buffer, utf8Flag: boolean, encoding?: string): string {
  if (utf8Flag) return raw.toString('utf8');
  if (encoding) {
    try { return new TextDecoder(encoding).decode(raw); } catch { /* 编码名不认识就走自动识别 */ }
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { /* 继续尝试 GBK */ }
  try { return new TextDecoder('gbk').decode(raw); } catch { return raw.toString('latin1'); }
}

function safeEntryName(raw: string): string {
  if (!raw || raw.includes('\0')) throw new Error(`归档条目名非法：${JSON.stringify(raw)}`);
  if (raw.includes('\\')) throw new Error(`归档条目含反斜杠，拒绝解压：${raw}`);
  if (/^[A-Za-z]:/.test(raw)) throw new Error(`归档条目含盘符，拒绝解压：${raw}`);
  const normalized = path.posix.normalize(raw);
  if (path.posix.isAbsolute(normalized) || normalized === '..' || normalized.startsWith('../') || normalized === '.') {
    throw new Error(`归档条目试图越出目标目录，拒绝解压：${raw}`);
  }
  return normalized;
}

function checkFileType(entry: ZipEntry): void {
  const type = entry.mode & 0o170000;
  if (!type) return; // DOS 属性没有 Unix 文件类型，按普通文件处理
  if (type === 0o100000 || type === 0o040000) return;
  throw new Error(`归档条目 ${entry.name} 是特殊文件类型（${type.toString(8)}），拒绝处理`);
}

function parseEntries(buf: Buffer, encoding?: string): ZipEntry[] {
  const eocd = findEocd(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 归档（条目数或偏移量超过 4GB）');
  }
  if (count > MAX_ENTRIES) throw new Error(`归档条目过多（${count}），上限 ${MAX_ENTRIES}`);

  const entries: ZipEntry[] = [];
  let totalSize = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CENTRAL_SIG) {
      throw new Error('归档中央目录损坏');
    }
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const mode = buf.readUInt32LE(offset + 38) >>> 16;
    const localOffset = buf.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLen + extraLen + commentLen;
    if (end > buf.length) throw new Error('归档中央目录损坏');
    if (size === 0xffffffff || compressedSize === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 归档条目');
    }

    const name = decodeName(buf.subarray(offset + 46, offset + 46 + nameLen), (flags & 0x800) !== 0, encoding);
    safeEntryName(name);
    const entry: ZipEntry = {
      name, size, compressedSize, method, flags, mode, localOffset,
      isDir: name.endsWith('/') || (mode & 0o170000) === 0o040000,
    };
    checkFileType(entry);
    entries.push(entry);
    if (!entry.isDir) totalSize += size;
    if (totalSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`归档解压后总大小超过 ${Math.round(MAX_UNCOMPRESSED_BYTES / 1024 / 1024)}MB，拒绝处理`);
    }
    offset = end;
  }
  return entries;
}

function getEntryData(buf: Buffer, entry: ZipEntry): Buffer {
  if ((entry.flags & 0x1) !== 0) throw new Error(`归档条目 ${entry.name} 已加密，无法解压`);
  if (entry.isDir) return Buffer.alloc(0);
  const local = entry.localOffset;
  if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL_SIG) {
    throw new Error(`归档条目 ${entry.name} 的本地文件头损坏`);
  }
  const nameLen = buf.readUInt16LE(local + 26);
  const extraLen = buf.readUInt16LE(local + 28);
  const start = local + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new Error(`归档条目 ${entry.name} 的数据不完整`);
  const raw = buf.subarray(start, end);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method !== 8) throw new Error(`归档条目 ${entry.name} 使用不支持的压缩算法 ${entry.method}`);
  try {
    const data = inflateRawSync(raw, { maxOutputLength: MAX_SINGLE_FILE_BYTES + 1 });
    if (data.length > MAX_SINGLE_FILE_BYTES) throw new Error('too large');
    return data;
  } catch {
    throw new Error(`归档条目 ${entry.name} 解压失败或超过 ${Math.round(MAX_SINGLE_FILE_BYTES / 1024 / 1024)}MB`);
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

async function readArchive(args: Record<string, unknown>, workspace?: string | null): Promise<{ abs: string; buf: Buffer; encoding?: string }> {
  const rawPath = asString(args.path);
  if (!rawPath) throw new Error('缺少 path 参数');
  const abs = await resolveToolPath(rawPath, workspace);
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) throw new Error(`归档不存在或不是文件：${abs}`);
  if (st.size > MAX_ARCHIVE_BYTES) {
    throw new Error(`归档超过 ${Math.round(MAX_ARCHIVE_BYTES / 1024 / 1024)}MB，拒绝整读入内存`);
  }
  return { abs, buf: await readFile(abs), encoding: asString(args.encoding) || undefined };
}

async function archiveList(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const { abs, buf, encoding } = await readArchive(args, workspace);
  const entries = parseEntries(buf, encoding);
  const filter = asString(args.filter);
  const maxEntries = Math.min(MAX_LIST_ENTRIES, Math.max(1, Math.floor(Number(args.max_entries) || 200)));
  const shown = (filter ? entries.filter((e) => e.name.includes(filter)) : entries).slice(0, maxEntries);
  const files = entries.filter((e) => !e.isDir).length;
  const header = `归档：${abs}\n条目 ${entries.length}（文件 ${files}，目录 ${entries.length - files}）`;
  if (!shown.length) return `${header}\n没有匹配的条目`;
  const lines = shown.map((e) => `${e.isDir ? 'd' : '-'} ${formatBytes(e.size).padStart(9)}  ${e.name}`);
  const omitted = entries.length - shown.length;
  return header + '\n' + lines.join('\n') + (omitted > 0 ? `\n…[省略 ${omitted} 条，可用 filter 或 max_entries 继续查看]` : '');
}

async function archiveRead(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const { abs, buf, encoding } = await readArchive(args, workspace);
  const wanted = asString(args.entry);
  if (!wanted) throw new Error('缺少 entry 参数：先用 archive_list 查看条目名');
  const entries = parseEntries(buf, encoding);
  let entry = entries.find((e) => e.name === wanted);
  if (!entry) {
    const matches = entries.filter((e) => e.name === wanted || e.name.endsWith('/' + wanted) || e.name.includes(wanted));
    if (matches.length === 1) entry = matches[0];
    else if (matches.length > 1) throw new Error(`条目 ${wanted} 匹配到 ${matches.length} 项，请用 archive_list 取完整名称`);
  }
  if (!entry) throw new Error(`归档里没有条目 ${wanted}`);
  const maxBytes = Math.min(MAX_READ_BYTES, Math.max(1, Math.floor(Number(args.max_bytes) || 65536)));
  const data = getEntryData(buf, entry);
  if (data.length > maxBytes) {
    throw new Error(`条目 ${entry.name} 有 ${data.length} 字节，超过 max_bytes=${maxBytes}；请用 archive_extract 落盘后分段读取`);
  }
  const label = `[archive_read] ${abs} ! ${entry.name}（${data.length} 字节）`;
  const sample = data.subarray(0, 4096);
  if (sample.includes(0) || sample.toString('utf8').includes('\uFFFD')) {
    return `${label}\n二进制条目，base64：\n${data.toString('base64')}`;
  }
  return `${label}\n${decodeName(data, false, encoding)}`;
}

function defaultExtractTarget(abs: string): string {
  const ext = path.extname(abs).toLowerCase();
  return (ext === '.zip' || ext === '.jar' || ext === '.skill' ? abs.slice(0, -ext.length) : abs) + '_extracted';
}

/** 目标目录可能已有软链：写之前再按 realpath 校验一次，防止 zip slip 借软链越出目标目录 */
async function assertInsideRoot(rootReal: string, candidate: string, entryName: string): Promise<void> {
  const real = await realpath(candidate).catch(() => candidate);
  const rel = path.relative(rootReal, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`归档条目 ${entryName} 经软链越出目标目录，拒绝解压`);
  }
}

async function archiveExtract(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const { abs, buf, encoding } = await readArchive(args, workspace);
  const target = await resolveToolPath(asString(args.target) || defaultExtractTarget(abs), workspace);
  if (target === abs) throw new Error('解压目标不能等于归档文件本身');
  const targetStat = await stat(target).catch(() => null);
  if (targetStat?.isFile()) throw new Error(`解压目标是文件而不是目录：${target}`);
  const overwrite = args.overwrite === true;
  if (targetStat?.isDirectory() && !overwrite) {
    const existing = await readdir(target);
    if (existing.length) {
      throw new Error(`目标目录已存在且非空：${target}；请换目录或传 overwrite=true`);
    }
  }

  const entries = parseEntries(buf, encoding);
  const filter = asString(args.filter);
  const selected = filter ? entries.filter((e) => e.name.includes(filter)) : entries;
  if (!selected.length) throw new Error('没有匹配的归档条目');
  await mkdir(target, { recursive: true });
  const rootReal = await realpath(target);

  let extracted = 0;
  for (const entry of selected) {
    const rel = safeEntryName(entry.name);
    const dest = path.resolve(target, rel);
    const inside = path.relative(target, dest);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
      throw new Error(`归档条目 ${entry.name} 越出目标目录，拒绝解压`);
    }
    if (entry.isDir) {
      await mkdir(dest, { recursive: true });
      await assertInsideRoot(rootReal, dest, entry.name);
      continue;
    }
    if (!overwrite && await stat(dest).catch(() => null)) {
      throw new Error(`目标文件已存在：${dest}；请换目录或传 overwrite=true`);
    }
    const data = getEntryData(buf, entry);
    await mkdir(path.dirname(dest), { recursive: true });
    await assertInsideRoot(rootReal, path.dirname(dest), entry.name);
    await writeFile(dest, data);
    extracted++;
  }
  return `解压完成：${abs} → ${target}\n文件 ${extracted} 个${filter ? `（filter=${filter}）` : ''}`;
}

export async function executeArchiveTool(
  name: string,
  args: Record<string, unknown>,
  workspace?: string | null,
): Promise<string> {
  if (name === 'archive_list') return archiveList(args, workspace);
  if (name === 'archive_read') return archiveRead(args, workspace);
  if (name === 'archive_extract') return archiveExtract(args, workspace);
  throw new Error(`Unknown archive tool: ${name}`);
}

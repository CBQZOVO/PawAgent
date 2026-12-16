// 通用 zip/jar 归档工具：纯 Node 随机读取实现（仅按需读取 EOCD / 中央目录 / 目标条目，不把几百 MB 大包整读进内存）。
// jar / .skill 本质就是 zip，因此同一套实现同时覆盖 zip / jar / skill；不支持 ZIP64 / 加密项，遇到明确报错。
import { mkdir, open, readdir, realpath, stat, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { ToolSchema } from '@paw/shared';
import { resolveToolPath } from '../workspace.js';
import { spillLargeOutput } from './output-guard.js';

const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024; // 随机读取中央目录，支持 up to 2GB 归档（无需整读内存）
const MAX_CENTRAL_DIR_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const MAX_EXTRACT_ENTRIES = 5000;
const MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 80 * 1024 * 1024;
const MAX_SEARCH_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;
const MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_READ_BYTES = 65536;
const DEFAULT_SEARCH_RESULTS = 100;
const MAX_SEARCH_RESULTS = 300;
const MAX_SEARCH_LINE_LEN = 400;

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.doc', '.docx', '.xls', '.xlsx',
  '.ppt', '.pptx', '.zip', '.jar', '.war', '.ear', '.skill', '.tar', '.gz', '.class', '.so', '.dylib',
  '.dll', '.exe', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.wasm', '.pyc', '.db',
]);

export interface ZipEntry {
  name: string;
  size: number;
  compressedSize: number;
  method: number;
  flags: number;
  versionMadeBy: number;
  mode: number;
  localOffset: number;
  isDir: boolean;
}

const ARCHIVE_LIST_SCHEMA: ToolSchema = {
  name: 'archive_list',
  description: 'List entries inside a .zip/.jar/.skill archive without extracting (streams central directory only, supports large >200MB archives). .skill files are zip packages. Handles Chinese filenames reliably. Use this before archive_read/archive_extract; do not read archives with read_file or document_text.',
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
  description: 'Read one text entry from a .zip/.jar/.skill archive without extracting the whole archive. Supports line pagination (offset/limit) and graceful truncation for large files (no need to extract just to inspect a 100KB SQL/JSON file). Binary entries return base64. Use archive_list first to get exact entry names.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Archive path (.zip/.jar/.skill), absolute or relative to workspace' },
      entry: { type: 'string', description: 'Exact entry name, or a unique suffix/substring' },
      offset: { type: 'number', description: 'Optional 1-based start line for paginated text reading' },
      limit: { type: 'number', description: 'Optional max lines to return when paginating (default 400 when offset is set, max 2000)' },
      max_bytes: { type: 'number', description: 'Max bytes to return (default 65536, max 1048576); larger text entries return truncated preview with pagination hints' },
      encoding: { type: 'string', description: 'Text/filename encoding when not UTF-8, e.g. gbk (default auto)' },
      summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
    },
    required: ['path', 'entry'],
  },
};

const ARCHIVE_SEARCH_SCHEMA: ToolSchema = {
  name: 'archive_search',
  description: 'Search text entries inside a .zip/.jar/.skill archive by regex or literal string without extracting to disk. Ideal for finding keys, SQL statements, XML configs, or strings inside exported zip bundles or jars without writing Python zipfile scripts.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Archive path (.zip/.jar/.skill), absolute or relative to workspace' },
      pattern: { type: 'string', description: 'JavaScript regex (or literal text when fixed_strings=true)' },
      entry_filter: { type: 'string', description: 'Optional substring to restrict which archive entries are searched (e.g. ".sql", "ucom/", ".xml")' },
      case_sensitive: { type: 'boolean', description: 'Case-sensitive match (default false)' },
      fixed_strings: { type: 'boolean', description: 'Treat pattern as literal substring instead of regex (default false)' },
      max_results: { type: 'number', description: 'Max matching lines to return (default 100, max 300)' },
      encoding: { type: 'string', description: 'Text/filename encoding when not UTF-8, e.g. gbk (default auto)' },
      summary: { type: 'string', description: '用简体中文简述搜索归档的目的，20字以内' },
    },
    required: ['path', 'pattern'],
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
  ARCHIVE_SEARCH_SCHEMA,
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

/**
 * 落盘前校验条目文件类型：
 * 1) 仅当 versionMadeBy === 3（UNIX）时 externalFileAttributes 高 16 位才是 Unix st_mode；
 *    MS-DOS/Java/NTFS 归档不能拿高位当 st_mode 误判。
 * 2) 兼容 Maven plexus-archiver 历史 bug：它常给目录项（如 META-INF/maven/）写出 0o170000，
 *    目录项本身只触发 mkdir，不应阻断解压，更不应阻断 archive_list / archive_read。
 * 3) 严格拦截软链（0o120000）、管道/设备/套接字等危险特殊文件。
 */
function checkExtractableFileType(entry: ZipEntry): void {
  if (entry.versionMadeBy !== 3) return;
  const type = entry.mode & 0o170000;
  if (!type || type === 0o100000 || type === 0o040000) return;
  if (entry.isDir && type === 0o170000) return;
  throw new Error(`归档条目 ${entry.name} 是特殊文件类型（${type.toString(8)}），拒绝解压`);
}

async function readExact(fh: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, position + total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  return total === length ? buf : buf.subarray(0, total);
}

/** 仅读尾部 EOCD + 中央目录，支持 >200MB 大归档低内存列出与单条目提取 */
export async function readZipEntries(abs: string, encoding?: string): Promise<{ entries: ZipEntry[]; fileSize: number }> {
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) throw new Error(`归档不存在或不是文件：${abs}`);
  if (st.size > MAX_ARCHIVE_BYTES) {
    throw new Error(`归档超过 ${Math.round(MAX_ARCHIVE_BYTES / 1024 / 1024)}MB，拒绝处理`);
  }
  const fh = await open(abs, 'r');
  try {
    const tailLen = Math.min(st.size, 22 + 65535);
    const tail = await readExact(fh, st.size - tailLen, tailLen);
    const eocd = findEocd(tail);
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 归档（条目数或偏移量超过 4GB）');
    }
    if (count > MAX_ENTRIES) throw new Error(`归档条目过多（${count}），上限 ${MAX_ENTRIES}`);
    if (cdSize > MAX_CENTRAL_DIR_BYTES) throw new Error('归档中央目录过大，拒绝处理');
    if (cdOffset + cdSize > st.size) throw new Error('归档中央目录损坏');

    const cdBuf = await readExact(fh, cdOffset, cdSize);
    const entries: ZipEntry[] = [];
    let offset = 0;
    for (let i = 0; i < count; i++) {
      if (offset + 46 > cdBuf.length || cdBuf.readUInt32LE(offset) !== CENTRAL_SIG) {
        throw new Error('归档中央目录损坏');
      }
      const versionMadeBy = cdBuf.readUInt8(offset + 5);
      const flags = cdBuf.readUInt16LE(offset + 8);
      const method = cdBuf.readUInt16LE(offset + 10);
      const compressedSize = cdBuf.readUInt32LE(offset + 20);
      const size = cdBuf.readUInt32LE(offset + 24);
      const nameLen = cdBuf.readUInt16LE(offset + 28);
      const extraLen = cdBuf.readUInt16LE(offset + 30);
      const commentLen = cdBuf.readUInt16LE(offset + 32);
      const mode = cdBuf.readUInt32LE(offset + 38) >>> 16;
      const localOffset = cdBuf.readUInt32LE(offset + 42);
      const end = offset + 46 + nameLen + extraLen + commentLen;
      if (end > cdBuf.length) throw new Error('归档中央目录损坏');
      if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
        throw new Error('暂不支持 ZIP64 归档条目');
      }

      const name = decodeName(cdBuf.subarray(offset + 46, offset + 46 + nameLen), (flags & 0x800) !== 0, encoding);
      const unixDir = versionMadeBy === 3 && (mode & 0o170000) === 0o040000;
      entries.push({
        name,
        size,
        compressedSize,
        method,
        flags,
        versionMadeBy,
        mode,
        localOffset,
        isDir: name.endsWith('/') || unixDir,
      });
      offset = end;
    }
    return { entries, fileSize: st.size };
  } finally {
    await fh.close();
  }
}

/** 按 localOffset 精准读取并解压单个条目（不读整个归档） */
export async function readZipEntryBuffer(fh: FileHandle, fileSize: number, entry: ZipEntry, maxOutputBytes = MAX_SINGLE_FILE_BYTES): Promise<Buffer> {
  if ((entry.flags & 0x1) !== 0) throw new Error(`归档条目 ${entry.name} 已加密，无法解压`);
  if (entry.isDir) return Buffer.alloc(0);
  if (entry.localOffset + 30 > fileSize) throw new Error(`归档条目 ${entry.name} 的本地文件头损坏`);
  const localHdr = await readExact(fh, entry.localOffset, 30);
  if (localHdr.length < 30 || localHdr.readUInt32LE(0) !== LOCAL_SIG) {
    throw new Error(`归档条目 ${entry.name} 的本地文件头损坏`);
  }
  const nameLen = localHdr.readUInt16LE(26);
  const extraLen = localHdr.readUInt16LE(28);
  const start = entry.localOffset + 30 + nameLen + extraLen;
  if (start + entry.compressedSize > fileSize) {
    throw new Error(`归档条目 ${entry.name} 的数据不完整`);
  }
  const raw = await readExact(fh, start, entry.compressedSize);
  if (entry.method === 0) {
    if (raw.length > maxOutputBytes) {
      throw new Error(`归档条目 ${entry.name} 超过 ${Math.round(maxOutputBytes / 1024 / 1024)}MB`);
    }
    return raw;
  }
  if (entry.method !== 8) throw new Error(`归档条目 ${entry.name} 使用不支持的压缩算法 ${entry.method}`);
  try {
    const data = inflateRawSync(raw, { maxOutputLength: maxOutputBytes + 1 });
    if (data.length > maxOutputBytes) throw new Error('too large');
    return data;
  } catch {
    throw new Error(`归档条目 ${entry.name} 解压失败或超过 ${Math.round(maxOutputBytes / 1024 / 1024)}MB`);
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

async function resolveArchivePath(args: Record<string, unknown>, workspace?: string | null): Promise<{ abs: string; encoding?: string }> {
  const rawPath = asString(args.path);
  if (!rawPath) throw new Error('缺少 path 参数');
  const abs = await resolveToolPath(rawPath, workspace);
  return { abs, encoding: asString(args.encoding) || undefined };
}

async function archiveList(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const { abs, encoding } = await resolveArchivePath(args, workspace);
  const { entries } = await readZipEntries(abs, encoding);
  const filter = asString(args.filter);
  const maxEntries = Math.min(MAX_LIST_ENTRIES, Math.max(1, Math.floor(Number(args.max_entries) || 200)));
  const filtered = filter ? entries.filter((e) => e.name.includes(filter)) : entries;
  const shown = filtered.slice(0, maxEntries);
  const files = entries.filter((e) => !e.isDir).length;
  const header = `归档：${abs}\n条目 ${entries.length}（文件 ${files}，目录 ${entries.length - files}）`;
  if (!shown.length) return `${header}\n没有匹配的条目`;
  const lines = shown.map((e) => `${e.isDir ? 'd' : '-'} ${formatBytes(e.size).padStart(9)}  ${e.name}`);
  const omitted = filtered.length - shown.length;
  return header + '\n' + lines.join('\n') + (omitted > 0 ? `\n…[省略 ${omitted} 条，可用 filter 或 max_entries 继续查看]` : '');
}

function detectUtf16Bom(data: Buffer): 'utf-16le' | 'utf-16be' | null {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return 'utf-16le';
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return 'utf-16be';
  return null;
}

function isBinaryBuffer(data: Buffer): boolean {
  if (detectUtf16Bom(data)) return false;
  const sample = data.subarray(0, 4096);
  if (sample.includes(0)) return true;
  let ctrl = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b < 0x09 || (b > 0x0d && b < 0x20)) ctrl++;
  }
  return sample.length > 0 && ctrl / sample.length > 0.15;
}

async function archiveRead(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const { abs, encoding } = await resolveArchivePath(args, workspace);
  const wanted = asString(args.entry);
  if (!wanted) throw new Error('缺少 entry 参数：先用 archive_list 查看条目名');
  const { entries, fileSize } = await readZipEntries(abs, encoding);
  let entry = entries.find((e) => e.name === wanted);
  if (!entry) {
    const matches = entries.filter((e) => e.name === wanted || e.name.endsWith('/' + wanted) || e.name.includes(wanted));
    if (matches.length === 1) entry = matches[0];
    else if (matches.length > 1) throw new Error(`条目 ${wanted} 匹配到 ${matches.length} 项，请用 archive_list 取完整名称`);
  }
  if (!entry) throw new Error(`归档里没有条目 ${wanted}`);
  const maxBytes = Math.min(MAX_READ_BYTES, Math.max(256, Math.floor(Number(args.max_bytes) || DEFAULT_READ_BYTES)));

  const fh = await open(abs, 'r');
  let data: Buffer;
  try {
    data = await readZipEntryBuffer(fh, fileSize, entry);
  } finally {
    await fh.close();
  }

  const label = `[archive_read] ${abs} ! ${entry.name}（${data.length} 字节）`;
  if (isBinaryBuffer(data)) {
    if (data.length > maxBytes) {
      throw new Error(`二进制条目 ${entry.name} 有 ${data.length} 字节，超过 max_bytes=${maxBytes}；请用 archive_extract 落盘处理`);
    }
    return `${label}\n二进制条目，base64：\n${data.toString('base64')}`;
  }

  const utf16Bom = detectUtf16Bom(data);
  const fullText = utf16Bom
    ? new TextDecoder(utf16Bom).decode(data.subarray(2)).replace(/\r\n/g, '\n')
    : decodeName(data, false, encoding);
  const hasLinePagination = args.offset !== undefined || args.limit !== undefined;
  if (hasLinePagination) {
    const allLines = fullText.split('\n');
    const offset = Math.max(1, Math.floor(Number(args.offset) || 1));
    const limit = Math.min(2000, Math.max(1, Math.floor(Number(args.limit) || 400)));
    const slice = allLines.slice(offset - 1, offset - 1 + limit);
    const body = slice.map((l, i) => `${offset + i}\t${l.length > 4000 ? l.slice(0, 4000) + `…[行长 ${l.length} 字已截断]` : l}`).join('\n');
    const end = offset - 1 + slice.length;
    const footer = end < allLines.length
      ? `\n…[共 ${allLines.length} 行，已显示 ${offset}-${end}，用 offset=${end + 1} 继续读]`
      : '';
    return spillLargeOutput(`${label}\n${body}${footer}`, { toolName: 'archive_read', maxChars: Math.max(maxBytes, 32_000) });
  }

  // 未传 offset/limit 但文本大于 maxBytes：不再直接报错迫使解压，改为返回前段内容 + 分页/搜索提示
  if (Buffer.byteLength(fullText, 'utf8') > maxBytes) {
    const allLines = fullText.split('\n');
    const outLines: string[] = [];
    let used = 0;
    for (let i = 0; i < allLines.length; i++) {
      const rawLine = allLines[i];
      const line = rawLine.length > 4000 ? rawLine.slice(0, 4000) + `…[行长 ${rawLine.length} 字已截断]` : rawLine;
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (outLines.length > 0 && used + lineBytes > maxBytes) break;
      outLines.push(`${i + 1}\t${line}`);
      used += lineBytes;
    }
    const shown = outLines.length;
    return `${label}\n${outLines.join('\n')}\n…[共 ${allLines.length} 行 / ${data.length} 字节，已按 max_bytes=${maxBytes} 截断至第 ${shown} 行；可用 offset=${shown + 1}&limit=400 继续分页读，或用 archive_search 直接定位关键词]`;
  }
  return `${label}\n${fullText}`;
}

async function archiveSearch(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const { abs, encoding } = await resolveArchivePath(args, workspace);
  const rawPattern = typeof args.pattern === 'string' ? args.pattern : '';
  if (!rawPattern) throw new Error('缺少 pattern 参数');
  const caseSensitive = args.case_sensitive === true;
  const fixedStrings = args.fixed_strings === true;
  const rawEntryFilter = asString(args.entry_filter);
  const entryFilterLower = rawEntryFilter.toLowerCase();
  let entryFilterRegex: RegExp | null = null;
  if (rawEntryFilter) {
    try {
      entryFilterRegex = new RegExp(rawEntryFilter, 'i');
    } catch {
      // 兼容模型传简单通配符（如 *.yml）
      if (rawEntryFilter.includes('*')) {
        const escaped = rawEntryFilter.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
        try { entryFilterRegex = new RegExp(`^${escaped}$`, 'i'); } catch { entryFilterRegex = null; }
      }
    }
  }
  const maxResults = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(Number(args.max_results) || DEFAULT_SEARCH_RESULTS)));

  let regex: RegExp;
  try {
    const src = fixedStrings ? rawPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : rawPattern;
    regex = new RegExp(src, caseSensitive ? '' : 'i');
  } catch (e) {
    throw new Error(`正则表达式无效：${(e as Error).message}（纯文本搜索请传 fixed_strings=true）`);
  }

  const { entries, fileSize } = await readZipEntries(abs, encoding);
  const hits: string[] = [];
  let scanned = 0;
  let skippedLarge = 0;
  let skippedBinary = 0;
  let hitEntries = 0;
  let truncated = false;

  const fh = await open(abs, 'r');
  try {
    for (const entry of entries) {
      if (entry.isDir) continue;
      if (rawEntryFilter && !entry.name.toLowerCase().includes(entryFilterLower) && !(entryFilterRegex && entryFilterRegex.test(entry.name))) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTS.has(ext)) { skippedBinary++; continue; }
      if (entry.size > MAX_SEARCH_ENTRY_BYTES || (entry.flags & 0x1) !== 0) { skippedLarge++; continue; }

      let data: Buffer;
      try {
        data = await readZipEntryBuffer(fh, fileSize, entry, MAX_SEARCH_ENTRY_BYTES);
      } catch {
        skippedLarge++;
        continue;
      }
      if (isBinaryBuffer(data)) { skippedBinary++; continue; }

      scanned++;
      const text = decodeName(data, false, encoding);
      const lines = text.split('\n');
      let entryMatched = false;
      for (let i = 0; i < lines.length; i++) {
        if (!regex.test(lines[i])) continue;
        if (!entryMatched) { entryMatched = true; hitEntries++; }
        const line = lines[i].length > MAX_SEARCH_LINE_LEN
          ? lines[i].slice(0, MAX_SEARCH_LINE_LEN) + '…'
          : lines[i];
        hits.push(`${entry.name}:${i + 1}: ${line}`);
        if (hits.length >= maxResults) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
    }
  } finally {
    await fh.close();
  }

  if (!hits.length) {
    const notes = [`扫描了 ${scanned} 个文本条目`];
    if (skippedLarge) notes.push(`跳过 ${skippedLarge} 个 >2MB/加密条目`);
    if (skippedBinary) notes.push(`跳过 ${skippedBinary} 个二进制条目`);
    return `在 ${abs} 中未找到匹配「${rawPattern}」的内容（${notes.join('，')}）`;
  }
  const header = `[archive_search] ${abs}（命中 ${hits.length} 行，覆盖 ${hitEntries} 个条目，扫描 ${scanned} 个条目）`;
  const footer = truncated ? `\n…[已达上限 ${maxResults} 条，可用 entry_filter 缩小范围]` : '';
  return spillLargeOutput(`${header}\n${hits.join('\n')}${footer}`, { toolName: 'archive_search', maxChars: 40_000 });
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
  const { abs, encoding } = await resolveArchivePath(args, workspace);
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

  const { entries, fileSize } = await readZipEntries(abs, encoding);
  const filter = asString(args.filter);
  const selected = filter ? entries.filter((e) => e.name.includes(filter)) : entries;
  if (!selected.length) throw new Error('没有匹配的归档条目');
  if (selected.length > MAX_EXTRACT_ENTRIES) {
    throw new Error(`待解压条目过多（${selected.length}），上限 ${MAX_EXTRACT_ENTRIES}；请传 filter 分批解压`);
  }

  // 落盘前预检：路径穿越、特殊文件类型与解压总大小防 zip bomb
  let totalSize = 0;
  for (const entry of selected) {
    safeEntryName(entry.name);
    checkExtractableFileType(entry);
    if (!entry.isDir) totalSize += entry.size;
    if (totalSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`归档解压后总大小超过 ${Math.round(MAX_UNCOMPRESSED_BYTES / 1024 / 1024)}MB，拒绝解压`);
    }
  }

  await mkdir(target, { recursive: true });
  const rootReal = await realpath(target);

  let extracted = 0;
  const fh = await open(abs, 'r');
  try {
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
      const data = await readZipEntryBuffer(fh, fileSize, entry);
      await mkdir(path.dirname(dest), { recursive: true });
      await assertInsideRoot(rootReal, path.dirname(dest), entry.name);
      await writeFile(dest, data);
      extracted++;
    }
  } finally {
    await fh.close();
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
  if (name === 'archive_search') return archiveSearch(args, workspace);
  if (name === 'archive_extract') return archiveExtract(args, workspace);
  throw new Error(`Unknown archive tool: ${name}`);
}

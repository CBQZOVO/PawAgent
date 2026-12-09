// 只读文件系统工具：list_dir / search_file / search_content。
// 目的：给只读子代理（code-explorer）真正的探查能力，同时不开 run_command——
// Paw 没有沙箱，工具白名单是唯一的安全边界。
import { createReadStream } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { ToolSchema } from '@paw/shared';
import { resolveToolPath } from '../workspace.js';
import { spillLargeOutput } from './output-guard.js';

// 跳过的大目录/产物目录（探查它们只会浪费轮次）
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '.output',
  'coverage', '__pycache__', '.venv', 'venv', 'target', '.idea', '.gradle', 'out',
  '.pnpm-store', '.turbo', '.cache', '.vite', '.parcel-cache', '.pytest_cache', '.mypy_cache', '.ruff_cache',
]);
// 常见二进制后缀：search_content 直接跳过，免去无效的 stat + readFile 系统调用
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff', '.icns',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.skill', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.mov', '.avi', '.mkv',
  '.wasm', '.pyc', '.pyo', '.class', '.jar', '.so', '.dylib', '.dll', '.exe', '.bin',
  '.db', '.sqlite', '.sqlite3',
]);
const MAX_ENTRIES = 500;      // list_dir 条目上限
const MAX_FILES = 20000;      // search_file / search_content 遍历文件上限
const DEFAULT_MAX_HITS = 200; // search_content 默认命中上限
const HARD_MAX_HITS = 500;    // search_content 允许调大的硬上限
const MAX_LINE_LEN = 400;     // 命中行截断长度
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 目录递归搜索跳过 >2MB 的大产物文件
const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024; // 显式指定单文件（如 .log/.txt）放宽至 64MB
const BINARY_PROBE_BYTES = 8192; // 前 8KB 含 NUL 字节即视为二进制，避免整文件解码
const SEARCH_CONCURRENCY = 16;

export type SearchOutputMode = 'content' | 'files_with_matches' | 'count';

export interface SearchContentOptions {
  glob?: string;
  excludeGlob?: string;
  caseSensitive?: boolean;
  fixedStrings?: boolean;
  contextLines?: number;
  outputMode?: SearchOutputMode;
  maxResults?: number;
  multiline?: boolean;
  includeHidden?: boolean;
}

export const FS_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'list_dir',
    description: 'List directory contents (read-only). Returns entries with type and size. Skips node_modules/.git etc. Absolute path, or relative to workspace root.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (absolute, or relative to workspace root)' },
        summary: { type: 'string', description: '用简体中文简述本次调用的目的，20字以内' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_file',
    description: 'Find files by glob pattern (read-only), e.g. "**/*.{ts,tsx}" or "src/**/use*.ts". Returns absolute file paths. Skips node_modules/.git etc.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern. Supports **, *, ?, {a,b} brace expansion, comma-separated patterns, and !exclude' },
        path: { type: 'string', description: 'Root directory to search (absolute, or relative to workspace root). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述本次调用的目的，20字以内' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'search_content',
    description: 'Search file contents by regex or fixed string (read-only). Supports directories (skips >2MB/binary) and explicit single log/text files up to 64MB (streamed). Use output_mode="files_with_matches" or "count" for fast broad discovery; set fixed_strings=true for literal text with special chars; set context_lines (1-10) for surrounding lines; set multiline=true for cross-line patterns.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regex (or literal text when fixed_strings=true), e.g. "useSessions|mergeSessions"' },
        path: { type: 'string', description: 'Root directory or single file to search (absolute, or relative to workspace root). Defaults to workspace root' },
        glob: { type: 'string', description: 'Optional glob filter, supports {a,b}, comma-separated list and !exclude, e.g. "*.{ts,tsx}" or "src/**/*.java,!**/test/**"' },
        exclude_glob: { type: 'string', description: 'Optional glob pattern(s) to exclude, e.g. "*.test.ts,*.spec.ts"' },
        case_sensitive: { type: 'boolean', description: 'Default false (case-insensitive)' },
        fixed_strings: { type: 'boolean', description: 'Treat pattern as literal text instead of regex (default false)' },
        context_lines: { type: 'number', description: 'Optional number of lines before and after each match (0-10, default 0)' },
        output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'], description: 'Output format: "content" (default, matching lines), "files_with_matches" (file paths only, fastest), or "count" (match count per file)' },
        max_results: { type: 'number', description: 'Max matching lines (or files in files_with_matches/count mode), 1-500 (default 200)' },
        multiline: { type: 'boolean', description: 'Allow pattern to match across line breaks (default false)' },
        include_hidden: { type: 'boolean', description: 'Include dotfiles/dotdirs like .github (still skips .git/node_modules, default false)' },
        summary: { type: 'string', description: '用简体中文简述本次调用的目的，20字以内' },
      },
      required: ['pattern'],
    },
  },
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** 按括号外逗号拆分多模式，如 "*.{ts,tsx},!*.test.ts" → ["*.{ts,tsx}", "!*.test.ts"] */
function splitGlobList(raw: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '{') depth++;
    else if (c === '}' && depth > 0) depth--;
    else if (c === ',' && depth === 0) {
      const trimmed = cur.trim();
      if (trimmed) parts.push(trimmed);
      cur = '';
      continue;
    }
    cur += c;
  }
  const tail = cur.trim();
  if (tail) parts.push(tail);
  return parts;
}

/** 展开单层/嵌套花括号 {a,b,c}，上限 64 条防止组合爆炸 */
function expandBraces(pattern: string, limit = 64): string[] {
  let openIdx = -1;
  let closeIdx = -1;
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '{') {
      if (depth === 0) openIdx = i;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0 && openIdx >= 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (openIdx < 0 || closeIdx < 0) return [pattern];

  const prefix = pattern.slice(0, openIdx);
  const body = pattern.slice(openIdx + 1, closeIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const alts = splitGlobList(body);
  if (alts.length <= 1) return [pattern];

  const out: string[] = [];
  for (const alt of alts) {
    if (out.length >= limit) break;
    for (const expanded of expandBraces(prefix + alt + suffix, limit - out.length)) {
      out.push(expanded);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** 单条已展开 glob → RegExp（** 跨层级，* 单层，? 单字符） */
function singleGlobToRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // **/ 允许匹配零层目录
        if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$');
}

interface GlobMatcher {
  match(relPosix: string, baseName: string): boolean;
}

/** 编译组合 glob（支持 {a,b}、逗号分隔、! 排除以及独立的 excludeGlob） */
function compileGlobMatcher(glob?: string, excludeGlob?: string): GlobMatcher | null {
  const includes: RegExp[] = [];
  const excludes: RegExp[] = [];

  const addPatterns = (raw: string | undefined, forceExclude: boolean) => {
    if (!raw) return;
    for (const item of splitGlobList(raw)) {
      const isNeg = forceExclude || item.startsWith('!');
      const cleaned = (!forceExclude && item.startsWith('!')) ? item.slice(1).trim() : item;
      if (!cleaned) continue;
      const target = isNeg ? excludes : includes;
      for (const expanded of expandBraces(cleaned)) {
        target.push(singleGlobToRegex(expanded));
      }
    }
  };

  addPatterns(glob, false);
  addPatterns(excludeGlob, true);
  if (!includes.length && !excludes.length) return null;

  return {
    match(relPosix: string, baseName: string): boolean {
      if (includes.length > 0 && !includes.some((r) => r.test(relPosix) || r.test(baseName))) {
        return false;
      }
      if (excludes.length > 0 && excludes.some((r) => r.test(relPosix) || r.test(baseName))) {
        return false;
      }
      return true;
    },
  };
}

/** 深度优先遍历文件（跳过 SKIP_DIRS），带总量上限。返回绝对路径。 */
async function* walkFiles(
  root: string,
  budget: { left: number },
  signal?: AbortSignal,
  includeHidden = false,
): AsyncGenerator<string> {
  if (signal?.aborted) return;
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (budget.left <= 0 || signal?.aborted) return;
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (!includeHidden && e.name.startsWith('.')) continue;
      yield* walkFiles(full, budget, signal, includeHidden);
    } else if (e.isFile()) {
      if (!includeHidden && e.name.startsWith('.')) continue;
      budget.left--;
      yield full;
    }
  }
}

async function listDir(dir: string): Promise<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  const slice = entries.slice(0, MAX_ENTRIES);
  const lines = await Promise.all(slice.map(async (e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return `${full}/`;
    try { return `${full} (${(await stat(full)).size}B)`; } catch { return full; }
  }));
  if (entries.length > MAX_ENTRIES) lines.push(`… 共 ${entries.length} 项，只显示前 ${MAX_ENTRIES} 项`);
  return lines.length ? lines.join('\n') : '（空目录）';
}

async function searchFile(pattern: string, root: string, signal?: AbortSignal): Promise<string> {
  const matcher = compileGlobMatcher(pattern);
  if (!matcher) return '没有匹配的文件（模式为空）';
  const hits: string[] = [];
  for await (const file of walkFiles(root, { left: MAX_FILES }, signal)) {
    if (signal?.aborted) throw new Error('搜索已取消');
    const rel = toPosix(path.relative(root, file));
    if (matcher.match(rel, path.basename(file))) hits.push(file);
    if (hits.length >= DEFAULT_MAX_HITS) break;
  }
  if (!hits.length) return '没有匹配的文件（换个模式或放宽范围再试）';
  return hits.join('\n') + (hits.length >= DEFAULT_MAX_HITS ? `\n… 命中超过 ${DEFAULT_MAX_HITS} 条，已截断` : '');
}

/** 检测前 8KB 是否含 NUL 字节，避免把无后缀二进制文件整块解码成 UTF-8 */
function hasNulByte(buf: Buffer): boolean {
  const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function probeBinaryFile(file: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(file, 'r');
    const buf = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, BINARY_PROBE_BYTES, 0);
    return hasNulByte(buf.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * 格式化输出行：
 * - 去尾 `\r`，`ctxLines === 0` 时 trim 掉缩进节省 token；
 * - 超过 MAX_LINE_LEN 且命中点在后半段时，以命中点为中心截取窗口并补 `…`，
 *   避免压缩代码或超长日志把真正命中的片段截丢。
 */
function formatLineForOutput(rawLine: string, lineRe: RegExp, isMatch: boolean, trimIndent: boolean): string {
  const cleaned = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const text = trimIndent ? cleaned.trim() : cleaned;
  if (text.length <= MAX_LINE_LEN) return text;
  if (!isMatch) return text.slice(0, MAX_LINE_LEN) + '…';

  lineRe.lastIndex = 0;
  const m = lineRe.exec(text);
  if (!m || m.index + m[0].length <= MAX_LINE_LEN - 20) {
    return text.slice(0, MAX_LINE_LEN) + '…';
  }
  const lead = 120;
  const start = Math.max(0, m.index - lead);
  const end = Math.min(text.length, start + MAX_LINE_LEN);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return prefix + text.slice(start, end) + suffix;
}

interface FileSearchResult {
  file: string;
  scanned: boolean;
  skippedLarge?: boolean;
  binaryError?: string;
  matchCount: number;
  truncatedInFile?: boolean;
  outputBlocks: string[];
}

/** 对已读入内存的单文件文本执行匹配（支持单行 / 多行 / 上下文 / count / files_with_matches） */
function searchTextInMemory(
  file: string,
  text: string,
  opts: {
    rawPattern: string;
    literalPattern?: string;
    caseSensitive: boolean;
    outputMode: SearchOutputMode;
    ctxLines: number;
    maxForFile: number;
    multiline: boolean;
  },
): FileSearchResult {
  const { rawPattern, literalPattern, caseSensitive, outputMode, ctxLines, maxForFile, multiline } = opts;
  const lineRe = new RegExp(rawPattern, caseSensitive ? '' : 'i');

  // 整文件快速预检：99% 未命中文件直接跳过 split('\n') 与逐行匹配
  if (literalPattern !== undefined && caseSensitive) {
    if (!text.includes(literalPattern)) {
      return { file, scanned: true, matchCount: 0, outputBlocks: [] };
    }
  } else {
    const preflightRe = new RegExp(rawPattern, (caseSensitive ? '' : 'i') + (multiline ? 'ms' : 'm'));
    if (!preflightRe.test(text)) {
      return { file, scanned: true, matchCount: 0, outputBlocks: [] };
    }
  }

  if (outputMode === 'files_with_matches') {
    return { file, scanned: true, matchCount: 1, outputBlocks: [file] };
  }

  const lines = text.split('\n');

  // 多行模式：用全局正则在整文件上定位所有跨行匹配，并反算涉及的行号
  if (multiline) {
    const lineStarts: number[] = new Array(lines.length);
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      lineStarts[i] = offset;
      offset += lines[i].length + 1;
    }
    const offsetToLine = (pos: number): number => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };

    const gRe = new RegExp(rawPattern, (caseSensitive ? 'gms' : 'gims'));
    const matchedLineSet = new Set<number>();
    let matchCount = 0;
    let truncatedInFile = false;
    let m: RegExpExecArray | null;
    while ((m = gRe.exec(text)) !== null) {
      if (m[0].length === 0) {
        gRe.lastIndex++;
        continue;
      }
      if (outputMode === 'content' && matchCount >= maxForFile) {
        truncatedInFile = true;
        break;
      }
      matchCount++;
      if (outputMode === 'content') {
        const startLn = offsetToLine(m.index);
        const endPos = Math.max(m.index, m.index + m[0].length - (m[0].endsWith('\n') ? 2 : 1));
        const endLn = offsetToLine(endPos);
        for (let ln = startLn; ln <= endLn; ln++) matchedLineSet.add(ln);
      }
    }

    if (outputMode === 'count') {
      return { file, scanned: true, matchCount, outputBlocks: [] };
    }
    const matchedIdx = Array.from(matchedLineSet).sort((a, b) => a - b);
    return {
      file,
      scanned: true,
      matchCount,
      truncatedInFile,
      outputBlocks: buildContentBlocks(file, lines, matchedIdx, ctxLines, lineRe),
    };
  }

  // 单行模式
  if (outputMode === 'count') {
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lineRe.test(lines[i])) count++;
    }
    return { file, scanned: true, matchCount: count, outputBlocks: [] };
  }

  const matchedIdx: number[] = [];
  let truncatedInFile = false;
  for (let i = 0; i < lines.length; i++) {
    if (lineRe.test(lines[i])) {
      if (matchedIdx.length >= maxForFile) {
        truncatedInFile = true;
        break;
      }
      matchedIdx.push(i);
    }
  }
  return {
    file,
    scanned: true,
    matchCount: matchedIdx.length,
    truncatedInFile,
    outputBlocks: buildContentBlocks(file, lines, matchedIdx, ctxLines, lineRe),
  };
}

/** 把同一文件的命中行索引组装为输出行（支持 context_lines 区间合并与 `--` 分隔） */
function buildContentBlocks(
  file: string,
  lines: string[],
  matchedIdx: number[],
  ctxLines: number,
  lineRe: RegExp,
): string[] {
  if (!matchedIdx.length) return [];
  if (ctxLines === 0) {
    return matchedIdx.map((i) => `${file}:${i + 1}: ${formatLineForOutput(lines[i], lineRe, true, true)}`);
  }
  const matchedSet = new Set(matchedIdx);
  const ranges: Array<[number, number]> = [];
  for (const idx of matchedIdx) {
    const rs = Math.max(0, idx - ctxLines);
    const reEnd = Math.min(lines.length - 1, idx + ctxLines);
    const prev = ranges[ranges.length - 1];
    if (prev && rs <= prev[1] + 1) prev[1] = Math.max(prev[1], reEnd);
    else ranges.push([rs, reEnd]);
  }
  const blocks: string[] = [];
  for (const [rs, reEnd] of ranges) {
    const blockLines: string[] = [];
    for (let ln = rs; ln <= reEnd; ln++) {
      const isHit = matchedSet.has(ln);
      const sep = isHit ? ':' : '-';
      blockLines.push(`${file}${sep}${ln + 1}${sep} ${formatLineForOutput(lines[ln], lineRe, isHit, false)}`);
    }
    blocks.push(blockLines.join('\n'));
  }
  return [blocks.join('\n--\n')];
}

/** 大单文件（>2MB，<=64MB）流式按行扫描：避免 64MB 一次性 split 撑爆内存，支持命中上限提前停止 */
async function searchSingleFileStream(
  file: string,
  opts: {
    rawPattern: string;
    caseSensitive: boolean;
    outputMode: SearchOutputMode;
    ctxLines: number;
    maxResults: number;
    signal?: AbortSignal;
  },
): Promise<FileSearchResult> {
  const { rawPattern, caseSensitive, outputMode, ctxLines, maxResults, signal } = opts;
  if (await probeBinaryFile(file)) {
    return {
      file,
      scanned: false,
      binaryError: `该文件包含二进制数据（${file}），无法按文本正则搜索`,
      matchCount: 0,
      outputBlocks: [],
    };
  }

  const lineRe = new RegExp(rawPattern, caseSensitive ? '' : 'i');
  const stream = createReadStream(file, { encoding: 'utf-8', highWaterMark: 128 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const onAbort = () => { rl.close(); stream.destroy(); };
  signal?.addEventListener('abort', onAbort, { once: true });

  let lineNo = 0;
  let matchCount = 0;
  let truncatedInFile = false;
  const outLines: string[] = [];

  // ctxLines > 0 时使用滑动前文窗口与后文计数器
  const prevBuf: Array<{ ln: number; text: string }> = [];
  let afterLeft = 0;
  let lastEmittedLn = 0;
  let hasEmitted = false;

  try {
    for await (const line of rl) {
      if (signal?.aborted) throw new Error('搜索已取消');
      lineNo++;
      const isHit = lineRe.test(line);

      if (outputMode === 'files_with_matches') {
        if (isHit) {
          matchCount = 1;
          outLines.push(file);
          rl.close();
          stream.destroy();
          break;
        }
        continue;
      }

      if (outputMode === 'count') {
        if (isHit) matchCount++;
        continue;
      }

      if (ctxLines === 0) {
        if (isHit) {
          if (matchCount >= maxResults) {
            truncatedInFile = true;
            rl.close();
            stream.destroy();
            break;
          }
          matchCount++;
          outLines.push(`${file}:${lineNo}: ${formatLineForOutput(line, lineRe, true, true)}`);
        }
        continue;
      }

      // ctxLines > 0
      if (isHit && matchCount < maxResults) {
        matchCount++;
        const firstCtxLn = prevBuf.length ? prevBuf[0].ln : lineNo;
        if (hasEmitted && firstCtxLn > lastEmittedLn + 1) {
          outLines.push('--');
        }
        for (const p of prevBuf) {
          if (p.ln > lastEmittedLn) {
            outLines.push(`${file}-${p.ln}- ${formatLineForOutput(p.text, lineRe, false, false)}`);
            lastEmittedLn = p.ln;
          }
        }
        prevBuf.length = 0;
        outLines.push(`${file}:${lineNo}: ${formatLineForOutput(line, lineRe, true, false)}`);
        lastEmittedLn = lineNo;
        hasEmitted = true;
        afterLeft = ctxLines;
      } else if (isHit && matchCount >= maxResults) {
        truncatedInFile = true;
        if (afterLeft <= 0) {
          rl.close();
          stream.destroy();
          break;
        }
        // 仍有上一条命中的后文需要补齐，顺便把当前行作为后文输出后结束
        outLines.push(`${file}-${lineNo}- ${formatLineForOutput(line, lineRe, false, false)}`);
        lastEmittedLn = lineNo;
        afterLeft--;
        if (afterLeft <= 0) {
          rl.close();
          stream.destroy();
          break;
        }
      } else if (afterLeft > 0) {
        outLines.push(`${file}-${lineNo}- ${formatLineForOutput(line, lineRe, false, false)}`);
        lastEmittedLn = lineNo;
        afterLeft--;
        if (truncatedInFile && afterLeft <= 0) {
          rl.close();
          stream.destroy();
          break;
        }
      } else {
        prevBuf.push({ ln: lineNo, text: line });
        if (prevBuf.length > ctxLines) prevBuf.shift();
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    rl.close();
    stream.destroy();
  }

  if (signal?.aborted) throw new Error('搜索已取消');
  return {
    file,
    scanned: true,
    matchCount,
    truncatedInFile,
    outputBlocks: outLines,
  };
}

async function searchContent(
  pattern: string,
  root: string,
  options: SearchContentOptions = {},
  signal?: AbortSignal,
): Promise<string> {
  if (!pattern) return '正则无效: 搜索模式不能为空';
  const caseSensitive = options.caseSensitive === true;
  const fixedStrings = options.fixedStrings === true;
  const multiline = options.multiline === true;
  const includeHidden = options.includeHidden === true;
  const outputMode: SearchOutputMode = options.outputMode === 'files_with_matches' || options.outputMode === 'count'
    ? options.outputMode
    : 'content';
  const ctxLines = outputMode === 'content' ? Math.min(10, Math.max(0, Math.floor(options.contextLines || 0))) : 0;
  const maxResults = Math.min(HARD_MAX_HITS, Math.max(1, Math.floor(options.maxResults || DEFAULT_MAX_HITS)));

  const rawPattern = fixedStrings ? escapeRegExp(pattern) : pattern;
  try {
    // 提前校验正则合法性
    new RegExp(rawPattern, caseSensitive ? '' : 'i');
  } catch (e) {
    return `正则无效: ${(e as Error).message}`;
  }

  const globMatcher = compileGlobMatcher(options.glob, options.excludeGlob);
  const st = await stat(root).catch(() => null);
  if (!st) return `路径不存在：${root}`;
  const singleFile = st.isFile();
  if (singleFile && st.size > MAX_SINGLE_FILE_BYTES) {
    return `文件大小 ${(st.size / 1024 / 1024).toFixed(1)}MB 超过 search_content 单文件上限（64MB），请改用 run_command 的 grep -n / awk 分段过滤`;
  }

  // 大单文件（>2MB）且非多行模式走流式扫描，内存 O(1)
  if (singleFile && st.size > MAX_FILE_BYTES && !multiline) {
    const res = await searchSingleFileStream(root, {
      rawPattern,
      caseSensitive,
      outputMode,
      ctxLines,
      maxResults,
      signal,
    });
    if (res.binaryError) return res.binaryError;
    if (res.matchCount === 0) return `没有命中（扫描了 1 个文件）。换个正则/放宽条件再试`;
    if (outputMode === 'count') return `${root}: ${res.matchCount}`;
    const body = res.outputBlocks.join('\n');
    const note = res.truncatedInFile ? `\n… 命中超过 ${maxResults} 条，已截断（缩小范围）` : '';
    return spillLargeOutput(body + note, { toolName: 'search_content', maxChars: 40_000 });
  }

  const byteCap = singleFile ? MAX_SINGLE_FILE_BYTES : MAX_FILE_BYTES;
  const candidates: string[] = [];
  if (singleFile) {
    candidates.push(root);
  } else {
    for await (const file of walkFiles(root, { left: MAX_FILES }, signal, includeHidden)) {
      if (signal?.aborted) throw new Error('搜索已取消');
      if (BINARY_EXTS.has(path.extname(file).toLowerCase())) continue;
      if (globMatcher && !globMatcher.match(toPosix(path.relative(root, file)), path.basename(file))) continue;
      candidates.push(file);
    }
  }

  const hits: string[] = [];
  const countEntries: Array<{ file: string; count: number }> = [];
  let matchCount = 0;
  let hitFiles = 0;
  let scanned = 0;
  let skippedLarge = 0;
  let truncated = false;

  // 有界并发批处理：每批内并发 I/O，批间按确定性文件顺序收口，杜绝跨文件行交错
  for (let i = 0; i < candidates.length; i += SEARCH_CONCURRENCY) {
    if (signal?.aborted) throw new Error('搜索已取消');
    if (outputMode !== 'count' && matchCount >= maxResults) {
      truncated = true;
      break;
    }

    const batch = candidates.slice(i, i + SEARCH_CONCURRENCY);
    const remaining = outputMode === 'count' ? Number.MAX_SAFE_INTEGER : Math.max(1, maxResults - matchCount);

    const results = await Promise.all(batch.map(async (file): Promise<FileSearchResult> => {
      if (signal?.aborted) return { file, scanned: false, matchCount: 0, outputBlocks: [] };
      try {
        const s = await stat(file);
        if (s.size > byteCap) return { file, scanned: false, skippedLarge: true, matchCount: 0, outputBlocks: [] };
        const buf = await readFile(file);
        if (hasNulByte(buf)) {
          return {
            file,
            scanned: false,
            binaryError: singleFile ? `该文件包含二进制数据（${file}），无法按文本正则搜索` : undefined,
            matchCount: 0,
            outputBlocks: [],
          };
        }
        return searchTextInMemory(file, buf.toString('utf-8'), {
          rawPattern,
          literalPattern: fixedStrings ? pattern : undefined,
          caseSensitive,
          outputMode,
          ctxLines,
          maxForFile: remaining,
          multiline,
        });
      } catch {
        return { file, scanned: false, matchCount: 0, outputBlocks: [] };
      }
    }));

    if (signal?.aborted) throw new Error('搜索已取消');

    for (const r of results) {
      if (r.binaryError) return r.binaryError;
      if (r.skippedLarge) { skippedLarge++; continue; }
      if (r.scanned) scanned++;
      if (r.matchCount <= 0) continue;

      if (outputMode === 'count') {
        hitFiles++;
        matchCount += r.matchCount;
        countEntries.push({ file: r.file, count: r.matchCount });
        continue;
      }

      if (matchCount >= maxResults) {
        truncated = true;
        break;
      }

      if (outputMode === 'files_with_matches') {
        hits.push(r.file);
        matchCount++;
        hitFiles++;
        continue;
      }

      // content 模式：如本批前面文件已经消耗了部分额度，则按剩余额度裁切当前文件
      const left = maxResults - matchCount;
      if (r.matchCount <= left) {
        hits.push(...r.outputBlocks);
        matchCount += r.matchCount;
        hitFiles++;
        if (r.truncatedInFile) truncated = true;
      } else {
        // ctxLines === 0 时 r.outputBlocks 每项即一行命中；ctxLines > 0 时按命中行重截较罕见，直接保底输出前 left 条
        if (ctxLines === 0) {
          hits.push(...r.outputBlocks.slice(0, left));
        } else {
          hits.push(...r.outputBlocks);
        }
        matchCount = maxResults;
        hitFiles++;
        truncated = true;
        break;
      }
    }
  }

  if (signal?.aborted) throw new Error('搜索已取消');

  if (outputMode === 'count') {
    if (!countEntries.length) {
      return formatNoHitMessage(scanned, skippedLarge, options.glob);
    }
    countEntries.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
    const shown = countEntries.slice(0, maxResults);
    const lines = shown.map((e) => `${e.file}: ${e.count}`);
    if (countEntries.length > maxResults) {
      lines.push(`… 共 ${countEntries.length} 个文件命中（合计 ${matchCount} 处），已截断仅显示前 ${maxResults} 个`);
    }
    return spillLargeOutput(lines.join('\n'), { toolName: 'search_content', maxChars: 40_000 });
  }

  if (!hits.length) {
    return formatNoHitMessage(scanned, skippedLarge, options.glob);
  }

  let footer = '';
  if (truncated || matchCount >= maxResults) {
    if (outputMode === 'files_with_matches') {
      footer = `\n… 命中文件超过 ${maxResults} 个，已截断（缩小 path 或加 glob 过滤）`;
    } else {
      const skipHint = skippedLarge > 0 ? `，跳过 ${skippedLarge} 个 >2MB 大文件` : '';
      footer = `\n… 命中超过 ${maxResults} 条（覆盖 ${hitFiles} 个文件${skipHint}），已截断（可用 output_mode="files_with_matches" 先定位文件，或缩小范围）`;
    }
  }

  const rawOut = hits.join('\n') + footer;
  return spillLargeOutput(rawOut, { toolName: 'search_content', maxChars: 40_000 });
}

function formatNoHitMessage(scanned: number, skippedLarge: number, glob?: string): string {
  const parts = [`扫描了 ${scanned} 个文件`];
  if (skippedLarge > 0) parts.push(`跳过 ${skippedLarge} 个 >2MB 大文件`);
  const tip = scanned === 0 && glob
    ? '请检查 glob 过滤条件或 path 是否正确'
    : skippedLarge > 0
      ? '换个正则/放宽 glob，或直接指定单个大文件路径再试'
      : '换个正则/放宽 glob 再试';
  return `没有命中（${parts.join('，')}）。${tip}`;
}

/** 三个只读工具的统一入口。root 由调用方固定（一次运行内不漂移）。 */
export async function executeFsTool(name: string, args: Record<string, unknown>, root?: string | null, signal?: AbortSignal): Promise<string> {
  if (name === 'list_dir') {
    return listDir(await resolveToolPath(String(args.path || '.'), root));
  }
  if (name === 'search_file') {
    const rootDir = await resolveToolPath(String(args.path || '.'), root);
    return searchFile(String(args.pattern), rootDir, signal);
  }
  if (name === 'search_content') {
    const rootDir = await resolveToolPath(String(args.path || '.'), root);
    const mode = args.output_mode === 'files_with_matches' || args.output_mode === 'count' || args.output_mode === 'content'
      ? args.output_mode
      : undefined;
    return searchContent(
      String(args.pattern ?? ''),
      rootDir,
      {
        glob: typeof args.glob === 'string' ? args.glob : undefined,
        excludeGlob: typeof args.exclude_glob === 'string' ? args.exclude_glob : undefined,
        caseSensitive: args.case_sensitive === true,
        fixedStrings: args.fixed_strings === true,
        contextLines: typeof args.context_lines === 'number' ? args.context_lines : 0,
        outputMode: mode,
        maxResults: typeof args.max_results === 'number' ? args.max_results : undefined,
        multiline: args.multiline === true,
        includeHidden: args.include_hidden === true,
      },
      signal,
    );
  }
  throw new Error(`Unknown fs tool: ${name}`);
}

export const FS_TOOL_NAMES = new Set(['list_dir', 'search_file', 'search_content']);

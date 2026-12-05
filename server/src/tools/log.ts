// 专用日志读取工具：read_log。
// 支持超大日志尾部高效读取（不整文件读入内存）、按日志级别/正则/时间过滤、
// 自动聚合 Java/Python 多行异常堆栈，并输出结构化 __paw_log__ 载荷供前端 LogCard 交互式展示。
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ToolSchema } from '@paw/kernel';
import { getWorkspaceRoot, resolveToolPath } from '../workspace.js';

export type LogLevel = 'FATAL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'TRACE' | 'OTHER';

export interface LogEntry {
  ts?: string;
  level: LogLevel;
  logger?: string;
  loggerFull?: string;
  message: string;
  stack?: string[];
}

export interface PawLogPayload {
  __paw_log__: true;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sizeLabel: string;
  mtime: string;
  sampledTail?: boolean;
  totalEntries: number;
  counts: Partial<Record<LogLevel, number>>;
  filters?: { level?: string; pattern?: string; since?: string; sinceAnchorDate?: string };
  entries: LogEntry[];
  truncated?: boolean;
}

export const READ_LOG_SCHEMA: ToolSchema = {
  name: 'read_log',
  description: 'Read and inspect a service/application log file read-only (tail mode by default, safe for huge 100MB+ logs). Prefer this over run_command("tail -n ... *.log") or stat+tail. Automatically extracts timestamps, log levels (ERROR/WARN/INFO/DEBUG), short logger names, and groups multi-line Java/Python stack traces so filtering by level or pattern preserves full exceptions. Renders an interactive color-coded log viewer card.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the log file (absolute, or relative to workspace root)' },
      lines: { type: 'number', description: 'Max log entries to return from the end of the file (default 120, max 500)' },
      level: { type: 'string', enum: ['ALL', 'ERROR', 'WARN', 'INFO', 'DEBUG'], description: 'Filter by minimum log level (e.g. ERROR returns ERROR/FATAL + stack traces; WARN returns WARN/ERROR/FATAL)' },
      pattern: { type: 'string', description: 'Optional regex/substring filter (case-insensitive); preserves attached stack traces' },
      since: { type: 'string', description: 'Optional timestamp lower bound. Full date-time (e.g. "2026-12-06 01:15") compares against the log\'s own timestamps; time only (e.g. "01:15:00") is anchored to the LAST day present in the log, so earlier days are not matched.' },
      summary: { type: 'string', description: '用简体中文简述查看日志的目的，20字以内' },
    },
    required: ['path'],
  },
};

const DEFAULT_ENTRIES = 120;
const MAX_ENTRIES = 500;
const TAIL_BYTES_PLAIN = 2 * 1024 * 1024;    // 无过滤时读尾部 2MB
const TAIL_BYTES_FILTERED = 8 * 1024 * 1024; // 带过滤时读尾部 8MB
const MAX_STACK_LINES = 60;
const MAX_PAYLOAD_CHARS = 48_000;
/** 正则过滤放到 worker 里跑，超时即终止：灾难性回溯一旦开始，主线程没有任何办法打断，会把整个服务卡死 */
const REGEX_MATCH_TIMEOUT_MS = 3000;
const REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;

const LEVEL_RANK: Record<LogLevel, number> = {
  FATAL: 5,
  ERROR: 4,
  WARN: 3,
  INFO: 2,
  DEBUG: 1,
  TRACE: 0,
  OTHER: 2,
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatMtime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function normalizeLevel(raw: string): LogLevel {
  const u = raw.toUpperCase();
  if (u === 'FATAL' || u === 'CRITICAL') return 'FATAL';
  if (u === 'ERROR' || u === 'ERR' || u === 'SEVERE') return 'ERROR';
  if (u === 'WARN' || u === 'WARNING') return 'WARN';
  if (u === 'INFO') return 'INFO';
  if (u === 'DEBUG') return 'DEBUG';
  if (u === 'TRACE') return 'TRACE';
  return 'OTHER';
}

// 匹配常见日志首行时间戳：2026-12-06 01:19:01.230 / 2026-12-06T01:19:01,230 / [2026-12-06 01:19:01] / 01:19:01.230
const TS_PREFIX_RE = /^\[?(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\]?\s+(.*)$/;
const LEVEL_RE = /\b(FATAL|CRITICAL|ERROR|ERR|SEVERE|WARNING|WARN|INFO|DEBUG|TRACE)\b/i;
// Java / Spring 全限定类名，如 io.iec.edp.caf.security.CafFilter
const JAVA_LOGGER_RE = /\b([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,}\.([A-Z][A-Za-z0-9_$]*))\b/;
const STACK_CONT_RE = /^(\s+at\s+|\s*\.\.\.\s*\d+\s+more|Caused by:|Suppressed:|Traceback \(most recent call last\):|\s+File\s+"|\t|\s{2,})/;

/** 把原始日志行聚合成结构化 LogEntry（自动挂载多行堆栈到父日志条目） */
export function parseLogLines(rawLines: string[]): LogEntry[] {
  const entries: LogEntry[] = [];

  for (const raw of rawLines) {
    if (!raw && entries.length === 0) continue;
    const tsM = TS_PREFIX_RE.exec(raw);

    if (tsM) {
      const ts = tsM[1].replace(',', '.');
      let rest = tsM[2].trim();
      let level: LogLevel = 'OTHER';
      const lvlM = LEVEL_RE.exec(rest);
      if (lvlM && lvlM.index < 64) {
        level = normalizeLevel(lvlM[1]);
        rest = (rest.slice(0, lvlM.index) + rest.slice(lvlM.index + lvlM[0].length)).replace(/\s{2,}/g, ' ').trim();
        // 去掉常见前缀（如主机名 MacBook-Pro-3.local）留给干净正文，仅在开头位置清理
        rest = rest.replace(/^[A-Za-z0-9_.-]+\.local\s+/, '');
      }

      let loggerFull: string | undefined;
      let logger: string | undefined;
      const logM = JAVA_LOGGER_RE.exec(rest);
      if (logM && logM.index < 120) {
        loggerFull = logM[1];
        logger = logM[2];
        rest = (rest.slice(0, logM.index) + rest.slice(logM.index + logM[0].length)).replace(/\s{2,}/g, ' ').trim();
      }

      entries.push({
        ts,
        level,
        ...(logger ? { logger, loggerFull } : {}),
        message: rest || raw,
      });
      continue;
    }

    // 续行（异常堆栈 / 缩进行 / Caused by）：归属到上一条日志
    const prev = entries[entries.length - 1];
    if (prev && (STACK_CONT_RE.test(raw) || raw.trim() === '')) {
      if (raw.trim() !== '') {
        if (!prev.stack) prev.stack = [];
        if (prev.stack.length < MAX_STACK_LINES) {
          prev.stack.push(raw);
        } else if (prev.stack.length === MAX_STACK_LINES) {
          prev.stack.push('…（堆栈过长，已折叠剩余行）');
        }
      }
      continue;
    }

    // 无时间戳的独立行
    const lvlM = LEVEL_RE.exec(raw);
    const level = lvlM && lvlM.index < 32 ? normalizeLevel(lvlM[1]) : 'OTHER';
    entries.push({ level, message: raw });
  }

  return entries;
}

/** 仅读取文件尾部最多 maxBytes 字节，避免对几百 MB 日志做全量 readFile */
async function readFileTail(filePath: string, size: number, maxBytes: number): Promise<{ text: string; sampledTail: boolean }> {
  const fh = await open(filePath, 'r');
  try {
    const sampledTail = size > maxBytes;
    const readLen = sampledTail ? maxBytes : size;
    const startPos = Math.max(0, size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, startPos);
    let text = buf.subarray(0, bytesRead).toString('utf-8');
    // 从中间截断读取时丢弃第一条不完整行
    if (sampledTail) {
      const firstNl = text.indexOf('\n');
      if (firstNl >= 0) text = text.slice(firstNl + 1);
    }
    return { text, sampledTail };
  } finally {
    await fh.close();
  }
}

const DATED_TS_RE = /^\d{4}[-/]\d{2}[-/]\d{2}[T ]/;
const TIME_ONLY_RE = /^\d{2}:\d{2}/;

/**
 * 统一成 `YYYY-MM-DD HH:MM:SS.mmm` 以便直接字典序比较（时间戳单调，字典序即时间序）。
 * 去掉时区后缀：since 按日志自身写下的时间解释，不做时区换算，避免本地时区把边界算偏。
 */
function normalizeTs(raw: string): string {
  return raw
    .trim()
    .replace(/^(\d{4})[-/](\d{2})[-/](\d{2})[T ]/, '$1-$2-$3 ')
    .replace(',', '.')
    .replace(/(?:Z|[+-]\d{2}:?\d{2})$/, '')
    .trim();
}

/**
 * since 过滤。
 * since 只给时间（"01:15:00"）时锚定到日志里出现的最后一天：否则跨天日志会把前几天的同一时刻之后的行也放进来，
 * 给出「看起来对其实错」的结果。anchorDate 由调用方从解析结果里取（文件顺序的最后一条带日期的时间戳）。
 */
function matchesSince(ts: string | undefined, since: string, anchorDate: string): boolean {
  if (!ts) return false;
  const tsNorm = normalizeTs(ts);
  const sinceNorm = normalizeTs(since);
  const tsDated = DATED_TS_RE.test(tsNorm);

  if (TIME_ONLY_RE.test(sinceNorm)) {
    if (!tsDated) return tsNorm >= sinceNorm; // 日志本身不带日期：只能比时分秒，跨天无从判断
    if (!anchorDate) return tsNorm.slice(11) >= sinceNorm;
    return tsNorm.slice(0, 10) === anchorDate && tsNorm.slice(11) >= sinceNorm;
  }
  // since 给了完整日期时间、但日志时间戳没有日期：无从判断，保留而不是静默丢数据
  if (!tsDated) return true;
  return tsNorm >= sinceNorm;
}

/** 取日志里最后一天（文件顺序最后一条带日期的时间戳），作为「只给时间」的 since 的锚点 */
function lastDateInEntries(entries: LogEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const ts = entries[i].ts;
    if (ts && DATED_TS_RE.test(normalizeTs(ts))) return normalizeTs(ts).slice(0, 10);
  }
  return '';
}

/**
 * 在 worker 线程里跑正则匹配并带超时。
 * 主线程无法中断一次正在回溯的 re.test()，所以只能隔离执行 + terminate；
 * 用 eval: true 传纯 JS 字符串，避免 worker 入口文件在 tsx / dist 两种运行方式下路径不一致。
 */
function matchInWorker(pattern: string, items: string[][], timeoutMs: number): Promise<boolean[]> {
  const src = `
    const { parentPort, workerData } = require('node:worker_threads');
    try {
      const re = new RegExp(workerData.pattern, 'i');
      parentPort.postMessage({ ok: true, keep: workerData.items.map((list) => list.some((s) => re.test(s))) });
    } catch (e) {
      parentPort.postMessage({ ok: false, error: String(e && e.message ? e.message : e) });
    }
  `;
  return new Promise<boolean[]>((resolve, reject) => {
    const worker = new Worker(src, { eval: true, workerData: { pattern, items } });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`日志过滤正则超时（>${timeoutMs}ms），疑似灾难性回溯：${pattern}`)));
    }, timeoutMs);
    worker.once('message', (msg: { ok: boolean; keep?: boolean[]; error?: string }) => {
      finish(() => (msg.ok && msg.keep ? resolve(msg.keep) : reject(new Error(`日志过滤正则无效：${msg.error || '未知错误'}`))));
    });
    worker.once('error', (e) => finish(() => reject(new Error(`日志过滤正则执行失败：${e.message}`))));
  });
}

export async function executeReadLog(
  args: Record<string, unknown>,
  workspace?: string | null,
): Promise<string> {
  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  if (!rawPath) throw new Error('缺少 path 参数：请提供日志文件路径');

  const abs = await resolveToolPath(rawPath, workspace === undefined ? await getWorkspaceRoot() : workspace);
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) throw new Error(`日志文件不存在或不是普通文件：${abs}`);

  const limit = Math.min(MAX_ENTRIES, Math.max(1, Math.floor(Number(args.lines) || DEFAULT_ENTRIES)));
  const levelFilter = typeof args.level === 'string' && args.level.toUpperCase() !== 'ALL'
    ? normalizeLevel(args.level)
    : null;
  const patternStr = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : '';
  const since = typeof args.since === 'string' && args.since.trim() ? args.since.trim() : '';

  if (patternStr) {
    // 主线程只编译不执行：编译不会回溯，用它给出友好的语法错误提示
    try { new RegExp(patternStr, 'i'); }
    catch (e) { throw new Error(`日志过滤正则无效：${(e as Error).message}`); }
  }

  const hasFilter = Boolean(levelFilter || patternStr || since);
  const { text, sampledTail } = await readFileTail(abs, st.size, hasFilter ? TAIL_BYTES_FILTERED : TAIL_BYTES_PLAIN);
  const rawLines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  let entries = parseLogLines(rawLines);

  if (levelFilter) {
    const minRank = LEVEL_RANK[levelFilter];
    entries = entries.filter((e) => e.level !== 'OTHER' && LEVEL_RANK[e.level] >= minRank);
  }
  const sinceAnchorDate = since ? lastDateInEntries(entries) : '';
  if (since) {
    entries = entries.filter((e) => matchesSince(e.ts, since, sinceAnchorDate));
  }
  if (patternStr) {
    const testEntry = (e: LogEntry, test: (s: string) => boolean) =>
      test(e.message) || (e.loggerFull ? test(e.loggerFull) : false) || (e.stack ? e.stack.some(test) : false);
    if (!REGEX_META_RE.test(patternStr)) {
      // 纯字面量（最常见的「按关键字查」）走 includes，完全不碰正则引擎
      const needle = patternStr.toLowerCase();
      entries = entries.filter((e) => testEntry(e, (s) => s.toLowerCase().includes(needle)));
    } else {
      const keep = await matchInWorker(
        patternStr,
        entries.map((e) => [e.message, e.loggerFull ?? '', ...(e.stack ?? [])]),
        REGEX_MATCH_TIMEOUT_MS,
      );
      entries = entries.filter((_, i) => keep[i]);
    }
  }

  let truncated = entries.length > limit;
  if (truncated) {
    entries = entries.slice(-limit);
  }

  // 控制载荷体积不撑爆上下文：从尾部优先保留最新条目
  let charBudget = 0;
  const kept: LogEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const est = (e.message.length + (e.stack ? e.stack.join('\n').length : 0) + 80);
    if (charBudget + est > MAX_PAYLOAD_CHARS && kept.length > 0) {
      truncated = true;
      break;
    }
    charBudget += est;
    kept.push(e);
  }
  kept.reverse();

  const counts: Partial<Record<LogLevel, number>> = {};
  for (const e of kept) {
    counts[e.level] = (counts[e.level] || 0) + 1;
  }

  const payload: PawLogPayload = {
    __paw_log__: true,
    filePath: abs,
    fileName: path.basename(abs),
    sizeBytes: st.size,
    sizeLabel: formatBytes(st.size),
    mtime: formatMtime(st.mtime),
    ...(sampledTail ? { sampledTail: true } : {}),
    totalEntries: kept.length,
    counts,
    ...(hasFilter ? {
      filters: {
        ...(levelFilter ? { level: levelFilter } : {}),
        ...(patternStr ? { pattern: patternStr } : {}),
        ...(since ? { since } : {}),
        ...(since && sinceAnchorDate ? { sinceAnchorDate } : {}),
      },
    } : {}),
    entries: kept,
    ...(truncated ? { truncated: true } : {}),
  };

  return JSON.stringify(payload);
}

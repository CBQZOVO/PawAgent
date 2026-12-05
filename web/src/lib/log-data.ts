/**
 * read_log 前端解析与筛选辅助函数（供 LogCard 使用）。
 */

export type LogLevel = 'FATAL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'TRACE' | 'OTHER';

export interface LogEntryView {
  ts?: string;
  level: LogLevel;
  logger?: string;
  loggerFull?: string;
  message: string;
  stack?: string[];
}

export interface LogPayloadView {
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
  entries: LogEntryView[];
  truncated?: boolean;
}

/**
 * 预览按钮的体积上限，与服务端 fs-api.ts 的 MAX_FILE_BYTES 对齐。
 * 超过它服务端只会返回「已预览前 N 行」的截断提示，而且要把最多 20 万行灌进编辑器；
 * 日志卡片本身已经展示尾部内容，这种情况给个按钮纯属拖慢编辑器。
 */
export const MAX_LOG_PREVIEW_BYTES = 8 * 1024 * 1024;

export function canPreviewLogFile(sizeBytes: number): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= 0 && sizeBytes <= MAX_LOG_PREVIEW_BYTES;
}

export function parseLogPayload(text: string): LogPayloadView | null {
  if (!text || !text.trim()) return null;
  try {
    const obj = JSON.parse(text) as Partial<LogPayloadView>;
    if (!obj || obj.__paw_log__ !== true || !Array.isArray(obj.entries)) return null;
    return {
      __paw_log__: true,
      filePath: String(obj.filePath || ''),
      fileName: String(obj.fileName || ''),
      sizeBytes: Number(obj.sizeBytes || 0),
      sizeLabel: String(obj.sizeLabel || ''),
      mtime: String(obj.mtime || ''),
      sampledTail: obj.sampledTail === true,
      totalEntries: typeof obj.totalEntries === 'number' ? obj.totalEntries : obj.entries.length,
      counts: (obj.counts && typeof obj.counts === 'object' ? obj.counts : {}) as Partial<Record<LogLevel, number>>,
      filters: obj.filters,
      entries: obj.entries,
      truncated: obj.truncated === true,
    };
  } catch {
    return null;
  }
}

/** 缩短时间戳展示：2026-12-06 01:19:01.230 → 01:19:01.230 */
export function shortLogTime(ts?: string): string {
  if (!ts) return '';
  if (/^\d{4}[-/]\d{2}[-/]\d{2}[T ]/.test(ts)) return ts.slice(11);
  return ts;
}

export function filterLogEntries(
  entries: LogEntryView[],
  levelFilter: 'ALL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG',
  query: string,
): LogEntryView[] {
  const q = query.trim().toLowerCase();
  return entries.filter((e) => {
    if (levelFilter === 'ERROR' && e.level !== 'ERROR' && e.level !== 'FATAL') return false;
    if (levelFilter === 'WARN' && e.level !== 'WARN') return false;
    if (levelFilter === 'INFO' && e.level !== 'INFO') return false;
    if (levelFilter === 'DEBUG' && e.level !== 'DEBUG' && e.level !== 'TRACE') return false;
    if (!q) return true;
    return (
      e.message.toLowerCase().includes(q)
      || (e.loggerFull?.toLowerCase().includes(q) ?? false)
      || (e.ts?.toLowerCase().includes(q) ?? false)
      || (e.stack?.some((s) => s.toLowerCase().includes(q)) ?? false)
    );
  });
}

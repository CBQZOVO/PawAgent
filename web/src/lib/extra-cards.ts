/**
 * 扩展卡片解析器：
 * - memory_search 记忆条目列表
 * - archive_list / archive_read 归档条目与正文
 * - user_steer 强行提醒正文与附带图片剥离
 * - CLI 等宽空格对齐表（如 docker ps / kubectl get）解析，避免折行错乱
 */

export interface MemoryItem {
  id: string;
  title: string;
  tags: string[];
  body: string;
}

export interface ArchiveListEntry {
  isDir: boolean;
  size: string;
  path: string;
  dir: string;
  name: string;
}

export interface ArchiveListParsed {
  archivePath: string;
  archiveName: string;
  summary: string;
  entries: ArchiveListEntry[];
}

export interface ArchiveReadParsed {
  archivePath: string;
  archiveName: string;
  entryPath: string;
  sizeLabel?: string;
  body: string;
}

export type UserSteerAttachmentKind = 'image' | 'text' | 'file';

export interface UserSteerAttachment {
  name: string;
  kind: UserSteerAttachmentKind;
  content?: string;
}

export interface UserSteerParsed {
  text: string;
  attachments: string[];
  items: UserSteerAttachment[];
}

export interface CliTableParsed {
  headers: string[];
  rows: string[][];
}

const MEM_HEAD_RE = /^\[(mem-[^\]]+)\]\s+(.+?)(?:\s*\(([^()]+)\))?\s*$/;
const ARCHIVE_HEAD_RE = /^归档[:：]\s*(.+)$/;
const ARCHIVE_SUMMARY_RE = /^条目\s+(.+)$/;
const ARCHIVE_ENTRY_RE = /^([-d])\s+(\S+)\s+(.+)$/;
const ARCHIVE_READ_HEAD_RE = /^\[archive_read\]\s+(.+?)\s*!\s*(.+?)(?:\s*[（(]([^）)]+)[）)])?\s*$/;
// 同一次匹配保留附件顺序，避免把粘贴原文里的 [附带文件：...] 当成另一个附件。
const STEER_ATT_RE = /\[附带(图片|文件)[:：]\s*([^\]]+)\]|^<file name="(粘贴文本(?: #\d+)? \(\d+[行字]\))" mime="text\/plain" size="\d+">\r?\n([\s\S]*?)\r?\n<\/file>(?=\s*(?:<file name=|\[附带(?:图片|文件)[:：]|<skill id=|(?![\s\S])))/gm;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function basenameOf(p: string): string {
  return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() || p;
}

/** 解析 memory_search 输出的 `[mem-xxx] 标题 (tag1,tag2)\n正文` 块 */
export function parseMemorySearchOutput(text: string): MemoryItem[] | null {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const items: MemoryItem[] = [];
  let current: MemoryItem | null = null;
  let bodyLines: string[] = [];

  const flush = () => {
    if (!current) return;
    current.body = bodyLines.join('\n').trim();
    items.push(current);
    current = null;
    bodyLines = [];
  };

  for (const line of lines) {
    const m = MEM_HEAD_RE.exec(line.trim());
    if (m) {
      flush();
      const rawTags = m[3] ? m[3].split(/[,，]/).map((t) => t.trim()).filter(Boolean) : [];
      current = { id: m[1], title: m[2].trim(), tags: rawTags, body: '' };
    } else if (current) {
      bodyLines.push(line);
    }
  }
  flush();
  return items.length ? items : null;
}

/** 解析 archive_list 输出 */
export function parseArchiveListOutput(text: string): ArchiveListParsed | null {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const headM = ARCHIVE_HEAD_RE.exec(lines[0]?.trim() || '');
  if (!headM) return null;

  const archivePath = headM[1].trim();
  let summary = '';
  const entries: ArchiveListEntry[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const sumM = ARCHIVE_SUMMARY_RE.exec(line);
    if (sumM && !summary) {
      summary = sumM[1].trim();
      continue;
    }
    const entM = ARCHIVE_ENTRY_RE.exec(line);
    if (entM) {
      const isDir = entM[1] === 'd';
      const size = entM[2] === '-' ? '' : entM[2];
      const entryPath = entM[3].trim();
      const cleanPath = entryPath.replace(/\/+$/, '');
      const idx = cleanPath.lastIndexOf('/');
      entries.push({
        isDir,
        size,
        path: entryPath,
        dir: idx > 0 ? cleanPath.slice(0, idx) : '',
        name: idx >= 0 ? cleanPath.slice(idx + 1) : cleanPath,
      });
    }
  }

  return {
    archivePath,
    archiveName: basenameOf(archivePath),
    summary,
    entries,
  };
}

/** 解析 archive_read 输出 */
export function parseArchiveReadOutput(text: string): ArchiveReadParsed | null {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const m = ARCHIVE_READ_HEAD_RE.exec(lines[0]?.trim() || '');
  if (!m) return null;

  const archivePath = m[1].trim();
  const entryPath = m[2].trim();
  const sizeLabel = m[3]?.trim();
  const body = lines.slice(1).join('\n').replace(/^\n+/, '');
  return {
    archivePath,
    archiveName: basenameOf(archivePath),
    entryPath,
    sizeLabel,
    body,
  };
}

/**
 * 清理 user_steer 里系统注入的 `[附带图片/文件: ...]` 路径/送达提示，
 * 并剥离正文里已被独立渲染成 chip 的 `@"filename"` / `@image#N:filename` 占位符。
 */
export function parseUserSteer(raw: string): UserSteerParsed {
  const attachments: string[] = [];
  const items: UserSteerAttachment[] = [];
  let text = raw
    .replace(STEER_ATT_RE, (_all, tag: string, inner: string, name?: string, content?: string) => {
      if (name) {
        attachments.push(name);
        items.push({ name, kind: 'text', content });
        return '';
      }
      // 剥离系统追加的半角/全角括号说明（如 `（画面已随本提醒一并送达...）` 或 `(/path/..., 需要查看画面)`），
      // 保留「粘贴文本 (16行)」本身自带的度量括号。
      const clean = inner.replace(/\s*[(\（](?![^)\）]*(?:行|字)[)\）])[^)\）]*[)\）]\s*$/, '').trim();
      if (clean) {
        attachments.push(clean);
        const kind: UserSteerAttachmentKind = tag === '图片'
          ? 'image'
          : (clean.startsWith('粘贴文本') ? 'text' : 'file');
        items.push({ name: clean, kind });
      }
      return '';
    })
    // 处理标题被截断时残余的 `[附带图片: image.png (/Users/...`
    .replace(/\[附带(?:图片|文件)[:：][^\]]*$/, '');

  if (attachments.length > 0) {
    for (const name of new Set(attachments)) {
      const esc = escapeRegExp(name);
      text = text.replace(new RegExp(`(?:@"${esc}"|@image#\\d+:${esc})`, 'g'), '');
    }
    text = text
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/^[ \t]+|[ \t]+$/gm, '');
  }

  return { text: text.trim(), attachments, items };
}

/**
 * 识别 `docker ps` / `kubectl get` 等由 2 个以上空格分隔的固定列 CLI 表格。
 * 首行必须至少有 3 个全大写表头列（允许列内单空格，如 CONTAINER ID）。
 */
export function parseCliFixedTable(text: string): CliTableParsed | null {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;

  const headerLine = lines[0];
  // 按 2+ 空格切分表头，并记录每列的起始字符偏移
  const colStarts: number[] = [];
  const headers: string[] = [];
  const re = /[^\s]+(?: [^\s]+)*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(headerLine)) !== null) {
    // 若与上一列仅隔 1 个空格，regex 已经合并；这里拿到的都是被 2+ 空格分隔的列头
    colStarts.push(m.index);
    headers.push(m[0].trim());
  }

  if (headers.length < 3 || headers.length > 12) return null;
  // 表头需符合全大写字母/数字/下划线/短横线特征（如 CONTAINER ID, IMAGE, STATUS, NAMES）
  if (!headers.every((h) => /^[A-Z][A-Z0-9 _/-]*$/.test(h))) return null;

  const rows: string[][] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const row = colStarts.map((start, ci) => {
      const end = ci + 1 < colStarts.length ? colStarts[ci + 1] : line.length;
      if (start >= line.length) return '';
      return line.slice(start, end).trim();
    });
    rows.push(row);
  }
  return { headers, rows };
}

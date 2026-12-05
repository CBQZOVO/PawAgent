/**
 * git_status / git_log 输出解析器，将原始终端输出转成结构化数据用于卡片渲染。
 */

export interface GitStatusEntry {
  code: string;
  label: string;
  tone: 'mod' | 'add' | 'del' | 'untracked' | 'rename';
  path: string;
}

export interface GitStatusParsed {
  branch?: string;
  tracking?: string;
  aheadBehind?: string;
  entries: GitStatusEntry[];
}

export interface GitLogEntry {
  hash: string;
  date: string;
  author: string;
  subject: string;
}

const BRANCH_LINE_RE = /^##\s+([^\s.]+)(?:\.\.\.([^\s\[]+))?(?:\s+\[(.+)\])?/;
const STATUS_LINE_RE = /^([ MADRCU?!]{2})\s+(.+)$/;
const LOG_LINE_RE = /^([0-9a-f]{6,12})\s+(\d{4}-\d{2}-\d{2})\s+(.+?)\s+(.+)$/;

function classifyStatus(xy: string): { code: string; label: string; tone: GitStatusEntry['tone'] } {
  const trimmed = xy.trim();
  if (xy === '??') return { code: '?', label: '未跟踪', tone: 'untracked' };
  if (trimmed.includes('D')) return { code: 'D', label: '删除', tone: 'del' };
  if (trimmed.includes('R')) return { code: 'R', label: '重命名', tone: 'rename' };
  if (trimmed.includes('A')) return { code: 'A', label: '新增', tone: 'add' };
  return { code: trimmed || 'M', label: '修改', tone: 'mod' };
}

/** 解析 `git status --short --branch` 输出 */
export function parseGitStatusOutput(text: string): GitStatusParsed | null {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0);
  if (!lines.length) return null;

  let branch: string | undefined;
  let tracking: string | undefined;
  let aheadBehind: string | undefined;
  const entries: GitStatusEntry[] = [];
  let recognized = false;

  for (const line of lines) {
    const bm = BRANCH_LINE_RE.exec(line);
    if (bm) {
      recognized = true;
      branch = bm[1];
      tracking = bm[2];
      aheadBehind = bm[3];
      continue;
    }
    const sm = STATUS_LINE_RE.exec(line);
    if (sm) {
      recognized = true;
      const meta = classifyStatus(sm[1]);
      entries.push({ ...meta, path: sm[2].trim() });
    }
  }

  if (!recognized) return null;
  return { branch, tracking, aheadBehind, entries };
}

/** 解析 `git log --format='%h %ad %an %s' --date=short` 输出 */
export function parseGitLogOutput(text: string): GitLogEntry[] | null {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const entries: GitLogEntry[] = [];
  for (const line of lines) {
    const m = LOG_LINE_RE.exec(line);
    if (!m) return null;
    entries.push({ hash: m[1], date: m[2], author: m[3], subject: m[4] });
  }
  return entries.length ? entries : null;
}

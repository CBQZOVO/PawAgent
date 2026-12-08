import { fuzzyHas } from './slash-search';

export interface SessionOption {
  id: string;
  title: string;
  updatedAt: number;
  workspace?: string;
  source?: 'task' | 'subagent';
  worktreeBranch?: string;
  archived?: boolean;
}

export interface AtTrigger {
  /** @ 字符在 textBeforeCursor 中的偏移（与 ProseMirror doc 位置一一对应） */
  atOffset: number;
  /** @ 后面已输入的筛选词 */
  query: string;
}

const EMAIL_PREFIX_RE = /[a-zA-Z0-9._-]/;

/**
 * 检测光标前是否处于 `@会话` 触发态：
 * - `@` 必须在当前行内，且 `@` 到光标之间没有空白字符或附件占位符（`\0`）；
 * - `@` 前一个字符不能是字母/数字/点/下划线/短横线，避免邮箱地址（foo@bar.com）误触；
 * - 排除附件占位符 `@"` 与技能/图片粘贴语法 `@skill:` / `@image:`。
 */
export function findAtSessionTrigger(textBeforeCursor: string): AtTrigger | null {
  if (!textBeforeCursor) return null;
  const lineStart = Math.max(
    textBeforeCursor.lastIndexOf('\n') + 1,
    textBeforeCursor.lastIndexOf('\0') + 1,
  );
  const tail = textBeforeCursor.slice(lineStart);
  const localAt = tail.lastIndexOf('@');
  if (localAt < 0) return null;

  const atOffset = lineStart + localAt;
  if (atOffset > 0 && EMAIL_PREFIX_RE.test(textBeforeCursor[atOffset - 1])) {
    return null;
  }

  const query = tail.slice(localAt + 1);
  if (/[\s\0]/.test(query)) return null;
  if (query.startsWith('"') || query.startsWith('skill:') || query.startsWith('image:')) {
    return null;
  }
  return { atOffset, query };
}

export function workspaceBasename(workspace?: string): string {
  if (!workspace) return '';
  return workspace.split(/[\\/]/).filter(Boolean).slice(-1)[0] || workspace;
}

export function filterSessionCandidates(
  sessions: readonly SessionOption[],
  query: string,
  currentSessionId?: string,
  limit = 12,
): SessionOption[] {
  const q = query.trim();
  const matched = sessions.filter((s) => {
    if (!s.id || s.id === currentSessionId) return false;
    if (s.source === 'subagent') return false;
    if (!q) return true;
    const haystack = [s.title || '新对话', workspaceBasename(s.workspace), s.worktreeBranch || ''].join(' ');
    return fuzzyHas(haystack, q);
  });

  matched.sort((a, b) => {
    const archDiff = Number(Boolean(a.archived)) - Number(Boolean(b.archived));
    if (archDiff !== 0) return archDiff;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  return matched.slice(0, limit);
}

export function formatSessionRelativeTime(updatedAt: number, now = Date.now()): string {
  if (!updatedAt) return '';
  const diff = Math.max(0, now - updatedAt);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day === 1) return '昨天';
  if (day < 7) return `${day} 天前`;
  const d = new Date(updatedAt);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

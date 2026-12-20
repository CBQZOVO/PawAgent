export interface SessionOption {
  id: string;
  title: string;
  updatedAt: number;
  workspace?: string;
  source?: 'task' | 'subagent';
  parentId?: string;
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

/**
 * 模糊匹配并返回命中的字符下标（不区分大小写）：
 * 1) 优先连续子串命中（体验最直觉）；
 * 2) 否则做有序子序列（跳字）模糊匹配，如「派生同步」命中「完善派生会话实时同步」。
 */
export function fuzzyMatchIndices(text: string, query: string): number[] | null {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  const lower = text.toLowerCase();
  const exact = lower.indexOf(q);
  if (exact >= 0) {
    const out: number[] = [];
    for (let i = 0; i < q.length; i++) out.push(exact + i);
    return out;
  }
  const indices: number[] = [];
  let from = 0;
  for (let i = 0; i < q.length; i++) {
    const ch = q[i];
    if (ch === ' ') continue;
    const found = lower.indexOf(ch, from);
    if (found < 0) return null;
    indices.push(found);
    from = found + 1;
  }
  return indices.length ? indices : null;
}

/** 计算单个字段的模糊匹配得分（0 = 不命中；越高越靠前） */
export function fuzzyMatchScore(text: string, query: string): number {
  const q = query.toLowerCase().trim();
  if (!q) return 1;
  if (!text) return 0;
  const lower = text.toLowerCase();
  const exact = lower.indexOf(q);
  if (exact === 0) return 120;
  if (exact > 0) return 90 - Math.min(20, exact);
  const indices = fuzzyMatchIndices(lower, q);
  if (!indices || !indices.length) return 0;
  // 子序列越紧凑分越高
  const span = indices[indices.length - 1] - indices[0] + 1;
  const compactness = Math.round((indices.length / Math.max(1, span)) * 30);
  return 30 + compactness;
}

export function filterSessionCandidates(
  sessions: readonly SessionOption[],
  query: string,
  currentSessionId?: string,
  limit = 50,
): SessionOption[] {
  const q = query.trim();
  const scored: { session: SessionOption; score: number }[] = [];

  for (const s of sessions) {
    if (!s.id || s.id === currentSessionId) continue;
    // 仅保留普通对话会话：排除定时任务（含自动记忆/工作日志类定时任务）、子代理等系统派生会话
    if (s.source || s.parentId) continue;
    if (!q) {
      scored.push({ session: s, score: 1 });
      continue;
    }
    const title = s.title || '新对话';
    const ws = workspaceBasename(s.workspace);
    const branch = s.worktreeBranch || '';
    const titleScore = fuzzyMatchScore(title, q);
    const wsScore = fuzzyMatchScore(ws, q) * 0.8;
    const branchScore = fuzzyMatchScore(branch, q) * 0.7;
    const idScore = fuzzyMatchScore(s.id, q) * 0.5;
    const combinedScore = fuzzyMatchScore(`${title} ${ws} ${branch}`, q) * 0.6;
    const best = Math.max(titleScore, wsScore, branchScore, idScore, combinedScore);
    if (best > 0) {
      scored.push({ session: s, score: best });
    }
  }

  scored.sort((a, b) => {
    if (q && b.score !== a.score) return b.score - a.score;
    const archDiff = Number(Boolean(a.session.archived)) - Number(Boolean(b.session.archived));
    if (archDiff !== 0) return archDiff;
    return (b.session.updatedAt || 0) - (a.session.updatedAt || 0);
  });

  return scored.slice(0, limit).map((x) => x.session);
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

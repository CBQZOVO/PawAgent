/**
 * 极简行级 diff：剥掉公共前缀和后缀，中间的旧行全标删、新行全标增。
 *
 * 为什么不用完整 LCS：edit_file 的典型场景是「改中间几行」，
 * 前后夹逼已经能给出正确直觉；而且无依赖、O(n)、结果可预测。
 * 人家的客户端（CodeBuddy/WorkBuddy）也是本地用 args 自己算 diff，不靠服务端。
 */
export interface DiffLine { type: 'add' | 'del' | 'same'; text: string }
export interface LineDiff { added: number; removed: number; lines: DiffLine[] }

export function computeLineDiff(oldStr: string, newStr: string): LineDiff {
  // 去掉末尾单个换行再切，避免「改了一行」被算成多一个空行
  const strip = (s: string) => s.replace(/\n$/, '');
  const a = strip(oldStr).split('\n');
  const b = strip(newStr).split('\n');

  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre &&
         a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const lines: DiffLine[] = [];
  for (let i = 0; i < pre; i++) lines.push({ type: 'same', text: a[i] });
  for (let i = pre; i < a.length - suf; i++) lines.push({ type: 'del', text: a[i] });
  for (let i = pre; i < b.length - suf; i++) lines.push({ type: 'add', text: b[i] });
  for (let i = 0; i < suf; i++) lines.push({ type: 'same', text: a[a.length - suf + i] });

  return { added: b.length - pre - suf, removed: a.length - pre - suf, lines };
}

/** write_file 没有 old_string：整篇都是新增 */
export function computeWriteDiff(content: string): LineDiff {
  const lines = content.replace(/\n$/, '').split('\n').map((text) => ({ type: 'add' as const, text }));
  return { added: lines.length, removed: 0, lines };
}

export type UnifiedDiffLineType =
  | 'file' | 'old-file' | 'new-file' | 'hunk' | 'meta'
  | 'add' | 'del' | 'same';

export interface UnifiedDiffLine {
  type: UnifiedDiffLineType;
  /** add/del/same 已去掉首列标记，其余保留原文本 */
  text: string;
}

export interface UnifiedDiff {
  lines: UnifiedDiffLine[];
  added: number;
  removed: number;
  isDiff: boolean;
}

/** 解析 git diff 的 unified diff 输出：只分类展示，不改动原始内容。 */
export function parseUnifiedDiff(output: string): UnifiedDiff {
  let inHunk = false;
  let added = 0;
  let removed = 0;

  const lines = output.replace(/\r?\n$/, '').split(/\r?\n/).map((line): UnifiedDiffLine => {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      return { type: 'file', text: line };
    }
    // ---/+++ 在 hunk 外是文件名头；在 hunk 内就是正常的增删行
    if (!inHunk && line.startsWith('--- ')) return { type: 'old-file', text: line };
    if (!inHunk && line.startsWith('+++ ')) return { type: 'new-file', text: line };
    if (/^@@/.test(line)) {
      inHunk = true;
      return { type: 'hunk', text: line };
    }
    if (line.startsWith('index ') || line.startsWith('\\ No newline at end of file')) {
      return { type: 'meta', text: line };
    }
    if (inHunk && line.startsWith('+')) {
      added++;
      return { type: 'add', text: line.slice(1) };
    }
    if (inHunk && line.startsWith('-')) {
      removed++;
      return { type: 'del', text: line.slice(1) };
    }
    if (inHunk && line.startsWith(' ')) return { type: 'same', text: line.slice(1) };
    return { type: 'meta', text: line };
  });

  return {
    lines,
    added,
    removed,
    isDiff: lines.some((l) => l.type === 'file' || l.type === 'hunk'),
  };
}

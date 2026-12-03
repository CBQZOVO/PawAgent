// Git 状态 → 文件树标注。纯函数，方便单测；状态字母沿用 git porcelain 的 XY 两位含义。
import type { GitStatusFile } from '../api/client';

export interface GitMark { letter: string; cls: string; title: string }
export interface GitMarks {
  /** 绝对路径 → 标注（文件，以及未跟踪目录自身） */
  marks: Map<string, GitMark>;
  /** 目录绝对路径 → 其下（含更深层）的改动文件数，给折叠的文件夹用 */
  dirCounts: Map<string, number>;
}

export const EMPTY_GIT_MARKS: GitMarks = { marks: new Map(), dirCounts: new Map() };

/** 这些组合表示索引与工作区两边不一致、需要人工解决（合并冲突 / add 后又删等） */
const CONFLICT = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function markFor(status: string): GitMark | null {
  const x = status[0] ?? ' ';
  const y = status[1] ?? ' ';
  if (x === '?' && y === '?') return { letter: 'U', cls: 'untracked', title: '未跟踪（Untracked）' };
  if (x === '!' && y === '!') return null;
  if (CONFLICT.has(status)) return { letter: '!', cls: 'conflict', title: '合并冲突，需要先解决' };
  // 两位都有就都显示（如 AM = 已暂存的新文件又有新修改），和 IDEA 一致
  const letter = (x !== ' ' ? x : '') + (y !== ' ' ? y : '');
  // 颜色跟「离提交更远」的那一侧：工作区有改动按工作区，否则按暂存区
  const key = y !== ' ' ? y : x;
  if (key === 'A') return { letter, cls: 'added', title: y !== ' ' ? '新增，且有未暂存的修改' : '已新增（已暂存）' };
  if (key === 'D') return { letter, cls: 'deleted', title: y !== ' ' ? '已删除（未暂存）' : '删除已暂存' };
  if (key === 'R' || key === 'C') return { letter, cls: 'renamed', title: '重命名 / 复制' };
  if (key === 'M' || key === 'T') return { letter, cls: 'modified', title: y !== ' ' ? '已修改（未暂存）' : '修改已暂存' };
  return { letter: letter || 'M', cls: 'modified', title: `Git 状态 ${status.trim()}` };
}

function parentDir(p: string): string | null {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : null;
}

function isUnder(root: string, dir: string): boolean {
  if (dir === root) return false;
  const sep = root.includes('\\') ? '\\' : '/';
  const base = root.endsWith('/') || root.endsWith('\\') ? root : root + sep;
  return dir.startsWith(base);
}

/**
 * files 来自服务端 /api/git/status（路径已是绝对路径）。
 * root 是文件树的根：只统计落在它下面的路径，根目录自身不计数。
 */
export function buildGitMarks(files: GitStatusFile[], root: string): GitMarks {
  const marks = new Map<string, GitMark>();
  const dirCounts = new Map<string, number>();
  for (const f of files) {
    const mark = markFor(f.status);
    if (!mark) continue;
    marks.set(f.path, mark);
    let dir = parentDir(f.path);
    while (dir && isUnder(root, dir)) {
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
      dir = parentDir(dir);
    }
  }
  return { marks, dirCounts };
}

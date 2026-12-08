/**
 * Diff 审查回注：把用户在 Diff 视图里添加的逐行评论整理成带精准文件/行号和代码片段的反馈消息，
 * 直接发回当前会话，让 Agent 拿着坐标精准修改。
 */

export interface DiffReviewComment {
  id: string;
  /** 文件绝对路径（或工作区内相对路径） */
  filePath: string;
  /** 1-based 起始行号 */
  startLine: number;
  /** 1-based 结束行号（单行时等于 startLine） */
  endLine: number;
  /** 评论落在改后（modified）还是改前（original） */
  side: 'modified' | 'original';
  /** 对应的代码片段（最多若干行，给模型上下文） */
  snippet: string;
  /** 用户的审查意见 */
  comment: string;
  createdAt: number;
}

/** 从完整文件内容提取 1-based 行区间片段；自动处理越界和反转，超过 maxLines 时截断。 */
export function extractCodeSnippet(
  content: string,
  startLine: number,
  endLine: number,
  maxLines = 8,
): string {
  if (!content) return '';
  const all = content.replace(/\r\n/g, '\n').split('\n');
  if (all.length === 0) return '';
  const lo = Math.max(1, Math.min(startLine, endLine));
  const hi = Math.min(all.length, Math.max(startLine, endLine));
  if (lo > all.length) return '';
  const sliced = all.slice(lo - 1, hi);
  if (sliced.length <= maxLines) return sliced.join('\n');
  return [...sliced.slice(0, maxLines), `...（其余 ${sliced.length - maxLines} 行已省略）`].join('\n');
}

/** 把绝对路径简化成相对于工作区根目录的路径（便于阅读与模型定位） */
export function displayReviewPath(filePath: string, workspaceRoot?: string): string {
  const normFile = filePath.replace(/\\/g, '/');
  if (!workspaceRoot) return normFile;
  const normRoot = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normFile.startsWith(normRoot + '/')) {
    return normFile.slice(normRoot.length + 1);
  }
  return normFile;
}

/** 格式化行号范围标签：单行 L12，多行 L12-L18 */
export function formatLineRange(startLine: number, endLine: number): string {
  const lo = Math.min(startLine, endLine);
  const hi = Math.max(startLine, endLine);
  return lo === hi ? `L${lo}` : `L${lo}-L${hi}`;
}

/**
 * 将多条 Diff 审查评论格式化为发回 Agent 会话的结构化反馈消息。
 * 按文件分组、行号升序排列，保留代码上下文与逐条意见。
 */
export function formatReviewFeedback(
  comments: DiffReviewComment[],
  workspaceRoot?: string,
): string {
  const valid = comments.filter((c) => c.comment.trim().length > 0);
  if (valid.length === 0) return '';

  // 按展示路径分组（保持首次出现顺序）
  const byFile = new Map<string, DiffReviewComment[]>();
  for (const c of valid) {
    const key = displayReviewPath(c.filePath, workspaceRoot);
    const list = byFile.get(key) || [];
    list.push(c);
    byFile.set(key, list);
  }

  const sections: string[] = [
    '请根据以下 Diff 代码审查意见逐条修复问题：',
  ];

  let idx = 1;
  for (const [relPath, list] of byFile) {
    const sorted = [...list].sort((a, b) => {
      const aLo = Math.min(a.startLine, a.endLine);
      const bLo = Math.min(b.startLine, b.endLine);
      return aLo - bLo || a.createdAt - b.createdAt;
    });
    for (const item of sorted) {
      const range = formatLineRange(item.startLine, item.endLine);
      const sideNote = item.side === 'original' ? '（删除/旧代码）' : '';
      const lines: string[] = [`${idx}. \`${relPath}:${range}\`${sideNote}`];
      const snippet = item.snippet.trimEnd();
      if (snippet) {
        lines.push('```', snippet, '```');
      }
      lines.push(`审查意见：${item.comment.trim()}`);
      sections.push(lines.join('\n'));
      idx += 1;
    }
  }

  return sections.join('\n\n');
}

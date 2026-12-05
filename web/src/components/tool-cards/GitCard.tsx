import { useMemo, useState } from 'react';
import { ChevronDown, GitBranch, GitCommit } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseGitLogOutput, parseGitStatusOutput } from '../../lib/git-output';
import { parseUnifiedDiff } from '../../lib/diff';
import type { CardProps, ToolCardMeta } from './types';
import { GitDiffOutput, ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'git',
  order: 64,
  toolNames: ['git_status', 'git_log', 'git_diff', 'git_branch', 'git_commit', 'git_stash', 'git_push', 'git_revert'],
};

/** Git 系列专用卡片：git_status 分支与状态徽标、git_log 提交列表、git_diff 增删统计 */
export default function GitCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const [open, setOpen] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const isCommitLike = tool.name === 'git_commit' || tool.name === 'git_push' || tool.name === 'git_revert';
  const statusParsed = useMemo(
    () => (tool.name === 'git_status' && tool.output ? parseGitStatusOutput(tool.output) : null),
    [tool.name, tool.output],
  );
  const logParsed = useMemo(
    () => (tool.name === 'git_log' && tool.output ? parseGitLogOutput(tool.output) : null),
    [tool.name, tool.output],
  );
  const diffStats = useMemo(() => {
    if (tool.name !== 'git_diff' || !tool.output) return null;
    const d = parseUnifiedDiff(tool.output);
    if (!d.isDiff) return null;
    let added = 0;
    let removed = 0;
    for (const l of d.lines) {
      if (l.type === 'add') added++;
      else if (l.type === 'del') removed++;
    }
    return { added, removed };
  }, [tool.name, tool.output]);

  return (
    <div className={'tool-card git-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        {isCommitLike
          ? <GitCommit size={13} className="search-globe" />
          : <GitBranch size={13} className="search-globe" />}
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {statusParsed?.branch && (
          <span className="tc-stat-pill">
            {statusParsed.branch}
            {statusParsed.entries.length > 0 ? ` · ${statusParsed.entries.length} 项改动` : ' · 干净'}
          </span>
        )}
        {logParsed && <span className="tc-stat-pill">{logParsed.length} 条提交</span>}
        {diffStats && (diffStats.added > 0 || diffStats.removed > 0) && (
          <span className="file-change-stat">
            {diffStats.added > 0 && <span className="fc-add">+{diffStats.added}</span>}
            {diffStats.removed > 0 && <span className="fc-del">−{diffStats.removed}</span>}
          </span>
        )}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        tool.name === 'git_diff' ? (
          <GitDiffOutput text={tool.output} />
        ) : statusParsed ? (
          <div className="tool-output git-structured-output">
            {statusParsed.branch && (
              <div className="git-branch-bar">
                <GitBranch size={12} className="git-branch-icon" />
                <span className="git-branch-name">{statusParsed.branch}</span>
                {statusParsed.tracking && <span className="git-tracking">→ {statusParsed.tracking}</span>}
                {statusParsed.aheadBehind && <span className="git-ab-pill">{statusParsed.aheadBehind}</span>}
              </div>
            )}
            {statusParsed.entries.length === 0 ? (
              <div className="git-clean-hint">工作区干净，没有未提交的变更</div>
            ) : (
              <div className="git-status-list">
                {statusParsed.entries.map((entry, i) => (
                  <div className="git-status-row" key={i}>
                    <span className={'git-badge git-badge-' + entry.tone} title={entry.label}>{entry.code}</span>
                    {onPreviewFile && entry.tone !== 'del' ? (
                      <button
                        type="button"
                        className="git-path-btn"
                        onClick={() => onPreviewFile(entry.path)}
                        title={`打开 ${entry.path}`}
                      >
                        {entry.path}
                      </button>
                    ) : (
                      <span className="git-path-text">{entry.path}</span>
                    )}
                    <span className="git-status-label">{entry.label}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : logParsed ? (
          <div className="tool-output git-structured-output">
            <div className="git-log-list">
              {logParsed.map((item) => (
                <div className="git-log-row" key={item.hash}>
                  <code className="git-log-hash">{item.hash}</code>
                  <span className="git-log-subject" title={item.subject}>{item.subject}</span>
                  <span className="git-log-meta">{item.author} · {item.date}</span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <ToolOutputText text={tool.output} className="tool-output" />
        )
      )}
    </div>
  );
}

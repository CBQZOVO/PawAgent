import { useEffect, useRef, useState } from 'react';
import { ChevronDown, FileCode2, FileDiff, RefreshCw } from 'lucide-react';
import { getGitDiffSummary, type GitDiffSummary } from '../../api/client';

/**
 * 对话底部 Git Diff 摘要卡片（对齐 Agy / Codex / CodeBuddy）：
 * 默认收起展示「N 个文件有改动 +X -Y」，展开列出改动文件及增删行数，点击任意文件直开预览。
 */
export default function GitDiffCard({
  workspace,
  busy,
  onPreviewFile,
}: {
  workspace?: string | null;
  busy: boolean;
  onPreviewFile: (absPath: string) => void;
}) {
  const [summary, setSummary] = useState<GitDiffSummary | null>(null);
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const prevBusyRef = useRef(busy);
  const seqRef = useRef(0);

  const load = async (root: string) => {
    const seq = ++seqRef.current;
    setRefreshing(true);
    try {
      const res = await getGitDiffSummary(root);
      if (seq === seqRef.current) setSummary(res);
    } catch {
      if (seq === seqRef.current) setSummary(null);
    } finally {
      if (seq === seqRef.current) setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!workspace) {
      setSummary(null);
      setOpen(false);
      return;
    }
    void load(workspace);
  }, [workspace]);

  // 本轮回复结束（busy true → false）时自动刷新未提交改动统计
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (wasBusy && !busy && workspace) {
      void load(workspace);
    }
  }, [busy, workspace]);

  if (!workspace || !summary?.repo || summary.files.length === 0) return null;

  const statusTone = (code: string) => (
    code === 'D' ? 'del' : code === 'A' || code === '?' ? 'add' : 'mod'
  );

  return (
    <div className={'git-diff-card' + (open ? ' open' : '')}>
      <div className="git-diff-head" role="button" tabIndex={0}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen((v) => !v); } }}>
        <FileDiff size={14} className="git-diff-icon" />
        <span className="git-diff-title">{summary.files.length} 个文件有改动</span>
        <span className="git-diff-stat add">+{summary.totalAdded}</span>
        <span className="git-diff-stat del">-{summary.totalRemoved}</span>
        <ChevronDown size={13} className={'git-diff-chevron' + (open ? ' rot' : '')} />
        <div className="git-diff-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="git-diff-icon-btn"
            title="刷新改动统计"
            disabled={refreshing}
            onClick={() => void load(workspace)}
          >
            <RefreshCw size={12} className={refreshing ? 'spin' : ''} />
          </button>
          <button
            type="button"
            className="git-diff-review-btn"
            onClick={() => {
              if (summary.files[0]) onPreviewFile(summary.files[0].path);
            }}
          >
            <FileCode2 size={12} />
            <span>查看</span>
          </button>
        </div>
      </div>

      {open && (
        <div className="git-diff-list">
          {summary.files.map((f) => (
            <button
              key={f.path}
              type="button"
              className="git-diff-row"
              title={f.path}
              onClick={() => onPreviewFile(f.path)}
            >
              <span className={`git-diff-dot ${statusTone(f.code)}`} aria-label={f.code} />
              <span className="git-diff-row-stat add">+{f.added}</span>
              <span className="git-diff-row-stat del">-{f.removed}</span>
              <span className="git-diff-name">{f.name}</span>
              <span className="git-diff-path">{f.relPath}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileDiff, GitBranch, GitMerge, RefreshCw, X } from 'lucide-react';
import {
  mergeWorktreeApi,
  previewWorktreeMergeApi,
  syncWorktreeBaseApi,
  type WorktreeMergePreview,
} from '../api/client';

/**
 * 并行会话（worktree）合回主分支预检与执行弹窗：
 * - 先走纯内存 git merge-tree 预检，不污染主仓库工作区；
 * - 主仓库脏或存在冲突时禁止强合，提供一键「同步基准分支并交由 Agent 解冲突」；
 * - 默认 Squash Merge（压成 1 条干净提交），支持切换为 Merge Commit (--no-ff)；
 * - 合并成功后可选自动清理 worktree/分支并归档会话。
 */
export default function WorktreeMergeModal({
  sessionId,
  sessionTitle,
  onClose,
  onMerged,
  onSendConflictPrompt,
  onOpenDiffFile,
}: {
  sessionId: string;
  sessionTitle: string;
  onClose: () => void;
  onMerged: (res: { commitHash: string; baseBranch: string; cleaned: boolean; archived: boolean }) => void;
  onSendConflictPrompt: (prompt: string) => void;
  onOpenDiffFile?: (relPath: string) => void;
}) {
  const [preview, setPreview] = useState<WorktreeMergePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [mode, setMode] = useState<'squash' | 'merge'>('squash');
  const [commitMessage, setCommitMessage] = useState(`feat: ${sessionTitle}`);
  const [autoCommitDirty, setAutoCommitDirty] = useState(true);
  const [cleanup, setCleanup] = useState(true);
  const [archive, setArchive] = useState(true);
  const [busy, setBusy] = useState(false);

  const loadPreview = async () => {
    setLoading(true);
    setErr('');
    try {
      const p = await previewWorktreeMergeApi(sessionId);
      setPreview(p);
    } catch (e) {
      setErr((e as Error).message || '加载合并预检失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadPreview(); }, [sessionId]);

  const handleMerge = async () => {
    if (!preview || busy) return;
    setBusy(true);
    setErr('');
    try {
      const res = await mergeWorktreeApi({
        sessionId,
        mode,
        commitMessage: commitMessage.trim() || undefined,
        autoCommitDirty,
        cleanup,
        archive,
      });
      onMerged(res);
    } catch (e) {
      setErr((e as Error).message || '合并失败');
      void loadPreview();
    } finally {
      setBusy(false);
    }
  };

  const handleSyncBase = async () => {
    if (!preview || busy) return;
    setBusy(true);
    setErr('');
    try {
      const res = await syncWorktreeBaseApi(sessionId);
      if (res.ok) {
        await loadPreview();
      } else if (res.conflicts.length > 0) {
        const list = res.conflicts.map((f) => `- \`${f}\``).join('\n');
        onClose();
        onSendConflictPrompt(
          `已将最新 \`${res.baseBranch}\` 分支合入当前 worktree，以下文件存在合并冲突：\n${list}\n\n请逐个查看并解决这些文件的冲突标记，确保测试通过后再提交。`,
        );
      } else {
        setErr(res.error || '同步基准分支失败');
      }
    } catch (e) {
      setErr((e as Error).message || '同步基准分支失败');
    } finally {
      setBusy(false);
    }
  };

  const canExecute = !!preview && !busy && !preview.mainDirty && preview.conflicts.length === 0
    && (preview.ahead > 0 || (preview.wtDirty && autoCommitDirty));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wt-modal" onClick={(e) => e.stopPropagation()}>
        <div className="wt-modal-head">
          <div className="wt-modal-title">
            <GitMerge size={16} />
            <span>合回基准分支</span>
          </div>
          <div className="wt-modal-head-actions">
            <button type="button" className="row-icon-btn" title="刷新预检" onClick={() => void loadPreview()} disabled={loading || busy}>
              <RefreshCw size={14} />
            </button>
            <button type="button" className="row-icon-btn" aria-label="关闭" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="wt-modal-body">
          {loading && !preview && <div className="wt-modal-loading">正在执行 merge-tree 预检…</div>}
          {err && <div className="wt-modal-alert error"><AlertTriangle size={14} /> <span>{err}</span></div>}

          {preview && (
            <>
              <div className="wt-branch-flow">
                <span className="wt-branch-chip"><GitBranch size={12} /> {preview.branch}</span>
                <span className="wt-arrow">→</span>
                <span className="wt-branch-chip base">{preview.baseBranch}</span>
              </div>

              <div className="wt-stats-row">
                <span>领先提交：<strong>{preview.ahead}</strong></span>
                <span>改动文件：<strong>{preview.changedFiles.length}</strong></span>
                {preview.wtDirty && <span className="wt-stat-warn">未提交改动：{preview.wtDirtyFiles.length}</span>}
              </div>

              {preview.mainDirty && (
                <div className="wt-modal-alert error">
                  <AlertTriangle size={14} />
                  <span>主仓库存在未提交改动，为保护你的当前现场已禁止合并。请先在主仓库提交或 <code>git stash</code> 后刷新。</span>
                </div>
              )}

              {preview.conflicts.length > 0 && (
                <div className="wt-modal-alert warn">
                  <AlertTriangle size={14} />
                  <div>
                    <div>与 <code>{preview.baseBranch}</code> 存在合并冲突（主仓库未被修改）：</div>
                    <ul className="wt-file-list">
                      {preview.conflicts.map((f) => <li key={f}><code>{f}</code></li>)}
                    </ul>
                    <button type="button" className="wt-sync-btn" disabled={busy} onClick={() => void handleSyncBase()}>
                      同步 {preview.baseBranch} 到当前分支并让 Agent 解冲突
                    </button>
                  </div>
                </div>
              )}

              {!preview.mainDirty && preview.conflicts.length === 0 && (preview.ahead > 0 || preview.wtDirty) && (
                <div className="wt-modal-alert ok">
                  <CheckCircle2 size={14} />
                  <span>merge-tree 预检通过，无合并冲突，可安全合回 <code>{preview.baseBranch}</code>。</span>
                </div>
              )}

              {preview.changedFiles.length > 0 && (
                <div className="wt-section">
                  <div className="wt-section-label">变更文件（{preview.changedFiles.length}，点击直达 Diff 审查）</div>
                  <ul className="wt-file-list">
                    {preview.changedFiles.slice(0, 12).map((f) => (
                      <li key={f}>
                        {onOpenDiffFile ? (
                          <button
                            type="button"
                            className="wt-file-link"
                            title="在 IDE Diff 视图中审查此文件"
                            onClick={() => { onClose(); onOpenDiffFile(f); }}
                          >
                            <FileDiff size={12} /> <code>{f}</code>
                          </button>
                        ) : (
                          <code>{f}</code>
                        )}
                      </li>
                    ))}
                    {preview.changedFiles.length > 12 && <li>… 其余 {preview.changedFiles.length - 12} 个文件</li>}
                  </ul>
                </div>
              )}

              <div className="wt-section">
                <div className="wt-section-label">合并方式</div>
                <div className="wt-mode-switch">
                  <button type="button" className={mode === 'squash' ? 'active' : ''} onClick={() => setMode('squash')}>
                    Squash Merge（推荐：压成 1 条提交）
                  </button>
                  <button type="button" className={mode === 'merge' ? 'active' : ''} onClick={() => setMode('merge')}>
                    Merge Commit（保留分支历史）
                  </button>
                </div>
              </div>

              <div className="wt-section">
                <div className="wt-section-label">提交信息</div>
                <input
                  type="text"
                  className="wt-input"
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder={`feat: ${sessionTitle}`}
                />
              </div>

              <div className="wt-checks">
                {preview.wtDirty && (
                  <label className="wt-check">
                    <input type="checkbox" checked={autoCommitDirty} onChange={(e) => setAutoCommitDirty(e.target.checked)} />
                    <span>合并前自动把当前 worktree 里的 {preview.wtDirtyFiles.length} 个未提交改动提交到隔离分支</span>
                  </label>
                )}
                <label className="wt-check">
                  <input type="checkbox" checked={cleanup} onChange={(e) => setCleanup(e.target.checked)} />
                  <span>合并成功后自动清理 worktree 检出目录与临时分支</span>
                </label>
                <label className="wt-check">
                  <input type="checkbox" checked={archive} onChange={(e) => setArchive(e.target.checked)} />
                  <span>合并成功后自动归档此会话</span>
                </label>
              </div>
            </>
          )}
        </div>

        <div className="wt-modal-foot">
          <button type="button" className="wt-btn-ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="wt-btn-primary" disabled={!canExecute} onClick={() => void handleMerge()}>
            <GitMerge size={14} /> {busy ? '合并中…' : `合回 ${preview?.baseBranch || '主分支'}`}
          </button>
        </div>
      </div>
    </div>
  );
}

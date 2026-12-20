import { useState } from 'react';
import { GitBranch, Play, X } from 'lucide-react';
import type { Session } from '@paw/shared';
import { spawnSessionApi } from '../api/client';

/**
 * 手动派生并行任务弹窗：
 * 从当前统筹会话（或工作区）派生一个独立 git worktree 隔离会话在后台并行执行，
 * 跑完后自动进入侧栏「任务」面板与「异步收件箱」。
 */
export default function SpawnSessionModal({
  parentSessionId,
  workspace,
  model, modelChannel,
  onClose,
  onSpawned,
}: {
  parentSessionId?: string;
  workspace: string;
  model?: string;
  modelChannel?: string;
  onClose: () => void;
  onSpawned: (session: Session) => void;
}) {
  const [title, setTitle] = useState('');
  const [branchSlug, setBranchSlug] = useState('');
  const [ownedRaw, setOwnedRaw] = useState('');
  const [prompt, setPrompt] = useState('');
  const [useWorktree, setUseWorktree] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const handleSubmit = async () => {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setErr('');
    try {
      const ownedPaths = ownedRaw
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await spawnSessionApi({
        parentSessionId,
        workspace,
        title: title.trim() || prompt.trim().slice(0, 20),
        prompt: prompt.trim(),
        branchSlug: branchSlug.trim() || undefined,
        ownedPaths: ownedPaths.length ? ownedPaths : undefined,
        useWorktree,
        model: model || undefined, modelChannel,
      });
      onSpawned(res.session);
      onClose();
    } catch (e) {
      setErr((e as Error).message || '派生并行任务失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wt-modal" onClick={(e) => e.stopPropagation()}>
        <div className="wt-modal-head">
          <div className="wt-modal-title">
            <GitBranch size={16} />
            <span>派生并行任务</span>
          </div>
          <button type="button" className="row-icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="wt-modal-body">
          {err && <div className="wt-modal-alert error"><span>{err}</span></div>}
          <div className="wt-section">
            <div className="wt-section-label">任务标题</div>
            <input
              type="text"
              className="wt-input"
              placeholder="例如：实现 OAuth 登录接口"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus
            />
          </div>
          <div className="wt-section">
            <div className="wt-section-label">分支语义名（可选，生成 paw/&lt;slug&gt;-&lt;id&gt;）</div>
            <input
              type="text"
              className="wt-input"
              placeholder="例如：oauth-login"
              value={branchSlug}
              onChange={(e) => setBranchSlug(e.target.value)}
            />
          </div>
          <div className="wt-section">
            <div className="wt-section-label">负责的文件/目录范围（可选，防冲突边界）</div>
            <input
              type="text"
              className="wt-input"
              placeholder="例如：server/src/auth/, server/tests/auth.test.ts"
              value={ownedRaw}
              onChange={(e) => setOwnedRaw(e.target.value)}
            />
          </div>
          <div className="wt-section">
            <div className="wt-section-label">任务说明（将在独立后台会话中自动执行）</div>
            <textarea
              className="wt-textarea"
              rows={4}
              placeholder="写清楚目标、接口契约与验收命令…（⌘/Ctrl+Enter 立即派发）"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </div>
          <div className="wt-checks">
            <label className="wt-check">
              <input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree(e.target.checked)} />
              <span>创建独立 git worktree 检出与分支（推荐，与当前会话文件互不干扰）</span>
            </label>
          </div>
        </div>

        <div className="wt-modal-foot">
          <button type="button" className="wt-btn-ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="wt-btn-primary" disabled={busy || !prompt.trim()} onClick={() => void handleSubmit()}>
            <Play size={13} /> {busy ? '派发中…' : '后台派发'}
          </button>
        </div>
      </div>
    </div>
  );
}

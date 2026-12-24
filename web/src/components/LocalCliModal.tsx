import { useEffect, useState } from 'react';
import { Loader2, RefreshCw, Terminal, X } from 'lucide-react';
import { getLocalClis, updateLocalCli, type LocalCliInfo } from '../api/client';
import ModelLogo from './ModelLogo';

/**
 * 本地 Agent CLI 连接管理弹窗：
 * 自动探测本机 Claude Code / Codex / CodeBuddy (cbc) / AntiGravity (agy)，
 * 启用的 CLI 会以「本地 Agent CLI」分组直接出现在模型选择器下拉框中。
 */
export default function LocalCliModal({
  open,
  onClose,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<LocalCliInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = async (refresh = false) => {
    setLoading(true);
    setError('');
    try {
      const res = await getLocalClis(refresh);
      setItems(res.items || []);
    } catch (e) {
      setError((e as Error).message || '探测本地 Agent CLI 失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void load(false);
  }, [open]);

  if (!open) return null;

  const toggle = async (item: LocalCliInfo) => {
    if (!item.available || busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      const res = await updateLocalCli({ id: item.id, enabled: !item.enabled });
      setItems(res.items || []);
      onChanged();
    } catch (e) {
      setError((e as Error).message || '更新配置失败');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal cli-modal">
        <div className="modal-head">
          <span><Terminal size={15} /> 连接本地 Agent CLI</span>
          <button type="button" onClick={onClose} aria-label="关闭"><X size={15} /></button>
        </div>
        <div className="modal-body cli-modal-body">
          <div className="cli-modal-top">
            <p className="cli-modal-desc">
              自动探测本机已安装的 <b>Claude Code</b>、<b>Codex</b>、<b>CodeBuddy (cbc)</b>、<b>AntiGravity (agy)</b>。
              启用后会以「<b>本地 Agent CLI</b>」分组出现在模型选择器中，直接下拉选用。
            </p>
            <button
              type="button"
              className="cli-refresh-btn"
              disabled={loading}
              onClick={() => void load(true)}
            >
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
              <span>重新检测</span>
            </button>
          </div>

          {error && <div className="cli-modal-err" role="alert">{error}</div>}

          <div className="cli-list">
            {items.map((item) => (
              <div key={item.id} className={'cli-row' + (item.available ? '' : ' unavailable')}>
                <div className="cli-row-logo">
                  <ModelLogo model={item.modelId} size={22} />
                </div>
                <div className="cli-row-main">
                  <div className="cli-row-title-line">
                    <span className="cli-row-name">{item.label}</span>
                    <span className={'cli-status-dot ' + (!item.available ? 'missing' : item.enabled ? 'on' : 'off')}>
                      {!item.available ? '未安装' : item.enabled ? '已连接' : '已停用'}
                    </span>
                    {item.version && <span className="cli-row-ver">{item.version}</span>}
                  </div>
                  <div className="cli-row-sub">
                    {item.path ? <code title={item.path}>{item.path}</code> : item.description}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={item.enabled}
                  aria-label={`${item.enabled ? '停用' : '启用'} ${item.label}`}
                  className={'cli-switch' + (item.enabled ? ' on' : '')}
                  disabled={!item.available || busyId === item.id}
                  onClick={() => void toggle(item)}
                >
                  {busyId === item.id
                    ? <Loader2 size={12} className="spin" />
                    : <span className="cli-switch-thumb" />}
                </button>
              </div>
            ))}
            {!items.length && loading && (
              <div className="cli-loading"><Loader2 size={15} className="spin" /> 正在扫描本机 CLI…</div>
            )}
          </div>

          <div className="modal-actions">
            <button type="button" className="btn-solid" onClick={onClose}>完成</button>
          </div>
        </div>
      </div>
    </div>
  );
}

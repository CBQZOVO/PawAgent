import { useEffect, useState } from 'react';
import { Loader2, RefreshCw, Terminal, X } from 'lucide-react';
import { getLocalClis, registerAgyMcpBridge, updateLocalCli, type LocalCliInfo } from '../api/client';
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
  const [notice, setNotice] = useState('');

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

  // 有 CLI 仍在后台探测模型时自动轻量轮询，仅在某项新完成时通知模型选择器刷新
  const anyProbing = items.some((x) => x.probing);
  const doneCount = items.filter((x) => x.available && !x.probing).length;
  useEffect(() => {
    if (!open || !anyProbing) return;
    const timer = setTimeout(() => {
      void getLocalClis(false).then((res) => {
        const next = res.items || [];
        const nextDone = next.filter((x) => x.available && !x.probing).length;
        setItems(next);
        if (nextDone > doneCount) onChanged();
      }).catch(() => { /* ignore */ });
    }, 650);
    return () => clearTimeout(timer);
  }, [open, anyProbing, doneCount, onChanged]);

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

  const toggleAutoApprove = async (item: LocalCliInfo) => {
    if (!item.available || busyId) return;
    setBusyId(`${item.id}:perm`);
    setError('');
    try {
      const res = await updateLocalCli({ id: item.id, autoApprove: !item.autoApprove });
      setItems(res.items || []);
    } catch (e) {
      setError((e as Error).message || '更新权限配置失败');
    } finally {
      setBusyId(null);
    }
  };

  const mountAgyMcp = async () => {
    if (busyId) return;
    setBusyId('agy:mcp');
    setError('');
    setNotice('');
    try {
      await registerAgyMcpBridge();
      setNotice('已将 Paw 工具桥接注册到 agy MCP（Restart agy 或下次调用即生效）。');
    } catch (e) {
      setError((e as Error).message || '注册 agy MCP 失败');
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
              自动探测本机已安装的 <b>Claude Code</b>、<b>Codex</b>、<b>CodeBuddy (cbc)</b>、<b>AntiGravity (agy)</b>、<b>Qoder</b>。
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
          {notice && <div className="cli-modal-ok" role="status">{notice}</div>}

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
                    {item.probing && (
                      <span className="cli-row-probing">
                        <Loader2 size={10} className="spin" /> 探测模型中…
                      </span>
                    )}
                    {!item.probing && item.available && item.models?.length > 0 && (
                      <span className="cli-row-models-count">{item.models.length} 个模型</span>
                    )}
                    {item.available && (
                      <button
                        type="button"
                        className={'cli-perm-pill' + (item.autoApprove ? ' on' : '')}
                        disabled={busyId === `${item.id}:perm`}
                        title="点击切换无头模式下是否自动批准 CLI 工具调用"
                        onClick={() => void toggleAutoApprove(item)}
                      >
                        {item.autoApprove ? '自动允许工具' : '严格拒绝写入'}
                      </button>
                    )}
                    {item.available && item.id === 'agy' && (
                      <button
                        type="button"
                        className="cli-perm-pill"
                        disabled={busyId === 'agy:mcp'}
                        title="通过 agy mcp add 将 Paw 内置工具桥接写入 agy 全局配置"
                        onClick={() => void mountAgyMcp()}
                      >
                        {busyId === 'agy:mcp' ? '挂载中…' : '挂载 Paw 工具'}
                      </button>
                    )}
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

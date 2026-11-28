import { useState } from 'react';
import { createPortal } from 'react-dom';
import { LogOut, UserRound } from 'lucide-react';
import { logoutGateway } from '../api/client';
import { gatewayLabel } from '../lib/gateways';
import ConfirmDialog from './ConfirmDialog';

/** 侧栏底部：当前登录网关 + 退出登录（确认弹窗样式同 Office 下载） */
export default function AccountStatus({ baseUrl, onLogout }: {
  baseUrl?: string;
  onLogout: () => void;
}) {
  const [askLogout, setAskLogout] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const label = gatewayLabel(baseUrl);

  const logout = async () => {
    setAskLogout(false);
    setBusy(true); setError('');
    try {
      await logoutGateway();
      onLogout();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="account-wrap">
      <div className="account-btn">
        <UserRound size={15} />
        <span className="account-name" title={baseUrl || ''}>{label}</span>
        <button
          type="button"
          className="account-logout-icon"
          onClick={() => setAskLogout(true)}
          disabled={busy}
          title={busy ? '退出中…' : '退出登录'}
          aria-label="退出登录"
        >
          <LogOut size={15} />
        </button>
      </div>
      {error && <div className="account-error-inline" title={error}>退出失败：{error}</div>}

      {askLogout && createPortal(
        <ConfirmDialog
          title="退出登录？"
          body="退出后会清除本机保存的网关 Key，下次启动需要重新填写。网关地址会保留。"
          confirmText="退出登录"
          cancelText="取消"
          onCancel={() => setAskLogout(false)}
          onConfirm={() => void logout()}
        />,
        document.body,
      )}

      {/* 旧的下拉菜单版注释保留，后面有需要再用：
      const [open, setOpen] = useState(false);
      const wrapRef = useRef<HTMLDivElement>(null);
      useEffect(() => {
        if (!open) return;
        const onDown = (e: MouseEvent) => {
          if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [open]);

      const popup = open ? (
        <div className="popup popup-up account-popup">
          <div className="account-info">
            <div className="account-info-title">当前网关</div>
            <div className="account-info-url">{baseUrl || '—'}</div>
          </div>
          <button type="button" className="popup-item account-logout" onClick={() => void logout()} disabled={busy}>
            <LogOut size={14} /><span>{busy ? '退出中…' : '退出登录'}</span>
          </button>
        </div>
      ) : null;
      */}
    </div>
  );
}

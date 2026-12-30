import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Globe2 } from 'lucide-react';
import type { SearchKeyType, SearchProvider } from '../api/client';

const LABELS: Record<SearchProvider, string> = {
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  yuanbao: '元宝搜索',
  zhipu: '智谱搜索',
  aliyun: '阿里云搜索',
  ddg: 'DuckDuckGo',
  deepseek_server: 'DeepSeek 服务端',
  paw: 'Paw 搜索',
};

/**
 * 「Paw 搜索」只在网关侧含 tencent 渠道时才有意义。没有该渠道就没法用，故不显示。
 */
function providerOptions(gatewaySupportsSearch: boolean): SearchProvider[] {
  const base: SearchProvider[] = ['deepseek', 'deepseek_server', 'yuanbao', 'zhipu', 'aliyun', 'kimi', 'ddg'];
  if (gatewaySupportsSearch) base.push('paw');
  return base;
}

/** 侧栏底部的搜索引擎切换（受控组件） */
export default function ProviderMenu({
  provider, hasKey, hasKimiKey, hasYuanbaoKey, hasZhipuKey, hasAliyunKey, open, onToggle, onClose, onSwitch, onSaveKey, gatewaySupportsSearch,
}: {
  provider: SearchProvider;
  hasKey: boolean;
  hasKimiKey: boolean;
  hasYuanbaoKey: boolean;
  hasZhipuKey: boolean;
  hasAliyunKey: boolean;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSwitch: (p: SearchProvider) => void;
  onSaveKey: (keyType: SearchKeyType, key: string) => Promise<void>;
  /** 网关是否含 tencent 渠道（决定「Paw 搜索」是否显示） */
  gatewaySupportsSearch: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) {
      setEditing(false); setDraft(''); setError('');
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, onClose]);

  const keyType: SearchKeyType | null = provider === 'deepseek'
    ? 'deepseekKey'
    : provider === 'kimi'
      ? 'kimiKey'
      : provider === 'yuanbao'
        ? 'yuanbaoKey'
        : provider === 'zhipu'
          ? 'zhipuKey'
          : provider === 'aliyun'
            ? 'aliyunKey'
            : null;
  const hasCurrentKey = provider === 'deepseek'
    ? hasKey
    : provider === 'kimi'
      ? hasKimiKey
      : provider === 'yuanbao'
        ? hasYuanbaoKey
        : provider === 'zhipu'
          ? hasZhipuKey
          : provider === 'aliyun'
            ? hasAliyunKey
            : true;
  const closeEditor = () => { setEditing(false); setDraft(''); setError(''); };
  const save = async () => {
    if (!keyType || !draft.trim()) return;
    setSaving(true); setError('');
    try {
      await onSaveKey(keyType, draft.trim());
      closeEditor();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="side-bottom">
      <div className="provider-wrap" ref={wrapRef}>
        <button className="provider-btn" onClick={onToggle}>
          <Globe2 size={14} />
          <span>搜索引擎</span>
          <span className="provider-name">{LABELS[provider]}</span>
          <ChevronDown size={13} />
        </button>
        {open && (
          <div className="popup popup-up search-popup">
            {providerOptions(gatewaySupportsSearch).map((p) => (
              <button
                key={p}
                className={'popup-item' + (p === provider ? ' selected' : '')}
                onClick={() => { onSwitch(p); closeEditor(); }}
              >
                <span>
                  {p === 'ddg'
                    ? 'DuckDuckGo（免费）'
                    : p === 'deepseek_server'
                      ? 'DeepSeek 服务端（免 Key）'
                      : p === 'paw'
                        ? 'Paw 搜索（网关）'
                        : LABELS[p]}
                </span>
                {p === provider && <Check size={13} />}
              </button>
            ))}
            {provider === 'deepseek_server' && (
              <div className="search-key-setup">
                <div className="search-key-hint">
                  透传 deepseek_web_search 给网关
                </div>
              </div>
            )}
            {provider === 'paw' && (
              <div className="search-key-setup">
                <div className="search-key-hint">
                  由 Paw 网关转发到 tencent 渠道搜索（免独立搜索 Key）
                </div>
              </div>
            )}
            {keyType && (editing || !hasCurrentKey) && (
              <div className="search-key-setup">
                {!editing ? (
                  <>
                    <div className="search-key-hint">未配置 {LABELS[provider]} API Key，联网搜索不可用</div>
                    <button type="button" className="search-key-link" onClick={() => setEditing(true)}>
                      配置 Key →
                    </button>
                  </>
                ) : (
                  <div className="search-key-form">
                    <label>{LABELS[provider]} API Key</label>
                    <input
                      type="password"
                      value={draft}
                      onChange={(e) => { setDraft(e.target.value); setError(''); }}
                      onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}
                      placeholder="sk-..."
                      autoFocus
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {error && <div className="search-key-error">{error}</div>}
                    <div className="search-key-actions">
                      <button type="button" onClick={closeEditor}>取消</button>
                      <button type="button" className="primary" onClick={() => void save()} disabled={saving || !draft.trim()}>
                        {saving ? '保存中…' : '保存'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {keyType && hasCurrentKey && !editing && (
              <div className="search-key-ok">
                <Check size={12} />
                <span>{LABELS[provider]} Key 已配置</span>
                <button type="button" className="search-key-edit" onClick={() => setEditing(true)}>更换</button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

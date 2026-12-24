import { useEffect, useRef } from 'react';
import { Check, ChevronDown, Eye, Search, SlidersHorizontal, Terminal } from 'lucide-react';
import type { ModelInfo } from '../api/client';
import { canSeeImages } from '../lib/model-caps';
import ModelLogo from './ModelLogo';

/** 输入栏右侧的模型选择：按钮 + 搜索下拉（受控组件） */
export default function ModelMenu({
  model, modelChannel, models, open, search, refreshing,
  onToggle, onClose, onSearch, onSelect, onOpenConfig, onOpenLocalClis,
}: {
  model: string;
  modelChannel?: string;
  models: ModelInfo[];
  open: boolean;
  search: string;
  refreshing: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSearch: (s: string) => void;
  onSelect: (id: string, modelChannel?: string) => void;
  onOpenConfig?: () => void;
  onOpenLocalClis?: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, onClose]);
  const keyOf = (m: ModelInfo) => JSON.stringify([m.group, m.id]);
  const options = Array.from(new Map(models.map((m) => [keyOf(m), m])).values());
  const matches = options.filter((m) => m.id === model);
  const selected = modelChannel ? matches.find((m) => m.group === modelChannel)
    : matches.length === 1 ? matches[0] : undefined;
  const displayOf = (m?: ModelInfo, fallbackId = '') => m?.label || fallbackId;
  const titleLabel = matches.length > 1
    ? `${displayOf(selected, model)} · ${modelChannel || '自动'}`
    : displayOf(selected ?? matches[0], model) || '模型不可用';
  const label = displayOf(selected ?? matches[0], model) || '模型不可用';
  const q = search.toLowerCase();
  const groups = options
    .filter((m) => m.id.toLowerCase().includes(q) || (m.label?.toLowerCase().includes(q) ?? false))
    .reduce<Record<string, ModelInfo[]>>((g, m) => {
      (g[m.group] ||= []).push(m);
      return g;
    }, Object.create(null));
  return (
    <div className="model-wrap" ref={wrapRef}>
      <button className="model-btn" onClick={onToggle} title={titleLabel}>
        {model && <ModelLogo model={model} size={16} />}
        <span className="model-btn-name">{label}</span><ChevronDown size={12} />
      </button>
      {open && (
        <div className="model-menu popup-up">
          <div className="model-search">
            <Search size={14} className="model-search-icon" aria-hidden="true" />
            <input autoFocus value={search} onChange={(e) => onSearch(e.target.value)}
              placeholder={refreshing ? '正在刷新模型列表…' : '搜索模型…'} />
            {refreshing && <div className="model-refresh-tip">正在刷新…</div>}
          </div>
          <div className="model-list">
            {Object.entries(groups).map(([group, list]) => (
              <div key={group} className="model-group-block">
                <div className="model-group">{group}</div>
                {list.map((m) => (
                  <button
                    key={keyOf(m)}
                    className={'popup-item' + (m === selected ? ' selected' : '')}
                    onClick={() => onSelect(m.id, m.group || undefined)}
                  >
                    <span className="model-item-name">
                      <ModelLogo model={m.id} size={18} />
                      <span className="model-item-label">{displayOf(m, m.id)}</span>
                    </span>
                    <span className="model-item-meta">
                      {m.source === 'local-cli' && <span className="model-cli-badge">CLI</span>}
                      {m.rate != null && <span title="网关渠道倍率（非单价）" className="model-rate">×{m.rate}</span>}
                      {(m.vision ?? canSeeImages(m.id)) && <span title="支持读图" className="vision-mark"><Eye size={13} /></span>}
                      {m === selected && <Check size={14} className="model-check" />}
                    </span>
                  </button>
                ))}
              </div>
            ))}
            {models.length > 0 && Object.keys(groups).length === 0 && (
              <div className="popup-hint">没有匹配的模型</div>
            )}
            {models.length === 0 && (
              <div className="popup-hint">
                <div>未连接到模型网关</div>
                {onOpenConfig && (
                  <button
                    type="button"
                    className="model-empty-config-btn"
                    onClick={() => { onClose(); onOpenConfig(); }}
                  >
                    立即配置网关与 API Key
                  </button>
                )}
              </div>
            )}
          </div>
          {(onOpenConfig || onOpenLocalClis) && (
            <div className="model-menu-foot">
              {onOpenLocalClis ? (
                <button
                  type="button"
                  className="model-cli-trigger"
                  title="探测与连接本地 Agent CLI"
                  onClick={() => { onClose(); onOpenLocalClis(); }}
                >
                  <Terminal size={13} />
                  <span>本地 CLI</span>
                </button>
              ) : (
                <span className="model-menu-count">{options.length > 0 ? `${options.length} 个可用模型` : '未连接网关'}</span>
              )}
              {onOpenConfig && (
                <button
                  type="button"
                  className="model-config-btn"
                  title="打开模型与网关配置"
                  onClick={() => { onClose(); onOpenConfig(); }}
                >
                  <SlidersHorizontal size={13} />
                  <span>打开配置</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

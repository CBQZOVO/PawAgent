import { useEffect, useRef } from 'react';
import { Check, ChevronDown, Eye } from 'lucide-react';
import type { ModelInfo } from '../api/client';
import { canSeeImages } from '../lib/model-caps';
import ModelLogo from './ModelLogo';

/** 输入栏右侧的模型选择：按钮 + 搜索下拉（受控组件） */
export default function ModelMenu({
  model, modelChannel, models, open, search, refreshing,
  onToggle, onClose, onSearch, onSelect,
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
  const titleLabel = matches.length > 1 ? `${model} · ${modelChannel || '自动'}` : model || '模型不可用';
  const label = model || '模型不可用';
  const groups = options
    .filter((m) => m.id.toLowerCase().includes(search.toLowerCase()))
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
            <input autoFocus value={search} onChange={(e) => onSearch(e.target.value)}
              placeholder={refreshing ? '正在刷新模型列表…' : '搜索模型…'} />
            {refreshing && <div className="model-refresh-tip">正在从 /v1/models 刷新…</div>}
          </div>
          <div className="model-list">
            {Object.entries(groups).map(([group, list]) => (
              <div key={group}>
                <div className="model-group">{group}</div>
                {list.map((m) => (
                  <button
                    key={keyOf(m)}
                    className={'popup-item' + (m === selected ? ' selected' : '')}
                    onClick={() => onSelect(m.id, m.group || undefined)}
                  >
                    <span className="model-item-name"><ModelLogo model={m.id} size={15} /> {m.id}</span>
                    {m.rate != null && <span title="网关渠道倍率（非单价）" className="model-rate">×{m.rate}</span>}
                    {(m.vision ?? canSeeImages(m.id)) && <span title="支持读图" className="vision-mark"><Eye size={12} /></span>}
                    {m === selected && <Check size={13} />}
                  </button>
                ))}
              </div>
            ))}
            {models.length === 0 && <div className="popup-hint">加载失败，请检查网关</div>}
          </div>
        </div>
      )}
    </div>
  );
}

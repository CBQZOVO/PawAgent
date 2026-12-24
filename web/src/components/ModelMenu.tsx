import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Eye, Search, SlidersHorizontal, Terminal } from 'lucide-react';
import type { ModelInfo } from '../api/client';
import { canSeeImages } from '../lib/model-caps';
import ModelLogo from './ModelLogo';

const EFFORT_LABELS: Record<string, string> = {
  none: 'Off',
  minimal: 'Min',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
};

export const formatEffortLabel = (effort?: string) =>
  effort ? (EFFORT_LABELS[effort.toLowerCase()] ?? effort) : '';

function EffortSlider({
  efforts,
  value,
  onChange,
}: {
  efforts: string[];
  value: string;
  onChange: (next: string) => void;
}) {
  const idx = Math.max(0, efforts.indexOf(value));
  const pct = efforts.length > 1 ? (idx / (efforts.length - 1)) * 100 : 100;
  return (
    <div className="effort-section">
      <div className="effort-head">
        <span>思考强度</span>
        <span className="effort-current">{formatEffortLabel(efforts[idx])}</span>
      </div>
      <div className="effort-track-wrap">
        <div className="effort-track">
          <div className="effort-track-fill" style={{ width: `${pct}%` }} />
          {efforts.map((level, i) => {
            const left = efforts.length > 1 ? (i / (efforts.length - 1)) * 100 : 50;
            const active = i === idx;
            return (
              <button
                key={level}
                type="button"
                className={'effort-stop' + (active ? ' active' : '')}
                style={{ left: `${left}%` }}
                title={formatEffortLabel(level)}
                aria-label={`思考强度 ${formatEffortLabel(level)}`}
                aria-pressed={active}
                onClick={(e) => { e.stopPropagation(); onChange(level); }}
              >
                <span className={active ? 'effort-thumb' : 'effort-dot'} />
              </button>
            );
          })}
        </div>
        <div className="effort-labels">
          {efforts.map((level, i) => (
            <button
              key={level}
              type="button"
              className={'effort-label' + (i === idx ? ' active' : '')}
              onClick={(e) => { e.stopPropagation(); onChange(level); }}
            >
              {formatEffortLabel(level)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 输入栏右侧的模型选择：按钮（含思考档位悬浮调参）+ 搜索下拉（受控组件） */
export default function ModelMenu({
  model, modelChannel, models, open, search, refreshing,
  effortsByModel = {}, onSelectEffort,
  onToggle, onClose, onSearch, onSelect, onOpenConfig, onOpenLocalClis,
}: {
  model: string;
  modelChannel?: string;
  models: ModelInfo[];
  open: boolean;
  search: string;
  refreshing: boolean;
  effortsByModel?: Record<string, string>;
  onSelectEffort?: (modelId: string, effort: string) => void;
  onToggle: () => void;
  onClose: () => void;
  onSearch: (s: string) => void;
  onSelect: (id: string, modelChannel?: string) => void;
  onOpenConfig?: () => void;
  onOpenLocalClis?: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [btnHover, setBtnHover] = useState(false);
  const [hoveredModel, setHoveredModel] = useState<ModelInfo | null>(null);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };
  const scheduleBtnHide = () => {
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => setBtnHover(false), 160);
  };

  useEffect(() => () => clearHoverTimer(), []);
  useEffect(() => {
    if (!open) { setHoveredModel(null); return; }
    setBtnHover(false);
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
  const activeMeta = selected ?? matches[0];
  const displayOf = (m?: ModelInfo, fallbackId = '') => m?.label || fallbackId;
  const effortOf = (m?: ModelInfo): string | undefined => {
    if (!m?.efforts?.length) return undefined;
    const saved = effortsByModel[m.id];
    if (saved && m.efforts.includes(saved)) return saved;
    if (m.defaultEffort && m.efforts.includes(m.defaultEffort)) return m.defaultEffort;
    return m.efforts[0];
  };
  const activeEffort = effortOf(activeMeta);

  const titleLabel = matches.length > 1
    ? `${displayOf(selected, model)} · ${modelChannel || '自动'}`
    : displayOf(activeMeta, model) || '模型不可用';
  const label = displayOf(activeMeta, model) || '模型不可用';
  const q = search.toLowerCase();
  const groups = options
    .filter((m) => m.id.toLowerCase().includes(q) || (m.label?.toLowerCase().includes(q) ?? false))
    .reduce<Record<string, ModelInfo[]>>((g, m) => {
      (g[m.group] ||= []).push(m);
      return g;
    }, Object.create(null));

  const renderPopover = (m: ModelInfo, side: boolean) => {
    const eff = effortOf(m);
    if (!m.efforts?.length || !eff || !onSelectEffort) return null;
    return (
      <div
        className={'model-effort-popover' + (side ? ' is-side' : '')}
        onMouseEnter={() => { if (!side) { clearHoverTimer(); setBtnHover(true); } }}
        onMouseLeave={() => { if (!side) scheduleBtnHide(); }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="effort-pop-head">
          <ModelLogo model={m.id} size={18} />
          <span className="effort-pop-title">{displayOf(m, m.id)}</span>
          {m.source === 'local-cli' && <span className="model-cli-badge">CLI</span>}
        </div>
        <div className="effort-pop-meta">
          <span>来源</span>
          <span className="effort-pop-val">{m.group}{m.version ? ` · ${m.version.split(' ')[0]}` : ''}</span>
        </div>
        <EffortSlider
          efforts={m.efforts}
          value={eff}
          onChange={(next) => onSelectEffort(m.id, next)}
        />
      </div>
    );
  };

  return (
    <div
      className="model-wrap"
      ref={wrapRef}
      onMouseEnter={() => {
        if (!open && activeMeta?.efforts?.length) {
          clearHoverTimer();
          setBtnHover(true);
        }
      }}
      onMouseLeave={() => {
        if (!open) scheduleBtnHide();
      }}
    >
      {!open && btnHover && activeMeta && renderPopover(activeMeta, false)}
      <button className="model-btn" onClick={onToggle} title={titleLabel}>
        {model && <ModelLogo model={model} size={16} />}
        <span className="model-btn-name">{label}</span>
        {activeEffort && <span className="model-effort-pill is-btn">{formatEffortLabel(activeEffort)}</span>}
        <ChevronDown size={12} />
      </button>
      {open && (
        <div
          className="model-menu popup-up"
          onMouseLeave={() => setHoveredModel(null)}
        >
          {hoveredModel && hoveredModel.efforts?.length && renderPopover(hoveredModel, true)}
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
                {list.map((m) => {
                  const rowEffort = effortOf(m);
                  return (
                    <button
                      key={keyOf(m)}
                      className={'popup-item' + (m === selected ? ' selected' : '')}
                      onMouseEnter={() => setHoveredModel(m.efforts?.length ? m : null)}
                      onClick={() => onSelect(m.id, m.group || undefined)}
                    >
                      <span className="model-item-name">
                        <ModelLogo model={m.id} size={18} />
                        <span className="model-item-label">{displayOf(m, m.id)}</span>
                      </span>
                      <span className="model-item-meta">
                        {rowEffort && (
                          <span className="model-effort-pill" title="悬浮可调节思考强度">
                            {formatEffortLabel(rowEffort)}
                          </span>
                        )}
                        {m.source === 'local-cli' && <span className="model-cli-badge">CLI</span>}
                        {m.rate != null && <span title="网关渠道倍率（非单价）" className="model-rate">×{m.rate}</span>}
                        {(m.vision ?? canSeeImages(m.id)) && <span title="支持读图" className="vision-mark"><Eye size={13} /></span>}
                        {m === selected && <Check size={14} className="model-check" />}
                      </span>
                    </button>
                  );
                })}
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

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight } from 'lucide-react';

export interface CtxItem {
  /** separator=true 时画一条分组线，其余字段忽略 */
  separator?: boolean;
  label: string;
  icon?: ReactNode;
  /** 右侧灰字（快捷键 / 文件名 / 预览值） */
  hint?: string;
  onClick?: () => void;
  /** 置灰不可点（如「关闭其他」在只有一个 tab 时） */
  disabled?: boolean;
  /** 二级子菜单（如「复制路径 / 引用」） */
  children?: CtxItem[];
}

function SubMenu({ items, anchorRect, onClose }: {
  items: CtxItem[];
  /** 触发时从事件目标同步测量，避免首次挂载时父组件 ref 尚未就绪 */
  anchorRect: DOMRect;
  onClose: () => void;
}) {
  const subRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });

  useLayoutEffect(() => {
    const sub = subRef.current;
    if (!sub) return;
    const sr = sub.getBoundingClientRect();
    const preferRight = anchorRect.right + sr.width + 8 <= window.innerWidth;
    const left = preferRight
      ? anchorRect.right - 4
      : Math.max(8, anchorRect.left - sr.width + 4);
    const top = Math.max(8, Math.min(anchorRect.top - 5, window.innerHeight - sr.height - 8));
    setPos({ left, top });
  }, [anchorRect]);

  return (
    <div className="ctx-menu ctx-submenu" ref={subRef} style={{ left: pos.left, top: pos.top }} role="menu">
      {items.map((sub, j) => sub.separator
        ? <div key={j} className="ctx-sep" role="separator" />
        : <button key={j} className="ctx-item" role="menuitem" disabled={sub.disabled}
            title={sub.hint}
            onClick={() => { if (!sub.disabled) { sub.onClick?.(); onClose(); } }}>
            {sub.icon}
            <span>{sub.label}</span>
            {sub.hint && <span className="ctx-hint ctx-hint-wide">{sub.hint}</span>}
          </button>
      )}
    </div>
  );
}

/**
 * 轻量右键菜单：fixed + portal，避免被文件树 / 代码区的 overflow 裁掉。
 * 靠近窗口右/下边缘时自动往回收，不会出到屏幕外；支持一级悬停/点击展开子菜单。
 */
export default function ContextMenu({ x, y, items, onClose }: {
  x: number;
  y: number;
  items: CtxItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [openSub, setOpenSub] = useState<{ index: number; rect: DOMRect } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      x: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)),
    });
  }, [x, y]);

  // 菜单打开后焦点落在第一项，方向键在同层/子菜单项之间移动
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>('.ctx-item')?.focus(); }, []);
  const onMenuKeyDown = (e: ReactKeyboardEvent) => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('.ctx-item') || [])
      .filter((b) => !b.disabled);
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'ArrowRight' && idx >= 0) { e.preventDefault(); items[idx].click(); }
  };

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div className="ctx-menu" ref={ref} style={{ left: pos.x, top: pos.y }} role="menu" onKeyDown={onMenuKeyDown}>
      {items.map((it, i) => {
        if (it.separator) return <div key={i} className="ctx-sep" role="separator" />;
        if (it.children && it.children.length > 0) {
          const active = openSub && openSub.index === i ? openSub : null;
          const open = (rect: DOMRect) => setOpenSub({ index: i, rect });
          return (
            <div key={i} className="ctx-sub-wrap"
              onMouseEnter={(e) => { if (!it.disabled) open(e.currentTarget.getBoundingClientRect()); }}
              onMouseLeave={() => setOpenSub((cur) => (cur?.index === i ? null : cur))}>
              <button className={'ctx-item' + (active ? ' sub-open' : '')} role="menuitem"
                aria-haspopup="menu" aria-expanded={!!active} disabled={it.disabled}
                onClick={(e) => { e.stopPropagation(); if (!it.disabled) open(e.currentTarget.getBoundingClientRect()); }}>
                {it.icon}
                <span>{it.label}</span>
                {it.hint && <span className="ctx-hint">{it.hint}</span>}
                <ChevronRight size={13} className="ctx-sub-arrow" />
              </button>
              {active && <SubMenu items={it.children} anchorRect={active.rect} onClose={onClose} />}
            </div>
          );
        }
        return (
          <button key={i} className="ctx-item" role="menuitem" disabled={it.disabled}
            title={it.hint}
            onMouseEnter={() => setOpenSub(null)}
            onClick={() => { if (!it.disabled) { it.onClick?.(); onClose(); } }}>
            {it.icon}
            <span>{it.label}</span>
            {it.hint && <span className="ctx-hint">{it.hint}</span>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

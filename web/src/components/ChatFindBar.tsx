import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { findTextOffsets, stepMatchIndex } from '../lib/chat-find';

const HIGHLIGHT_ALL = 'chat-find';
const HIGHLIGHT_ACTIVE = 'chat-find-active';

type HighlightRegistry = Map<string, Set<AbstractRange>>;

function getCssHighlights(): HighlightRegistry | null {
  const css = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: AbstractRange[]) => Set<AbstractRange> }).Highlight;
  if (!css?.highlights || !HighlightCtor) return null;
  return css.highlights;
}

function clearHighlights(): void {
  const reg = getCssHighlights();
  if (!reg) return;
  reg.delete(HIGHLIGHT_ALL);
  reg.delete(HIGHLIGHT_ACTIVE);
}

function paintHighlights(ranges: Range[], activeIndex: number): void {
  const reg = getCssHighlights();
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: AbstractRange[]) => Set<AbstractRange> }).Highlight;
  if (!reg || !HighlightCtor) return;
  if (!ranges.length) {
    reg.delete(HIGHLIGHT_ALL);
    reg.delete(HIGHLIGHT_ACTIVE);
    return;
  }
  const active = activeIndex >= 0 && activeIndex < ranges.length ? ranges[activeIndex] : null;
  const others = active ? ranges.filter((_, i) => i !== activeIndex) : ranges;
  if (others.length) reg.set(HIGHLIGHT_ALL, new HighlightCtor(...others));
  else reg.delete(HIGHLIGHT_ALL);
  if (active) reg.set(HIGHLIGHT_ACTIVE, new HighlightCtor(active));
  else reg.delete(HIGHLIGHT_ACTIVE);
}

function collectRanges(container: HTMLElement, query: string): Range[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
      if (parent.closest('.chat-find-bar')) return NodeFilter.FILTER_REJECT;
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const text = current.nodeValue || '';
    const offsets = findTextOffsets(text, trimmed);
    for (const start of offsets) {
      const range = document.createRange();
      range.setStart(current, start);
      range.setEnd(current, start + trimmed.length);
      ranges.push(range);
      if (ranges.length >= 2000) return ranges;
    }
  }
  return ranges;
}

function scrollRangeIntoView(container: HTMLElement, range: Range): void {
  const rect = range.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  if (rect.height > 0 || rect.width > 0) {
    const targetTop = container.scrollTop + (rect.top - cRect.top) - cRect.height * 0.38;
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    return;
  }
  const el = range.startContainer instanceof Element
    ? range.startContainer
    : range.startContainer.parentElement;
  el?.closest('.row')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

export interface ChatFindBarProps {
  open: boolean;
  /** 打开时可选带入的初始查询词（如用户选中文本后按 Cmd/Ctrl+F） */
  initialQuery?: string;
  /** 用于触发重新聚焦与全选（每次按 Cmd/Ctrl+F 递增） */
  focusTick: number;
  containerRef: RefObject<HTMLDivElement | null>;
  /** 会话切换或消息更新时的变更信号 */
  contentKey: string;
  onClose: () => void;
}

/** 对话内查找浮动条（Cmd/Ctrl+F）：基于 CSS Custom Highlight API 零 DOM 侵入高亮 */
export default function ChatFindBar({
  open,
  initialQuery,
  focusTick,
  containerRef,
  contentKey,
  onClose,
}: ChatFindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const [query, setQuery] = useState('');
  const [total, setTotal] = useState(0);
  const [activeIdx, setActiveIdx] = useState(-1);

  useEffect(() => {
    if (!open) return;
    if (initialQuery) setQuery(initialQuery);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [open, focusTick, initialQuery]);

  const jumpTo = useCallback((idx: number, shouldScroll: boolean) => {
    const ranges = rangesRef.current;
    const container = containerRef.current;
    if (!ranges.length || idx < 0 || idx >= ranges.length) {
      setActiveIdx(-1);
      clearHighlights();
      return;
    }
    setActiveIdx(idx);
    paintHighlights(ranges, idx);
    if (shouldScroll && container) scrollRangeIntoView(container, ranges[idx]);
  }, [containerRef]);

  useEffect(() => {
    if (!open) {
      rangesRef.current = [];
      setTotal(0);
      setActiveIdx(-1);
      clearHighlights();
      return;
    }
    const container = containerRef.current;
    if (!container || !query.trim()) {
      rangesRef.current = [];
      setTotal(0);
      setActiveIdx(-1);
      clearHighlights();
      return;
    }
    const ranges = collectRanges(container, query);
    rangesRef.current = ranges;
    setTotal(ranges.length);
    if (ranges.length) {
      jumpTo(0, true);
    } else {
      setActiveIdx(-1);
      clearHighlights();
    }
  }, [open, query, contentKey, containerRef, jumpTo]);

  useEffect(() => () => clearHighlights(), []);

  if (!open) return null;

  const step = (delta: 1 | -1) => {
    const next = stepMatchIndex(activeIdx, rangesRef.current.length, delta);
    if (next >= 0) jumpTo(next, true);
  };

  const hasQuery = Boolean(query.trim());

  return (
    <div className="chat-find-bar" role="search" aria-label="在当前对话中查找">
      <Search size={14} className="chat-find-icon" aria-hidden />
      <input
        ref={inputRef}
        type="text"
        className="chat-find-input"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="在当前对话中查找…"
        aria-label="在当前对话中查找"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
            return;
          }
          if (e.key === 'Enter') {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
        }}
      />
      {hasQuery && (
        <span className={'chat-find-count' + (total === 0 ? ' empty' : '')}>
          {total === 0 ? '无结果' : `${activeIdx + 1} / ${total}`}
        </span>
      )}
      <button
        type="button"
        className="chat-find-btn"
        disabled={total === 0}
        title="上一个 (Shift+Enter)"
        aria-label="上一个匹配"
        onClick={() => step(-1)}
      >
        <ChevronUp size={15} />
      </button>
      <button
        type="button"
        className="chat-find-btn"
        disabled={total === 0}
        title="下一个 (Enter)"
        aria-label="下一个匹配"
        onClick={() => step(1)}
      >
        <ChevronDown size={15} />
      </button>
      <button
        type="button"
        className="chat-find-btn"
        title="关闭 (Esc)"
        aria-label="关闭查找"
        onClick={onClose}
      >
        <X size={14} />
      </button>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Plus, RefreshCw, Terminal, Trash2, X } from 'lucide-react';
import type { Attachment } from '@paw/shared';

export interface ConsoleEntry {
  level: string;
  text: string;
  url?: string;
  line?: number;
  stack?: string[];
  ts: number;
}

export interface ConsoleListResult {
  tabId: number | null;
  total: number;
  counts: Record<string, number>;
  items: ConsoleEntry[];
  cleared?: number;
}

export type ConsoleDesktopApi = {
  consoleList?: (tabId?: number, opts?: { limit?: number; level?: string; pattern?: string; clear?: boolean }) => Promise<ConsoleListResult>;
};

const LEVELS = [
  { value: 'all', label: '全部' },
  { value: 'error', label: '错误' },
  { value: 'warning', label: '警告' },
  { value: 'info', label: '信息' },
  { value: 'debug', label: '调试' },
];

function levelClass(level: string): string {
  const l = level.toLowerCase();
  if (l === 'error') return 'error';
  if (l === 'warning' || l === 'warn') return 'warning';
  if (l === 'debug' || l === 'verbose') return 'debug';
  return 'info';
}

function levelLabel(level: string): string {
  const l = level.toLowerCase();
  if (l === 'error') return 'ERR';
  if (l === 'warning' || l === 'warn') return 'WARN';
  if (l === 'debug' || l === 'verbose') return 'DBG';
  return 'INFO';
}

function shortSourceOf(url?: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return (u.pathname || '/').split('/').filter(Boolean).pop() || u.hostname;
  } catch {
    return url.split('/').filter(Boolean).pop() || url;
  }
}

function timeOf(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 内置浏览器底部「控制台」抽屉：看页面打印的日志与未捕获异常。
 * 数据来自 CDP（Runtime.consoleAPICalled / exceptionThrown / Log.entryAdded），
 * 与改包抽屉共用同一套底部抽屉结构。
 */
export default function BrowserConsoleDrawer({
  api,
  wcId,
  onClose,
  onAddRef,
}: {
  api: ConsoleDesktopApi;
  wcId?: number;
  onClose: () => void;
  onAddRef?: (a: Attachment) => void;
}) {
  const [items, setItems] = useState<ConsoleEntry[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [level, setLevel] = useState('all');
  const [pattern, setPattern] = useState('');
  const [expanded, setExpanded] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [height, setHeight] = useState(340);

  const refresh = useCallback(async () => {
    if (!api.consoleList) return;
    const res = await api.consoleList(wcId, { limit: 100, level, pattern: pattern.trim() || undefined });
    if (res?.items) {
      setItems(res.items);
      setCounts(res.counts || {});
    }
  }, [api, wcId, level, pattern]);

  // 打开期间轻轮询：页面新打印的日志会自动出现，不用手动刷新
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1200);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const clearAll = async () => {
    if (!api.consoleList) return;
    await api.consoleList(wcId, { clear: true });
    setItems([]);
    setCounts({});
    setExpanded(null);
  };

  const copyAll = () => {
    const text = items.map((c) => `[${levelLabel(c.level)}] ${c.text}${c.url ? ` (${c.url}${c.line ? `:${c.line}` : ''})` : ''}`).join('\n');
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const startResize = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startY = e.clientY;
    const startH = height;
    document.body.classList.add('paw-resizing-v');
    const stop = () => {
      document.body.classList.remove('paw-resizing-v');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
      resizeCleanupRef.current = null;
    };
    const onMove = (ev: MouseEvent) => {
      // 鼠标在窗口外或 webview 上松开时 mouseup 可能丢失，靠 buttons 位兜底自动退出拖拽态
      if ((ev.buttons & 1) === 0) { stop(); return; }
      const next = Math.max(220, Math.min(window.innerHeight * 0.65, startH + (startY - ev.clientY)));
      setHeight(next);
    };
    resizeCleanupRef.current = stop;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
  };

  const errorCount = counts.error || 0;
  const warnCount = counts.warning || 0;

  return (
    <section className="bp-ic-drawer" style={{ height }}>
      <div className="bp-ic-resizer" onMouseDown={startResize} title="拖动调整控制台面板高度" />

      <div className="bp-ic-head">
        <div className="bp-ic-tabs" role="tablist">
          <button type="button" role="tab" aria-selected className="bp-ic-tab active">
            <Terminal size={12} />
            <span>控制台</span>
            {errorCount > 0 && <span className="bp-ic-pill warn">{errorCount}</span>}
            {errorCount === 0 && warnCount > 0 && <span className="bp-ic-pill ok">{warnCount}</span>}
          </button>
        </div>
        <button type="button" className="bp-nav" title="收起控制台面板" aria-label="收起控制台面板" onClick={onClose}>
          <X size={14} />
        </button>
      </div>

      <div className="bp-cn-bar">
        <div className="bp-ic-seg">
          {LEVELS.map((l) => (
            <button key={l.value} type="button" className={level === l.value ? 'active' : ''}
              onClick={() => setLevel(l.value)}>
              {l.label}
            </button>
          ))}
        </div>
        <input className="bp-ic-filter flex1" value={pattern} onChange={(e) => setPattern(e.target.value)}
          placeholder="筛选日志内容…" />
        <button type="button" className="bp-nav" title="刷新" onClick={() => void refresh()}>
          <RefreshCw size={12} />
        </button>
        <button type="button" className="bp-nav" title="复制全部" disabled={items.length === 0} onClick={copyAll}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
        {onAddRef && (
          <button type="button" className="bp-nav" title="把当前日志作为附件发给 Paw" disabled={items.length === 0}
            onClick={() => {
              const content = items.map((c) => ({
                level: c.level,
                text: c.text,
                ...(c.url ? { url: c.url } : {}),
                ...(c.line !== undefined ? { line: c.line } : {}),
                ...(c.stack ? { stack: c.stack } : {}),
                ts: new Date(c.ts).toISOString(),
              }));
              const text = JSON.stringify(content, null, 2);
              onAddRef({ name: `console-${Date.now()}.json`, content: text, size: text.length, mime: 'application/json', kind: 'file' });
            }}>
            <Plus size={12} />
          </button>
        )}
        <button type="button" className="bp-nav" title="清空日志" onClick={() => void clearAll()}>
          <Trash2 size={12} />
        </button>
      </div>

      <div className="bp-ic-scroll bp-cn-list">
        {items.length === 0 ? (
          <div className="bp-ic-empty">
            <Terminal size={20} strokeWidth={1.5} />
            <div>暂无控制台日志</div>
            <small>在上方页面操作后，console 打印与未捕获异常会实时出现在这里</small>
          </div>
        ) : (
          items.map((c, i) => {
            const open = expanded === i;
            return (
              <div key={`${c.ts}-${i}`} className={'bp-cn-row ' + levelClass(c.level)}>
                <button type="button" className="bp-cn-main" onClick={() => setExpanded(open ? null : i)}>
                  <span className={'bp-cn-level ' + levelClass(c.level)}>{levelLabel(c.level)}</span>
                  <span className="bp-cn-text">{c.text}</span>
                  {c.url && (
                    <span className="bp-cn-src" title={`${c.url}${c.line ? `:${c.line}` : ''}`}>
                      {shortSourceOf(c.url)}{c.line ? `:${c.line}` : ''}
                    </span>
                  )}
                  <span className="bp-cn-time">{timeOf(c.ts)}</span>
                </button>
                {open && (
                  <div className="bp-cn-detail">
                    <pre>{c.text}</pre>
                    {c.stack && c.stack.length > 0 && <pre className="bp-cn-stack">{c.stack.join('\n')}</pre>}
                    {c.url && <div className="bp-cn-url">{c.url}{c.line ? `:${c.line}` : ''}</div>}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

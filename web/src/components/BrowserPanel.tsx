import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, Bookmark, Check, Circle, ExternalLink, Globe, KeyRound, Link2, Loader2, Maximize2, Minimize2, Monitor, Plus, RotateCcw, RotateCw, ShieldCheck, SlidersHorizontal, Smartphone, Square, Star, Tablet, Terminal, Trash2, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { Attachment } from '@paw/shared';
import { CONNECTIONS_CHANGED, CREDENTIALS_CHANGED, PLUGINS_CHANGED, getConnectionsCatalog, resolveBusinessPage } from '../api/client';
import { selectBrowserConnectionShortcuts, upsertShortcutTab, type BrowserConnectionShortcut } from '../lib/browser-shortcuts';
import {
  bookmarkHost,
  findBookmarkByUrl,
  loadBrowserBookmarks,
  normalizeBookmarkUrl,
  openBookmarkTab,
  removeBrowserBookmark,
  saveBrowserBookmarks,
  updateBrowserBookmark,
  upsertBrowserBookmark,
  type BrowserBookmark,
} from '../lib/browser-bookmarks';
import {
  RESPONSIVE_DEVICE_ID,
  computeViewportScale,
  findDevicePreset,
  getDeviceDimensions,
  groupDevicePresets,
  type DeviceOrientation,
} from '../lib/browser-devices';
import BrowserInterceptDrawer, { type InterceptDesktopApi, type InterceptState } from './BrowserInterceptDrawer';
import BrowserConsoleDrawer, { type ConsoleDesktopApi, type ConsoleListResult } from './BrowserConsoleDrawer';

/** React 内置的 HTMLWebViewElement 只有 HTMLElement 成员，Electron 的导航方法要自己补 */
type WebviewElement = HTMLWebViewElement & {
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  getWebContentsId?: () => number;
};

interface BrowserTab {
  id: string;
  dedupeKey: string;
  url: string;
  title: string;
  partition?: string;
  history: string[];
  index: number;
}

export interface BrowserRequest {
  id: number;
  url: string;
  key?: string;
  title?: string;
  partition?: string;
}

interface HarStopResult {
  ok?: boolean;
  empty?: boolean;
  error?: string;
  path?: string;
  name?: string;
  content?: string;
  truncated?: boolean;
  size?: number;
  entryCount?: number;
}

const EMPTY_INTERCEPT_STATE: InterceptState = {
  tabId: null,
  enabled: false,
  stage: 'request',
  urlFilter: '',
  rules: [],
  hitCounts: {},
  paused: [],
};

const uid = () => Math.random().toString(36).slice(2, 10);
const desktop = () => (window as unknown as {
  pawDesktop?: InterceptDesktopApi & ConsoleDesktopApi & {
    isDesktop?: boolean;
    openExternal?: (url: string) => void;
    onOpenUrl?: (cb: (url: string) => void) => () => void;
    onBrowserOpenUrl?: (cb: (payload: { url: string; tabId: number }) => void) => () => void;
    harStart?: (tabId?: number) => Promise<{ ok?: boolean; tabId?: number; error?: string }>;
    harStatus?: (tabId?: number) => Promise<{ recording: boolean; count: number; tabId: number | null }>;
    harStop?: (tabId?: number) => Promise<HarStopResult>;
    harCancel?: (tabId?: number) => Promise<{ ok?: boolean }>;
    onInterceptUpdate?: (cb: (state: InterceptState) => void) => () => void;
    consoleList?: (tabId?: number, opts?: { limit?: number; level?: string; pattern?: string; clear?: boolean }) => Promise<ConsoleListResult>;
    browserZoom?: (tabId?: number, opts?: { action?: 'in' | 'out' | 'reset'; factor?: number }) => Promise<{ tabId: number | null; factor: number }>;
    browserZoomGet?: (tabId?: number) => Promise<{ tabId: number | null; factor: number }>;
    onBrowserZoom?: (cb: (payload: { tabId: number; factor: number }) => void) => () => void;
  };
}).pawDesktop;

/** 只放行 http/https，阻止 javascript:/file: 这类地址；裸域名补 https，本机地址补 http */
export function normalizeBrowserUrl(raw?: string | null): string | null {
  const s = (raw ?? '').trim();
  if (!s || s.startsWith('/') || s.startsWith('#')) return null;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s);
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `${local ? 'http' : 'https'}://${s}`;
  try {
    const u = new URL(candidate);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function titleFromUrl(url: string): string {
  if (!url) return '新标签页';
  try { return new URL(url).hostname || url; } catch { return url; }
}

/** 计算关闭一个标签后的剩余标签与新的 activeId；空数组时宿主应收起面板 */
export function browserTabAfterClose(tabs: BrowserTab[], id: string, activeId: string): {
  next: BrowserTab[];
  nextActiveId: string;
  shouldClosePanel: boolean;
} {
  const idx = tabs.findIndex((t) => t.id === id);
  const next = tabs.filter((t) => t.id !== id);
  const nextActiveId = activeId === id ? (next[Math.min(idx, next.length - 1)]?.id ?? '') : activeId;
  return { next, nextActiveId, shouldClosePanel: next.length === 0 };
}

/**
 * webview 必须用稳定 ref：内联 ref 每次父组件重渲染都会先回调 null 再重新绑定，
 * 重新绑定时再设一次 src 就会触发“跳转→setTabs→重渲染→重载→再跳转”的死循环。
 * 注意：React 18 对非自定义元素（无连字符）上的非标准布尔属性（allowpopups={true}）
 * 会直接从 DOM 剥离，Electron <webview> 缺这个属性会静默吞掉所有 target=_blank / window.open
 * （连主进程 setWindowOpenHandler 都不会触发）；必须以字符串 'true' 写入属性。
 */
function WebviewPane({ id, bind, partition }: {
  id: string;
  bind: (id: string, el: WebviewElement | null) => void;
  partition?: string;
}) {
  const setRef = useCallback((el: HTMLWebViewElement | null) => bind(id, el as WebviewElement | null), [id, bind]);
  return <webview ref={setRef} className="bp-view" allowpopups={'true' as unknown as boolean} partition={partition} />;
}

/** 内置浏览器面板：桌面端用 webview（不受目标站点 X-Frame-Options 限制），浏览器模式用 iframe */
export default function BrowserPanel({ request, width, full = false, onToggleFull, onClose, onClosePanel, onManageConnections, onAddRef }: {
  request: BrowserRequest | null;
  width: number;
  full?: boolean;
  onToggleFull?: () => void;
  onClose: () => void;
  /** 最后一个标签关闭时收起整个面板（与 AgentFilePanel.onClosePanel 一致） */
  onClosePanel?: () => void;
  /** 跳转到「系统连接」管理页（便于增改 SSO 连接） */
  onManageConnections?: () => void;
  /** HAR 录制完成后一键添加到 Paw 对话输入框 */
  onAddRef?: (a: Attachment) => void;
}) {
  const isDesktop = !!desktop()?.isDesktop;
  const canRecordHar = isDesktop && typeof desktop()?.harStart === 'function' && !!onAddRef;
  const canIntercept = isDesktop && typeof desktop()?.interceptState === 'function';
  const canConsole = isDesktop && typeof desktop()?.consoleList === 'function';
  const canZoom = isDesktop && typeof desktop()?.browserZoom === 'function';
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [activeId, setActiveId] = useState('');
  const [address, setAddress] = useState('');
  // iframe 没有 webview.reload()；显式刷新时只重建当前 iframe，不往地址栏塞缓存参数
  const [reloadSeq, setReloadSeq] = useState<Record<string, number>>({});
  const [zoomMap, setZoomMap] = useState<Record<string, number>>({});
  const [harRec, setHarRec] = useState<{ tabId: string; wcId?: number; count: number; busy?: boolean } | null>(null);
  const [harNotice, setHarNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [interceptOpen, setInterceptOpen] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [interceptState, setInterceptState] = useState<InterceptState>(EMPTY_INTERCEPT_STATE);
  const [shortcuts, setShortcuts] = useState<BrowserConnectionShortcut[]>([]);
  const [openingCode, setOpeningCode] = useState<string | null>(null);
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>(() => loadBrowserBookmarks());
  const [bmEditor, setBmEditor] = useState<{ id: string; title: string; url: string; justAdded: boolean } | null>(null);
  const [deviceId, setDeviceId] = useState<string>(RESPONSIVE_DEVICE_ID);
  const [deviceOrientation, setDeviceOrientation] = useState<DeviceOrientation>('portrait');
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const deviceMenuRef = useRef<HTMLDivElement | null>(null);
  const bpBodyRef = useRef<HTMLDivElement | null>(null);
  const bmPopoverRef = useRef<HTMLDivElement | null>(null);
  const bmTitleInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const harNoticeTimer = useRef<number | null>(null);
  const harRecRef = useRef(harRec);
  harRecRef.current = harRec;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const webRefs = useRef(new Map<string, WebviewElement>());
  const listeners = useRef(new Map<string, [string, EventListener][]>());
  const active = tabs.find((t) => t.id === activeId);
  const activeBookmark = findBookmarkByUrl(bookmarks, active?.url);
  const activePreset = findDevicePreset(deviceId);
  const deviceGroups = groupDevicePresets();
  const targetViewport = activePreset ? getDeviceDimensions(activePreset, deviceOrientation) : null;
  const availableViewport = {
    width: Math.max(0, stageSize.width - 32),
    height: Math.max(0, stageSize.height - 32),
  };
  const viewportScale = targetViewport
    ? computeViewportScale(targetViewport, availableViewport)
    : 1;
  const viewportScalePct = Math.round(viewportScale * 100);

  useEffect(() => { setAddress(active?.url ?? ''); }, [activeId, active?.url]);

  // 设备切换下拉：点外部或按 Esc 自动收起
  useEffect(() => {
    if (!deviceMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (deviceMenuRef.current && !deviceMenuRef.current.contains(e.target as Node)) {
        setDeviceMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDeviceMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [deviceMenuOpen]);

  // 仅在启用设备预设时监听画布尺寸，计算缩放比例使大尺寸（如 1920x1080）完整适应右侧面板
  useEffect(() => {
    if (!activePreset) return;
    const el = bpBodyRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setStageSize((prev) => (
        Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
          ? prev
          : { width: Math.round(rect.width), height: Math.round(rect.height) }
      ));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activePreset]);

  // 切换标签页或清空页面时收起书签编辑弹层
  useEffect(() => { setBmEditor(null); }, [activeId]);

  // 弹出书签编辑框时自动聚焦标题并全选，方便直接改名；点外部或按 Esc 收起
  useEffect(() => {
    if (!bmEditor) return;
    const t = window.setTimeout(() => {
      bmTitleInputRef.current?.focus();
      bmTitleInputRef.current?.select();
    }, 0);
    const onPointerDown = (e: MouseEvent) => {
      if (bmPopoverRef.current && !bmPopoverRef.current.contains(e.target as Node)) {
        setBmEditor(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBmEditor(null);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [bmEditor?.id]);

  const releaseWebview = useCallback((id: string) => {
    const el = webRefs.current.get(id);
    const entries = listeners.current.get(id);
    if (el && entries) for (const [event, fn] of entries) el.removeEventListener(event, fn);
    listeners.current.delete(id);
    webRefs.current.delete(id);
  }, []);

  /** webview 内部链接跳转：按历史推断是后退/前进还是新页面，避免重复入栈 */
  const commitNavigated = useCallback((id: string, raw: string) => {
    const url = normalizeBrowserUrl(raw);
    if (!url) return;
    setTabs((prev) => prev.map((t) => {
      if (t.id !== id || t.url === url) return t;
      const back = t.index > 0 && t.history[t.index - 1] === url;
      const forward = t.index < t.history.length - 1 && t.history[t.index + 1] === url;
      if (back || forward) return { ...t, url, title: t.title, index: t.index + (back ? -1 : 1) };
      const history = [...t.history.slice(0, t.index + 1), url];
      return { ...t, url, title: t.title, history, index: history.length - 1 };
    }));
  }, []);

  const navigate = useCallback((id: string, raw: string) => {
    const url = normalizeBrowserUrl(raw);
    if (!url) return;
    setTabs((prev) => prev.map((t) => {
      if (t.id !== id || t.url === url) return t;
      const history = [...t.history.slice(0, t.index + 1), url];
      return { ...t, url, title: titleFromUrl(url), history, index: history.length - 1 };
    }));
    // webview 的 src 不绑 React state（内部跳转后再绑会重载页面）；
    // 地址栏/新窗口这类显式导航直接改 DOM 的 src 才真正加载。
    if (isDesktop) webRefs.current.get(id)?.setAttribute('src', url);
  }, [isDesktop]);

  const bindWebview = useCallback((id: string, el: WebviewElement | null) => {
    if (!el) { releaseWebview(id); return; }
    webRefs.current.set(id, el);
    if (listeners.current.has(id)) return;
    const initial = tabsRef.current.find((t) => t.id === id)?.url;
    if (initial) el.setAttribute('src', initial);
    const urlOf = (e: Event) => String((e as Event & { url?: string }).url || '');
    const onNavigate = (e: Event) => commitNavigated(id, urlOf(e));
    const onTitle = (e: Event) => {
      const title = String((e as Event & { title?: string }).title || '').trim();
      if (!title) return;
      setTabs((prev) => prev.map((t) => t.id === id ? { ...t, title } : t));
    };
    // 注意：Electron 33 的 <webview> 已移除 new-window 事件，页面里的 target=_blank / window.open
    // 改由主进程 guest 的 setWindowOpenHandler 接管，经 paw:browser-open-url 推到下面的 effect。
    const entries: [string, EventListener][] = [
      ['did-navigate', onNavigate], ['page-title-updated', onTitle],
    ];
    for (const [event, fn] of entries) el.addEventListener(event, fn);
    listeners.current.set(id, entries);
  }, [commitNavigated, navigate, releaseWebview]);

  const activeWcId = (() => {
    if (!activeId) return undefined;
    try { return webRefs.current.get(activeId)?.getWebContentsId?.(); } catch { return undefined; }
  })();

  // 订阅主进程推送的 webview 独立缩放比例（网页内按 Cmd/Ctrl +/-/0 或点工具栏按钮都会同步）
  useEffect(() => {
    const bridge = desktop();
    if (!canZoom || !bridge?.onBrowserZoom) return;
    return bridge.onBrowserZoom(({ tabId, factor }) => {
      const target = tabsRef.current.find((t) => {
        try { return webRefs.current.get(t.id)?.getWebContentsId?.() === tabId; } catch { return false; }
      });
      if (!target) return;
      setZoomMap((prev) => (prev[target.id] === factor ? prev : { ...prev, [target.id]: factor }));
    });
  }, [canZoom]);

  // 切换标签页时读取该标签当前的缩放比例
  useEffect(() => {
    const bridge = desktop();
    if (!canZoom || !activeId || activeWcId === undefined || !bridge?.browserZoomGet) return;
    let cancelled = false;
    void bridge.browserZoomGet(activeWcId).then((res) => {
      if (cancelled || !res) return;
      setZoomMap((prev) => (prev[activeId] === res.factor ? prev : { ...prev, [activeId]: res.factor }));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [canZoom, activeId, activeWcId]);

  const adjustZoom = useCallback((action: 'in' | 'out' | 'reset') => {
    const bridge = desktop();
    if (!active?.url || !bridge?.browserZoom) return;
    let wcId: number | undefined = activeWcId;
    if (wcId === undefined) {
      try { wcId = webRefs.current.get(active.id)?.getWebContentsId?.(); } catch { wcId = undefined; }
    }
    const tid = active.id;
    void bridge.browserZoom(wcId, { action }).then((res) => {
      if (res && typeof res.factor === 'number') {
        setZoomMap((prev) => ({ ...prev, [tid]: res.factor }));
      }
    }).catch(() => {});
  }, [active, activeWcId]);

  const activeZoomPct = Math.round((zoomMap[activeId] ?? 1) * 100);

  // 订阅主进程推送的断点/规则命中状态；命中手动断点时自动展开抽屉，避免请求静默卡住
  useEffect(() => {
    const bridge = desktop();
    if (!canIntercept || !bridge?.onInterceptUpdate) return;
    return bridge.onInterceptUpdate((next) => {
      if (!next) return;
      if (activeWcId !== undefined && next.tabId !== null && next.tabId !== activeWcId) return;
      setInterceptState(next);
      if (next.paused.length > 0) setInterceptOpen(true);
    });
  }, [canIntercept, activeWcId]);

  // 切换标签页或打开抽屉时同步当前 tab 的拦截状态
  useEffect(() => {
    const bridge = desktop();
    if (!canIntercept || !active?.url || !bridge?.interceptState) {
      setInterceptState(EMPTY_INTERCEPT_STATE);
      return;
    }
    let cancelled = false;
    void bridge.interceptState(activeWcId).then((s) => {
      if (!cancelled && s) setInterceptState(s);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [canIntercept, activeId, active?.url, activeWcId, interceptOpen]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const id of [...listeners.current.keys()]) releaseWebview(id);
      if (harRecRef.current) void desktop()?.harCancel?.(harRecRef.current.wcId);
      if (harNoticeTimer.current !== null) window.clearTimeout(harNoticeTimer.current);
    };
  }, [releaseWebview]);

  // 拉取带 SSO 能力的系统连接，作为浏览器收藏夹快捷直达入口；连接/凭证/插件变更时自动同步
  useEffect(() => {
    let cancelled = false;
    const loadShortcuts = () => {
      void getConnectionsCatalog()
        .then(({ connections, ssoProviders }) => {
          if (cancelled) return;
          setShortcuts(selectBrowserConnectionShortcuts(connections, ssoProviders));
        })
        .catch(() => {});
    };
    loadShortcuts();
    const events = [CONNECTIONS_CHANGED, CREDENTIALS_CHANGED, PLUGINS_CHANGED];
    for (const ev of events) window.addEventListener(ev, loadShortcuts);
    return () => {
      cancelled = true;
      for (const ev of events) window.removeEventListener(ev, loadShortcuts);
    };
  }, []);

  const flashHarNotice = useCallback((kind: 'ok' | 'err', text: string) => {
    setHarNotice({ kind, text });
    if (harNoticeTimer.current !== null) window.clearTimeout(harNoticeTimer.current);
    harNoticeTimer.current = window.setTimeout(() => setHarNotice(null), 3200);
  }, []);

  const persistBookmarks = useCallback((next: BrowserBookmark[]) => {
    setBookmarks(next);
    saveBrowserBookmarks(next);
  }, []);

  /** 点击地址栏星标：未收藏则立即加入书签并弹出编辑框；已收藏则弹出编辑/移除框 */
  const handleToggleBookmarkStar = useCallback(() => {
    if (!active?.url) return;
    const existing = findBookmarkByUrl(bookmarks, active.url);
    if (existing) {
      if (bmEditor?.id === existing.id) {
        setBmEditor(null);
      } else {
        setBmEditor({ id: existing.id, title: existing.title, url: existing.url, justAdded: false });
      }
      return;
    }
    const res = upsertBrowserBookmark(bookmarks, {
      url: active.url,
      title: active.title || titleFromUrl(active.url),
      partition: active.partition,
    });
    if (!res) {
      flashHarNotice('err', '仅支持收藏 http / https 网页');
      return;
    }
    persistBookmarks(res.bookmarks);
    setBmEditor({ id: res.item.id, title: res.item.title, url: res.item.url, justAdded: true });
  }, [active, bookmarks, bmEditor?.id, flashHarNotice, persistBookmarks]);

  const handleSaveBookmarkEdit = useCallback(() => {
    if (!bmEditor) return;
    const res = updateBrowserBookmark(bookmarks, bmEditor.id, {
      title: bmEditor.title,
      url: bmEditor.url,
    });
    if (!res) {
      flashHarNotice('err', '请输入有效的 http / https 网址');
      return;
    }
    persistBookmarks(res.bookmarks);
    setBmEditor(null);
  }, [bmEditor, bookmarks, flashHarNotice, persistBookmarks]);

  const handleRemoveBookmark = useCallback((id: string) => {
    persistBookmarks(removeBrowserBookmark(bookmarks, id));
    setBmEditor((cur) => (cur?.id === id ? null : cur));
  }, [bookmarks, persistBookmarks]);

  const handleOpenBookmark = useCallback((item: BrowserBookmark) => {
    const next = openBookmarkTab(tabsRef.current, activeIdRef.current, item, uid());
    setTabs(next.tabs);
    setActiveId(next.activeId);
  }, []);

  /** 点击收藏夹/起始页的系统连接快捷方式：自动走后端换票并携带独立 partition 打开 */
  const openConnectionShortcut = useCallback(async (item: BrowserConnectionShortcut) => {
    if (openingCode === item.code) return;
    setOpeningCode(item.code);
    try {
      const resolved = await resolveBusinessPage(item.code, { path: '/', title: item.name });
      if (!mountedRef.current) return;
      const url = normalizeBrowserUrl(resolved.url);
      if (!url) {
        flashHarNotice('err', `连接 ${item.name} 返回了无效地址`);
        return;
      }
      const next = upsertShortcutTab(tabsRef.current, activeIdRef.current, {
        dedupeKey: item.dedupeKey,
        url,
        title: resolved.title || item.name,
        partition: resolved.partition,
        newTabId: uid(),
      });
      setTabs(next.tabs);
      setActiveId(next.activeId);
      if (next.existingTabId) {
        if (isDesktop) {
          const el = webRefs.current.get(next.existingTabId);
          if (next.urlChanged) el?.setAttribute('src', url);
          else el?.reload();
        } else if (!next.urlChanged) {
          const tid = next.existingTabId;
          setReloadSeq((prev) => ({ ...prev, [tid]: (prev[tid] || 0) + 1 }));
        }
      }
    } catch (e) {
      if (mountedRef.current) {
        flashHarNotice('err', `打开「${item.name}」失败：${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (mountedRef.current) setOpeningCode((cur) => cur === item.code ? null : cur);
    }
  }, [openingCode, isDesktop, flashHarNotice]);

  // 录制期间每秒刷新一次已捕获的请求计数，方便用户在页面操作时即时确认是否抓到了接口
  const recWcId = harRec?.wcId;
  const isRecording = !!harRec;
  useEffect(() => {
    if (!isRecording) return;
    let cancelled = false;
    const poll = () => {
      void desktop()?.harStatus?.(recWcId).then((s) => {
        if (cancelled || !s) return;
        if (!s.recording) { setHarRec(null); return; }
        setHarRec((prev) => (prev ? { ...prev, count: s.count } : null));
      }).catch(() => {});
    };
    const timer = window.setInterval(poll, 800);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [isRecording, recWcId]);

  const startHarRecording = async () => {
    const bridge = desktop();
    if (!active?.url || !bridge?.harStart) return;
    let wcId: number | undefined;
    try { wcId = webRefs.current.get(active.id)?.getWebContentsId?.(); } catch { wcId = undefined; }
    const res = await bridge.harStart(wcId);
    if (res?.error) {
      flashHarNotice('err', res.error);
      return;
    }
    setHarNotice(null);
    setHarRec({ tabId: active.id, wcId: res?.tabId ?? wcId, count: 0 });
  };

  const stopAndAddHar = async () => {
    const bridge = desktop();
    if (!harRec || harRec.busy || !bridge?.harStop) return;
    const targetWcId = harRec.wcId;
    setHarRec((prev) => (prev ? { ...prev, busy: true } : null));
    try {
      const res = await bridge.harStop(targetWcId);
      setHarRec(null);
      if (res?.error) {
        flashHarNotice('err', res.error);
        return;
      }
      if (res?.empty || !res?.name || res.content === undefined) {
        flashHarNotice('err', '录制期间未捕获到网络请求（XHR/Fetch/Document）');
        return;
      }
      onAddRef?.({
        name: res.name,
        content: res.content,
        size: res.size ?? res.content.length,
        mime: 'application/json',
        kind: 'file',
        ...(res.path ? { localPath: res.path } : {}),
      });
      flashHarNotice('ok', `已将 ${res.entryCount ?? 0} 条请求的 HAR 添加到 Paw 对话`);
    } catch (e) {
      setHarRec(null);
      flashHarNotice('err', e instanceof Error ? e.message : '导出 HAR 失败');
    }
  };

  const cancelHarRecording = () => {
    if (!harRec) return;
    void desktop()?.harCancel?.(harRec.wcId);
    setHarRec(null);
  };

  // 外部打开链接请求：普通链接按 URL 去重，SSO 页面按 connectionCode+target 去重
  // （换票 URL 每次都不同，不能按最终 URL 判断是不是同一个页面）
  const requestId = request?.id;
  useEffect(() => {
    if (!request) return;
    const url = normalizeBrowserUrl(request.url);
    if (!url) return;
    const dedupeKey = request.key || url;
    const existing = tabsRef.current.find((t) => t.dedupeKey === dedupeKey);
    if (existing) {
      // SSO 换票 URL 每次不同：同 key 再打开时用新票刷新旧 Tab，否则 5 分钟后旧票会失效。
      const refresh = existing.url !== url;
      setTabs((prev) => prev.map((t) => t.id === existing.id ? {
        ...t,
        url,
        title: request.title || t.title,
        history: refresh ? [url] : t.history,
        index: refresh ? 0 : t.index,
      } : t));
      if (refresh && isDesktop) webRefs.current.get(existing.id)?.setAttribute('src', url);
      setActiveId(existing.id);
      return;
    }
    const tab: BrowserTab = {
      id: uid(), dedupeKey, url,
      title: request.title || titleFromUrl(url),
      partition: request.partition,
      history: [url], index: 0,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
    // request.id 每次变化才处理；url 变化但 id 不变视为同一请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestId]);

  const newTab = () => {
    const id = uid();
    const tab: BrowserTab = {
      id, dedupeKey: `blank:${id}`, url: '', title: '新标签页',
      // 继承当前标签的 partition：不继承会退回默认 session，SSO 登录态（cookie / localStorage /
      // sessionStorage）读不到，用户在新标签页里粘贴 URL 打开就是未登录。
      partition: active?.partition, history: [''], index: 0,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
  };

  /** 页面里 target=_blank / window.open：在同 partition 下开新标签页，保持登录态 */
  const openPopupTab = useCallback((rawUrl: string, partition?: string) => {
    const url = normalizeBrowserUrl(rawUrl);
    if (!url) return;
    const id = uid();
    const tab: BrowserTab = {
      id, dedupeKey: `popup:${id}:${url}`, url,
      title: titleFromUrl(url), partition, history: [url], index: 0,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
  }, []);

  // 主进程把 guest 的 target=_blank / window.open 推过来（<webview> 已无 new-window 事件可监听）
  useEffect(() => {
    const bridge = desktop();
    if (!bridge?.onBrowserOpenUrl) return;
    return bridge.onBrowserOpenUrl(({ url, tabId }) => {
      // 按 webContents id 找回来源标签，继承它的 partition；
      // 仅在未匹配到来源标签时才回退 active?.partition，避免普通页弹窗误串进 SSO 会话
      const source = tabsRef.current.find((t) => {
        try { return webRefs.current.get(t.id)?.getWebContentsId?.() === tabId; } catch { return false; }
      });
      openPopupTab(url, source ? source.partition : active?.partition);
    });
  }, [openPopupTab, active?.partition]);

  const closeTab = (id: string) => {
    if (harRecRef.current?.tabId === id) {
      void desktop()?.harCancel?.(harRecRef.current.wcId);
      setHarRec(null);
    }
    releaseWebview(id);
    const { next, nextActiveId, shouldClosePanel } = browserTabAfterClose(tabsRef.current, id, activeId);
    setActiveId(nextActiveId);
    setTabs(next);
    // 最后一个网页关掉后浏览器面板就没内容了，交回宿主收起；
    // 不清空会留下一个空态面板占着右侧区域（文件预览面板已按同样方式处理）。
    if (shouldClosePanel) onClosePanel?.();
  };

  const submitAddress = (e: FormEvent) => {
    e.preventDefault();
    const url = normalizeBrowserUrl(address);
    if (!url) { setAddress(active?.url ?? ''); return; }
    if (active) navigate(active.id, url);
    else {
      const id = uid();
      const tab: BrowserTab = { id, dedupeKey: url, url, title: titleFromUrl(url), history: [url], index: 0 };
      setTabs((prev) => [...prev, tab]);
      setActiveId(tab.id);
    }
    (e.currentTarget.querySelector('input') as HTMLInputElement | null)?.blur();
  };

  const go = (delta: number) => {
    if (!active) return;
    const index = active.index + delta;
    if (index < 0 || index >= active.history.length) return;
    if (isDesktop) {
      const el = webRefs.current.get(active.id);
      if (delta < 0) el?.goBack(); else el?.goForward();
      return;
    }
    setTabs((prev) => prev.map((t) => t.id === active.id
      ? { ...t, url: t.history[index], title: titleFromUrl(t.history[index]), index } : t));
  };

  const openExternal = () => {
    if (!active?.url) return;
    const bridge = desktop();
    if (bridge?.openExternal) bridge.openExternal(active.url);
    else window.open(active.url, '_blank', 'noopener,noreferrer');
  };

  const shortcutTooltip = (item: BrowserConnectionShortcut) => [
    `${item.name} (${item.code})`,
    item.baseUrl,
    item.description,
    `SSO：${item.ssoLabel}${item.credentialCode ? ` · 凭证：${item.credentialCode}` : item.hasCredential ? ' · 已配密钥' : ''}`,
    '点击一键 SSO 登录直达',
  ].filter(Boolean).join('\n');

  const isShortcutActive = (item: BrowserConnectionShortcut) =>
    !!active && (active.dedupeKey === item.dedupeKey || active.partition === `persist:conn-${item.code}`);

  const isBookmarkActive = (item: BrowserBookmark) => {
    const cur = normalizeBookmarkUrl(active?.url);
    return !!cur && cur === normalizeBookmarkUrl(item.url);
  };

  const renderHomeShortcuts = () => (
    <>
      {bookmarks.length > 0 && (
        <div className="bp-home-shortcuts">
          <div className="bp-shortcut-head">
            <Star size={12} />
            <span>我的书签</span>
          </div>
          <div className="bp-shortcut-grid">
            {bookmarks.map((item) => (
              <div key={item.id} className="bp-shortcut-card bp-bm-card" role="button" tabIndex={0}
                title={`${item.title}\n${item.url}`}
                onClick={() => handleOpenBookmark(item)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleOpenBookmark(item); } }}>
                <div className="bp-shortcut-top">
                  <span className="bp-shortcut-icon bm"><Star size={13} fill="currentColor" /></span>
                  <span className="bp-shortcut-name">{item.title}</span>
                  <button type="button" className="bp-bm-card-del" title="移除书签" aria-label={`移除书签 ${item.title}`}
                    onClick={(e) => { e.stopPropagation(); handleRemoveBookmark(item.id); }}>
                    <X size={11} />
                  </button>
                </div>
                <div className="bp-shortcut-meta">
                  <span className="bp-shortcut-host">{bookmarkHost(item.url)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {shortcuts.length > 0 ? (
        <div className="bp-home-shortcuts">
          <div className="bp-shortcut-head">
            <Bookmark size={12} />
            <span>系统连接 · 一键 SSO 直达</span>
            {onManageConnections && (
              <button type="button" className="bp-shortcut-manage" onClick={onManageConnections}>管理连接</button>
            )}
          </div>
          <div className="bp-shortcut-grid">
            {shortcuts.map((item) => {
              const busy = openingCode === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  className={'bp-shortcut-card' + (busy ? ' busy' : '')}
                  title={shortcutTooltip(item)}
                  disabled={busy}
                  onClick={() => void openConnectionShortcut(item)}
                >
                  <div className="bp-shortcut-top">
                    <span className="bp-shortcut-icon">
                      {busy ? <Loader2 size={13} className="spin" /> : item.hasCredential ? <KeyRound size={13} /> : <ShieldCheck size={13} />}
                    </span>
                    <span className="bp-shortcut-name">{item.name}</span>
                    <span className="bp-bm-sso">SSO</span>
                  </div>
                  <div className="bp-shortcut-meta">
                    <span className="bp-shortcut-host">{item.host}</span>
                    {item.credentialCode && <span className="bp-shortcut-cred">{item.credentialCode}</span>}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      ) : onManageConnections ? (
        <button type="button" className="bp-home-manage" onClick={onManageConnections}>
          <Link2 size={12} /> 配置带 SSO 的系统连接，即可在此一键直达
        </button>
      ) : null}
    </>
  );

  return (
    <aside className={'browser-panel' + (full ? ' full' : '')} style={full ? undefined : { width, flexBasis: width }}>
      <div className="bp-tabs">
        {tabs.map((t) => (
          <div key={t.id} className={'bp-tab' + (t.id === activeId ? ' active' : '')}
            role="tab" aria-selected={t.id === activeId} title={t.url || '新标签页'}
            onClick={() => setActiveId(t.id)}>
            <Globe size={12} />
            <span className="bp-tab-name">{t.title}</span>
            <button className="bp-tab-close" title="关闭标签" aria-label="关闭标签"
              onClick={(e) => { e.stopPropagation(); closeTab(t.id); }}><X size={11} /></button>
          </div>
        ))}
        <button className="bp-tab-add" title="新标签页" aria-label="新标签页" onClick={newTab}><Plus size={14} /></button>
        <div className="bp-panel-actions">
          {onToggleFull && (
            <button className="bp-panel-close" title={full ? '退出全屏' : '全屏显示'} aria-label={full ? '退出全屏' : '全屏显示'} onClick={onToggleFull}>
              {full ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}
          <button className="bp-panel-close" title="隐藏内置浏览器（保留已开标签页）" aria-label="隐藏内置浏览器" onClick={onClose}><X size={14} /></button>
        </div>
      </div>
      <form className="bp-toolbar" onSubmit={submitAddress}>
        <button type="button" className="bp-nav" title="后退" aria-label="后退"
          disabled={!active || active.index <= 0} onClick={() => go(-1)}><ArrowLeft size={14} /></button>
        <button type="button" className="bp-nav" title="前进" aria-label="前进"
          disabled={!active || active.index >= active.history.length - 1} onClick={() => go(1)}><ArrowRight size={14} /></button>
        <button type="button" className="bp-nav" title="刷新" aria-label="刷新"
          disabled={!active?.url} onClick={() => {
            if (!active) return;
            if (isDesktop) webRefs.current.get(active.id)?.reload();
            else setReloadSeq((prev) => ({ ...prev, [active.id]: (prev[active.id] || 0) + 1 }));
          }}><RotateCw size={13} /></button>
        <div className="bp-address-wrap" ref={bmPopoverRef}>
          <input className="bp-address" value={address} onChange={(e) => setAddress(e.target.value)}
            placeholder="输入网址，或点击回答里的链接" aria-label="地址栏" spellCheck={false} />
          {active?.url && (
            <button
              type="button"
              className={'bp-star-btn' + (activeBookmark ? ' saved' : '')}
              title={activeBookmark ? '已收藏书签（点击编辑或移除）' : '将此页加入书签'}
              aria-label={activeBookmark ? '编辑或移除书签' : '将此页加入书签'}
              aria-pressed={!!activeBookmark}
              onClick={handleToggleBookmarkStar}
            >
              <Star size={13} fill={activeBookmark ? 'currentColor' : 'none'} />
            </button>
          )}
          {bmEditor && (
            <div className="bp-bm-popover" role="dialog" aria-label={bmEditor.justAdded ? '已添加书签' : '编辑书签'}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); handleSaveBookmarkEdit(); }
              }}>
              <div className="bp-bm-pop-head">
                <Star size={13} className="bp-bm-pop-star" fill="currentColor" />
                <span>{bmEditor.justAdded ? '已添加书签' : '编辑书签'}</span>
                <button type="button" className="bp-bm-pop-close" title="关闭" aria-label="关闭" onClick={() => setBmEditor(null)}>
                  <X size={12} />
                </button>
              </div>
              <label className="bp-bm-field">
                <span>名称</span>
                <input ref={bmTitleInputRef} value={bmEditor.title}
                  onChange={(e) => setBmEditor((cur) => (cur ? { ...cur, title: e.target.value } : null))}
                  placeholder="书签名称" />
              </label>
              <label className="bp-bm-field">
                <span>网址</span>
                <input value={bmEditor.url}
                  onChange={(e) => setBmEditor((cur) => (cur ? { ...cur, url: e.target.value } : null))}
                  placeholder="https://..." spellCheck={false} />
              </label>
              <div className="bp-bm-pop-actions">
                <button type="button" className="bp-bm-pop-del" onClick={() => handleRemoveBookmark(bmEditor.id)}>
                  <Trash2 size={12} />
                  <span>移除</span>
                </button>
                <button type="button" className="bp-bm-pop-save" onClick={handleSaveBookmarkEdit}>完成</button>
              </div>
            </div>
          )}
        </div>
        {canRecordHar && (
          harRec ? (
            <div className="bp-har-group">
              <button type="button" className="bp-har-btn recording" disabled={harRec.busy}
                title="停止录制并将 HAR 添加到 Paw 对话"
                onClick={() => void stopAndAddHar()}>
                <Square size={10} fill="currentColor" />
                <span>{harRec.busy ? '导出中…' : `停止并添加 (${harRec.count})`}</span>
              </button>
              <button type="button" className="bp-nav" title="取消录制" aria-label="取消录制"
                disabled={harRec.busy} onClick={cancelHarRecording}><X size={13} /></button>
            </div>
          ) : (
            <button type="button" className="bp-har-btn" disabled={!active?.url}
              title="录制当前页面网络请求（HAR），完成后一键添加到 Paw 对话"
              onClick={() => void startHarRecording()}>
              <Circle size={10} className="bp-har-dot" fill="currentColor" />
              <span>录制 HAR</span>
            </button>
          )
        )}
        {canIntercept && (
          <button type="button"
            className={'bp-har-btn' + (interceptOpen ? ' active' : '') + (interceptState.paused.length > 0 ? ' paused' : '')}
            disabled={!active?.url}
            title="抓包改包：重放改参、Mock 接口返回、手动断点拦截"
            onClick={() => { setInterceptOpen((v) => !v); setConsoleOpen(false); }}>
            <SlidersHorizontal size={12} />
            <span>改包</span>
            {interceptState.paused.length > 0 ? (
              <span className="bp-ic-pill warn">{interceptState.paused.length}</span>
            ) : interceptState.enabled ? (
              <span className="bp-ic-live-dot" />
            ) : interceptState.rules.some((r) => r.enabled) ? (
              <span className="bp-ic-pill ok">{interceptState.rules.filter((r) => r.enabled).length}</span>
            ) : null}
          </button>
        )}
        {canConsole && (
          <button type="button"
            className={'bp-har-btn' + (consoleOpen ? ' active' : '')}
            disabled={!active?.url}
            title="查看页面控制台日志与未捕获异常"
            onClick={() => { setConsoleOpen((v) => !v); setInterceptOpen(false); }}>
            <Terminal size={12} />
            <span>控制台</span>
          </button>
        )}
        {canZoom && (
          <div className="bp-zoom-group" role="group" aria-label="网页缩放">
            <button type="button" className="bp-zoom-btn" disabled={!active?.url || activeZoomPct <= 50}
              title="缩小网页内容（在网页内按 ⌘- / Ctrl-）" aria-label="缩小网页内容"
              onClick={() => adjustZoom('out')}><ZoomOut size={12} /></button>
            <button type="button" className={'bp-zoom-val' + (activeZoomPct !== 100 ? ' changed' : '')}
              disabled={!active?.url}
              title="点击重置网页缩放为 100%（在网页内按 ⌘0 / Ctrl+0）"
              onClick={() => adjustZoom('reset')}>{activeZoomPct}%</button>
            <button type="button" className="bp-zoom-btn" disabled={!active?.url || activeZoomPct >= 300}
              title="放大网页内容（在网页内按 ⌘+ / Ctrl+）" aria-label="放大网页内容"
              onClick={() => adjustZoom('in')}><ZoomIn size={12} /></button>
            {activeZoomPct !== 100 && (
              <button
                type="button"
                className="bp-zoom-reset"
                disabled={!active?.url}
                title="一键还原网页缩放为 100%"
                aria-label="一键还原网页缩放为 100%"
                onClick={() => adjustZoom('reset')}
              >
                <RotateCcw size={11} />
                <span>100%</span>
              </button>
            )}
          </div>
        )}
        <div className="bp-device-wrap" ref={deviceMenuRef}>
          <button
            type="button"
            className={'bp-nav bp-device-trigger' + (activePreset ? ' active' : '')}
            title={activePreset && targetViewport
              ? `设备模拟：${activePreset.name}（${targetViewport.width}×${targetViewport.height}）`
              : '切换设备视口（手机 / 平板 / PC）'}
            aria-label="切换设备视口"
            aria-haspopup="menu"
            aria-expanded={deviceMenuOpen}
            onClick={() => setDeviceMenuOpen((v) => !v)}
          >
            {activePreset?.category === 'tablet'
              ? <Tablet size={14} />
              : activePreset?.category === 'desktop'
                ? <Monitor size={14} />
                : <Smartphone size={14} />}
          </button>
          {deviceMenuOpen && (
            <div className="bp-device-menu" role="menu" aria-label="设备视口预设">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!activePreset}
                className={'bp-device-item bp-device-reset' + (!activePreset ? ' selected' : '')}
                onClick={() => {
                  setDeviceId(RESPONSIVE_DEVICE_ID);
                  setDeviceOrientation('portrait');
                  setDeviceMenuOpen(false);
                }}
              >
                <span className="bp-device-item-main">
                  <Monitor size={13} className="bp-device-item-ico" />
                  <span className="bp-device-item-name">自适应窗口（默认）</span>
                </span>
                <span className="bp-device-item-meta">
                  {!activePreset && <Check size={13} className="bp-device-check" />}
                </span>
              </button>
              <div className="bp-device-list">
                {deviceGroups.map((group) => (
                  <div key={group.category} className="bp-device-group" role="group" aria-label={group.label}>
                    <div className="bp-device-group-title">{group.label}</div>
                    {group.items.map((preset) => {
                      const selected = activePreset?.id === preset.id;
                      const dims = selected ? getDeviceDimensions(preset, deviceOrientation) : { width: preset.width, height: preset.height };
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          className={'bp-device-item' + (selected ? ' selected' : '')}
                          onClick={() => {
                            setDeviceId(preset.id);
                            setDeviceOrientation('portrait');
                            setDeviceMenuOpen(false);
                          }}
                        >
                          <span className="bp-device-item-main">
                            {preset.category === 'tablet'
                              ? <Tablet size={12} className="bp-device-item-ico" />
                              : preset.category === 'desktop'
                                ? <Monitor size={12} className="bp-device-item-ico" />
                                : <Smartphone size={12} className="bp-device-item-ico" />}
                            <span className="bp-device-item-name">{preset.name}</span>
                            {preset.note && <span className="bp-device-item-note">{preset.note}</span>}
                          </span>
                          <span className="bp-device-item-meta">
                            <span className="bp-device-item-dim">{dims.width}×{dims.height}</span>
                            {selected && <Check size={12} className="bp-device-check" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <button type="button" className="bp-nav" title="在系统浏览器打开" aria-label="在系统浏览器打开"
          disabled={!active?.url} onClick={openExternal}><ExternalLink size={13} /></button>
      </form>
      {(bookmarks.length > 0 || shortcuts.length > 0) && (
        <div className="bp-bookmarks" role="toolbar" aria-label="浏览器书签与系统连接收藏夹">
          <Bookmark size={12} className="bp-bm-lead" aria-hidden="true" />
          <div className="bp-bm-list">
            {bookmarks.map((item) => (
              <div key={item.id} className={'bp-bm-chip' + (isBookmarkActive(item) ? ' active' : '')}>
                <button
                  type="button"
                  className="bp-bm-item bp-bm-page"
                  title={`${item.title}\n${item.url}`}
                  onClick={() => handleOpenBookmark(item)}
                >
                  <Star size={11} className="bp-bm-star" fill="currentColor" />
                  <span className="bp-bm-name">{item.title}</span>
                </button>
                <button
                  type="button"
                  className="bp-bm-del"
                  title="移除书签"
                  aria-label={`移除书签 ${item.title}`}
                  onClick={() => handleRemoveBookmark(item.id)}
                >
                  <X size={10} />
                </button>
              </div>
            ))}
            {bookmarks.length > 0 && shortcuts.length > 0 && <span className="bp-bm-sep" aria-hidden="true" />}
            {shortcuts.map((item) => {
              const busy = openingCode === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  className={'bp-bm-item' + (isShortcutActive(item) ? ' active' : '') + (busy ? ' busy' : '')}
                  title={shortcutTooltip(item)}
                  disabled={busy}
                  onClick={() => void openConnectionShortcut(item)}
                >
                  {busy
                    ? <Loader2 size={11} className="spin bp-bm-key" />
                    : item.hasCredential
                      ? <KeyRound size={11} className="bp-bm-key" />
                      : <ShieldCheck size={11} className="bp-bm-key" />}
                  <span className="bp-bm-name">{item.name}</span>
                  <span className="bp-bm-sso">SSO</span>
                </button>
              );
            })}
          </div>
          {onManageConnections && (
            <button type="button" className="bp-bm-manage" title="管理系统连接" aria-label="管理系统连接" onClick={onManageConnections}>
              <Link2 size={12} />
            </button>
          )}
        </div>
      )}
      {harNotice && (
        <div className={'bp-har-notice ' + harNotice.kind} role="status">{harNotice.text}</div>
      )}
      {activePreset && targetViewport && (
        <div className="bp-device-bar" role="status" aria-label="当前设备视口">
          <span className="bp-device-bar-name">
            {activePreset.category === 'tablet'
              ? <Tablet size={12} />
              : activePreset.category === 'desktop'
                ? <Monitor size={12} />
                : <Smartphone size={12} />}
            <span>{activePreset.name}</span>
          </span>
          <span className="bp-device-bar-dim">{targetViewport.width} × {targetViewport.height}</span>
          {viewportScalePct < 100 && (
            <span className="bp-device-bar-scale" title="视口大于当前面板，已自动等比缩放显示">
              缩放 {viewportScalePct}%
            </span>
          )}
          {activePreset.rotatable && (
            <button
              type="button"
              className="bp-device-bar-btn"
              title={deviceOrientation === 'portrait' ? '切换为横屏' : '切换为竖屏'}
              onClick={() => setDeviceOrientation((o) => (o === 'portrait' ? 'landscape' : 'portrait'))}
            >
              <RotateCw size={11} />
              <span>{deviceOrientation === 'portrait' ? '横屏' : '竖屏'}</span>
            </button>
          )}
          <button
            type="button"
            className="bp-device-bar-btn reset"
            title="恢复自适应窗口"
            onClick={() => {
              setDeviceId(RESPONSIVE_DEVICE_ID);
              setDeviceOrientation('portrait');
            }}
          >
            <X size={11} />
            <span>恢复自适应</span>
          </button>
        </div>
      )}
      <div className={'bp-body' + (activePreset ? ' device-mode' : '')} ref={bpBodyRef}>
        {tabs.length === 0 && (
          <div className="bp-home">
            <Globe size={34} strokeWidth={1.2} />
            <p>内置浏览器</p>
            <small>点击回答里的链接，或在这里输入网址。浏览器模式下部分站点会拒绝内嵌，可用右上角在系统浏览器打开。</small>
            {renderHomeShortcuts()}
          </div>
        )}
        {/* 所有 Tab 常驻 DOM：只隐藏非当前页，切换不卸载，页面状态/登录态/滚动位置都保留 */}
        {tabs.map((t) => {
          const useFrame = !!activePreset && !!targetViewport && !!t.url;
          const frameStyle = useFrame && targetViewport ? {
            width: Math.round(targetViewport.width * viewportScale),
            height: Math.round(targetViewport.height * viewportScale),
          } : undefined;
          const innerStyle = useFrame && targetViewport ? {
            width: targetViewport.width,
            height: targetViewport.height,
            ...(viewportScale < 1 ? { transform: `scale(${viewportScale})`, transformOrigin: 'top left' } : {}),
          } : undefined;
          return (
            <div
              key={t.id}
              className={'bp-view-pane' + (useFrame ? ' device-mode' : '')}
              style={{ display: t.id === activeId ? 'flex' : 'none' }}
            >
              {!t.url ? (
                <div className="bp-home">
                  <Globe size={30} strokeWidth={1.2} />
                  <p>新标签页</p>
                  {renderHomeShortcuts()}
                </div>
              ) : (
                <div className={useFrame ? 'bp-device-frame' : 'bp-device-passthrough'} style={frameStyle}>
                  <div className={useFrame ? 'bp-device-inner' : 'bp-device-passthrough'} style={innerStyle}>
                    {isDesktop ? (
                      <WebviewPane id={t.id} bind={bindWebview} partition={t.partition} />
                    ) : (
                      <iframe key={`${t.id}:${reloadSeq[t.id] || 0}`} className="bp-view" src={t.url} title={t.title} />
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {canIntercept && interceptOpen && active?.url && desktop() && (
        <BrowserInterceptDrawer
          api={desktop()!}
          wcId={activeWcId}
          state={interceptState}
          onStateChange={setInterceptState}
          onClose={() => setInterceptOpen(false)}
          onAddRef={onAddRef}
        />
      )}
      {canConsole && consoleOpen && active?.url && desktop() && (
        <BrowserConsoleDrawer
          api={desktop()!}
          wcId={activeWcId}
          onClose={() => setConsoleOpen(false)}
          onAddRef={onAddRef}
        />
      )}
    </aside>
  );
}

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive, ArchiveRestore, ArrowRightLeft, BarChart3, Box, Brain, Briefcase, Check, CheckCheck, CheckSquare, ChevronDown, Clock, Compass,
  Database, Download, Eye, FileDown, FileText, Folder, FolderOpen, GitBranch, Globe, GripVertical, Import, Inbox, LayoutGrid, Link2, ListTodo, MessageSquare,
  MessageSquarePlus, MoreHorizontal, PanelLeftClose, PanelLeftOpen, PawPrint, Pin, PinOff, Plug,
  Search, Shield, Sparkles, SquarePen, Trash2, X,
} from 'lucide-react';
import type { Session, SessionPermission, SessionSearchResult } from '@paw/shared';
import { getWorkspace, searchSessionsApi, setWorkspace, WORKSPACE_CHANGED, type PluginPageInfo, type SearchProvider, type WorkspaceInfo } from '../api/client';
import ProviderMenu from './ProviderMenu';
import AccountStatus from './AccountStatus';
import WorkspacePicker from './WorkspacePicker';
import Tips from './Tips';
import type { ToolsTab } from './ToolsPage';
import { useColumnResize, storedWidth } from '../hooks/useColumnResize';
import { groupTasksByWorkspace, partitionPinnedTasks, summarizeTaskCounts, type SessionTaskStatus } from '../lib/task-board';
import { buildInboxItems, type InboxItemKind } from '../lib/inbox';
import { canReveal, revealItemLabel, revealPath } from '../lib/desktop';
import { computeFloatingMenuPosition, type FloatingAnchor } from '../lib/floating-menu';

/** 侧栏宽度：Agent 默认 304px；IDE 模式固定 360px 起步，可拖到 440px */
const SIDE_DEFAULT_WIDTH = 304;
const SIDE_MIN_WIDTH = 220;
const SIDE_MAX_WIDTH = 560;
export const SIDE_IDE_WIDTH = 360;
const SIDE_IDE_MAX_WIDTH = 440;
const NAV_ORDER_KEY = 'paw-sidebar-nav-order';
const NAV_OPEN_KEY = 'paw-sidebar-nav-open';
const SIDE_VIEW_KEY = 'paw-sidebar-view';

const TASK_STATUS_LABEL: Record<SessionTaskStatus, string> = {
  waiting: '等待输入',
  running: '运行中',
  error: '出错',
  done: '已完成',
};

const INBOX_KIND_LABEL: Record<InboxItemKind, string> = {
  approval: '待审批',
  ask: '待回复',
  error: '执行出错',
  task: '定时任务',
  done: '已完成',
};

function formatRelTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  const day = Math.floor(hr / 24);
  return `${day}天前`;
}

function loadSavedNavOrder(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(NAV_ORDER_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function renderPluginIcon(icon?: string): ReactNode {
  switch ((icon || '').toLowerCase()) {
    case 'briefcase': return <Briefcase size={14} />;
    case 'layout': case 'layout-grid': case 'grid': return <LayoutGrid size={14} />;
    case 'globe': return <Globe size={14} />;
    case 'sparkles': return <Sparkles size={14} />;
    case 'compass': return <Compass size={14} />;
    case 'file': case 'file-text': return <FileText size={14} />;
    case 'bar-chart': case 'chart': return <BarChart3 size={14} />;
    case 'folder': return <Folder size={14} />;
    case 'plug': return <Plug size={14} />;
    case 'box': case '': return <Box size={14} />;
    default: return <span className="side-emoji-icon">{icon}</span>;
  }
}

/** 后台会话运行结束后的未读结果状态（侧栏徽标与浮层提示共用） */
export type SessionFinishStatus = 'done' | 'ask' | 'error';

const FINISH_STATUS_TIP: Record<SessionFinishStatus, string> = {
  done: '运行已完成，点击查看',
  ask: '等待你的回复，点击查看',
  error: '运行出错，点击查看',
};

/** 左侧栏：品牌 + 新会话 + 可定制菜单 + 任务/收件箱双视图 + 搜索引擎切换 */
function Sidebar({
  sessions, activeId, provider, hasKey, hasKimiKey, hasYuanbaoKey, hasZhipuKey, hasAliyunKey, providerMenu,
  onNew, onSelect, onDelete, onStopSession, onArchiveSession, onPinSession, onMarkSessionRead, onMarkAllInboxRead, onHandoffSession, onExportSession, onExportSessionPdf, onImportSessions, onSetPermissionMode, onRegenerateTitle, onMoveSession,
  onNewWorktreeSession,
  onProviderToggle, onProviderClose, onProviderSwitch, onSaveSearchKey, gatewaySupportsSearch, gatewayBaseUrl, onLogout, onTasks, onMemory, onDatabase, onRemoveWorkspace, onNewInWorkspace, page, onPage,
  collapsed, onToggleCollapse, ideMode, runningIds, waitingPermIds, unreadFinished, toolsTab,
  pluginPages = [], activePluginPageKey = null, onOpenPluginPage,
}: {
  sessions: Session[];
  activeId: string;
  runningIds: Set<string>;
  /** 正在运行且挂着未决权限审批卡的会话 id 集合 */
  waitingPermIds?: Set<string>;
  unreadFinished?: Map<string, SessionFinishStatus>;
  provider: SearchProvider;
  hasKey: boolean;
  hasKimiKey: boolean;
  hasYuanbaoKey: boolean;
  hasZhipuKey: boolean;
  hasAliyunKey: boolean;
  providerMenu: boolean;
  onNew: () => void;
  onNewInWorkspace: (root: string) => void;
  /** 在该工作区新建并行会话（worktree 隔离，独立检出+分支） */
  onNewWorktreeSession?: (root: string) => void;
  onSelect: (id: string, messageId?: string) => void;
  onDelete: (id: string) => void;
  /** 停止正在运行的前台或后台派生会话 */
  onStopSession?: (id: string) => void;
  onArchiveSession?: (id: string, archived: boolean) => void;
  onPinSession?: (id: string, pinned: boolean) => void;
  onMarkSessionRead?: (id: string) => void;
  onMarkAllInboxRead?: (ids: string[]) => void;
  onHandoffSession?: (id: string) => void;
  onExportSession?: (id: string) => void;
  onExportSessionPdf?: (ids: string[]) => void;
  onImportSessions?: (file: File) => void;
  onSetPermissionMode?: (id: string, mode: SessionPermission['mode']) => void;
  onRegenerateTitle?: (id: string) => void;
  /** 侧栏会话拖拽：拖到工作区分组头=移入该工作区；拖到「最近任务」=移出工作区降级为普通会话 */
  onMoveSession?: (id: string, workspace: string | null) => void;
  onRemoveWorkspace: (root: string) => void;
  onProviderToggle: () => void;
  onProviderClose: () => void;
  onProviderSwitch: (p: SearchProvider) => void;
  onSaveSearchKey: (keyType: 'deepseekKey' | 'kimiKey' | 'yuanbaoKey' | 'zhipuKey' | 'aliyunKey', key: string) => Promise<void>;
  /** 网关是否含 tencent 渠道（决定「Paw 搜索」是否显示） */
  gatewaySupportsSearch: boolean;
  gatewayBaseUrl?: string;
  onLogout: () => void;
  onTasks: () => void;
  onMemory: () => void;
  onDatabase: () => void;
  page: 'chat' | 'tools' | 'tasks' | 'memory' | 'database' | 'plugin';
  toolsTab: ToolsTab;
  onPage: (p: 'chat' | 'tools', tab?: ToolsTab) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  ideMode: boolean;
  pluginPages?: PluginPageInfo[];
  activePluginPageKey?: string | null;
  onOpenPluginPage?: (key: string) => void;
}) {
  const [navOrder, setNavOrder] = useState<string[]>(() => loadSavedNavOrder());
  const [navOpen, setNavOpen] = useState<boolean>(() => {
    try { return localStorage.getItem(NAV_OPEN_KEY) === '1'; } catch { return false; }
  });
  const toggleNavOpen = () => {
    setNavOpen((prev) => {
      const next = !prev;
      try { localStorage.setItem(NAV_OPEN_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  };
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  // 会话拖拽（与上面导航排序拖拽互不干扰）：sessionDragId=被拖的会话；
  // sessionDragOver 是悬停中的落点 key（工作区路径或 'recent'），只在变化时 setState，避免 dragover 高频重渲染
  const [sessionDragId, setSessionDragId] = useState<string | null>(null);
  const [sessionDragOver, setSessionDragOver] = useState<string | null>(null);
  // 任务视图默认展开工作区，这里只记录用户手动收起的分组 key
  const [wsCollapsed, setWsCollapsed] = useState<Record<string, boolean>>({});
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const toggleSelectSession = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleSelectGroup = (ids: string[]) => {
    if (!ids.length) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = ids.every((id) => next.has(id));
      for (const id of ids) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };
  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
  };
  const [sideView, setSideView] = useState<'tasks' | 'inbox'>(() => (
    localStorage.getItem(SIDE_VIEW_KEY) === 'inbox' ? 'inbox' : 'tasks'
  ));
  const [taskFilter, setTaskFilter] = useState<SessionTaskStatus | 'all'>('all');
  const changeSideView = (v: 'tasks' | 'inbox') => {
    setSideView(v);
    try { localStorage.setItem(SIDE_VIEW_KEY, v); } catch { /* ignore */ }
  };
  const [wsInfo, setWsInfo] = useState<WorkspaceInfo | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SessionSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<{ key: string; anchor: FloatingAnchor; left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const closeMenu = () => setMenu(null);
  const openMenu = (key: string) => (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (menu?.key === key) { setMenu(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const anchor: FloatingAnchor = { top: r.top, bottom: r.bottom, right: r.right };
    const estH = key.startsWith('session:') ? 380 : 56;
    const pos = computeFloatingMenuPosition(
      anchor,
      { width: 180, height: estH },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setMenu({ key, anchor, ...pos });
  };
  // 按真实渲染高度在绘制前精确校准菜单位置，避免菜单项增减后仍被窗口底部裁切
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const next = computeFloatingMenuPosition(
      menu.anchor,
      { width: rect.width || 180, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    if (Math.abs(next.left - menu.left) > 0.5 || Math.abs(next.top - menu.top) > 0.5) {
      setMenu((prev) => (prev && prev.key === menu.key ? { ...prev, ...next } : prev));
    }
  }, [menu?.key]);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: globalThis.MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menu]);
  const menuItem = (label: string, icon: ReactNode, onClick: () => void, danger = false, selected = false) => (
    <button
      className={'row-menu-item' + (danger ? ' danger' : '') + (selected ? ' selected' : '')}
      onClick={(e) => { e.stopPropagation(); closeMenu(); onClick(); }}
    >
      {icon}<span>{label}</span>
      {selected && <Check size={13} className="row-menu-check" />}
    </button>
  );
  const renderMenu = (key: string, children: ReactNode) => {
    if (menu?.key !== key) return null;
    return createPortal(
      <div ref={menuRef} className="row-menu" style={{ left: menu.left, top: menu.top }}>{children}</div>,
      document.body,
    );
  };
  const [peekOpen, setPeekOpen] = useState(false);
  useEffect(() => { if (!collapsed) setPeekOpen(false); }, [collapsed]);
  const [agentWidth, setAgentWidth] = useState(() => storedWidth('paw-side-width', SIDE_DEFAULT_WIDTH, SIDE_MIN_WIDTH, SIDE_MAX_WIDTH));
  const [ideWidth, setIdeWidth] = useState(() => storedWidth('paw-side-width-ide', SIDE_IDE_WIDTH, SIDE_IDE_WIDTH, SIDE_MAX_WIDTH));
  const sideWidth = ideMode ? ideWidth : agentWidth;
  const setSideWidth = ideMode ? setIdeWidth : setAgentWidth;
  const sideMax = ideMode ? SIDE_IDE_MAX_WIDTH : SIDE_MAX_WIDTH;
  const effWidth = Math.min(sideWidth, sideMax);
  const resize = useColumnResize(effWidth, setSideWidth, {
    min: ideMode ? SIDE_IDE_WIDTH : SIDE_MIN_WIDTH,
    max: sideMax,
    storeKey: ideMode ? 'paw-side-width-ide' : 'paw-side-width',
    defaultWidth: ideMode ? SIDE_IDE_WIDTH : SIDE_DEFAULT_WIDTH,
  });
  const wsLoadSeqRef = useRef(0);
  const lastAutoOpenedRootRef = useRef<string | null>(null);
  useEffect(() => {
    const load = () => {
      const seq = ++wsLoadSeqRef.current;
      void getWorkspace().then((info) => {
        if (seq === wsLoadSeqRef.current) setWsInfo(info);
      });
    };
    load();
    window.addEventListener(WORKSPACE_CHANGED, load);
    return () => window.removeEventListener(WORKSPACE_CHANGED, load);
  }, []);
  useEffect(() => {
    const root = wsInfo?.root ?? null;
    if (!root || root === lastAutoOpenedRootRef.current) return;
    lastAutoOpenedRootRef.current = root;
    setWsCollapsed((p) => (p[root] ? { ...p, [root]: false } : p));
  }, [wsInfo?.root]);

  const trimmedQuery = searchQuery.trim();
  useEffect(() => {
    if (!trimmedQuery) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      searchSessionsApi(trimmedQuery, { limit: 50, signal: ctrl.signal })
        .then((res) => { if (!ctrl.signal.aborted) { setSearchHits(res); setSearching(false); } })
        .catch(() => { if (!ctrl.signal.aborted) { setSearchHits([]); setSearching(false); } });
    }, 200);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [trimmedQuery]);

  const navItems = useMemo(() => {
    const all: Array<{
      key: string;
      label: string;
      icon: ReactNode;
      order: number;
      active: boolean;
      onClick: () => void;
    }> = [
      {
        key: 'builtin:tools',
        label: 'MCP · SKILL · 插件',
        icon: <Plug size={14} />,
        order: 10,
        active: page === 'tools' && toolsTab !== 'connections',
        onClick: () => onPage(page === 'tools' && toolsTab === 'mcp' ? 'chat' : 'tools', 'mcp'),
      },
      {
        key: 'builtin:connections',
        label: '系统连接',
        icon: <Link2 size={14} />,
        order: 20,
        active: page === 'tools' && toolsTab === 'connections',
        onClick: () => onPage(page === 'tools' && toolsTab === 'connections' ? 'chat' : 'tools', 'connections'),
      },
      {
        key: 'builtin:database',
        label: '数据库',
        icon: <Database size={14} />,
        order: 25,
        active: page === 'database',
        onClick: onDatabase,
      },
      {
        key: 'builtin:tasks',
        label: '定时任务',
        icon: <Clock size={14} />,
        order: 30,
        active: page === 'tasks',
        onClick: onTasks,
      },
      {
        key: 'builtin:memory',
        label: '记忆 · 日志',
        icon: <Brain size={14} />,
        order: 40,
        active: page === 'memory',
        onClick: onMemory,
      },
      ...pluginPages.map((p) => ({
        key: p.key,
        label: p.label,
        icon: renderPluginIcon(p.icon),
        order: p.order,
        active: page === 'plugin' && activePluginPageKey === p.key,
        onClick: () => onOpenPluginPage?.(p.key),
      })),
    ];

    if (!navOrder.length) {
      return [...all].sort((a, b) => a.order - b.order);
    }
    const byKey = new Map(all.map((item) => [item.key, item]));
    const placed: typeof all = [];
    const used = new Set<string>();
    for (const k of navOrder) {
      const item = byKey.get(k);
      if (item) { placed.push(item); used.add(k); }
    }
    const fresh = all.filter((item) => !used.has(item.key)).sort((a, b) => a.order - b.order);
    const merged = [...placed];
    for (const item of fresh) {
      const idx = merged.findIndex((existing) => existing.order > item.order);
      if (idx < 0) merged.push(item);
      else merged.splice(idx, 0, item);
    }
    return merged;
  }, [page, toolsTab, onPage, onTasks, onMemory, onDatabase, pluginPages, activePluginPageKey, onOpenPluginPage, navOrder]);

  const handleNavDrop = (targetKey: string) => {
    if (!dragKey || dragKey === targetKey) {
      setDragKey(null);
      setDragOverKey(null);
      return;
    }
    const keys = navItems.map((i) => i.key);
    const from = keys.indexOf(dragKey);
    const to = keys.indexOf(targetKey);
    if (from >= 0 && to >= 0) {
      const next = [...keys];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      setNavOrder(next);
      try { localStorage.setItem(NAV_ORDER_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    }
    setDragKey(null);
    setDragOverKey(null);
  };

  const chatSessions = sessions.filter((s) => s.source !== 'task' && s.source !== 'subagent');
  const activeChatSessions = useMemo(() => chatSessions.filter((s) => !s.archived), [chatSessions]);
  const archivedSessions = useMemo(() => chatSessions.filter((s) => s.archived), [chatSessions]);
  const titleHits = useMemo(() => {
    if (!trimmedQuery) return [];
    const q = trimmedQuery.toLowerCase();
    return chatSessions.filter((s) => s.title.toLowerCase().includes(q));
  }, [chatSessions, trimmedQuery]);
  const renderHighlighted = (text: string) => {
    if (!trimmedQuery) return text;
    const lower = text.toLowerCase();
    const q = trimmedQuery.toLowerCase();
    const idx = lower.indexOf(q);
    if (idx < 0) return text;
    return (
      <>
        {text.slice(0, idx)}
        <mark className="side-search-mark">{text.slice(idx, idx + trimmedQuery.length)}</mark>
        {text.slice(idx + trimmedQuery.length)}
      </>
    );
  };
  const workspaceRoots = useMemo(
    () => [...new Set([...(wsInfo?.workspaces || [])])],
    [wsInfo?.workspaces],
  );
  const taskInput = useMemo(
    () => ({ runningIds, waitingPermIds, unreadFinished }),
    [runningIds, waitingPermIds, unreadFinished],
  );
  const taskCounts = useMemo(
    () => summarizeTaskCounts(activeChatSessions, taskInput),
    [activeChatSessions, taskInput],
  );
  const { pinned: pinnedTasks, unpinned: unpinnedActiveSessions } = useMemo(
    () => (sideView === 'tasks' ? partitionPinnedTasks(activeChatSessions, taskInput, taskFilter) : { pinned: [], unpinned: activeChatSessions }),
    [sideView, activeChatSessions, taskInput, taskFilter],
  );
  const taskGroups = useMemo(
    () => (sideView === 'tasks' ? groupTasksByWorkspace(unpinnedActiveSessions, workspaceRoots, taskInput, taskFilter) : []),
    [sideView, unpinnedActiveSessions, workspaceRoots, taskInput, taskFilter],
  );
  const activeTaskCount = taskCounts.waiting + taskCounts.running;
  const inboxItems = useMemo(
    () => buildInboxItems(sessions, {
      runningIds,
      waitingPermIds,
      unreadFinished,
      viewingSessionId: page === 'chat' ? activeId : undefined,
    }),
    [sessions, runningIds, waitingPermIds, unreadFinished, page, activeId],
  );
  const inboxUrgentCount = useMemo(() => inboxItems.filter((i) => i.urgent).length, [inboxItems]);
  const readableInboxIds = useMemo(
    () => inboxItems.filter((i) => i.canMarkRead).map((i) => i.session.id),
    [inboxItems],
  );
  const toggleTaskGroup = (key: string, workspaceRoot: string | null) => {
    const willOpen = !!wsCollapsed[key];
    setWsCollapsed((p) => ({ ...p, [key]: !willOpen }));
    // 展开真实工作区且尚未设为当前工作区时顺手切换（与旧列表体验一致）
    if (willOpen && workspaceRoot && wsInfo?.root !== workspaceRoot) {
      lastAutoOpenedRootRef.current = workspaceRoot;
      wsLoadSeqRef.current++;
      setWsInfo((prev) => prev
        ? { ...prev, root: workspaceRoot, workspaces: prev.workspaces.includes(workspaceRoot) ? prev.workspaces : [...prev.workspaces, workspaceRoot] }
        : { root: workspaceRoot, workspaces: [workspaceRoot], candidates: [] });
      void setWorkspace(workspaceRoot);
    }
  };
  const wsShort = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] || p;

  // ---- 会话拖拽 ----
  // 性能约束：dragover 每秒触发几十次，handler 里只在 key 变化时 setState；
  // 拖拽期间不重建列表结构（复用现有渲染树），落点高亮靠两个小 state。
  const sessionDragProps = (id: string) => ({
    draggable: !!onMoveSession && !trimmedQuery,
    onDragStart: (e: ReactDragEvent<HTMLDivElement>) => {
      setSessionDragId(id);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    },
    onDragEnd: () => { setSessionDragId(null); setSessionDragOver(null); },
  });
  /** 落点 handlers：target=工作区路径；null=「最近任务」（拖出工作区降级） */
  const wsDropHandlers = (target: string | null) => {
    const key = target ?? 'recent';
    return {
      onDragOver: (e: ReactDragEvent) => {
        if (!sessionDragId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (sessionDragOver !== key) setSessionDragOver(key);
      },
      onDragLeave: (e: ReactDragEvent) => {
        if (sessionDragOver !== key) return;
        // 移入子元素（会话行）也会触发 dragleave：relatedTarget 还在容器内就不清高亮
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setSessionDragOver(null);
      },
      onDrop: (e: ReactDragEvent) => {
        e.preventDefault();
        if (sessionDragId) onMoveSession?.(sessionDragId, target);
        setSessionDragId(null);
        setSessionDragOver(null);
      },
    };
  };
  const renderSession = (s: Session, nested = false) => {
    const busy = runningIds.has(s.id);
    const waitingPerm = !!waitingPermIds?.has(s.id);
    const unread = !busy ? unreadFinished?.get(s.id) : undefined;
    const mode: SessionPermission['mode'] = s.permission?.mode ?? 'default';
    const key = `session:${s.id}`;
    return (
      <div
        key={s.id}
        {...sessionDragProps(s.id)}
        className={'session-item' + (nested ? ' nested' : '') + (s.id === activeId ? ' active' : '') + (unread || waitingPerm ? ' unread' : '') + (sessionDragId === s.id ? ' dragging' : '')}
        onClick={() => onSelect(s.id)}
      >
        {!nested && <MessageSquare size={14} className="session-icon" />}
        <span className="session-title">{s.title}</span>
        {s.pinned && !s.archived && (
          <span className="session-strict-badge session-pinned-badge" title="已置顶会话">
            <Pin size={11} />
          </span>
        )}
        {s.archived && trimmedQuery && (
          <span className="session-archived-tag">已归档</span>
        )}
        {s.worktreeBranch && (
          <span className="session-strict-badge" title={`并行会话：worktree 隔离检出（分支 ${s.worktreeBranch}）`}>
            <GitBranch size={11} />
          </span>
        )}
        {mode !== 'default' && (
          <span className="session-strict-badge" title={mode === 'plan' ? '只读计划模式：禁止修改操作' : '严格确认模式：工具调用逐次确认'}>
            {mode === 'plan' ? <Eye size={11} /> : <Shield size={11} />}
          </span>
        )}
        {waitingPerm ? (
          <span className="session-done-dot ask" title="等待权限审批，点击查看" aria-label="等待权限审批" />
        ) : busy ? (
          <span className="session-spin" title="正在生成" aria-label="正在生成" />
        ) : (
          <>
            {unread && (
              <span
                className={`session-done-dot ${unread}`}
                title={FINISH_STATUS_TIP[unread]}
                aria-label={FINISH_STATUS_TIP[unread]}
              />
            )}
            <span className="session-actions">
              <button className="row-icon-btn" aria-label="更多操作" onClick={openMenu(key)}>
                <MoreHorizontal size={18} strokeWidth={2.2} />
              </button>
            </span>
          </>
        )}
        {renderMenu(key, <>
          {onSetPermissionMode && (
            <>
              {menuItem('默认模式', <Shield size={15} />, () => onSetPermissionMode(s.id, 'default'), false, mode === 'default')}
              {menuItem('严格确认', <Shield size={15} />, () => onSetPermissionMode(s.id, 'strict'), false, mode === 'strict')}
              {menuItem('只读计划', <Eye size={15} />, () => onSetPermissionMode(s.id, 'plan'), false, mode === 'plan')}
            </>
          )}
          {onRegenerateTitle && menuItem('重新生成标题', <Sparkles size={15} />, () => onRegenerateTitle(s.id))}
          {onExportSessionPdf && menuItem('导出为 PDF', <FileDown size={15} />, () => onExportSessionPdf([s.id]))}
          {onExportSession && menuItem('导出会话 JSON', <Download size={15} />, () => onExportSession(s.id))}
          {onHandoffSession && menuItem('交接到新会话', <ArrowRightLeft size={15} />, () => onHandoffSession(s.id))}
          {onPinSession && !s.archived && menuItem(
            s.pinned ? '取消置顶' : '置顶会话',
            s.pinned ? <PinOff size={15} /> : <Pin size={15} />,
            () => onPinSession(s.id, !s.pinned),
          )}
          {onArchiveSession && menuItem(
            s.archived ? '取消归档' : '归档会话',
            s.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />,
            () => onArchiveSession(s.id, !s.archived),
          )}
          {menuItem('删除会话', <Trash2 size={15} />, () => onDelete(s.id), true)}
        </>)}
      </div>
    );
  };

  return (
    <aside className={'sidebar' + (collapsed ? ' collapsed' : '')}
      style={{ width: collapsed ? 0 : effWidth, flexBasis: collapsed ? 0 : effWidth }}>
      {!collapsed && <div className="col-resizer" title="拖动调整侧栏宽度（双击还原）" {...resize} />}
      {collapsed && !ideMode && <div className="side-peek-zone"
        onMouseEnter={() => setPeekOpen(true)} onMouseLeave={() => setPeekOpen(false)} />}
      <div className={'side-body' + (peekOpen ? ' peeking' : '')}
        onMouseEnter={() => { if (collapsed) setPeekOpen(true); }}
        onMouseLeave={() => { if (collapsed) setPeekOpen(false); }}>
      <div className="side-head">
        <div className="side-top">
          <div className="brand">
            <PawPrint size={20} strokeWidth={2} aria-hidden="true" />
            <span>Paw</span>
          </div>
          <div className="side-top-actions">
            <Tips label={searchOpen ? '收起搜索' : '搜索会话与消息'}>
              <button
                type="button"
                className={'side-head-icon' + (searchOpen || searchQuery ? ' active' : '')}
                aria-label="搜索会话与消息"
                onClick={() => {
                  if (searchOpen && !searchQuery) {
                    setSearchOpen(false);
                  } else {
                    setSearchOpen(true);
                    setTimeout(() => searchInputRef.current?.focus(), 0);
                  }
                }}
              >
                <Search size={18} strokeWidth={1.9} />
              </button>
            </Tips>
            {onImportSessions && (
              <>
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".json,application/json"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) onImportSessions(file);
                  }}
                />
                <Tips label="导入会话 JSON">
                  <button
                    type="button"
                    className="side-head-icon"
                    aria-label="导入会话"
                    onClick={() => importInputRef.current?.click()}
                  >
                    <Import size={18} strokeWidth={1.9} />
                  </button>
                </Tips>
              </>
            )}
            <Tips label={collapsed ? '展开侧栏' : '收起侧栏'}>
              <button className="side-head-icon" aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
                onClick={onToggleCollapse}>
                {collapsed ? <PanelLeftOpen size={18} strokeWidth={1.9} /> : <PanelLeftClose size={18} strokeWidth={1.9} />}
              </button>
            </Tips>
          </div>
        </div>
        <div className="side-new-row">
          <button className="new-btn" onClick={onNew}>
            <SquarePen size={18} strokeWidth={1.9} />
            <span>新会话</span>
          </button>
        </div>
        {(searchOpen || searchQuery) && (
          <div className="side-search">
            <Search size={13} className="side-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  if (searchQuery) setSearchQuery('');
                  else setSearchOpen(false);
                }
              }}
              placeholder="搜索会话与消息…"
              aria-label="搜索会话与历史消息"
            />
            <button
              type="button"
              className="side-search-clear"
              aria-label={searchQuery ? '清空搜索' : '关闭搜索'}
              onClick={() => {
                if (searchQuery) setSearchQuery('');
                else setSearchOpen(false);
              }}
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>
      {!trimmedQuery && (
        <div className="side-fixed-nav">
          <button
            type="button"
            className={'side-nav-toggle' + (navOpen ? ' open' : '') + (navItems.some((i) => i.active) ? ' has-active' : '')}
            onClick={toggleNavOpen}
            aria-expanded={navOpen}
          >
            <LayoutGrid size={18} strokeWidth={1.8} />
            <span>工具与自动化</span>
            {!navOpen && navItems.find((i) => i.active) && (
              <span className="side-nav-active-pill">{navItems.find((i) => i.active)!.label}</span>
            )}
            <ChevronDown size={15} className={'side-nav-chev' + (navOpen ? '' : ' collapsed')} />
          </button>
          {navOpen && (
            <div className="side-nav-list">
              {navItems.map((item) => (
                <button
                  key={item.key}
                  draggable
                  onDragStart={(e) => {
                    setDragKey(item.key);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', item.key);
                  }}
                  onDragOver={(e) => {
                    if (sessionDragId) return; // 会话拖拽经过导航区时不高亮也不接受放置
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverKey !== item.key) setDragOverKey(item.key);
                  }}
                  onDragLeave={() => { if (dragOverKey === item.key) setDragOverKey(null); }}
                  onDrop={(e) => { e.preventDefault(); if (dragKey && !sessionDragId) handleNavDrop(item.key); }}
                  onDragEnd={() => { setDragKey(null); setDragOverKey(null); }}
                  className={
                    'side-automation'
                    + (item.active ? ' active' : '')
                    + (dragKey === item.key ? ' dragging' : '')
                    + (dragOverKey === item.key && dragKey !== item.key ? ' drag-over' : '')
                  }
                  onClick={item.onClick}
                  title="拖动可调整菜单顺序"
                >
                  {item.icon}
                  <span className="side-nav-label">{item.label}</span>
                  <GripVertical size={12} className="side-drag-handle" />
                </button>
              ))}
            </div>
          )}
          <div className="side-view-switch" role="tablist" aria-label="侧栏视图">
            <button
              type="button"
              role="tab"
              aria-selected={sideView === 'tasks'}
              className={'side-view-btn' + (sideView === 'tasks' ? ' active' : '')}
              onClick={() => changeSideView('tasks')}
            >
              <ListTodo size={16} /> 任务
              {activeTaskCount > 0 && (
                <span className={'side-view-badge' + (taskCounts.waiting > 0 ? ' waiting' : '')}>
                  {activeTaskCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideView === 'inbox'}
              className={'side-view-btn' + (sideView === 'inbox' ? ' active' : '')}
              onClick={() => changeSideView('inbox')}
            >
              <Inbox size={16} /> 收件箱
              {inboxItems.length > 0 && (
                <span className={'side-view-badge' + (inboxUrgentCount > 0 ? ' waiting' : '')}>
                  {inboxItems.length}
                </span>
              )}
            </button>
          </div>
        </div>
      )}
      <div className="side-scroll-area">
        {trimmedQuery ? (
          <div className="side-search-results">
            {titleHits.length > 0 && (
              <>
                <div className="side-label">会话标题 ({titleHits.length})</div>
                <div className="session-list">
                  {titleHits.map((s) => renderSession(s))}
                </div>
              </>
            )}
            <div className="side-label">
              历史消息 {searching ? '· 搜索中…' : `(${searchHits.length})`}
            </div>
            {searchHits.length > 0 ? (
              <div className="session-list">
                {searchHits.map((hit) => (
                  <button
                    key={`${hit.sessionId}:${hit.messageId}`}
                    type="button"
                    className={'side-search-hit' + (hit.sessionId === activeId ? ' active' : '')}
                    onClick={() => onSelect(hit.sessionId, hit.messageId)}
                  >
                    <div className="side-search-hit-head">
                      <span className="side-search-hit-title">{hit.title}</span>
                      <span className="side-search-hit-role">{hit.role === 'user' ? '你' : '助手'}</span>
                    </div>
                    <div className="side-search-hit-snippet">{renderHighlighted(hit.snippet)}</div>
                  </button>
                ))}
              </div>
            ) : !searching ? (
              <div className="side-empty">{titleHits.length ? '无更多正文匹配' : '没有找到匹配的会话或消息'}</div>
            ) : null}
          </div>
        ) : (
          <>
        {sideView === 'inbox' ? (
          <div className="inbox-panel">
            <div className="inbox-head">
              <span className="inbox-head-title">待处理 ({inboxItems.length})</span>
              {onMarkAllInboxRead && readableInboxIds.length > 0 && (
                <button
                  type="button"
                  className="inbox-clear-btn"
                  onClick={() => onMarkAllInboxRead(readableInboxIds)}
                  title="将所有非审批待办标为已读"
                >
                  <CheckCheck size={13} /> 全部已读
                </button>
              )}
            </div>
            {inboxItems.length === 0 ? (
              <div className="inbox-empty">
                <Inbox size={24} strokeWidth={1.5} />
                <div>收件箱已清空</div>
                <small>待审批、报错、后台跑完的会话和定时任务产出都会汇总到这里</small>
              </div>
            ) : (
              <div className="inbox-list">
                {inboxItems.map((item) => {
                  const s = item.session;
                  return (
                    <div
                      key={s.id}
                      role="button"
                      tabIndex={0}
                      className={'inbox-item' + (s.id === activeId ? ' active' : '') + ` kind-${item.kind}`}
                      onClick={() => onSelect(s.id)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(s.id); } }}
                    >
                      <div className="inbox-item-top">
                        <span className={`inbox-kind-pill kind-${item.kind}`}>
                          {INBOX_KIND_LABEL[item.kind]}
                        </span>
                        <span className="inbox-item-time">{formatRelTime(s.updatedAt)}</span>
                      </div>
                      <div className="inbox-item-title">{s.title}</div>
                      <div className="inbox-item-foot">
                        {s.worktreeBranch ? (
                          <span className="task-branch-tag" title={`worktree 分支：${s.worktreeBranch}`}>
                            <GitBranch size={10} /> {s.worktreeBranch}
                          </span>
                        ) : s.workspace ? (
                          <span className="inbox-ws-tag" title={s.workspace}>
                            <Folder size={10} /> {wsShort(s.workspace)}
                          </span>
                        ) : s.source === 'task' ? (
                          <span className="inbox-ws-tag"><Clock size={10} /> 定时任务</span>
                        ) : null}
                        {item.canMarkRead && (
                          <div className="inbox-item-actions" onClick={(e) => e.stopPropagation()}>
                            {onMarkSessionRead && (
                              <Tips label="标为已读">
                                <button
                                  type="button"
                                  className="row-icon-btn"
                                  aria-label="标为已读"
                                  onClick={() => onMarkSessionRead(s.id)}
                                >
                                  <Check size={14} />
                                </button>
                              </Tips>
                            )}
                            {onArchiveSession && s.source !== 'task' && (
                              <Tips label="归档会话">
                                <button
                                  type="button"
                                  className="row-icon-btn"
                                  aria-label="归档会话"
                                  onClick={() => onArchiveSession(s.id, true)}
                                >
                                  <Archive size={13} />
                                </button>
                              </Tips>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="task-board">
            <div className="task-board-top">
              {(() => {
                const hasSpecialStatus = taskCounts.running > 0 || taskCounts.waiting > 0 || taskCounts.error > 0 || taskFilter !== 'all';
                if (!hasSpecialStatus) {
                  return (
                    <div className="task-board-section-title">
                      <span>项目与会话</span>
                      {taskCounts.total > 0 && <span className="task-filter-count">{taskCounts.total}</span>}
                    </div>
                  );
                }
                const pills = ([
                  ['all', '全部', taskCounts.total],
                  ['running', '运行中', taskCounts.running],
                  ['waiting', '待输入', taskCounts.waiting],
                  ['done', '已完成', taskCounts.done],
                  ['error', '出错', taskCounts.error],
                ] as Array<[SessionTaskStatus | 'all', string, number]>).filter(([k, , count]) =>
                  k === 'all' || taskFilter === k || count > 0,
                );
                return (
                  <div className="task-board-filters" role="group" aria-label="任务状态筛选">
                    {pills.map(([k, label, count]) => (
                      <button
                        key={k}
                        type="button"
                        className={'task-filter-pill' + (taskFilter === k ? ' active' : '') + (k !== 'all' ? ` st-${k}` : '')}
                        onClick={() => setTaskFilter(k)}
                      >
                        <span>{label}</span>
                        <span className="task-filter-count">{count}</span>
                      </button>
                    ))}
                  </div>
                );
              })()}
              <div className="task-board-top-acts">
                {onExportSessionPdf && taskCounts.total > 0 && (
                  <Tips label={selectMode ? '退出多选导出' : '多选会话导出 PDF'}>
                    <button
                      type="button"
                      className={'ws-add-btn side-select-toggle' + (selectMode ? ' active' : '')}
                      aria-label={selectMode ? '退出多选导出' : '多选会话导出 PDF'}
                      aria-pressed={selectMode}
                      onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                    >
                      <CheckSquare size={14} strokeWidth={2} />
                    </button>
                  </Tips>
                )}
                <WorkspacePicker variant="plus" />
              </div>
            </div>
            {pinnedTasks.length === 0 && taskGroups.length === 0 ? (
              <div className="side-empty">
                {taskFilter === 'all' ? '点右上角 + 选一个工作区，或直接发起新会话' : `当前没有「${TASK_STATUS_LABEL[taskFilter]}」的任务`}
              </div>
            ) : (
              <div className="task-board-groups">
                {pinnedTasks.length > 0 && (
                  <div className="task-ws-group task-pinned-group">
                    <div className="task-ws-head">
                      {selectMode && (
                        <input
                          type="checkbox"
                          className="side-select-chk"
                          aria-label="全选置顶会话"
                          checked={pinnedTasks.every(({ session: s }) => selectedIds.has(s.id))}
                          onChange={() => toggleSelectGroup(pinnedTasks.map(({ session: s }) => s.id))}
                        />
                      )}
                      <button
                        type="button"
                        className="task-ws-title task-pinned-title"
                        aria-expanded={pinnedOpen}
                        onClick={() => setPinnedOpen((v) => !v)}
                        title="置顶会话（在会话菜单中可取消置顶）"
                      >
                        <ChevronDown size={13} className={'task-ws-chevron' + (pinnedOpen ? '' : ' collapsed')} />
                        <Pin size={14} className="task-pinned-icon" />
                        <span className="ws-folder-name">置顶</span>
                        <span className="side-archive-count">{pinnedTasks.length}</span>
                      </button>
                    </div>
                    {pinnedOpen && (
                      <div className="task-ws-list">
                        {pinnedTasks.map(({ session: s, status }) => {
                          const busy = runningIds.has(s.id);
                          const mode: SessionPermission['mode'] = s.permission?.mode ?? 'default';
                          const sMenuKey = `session:${s.id}`;
                          const showIndicator = status !== 'done';
                          const showMeta = status !== 'done' || Boolean(s.worktreeBranch);
                          return (
                            <div
                              key={s.id}
                              role="button"
                              tabIndex={0}
                              {...sessionDragProps(s.id)}
                              className={
                                'task-row is-pinned'
                                + (s.id === activeId ? ' active' : '')
                                + ` st-${status}`
                                + (showMeta ? ' has-meta' : ' compact')
                                + (selectMode && selectedIds.has(s.id) ? ' is-picked' : '')
                                + (sessionDragId === s.id ? ' dragging' : '')
                              }
                              onClick={() => (selectMode ? toggleSelectSession(s.id) : onSelect(s.id))}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  if (selectMode) toggleSelectSession(s.id);
                                  else onSelect(s.id);
                                }
                              }}
                            >
                              {selectMode && (
                                <input
                                  type="checkbox"
                                  className="side-select-chk"
                                  aria-label={`选择会话 ${s.title}`}
                                  checked={selectedIds.has(s.id)}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={() => toggleSelectSession(s.id)}
                                />
                              )}
                              {showIndicator && (
                                <span className="task-row-indicator" aria-label={TASK_STATUS_LABEL[status]}>
                                  {status === 'running'
                                    ? <span className="session-spin" />
                                    : <span className={`task-status-dot st-${status}`} />}
                                </span>
                              )}
                              <div className="task-row-body">
                                <div className="task-row-title-row">
                                  <span className="task-row-title">{s.title}</span>
                                  {mode !== 'default' && (
                                    <span className="session-strict-badge" title={mode === 'plan' ? '只读计划模式：禁止修改操作' : '严格确认模式：工具调用逐次确认'}>
                                      {mode === 'plan' ? <Eye size={11} /> : <Shield size={11} />}
                                    </span>
                                  )}
                                  {!showMeta && (
                                    <span className="task-time task-time-inline">{formatRelTime(s.updatedAt)}</span>
                                  )}
                                </div>
                                {showMeta && (
                                  <div className="task-row-meta">
                                    {status !== 'done' && (
                                      <span className={`task-status-tag st-${status}`}>{TASK_STATUS_LABEL[status]}</span>
                                    )}
                                    {s.worktreeBranch && (
                                      <span className="task-branch-tag" title={`worktree 隔离分支：${s.worktreeBranch}`}>
                                        <GitBranch size={10} /> {s.worktreeBranch}
                                      </span>
                                    )}
                                    <span className="task-time">{formatRelTime(s.updatedAt)}</span>
                                  </div>
                                )}
                              </div>
                              {busy ? (
                                onStopSession && (
                                  <span className="task-row-actions always-show" onClick={(e) => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      className="task-stop-btn"
                                      aria-label="停止运行"
                                      title="停止运行"
                                      onClick={() => onStopSession(s.id)}
                                    >
                                      <span className="task-stop-glyph" aria-hidden="true" />
                                    </button>
                                  </span>
                                )
                              ) : (
                                <span className="task-row-actions" onClick={(e) => e.stopPropagation()}>
                                  {onPinSession && (
                                    <button
                                      type="button"
                                      className="row-icon-btn task-unpin-btn"
                                      aria-label="取消置顶"
                                      title="取消置顶"
                                      onClick={() => onPinSession(s.id, false)}
                                    >
                                      <PinOff size={13} strokeWidth={2} />
                                    </button>
                                  )}
                                  <button className="row-icon-btn" aria-label="更多操作" onClick={openMenu(sMenuKey)}>
                                    <MoreHorizontal size={15} strokeWidth={2.2} />
                                  </button>
                                </span>
                              )}
                              {renderMenu(sMenuKey, <>
                                {onPinSession && menuItem('取消置顶', <PinOff size={15} />, () => onPinSession(s.id, false))}
                                {onSetPermissionMode && (
                                  <>
                                    {menuItem('默认模式', <Shield size={15} />, () => onSetPermissionMode(s.id, 'default'), false, mode === 'default')}
                                    {menuItem('严格确认', <Shield size={15} />, () => onSetPermissionMode(s.id, 'strict'), false, mode === 'strict')}
                                    {menuItem('只读计划', <Eye size={15} />, () => onSetPermissionMode(s.id, 'plan'), false, mode === 'plan')}
                                  </>
                                )}
                                {onRegenerateTitle && menuItem('重新生成标题', <Sparkles size={15} />, () => onRegenerateTitle(s.id))}
                                {onExportSessionPdf && menuItem('导出为 PDF', <FileDown size={15} />, () => onExportSessionPdf([s.id]))}
                                {onExportSession && menuItem('导出会话 JSON', <Download size={15} />, () => onExportSession(s.id))}
                                {onHandoffSession && menuItem('交接到新会话', <ArrowRightLeft size={15} />, () => onHandoffSession(s.id))}
                                {onArchiveSession && menuItem('归档会话', <Archive size={15} />, () => onArchiveSession(s.id, true))}
                                {menuItem('删除会话', <Trash2 size={15} />, () => onDelete(s.id), true)}
                              </>)}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
                {taskGroups.map((group) => {
                  const isCollapsed = !!wsCollapsed[group.key];
                  const isCurrent = !!group.workspaceRoot && wsInfo?.root === group.workspaceRoot;
                  const dropKey = group.workspaceRoot ?? 'recent';
                  const wsMenuKey = `ws:${group.key}`;
                  return (
                    <div
                      key={group.key}
                      className={'task-ws-group' + (sessionDragOver === dropKey ? ' drag-over' : '')}
                      {...wsDropHandlers(group.workspaceRoot)}
                    >
                      <div className={'task-ws-head' + (isCurrent ? ' current' : '')}>
                        {selectMode && group.sessions.length > 0 && (
                          <input
                            type="checkbox"
                            className="side-select-chk"
                            aria-label={`全选 ${group.label} 中的会话`}
                            checked={group.sessions.every(({ session: s }) => selectedIds.has(s.id))}
                            onChange={() => toggleSelectGroup(group.sessions.map(({ session: s }) => s.id))}
                          />
                        )}
                        <button
                          type="button"
                          className="task-ws-title"
                          onClick={() => toggleTaskGroup(group.key, group.workspaceRoot)}
                          title={group.workspaceRoot
                            ? (isCurrent ? `${group.workspaceRoot}（当前工作区）\n把会话拖到这里可移入` : `${group.workspaceRoot}\n点击展开/切换工作区；把会话拖到这里可移入`)
                            : '无工作区会话（把会话拖到这里可移出工作区）'}
                        >
                          <ChevronDown size={13} className={'task-ws-chevron' + (isCollapsed ? ' collapsed' : '')} />
                          <Folder size={17} />
                          <span className="ws-folder-name">{group.label}</span>
                          <span className="task-ws-summary">
                            {group.counts.waiting > 0 && <span className="task-mini-pill st-waiting">{group.counts.waiting}待</span>}
                            {group.counts.running > 0 && <span className="task-mini-pill st-running">{group.counts.running}跑</span>}
                            {group.counts.error > 0 && <span className="task-mini-pill st-error">{group.counts.error}错</span>}
                          </span>
                        </button>
                        {group.workspaceRoot && (
                          <div className="task-ws-actions">
                            <Tips label="在此工作区新建会话">
                              <button className="row-icon-btn" aria-label="在此工作区新建会话" onClick={() => onNewInWorkspace(group.workspaceRoot!)}>
                                <MessageSquarePlus size={15} strokeWidth={2} />
                              </button>
                            </Tips>
                            {onNewWorktreeSession && (
                              <Tips label="新建并行会话（worktree 隔离：独立检出+分支）">
                                <button className="row-icon-btn" aria-label="新建并行会话" onClick={() => onNewWorktreeSession(group.workspaceRoot!)}>
                                  <GitBranch size={15} strokeWidth={2} />
                                </button>
                              </Tips>
                            )}
                            <button className="row-icon-btn" aria-label="更多操作" onClick={openMenu(wsMenuKey)}>
                              <MoreHorizontal size={15} strokeWidth={2.2} />
                            </button>
                            {renderMenu(wsMenuKey, <>
                              {canReveal() && menuItem(revealItemLabel(), <FolderOpen size={15} />, () => revealPath(group.workspaceRoot!))}
                              {menuItem('移除工作区', <Trash2 size={15} />, () => onRemoveWorkspace(group.workspaceRoot!), true)}
                            </>)}
                          </div>
                        )}
                      </div>
                      {!isCollapsed && (
                        <div className="task-ws-list">
                          {group.sessions.length === 0 ? (
                            <div className="task-ws-empty">暂无会话，点右上角新建或把会话拖进来</div>
                          ) : group.sessions.map(({ session: s, status }) => {
                            const busy = runningIds.has(s.id);
                            const mode: SessionPermission['mode'] = s.permission?.mode ?? 'default';
                            const sMenuKey = `session:${s.id}`;
                            const showIndicator = status !== 'done';
                            const showMeta = status !== 'done' || Boolean(s.worktreeBranch);
                            return (
                              <div
                                key={s.id}
                                role="button"
                                tabIndex={0}
                                {...sessionDragProps(s.id)}
                                className={
                                  'task-row'
                                  + (s.id === activeId ? ' active' : '')
                                  + ` st-${status}`
                                  + (showMeta ? ' has-meta' : ' compact')
                                  + (selectMode && selectedIds.has(s.id) ? ' is-picked' : '')
                                  + (sessionDragId === s.id ? ' dragging' : '')
                                }
                                onClick={() => (selectMode ? toggleSelectSession(s.id) : onSelect(s.id))}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    if (selectMode) toggleSelectSession(s.id);
                                    else onSelect(s.id);
                                  }
                                }}
                              >
                                {selectMode && (
                                  <input
                                    type="checkbox"
                                    className="side-select-chk"
                                    aria-label={`选择会话 ${s.title}`}
                                    checked={selectedIds.has(s.id)}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={() => toggleSelectSession(s.id)}
                                  />
                                )}
                                {showIndicator && (
                                  <span className="task-row-indicator" aria-label={TASK_STATUS_LABEL[status]}>
                                    {status === 'running'
                                      ? <span className="session-spin" />
                                      : <span className={`task-status-dot st-${status}`} />}
                                  </span>
                                )}
                                <div className="task-row-body">
                                  <div className="task-row-title-row">
                                    <span className="task-row-title">{s.title}</span>
                                    {mode !== 'default' && (
                                      <span className="session-strict-badge" title={mode === 'plan' ? '只读计划模式：禁止修改操作' : '严格确认模式：工具调用逐次确认'}>
                                        {mode === 'plan' ? <Eye size={11} /> : <Shield size={11} />}
                                      </span>
                                    )}
                                    {!showMeta && (
                                      <span className="task-time task-time-inline">{formatRelTime(s.updatedAt)}</span>
                                    )}
                                  </div>
                                  {showMeta && (
                                    <div className="task-row-meta">
                                      {status !== 'done' && (
                                        <span className={`task-status-tag st-${status}`}>{TASK_STATUS_LABEL[status]}</span>
                                      )}
                                      {s.worktreeBranch && (
                                        <span className="task-branch-tag" title={`worktree 隔离分支：${s.worktreeBranch}`}>
                                          <GitBranch size={10} /> {s.worktreeBranch}
                                        </span>
                                      )}
                                      <span className="task-time">{formatRelTime(s.updatedAt)}</span>
                                    </div>
                                  )}
                                </div>
                                {busy ? (
                                  onStopSession && (
                                    <span className="task-row-actions always-show" onClick={(e) => e.stopPropagation()}>
                                      <button
                                        type="button"
                                        className="task-stop-btn"
                                        aria-label="停止运行"
                                        title="停止运行"
                                        onClick={() => onStopSession(s.id)}
                                      >
                                        <span className="task-stop-glyph" aria-hidden="true" />
                                      </button>
                                    </span>
                                  )
                                ) : (
                                  <span className="task-row-actions" onClick={(e) => e.stopPropagation()}>
                                    <button className="row-icon-btn" aria-label="更多操作" onClick={openMenu(sMenuKey)}>
                                      <MoreHorizontal size={15} strokeWidth={2.2} />
                                    </button>
                                  </span>
                                )}
                                {renderMenu(sMenuKey, <>
                                  {onSetPermissionMode && (
                                    <>
                                      {menuItem('默认模式', <Shield size={15} />, () => onSetPermissionMode(s.id, 'default'), false, mode === 'default')}
                                      {menuItem('严格确认', <Shield size={15} />, () => onSetPermissionMode(s.id, 'strict'), false, mode === 'strict')}
                                      {menuItem('只读计划', <Eye size={15} />, () => onSetPermissionMode(s.id, 'plan'), false, mode === 'plan')}
                                    </>
                                  )}
                                  {onRegenerateTitle && menuItem('重新生成标题', <Sparkles size={15} />, () => onRegenerateTitle(s.id))}
                                  {onExportSessionPdf && menuItem('导出为 PDF', <FileDown size={15} />, () => onExportSessionPdf([s.id]))}
          {onExportSession && menuItem('导出会话 JSON', <Download size={15} />, () => onExportSession(s.id))}
                                  {onHandoffSession && menuItem('交接到新会话', <ArrowRightLeft size={15} />, () => onHandoffSession(s.id))}
                                  {onPinSession && menuItem(
                                    s.pinned ? '取消置顶' : '置顶会话',
                                    s.pinned ? <PinOff size={15} /> : <Pin size={15} />,
                                    () => onPinSession(s.id, !s.pinned),
                                  )}
                                  {onArchiveSession && menuItem('归档会话', <Archive size={15} />, () => onArchiveSession(s.id, true))}
                                  {menuItem('删除会话', <Trash2 size={15} />, () => onDelete(s.id), true)}
                                </>)}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {archivedSessions.length > 0 && (
              <div className="side-archive-section">
                <button
                  type="button"
                  className="side-archive-toggle"
                  aria-expanded={archivedOpen}
                  onClick={() => setArchivedOpen((v) => !v)}
                >
                  <ChevronDown size={13} className={archivedOpen ? '' : 'collapsed'} />
                  <Archive size={13} />
                  <span>已归档</span>
                  <span className="side-archive-count">{archivedSessions.length}</span>
                </button>
                {archivedOpen && (
                  <div className="session-list side-archive-list">
                    {archivedSessions.map((s) => renderSession(s))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
          </>
        )}
      </div>
      {selectMode && onExportSessionPdf && (
        <div className="side-batch-bar">
          <span className="side-batch-count">已选 {selectedIds.size} 个</span>
          <button
            type="button"
            className="side-batch-btn primary"
            disabled={selectedIds.size === 0}
            onClick={() => {
              const ids = [...selectedIds];
              if (!ids.length) return;
              onExportSessionPdf(ids);
              exitSelectMode();
            }}
          >
            <FileDown size={13} /> 导出 PDF
          </button>
          <button type="button" className="side-batch-btn" onClick={exitSelectMode}>取消</button>
        </div>
      )}
      <ProviderMenu
        provider={provider} hasKey={hasKey} hasKimiKey={hasKimiKey} hasYuanbaoKey={hasYuanbaoKey} hasZhipuKey={hasZhipuKey} hasAliyunKey={hasAliyunKey} open={providerMenu}
        onToggle={onProviderToggle} onClose={onProviderClose} onSwitch={onProviderSwitch}
        onSaveKey={onSaveSearchKey}
        gatewaySupportsSearch={gatewaySupportsSearch}
      />
      <AccountStatus baseUrl={gatewayBaseUrl} onLogout={onLogout} />
      </div>
    </aside>
  );
}

/**
 * 流式期间 sessions 数组每帧都是新引用，但侧栏只关心会话元数据。
 * 用自定义比较跳过正文变化引起的整栏重渲染（正文在 MessageRow 里单独更新）。
 */
export default memo(Sidebar, (a, b) =>
  a.activeId === b.activeId && a.page === b.page && a.toolsTab === b.toolsTab
  && a.provider === b.provider && a.hasKey === b.hasKey && a.hasKimiKey === b.hasKimiKey && a.hasYuanbaoKey === b.hasYuanbaoKey && a.hasZhipuKey === b.hasZhipuKey && a.hasAliyunKey === b.hasAliyunKey
  && a.providerMenu === b.providerMenu && a.gatewayBaseUrl === b.gatewayBaseUrl
  && a.collapsed === b.collapsed && a.ideMode === b.ideMode
  && a.activePluginPageKey === b.activePluginPageKey
  && a.runningIds === b.runningIds && a.waitingPermIds === b.waitingPermIds && a.unreadFinished === b.unreadFinished
  && a.pluginPages === b.pluginPages
  && a.sessions.length === b.sessions.length
  && a.sessions.every((s, i) => {
    const t = b.sessions[i];
    const sLast = s.messages[s.messages.length - 1];
    const tLast = t.messages[t.messages.length - 1];
    return s.id === t.id && s.title === t.title && s.workspace === t.workspace
      && s.source === t.source && s.messages.length === t.messages.length
      && s.permission?.mode === t.permission?.mode
      && s.worktreeBranch === t.worktreeBranch
      && Boolean(s.archived) === Boolean(t.archived)
      && Boolean(s.pinned) === Boolean(t.pinned)
      && s.lastReadAt === t.lastReadAt
      && s.lastFinishStatus === t.lastFinishStatus
      && sLast?.error === tLast?.error
      && (sLast?.content?.length ?? 0) === (tLast?.content?.length ?? 0)
      && Math.floor(s.updatedAt / 1000) === Math.floor(t.updatedAt / 1000);
  }));

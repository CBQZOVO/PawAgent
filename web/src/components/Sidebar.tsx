import { memo, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive, ArchiveRestore, ArrowRightLeft, BarChart3, Box, Brain, Briefcase, Check, CheckCheck, ChevronDown, Clock, Compass,
  Download, Eye, FileText, Folder, GitBranch, Globe, GripVertical, Inbox, LayoutGrid, Link2, List, ListTodo, MessageSquare,
  MessageSquarePlus, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Plug, Plus,
  Search, Shield, Sparkles, Trash2, Upload, X,
} from 'lucide-react';
import type { Session, SessionPermission, SessionSearchResult } from '@paw/shared';
import { getWorkspace, searchSessionsApi, setWorkspace, WORKSPACE_CHANGED, type PluginPageInfo, type SearchProvider, type WorkspaceInfo } from '../api/client';
import ProviderMenu from './ProviderMenu';
import AccountStatus from './AccountStatus';
import WorkspacePicker from './WorkspacePicker';
import Tips from './Tips';
import type { ToolsTab } from './ToolsPage';
import { useColumnResize, storedWidth } from '../hooks/useColumnResize';
import { groupTasksByWorkspace, summarizeTaskCounts, type SessionTaskStatus } from '../lib/task-board';
import { buildInboxItems, type InboxItemKind } from '../lib/inbox';

/** 侧栏宽度：Agent 默认 260px；IDE 模式固定 360px 起步，可拖到 440px */
const SIDE_DEFAULT_WIDTH = 260;
const SIDE_MIN_WIDTH = 220;
const SIDE_MAX_WIDTH = 560;
export const SIDE_IDE_WIDTH = 360;
const SIDE_IDE_MAX_WIDTH = 440;
const NAV_ORDER_KEY = 'paw-sidebar-nav-order';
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

/** 合并多个子会话的未读状态：出错 > 等待回复 > 已完成 */
function pickGroupUnread(
  list: Session[],
  unreadFinished?: Map<string, SessionFinishStatus>,
): SessionFinishStatus | undefined {
  if (!unreadFinished || unreadFinished.size === 0) return undefined;
  let picked: SessionFinishStatus | undefined;
  for (const s of list) {
    const st = unreadFinished.get(s.id);
    if (!st) continue;
    if (st === 'error') return 'error';
    if (st === 'ask') picked = 'ask';
    else if (!picked) picked = 'done';
  }
  return picked;
}

/** 左侧栏：品牌 + 新会话 + 可定制菜单 + 会话列表 + 搜索引擎切换 */
const RECENT_PREVIEW_COUNT = 5;
function Sidebar({
  sessions, activeId, provider, hasKey, hasKimiKey, providerMenu,
  onNew, onSelect, onDelete, onArchiveSession, onMarkSessionRead, onMarkAllInboxRead, onHandoffSession, onExportSession, onImportSessions, onSetPermissionMode, onRegenerateTitle, onMoveSession,
  onNewWorktreeSession,
  onProviderToggle, onProviderClose, onProviderSwitch, onSaveSearchKey, gatewayBaseUrl, onLogout, onTasks, onMemory, onRemoveWorkspace, onNewInWorkspace, page, onPage,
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
  providerMenu: boolean;
  onNew: () => void;
  onNewInWorkspace: (root: string) => void;
  /** 在该工作区新建并行会话（worktree 隔离，独立检出+分支） */
  onNewWorktreeSession?: (root: string) => void;
  onSelect: (id: string, messageId?: string) => void;
  onDelete: (id: string) => void;
  onArchiveSession?: (id: string, archived: boolean) => void;
  onMarkSessionRead?: (id: string) => void;
  onMarkAllInboxRead?: (ids: string[]) => void;
  onHandoffSession?: (id: string) => void;
  onExportSession?: (id: string) => void;
  onImportSessions?: (file: File) => void;
  onSetPermissionMode?: (id: string, mode: SessionPermission['mode']) => void;
  onRegenerateTitle?: (id: string) => void;
  /** 侧栏会话拖拽：拖到工作区分组头=移入该工作区；拖到「最近任务」=移出工作区降级为普通会话 */
  onMoveSession?: (id: string, workspace: string | null) => void;
  onRemoveWorkspace: (root: string) => void;
  onProviderToggle: () => void;
  onProviderClose: () => void;
  onProviderSwitch: (p: SearchProvider) => void;
  onSaveSearchKey: (keyType: 'deepseekKey' | 'kimiKey', key: string) => Promise<void>;
  gatewayBaseUrl?: string;
  onLogout: () => void;
  onTasks: () => void;
  onMemory: () => void;
  page: 'chat' | 'tools' | 'tasks' | 'memory' | 'plugin';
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
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  // 会话拖拽（与上面导航排序拖拽互不干扰）：sessionDragId=被拖的会话；
  // sessionDragOver 是悬停中的落点 key（工作区路径或 'recent'），只在变化时 setState，避免 dragover 高频重渲染
  const [sessionDragId, setSessionDragId] = useState<string | null>(null);
  const [sessionDragOver, setSessionDragOver] = useState<string | null>(null);
  const [wsOpen, setWsOpen] = useState<Record<string, boolean>>({});
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [sideView, setSideView] = useState<'list' | 'tasks' | 'inbox'>(() => {
    const saved = localStorage.getItem(SIDE_VIEW_KEY);
    return saved === 'tasks' || saved === 'inbox' ? saved : 'list';
  });
  const [taskFilter, setTaskFilter] = useState<SessionTaskStatus | 'all'>('all');
  const changeSideView = (v: 'list' | 'tasks' | 'inbox') => {
    setSideView(v);
    try { localStorage.setItem(SIDE_VIEW_KEY, v); } catch { /* ignore */ }
  };
  const [wsInfo, setWsInfo] = useState<WorkspaceInfo | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SessionSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [menu, setMenu] = useState<{ key: string; left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const closeMenu = () => setMenu(null);
  const openMenu = (key: string) => (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (menu?.key === key) { setMenu(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const menuH = key.startsWith('session:') ? 240 : 56;
    const openUp = r.bottom + 4 + menuH > window.innerHeight - 8;
    setMenu({
      key,
      left: Math.max(8, Math.min(r.right - 180, window.innerWidth - 188)),
      top: openUp ? Math.max(8, r.top - menuH - 4) : r.bottom + 4,
    });
  };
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
    setWsOpen((p) => (p[root] ? p : { ...p, [root]: true }));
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
  }, [page, toolsTab, onPage, onTasks, onMemory, pluginPages, activePluginPageKey, onOpenPluginPage, navOrder]);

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
  const byWorkspace: Record<string, Session[]> = {};
  const recentSessions: Session[] = [];
  for (const s of activeChatSessions) {
    if (s.workspace) (byWorkspace[s.workspace] ||= []).push(s);
    else recentSessions.push(s);
  }
  const workspaceRoots = [...new Set([...(wsInfo?.workspaces || []), ...Object.keys(byWorkspace)])];
  const taskInput = useMemo(
    () => ({ runningIds, waitingPermIds, unreadFinished }),
    [runningIds, waitingPermIds, unreadFinished],
  );
  const taskCounts = useMemo(
    () => summarizeTaskCounts(activeChatSessions, taskInput),
    [activeChatSessions, taskInput],
  );
  const taskGroups = useMemo(
    () => (sideView === 'tasks' ? groupTasksByWorkspace(activeChatSessions, workspaceRoots, taskInput, taskFilter) : []),
    [sideView, activeChatSessions, workspaceRoots, taskInput, taskFilter],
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
  const switchWorkspace = (ws: string) => {
    const willOpen = !wsOpen[ws];
    setWsOpen((p) => ({ ...p, [ws]: willOpen }));
    // 只有展开且尚未设为当前工作区时才切换，避免收起时被 WORKSPACE_CHANGED 弹回展开，
    // 同时在当前帧乐观更新 wsInfo.root，消除点击展开后高亮延迟闪烁。
    if (willOpen && wsInfo?.root !== ws) {
      lastAutoOpenedRootRef.current = ws;
      wsLoadSeqRef.current++;
      setWsInfo((prev) => prev
        ? { ...prev, root: ws, workspaces: prev.workspaces.includes(ws) ? prev.workspaces : [...prev.workspaces, ws] }
        : { root: ws, workspaces: [ws], candidates: [] });
      void setWorkspace(ws);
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
          {onExportSession && menuItem('导出会话 JSON', <Download size={15} />, () => onExportSession(s.id))}
          {onHandoffSession && menuItem('交接到新会话', <ArrowRightLeft size={15} />, () => onHandoffSession(s.id))}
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
            <span className="brand-mark">🐾</span>
            <span>Paw</span>
          </div>
          <button className="side-collapse-btn" aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
            title={collapsed ? '展开侧栏' : '收起侧栏'} onClick={onToggleCollapse}>
            {collapsed ? <PanelLeftOpen size={16} strokeWidth={2.1} /> : <PanelLeftClose size={16} strokeWidth={2.1} />}
          </button>
        </div>
        <div className="side-new-row">
          <button className="new-btn" onClick={onNew}>
            <Plus size={15} /> 新会话
          </button>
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
              <Tips label="导入会话 JSON（工具输出可能含敏感信息，请确认后再分享）">
                <button
                  type="button"
                  className="side-import-btn"
                  aria-label="导入会话"
                  onClick={() => importInputRef.current?.click()}
                >
                  <Upload size={15} />
                </button>
              </Tips>
            </>
          )}
        </div>
        <div className="side-search">
          <Search size={13} className="side-search-icon" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape' && searchQuery) setSearchQuery(''); }}
            placeholder="搜索会话与消息…"
            aria-label="搜索会话与历史消息"
          />
          {searchQuery && (
            <button type="button" className="side-search-clear" aria-label="清空搜索" onClick={() => setSearchQuery('')}>
              <X size={12} />
            </button>
          )}
        </div>
      </div>
      {!trimmedQuery && (
        <div className="side-fixed-nav">
          <div className="side-label">工具与自动化</div>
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
          <div className="side-view-switch" role="tablist" aria-label="侧栏视图">
            <button
              type="button"
              role="tab"
              aria-selected={sideView === 'list'}
              className={'side-view-btn' + (sideView === 'list' ? ' active' : '')}
              onClick={() => changeSideView('list')}
            >
              <List size={13} /> 列表
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideView === 'tasks'}
              className={'side-view-btn' + (sideView === 'tasks' ? ' active' : '')}
              onClick={() => changeSideView('tasks')}
            >
              <ListTodo size={13} /> 任务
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
              <Inbox size={13} /> 收件箱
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
        ) : sideView === 'tasks' ? (
          <div className="task-board">
            <div className="task-board-filters" role="group" aria-label="任务状态筛选">
              {([
                ['all', '全部', taskCounts.total],
                ['running', '运行中', taskCounts.running],
                ['waiting', '待输入', taskCounts.waiting],
                ['done', '已完成', taskCounts.done],
                ['error', '出错', taskCounts.error],
              ] as Array<[SessionTaskStatus | 'all', string, number]>).map(([k, label, count]) => (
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
            {taskGroups.length === 0 ? (
              <div className="side-empty">
                {taskFilter === 'all' ? '还没有任务会话' : `当前没有「${TASK_STATUS_LABEL[taskFilter]}」的任务`}
              </div>
            ) : (
              <div className="task-board-groups">
                {taskGroups.map((group) => (
                  <div key={group.key} className="task-ws-group">
                    <div className="task-ws-head">
                      <div className="task-ws-title" title={group.workspaceRoot || group.label}>
                        <Folder size={13} />
                        <span className="ws-folder-name">{group.label}</span>
                        <span className="task-ws-summary">
                          {group.counts.waiting > 0 && <span className="task-mini-pill st-waiting">{group.counts.waiting}待</span>}
                          {group.counts.running > 0 && <span className="task-mini-pill st-running">{group.counts.running}跑</span>}
                          {group.counts.error > 0 && <span className="task-mini-pill st-error">{group.counts.error}错</span>}
                        </span>
                      </div>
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
                        </div>
                      )}
                    </div>
                    <div className="task-ws-list">
                      {group.sessions.map(({ session: s, status }) => (
                        <button
                          key={s.id}
                          type="button"
                          className={'task-row' + (s.id === activeId ? ' active' : '') + ` st-${status}`}
                          onClick={() => onSelect(s.id)}
                        >
                          <span className="task-row-indicator" aria-label={TASK_STATUS_LABEL[status]}>
                            {status === 'running'
                              ? <span className="session-spin" />
                              : <span className={`task-status-dot st-${status}`} />}
                          </span>
                          <div className="task-row-body">
                            <div className="task-row-title">{s.title}</div>
                            <div className="task-row-meta">
                              <span className={`task-status-tag st-${status}`}>{TASK_STATUS_LABEL[status]}</span>
                              {s.worktreeBranch && (
                                <span className="task-branch-tag" title={`worktree 隔离分支：${s.worktreeBranch}`}>
                                  <GitBranch size={10} /> {s.worktreeBranch}
                                </span>
                              )}
                              <span className="task-time">{formatRelTime(s.updatedAt)}</span>
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
        <div className="side-label ws-label-row">
          <span>工作区</span>
          <WorkspacePicker variant="plus" />
        </div>
        {workspaceRoots.map((ws) => {
          const list = byWorkspace[ws] || [];
          const wtBranch = list.find((s) => s.worktreeBranch)?.worktreeBranch;
          const current = wsInfo?.root === ws;
          const wsUnread = !wsOpen[ws] ? pickGroupUnread(list, unreadFinished) : undefined;
          const key = `ws:${ws}`;
          return (
            <div key={ws} {...wsDropHandlers(ws)}>
              <div className={'side-ws-row' + (current ? ' current' : '') + (sessionDragOver === ws ? ' drag-over' : '')}>
                <button
                  className="side-group-head"
                  onClick={() => switchWorkspace(ws)}
                  title={current ? `${ws}（当前工作区）\n把会话拖到这里可移入该工作区` : `${ws}\n点击切换工作区；把会话拖到这里可移入`}
                >
                  <ChevronDown size={13} className={wsOpen[ws] ? '' : 'collapsed'} />
                  {/* 并行会话的 worktree 检出路径对用户没意义，直接显示它的隔离分支名 */}
                  {wtBranch
                    ? (<><GitBranch size={13} /> <span className="ws-folder-name">{wtBranch}</span></>)
                    : (<><Folder size={13} /> <span className="ws-folder-name">{wsShort(ws)}</span></>)}
                  {wsUnread && (
                    <span
                      className={`session-done-dot ${wsUnread}`}
                      title={`此工作区有后台会话：${FINISH_STATUS_TIP[wsUnread]}`}
                    />
                  )}
                </button>
                <div className="ws-actions">
                  <Tips label="在此工作区新建会话">
                    <button className="row-icon-btn" aria-label="在此工作区新建会话" onClick={() => onNewInWorkspace(ws)}>
                      <MessageSquarePlus size={18} strokeWidth={2} />
                    </button>
                  </Tips>
                  {onNewWorktreeSession && (
                    <Tips label="新建并行会话（worktree 隔离：独立检出+分支，与其他会话互不干扰）">
                      <button className="row-icon-btn" aria-label="新建并行会话" onClick={() => onNewWorktreeSession(ws)}>
                        <GitBranch size={18} strokeWidth={2} />
                      </button>
                    </Tips>
                  )}
                  <button className="row-icon-btn" aria-label="更多操作" onClick={openMenu(key)}>
                    <MoreHorizontal size={18} strokeWidth={2.2} />
                  </button>
                </div>
                {renderMenu(key, <>
                  {menuItem('移除工作区', <Trash2 size={15} />, () => onRemoveWorkspace(ws), true)}
                </>)}
              </div>
              {wsOpen[ws] && <div className="session-list task-sessions">{list.map((s) => renderSession(s, true))}</div>}
            </div>
          );
        })}
        {workspaceRoots.length === 0 && <div className="side-ws-empty">点 + 选一个工作区开始</div>}

        <div className={'side-label' + (sessionDragOver === 'recent' ? ' drag-over' : '')} {...wsDropHandlers(null)}>
          <span>最近任务</span>
        </div>
        <div className={'session-list' + (sessionDragOver === 'recent' ? ' drag-over' : '')} {...wsDropHandlers(null)}>
          {recentSessions.length === 0 && <div className="side-empty">还没有对话（把会话拖到这里可移出工作区）</div>}
          {(recentExpanded ? recentSessions : recentSessions.slice(0, RECENT_PREVIEW_COUNT)).map((s) => renderSession(s))}
          {recentSessions.length > RECENT_PREVIEW_COUNT && (() => {
            const hiddenUnread = !recentExpanded
              ? pickGroupUnread(recentSessions.slice(RECENT_PREVIEW_COUNT), unreadFinished)
              : undefined;
            return (
              <button
                type="button"
                className="side-recent-more"
                onClick={() => setRecentExpanded((v) => !v)}
              >
                {recentExpanded ? '收起' : <>查看更多 ({recentSessions.length}) <ChevronDown size={13} /></>}
                {hiddenUnread && (
                  <span
                    className={`session-done-dot ${hiddenUnread}`}
                    title={`折叠列表中有后台会话：${FINISH_STATUS_TIP[hiddenUnread]}`}
                  />
                )}
              </button>
            );
          })()}
        </div>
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
          </>
        )}
          </>
        )}
      </div>
      <ProviderMenu
        provider={provider} hasKey={hasKey} hasKimiKey={hasKimiKey} open={providerMenu}
        onToggle={onProviderToggle} onClose={onProviderClose} onSwitch={onProviderSwitch}
        onSaveKey={onSaveSearchKey}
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
  && a.provider === b.provider && a.hasKey === b.hasKey && a.hasKimiKey === b.hasKimiKey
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
      && s.lastReadAt === t.lastReadAt
      && s.lastFinishStatus === t.lastFinishStatus
      && sLast?.error === tLast?.error
      && (sLast?.content?.length ?? 0) === (tLast?.content?.length ?? 0)
      && Math.floor(s.updatedAt / 1000) === Math.floor(t.updatedAt / 1000);
  }));

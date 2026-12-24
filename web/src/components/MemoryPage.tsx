import { useEffect, useMemo, useState } from 'react';
import {
  Brain, Calendar, Check, CheckSquare, Folder, Hash, NotebookPen,
  Plus, RefreshCw, Search, Trash2, X,
} from 'lucide-react';
import CodeEditor from './CodeEditor';
import ConfirmDialog from './ConfirmDialog';
import MarkdownPreview from './MarkdownPreview';
import Select from './Select';

/**
 * 记忆 · 工作日志 页面：顶部双 tab（外壳仿 TasksPage）。
 * 数据都在 ~/.paw/paw.db，按项目（workspace）区分；API：/api/memories、/api/worklogs。
 */

interface MemoryItem {
  id: string; title: string; content: string; tags: string; workspace: string; updatedAt: number;
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
}
interface WorkLogItem {
  id: string; workspace: string; day: string; title: string; content: string; createdAt: number;
  sessionId?: string | null;
}

const projName = (ws: string) => {
  if (!ws) return '通用';
  const segs = ws.split(/[\\/]/).filter(Boolean);
  return segs[segs.length - 1] || ws;
};

const fmtTime = (ts: number) => new Date(ts).toTimeString().slice(0, 5);

const sourceLabel = (m: Pick<MemoryItem, 'sourceSessionId' | 'sourceTurnId'>): string =>
  m.sourceSessionId
    ? `会话 ${m.sourceSessionId.slice(0, 8)}${m.sourceTurnId ? ` · 轮次 ${m.sourceTurnId.slice(0, 8)}` : ''}`
    : '';

const fmtShortDate = (ts: number) => {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd} ${fmtTime(ts)}`;
};

const splitTags = (raw: string): string[] =>
  raw.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean);

const dayTag = (day: string): string => {
  const now = new Date();
  const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (day === fmt(now)) return '今天';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (day === fmt(y)) return '昨天';
  return '';
};

const DAY_RANGES = [
  { value: 1, label: '今天' },
  { value: 3, label: '近 3 天' },
  { value: 7, label: '近 7 天' },
  { value: 30, label: '近 30 天' },
] as const;

export default function MemoryPage() {
  const [tab, setTab] = useState<'memory' | 'worklog'>('memory');
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [logs, setLogs] = useState<WorkLogItem[]>([]);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [wsFilter, setWsFilter] = useState('');            // ''=全部
  const [query, setQuery] = useState('');
  const [days, setDays] = useState(7);                      // 日志时间范围
  const [loading, setLoading] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const [deleteAsk, setDeleteAsk] = useState<{ kind: 'memory' | 'worklog'; ids: string[] } | null>(null);
  // 编辑弹窗：kind 区分两类；id 为空 = 新建（仅记忆支持新建，日志由对话自动产生）
  const [editing, setEditing] = useState<{
    kind: 'memory' | 'worklog';
    id?: string;
    title: string;
    content: string;
    tags?: string;
    workspace?: string;
    sourceSessionId?: string | null;
    sourceTurnId?: string | null;
  } | null>(null);
  // 撞名时让用户选「覆盖已有」还是「另存为新条」，不自动合并
  const [conflict, setConflict] = useState<{ existingId: string; existingTitle: string; existingContent: string } | null>(null);

  const load = () => {
    setLoading(true);
    const qs = wsFilter ? `?workspace=${encodeURIComponent(wsFilter)}` : '';
    const logQs = `${qs ? qs + '&' : '?'}days=${days}`;
    Promise.all([
      fetch(`/api/memories${qs}`).then((r) => r.json()),
      fetch(`/api/worklogs${logQs}`).then((r) => r.json()),
      fetch('/api/workspace').then((r) => r.json()),
    ]).then(([m, l, w]) => {
      setMemories(m.items || []);
      setLogs(l.items || []);
      setWorkspaces(w.workspaces || []);
    }).catch(() => { setMemories([]); setLogs([]); }).finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, [wsFilter, days]);

  const exitSelect = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
  };

  const switchTab = (next: 'memory' | 'worklog') => {
    if (next === tab) return;
    setTab(next);
    exitSelect();
  };

  // Esc 优先级：删除确认 → 冲突确认 → 编辑弹窗 → 退出多选
  useEffect(() => {
    if (!editing && !conflict && !deleteAsk && !selectMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (deleteAsk && !deleting) setDeleteAsk(null);
      else if (conflict) setConflict(null);
      else if (editing) setEditing(null);
      else if (selectMode) exitSelect();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, conflict, deleteAsk, deleting, selectMode]);

  const saveEditing = async (opts?: { overwriteId?: string; allowDuplicate?: boolean }) => {
    if (!editing) return;
    const body = editing.kind === 'memory'
      ? {
        id: opts?.overwriteId ?? editing.id,
        title: editing.title, content: editing.content, tags: editing.tags,
        workspace: editing.workspace ?? wsFilter ?? '',
        allowDuplicate: !!opts?.allowDuplicate,
      }
      : { id: editing.id, title: editing.title, content: editing.content };
    const res = await fetch(editing.kind === 'memory' ? '/api/memories' : '/api/worklogs', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (res.status === 409) {
      const d = await res.json().catch(() => ({}));
      setConflict(d.conflict ?? null);
      return;
    }
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      alert(d.error || '保存失败');
      return;
    }
    setConflict(null);
    setEditing(null);
    load();
  };

  const resolveConflict = (mode: 'overwrite' | 'duplicate') => {
    const hit = conflict;
    setConflict(null);
    if (!hit) return;
    if (mode === 'overwrite') void saveEditing({ overwriteId: hit.existingId });
    else void saveEditing({ allowDuplicate: true });
  };

  const executeDelete = async () => {
    if (!deleteAsk || deleting) return;
    const { kind, ids } = deleteAsk;
    setDeleteAsk(null);
    if (!ids.length) return;
    setDeleting(true);
    try {
      if (ids.length === 1) {
        const res = await fetch(
          kind === 'memory' ? `/api/memories/${encodeURIComponent(ids[0])}` : `/api/worklogs/${encodeURIComponent(ids[0])}`,
          { method: 'DELETE' },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        const res = await fetch(
          kind === 'memory' ? '/api/memories/batch-delete' : '/api/worklogs/batch-delete',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      if (ids.length > 1) exitSelect();
      load();
    } catch (e) {
      alert(`删除失败：${(e as Error).message}`);
    } finally {
      setDeleting(false);
    }
  };

  const q = query.trim().toLowerCase();
  const filteredMemories = useMemo(() => {
    if (!q) return memories;
    return memories.filter((m) =>
      m.title.toLowerCase().includes(q)
      || m.content.toLowerCase().includes(q)
      || m.tags.toLowerCase().includes(q)
      || projName(m.workspace).toLowerCase().includes(q));
  }, [memories, q]);

  const filteredLogs = useMemo(() => {
    if (!q) return logs;
    return logs.filter((l) =>
      l.title.toLowerCase().includes(q)
      || l.content.toLowerCase().includes(q)
      || projName(l.workspace).toLowerCase().includes(q));
  }, [logs, q]);

  const currentIds = useMemo(
    () => (tab === 'memory' ? filteredMemories.map((m) => m.id) : filteredLogs.map((l) => l.id)),
    [tab, filteredMemories, filteredLogs],
  );
  const visibleSelectedIds = useMemo(
    () => currentIds.filter((id) => selectedIds.has(id)),
    [currentIds, selectedIds],
  );
  const allSelected = currentIds.length > 0 && visibleSelectedIds.length === currentIds.length;
  const someSelected = visibleSelectedIds.length > 0 && !allSelected;

  const toggleSelect = (id: string) => {
    if (!selectMode) setSelectMode(true);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const id of currentIds) next.delete(id);
      } else {
        for (const id of currentIds) next.add(id);
      }
      return next;
    });
  };

  const toggleSelectGroup = (ids: string[]) => {
    const groupAll = ids.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (groupAll) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  // 日志按天分组（接口已按时间倒序）
  const logsByDay = useMemo(() => {
    const map = new Map<string, WorkLogItem[]>();
    for (const l of filteredLogs) {
      const list = map.get(l.day) || [];
      list.push(l);
      map.set(l.day, list);
    }
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [filteredLogs]);

  const wsOptions = useMemo(() => [...new Set(workspaces.filter(Boolean))], [workspaces]);
  const activeProjCount = useMemo(() => {
    const list = tab === 'memory' ? memories : logs;
    return new Set(list.map((x) => x.workspace || '__global__')).size;
  }, [tab, memories, logs]);

  const badge = (ws: string) => (
    <span className={'mem-badge' + (!ws ? ' global' : '')} title={ws || '跨项目通用'}>
      <Folder size={10} /> {projName(ws)}
    </span>
  );

  const renderCheck = (checked: boolean, onClick: (e: React.MouseEvent) => void, label: string) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      className={'mem-check' + (checked ? ' checked' : '')}
      onClick={onClick}
    >
      {checked && <Check size={11} strokeWidth={3} />}
    </button>
  );

  const kindLabel = tab === 'memory' ? '记忆' : '日志';

  return (
    <div className="tools-page">
      <div className="tools-tabs">
        <button className={'tools-tab' + (tab === 'memory' ? ' active' : '')} onClick={() => switchTab('memory')}>
          <Brain size={14} /> 记忆
          <span className="mem-tab-count">{memories.length}</span>
        </button>
        <button className={'tools-tab' + (tab === 'worklog' ? ' active' : '')} onClick={() => switchTab('worklog')}>
          <NotebookPen size={14} /> 工作日志
          <span className="mem-tab-count">{logs.length}</span>
        </button>
      </div>
      <div className="tools-body">
        <div className="manage-page">
          <div className="mem-body">
            <div className="mem-container">
              <div className="mem-hero">
                <div className="mem-hero-main">
                  <div className={'mem-hero-icon' + (tab === 'worklog' ? ' is-log' : '')}>
                    {tab === 'memory' ? <Brain size={20} /> : <NotebookPen size={20} />}
                  </div>
                  <div className="mem-hero-copy">
                    <div className="mem-heading-row">
                      <h2 className="mem-heading">{tab === 'memory' ? '长期记忆' : '工作日志'}</h2>
                      <div className="mem-hero-stats">
                        <span className="mem-stat-chip">
                          <b>{tab === 'memory' ? memories.length : logs.length}</b> 条{kindLabel}
                        </span>
                        <span className="mem-stat-chip">
                          <b>{activeProjCount}</b> 个范围
                        </span>
                      </div>
                    </div>
                    <p className="mem-sub">
                      {tab === 'memory'
                        ? '按工作区沉淀的项目事实、架构决策与用户偏好，自动注入上下文索引（与 ~/.paw/persona/MEMORY.md 独立）。'
                        : '每轮对话结束后自动归纳的工程进展与变更摘要，按时间线回溯每日工作脉络。'}
                    </p>
                  </div>
                </div>
                <div className="mem-header-actions">
                  <button className="mem-icon-btn" onClick={load} disabled={loading} title="刷新">
                    <RefreshCw size={15} className={loading ? 'spin' : ''} />
                  </button>
                  {tab === 'memory' && (
                    <button
                      className="mem-btn-primary mem-new-btn"
                      onClick={() => setEditing({ kind: 'memory', title: '', content: '', tags: '', workspace: wsFilter || '' })}
                    >
                      <Plus size={15} /> 新建记忆
                    </button>
                  )}
                </div>
              </div>

              <div className="mem-toolbar">
                <div className="mem-search">
                  <Search size={14} />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={tab === 'memory' ? '搜索标题、内容或标签…' : '搜索日志标题或内容…'}
                  />
                  {query && (
                    <button type="button" className="mem-search-clear" onClick={() => setQuery('')} title="清空搜索">
                      <X size={13} />
                    </button>
                  )}
                </div>
                <Select
                  size="sm"
                  value={wsFilter}
                  onChange={setWsFilter}
                  title="按项目筛选"
                  aria-label="按项目筛选"
                  options={[
                    { value: '', label: '全部项目' },
                    ...wsOptions.map((ws) => ({ value: ws, label: projName(ws) })),
                  ]}
                />
                {tab === 'worklog' && (
                  <div className="mem-seg" role="group" aria-label="时间范围">
                    {DAY_RANGES.map((r) => (
                      <button
                        key={r.value}
                        type="button"
                        className={'mem-seg-btn' + (days === r.value ? ' active' : '')}
                        onClick={() => setDays(r.value)}
                      >
                        {r.label}
                      </button>
                    ))}
                  </div>
                )}
                <div className="mem-toolbar-right">
                  {currentIds.length > 0 && (
                    <button
                      type="button"
                      className={'mem-select-toggle' + (selectMode ? ' active' : '')}
                      onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}
                    >
                      <CheckSquare size={14} />
                      <span>{selectMode ? '完成' : '多选'}</span>
                    </button>
                  )}
                  <span className="mem-count">
                    {currentIds.length} 条{kindLabel}
                  </span>
                </div>
              </div>

              {selectMode && (
                <div className="mem-bulk-bar" role="region" aria-label="批量操作">
                  <button type="button" className="mem-bulk-all" onClick={toggleSelectAll}>
                    <span className={'mem-check' + (allSelected ? ' checked' : someSelected ? ' indeterminate' : '')}>
                      {allSelected ? <Check size={11} strokeWidth={3} /> : someSelected ? <span className="mem-check-dash" /> : null}
                    </span>
                    <span>{allSelected ? '取消全选' : `全选当前 (${currentIds.length})`}</span>
                  </button>
                  <span className="mem-bulk-summary">
                    已选 <b>{visibleSelectedIds.length}</b> 条
                  </span>
                  <div className="mem-bulk-actions">
                    <button type="button" className="mem-btn-ghost mem-bulk-cancel" onClick={exitSelect}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="mem-btn-danger"
                      disabled={!visibleSelectedIds.length || deleting}
                      onClick={() => setDeleteAsk({ kind: tab, ids: visibleSelectedIds })}
                    >
                      <Trash2 size={14} />
                      <span>{deleting ? '删除中…' : `删除所选${visibleSelectedIds.length ? ` (${visibleSelectedIds.length})` : ''}`}</span>
                    </button>
                  </div>
                </div>
              )}

              {tab === 'memory' ? (
                <div className={'mem-grid' + (selectMode ? ' selecting' : '')}>
                  {filteredMemories.map((m) => {
                    const tags = splitTags(m.tags);
                    const checked = selectedIds.has(m.id);
                    return (
                      <div
                        key={m.id}
                        className={'mem-row' + (checked ? ' selected' : '')}
                        onClick={() => {
                          if (selectMode) { toggleSelect(m.id); return; }
                          setEditing({
                            kind: 'memory', id: m.id, title: m.title, content: m.content, tags: m.tags, workspace: m.workspace,
                            sourceSessionId: m.sourceSessionId, sourceTurnId: m.sourceTurnId,
                          });
                        }}
                      >
                        <div className="mem-row-top">
                          {renderCheck(
                            checked,
                            (e) => { e.stopPropagation(); toggleSelect(m.id); },
                            `选择记忆 ${m.title}`,
                          )}
                          <div className="mem-row-title" title={m.title}>{m.title}</div>
                          {!selectMode && (
                            <button
                              type="button"
                              className="mem-del-btn"
                              title="删除"
                              onClick={(e) => { e.stopPropagation(); setDeleteAsk({ kind: 'memory', ids: [m.id] }); }}
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                        <div className="mem-row-content">{m.content}</div>
                        {tags.length > 0 && (
                          <div className="mem-tag-list">
                            {tags.slice(0, 5).map((tag) => (
                              <span key={tag} className="mem-tag-pill"><Hash size={10} />{tag}</span>
                            ))}
                            {tags.length > 5 && <span className="mem-tag-more">+{tags.length - 5}</span>}
                          </div>
                        )}
                        <div className="mem-row-foot">
                          <div className="mem-row-foot-left">
                            {badge(m.workspace)}
                            {sourceLabel(m) && <span className="mem-source" title={sourceLabel(m)}>{sourceLabel(m)}</span>}
                          </div>
                          <span className="mem-time">{fmtShortDate(m.updatedAt)}</span>
                        </div>
                      </div>
                    );
                  })}
                  {!filteredMemories.length && (
                    <div className="mem-empty mem-grid-empty">
                      <Brain size={32} className="mem-empty-icon" />
                      <strong>{q ? '没有匹配的记忆' : '还没有长期记忆'}</strong>
                      <span>{q ? '试试换个关键词，或切换项目筛选范围。' : '对话里学到的项目事实与偏好会自动沉淀到这里，也可以点右上角手动新建。'}</span>
                    </div>
                  )}
                </div>
              ) : (
                <div className={'mem-timeline' + (selectMode ? ' selecting' : '')}>
                  {logsByDay.map(([day, items]) => {
                    const rel = dayTag(day);
                    const dayIds = items.map((l) => l.id);
                    const dayAllChecked = dayIds.every((id) => selectedIds.has(id));
                    return (
                      <div key={day} className="mem-day">
                        <div className="mem-day-head">
                          <div className="mem-day-label">
                            <Calendar size={13} />
                            <span>{day}</span>
                            {rel && <span className="mem-day-rel">{rel}</span>}
                            <span className="mem-day-count">{items.length} 条</span>
                          </div>
                          {selectMode && (
                            <button
                              type="button"
                              className="mem-day-select-btn"
                              onClick={() => toggleSelectGroup(dayIds)}
                            >
                              {dayAllChecked ? '取消当天' : '全选当天'}
                            </button>
                          )}
                        </div>
                        <div className="mem-day-items">
                          {items.map((l) => {
                            const checked = selectedIds.has(l.id);
                            return (
                              <div
                                key={l.id}
                                className={'mem-row mem-log-row' + (checked ? ' selected' : '')}
                                onClick={() => {
                                  if (selectMode) { toggleSelect(l.id); return; }
                                  setEditing({ kind: 'worklog', id: l.id, title: l.title, content: l.content });
                                }}
                              >
                                <div className="mem-row-top">
                                  {renderCheck(
                                    checked,
                                    (e) => { e.stopPropagation(); toggleSelect(l.id); },
                                    `选择日志 ${l.title}`,
                                  )}
                                  <span className="mem-log-time">{fmtTime(l.createdAt)}</span>
                                  <div className="mem-row-title" title={l.title}>{l.title}</div>
                                  <div className="mem-row-meta">
                                    {badge(l.workspace)}
                                    {l.sessionId && <span className="mem-source" title={l.sessionId}>会话 {l.sessionId.slice(0, 8)}</span>}
                                    {!selectMode && (
                                      <button
                                        type="button"
                                        className="mem-del-btn"
                                        title="删除"
                                        onClick={(e) => { e.stopPropagation(); setDeleteAsk({ kind: 'worklog', ids: [l.id] }); }}
                                      >
                                        <Trash2 size={13} />
                                      </button>
                                    )}
                                  </div>
                                </div>
                                <div className="mem-row-content">{l.content}</div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                  {!filteredLogs.length && (
                    <div className="mem-empty">
                      <NotebookPen size={32} className="mem-empty-icon" />
                      <strong>{q ? '没有匹配的工作日志' : '当前时间范围暂无日志'}</strong>
                      <span>{q ? '试试换个关键词或放宽时间范围。' : '每轮对话结束后系统会自动归纳并记录工作日志。'}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {editing && (
        <div className="modal-backdrop">
          <div className="modal mem-modal">
            <div className="modal-head">
              <span>{editing.kind === 'memory' ? (editing.id ? '编辑记忆' : '新建记忆') : '编辑工作日志'}</span>
              <button className="skill-detail-close" onClick={() => setEditing(null)} title="关闭（Esc）"><X size={16} /></button>
            </div>
            <div className="mem-edit-body">
              <label className="mem-field">
                <span>标题</span>
                <input className="mem-input" placeholder="简明概括这条记忆或日志" value={editing.title}
                  onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
              </label>
              <div className="mem-field">
                <span>内容{editing.kind === 'memory' ? '（Markdown：左侧编辑，右侧实时预览）' : ''}</span>
                {editing.kind === 'memory' ? (
                  <>
                    <div className="mem-edit-split">
                      <CodeEditor
                        root="" path={`memory:${editing.id ?? 'new'}`} ext="md" language="markdown"
                        content={editing.content}
                        theme={localStorage.getItem('paw-editor-theme') === 'dark' ? 'dark' : 'light'}
                        noSave
                        onValueChange={(v) => setEditing((prev) => prev ? { ...prev, content: v } : prev)}
                      />
                      <div className="mem-edit-preview">
                        <MarkdownPreview content={editing.content} root="" filePath="memory.md" />
                      </div>
                    </div>
                    {sourceLabel(editing) && (
                      <div className="mem-source">{sourceLabel(editing)}（由系统记录，不可编辑）</div>
                    )}
                  </>
                ) : (
                  <textarea className="mem-textarea" placeholder="做了什么、结果如何…"
                    value={editing.content} rows={8}
                    onChange={(e) => setEditing({ ...editing, content: e.target.value })} />
                )}
              </div>
              {editing.kind === 'memory' && (
                <div className="mem-field-row">
                  <label className="mem-field">
                    <span>标签</span>
                    <input className="mem-input" placeholder="多个标签用逗号分隔，如 rag, qdrant, 部署" value={editing.tags}
                      onChange={(e) => setEditing({ ...editing, tags: e.target.value })} />
                  </label>
                  <label className="mem-field mem-field-ws">
                    <span>所属项目</span>
                    <Select
                      size="sm"
                      value={editing.workspace ?? ''}
                      onChange={(v) => setEditing({ ...editing, workspace: v })}
                      options={[
                        { value: '', label: '通用（跨项目）' },
                        ...wsOptions.map((ws) => ({ value: ws, label: projName(ws) })),
                      ]}
                    />
                  </label>
                </div>
              )}
              <div className="mem-edit-actions">
                <button type="button" className="mem-btn-ghost" onClick={() => setEditing(null)}>取消</button>
                <button type="button" className="mem-btn-primary" disabled={!editing.title.trim() || !editing.content.trim()} onClick={() => void saveEditing()}>保存</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {conflict && (
        <div className="modal-backdrop">
          <div className="modal confirm-modal">
            <h3 className="confirm-title">已存在同名记忆</h3>
            <p className="confirm-text">「{conflict.existingTitle}」已存在，旧内容：{conflict.existingContent.slice(0, 240)}</p>
            <div className="confirm-actions">
              <button type="button" className="btn-ghost" onClick={() => setConflict(null)}>取消</button>
              <button type="button" className="btn-ghost" onClick={() => resolveConflict('duplicate')}>另存为新条</button>
              <button type="button" className="btn-solid" onClick={() => resolveConflict('overwrite')}>覆盖已有</button>
            </div>
          </div>
        </div>
      )}
      {deleteAsk && (
        <ConfirmDialog
          title={deleteAsk.ids.length > 1
            ? `删除选中的 ${deleteAsk.ids.length} 条${deleteAsk.kind === 'memory' ? '记忆' : '工作日志'}`
            : `删除这条${deleteAsk.kind === 'memory' ? '记忆' : '工作日志'}`}
          body="删除后无法恢复，确定继续吗？"
          confirmText={deleteAsk.ids.length > 1 ? `确认删除 (${deleteAsk.ids.length})` : '确认删除'}
          onCancel={() => setDeleteAsk(null)}
          onConfirm={() => void executeDelete()}
        />
      )}
    </div>
  );
}

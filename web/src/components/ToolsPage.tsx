import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Boxes, Check, ChevronDown, FolderGit2, KeyRound, Link2, Plug, Plus, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';
import type { WorkspacePermission } from '@paw/shared';
import {
  getKnownToolNames,
  getWorkspace,
  getWorkspacePermissions,
  putWorkspacePermissions,
  WORKSPACE_CHANGED,
  WORKSPACE_PERMISSIONS_CHANGED,
} from '../api/client';
import McpPage from './McpPage';
import SkillsPage from './SkillsPage';
import PluginsPage from './PluginsPage';
import ConnectionsPage from './ConnectionsPage';
import CredentialsPage from './CredentialsPage';

export type ToolsTab = 'mcp' | 'skills' | 'plugins' | 'connections' | 'credentials' | 'permissions';

const TABS: ToolsTab[] = ['mcp', 'skills', 'plugins', 'connections', 'credentials', 'permissions'];

const QUICK_RULE_EXAMPLES = [
  'run_command(pnpm *)',
  'docker_container_manage(exec:psql *)',
  'docker_compose_manage(action:up)',
  'git_push',
];

function normWsPath(raw?: string | null): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (s === '/' || /^[A-Za-z]:[\\/]$/.test(s)) return s;
  return s.replace(/[\\/]+$/, '');
}

function normWsPermMap(map?: Record<string, WorkspacePermission>): Record<string, WorkspacePermission> {
  const out: Record<string, WorkspacePermission> = {};
  for (const [k, v] of Object.entries(map || {})) {
    const nk = normWsPath(k);
    if (nk) out[nk] = v;
  }
  return out;
}

/** 工具选择器里选中的工具和手动输入的规则合并成一次提交，去重且忽略空串。 */
export function mergeToolRuleSelection(selected: string[], custom: string): string[] {
  const customRule = custom.trim();
  return [...new Set([...selected.map((s) => s.trim()).filter(Boolean), ...(customRule ? [customRule] : [])])];
}

function usePopupClose(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', esc);
    };
  }, [open, onClose]);
  return ref;
}

/** 非原生单选菜单：沿用工程里 ModelMenu 的弹层视觉，支持搜索与自定义值。 */
function MenuSelect({ label, options, value, onSelect, editable = false, placeholder = '搜索，或直接输入', formatOption, className = '' }: {
  label: string;
  options: string[];
  value: string;
  onSelect: (value: string) => void;
  editable?: boolean;
  placeholder?: string;
  formatOption?: (value: string) => string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const close = useCallback(() => { setOpen(false); setSearch(''); }, []);
  const ref = usePopupClose(open, close);
  const q = search.trim().toLowerCase();
  const filtered = options.filter((o) => o.toLowerCase().includes(q));
  const custom = editable && search.trim() && !options.some((o) => o.toLowerCase() === search.trim().toLowerCase())
    ? [search.trim()] : [];
  const choices = [...filtered, ...custom];
  const pick = (v: string) => { onSelect(v); close(); };
  return (
    <div className={`perm-menu-wrap ${className}`} ref={ref}>
      <button type="button" className="perm-menu-trigger" onClick={() => setOpen((v) => !v)} title={value || label} aria-label={label}>
        <span>{formatOption ? formatOption(value) : (value || label)}</span><ChevronDown size={13} />
      </button>
      {open && (
        <div className="perm-menu-popup">
          <input
            type="text" value={search} onChange={(e) => setSearch(e.target.value)} autoFocus
            placeholder={placeholder} aria-label={`搜索${label}`}
            onKeyDown={(e) => { if (e.key === 'Enter' && choices[0]) { e.preventDefault(); pick(choices[0]); } }}
          />
          <div className="perm-menu-list">
            {choices.map((o) => (
              <button type="button" key={o} className={`perm-menu-item${o === value ? ' selected' : ''}`} onClick={() => pick(o)}>
                <span>{formatOption ? formatOption(o) : o}</span>{o === value && <Check size={13} />}
              </button>
            ))}
            {!choices.length && <div className="perm-menu-empty">无匹配项，可直接输入</div>}
          </div>
        </div>
      )}
    </div>
  );
}

/** 非原生多选工具菜单：已有工具多选，下拉里没有的再通过下方输入框自己填。 */
function ToolMultiPicker({ options, selected, onToggle, label = '选择工具' }: {
  options: string[];
  selected: string[];
  onToggle: (value: string) => void;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [custom, setCustom] = useState('');
  const close = useCallback(() => { setOpen(false); setSearch(''); }, []);
  const ref = usePopupClose(open, close);
  const filtered = options.filter((o) => o.toLowerCase().includes(search.trim().toLowerCase()));
  const addCustom = () => {
    const v = custom.trim();
    if (!v) return;
    onToggle(v);
    setCustom('');
    setSearch('');
  };
  const triggerText = selected.length ? `${label}（已选 ${selected.length}）` : `${label}（可多选）`;
  return (
    <div className="perm-menu-wrap perm-tool-picker" ref={ref}>
      <button type="button" className="perm-menu-trigger" onClick={() => setOpen((v) => !v)} title={triggerText} aria-label={label}>
        <span>{triggerText}</span><ChevronDown size={13} />
      </button>
      {open && (
        <div className="perm-menu-popup wide">
          <input
            type="text" value={search} onChange={(e) => setSearch(e.target.value)} autoFocus
            placeholder="搜索已有工具" aria-label="搜索已有工具"
          />
          <div className="perm-menu-meta"><span>可多选，点击可反复切换</span><span>已选 {selected.length}</span></div>
          <div className="perm-menu-list" role="listbox" aria-multiselectable="true">
            {filtered.map((o) => (
              <button
                type="button" key={o} role="option" aria-selected={selected.includes(o)}
                className={`perm-menu-item${selected.includes(o) ? ' selected' : ''}`}
                onClick={() => onToggle(o)}
              >
                <span className="perm-checkbox">{selected.includes(o) && <Check size={11} />}</span>
                <span className="perm-item-name">{o}</span>
              </button>
            ))}
            {!filtered.length && <div className="perm-menu-empty">没有匹配的工具，可在下方自己输入</div>}
          </div>
          <div className="perm-tool-custom">
            <input
              type="text" value={custom} onChange={(e) => setCustom(e.target.value)}
              placeholder="下拉里没有？输入工具名或模式规则" aria-label="自定义工具规则"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } }}
            />
            <button type="button" onClick={addCustom}><Plus size={13} /> 添加</button>
            <button type="button" className="perm-tool-done" onClick={close}>完成</button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * MCP · SKILL · 插件 · 系统连接 · 权限许可共用页面。
 * 子页按需挂载并保留状态：进工具中心不会一次发多个请求，切走再回来也不重复加载。
 */
export default function ToolsPage({
  initialTab = 'mcp',
  activeWorkspace,
  initialWorkspaceOptions,
  initialWorkspaceMap,
  initialKnownTools,
  globalAllow,
  onAddGlobal,
  onRemoveGlobal,
}: {
  initialTab?: ToolsTab;
  activeWorkspace?: string | null;
  initialWorkspaceOptions?: string[];
  initialWorkspaceMap?: Record<string, WorkspacePermission>;
  initialKnownTools?: string[];
  globalAllow: string[];
  onAddGlobal: (tool: string) => Promise<{ ok: boolean; rejected: boolean }>;
  onRemoveGlobal: (tool: string) => void;
}) {
  const [tab, setTab] = useState<ToolsTab>(initialTab);
  const [visited, setVisited] = useState<Set<ToolsTab>>(() => new Set([initialTab]));

  // 工作区级规则（~/.paw/workspace-permissions.json，实时对工作区内会话生效）
  const [wsOptions, setWsOptions] = useState<string[]>(() => {
    const seeds = [...(initialWorkspaceOptions || []), ...(activeWorkspace ? [activeWorkspace] : []), ...Object.keys(initialWorkspaceMap || {})];
    return [...new Set(seeds.map(normWsPath).filter(Boolean))];
  });
  const [selectedWs, setSelectedWs] = useState<string>(() => normWsPath(activeWorkspace) || normWsPath(initialWorkspaceOptions?.[0]) || normWsPath(Object.keys(initialWorkspaceMap || {})[0]) || '');
  const [wsMap, setWsMap] = useState<Record<string, WorkspacePermission>>(() => normWsPermMap(initialWorkspaceMap));
  const [wsRuleKind, setWsRuleKind] = useState<'allow' | 'deny'>('allow');
  const [wsRuleSelected, setWsRuleSelected] = useState<string[]>([]);
  const [wsRuleInput, setWsRuleInput] = useState('');
  const [wsSaving, setWsSaving] = useState(false);
  const [wsMsg, setWsMsg] = useState('');
  const [showRuleHelp, setShowRuleHelp] = useState(false);

  // 已有工具候选：内置/外置插件 + MCP，进入权限页时加载一次
  const [knownTools, setKnownTools] = useState<string[]>(() => [...new Set(initialKnownTools ?? [])].sort());

  // 全局新会话默认许可（~/.paw/permissions.json）
  const [globalSelected, setGlobalSelected] = useState<string[]>([]);
  const [toolInput, setToolInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [addMsg, setAddMsg] = useState('');

  // 侧栏入口可能指定子 tab，组件不重挂载时也要同步
  useEffect(() => {
    setTab(initialTab);
    setVisited((prev) => prev.has(initialTab) ? prev : new Set(prev).add(initialTab));
  }, [initialTab]);
  useEffect(() => {
    setVisited((prev) => prev.has(tab) ? prev : new Set(prev).add(tab));
  }, [tab]);

  const reloadWorkspacePerms = useCallback(async (preferredWs?: string | null) => {
    try {
      const [wsInfo, permRes] = await Promise.all([
        getWorkspace(),
        getWorkspacePermissions(preferredWs ?? undefined),
      ]);
      const normalizedMap = normWsPermMap(permRes.workspaces);
      const pref = normWsPath(preferredWs);
      const rootNorm = normWsPath(wsInfo.root);
      const permWsNorm = normWsPath(permRes.workspace);
      const allPaths = [
        ...(pref ? [pref] : []),
        ...(rootNorm ? [rootNorm] : []),
        ...wsInfo.workspaces.map(normWsPath),
        ...Object.keys(normalizedMap),
      ];
      const uniq = [...new Set(allPaths.filter(Boolean))];
      setWsOptions(uniq);
      setWsMap(normalizedMap);
      setSelectedWs((prev) => {
        const prevNorm = normWsPath(prev);
        if (pref && uniq.includes(pref)) return pref;
        if (prevNorm && uniq.includes(prevNorm)) return prevNorm;
        return permWsNorm || rootNorm || uniq[0] || '';
      });
    } catch {
      /* 忽略网络瞬断 */
    }
  }, []);

  useEffect(() => {
    if (!visited.has('permissions')) return;
    void reloadWorkspacePerms(activeWorkspace);
  }, [visited, activeWorkspace, reloadWorkspacePerms]);

  useEffect(() => {
    if (!visited.has('permissions')) return;
    const sync = () => { void reloadWorkspacePerms(); };
    window.addEventListener(WORKSPACE_CHANGED, sync);
    window.addEventListener(WORKSPACE_PERMISSIONS_CHANGED, sync);
    return () => {
      window.removeEventListener(WORKSPACE_CHANGED, sync);
      window.removeEventListener(WORKSPACE_PERMISSIONS_CHANGED, sync);
    };
  }, [visited, reloadWorkspacePerms]);

  useEffect(() => {
    if (!visited.has('permissions')) return;
    void getKnownToolNames()
      .then((names) => setKnownTools((prev) => [...new Set([...prev, ...names])].sort()))
      .catch(() => { /* 候选拿不到也允许手动输入 */ });
  }, [visited]);

  const normalizedSelectedWs = normWsPath(selectedWs);
  const currentWsPerm: WorkspacePermission = (normalizedSelectedWs && wsMap[normalizedSelectedWs]) || { allow: [], deny: [] };
  const toolOptions = useMemo(() => [...new Set([
    ...knownTools,
    ...QUICK_RULE_EXAMPLES,
    ...globalAllow,
    ...currentWsPerm.allow,
    ...currentWsPerm.deny,
  ])].sort(), [knownTools, globalAllow, currentWsPerm.allow, currentWsPerm.deny]);

  const addWorkspaceRule = async (rules: string[]) => {
    const ws = normWsPath(selectedWs);
    const normalizedRules = [...new Set(rules.map((r) => r.trim())
      .filter(Boolean)
      .map((r) => r.replace(/^([A-Za-z0-9_.:-]+)\(\s*(.+?)\s*\)$/, '$1($2)')))]
      .filter((r) => /^[A-Za-z0-9_.:-]+(?:\(.+\))?$/.test(r));
    if (!ws || !normalizedRules.length || wsSaving) return;
    setWsSaving(true);
    setWsMsg('');
    try {
      let next: WorkspacePermission = { allow: [...currentWsPerm.allow], deny: [...currentWsPerm.deny] };
      for (const rule of normalizedRules) {
        next = wsRuleKind === 'allow'
          ? { allow: [...new Set([...next.allow, rule])], deny: next.deny.filter((r) => r !== rule) }
          : { allow: next.allow.filter((r) => r !== rule), deny: [...new Set([...next.deny, rule])] };
      }
      const res = await putWorkspacePermissions(ws, next);
      if (!res.ok) {
        setWsMsg('保存工作区规则失败，请重试');
        return;
      }
      setWsMap(normWsPermMap(res.workspaces));
      const resWs = normWsPath(res.workspace);
      if (resWs && !wsOptions.includes(resWs)) setWsOptions((prev) => [resWs, ...prev]);
      if (resWs) setSelectedWs(resWs);
      const savedList = wsRuleKind === 'allow' ? res.permission.allow : res.permission.deny;
      const accepted = normalizedRules.filter((r) => savedList.includes(r));
      if (!accepted.length) {
        setWsMsg('规则格式无效，请使用 工具名 或 工具名(参数模式)');
      } else {
        setWsMsg(`已写入当前工作区${wsRuleKind === 'allow' ? '允许' : '禁止'}规则：${accepted.join('、')}`);
        setWsRuleSelected([]);
        setWsRuleInput('');
      }
    } catch {
      setWsMsg('保存工作区规则失败，请重试');
    } finally {
      setWsSaving(false);
    }
  };

  const removeWorkspaceRule = async (kind: 'allow' | 'deny', rule: string) => {
    const ws = normWsPath(selectedWs);
    if (!ws || wsSaving) return;
    const next: WorkspacePermission = {
      allow: kind === 'allow' ? currentWsPerm.allow.filter((r) => r !== rule) : currentWsPerm.allow,
      deny: kind === 'deny' ? currentWsPerm.deny.filter((r) => r !== rule) : currentWsPerm.deny,
    };
    const res = await putWorkspacePermissions(ws, next);
    if (res.ok) setWsMap(normWsPermMap(res.workspaces));
    else setWsMsg('移除规则失败，请重试');
  };

  const addGlobal = async (rules: string[]) => {
    const names = [...new Set(rules.map((r) => r.trim()).filter(Boolean))];
    if (!names.length || adding) return;
    setAdding(true);
    setAddMsg('');
    try {
      const added: string[] = [];
      const rejected: string[] = [];
      for (const name of names) {
        const res = await onAddGlobal(name);
        if (!res.ok) { setAddMsg('保存失败，请重试'); return; }
        (res.rejected ? rejected : added).push(name);
      }
      if (added.length) {
        setAddMsg(`已添加 ${added.map((n) => `「${n}」`).join('')}${rejected.length ? `；${rejected.join('、')} 不支持跨工作区全局许可` : ''}`);
        setGlobalSelected([]);
        setToolInput('');
      } else {
        setAddMsg(`${rejected.join('、')} 不支持跨工作区全局许可，请在上方按工作区配置`);
      }
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="tools-page">
      <div className="tools-nav">
        <div className="tools-nav-head">
          <strong>工具中心</strong>
          <span>集中管理 MCP、技能、插件、系统连接、凭证与权限许可</span>
        </div>
        <div className="tools-nav-tabs">
          <button className={'tools-nav-tab' + (tab === 'mcp' ? ' active' : '')} onClick={() => setTab('mcp')}>
            <Plug size={15} /> MCP
          </button>
          <button className={'tools-nav-tab' + (tab === 'skills' ? ' active' : '')} onClick={() => setTab('skills')}>
            <Sparkles size={15} /> SKILL
          </button>
          <button className={'tools-nav-tab' + (tab === 'plugins' ? ' active' : '')} onClick={() => setTab('plugins')}>
            <Boxes size={15} /> 插件
          </button>
          <button className={'tools-nav-tab' + (tab === 'connections' ? ' active' : '')} onClick={() => setTab('connections')}>
            <Link2 size={15} /> 系统连接
          </button>
          <button className={'tools-nav-tab' + (tab === 'credentials' ? ' active' : '')} onClick={() => setTab('credentials')}>
            <KeyRound size={15} /> 凭证管理
          </button>
          <button className={'tools-nav-tab' + (tab === 'permissions' ? ' active' : '')} onClick={() => setTab('permissions')}>
            <ShieldCheck size={15} /> 权限许可
          </button>
        </div>
      </div>
      <div className="tools-body">
        {TABS.filter((t) => visited.has(t)).map((t) => (
          <div key={t} style={{ display: tab === t ? undefined : 'none' }}>
            {t === 'mcp' && <McpPage />}
            {t === 'skills' && <SkillsPage />}
            {t === 'plugins' && <PluginsPage />}
            {t === 'connections' && <ConnectionsPage />}
            {t === 'credentials' && <CredentialsPage />}
            {t === 'permissions' && (
              <div className="perm-page">
                <section className="perm-card">
                  <div className="perm-card-head">
                    <div>
                      <div className="perm-card-title">工作区工具许可</div>
                      <div className="perm-card-sub">对该工作区所有会话实时生效 · 存于 ~/.paw/workspace-permissions.json</div>
                    </div>
                    <button type="button" className="perm-help-toggle" onClick={() => setShowRuleHelp((v) => !v)}>
                      {showRuleHelp ? '收起说明' : '规则说明'}
                    </button>
                  </div>
                  {showRuleHelp && (
                    <div className="perm-help">
                      <div>整工具名：<code>git_push</code>、<code>docker_container_manage</code></div>
                      <div>细粒度模式：<code>run_command(pnpm *)</code>、<code>docker_container_manage(exec:psql *)</code></div>
                      <div>禁止规则优先于允许规则；plan 模式下仍不会执行写操作。</div>
                      <div className="perm-help-chips">
                        <span>常用：</span>
                        {QUICK_RULE_EXAMPLES.map((ex) => (
                          <button key={ex} type="button" className="perm-chip" onClick={() => { setWsRuleInput(ex); setWsMsg(''); }}>{ex}</button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="perm-ws-picker">
                    <FolderGit2 size={15} className="perm-ws-icon" />
                    <MenuSelect
                      label="选择工作区" options={wsOptions} value={normalizedSelectedWs} editable
                      placeholder="搜索或直接输入工作区路径"
                      onSelect={(v) => { setSelectedWs(v); setWsMsg(''); }}
                    />
                  </div>
                  <form className="perm-builder" onSubmit={(e) => {
                    e.preventDefault();
                    void addWorkspaceRule(mergeToolRuleSelection(wsRuleSelected, wsRuleInput));
                  }}>
                    <div className="perm-builder-top">
                      <span className="perm-builder-label">新增规则</span>
                      <div className="perm-kind-switch" role="group" aria-label="规则类型">
                        <button type="button" className={wsRuleKind === 'allow' ? 'active allow' : ''} onClick={() => setWsRuleKind('allow')}>允许</button>
                        <button type="button" className={wsRuleKind === 'deny' ? 'active deny' : ''} onClick={() => setWsRuleKind('deny')}>禁止</button>
                      </div>
                    </div>
                    <div className="perm-builder-row">
                      <ToolMultiPicker
                        options={toolOptions} selected={wsRuleSelected}
                        onToggle={(v) => setWsRuleSelected((prev) => prev.includes(v) ? prev.filter((x) => x !== v) : [...prev, v])}
                      />
                      <input
                        type="text" value={wsRuleInput}
                        onChange={(e) => { setWsRuleInput(e.target.value); setWsMsg(''); }}
                        placeholder="或输入工具名 / 模式规则"
                        aria-label="要添加的工作区权限规则"
                      />
                      <button type="submit" disabled={!selectedWs.trim() || (!wsRuleSelected.length && !wsRuleInput.trim()) || wsSaving}>
                        <Plus size={14} /> {wsSaving ? '保存中…' : '添加规则'}
                      </button>
                    </div>
                    {wsRuleSelected.length > 0 && (
                      <div className="perm-selected-chips">
                        {wsRuleSelected.map((rule) => (
                          <button key={rule} type="button" className="perm-selected-chip" title="移除已选" onClick={() => setWsRuleSelected((prev) => prev.filter((x) => x !== rule))}>
                            <code>{rule}</code><X size={12} />
                          </button>
                        ))}
                      </div>
                    )}
                  </form>
                  {wsMsg && <div className={`perm-global-msg ${wsMsg.startsWith('已写入') ? 'ok' : 'err'}`}>{wsMsg}</div>}
                  <div className="perm-list-head">
                    <span>当前规则</span>
                    <span>{currentWsPerm.allow.length + currentWsPerm.deny.length} 条</span>
                  </div>
                  {!selectedWs.trim() ? (
                    <div className="perm-global-empty">请先选择或输入一个工作区。</div>
                  ) : currentWsPerm.allow.length === 0 && currentWsPerm.deny.length === 0 ? (
                    <div className="perm-global-empty">还没有专属规则，可在上图审批卡点「本工作区允许」一键记住。</div>
                  ) : (
                    <div className="perm-global-list">
                      {currentWsPerm.allow.map((rule) => (
                        <div className="perm-global-row" key={`allow:${rule}`}>
                          <div className="perm-rule-cell"><span className="perm-rule-badge allow">允许</span><code>{rule}</code></div>
                          <button type="button" title="移除该工作区允许规则" onClick={() => void removeWorkspaceRule('allow', rule)}><Trash2 size={14} /></button>
                        </div>
                      ))}
                      {currentWsPerm.deny.map((rule) => (
                        <div className="perm-global-row" key={`deny:${rule}`}>
                          <div className="perm-rule-cell"><span className="perm-rule-badge deny">禁止</span><code>{rule}</code></div>
                          <button type="button" title="移除该工作区禁止规则" onClick={() => void removeWorkspaceRule('deny', rule)}><Trash2 size={14} /></button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="perm-card">
                  <div className="perm-card-head">
                    <div>
                      <div className="perm-card-title">全局新会话默认许可</div>
                      <div className="perm-card-sub">跨工作区 · 只影响之后新建的会话 · run_command、call_api、Git 推送/回滚不支持</div>
                    </div>
                  </div>
                  <form className="perm-builder" onSubmit={(e) => {
                    e.preventDefault();
                    void addGlobal(mergeToolRuleSelection(globalSelected, toolInput));
                  }}>
                    <div className="perm-builder-top"><span className="perm-builder-label">添加工具</span></div>
                    <div className="perm-builder-row">
                      <ToolMultiPicker
                        options={toolOptions} selected={globalSelected}
                        onToggle={(v) => setGlobalSelected((prev) => prev.includes(v) ? prev.filter((x) => x !== v) : [...prev, v])}
                      />
                      <input
                        type="text" value={toolInput}
                        onChange={(e) => { setToolInput(e.target.value); setAddMsg(''); }}
                        placeholder="或输入工具名"
                        aria-label="要添加的工具名"
                      />
                      <button type="submit" disabled={(!globalSelected.length && !toolInput.trim()) || adding}>
                        <Plus size={14} /> {adding ? '添加中…' : '添加'}
                      </button>
                    </div>
                    {globalSelected.length > 0 && (
                      <div className="perm-selected-chips">
                        {globalSelected.map((tool) => (
                          <button key={tool} type="button" className="perm-selected-chip" title="移除已选" onClick={() => setGlobalSelected((prev) => prev.filter((x) => x !== tool))}>
                            <code>{tool}</code><X size={12} />
                          </button>
                        ))}
                      </div>
                    )}
                  </form>
                  {addMsg && <div className={`perm-global-msg ${addMsg.startsWith('已添加') ? 'ok' : 'err'}`}>{addMsg}</div>}
                  <div className="perm-list-head"><span>已允许工具</span><span>{globalAllow.length} 个</span></div>
                  {globalAllow.length === 0 ? (
                    <div className="perm-global-empty">尚未设置全局许可。</div>
                  ) : (
                    <div className="perm-global-list">
                      {globalAllow.map((tool) => (
                        <div className="perm-global-row" key={tool}>
                          <code>{tool}</code>
                          <button type="button" title="移除该全局许可" onClick={() => onRemoveGlobal(tool)}><Trash2 size={14} /></button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

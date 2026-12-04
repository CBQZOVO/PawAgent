import { useCallback, useEffect, useState } from 'react';
import { Boxes, FolderGit2, Link2, Plug, Plus, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import type { WorkspacePermission } from '@paw/shared';
import {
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

export type ToolsTab = 'mcp' | 'skills' | 'plugins' | 'connections' | 'permissions';

const TABS: ToolsTab[] = ['mcp', 'skills', 'plugins', 'connections', 'permissions'];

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

/**
 * MCP · SKILL · 插件 · 系统连接 · 权限许可共用页面。
 * 子页按需挂载并保留状态：进工具中心不会一次发多个请求，切走再回来也不重复加载。
 */
export default function ToolsPage({
  initialTab = 'mcp',
  activeWorkspace,
  initialWorkspaceOptions,
  initialWorkspaceMap,
  globalAllow,
  onAddGlobal,
  onRemoveGlobal,
}: {
  initialTab?: ToolsTab;
  activeWorkspace?: string | null;
  initialWorkspaceOptions?: string[];
  initialWorkspaceMap?: Record<string, WorkspacePermission>;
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
  const [wsRuleInput, setWsRuleInput] = useState('');
  const [wsSaving, setWsSaving] = useState(false);
  const [wsMsg, setWsMsg] = useState('');

  // 全局新会话默认许可（~/.paw/permissions.json）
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

  const normalizedSelectedWs = normWsPath(selectedWs);
  const currentWsPerm: WorkspacePermission = (normalizedSelectedWs && wsMap[normalizedSelectedWs]) || { allow: [], deny: [] };

  const addWorkspaceRule = async () => {
    const ws = normWsPath(selectedWs);
    const raw = wsRuleInput.trim();
    if (!ws || !raw || wsSaving) return;
    const normalizedRaw = raw.replace(/^([A-Za-z0-9_.:-]+)\(\s*(.+?)\s*\)$/, '$1($2)');
    setWsSaving(true);
    setWsMsg('');
    try {
      const next: WorkspacePermission = wsRuleKind === 'allow'
        ? { allow: [...new Set([...currentWsPerm.allow, normalizedRaw])], deny: currentWsPerm.deny.filter((r) => r !== normalizedRaw) }
        : { allow: currentWsPerm.allow.filter((r) => r !== normalizedRaw), deny: [...new Set([...currentWsPerm.deny, normalizedRaw])] };
      const res = await putWorkspacePermissions(ws, next);
      if (!res.ok) {
        setWsMsg('保存工作区规则失败，请重试');
        return;
      }
      setWsMap(normWsPermMap(res.workspaces));
      const resWs = normWsPath(res.workspace);
      if (resWs && !wsOptions.includes(resWs)) {
        setWsOptions((prev) => [resWs, ...prev]);
      }
      if (resWs) setSelectedWs(resWs);
      const savedList = wsRuleKind === 'allow' ? res.permission.allow : res.permission.deny;
      if (!savedList.includes(normalizedRaw)) {
        setWsMsg(`「${raw}」规则格式无效，请使用 工具名 或 工具名(参数模式)`);
      } else {
        setWsMsg(`已写入当前工作区${wsRuleKind === 'allow' ? '允许' : '禁止'}规则：${normalizedRaw}`);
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

  const addGlobal = async () => {
    const name = toolInput.trim();
    if (!name || adding) return;
    setAdding(true);
    setAddMsg('');
    try {
      const res = await onAddGlobal(name);
      if (!res.ok) setAddMsg('保存失败，请重试');
      else if (res.rejected) setAddMsg(`「${name}」不支持跨工作区全局许可，请在上方「工作区工具许可」中按工作区配置`);
      else { setAddMsg(`已添加「${name}」`); setToolInput(''); }
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="tools-page">
      <div className="tools-nav">
        <div className="tools-nav-head">
          <strong>工具中心</strong>
          <span>集中管理 MCP、技能、插件、系统连接与权限许可</span>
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
            {t === 'permissions' && (
              <div className="perm-global-page">
                <section className="perm-section">
                  <div className="perm-global-head">工作区工具许可（实时生效）</div>
                  <p className="perm-global-note">
                    统一保存在 <code>~/.paw/workspace-permissions.json</code>（不污染项目仓库），对该工作区下<strong>所有已有会话与新会话立即生效</strong>，无需改代码。支持整工具名（如 <code>git_push</code>、<code>docker_container_manage</code>）或细粒度模式（如 <code>run_command(pnpm *)</code>、<code>docker_container_manage(exec:psql *)</code>、<code>call_api(conn:POST *)</code>）；禁止规则优先于允许规则，只读计划模式（plan）下仍不会执行写操作。
                  </p>
                  <div className="perm-ws-picker">
                    <FolderGit2 size={15} className="perm-ws-icon" />
                    {wsOptions.length > 0 ? (
                      <select
                        value={selectedWs}
                        onChange={(e) => { setSelectedWs(e.target.value); setWsMsg(''); }}
                        aria-label="选择工作区"
                      >
                        {wsOptions.map((w) => (
                          <option key={w} value={w}>{w}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={selectedWs}
                        onChange={(e) => { setSelectedWs(e.target.value); setWsMsg(''); }}
                        placeholder="输入工作区绝对路径（或先在左侧添加工作区）"
                        aria-label="工作区路径"
                      />
                    )}
                  </div>
                  <form className="perm-global-add" onSubmit={(e) => { e.preventDefault(); void addWorkspaceRule(); }}>
                    <select
                      className="perm-kind-select"
                      value={wsRuleKind}
                      onChange={(e) => setWsRuleKind(e.target.value as 'allow' | 'deny')}
                      aria-label="规则类型"
                    >
                      <option value="allow">允许</option>
                      <option value="deny">禁止</option>
                    </select>
                    <input
                      type="text"
                      value={wsRuleInput}
                      onChange={(e) => { setWsRuleInput(e.target.value); setWsMsg(''); }}
                      placeholder="输入工具或模式规则，如 run_command(pnpm *)"
                      aria-label="要添加的工作区权限规则"
                    />
                    <button type="submit" disabled={!selectedWs.trim() || !wsRuleInput.trim() || wsSaving}>
                      <Plus size={14} /> {wsSaving ? '保存中…' : '添加规则'}
                    </button>
                  </form>
                  <div className="perm-quick-chips">
                    <span>常用示例：</span>
                    {QUICK_RULE_EXAMPLES.map((ex) => (
                      <button
                        key={ex}
                        type="button"
                        className="perm-chip"
                        onClick={() => { setWsRuleInput(ex); setWsMsg(''); }}
                      >
                        {ex}
                      </button>
                    ))}
                  </div>
                  {wsMsg && <div className={`perm-global-msg ${wsMsg.startsWith('已写入') ? 'ok' : 'err'}`}>{wsMsg}</div>}
                  {!selectedWs.trim() ? (
                    <div className="perm-global-empty">请先在左侧选择或添加一个工作区。</div>
                  ) : currentWsPerm.allow.length === 0 && currentWsPerm.deny.length === 0 ? (
                    <div className="perm-global-empty">当前工作区尚未配置专属规则（也可在会话审批卡上点「本工作区允许」一键记住）。</div>
                  ) : (
                    <div className="perm-global-list">
                      {currentWsPerm.allow.map((rule) => (
                        <div className="perm-global-row" key={`allow:${rule}`}>
                          <div className="perm-rule-cell">
                            <span className="perm-rule-badge allow">允许</span>
                            <code>{rule}</code>
                          </div>
                          <button type="button" title="移除该工作区允许规则" onClick={() => void removeWorkspaceRule('allow', rule)}>
                            <Trash2 size={14} />
                          </button>
                        </div>
                      ))}
                      {currentWsPerm.deny.map((rule) => (
                        <div className="perm-global-row" key={`deny:${rule}`}>
                          <div className="perm-rule-cell">
                            <span className="perm-rule-badge deny">禁止</span>
                            <code>{rule}</code>
                          </div>
                          <button type="button" title="移除该工作区禁止规则" onClick={() => void removeWorkspaceRule('deny', rule)}>
                            <Trash2 size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <hr className="perm-divider" />

                <section className="perm-section">
                  <div className="perm-global-head">全局新会话默认许可（跨工作区）</div>
                  <p className="perm-global-note">仅作为之后新建会话的默认许可；已有会话不受追溯影响。run_command、call_api、Git 推送/回滚不能跨工作区全局放行，请在上方按工作区配置。</p>
                  <form className="perm-global-add" onSubmit={(e) => { e.preventDefault(); void addGlobal(); }}>
                    <input
                      type="text"
                      value={toolInput}
                      onChange={(e) => { setToolInput(e.target.value); setAddMsg(''); }}
                      placeholder="输入工具名，如 write_file"
                      aria-label="要添加的工具名"
                    />
                    <button type="submit" disabled={!toolInput.trim() || adding}>
                      <Plus size={14} /> {adding ? '添加中…' : '添加'}
                    </button>
                  </form>
                  {addMsg && <div className={`perm-global-msg ${addMsg.startsWith('已添加') ? 'ok' : 'err'}`}>{addMsg}</div>}
                  {globalAllow.length === 0 ? (
                    <div className="perm-global-empty">尚未设置全局许可。</div>
                  ) : (
                    <div className="perm-global-list">
                      {globalAllow.map((tool) => (
                        <div className="perm-global-row" key={tool}>
                          <code>{tool}</code>
                          <button type="button" title="移除该全局许可" onClick={() => onRemoveGlobal(tool)}>
                            <Trash2 size={14} />
                          </button>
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

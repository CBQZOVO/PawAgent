import { useEffect, useState } from 'react';
import { Boxes, Link2, Plug, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import McpPage from './McpPage';
import SkillsPage from './SkillsPage';
import PluginsPage from './PluginsPage';
import ConnectionsPage from './ConnectionsPage';

export type ToolsTab = 'mcp' | 'skills' | 'plugins' | 'connections' | 'permissions';

const TABS: ToolsTab[] = ['mcp', 'skills', 'plugins', 'connections', 'permissions'];

/**
 * MCP · SKILL · 插件 · 系统连接 · 全局许可共用页面。
 * 子页按需挂载并保留状态：进工具中心不会一次发 4 个请求，切走再回来也不重复加载。
 */
export default function ToolsPage({ initialTab = 'mcp', globalAllow, onRemoveGlobal }: {
  initialTab?: ToolsTab;
  globalAllow: string[];
  onRemoveGlobal: (tool: string) => void;
}) {
  const [tab, setTab] = useState<ToolsTab>(initialTab);
  const [visited, setVisited] = useState<Set<ToolsTab>>(() => new Set([initialTab]));
  // 侧栏入口可能指定子 tab，组件不重挂载时也要同步
  useEffect(() => {
    setTab(initialTab);
    setVisited((prev) => prev.has(initialTab) ? prev : new Set(prev).add(initialTab));
  }, [initialTab]);
  useEffect(() => {
    setVisited((prev) => prev.has(tab) ? prev : new Set(prev).add(tab));
  }, [tab]);

  return (
    <div className="tools-page">
      <div className="tools-nav">
        <div className="tools-nav-head">
          <strong>工具中心</strong>
          <span>集中管理 MCP、技能、插件、系统连接与全局许可</span>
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
            <ShieldCheck size={15} /> 全局许可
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
                <div className="perm-global-head">全局工具许可</div>
                <p className="perm-global-note">仅作为之后新建会话的默认许可；已有会话不受追溯影响。run_command 与 call_api 不能全局放行。</p>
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
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

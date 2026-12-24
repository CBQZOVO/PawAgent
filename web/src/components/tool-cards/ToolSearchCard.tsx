import { useMemo, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';
import { parseToolSearchOutput } from '../../lib/tool-search-view';

export const cardMeta: ToolCardMeta = {
  name: 'tool-search',
  order: 45,
  toolNames: ['tool_search'],
};

/** tool_search 卡片：默认折叠，标题栏展示关键词与命中数，展开后以结构化条目展示加载的工具 */
export default function ToolSearchCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const query = typeof tool.args?.query === 'string' && tool.args.query.trim()
    ? tool.args.query.trim()
    : (tool.summary?.replace(/^搜索延迟工具[:：]\s*/, '').trim() || '');
  const parsed = useMemo(() => parseToolSearchOutput(tool.output), [tool.output]);

  const countText = done
    ? parsed.matchedCount === 0
      ? '未命中'
      : parsed.loadedCount !== undefined && parsed.loadedCount > 0
        ? `已加载 ${parsed.loadedCount} 个`
        : parsed.matchedCount !== undefined
          ? `命中 ${parsed.matchedCount} 个`
          : ''
    : '';

  return (
    <div className={'tool-card ts-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Search size={13} className="ts-icon" />
        <span className="tool-title">搜索按需工具</span>
        {query && <span className="ts-query-pill" title={query}>{query}</span>}
        {countText && (
          <span className={'ts-count-pill' + (parsed.matchedCount === 0 ? ' is-empty' : '')}>
            {countText}
          </span>
        )}
        <span className="simple-badge is-tool-search">工具检索</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {open && tool.output && (
        parsed.items.length > 0 ? (
          <div className="ts-list">
            {parsed.items.map((item) => (
              <div className="ts-item" key={item.fullName}>
                <div className="ts-item-head">
                  {item.server && <span className="mcp-server-pill">{item.server}</span>}
                  <code className="ts-item-name" title={item.fullName}>{item.displayName}</code>
                </div>
                {item.description && <p className="ts-item-desc">{item.description}</p>}
              </div>
            ))}
          </div>
        ) : parsed.emptyMessage ? (
          <div className="ts-empty">{parsed.emptyMessage}</div>
        ) : (
          <ToolOutputText text={tool.output} className="tool-output" />
        )
      )}
    </div>
  );
}

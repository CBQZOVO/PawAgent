import { useState } from 'react';
import { ChevronDown, Globe2 } from 'lucide-react';
import { parseSearchOutput } from '../../lib/search-results';
import Favicon from '../Favicon';
import type { CardProps, ToolCardMeta } from './types';
import { resultHost, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'search',
  order: 70,
  matches: (tool) => tool.name === 'web_search' && !!tool.output && !!parseSearchOutput(tool.output),
};

/** web_search：favicon + 标题列表；点击头部只折叠列表，原始文本不展示 */
export default function SearchCard({ tool }: CardProps) {
  const [open, setOpen] = useState(false);
  const parsed = tool.output ? parseSearchOutput(tool.output) : null;
  if (!parsed) return null;
  return (
    <div className={'tool-card search-tool' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok done running={false} />
        <Globe2 size={13} className="search-globe" />
        <span className="tool-title">{tool.summary || `网页搜索 ${parsed.query}`}</span>
        <span className="tc-stat-pill">{parsed.results.length} 条结果</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {open && (
        <div className="search-card">
          {parsed.results.map((r, i) => (
            <div key={i} className="search-hit">
              <Favicon url={r.url} />
              <a href={r.url} target="_blank" rel="noreferrer" title={r.snippet || r.url}>
                <span className="search-hit-title">{r.title || r.url}</span>
                {r.title && <span className="search-hit-host">{resultHost(r.url)}</span>}
              </a>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

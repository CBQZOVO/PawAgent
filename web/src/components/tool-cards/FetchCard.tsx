import { ExternalLink, Globe2 } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import Favicon from '../Favicon';
import type { CardProps, ToolCardMeta } from './types';
import { resultHost, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = { name: 'fetch', order: 60, toolNames: ['web_fetch'] };

/** web_fetch：只展示页面信息那一行，抓取正文不进聊天区 */
export default function FetchCard({ tool, busy, stopped }: CardProps) {
  const lines = (tool.output || '').split('\n');
  const url = (lines.find((l) => l.startsWith('URL: ')) || '').slice(5).trim();
  const title = (lines.find((l) => l.startsWith('标题: ')) || '').slice(4).trim();
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  return (
    <div className="tool-card fetch-card">
      <div className="tool-head-static">
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Globe2 size={13} className="search-globe" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        <span className="tool-name">web_fetch</span>
      </div>
      {url ? (
        <div className="fetch-page">
          <Favicon url={url} />
          <a className="fetch-page-title" href={url} target="_blank" rel="noreferrer" title={url}>
            {title || url}
          </a>
          {title && <span className="search-hit-host">{resultHost(url)}</span>}
          <ExternalLink size={12} className="fetch-ext-icon" />
        </div>
      ) : tool.output ? (
        <div className="fetch-error">{tool.output}</div>
      ) : null}
    </div>
  );
}

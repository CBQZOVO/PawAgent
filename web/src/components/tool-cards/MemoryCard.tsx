import { useMemo, useState } from 'react';
import { Brain, ChevronDown } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseMemorySearchOutput } from '../../lib/extra-cards';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'memory',
  order: 55,
  toolNames: ['memory_search', 'memory_save', 'memory_delete'],
};

/** memory_search / memory_save / memory_delete 专用卡片：记忆条目卡片化、标签胶囊化 */
export default function MemoryCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const items = useMemo(
    () => (tool.name === 'memory_search' && tool.output ? parseMemorySearchOutput(tool.output) : null),
    [tool.name, tool.output],
  );

  return (
    <div className={'tool-card mem-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Brain size={13} className="mem-icon" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {items && <span className="tc-stat-pill">{items.length} 条记忆</span>}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        !items ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output mem-output">
            {items.map((item) => (
              <div className="mem-item" key={item.id}>
                <div className="mem-item-head">
                  <span className="mem-item-title">{item.title}</span>
                  <code className="mem-item-id">{item.id}</code>
                </div>
                {item.tags.length > 0 && (
                  <div className="mem-tags">
                    {item.tags.slice(0, 8).map((tag, i) => (
                      <span className="mem-tag" key={i}>{tag}</span>
                    ))}
                    {item.tags.length > 8 && (
                      <span className="mem-tag is-more">+{item.tags.length - 8}</span>
                    )}
                  </div>
                )}
                {item.body && <div className="mem-item-body">{item.body}</div>}
              </div>
            ))}
          </div>
        )
      )}
    </div>
  );
}

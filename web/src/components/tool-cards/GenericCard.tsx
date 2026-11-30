import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import type { CardProps, ToolCardMeta } from './types';
import { GitDiffOutput, NumberedOutput, TOOL_ICONS, ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = { name: 'generic', order: 1000, matches: () => true };

/** 兜底卡片：read_file / 各类 git 工具 / MCP 工具等 */
export default function GenericCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(tool.name === 'render_mermaid');
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  const Icon = TOOL_ICONS[tool.name];

  return (
    <div className={'tool-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        {Icon && <Icon size={13} className="search-globe" />}
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {tool.progress && (
        <div className="tool-progress-wrap">
          <div className="tool-progress-label">
            <span>{tool.progress.label}</span>
            <span>{tool.progress.current}/{tool.progress.total}</span>
          </div>
          <div className="todo-progress"><div className="todo-progress-fill" style={{ width: `${tool.progress.total ? Math.round(tool.progress.current / tool.progress.total * 100) : 0}%` }} /></div>
        </div>
      )}
      {open && tool.output && (tool.name === 'read_file'
        ? <NumberedOutput text={tool.output} />
        : tool.name === 'git_diff'
          ? <GitDiffOutput text={tool.output} />
          : <ToolOutputText text={tool.output} className={'tool-output' + (tool.name === 'render_mermaid' ? ' tool-mermaid-output' : '')} />)}
    </div>
  );
}

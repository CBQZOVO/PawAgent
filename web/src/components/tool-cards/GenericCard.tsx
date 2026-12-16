import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import type { CardProps, ToolCardMeta } from './types';
import { TOOL_ICONS, ToolOutputText, ToolStatusDot } from './shared';
import { extractErrorSnippet } from '../../lib/tool-execution';

export const cardMeta: ToolCardMeta = { name: 'generic', order: 1000, matches: () => true };

/** 兜底卡片：read_file / 各类 git 工具 / MCP 工具等 */
export default function GenericCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(tool.name === 'render_mermaid');
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  const failed = tool.ok === false || interrupted;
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
      {!open && failed && (
        <div className="tool-error-preview" onClick={() => setOpen(true)}>
          <span className="tool-error-preview-text">
            {interrupted ? '已停止（未收到执行结果）' : extractErrorSnippet(tool.output)}
          </span>
          <span className="tool-error-preview-link">查看详情</span>
        </div>
      )}
      {tool.progress && (
        <div className="tool-progress-wrap">
          <div className="tool-progress-label">
            <span>{tool.progress.label}</span>
            <span>{tool.progress.current}/{tool.progress.total}</span>
          </div>
          <div className="todo-progress"><div className={'todo-progress-fill' + (done && tool.ok !== false ? ' is-done' : '')} style={{ width: `${tool.progress.total ? Math.round(tool.progress.current / tool.progress.total * 100) : 0}%` }} /></div>
        </div>
      )}
      {open && tool.output && (
        <ToolOutputText
          text={tool.output}
          allowMarkdown
          className={'tool-output' + (tool.name === 'render_mermaid' ? ' tool-mermaid-output' : '')}
        />
      )}
    </div>
  );
}

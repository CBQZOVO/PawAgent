import { useState } from 'react';
import { ChevronDown, Plug } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';
import { extractErrorSnippet } from '../../lib/tool-execution';

/** MCP 工具的命名规范是 `<服务名>__<工具名>`（见 server/src/mcp.ts 的 prefix） */
export function splitMcpToolName(name: string): { server: string; tool: string } | null {
  const sep = name.indexOf('__');
  if (sep <= 0 || sep + 2 >= name.length) return null;
  return { server: name.slice(0, sep), tool: name.slice(sep + 2) };
}

export const cardMeta: ToolCardMeta = {
  name: 'mcp',
  order: 95,
  matches: (tool) => splitMcpToolName(tool.name) !== null,
};

/**
 * MCP 工具卡片：在工具条上标出「这是哪个 MCP 服务干的」，
 * 和 load_skill 卡片标「技能 + 技能名」一个路子——否则一长串 tfs__xxx 看不出出处。
 */
export default function McpCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  const failed = tool.ok === false || interrupted;
  const split = splitMcpToolName(tool.name);

  return (
    // 不要用 .mcp-card：该类名已被 McpPage 服务网格卡片占用（带 padding: 15px 16px + 白色底），会给工具卡包出一圈白边
    <div className={'tool-card mcp-tool-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Plug size={13} className="mcp-icon" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {split && <span className="mcp-server-pill" title={`MCP 服务：${split.server}`}>{split.server}</span>}
        <span className="tool-name">{split ? split.tool : tool.name}</span>
        <span className="simple-badge is-mcp">MCP</span>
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
      {open && tool.output && (
        <ToolOutputText text={tool.output} allowMarkdown className="tool-output" />
      )}
    </div>
  );
}

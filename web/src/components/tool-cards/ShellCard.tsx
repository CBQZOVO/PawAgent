import { useState } from 'react';
import { Check, ChevronDown, Copy, Terminal } from 'lucide-react';
import type { CardProps, ToolCardMeta } from './types';
import { LoadingDots, SHELL_TOOLS, shellCommand, shellPreview, ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'shell',
  order: 20,
  matches: (tool) => SHELL_TOOLS.has(tool.name),
};

/** run_command 等 shell 工具：头部常驻摘要，命令和结果放展开区 */
export default function ShellCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(true);
  const [cmdCopied, setCmdCopied] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  const command = shellCommand(tool);
  const preview = shellPreview(tool);

  return (
    <div className={'tool-card shell-card' + (open ? ' open' : '')}>
      <div className="shell-head">
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Terminal size={14} className="search-globe" />
        <span className="tool-title" title={preview}>{preview}</span>
        {command && (
          <button className="shell-copy" title={cmdCopied ? '已复制' : '复制命令'}
            onClick={() => void navigator.clipboard.writeText(command)
              .then(() => { setCmdCopied(true); window.setTimeout(() => setCmdCopied(false), 1200); })
              .catch(() => {})}>
            {cmdCopied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
        <button className="shell-toggle" title={open ? '收起详情' : '查看详情'}
          onClick={() => setOpen((v) => !v)}>
          <ChevronDown size={13} className={open ? 'rot' : ''} />
        </button>
      </div>
      {open && (
        <div className="shell-body">
          {command && (
            <div className="shell-cmd-wrap">
              <span className="shell-prompt" aria-hidden="true">$</span>
              <pre className="shell-command-block">{command}</pre>
            </div>
          )}
          {running
            ? <div className="shell-loading"><LoadingDots /> 执行中…</div>
            : interrupted
              ? <div className="shell-loading stopped-hint">已停止（未收到执行结果）</div>
              : <ToolOutputText
                text={tool.output || '（无输出）'}
                className={'tool-output shell-output' + (tool.ok === false ? ' shell-error' : '')}
              />}
        </div>
      )}
    </div>
  );
}

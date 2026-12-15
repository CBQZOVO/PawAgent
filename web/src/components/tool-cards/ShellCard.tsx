import { useState } from 'react';
import { Check, ChevronDown, Copy, Terminal } from 'lucide-react';
import type { CardProps, ToolCardMeta } from './types';
import { LoadingDots, SHELL_TOOLS, shellCommand, shellPreview, ToolOutputText, ToolStatusDot } from './shared';
import { extractErrorSnippet, hasRichExecutionOutput, resolveExecutionCardOpen } from '../../lib/tool-execution';

export const cardMeta: ToolCardMeta = {
  name: 'shell',
  order: 20,
  matches: (tool) => SHELL_TOOLS.has(tool.name),
};

/** run_command 等 shell 工具：运行中/失败/含结构化成果默认展开，普通成功收起为单行摘要，尊重用户手动切换 */
export default function ShellCard({ tool, busy, stopped }: CardProps) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [cmdCopied, setCmdCopied] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  const failed = tool.ok === false || interrupted;
  const open = resolveExecutionCardOpen(userOpen, {
    running,
    failed,
    hasRichResult: done && !failed && hasRichExecutionOutput(tool.output),
  });
  const command = shellCommand(tool);
  const preview = shellPreview(tool);
  const toggle = () => setUserOpen(!open);

  return (
    <div className={'tool-card shell-card' + (open ? ' open' : '')}>
      <div className="shell-head" onClick={toggle}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Terminal size={14} className="search-globe" />
        <span className="tool-title" title={preview}>{preview}</span>
        {command && (
          <button
            type="button"
            className="shell-copy"
            title={cmdCopied ? '已复制' : '复制命令'}
            onClick={(e) => {
              e.stopPropagation();
              void navigator.clipboard.writeText(command)
                .then(() => { setCmdCopied(true); window.setTimeout(() => setCmdCopied(false), 1200); })
                .catch(() => {});
            }}
          >
            {cmdCopied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
        <button
          type="button"
          className="shell-toggle"
          title={open ? '收起详情' : '查看详情'}
          onClick={(e) => { e.stopPropagation(); toggle(); }}
        >
          <ChevronDown size={13} className={open ? 'rot' : ''} />
        </button>
      </div>
      {!open && failed && (
        <div className="tool-error-preview" onClick={toggle}>
          <span className="tool-error-preview-text">
            {interrupted ? '已停止（未收到执行结果）' : extractErrorSnippet(tool.output)}
          </span>
          <span className="tool-error-preview-link">查看完整输出</span>
        </div>
      )}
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

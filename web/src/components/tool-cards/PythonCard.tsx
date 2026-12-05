import { useState } from 'react';
import { Check, ChevronDown, Code2, Copy } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { normalizePythonCode, tokenizePythonLine } from '../../lib/python-highlight';
import type { CardProps, ToolCardMeta } from './types';
import { LoadingDots, ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'python',
  order: 21,
  toolNames: ['run_python'],
};

function PythonLine({ text }: { text: string }) {
  if (!text) return <>&nbsp;</>;
  const tokens = tokenizePythonLine(text);
  return (
    <>
      {tokens.map((tok, i) =>
        tok.type === 'plain'
          ? <span key={i}>{tok.text}</span>
          : <span key={i} className={'ptok-' + tok.type}>{tok.text}</span>,
      )}
    </>
  );
}

/** run_python 专用卡片：带行号与语法高亮的 Python 代码区 + 独立输出区 + 一键复制代码 */
export default function PythonCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState(false);

  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const code = typeof tool.args?.code === 'string' ? normalizePythonCode(tool.args.code) : '';
  const cwd = typeof tool.args?.cwd === 'string' && tool.args.cwd.trim() ? tool.args.cwd.trim() : '';
  const argv = Array.isArray(tool.args?.args) ? tool.args.args.map(String) : [];
  const title = toolStepSummary(tool.name, tool.args, tool.summary);
  const codeLines = code ? code.split('\n') : [];

  return (
    <div className={'tool-card shell-card py-card' + (open ? ' open' : '')}>
      <div className="shell-head">
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Code2 size={14} className="py-icon" />
        <span className="tool-title" title={title}>{title}</span>
        <span className="py-badge">Python</span>
        {code && (
          <button
            className="shell-copy"
            title={copied ? '已复制' : '复制 Python 代码'}
            onClick={() => void navigator.clipboard.writeText(code)
              .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); })
              .catch(() => {})}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
        <button
          className="shell-toggle"
          title={open ? '收起详情' : '查看详情'}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown size={13} className={open ? 'rot' : ''} />
        </button>
      </div>

      {open && (
        <div className="shell-body">
          {(cwd || argv.length > 0) && (
            <div className="py-meta-strip">
              {cwd && (
                <span className="py-meta-chip" title={cwd}>
                  <span className="py-meta-k">cwd</span>
                  <code>{cwd}</code>
                </span>
              )}
              {argv.length > 0 && (
                <span className="py-meta-chip" title={argv.join(' ')}>
                  <span className="py-meta-k">args</span>
                  <code>{argv.join(' ')}</code>
                </span>
              )}
            </div>
          )}

          {codeLines.length > 0 && (
            <div className="py-code-block">
              <div className="py-code-table">
                {codeLines.map((line, i) => (
                  <div className="py-code-line" key={i}>
                    <span className="py-ln">{i + 1}</span>
                    <span className="py-code-text"><PythonLine text={line} /></span>
                  </div>
                ))}
              </div>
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

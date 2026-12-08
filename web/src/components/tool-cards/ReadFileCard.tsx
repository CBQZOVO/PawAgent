import { useMemo, useState } from 'react';
import { Check, ChevronDown, Copy, ExternalLink, FileText } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { shortenDirPath } from '../../lib/search-content';
import { codeLangOf, tokenizeCodeLine } from '../../lib/code-highlight';
import type { CardProps, ToolCardMeta } from './types';
import { ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'read-file',
  order: 63,
  toolNames: ['read_file'],
};

interface ParsedCodeLine {
  ln: string;
  text: string;
}

/** 按语言着色的代码行；lang 未知时退回纯文本（着色调色板复用 jtok-*） */
function CodeLineText({ text, lang }: { text: string; lang?: string }) {
  if (!text) return <>&nbsp;</>;
  if (!lang) return <>{text}</>;
  const tokens = tokenizeCodeLine(text, lang);
  if (!tokens) return <>{text}</>;
  return (
    <>
      {tokens.map((tok, i) =>
        tok.type === 'plain'
          ? <span key={i}>{tok.text}</span>
          : <span key={i} className={'jtok-' + tok.type}>{tok.text}</span>,
      )}
    </>
  );
}

function parseReadFileLines(text: string): { lines: ParsedCodeLine[]; firstLn?: number; lastLn?: number } {
  const raw = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  let firstLn: number | undefined;
  let lastLn: number | undefined;
  const lines = raw.map((line) => {
    const m = /^(\d+)\t([\s\S]*)$/.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (firstLn === undefined) firstLn = n;
      lastLn = n;
      return { ln: m[1], text: m[2] };
    }
    return { ln: '', text: line };
  });
  return { lines, firstLn, lastLn };
}

/** read_file 专用卡片：文件路径栏（可点击预览）+ 行范围徽标 + 一键复制 + 整洁代码行 */
export default function ReadFileCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const rawPath = typeof tool.args?.path === 'string' ? tool.args.path.trim() : '';
  const normPath = rawPath.replace(/\\/g, '/');
  const slashIdx = normPath.lastIndexOf('/');
  const fileName = slashIdx >= 0 ? normPath.slice(slashIdx + 1) : normPath;
  const dirDisplay = slashIdx > 0 ? shortenDirPath(normPath.slice(0, slashIdx)) : '';
  const codeLang = codeLangOf(fileName);

  const parsed = useMemo(
    () => (tool.output ? parseReadFileLines(tool.output) : null),
    [tool.output],
  );

  const rangeBadge = parsed?.firstLn !== undefined && parsed?.lastLn !== undefined
    ? `L${parsed.firstLn}–${parsed.lastLn}`
    : parsed
      ? `${parsed.lines.length} 行`
      : null;

  const handleCopy = () => {
    if (!parsed) return;
    const plain = parsed.lines.map((l) => l.text).join('\n');
    void navigator.clipboard.writeText(plain)
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); })
      .catch(() => {});
  };

  return (
    <div className={'tool-card rf-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <FileText size={13} className="search-globe" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {rangeBadge && <span className="tc-stat-pill">{rangeBadge}</span>}
        <span className="tool-name">read_file</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && parsed && (
        <div className="tool-output rf-output">
          <div className="rf-meta-bar">
            <div className="rf-meta-path" title={rawPath}>
              {fileName && <span className="rf-file-name">{fileName}</span>}
              {dirDisplay && <span className="rf-file-dir">{dirDisplay}</span>}
            </div>
            <div className="rf-meta-actions">
              {rawPath && onPreviewFile && (
                <button
                  type="button"
                  className="tc-mini-btn"
                  onClick={() => onPreviewFile(rawPath)}
                  title={`在右侧打开 ${rawPath}`}
                >
                  <ExternalLink size={11} /> 预览
                </button>
              )}
              <button
                type="button"
                className="tc-mini-btn"
                onClick={handleCopy}
                title={copied ? '已复制' : '复制内容'}
              >
                {copied ? <Check size={11} /> : <Copy size={11} />}
                {copied ? '已复制' : '复制'}
              </button>
            </div>
          </div>

          <div className="rf-code-scroll">
            <div className="rf-code-table">
              {parsed.lines.map((line, i) => (
                <div className="rf-code-line" key={i}>
                  <span className="rf-ln">{line.ln}</span>
                  <span className="rf-text"><CodeLineText text={line.text} lang={codeLang} /></span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

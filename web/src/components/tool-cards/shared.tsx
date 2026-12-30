import { useState } from 'react';
import { Brain, Camera, Check, Code2, Copy, Database, FileCode2, FileDiff, FilePlus2, FileSearch, FileText, GitBranch, GitCommit, Globe2, History, ScrollText, SlidersHorizontal, Table2, Terminal, Trash2 } from 'lucide-react';
import type { ToolView } from '@paw/shared';
import { parseUnifiedDiff, type DiffLine } from '../../lib/diff';
import { containsMermaidBlock } from '../../lib/markdown-mermaid';
import { hasAnsi, parseAnsi } from '../../lib/ansi';
import { looksLikeRichMarkdown, tokenizeJsonLine, tryFormatJson } from '../../lib/format-output';
import { parseCliFixedTable } from '../../lib/extra-cards';
import Markdown from '../Markdown';

/** 状态点：done / running / interrupted 三种状态共用一套圆点 */
export function ToolStatusDot({ ok, done, running, interrupted }: {
  ok?: boolean;
  done: boolean;
  running: boolean;
  interrupted?: boolean;
}) {
  const failed = ok === false || interrupted;
  const cls = failed ? ' fail' : done ? ' ok' : '';
  const inner = done ? (ok ? <Check size={11} /> : '!') : running ? <LoadingDots light /> : '!';
  return <span className={'tool-dot' + cls}>{inner}</span>;
}

export function LoadingDots({ light }: { light?: boolean }) {
  return <span className={'loading-dots' + (light ? ' loading-dots-light' : '')} aria-label="执行中"><i /><i /><i /></span>;
}

/**
 * 格式化并高亮展示 JSON 工具输出（如 MCP / call_api / 结构化查询结果）
 */
export function JsonOutput({ formatted, className }: { formatted: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const lines = formatted.split('\n');
  return (
    <div className={'tool-output json-output ' + (className || '')}>
      <div className="json-bar">
        <span className="json-badge">JSON</span>
        <span className="json-lines-count">{lines.length} 行</span>
        <button
          type="button"
          className="tc-mini-btn"
          onClick={() => void navigator.clipboard.writeText(formatted)
            .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); })
            .catch(() => {})}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <div className="json-scroll">
        <div className="json-table">
          {lines.map((line, i) => (
            <div className="json-line" key={i}>
              {tokenizeJsonLine(line).map((tok, j) =>
                tok.type === 'punct'
                  ? <span key={j} className="jso-punct">{tok.text}</span>
                  : <span key={j} className={'jso-' + tok.type}>{tok.text}</span>,
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * 工具输出渲染：
 * - 含完整 mermaid 代码块或（启用 allowMarkdown 时）富 Markdown 结构 → Markdown 排版
 * - 合法 JSON 对象/数组 → 缩进美化 + 语法着色
 * - 其余输出保持等宽纯文本（支持 ANSI 颜色码）
 */
export function ToolOutputText({
  text,
  className,
  allowMarkdown = false,
}: {
  text: string;
  className: string;
  allowMarkdown?: boolean;
}) {
  if (containsMermaidBlock(text)) {
    return <div className={`${className} tool-markdown`}><Markdown>{text}</Markdown></div>;
  }
  const formattedJson = tryFormatJson(text);
  if (formattedJson) {
    return <JsonOutput formatted={formattedJson} />;
  }
  const cliTable = parseCliFixedTable(text);
  if (cliTable) {
    return (
      <div className="tool-output cli-table-wrap">
        <table className="cli-table">
          <thead>
            <tr>
              {cliTable.headers.map((h, i) => <th key={i}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {cliTable.rows.map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => <td key={ci} title={cell}>{cell || '—'}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (allowMarkdown && looksLikeRichMarkdown(text)) {
    return <div className={`${className} tool-markdown`}><Markdown>{text}</Markdown></div>;
  }
  // shell 输出可能带 ANSI 颜色码，渲染成带样式的 span，否则会看到 \x1b[1;31m 乱码
  if (hasAnsi(text)) {
    return <pre className={className}>{parseAnsi(text).map((seg, i) => (
      <span key={i} className={seg.cls} style={{ color: seg.color, backgroundColor: seg.bg }}>{seg.text}</span>
    ))}</pre>;
  }
  return <pre className={className}>{text}</pre>;
}

/** read_file 的输出是「行号\t代码」，拆成两列避免 tab 把行号撑远 */
export function NumberedOutput({ text }: { text: string }) {
  return (
    <pre className="tool-output code-lines">
      {text.split('\n').map((line, i) => {
        const m = /^(\d+)\t([\s\S]*)$/.exec(line);
        return (
          <div className="code-line" key={i}>
            <span className="code-ln">{m ? m[1] : ''}</span>
            <span className="code-text">{m ? m[2] : line}</span>
          </div>
        );
      })}
    </pre>
  );
}

/** git_diff 输出是 unified diff：按行着色，文件头和 @@ 单独用弱化样式 */
export function GitDiffOutput({ text }: { text: string }) {
  const diff = parseUnifiedDiff(text);
  if (!diff.isDiff) return <ToolOutputText text={text} className="tool-output git-diff-output" />;
  return (
    <div className="tool-output git-diff-output">
      {diff.lines.map((line, i) => (
        <div key={i} className={'diff-line diff-' + line.type}>
          {line.type === 'add' || line.type === 'del' || line.type === 'same' ? (
            <>
              <span className="diff-mark">{line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}</span>
              <span className="diff-text">{line.text || ' '}</span>
            </>
          ) : (
            <span className="diff-text">{line.text}</span>
          )}
        </div>
      ))}
    </div>
  );
}

export function resultHost(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

import { SHELL_TOOL_NAMES } from '../../lib/tool-execution';

/** 按用户所说「bash/Shell 执行」：命令在卡片头、结果在卡片体 */
export const SHELL_TOOLS = new Set<string>(SHELL_TOOL_NAMES);

export function shellCommand(tool: ToolView): string {
  for (const key of ['cmd', 'command', 'script']) {
    const v = tool.args?.[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

/** 卡片头只显示一行摘要：优先用模型给的 purpose，否则从命令首行提取 */
export function shellPreview(tool: ToolView): string {
  const summary = tool.summary?.trim().replace(/\s+/g, ' ');
  if (summary && summary !== tool.name) return summary;
  const firstLine = shellCommand(tool).split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  return firstLine ? `执行命令：${firstLine}` : tool.name;
}

/** 工具名 → 图标（一眼分清读/写/跑/查） */
export const TOOL_ICONS: Record<string, typeof FileText> = {
  read_file: FileText,
  read_log: ScrollText,
  write_file: FilePlus2,
  edit_file: FileDiff,
  delete_file: Trash2,
  run_command: Terminal,
  run_python: Code2,
  run_powershell: Terminal,
  sql_query: Database,
  render_table: Table2,
  get_terminal_output: Terminal,
  kill_job: Terminal,
  list_jobs: Terminal,
  web_fetch: Globe2,
  open_browser: Globe2,
  browser_snapshot: Globe2,
  browser_screenshot: Camera,
  browser_act: Globe2,
  browser_network: Globe2,
  browser_console: Globe2,
  browser_intercept: SlidersHorizontal,
  memory_save: Brain,
  memory_search: Brain,
  memory_delete: Brain,
  git_status: GitBranch,
  git_diff: GitBranch,
  git_log: GitBranch,
  git_commit: GitCommit,
  git_branch: GitBranch,
  git_stash: GitBranch,
  git_push: GitCommit,
  git_revert: GitCommit,
  list_dir: FileText,
  search_file: FileText,
  search_content: FileSearch,
  java_decompile: FileCode2,
  search_parent_session: History,
};

/** diff 行数太多时截断，避免一张卡片撑爆聊天区 */
export function showDiffLines(lines: DiffLine[]): DiffLine[] {
  const MAX_LINES = 30;
  if (lines.length <= MAX_LINES) return lines;
  return [
    ...lines.slice(0, 15),
    { type: 'same', text: `… 省略 ${lines.length - MAX_LINES} 行 …` },
    ...lines.slice(-15),
  ];
}

import { useMemo, useState } from 'react';
import { Archive, Check, ChevronDown, Copy, FileText, Folder } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseArchiveListOutput, parseArchiveReadOutput } from '../../lib/extra-cards';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'archive',
  order: 56,
  toolNames: ['archive_list', 'archive_read', 'archive_search', 'archive_extract'],
};

/** archive_list / archive_read / archive_extract 专用卡片 */
export default function ArchiveCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const listParsed = useMemo(
    () => (tool.name === 'archive_list' && tool.output ? parseArchiveListOutput(tool.output) : null),
    [tool.name, tool.output],
  );
  const readParsed = useMemo(
    () => (tool.name === 'archive_read' && tool.output ? parseArchiveReadOutput(tool.output) : null),
    [tool.name, tool.output],
  );

  const pill = listParsed
    ? `${listParsed.entries.length} 项`
    : readParsed?.sizeLabel || null;

  return (
    <div className={'tool-card arc-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Archive size={13} className="arc-icon" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {pill && <span className="tc-stat-pill">{pill}</span>}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        listParsed ? (
          <div className="tool-output fl-output">
            <div className="fl-meta-bar" title={listParsed.archivePath}>
              <Archive size={12} className="arc-icon" />
              <span className="rf-file-name">{listParsed.archiveName}</span>
              {listParsed.summary && <span className="fl-meta-stat">{listParsed.summary}</span>}
            </div>
            <div className="fl-list">
              {listParsed.entries.map((entry, i) => (
                <div className="fl-row" key={i} title={entry.path}>
                  {entry.isDir
                    ? <Folder size={13} className="fl-icon is-dir" />
                    : <FileText size={13} className="fl-icon is-file" />}
                  <span className={'fl-name' + (entry.isDir ? ' is-dir' : '')}>{entry.name}</span>
                  {entry.dir && <span className="fl-dir">{entry.dir}</span>}
                  {entry.size && <span className="fl-size">{entry.size}</span>}
                </div>
              ))}
            </div>
          </div>
        ) : readParsed ? (
          <div className="tool-output rf-output">
            <div className="rf-meta-bar">
              <div className="rf-meta-path" title={`${readParsed.archivePath} ! ${readParsed.entryPath}`}>
                <span className="rf-file-name">{readParsed.entryPath}</span>
                <span className="jd-jar-chip">{readParsed.archiveName}</span>
              </div>
              <div className="rf-meta-actions">
                <button
                  type="button"
                  className="tc-mini-btn"
                  onClick={() => void navigator.clipboard.writeText(readParsed.body)
                    .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); })
                    .catch(() => {})}
                >
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
            </div>
            <ToolOutputText text={readParsed.body} className="tool-output arc-read-body" />
          </div>
        ) : (
          <ToolOutputText text={tool.output} className="tool-output" />
        )
      )}
    </div>
  );
}

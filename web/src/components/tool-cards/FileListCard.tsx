import { useMemo, useState } from 'react';
import { ChevronDown, FileText, Folder, FolderOpen, Search } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseFileListOutput } from '../../lib/file-list';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'file-list',
  order: 62,
  toolNames: ['list_dir', 'search_file'],
};

/** list_dir / search_file 专用卡片：目录与文件图标分层、去掉重复前缀、友好文件体积、可点击预览 */
export default function FileListCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const [open, setOpen] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const isListDir = tool.name === 'list_dir';
  const rootArg = typeof tool.args?.path === 'string' ? tool.args.path : undefined;

  const parsed = useMemo(
    () => (tool.output ? parseFileListOutput(isListDir ? 'list_dir' : 'search_file', tool.output, rootArg) : null),
    [tool.output, isListDir, rootArg],
  );

  const countPill = parsed
    ? (isListDir
      ? [
          parsed.dirCount ? `${parsed.dirCount} 目录` : '',
          parsed.fileCount ? `${parsed.fileCount} 文件` : '',
        ].filter(Boolean).join(' · ')
      : `${parsed.entries.length} 个文件`)
    : null;

  return (
    <div className={'tool-card fl-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        {isListDir
          ? <FolderOpen size={13} className="search-globe" />
          : <Search size={13} className="search-globe" />}
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {countPill && <span className="tc-stat-pill">{countPill}</span>}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        !parsed ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output fl-output">
            {parsed.rootDisplay && (
              <div className="fl-meta-bar" title={rootArg || parsed.rootDisplay}>
                <Folder size={12} className="fl-meta-icon" />
                <span className="fl-root-path">{parsed.rootDisplay}</span>
                {countPill && <span className="fl-meta-stat">{countPill}</span>}
              </div>
            )}

            <div className="fl-list">
              {parsed.entries.map((entry) => {
                const clickable = !entry.isDir && !!onPreviewFile;
                const inner = (
                  <>
                    {entry.isDir
                      ? <Folder size={13} className="fl-icon is-dir" />
                      : <FileText size={13} className="fl-icon is-file" />}
                    <span className={'fl-name' + (entry.isDir ? ' is-dir' : '')}>{entry.name}</span>
                    {entry.dirDisplay && <span className="fl-dir">{entry.dirDisplay}</span>}
                    {entry.sizeLabel && <span className="fl-size">{entry.sizeLabel}</span>}
                  </>
                );
                return clickable ? (
                  <button
                    type="button"
                    key={entry.fullPath}
                    className="fl-row is-clickable"
                    title={`打开 ${entry.fullPath}`}
                    onClick={() => onPreviewFile(entry.fullPath)}
                  >
                    {inner}
                  </button>
                ) : (
                  <div key={entry.fullPath} className="fl-row" title={entry.fullPath}>
                    {inner}
                  </div>
                );
              })}
            </div>

            {parsed.truncatedNote && (
              <div className="fl-footer-note">{parsed.truncatedNote}</div>
            )}
          </div>
        )
      )}
    </div>
  );
}

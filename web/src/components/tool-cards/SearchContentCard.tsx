import { useMemo, useState } from 'react';
import { ChevronDown, FileSearch, FileText } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseSearchContentOutput, splitMatchHighlights } from '../../lib/search-content';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'search-content',
  order: 65,
  toolNames: ['search_content'],
};

/** search_content 专用卡片：按文件分组、路径折叠缩短、命中行与上下文行分层、匹配词高亮 */
export default function SearchContentCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const [open, setOpen] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const pattern = typeof tool.args?.pattern === 'string' ? tool.args.pattern : '';
  const glob = typeof tool.args?.glob === 'string' ? tool.args.glob : '';
  const searchRoot = typeof tool.args?.path === 'string' ? tool.args.path : undefined;
  const caseSensitive = tool.args?.case_sensitive === true;

  const parsed = useMemo(
    () => (tool.output ? parseSearchContentOutput(tool.output, searchRoot) : null),
    [tool.output, searchRoot],
  );

  const statBadge = parsed
    ? (parsed.files.length > 1
      ? `${parsed.totalMatches} 处 · ${parsed.files.length} 文件`
      : `${parsed.totalMatches} 处`)
    : null;

  return (
    <div className={'tool-card sc-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <FileSearch size={13} className="search-globe" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {statBadge && <span className="sc-stat-pill">{statBadge}</span>}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        !parsed ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output search-content-output">
            {(pattern || glob) && (
              <div className="sc-meta-bar">
                {pattern && (
                  <span className="sc-meta-chip" title={`匹配模式：${pattern}`}>
                    <span className="sc-meta-label">模式</span>
                    <code>{pattern}</code>
                  </span>
                )}
                {glob && (
                  <span className="sc-meta-chip" title={`文件过滤：${glob}`}>
                    <span className="sc-meta-label">过滤</span>
                    <code>{glob}</code>
                  </span>
                )}
                <span className="sc-meta-summary">
                  {parsed.totalMatches} 处命中 · {parsed.files.length} 个文件
                </span>
              </div>
            )}

            <div className="sc-files">
              {parsed.files.map((file) => (
                <div className="sc-file" key={file.filePath}>
                  <div className="sc-file-head" title={file.filePath}>
                    <FileText size={12} className="sc-file-icon" />
                    {onPreviewFile ? (
                      <button
                        type="button"
                        className="sc-file-btn"
                        onClick={() => onPreviewFile(file.filePath)}
                        title={`打开 ${file.filePath}`}
                      >
                        <span className="sc-file-name">{file.fileName}</span>
                        {file.dirDisplay && <span className="sc-file-dir">{file.dirDisplay}</span>}
                      </button>
                    ) : (
                      <span className="sc-file-label">
                        <span className="sc-file-name">{file.fileName}</span>
                        {file.dirDisplay && <span className="sc-file-dir">{file.dirDisplay}</span>}
                      </span>
                    )}
                    <span className="sc-file-count">{file.matchCount}</span>
                  </div>

                  <div className="sc-hunks">
                    {file.hunks.map((hunk, hi) => (
                      <div className="sc-hunk" key={hi}>
                        {hi > 0 && <div className="sc-hunk-sep" aria-hidden="true"><span>···</span></div>}
                        {hunk.map((line, li) => (
                          <div
                            className={'sc-line' + (line.isMatch ? ' is-match' : ' is-ctx')}
                            key={`${line.lineNo}-${li}`}
                          >
                            <span className="sc-ln">{line.lineNo}</span>
                            <span className="sc-text">
                              {line.isMatch && pattern ? (
                                splitMatchHighlights(line.text, pattern, caseSensitive).map((seg, si) =>
                                  seg.hit
                                    ? <mark className="sc-hl" key={si}>{seg.text}</mark>
                                    : <span key={si}>{seg.text}</span>,
                                )
                              ) : (line.text || ' ')}
                            </span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {parsed.truncatedNote && (
              <div className="sc-footer-note">{parsed.truncatedNote}</div>
            )}
          </div>
        )
      )}
    </div>
  );
}

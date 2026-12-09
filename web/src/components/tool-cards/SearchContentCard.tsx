import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileSearch, FileText } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseSearchContentOutput, splitMatchHighlights, type SearchContentMode } from '../../lib/search-content';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'search-content',
  order: 65,
  toolNames: ['search_content'],
};

/** search_content 专用卡片：按文件分组、路径折叠缩短、命中行与上下文行分层、匹配词高亮，兼容 files_with_matches/count */
export default function SearchContentCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const [open, setOpen] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const pattern = typeof tool.args?.pattern === 'string' ? tool.args.pattern : '';
  const glob = typeof tool.args?.glob === 'string' ? tool.args.glob : '';
  const excludeGlob = typeof tool.args?.exclude_glob === 'string' ? tool.args.exclude_glob : '';
  const searchRoot = typeof tool.args?.path === 'string' ? tool.args.path : undefined;
  const caseSensitive = tool.args?.case_sensitive === true;
  const fixedStrings = tool.args?.fixed_strings === true;
  const multiline = tool.args?.multiline === true;
  const contextLines = typeof tool.args?.context_lines === 'number' && tool.args.context_lines > 0
    ? Math.floor(tool.args.context_lines)
    : 0;
  const outputMode: SearchContentMode | undefined =
    tool.args?.output_mode === 'files_with_matches' || tool.args?.output_mode === 'count' || tool.args?.output_mode === 'content'
      ? tool.args.output_mode
      : undefined;

  const parsed = useMemo(
    () => (tool.output ? parseSearchContentOutput(tool.output, searchRoot, outputMode) : null),
    [tool.output, searchRoot, outputMode],
  );

  const statBadge = parsed
    ? (parsed.mode === 'files_with_matches'
      ? `${parsed.files.length} 个文件`
      : parsed.files.length > 1
        ? `${parsed.totalMatches} 处 · ${parsed.files.length} 文件`
        : `${parsed.totalMatches} 处`)
    : null;

  const flags: string[] = [];
  if (fixedStrings) flags.push('字面量');
  if (caseSensitive) flags.push('区分大小写');
  if (multiline) flags.push('多行');
  if (contextLines > 0) flags.push(`上下文 ±${contextLines}`);
  if (parsed?.mode === 'files_with_matches') flags.push('仅文件');
  else if (parsed?.mode === 'count') flags.push('计数');

  const toggleFile = (filePath: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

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
            {(pattern || glob || excludeGlob || flags.length > 0) && (
              <div className="sc-meta-bar">
                {pattern && (
                  <span className="sc-meta-chip" title={`匹配模式：${pattern}`}>
                    <span className="sc-meta-label">{fixedStrings ? '文本' : '模式'}</span>
                    <code>{pattern}</code>
                  </span>
                )}
                {glob && (
                  <span className="sc-meta-chip" title={`文件过滤：${glob}`}>
                    <span className="sc-meta-label">过滤</span>
                    <code>{glob}</code>
                  </span>
                )}
                {excludeGlob && (
                  <span className="sc-meta-chip" title={`排除：${excludeGlob}`}>
                    <span className="sc-meta-label">排除</span>
                    <code>{excludeGlob}</code>
                  </span>
                )}
                {flags.map((f) => (
                  <span className="sc-flag-pill" key={f}>{f}</span>
                ))}
                <span className="sc-meta-summary">
                  {parsed.mode === 'files_with_matches'
                    ? `${parsed.files.length} 个文件命中`
                    : `${parsed.totalMatches} 处命中 · ${parsed.files.length} 个文件`}
                </span>
              </div>
            )}

            {parsed.mode === 'content' ? (
              <div className="sc-files">
                {parsed.files.map((file) => {
                  const collapsed = collapsedFiles.has(file.filePath);
                  return (
                    <div className="sc-file" key={file.filePath}>
                      <div className="sc-file-head" title={file.filePath}>
                        {parsed.files.length > 1 ? (
                          <button
                            type="button"
                            className="sc-fold-btn"
                            onClick={() => toggleFile(file.filePath)}
                            aria-label={collapsed ? '展开文件命中' : '收起文件命中'}
                          >
                            {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                          </button>
                        ) : (
                          <FileText size={12} className="sc-file-icon" />
                        )}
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

                      {!collapsed && (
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
                                      splitMatchHighlights(line.text, pattern, caseSensitive, fixedStrings).map((seg, si) =>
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
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="sc-compact-list">
                {parsed.files.map((file) => (
                  <div className="sc-compact-row" key={file.filePath} title={file.filePath}>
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
                    {parsed.mode === 'count' && <span className="sc-file-count">{file.matchCount}</span>}
                  </div>
                ))}
              </div>
            )}

            {parsed.truncatedNote && (
              <div className="sc-footer-note">{parsed.truncatedNote}</div>
            )}
          </div>
        )
      )}
    </div>
  );
}

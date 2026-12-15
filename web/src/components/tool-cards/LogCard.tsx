import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, ScrollText, Search, X } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { canPreviewLogFile, filterLogEntries, parseLogPayload, shortLogTime, type LogEntryView } from '../../lib/log-data';
import { shortenDirPath } from '../../lib/search-content';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';
import { resolveExecutionCardOpen } from '../../lib/tool-execution';

export const cardMeta: ToolCardMeta = {
  name: 'log',
  order: 26,
  toolNames: ['read_log'],
};

type FilterTab = 'ALL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG';

/** read_log 专用卡片：彩色日志级别、短类名徽标、关键字与级别筛选、多行异常堆栈折叠 */
export default function LogCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [levelTab, setLevelTab] = useState<FilterTab>('ALL');
  const [query, setQuery] = useState('');
  // 按条目对象记折叠状态：若用过滤后数组的下标做 key，切换级别/关键字筛选后下标会错位到别的日志上
  const [stackOverride, setStackOverride] = useState<Map<LogEntryView, boolean>>(() => new Map());
  const [copied, setCopied] = useState(false);

  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const parsed = useMemo(
    () => (tool.output ? parseLogPayload(tool.output) : null),
    [tool.output],
  );

  const filtered = useMemo(
    () => (parsed ? filterLogEntries(parsed.entries, levelTab, query) : []),
    [parsed, levelTab, query],
  );

  const errCount = (parsed?.counts.ERROR || 0) + (parsed?.counts.FATAL || 0);
  const warnCount = parsed?.counts.WARN || 0;
  const infoCount = parsed?.counts.INFO || 0;
  const debugCount = (parsed?.counts.DEBUG || 0) + (parsed?.counts.TRACE || 0);
  const open = resolveExecutionCardOpen(userOpen, {
    running,
    failed: tool.ok === false || interrupted,
    hasRichResult: errCount > 0,
  });

  const dirDisplay = useMemo(() => {
    if (!parsed?.filePath) return '';
    const norm = parsed.filePath.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    return idx > 0 ? shortenDirPath(norm.slice(0, idx)) : '';
  }, [parsed?.filePath]);

  // 把「结果可能和用户预期不一样」的原因摆到明面上，而不是让人对着看似正确的结果猜
  const footerNotes = useMemo(() => {
    if (!parsed) return [];
    const notes: string[] = [];
    const anchor = parsed.filters?.sinceAnchorDate;
    if (anchor && parsed.filters?.since) {
      notes.push(`since=${parsed.filters.since} 已锚定到日志最后一天 ${anchor}（更早的日期不参与匹配）`);
    }
    if (parsed.filePath && onPreviewFile && !canPreviewLogFile(parsed.sizeBytes)) {
      notes.push(`文件 ${parsed.sizeLabel} 超过预览上限，已隐藏预览（避免把几十万行灌进编辑器）`);
    }
    return notes;
  }, [parsed, onPreviewFile]);

  const handleCopy = () => {
    if (!filtered.length) return;
    const text = filtered.map((e) => {
      const head = [e.ts, e.level !== 'OTHER' ? e.level : '', e.loggerFull || '', e.message].filter(Boolean).join(' ');
      return e.stack?.length ? `${head}\n${e.stack.join('\n')}` : head;
    }).join('\n');
    void navigator.clipboard.writeText(text)
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); })
      .catch(() => {});
  };

  return (
    <div className={'tool-card log-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setUserOpen(!open)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <ScrollText size={13} className="log-icon" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {errCount > 0 && <span className="log-head-pill is-err">{errCount} ERROR</span>}
        {warnCount > 0 && <span className="log-head-pill is-warn">{warnCount} WARN</span>}
        {parsed && errCount === 0 && warnCount === 0 && (
          <span className="tc-stat-pill">{parsed.totalEntries} 条</span>
        )}
        <span className="tool-name">read_log</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        !parsed ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output log-output">
            <div className="log-meta-bar">
              <div className="log-meta-file" title={parsed.filePath}>
                <span className="rf-file-name">{parsed.fileName}</span>
                {dirDisplay && <span className="rf-file-dir">{dirDisplay}</span>}
                <span className="log-meta-sep">·</span>
                <span className="log-meta-info">{parsed.sizeLabel}</span>
                <span className="log-meta-sep">·</span>
                <span className="log-meta-info">{parsed.mtime}</span>
              </div>
              <div className="rf-meta-actions">
                {parsed.filePath && onPreviewFile && canPreviewLogFile(parsed.sizeBytes) && (
                  <button type="button" className="tc-mini-btn" onClick={() => onPreviewFile(parsed.filePath)}>
                    <ExternalLink size={11} /> 预览
                  </button>
                )}
                <button type="button" className="tc-mini-btn" onClick={handleCopy}>
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
            </div>

            <div className="log-toolbar">
              <div className="log-level-tabs">
                {([
                  ['ALL', `全部 ${parsed.totalEntries}`],
                  ['ERROR', `ERROR ${errCount}`],
                  ['WARN', `WARN ${warnCount}`],
                  ['INFO', `INFO ${infoCount}`],
                  ['DEBUG', `DEBUG ${debugCount}`],
                ] as [FilterTab, string][]).map(([key, label]) => {
                  if (key !== 'ALL' && label.endsWith(' 0')) return null;
                  return (
                    <button
                      type="button"
                      key={key}
                      className={'log-tab is-' + key.toLowerCase() + (levelTab === key ? ' active' : '')}
                      onClick={() => setLevelTab(key)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <label className="tbl-search-box log-search">
                <Search size={12} className="tbl-search-icon" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="过滤日志..."
                />
                {query && (
                  <button type="button" className="tbl-search-clear" onClick={() => setQuery('')}>
                    <X size={11} />
                  </button>
                )}
              </label>
            </div>

            {filtered.length === 0 ? (
              <div className="tbl-empty">没有符合当前条件的日志条目</div>
            ) : (
              <div className="log-stream">
                {filtered.map((entry, idx) => {
                  const hasStack = !!entry.stack?.length;
                  const stackOpen = stackOverride.get(entry) ?? (entry.level === 'ERROR' || entry.level === 'FATAL');
                  return (
                    <div className={'log-row lvl-' + entry.level.toLowerCase()} key={idx}>
                      <div className="log-row-main">
                        {entry.ts && (
                          <span className="log-ts" title={entry.ts}>{shortLogTime(entry.ts)}</span>
                        )}
                        {entry.level !== 'OTHER' && (
                          <span className={'log-lvl-badge lvl-' + entry.level.toLowerCase()}>{entry.level}</span>
                        )}
                        {entry.logger && (
                          <span className="log-logger" title={entry.loggerFull}>{entry.logger}</span>
                        )}
                        <span className="log-msg">{entry.message}</span>
                      </div>

                      {hasStack && (
                        <div className="log-stack-wrap">
                          <button
                            type="button"
                            className="log-stack-toggle"
                            onClick={() => setStackOverride((prev) => new Map(prev).set(entry, !stackOpen))}
                          >
                            {stackOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                            <span>异常堆栈 · {entry.stack!.length} 行</span>
                          </button>
                          {stackOpen && (
                            <pre className="log-stack-pre">{entry.stack!.join('\n')}</pre>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {(parsed.truncated || parsed.sampledTail || footerNotes.length > 0) && (
              <div className="sc-footer-note">
                {[
                  ...footerNotes,
                  ...(parsed.sampledTail ? ['文件较大，已从末尾采样读取'] : []),
                  ...(parsed.truncated ? [`仅展示最新 ${parsed.totalEntries} 条（可加大 lines 或配合 level/pattern 精确过滤）`] : []),
                ].join(' · ')}
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

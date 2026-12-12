import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronDown, Copy, Database, Download, Search, Table2, X } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import Select from '../Select';
import {
  cellToText,
  filterAndSortRows,
  parseTablePayload,
  tableToCsv,
  tableToMarkdown,
  type SortDir,
  type TableCell,
} from '../../lib/table-data';
import { tryFormatJson } from '../../lib/format-output';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'table',
  order: 25,
  toolNames: ['render_table', 'sql_query', 'db_schema'],
};

const PAGE_SIZES = [20, 50, 100];

/** 通用结果集表格卡片（render_table / sql_query 共用）：排序、搜索、分页、长单元格/JSON 详情查看、复制与导出 CSV */
export default function TableCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(true);
  const [sqlOpen, setSqlOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>(null);
  const [pageSize, setPageSize] = useState(20);
  const [page, setPage] = useState(0);
  const [copiedMode, setCopiedMode] = useState<'md' | 'csv' | 'sql' | null>(null);
  const [inspected, setInspected] = useState<{ col: string; value: string; isJson: boolean } | null>(null);

  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  const isSql = tool.name === 'sql_query' || tool.name === 'db_schema';

  const parsed = useMemo(
    () => (tool.output ? parseTablePayload(tool.output) : null),
    [tool.output],
  );

  const filteredRows = useMemo(
    () => (parsed ? filterAndSortRows(parsed.rows, query, sortCol, sortDir) : []),
    [parsed, query, sortCol, sortDir],
  );

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = useMemo(
    () => filteredRows.slice(safePage * pageSize, (safePage + 1) * pageSize),
    [filteredRows, safePage, pageSize],
  );

  const handleSort = (colIdx: number) => {
    setPage(0);
    if (sortCol !== colIdx) {
      setSortCol(colIdx);
      setSortDir('asc');
    } else if (sortDir === 'asc') {
      setSortDir('desc');
    } else {
      setSortCol(null);
      setSortDir(null);
    }
  };

  const copyText = (text: string, mode: 'md' | 'csv' | 'sql') => {
    void navigator.clipboard.writeText(text)
      .then(() => { setCopiedMode(mode); window.setTimeout(() => setCopiedMode(null), 1200); })
      .catch(() => {});
  };

  const exportCsv = () => {
    if (!parsed) return;
    const csv = tableToCsv(parsed.columns, filteredRows, true);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(parsed.title || 'query-result').replace(/[\\/:*?"<>|]/g, '_')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const inspectCell = (col: string, val: TableCell) => {
    if (val === null || val === undefined) return;
    const raw = String(val);
    if (raw.length < 36 && !raw.includes('\n')) return;
    const pretty = tryFormatJson(raw);
    setInspected({ col, value: pretty || raw, isJson: !!pretty });
  };

  const title = parsed?.title || toolStepSummary(tool.name, tool.args, tool.summary);

  return (
    <div className={'tool-card tbl-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        {isSql
          ? <Database size={13} className="tbl-icon-sql" />
          : <Table2 size={13} className="search-globe" />}
        <span className="tool-title">{title}</span>
        {parsed && (
          <span className="tc-stat-pill">
            {parsed.rowCount} 行 × {parsed.columns.length} 列
            {parsed.durationMs !== undefined ? ` · ${parsed.durationMs}ms` : ''}
          </span>
        )}
        {parsed?.engine && <span className="tbl-engine-pill">{parsed.engine}</span>}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        !parsed ? (
          <ToolOutputText text={tool.output} className={'tool-output' + (tool.ok === false ? ' shell-error' : '')} />
        ) : (
          <div className="tool-output tbl-output">
            {parsed.sql && (
              <div className="tbl-sql-bar">
                <button type="button" className="tbl-sql-toggle" onClick={() => setSqlOpen((v) => !v)}>
                  <ChevronDown size={12} className={sqlOpen ? 'rot' : ''} />
                  <span className="tbl-sql-label">SQL</span>
                  {parsed.database && <span className="tbl-db-chip">{parsed.database}</span>}
                  {!sqlOpen && <code className="tbl-sql-preview">{parsed.sql.replace(/\s+/g, ' ')}</code>}
                </button>
                <button
                  type="button"
                  className="tc-mini-btn"
                  onClick={() => copyText(parsed.sql!, 'sql')}
                >
                  {copiedMode === 'sql' ? <Check size={11} /> : <Copy size={11} />}
                  {copiedMode === 'sql' ? '已复制' : 'SQL'}
                </button>
              </div>
            )}
            {parsed.sql && sqlOpen && (
              <pre className="tbl-sql-code">{parsed.sql}</pre>
            )}

            <div className="tbl-toolbar">
              <label className="tbl-search-box">
                <Search size={12} className="tbl-search-icon" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setPage(0); }}
                  placeholder="筛选结果..."
                />
                {query && (
                  <button type="button" className="tbl-search-clear" onClick={() => { setQuery(''); setPage(0); }}>
                    <X size={11} />
                  </button>
                )}
              </label>

              <div className="tbl-actions">
                <button
                  type="button"
                  className="tc-mini-btn"
                  onClick={() => copyText(tableToMarkdown(parsed.columns, filteredRows), 'md')}
                >
                  {copiedMode === 'md' ? <Check size={11} /> : <Copy size={11} />}
                  {copiedMode === 'md' ? '已复制' : 'Markdown'}
                </button>
                <button
                  type="button"
                  className="tc-mini-btn"
                  onClick={() => copyText(tableToCsv(parsed.columns, filteredRows), 'csv')}
                >
                  {copiedMode === 'csv' ? <Check size={11} /> : <Copy size={11} />}
                  {copiedMode === 'csv' ? '已复制' : 'CSV'}
                </button>
                <button type="button" className="tc-mini-btn" onClick={exportCsv}>
                  <Download size={11} /> 导出
                </button>
              </div>
            </div>

            {parsed.columns.length === 0 || filteredRows.length === 0 ? (
              <div className="tbl-empty">
                {parsed.rows.length === 0 ? '查询成功，返回 0 行数据' : `未找到包含「${query}」的行`}
              </div>
            ) : (
              <div className="tbl-scroll">
                <table className="tbl-grid">
                  <thead>
                    <tr>
                      <th className="tbl-th-idx">#</th>
                      {parsed.columns.map((col, ci) => (
                        <th key={ci} onClick={() => handleSort(ci)} title={`按 ${col} 排序`}>
                          <div className="tbl-th-inner">
                            <span>{col}</span>
                            {sortCol === ci
                              ? (sortDir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)
                              : <ArrowUpDown size={11} className="tbl-sort-idle" />}
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {pageRows.map((row, ri) => (
                      <tr key={safePage * pageSize + ri}>
                        <td className="tbl-td-idx">{safePage * pageSize + ri + 1}</td>
                        {parsed.columns.map((col, ci) => {
                          const val = row[ci] ?? null;
                          const text = cellToText(val);
                          const isLong = text.length >= 36 || text.includes('\n');
                          return (
                            <td
                              key={ci}
                              className={
                                (typeof val === 'number' ? 'is-num ' : '')
                                + (isLong ? 'is-clickable' : '')
                              }
                              title={isLong ? '点击展开完整内容' : text}
                              onClick={() => isLong && inspectCell(col, val)}
                            >
                              {val === null ? (
                                <span className="tbl-null">NULL</span>
                              ) : typeof val === 'boolean' ? (
                                <span className={'tbl-bool ' + (val ? 'is-true' : 'is-false')}>{String(val)}</span>
                              ) : (
                                <span className="tbl-cell-text">{text}</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {inspected && (
              <div className="tbl-inspector">
                <div className="tbl-inspector-head">
                  <span className="tbl-inspector-col">{inspected.col}</span>
                  {inspected.isJson && <span className="json-badge">JSON</span>}
                  <button type="button" className="tbl-search-clear" onClick={() => setInspected(null)} title="关闭">
                    <X size={12} />
                  </button>
                </div>
                <pre className="tbl-inspector-body">{inspected.value}</pre>
              </div>
            )}

            {(filteredRows.length > PAGE_SIZES[0] || parsed.truncated || parsed.note) && (
              <div className="tbl-footer">
                <div className="tbl-footer-left">
                  {query && <span>筛选后 {filteredRows.length} / {parsed.rows.length} 行</span>}
                  {parsed.truncated && (
                    <span className="tbl-trunc-hint">
                      已截断展示前 {parsed.rowCount} 行{parsed.totalRows ? `（共 ${parsed.totalRows} 行）` : ''}
                    </span>
                  )}
                  {parsed.note && <span className="tbl-note">{parsed.note}</span>}
                </div>

                {filteredRows.length > PAGE_SIZES[0] && (
                  <div className="tbl-pager">
                    <Select
                      size="sm"
                      value={String(pageSize)}
                      onChange={(v) => { setPageSize(Number(v)); setPage(0); }}
                      aria-label="每页行数"
                      menuMinWidth={96}
                      options={PAGE_SIZES.map((n) => ({ value: String(n), label: `${n} 行/页` }))}
                    />
                    <button type="button" disabled={safePage <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
                      上一页
                    </button>
                    <span>{safePage + 1} / {totalPages}</span>
                    <button type="button" disabled={safePage >= totalPages - 1} onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}>
                      下一页
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

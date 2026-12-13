import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import type * as Monaco from 'monaco-editor';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Download,
  Eye,
  KeyRound,
  Loader2,
  MessageSquarePlus,
  Play,
  RefreshCw,
  Search,
  Settings,
  Table2,
  Trash2,
} from 'lucide-react';
import {
  CREDENTIALS_CHANGED,
  executeDbSql,
  getDbColumns,
  getDbDatabases,
  getDbSchemas,
  getDbSources,
  getDbTables,
  testDbSource,
  type DbColumnInfo,
  type DbQueryResult,
  type DbSourceSummary,
  type DbTableInfo,
} from '../api/client';
import { cellToText, filterAndSortRows, tableToCsv, tableToMarkdown, type SortDir } from '../lib/table-data';

interface Props {
  onManageCredentials: () => void;
  onSendToChat: (prompt: string) => void;
}

function quoteIdent(engine: 'postgres' | 'mysql', name: string): string {
  return engine === 'mysql' ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
}

function formatTableRef(engine: 'postgres' | 'mysql', schema: string, table: string): string {
  if (engine === 'postgres' && schema && schema !== 'public') {
    return `${quoteIdent('postgres', schema)}.${quoteIdent('postgres', table)}`;
  }
  return quoteIdent(engine, table);
}

/** 内置数据库浏览器工作台（复用 Paw 凭证管理 + Monaco SQL 编辑器 + 高危 SQL 预检） */
export default function DatabasePage({ onManageCredentials, onSendToChat }: Props) {
  const [sources, setSources] = useState<DbSourceSummary[]>([]);
  const [loadingSources, setLoadingSources] = useState(true);
  const [selectedCode, setSelectedCode] = useState('');
  const [databases, setDatabases] = useState<string[]>([]);
  const [selectedDb, setSelectedDb] = useState('');
  const [schemas, setSchemas] = useState<string[]>([]);
  const [selectedSchema, setSelectedSchema] = useState('');
  const [tables, setTables] = useState<DbTableInfo[]>([]);
  const [loadingTables, setLoadingTables] = useState(false);
  const [tableFilter, setTableFilter] = useState('');
  const [expandedTable, setExpandedTable] = useState<string | null>(null);
  const [columnsMap, setColumnsMap] = useState<Record<string, DbColumnInfo[]>>({});
  const [loadingCols, setLoadingCols] = useState<string | null>(null);

  const [sql, setSql] = useState('-- 选择左侧数据源与表，按 ⌘Enter / Ctrl+Enter 执行查询\nSELECT 1 AS ok;');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [error, setError] = useState('');
  const [testInfo, setTestInfo] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{ sql: string; report: DbQueryResult } | null>(null);

  const [rowQuery, setRowQuery] = useState('');
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>(null);
  const [copiedMd, setCopiedMd] = useState(false);

  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const runRef = useRef<(overrideSql?: string) => void>(() => {});

  const currentSource = useMemo(
    () => sources.find((s) => s.code === selectedCode) ?? null,
    [sources, selectedCode],
  );

  // 加载数据库凭证列表，凭证变化时自动刷新
  const loadSources = useCallback(async () => {
    setLoadingSources(true);
    try {
      const list = await getDbSources();
      setSources(list);
      setSelectedCode((prev) => (prev && list.some((x) => x.code === prev) ? prev : (list[0]?.code ?? '')));
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取数据库凭证失败');
    } finally {
      setLoadingSources(false);
    }
  }, []);

  useEffect(() => {
    void loadSources();
    const onChanged = () => { void loadSources(); };
    window.addEventListener(CREDENTIALS_CHANGED, onChanged);
    return () => window.removeEventListener(CREDENTIALS_CHANGED, onChanged);
  }, [loadSources]);

  // 切换数据源时加载数据库列表
  useEffect(() => {
    if (!selectedCode) {
      setDatabases([]); setSelectedDb(''); setSchemas([]); setSelectedSchema(''); setTables([]);
      return;
    }
    let cancelled = false;
    setError('');
    setTestInfo(null);
    setExpandedTable(null);
    setColumnsMap({});
    void getDbDatabases(selectedCode).then((dbs) => {
      if (cancelled) return;
      setDatabases(dbs);
      const preferred = currentSource?.database && dbs.includes(currentSource.database)
        ? currentSource.database
        : (dbs[0] ?? currentSource?.database ?? '');
      setSelectedDb(preferred);
    }).catch((e) => {
      if (cancelled) return;
      setDatabases(currentSource?.database ? [currentSource.database] : []);
      setSelectedDb(currentSource?.database ?? '');
      setError(e instanceof Error ? e.message : '加载数据库列表失败');
    });
    return () => { cancelled = true; };
  }, [selectedCode, currentSource?.database]);

  // 切换数据库时加载 Schema（PG）或直接加载表（MySQL）
  useEffect(() => {
    if (!selectedCode || !selectedDb) {
      setSchemas([]); setSelectedSchema(''); setTables([]);
      return;
    }
    let cancelled = false;
    setExpandedTable(null);
    setColumnsMap({});
    if (currentSource?.engine === 'postgres') {
      void getDbSchemas(selectedCode, selectedDb).then((list) => {
        if (cancelled) return;
        setSchemas(list);
        setSelectedSchema(list.includes('public') ? 'public' : (list[0] ?? 'public'));
      }).catch((e) => {
        if (cancelled) return;
        setSchemas(['public']);
        setSelectedSchema('public');
        setError(e instanceof Error ? e.message : '加载 Schema 失败');
      });
    } else {
      setSchemas([]);
      setSelectedSchema('');
    }
    return () => { cancelled = true; };
  }, [selectedCode, selectedDb, currentSource?.engine]);

  // 加载表与视图列表
  const loadTables = useCallback(async () => {
    if (!selectedCode || !selectedDb) return;
    if (currentSource?.engine === 'postgres' && !selectedSchema) return;
    setLoadingTables(true);
    setError('');
    try {
      const list = await getDbTables(selectedCode, selectedDb, selectedSchema || undefined);
      setTables(list);
    } catch (e) {
      setTables([]);
      setError(e instanceof Error ? e.message : '加载数据表失败');
    } finally {
      setLoadingTables(false);
    }
  }, [selectedCode, selectedDb, selectedSchema, currentSource?.engine]);

  useEffect(() => {
    void loadTables();
  }, [loadTables]);

  const toggleTableColumns = async (tableName: string) => {
    if (expandedTable === tableName) {
      setExpandedTable(null);
      return;
    }
    setExpandedTable(tableName);
    const cacheKey = `${selectedCode}:${selectedDb}:${selectedSchema}:${tableName}`;
    if (columnsMap[cacheKey]) return;
    setLoadingCols(tableName);
    try {
      const cols = await getDbColumns(selectedCode, tableName, selectedDb, selectedSchema || undefined);
      setColumnsMap((prev) => ({ ...prev, [cacheKey]: cols }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取表字段失败');
    } finally {
      setLoadingCols(null);
    }
  };

  const runSql = useCallback(async (overrideSql?: string, confirmHighRisk = false) => {
    if (!selectedCode) {
      setError('请先选择或配置一个数据库凭证');
      return;
    }
    let toRun = overrideSql;
    if (toRun === undefined) {
      const ed = editorRef.current;
      const sel = ed?.getSelection();
      const selectedText = sel && !sel.isEmpty() ? ed?.getModel()?.getValueInRange(sel)?.trim() : '';
      toRun = selectedText || sql;
    }
    if (!toRun.trim()) return;
    setRunning(true);
    setError('');
    try {
      const res = await executeDbSql({
        code: selectedCode,
        database: selectedDb || undefined,
        schema: selectedSchema || undefined,
        sql: toRun,
        confirmHighRisk,
      });
      if (res.requiresConfirm) {
        setPendingConfirm({ sql: toRun, report: res });
        return;
      }
      setPendingConfirm(null);
      setResult(res);
      setRowQuery('');
      setSortCol(null);
      setSortDir(null);
    } catch (e) {
      setPendingConfirm(null);
      setError(e instanceof Error ? e.message : '执行 SQL 失败');
    } finally {
      setRunning(false);
    }
  }, [selectedCode, selectedDb, selectedSchema, sql]);

  runRef.current = (overrideSql?: string) => { void runSql(overrideSql, false); };

  const handlePreviewTable = (tableName: string) => {
    if (!currentSource) return;
    const ref = formatTableRef(currentSource.engine, selectedSchema, tableName);
    const previewSql = `SELECT * FROM ${ref} LIMIT 100;`;
    setSql(previewSql);
    void runSql(previewSql, false);
  };

  const handleTest = async () => {
    if (!selectedCode || testing) return;
    setTesting(true);
    setTestInfo(null);
    try {
      const res = await testDbSource(selectedCode);
      setTestInfo({ kind: 'ok', text: `${res.version} · ${res.latencyMs}ms` });
    } catch (e) {
      setTestInfo({ kind: 'err', text: e instanceof Error ? e.message : '连接失败' });
    } finally {
      setTesting(false);
    }
  };

  const handleEditorMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      runRef.current();
    });
  };

  const filteredTables = useMemo(() => {
    const q = tableFilter.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((t) =>
      t.name.toLowerCase().includes(q) || (t.comment || '').toLowerCase().includes(q),
    );
  }, [tables, tableFilter]);

  const filteredRows = useMemo(
    () => (result ? filterAndSortRows(result.rows, rowQuery, sortCol, sortDir) : []),
    [result, rowQuery, sortCol, sortDir],
  );

  const handleSort = (idx: number) => {
    if (sortCol !== idx) { setSortCol(idx); setSortDir('asc'); return; }
    if (sortDir === 'asc') { setSortDir('desc'); return; }
    setSortCol(null); setSortDir(null);
  };

  const handleDownloadCsv = () => {
    if (!result?.columns.length) return;
    const csv = tableToCsv(result.columns, filteredRows, true);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${selectedDb || selectedCode || 'query'}-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyMarkdown = () => {
    if (!result?.columns.length) return;
    const md = tableToMarkdown(result.columns, filteredRows.slice(0, 100));
    void navigator.clipboard.writeText(md).then(() => {
      setCopiedMd(true);
      window.setTimeout(() => setCopiedMd(false), 1400);
    }).catch(() => {});
  };

  const sendTableToPaw = async (t: DbTableInfo) => {
    const cacheKey = `${selectedCode}:${selectedDb}:${selectedSchema}:${t.name}`;
    let cols = columnsMap[cacheKey];
    if (!cols && selectedCode) {
      try {
        cols = await getDbColumns(selectedCode, t.name, selectedDb, selectedSchema || undefined);
        setColumnsMap((prev) => ({ ...prev, [cacheKey]: cols! }));
      } catch {
        cols = [];
      }
    }
    const colsText = (cols || [])
      .map((c) => `- \`${c.name}\` (${c.type}${c.isPrimary ? ', PK' : ''}${c.nullable ? '' : ', NOT NULL'})${c.comment ? `：${c.comment}` : ''}`)
      .join('\n');
    const prompt = [
      `帮我看一下数据库凭证 \`${selectedCode}\`（${selectedDb}${selectedSchema ? '.' + selectedSchema : ''}）里的表 \`${t.name}\`${t.comment ? `（${t.comment}）` : ''}：`,
      colsText ? `\n字段结构：\n${colsText}` : '',
    ].join('\n');
    onSendToChat(prompt);
  };

  const sendContextToPaw = (mode: 'sql' | 'error' | 'result') => {
    const header = `数据库凭证 \`${selectedCode}\`（${currentSource?.engine || ''} · ${selectedDb}${selectedSchema ? '.' + selectedSchema : ''}）`;
    if (mode === 'error') {
      onSendToChat(`${header}\n执行下面 SQL 报错了，帮我排查原因并给出修正后的 SQL：\n\`\`\`sql\n${sql.trim()}\n\`\`\`\n报错信息：\n\`\`\`\n${error}\n\`\`\``);
      return;
    }
    if (mode === 'result' && result?.columns.length) {
      const sample = tableToMarkdown(result.columns, filteredRows.slice(0, 20));
      onSendToChat(`${header}\n帮我分析下面 SQL 查询结果（共 ${result.rowCount} 行，展示前 ${Math.min(20, filteredRows.length)} 行）：\n\`\`\`sql\n${sql.trim()}\n\`\`\`\n\n${sample}`);
      return;
    }
    onSendToChat(`${header}\n帮我审查或优化下面这条 SQL：\n\`\`\`sql\n${sql.trim()}\n\`\`\``);
  };

  return (
    <div className="db-page">
      {/* 左侧数据源与库表结构树 */}
      <aside className="db-side">
        <div className="db-side-head">
          <div className="db-side-title">
            <Database size={14} className="db-accent-icon" />
            <span>数据库浏览</span>
          </div>
          <div className="db-side-acts">
            <button type="button" className="db-icon-btn" title="刷新" onClick={() => { void loadSources(); void loadTables(); }}>
              <RefreshCw size={13} />
            </button>
            <button type="button" className="db-icon-btn" title="管理数据库凭证" onClick={onManageCredentials}>
              <Settings size={13} />
            </button>
          </div>
        </div>

        <div className="db-selectors">
          <label className="db-sel-row">
            <span>数据源</span>
            <select value={selectedCode} onChange={(e) => setSelectedCode(e.target.value)} disabled={loadingSources || !sources.length}>
              {!sources.length && <option value="">暂无数据库凭证</option>}
              {sources.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.name} ({s.engine === 'mysql' ? 'MySQL' : 'PG'})
                </option>
              ))}
            </select>
          </label>

          {currentSource && (
            <div className="db-conn-meta">
              <span className="db-conn-host" title={`${currentSource.user}@${currentSource.host}:${currentSource.port}`}>
                {currentSource.host}:{currentSource.port}
              </span>
              <button type="button" className="db-test-btn" disabled={testing} onClick={() => void handleTest()}>
                {testing ? <Loader2 size={11} className="spin" /> : null}
                <span>测试连接</span>
              </button>
            </div>
          )}

          {testInfo && (
            <div className={'db-test-banner ' + testInfo.kind}>{testInfo.text}</div>
          )}

          {databases.length > 0 && (
            <label className="db-sel-row">
              <span>数据库</span>
              <select value={selectedDb} onChange={(e) => setSelectedDb(e.target.value)}>
                {databases.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
          )}

          {currentSource?.engine === 'postgres' && schemas.length > 0 && (
            <label className="db-sel-row">
              <span>Schema</span>
              <select value={selectedSchema} onChange={(e) => setSelectedSchema(e.target.value)}>
                {schemas.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          )}

          <div className="db-filter-box">
            <Search size={12} />
            <input
              value={tableFilter}
              onChange={(e) => setTableFilter(e.target.value)}
              placeholder={`筛选表/视图 (${tables.length})`}
              aria-label="筛选数据表"
            />
          </div>
        </div>

        <div className="db-tree">
          {!sources.length && !loadingSources ? (
            <div className="db-empty-side">
              <p>还没有可用的 PostgreSQL / MySQL 凭证</p>
              <button type="button" className="db-primary-btn" onClick={onManageCredentials}>
                去「凭证管理」添加
              </button>
            </div>
          ) : loadingTables ? (
            <div className="db-empty-side"><Loader2 size={15} className="spin" /> 加载表结构…</div>
          ) : filteredTables.length === 0 ? (
            <div className="db-empty-side">没有匹配的表或视图</div>
          ) : (
            filteredTables.map((t) => {
              const isOpen = expandedTable === t.name;
              const cacheKey = `${selectedCode}:${selectedDb}:${selectedSchema}:${t.name}`;
              const cols = columnsMap[cacheKey] || [];
              return (
                <div key={t.name} className="db-tree-item">
                  <div
                    className={'db-table-row' + (isOpen ? ' is-open' : '')}
                    title={t.comment ? `${t.name}\n${t.comment}` : t.name}
                    onClick={() => void toggleTableColumns(t.name)}
                    onDoubleClick={() => handlePreviewTable(t.name)}
                  >
                    {isOpen ? <ChevronDown size={11} className="db-chev" /> : <ChevronRight size={11} className="db-chev" />}
                    {t.type === 'view' ? <Eye size={12} className="db-tbl-icon is-view" /> : <Table2 size={12} className="db-tbl-icon" />}
                    <div className="db-tbl-info">
                      <span className="db-tbl-name">{t.name}</span>
                      {t.comment && <span className="db-tbl-cmt">{t.comment}</span>}
                    </div>
                    {t.rows !== null && <span className="db-tbl-rows">{t.rows.toLocaleString()}</span>}
                    <div className="db-tbl-acts">
                      <button type="button" title="预览前 100 行" onClick={(e) => { e.stopPropagation(); handlePreviewTable(t.name); }}>
                        <Play size={10} />
                      </button>
                      <button type="button" title="发给 Paw 分析此表" onClick={(e) => { e.stopPropagation(); void sendTableToPaw(t); }}>
                        <MessageSquarePlus size={10} />
                      </button>
                    </div>
                  </div>
                  {isOpen && (
                    <div className="db-col-list">
                      {loadingCols === t.name ? (
                        <div className="db-col-loading">加载字段中…</div>
                      ) : cols.map((c) => (
                        <div key={c.name} className="db-col-row" title={`${c.name} ${c.type}${c.comment ? ` · ${c.comment}` : ''}`}>
                          {c.isPrimary ? <KeyRound size={10} className="db-pk-icon" /> : <span className="db-col-dot" />}
                          <span className="db-col-name">{c.name}</span>
                          <span className="db-col-type">{c.type}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* 右侧 SQL 编辑器 + 结果表格工作台 */}
      <section className="db-main">
        <div className="db-toolbar">
          <div className="db-toolbar-left">
            <button type="button" className="db-run-btn" disabled={running || !selectedCode} onClick={() => void runSql(undefined, false)}>
              {running ? <Loader2 size={13} className="spin" /> : <Play size={13} fill="currentColor" />}
              <span>{running ? '执行中…' : '执行 (⌘⏎)'}</span>
            </button>
            <button type="button" className="db-ghost-btn" onClick={() => setSql('')} title="清空编辑器">
              <Trash2 size={12} />
              <span>清空</span>
            </button>
            <button type="button" className="db-ghost-btn" disabled={!selectedCode || !sql.trim()} onClick={() => sendContextToPaw('sql')}>
              <MessageSquarePlus size={12} />
              <span>发给 Paw 优化</span>
            </button>
          </div>
          {currentSource && (
            <div className="db-ctx-pill">
              <span className={'db-eng-tag is-' + currentSource.engine}>{currentSource.engine === 'mysql' ? 'MySQL' : 'PostgreSQL'}</span>
              <span>{currentSource.code}</span>
              {selectedDb && <span className="db-ctx-sep">/ {selectedDb}{selectedSchema ? `.${selectedSchema}` : ''}</span>}
            </div>
          )}
        </div>

        <div className="db-editor-wrap">
          <Editor
            height="100%"
            language="sql"
            theme="vs"
            value={sql}
            onChange={(v) => setSql(v ?? '')}
            onMount={handleEditorMount}
            options={{
              minimap: { enabled: false },
              fontSize: 13,
              lineHeight: 21,
              fontFamily: 'var(--font-mono)',
              scrollBeyondLastLine: false,
              automaticLayout: true,
              tabSize: 2,
              wordWrap: 'on',
              padding: { top: 8, bottom: 8 },
            }}
          />
        </div>

        <div className="db-result-pane">
          {error && (
            <div className="db-error-bar" role="alert">
              <AlertTriangle size={14} />
              <span className="db-error-text">{error}</span>
              <button type="button" className="db-ghost-btn" onClick={() => sendContextToPaw('error')}>
                <MessageSquarePlus size={12} />
                <span>让 Paw 排查</span>
              </button>
            </div>
          )}

          {result ? (
            <>
              <div className="db-result-bar">
                <div className="db-result-stats">
                  {result.columns.length > 0 ? (
                    <>
                      <span>共 <strong>{filteredRows.length}</strong> 行{result.truncated ? '（已截断上限）' : ''}</span>
                      <span>· {result.columns.length} 列</span>
                    </>
                  ) : (
                    <span>执行成功{result.affectedRows !== null ? ` · 影响 ${result.affectedRows} 行` : ''}</span>
                  )}
                  <span>· {result.durationMs}ms</span>
                </div>
                {result.columns.length > 0 && (
                  <div className="db-result-acts">
                    <div className="db-result-filter">
                      <Search size={11} />
                      <input value={rowQuery} onChange={(e) => setRowQuery(e.target.value)} placeholder="筛选结果…" />
                    </div>
                    <button type="button" className="db-ghost-btn" onClick={handleCopyMarkdown}>
                      {copiedMd ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedMd ? '已复制' : 'Markdown'}</span>
                    </button>
                    <button type="button" className="db-ghost-btn" onClick={handleDownloadCsv}>
                      <Download size={12} />
                      <span>CSV</span>
                    </button>
                    <button type="button" className="db-ghost-btn" onClick={() => sendContextToPaw('result')}>
                      <MessageSquarePlus size={12} />
                      <span>发给 Paw</span>
                    </button>
                  </div>
                )}
              </div>

              {result.columns.length > 0 ? (
                <div className="db-grid-scroll">
                  <table className="db-grid">
                    <thead>
                      <tr>
                        <th className="db-grid-rn">#</th>
                        {result.columns.map((col, idx) => (
                          <th key={idx} onClick={() => handleSort(idx)} title="点击排序">
                            <span className="db-th-inner">
                              <span>{col}</span>
                              {sortCol === idx && (sortDir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                            </span>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredRows.map((row, ri) => (
                        <tr key={ri}>
                          <td className="db-grid-rn">{ri + 1}</td>
                          {result.columns.map((_, ci) => {
                            const val = row[ci] ?? null;
                            const isNull = val === null || val === undefined;
                            return (
                              <td key={ci} className={isNull ? 'is-null' : ''} title={isNull ? 'NULL' : cellToText(val)}>
                                {isNull ? <span className="db-null-tag">NULL</span> : cellToText(val)}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="db-empty-result">语句执行完成（共执行 {result.statementCount} 条语句）</div>
              )}
            </>
          ) : (
            <div className="db-empty-result">
              选择左侧数据表双击预览前 100 行，或在上方编写 SQL 后按 ⌘Enter / Ctrl+Enter 执行
            </div>
          )}
        </div>
      </section>

      {/* 高危 SQL 二次确认弹窗（EXPLAIN 预检 + 风险规则） */}
      {pendingConfirm && (
        <div className="modal-mask" onClick={() => setPendingConfirm(null)}>
          <div className="modal db-confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="db-confirm-head">
              <AlertTriangle size={17} className="db-warn-icon" />
              <h3>检测到高危 SQL 操作，请二次确认</h3>
            </div>
            <p className="db-confirm-reason">{pendingConfirm.report.reason}</p>
            <div className="db-confirm-rules">
              {pendingConfirm.report.rules.map((r) => (
                <span key={r} className="db-rule-chip">{r}</span>
              ))}
            </div>
            <pre className="db-confirm-sql">{pendingConfirm.sql}</pre>
            {pendingConfirm.report.explain && pendingConfirm.report.explain.length > 0 && (
              <div className="db-confirm-explain">
                <div className="db-confirm-label">EXPLAIN 执行计划预检</div>
                <pre>{pendingConfirm.report.explain.join('\n')}</pre>
              </div>
            )}
            <div className="db-confirm-foot">
              <button type="button" className="db-ghost-btn" onClick={() => setPendingConfirm(null)}>取消</button>
              <button
                type="button"
                className="db-danger-btn"
                disabled={running}
                onClick={() => void runSql(pendingConfirm.sql, true)}
              >
                {running ? '执行中…' : '确认仍要执行'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

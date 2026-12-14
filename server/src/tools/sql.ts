// 专用 SQL 查询工具：sql_query。
// 支持 PostgreSQL / MySQL / SQLite（本机 CLI 或 Docker 容器内 exec），
// 内置 SELECT 自动 LIMIT 防呆与结构化表格输出（直接由前端 TableCard 渲染为可排序/搜索/导出的交互表格）。
import { readFile } from 'node:fs/promises';
import type { ToolSchema } from '@paw/kernel';
import type { ToolProgress } from '@paw/shared';
import { redactSecrets, resolveDatabaseCredential } from '../credentials.js';
import { resolveToolPath } from '../workspace.js';
import { normalizeCell, type PawTablePayload, type TableCell } from './render-table.js';
import type { PythonRunner } from './python.js';

export const DB_SCHEMA_SCHEMA: ToolSchema = {
  name: 'db_schema',
  description: 'Read-only database schema inspector for PostgreSQL, MySQL, and SQLite (reuses sql_query credentials/docker_container). ALWAYS call this before writing SQL queries against unfamiliar tables to avoid "column does not exist" errors. Supports list_databases, list_tables (with pattern filter), and describe_table (columns, types, nullability, defaults, primary keys, and comments for one or multiple tables).',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list_databases', 'list_tables', 'describe_table'],
        description: 'Inspection action (defaults to "describe_table" if tables/table is provided, otherwise "list_tables")',
      },
      tables: {
        type: 'array',
        items: { type: 'string' },
        description: 'For describe_table: one or more table names (supports "schema.table" or bare table name, max 20)',
      },
      table: {
        type: 'string',
        description: 'For describe_table: convenience single table name (alias of tables=[table])',
      },
      pattern: {
        type: 'string',
        description: 'For list_tables: optional case-insensitive substring filter on table name',
      },
      schema: {
        type: 'string',
        description: 'Optional schema name filter (Postgres/MySQL, e.g. "public")',
      },
      credential: { type: 'string', description: 'Optional database credential code from list_credentials' },
      engine: { type: 'string', enum: ['postgres', 'mysql', 'sqlite'], description: 'Database engine (default: postgres, or from credential)' },
      database: { type: 'string', description: 'Database name (or file path for sqlite)' },
      docker_container: { type: 'string', description: 'Optional Docker container name/ID to run via docker exec' },
      host: { type: 'string', description: 'Database host (optional)' },
      port: { type: 'number', description: 'Database port (optional)' },
      user: { type: 'string', description: 'Database user (optional)' },
      password: { type: 'string', description: 'Optional password' },
      limit: { type: 'number', description: 'Max rows to return (default 200, max 500)' },
      timeout_ms: { type: 'number', description: 'Timeout in ms (default 30000, max 120000)' },
      summary: { type: 'string', description: '用简体中文简述查看什么表结构，25字以内' },
    },
  },
};

function sqlQuoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlQuoteLikeContains(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  return sqlQuoteLiteral(`%${escaped}%`);
}

function normalizeTableList(args: Record<string, unknown>): string[] {
  const raw: string[] = [];
  if (typeof args.table === 'string' && args.table.trim()) raw.push(args.table.trim());
  if (Array.isArray(args.tables)) {
    for (const item of args.tables) {
      if (typeof item === 'string' && item.trim()) raw.push(item.trim());
    }
  } else if (typeof args.tables === 'string' && args.tables.trim()) {
    for (const part of args.tables.split(',')) {
      if (part.trim()) raw.push(part.trim());
    }
  }
  return [...new Set(raw)].slice(0, 20);
}

/** 根据引擎和动作生成安全的只读元数据查询 SQL（供 db_schema 执行和单测直接验证） */
export function buildDbSchemaSql(
  engine: 'postgres' | 'mysql' | 'sqlite',
  opts: { action: 'list_databases' | 'list_tables' | 'describe_table'; tables: string[]; pattern?: string; schema?: string; database?: string },
): { sql: string; title: string } {
  const { action, tables, pattern, schema, database } = opts;

  if (action === 'list_databases') {
    if (engine === 'postgres') {
      return {
        title: '数据库列表 (PostgreSQL)',
        sql: "SELECT datname AS database_name, pg_size_pretty(pg_database_size(datname)) AS size FROM pg_database WHERE datistemplate = false ORDER BY datname",
      };
    }
    if (engine === 'mysql') {
      return {
        title: '数据库列表 (MySQL)',
        sql: 'SELECT schema_name AS database_name, default_character_set_name AS charset FROM information_schema.schemata ORDER BY schema_name',
      };
    }
    return {
      title: '数据库列表 (SQLite)',
      sql: 'PRAGMA database_list',
    };
  }

  if (action === 'list_tables') {
    if (engine === 'postgres') {
      const conds = ["n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'p', 'v', 'm')"];
      if (schema) conds.push(`n.nspname = ${sqlQuoteLiteral(schema)}`);
      if (pattern) conds.push(`c.relname ILIKE ${sqlQuoteLikeContains(pattern)} ESCAPE '\\'`);
      return {
        title: pattern ? `表清单（筛选：${pattern}）` : '数据库表清单',
        sql: [
          'SELECT n.nspname AS schema_name, c.relname AS table_name,',
          "  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned' WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview' END AS kind,",
          '  GREATEST(c.reltuples::bigint, 0) AS est_rows,',
          "  COALESCE(obj_description(c.oid, 'pg_class'), '') AS comment",
          'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace',
          `WHERE ${conds.join(' AND ')}`,
          'ORDER BY n.nspname, c.relname',
        ].join('\n'),
      };
    }
    if (engine === 'mysql') {
      const targetSchema = schema || database;
      const conds = [targetSchema ? `table_schema = ${sqlQuoteLiteral(targetSchema)}` : "table_schema NOT IN ('information_schema','mysql','performance_schema','sys')"];
      if (pattern) conds.push(`LOWER(table_name) LIKE LOWER(${sqlQuoteLikeContains(pattern)}) ESCAPE '\\\\'`);
      return {
        title: pattern ? `表清单（筛选：${pattern}）` : '数据库表清单',
        sql: [
          'SELECT table_schema AS schema_name, table_name, table_type AS kind, table_rows AS est_rows, table_comment AS comment',
          'FROM information_schema.tables',
          `WHERE ${conds.join(' AND ')}`,
          'ORDER BY table_schema, table_name',
        ].join('\n'),
      };
    }
    const conds = ["type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'"];
    if (pattern) conds.push(`LOWER(name) LIKE LOWER(${sqlQuoteLikeContains(pattern)}) ESCAPE '\\'`);
    return {
      title: pattern ? `表清单（筛选：${pattern}）` : 'SQLite 表清单',
      sql: `SELECT type AS kind, name AS table_name FROM sqlite_master WHERE ${conds.join(' AND ')} ORDER BY name`,
    };
  }

  // describe_table
  if (!tables.length) {
    throw new Error('describe_table 必须提供 table 或 tables 参数（如 tables: ["users"]）');
  }

  if (engine === 'postgres') {
    const matchConds = tables.map((t) => {
      const dot = t.indexOf('.');
      if (dot > 0) {
        const sc = t.slice(0, dot).trim().toLowerCase();
        const tb = t.slice(dot + 1).trim().toLowerCase();
        return `(LOWER(n.nspname) = ${sqlQuoteLiteral(sc)} AND LOWER(c.relname) = ${sqlQuoteLiteral(tb)})`;
      }
      const tb = t.toLowerCase();
      return schema
        ? `(LOWER(n.nspname) = ${sqlQuoteLiteral(schema.toLowerCase())} AND LOWER(c.relname) = ${sqlQuoteLiteral(tb)})`
        : `(n.nspname NOT IN ('pg_catalog', 'information_schema') AND LOWER(c.relname) = ${sqlQuoteLiteral(tb)})`;
    });
    return {
      title: `表结构：${tables.join(', ')}`,
      sql: [
        'SELECT n.nspname AS schema_name, c.relname AS table_name, a.attnum AS pos, a.attname AS column_name,',
        '  pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,',
        "  CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS nullable,",
        "  CASE WHEN pk.attnum IS NOT NULL THEN 'YES' ELSE '' END AS pk,",
        "  COALESCE(pg_get_expr(ad.adbin, ad.adrelid), '') AS default_value,",
        "  COALESCE(col_description(c.oid, a.attnum), '') AS comment",
        'FROM pg_attribute a',
        'JOIN pg_class c ON c.oid = a.attrelid',
        'JOIN pg_namespace n ON n.oid = c.relnamespace',
        'LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum',
        "LEFT JOIN (SELECT conrelid, UNNEST(conkey) AS attnum FROM pg_constraint WHERE contype = 'p') pk ON pk.conrelid = a.attrelid AND pk.attnum = a.attnum",
        `WHERE a.attnum > 0 AND NOT a.attisdropped AND (${matchConds.join(' OR ')})`,
        'ORDER BY n.nspname, c.relname, a.attnum',
      ].join('\n'),
    };
  }

  if (engine === 'mysql') {
    const targetSchema = schema || database;
    const matchConds = tables.map((t) => {
      const dot = t.indexOf('.');
      if (dot > 0) {
        return `(LOWER(table_schema) = ${sqlQuoteLiteral(t.slice(0, dot).trim().toLowerCase())} AND LOWER(table_name) = ${sqlQuoteLiteral(t.slice(dot + 1).trim().toLowerCase())})`;
      }
      const tb = sqlQuoteLiteral(t.toLowerCase());
      return targetSchema
        ? `(LOWER(table_schema) = ${sqlQuoteLiteral(targetSchema.toLowerCase())} AND LOWER(table_name) = ${tb})`
        : `(table_schema NOT IN ('information_schema','mysql','performance_schema','sys') AND LOWER(table_name) = ${tb})`;
    });
    return {
      title: `表结构：${tables.join(', ')}`,
      sql: [
        'SELECT table_schema AS schema_name, table_name, ordinal_position AS pos, column_name, column_type AS data_type,',
        '  is_nullable AS nullable, column_key AS pk, COALESCE(column_default, \'\') AS default_value, column_comment AS comment',
        'FROM information_schema.columns',
        `WHERE ${matchConds.join(' OR ')}`,
        'ORDER BY table_schema, table_name, ordinal_position',
      ].join('\n'),
    };
  }

  // SQLite: pragma_table_info 支持多表 UNION ALL（SQLite 3.16+，macOS/Linux 标配）
  const selects = tables.map((t) => {
    const clean = t.replace(/[^A-Za-z0-9_$.-]/g, '');
    if (!clean) throw new Error(`SQLite 表名非法：${t}`);
    return `SELECT ${sqlQuoteLiteral(clean)} AS table_name, cid + 1 AS pos, name AS column_name, type AS data_type, CASE WHEN "notnull" = 1 THEN 'NO' ELSE 'YES' END AS nullable, CASE WHEN pk > 0 THEN 'YES' ELSE '' END AS pk, COALESCE(dflt_value, '') AS default_value FROM pragma_table_info(${sqlQuoteLiteral(clean)})`;
  });
  return {
    title: `表结构：${tables.join(', ')}`,
    sql: selects.join('\nUNION ALL\n'),
  };
}

export async function executeDbSchema(
  args: Record<string, unknown>,
  opts: {
    cwd: string;
    signal?: AbortSignal;
    onProgress?: (progress: ToolProgress) => void;
    runCli: PythonRunner;
  },
): Promise<string> {
  const credCode = typeof args.credential === 'string' && args.credential.trim() ? args.credential.trim() : '';
  const cred = credCode ? resolveDatabaseCredential(credCode) : null;
  const explicitEngine = args.engine === 'mysql' || args.engine === 'sqlite' || args.engine === 'postgres' ? args.engine : undefined;
  const engine = (explicitEngine ?? cred?.engine ?? 'postgres') as 'postgres' | 'mysql' | 'sqlite';
  const database = (typeof args.database === 'string' && args.database.trim() ? args.database.trim() : '') || cred?.database || '';
  const tables = normalizeTableList(args);
  const rawAction = typeof args.action === 'string' ? args.action.trim() : '';
  const action = (rawAction === 'list_databases' || rawAction === 'list_tables' || rawAction === 'describe_table')
    ? rawAction
    : (tables.length > 0 ? 'describe_table' : 'list_tables');
  const pattern = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : undefined;
  const schema = typeof args.schema === 'string' && args.schema.trim() ? args.schema.trim() : undefined;

  const { sql, title } = buildDbSchemaSql(engine, { action, tables, pattern, schema, database });
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(args.limit) || 200)));
  return executeSqlQuery(
    {
      ...args,
      sql,
      sql_file: undefined,
      limit,
      title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : title,
    },
    opts,
  );
}

export const SQL_QUERY_SCHEMA: ToolSchema = {
  name: 'sql_query',
  description: 'Execute a SQL query or script against PostgreSQL, MySQL, or SQLite (local CLI or inside a Docker container) and return a structured interactive table result. Prefer this over run_command("psql ...") or run_python(subprocess psql) for database queries and updates. Provide either inline `sql` or `sql_file` (recommended for large CLOB/multi-line `||` updates or multi-statement scripts; streamed via stdin with no command-line length limit). Automatically appends LIMIT (default 100, max 500) to unbounded SELECT queries to protect context size.',
  parameters: {
    type: 'object',
    properties: {
      sql: { type: 'string', description: 'Inline SQL statement to execute (provide either sql or sql_file)' },
      sql_file: { type: 'string', description: 'Path to a local .sql file (absolute or relative to workspace) for large CLOB/multi-line SQL scripts; streamed via stdin' },
      credential: { type: 'string', description: 'Optional database credential code from list_credentials (injects engine/host/port/database/user/password securely without exposing password)' },
      engine: { type: 'string', enum: ['postgres', 'mysql', 'sqlite'], description: 'Database engine (default: postgres, or from credential)' },
      database: { type: 'string', description: 'Database name (or file path for sqlite)' },
      docker_container: { type: 'string', description: 'Optional Docker container name/ID to run psql/mysql inside via docker exec' },
      host: { type: 'string', description: 'Database host (optional, ignored for sqlite)' },
      port: { type: 'number', description: 'Database port (optional)' },
      user: { type: 'string', description: 'Database user (optional, defaults to postgres for postgres engine)' },
      password: { type: 'string', description: 'Optional password (passed via env, never echoed)' },
      limit: { type: 'number', description: 'Max rows for SELECT queries (default 100, max 500)' },
      title: { type: 'string', description: 'Optional title shown on the result table card' },
      timeout_ms: { type: 'number', description: 'Query timeout in ms (default 30000, max 120000)' },
      summary: { type: 'string', description: '用简体中文简述查询目的，25字以内' },
    },
    required: [],
  },
};

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/** 去除前导 SQL 注释（-- 与 /* ... *\/） */
function stripLeadingComments(sql: string): string {
  let s = sql.trim();
  while (true) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl < 0 ? '' : s.slice(nl + 1).trim();
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end < 0 ? '' : s.slice(end + 2).trim();
    } else {
      break;
    }
  }
  return s;
}

/** 静态判断是否为单条只读 SQL（用于权限提示与安全分级） */
export function isReadOnlySql(sql: string): boolean {
  const cleaned = stripLeadingComments(sql).replace(/;+\s*$/, '');
  if (!cleaned) return false;
  // 拒绝多语句拼接（简单保守判定：去掉单引号字面量后仍有分号）
  const withoutStrings = cleaned.replace(/'(?:''|[^'])*'/g, "''");
  if (withoutStrings.includes(';')) return false;
  if (!/^(SELECT|WITH|EXPLAIN|SHOW|DESCRIBE|DESC|PRAGMA)\b/i.test(withoutStrings)) return false;
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|MERGE|CALL|COPY)\b/i.test(withoutStrings)) {
    return false;
  }
  return true;
}

/** 为缺少 LIMIT 的单条 SELECT / WITH 查询自动追加 LIMIT（多取 1 行以判定是否发生截断） */
export function applySelectLimit(sql: string, limit: number): { sql: string; applied: boolean } {
  const original = sql.trim();
  const trimmed = original.replace(/;+\s*$/, '');
  const stripped = stripLeadingComments(trimmed);
  const withoutStrings = stripped.replace(/'(?:''|[^'])*'/g, "''");
  if (withoutStrings.includes(';')) return { sql: original, applied: false };
  if (!/^(SELECT|WITH)\b/i.test(withoutStrings)) return { sql: original, applied: false };
  if (/\b(LIMIT|FETCH\s+FIRST|FETCH\s+NEXT)\b/i.test(withoutStrings)) {
    return { sql: original, applied: false };
  }
  return { sql: `${trimmed}\nLIMIT ${limit + 1}`, applied: true };
}

/** RFC 4180 CSV 解析器（支持引号内逗号、换行与双引号转义） */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // 去掉末尾纯空行
  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop();
  }
  return rows;
}

/** 解析 MySQL --batch --raw 的 TSV 输出 */
function parseTsv(text: string): string[][] {
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0);
  return lines.map((line) => line.split('\t').map((cell) => (cell === 'NULL' ? '' : cell)));
}

const PG_COL_SEP = '\x1f';
const PG_ROW_SEP = '\x1e';

/**
 * 解析 psql `-A -P footer=off -F \x1f -R \x1e` 输出（兼容 PG 9~17，含 PG 11）：
 * 用 ASCII 单元/记录分隔符避开单元格内的逗号、竖线、引号与换行符。
 */
export function parsePsqlDelimited(text: string): string[][] {
  if (!text) return [];
  // psql 在 -R \x1e 下，最后一行末尾仍会输出一个 \n 而非 \x1e，先去掉末尾单个换行避免污染最后一行最后一列
  const cleaned = text.replace(/\r?\n$/, '');
  const rawRecords = cleaned.split(PG_ROW_SEP);
  const rows: string[][] = [];
  for (const rec of rawRecords) {
    if (!rec || !rec.trim()) continue;
    rows.push(rec.split(PG_COL_SEP));
  }
  return rows;
}

function coerceCell(raw: string): TableCell {
  if (raw === '') return '';
  if (raw === 't' || raw === 'f') return raw;
  return normalizeCell(raw);
}

function toNativeTableCell(val: unknown): TableCell {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean' || typeof val === 'number') return val;
  if (val instanceof Date) return val.toISOString();
  if (Buffer.isBuffer(val)) return val.toString('utf-8');
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

export interface NativeSqlParams {
  engine: 'postgres' | 'mysql';
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  sql: string;
  timeout: number;
  signal?: AbortSignal;
}

export interface NativeSqlResult {
  columns: string[];
  rows: TableCell[][];
  affectedRows?: number | null;
}

export type NativeSqlRunner = (params: NativeSqlParams) => Promise<NativeSqlResult>;

function isCliMissingError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code === 'ENOENT') return true;
  const msg = String(e?.message || err || '');
  return /\bENOENT\b/.test(msg) && /\b(psql|mysql)\b/i.test(msg);
}

/** 本机未安装 psql/mysql 客户端时，直连模式自动回退到内置 Node 驱动（pg / mysql2）执行 */
async function runNativeSql(params: NativeSqlParams): Promise<NativeSqlResult> {
  if (params.engine === 'postgres') {
    const { Client } = await import('pg');
    const client = new Client({
      host: params.host || '127.0.0.1',
      port: Number(params.port) || 5432,
      user: params.user || 'postgres',
      password: params.password || undefined,
      database: params.database || 'postgres',
      connectionTimeoutMillis: Math.min(15_000, params.timeout),
      query_timeout: params.timeout,
    });
    const onAbort = () => { void client.end().catch(() => {}); };
    params.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await client.connect();
      type PgArrayResult = { fields?: Array<{ name: string }>; rows?: unknown[][]; rowCount?: number | null };
      const res = await client.query({ text: params.sql, rowMode: 'array' }) as unknown as PgArrayResult | PgArrayResult[];
      const list = Array.isArray(res) ? res : [res];
      const target = [...list].reverse().find((r) => Array.isArray(r?.fields) && r.fields.length > 0) || list[list.length - 1];
      const columns = Array.isArray(target?.fields) ? target.fields.map((f) => f.name) : [];
      const rows = Array.isArray(target?.rows)
        ? target.rows.map((r) => r.map((v) => toNativeTableCell(v)))
        : [];
      return {
        columns,
        rows,
        affectedRows: typeof target?.rowCount === 'number' ? target.rowCount : null,
      };
    } finally {
      params.signal?.removeEventListener('abort', onAbort);
      await client.end().catch(() => {});
    }
  }

  const mysql = await import('mysql2/promise');
  const conn = await mysql.createConnection({
    host: params.host || '127.0.0.1',
    port: Number(params.port) || 3306,
    user: params.user || 'root',
    password: params.password || undefined,
    database: params.database || undefined,
    connectTimeout: Math.min(15_000, params.timeout),
    multipleStatements: true,
    rowsAsArray: true,
  });
  const onAbort = () => { conn.destroy(); };
  params.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const [rawRows, rawFields] = await conn.query({ sql: params.sql, timeout: params.timeout });
    // multipleStatements 下 rawRows 可能是二维数组（单结果集）或三维/混合数组（多语句）
    const isMulti = Array.isArray(rawRows) && rawRows.length > 0
      && Array.isArray(rawFields) && rawFields.length === rawRows.length
      && rawFields.every((f) => f === undefined || Array.isArray(f));
    if (isMulti) {
      const sets = rawRows as unknown[];
      const fieldSets = rawFields as Array<Array<{ name: string }> | undefined>;
      let lastIdx = sets.length - 1;
      for (let i = sets.length - 1; i >= 0; i--) {
        if (Array.isArray(sets[i]) && Array.isArray(fieldSets[i]) && fieldSets[i]!.length > 0) {
          lastIdx = i;
          break;
        }
      }
      const targetRows = sets[lastIdx];
      const targetFields = fieldSets[lastIdx];
      if (Array.isArray(targetRows) && Array.isArray(targetFields)) {
        return {
          columns: targetFields.map((f) => f.name),
          rows: targetRows.map((r) => (Array.isArray(r) ? r.map(toNativeTableCell) : [])),
          affectedRows: null,
        };
      }
      const affected = (targetRows as { affectedRows?: number } | null)?.affectedRows ?? null;
      return { columns: [], rows: [], affectedRows: affected };
    }
    if (Array.isArray(rawRows) && Array.isArray(rawFields)) {
      return {
        columns: (rawFields as Array<{ name: string }>).map((f) => f.name),
        rows: (rawRows as unknown[][]).map((r) => r.map(toNativeTableCell)),
        affectedRows: null,
      };
    }
    const affected = (rawRows as { affectedRows?: number } | null)?.affectedRows ?? null;
    return { columns: [], rows: [], affectedRows: affected };
  } finally {
    params.signal?.removeEventListener('abort', onAbort);
    await conn.end().catch(() => {});
  }
}

export async function executeSqlQuery(
  args: Record<string, unknown>,
  opts: {
    cwd: string;
    signal?: AbortSignal;
    onProgress?: (progress: ToolProgress) => void;
    runCli: PythonRunner;
    runNative?: NativeSqlRunner;
  },
): Promise<string> {
  const sqlFileArg = typeof args.sql_file === 'string' ? args.sql_file.trim() : '';
  let rawSql = typeof args.sql === 'string' ? args.sql.trim() : '';
  if (!rawSql && sqlFileArg) {
    const resolvedFile = await resolveToolPath(sqlFileArg, opts.cwd);
    rawSql = (await readFile(resolvedFile, 'utf-8')).trim();
  }
  if (!rawSql) throw new Error('缺少 sql 或 sql_file 参数：请提供要执行的 SQL 语句或 .sql 文件路径');

  const credCode = typeof args.credential === 'string' && args.credential.trim() ? args.credential.trim() : '';
  const cred = credCode ? resolveDatabaseCredential(credCode) : null;
  const secretsToRedact = cred?.secretsToRedact ?? [];

  const explicitEngine = args.engine === 'mysql' || args.engine === 'sqlite' || args.engine === 'postgres' ? args.engine : undefined;
  const engine = (explicitEngine ?? cred?.engine ?? 'postgres') as 'postgres' | 'mysql' | 'sqlite';
  const database = (typeof args.database === 'string' && args.database.trim() ? args.database.trim() : '') || cred?.database || '';
  const container = (typeof args.docker_container === 'string' && args.docker_container.trim() ? args.docker_container.trim() : '') || cred?.dockerContainer || '';
  const host = (typeof args.host === 'string' && args.host.trim() ? args.host.trim() : '') || cred?.host || '';
  const port = typeof args.port === 'number' && Number.isFinite(args.port)
    ? String(Math.floor(args.port))
    : (cred?.port ? String(cred.port) : '');
  const user = (typeof args.user === 'string' && args.user.trim() ? args.user.trim() : '') || cred?.user || '';
  const password = (typeof args.password === 'string' && args.password ? args.password : '') || cred?.password || '';
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(args.limit) || DEFAULT_LIMIT)));
  const timeout = Math.min(120_000, Math.max(1000, Number(args.timeout_ms) || 30_000));

  const { sql: execSql, applied: autoLimited } = applySelectLimit(rawSql, limit);
  // 来自 sql_file 或超长 SQL（如多行 CLOB || 拼接）统一走 stdin，彻底避开命令行 ARG_MAX 限制
  const useStdin = !!sqlFileArg || execSql.length > 4000;
  const stdinBody = useStdin && !/;\s*$/.test(execSql) ? `${execSql};` : execSql;
  const stdinPayload = useStdin ? `${stdinBody}\n` : undefined;
  const displaySql = sqlFileArg && rawSql.length > 4000
    ? `-- sql_file: ${sqlFileArg} (${rawSql.length} chars)`
    : rawSql;
  const env: NodeJS.ProcessEnv = {};
  let argv: string[];

  if (engine === 'sqlite') {
    if (!database) throw new Error('sqlite 模式需要传入 database（数据库文件路径）');
    argv = useStdin
      ? ['sqlite3', '-csv', '-header', database]
      : ['sqlite3', '-csv', '-header', database, execSql];
  } else if (engine === 'postgres') {
    // 不用 --csv（仅 PG 12+ 支持，PG 11 会报 unrecognized option '--csv'），改用全版本兼容的 -A -F \x1f -R \x1e
    const psqlArgs = [
      'psql', '-v', 'ON_ERROR_STOP=1', '-A',
      '-P', 'footer=off',
      '-P', 'null=__PAW_NULL__',
      '-F', PG_COL_SEP,
      '-R', PG_ROW_SEP,
    ];
    if (user || container) psqlArgs.push('-U', user || 'postgres');
    if (database) psqlArgs.push('-d', database);
    if (host) psqlArgs.push('-h', host);
    if (port) psqlArgs.push('-p', port);
    psqlArgs.push(...(useStdin ? ['-f', '-'] : ['-c', execSql]));

    if (container) {
      argv = ['docker', 'exec', ...(useStdin ? ['-i'] : []), ...(password ? ['-e', `PGPASSWORD=${password}`] : []), container, ...psqlArgs];
    } else {
      if (password) env.PGPASSWORD = password;
      argv = psqlArgs;
    }
  } else {
    const mysqlArgs = ['mysql', '--batch', '--raw'];
    if (user) mysqlArgs.push('-u', user);
    if (host) mysqlArgs.push('-h', host);
    if (port) mysqlArgs.push('-P', port);
    if (database) mysqlArgs.push('-D', database);
    if (!useStdin) mysqlArgs.push('-e', execSql);

    if (container) {
      argv = ['docker', 'exec', ...(useStdin ? ['-i'] : []), ...(password ? ['-e', `MYSQL_PWD=${password}`] : []), container, ...mysqlArgs];
    } else {
      if (password) env.MYSQL_PWD = password;
      argv = mysqlArgs;
    }
  }

  const started = Date.now();
  let stdout = '';
  let stderr = '';
  let nativeRes: NativeSqlResult | null = null;
  try {
    const res = await opts.runCli(argv, {
      cwd: opts.cwd,
      timeout,
      signal: opts.signal,
      onProgress: opts.onProgress,
      env: Object.keys(env).length ? env : undefined,
      input: stdinPayload,
    });
    stdout = secretsToRedact.length ? redactSecrets(res.stdout, secretsToRedact) : res.stdout;
    stderr = secretsToRedact.length ? redactSecrets(res.stderr, secretsToRedact) : res.stderr;
  } catch (e) {
    // 直连 PG / MySQL 且本机未安装 psql/mysql 客户端（ENOENT）时，自动无缝回退到内置 Node 驱动
    if (!container && (engine === 'postgres' || engine === 'mysql') && isCliMissingError(e)) {
      try {
        nativeRes = await (opts.runNative ?? runNativeSql)({
          engine,
          host,
          port,
          user,
          password,
          database,
          sql: execSql,
          timeout,
          signal: opts.signal,
        });
      } catch (ne) {
        if (secretsToRedact.length) {
          throw new Error(redactSecrets((ne as Error).message || String(ne), secretsToRedact));
        }
        throw ne;
      }
    } else {
      if (secretsToRedact.length) {
        throw new Error(redactSecrets((e as Error).message || String(e), secretsToRedact));
      }
      throw e;
    }
  }
  const durationMs = Date.now() - started;

  if (nativeRes) {
    if (!nativeRes.columns.length) {
      const payload: PawTablePayload = {
        __paw_table__: true,
        title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'SQL 执行结果',
        columns: [],
        rows: [],
        rowCount: 0,
        sql: displaySql,
        engine,
        database: database || undefined,
        durationMs,
        note: nativeRes.affectedRows != null
          ? `执行完成（影响 ${nativeRes.affectedRows} 行，已自动使用内置驱动）`
          : '执行完成（无返回行，已自动使用内置驱动）',
      };
      return JSON.stringify(payload);
    }
    let rows = nativeRes.rows;
    let truncated = false;
    if (autoLimited && rows.length > limit) {
      truncated = true;
      rows = rows.slice(0, limit);
    } else if (rows.length > MAX_LIMIT) {
      truncated = true;
      rows = rows.slice(0, MAX_LIMIT);
    }
    const payload: PawTablePayload = {
      __paw_table__: true,
      title: typeof args.title === 'string' && args.title.trim()
        ? args.title.trim()
        : (typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : 'SQL 查询结果'),
      columns: nativeRes.columns,
      rows,
      rowCount: rows.length,
      ...(truncated ? { truncated: true } : {}),
      sql: displaySql,
      engine,
      database: database || undefined,
      durationMs,
      note: '已自动使用内置驱动执行（本机未安装 CLI 客户端）',
    };
    return JSON.stringify(payload);
  }

  const grid = engine === 'mysql'
    ? parseTsv(stdout)
    : engine === 'postgres'
      ? parsePsqlDelimited(stdout)
      : parseCsv(stdout);
  if (!grid.length) {
    const payload: PawTablePayload = {
      __paw_table__: true,
      title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'SQL 执行结果',
      columns: [],
      rows: [],
      rowCount: 0,
      sql: displaySql,
      engine,
      database: database || undefined,
      durationMs,
      note: stderr.trim() || '执行完成（无返回行）',
    };
    return JSON.stringify(payload);
  }

  const columns = grid[0];
  let rawDataRows = grid.slice(1);
  let truncated = false;
  if (autoLimited && rawDataRows.length > limit) {
    truncated = true;
    rawDataRows = rawDataRows.slice(0, limit);
  } else if (rawDataRows.length > MAX_LIMIT) {
    truncated = true;
    rawDataRows = rawDataRows.slice(0, MAX_LIMIT);
  }

  const rows: TableCell[][] = rawDataRows.map((r) =>
    columns.map((_, idx) => {
      const v = r[idx] ?? '';
      if (v === '__PAW_NULL__') return null;
      return coerceCell(v);
    }),
  );

  const payload: PawTablePayload = {
    __paw_table__: true,
    title: typeof args.title === 'string' && args.title.trim()
      ? args.title.trim()
      : (typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : 'SQL 查询结果'),
    columns,
    rows,
    rowCount: rows.length,
    ...(truncated ? { truncated: true } : {}),
    sql: displaySql,
    engine,
    database: database || undefined,
    durationMs,
    ...(stderr.trim() ? { note: stderr.trim() } : {}),
  };

  return JSON.stringify(payload);
}

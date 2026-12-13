/**
 * 内置数据库浏览器后端服务（融合 DataX 驱动与高危 SQL 审计规则）：
 * - 直接复用 Paw 现有「凭证管理」中的 database 凭证（零重复配连接、零独立登录墙）
 * - 支持 PostgreSQL（pg）与 MySQL（mysql2）的库 → Schema → 表/视图 → 字段注释浏览与 SQL 执行
 * - 内置词法级 SQL 拆分与高危规则引擎：DROP / TRUNCATE / ALTER / 无 WHERE 的 UPDATE·DELETE / 多语句写操作
 *   默认拦截并附带 EXPLAIN 预查询计划，需前端二次确认（confirmHighRisk=true）后才执行
 */
import mysql from 'mysql2/promise';
import pg from 'pg';
import { listCredentialViews, redactSecrets, resolveCredential } from './credentials.js';

export type DbEngine = 'postgres' | 'mysql';
export type SqlRiskLevel = 'low' | 'medium' | 'high';

export interface DbSourceSummary {
  code: string;
  name: string;
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  user: string;
  description?: string;
  hasSecret: boolean;
}

export interface DbTableInfo {
  name: string;
  type: 'table' | 'view';
  rows: number | null;
  comment: string;
}

export interface DbColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null;
  isPrimary: boolean;
  comment: string;
}

export interface SqlRiskReport {
  risk: SqlRiskLevel;
  isWrite: boolean;
  rules: string[];
  reason: string;
  statements: string[];
}

export interface DbQueryResult {
  requiresConfirm?: boolean;
  risk: SqlRiskLevel;
  rules: string[];
  reason: string;
  explain?: string[];
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  affectedRows: number | null;
  truncated: boolean;
  durationMs: number;
  statementCount: number;
}

const DEFAULT_MAX_ROWS = 500;
const HARD_MAX_ROWS = 2000;
const QUERY_TIMEOUT_MS = 30_000;

// ============ 1. SQL 词法拆分与高危规则引擎（纯函数，便于单测） ============

/**
 * 按顶层分号拆分 SQL 语句（正确跳过单双引号字符串、反引号、`--`/`#`/`/* *\/` 注释与 PG `$$` dollar-quote）。
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if ((ch === '-' && sql[i + 1] === '-') || ch === '#') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < n) {
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === q && sql[i + 1] === q) { i += 2; continue; }
        if (sql[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    // PostgreSQL dollar-quoted string: $tag$...$tag$
    if (ch === '$') {
      const m = /^\$([A-Za-z0-9_]*)\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end >= 0 ? end + tag.length : n;
        continue;
      }
    }
    if (ch === ';') {
      const part = sql.slice(start, i).trim();
      if (part) out.push(part);
      i++;
      start = i;
      continue;
    }
    i++;
  }
  const tail = sql.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** 剥离字符串字面量、反引号与普通注释（保留 MySQL `/*! ... *\/` 可执行注释内容参与审计） */
export function stripSqlLiterals(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if ((ch === '-' && sql[i + 1] === '-') || ch === '#') {
      while (i < n && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*' && sql[i + 2] === '!') {
      i += 3;
      while (i < n && /[0-9]/.test(sql[i])) i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '*' && sql[i + 1] === '/') {
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < n) {
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === q && sql[i + 1] === q) { i += 2; continue; }
        if (sql[i] === q) { i++; break; }
        i++;
      }
      out += ' ';
      continue;
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z0-9_]*)\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end >= 0 ? end + tag.length : n;
        out += ' ';
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

const READ_ONLY_VERBS = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES', 'TABLE']);

function leadingVerb(strippedStmt: string): string {
  const m = /^\s*([A-Za-z_]+)/.exec(strippedStmt);
  return m ? m[1].toUpperCase() : '';
}

/** 规则引擎判定 SQL 风险等级：高危 SQL 强制先 EXPLAIN 预检并二次确认 */
export function analyzeSqlRisk(sql: string): SqlRiskReport {
  const statements = splitSqlStatements(sql);
  if (!statements.length) {
    return { risk: 'low', isWrite: false, rules: [], reason: '', statements: [] };
  }
  const rules = new Set<string>();
  const reasons: string[] = [];
  let isWrite = false;

  for (const raw of statements) {
    const stripped = stripSqlLiterals(raw);
    const upper = stripped.toUpperCase();
    const verb = leadingVerb(stripped);

    const isCteWrite = verb === 'WITH' && /\b(INSERT|UPDATE|DELETE|MERGE)\b/.test(upper);
    const stmtWrite = !READ_ONLY_VERBS.has(verb) && !(verb === 'WITH' && !isCteWrite);
    if (stmtWrite) isWrite = true;

    if (verb === 'DROP') {
      rules.add('DROP_OBJECT');
      reasons.push('包含 DROP 删除库/表/对象语句');
    } else if (verb === 'TRUNCATE') {
      rules.add('TRUNCATE_TABLE');
      reasons.push('包含 TRUNCATE 清空整表语句');
    } else if (verb === 'ALTER') {
      rules.add('ALTER_SCHEMA');
      reasons.push('包含 ALTER 修改表结构语句');
    } else if ((verb === 'DELETE' || verb === 'UPDATE') && !/\bWHERE\b/.test(upper)) {
      rules.add(`${verb}_WITHOUT_WHERE`);
      reasons.push(`${verb} 语句缺少 WHERE 条件，将影响整张表`);
    } else if (verb === 'GRANT' || verb === 'REVOKE') {
      rules.add('PRIVILEGE_CHANGE');
      reasons.push(`包含 ${verb} 权限变更语句`);
    }

    if (/\bINTO\s+(?:OUTFILE|DUMPFILE)\b|\bLOAD_FILE\s*\(|\bCOPY\b[\s\S]+\b(?:TO|FROM)\b/i.test(upper)) {
      rules.add('FILE_IO_OPERATION');
      reasons.push('包含数据库服务端文件读写操作');
    }
  }

  if (statements.length > 1 && isWrite) {
    rules.add('MULTI_STATEMENT_WRITE');
    reasons.push(`单次提交包含 ${statements.length} 条语句且含写操作`);
  }

  const ruleList = [...rules];
  const risk: SqlRiskLevel = ruleList.length > 0 ? 'high' : isWrite ? 'medium' : 'low';
  const reason = reasons.length > 0
    ? [...new Set(reasons)].join('；')
    : isWrite
      ? '写操作（带条件更新/插入）'
      : '只读查询';
  return { risk, isWrite, rules: ruleList, reason, statements };
}

// ============ 2. 凭证读取与连接构造 ============

export function listDbSources(): DbSourceSummary[] {
  const views = listCredentialViews('database');
  const out: DbSourceSummary[] = [];
  for (const v of views) {
    const rawEngine = String(v.config.engine || 'postgres').toLowerCase();
    if (rawEngine !== 'postgres' && rawEngine !== 'mysql') continue;
    const engine: DbEngine = rawEngine;
    out.push({
      code: v.code,
      name: v.name || v.code,
      engine,
      host: String(v.config.host || '127.0.0.1'),
      port: Number(v.config.port) || (engine === 'mysql' ? 3306 : 5432),
      database: String(v.config.database || ''),
      user: String(v.config.user || ''),
      ...(v.description ? { description: v.description } : {}),
      hasSecret: v.hasSecret,
    });
  }
  return out;
}

interface ResolvedDbConn {
  engine: DbEngine;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  sslMode: string;
  secretValues: string[];
}

function resolveDbConn(code: string, overrideDb?: string): ResolvedDbConn {
  const resolved = resolveCredential(code, 'sql_query');
  if (resolved.meta.type !== 'database') {
    throw new Error(`凭证「${code}」不是数据库类型`);
  }
  const rawEngine = String(resolved.meta.config.engine || 'postgres').toLowerCase();
  if (rawEngine !== 'postgres' && rawEngine !== 'mysql') {
    throw new Error(`当前数据库浏览器暂仅支持 PostgreSQL 与 MySQL（凭证引擎为 ${rawEngine}）`);
  }
  const engine: DbEngine = rawEngine;
  const password = resolved.secrets.password || resolved.secrets.value || '';
  const database = (overrideDb ?? '').trim() || String(resolved.meta.config.database || (engine === 'postgres' ? 'postgres' : ''));
  return {
    engine,
    host: String(resolved.meta.config.host || '127.0.0.1'),
    port: Number(resolved.meta.config.port) || (engine === 'mysql' ? 3306 : 5432),
    user: String(resolved.meta.config.user || (engine === 'mysql' ? 'root' : 'postgres')),
    password,
    database,
    sslMode: String(resolved.meta.config.sslMode || '').toLowerCase(),
    secretValues: password ? [password] : [],
  };
}

function safeError(e: unknown, secrets: string[]): Error {
  const msg = e instanceof Error ? e.message : String(e);
  return new Error(secrets.length ? redactSecrets(msg, secrets) : msg);
}

async function withPgClient<T>(conn: ResolvedDbConn, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const ssl = conn.sslMode === 'require' || conn.sslMode === 'verify-full'
    ? { rejectUnauthorized: conn.sslMode === 'verify-full' }
    : undefined;
  const client = new pg.Client({
    host: conn.host,
    port: conn.port,
    user: conn.user,
    password: conn.password,
    database: conn.database || 'postgres',
    connectionTimeoutMillis: 8000,
    query_timeout: QUERY_TIMEOUT_MS,
    ...(ssl ? { ssl } : {}),
  });
  try {
    await client.connect();
    return await fn(client);
  } catch (e) {
    throw safeError(e, conn.secretValues);
  } finally {
    await client.end().catch(() => {});
  }
}

async function withMysqlConn<T>(conn: ResolvedDbConn, fn: (c: mysql.Connection) => Promise<T>): Promise<T> {
  let c: mysql.Connection | null = null;
  try {
    c = await mysql.createConnection({
      host: conn.host,
      port: conn.port,
      user: conn.user,
      password: conn.password,
      ...(conn.database ? { database: conn.database } : {}),
      connectTimeout: 8000,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      ...(conn.sslMode === 'require' ? { ssl: { rejectUnauthorized: false } } : {}),
    });
    return await fn(c);
  } catch (e) {
    throw safeError(e, conn.secretValues);
  } finally {
    await c?.end().catch(() => {});
  }
}

function normalizeCell(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (Buffer.isBuffer(val)) return `0x${val.toString('hex').slice(0, 64)}`;
  if (typeof val === 'object') {
    try { return JSON.stringify(val); } catch { return String(val); }
  }
  return val;
}

// ============ 3. 元数据浏览与查询执行 ============

export async function testDbConnection(code: string): Promise<{ ok: true; engine: DbEngine; version: string; latencyMs: number }> {
  const conn = resolveDbConn(code);
  const t0 = Date.now();
  if (conn.engine === 'postgres') {
    const version = await withPgClient(conn, async (client) => {
      const r = await client.query<{ version: string }>('SELECT version() AS version');
      return String(r.rows[0]?.version || 'PostgreSQL').split(',')[0];
    });
    return { ok: true, engine: 'postgres', version, latencyMs: Date.now() - t0 };
  }
  const version = await withMysqlConn(conn, async (c) => {
    const [rows] = await c.query('SELECT VERSION() AS version');
    const first = Array.isArray(rows) ? (rows[0] as { version?: string } | undefined) : undefined;
    return `MySQL ${first?.version || ''}`.trim();
  });
  return { ok: true, engine: 'mysql', version, latencyMs: Date.now() - t0 };
}

export async function listDatabases(code: string): Promise<string[]> {
  const conn = resolveDbConn(code);
  if (conn.engine === 'postgres') {
    return withPgClient(conn, async (client) => {
      const r = await client.query<{ datname: string }>(
        'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname',
      );
      return r.rows.map((x) => x.datname);
    });
  }
  return withMysqlConn(conn, async (c) => {
    const [rows] = await c.query('SHOW DATABASES');
    const list = (Array.isArray(rows) ? rows : [])
      .map((r) => String(Object.values(r as Record<string, unknown>)[0] || ''))
      .filter((d) => d && !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(d));
    return list;
  });
}

export async function listSchemas(code: string, database?: string): Promise<string[]> {
  const conn = resolveDbConn(code, database);
  if (conn.engine === 'mysql') {
    return conn.database ? [conn.database] : [];
  }
  return withPgClient(conn, async (client) => {
    const r = await client.query<{ schema_name: string }>(
      `SELECT schema_name FROM information_schema.schemata
       WHERE schema_name NOT IN ('information_schema', 'pg_catalog')
         AND schema_name NOT LIKE 'pg_toast%'
         AND schema_name NOT LIKE 'pg_temp%'
       ORDER BY CASE WHEN schema_name = 'public' THEN 0 ELSE 1 END, schema_name`,
    );
    return r.rows.map((x) => x.schema_name);
  });
}

export async function listTables(code: string, database?: string, schema?: string): Promise<DbTableInfo[]> {
  const conn = resolveDbConn(code, database);
  if (conn.engine === 'postgres') {
    const targetSchema = (schema || 'public').trim();
    return withPgClient(conn, async (client) => {
      const r = await client.query<{ name: string; relkind: string; rows: string | null; comment: string | null }>(
        `SELECT c.relname AS name,
                c.relkind AS relkind,
                CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint::text ELSE NULL END AS rows,
                obj_description(c.oid, 'pg_class') AS comment
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm')
         ORDER BY CASE WHEN c.relkind IN ('r', 'p') THEN 0 ELSE 1 END, c.relname`,
        [targetSchema],
      );
      return r.rows.map((x) => ({
        name: x.name,
        type: x.relkind === 'v' || x.relkind === 'm' ? 'view' : 'table',
        rows: x.rows !== null ? Number(x.rows) : null,
        comment: x.comment || '',
      }));
    });
  }
  const targetDb = (database || conn.database).trim();
  if (!targetDb) return [];
  return withMysqlConn(conn, async (c) => {
    const [rows] = await c.query(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS ttype, TABLE_ROWS AS est_rows, TABLE_COMMENT AS comment
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ?
       ORDER BY CASE WHEN TABLE_TYPE = 'BASE TABLE' THEN 0 ELSE 1 END, TABLE_NAME`,
      [targetDb],
    );
    return (Array.isArray(rows) ? rows : []).map((row) => {
      const r = row as Record<string, unknown>;
      return {
        name: String(r.name || ''),
        type: String(r.ttype || '').toUpperCase().includes('VIEW') ? 'view' : 'table',
        rows: r.est_rows !== null && r.est_rows !== undefined ? Number(r.est_rows) : null,
        comment: String(r.comment || ''),
      };
    });
  });
}

export async function listColumns(
  code: string,
  table: string,
  database?: string,
  schema?: string,
): Promise<DbColumnInfo[]> {
  const conn = resolveDbConn(code, database);
  if (conn.engine === 'postgres') {
    const targetSchema = (schema || 'public').trim();
    return withPgClient(conn, async (client) => {
      const r = await client.query<{
        name: string;
        data_type: string;
        nullable: boolean;
        default_val: string | null;
        is_pk: boolean;
        comment: string | null;
      }>(
        `SELECT a.attname AS name,
                pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                NOT a.attnotnull AS nullable,
                pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_val,
                EXISTS (
                  SELECT 1 FROM pg_index i
                  WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
                ) AS is_pk,
                col_description(c.oid, a.attnum) AS comment
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attnum`,
        [targetSchema, table],
      );
      return r.rows.map((x) => ({
        name: x.name,
        type: x.data_type,
        nullable: Boolean(x.nullable),
        defaultValue: x.default_val,
        isPrimary: Boolean(x.is_pk),
        comment: x.comment || '',
      }));
    });
  }
  const targetDb = (database || conn.database).trim();
  return withMysqlConn(conn, async (c) => {
    const [rows] = await c.query(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS data_type, IS_NULLABLE AS is_null,
              COLUMN_DEFAULT AS default_val, COLUMN_KEY AS col_key, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [targetDb, table],
    );
    return (Array.isArray(rows) ? rows : []).map((row) => {
      const r = row as Record<string, unknown>;
      return {
        name: String(r.name || ''),
        type: String(r.data_type || ''),
        nullable: String(r.is_null || '').toUpperCase() === 'YES',
        defaultValue: r.default_val !== null && r.default_val !== undefined ? String(r.default_val) : null,
        isPrimary: String(r.col_key || '').toUpperCase() === 'PRI',
        comment: String(r.comment || ''),
      };
    });
  });
}

async function tryExplainStatement(conn: ResolvedDbConn, stmt: string, schema?: string): Promise<string[]> {
  const verb = leadingVerb(stripSqlLiterals(stmt));
  if (!['SELECT', 'UPDATE', 'DELETE', 'INSERT', 'WITH'].includes(verb)) return [];
  try {
    if (conn.engine === 'postgres') {
      return await withPgClient(conn, async (client) => {
        if (schema && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(schema)) {
          await client.query(`SET search_path TO "${schema}", public`);
        }
        const r = await client.query(`EXPLAIN ${stmt}`);
        return r.rows.map((row) => String(Object.values(row)[0] || ''));
      });
    }
    return await withMysqlConn(conn, async (c) => {
      const [rows] = await c.query(`EXPLAIN ${stmt}`);
      return (Array.isArray(rows) ? rows : []).map((row) => JSON.stringify(row));
    });
  } catch {
    return [];
  }
}

export async function executeDbQuery(input: {
  code: string;
  database?: string;
  schema?: string;
  sql: string;
  confirmHighRisk?: boolean;
  maxRows?: number;
}): Promise<DbQueryResult> {
  const report = analyzeSqlRisk(input.sql);
  if (!report.statements.length) {
    throw new Error('SQL 内容不能为空');
  }
  const conn = resolveDbConn(input.code, input.database);
  const maxRows = Math.min(HARD_MAX_ROWS, Math.max(1, Number(input.maxRows) || DEFAULT_MAX_ROWS));

  // 高危 SQL 必须二次确认，并尽可能附带 EXPLAIN 预查询计划
  if (report.risk === 'high' && !input.confirmHighRisk) {
    const explain = report.statements.length === 1
      ? await tryExplainStatement(conn, report.statements[0], input.schema)
      : [];
    return {
      requiresConfirm: true,
      risk: report.risk,
      rules: report.rules,
      reason: report.reason,
      explain,
      columns: [],
      rows: [],
      rowCount: 0,
      affectedRows: null,
      truncated: false,
      durationMs: 0,
      statementCount: report.statements.length,
    };
  }

  const t0 = Date.now();
  if (conn.engine === 'postgres') {
    return withPgClient(conn, async (client) => {
      if (input.schema && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(input.schema)) {
        await client.query(`SET search_path TO "${input.schema}", public`);
      }
      let columns: string[] = [];
      let rows: unknown[][] = [];
      let truncated = false;
      let affectedRows: number | null = null;
      for (const stmt of report.statements) {
        const res = await client.query({ text: stmt, rowMode: 'array' });
        if (res.fields && res.fields.length > 0) {
          columns = res.fields.map((f) => f.name);
          truncated = res.rows.length > maxRows;
          rows = res.rows.slice(0, maxRows).map((r) => r.map(normalizeCell));
        } else {
          affectedRows = typeof res.rowCount === 'number' ? res.rowCount : null;
        }
      }
      return {
        risk: report.risk,
        rules: report.rules,
        reason: report.reason,
        columns,
        rows,
        rowCount: rows.length,
        affectedRows,
        truncated,
        durationMs: Date.now() - t0,
        statementCount: report.statements.length,
      };
    });
  }

  return withMysqlConn(conn, async (c) => {
    let columns: string[] = [];
    let rows: unknown[][] = [];
    let truncated = false;
    let affectedRows: number | null = null;
    for (const stmt of report.statements) {
      const [result, fields] = await c.query({ sql: stmt, rowsAsArray: true });
      if (Array.isArray(result) && Array.isArray(fields) && fields.length > 0) {
        columns = fields.map((f) => f.name);
        truncated = result.length > maxRows;
        rows = (result as unknown[][]).slice(0, maxRows).map((r) => r.map(normalizeCell));
      } else if (result && typeof result === 'object' && 'affectedRows' in result) {
        affectedRows = Number((result as { affectedRows?: number }).affectedRows ?? 0);
      }
    }
    return {
      risk: report.risk,
      rules: report.rules,
      reason: report.reason,
      columns,
      rows,
      rowCount: rows.length,
      affectedRows,
      truncated,
      durationMs: Date.now() - t0,
      statementCount: report.statements.length,
    };
  });
}

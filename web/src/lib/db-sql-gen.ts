// 数据库结果集 SQL 生成工具（INSERT / UPDATE / 表名推断），纯函数便于单测
export type DbSqlEngine = 'postgres' | 'mysql';

/** 按数据库方言转义标识符（支持 schema.table 形式） */
export function quoteDbIdent(name: string, engine: DbSqlEngine): string {
  const quote = engine === 'mysql' ? '`' : '"';
  const esc = engine === 'mysql' ? '``' : '""';
  return name
    .split('.')
    .map((part) => {
      const clean = part.trim().replace(/^["`]|["`]$/g, '');
      return `${quote}${clean.replaceAll(quote, esc)}${quote}`;
    })
    .join('.');
}

/** 将单元格值格式化为 SQL 字面量（NULL / 布尔 / 数值 / 字符串单引号转义 / JSON） */
export function formatSqlLiteral(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  const raw = typeof val === 'object' ? JSON.stringify(val) : String(val);
  return `'${raw.replace(/'/g, "''")}'`;
}

/** 从 SELECT 语句中尽量推断主表名（支持 schema.table 与引号包裹），推断失败回退 fallbackTable */
export function inferTableNameFromSql(sql: string, fallbackTable?: string): string {
  const cleaned = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const m = /\bFROM\s+((?:["`]?[\w$-]+["`]?\.)?["`]?[\w$-]+["`]?)/i.exec(cleaned);
  if (m?.[1]) {
    const raw = m[1].replace(/["`]/g, '');
    // 排除子查询误匹配
    if (raw && !raw.startsWith('(')) return raw;
  }
  return fallbackTable?.trim() || 'table_name';
}

/** 为结果集选中行生成批量 INSERT 语句 */
export function generateInsertSql(opts: {
  engine: DbSqlEngine;
  table: string;
  columns: string[];
  rows: unknown[][];
}): string {
  const { engine, table, columns, rows } = opts;
  if (!columns.length || !rows.length) return '';
  const tbl = quoteDbIdent(table, engine);
  const colsSql = columns.map((c) => quoteDbIdent(c, engine)).join(', ');
  return rows
    .map((row) => {
      const vals = columns.map((_, i) => formatSqlLiteral(row[i])).join(', ');
      return `INSERT INTO ${tbl} (${colsSql}) VALUES (${vals});`;
    })
    .join('\n');
}

/**
 * 为结果集选中行生成批量 UPDATE 语句：
 * 优先使用已知主键列作为 WHERE 条件；否则优先匹配 id 列，最后回退到第一列。
 * WHERE 中遇到 NULL 自动使用 IS NULL 而非 = NULL。
 */
export function generateUpdateSql(opts: {
  engine: DbSqlEngine;
  table: string;
  columns: string[];
  rows: unknown[][];
  primaryKeys?: string[];
}): string {
  const { engine, table, columns, rows, primaryKeys } = opts;
  if (!columns.length || !rows.length) return '';
  const tbl = quoteDbIdent(table, engine);

  const pkSet = new Set((primaryKeys || []).map((k) => k.toLowerCase()));
  let whereIndices = columns
    .map((c, idx) => (pkSet.has(c.toLowerCase()) ? idx : -1))
    .filter((idx) => idx >= 0);

  if (!whereIndices.length) {
    const idIdx = columns.findIndex((c) => c.toLowerCase() === 'id');
    whereIndices = [idIdx >= 0 ? idIdx : 0];
  }
  const whereSet = new Set(whereIndices);
  const setIndices = columns.map((_, idx) => idx).filter((idx) => !whereSet.has(idx));
  // 只有单列时保留在 SET 里避免语法非法
  const effectiveSetIndices = setIndices.length ? setIndices : whereIndices;

  return rows
    .map((row) => {
      const setPart = effectiveSetIndices
        .map((i) => `${quoteDbIdent(columns[i], engine)} = ${formatSqlLiteral(row[i])}`)
        .join(', ');
      const wherePart = whereIndices
        .map((i) => {
          const val = row[i];
          const col = quoteDbIdent(columns[i], engine);
          return val === null || val === undefined ? `${col} IS NULL` : `${col} = ${formatSqlLiteral(val)}`;
        })
        .join(' AND ');
      return `UPDATE ${tbl} SET ${setPart} WHERE ${wherePart};`;
    })
    .join('\n');
}

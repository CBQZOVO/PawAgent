/**
 * 通用结果集表格数据解析、排序、过滤与导出工具（供 TableCard 使用）。
 */

export type TableCell = string | number | boolean | null;

export interface TablePayload {
  __paw_table__: true;
  title?: string;
  columns: string[];
  rows: TableCell[][];
  rowCount: number;
  totalRows?: number;
  truncated?: boolean;
  sql?: string;
  engine?: string;
  database?: string;
  durationMs?: number;
  note?: string;
}

export type SortDir = 'asc' | 'desc' | null;

/** 解析 render_table / sql_query 输出的 JSON 载荷；无效时返回 null */
export function parseTablePayload(text: string): TablePayload | null {
  if (!text || !text.trim()) return null;
  try {
    const obj = JSON.parse(text) as Partial<TablePayload>;
    if (!obj || obj.__paw_table__ !== true || !Array.isArray(obj.columns) || !Array.isArray(obj.rows)) {
      return null;
    }
    return {
      __paw_table__: true,
      title: typeof obj.title === 'string' ? obj.title : undefined,
      columns: obj.columns.map(String),
      rows: obj.rows.map((r) => (Array.isArray(r) ? r : [r])),
      rowCount: typeof obj.rowCount === 'number' ? obj.rowCount : obj.rows.length,
      totalRows: typeof obj.totalRows === 'number' ? obj.totalRows : undefined,
      truncated: obj.truncated === true,
      sql: typeof obj.sql === 'string' ? obj.sql : undefined,
      engine: typeof obj.engine === 'string' ? obj.engine : undefined,
      database: typeof obj.database === 'string' ? obj.database : undefined,
      durationMs: typeof obj.durationMs === 'number' ? obj.durationMs : undefined,
      note: typeof obj.note === 'string' ? obj.note : undefined,
    };
  } catch {
    return null;
  }
}

export function cellToText(v: TableCell): string {
  if (v === null || v === undefined) return '';
  return String(v);
}

/** 关键字过滤 + 列排序（数字优先按数值比较，其余按 localeCompare） */
export function filterAndSortRows(
  rows: TableCell[][],
  query: string,
  sortCol: number | null,
  sortDir: SortDir,
): TableCell[][] {
  const q = query.trim().toLowerCase();
  let result = q
    ? rows.filter((row) => row.some((c) => c !== null && String(c).toLowerCase().includes(q)))
    : rows;

  if (sortCol !== null && sortDir) {
    const factor = sortDir === 'asc' ? 1 : -1;
    result = [...result].sort((a, b) => {
      const av = a[sortCol];
      const bv = b[sortCol];
      if (av === bv) return 0;
      if (av === null || av === undefined || av === '') return 1;
      if (bv === null || bv === undefined || bv === '') return -1;
      const an = typeof av === 'number' ? av : Number(av);
      const bn = typeof bv === 'number' ? bv : Number(bv);
      if (!Number.isNaN(an) && !Number.isNaN(bn) && String(av).trim() !== '' && String(bv).trim() !== '') {
        return (an - bn) * factor;
      }
      return String(av).localeCompare(String(bv), 'zh-CN', { numeric: true }) * factor;
    });
  }
  return result;
}

/** 导出 RFC 4180 CSV（带 UTF-8 BOM 方便 Excel 直接打开不乱码） */
export function tableToCsv(columns: string[], rows: TableCell[][], withBom = false): string {
  const esc = (v: TableCell) => {
    const s = cellToText(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    columns.map(esc).join(','),
    ...rows.map((r) => columns.map((_, i) => esc(r[i] ?? null)).join(',')),
  ];
  return (withBom ? '\uFEFF' : '') + lines.join('\r\n');
}

/** 导出 GFM Markdown 表格 */
export function tableToMarkdown(columns: string[], rows: TableCell[][]): string {
  if (!columns.length) return '';
  const esc = (v: TableCell) => cellToText(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const head = `| ${columns.map(esc).join(' | ')} |`;
  const sep = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${columns.map((_, i) => esc(r[i] ?? null)).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

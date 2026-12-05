// render_table 工具：通用结果集表格展示工具。
// 支持任意结构化数据（SQL 结果、接口 JSON 列表、对比清单、巡检报告）在对话区直接渲染为可排序、可搜索、可导出 CSV/Markdown 的交互式表格卡片。
import type { ToolSchema } from '@paw/kernel';

export type TableCell = string | number | boolean | null;

export interface PawTablePayload {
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

const MAX_ROWS = 500;
const MAX_COLS = 60;
const MAX_CELL_CHARS = 8000;

export const RENDER_TABLE_SCHEMA: ToolSchema = {
  name: 'render_table',
  description: 'Render structured tabular data as an interactive table card in the chat (sortable, searchable, paginated, JSON cell inspector, CSV/Markdown export). Use this for SQL results, comparison matrices, audit reports, or any structured multi-row dataset. Accepts either (columns + rows as 2D array) or (rows as array of objects).',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Table title shown on the card header' },
      columns: {
        type: 'array',
        items: { type: 'string' },
        description: 'Column names (optional if rows are objects — will be inferred from object keys)',
      },
      rows: {
        type: 'array',
        description: 'Row data: either array of arrays matching columns, or array of objects { col: value }',
      },
      sql: { type: 'string', description: 'Optional SQL query associated with this result set' },
      note: { type: 'string', description: 'Optional footer note or summary' },
      summary: { type: 'string', description: '用简体中文简述表格内容，20字以内' },
    },
    required: ['rows'],
  },
};

export function normalizeCell(v: unknown): TableCell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean' || typeof v === 'number') return Number.isNaN(v) ? null : v;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > MAX_CELL_CHARS ? s.slice(0, MAX_CELL_CHARS) + '…' : s;
}

export function executeRenderTable(args: Record<string, unknown>): string {
  const rawRows = Array.isArray(args.rows) ? args.rows : null;
  if (!rawRows) throw new Error('缺少 rows 参数：请传入数组形式的行数据');

  let columns: string[] = Array.isArray(args.columns)
    ? args.columns.map((c) => String(c)).slice(0, MAX_COLS)
    : [];

  // 若未显式传 columns 且行数据是对象数组，自动收集键名作为列头
  if (!columns.length && rawRows.length > 0 && rawRows[0] && typeof rawRows[0] === 'object' && !Array.isArray(rawRows[0])) {
    const keySet = new Set<string>();
    for (const r of rawRows.slice(0, 50)) {
      if (r && typeof r === 'object' && !Array.isArray(r)) {
        for (const k of Object.keys(r as Record<string, unknown>)) {
          keySet.add(k);
          if (keySet.size >= MAX_COLS) break;
        }
      }
      if (keySet.size >= MAX_COLS) break;
    }
    columns = Array.from(keySet);
  }

  if (!columns.length && rawRows.length > 0 && Array.isArray(rawRows[0])) {
    columns = rawRows[0].slice(0, MAX_COLS).map((_, i) => `列 ${i + 1}`);
  }

  const totalRows = rawRows.length;
  const truncated = totalRows > MAX_ROWS;
  const slice = rawRows.slice(0, MAX_ROWS);

  const rows: TableCell[][] = slice.map((r) => {
    if (Array.isArray(r)) {
      return columns.map((_, idx) => normalizeCell(r[idx]));
    }
    if (r && typeof r === 'object') {
      const obj = r as Record<string, unknown>;
      return columns.map((col) => normalizeCell(obj[col]));
    }
    return [normalizeCell(r)];
  });

  if (!columns.length && rows.length > 0) {
    columns = ['值'];
  }

  const payload: PawTablePayload = {
    __paw_table__: true,
    ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
    columns,
    rows,
    rowCount: rows.length,
    ...(truncated ? { totalRows, truncated: true } : {}),
    ...(typeof args.sql === 'string' && args.sql.trim() ? { sql: args.sql.trim() } : {}),
    ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
  };

  return JSON.stringify(payload);
}

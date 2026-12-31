import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { FS_TOOL_SCHEMAS, executeFsTool } from '../tools/fs.js';
import { EDIT_TOOL_SCHEMAS, executeEditTool } from '../tools/edit.js';
import { ANALYZE_CODE_IMPACT_SCHEMA, executeAnalyzeCodeImpact } from '../tools/dep-graph.js';
import { JAVA_DECOMPILE_SCHEMA, executeJavaDecompile } from '../tools/java-decompile.js';
import { READ_LOG_SCHEMA, executeReadLog } from '../tools/log.js';
import { ARCHIVE_TOOL_SCHEMAS, executeArchiveTool } from '../tools/archive.js';
import { PSD_TOOL_SCHEMAS, executePsdTool } from '../tools/psd.js';
import { spillLargeOutput } from '../tools/output-guard.js';
import { resolveToolPath } from '../workspace.js';
import { recordFileChange } from '../snapshots.js';
import { getStaticHtmlServer } from '../static-html-server.js';
import type { ServerToolExecCtx } from './types.js';

/** 写出 HTML 后主动在内置浏览器预览（WorkBuddy 同款：产出即打开，key 相同只刷新同一标签） */
function emitHtmlPreview(abs: string | null, ctx: ServerToolExecCtx): void {
  if (!abs) return;
  const ext = path.extname(abs).toLowerCase();
  if (ext !== '.html' && ext !== '.htm') return;
  const url = getStaticHtmlServer()?.buildUrl(abs);
  if (!url) return;
  ctx.emit({ type: 'open_browser', url, key: `preview:${abs}`, title: path.basename(abs) });
}

export const READ_FILE_SCHEMA: ToolSchema = {
  name: 'read_file',
  description: 'Read a text file with line numbers. Absolute path, or relative to workspace root. For big files use offset/limit to read a range (default: first 2000 lines). Output lines are prefixed "N\t" — copy text AFTER the tab when using edit_file.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path, or path relative to workspace root' },
      offset: { type: 'number', description: 'First line to read (1-based, default 1)' },
      limit: { type: 'number', description: 'Max lines to read (default 2000)' },
      summary: { type: 'string', description: '用简体中文简述要读什么，20字以内' },
    },
    required: ['path'],
  },
};

export const workspaceFsPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'workspace-fs',
  tools: [
    {
      schema: READ_FILE_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: async (args, _id, ctx) => {
        const abs = await resolveToolPath(String(args.path), ctx.workspace);
        const st = await stat(abs).catch(() => null);
        if (st?.isDirectory()) {
          const listing = await executeFsTool('list_dir', { path: abs }, ctx.workspace, ctx.signal);
          return `[提示：该路径是目录而非文件，已直接返回目录列表；后续查看目录请调用 list_dir]\n${listing}`;
        }
        if (st && st.size > 8 * 1024 * 1024) {
          throw new Error(`文件超过 8MB（${(st.size / 1024 / 1024).toFixed(1)}MB），read_file 不支持整读；请用 run_command 的 head/tail/grep 分段查看`);
        }
        const rawBuf = await readFile(abs);
        let full: string;
        if (rawBuf.length >= 2 && rawBuf[0] === 0xff && rawBuf[1] === 0xfe) {
          // UTF-16LE BOM 文本（如 Windows / .NET 生成的 patch.xml）：含 0x00 字节但并非二进制
          full = new TextDecoder('utf-16le').decode(rawBuf.subarray(2)).replace(/\r\n/g, '\n');
        } else if (rawBuf.length >= 2 && rawBuf[0] === 0xfe && rawBuf[1] === 0xff) {
          full = new TextDecoder('utf-16be').decode(rawBuf.subarray(2)).replace(/\r\n/g, '\n');
        } else {
          full = rawBuf.toString('utf-8');
          if (full.includes('\u0000')) {
            throw new Error(`该文件包含二进制数据（${abs}），read_file 只用于纯文本代码/配置；图片请改用 read_image，PSD/PSB 请改用 psd_inspect / psd_metadata / psd_preview / psd_extract_layer，Office/PDF 文档请改用 document_text，zip/jar/.skill 请改用 archive_list / archive_read / archive_extract`);
          }
        }
        const lines = full.split('\n');
        const offset = Math.max(1, Number(args.offset) || 1);
        const limit = Math.min(5000, Math.max(1, Number(args.limit) || 2000));
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        // 单行超长截断防爆（2026-12-06 实锤：压缩 JSON 单行 970KB 导致 read_file(limit=80) 吐出近 1MB）
        const MAX_LINE_CHARS = 4000;
        const numbered = slice.map((l, i) => {
          const text = l.length > MAX_LINE_CHARS
            ? `${l.slice(0, MAX_LINE_CHARS)}…[该行共 ${l.length} 字符已截断，结构化大文件建议用 json_query / search_content]`
            : l;
          return `${offset + i}\t${text}`;
        }).join('\n');
        const end = offset - 1 + slice.length;
        const rawOut = numbered + (end < lines.length ? `\n…[共 ${lines.length} 行，已显示 ${offset}-${end}，用 offset=${end + 1} 继续读]` : '');
        return spillLargeOutput(rawOut, { toolName: 'read_file', maxChars: 64_000 });
      },
    },
    ...FS_TOOL_SCHEMAS.map((schema) => ({
      schema,
      meta: { readOnly: true, prunable: true },
      execute: (args: Record<string, unknown>, _id: string, ctx: ServerToolExecCtx) =>
        executeFsTool(schema.name, args, ctx.workspace, ctx.signal),
    })),
    {
      schema: ANALYZE_CODE_IMPACT_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: (args: Record<string, unknown>, _id: string, ctx: ServerToolExecCtx) =>
        executeAnalyzeCodeImpact(args, ctx.workspace, ctx.signal),
    },
    {
      schema: JAVA_DECOMPILE_SCHEMA,
      meta: { readOnly: true, prunable: true, deferred: true },
      execute: (args: Record<string, unknown>, _id: string, ctx: ServerToolExecCtx) =>
        executeJavaDecompile(args, ctx.workspace, ctx.signal),
    },
    {
      schema: READ_LOG_SCHEMA,
      meta: { readOnly: true, prunable: true, deferred: true },
      execute: (args: Record<string, unknown>, _id: string, ctx: ServerToolExecCtx) =>
        executeReadLog(args, ctx.workspace),
    },
    ...ARCHIVE_TOOL_SCHEMAS.map((schema) => ({
      schema,
      meta: { readOnly: schema.name !== 'archive_extract', mutating: schema.name === 'archive_extract', prunable: true, deferred: true },
      execute: (args: Record<string, unknown>, _id: string, ctx: ServerToolExecCtx) =>
        executeArchiveTool(schema.name, args, ctx.workspace),
    })),
    ...PSD_TOOL_SCHEMAS.map((schema) => ({
      schema,
      meta: { readOnly: schema.name !== 'psd_extract_layer', mutating: schema.name === 'psd_extract_layer', prunable: true, deferred: true },
      execute: (args: Record<string, unknown>, id: string, ctx: ServerToolExecCtx) =>
        executePsdTool(schema.name, args, id, ctx),
    })),
    ...EDIT_TOOL_SCHEMAS.map((schema) => ({
      schema,
      meta: { mutating: true },
      execute: async (args: Record<string, unknown>, _id: string, ctx: ServerToolExecCtx) => {
        const abs = typeof args.path === 'string'
          ? await resolveToolPath(args.path, ctx.workspace).catch(() => null)
          : null;
        const before = abs ? await readFile(abs, 'utf-8').catch(() => null) : null;
        const content = await executeEditTool(schema.name, args, ctx.workspace);
        if (abs && ctx.sessionId) {
          const after = await readFile(abs, 'utf-8').catch(() => null);
          await recordFileChange(ctx.sessionId, abs, before, after);
        }
        if (schema.name === 'write_file' || schema.name === 'edit_file' || schema.name === 'multi_edit') emitHtmlPreview(abs, ctx);
        return content;
      },
    })),
  ],
};

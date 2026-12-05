import path from 'node:path';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { webSearch, webSearchDescription } from '../tools/web-search.js';
import { WEB_FETCH_SCHEMA, webFetch } from '../tools/web-fetch.js';
import { getStaticHtmlServer } from '../static-html-server.js';
import { getWorkspaceRoot } from '../workspace.js';
import type { ServerToolExecCtx } from './types.js';

export const WEB_SEARCH_SCHEMA: ToolSchema = {
  name: 'web_search',
  description: webSearchDescription(),
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'The search query' },
      allowed_domains: { type: 'array', items: { type: 'string' }, description: 'Only these domains' },
      blocked_domains: { type: 'array', items: { type: 'string' }, description: 'Exclude these domains' },
      summary: { type: 'string', description: '用简体中文简述本次调用的目的，25字以内，便于用户了解进展。' },
    },
    required: ['query'],
  },
};

export const OPEN_BROWSER_SCHEMA: ToolSchema = {
  name: 'open_browser',
  description: 'Open a web page in Paw\'s right-hand built-in browser panel so the user can view or interact with it (e.g. local dev server http://localhost:3000, documentation, dashboards). Also accepts a local .html/.htm file path or file:// URL — it is served through Paw\'s isolated static preview server, so you do NOT need to start your own http server just to preview a generated HTML file. Use this whenever the user asks to open/show a webpage or a local HTML prototype.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Target webpage URL (http:// or https://, or bare domain / localhost:port), or a local .html/.htm file path / file:// URL' },
      title: { type: 'string', description: 'Optional tab title' },
      summary: { type: 'string', description: '用简体中文简述打开什么页面，20字以内' },
    },
    required: ['url'],
  },
};

function normalizeHttpUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  // 本机绝对路径（/Users/…、C:\…）不是网址：直接补 https:// 会得到 `https:///Users/…`，
  // new URL 把首段目录名当 host（host="Users"）判成合法 https，模型传本地文件时就会被误开成一个不存在的站点。
  if (s.startsWith('/') || /^[a-z]:[\\/]/i.test(s)) return null;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s);
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `${local ? 'http' : 'https'}://${s}`;
  try {
    const u = new URL(candidate);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * 把本地 HTML 路径 / file:// URL 解析成绝对文件路径（只认 .html/.htm）。
 * 为什么要支持：模型写完原型最自然的动作就是 open_browser 打开那个文件，
 * 2026-12-03 会话里它被「仅支持 http/https」拒掉后，改成自己起 python http.server，
 * 端口/生命周期全靠它自己管，白白多花几轮（还可能起不来）。
 * 预览仍走 static-html-server 的不可猜 token + 独立端口，不放开 file:// 直接进内置浏览器。
 */
function resolveLocalHtml(raw: string, workspace?: string | null): { filePath: string; suffix: string } | null {
  const s = raw.trim();
  if (!s) return null;
  let filePath = s;
  let suffix = '';
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol !== 'file:') return null;
      suffix = `${u.search}${u.hash}`;
      u.search = '';
      u.hash = '';
      // 用 fileURLToPath 而非 decodeURIComponent(u.pathname)：
      // 既能正确处理 Windows 盘符（file:///C:/... → C:\...），又能拒绝非本机 host（file://evil.com/...）。
      filePath = fileURLToPath(u);
    } catch { return null; }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    return null; // 其它协议（http/https 已由 normalizeHttpUrl 处理）
  } else if (!s.startsWith('/') && !/^[a-z]:[\\/]/i.test(s)) {
    // 相对路径（如 _preview/demo.html）：仅当含后缀 .html/.htm 且不包含协议/域名特征时，基于工作区解析
    if (!workspace || !/\.html?(?:[?#].*)?$/i.test(s) || /^[a-z0-9-]+\.[a-z]{2,}\//i.test(s)) {
      return null;
    }
    const qIdx = s.search(/[?#]/);
    if (qIdx >= 0) {
      suffix = s.slice(qIdx);
      filePath = path.resolve(workspace, s.slice(0, qIdx));
    } else {
      filePath = path.resolve(workspace, s);
    }
  }
  if (!/\.html?$/i.test(filePath)) return null;
  return { filePath: path.resolve(filePath), suffix };
}

export const webPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'web',
  tools: [
    {
      schema: WEB_SEARCH_SCHEMA,
      meta: { readOnly: true },
      execute: (args, _id, ctx) => webSearch(args, ctx.signal),
    },
    {
      schema: WEB_FETCH_SCHEMA,
      meta: { readOnly: false, prunable: true },
      execute: (args, _id, ctx) => webFetch(args, ctx.signal),
    },
    {
      schema: OPEN_BROWSER_SCHEMA,
      meta: { readOnly: true },
      execute: async (args, _id, ctx) => {
        const raw = String(args.url ?? '');
        const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
        // 本地 HTML 先判：绝对路径 `/var/…/a.html` 会被 normalizeHttpUrl 补成 `https:///var/…`，
        // new URL 把首段当 host（host="var"）而误判成合法 https，所以不能先走 http 分支。
        const wsRoot = ctx.workspace === undefined ? await getWorkspaceRoot() : ctx.workspace;
        const localHtml = resolveLocalHtml(raw, wsRoot);
        if (localHtml) {
          if (!(await stat(localHtml.filePath).then((s) => s.isFile()).catch(() => false))) {
            throw new Error(`本地 HTML 文件不存在：${localHtml.filePath}`);
          }
          const preview = getStaticHtmlServer()?.buildUrl(localHtml.filePath, localHtml.suffix);
          if (!preview) throw new Error('本地 HTML 预览服务未启动，请改用 http:// 地址');
          ctx.emit({ type: 'open_browser', url: preview, key: `preview:${localHtml.filePath}`, ...(title ? { title } : {}) });
          return `已在右侧内置浏览器打开本地文件：${localHtml.filePath}\n（通过隔离预览地址 ${preview} 提供，无需自己起 http 服务）`;
        }
        const url = normalizeHttpUrl(raw);
        if (url) {
          ctx.emit({ type: 'open_browser', url, ...(title ? { title } : {}) });
          return `已在右侧内置浏览器打开：${url}`;
        }
        throw new Error('无效的网址：仅支持 http:// 或 https:// 页面地址，或本地 .html/.htm 文件路径');
      },
    },
  ],
};

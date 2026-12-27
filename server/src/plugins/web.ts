import path from 'node:path';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { webSearch, webSearchDescription } from '../tools/web-search.js';
import { WEB_FETCH_SCHEMA, webFetch } from '../tools/web-fetch.js';
import { HTTP_REQUEST_SCHEMA, executeHttpRequest, isReadOnlyHttpMethod } from '../tools/http-request.js';
import { getStaticHtmlServer } from '../static-html-server.js';
import { getWorkspaceRoot } from '../workspace.js';
import { matchConnectionByUrl, resolveBusinessPageUrl } from '../connections.js';
import {
  BROWSER_CONTROL_SCHEMAS,
  clearSilentBrowserOwner,
  executeBrowserControl,
  hasSilentBrowserOwner,
  maybeAttachBrowserScreenshot,
  openSilentBrowser,
} from '../tools/browser-control.js';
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
  description: 'Open a web page in Paw\'s built-in browser so the user or browser_* tools can view/interact with it. In subagents (or when background=true), opens in an isolated silent background CDP window and returns the real tab_id without touching the right-hand panel. If the target URL matches a configured system connection with SSO (or if connection code is passed), automatically performs SSO login and opens in that connection\'s persistent cookie partition. Also accepts a local .html/.htm file path or file:// URL.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Target webpage URL (http(s), or relative path when connection is specified), or a local .html/.htm file path / file:// URL' },
      connection: { type: 'string', description: 'Optional system connection code to force SSO login & cookie partition for that system' },
      title: { type: 'string', description: 'Optional tab title' },
      background: { type: 'boolean', description: 'Optional: open in an isolated silent background CDP window without opening/stealing the right-hand browser panel (subagents enable this automatically)' },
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
      schema: HTTP_REQUEST_SCHEMA,
      meta: {
        prunable: true,
        mutating: (args) => !isReadOnlyHttpMethod(args),
      },
      execute: (args, _id, ctx) => executeHttpRequest(args, ctx.signal),
    },
    {
      schema: OPEN_BROWSER_SCHEMA,
      meta: { readOnly: true },
      execute: async (args, _id, ctx) => {
        const raw = String(args.url ?? '');
        const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
        const isSubagent = (ctx.depth ?? 0) >= 1;
        const useSilent = isSubagent || args.background === true;
        const ownerId = isSubagent
          ? (ctx.turnId || ctx.sessionId || undefined)
          : (ctx.sessionId ? `main:${ctx.sessionId}` : undefined);

        const openResolved = async (opts: {
          url: string;
          key?: string;
          partition?: string;
          title?: string;
          visibleMsg: string;
          silentPrefix: string;
        }): Promise<string> => {
          if (useSilent) {
            const opened = await openSilentBrowser({
              url: opts.url,
              partition: opts.partition,
              ownerId,
            }, ctx.signal);
            const titlePart = opened.title ? `，标题：${opened.title}` : '';
            return `${opts.silentPrefix}：${opened.url}（后台静默 CDP 窗口，tab_id=${opened.tabId}${titlePart}；后续 browser_* 调用将自动绑定此标签页，也可显式传 tab_id=${opened.tabId}）`;
          }
          clearSilentBrowserOwner(ownerId);
          ctx.emit({
            type: 'open_browser',
            url: opts.url,
            ...(opts.key ? { key: opts.key } : {}),
            ...(opts.partition ? { partition: opts.partition } : {}),
            ...(opts.title ? { title: opts.title } : {}),
          });
          return opts.visibleMsg;
        };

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
          return openResolved({
            url: preview,
            key: `preview:${localHtml.filePath}`,
            title,
            visibleMsg: `已在右侧内置浏览器打开本地文件：${localHtml.filePath}\n（通过隔离预览地址 ${preview} 提供，无需自己起 http 服务）`,
            silentPrefix: `已在后台打开本地 HTML 文件（${localHtml.filePath}）`,
          });
        }
        const connCode = typeof args.connection === 'string' && args.connection.trim() ? args.connection.trim() : '';
        if (connCode) {
          let targetPath = raw.trim() || '/';
          const query: Record<string, string> = {};
          if (/^https?:\/\//i.test(targetPath)) {
            const u = new URL(targetPath);
            // hash 路由（#/main）必须原样带上：SPA 的真实页面在 hash 里，丢了就只打开外壳
            targetPath = `${u.pathname}${u.hash}`;
            for (const [k, v] of u.searchParams.entries()) query[k] = v;
          } else {
            const qIdx = targetPath.indexOf('?');
            if (qIdx >= 0) {
              const sp = new URLSearchParams(targetPath.slice(qIdx + 1));
              for (const [k, v] of sp.entries()) query[k] = v;
              targetPath = targetPath.slice(0, qIdx) || '/';
            }
          }
          const resolved = await resolveBusinessPageUrl(connCode, { path: targetPath, query, title });
          return openResolved({
            url: resolved.url,
            key: `sso:${connCode}:${targetPath}`,
            partition: resolved.partition,
            title: resolved.title,
            visibleMsg: `已通过连接 ${connCode}（自动 SSO 鉴权）在右侧内置浏览器打开：${targetPath}`,
            silentPrefix: `已通过连接 ${connCode}（自动 SSO 鉴权）在后台打开`,
          });
        }

        const url = normalizeHttpUrl(raw);
        if (url) {
          const matched = matchConnectionByUrl(url);
          if (matched?.hasSso) {
            // 同样按 Agent 传的完整地址原样换票（保留 hash 路由），不让它去拼相对路径
            const target = new URL(url);
            const targetPath = `${target.pathname}${target.hash}`;
            const resolved = await resolveBusinessPageUrl(matched.conn.code, {
              path: targetPath,
              query: matched.query,
              title,
            });
            return openResolved({
              url: resolved.url,
              key: `sso:${matched.conn.code}:${targetPath}`,
              partition: resolved.partition,
              title: resolved.title,
              visibleMsg: `已自动匹配系统连接 ${matched.conn.code} 并走 SSO 免密登录打开：${url}`,
              silentPrefix: `已自动匹配系统连接 ${matched.conn.code} 并走 SSO 免密登录在后台打开`,
            });
          }
          return openResolved({
            url,
            partition: matched ? `persist:conn-${matched.conn.code}` : undefined,
            title,
            visibleMsg: `已在右侧内置浏览器打开：${url}`,
            silentPrefix: '已在后台打开',
          });
        }
        throw new Error('无效的网址：仅支持 http:// 或 https:// 页面地址，或本地 .html/.htm 文件路径');
      },
    },
    ...BROWSER_CONTROL_SCHEMAS.map((schema) => ({
      schema,
      meta: {
        readOnly: schema.name !== 'browser_act',
        mutating: schema.name === 'browser_act',
        prunable: true,
      },
      execute: async (args: Record<string, unknown>, id: string, ctx: ServerToolExecCtx) => {
        const isSubagent = (ctx.depth ?? 0) >= 1;
        const candidateOwner = isSubagent
          ? (ctx.turnId || ctx.sessionId || undefined)
          : (ctx.sessionId ? `main:${ctx.sessionId}` : undefined);
        const ownerId = isSubagent
          ? candidateOwner
          : (hasSilentBrowserOwner(candidateOwner) ? candidateOwner : undefined);
        const output = await executeBrowserControl(schema.name, args, ctx.signal, undefined, ownerId);
        return maybeAttachBrowserScreenshot(id, schema.name, output, ctx.gateway);
      },
    })),
  ],
};

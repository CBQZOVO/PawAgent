// 通用轻量 HTTP 探测与接口调试工具：http_request。
// 面向本机调试（localhost / 127.0.0.1）与无需预登记系统连接的自定义 HTTP 请求（支持 GET/POST/PUT/PATCH/DELETE/HEAD、
// 自定义 headers/query/body），免去模型手写易错的 curl 引号转义或临时 Python urllib 脚本。
// 已配置的系统连接（含自动凭据/SSO 注入）请优先使用 call_api；纯网页正文阅读请优先使用 web_fetch。
import type { ToolSchema } from '@paw/shared';
import { spillLargeOutput } from './output-guard.js';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 16_000;
const HARD_MAX_CHARS = 48_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;

const KEEP_RESPONSE_HEADERS = new Set([
  'content-type', 'content-length', 'location', 'cache-control',
  'x-request-id', 'x-trace-id', 'x-ratelimit-remaining', 'etag', 'server',
]);

export const HTTP_REQUEST_SCHEMA: ToolSchema = {
  name: 'http_request',
  description: 'Send a structured HTTP request (GET/POST/PUT/PATCH/DELETE/HEAD) to localhost/local services or arbitrary HTTP(S) endpoints with custom headers, query params, and JSON/text body. Prefer this over run_command("curl ...") or Python urllib for debugging local APIs (e.g. http://localhost:5200/...) or testing REST endpoints. For registered internal connections with managed credentials/SSO, use call_api instead; for reading public web pages as text, use web_fetch.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full http:// or https:// URL' },
      method: {
        type: 'string',
        enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
        description: 'HTTP method (default GET)',
      },
      query: { type: 'object', description: 'Optional query parameters (flat key → value)' },
      headers: { type: 'object', description: 'Optional request headers (flat key → string)' },
      body: { description: 'Optional request body (string, or JSON object auto-serialized with Content-Type: application/json)' },
      timeout_ms: { type: 'number', description: 'Request timeout in ms (default 20000, max 60000)' },
      follow_redirects: { type: 'boolean', description: 'Follow 3xx redirects up to 5 hops (default true; strips Authorization/Cookie on cross-origin redirect)' },
      max_chars: { type: 'number', description: 'Max response body chars returned (default 16000, max 48000)' },
      summary: { type: 'string', description: '用简体中文简述接口探测目的，20字以内' },
    },
    required: ['url'],
  },
};

export function isReadOnlyHttpMethod(args: Record<string, unknown>): boolean {
  const m = String(args.method || 'GET').trim().toUpperCase();
  return m === 'GET' || m === 'HEAD';
}

export async function executeHttpRequest(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
  if (!rawUrl) throw new Error('缺少 url 参数');

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`无效的 URL：${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('url 必须以 http:// 或 https:// 开头');
  }

  const method = String(args.method || 'GET').trim().toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    throw new Error(`不支持的 HTTP 方法：${method}（可选：GET/POST/PUT/PATCH/DELETE/HEAD）`);
  }

  if (args.query && typeof args.query === 'object' && !Array.isArray(args.query)) {
    for (const [k, v] of Object.entries(args.query as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
  }

  const headers: Record<string, string> = { Accept: 'application/json, text/plain, */*' };
  if (args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)) {
    for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
      if (!k || v === undefined || v === null) continue;
      headers[k] = String(v);
    }
  }

  let body: string | undefined;
  if (args.body !== undefined && args.body !== null && method !== 'GET' && method !== 'HEAD') {
    const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (typeof args.body === 'string') {
      body = args.body;
      if (!hasCt) headers['Content-Type'] = 'text/plain; charset=utf-8';
    } else {
      body = JSON.stringify(args.body);
      if (!hasCt) headers['Content-Type'] = 'application/json';
    }
  }

  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(Number(args.timeout_ms) || DEFAULT_TIMEOUT_MS)));
  const maxChars = Math.min(HARD_MAX_CHARS, Math.max(500, Math.floor(Number(args.max_chars) || DEFAULT_MAX_CHARS)));
  const followRedirects = args.follow_redirects !== false;

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const started = Date.now();
  let curUrl = url.toString();
  let curMethod = method;
  let curHeaders = { ...headers };
  let curBody = body;
  let res: Response | null = null;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(curUrl, {
        method: curMethod,
        headers: curHeaders,
        body: curBody,
        redirect: 'manual',
        signal: combinedSignal,
      });
      if (!followRedirects || res.status < 300 || res.status >= 400) break;
      const loc = res.headers.get('location');
      if (!loc) break;
      if (hop === MAX_REDIRECTS) throw new Error(`重定向超过 ${MAX_REDIRECTS} 次`);
      const prevOrigin = new URL(curUrl).origin;
      const nextUrl = new URL(loc, curUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error(`拒绝重定向到非 http(s) 协议：${nextUrl.protocol}`);
      }
      if (nextUrl.origin !== prevOrigin) {
        // 跨源重定向时剥离敏感头，防止凭据外泄
        for (const k of Object.keys(curHeaders)) {
          if (/^(authorization|cookie|proxy-authorization|x-api-key|x-auth-token)$/i.test(k)) {
            delete curHeaders[k];
          }
        }
      }
      await res.body?.cancel().catch(() => {});
      curUrl = nextUrl.toString();
      if (res.status !== 307 && res.status !== 308) {
        curMethod = 'GET';
        curBody = undefined;
      }
    }
  } catch (e) {
    const err = e as Error;
    if (timeoutSignal.aborted && !signal?.aborted) {
      throw new Error(`${method} ${curUrl} 请求超时（${timeoutMs}ms）`);
    }
    throw new Error(`${method} ${curUrl} 请求失败：${err.message}`);
  }

  if (!res) throw new Error(`${method} ${curUrl} 未收到响应`);

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let downloadCapped = false;
  if (method !== 'HEAD' && res.body) {
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      totalBytes += value.byteLength;
      if (totalBytes >= MAX_DOWNLOAD_BYTES) {
        downloadCapped = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
  }
  const ms = Date.now() - started;

  const respHeaders: string[] = [];
  res.headers.forEach((v, k) => {
    if (KEEP_RESPONSE_HEADERS.has(k.toLowerCase())) respHeaders.push(`  ${k}: ${v}`);
  });

  const ct = res.headers.get('content-type') || '';
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  let bodyText = '';
  if (method === 'HEAD') {
    bodyText = '（HEAD 请求无响应体）';
  } else if (/^(image|audio|video|font)\/|^application\/(octet-stream|pdf|zip|gzip)/i.test(ct)) {
    bodyText = `[二进制响应：${ct}，${buf.length} 字节]`;
  } else {
    const rawText = buf.toString('utf-8');
    if (/json/i.test(ct) || /^[[{]/.test(rawText.trimStart())) {
      try {
        bodyText = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        bodyText = rawText;
      }
    } else {
      bodyText = rawText;
    }
  }

  const head = `${curMethod} ${curUrl} → HTTP ${res.status} ${res.statusText || ''} · ${ms}ms · ${buf.length}B`.trim();
  const headerBlock = respHeaders.length ? `\nHeaders:\n${respHeaders.join('\n')}` : '';
  const capNote = downloadCapped ? '\n…[响应体超过 4MB 下载上限，已截断]' : '';
  const full = `${head}${headerBlock}\n\n${bodyText || '（空响应体）'}${capNote}`;
  return spillLargeOutput(full, { toolName: 'http_request', maxChars });
}

// 独立的本地静态 HTML 服务：把目录注册成不可猜的 token，用于预览本地 HTML。
// 和主 server 分端口是刻意设计——页面脚本天然不同源，读不到 Paw 的 /api
// （会话、文件写入、终端等）。只绑 127.0.0.1，目录必须显式注册才能访问。
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8', txt: 'text/plain; charset=utf-8', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
};
const MAX_BYTES = 32 * 1024 * 1024;

interface Registration { dir: string; allowed?: Set<string> }

export interface StaticHtmlServer {
  getPort(): number;
  /** 注册目录并返回 token；未传 allowedFiles 时同一目录复用同一 token */
  registerDir(dirPath: string, allowedFiles?: string[]): string;
  /** 生成该文件的预览 URL；port 未就绪时返回 null */
  buildUrl(filePath: string, suffix?: string): string | null;
  close(): Promise<void>;
}

let active: StaticHtmlServer | null = null;
export function getStaticHtmlServer(): StaticHtmlServer | null { return active; }

export async function startStaticHtmlServer(): Promise<StaticHtmlServer> {
  const registrations = new Map<string, Registration>();
  const tokenByDir = new Map<string, string>();

  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: string) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, '仅支持 GET/HEAD');
    let pathname: string;
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; }
    catch { return send(400, '无效 URL'); }
    const match = /^\/static-html\/([^/]+)\/(.+)$/.exec(pathname);
    if (!match) return send(404, 'Not found');
    const reg = registrations.get(match[1]);
    if (!reg) return send(404, '未知预览目录');

    let rel: string;
    try { rel = decodeURIComponent(match[2]); } catch { return send(400, '无效路径'); }
    if (!rel || rel.includes('\0') || rel.includes('\\') || path.isAbsolute(rel) || rel.split('/').includes('..')) {
      return send(400, '非法路径');
    }
    try {
      // realpath 双重校验：目录和最终文件都解析后仍需在注册目录内，挡住符号链接逃逸
      const realDir = await realpath(reg.dir);
      const realFile = await realpath(path.resolve(realDir, rel));
      const inside = path.relative(realDir, realFile);
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return send(403, '路径越界');
      if (reg.allowed && !reg.allowed.has(rel.toLowerCase())) return send(403, '资源不在允许列表');
      const mime = MIME[path.extname(realFile).slice(1).toLowerCase()];
      if (!mime) return send(404, '不支持的资源类型');
      const st = await stat(realFile);
      if (!st.isFile()) return send(404, '不是文件');
      if (st.size > MAX_BYTES) return send(413, '资源超过 32MB');
      const data = await readFile(realFile);
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      send(404, 'Not found');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;

  const instance: StaticHtmlServer = {
    getPort: () => port,
    registerDir(dirPath, allowedFiles) {
      const dir = path.resolve(dirPath);
      if (!allowedFiles) {
        const cached = tokenByDir.get(dir);
        if (cached) return cached;
      }
      const token = randomBytes(16).toString('base64url');
      registrations.set(token, {
        dir,
        ...(allowedFiles ? { allowed: new Set(allowedFiles.map((f) => f.toLowerCase())) } : {}),
      });
      tokenByDir.set(dir, token);
      return token;
    },
    buildUrl(filePath, suffix = '') {
      const p = instance.getPort();
      if (p <= 0) return null;
      const abs = path.resolve(filePath);
      const token = instance.registerDir(path.dirname(abs));
      return `http://127.0.0.1:${p}/static-html/${token}/${encodeURIComponent(path.basename(abs))}${suffix}`;
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((e) => e ? reject(e) : resolve());
      registrations.clear();
      tokenByDir.clear();
      if (active === instance) active = null;
    }),
  };
  active = instance;
  return instance;
}

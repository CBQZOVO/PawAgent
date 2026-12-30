// web_fetch：抓网页转纯文本。对标 Qoder WebFetch / CodeBuddy web_fetch。
// 零依赖：fetch + 正则剥 HTML（script/style/注释/标签），实体解码，截断防爆炸。
import type { ToolSchema } from '@paw/shared';
import { lookup } from 'node:dns/promises';
import net from 'node:net';

const MAX_BYTES = 3 * 1024 * 1024;   // 下载上限 3MB
const MAX_CHARS = 24000;             // 给模型的文本上限（约 8k token）

export const WEB_FETCH_SCHEMA: ToolSchema = {
  name: 'web_fetch',
  description: 'Fetch a web page and return its readable text content (HTML stripped). Use after web_search to read a result page, or to read docs/API references. Returns title + main text, truncated at 24k chars.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full http/https URL to fetch' },
      summary: { type: 'string', description: '用简体中文简述要读哪个页面，25字以内' },
    },
    required: ['url'],
  },
};

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', ldquo: '"', rdquo: '"', lsquo: "'", rsquo: "'",
  copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', times: '×', divide: '÷',
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

/** 拼接下载的分片字节 */
function concatBytes(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/**
 * 从 Content-Type 头取字符集；取不到就按内容嗅探 GBK/UTF-8。
 *
 * 为什么需要：中文站（新浪财经、腾讯财经等）大量返回 `Content-Type: text/html`
 * ——不带 charset，而正文是 GBK/GB2312。用默认 UTF-8 解会得到整页乱码，
 * 模型看到乱码就会判定"抓取失败"并改走别的路径（2026-12-30 实测：
 * 抓新浪财经个股页整页乱码，模型被迫改用 http_request 走东财 API 才拿到行情）。
 *
 * 嗅探：GBK 汉字区字节多落在 0x81-0xFE 且成对出现，UTF-8 中文是 3 字节 E4-E9 开头。
 * 判据用「非法 UTF-8 序列占比」：能按 UTF-8 严格解码就不动，解不了就当 GBK。
 */
export function charsetOf(contentType: string, bytes?: Uint8Array): string {
  const m = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
  const declared = m?.[1]?.toLowerCase();
  if (declared && declared !== 'iso-8859-1') return declared;
  if (bytes && bytes.length) {
    // 严格 UTF-8 解码：失败说明不是 UTF-8，按 GBK 处理
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return 'utf-8';
    } catch {
      return 'gb18030';
    }
  }
  return 'utf-8';
}

/** HTML → 可读文本：块级标签转换行，列表项加 bullet，其余标签剥掉 */
export function htmlToText(html: string): { title: string; text: string } {
  const title = decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || '');
  // 先剥所有 script/style/noscript/textarea（含带属性的变体；百度把 CSS 藏在 textarea 里），再剥块级噪音区
  let s = html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, '')
    .replace(/<textarea\b[\s\S]*?<\/textarea\s*>/gi, '')
    .replace(/<template\b[\s\S]*?<\/template\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|header|footer|nav|aside|svg|form)\b[\s\S]*?<\/\1\s*>/gi, '');
  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    // 标签名后加 \b：<link 也以 <li 开头，不能把它换成项目符号；引号配对同理
    .replace(/<li\b[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>/gi, '• ')
    .replace(/<(h[1-6])\b[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>/gi, '\n## ')
    .replace(/<td\b[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>/gi, ' | ')
    // 只有「< 紧跟标签名/斜杠/!」才算标签：正文里的 "< 40rem" 不能被当成标签开头，
    // 否则它会一路吞到属性值里的 '>'，把 rel="stylesheet" 这类片段留在正文里。
    // 引号配对让属性值里的 '>' 不提前结束标签。
    .replace(/<[a-zA-Z!/][^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>/g, '');
  s = decodeEntities(s)
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: s };
}


/** SSRF 防护：拒绝环回 / 私网 / 链路本地地址（含域名解析结果） */
function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
  if (net.isIPv4(v)) {
    const n = v.split('.').map(Number);
    return n[0] === 10 || n[0] === 127 || (n[0] === 169 && n[1] === 254)
      || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168)
      || (n[0] === 100 && n[1] >= 64 && n[1] <= 127) || n[0] === 0;
  }
  return false;
}
async function assertPublicUrl(raw: string): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('url 必须是 http/https 开头');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('不允许抓取本机地址');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('不允许抓取私网 / 环回地址');
  } else {
    const addrs = await lookup(host, { all: true }).catch(() => []);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('不允许抓取解析到私网的地址');
  }
  return u;
}

export async function webFetch(args: Record<string, unknown>, signal?: AbortSignal, redirectsLeft = 5): Promise<string> {
  if (redirectsLeft <= 0) throw new Error('重定向次数过多，已停止抓取');
  const url = String(args.url || '');
  await assertPublicUrl(url);
  // 30s 超时：慢站点不该拖住整个工具轮次（web_search 也有 20s 超时，同一标准）
  const resp = await fetch(url, {
    signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]),
    redirect: 'manual',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });
  if (resp.status >= 300 && resp.status < 400) {
    const loc = resp.headers.get('location');
    if (!loc) throw new Error(`HTTP ${resp.status} 重定向缺少 Location`);
    const next = new URL(loc, url).toString();
    await assertPublicUrl(next);
    return webFetch({ ...args, url: next }, signal, redirectsLeft - 1);
  }
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
  const ctype = resp.headers.get('content-type') || '';
  // 限量下载：先收字节再定编码——判定是否 UTF-8 需要完整字节流（严格解码会失败）
  const reader = resp.body?.getReader();
  let chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total > MAX_BYTES) { await reader.cancel(); break; }
    }
  } else {
    chunks = [new Uint8Array(await resp.arrayBuffer())];
  }
  const bytes = concatBytes(chunks);
  // 按响应声明的字符集解码：中文站（新浪财经等）常返回 GBK/GB2312 且
  // Content-Type 不带 charset，用默认 UTF-8 解会得到整页乱码。
  const raw = new TextDecoder(charsetOf(ctype, bytes)).decode(bytes);
  // JSON / 纯文本直接给
  if (ctype.includes('json') || ctype.includes('text/plain')) {
    const body = raw.length > MAX_CHARS ? raw.slice(0, MAX_CHARS) + '\n…[截断]' : raw;
    return `URL: ${url}\nContent-Type: ${ctype}\n\n${body}`;
  }
  const { title, text } = htmlToText(raw);
  const body = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) + '\n…[内容过长已截断，可用更具体的 URL 或分段抓取]' : text;
  return `URL: ${url}\n标题: ${title || '(无)'}\n\n${body || '(页面无可读文本，可能是纯 JS 渲染)'}`;
}
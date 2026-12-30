// 内置 web_search：deepseek / kimi / ddg 三 Provider，纯 fetch 零额外依赖。
//
// 配置优先级：环境变量 > ~/.paw/search-config.json > 网关 Key > 默认(deepseek)
//   SEARCH_PROVIDER=deepseek|kimi|ddg
//   DEEPSEEK_SEARCH_KEY=sk-...（或 ~/.paw/search-key.txt）
//   KIMI_SEARCH_KEY=sk-...（或 MOONSHOT_API_KEY；缺省复用 api.moonshot.cn 网关 Key）
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LEGACY_DIRS, dataFile } from '../paths.js';

// 搜索渠道选择与密钥均放 ~/.paw，重装不丢
const CONFIG_FILE = dataFile('search-config.json', LEGACY_DIRS);
const FALLBACK_KEY_FILE = dataFile('search-key.txt');

const DEEPSEEK_API = 'https://api.deepseek.com/v1/tools/search';
const KIMI_API = 'https://api.moonshot.cn/v1/tools/search';
const YUANBAO_API = 'https://api.wsa.cloud.tencent.com/SearchPro';
const ZHIPU_API = 'https://open.bigmodel.cn/api/paas/v4/web_search';
const ALIYUN_IQS_API = 'https://cloud-iqs.aliyuncs.com/search/unified';
const DDG_HTML = 'https://duckduckgo.com/html/?q=';
const MAX_RESULTS = 10;
const TIMEOUT_MS = 20000;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type SearchProviderName =
  | 'deepseek' | 'kimi' | 'yuanbao' | 'zhipu' | 'aliyun' | 'ddg' | 'deepseek_server' | 'paw';

interface SearchConfig {
  provider: SearchProviderName;
  deepseekKey?: string;
  kimiKey?: string;
  yuanbaoKey?: string;
  zhipuKey?: string;
  aliyunKey?: string;
}

/** 国内站 Key：已登录 Kimi 网关时直接复用，省一次手工配置 */
async function kimiKeyFromGateway(): Promise<string | undefined> {
  try {
    const cfg = JSON.parse(await readFile(dataFile('gateway-config.json'), 'utf-8')) as {
      GATEWAY_URL?: string; baseUrl?: string; GATEWAY_KEY?: string; apiKey?: string;
    };
    const base = String(cfg.GATEWAY_URL || cfg.baseUrl || '').toLowerCase();
    if (base.includes('api.moonshot.cn')) return cfg.GATEWAY_KEY || cfg.apiKey || undefined;
  } catch {
    /* 没配置 Kimi 网关 */
  }
  return undefined;
}

/** Paw 网关地址（base URL），取自 ~/.paw/gateway-config.json */
async function pawGatewayBase(): Promise<string | undefined> {
  try {
    const cfg = JSON.parse(await readFile(dataFile('gateway-config.json'), 'utf-8')) as {
      GATEWAY_URL?: string; baseUrl?: string;
    };
    const base = String(cfg.GATEWAY_URL || cfg.baseUrl || '').trim();
    return base || undefined;
  } catch {
    return undefined;
  }
}

/** Paw 网关 Key */
async function pawGatewayKey(): Promise<string | undefined> {
  try {
    const cfg = JSON.parse(await readFile(dataFile('gateway-config.json'), 'utf-8')) as {
      GATEWAY_KEY?: string; apiKey?: string;
    };
    const key = String(cfg.GATEWAY_KEY || cfg.apiKey || '').trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

/** 读配置：env > search-config.json > 默认 */
export async function loadSearchConfig(): Promise<SearchConfig> {
  let fileCfg: Partial<SearchConfig> = {};
  try {
    fileCfg = JSON.parse(await readFile(CONFIG_FILE, 'utf-8'));
  } catch {
    /* 无配置文件用默认 */
  }
  const raw = process.env.SEARCH_PROVIDER || fileCfg.provider || 'deepseek';
  const provider: SearchProviderName =
    raw === 'kimi' ? 'kimi'
      : raw === 'yuanbao' ? 'yuanbao'
        : raw === 'zhipu' ? 'zhipu'
          : raw === 'aliyun' ? 'aliyun'
            : raw === 'ddg' ? 'ddg'
              : raw === 'deepseek_server' ? 'deepseek_server'
                : raw === 'paw' ? 'paw'
                  : 'deepseek';
  let key = process.env.DEEPSEEK_SEARCH_KEY || fileCfg.deepseekKey;
  if (!key) {
    try {
      key = (await readFile(FALLBACK_KEY_FILE, 'utf-8')).trim();
    } catch {
      /* ddg 不需要 key */
    }
  }
  const kimiKey = process.env.KIMI_SEARCH_KEY || process.env.MOONSHOT_API_KEY || fileCfg.kimiKey || await kimiKeyFromGateway();
  const yuanbaoKey = process.env.YUANBAO_SEARCH_KEY || fileCfg.yuanbaoKey;
  const zhipuKey = process.env.ZHIPU_SEARCH_KEY || process.env.ZHIPU_API_KEY || fileCfg.zhipuKey;
  const aliyunKey = process.env.ALIYUN_SEARCH_KEY || process.env.IQS_API_KEY || fileCfg.aliyunKey;
  return { provider, deepseekKey: key, kimiKey, yuanbaoKey, zhipuKey, aliyunKey };
}

/** 读 search-config.json（不存在/损坏当空） */
async function readRawSearchConfig(): Promise<Record<string, unknown>> {
  try {
    const raw = JSON.parse(await readFile(CONFIG_FILE, 'utf-8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function writeRawSearchConfig(cfg: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(CONFIG_FILE), { recursive: true });
  await writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
  await chmod(CONFIG_FILE, 0o600).catch(() => undefined);
}

/** 保存 provider 切换（写 search-config.json，供 /api/search-config 用） */
export async function saveSearchProvider(provider: SearchProviderName): Promise<void> {
  const cfg = await readRawSearchConfig();
  cfg.provider = provider;
  await writeRawSearchConfig(cfg);
}

/** 保存搜索渠道 key：传空串即清除该渠道的 key */
export async function saveSearchKeys(patch: {
  deepseekKey?: string;
  kimiKey?: string;
  yuanbaoKey?: string;
  zhipuKey?: string;
  aliyunKey?: string;
}): Promise<void> {
  const cfg = await readRawSearchConfig();
  if (patch.deepseekKey !== undefined) {
    if (patch.deepseekKey) cfg.deepseekKey = patch.deepseekKey;
    else delete cfg.deepseekKey;
  }
  if (patch.kimiKey !== undefined) {
    if (patch.kimiKey) cfg.kimiKey = patch.kimiKey;
    else delete cfg.kimiKey;
  }
  if (patch.yuanbaoKey !== undefined) {
    if (patch.yuanbaoKey) cfg.yuanbaoKey = patch.yuanbaoKey;
    else delete cfg.yuanbaoKey;
  }
  if (patch.zhipuKey !== undefined) {
    if (patch.zhipuKey) cfg.zhipuKey = patch.zhipuKey;
    else delete cfg.zhipuKey;
  }
  if (patch.aliyunKey !== undefined) {
    if (patch.aliyunKey) cfg.aliyunKey = patch.aliyunKey;
    else delete cfg.aliyunKey;
  }
  await writeRawSearchConfig(cfg);
}

// ---------- 域名过滤（抄 Mano passesDomainFilter）----------
function extractHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function passesDomainFilter(url: string, allowed: string[], blocked: string[]): boolean {
  const host = extractHost(url);
  if (!host) return false;
  for (const d of blocked) {
    if (d && host.endsWith(d.trim().toLowerCase())) return false;
  }
  if (!allowed.length) return true;
  return allowed.some((d) => d && host.endsWith(d.trim().toLowerCase()));
}

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

/**
 * 解析 Paw 网关 /v1/search 的响应体（WorkBuddy 搜索协议）。
 * 网关返回 {provider, type, results:[{title,url,snippet,site,favicon}], total_results, response_time_ms}。
 */
export function parsePawResults(
  data: unknown,
  allowed: string[],
  blocked: string[],
): SearchHit[] {
  const obj = data && typeof data === 'object' ? data as Record<string, unknown> : null;
  const list = Array.isArray(obj?.results) ? obj.results : [];
  const out: SearchHit[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const it = raw as Record<string, unknown>;
    const url = typeof it.url === 'string' ? it.url : '';
    if (!passesDomainFilter(url, allowed, blocked)) continue;
    const title = typeof it.title === 'string' ? it.title : '';
    const snippet = typeof it.snippet === 'string' ? it.snippet : '';
    out.push({ title, url, snippet: snippet.slice(0, 600), date: '' });
  }
  return out;
}

// ---------- Provider: Paw 网关联网搜索（POST /v1/search）----------
/**
 * 走 PawHub 网关的联网搜索
 *
 * 与其它 provider 的差别：不需要独立的搜索 API Key——用的是网关自己的 Key，额度走Paw渠道。前端只有在「已连 Paw 网关且网关含 tencent 渠道」时才显示该选项。
 *
 * 网关用的搜索协议，参数与本工具的 args 不同：
 *   网关 {query, type, max_results, allowed_domains, freshness, ...}
 *   本工具 {query, allowed_domains, blocked_domains, summary}
 * blocked_domains 在网关侧不支持，改用 site:- 前缀拼进 query。
 */
export async function searchPaw(
  query: string,
  allowed: string[],
  blocked: string[],
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const base = await pawGatewayBase();
  const key = await pawGatewayKey();
  if (!base) throw new Error('paw provider 需要配置 Paw 网关（GATEWAY_URL）');
  if (!key) throw new Error('paw provider 需要配置 Paw 网关 Key（GATEWAY_KEY）');
  const url = `${base.replace(/\/+$/, '')}/v1/search`;
  // 网关侧按 WorkBuddy 协议校验 query 必填；allowed_domains 传数组，blocked 用 -site: 前缀排除
  const body: Record<string, unknown> = {
    query: blocked.length ? `${query} (${blocked.map((d) => `-site:${d}`).join(' ')})` : query,
    type: 'text2text',
    max_results: MAX_RESULTS,
  };
  if (allowed.length) body.allowed_domains = allowed;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Paw 网关搜索 HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  return parsePawResults(await resp.json(), allowed, blocked);
}

// ---------- Provider: DeepSeek Search API ----------
async function searchDeepseek(query: string, allowed: string[], blocked: string[], key: string, signal?: AbortSignal): Promise<SearchHit[]> {
  if (!key) throw new Error('deepseek provider 需要 DEEPSEEK_SEARCH_KEY（或 key.txt）');
  const resp = await fetch(DEEPSEEK_API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, count: MAX_RESULTS, need_content: false }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`DeepSeek search HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { results?: Array<Record<string, string>> };
  const out: SearchHit[] = [];
  for (const it of data.results || []) {
    const url = it.url || '';
    if (!passesDomainFilter(url, allowed, blocked)) continue;
    out.push({ title: it.title || '', url, snippet: (it.summary || '').slice(0, 600), date: it.date || '' });
  }
  return out;
}

// ---------- Provider: Kimi 联网搜索 Basic ----------
async function searchKimi(query: string, allowed: string[], blocked: string[], key: string, signal?: AbortSignal): Promise<SearchHit[]> {
  if (!key) throw new Error('kimi provider 需要 KIMI_SEARCH_KEY（或 Kimi 网关 Key）');
  const resp = await fetch(KIMI_API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    // 服务端给 15s，比本地 20s 超时短，避免客户端先把请求掐断
    body: JSON.stringify({ text_query: query, limit: MAX_RESULTS, timeout_seconds: 15, include_content: false }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Kimi search HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { search_results?: Array<Record<string, string>> };
  const out: SearchHit[] = [];
  for (const it of data.search_results || []) {
    const url = it.url || '';
    if (!passesDomainFilter(url, allowed, blocked)) continue;
    out.push({ title: it.title || '', url, snippet: (it.snippet || '').slice(0, 600), date: it.date || '' });
  }
  return out;
}

// ---------- Provider: 腾讯云元宝搜索（SearchPro，API Key 鉴权）----------
/** 解析 SearchPro 返回的 Pages 数组：元素既可能是对象也可能是 JSON 字符串 */
export function parseYuanbaoPages(
  pages: unknown,
  allowed: string[],
  blocked: string[],
): SearchHit[] {
  if (!Array.isArray(pages)) return [];
  const out: SearchHit[] = [];
  for (const rawItem of pages) {
    let item: Record<string, unknown> | null = null;
    if (typeof rawItem === 'string') {
      try {
        const parsed = JSON.parse(rawItem);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          item = parsed as Record<string, unknown>;
        }
      } catch {
        continue;
      }
    } else if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
      item = rawItem as Record<string, unknown>;
    }
    if (!item) continue;
    const url = typeof item.url === 'string' ? item.url : '';
    if (!passesDomainFilter(url, allowed, blocked)) continue;
    const title = typeof item.title === 'string' ? item.title : '';
    const rawSnippet = typeof item.passage === 'string'
      ? item.passage
      : typeof item.snippet === 'string'
        ? item.snippet
        : typeof item.summary === 'string'
          ? item.summary
          : '';
    const date = typeof item.date === 'string'
      ? item.date
      : typeof item.publishedAt === 'string'
        ? item.publishedAt
        : '';
    out.push({ title, url, snippet: rawSnippet.slice(0, 600), date });
  }
  return out;
}

async function searchYuanbao(
  query: string,
  allowed: string[],
  blocked: string[],
  key: string,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  if (!key) throw new Error('yuanbao provider 需要 YUANBAO_SEARCH_KEY（腾讯云元宝搜索 API Key）');
  const body: Record<string, unknown> = { Query: query, Cnt: MAX_RESULTS };
  if (allowed.length) {
    body.Site = allowed.map((d) => d.trim()).filter(Boolean).slice(0, 20).join('|');
  } else if (blocked.length) {
    body.Site = blocked.map((d) => d.trim()).filter(Boolean).slice(0, 20).map((d) => `exclude:${d}`).join('|');
  }
  const resp = await fetch(YUANBAO_API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Yuanbao search HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as {
    Response?: { Pages?: unknown; Error?: { Code?: string; Message?: string } };
    Pages?: unknown;
  };
  if (data.Response?.Error?.Message) {
    throw new Error(`Yuanbao search error: ${data.Response.Error.Message}`);
  }
  return parseYuanbaoPages(data.Response?.Pages ?? data.Pages, allowed, blocked);
}

// ---------- Provider: 智谱 AI Web Search ----------
export function parseZhipuResults(
  data: unknown,
  allowed: string[],
  blocked: string[],
): SearchHit[] {
  const obj = data && typeof data === 'object' ? data as Record<string, unknown> : null;
  const list = Array.isArray(obj?.search_result)
    ? obj.search_result
    : Array.isArray(obj?.results)
      ? obj.results
      : Array.isArray(obj?.web_search)
        ? obj.web_search
        : [];
  const out: SearchHit[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const it = raw as Record<string, unknown>;
    const url = typeof it.link === 'string' ? it.link : typeof it.url === 'string' ? it.url : '';
    if (!passesDomainFilter(url, allowed, blocked)) continue;
    const title = typeof it.title === 'string' ? it.title : '';
    const snippet = typeof it.content === 'string'
      ? it.content
      : typeof it.snippet === 'string'
        ? it.snippet
        : '';
    const date = typeof it.publish_date === 'string'
      ? it.publish_date
      : typeof it.date === 'string'
        ? it.date
        : '';
    out.push({ title, url, snippet: snippet.slice(0, 600), date });
  }
  return out;
}

async function searchZhipu(
  query: string,
  allowed: string[],
  blocked: string[],
  key: string,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  if (!key) throw new Error('zhipu provider 需要 ZHIPU_SEARCH_KEY（或 ZHIPU_API_KEY）');
  const body: Record<string, unknown> = {
    search_query: query,
    search_engine: 'search_std',
    count: MAX_RESULTS,
    search_recency_filter: 'noLimit',
  };
  if (allowed.length === 1 && allowed[0].trim()) {
    body.search_domain_filter = allowed[0].trim();
  }
  const resp = await fetch(ZHIPU_API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Zhipu search HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  return parseZhipuResults(await resp.json(), allowed, blocked);
}

// ---------- Provider: 阿里云联网搜索（IQS UnifiedSearch）----------
export function parseAliyunPageItems(
  data: unknown,
  allowed: string[],
  blocked: string[],
): SearchHit[] {
  const obj = data && typeof data === 'object' ? data as Record<string, unknown> : null;
  const list = Array.isArray(obj?.pageItems) ? obj.pageItems : [];
  const out: SearchHit[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const it = raw as Record<string, unknown>;
    const url = typeof it.link === 'string' ? it.link : typeof it.url === 'string' ? it.url : '';
    if (!passesDomainFilter(url, allowed, blocked)) continue;
    const title = typeof it.title === 'string' ? it.title : '';
    const snippet = typeof it.snippet === 'string'
      ? it.snippet
      : typeof it.summary === 'string'
        ? it.summary
        : typeof it.mainText === 'string'
          ? it.mainText
          : '';
    const date = typeof it.publishedTime === 'string'
      ? it.publishedTime
      : typeof it.date === 'string'
        ? it.date
        : '';
    out.push({ title, url, snippet: snippet.slice(0, 600), date });
  }
  return out;
}

async function searchAliyun(
  query: string,
  allowed: string[],
  blocked: string[],
  key: string,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  if (!key) throw new Error('aliyun provider 需要 ALIYUN_SEARCH_KEY（阿里云 IQS API Key）');
  const resp = await fetch(ALIYUN_IQS_API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query,
      engineType: 'Generic',
      contents: { mainText: false, markdownText: false, summary: false, rerankScore: true },
      advancedParams: { numResults: MAX_RESULTS },
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Aliyun search HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  return parseAliyunPageItems(await resp.json(), allowed, blocked);
}

// ---------- Provider: DuckDuckGo HTML（零 key）----------
function cleanHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** DDG /l/?uddg= 跳转 → 真实 URL（含 HTML 实体解码，Python 版踩过的坑） */
function ddgDecodeRedirect(href: string): string {
  try {
    let h = href
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'");
    if (h.startsWith('//')) h = 'https:' + h;
    const u = new URL(h, 'https://duckduckgo.com');
    if (u.pathname.startsWith('/l/')) {
      const real = u.searchParams.get('uddg');
      if (real) return real; // URLSearchParams 已做 percent-decode
    }
    return h;
  } catch {
    return href;
  }
}

async function searchDdg(query: string, allowed: string[], blocked: string[], signal?: AbortSignal): Promise<SearchHit[]> {
  const resp = await fetch(DDG_HTML + encodeURIComponent(query), {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`DDG HTTP ${resp.status}`);
  const page = await resp.text();
  const snippets: string[] = [];
  const snRe = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/g;
  let sm: RegExpExecArray | null;
  while ((sm = snRe.exec(page))) snippets.push(cleanHtml(sm[1] || sm[2] || ''));

  const out: SearchHit[] = [];
  const titleRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = titleRe.exec(page))) {
    const url = ddgDecodeRedirect(m[1]);
    const title = cleanHtml(m[2]);
    const snippet = snippets[i] || '';
    i += 1;
    if (!passesDomainFilter(url, allowed, blocked)) continue;
    out.push({ title, url, snippet });
    if (out.length >= MAX_RESULTS) break;
  }
  return out;
}

// ---------- 结果格式化（对齐 Mano formatResults + Sources）----------
function formatResults(results: SearchHit[], query: string, summary?: string, error?: string): string {
  const lines: string[] = [];
  if (summary) lines.push(summary, '');
  lines.push('Search results for: ' + query, '');
  results.slice(0, MAX_RESULTS).forEach((r, idx) => {
    lines.push(`## ${idx + 1}. ${r.title || r.url}`);
    lines.push('URL: ' + r.url);
    if (r.snippet) lines.push('Snippet: ' + r.snippet.replace(/\n/g, ' '));
    lines.push('');
  });
  if (error) lines.push('Search errors: ' + error, '');
  if (!results.length) lines.push('No search results found for: ' + query);
  if (results.length) {
    lines.push('Sources:');
    for (const r of results.slice(0, MAX_RESULTS)) lines.push(`- [${r.title || r.url}](${r.url})`);
  }
  return lines.join('\n');
}

/** web_search 工具入口：args 对齐 Mano schema（query/allowed_domains/blocked_domains/summary） */
export async function webSearch(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  let query = typeof args.query === 'string' ? args.query : '';
  if (!query && Array.isArray(args.queries)) query = String(args.queries[0] || ''); // 兼容旧调用
  query = query.trim();
  if (!query) return 'Error: query must be a non-empty string.';

  const toArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);
  const allowed = toArr(args.allowed_domains);
  const blocked = toArr(args.blocked_domains);
  const summary = typeof args.summary === 'string' ? args.summary : undefined;

  const cfg = await loadSearchConfig();
  if (cfg.provider === 'deepseek_server') {
    return '当前已启用网关服务端联网搜索（deepseek_web_search），由模型网关直接执行搜索，不消耗独立搜索 Key 额度。';
  }
  let results: SearchHit[] = [];
  let error: string | undefined;
  try {
    results =
      cfg.provider === 'ddg'
        ? await searchDdg(query, allowed, blocked, signal)
        : cfg.provider === 'paw'
          ? await searchPaw(query, allowed, blocked, signal)
          : cfg.provider === 'kimi'
            ? await searchKimi(query, allowed, blocked, cfg.kimiKey || '', signal)
            : cfg.provider === 'yuanbao'
              ? await searchYuanbao(query, allowed, blocked, cfg.yuanbaoKey || '', signal)
              : cfg.provider === 'zhipu'
                ? await searchZhipu(query, allowed, blocked, cfg.zhipuKey || '', signal)
                : cfg.provider === 'aliyun'
                  ? await searchAliyun(query, allowed, blocked, cfg.aliyunKey || '', signal)
                  : await searchDeepseek(query, allowed, blocked, cfg.deepseekKey || '', signal);
  } catch (e) {
    error = `${cfg.provider} search failed: ${(e as Error).message.slice(0, 200)}`;
  }
  return formatResults(results, query, summary, error);
}

/** 工具描述（动态注入当前月份，抄 Mano 防搜错年份） */
export function webSearchDescription(): string {
  const month = new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
  return (
    'Search the web and use the results to inform responses.\n\n' +
    'Usage:\n' +
    '- Provides up-to-date information for current events and recent data\n' +
    '- Use for information beyond knowledge cutoff\n\n' +
    'Domain filtering:\n' +
    '- allowed_domains: only include results from these websites\n' +
    '- blocked_domains: exclude these websites\n\n' +
    "CRITICAL REQUIREMENT:\n- After answering, you MUST include a 'Sources:' section with all relevant " +
    'URLs as markdown hyperlinks [Title](https://...). This is MANDATORY.\n\n' +
    `IMPORTANT: use the correct year in queries. Current month is ${month}.`
  );
}
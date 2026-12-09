// 内置浏览器抓包改包纯函数：URL 匹配、JSON 局部合并、响应头清理与请求头解析。
// 抽成独立零依赖模块，方便单测直接覆盖边界条件（JSON Patch、编码头清理、通配符匹配）。

/** 把 URL 过滤词转为匹配函数：支持普通子串（大小写不敏感）和 * 通配符 */
function matchesUrlFilter(filter, url) {
  const f = typeof filter === 'string' ? filter.trim() : '';
  if (!f) return true;
  const target = String(url || '');
  if (!f.includes('*')) {
    return target.toLowerCase().includes(f.toLowerCase());
  }
  const escaped = f.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try {
    return new RegExp(escaped, 'i').test(target);
  } catch {
    return target.toLowerCase().includes(f.toLowerCase());
  }
}

/** 校验一条自动规则是否命中当前请求 */
function matchesRule(rule, method, url) {
  if (!rule || !rule.enabled) return false;
  const rm = String(rule.method || 'ALL').toUpperCase();
  if (rm !== 'ALL' && rm !== String(method || 'GET').toUpperCase()) return false;
  if (!rule.urlPattern || !String(rule.urlPattern).trim()) return false;
  return matchesUrlFilter(rule.urlPattern, url);
}

/** 递归合并普通对象（数组与基本类型直接覆盖），用于「只改某几个字段」的 JSON Patch */
function deepMergeJson(base, patch) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergeJson(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 按规则修改请求体或响应体：
 * - mode === 'json_patch'：把 payload 解析为 JSON 后递归合并进原 JSON（原内容不是 JSON 或 payload 非法时回退原文，不破坏包）
 * - mode === 'replace'：直接用 payload 替换全文
 */
function applyBodyModification(originalBody, mode, payload) {
  const text = typeof payload === 'string' ? payload : '';
  if (mode === 'replace') return text;
  if (mode === 'json_patch') {
    if (!text.trim()) return originalBody ?? '';
    try {
      const patchObj = JSON.parse(text);
      const baseText = typeof originalBody === 'string' && originalBody.trim() ? originalBody : '{}';
      const baseObj = JSON.parse(baseText);
      return JSON.stringify(deepMergeJson(baseObj, patchObj));
    } catch {
      return originalBody ?? '';
    }
  }
  return originalBody ?? '';
}

/** 解析 "Key: Value" 多行文本为 { name, value }[] */
function parseHeaderLines(text) {
  if (!text || typeof text !== 'string') return [];
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (name) out.push({ name, value });
  }
  return out;
}

/** 把 CDP 头数组或键值对象统一转为 { name, value }[] */
function normalizeHeaderEntries(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    return headers
      .filter((h) => h && typeof h.name === 'string')
      .map((h) => ({ name: h.name, value: String(h.value ?? '') }));
  }
  if (typeof headers === 'object') {
    return Object.entries(headers).map(([name, value]) => ({ name, value: String(value ?? '') }));
  }
  return [];
}

/**
 * 合并原始头与自定义覆写头（大小写不敏感替换同名头）。
 * 改响应体后必须 stripEncoding=true，剔除 content-length / content-encoding / transfer-encoding，
 * 否则浏览器按原 gzip 或旧长度解码会导致 ERR_CONTENT_DECODING_FAILED。
 */
const STRIP_RESPONSE_HEADER_RE = /^(content-length|content-encoding|transfer-encoding)$/i;

function mergeHeaderEntries(originalHeaders, overrideHeaders, stripEncoding = false) {
  const base = normalizeHeaderEntries(originalHeaders);
  const overrides = Array.isArray(overrideHeaders) ? overrideHeaders : parseHeaderLines(overrideHeaders);
  const map = new Map();
  for (const h of base) {
    if (stripEncoding && STRIP_RESPONSE_HEADER_RE.test(h.name)) continue;
    map.set(h.name.toLowerCase(), { name: h.name, value: h.value });
  }
  for (const h of overrides) {
    if (!h.name) continue;
    if (stripEncoding && STRIP_RESPONSE_HEADER_RE.test(h.name)) continue;
    map.set(h.name.toLowerCase(), { name: h.name, value: String(h.value ?? '') });
  }
  return Array.from(map.values());
}

/** 把 { name, value }[] 转为多行 "Key: Value" 文本，供前端编辑框展示 */
function formatHeaderLines(headers) {
  return normalizeHeaderEntries(headers).map((h) => `${h.name}: ${h.value}`).join('\n');
}

module.exports = {
  matchesUrlFilter,
  matchesRule,
  deepMergeJson,
  applyBodyModification,
  parseHeaderLines,
  normalizeHeaderEntries,
  mergeHeaderEntries,
  formatHeaderLines,
};

// 开发者常用离线工具插件：text_codec / timestamp_convert / json_query / diff_files。
// 纯内存只读计算、零副作用、零外部依赖，免去模型为编解码、Gzip+Base64、JSON 查询/对比、文件 diff 反复启 Python/Shell。
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { gunzipSync, gzipSync, inflateSync } from 'node:zlib';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { resolveToolPath } from '../workspace.js';
import { spillLargeOutput } from '../tools/output-guard.js';
import type { ServerToolExecCtx } from './types.js';

export type TextCodecAction =
  | 'base64_encode'
  | 'base64_decode'
  | 'gzip_compress'
  | 'gzip_decompress'
  | 'unicode_encode'
  | 'unicode_decode'
  | 'url_encode'
  | 'url_decode'
  | 'url_parse'
  | 'json_format'
  | 'json_minify'
  | 'json_escape'
  | 'json_unescape'
  | 'jwt_decode'
  | 'hash'
  | 'uuid';

const TEXT_CODEC_ACTIONS: TextCodecAction[] = [
  'base64_encode', 'base64_decode',
  'gzip_compress', 'gzip_decompress',
  'unicode_encode', 'unicode_decode',
  'url_encode', 'url_decode', 'url_parse',
  'json_format', 'json_minify', 'json_escape', 'json_unescape',
  'jwt_decode', 'hash', 'uuid',
];

const HASH_ALGORITHMS = new Set(['md5', 'sha1', 'sha256', 'sha512']);

export const TEXT_CODEC_SCHEMA: ToolSchema = {
  name: 'text_codec',
  description: 'Offline developer codec & utility tool (read-only, instant, no Python needed). Supports Base64 encode/decode (UTF-8 & URL-Safe, auto-padding), Gzip+Base64 compress/decompress, Unicode ↔ Chinese (\\uXXXX / \\u{...} / HTML entities), URL encode/decode/query parse, JSON format/minify/escape/unescape, JWT header & payload decode (with exp/iat human-readable times), Hash (md5/sha1/sha256/sha512), and UUID v4 generation.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: TEXT_CODEC_ACTIONS,
        description: 'Operation to perform',
      },
      input: {
        type: 'string',
        description: 'Input text (required for all actions except uuid)',
      },
      url_safe: {
        type: 'boolean',
        description: 'For base64_encode: output URL-Safe Base64 without padding (-_ instead of +/). base64_decode auto-detects both.',
      },
      format: {
        type: 'string',
        enum: ['escape', 'html_hex', 'html_dec'],
        description: 'For unicode_encode: "escape" (default, \\uXXXX / \\u{...}), "html_hex" (&#xXXXX;), or "html_dec" (&#NNNN;)',
      },
      algorithm: {
        type: 'string',
        enum: ['md5', 'sha1', 'sha256', 'sha512'],
        description: 'For hash: digest algorithm (default "sha256")',
      },
      indent: {
        type: 'number',
        description: 'For json_format: indentation spaces (0-8, default 2)',
      },
      count: {
        type: 'number',
        description: 'For uuid: number of UUIDs to generate (1-50, default 1)',
      },
      summary: {
        type: 'string',
        description: '用简体中文简述本次编解码目的，20字以内',
      },
    },
    required: ['action'],
  },
};

export const TIMESTAMP_CONVERT_SCHEMA: ToolSchema = {
  name: 'timestamp_convert',
  description: 'Convert between Unix timestamps (auto-detects seconds/milliseconds/microseconds/nanoseconds) and human-readable dates, or get current timestamp. Supports custom IANA timezone (e.g. "Asia/Shanghai", "UTC").',
  parameters: {
    type: 'object',
    properties: {
      value: {
        type: 'string',
        description: 'Unix timestamp (e.g. "1733712000", "1733712000000"), date string (e.g. "2026-12-09 10:41:55", "2026-12-09T10:41:55+08:00"), or "now"/omit for current time',
      },
      unit: {
        type: 'string',
        enum: ['auto', 's', 'ms', 'us', 'ns'],
        description: 'Timestamp unit when value is numeric (default "auto")',
      },
      timezone: {
        type: 'string',
        description: 'Optional IANA timezone for formatted output, e.g. "Asia/Shanghai", "UTC", "America/New_York" (defaults to host local timezone)',
      },
      summary: {
        type: 'string',
        description: '用简体中文简述本次时间戳转换目的，20字以内',
      },
    },
  },
};

/** 归一化 Base64：移除空白、支持 URL-Safe (-/_)、自动补齐 '=' padding 并校验字符集 */
function decodeBase64Buffer(raw: string): Buffer {
  const stripped = raw.replace(/\s+/g, '');
  if (!stripped) return Buffer.alloc(0);
  const standard = stripped.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(standard) || standard.length % 4 === 1) {
    throw new Error('输入不是合法的 Base64 字符串（包含非法字符或长度无法对齐）');
  }
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function encodeUnicode(input: string, format: 'escape' | 'html_hex' | 'html_dec' = 'escape'): string {
  let out = '';
  for (const ch of input) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x7f) {
      out += ch;
      continue;
    }
    if (format === 'html_hex') {
      out += `&#x${cp.toString(16).toUpperCase()};`;
    } else if (format === 'html_dec') {
      out += `&#${cp};`;
    } else if (cp <= 0xffff) {
      out += `\\u${cp.toString(16).padStart(4, '0')}`;
    } else {
      out += `\\u{${cp.toString(16)}}`;
    }
  }
  return out;
}

function decodeUnicode(input: string): string {
  return input
    // \u{1F600} ES6 扩展码点
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (m, hex: string) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    // \uXXXX（含高低代理对）
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    // HTML 十六进制实体 &#x4E2D;
    .replace(/&#x([0-9a-fA-F]{1,6});/gi, (m, hex: string) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    // HTML 十进制实体 &#20013;
    .replace(/&#(\d{1,7});/g, (m, dec: string) => {
      const cp = parseInt(dec, 10);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    });
}

function formatDateInTz(date: Date, timeZone?: string): string {
  const opts: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    ...(timeZone ? { timeZone } : {}),
  };
  const parts = new Intl.DateTimeFormat('en-CA', opts).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  const h = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')} ${h}:${get('minute')}:${get('second')}.${ms}`;
}

function formatWeekday(date: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('zh-CN', { weekday: 'long', ...(timeZone ? { timeZone } : {}) }).format(date);
}

function formatRelativeDiff(diffMs: number): string {
  const abs = Math.abs(diffMs);
  if (abs < 1000) return '刚刚（< 1 秒）';
  const suffix = diffMs >= 0 ? '后' : '前';
  const sec = Math.floor(abs / 1000);
  if (sec < 60) return `${sec} 秒${suffix}`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟 ${sec % 60} 秒${suffix}`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时 ${min % 60} 分钟${suffix}`;
  const day = Math.floor(hour / 24);
  return `${day} 天 ${hour % 24} 小时${suffix}`;
}

export function executeTextCodec(args: Record<string, unknown>): string {
  const action = String(args.action || '').trim() as TextCodecAction;
  if (!TEXT_CODEC_ACTIONS.includes(action)) {
    throw new Error(`不支持的 action: ${action}（可选：${TEXT_CODEC_ACTIONS.join(', ')}）`);
  }

  if (action === 'uuid') {
    const count = Math.min(50, Math.max(1, Math.floor(Number(args.count) || 1)));
    return Array.from({ length: count }, () => randomUUID()).join('\n');
  }

  const input = typeof args.input === 'string' ? args.input : '';
  if (!input && action !== 'base64_encode' && action !== 'base64_decode' && action !== 'hash') {
    throw new Error(`action="${action}" 缺少非空 input 参数`);
  }

  switch (action) {
    case 'base64_encode': {
      const b64 = Buffer.from(input, 'utf-8').toString('base64');
      return args.url_safe === true
        ? b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        : b64;
    }

    case 'base64_decode': {
      const buf = decodeBase64Buffer(input);
      // 简单判断是否含 NUL 或高比例控制字节（二进制数据）
      let controlCount = 0;
      const probeLen = Math.min(buf.length, 512);
      for (let i = 0; i < probeLen; i++) {
        const b = buf[i];
        if (b === 0 || (b < 0x09) || (b > 0x0d && b < 0x20)) controlCount++;
      }
      if (probeLen > 0 && controlCount / probeLen > 0.15) {
        const hexPreview = buf.subarray(0, 64).toString('hex').replace(/(..)/g, '$1 ').trim();
        return `解码得到二进制数据（${buf.length} 字节）\nHex（前 ${Math.min(64, buf.length)} 字节）：${hexPreview}${buf.length > 64 ? ' …' : ''}`;
      }
      return buf.toString('utf-8');
    }

    case 'gzip_compress': {
      return gzipSync(Buffer.from(input, 'utf-8')).toString('base64');
    }

    case 'gzip_decompress': {
      const buf = decodeBase64Buffer(input);
      if (!buf.length) return '';
      try {
        // 自动识别 Gzip (1f 8b) 与 Zlib (78 ..) 头
        const raw = (buf[0] === 0x1f && buf[1] === 0x8b) ? gunzipSync(buf) : inflateSync(buf);
        return raw.toString('utf-8');
      } catch (e) {
        throw new Error(`Gzip/Zlib 解压失败：${(e as Error).message}`);
      }
    }

    case 'unicode_encode': {
      const fmt = args.format === 'html_hex' || args.format === 'html_dec' ? args.format : 'escape';
      return encodeUnicode(input, fmt);
    }

    case 'unicode_decode': {
      return decodeUnicode(input);
    }

    case 'url_encode': {
      return encodeURIComponent(input);
    }

    case 'url_decode': {
      try {
        return decodeURIComponent(input.replace(/\+/g, '%20'));
      } catch {
        throw new Error('URL 解码失败：包含不完整的百分号编码（如孤立的 %）');
      }
    }

    case 'url_parse': {
      const trimmed = input.trim();
      let u: URL;
      try {
        u = new URL(trimmed);
      } catch {
        // 兼容仅传入 query string（如 "a=1&b=%E4%B8%AD"）
        if (trimmed.includes('=')) {
          const sp = new URLSearchParams(trimmed.replace(/^\?/, ''));
          const rows = [...sp.entries()].map(([k, v]) => `  ${k} = ${v}`);
          return rows.length ? `查询参数（${rows.length} 项）：\n${rows.join('\n')}` : '（无查询参数）';
        }
        throw new Error(`无法解析为有效 URL：${trimmed}`);
      }
      const params = [...u.searchParams.entries()];
      const lines = [
        `Origin  : ${u.origin}`,
        `Path    : ${u.pathname}`,
        ...(u.hash ? [`Hash    : ${u.hash}`] : []),
        `Query   : ${params.length} 项`,
        ...params.map(([k, v]) => `  ${k} = ${v}`),
      ];
      return lines.join('\n');
    }

    case 'json_format': {
      const indent = Math.min(8, Math.max(0, Math.floor(typeof args.indent === 'number' ? args.indent : 2)));
      try {
        return JSON.stringify(JSON.parse(input), null, indent);
      } catch (e) {
        throw new Error(`JSON 解析失败：${(e as Error).message}`);
      }
    }

    case 'json_minify': {
      try {
        return JSON.stringify(JSON.parse(input));
      } catch (e) {
        throw new Error(`JSON 解析失败：${(e as Error).message}`);
      }
    }

    case 'json_escape': {
      return JSON.stringify(input);
    }

    case 'json_unescape': {
      const trimmed = input.trim();
      try {
        // 支持带外层双引号的 JSON 字符串，以及不带外层引号的转义片段
        const parsed = trimmed.startsWith('"') && trimmed.endsWith('"')
          ? JSON.parse(trimmed)
          : JSON.parse(`"${trimmed.replace(/(?<!\\)"/g, '\\"')}"`);
        if (typeof parsed !== 'string') return JSON.stringify(parsed, null, 2);
        return parsed;
      } catch (e) {
        throw new Error(`JSON 反转义失败：${(e as Error).message}`);
      }
    }

    case 'jwt_decode': {
      const token = input.trim().replace(/^Bearer\s+/i, '');
      const parts = token.split('.');
      if (parts.length !== 3) {
        throw new Error(`无效的 JWT：期望 3 段（header.payload.signature），实际 ${parts.length} 段`);
      }
      let header: unknown;
      let payload: Record<string, unknown>;
      try {
        header = JSON.parse(decodeBase64Buffer(parts[0]).toString('utf-8'));
        payload = JSON.parse(decodeBase64Buffer(parts[1]).toString('utf-8')) as Record<string, unknown>;
      } catch (e) {
        throw new Error(`JWT Base64/JSON 解码失败：${(e as Error).message}`);
      }
      const timeHints: string[] = [];
      const nowSec = Math.floor(Date.now() / 1000);
      for (const field of ['iat', 'nbf', 'exp'] as const) {
        const val = payload?.[field];
        if (typeof val === 'number' && Number.isFinite(val)) {
          const d = new Date(val * 1000);
          const extra = field === 'exp'
            ? (val < nowSec ? `（已过期，${formatRelativeDiff((val - nowSec) * 1000)}）` : `（未过期，${formatRelativeDiff((val - nowSec) * 1000)}）`)
            : '';
          timeHints.push(`  ${field}: ${formatDateInTz(d)} / ${d.toISOString()}${extra}`);
        }
      }
      const sections = [
        `Header:\n${JSON.stringify(header, null, 2)}`,
        `Payload:\n${JSON.stringify(payload, null, 2)}`,
        ...(timeHints.length ? [`时间字段解读:\n${timeHints.join('\n')}`] : []),
        `Signature: ${parts[2] ? `${parts[2].slice(0, 24)}${parts[2].length > 24 ? '…' : ''} (${parts[2].length} chars，未验签)` : '（无签名）'}`,
      ];
      return sections.join('\n\n');
    }

    case 'hash': {
      const algo = typeof args.algorithm === 'string' ? args.algorithm.toLowerCase() : 'sha256';
      if (!HASH_ALGORITHMS.has(algo)) {
        throw new Error(`不支持的哈希算法：${algo}（可选：md5 / sha1 / sha256 / sha512）`);
      }
      return createHash(algo).update(input, 'utf-8').digest('hex');
    }
  }
}

export function executeTimestampConvert(args: Record<string, unknown>): string {
  const rawVal = args.value === undefined || args.value === null ? '' : String(args.value).trim();
  const unit = (typeof args.unit === 'string' ? args.unit.toLowerCase() : 'auto') as 'auto' | 's' | 'ms' | 'us' | 'ns';
  const tz = typeof args.timezone === 'string' && args.timezone.trim() ? args.timezone.trim() : undefined;

  if (tz) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    } catch {
      throw new Error(`无效的时区名称：${tz}（请使用 IANA 时区，如 Asia/Shanghai、UTC、America/New_York）`);
    }
  }

  let date: Date;
  let detectedUnit: string | undefined;

  if (!rawVal || rawVal.toLowerCase() === 'now') {
    date = new Date();
  } else if (/^-?\d+(?:\.\d+)?$/.test(rawVal)) {
    const num = Number(rawVal);
    if (!Number.isFinite(num)) throw new Error(`无效的数字时间戳：${rawVal}`);
    const absDigits = Math.floor(Math.abs(num)).toString().length;
    let effectiveUnit = unit;
    if (effectiveUnit === 'auto') {
      if (absDigits >= 18) effectiveUnit = 'ns';
      else if (absDigits >= 15) effectiveUnit = 'us';
      else if (absDigits >= 12) effectiveUnit = 'ms';
      else effectiveUnit = 's';
    }
    detectedUnit = effectiveUnit;
    const ms = effectiveUnit === 's' ? num * 1000
      : effectiveUnit === 'ms' ? num
        : effectiveUnit === 'us' ? num / 1000
          : num / 1_000_000;
    date = new Date(ms);
  } else {
    // 兼容 "YYYY-MM-DD HH:mm:ss" 与 "YYYY/MM/DD HH:mm:ss" 常见格式
    const normalized = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(rawVal)
      ? rawVal.replace(/\//g, '-').replace(/\s+/, 'T')
      : rawVal;
    date = new Date(normalized);
  }

  if (Number.isNaN(date.getTime())) {
    throw new Error(`无法解析时间值：${rawVal}`);
  }

  const ms = date.getTime();
  const sec = Math.floor(ms / 1000);
  const tzLabel = tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
  const lines = [
    ...(detectedUnit ? [`识别单位 : ${detectedUnit}`] : []),
    `秒 (s)   : ${sec}`,
    `毫秒(ms) : ${ms}`,
    `本地时间 : ${formatDateInTz(date, tz)} (${tzLabel} · ${formatWeekday(date, tz)})`,
    `UTC 时间 : ${formatDateInTz(date, 'UTC')} (UTC)`,
    `ISO 8601 : ${date.toISOString()}`,
    `相对当前 : ${formatRelativeDiff(ms - Date.now())}`,
  ];
  return lines.join('\n');
}

export const JSON_QUERY_SCHEMA: ToolSchema = {
  name: 'json_query',
  description: 'Structured JSON / Base64-JSON / Gzip-JSON inspector, path extractor, recursive searcher, and structural differ (read-only, instant, no Python needed). Reads inline `input` or a local `file` (optionally Base64-decoding and/or Gunzipping before JSON.parse). Actions: inspect (compact tree schema & sizes), get (path query like "data.rows[0].name", "items[*].id", "items[id=order_01].label"), search (find matching keys/values recursively), diff (structural diff against compare_input/compare_file).',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['inspect', 'get', 'search', 'diff'],
        description: 'Operation: inspect (default) | get (requires path) | search (requires query) | diff (requires compare_input or compare_file)',
      },
      input: { type: 'string', description: 'Inline JSON string (or Base64/Gzip-Base64 text when base64_decode/gunzip is true)' },
      file: { type: 'string', description: 'Local file path containing JSON (absolute or relative to workspace; alternative to input)' },
      base64_decode: { type: 'boolean', description: 'Base64-decode input/file before parsing JSON (default false)' },
      gunzip: { type: 'boolean', description: 'Gunzip (from Base64) before parsing JSON (default false)' },
      path: { type: 'string', description: 'For get: dot/bracket path, e.g. "items[0].name", "items[*].id", "items[id=order_01]"' },
      query: { type: 'string', description: 'For search: case-insensitive substring to match against keys or primitive values' },
      compare_input: { type: 'string', description: 'For diff: second JSON string to compare against' },
      compare_file: { type: 'string', description: 'For diff: second local JSON file to compare against' },
      compare_base64_decode: { type: 'boolean', description: 'For diff: Base64-decode compare_input/compare_file (defaults to base64_decode)' },
      compare_gunzip: { type: 'boolean', description: 'For diff: Gunzip compare_input/compare_file (defaults to gunzip)' },
      max_depth: { type: 'number', description: 'For inspect: max tree depth (1-8, default 3)' },
      max_results: { type: 'number', description: 'For search/diff: max items returned (1-200, default 60)' },
      summary: { type: 'string', description: '用简体中文简述 JSON 查询目的，20字以内' },
    },
  },
};

export const DIFF_FILES_SCHEMA: ToolSchema = {
  name: 'diff_files',
  description: 'Compare any two local text or JSON files and output a clean unified diff with line numbers and +/- statistics (works outside Git repos, no shell diff or Python difflib needed). Set format_json=true to pretty-print both files before diffing minified JSON.',
  parameters: {
    type: 'object',
    properties: {
      file_a: { type: 'string', description: 'Path to first (old/left) file (absolute or relative to workspace)' },
      file_b: { type: 'string', description: 'Path to second (new/right) file (absolute or relative to workspace)' },
      context_lines: { type: 'number', description: 'Unchanged context lines around each change (0-10, default 3)' },
      ignore_whitespace: { type: 'boolean', description: 'Ignore leading/trailing whitespace differences when comparing lines (default false)' },
      format_json: { type: 'boolean', description: 'Pretty-print both files as JSON before diffing (handy for minified JSON configs; default false)' },
      summary: { type: 'string', description: '用简体中文简述对比哪两个文件，20字以内' },
    },
    required: ['file_a', 'file_b'],
  },
};

const MAX_DEVTOOL_FILE_BYTES = 8 * 1024 * 1024;

async function loadJsonValue(
  rawInput: unknown,
  rawFile: unknown,
  opts: { base64: boolean; gunzip: boolean; workspace?: string | null; label: string },
): Promise<unknown> {
  let text = '';
  if (typeof rawFile === 'string' && rawFile.trim()) {
    const abs = await resolveToolPath(rawFile.trim(), opts.workspace);
    const st = await stat(abs).catch(() => null);
    if (!st?.isFile()) throw new Error(`${opts.label} 文件不存在：${abs}`);
    if (st.size > MAX_DEVTOOL_FILE_BYTES) throw new Error(`${opts.label} 文件超过 8MB 上限`);
    text = await readFile(abs, 'utf-8');
  } else if (typeof rawInput === 'string' && rawInput.trim()) {
    text = rawInput;
  } else {
    throw new Error(`缺少 ${opts.label}：请提供 input 或 file`);
  }

  if (opts.gunzip) {
    const buf = decodeBase64Buffer(text);
    const raw = (buf[0] === 0x1f && buf[1] === 0x8b) ? gunzipSync(buf) : inflateSync(buf);
    text = raw.toString('utf-8');
  } else if (opts.base64) {
    text = decodeBase64Buffer(text).toString('utf-8');
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${opts.label} JSON 解析失败：${(e as Error).message}`);
  }
}

function summarizeJsonTree(val: unknown, depth: number, maxDepth: number, indent = ''): string {
  if (val === null) return 'null';
  if (typeof val === 'string') {
    return val.length > 80 ? JSON.stringify(val.slice(0, 80) + `…(${val.length} chars)`) : JSON.stringify(val);
  }
  if (typeof val !== 'object') return String(val);
  if (Array.isArray(val)) {
    if (!val.length) return '[]';
    if (depth >= maxDepth) return `Array(${val.length})`;
    const sampleCount = Math.min(val.length, 3);
    const lines = [`Array(${val.length}) [`];
    for (let i = 0; i < sampleCount; i++) {
      lines.push(`${indent}  [${i}]: ${summarizeJsonTree(val[i], depth + 1, maxDepth, indent + '  ')}`);
    }
    if (val.length > sampleCount) lines.push(`${indent}  … (+${val.length - sampleCount} items)`);
    lines.push(`${indent}]`);
    return lines.join('\n');
  }
  const keys = Object.keys(val as Record<string, unknown>);
  if (!keys.length) return '{}';
  if (depth >= maxDepth) return `Object(${keys.length} keys: ${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', …' : ''})`;
  const shownKeys = keys.slice(0, 40);
  const lines = [`Object(${keys.length} keys) {`];
  for (const k of shownKeys) {
    lines.push(`${indent}  ${k}: ${summarizeJsonTree((val as Record<string, unknown>)[k], depth + 1, maxDepth, indent + '  ')}`);
  }
  if (keys.length > shownKeys.length) lines.push(`${indent}  … (+${keys.length - shownKeys.length} keys)`);
  lines.push(`${indent}}`);
  return lines.join('\n');
}

type PathToken =
  | { kind: 'key'; key: string }
  | { kind: 'index'; index: number }
  | { kind: 'wildcard' }
  | { kind: 'filter'; field: string; expected: string };

function parseJsonPath(raw: string): PathToken[] {
  const s = raw.trim().replace(/^\$\.?/, '');
  if (!s) return [];
  const tokens: PathToken[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '.') { i++; continue; }
    if (s[i] === '[') {
      const close = s.indexOf(']', i + 1);
      if (close < 0) throw new Error(`路径括号未闭合：${raw}`);
      const inner = s.slice(i + 1, close).trim();
      if (inner === '*') {
        tokens.push({ kind: 'wildcard' });
      } else if (/^-?\d+$/.test(inner)) {
        tokens.push({ kind: 'index', index: Number(inner) });
      } else if (inner.includes('=')) {
        const eq = inner.indexOf('=');
        const field = inner.slice(0, eq).trim();
        const expected = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        tokens.push({ kind: 'filter', field, expected });
      } else {
        tokens.push({ kind: 'key', key: inner.replace(/^["']|["']$/g, '') });
      }
      i = close + 1;
      continue;
    }
    let end = i;
    while (end < s.length && s[end] !== '.' && s[end] !== '[') end++;
    const key = s.slice(i, end).trim();
    if (key) tokens.push({ kind: 'key', key });
    i = end;
  }
  return tokens;
}

function evalJsonPath(root: unknown, rawPath: string): { matched: boolean; value: unknown } {
  const tokens = parseJsonPath(rawPath);
  if (!tokens.length) return { matched: true, value: root };

  const apply = (cur: unknown, idx: number): { matched: boolean; value: unknown } => {
    if (idx >= tokens.length) return { matched: true, value: cur };
    if (cur === null || cur === undefined || typeof cur !== 'object') return { matched: false, value: undefined };
    const tok = tokens[idx];
    if (tok.kind === 'key') {
      if (Array.isArray(cur)) return { matched: false, value: undefined };
      const obj = cur as Record<string, unknown>;
      if (!(tok.key in obj)) return { matched: false, value: undefined };
      return apply(obj[tok.key], idx + 1);
    }
    if (tok.kind === 'index') {
      if (!Array.isArray(cur)) return { matched: false, value: undefined };
      const at = tok.index < 0 ? cur.length + tok.index : tok.index;
      if (at < 0 || at >= cur.length) return { matched: false, value: undefined };
      return apply(cur[at], idx + 1);
    }
    if (tok.kind === 'wildcard') {
      const items = Array.isArray(cur) ? cur : Object.values(cur as Record<string, unknown>);
      const out: unknown[] = [];
      for (const item of items) {
        const sub = apply(item, idx + 1);
        if (sub.matched) out.push(sub.value);
      }
      return { matched: out.length > 0, value: out };
    }
    // filter: items[field=value]
    if (!Array.isArray(cur)) return { matched: false, value: undefined };
    const hits: unknown[] = [];
    for (const item of cur) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const v = (item as Record<string, unknown>)[tok.field];
      if (v !== undefined && String(v) === tok.expected) {
        const sub = apply(item, idx + 1);
        if (sub.matched) hits.push(sub.value);
      }
    }
    return { matched: hits.length > 0, value: hits };
  };

  return apply(root, 0);
}

function searchJsonRecursive(val: unknown, needle: string, maxResults: number): string[] {
  const hits: string[] = [];
  const lowerNeedle = needle.toLowerCase();
  const walk = (node: unknown, curPath: string) => {
    if (hits.length >= maxResults) return;
    if (node === null || node === undefined) return;
    if (typeof node !== 'object') {
      const s = String(node);
      if (s.toLowerCase().includes(lowerNeedle)) {
        const preview = s.length > 160 ? s.slice(0, 160) + '…' : s;
        hits.push(`${curPath} = ${JSON.stringify(preview)}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && hits.length < maxResults; i++) {
        walk(node[i], `${curPath}[${i}]`);
      }
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (hits.length >= maxResults) break;
      const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `${curPath}.${k}` : `${curPath}[${JSON.stringify(k)}]`;
      if (k.toLowerCase().includes(lowerNeedle)) {
        const valPreview = v !== null && typeof v === 'object'
          ? (Array.isArray(v) ? `Array(${v.length})` : `Object(${Object.keys(v).length} keys)`)
          : JSON.stringify(typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '…' : v);
        hits.push(`${nextPath} (key命中) = ${valPreview}`);
      }
      walk(v, nextPath);
    }
  };
  walk(val, '$');
  return hits;
}

function diffJsonValues(a: unknown, b: unknown, maxResults: number): string[] {
  const diffs: string[] = [];
  const fmt = (v: unknown): string => {
    if (v === undefined) return 'undefined';
    const s = JSON.stringify(v);
    return s && s.length > 120 ? s.slice(0, 120) + '…' : String(s);
  };
  const walk = (left: unknown, right: unknown, curPath: string) => {
    if (diffs.length >= maxResults) return;
    if (Object.is(left, right)) return;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) {
      diffs.push(`~ ${curPath}: ${fmt(left)}  →  ${fmt(right)}`);
      return;
    }
    if (Array.isArray(left) && Array.isArray(right)) {
      const len = Math.max(left.length, right.length);
      for (let i = 0; i < len && diffs.length < maxResults; i++) {
        if (i >= left.length) diffs.push(`+ ${curPath}[${i}]: ${fmt(right[i])}`);
        else if (i >= right.length) diffs.push(`- ${curPath}[${i}]: ${fmt(left[i])}`);
        else walk(left[i], right[i], `${curPath}[${i}]`);
      }
      return;
    }
    const lo = left as Record<string, unknown>;
    const ro = right as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(lo), ...Object.keys(ro)])];
    for (const k of keys) {
      if (diffs.length >= maxResults) break;
      const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `${curPath}.${k}` : `${curPath}[${JSON.stringify(k)}]`;
      if (!(k in lo)) diffs.push(`+ ${nextPath}: ${fmt(ro[k])}`);
      else if (!(k in ro)) diffs.push(`- ${nextPath}: ${fmt(lo[k])}`);
      else walk(lo[k], ro[k], nextPath);
    }
  };
  walk(a, b, '$');
  return diffs;
}

export async function executeJsonQuery(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const action = String(args.action || 'inspect').trim();
  if (!['inspect', 'get', 'search', 'diff'].includes(action)) {
    throw new Error(`不支持的 action: ${action}（可选：inspect / get / search / diff）`);
  }
  const base64 = args.base64_decode === true;
  const gunzip = args.gunzip === true;
  const maxResults = Math.min(200, Math.max(1, Math.floor(Number(args.max_results) || 60)));

  const data = await loadJsonValue(args.input, args.file, { base64, gunzip, workspace, label: 'JSON 输入' });

  if (action === 'inspect') {
    const maxDepth = Math.min(8, Math.max(1, Math.floor(Number(args.max_depth) || 3)));
    const out = summarizeJsonTree(data, 0, maxDepth);
    return spillLargeOutput(out, { toolName: 'json_query', maxChars: 32_000 });
  }
  if (action === 'get') {
    const qPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!qPath) throw new Error('action="get" 缺少 path 参数（如 "data.rows[0].name" 或 "items[id=order_01]"）');
    const res = evalJsonPath(data, qPath);
    if (!res.matched) return `未匹配到路径：${qPath}`;
    const formatted = JSON.stringify(res.value, null, 2);
    return spillLargeOutput(formatted, { toolName: 'json_query', maxChars: 32_000 });
  }
  if (action === 'search') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) throw new Error('action="search" 缺少 query 参数');
    const hits = searchJsonRecursive(data, query, maxResults);
    if (!hits.length) return `未在 JSON 中找到包含「${query}」的键或值`;
    const body = `命中 ${hits.length} 处${hits.length >= maxResults ? `（已达上限 ${maxResults}）` : ''}：\n${hits.join('\n')}`;
    return spillLargeOutput(body, { toolName: 'json_query', maxChars: 32_000 });
  }

  // diff
  const cmpBase64 = typeof args.compare_base64_decode === 'boolean' ? args.compare_base64_decode : base64;
  const cmpGunzip = typeof args.compare_gunzip === 'boolean' ? args.compare_gunzip : gunzip;
  const other = await loadJsonValue(args.compare_input, args.compare_file, {
    base64: cmpBase64,
    gunzip: cmpGunzip,
    workspace,
    label: '对比 JSON (compare_input / compare_file)',
  });
  const diffs = diffJsonValues(data, other, maxResults);
  if (!diffs.length) return '两份 JSON 结构与值完全一致（无差异）';
  const body = `共发现 ${diffs.length} 处差异${diffs.length >= maxResults ? `（已达上限 ${maxResults}）` : ''}：\n${diffs.join('\n')}`;
  return spillLargeOutput(body, { toolName: 'json_query', maxChars: 32_000 });
}

interface DiffOp {
  type: 'eq' | 'del' | 'add';
  line: string;
  aLine?: number;
  bLine?: number;
}

/** 轻量 LCS 逐行 diff（带大文件退化保护，避免 O(N*M) 内存爆炸） */
function computeUnifiedOps(aLines: string[], bLines: string[], ignoreWs: boolean): DiffOp[] {
  const norm = (s: string) => (ignoreWs ? s.trim() : s);
  // 剥离共同前后缀，大幅缩小 DP 矩阵
  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && norm(aLines[prefix]) === norm(bLines[prefix])) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix
    && norm(aLines[aLines.length - 1 - suffix]) === norm(bLines[bLines.length - 1 - suffix])
  ) suffix++;

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ type: 'eq', line: aLines[i], aLine: i + 1, bLine: i + 1 });

  const midA = aLines.slice(prefix, aLines.length - suffix);
  const midB = bLines.slice(prefix, bLines.length - suffix);

  if (midA.length * midB.length <= 2_500_000) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      const aNorm = norm(midA[i]);
      for (let j = n - 1; j >= 0; j--) {
        if (aNorm === norm(midB[j])) dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1;
        else dp[i * width + j] = Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (norm(midA[i]) === norm(midB[j])) {
        ops.push({ type: 'eq', line: midA[i], aLine: prefix + i + 1, bLine: prefix + j + 1 });
        i++; j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({ type: 'del', line: midA[i], aLine: prefix + i + 1 });
        i++;
      } else {
        ops.push({ type: 'add', line: midB[j], bLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) { ops.push({ type: 'del', line: midA[i], aLine: prefix + i + 1 }); i++; }
    while (j < n) { ops.push({ type: 'add', line: midB[j], bLine: prefix + j + 1 }); j++; }
  } else {
    // 极大差异块直接输出增删段，保证线性时间和内存
    for (let i = 0; i < midA.length; i++) ops.push({ type: 'del', line: midA[i], aLine: prefix + i + 1 });
    for (let j = 0; j < midB.length; j++) ops.push({ type: 'add', line: midB[j], bLine: prefix + j + 1 });
  }

  for (let i = 0; i < suffix; i++) {
    const ai = aLines.length - suffix + i;
    const bi = bLines.length - suffix + i;
    ops.push({ type: 'eq', line: aLines[ai], aLine: ai + 1, bLine: bi + 1 });
  }
  return ops;
}

export async function executeDiffFiles(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const rawA = typeof args.file_a === 'string' ? args.file_a.trim() : '';
  const rawB = typeof args.file_b === 'string' ? args.file_b.trim() : '';
  if (!rawA || !rawB) throw new Error('缺少 file_a 或 file_b 参数');
  const absA = await resolveToolPath(rawA, workspace);
  const absB = await resolveToolPath(rawB, workspace);
  const [stA, stB] = await Promise.all([stat(absA).catch(() => null), stat(absB).catch(() => null)]);
  if (!stA?.isFile()) throw new Error(`文件不存在：${absA}`);
  if (!stB?.isFile()) throw new Error(`文件不存在：${absB}`);
  if (stA.size > MAX_DEVTOOL_FILE_BYTES || stB.size > MAX_DEVTOOL_FILE_BYTES) {
    throw new Error('单文件超过 8MB 上限，请改用更小范围对比');
  }

  let textA = (await readFile(absA, 'utf-8')).replace(/\r\n/g, '\n');
  let textB = (await readFile(absB, 'utf-8')).replace(/\r\n/g, '\n');
  if (args.format_json === true) {
    try { textA = JSON.stringify(JSON.parse(textA), null, 2); } catch (e) { throw new Error(`file_a JSON 格式化失败：${(e as Error).message}`); }
    try { textB = JSON.stringify(JSON.parse(textB), null, 2); } catch (e) { throw new Error(`file_b JSON 格式化失败：${(e as Error).message}`); }
  }

  const ignoreWs = args.ignore_whitespace === true;
  const ctx = Math.min(10, Math.max(0, Math.floor(Number(args.context_lines ?? 3))));
  const ops = computeUnifiedOps(textA.split('\n'), textB.split('\n'), ignoreWs);

  let added = 0;
  let removed = 0;
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type === 'add') { added++; changeIndices.push(i); }
    else if (ops[i].type === 'del') { removed++; changeIndices.push(i); }
  }
  if (!changeIndices.length) {
    return `两文件内容完全一致（${absA} vs ${absB}）`;
  }

  // 按 context_lines 合并相邻 hunk
  const hunks: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    if (hunks.length && start <= hunks[hunks.length - 1][1] + 1) {
      hunks[hunks.length - 1][1] = Math.max(hunks[hunks.length - 1][1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  const out: string[] = [
    `--- ${absA}`,
    `+++ ${absB}`,
    `变更统计：+${added} 行 / -${removed} 行（${hunks.length} 个差异块）`,
  ];
  for (const [start, end] of hunks) {
    const slice = ops.slice(start, end + 1);
    const firstA = slice.find((o) => o.aLine !== undefined)?.aLine ?? 1;
    const firstB = slice.find((o) => o.bLine !== undefined)?.bLine ?? 1;
    const countA = slice.filter((o) => o.type !== 'add').length;
    const countB = slice.filter((o) => o.type !== 'del').length;
    out.push(`@@ -${firstA},${countA} +${firstB},${countB} @@`);
    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' ';
      out.push(`${prefix}${op.line}`);
    }
  }
  return spillLargeOutput(out.join('\n'), { toolName: 'diff_files', maxChars: 40_000 });
}

export const devtoolsPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'devtools',
  // 按需加载：编解码/时间戳/JSON 查询/文件比对在 5 天实测中仅调用 13 次（占 2656 次请求 <0.5%），改由 tool_search 检索后注入
  deferTools: true,
  tools: [
    {
      schema: TEXT_CODEC_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: async (args) => executeTextCodec(args),
    },
    {
      schema: TIMESTAMP_CONVERT_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: async (args) => executeTimestampConvert(args),
    },
    {
      schema: JSON_QUERY_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: async (args, _id, ctx) => executeJsonQuery(args, ctx.workspace),
    },
    {
      schema: DIFF_FILES_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: async (args, _id, ctx) => executeDiffFiles(args, ctx.workspace),
    },
  ],
};

// 开发者常用离线编解码与时间戳工具插件：text_codec / timestamp_convert。
// 纯内存只读计算、零副作用、零外部依赖，免去模型为简单 Base64/Unicode/时间戳/URL/JSON/JWT/哈希任务启 Python 进程。
import { createHash, randomUUID } from 'node:crypto';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import type { ServerToolExecCtx } from './types.js';

export type TextCodecAction =
  | 'base64_encode'
  | 'base64_decode'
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
  'unicode_encode', 'unicode_decode',
  'url_encode', 'url_decode', 'url_parse',
  'json_format', 'json_minify', 'json_escape', 'json_unescape',
  'jwt_decode', 'hash', 'uuid',
];

const HASH_ALGORITHMS = new Set(['md5', 'sha1', 'sha256', 'sha512']);

export const TEXT_CODEC_SCHEMA: ToolSchema = {
  name: 'text_codec',
  description: 'Offline developer codec & utility tool (read-only, instant, no Python needed). Supports Base64 encode/decode (UTF-8 & URL-Safe, auto-padding), Unicode ↔ Chinese (\\uXXXX / \\u{...} / HTML entities), URL encode/decode/query parse, JSON format/minify/escape/unescape, JWT header & payload decode (with exp/iat human-readable times), Hash (md5/sha1/sha256/sha512), and UUID v4 generation.',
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

export const devtoolsPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'devtools',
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
  ],
};

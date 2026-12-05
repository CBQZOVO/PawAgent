/**
 * 通用工具输出智能识别与格式化：
 * - JSON 文本：格式化缩进 + 轻量语法着色 token
 * - 富 Markdown 文本（标题/列表/代码块/表格）：交由 Markdown 渲染而非 raw <pre>
 */

export interface JsonToken {
  type: 'key' | 'str' | 'num' | 'bool' | 'null' | 'punct';
  text: string;
}

const JSON_TOKEN_RE = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;

/** 尝试把文本识别并美化成 JSON；非对象/数组 JSON 返回 null */
export function tryFormatJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  // 超过 200KB 不做全量 JSON 解析，避免卡顿
  if (trimmed.length > 200_000) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object') return null;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

/** 单行 JSON 词法切分，用于轻量着色 */
export function tokenizeJsonLine(line: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  let last = 0;
  JSON_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JSON_TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push({ type: 'punct', text: line.slice(last, m.index) });
    }
    if (m[1] !== undefined) {
      if (m[2] !== undefined) {
        tokens.push({ type: 'key', text: m[1] });
        tokens.push({ type: 'punct', text: m[2] });
      } else {
        tokens.push({ type: 'str', text: m[1] });
      }
    } else if (m[3] !== undefined) {
      tokens.push({ type: 'bool', text: m[3] });
    } else if (m[0] === 'null') {
      tokens.push({ type: 'null', text: 'null' });
    } else if (/^-?\d/.test(m[0])) {
      tokens.push({ type: 'num', text: m[0] });
    } else {
      tokens.push({ type: 'punct', text: m[0] });
    }
    last = m.index + m[0].length;
  }
  if (last < line.length) {
    tokens.push({ type: 'punct', text: line.slice(last) });
  }
  return tokens;
}

/**
 * 判断通用文本是否更适合按 Markdown 渲染（如 load_skill / describe_image / 结构化报告），
 * 避免把含标题/加粗/表格/列表的说明硬塞进等宽纯文本 <pre>。
 */
export function looksLikeRichMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 6) return false;
  if (/^#{1,4}\s+\S/m.test(trimmed)) return true;
  if (/```[\w-]*\n[\s\S]+?\n```/.test(trimmed)) return true;
  if (/\*\*[^*\n]{2,}\*\*/.test(trimmed) && (/^\s*[-*]\s+/m.test(trimmed) || /^\s*\d+\.\s+/m.test(trimmed))) {
    return true;
  }
  return false;
}

// 渐进式代码编辑模糊匹配链（供 edit_file / multi_edit 共用）。
// 按严格到宽松 8 级依次尝试，命中多处不同候选时直接报 ambiguous 绝不误改；
// replace_all=true 时禁用后 3 级宽泛匹配器，防止全局替换误伤无关代码。

export type EditMatchStrategy =
  | 'exact'
  | 'quote_normalized'
  | 'line_number_prefix_stripped'
  | 'escape_normalized'
  | 'unicode_escape_normalized'
  | 'line_trimmed'
  | 'indentation_flexible'
  | 'block_anchor';

export type EditMatchResult =
  | {
      status: 'matched';
      actualString: string;
      strategy: EditMatchStrategy;
      candidateCount: number;
    }
  | {
      status: 'ambiguous';
      strategy: EditMatchStrategy;
      candidateCount: number;
    }
  | { status: 'not_found' };

const BROAD_MATCHERS = new Set<EditMatchStrategy>([
  'line_trimmed',
  'indentation_flexible',
  'block_anchor',
]);

const BLOCK_ANCHOR_MIN_SIMILARITY = 0.8;

const LEFT_SINGLE_CURLY = '\u2018';
const RIGHT_SINGLE_CURLY = '\u2019';
const LEFT_DOUBLE_CURLY = '\u201c';
const RIGHT_DOUBLE_CURLY = '\u201d';

export const STRATEGY_LABELS: Record<EditMatchStrategy, string> = {
  exact: '精确匹配',
  quote_normalized: '引号归一化匹配',
  line_number_prefix_stripped: '去行号前缀匹配',
  escape_normalized: '转义归一化匹配',
  unicode_escape_normalized: 'Unicode 转义匹配',
  line_trimmed: '行首尾空白忽略匹配',
  indentation_flexible: '相对缩进匹配',
  block_anchor: '块首尾锚点模糊匹配',
};

interface Candidate {
  value: string;
  index: number;
}

/** 滚动双行 Levenshtein 编辑距离，O(min(m,n)) 空间 */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  if (a.length > b.length) [a, b] = [b, a];
  let prev = new Array<number>(a.length + 1);
  let curr = new Array<number>(a.length + 1);
  for (let i = 0; i <= a.length; i++) prev[i] = i;
  for (let j = 1; j <= b.length; j++) {
    curr[0] = j;
    const bj = b.charCodeAt(j - 1);
    for (let i = 1; i <= a.length; i++) {
      const cost = a.charCodeAt(i - 1) === bj ? 0 : 1;
      curr[i] = Math.min(prev[i] + 1, curr[i - 1] + 1, prev[i - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[a.length];
}

function collectSubstringCandidates(content: string, needle: string): Candidate[] {
  if (!needle) return [];
  const out: Candidate[] = [];
  let pos = 0;
  while (true) {
    const idx = content.indexOf(needle, pos);
    if (idx < 0) break;
    out.push({ value: needle, index: idx });
    pos = idx + needle.length;
  }
  return out;
}

function normalizeQuotes(s: string): string {
  return s
    .replaceAll(LEFT_SINGLE_CURLY, "'")
    .replaceAll(RIGHT_SINGLE_CURLY, "'")
    .replaceAll(LEFT_DOUBLE_CURLY, '"')
    .replaceAll(RIGHT_DOUBLE_CURLY, '"');
}

function collectQuoteNormalizedCandidates(content: string, search: string): Candidate[] {
  const normContent = normalizeQuotes(content);
  const normSearch = normalizeQuotes(search);
  if (normSearch === search && normContent === content) return [];
  const out: Candidate[] = [];
  let pos = 0;
  while (true) {
    const idx = normContent.indexOf(normSearch, pos);
    if (idx < 0) break;
    out.push({ value: content.slice(idx, idx + normSearch.length), index: idx });
    pos = idx + normSearch.length;
  }
  return out;
}

/** 剥掉模型误从 read_file 输出抄进来的行号前缀（如 `12: `、`  12\t`、`12 | `） */
function stripReadLineNumberPrefixes(search: string): string | null {
  const lines = search.split('\n');
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (!nonEmpty.length) return null;
  const lineNumRe = /^\s*\d+(?:\t|:\s?|\s*\|\s?)/;
  if (!nonEmpty.every((l) => lineNumRe.test(l))) return null;
  return lines.map((l) => (l.trim().length > 0 ? l.replace(lineNumRe, '') : l)).join('\n');
}

function unescapeVisible(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

function unescapeUnicode(s: string): string {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function trimTrailingEmptyLine(lines: string[]): string[] {
  if (lines.length > 1 && lines[lines.length - 1] === '') return lines.slice(0, -1);
  return lines;
}

function lineOffsets(lines: string[]): number[] {
  const offsets: number[] = new Array(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    offsets[i] = pos;
    pos += lines[i].length + 1;
  }
  return offsets;
}

function collectLineTrimmedCandidates(content: string, search: string): Candidate[] {
  const contentLines = content.split('\n');
  const searchLines = trimTrailingEmptyLine(search.split('\n'));
  if (!searchLines.length || searchLines.length > contentLines.length) return [];
  const offsets = lineOffsets(contentLines);
  const trimmedSearch = searchLines.map((l) => l.trim());
  const out: Candidate[] = [];
  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    let ok = true;
    for (let k = 0; k < searchLines.length; k++) {
      if (contentLines[i + k].trim() !== trimmedSearch[k]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const value = contentLines.slice(i, i + searchLines.length).join('\n');
      out.push({ value, index: offsets[i] });
    }
  }
  return out;
}

function stripCommonIndent(lines: string[]): string[] {
  let minIndent = Infinity;
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = /^([ \t]*)/.exec(l);
    const len = m ? m[1].length : 0;
    if (len < minIndent) minIndent = len;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) return lines.map((l) => (l.trim() ? l : ''));
  return lines.map((l) => (l.trim() ? l.slice(minIndent) : ''));
}

function collectIndentationFlexibleCandidates(content: string, search: string): Candidate[] {
  const contentLines = content.split('\n');
  const searchLines = trimTrailingEmptyLine(search.split('\n'));
  if (!searchLines.length || searchLines.length > contentLines.length) return [];
  const offsets = lineOffsets(contentLines);
  const normSearch = stripCommonIndent(searchLines).join('\n');
  const out: Candidate[] = [];
  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    const slice = contentLines.slice(i, i + searchLines.length);
    if (stripCommonIndent(slice).join('\n') === normSearch) {
      out.push({ value: slice.join('\n'), index: offsets[i] });
    }
  }
  return out;
}

function collectBlockAnchorCandidates(content: string, search: string): Candidate[] {
  const contentLines = content.split('\n');
  const searchLines = trimTrailingEmptyLine(search.split('\n'));
  if (searchLines.length < 3 || searchLines.length > contentLines.length) return [];
  const firstTrim = searchLines[0].trim();
  const lastTrim = searchLines[searchLines.length - 1].trim();
  if (!firstTrim || !lastTrim) return [];

  const offsets = lineOffsets(contentLines);
  const candidates: Array<{ candidate: Candidate; similarity: number }> = [];
  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    if (contentLines[i].trim() !== firstTrim) continue;
    const j = i + searchLines.length - 1;
    if (contentLines[j].trim() !== lastTrim) continue;
    let totalSim = 0;
    const middleCount = searchLines.length - 2;
    for (let k = 1; k < searchLines.length - 1; k++) {
      const a = contentLines[i + k].trim();
      const b = searchLines[k].trim();
      const maxLen = Math.max(a.length, b.length);
      totalSim += maxLen === 0 ? 1 : 1 - levenshteinDistance(a, b) / maxLen;
    }
    const similarity = totalSim / middleCount;
    if (similarity >= BLOCK_ANCHOR_MIN_SIMILARITY) {
      candidates.push({
        candidate: { value: contentLines.slice(i, j + 1).join('\n'), index: offsets[i] },
        similarity,
      });
    }
  }
  if (!candidates.length) return [];
  if (candidates.length === 1) return [candidates[0].candidate];
  // 多个候选时只有最高分明显领先才唯一选出，否则交由调用方判 ambiguous
  candidates.sort((a, b) => b.similarity - a.similarity);
  if (candidates[0].similarity - candidates[1].similarity >= 0.1) {
    return [candidates[0].candidate];
  }
  return candidates.map((c) => c.candidate);
}

function toMatchResult(strategy: EditMatchStrategy, candidates: Candidate[]): EditMatchResult {
  const uniqueValues = [...new Set(candidates.map((c) => c.value))];
  if (uniqueValues.length !== 1) {
    return { status: 'ambiguous', strategy, candidateCount: candidates.length };
  }
  return {
    status: 'matched',
    actualString: uniqueValues[0],
    strategy,
    candidateCount: candidates.length,
  };
}

/** 按 8 级渐进策略在 LF 文本中查找匹配目标 */
export function findEditMatch(input: {
  content: string;
  search: string;
  replaceAll: boolean;
}): EditMatchResult {
  const exact = collectSubstringCandidates(input.content, input.search);
  if (exact.length > 0) return toMatchResult('exact', exact);

  const strategies: EditMatchStrategy[] = [
    'quote_normalized',
    'line_number_prefix_stripped',
    'escape_normalized',
    'unicode_escape_normalized',
    'line_trimmed',
    'indentation_flexible',
    'block_anchor',
  ];

  for (const strategy of strategies) {
    if (input.replaceAll && BROAD_MATCHERS.has(strategy)) continue;
    let candidates: Candidate[] = [];
    switch (strategy) {
      case 'quote_normalized':
        candidates = collectQuoteNormalizedCandidates(input.content, input.search);
        break;
      case 'line_number_prefix_stripped': {
        const stripped = stripReadLineNumberPrefixes(input.search);
        if (stripped && stripped !== input.search) {
          candidates = collectSubstringCandidates(input.content, stripped);
        }
        break;
      }
      case 'escape_normalized': {
        const unescaped = unescapeVisible(input.search);
        if (unescaped !== input.search) {
          candidates = collectSubstringCandidates(input.content, unescaped);
        }
        break;
      }
      case 'unicode_escape_normalized': {
        const unescaped = unescapeUnicode(input.search);
        if (unescaped !== input.search) {
          candidates = collectSubstringCandidates(input.content, unescaped);
        }
        break;
      }
      case 'line_trimmed':
        candidates = collectLineTrimmedCandidates(input.content, input.search);
        break;
      case 'indentation_flexible':
        candidates = collectIndentationFlexibleCandidates(input.content, input.search);
        break;
      case 'block_anchor':
        candidates = collectBlockAnchorCandidates(input.content, input.search);
        break;
    }
    if (candidates.length > 0) return toMatchResult(strategy, candidates);
  }
  return { status: 'not_found' };
}

/** 提取文本块非空行的公共基础缩进前缀 */
function commonIndentPrefix(text: string): string {
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  if (!lines.length) return '';
  let minPrefix: string | null = null;
  for (const l of lines) {
    const m = /^([ \t]*)/.exec(l);
    const p = m ? m[1] : '';
    if (minPrefix === null || p.length < minPrefix.length) minPrefix = p;
  }
  return minPrefix ?? '';
}

/** 命中模糊策略后对 new_string 做对应的风格/缩进归一化 */
export function adaptReplacementForMatch(
  strategy: EditMatchStrategy,
  oldString: string,
  actualOldString: string,
  newString: string,
): string {
  let out = newString;
  if (strategy === 'escape_normalized') {
    out = unescapeVisible(out);
  } else if (strategy === 'line_number_prefix_stripped') {
    const stripped = stripReadLineNumberPrefixes(out);
    if (stripped) out = stripped;
  } else if (strategy === 'quote_normalized' && oldString !== actualOldString) {
    if (actualOldString.includes(LEFT_DOUBLE_CURLY) || actualOldString.includes(RIGHT_DOUBLE_CURLY)) {
      let open = true;
      out = out.replace(/"/g, () => {
        const ch = open ? LEFT_DOUBLE_CURLY : RIGHT_DOUBLE_CURLY;
        open = !open;
        return ch;
      });
    }
    if (actualOldString.includes(LEFT_SINGLE_CURLY) || actualOldString.includes(RIGHT_SINGLE_CURLY)) {
      let open = true;
      out = out.replace(/'/g, () => {
        const ch = open ? LEFT_SINGLE_CURLY : RIGHT_SINGLE_CURLY;
        open = !open;
        return ch;
      });
    }
  } else if (strategy === 'indentation_flexible' || strategy === 'line_trimmed') {
    const oldBase = commonIndentPrefix(oldString);
    const actualBase = commonIndentPrefix(actualOldString);
    if (oldBase !== actualBase) {
      out = out
        .split('\n')
        .map((line) => {
          if (!line.trim()) return line;
          const stripped = oldBase && line.startsWith(oldBase) ? line.slice(oldBase.length) : line;
          return `${actualBase}${stripped}`;
        })
        .join('\n');
    }
  }
  return out;
}

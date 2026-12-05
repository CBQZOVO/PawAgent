/**
 * search_content 工具输出解析器：
 * 将 `path:line: text` / `path-line- text` / `--` 按文件分组并缩短目录显示，
 * 同时提供安全的命中词高亮切分。
 */

export interface SearchContentLine {
  lineNo: number;
  text: string;
  isMatch: boolean;
}

export interface SearchContentFile {
  filePath: string;
  fileName: string;
  dirDisplay: string;
  matchCount: number;
  hunks: SearchContentLine[][];
}

export interface SearchContentResult {
  files: SearchContentFile[];
  totalMatches: number;
  truncatedNote?: string;
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

/** 匹配 search_content 的单行输出：`file:14: text`（命中）或 `file-13- text`（上下文） */
const HIT_LINE_RE = /^(.+?):(\d+):(?: ([\s\S]*))?$/;
const CTX_LINE_RE = /^(.+?)-(\d+)-(?: ([\s\S]*))?$/;
const TRUNCATED_RE = /^…\s*命中超过\s*\d+\s*条/;

function splitPath(filePath: string): { dir: string; name: string } {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { dir: '', name: normalized };
  return { dir: normalized.slice(0, idx), name: normalized.slice(idx + 1) || normalized };
}

/** 把 /Users/alice/...、/home/alice/...、C:/Users/alice/... 折叠成 ~/... */
function collapseHome(dir: string): string {
  return dir
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/, '~');
}

/** 缩短目录路径：优先相对 baseDir，其次折叠家目录，过深则保留首尾关键段 */
export function shortenDirPath(dir: string, baseDir?: string): string {
  if (!dir) return '';
  let d = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (baseDir) {
    const b = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (d === b) return '.';
    if (b && d.startsWith(b + '/')) {
      d = d.slice(b.length + 1);
    }
  }
  d = collapseHome(d);
  const parts = d.split('/').filter(Boolean);
  const isAbs = d.startsWith('/');
  if (parts.length > 4) {
    const head = isAbs ? '/' + parts[0] : parts[0];
    return `${head}/…/${parts.slice(-2).join('/')}`;
  }
  return d;
}

/** 计算多个目录的最长公共前缀目录（至少 2 个不同目录时才启用） */
function commonDirPrefix(dirs: string[]): string {
  if (dirs.length < 2) return '';
  const split = dirs.map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '').split('/'));
  const first = split[0];
  let len = 0;
  while (len < first.length && split.every((s) => s[len] === first[len])) {
    len++;
  }
  if (len <= 1) return '';
  return first.slice(0, len).join('/');
}

/**
 * 解析 search_content 输出；若无法识别出任何命中行（如「没有命中」「路径不存在」等提示），返回 null。
 */
export function parseSearchContentOutput(text: string, searchRoot?: string): SearchContentResult | null {
  if (!text || !text.trim()) return null;

  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  let truncatedNote: string | undefined;

  const fileMap = new Map<string, { filePath: string; matchCount: number; hunks: SearchContentLine[][] }>();
  const fileOrder: string[] = [];
  let lastFilePath = '';
  let pendingBreak = false;
  let parsedAny = false;

  const pushLine = (filePath: string, line: SearchContentLine) => {
    parsedAny = true;
    let entry = fileMap.get(filePath);
    if (!entry) {
      entry = { filePath, matchCount: 0, hunks: [] };
      fileMap.set(filePath, entry);
      fileOrder.push(filePath);
    }
    if (line.isMatch) entry.matchCount++;

    const currentHunk = entry.hunks[entry.hunks.length - 1];
    const prevLine = currentHunk?.[currentHunk.length - 1];
    // 遇到 `--`、切换文件，或行号不连续时开启新 hunk
    const startNewHunk = !currentHunk
      || (pendingBreak && lastFilePath === filePath)
      || (prevLine && line.lineNo > prevLine.lineNo + 1);

    if (startNewHunk) {
      entry.hunks.push([line]);
    } else {
      currentHunk.push(line);
    }
    lastFilePath = filePath;
    pendingBreak = false;
  };

  for (const raw of rawLines) {
    if (raw === '--') {
      pendingBreak = true;
      continue;
    }
    if (!raw) continue;
    if (TRUNCATED_RE.test(raw)) {
      truncatedNote = raw.trim();
      continue;
    }

    const hitMatch = HIT_LINE_RE.exec(raw);
    if (hitMatch) {
      pushLine(hitMatch[1], { lineNo: Number(hitMatch[2]), text: hitMatch[3] ?? '', isMatch: true });
      continue;
    }
    const ctxMatch = CTX_LINE_RE.exec(raw);
    if (ctxMatch) {
      pushLine(ctxMatch[1], { lineNo: Number(ctxMatch[2]), text: ctxMatch[3] ?? '', isMatch: false });
      continue;
    }
  }

  if (!parsedAny || fileOrder.length === 0) return null;

  const entries = fileOrder.map((p) => {
    const entry = fileMap.get(p)!;
    const { dir, name } = splitPath(entry.filePath);
    return { ...entry, dir, fileName: name };
  });

  // 决定相对基准：优先使用有效的目录型 searchRoot，其次多文件公共前缀
  let baseDir = '';
  if (searchRoot) {
    const normRoot = searchRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const allUnderRoot = normRoot && entries.every((e) => e.dir === normRoot || e.dir.startsWith(normRoot + '/'));
    if (allUnderRoot) baseDir = normRoot;
  }
  if (!baseDir && entries.length >= 2) {
    const uniqueDirs = Array.from(new Set(entries.map((e) => e.dir).filter(Boolean)));
    baseDir = commonDirPrefix(uniqueDirs);
  }

  let totalMatches = 0;
  const files: SearchContentFile[] = entries.map((e) => {
    totalMatches += e.matchCount;
    return {
      filePath: e.filePath,
      fileName: e.fileName,
      dirDisplay: shortenDirPath(e.dir, baseDir),
      matchCount: e.matchCount,
      hunks: e.hunks,
    };
  });

  return { files, totalMatches, truncatedNote };
}

/** 按搜索正则把单行文本切成普通段与高亮段；正则无效或空串时原样返回 */
export function splitMatchHighlights(
  text: string,
  pattern?: string,
  caseSensitive = false,
): HighlightSegment[] {
  if (!text || !pattern) return [{ text, hit: false }];
  let re: RegExp;
  try {
    re = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
  } catch {
    return [{ text, hit: false }];
  }

  const out: HighlightSegment[] = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(text)) !== null && guard++ < 64) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (m.index > lastIndex) {
      out.push({ text: text.slice(lastIndex, m.index), hit: false });
    }
    out.push({ text: m[0], hit: true });
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex < text.length) {
    out.push({ text: text.slice(lastIndex), hit: false });
  }
  return out.length ? out : [{ text, hit: false }];
}

/**
 * java_decompile 工具输出解析器 + 轻量 Java 语法着色。
 * 支持三种模式：
 * - source（CFR Java 源码反编译）
 * - bytecode（JDK javap 反汇编：拆出类/方法签名，将 Code: 字节码块结构化并默认折叠）
 * - jar_list（jar 条目列表）
 */

export type JavaDecompileKind = 'source' | 'bytecode' | 'jar_list';

export interface BytecodeInstruction {
  offset: string;
  opcode: string;
  operand: string;
  comment?: string;
}

export interface BytecodeBlock {
  kind: 'code_block';
  label: string;
  instructions: BytecodeInstruction[];
  rawLines: string[];
}

export interface BytecodeSigLine {
  kind: 'sig_line';
  text: string;
  muted?: boolean;
}

export type BytecodeItem = BytecodeSigLine | BytecodeBlock;

export interface JarEntryItem {
  raw: string;
  pkg: string;
  name: string;
  isClass: boolean;
}

export interface JavaDecompileParsed {
  kind: JavaDecompileKind;
  /** 原始路径（.jar 或 .class） */
  filePath: string;
  /** 简短展示路径（如 fastdweb.jar） */
  fileLabel: string;
  /** 完整类名（若存在） */
  className?: string;
  /** 简短类名（如 ListPageRequestHandler） */
  simpleName?: string;
  /** 包名（如 com.inspur.fastdweb.mgrlist.handler） */
  packageName?: string;
  /** 起始行号（1-based，受 offset 影响） */
  startLine: number;
  /** 源码行（kind === 'source'） */
  sourceLines?: string[];
  /** CFR 头部注释（如 Decompiled with CFR 0.152） */
  cfrBanner?: string;
  /** 字节码结构化项（kind === 'bytecode'） */
  bytecodeItems?: BytecodeItem[];
  /** 字节码块数量（kind === 'bytecode'） */
  bytecodeBlockCount?: number;
  /** JAR 条目列表（kind === 'jar_list'） */
  jarEntries?: JarEntryItem[];
  /** JAR 头部摘要（如 匹配 12 项） */
  jarSummary?: string;
  /** 分页/反编译提示尾注 */
  notes: string[];
}

export interface JavaToken {
  type: 'kw' | 'ann' | 'str' | 'cmt' | 'num' | 'type' | 'plain';
  text: string;
}

// 兼容中文冒号 `：` 和英文冒号 `:`
const JAR_SOURCE_RE = /^jar 内 class 源码反编译[:：]\s*(.+?)\s*!\s*(\S+)\s*$/;
const CLASS_SOURCE_RE = /^class 源码反编译[:：]\s*(.+?)\s*$/;
const JAR_BYTECODE_RE = /^jar 内 class 反汇编[:：]\s*(.+?)\s*!\s*(\S+)\s*$/;
const CLASS_BYTECODE_RE = /^class 反汇编[:：]\s*(.+?)\s*$/;
const JAR_LIST_RE = /^jar 条目[:：]\s*(.+?)(?:（(.+)）)?\s*$/;

const SKIP_NOTE_RE = /^（已跳过前\s*(\d+)\s*行）$/;
const TOTAL_NOTE_RE = /^（共\s*\d+\s*行/;
const HINT_NOTE_RE = /^\[反编译提示\]/;

const BYTECODE_BLOCK_START_RE = /^\s*(Code|LineNumberTable|LocalVariableTable|StackMapTable|Exceptions|InnerClasses|Constant pool|RuntimeVisibleAnnotations|BootstrapMethods):\s*$/;
const BYTECODE_INST_RE = /^\s*(\d+):\s+([a-zA-Z0-9_]+)(?:\s+(.*?))?\s*$/;

function basenameOf(p: string): string {
  return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() || p;
}

function splitClassName(cls: string): { simpleName: string; packageName?: string } {
  const idx = cls.lastIndexOf('.');
  if (idx < 0) return { simpleName: cls };
  return { packageName: cls.slice(0, idx), simpleName: cls.slice(idx + 1) };
}

/** 从末尾剥离 paginate() 和 stderr 追加的中文提示行 */
function extractFooterNotes(lines: string[]): { body: string[]; notes: string[]; skippedLines: number } {
  const notes: string[] = [];
  let skippedLines = 0;
  let end = lines.length;

  while (end > 0) {
    const line = lines[end - 1].trim();
    if (!line) {
      end--;
      continue;
    }
    const skipM = SKIP_NOTE_RE.exec(line);
    if (skipM) {
      skippedLines = Number(skipM[1]) || 0;
      notes.unshift(line);
      end--;
      continue;
    }
    if (TOTAL_NOTE_RE.test(line) || HINT_NOTE_RE.test(line)) {
      notes.unshift(line);
      end--;
      continue;
    }
    break;
  }

  return { body: lines.slice(0, end), notes, skippedLines };
}

/** 剥离 CFR 顶部固定的 Decompiled with CFR 注释块，避免占满前几行 */
function stripCfrBanner(lines: string[]): { banner?: string; lines: string[]; strippedCount: number } {
  if (lines.length >= 3 && lines[0].trim() === '/*' && /Decompiled with CFR/i.test(lines[1])) {
    const closeIdx = lines.findIndex((l, i) => i > 0 && i <= 6 && l.trim() === '*/');
    if (closeIdx > 0) {
      const banner = lines[1].replace(/^\s*\*\s*/, '').trim();
      let next = closeIdx + 1;
      while (next < lines.length && lines[next].trim() === '') next++;
      return { banner, lines: lines.slice(next), strippedCount: next };
    }
  }
  return { lines, strippedCount: 0 };
}

function parseInstruction(line: string): BytecodeInstruction | null {
  const m = BYTECODE_INST_RE.exec(line);
  if (!m) return null;
  const offset = m[1];
  const opcode = m[2];
  const rest = m[3] || '';
  const cmtIdx = rest.indexOf('//');
  if (cmtIdx >= 0) {
    return {
      offset,
      opcode,
      operand: rest.slice(0, cmtIdx).trim(),
      comment: rest.slice(cmtIdx + 2).trim(),
    };
  }
  return { offset, opcode, operand: rest.trim() };
}

/**
 * 将 javap 反汇编文本解析成「类/方法签名 + 可折叠字节码块」列表。
 * 这样默认只呈现清晰的类结构与方法签名，点击任意方法或顶部按钮再展开字节码指令。
 */
export function parseJavapBody(lines: string[]): { items: BytecodeItem[]; blockCount: number } {
  const items: BytecodeItem[] = [];
  let blockCount = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const blockMatch = BYTECODE_BLOCK_START_RE.exec(line);
    if (blockMatch) {
      const label = blockMatch[1];
      const baseIndent = line.search(/\S/);
      const rawLines: string[] = [];
      const instructions: BytecodeInstruction[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        if (!cur.trim()) {
          // 空行结束当前字节码块
          i++;
          break;
        }
        const curIndent = cur.search(/\S/);
        // 同级或更外层（例如下一个方法签名、类结束 `}` 或另一个同级属性块）时结束当前块
        if (curIndent <= baseIndent) {
          break;
        }
        rawLines.push(cur);
        const inst = parseInstruction(cur);
        if (inst) instructions.push(inst);
        i++;
      }
      blockCount++;
      items.push({ kind: 'code_block', label, instructions, rawLines });
      continue;
    }

    if (line.trim() === '') {
      // 避免连续空行或紧跟在折叠块后的多余空行
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'sig_line' && prev.text !== '') {
        items.push({ kind: 'sig_line', text: '' });
      }
      i++;
      continue;
    }

    const muted = /^Compiled from\b/.test(line.trim());
    items.push({ kind: 'sig_line', text: line, muted });
    i++;
  }

  return { items, blockCount };
}

function parseJarEntries(lines: string[]): JarEntryItem[] {
  return lines
    .map((l) => l.trim())
    .filter(Boolean)
    .map((raw) => {
      const isClass = raw.endsWith('.class');
      const idx = raw.lastIndexOf('/');
      if (idx < 0) return { raw, pkg: '', name: raw, isClass };
      return {
        raw,
        pkg: raw.slice(0, idx).replace(/\//g, '.'),
        name: raw.slice(idx + 1),
        isClass,
      };
    });
}

/** 解析 java_decompile 工具输出；无法识别格式时返回 null（调用方回退到纯文本展示） */
export function parseJavaDecompileOutput(
  text: string,
  args?: Record<string, unknown>,
): JavaDecompileParsed | null {
  if (!text || !text.trim()) return null;
  const allLines = text.replace(/\r\n/g, '\n').split('\n');
  const first = allLines[0]?.trim() || '';
  const rest = allLines.slice(1);
  const { body, notes, skippedLines } = extractFooterNotes(rest);
  const argOffset = typeof args?.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.floor(args.offset)) : 0;
  const baseStartLine = Math.max(argOffset, skippedLines) + 1;

  let m: RegExpExecArray | null;
  if ((m = JAR_SOURCE_RE.exec(first))) {
    const filePath = m[1].trim();
    const className = m[2].trim();
    const { simpleName, packageName } = splitClassName(className);
    const { banner, lines, strippedCount } = stripCfrBanner(body);
    return {
      kind: 'source',
      filePath,
      fileLabel: basenameOf(filePath),
      className,
      simpleName,
      packageName,
      startLine: baseStartLine + strippedCount,
      sourceLines: lines,
      cfrBanner: banner,
      notes,
    };
  }

  if ((m = CLASS_SOURCE_RE.exec(first))) {
    const filePath = m[1].trim();
    const fileLabel = basenameOf(filePath);
    const simpleName = fileLabel.replace(/\.class$/i, '');
    const { banner, lines, strippedCount } = stripCfrBanner(body);
    return {
      kind: 'source',
      filePath,
      fileLabel,
      simpleName,
      startLine: baseStartLine + strippedCount,
      sourceLines: lines,
      cfrBanner: banner,
      notes,
    };
  }

  if ((m = JAR_BYTECODE_RE.exec(first))) {
    const filePath = m[1].trim();
    const className = m[2].trim();
    const { simpleName, packageName } = splitClassName(className);
    const { items, blockCount } = parseJavapBody(body);
    return {
      kind: 'bytecode',
      filePath,
      fileLabel: basenameOf(filePath),
      className,
      simpleName,
      packageName,
      startLine: baseStartLine,
      bytecodeItems: items,
      bytecodeBlockCount: blockCount,
      notes,
    };
  }

  if ((m = CLASS_BYTECODE_RE.exec(first))) {
    const filePath = m[1].trim();
    const fileLabel = basenameOf(filePath);
    const simpleName = fileLabel.replace(/\.class$/i, '');
    const { items, blockCount } = parseJavapBody(body);
    return {
      kind: 'bytecode',
      filePath,
      fileLabel,
      simpleName,
      startLine: baseStartLine,
      bytecodeItems: items,
      bytecodeBlockCount: blockCount,
      notes,
    };
  }

  if ((m = JAR_LIST_RE.exec(first))) {
    const filePath = m[1].trim();
    const summaryRaw = m[2]?.trim() || '';
    const countMatch = /匹配\s*\d+\s*项/.exec(summaryRaw);
    return {
      kind: 'jar_list',
      filePath,
      fileLabel: basenameOf(filePath),
      startLine: baseStartLine,
      jarEntries: parseJarEntries(body),
      jarSummary: countMatch ? countMatch[0] : summaryRaw || undefined,
      notes,
    };
  }

  return null;
}

const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char',
  'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
  'extends', 'final', 'finally', 'float', 'for', 'goto', 'if', 'implements',
  'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new',
  'package', 'private', 'protected', 'public', 'return', 'short', 'static',
  'strictfp', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws',
  'transient', 'try', 'void', 'volatile', 'while', 'true', 'false', 'null',
  'record', 'sealed', 'permits', 'var',
]);

const JAVA_TOKEN_RE = /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[A-Za-z_][A-Za-z0-9_]*|\b\d+(?:\.\d+)?[lLfFdD]?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;

/** 轻量单行 Java 词法切分，用于源码与反汇编签名高亮（零依赖） */
export function tokenizeJavaLine(line: string): JavaToken[] {
  if (!line) return [];
  const trimmed = line.trimStart();
  // 块注释续行（如 ` * ...`）整行按注释着色
  if (trimmed.startsWith('*') && (trimmed === '*' || trimmed.startsWith('* ') || trimmed.startsWith('*/'))) {
    return [{ type: 'cmt', text: line }];
  }

  const tokens: JavaToken[] = [];
  let last = 0;
  JAVA_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JAVA_TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push({ type: 'plain', text: line.slice(last, m.index) });
    }
    const tok = m[0];
    let type: JavaToken['type'] = 'plain';
    if (tok.startsWith('//') || tok.startsWith('/*')) type = 'cmt';
    else if (tok.startsWith('"') || tok.startsWith("'")) type = 'str';
    else if (tok.startsWith('@')) type = 'ann';
    else if (/^\d/.test(tok)) type = 'num';
    else if (JAVA_KEYWORDS.has(tok)) type = 'kw';
    else if (/^[A-Z][A-Za-z0-9_$]*$/.test(tok)) type = 'type';
    tokens.push({ type, text: tok });
    last = m.index + tok.length;
  }
  if (last < line.length) {
    tokens.push({ type: 'plain', text: line.slice(last) });
  }
  return tokens;
}

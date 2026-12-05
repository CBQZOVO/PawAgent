/** 轻量单行 Python 词法切分，用于 run_python 工具卡片代码着色（零依赖） */

export interface PythonToken {
  type: 'kw' | 'builtin' | 'dec' | 'str' | 'cmt' | 'num' | 'plain';
  text: string;
}

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await',
  'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except',
  'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is',
  'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try',
  'while', 'with', 'yield', 'match', 'case',
]);

const PY_BUILTINS = new Set([
  'print', 'len', 'range', 'dict', 'list', 'set', 'tuple', 'str', 'int',
  'float', 'bool', 'bytes', 'enumerate', 'zip', 'map', 'filter', 'sorted',
  'sum', 'min', 'max', 'abs', 'any', 'all', 'open', 'type', 'isinstance',
  'hasattr', 'getattr', 'setattr', 'Exception', 'ValueError', 'KeyError',
]);

const PY_TOKEN_RE = /(#.*$|"""[\s\S]*?"""|'''[\s\S]*?'''|[rRbBfFuU]{0,2}"(?:\\.|[^"\\])*"|[rRbBfFuU]{0,2}'(?:\\.|[^'\\])*'|@[A-Za-z_][A-Za-z0-9_.]*|\b0[xXoObB][0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

/** 裁掉模型常带的首尾纯空行（保留首行缩进），让执行行号与前端展示行号一致 */
export function normalizePythonCode(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
}

export function tokenizePythonLine(line: string): PythonToken[] {
  if (!line) return [];
  const tokens: PythonToken[] = [];
  let last = 0;
  PY_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = PY_TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push({ type: 'plain', text: line.slice(last, m.index) });
    }
    const tok = m[0];
    let type: PythonToken['type'] = 'plain';
    if (tok.startsWith('#')) type = 'cmt';
    else if (tok.startsWith('@')) type = 'dec';
    else if (/^[rRbBfFuU]{0,2}["']/.test(tok)) type = 'str';
    else if (/^\d/.test(tok)) type = 'num';
    else if (PY_KEYWORDS.has(tok)) type = 'kw';
    else if (PY_BUILTINS.has(tok)) type = 'builtin';

    tokens.push({ type, text: tok });
    last = m.index + tok.length;
  }

  if (last < line.length) {
    tokens.push({ type: 'plain', text: line.slice(last) });
  }
  return tokens;
}

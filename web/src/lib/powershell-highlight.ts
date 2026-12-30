/** 轻量单行 PowerShell 词法切分，用于 run_powershell 工具卡片代码着色（零依赖） */

export interface PowerShellToken {
  type: 'kw' | 'builtin' | 'dec' | 'str' | 'cmt' | 'num' | 'plain';
  text: string;
}

const PS_KEYWORDS = new Set([
  'begin', 'break', 'catch', 'class', 'continue', 'data', 'do', 'dynamicparam',
  'else', 'elseif', 'end', 'enum', 'exit', 'filter', 'finally', 'for', 'foreach',
  'from', 'function', 'if', 'in', 'param', 'process', 'return', 'switch', 'throw',
  'trap', 'try', 'until', 'using', 'while', 'workflow',
]);

// 匹配常见 PowerShell cmdlet（Verb-Noun）与 $var 变量
const PS_CMDLET_RE = /^(?:Get|Set|New|Remove|Add|Clear|Copy|Move|Rename|Test|Invoke|Start|Stop|Restart|Write|Read|Out|Select|Where|ForEach|Sort|Group|Measure|Format|ConvertTo|ConvertFrom|Export|Import|Expand|Compress|Join|Split|Resolve|Find|Install|Update|Uninstall)-[A-Za-z]+$/i;
const PS_TOKEN_RE = /(#.*$|"(?:`.|[^"`])*"|'(?:''|[^'])*'|\$(?:env:|script:|global:|local:)?[A-Za-z_][A-Za-z0-9_]*|\$\?|-[A-Za-z][A-Za-z0-9-]*|\b0[xX][0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z][A-Za-z0-9-]*\b)/g;

/** 裁掉模型常带的首尾纯空行，让行号与执行脚本对齐 */
export function normalizePowerShellScript(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
}

export function tokenizePowerShellLine(line: string): PowerShellToken[] {
  if (!line) return [];
  const tokens: PowerShellToken[] = [];
  let last = 0;
  PS_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = PS_TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push({ type: 'plain', text: line.slice(last, m.index) });
    }
    const tok = m[0];
    let type: PowerShellToken['type'] = 'plain';
    if (tok.startsWith('#')) type = 'cmt';
    else if (tok.startsWith('"') || tok.startsWith("'")) type = 'str';
    else if (tok.startsWith('$')) type = 'dec';
    else if (tok.startsWith('-') && /^-[A-Za-z]/.test(tok)) type = 'builtin';
    else if (/^\d/.test(tok)) type = 'num';
    else if (PS_KEYWORDS.has(tok.toLowerCase())) type = 'kw';
    else if (PS_CMDLET_RE.test(tok)) type = 'builtin';

    tokens.push({ type, text: tok });
    last = m.index + tok.length;
  }

  if (last < line.length) {
    tokens.push({ type: 'plain', text: line.slice(last) });
  }
  return tokens;
}

/**
 * read_file 卡片的轻量语法着色（零依赖）。
 * Java / Python 复用已有 tokenizer；其余常见语言走下面的通用 C 系 tokenizer。
 * 只做视觉分层（关键字/字符串/注释/数字/注解/类型），不追求词法精确。
 * 着色 class 直接复用 JavaDecompileCard 的 jtok-* 调色板，避免重复定义 CSS。
 */
import { tokenizeJavaLine, type JavaToken } from './java-decompile';
import { tokenizePythonLine } from './python-highlight';

export type CodeToken = JavaToken;

const EXT_LANG: Record<string, string> = {
  java: 'java', py: 'python', pyw: 'python',
  js: 'ts', jsx: 'ts', ts: 'ts', tsx: 'ts', mjs: 'ts', cjs: 'ts',
  go: 'go', rs: 'rust',
  c: 'cpp', h: 'cpp', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  cs: 'cs', kt: 'kt', kts: 'kt', swift: 'swift', php: 'php',
  sql: 'sql', sh: 'sh', bash: 'sh', zsh: 'sh', rb: 'rb',
};

/** 扩展名 → 语言标识；不在支持列表时返回 undefined（卡片按纯文本渲染） */
export function codeLangOf(path: string): string | undefined {
  return EXT_LANG[path.split('.').pop()?.toLowerCase() || ''];
}

// ---- 各语言关键字。够用即可：只收关键字和字面量，类型名靠"大写开头"规则兜底 ----
const KEYWORDS: Record<string, Set<string>> = {
  ts: new Set(('abstract any as async await boolean break case catch class const constructor continue ' +
    'debugger declare default delete do else enum export extends false finally for from function get if ' +
    'implements import in infer instanceof interface is keyof let module namespace never new null number ' +
    'of object package private protected public readonly return set static string super switch symbol this ' +
    'throw true try type typeof undefined unique unknown var void while yield').split(' ')),
  go: new Set(('break case chan const continue default defer else fallthrough for func go goto if import ' +
    'interface map package range return select struct switch type var nil true false string bool byte rune ' +
    'error any int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr float32 float64 ' +
    'complex64 complex128').split(' ')),
  rust: new Set(('as async await break const continue crate dyn else enum extern false fn for if impl in ' +
    'let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use ' +
    'where while i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String').split(' ')),
  cpp: new Set(('alignas alignof asm auto bool break case catch char class concept const consteval constexpr ' +
    'constinit const_cast continue co_await co_return co_yield decltype default delete do double dynamic_cast ' +
    'else enum explicit export extern false float for friend goto if inline int long mutable namespace new ' +
    'noexcept nullptr operator private protected public register reinterpret_cast requires return short ' +
    'signed sizeof static static_assert static_cast struct switch template this thread_local throw true try ' +
    'typedef typeid typename union unsigned using virtual void volatile wchar_t while').split(' ')),
  cs: new Set(('abstract as async base bool break byte case catch char checked class const continue decimal ' +
    'default delegate do double else enum event explicit extern false finally fixed float for foreach goto ' +
    'if implicit in int interface internal is lock long namespace new null object operator out override ' +
    'params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string ' +
    'struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void ' +
    'volatile while').split(' ')),
  kt: new Set(('abstract annotation as break by catch class companion const constructor continue data do ' +
    'else enum expect external false final finally for fun if import in infix init inline interface internal ' +
    'is lateinit object open operator out override private protected public reified return sealed super ' +
    'suspend tailrec this throw true try typealias val var vararg when where while').split(' ')),
  swift: new Set(('associatedtype class deinit enum extension fileprivate func import init inout internal ' +
    'let open operator private protocol public rethrows static struct subscript typealias var break case ' +
    'continue default defer do else fallthrough for guard if in repeat return switch where while as Any ' +
    'catch false is nil super self throw throws true try').split(' ')),
  php: new Set(('abstract and array as break callable case catch class clone const continue declare default ' +
    'do echo else elseif empty enum extends final finally fn for foreach function global goto if implements ' +
    'include include_once instanceof insteadof interface isset list match namespace new or print private ' +
    'protected public readonly require require_once return static switch throw trait try unset use var ' +
    'while xor yield true false null').split(' ')),
  sql: new Set(('select from where insert into values update set delete create table alter drop add column ' +
    'constraint primary key foreign references index view trigger join left right inner outer full on group ' +
    'by order having limit offset union all distinct as and or not null is like in between exists case when ' +
    'then else end begin commit rollback transaction grant revoke asc desc').split(' ')),
  sh: new Set(('if then else elif fi for while until do done case esac function select in return exit export ' +
    'local readonly declare typeset unset shift eval exec trap source alias set true false echo cd').split(' ')),
  rb: new Set(('def end class module if elsif else unless case when while until for do begin rescue ensure ' +
    'raise return yield self nil true false require require_relative attr_accessor attr_reader attr_writer ' +
    'puts lambda proc new').split(' ')),
};

// 注释风格不同的语言用不同的注释正则分支；无注释语言（json 等）用永假分支占位
const COMMENT_ALT: Record<string, string> = {
  ts: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/', go: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/',
  rust: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/', cpp: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/',
  cs: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/', kt: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/',
  swift: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/', php: '\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/|#.*$',
  sql: '--.*$', sh: '#.*$', rb: '#.*$',
};

const GENERIC_RE_CACHE = new Map<string, RegExp>();
function genericRe(lang: string): RegExp {
  let re = GENERIC_RE_CACHE.get(lang);
  if (!re) {
    re = new RegExp(
      `(${COMMENT_ALT[lang] ?? '(?!)'}|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`` +
      `|@[A-Za-z_][A-Za-z0-9_.]*|\\b0[xXbBoO][0-9a-fA-F_]+\\b|\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?[a-zA-Z]?\\b` +
      `|\\b[A-Za-z_$][A-Za-z0-9_$]*\\b)`,
      'g',
    );
    GENERIC_RE_CACHE.set(lang, re);
  }
  re.lastIndex = 0;
  return re;
}

/** 通用 C 系单行词法切分：注释/字符串/注解/数字/关键字/大写开头类型 */
function tokenizeGenericLine(line: string, lang: string): CodeToken[] {
  if (!line) return [];
  const keywords = KEYWORDS[lang];
  const trimmed = line.trimStart();
  // 块注释续行（如 ` * ...`）整行按注释着色
  if (COMMENT_ALT[lang]?.includes('\\/\\*') && (trimmed.startsWith('*') || trimmed.startsWith('/*'))) {
    return [{ type: 'cmt', text: line }];
  }

  const tokens: CodeToken[] = [];
  let last = 0;
  const re = genericRe(lang);
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) tokens.push({ type: 'plain', text: line.slice(last, m.index) });
    const tok = m[0];
    let type: CodeToken['type'] = 'plain';
    if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('#') || tok.startsWith('--')) type = 'cmt';
    else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) type = 'str';
    else if (tok.startsWith('@')) type = 'ann';
    else if (/^\d/.test(tok)) type = 'num';
    else if (keywords?.has(tok) || (/^[A-Z_]+$/.test(tok) && keywords?.has(tok.toLowerCase()))) type = 'kw';
    else if (/^[A-Z][A-Za-z0-9_$]*$/.test(tok)) type = 'type';
    tokens.push({ type, text: tok });
    last = m.index + tok.length;
  }
  if (last < line.length) tokens.push({ type: 'plain', text: line.slice(last) });
  return tokens;
}

/** 按语言切分单行代码为着色 token；语言未知时返回 null（调用方按纯文本渲染） */
export function tokenizeCodeLine(line: string, lang: string): CodeToken[] | null {
  if (lang === 'java') return tokenizeJavaLine(line);
  if (lang === 'python') {
    return tokenizePythonLine(line).map((t) => ({
      // python 的 builtin/dec 归到通用调色板的 type/ann
      type: t.type === 'builtin' ? 'type' : t.type === 'dec' ? 'ann' : t.type,
      text: t.text,
    }));
  }
  if (KEYWORDS[lang]) return tokenizeGenericLine(line, lang);
  return null;
}

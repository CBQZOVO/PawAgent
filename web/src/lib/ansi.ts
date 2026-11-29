/** 轻量 ANSI SGR 转义序列解析：把 `\x1b[1;31mERROR\x1b[0m` 切成带样式的片段。
 *  只认颜色/粗体/斜体/下划线这几类，其他控制序列（光标移动等）直接丢弃；
 *  浏览器 <pre> 不认 ANSI，不解析就会显示成 `[1;31m` 这种乱码。零依赖。 */

export interface AnsiSegment {
  text: string;
  cls?: string;
  color?: string;
  bg?: string;
}

interface Style {
  fg?: string;
  bg?: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

// 标准 16 色：用接近终端的调色板，亮色版本稍提亮，保证白底可读。
const FG: Record<number, string> = {
  30: '#2b3440', 31: '#d1242f', 32: '#1a7f37', 33: '#9a6700',
  34: '#0969da', 35: '#8250df', 36: '#1a7f8c', 37: '#57606a',
  90: '#6e7781', 91: '#cf222e', 92: '#1a7f37', 93: '#bf8700',
  94: '#0969da', 95: '#a40e26', 96: '#1a7f8c', 97: '#24292f',
};
const BG: Record<number, string> = {
  40: '#f6f8fa', 41: '#ffebe9', 42: '#dafbe1', 43: '#fff8c5',
  44: '#ddf4ff', 45: '#fbefff', 46: '#d2f5f5', 47: '#eaeef2',
  100: '#d0d7de', 101: '#ffcecb', 102: '#aceebb', 103: '#ffe17f',
  104: '#a6d7ff', 105: '#f7c6f1', 106: '#a6f0f0', 107: '#ffffff',
};

// 256 色：0-15 走 16 色，16-231 是 6×6×6 色立方，232-255 是灰阶。
function color256(n: number, background: boolean): string {
  if (n >= 0 && n <= 15) {
    const map = background ? BG : FG;
    return map[n < 8 ? n + 30 : n - 8 + 90] ?? '#24292f';
  }
  if (n >= 232 && n <= 255) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  if (n >= 16 && n <= 231) {
    const i = n - 16;
    const level = (x: number) => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${level(Math.floor(i / 36))},${level(Math.floor((i % 36) / 6))},${level(i % 6)})`;
  }
  return background ? 'transparent' : 'inherit';
}

const ESC = '\x1b[';

export function hasAnsi(text: string): boolean {
  return text.includes(ESC);
}


/** 解析 SGR 序列，返回路段。无 ANSI 时返回单个原始片段。 */
export function parseAnsi(text: string): AnsiSegment[] {
  if (!hasAnsi(text)) return [{ text }];
  const out: AnsiSegment[] = [];
  let style: Style = { bold: false, dim: false, italic: false, underline: false };
  let last = 0;

  const push = (s: string) => {
    if (!s) return;
    const cls = [style.bold ? 'ansi-bold' : '', style.dim ? 'ansi-dim' : '',
      style.italic ? 'ansi-italic' : '', style.underline ? 'ansi-underline' : '']
      .filter(Boolean).join(' ');
    out.push({ text: s, ...(cls ? { cls } : {}), ...(style.fg ? { color: style.fg } : {}), ...(style.bg ? { bg: style.bg } : {}) });
  };

  // 匹配所有 CSI 序列（\x1b[ ... 最终字节）：SGR(以 m 结尾)解析样式，其余（清行 \x1b[K、光标移动等）直接丢弃
  const csi = /\x1b\[([0-9;?]*)([ -/]*)([@-~])/g;
  let m: RegExpExecArray | null;
  while ((m = csi.exec(text)) !== null) {
    push(text.slice(last, m.index));
    last = csi.lastIndex;
    if (m[3] !== 'm') continue; // 非 SGR 控制序列：丢掉，不输出

    const raw = m[1];
    const codes = /^[\d;]*$/.test(raw) ? raw.split(';').filter(Boolean).map(Number) : [0];
    let j = 0;
    while (j < codes.length) {
      const c = codes[j];
      if (c === 0) {
        style = { bold: false, dim: false, italic: false, underline: false };
      } else if (c === 1) style.bold = true;
      else if (c === 2) style.dim = true;
      else if (c === 3) style.italic = true;
      else if (c === 4) style.underline = true;
      else if (c === 22) { style.bold = false; style.dim = false; }
      else if (c === 23) style.italic = false;
      else if (c === 24) style.underline = false;
      else if (c === 39) style.fg = undefined;
      else if (c === 49) style.bg = undefined;
      else if (FG[c]) style.fg = FG[c];
      else if (BG[c]) style.bg = BG[c];
      else if (c === 38 || c === 48) {
        const background = c === 48;
        const mode = codes[j + 1];
        if (mode === 5 && codes[j + 2] != null) {
          const v = color256(codes[j + 2], background);
          if (background) style.bg = v; else style.fg = v;
          j += 2;
        } else if (mode === 2 && codes[j + 4] != null) {
          const v = `rgb(${codes[j + 2]},${codes[j + 3]},${codes[j + 4]})`;
          if (background) style.bg = v; else style.fg = v;
          j += 4;
        }
      }
      j++;
    }
  }
  push(text.slice(last));
  return out;
}

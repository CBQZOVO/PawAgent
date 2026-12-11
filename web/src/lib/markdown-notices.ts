/**
 * 拆出聊天正文里由内核插入的独立系统提示行（如 `[系统校正：...]`），
 * 让渲染层以独立状态条展示，而不是混成一段普通正文。
 *
 * 为什么不靠 react-markdown 的 `p` 组件兜底：
 * kernel/src/loop.ts 在提示行后面只跟单个 `\n`，非思考模型下一轮直接输出正文时，
 * CommonMark 会把提示行和后面的正文合并进同一个 `<p>`，按段落整体匹配会漏掉。
 * 改为在进 Markdown 解析前按行拆分，同时跳过围栏代码块（``` / ~~~），
 * 避免代码讨论里出现 `[系统校正：...]` 时把代码块拆坏。
 */
export type MarkdownSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'system-correction'; title: string; text: string };

const SYSTEM_CORRECTION_LINE_RE = /^[ \t]*\[系统校正[：:]\s*([^\]]+?)\s*\][ \t]*$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;

export function splitSystemNotices(md: string): MarkdownSegment[] {
  if (!md || !md.includes('[系统校正')) {
    return [{ kind: 'markdown', text: md }];
  }

  const lines = md.split(/\r?\n/);
  const out: MarkdownSegment[] = [];
  let buf: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  const flushMarkdown = () => {
    if (!buf.length) return;
    const text = buf.join('\n');
    buf = [];
    if (text.trim()) out.push({ kind: 'markdown', text });
  };

  for (const line of lines) {
    if (fenceChar) {
      buf.push(line);
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const fenceOpen = line.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      // CommonMark：反引号围栏的 info string 不能含反引号，否则是普通行内代码
      const seq = fenceOpen[1];
      const rest = line.slice(fenceOpen[0].length);
      if (seq[0] !== '`' || !rest.includes('`')) {
        fenceChar = seq[0];
        fenceLen = seq.length;
        buf.push(line);
        continue;
      }
    }

    const match = line.match(SYSTEM_CORRECTION_LINE_RE);
    if (match) {
      flushMarkdown();
      out.push({ kind: 'system-correction', title: '系统校正', text: match[1].trim() });
      continue;
    }

    buf.push(line);
  }

  flushMarkdown();
  return out.length ? out : [{ kind: 'markdown', text: md }];
}

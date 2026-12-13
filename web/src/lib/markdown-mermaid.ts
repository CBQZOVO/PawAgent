/**
 * Mermaid 代码块的纯识别逻辑：不 import mermaid / React，方便在 node 里跑管道测试。
 * react-markdown 会把 ```mermaid 渲染成 <pre><code class="language-mermaid">...</code></pre>，
 * 我们在 pre 这一层拦截，避免 <pre> 里塞 <div> 的非法嵌套。
 */

export const MERMAID_CLASS = 'language-mermaid';

/** 工具输出/问题文本是不是含完整 mermaid 代码块：只有它才交给 Markdown 渲染，其余保持原样纯文本 */
export function containsMermaidBlock(text: string | undefined): boolean {
  return typeof text === 'string' && /```mermaid[^\n]*\n[\s\S]*?```/i.test(text);
}

/** className 可能是字符串或字符串数组（rehype 传进来两种都有）；不区分大小写，与 containsMermaidBlock 一致 */
export function isMermaidLanguage(className: unknown): boolean {
  if (typeof className === 'string') {
    return className.split(/\s+/).some((c) => c.toLowerCase() === MERMAID_CLASS);
  }
  if (Array.isArray(className)) {
    return className.some((c) => typeof c === 'string' && c.toLowerCase() === MERMAID_CLASS);
  }
  return false;
}

/**
 * SVG 安全兜底校验（mermaid strict 模式之上的二次检查）：
 * - 必须以 <svg 开头；
 * - 禁止 <script>、javascript: 协议；
 * - 禁止标签内 on* 事件属性（注意必须带空白/引号前导边界，避免误杀节点文字里的 config=、content=、response=）。
 */
export function isSafeMermaidSvg(svg: string): boolean {
  const out = svg.trimStart();
  if (!out.startsWith('<svg')) return false;
  if (/<script\b/i.test(out)) return false;
  if (/(?:^|[\s"'/])on[a-z]+\s*=/i.test(out)) return false;
  if (/\bjavascript\s*:/i.test(out)) return false;
  return true;
}

const DIAGRAM_LABELS: ReadonlyArray<[RegExp, string]> = [
  [/^(?:flowchart|graph)\b/i, '流程图'],
  [/^sequenceDiagram\b/i, '时序图'],
  [/^classDiagram\b/i, '类图'],
  [/^stateDiagram(?:-v2)?\b/i, '状态图'],
  [/^erDiagram\b/i, 'ER 图'],
  [/^gantt\b/i, '甘特图'],
  [/^pie\b/i, '饼图'],
  [/^mindmap\b/i, '思维导图'],
  [/^gitGraph\b/i, 'Git 图'],
  [/^timeline\b/i, '时间轴'],
  [/^journey\b/i, '旅程图'],
  [/^xychart-beta\b/i, '图表'],
];

/** 从源码首条有效指令推断中文图类型标签，供卡片顶栏展示 */
export function detectMermaidLabel(code: string): string {
  for (const raw of code.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) continue;
    for (const [re, label] of DIAGRAM_LABELS) {
      if (re.test(line)) return label;
    }
    break;
  }
  return 'Mermaid';
}

/** 从 React 子节点里递归取纯文本；只认 props.children，不碰其它属性 */
export function textFromChildren(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textFromChildren).join('');
  if (node && typeof node === 'object') {
    const props = (node as { props?: { children?: unknown } }).props;
    if (props && 'children' in props) return textFromChildren(props.children);
  }
  return '';
}

/** 提取普通代码块待复制的纯文本：保留内部换行与缩进，仅去掉 remark 默认附带的单个末尾换行 */
export function extractCodeBlockText(node: unknown): string {
  return textFromChildren(node).replace(/\n$/, '');
}

/**
 * 从 Mermaid SVG 字符串解析导出像素尺寸：
 * 优先取 viewBox 的宽高（Mermaid 常把 width 设为 100% 导致直接读属性拿不到真实尺寸），
 * 再回退到数值型 width/height 属性，最后兜底 800×600。
 */
export function parseSvgExportSize(svg: string): { width: number; height: number } {
  const vb = svg.match(/\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  if (vb) {
    const w = Number(vb[1]);
    const h = Number(vb[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: Math.ceil(w), height: Math.ceil(h) };
    }
  }
  const openTag = svg.match(/<svg\b[^>]*>/i)?.[0] ?? '';
  const wAttr = openTag.match(/\bwidth\s*=\s*["']([\d.]+)(?:px)?["']/i);
  const hAttr = openTag.match(/\bheight\s*=\s*["']([\d.]+)(?:px)?["']/i);
  const w = wAttr ? Number(wAttr[1]) : NaN;
  const h = hAttr ? Number(hAttr[1]) : NaN;
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: Math.ceil(w), height: Math.ceil(h) };
  }
  return { width: 800, height: 600 };
}

/** 生成 Mermaid 导出 PNG 文件名（过滤路径敏感字符） */
export function buildMermaidExportFilename(label: string, now: Date = new Date()): string {
  const safeLabel = (label || 'mermaid').replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '') || 'mermaid';
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `mermaid-${safeLabel}-${stamp}.png`;
}

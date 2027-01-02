import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  messageText,
  toolStepSummary,
  type Attachment,
  type ToolCallBlock,
  type ViewMessage,
} from '@paw/shared';
import Markdown from '../components/Markdown';
import { chipLabel, inlineMediaSrc, stripAttachmentPlaceholdersForDisplay } from './attachments';
import { fmtDuration, formatMessageTimeFull } from './tool-execution';

export interface SessionPdfOptions {
  /** 图片附件是否以原图嵌入 PDF（默认 true，适合题图/截图笔记打印） */
  includeImages?: boolean;
  /** 是否包含工具调用摘要（默认 false，仅输出精简摘要不含冗长终端原文） */
  includeTools?: boolean;
  /** 是否包含深度思考过程（默认 false） */
  includeThinking?: boolean;
  /** 资源基址，用于解析 /api/attachments/... 与 KaTeX 字体 */
  baseUrl?: string;
  /** 可选附加样式表（浏览器端收集的 KaTeX 等样式） */
  extraCss?: string;
}

export interface PdfSessionSlice {
  id: string;
  title: string;
  workspace?: string;
  updatedAt?: number;
  messages: ViewMessage[];
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wsBasename(ws?: string): string {
  if (!ws) return '';
  return ws.split(/[\\/]/).filter(Boolean).slice(-1)[0] || ws;
}

function collectKatexStyles(): string {
  if (typeof document === 'undefined') return '';
  return Array.from(document.styleSheets).map((sheet) => {
    try {
      const rules = Array.from(sheet.cssRules).map((r) => r.cssText);
      const text = rules.join('\n');
      return text.includes('.katex') ? text : '';
    } catch {
      return '';
    }
  }).filter(Boolean).join('\n');
}

/**
 * 把 KaTeX 的 @font-face 字体换成 data: URI 内联进导出样式表。
 *
 * 为什么必须内联：导出的 PDF 是一份独立文档——桌面端把它写到临时文件用 file:// 加载，
 * 浏览器取字体属于跨源请求（Origin: null），会被本机服务的 Origin 校验挡成 403。
 * 字体一丢，KaTeX 的每个 span 就退化成 Times/AppleSymbols 的逐字矢量（Type3）渲染，
 * 公式会变得又扁又歪（实测导出 PDF 里一个 KaTeX 字体都没嵌上，只剩 TimesNewRoman + AppleSymbols）。
 * 内联后导出物自包含，不依赖服务是否在线，也不受来源校验影响。
 *
 * 只内联 woff2（现代浏览器都支持，是 src 列表里的第一项）：KaTeX 的 woff2 合计约 290KB，
 * 转 base64 后约 390KB，导出体积可接受；woff/ttf 备用格式留着不取（浏览器不会再去请求）。
 */
export async function inlineKatexFonts(css: string): Promise<string> {
  if (!css || !css.includes('KaTeX') || typeof fetch !== 'function') return css;
  const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
  const cache = new Map<string, string>();
  // 字体 URL 是相对应用源的路径（/assets/xxx.woff2），要按当前页面地址解析
  const base = typeof location !== 'undefined' ? location.href : undefined;
  let out = css;
  for (const face of faces) {
    if (!face.includes('KaTeX')) continue;
    const m = face.match(/url\((["']?)([^)"']+\.woff2)\1\)/);
    if (!m) continue;
    const url = m[2];
    let dataUri = cache.get(url);
    if (dataUri === undefined) {
      dataUri = '';
      try {
        const res = await fetch(base ? new URL(url, base).href : url);
        if (res.ok) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          let binary = '';
          for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          }
          dataUri = `data:font/woff2;base64,${btoa(binary)}`;
        }
      } catch {
        // 取不到就保留原 URL：浏览器会回退到系统字体，导出仍可用（只是不够好看）
      }
      cache.set(url, dataUri);
    }
    if (!dataUri) continue;
    // 整个 src 换成内联的 woff2，避免浏览器再去请求会被 403 的 woff/ttf 备用格式
    const inlined = face.replace(/src:[^;}]+/, `src:url(${dataUri}) format("woff2")`);
    out = out.split(face).join(inlined);
  }
  return out;
}

/** 导出 PDF 用的附加样式表：KaTeX 样式 + 内联公式字体（保证公式在导出的独立文档里正常显示） */
export async function collectPdfExtraCss(): Promise<string> {
  return inlineKatexFonts(collectKatexStyles());
}

function renderMarkdownHtml(md: string, workspace?: string): string {
  if (!md.trim()) return '';
  return renderToStaticMarkup(createElement(Markdown, { workspace, children: md }));
}

function renderAttachmentHtml(att: Attachment, includeImages: boolean): string {
  if (att.kind === 'image' && includeImages && att.content) {
    const src = inlineMediaSrc(att.content, att.mime || 'image/png');
    return `<figure class="pdf-img-card"><img src="${escapeHtml(src)}" alt="${escapeHtml(att.name)}" />`
      + `<figcaption>${escapeHtml(chipLabel(att.name))}</figcaption></figure>`;
  }
  return `<span class="pdf-att-chip">${escapeHtml(chipLabel(att.name))}</span>`;
}

function renderUserMessageHtml(m: ViewMessage, includeImages: boolean): string {
  const raw = messageText(m);
  const atts = m.attachments ?? [];
  const text = stripAttachmentPlaceholdersForDisplay(raw, atts).trim();
  const time = formatMessageTimeFull(m.ts);
  const imageAtts = includeImages ? atts.filter((a) => a.kind === 'image' && a.content) : [];
  const otherAtts = atts.filter((a) => !(includeImages && a.kind === 'image' && a.content));

  const parts: string[] = [];
  if (text) {
    parts.push(`<div class="pdf-user-text">${escapeHtml(text)}</div>`);
  }
  if (imageAtts.length > 0) {
    parts.push(`<div class="pdf-img-grid">${imageAtts.map((a) => renderAttachmentHtml(a, true)).join('')}</div>`);
  }
  if (otherAtts.length > 0) {
    parts.push(`<div class="pdf-att-list">${otherAtts.map((a) => renderAttachmentHtml(a, false)).join('')}</div>`);
  }
  return `<section class="pdf-msg pdf-msg-user">`
    + `<div class="pdf-msg-head"><span class="pdf-role pdf-role-user">提问</span>`
    + (time ? `<span class="pdf-time">${escapeHtml(time)}</span>` : '')
    + `</div>`
    + `<div class="pdf-user-box">${parts.join('') || '<div class="pdf-muted">（空消息）</div>'}</div>`
    + `</section>`;
}

function renderToolSummaryHtml(tools: ToolCallBlock[]): string {
  if (!tools.length) return '';
  const rows = tools.map((t) => {
    const mark = t.ok === false ? '✗' : '✓';
    const cls = t.ok === false ? 'is-fail' : 'is-ok';
    const summary = toolStepSummary(t.name, t.args, t.summary);
    return `<li class="pdf-tool-row ${cls}">`
      + `<span class="pdf-tool-mark">${mark}</span>`
      + `<span class="pdf-tool-summary">${escapeHtml(summary)}</span>`
      + `<span class="pdf-tool-name">${escapeHtml(t.name)}</span>`
      + `</li>`;
  }).join('');
  return `<div class="pdf-tools"><div class="pdf-sub-label">工具调用（${tools.length}）</div><ul class="pdf-tool-list">${rows}</ul></div>`;
}

function renderAssistantMessageHtml(
  m: ViewMessage,
  opts: Required<Pick<SessionPdfOptions, 'includeTools' | 'includeThinking'>> & { workspace?: string },
): string {
  const parts: string[] = [];
  const reasonings: string[] = [];
  const tools: ToolCallBlock[] = [];
  const texts: string[] = [];

  for (const blk of m.content) {
    if (blk.type === 'reasoning' && blk.text.trim()) {
      reasonings.push(blk.text.trim());
    } else if (blk.type === 'tool-call' && blk.name !== 'user_steer') {
      tools.push(blk);
    } else if (blk.type === 'text' && blk.text.trim()) {
      texts.push(blk.text);
    }
  }

  if (opts.includeThinking && reasonings.length > 0) {
    parts.push(
      `<div class="pdf-thinking"><div class="pdf-sub-label">深度思考</div>`
      + `<div class="pdf-thinking-body">${escapeHtml(reasonings.join('\n\n'))}</div></div>`,
    );
  }
  if (opts.includeTools && tools.length > 0) {
    parts.push(renderToolSummaryHtml(tools));
  }
  if (texts.length > 0) {
    parts.push(`<div class="pdf-answer">${renderMarkdownHtml(texts.join('\n\n'), opts.workspace)}</div>`);
  } else if (m.error) {
    parts.push(`<div class="pdf-error">${escapeHtml(m.error)}</div>`);
  }

  const at = m.durationMs != null ? m.ts + m.durationMs : m.ts;
  const time = formatMessageTimeFull(at);
  const metaBits = [
    m.model || '',
    m.durationMs != null ? `耗时 ${fmtDuration(m.durationMs)}` : '',
    time,
  ].filter(Boolean);

  return `<section class="pdf-msg pdf-msg-assistant">`
    + `<div class="pdf-msg-head"><span class="pdf-role pdf-role-ai">回复</span>`
    + (metaBits.length ? `<span class="pdf-time">${escapeHtml(metaBits.join(' · '))}</span>` : '')
    + `</div>`
    + (parts.join('') || '<div class="pdf-muted">（无正文内容）</div>')
    + `</section>`;
}

const PDF_STYLES = `
  /* 左右对称预留 19mm 装订区，兼顾单面与双面（奇偶页）打印 */
  @page { size: A4; margin: 11.5mm 19mm 13mm; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; background: #fff; color: #171717;
    font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Helvetica Neue', 'Microsoft YaHei', sans-serif;
    font-size: 9.5pt; line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .pdf-doc { width: 100%; }
  .pdf-toc { padding-bottom: 8px; }
  .pdf-doc-title { margin: 0 0 4px; font-size: 15pt; font-weight: 700; color: #111827; letter-spacing: -0.02em; }
  .pdf-doc-sub { margin: 0 0 10px; font-size: 8.5pt; color: #71717a; }
  .pdf-toc-list { margin: 0; padding: 0; list-style: none; border-top: 1px solid #e4e4e7; }
  .pdf-toc-item {
    display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
    padding: 5px 2px; border-bottom: 1px solid #f4f4f5; font-size: 9.2pt;
  }
  .pdf-toc-title { font-weight: 600; color: #171717; }
  .pdf-toc-meta { font-size: 8.2pt; color: #71717a; white-space: nowrap; }
  .pdf-session + .pdf-session,
  .pdf-toc + .pdf-session { page-break-before: always; break-before: page; }
  .pdf-session-head {
    padding-bottom: 6px; margin-bottom: 10px;
    border-bottom: 1px solid #e4e4e7;
  }
  .pdf-session-title { margin: 0 0 2px; font-size: 13pt; font-weight: 700; color: #111827; letter-spacing: -0.015em; }
  .pdf-session-meta { font-size: 8.2pt; color: #71717a; }
  .pdf-msg { margin-bottom: 11px; }
  .pdf-msg-head {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    margin-bottom: 3px;
  }
  .pdf-role {
    display: inline-block; padding: 0 6px; border-radius: 999px;
    font-size: 7.8pt; font-weight: 600; line-height: 1.55;
  }
  .pdf-role-user { background: #f4f4f5; color: #3f3f46; }
  .pdf-role-ai { background: #18181b; color: #fff; }
  .pdf-time { font-size: 8pt; color: #8c8c96; font-variant-numeric: tabular-nums; }
  .pdf-user-box {
    background: #f7f7f8; border: 1px solid #e8e8eb; border-radius: 7px;
    padding: 6px 10px;
  }
  .pdf-user-text { white-space: pre-wrap; word-break: break-word; color: #171717; }
  .pdf-img-grid { display: flex; flex-direction: column; gap: 6px; margin-top: 5px; }
  .pdf-user-box > .pdf-img-grid:first-child { margin-top: 0; }
  .pdf-img-card {
    margin: 0; padding: 4px; border: 1px solid #e4e4e7; border-radius: 6px;
    background: #fff; break-inside: avoid;
  }
  .pdf-img-card img {
    display: block; max-width: 100%; max-height: 360px; width: auto; height: auto;
    margin: 0 auto; border-radius: 3px;
  }
  .pdf-img-card figcaption { margin-top: 2px; text-align: center; font-size: 7.8pt; color: #71717a; }
  .pdf-att-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
  .pdf-att-chip {
    display: inline-block; padding: 1px 6px; border-radius: 5px;
    background: #fff; border: 1px solid #e4e4e7; font-size: 8.2pt; color: #3f3f46;
  }
  .pdf-sub-label { font-size: 8pt; font-weight: 600; color: #71717a; margin-bottom: 2px; }
  .pdf-thinking {
    margin-bottom: 6px; padding: 5px 9px; border-left: 2px solid #d4d4d8;
    background: #fafafa; border-radius: 0 6px 6px 0;
  }
  .pdf-thinking-body { white-space: pre-wrap; word-break: break-word; font-size: 8.6pt; line-height: 1.45; color: #52525b; }
  .pdf-tools {
    margin-bottom: 6px; padding: 5px 8px; border: 1px solid #e8e8eb;
    border-radius: 6px; background: #fafafa;
  }
  .pdf-tool-list { margin: 0; padding: 0; list-style: none; }
  .pdf-tool-row {
    display: flex; align-items: baseline; gap: 5px; padding: 1.5px 0;
    font-size: 8.4pt; color: #3f3f46; border-bottom: 1px dashed #ececef;
  }
  .pdf-tool-row:last-child { border-bottom: 0; }
  .pdf-tool-mark { flex: 0 0 auto; font-weight: 700; }
  .pdf-tool-row.is-ok .pdf-tool-mark { color: #16a34a; }
  .pdf-tool-row.is-fail .pdf-tool-mark { color: #dc2626; }
  .pdf-tool-summary { flex: 1; min-width: 0; word-break: break-word; }
  .pdf-tool-name { flex: 0 0 auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 7.8pt; color: #71717a; }
  .pdf-answer { color: #171717; }
  .pdf-answer > :first-child { margin-top: 0; }
  .pdf-answer > :last-child { margin-bottom: 0; }
  .pdf-answer h1, .pdf-answer h2, .pdf-answer h3, .pdf-answer h4 {
    margin: 9px 0 3px; color: #111827; line-height: 1.35; break-after: avoid; page-break-after: avoid;
  }
  .pdf-answer h1 { font-size: 12pt; }
  .pdf-answer h2 { font-size: 10.8pt; }
  .pdf-answer h3 { font-size: 10pt; }
  .pdf-answer h4 { font-size: 9.5pt; }
  .pdf-answer p { margin: 3.5px 0; }
  .pdf-answer ul, .pdf-answer ol { margin: 4px 0 6px; padding-left: 1.4em; }
  .pdf-answer ul { list-style-type: disc; }
  .pdf-answer ul ul { list-style-type: circle; margin: 2px 0; }
  .pdf-answer ul ul ul { list-style-type: square; }
  .pdf-answer ol { list-style-type: decimal; }
  .pdf-answer ol ol { margin: 2px 0; }
  .pdf-answer li { margin: 2.5px 0; padding-left: 2px; line-height: 1.55; }
  .pdf-answer li > p { margin: 2px 0; }
  .pdf-answer ul > li::marker { color: #9ca3af; font-size: 0.85em; }
  .pdf-answer ol > li::marker { color: #52525b; font-weight: 600; font-size: 0.92em; font-variant-numeric: tabular-nums; }
  .pdf-answer li strong { color: #111827; font-weight: 600; }
  .pdf-answer blockquote {
    margin: 4px 0; padding: 2px 9px; border-left: 2.5px solid #d4d4d8;
    color: #52525b; background: #fafafa; font-size: 9pt; line-height: 1.45;
  }
  .pdf-answer blockquote > :first-child { margin-top: 0; }
  .pdf-answer blockquote > :last-child { margin-bottom: 0; }
  .pdf-answer blockquote p { margin: 2px 0; }
  .pdf-answer code {
    font-family: ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 8.6pt; background: #f4f4f5; padding: 0.5px 3.5px; border-radius: 3px;
    color: #18181b;
  }
  .pdf-answer pre {
    margin: 5px 0; padding: 6px 9px; border: 1px solid #e4e4e7; border-radius: 6px;
    background: #f8f8fa; overflow-x: visible; white-space: pre-wrap; word-break: break-word;
  }
  .pdf-answer pre code { background: none; padding: 0; font-size: 8.3pt; line-height: 1.42; }
  .pdf-answer table {
    width: 100%; border-collapse: collapse; margin: 5px 0; font-size: 8.8pt;
  }
  .pdf-answer tr { break-inside: avoid; }
  .pdf-answer th, .pdf-answer td { border: 1px solid #e4e4e7; padding: 3px 6px; text-align: left; }
  .pdf-answer th { background: #f4f4f5; font-weight: 600; }
  .pdf-answer a { color: #2563eb; text-decoration: none; }
  .pdf-answer hr { border: 0; border-top: 1px solid #e4e4e7; margin: 7px 0; }
  /* 公式：按正文排版比例收一档（KaTeX 默认 1.21em 在 9.5pt 正文里偏大），
     行间公式不撑破页宽——超宽时按块级缩放而不是横向裁掉 */
  .pdf-answer .katex { font-size: 1.08em; }
  .pdf-answer .katex-display {
    margin: 6px 0; padding: 2px 0; text-align: center;
    max-width: 100%; overflow-x: auto; overflow-y: hidden;
  }
  .pdf-answer .katex-display > .katex { display: inline-block; }
  .pdf-error { padding: 6px 8px; border-radius: 6px; background: #fef2f2; color: #b91c1c; font-size: 8.8pt; }
  .pdf-muted { color: #a1a1aa; font-size: 8.8pt; }
`;

/** 将 1 个或多个会话（或其选中的消息子集）生成可独立打印的 PDF HTML */
export function buildSessionsPdfHtml(
  slices: readonly PdfSessionSlice[],
  opts: SessionPdfOptions = {},
): string {
  const includeImages = opts.includeImages !== false;
  const includeTools = opts.includeTools === true;
  const includeThinking = opts.includeThinking === true;
  const baseUrl = opts.baseUrl ?? (typeof location !== 'undefined' ? location.origin : '');
  const extraCss = opts.extraCss ?? collectKatexStyles();
  const exportedAt = formatMessageTimeFull(Date.now());

  const tocHtml = slices.length > 1
    ? `<section class="pdf-toc">`
      + `<h1 class="pdf-doc-title">Paw 会话导出合集（${slices.length} 个会话）</h1>`
      + `<p class="pdf-doc-sub">导出时间：${escapeHtml(exportedAt)}</p>`
      + `<ol class="pdf-toc-list">`
      + slices.map((s, idx) => {
        const ws = wsBasename(s.workspace);
        const meta = [ws, `${s.messages.length} 条消息`, s.updatedAt ? formatMessageTimeFull(s.updatedAt) : ''].filter(Boolean).join(' · ');
        return `<li class="pdf-toc-item"><span class="pdf-toc-title">${idx + 1}. ${escapeHtml(s.title || '新对话')}</span>`
          + `<span class="pdf-toc-meta">${escapeHtml(meta)}</span></li>`;
      }).join('')
      + `</ol></section>`
    : '';

  const sessionsHtml = slices.map((slice) => {
    const ws = wsBasename(slice.workspace);
    const meta = [
      ws ? `工作区：${ws}` : '',
      `${slice.messages.length} 条消息`,
      `导出于 ${exportedAt}`,
    ].filter(Boolean).join(' · ');
    const body = slice.messages.map((m) => (
      m.role === 'user'
        ? renderUserMessageHtml(m, includeImages)
        : renderAssistantMessageHtml(m, { includeTools, includeThinking, workspace: slice.workspace })
    )).join('');
    return `<article class="pdf-session">`
      + `<header class="pdf-session-head">`
      + `<h1 class="pdf-session-title">${escapeHtml(slice.title || '新对话')}</h1>`
      + `<div class="pdf-session-meta">${escapeHtml(meta)}</div>`
      + `</header>`
      + `<div class="pdf-session-body">${body || '<div class="pdf-muted">（暂无消息）</div>'}</div>`
      + `</article>`;
  }).join('');

  const baseTag = baseUrl ? `<base href="${escapeHtml(baseUrl.replace(/\/$/, ''))}/">` : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${baseTag}`
    + `<title>${escapeHtml(slices.length === 1 ? (slices[0].title || 'Paw 会话') : `Paw 会话合集 (${slices.length})`)}</title>`
    + `<style>${extraCss}\n${PDF_STYLES}</style></head>`
    + `<body><main class="pdf-doc">${tocHtml}${sessionsHtml}</main></body></html>`;
}

type PawPdfDesktopBridge = {
  isDesktop?: boolean;
  exportPdf?: (p: {
    name: string;
    html: string;
    title?: string;
    printBackground?: boolean;
    displayHeaderFooter?: boolean;
  }) => Promise<string | null>;
  exportPdfBatch?: (p: {
    items: Array<{ name: string; html: string }>;
    title?: string;
    printBackground?: boolean;
    displayHeaderFooter?: boolean;
  }) => Promise<{ dir: string; files: string[] } | null>;
};

function getPdfBridge(): PawPdfDesktopBridge | undefined {
  return (window as unknown as { pawDesktop?: PawPdfDesktopBridge }).pawDesktop;
}

/** 浏览器端降级：通过隐藏 iframe 调起系统打印为 PDF */
function printHtmlInBrowser(html: string) {
  const frame = document.createElement('iframe');
  frame.style.position = 'fixed';
  frame.style.right = '0';
  frame.style.bottom = '0';
  frame.style.width = '0';
  frame.style.height = '0';
  frame.style.border = '0';
  document.body.appendChild(frame);
  const cleanup = () => { setTimeout(() => frame.remove(), 500); };
  frame.onload = () => {
    try {
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
    } finally {
      cleanup();
    }
  };
  frame.srcdoc = html;
}

/** 导出单个 PDF（桌面端走 Electron printToPDF，浏览器端降级系统打印） */
export async function exportPdfDocument(name: string, html: string, title = '导出为 PDF'): Promise<string | null> {
  const desktop = getPdfBridge();
  if (desktop?.isDesktop && desktop.exportPdf) {
    return await desktop.exportPdf({
      name,
      html,
      title,
      printBackground: true,
      displayHeaderFooter: true,
    });
  }
  printHtmlInBrowser(html);
  return 'browser-print';
}

/** 批量分别导出多个 PDF 到选定目录（浏览器端退化为合并打印） */
export async function exportPdfDocumentsBatch(
  items: Array<{ name: string; html: string }>,
  mergedHtmlFallback: string,
  title = '选择 PDF 导出目录',
): Promise<{ dir: string; files: string[] } | null> {
  const desktop = getPdfBridge();
  if (desktop?.isDesktop && desktop.exportPdfBatch) {
    return await desktop.exportPdfBatch({
      items,
      title,
      printBackground: true,
      displayHeaderFooter: true,
    });
  }
  printHtmlInBrowser(mergedHtmlFallback);
  return { dir: 'browser-print', files: items.map((x) => x.name) };
}

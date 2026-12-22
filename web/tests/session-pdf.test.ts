// 会话与消息导出 PDF 验收测试：验证单轮（含图片原图）、多会话合集目录与开关粒度。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import type { ViewMessage } from '@paw/shared';

// Markdown.tsx 导入 katex.min.css，Node ESM 单测下将 .css 视为空模块
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
    return nextLoad(url, context);
  },
});

const { buildSessionsPdfHtml, inlineKatexFonts } = await import('../src/lib/session-pdf.js');

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const sampleMessages: ViewMessage[] = [
  {
    id: 'u1',
    role: 'user',
    ts: new Date(2026, 11, 20, 10, 31, 0).getTime(),
    content: [{ type: 'text', text: '@"image.png" 请帮我翻译并拆句讲解' }],
    attachments: [{
      kind: 'image',
      name: 'image.png',
      mime: 'image/png',
      size: 1234,
      content: '/api/attachments/s1/image.png',
    }],
  },
  {
    id: 'a1',
    role: 'assistant',
    ts: new Date(2026, 11, 20, 10, 31, 5).getTime(),
    durationMs: 14_000,
    model: 'glm-5.3-flash',
    content: [
      { type: 'reasoning', text: '先分析句子结构与从句' },
      { type: 'tool-call', id: 'tc1', name: 'read_file', summary: '读参考笔记', ok: true },
      { type: 'tool-call', id: 'tc2', name: 'user_steer', summary: '合成提醒', ok: true },
      { type: 'text', text: '## 参考译文\n\n理想的社区里满是友好的面孔。\n\n- 要点 `as is the case`' },
    ],
  },
];

test('happy：单轮问答导出 PDF 默认嵌入图片原图、渲染 Markdown 正文，不吐出思考与工具摘要', () => {
  const html = buildSessionsPdfHtml([{
    id: 's1',
    title: '英语翻译练习',
    workspace: '/Users/bollo/Workspaces/04-学习',
    updatedAt: sampleMessages[1].ts,
    messages: sampleMessages,
  }], { baseUrl: 'http://127.0.0.1:8787', extraCss: '' });

  assert.match(html, /<base href="http:\/\/127\.0\.0\.1:8787\/">/);
  assert.match(html, /英语翻译练习/);
  assert.match(html, /<img src="\/api\/attachments\/s1\/image\.png" alt="image\.png"/, '图片附件应直接渲染为原图');
  assert.doesNotMatch(html, /@"image\.png"/, '已渲染的图片占位符不应残留到正文里');
  assert.match(html, /<h2>参考译文<\/h2>/);
  assert.match(html, /<code>as is the case<\/code>/);
  assert.match(html, /glm-5\.3-flash/);
  assert.doesNotMatch(html, /先分析句子结构与从句/, '默认不包含深度思考');
  assert.doesNotMatch(html, /读参考笔记/, '默认不包含工具调用摘要');
  assert.doesNotMatch(html, /<section class="pdf-toc">/, '单会话不生成合集目录');
});

test('happy：多会话合并导出生成目录页，且支持开启工具摘要、思考过程与关闭原图', () => {
  const html = buildSessionsPdfHtml([
    { id: 's1', title: '英语翻译练习', workspace: '/repo/study', messages: sampleMessages },
    { id: 's2', title: '系统架构复盘', workspace: '/repo/paw', messages: [sampleMessages[1]] },
  ], {
    includeImages: false,
    includeTools: true,
    includeThinking: true,
    baseUrl: 'http://127.0.0.1:8787',
    extraCss: '',
  });

  assert.match(html, /pdf-toc/, '多会话合并应生成首页目录');
  assert.match(html, /Paw 会话导出合集（2 个会话）/);
  assert.match(html, /先分析句子结构与从句/, '开启 includeThinking 后应输出思考过程');
  assert.match(html, /读参考笔记/, '开启 includeTools 后应输出工具调用摘要');
  assert.doesNotMatch(html, /user_steer/, '工具摘要应排除内部合成 user_steer');
  assert.doesNotMatch(html, /<img /, '关闭 includeImages 后不嵌入原图');
  assert.match(html, /pdf-att-chip">image\.png</, '关闭原图时保留附件文件名芯片');
});

test('happy：Electron IPC、侧栏与对话内单选/多选 PDF 导出接线完整', () => {
  const mainSrc = readFileSync(resolve(import.meta.dirname, '../../desktop/src/main.cjs'), 'utf8');
  const preloadSrc = readFileSync(resolve(import.meta.dirname, '../../desktop/src/preload.cjs'), 'utf8');
  const sidebarSrc = readFileSync(resolve(import.meta.dirname, '../src/components/Sidebar.tsx'), 'utf8');
  const msgRowSrc = readFileSync(resolve(import.meta.dirname, '../src/components/MessageRow.tsx'), 'utf8');

  assert.match(mainSrc, /ipcMain\.handle\('paw:exportPdf'/);
  assert.match(mainSrc, /ipcMain\.handle\('paw:exportPdfBatch'/);
  assert.match(preloadSrc, /exportPdfBatch:/);
  assert.match(sidebarSrc, /导出为 PDF/);
  assert.match(sidebarSrc, /side-batch-bar/);
  assert.match(msgRowSrc, /导出本轮问答为 PDF/);
  assert.match(msgRowSrc, /msg-select-check/);
  assert.match(msgRowSrc, /删除此消息/);
  assert.match(msgRowSrc, /删除此回复/);
});

test('回归：导出 PDF 的公式字体必须内联（桌面端用 file:// 加载独立文档，跨源取字体会被 403，公式会退化成难看的矢量渲染）', async () => {
  const css = [
    '@font-face{font-display:block;font-family:KaTeX_Main;font-style:normal;font-weight:400;src:url(/assets/KaTeX_Main-Regular-x.woff2) format("woff2"),url(/assets/KaTeX_Main-Regular-x.woff) format("woff")}',
    '@font-face{font-display:block;font-family:Other;font-style:normal;font-weight:400;src:url(/assets/other-x.woff2) format("woff2")}',
    '.katex{font:normal 1.21em KaTeX_Main,serif}',
  ].join('');
  const bytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (!url.includes('KaTeX_Main-Regular-x.woff2')) return { ok: false } as unknown as Response;
    return { ok: true, arrayBuffer: async () => bytes.buffer } as unknown as Response;
  }) as typeof fetch;
  try {
    const out = await inlineKatexFonts(css);
    assert.match(out, /src:url\(data:font\/woff2;base64,/,
      'KaTeX 字体的 src 必须换成 data: URI，否则导出的独立文档取不到字体');
    assert.ok(!out.includes('url(/assets/KaTeX_Main-Regular-x.woff2)'), '原来的相对 URL 不应再留着（会被跨源校验拒掉）');
    assert.ok(!out.includes('url(/assets/KaTeX_Main-Regular-x.woff)'),
      '备用格式也应一并去掉，避免浏览器再去请求被拒的资源');
    assert.match(out, /font-family:KaTeX_Main/, '字体声明本身要保留');
    assert.match(out, /url\(\/assets\/other-x\.woff2\)/, '非 KaTeX 的字体不该被内联');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('回归：导出的 PDF 样式里有公式排版规则（字号与行间公式留白跟正文匹配）', () => {
  const html = buildSessionsPdfHtml([{ id: 's1', title: 't', messages: sampleMessages }], { extraCss: '' });
  assert.match(html, /\.pdf-answer \.katex \{ font-size:/, 'PDF 里应有公式字号规则');
  assert.match(html, /\.pdf-answer \.katex-display \{/, 'PDF 里应有行间公式排版规则');
});

console.log(`\nsession-pdf: ${pass}/${total} passed`);

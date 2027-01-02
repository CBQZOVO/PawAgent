// Markdown 预览管道测试：原始 HTML 要渲染出来，危险内容要清掉。
// 走真实 unified 管道（remark-parse → gfm → remark-rehype → raw → sanitize → html），
// 与组件里 react-markdown 的配置一致，不依赖浏览器。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkRehype from 'remark-rehype';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import rehypeStringify from 'rehype-stringify';
import { mdSchema, mdUrlTransform, resolveMarkdownImageSrc, resolveWorkspaceSrc } from '../src/lib/markdown-schema.js';
import { normalizeLatexDelimiters, remarkMathGuard } from '../src/lib/markdown-math.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const render = (md: string) => String(unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkMathGuard)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw)
  .use(rehypeSanitize, mdSchema)
  .use(rehypeKatex)
  .use(rehypeStringify)
  .processSync(normalizeLatexDelimiters(md)));

test('<div align="center"> 渲染成真实元素，不是纯文本', () => {
  const html = render('<div align="center">\n<h1>B2BCommerce</h1>\n一套商城。\n</div>');
  assert.match(html, /<div align="center">/);
  assert.match(html, /<h1>B2BCommerce<\/h1>/);
  assert.ok(!html.includes('&#x3C;div'), 'div 不该被转义成文本');
});

test('横幅 <a><img></a> 包在 div 里正常出图', () => {
  const html = render('<div align="center">\n  <a href="https://ant.design">\n    <img src="https://x.com/banner.png">\n  </a>\n</div>');
  assert.match(html, /<img src="https:\/\/x\.com\/banner\.png"/);
  assert.match(html, /<a href="https:\/\/ant\.design">/);
});

test('<img width="24px"> 尺寸属性保留（图标表格常用）', () => {
  const html = render('<img src="https://x.com/edge.png" alt="Edge" width="24px" height="24px" />');
  assert.match(html, /width="24px"/);
  assert.match(html, /height="24px"/);
});

test('<br> 换行生效', () => {
  const html = render('| a<br>b |\n| - |\n| c |');
  assert.match(html, /<br>/);
});

test('<details><summary> 折叠块可用', () => {
  const html = render('<details>\n<summary>点我展开</summary>\n\n内容\n\n</details>');
  assert.match(html, /<details>/);
  assert.match(html, /<summary>点我展开<\/summary>/);
});

test('<p align="center"> 居中也保留', () => {
  assert.match(render('<p align="center">居中文字</p>'), /<p align="center">/);
});

test('GFM 表格 / 任务列表 / 删除线仍正常', () => {
  const html = render('| a | b |\n| - | - |\n| 1 | 2 |\n\n- [x] 完成\n- [ ] 待办\n\n~~删掉~~');
  assert.match(html, /<table>/);
  assert.match(html, /type="checkbox"/);
  assert.match(html, /<del>删掉<\/del>/);
});

test('script 标签被剥掉', () => {
  const html = render('<script>alert(1)</script>\n\n正常文字');
  assert.ok(!html.includes('<script'), 'script 必须清除');
  assert.ok(!html.includes('alert(1)'), 'script 内容也要清掉');
  assert.match(html, /正常文字/);
});

test('on* 事件属性被剥掉', () => {
  const html = render('<img src="https://x.com/a.png" onerror="alert(1)">');
  assert.ok(!html.includes('onerror'), 'onerror 必须清除');
  assert.match(html, /<img src="https:\/\/x\.com\/a\.png"/);
});

test('javascript: 链接被清掉', () => {
  const html = render('<a href="javascript:alert(1)">点我</a>');
  assert.ok(!html.toLowerCase().includes('javascript:'), 'javascript: 协议必须清除');
});

test('iframe / style 等危险标签被剥掉', () => {
  const html = render('<iframe src="https://evil.com"></iframe><style>body{display:none}</style>正文');
  assert.ok(!html.includes('<iframe'));
  assert.ok(!html.includes('<style'));
  assert.match(html, /正文/);
});

test('代码块语言 class 保留（供着色用）', () => {
  assert.match(render('```ts\nconst a = 1;\n```'), /class="language-ts"/);
});

test('相对图片路径 → 工作区只读接口', () => {
  const url = resolveWorkspaceSrc('./img/logo.png', '/ws/proj', '/ws/proj/docs/readme.md');
  assert.equal(url, `/api/fs/raw?root=${encodeURIComponent('/ws/proj')}&path=${encodeURIComponent('/ws/proj/docs/./img/logo.png')}`);
});

test('绝对 URL 与 data: 原样透传', () => {
  assert.equal(resolveWorkspaceSrc('https://x.com/a.png', '/ws', '/ws/a.md'), 'https://x.com/a.png');
  assert.equal(resolveWorkspaceSrc('data:image/png;base64,AAA', '/ws', '/ws/a.md'), 'data:image/png;base64,AAA');
});

test('Markdown 预览支持行内/块级 KaTeX 且不影响安全过滤', () => {
  const html = render('<script>alert(1)</script>\n\n公式 $E = mc^2$ 与：\n\n$$\n\\sum_{i=1}^n x_i\n$$\n\n金额 $100-$200 保留');
  assert.ok(!html.includes('<script'), 'script 仍被剥离');
  assert.match(html, /class="katex-display"/);
  assert.equal((html.match(/class="katex"/g) || []).length, 2);
  assert.ok(html.includes('$100-$200'), '金额区间不被误伤');
});

test('回归：同行 <details> <summary><b>...</b></summary> 包裹 Markdown 列表与 KaTeX 公式正常折叠渲染', () => {
  const md = [
    '<details> <summary><b>点击展开参考答案</b></summary>',
    '',
    '**第一道**',
    '',
    '1. 项。',
    '2. 原子公式。',
    '',
    '$$',
    '9 \\times 27 \\times 8 = \\boxed{1944}',
    '$$',
    '',
    '</details>',
  ].join('\n');
  const html = render(md);
  assert.match(html, /<details>/);
  assert.match(html, /<summary><b>点击展开参考答案<\/b><\/summary>/);
  assert.match(html, /<strong>第一道<\/strong>/);
  assert.match(html, /<ol>/);
  assert.match(html, /class="katex"/);
  assert.ok(!html.includes('&#x3C;details') && !html.includes('&lt;details'), '<details> 不应被当成纯文本输出');
  assert.ok(!html.includes('&lt;/details&gt;') && !html.includes('&#x3C;/details'), '</details> 不应被当成纯文本输出');
});

test('回归：file:// 本地文件链接（含 #L80-L87 行号锚点）经 sanitize 后保留 href，javascript: 仍被剥离', () => {
  const html = render('[ClipCardViews.swift](file:///Users/demo/projects/paste/Sources/PasteApp/ClipCardViews.swift#L80-L87)');
  assert.match(html, /href="file:\/\/\/Users\/demo\/projects\/paste\/Sources\/PasteApp\/ClipCardViews\.swift#L80-L87"/);
  assert.match(html, />ClipCardViews\.swift<\/a>/);
  const bad = render('<a href="javascript:alert(1)">bad</a>');
  assert.ok(!bad.toLowerCase().includes('javascript:'), 'javascript: 协议仍必须清除');
});

test('回归：mdUrlTransform 放行 file:// 链接避免被 react-markdown 剥成空 href 刷新页面，同时拦截危险协议', () => {
  const fileHref = 'file:///Users/demo/projects/PawAgent/web/src/App.tsx#L620-L640';
  assert.equal(mdUrlTransform(fileHref), fileHref);
  assert.equal(mdUrlTransform('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(mdUrlTransform('docs/readme.md#intro'), 'docs/readme.md#intro');
  assert.equal(mdUrlTransform('#section-1'), '#section-1');
  assert.equal(mdUrlTransform('javascript:alert(1)'), '');
  assert.equal(mdUrlTransform('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(mdUrlTransform('vbscript:msgbox(1)'), '');
});

test('回归：Markdown 本地 file:// 图片经过 sanitize 后保留 src 并转换为 /api/fs/raw（含中文与 URL 编码路径）', () => {
  const fileImg = 'file:///Users/demo/09-Live2D/立绘22_正面全身_gpt-image-2.5-flare_1.png';
  const html = render(`![2.5版正面全身立绘](${fileImg})`);
  assert.match(html, /<img[^>]+src="file:\/\/\/Users\/demo\/09-Live2D\//);
  assert.equal(
    resolveMarkdownImageSrc(fileImg),
    `/api/fs/raw?root=${encodeURIComponent('/Users/demo/09-Live2D')}&path=${encodeURIComponent('立绘22_正面全身_gpt-image-2.5-flare_1.png')}`,
  );
  // URL 编码后的中文路径
  assert.equal(
    resolveMarkdownImageSrc('file:///Users/demo/09-Live2D/%E7%AB%8B%E7%BB%98.png'),
    `/api/fs/raw?root=${encodeURIComponent('/Users/demo/09-Live2D')}&path=${encodeURIComponent('立绘.png')}`,
  );
  // 裸绝对路径
  assert.equal(
    resolveMarkdownImageSrc('/Users/demo/09-Live2D/a.png'),
    `/api/fs/raw?root=${encodeURIComponent('/Users/demo/09-Live2D')}&path=a.png`,
  );
  // 远程 / data / 已转换的 /api/ 地址保持不变
  assert.equal(resolveMarkdownImageSrc('https://example.com/a.png'), 'https://example.com/a.png');
  assert.equal(resolveMarkdownImageSrc('/api/fs/raw?root=a&path=b.png'), '/api/fs/raw?root=a&path=b.png');
});

test('回归：聊天正文 Markdown 图片必须限制最大宽高并支持可折叠卡片与点击放大，不能原图撑爆对话区', () => {
  const mermaidSrc = readFileSync(resolve(import.meta.dirname, '../src/components/MermaidBlock.tsx'), 'utf8');
  const css = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
  assert.match(mermaidSrc, /md-img-card/, 'mermaidComponents.img 应使用可折叠图片卡片 .md-img-card');
  assert.match(mermaidSrc, /aria-expanded=\{expanded\}/, '图片卡片头部应支持展开/收起切换');
  assert.match(mermaidSrc, /md-inline-img/, 'mermaidComponents.img 应挂载 .md-inline-img 类名');
  assert.match(mermaidSrc, /md-img-lightbox/, '应支持点击放大查看原图');
  assert.match(css, /\.answer img,\s*\.md-inline-img\s*\{[^}]*max-width:\s*min\(100%,\s*640px\)/);
  assert.match(css, /\.answer img,\s*\.md-inline-img\s*\{[^}]*max-height:\s*480px/);
});

test('回归：聊天正文 Markdown 使用工作区相对路径图片时必须按当前 workspace 改写为 /api/fs/raw，不能裂图', () => {
  const ws = '/Users/demo/Workspaces/09-Live2D';
  const rel = 'Avatars/Avatar01/Reference/Bedroom/Avatar01_Base_Bedroom_StreamDeskBackground.png';
  assert.equal(
    resolveMarkdownImageSrc(rel, ws),
    `/api/fs/raw?root=${encodeURIComponent(ws)}&path=${encodeURIComponent(rel)}`,
  );
  // 带 ./ 前缀、URL 编码中文与查询/锚点后缀
  assert.equal(
    resolveMarkdownImageSrc('./Avatars/%E5%8D%A7%E5%AE%A4/bg%201.png?v=2#top', ws),
    `/api/fs/raw?root=${encodeURIComponent(ws)}&path=${encodeURIComponent('Avatars/卧室/bg 1.png')}`,
  );
  // 协议相对 URL 不得被误判为本地绝对路径
  assert.equal(resolveMarkdownImageSrc('//cdn.example.com/a.png', ws), '//cdn.example.com/a.png');
  // 未传 workspace 时保持原样回退
  assert.equal(resolveMarkdownImageSrc(rel), rel);
  // 确认组件链路已把 workspace 传给 MarkdownImage
  const appSrc = readFileSync(resolve(import.meta.dirname, '../src/App.tsx'), 'utf8');
  const mermaidSrc = readFileSync(resolve(import.meta.dirname, '../src/components/MermaidBlock.tsx'), 'utf8');
  assert.match(appSrc, /MarkdownWorkspaceContext\.Provider/, 'App 应通过 MarkdownWorkspaceContext 向聊天 Markdown 提供当前工作区');
  assert.match(mermaidSrc, /useContext\(MarkdownWorkspaceContext\)/, 'MarkdownImage 应读取 MarkdownWorkspaceContext 解析相对路径图片');
});

test('回归：右侧面板 MarkdownPreview（resolveWorkspaceSrc）正确处理 file://、URL 编码中文、仓库根相对路径及跨工作区图片', () => {
  // file:// 本地图片（含 URL 编码中文与查询串）
  assert.equal(
    resolveWorkspaceSrc('file:///Users/demo/09-Live2D/%E5%8D%A7%E5%AE%A4.png?v=1', '/ws/proj', '/ws/proj/docs/readme.md'),
    `/api/fs/raw?root=${encodeURIComponent('/Users/demo/09-Live2D')}&path=${encodeURIComponent('卧室.png')}`,
  );
  // 相对路径含 URL 编码中文、空格与 ?/# 后缀，避免双重编码导致 400
  assert.equal(
    resolveWorkspaceSrc('./img/%E5%8D%A7%E5%AE%A4%20bg.png?v=2#top', '/ws/proj', '/ws/proj/docs/readme.md'),
    `/api/fs/raw?root=${encodeURIComponent('/ws/proj')}&path=${encodeURIComponent('/ws/proj/docs/./img/卧室 bg.png')}`,
  );
  // 仓库根相对路径 /assets/logo.png 去掉前导斜杠，避免服务端 path.resolve 越界
  assert.equal(
    resolveWorkspaceSrc('/assets/logo.png', '/ws/proj', '/ws/proj/docs/readme.md'),
    `/api/fs/raw?root=${encodeURIComponent('/ws/proj')}&path=${encodeURIComponent('assets/logo.png')}`,
  );
  // 跨工作区绝对路径（POSIX 与 Windows）走所在目录作为 root
  assert.equal(
    resolveWorkspaceSrc('/Users/other/shots/a.png', '/ws/proj', '/ws/proj/docs/readme.md'),
    `/api/fs/raw?root=${encodeURIComponent('/Users/other/shots')}&path=a.png`,
  );
  assert.equal(
    resolveWorkspaceSrc('C:\\Users\\demo\\a.png', '/ws/proj', '/ws/proj/docs/readme.md'),
    `/api/fs/raw?root=${encodeURIComponent('C:\\Users\\demo')}&path=a.png`,
  );
  // Markdown 文件位于工作区外（或无工作区）时，相对图片按文件所在目录解析而非报错路径越界
  assert.equal(
    resolveWorkspaceSrc('../img/a.png', '/ws/proj', '/Users/other/docs/readme.md'),
    `/api/fs/raw?root=${encodeURIComponent('/Users/other/img')}&path=a.png`,
  );
  assert.equal(
    resolveWorkspaceSrc('./a.png', '', '/Users/other/docs/readme.md'),
    `/api/fs/raw?root=${encodeURIComponent('/Users/other/docs')}&path=a.png`,
  );
  // 协议相对、blob、已转换的 /api/ 保持原样
  assert.equal(resolveWorkspaceSrc('//cdn.example.com/a.png', '/ws/proj', '/ws/proj/a.md'), '//cdn.example.com/a.png');
  assert.equal(resolveWorkspaceSrc('blob:http://127.0.0.1/123', '/ws/proj', '/ws/proj/a.md'), 'blob:http://127.0.0.1/123');
  assert.equal(resolveWorkspaceSrc('/api/fs/raw?root=a&path=b.png', '/ws/proj', '/ws/proj/a.md'), '/api/fs/raw?root=a&path=b.png');
  // AgentFilePanel 无工作区时应回退到 fsRoot
  const afpSrc = readFileSync(resolve(import.meta.dirname, '../src/components/AgentFilePanel.tsx'), 'utf8');
  assert.match(afpSrc, /<MarkdownPreview[^>]*root=\{root \|\| fsRoot\}/, 'AgentFilePanel 渲染 Markdown 时无工作区应回退到 fsRoot');
});

console.log(`\n${pass}/${total} 通过`);
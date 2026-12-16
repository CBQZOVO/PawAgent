// Mermaid 代码块识别测试：只走纯 unified 管道 + 纯函数，不依赖浏览器和 mermaid 运行时。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import rehypeStringify from 'rehype-stringify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildMermaidExportFilename, containsMermaidBlock, detectMermaidLabel, extractCodeBlockText, isMermaidLanguage, isSafeMermaidSvg, parseSvgExportSize, textFromChildren } from '../src/lib/markdown-mermaid.js';
import { extractMessageDeliverables, formatFileSize } from '../src/lib/deliverables.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const render = (md: string) => String(unified()
  .use(remarkParse)
  .use(remarkRehype)
  .use(rehypeStringify)
  .processSync(md));

test('```mermaid 代码块保留 language-mermaid 类名并被识别（不区分大小写）', () => {
  const html = render('```mermaid\ngraph TD\nA-->B\n```');
  assert.match(html, /<code class="language-mermaid">/);
  assert.ok(isMermaidLanguage('language-mermaid'));
  assert.ok(isMermaidLanguage('language-Mermaid'));
  assert.ok(isMermaidLanguage(['foo', 'language-MERMAID']));
});

test('普通代码块与其它语言不误判', () => {
  const html = render('```js\nconsole.log(1)\n```');
  assert.match(html, /<code class="language-js">/);
  assert.ok(!isMermaidLanguage('language-js'));
  assert.ok(!isMermaidLanguage(undefined));
  assert.ok(!isMermaidLanguage('mermaid')); // 必须是 language- 前缀，避免误伤普通文本
});

test('containsMermaidBlock 只认完整代码块，普通工具输出不误判', () => {
  assert.ok(containsMermaidBlock('前文\n```mermaid\nflowchart TD\nA-->B\n```\n后文'));
  assert.ok(!containsMermaidBlock('```js\nconsole.log(1)\n```'));
  assert.ok(!containsMermaidBlock('```mermaid\n未闭合的代码'));
  assert.ok(!containsMermaidBlock(undefined));
});

test('textFromChildren 从 pre 的子节点取出完整代码', () => {
  const child = { props: { className: 'language-mermaid', children: 'graph TD\nA-->B' } };
  assert.equal(textFromChildren(child), 'graph TD\nA-->B');
  assert.equal(textFromChildren(['前缀', child]), '前缀graph TD\nA-->B');
  assert.equal(textFromChildren(null), '');
});

test('happy：extractCodeBlockText 提取普通代码块待复制文本，去掉 remark 末尾单个换行但保留内部缩进与空行', () => {
  const block = { props: { children: '  第一行\n\n第二行\n' } };
  assert.equal(extractCodeBlockText(block), '  第一行\n\n第二行');
  assert.equal(extractCodeBlockText({ props: { children: '单行命令\n' } }), '单行命令');
  assert.equal(extractCodeBlockText({ props: { children: '' } }), '');
});

test('isSafeMermaidSvg 拦截脚本与事件属性，但不误杀普通单词（如 config=、content=、response=）', () => {
  assert.ok(isSafeMermaidSvg('<svg viewBox="0 0 100 50"><text>config=prod content=ok response=200</text></svg>'));
  assert.ok(!isSafeMermaidSvg('<div>not svg</div>'));
  assert.ok(!isSafeMermaidSvg('<svg><script>alert(1)</script></svg>'));
  assert.ok(!isSafeMermaidSvg('<svg onload="alert(1)"></svg>'));
  assert.ok(!isSafeMermaidSvg('<svg><g onclick=alert(1)></g></svg>'));
  assert.ok(!isSafeMermaidSvg('<svg><a href="javascript:alert(1)">x</a></svg>'));
});

test('detectMermaidLabel 正确识别常见图类型并忽略注释行', () => {
  assert.equal(detectMermaidLabel('%% comment\nflowchart TD\nA-->B'), '流程图');
  assert.equal(detectMermaidLabel('sequenceDiagram\nA->>B: hi'), '时序图');
  assert.equal(detectMermaidLabel('erDiagram\nUSER ||--o{ ORDER : places'), 'ER 图');
  assert.equal(detectMermaidLabel('mindmap\n  root'), '思维导图');
  assert.equal(detectMermaidLabel('unknownDiagram\n  a'), 'Mermaid');
});

test('extractMessageDeliverables 提取工具写入与正文绝对路径产物，过滤 /tmp 临时脚本并去重', () => {
  const list = extractMessageDeliverables({
    id: 'm1',
    role: 'assistant',
    ts: 1,
    content: [
      { type: 'tool-call', id: 't1', name: 'write_file', args: { path: '/tmp/patch.py' }, ok: true },
      { type: 'tool-call', id: 't2', name: 'write_file', args: { path: '/Users/dev/work/导出说明.txt' }, ok: true },
      { type: 'text', text: '改完了，新文件在这：\n`/Users/dev/.paw/attachments/sess01/项目方案-修改稿3.docx` (2.9MB)' },
    ],
  });
  assert.deepEqual(list.map((x) => x.name), ['项目方案-修改稿3.docx', '导出说明.txt']);
  assert.equal(list[0].source, 'text');
  assert.equal(list[1].source, 'tool');
  assert.equal(formatFileSize(3072), '3 KB');
  assert.equal(formatFileSize(2_900_000), '2.8 MB');
});

test('Mermaid 导出 PNG：正确解析 viewBox 尺寸、生成合法文件名且工具栏挂载导出按钮', () => {
  assert.deepEqual(
    parseSvgExportSize('<svg width="100%" viewBox="-8 -8 920.4 512.2"><g/></svg>'),
    { width: 921, height: 513 },
    'width=100% 时优先从 viewBox 提取真实尺寸',
  );
  assert.deepEqual(
    parseSvgExportSize('<svg width="640px" height="360px"><g/></svg>'),
    { width: 640, height: 360 },
    '无 viewBox 时回退到数值型 width/height',
  );
  assert.deepEqual(
    parseSvgExportSize('<svg width="100%"><g/></svg>'),
    { width: 800, height: 600 },
    '无有效尺寸时使用安全兜底',
  );

  const fn = buildMermaidExportFilename('ER 图 / 架构', new Date(2026, 11, 13, 18, 21, 5));
  assert.equal(fn, 'mermaid-ER-图-架构-20261213-182105.png');

  const src = readFileSync(fileURLToPath(new URL('../src/components/MermaidBlock.tsx', import.meta.url)), 'utf-8');
  assert.match(src, /data:image\/svg\+xml;base64,/, '应通过 base64 data URI 避免 foreignObject 触发 canvas 污染');
  assert.match(src, /title="导出高清 PNG 图片"/, '工具栏应提供导出 PNG 按钮');
});

test('回归：Mermaid 流程图禁用 htmlLabels 并隔离 .answer 样式，避免中文长标签被 200px 裁剪显示不全', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/components/MermaidBlock.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  assert.match(src, /htmlLabels:\s*false/, '应关闭 htmlLabels，使用原生 SVG getBBox 精确撑开节点宽度');
  assert.doesNotMatch(src, /htmlLabels:\s*true/, '不能保留 htmlLabels: true 导致无空格中文被 200px foreignObject 裁切');
  assert.match(css, /\.mermaid-stage p,\s*\.mermaid-lightbox-stage p\s*\{\s*margin:\s*0;\s*\}/, '必须重置 Mermaid 容器内 p 的外边距，避免 .answer p 侵入');
});

console.log(`${pass}/${total} 通过`);

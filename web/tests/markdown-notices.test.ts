// 系统校正提示条解析与样式测试：
// 内核防幻觉守卫在流式正文里插入 `[系统校正：...]` 时，前端应拆成独立状态提示条渲染，
// 同时不误伤围栏代码块或正文句内引用。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { splitSystemNotices } from '../src/lib/markdown-notices.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('主路径：内核发出的 [系统校正：...] 拆成独立提示段，单换行续写正文也能正常分段', () => {
  const md = '上一句结尾。\n\n[系统校正：上一条回复中的不可信内容已作废，正在依据工具记录重述。]\n我先重新独立验证一遍。';
  const segs = splitSystemNotices(md);
  assert.deepEqual(segs, [
    { kind: 'markdown', text: '上一句结尾。\n' },
    { kind: 'system-correction', title: '系统校正', text: '上一条回复中的不可信内容已作废，正在依据工具记录重述。' },
    { kind: 'markdown', text: '我先重新独立验证一遍。' },
  ]);
});

test('文末紧接思考块（后面只有换行）时不产生空 markdown 段', () => {
  const md = '前一段正文。\n\n[系统校正：上一条回复中的不可信内容已作废，正在依据工具记录重述。]\n';
  const segs = splitSystemNotices(md);
  assert.deepEqual(segs, [
    { kind: 'markdown', text: '前一段正文。\n' },
    { kind: 'system-correction', title: '系统校正', text: '上一条回复中的不可信内容已作废，正在依据工具记录重述。' },
  ]);
});

test('围栏代码块（``` 与 ~~~）里的 [系统校正：...] 不得被拆出', () => {
  const md = [
    '示例代码：',
    '```ts',
    '[系统校正：代码块内示例不应触发样式]',
    '```',
    '~~~txt',
    '[系统校正：波浪号代码块同样不触发]',
    '~~~',
  ].join('\n');
  const segs = splitSystemNotices(md);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, 'markdown');
  assert.equal(segs[0].text, md);
});

test('句内普通提及 [系统校正：...] 不拆成独立提示条', () => {
  const md = '守卫触发时会输出 [系统校正：上一条回复中的不可信内容已作废] 提醒用户。';
  const segs = splitSystemNotices(md);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, 'markdown');
});

test('Markdown 组件与样式表已接入 sys-correction-notice 提示条', () => {
  const mdComp = readFileSync(fileURLToPath(new URL('../src/components/Markdown.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  assert.match(mdComp, /splitSystemNotices\(children\)/);
  assert.match(mdComp, /className="sys-correction-notice"/);
  assert.match(css, /\.sys-correction-notice\s*\{/);
  assert.match(css, /\.sys-correction-badge\s*\{/);
});

console.log(`\n${pass}/${total} 通过`);

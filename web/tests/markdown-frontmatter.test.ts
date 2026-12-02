// Markdown 预览的 frontmatter 解析测试：只处理文件开头完整块，正文横线不误伤。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { parseFrontmatter } from '../src/lib/markdown-frontmatter.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('标准 frontmatter 被剥离，正文保留', () => {
  const r = parseFrontmatter('---\nname: demo\ndescription: 演示技能\n---\n\n# 正文\n');
  assert.ok(r);
  assert.deepEqual(r.fields.map((f) => f.key), ['name', 'description']);
  assert.equal(r.fields[0].value, 'demo');
  assert.equal(r.body.trim(), '# 正文');
});

test('metadata 子键标记层级，值里的冒号保留', () => {
  const r = parseFrontmatter(
    '---\nname: idp-dev-kit\ndescription: 场景：①界面原型（Farris 风格单文件 HTML）\n'
    + 'metadata:\n  group: com.inspures.gsc\n  version: 2.3.0\n---\n正文',
  );
  assert.ok(r);
  assert.equal(r.fields.length, 5);
  assert.equal(r.fields[1].value, '场景：①界面原型（Farris 风格单文件 HTML）');
  assert.equal(r.fields[2].value, '');
  assert.equal(r.fields[3].depth, 1);
  assert.equal(r.fields[3].key, 'group');
  assert.equal(r.fields[4].value, '2.3.0');
});

test('正文里的 --- 不当作 frontmatter 结束符', () => {
  const r = parseFrontmatter('---\nname: demo\n---\n\n第一段\n\n---\n\n第二段');
  assert.ok(r);
  assert.ok(r.body.includes('---\n\n第二段'), '正文中的水平分割线要原样留下');
});

test('对称引号会被去掉', () => {
  const r = parseFrontmatter('---\nname: "demo"\ndescription: \'说明\'\n---\n正文');
  assert.ok(r);
  assert.equal(r.fields[0].value, 'demo');
  assert.equal(r.fields[1].value, '说明');
});

test('没有 frontmatter / 未闭合 / BOM 与 CRLF', () => {
  assert.equal(parseFrontmatter('# 标题\n---\n段落'), null, '正文开头的 --- 不能误判');
  assert.equal(parseFrontmatter('---\nname: demo\n正文'), null, '未闭合要退回普通 Markdown');
  const crlf = parseFrontmatter('---\r\nname: demo\r\n---\r\n\r\n# 正文');
  assert.ok(crlf);
  assert.equal(crlf.fields[0].value, 'demo');
  assert.ok(crlf.body.includes('# 正文'));
  const bom = parseFrontmatter('\uFEFF---\nname: demo\n---\n正文');
  assert.ok(bom, 'BOM 不应破坏首行判断');
  assert.equal(bom.fields[0].value, 'demo');
});

console.log(`\nmarkdown-frontmatter.test: ${pass}/${total} passed`);

// 附件增删状态管理测试——覆盖粘贴/上传图片的删除、多文件删除、混合增删。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import type { Attachment } from '@paw/shared';
import {
  addAttachments,
  attachmentRefs,
  chipLabel,
  clearAttachments,
  createPastedTextAttachment,
  isPastedTextAttachment,
  MAX_ATTACHMENTS,
  removeAttachment,
  shouldCollapsePastedText,
  stripAttachmentPlaceholdersForDisplay,
} from '../src/lib/attachments.js';

const img = (name: string, size = 1000): Attachment => ({ name, size, mime: 'image/png', content: 'base64...', kind: 'image' });
const file = (name: string, size = 500): Attachment => ({ name, size, mime: 'text/markdown', content: '# content', kind: 'file' });
const names = (atts: Attachment[]) => atts.map((a) => a.name);

let pass = 0;
const test = (label: string, fn: () => void) => {
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

// 1. 粘贴一张图片 → 删除
test('粘贴1张图片 → 删除 → 空', () => {
  let a = addAttachments([], [img('IMG_8458.PNG')]);
  assert.deepEqual(names(a), ['IMG_8458.PNG']);
  a = removeAttachment(a, 0);
  assert.deepEqual(a, []);
});

// 2. 粘贴多张图片 → 删除其中一张（中间那张）
test('粘贴3张图片 → 删中间1张 → 剩2张且顺序正确', () => {
  let a = addAttachments([], [img('A.PNG'), img('B.PNG'), img('C.PNG')]);
  assert.deepEqual(names(a), ['A.PNG', 'B.PNG', 'C.PNG']);
  a = removeAttachment(a, 1);
  assert.deepEqual(names(a), ['A.PNG', 'C.PNG']);
  assert.equal(attachmentRefs(a), '@image#1:A.PNG @image#2:C.PNG'); // 编号重新连续
});

// 3. 粘贴多张图片 → 全部删除
test('粘贴3张图片 → 清空全部 → 空', () => {
  let a = addAttachments([], [img('A.PNG'), img('B.PNG'), img('C.PNG')]);
  a = clearAttachments();
  assert.deepEqual(a, []);
});

// 4. 上传多个文件 → 删除一个
test('上传3个文件 → 删第1个 → 剩2个', () => {
  let a = addAttachments([], [file('简历.md'), file('笔记.md'), file('配置.json')]);
  a = removeAttachment(a, 0);
  assert.deepEqual(names(a), ['笔记.md', '配置.json']);
  assert.equal(attachmentRefs(a), '@"笔记.md" @"配置.json"');
});

// 5. 上传多个文件 → 全部删除
test('上传3个文件 → 清空全部 → 空', () => {
  let a = addAttachments([], [file('a.md'), file('b.md'), file('c.md')]);
  a = clearAttachments();
  assert.deepEqual(a, []);
});

// 6. 同时粘贴图片和文件 → 混合增删
test('图片+文件混合 → 删中间 → 引用格式仍正确', () => {
  let a = addAttachments([], [img('IMG_1.PNG'), file('简历.md'), img('IMG_2.PNG'), file('数据.csv')]);
  assert.equal(attachmentRefs(a), '@image#1:IMG_1.PNG @"简历.md" @image#2:IMG_2.PNG @"数据.csv"');
  a = removeAttachment(a, 1); // 删掉简历.md
  assert.deepEqual(names(a), ['IMG_1.PNG', 'IMG_2.PNG', '数据.csv']);
  assert.equal(attachmentRefs(a), '@image#1:IMG_1.PNG @image#2:IMG_2.PNG @"数据.csv"');
  a = removeAttachment(a, 0); // 再删第一张图
  assert.equal(attachmentRefs(a), '@image#1:IMG_2.PNG @"数据.csv"');
});

// 附加：重复粘贴同一张图去重、上限10个、越界删除不崩
test('重复粘贴同名同大小 → 去重', () => {
  let a = addAttachments([], [img('A.PNG')]);
  a = addAttachments(a, [img('A.PNG')]);
  assert.equal(a.length, 1);
});

test('超过10个 → 截断为10', () => {
  const many = Array.from({ length: 15 }, (_, i) => file(`f${i}.md`));
  const a = addAttachments([], many);
  assert.equal(a.length, 10);
});

test('越界删除(-1 / 99)不崩溃', () => {
  const a = [img('A.PNG')];
  assert.equal(removeAttachment(a, -1), a);
  assert.equal(removeAttachment(a, 99), a);
});

// 回归：IDE 右键「添加到 Paw 对话」的 chip 只显示文件名，不显示整条相对路径
test('回归：chip 只显示文件名，不显示路径', () => {
  assert.equal(
    chipLabel('tax-off-incomecalcalcdraft-api/src/main/java/com/inspur/gs/tax/incomecalcalc/draft/api/entity/TaxjssjgsresultEntity.java'),
    'TaxjssjgsresultEntity.java');
  // 代码片段：行号范围要保留
  assert.equal(chipLabel('src/main/java/com/foo/Bar.java:36-42'), 'Bar.java:36-42');
  // 文件夹：保留尾斜杠
  assert.equal(chipLabel('src/main/java/com/foo/'), 'foo/');
  // Windows 路径
  assert.equal(chipLabel('src\\main\\Foo.java'), 'Foo.java');
  // 本来就没有路径的（粘贴/上传的普通附件）原样返回
  assert.equal(chipLabel('简历.md'), '简历.md');
  assert.equal(chipLabel(''), '');
});

test('长文本粘贴折叠：多行/超长文本自动封装为 [粘贴文本] chip，短文本与草稿引用不折叠', () => {
  assert.equal(shouldCollapsePastedText('hello world'), false);
  assert.equal(shouldCollapsePastedText('a\nb\nc\nd\ne'), false, '5 行不折叠');
  assert.equal(shouldCollapsePastedText('1\n2\n3\n4\n5\n6'), true, '6 行折叠');
  assert.equal(shouldCollapsePastedText('x'.repeat(300)), true, '300 字符折叠');
  assert.equal(shouldCollapsePastedText('1\n2\n3\n4\n5\n@"a.ts"'), false, '含附件引用的草稿不折叠');
  assert.equal(shouldCollapsePastedText('1\n2\n3\n4\n5\n6', MAX_ATTACHMENTS), false, '附件已满时不折叠');

  const first = createPastedTextAttachment('line1\nline2\nline3\nline4\nline5\nline6', []);
  assert.equal(isPastedTextAttachment(first), true);
  assert.equal(first.name, '粘贴文本 (6行)');
  assert.equal(first.kind, 'file');
  assert.equal(first.content, 'line1\nline2\nline3\nline4\nline5\nline6');

  const second = createPastedTextAttachment('x'.repeat(320), [first]);
  assert.equal(second.name, '粘贴文本 #2 (320字)');
});

test('回归：队列展示文本剥离已渲染成 chip 的附件占位符，不再出现 @"image.png" 重复展示', () => {
  const atts = [img('image.png', 100), img('image.png', 200), img('image.png', 300)];
  assert.equal(
    stripAttachmentPlaceholdersForDisplay('@"image.png"@"image.png"@"image.png"页面没生效，然后算税详情页', atts),
    '页面没生效，然后算税详情页',
  );
  // 只有附件没有正文时返回空串，避免留出空白文本节点
  assert.equal(stripAttachmentPlaceholdersForDisplay('@"image.png"', [img('image.png', 100)]), '');
  // 未匹配到附件的普通文本保持原样
  assert.equal(stripAttachmentPlaceholdersForDisplay('普通文字', []), '普通文字');
});

console.log(`\n${pass} 通过`);

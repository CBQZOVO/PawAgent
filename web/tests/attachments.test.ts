// 附件增删状态管理测试——覆盖粘贴/上传图片的删除、多文件删除、混合增删。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { splitAttachmentPlaceholders, type Attachment, type ViewMessage } from '@paw/shared';
import { toChatMessages } from '../src/lib/store.js';
import {
  buildUserMessageCopyPayload,
  clearComposerClipboardForTest,
  collectSelectedAttachments,
  PAW_COMPOSER_CLIPBOARD_MIME,
  resolveComposerClipboard,
  saveComposerClipboard,
} from '../src/lib/composer-clipboard.js';
import {
  addAttachments,
  attachmentRefs,
  chipLabel,
  clearAttachments,
  createDbContextAttachment,
  createPastedTextAttachment,
  DB_CONTEXT_MIME,
  isDbContextAttachment,
  inlineMediaSrc,
  isPastedTextAttachment,
  MAX_ATTACHMENTS,
  removeAttachment,
  shouldCollapsePastedText,
  stripAttachmentPlaceholdersForDisplay,
  switchSessionDraft,
  type SessionDraft,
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
    chipLabel('order-billing-api/src/main/java/com/example/order/billing/api/entity/OrderSummaryEntity.java'),
    'OrderSummaryEntity.java');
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

test('数据库发送到 Paw：生成专用数据库 chip（text/x-db-context）并附带查询结果', () => {
  const first = createDbContextAttachment({
    label: '查询结果 · pg_prod/users (12行)',
    content: '# 数据库 SQL 与查询结果\n```sql\nSELECT * FROM users;\n```\n| id | name |\n| --- | --- |\n| 1 | alice |',
  }, []);
  assert.equal(isDbContextAttachment(first), true);
  assert.equal(first.mime, DB_CONTEXT_MIME);
  assert.equal(first.kind, 'file');
  assert.equal(first.name, '查询结果 · pg_prod·users (12行)', '斜杠应归一化为中点，避免被 chipLabel 当路径截断');
  assert.match(first.content, /alice/);

  // 同名再次发送自动递增序号，不覆盖已有 chip
  const dup = createDbContextAttachment({ label: '查询结果 · pg_prod/users (12行)', content: 'SELECT 2;' }, [first]);
  assert.equal(dup.name, '查询结果 · pg_prod·users (12行) #2');
});

test('回归：队列展示文本剥离已渲染成 chip 的附件占位符，不再出现 @"image.png" 重复展示', () => {
  const atts = [img('image.png', 100), img('image.png', 200), img('image.png', 300)];
  assert.equal(
    stripAttachmentPlaceholdersForDisplay('@"image.png"@"image.png"@"image.png"页面没生效，然后订单详情页', atts),
    '页面没生效，然后订单详情页',
  );
  // 只有附件没有正文时返回空串，避免留出空白文本节点
  assert.equal(stripAttachmentPlaceholdersForDisplay('@"image.png"', [img('image.png', 100)]), '');
  // 未匹配到附件的普通文本保持原样
  assert.equal(stripAttachmentPlaceholdersForDisplay('普通文字', []), '普通文字');
});

test('回归：粘贴图片或文件后切换会话再切回，附件与占位符均保留且可还原为芯片而非纯文本', () => {
  const drafts = new Map<string, SessionDraft>();
  const pastedImg = img('image.png', 2048);
  const pastedFile = file('SKILL.md', 1024);

  // 1. 会话 A 粘贴图片与文件，切到会话 B：B 不应带入 A 的附件
  const toB = switchSessionDraft(drafts, 'session-a', 'session-b', {
    text: '@"image.png" @"SKILL.md" 帮我看一下',
    attachments: [pastedImg, pastedFile],
    skillIds: ['paw-doc'],
    referencedSessions: [{ sessionId: 'session-ref', title: '参考会话' }],
    connectionCode: 'demo_api',
  });
  assert.equal(toB.text, '');
  assert.deepEqual(toB.attachments, []);
  assert.deepEqual(toB.skillIds, []);
  assert.deepEqual(toB.referencedSessions, []);
  assert.equal(toB.connectionCode, null);

  // 2. 从会话 B（无输入）切回会话 A：完整恢复文本、附件与其他待发送状态
  const backToA = switchSessionDraft(drafts, 'session-b', 'session-a', toB);
  assert.equal(backToA.text, '@"image.png" @"SKILL.md" 帮我看一下');
  assert.deepEqual(names(backToA.attachments), ['image.png', 'SKILL.md']);
  assert.deepEqual(backToA.skillIds, ['paw-doc']);
  assert.deepEqual(backToA.referencedSessions, [{ sessionId: 'session-ref', title: '参考会话' }]);
  assert.equal(backToA.connectionCode, 'demo_api');
  assert.equal(drafts.has('session-b'), false, '空草稿不留脏记录');

  // 3. 验证恢复后的文本 + 附件能被编辑器正确解析为 chip，而不是退化为纯文本 @"image.png"
  const segs = splitAttachmentPlaceholders(backToA.text, backToA.attachments);
  assert.ok(segs, '应成功匹配附件占位符');
  const attSegs = segs.filter((s) => s.kind === 'chip');
  assert.deepEqual(attSegs.map((s) => s.att.name), ['image.png', 'SKILL.md']);
});

test('回归：inlineMediaSrc 支持已落盘的 /api/attachments/... 轻量 URL', () => {
  assert.equal(
    inlineMediaSrc('/api/attachments/s1/abcdef123456-shot.png', 'image/png'),
    '/api/attachments/s1/abcdef123456-shot.png',
  );
  assert.equal(inlineMediaSrc('data:image/png;base64,AAA', 'image/png'), 'data:image/png;base64,AAA');
  assert.equal(inlineMediaSrc('AAAA', 'image/png'), 'data:image/png;base64,AAAA');
});

test('回归：跨会话全选剪切/复制含同名图片与 HAR 附件的草稿，粘贴到新会话应还原为内联芯片而非退化成纯文本', () => {
  clearComposerClipboardForTest();
  const shot1: Attachment = { name: 'image.png', size: 1200, mime: 'image/png', content: 'data:image/png;base64,AAA', kind: 'image' };
  const shot2: Attachment = { name: 'image.png', size: 2400, mime: 'image/png', content: 'data:image/png;base64,BBB', kind: 'image' };
  const har1: Attachment = { name: '20261212-202459-localhost.har', size: 4100, mime: 'application/json', content: '{"log":{}}', kind: 'file' };
  const har2: Attachment = { name: '20261212-202526-localhost.har', size: 5200, mime: 'application/json', content: '{"log":{"v":2}}', kind: 'file' };
  const draft = '还有@"image.png"@"image.png"两个页面问题。@"20261212-202459-localhost.har"\n@"20261212-202526-localhost.har"';

  // 1. 选区提取：同名图片按 size 精准区分，顺序不串台
  const picked = collectSelectedAttachments(
    [
      { name: 'image.png', size: 1200 },
      { name: 'image.png', size: 2400 },
      { name: '20261212-202459-localhost.har', size: 4100 },
      { name: '20261212-202526-localhost.har', size: 5200 },
    ],
    [shot1, shot2, har1, har2],
  );
  assert.deepEqual(picked.map((a) => a.content), [shot1.content, shot2.content, har1.content, har2.content]);

  // 2. 写入模块级剪贴板快照并在新会话（无现有附件）通过自定义 MIME ID 还原
  const clipId = saveComposerClipboard(draft, picked);
  const byId = resolveComposerClipboard(clipId, draft);
  assert.equal(byId.length, 4);
  const segs = splitAttachmentPlaceholders(draft, byId);
  assert.ok(segs, '跨会话粘贴应完整解析出全部内联附件芯片');
  const chips = segs.filter((s) => s.kind === 'chip').map((s) => s.att);
  assert.deepEqual(chips.map((a) => a.content), [shot1.content, shot2.content, har1.content, har2.content]);

  // 3. 若自定义 MIME 被剥离，文本完全一致时也能兜底还原；但外部复制的无关文本绝不误带入旧附件
  assert.equal(resolveComposerClipboard('', draft).length, 4);
  assert.equal(resolveComposerClipboard('', '在外部复制的普通文本 @"image.png"').length, 0);

  // 4. UI 接线校验：ComposerEditor 必须处理 copy/cut/paste 并读写自定义剪贴板 MIME
  const editorSrc = readFileSync(fileURLToPath(new URL('../src/components/composer/ComposerEditor.tsx', import.meta.url)), 'utf-8');
  assert.match(editorSrc, /\bcopy\(v,\s*e\)/);
  assert.match(editorSrc, /\bcut\(v,\s*e\)/);
  assert.match(editorSrc, /PAW_COMPOSER_CLIPBOARD_MIME/);
  assert.ok(PAW_COMPOSER_CLIPBOARD_MIME);
  clearComposerClipboardForTest();
});

test('回归：历史用户消息拖入文件夹附件后，后续轮次 toChatMessages 保留真实 localPath，不退化成裸 @"leqi"', () => {
  const folderAtt: Attachment = {
    name: 'leqi',
    content: '[文件夹附件：leqi]',
    size: 0,
    mime: 'inode/directory',
    kind: 'file',
    localPath: '/Users/demo/Workspaces/02-midware/leqi',
  };
  const msgs: ViewMessage[] = [
    {
      id: 'u1',
      role: 'user',
      ts: 1,
      content: [{ type: 'text', text: '趁环境还在启动@"leqi"你研究一下这个' }],
      attachments: [folderAtt],
    },
    {
      id: 'a1',
      role: 'assistant',
      ts: 2,
      stopped: true,
      content: [{ type: 'text', text: '先看一下结构' }],
    },
    {
      id: 'u2',
      role: 'user',
      ts: 3,
      content: [{ type: 'text', text: '别动人家的接口' }],
    },
  ];
  const chat = toChatMessages(msgs);
  assert.equal(chat[0].role, 'user');
  assert.match(chat[0].content, /@"\/Users\/demo\/Workspaces\/02-midware\/leqi"（文件夹）/, '历史轮次必须带出文件夹真实路径');
  assert.ok(!chat[0].content.includes('@"leqi"'), '不应退化为无路径的裸 @"leqi"');

  // 最后一条 user 消息仍保留原占位符，交由服务端 composeChatMessages 原位展开完整 <folder> 块
  const singleTurn = toChatMessages([msgs[0]]);
  assert.equal(singleTurn[0].content, '趁环境还在启动@"leqi"你研究一下这个');
});

test('回归：气泡里复制带图片的消息，粘贴到输入框应还原为图片芯片而非只剩 @image', () => {
  clearComposerClipboardForTest();
  const shot1: Attachment = { name: 'image.png', size: 1200, mime: 'image/png', content: 'data:image/png;base64,AAA', kind: 'image' };
  const shot2: Attachment = { name: 'image.png', size: 2400, mime: 'image/png', content: 'data:image/png;base64,BBB', kind: 'image' };

  // 场景 1：旧消息或无内联占位符的消息，复制时应补全为 @"image.png" 而不是 @image:image.png
  const payload = buildUserMessageCopyPayload('看下这两张图', [shot1, shot2], ['ui-review']);
  assert.ok(!payload.text.includes('@image:'), '图片占位符不应再输出 @image: 前缀');
  assert.match(payload.text, /@"image\.png" @"image\.png"/);
  assert.match(payload.text, /@skill:ui-review/);

  // 写入剪贴板快照后，即使目标输入框通过纯文本（无自定义 MIME）粘贴，也能还原全部图片芯片
  saveComposerClipboard(payload.text, payload.attachments);
  const restored = resolveComposerClipboard('', payload.text);
  assert.equal(restored.length, 2);
  const segs = splitAttachmentPlaceholders(payload.text, restored);
  assert.ok(segs);
  assert.deepEqual(
    segs.filter((s) => s.kind === 'chip').map((s) => s.att.content),
    [shot1.content, shot2.content],
  );

  // 场景 2：MessageRow 气泡复制必须接入 buildUserMessageCopyPayload 与 saveComposerClipboard
  const rowSrc = readFileSync(fileURLToPath(new URL('../src/components/MessageRow.tsx', import.meta.url)), 'utf-8');
  assert.match(rowSrc, /buildUserMessageCopyPayload/);
  assert.match(rowSrc, /saveComposerClipboard/);
  clearComposerClipboardForTest();
});

console.log(`\n${pass} 通过`);

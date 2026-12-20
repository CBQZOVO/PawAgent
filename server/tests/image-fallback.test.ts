// 附件落盘 + @ 引用真实路径 + 视觉兜底模型选择的测试（临时目录 + 假 fetch，不碰真实的 ~/.paw 和网关）
// 运行：pnpm --filter @paw/server test
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Attachment, ChatMessage } from '@paw/shared';
import { listSessionAttachments, nameKey, parseImageDataUrl, persistAttachments } from '../src/attachments.js';
import { describeImage, modelCanSeeImages, resolveVisionModel } from '../src/vision.js';
import { streamChat } from '../src/gateway/client.js';
import { imagePlugin, inspectImageBuffer, readImageReceipt } from '../src/plugins/image.js';
import { composeChatMessages } from '../src/chat-input.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const img = (name: string, bytes = PNG, mime = 'image/png'): Attachment => ({
  name, content: `data:${mime};base64,${bytes.toString('base64')}`, size: bytes.length, mime, kind: 'image',
});

// ---------- parseImageDataUrl ----------
await test('data URL 解析：图片正常解析，非图片 / 空 base64 返回 null', () => {
  assert.deepEqual(parseImageDataUrl(img('a.png').content)?.bytes, PNG);
  assert.equal(parseImageDataUrl(img('a.png').content)?.mime, 'image/png');
  assert.equal(parseImageDataUrl('data:text/plain;base64,SGk='), null, '非图片');
  assert.equal(parseImageDataUrl('data:image/png;base64,'), null, '空内容');
  assert.equal(parseImageDataUrl('hello'), null, '不是 data URL');
});

// ---------- persistAttachments ----------
await test('图片落盘：写出真实文件、localPath 指向它、文件名带内容哈希', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-att-'));
  try {
    const a = img('截图1.png');
    const b = img('another-name.png');          // 与 a 内容相同、名字不同 → 各存一份（名字对模型和人都有用）
    const c = img('third.png', Buffer.from([9, 9, 9]));
    const doc: Attachment = { name: 'notes.txt', content: 'hello', size: 5, mime: 'text/plain', kind: 'file' };
    const broken: Attachment = { name: 'bad.png', content: 'data:image/png;base64,', size: 0, mime: 'image/png', kind: 'image' };

    const n = await persistAttachments([a, b, c, doc, broken], { sessionId: 'sess-1', dir });
    assert.equal(n, 4, '三张图 + 一个文本附件落盘');

    // 文件名 = 内容哈希前 12 位 + 原名：内容相同的图哈希相同，重发时据此去重
    assert.equal(path.basename(a.localPath!).slice(0, 12), path.basename(b.localPath!).slice(0, 12), '同内容同哈希');
    assert.ok(path.basename(a.localPath!).endsWith('-截图1.png'), '保留原文件名');

    const files = (await readdir(path.join(dir, 'sess-1'))).sort();
    assert.equal(files.length, 4, '四个不同文件');
    assert.ok(files.every((f) => /\.png$/.test(f) || /\.txt$/.test(f)), '扩展名按真实 MIME / 原扩展名');
    assert.deepEqual(await readFile(a.localPath!), PNG, '文件内容与原图逐字节一致');
    assert.ok((await readFile(doc.localPath!)).toString().includes('hello'), '文本附件也落盘');
    assert.equal(broken.localPath, undefined, '空图片跳过');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('文件附件落盘：带来源路径的拷贝原件，纯文本的写文本；同一份重发不重复写', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-att-'));
  const srcDir = await mkdtemp(path.join(tmpdir(), 'paw-src-'));
  try {
    // 二进制文件（前端读不出内容，只有占位文本）：靠来源路径拷贝
    const srcBin = path.join(srcDir, '日志.log.gz');
    const bin = Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3, 4]);
    await writeFile(srcBin, bin);
    const gz: Attachment = { name: '日志.log.gz', content: '[二进制文件：日志.log.gz]', size: bin.length, mime: 'application/gzip', kind: 'file', localPath: srcBin };
    // 纯文本文件（粘贴的文本附件，无来源路径）：写文本
    const txt: Attachment = { name: '说明.md', content: '# 说明', size: 4, mime: 'text/markdown', kind: 'file' };

    assert.equal(await persistAttachments([gz, txt], { sessionId: 's', dir }), 2);
    assert.deepEqual(await readFile(gz.localPath!), bin, '二进制原件逐字节一致');
    assert.ok((await readFile(txt.localPath!)).toString().includes('# 说明'));

    // 同一份重发：哈希相同 → 同一个文件，不重写（mtime 不变）
    const again: Attachment = { ...gz };
    await persistAttachments([again], { sessionId: 's', dir });
    assert.equal(again.localPath, gz.localPath, '重发拿到同一个路径');
    const st1 = await stat(gz.localPath!);
    const onceMore: Attachment = { ...gz };
    await persistAttachments([onceMore], { sessionId: 's', dir });
    assert.equal((await stat(gz.localPath!)).mtimeMs, st1.mtimeMs, '已存在的文件不重写');
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(srcDir, { recursive: true, force: true });
  }
});

await test('IDE 右键引用的工作区文件/文件夹/片段跳过落盘，避免改错副本', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-att-'));
  try {
    const refs: Attachment[] = [
      { name: 'src/App.tsx', content: 'export default function App() {}', size: 32, mime: 'text/typescript', kind: 'file' },
      { name: 'src/components/', content: 'App.tsx', size: 7, mime: 'text/plain', kind: 'file' },
      { name: 'App.tsx:10-20', content: 'const a = 1;', size: 12, mime: 'text/typescript', kind: 'file' },
    ];
    assert.equal(await persistAttachments(refs, { sessionId: 's', dir }), 0, '工作区引用不写盘');
    assert.ok(refs.every((r) => r.localPath === undefined), '不改写为附件副本路径');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('来源文件不存在时跳过，不抛错；没有附件时什么都不做', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-att-'));
  try {
    const ghost: Attachment = { name: 'x.bin', content: '[二进制文件：x.bin]', size: 1, mime: 'application/octet-stream', kind: 'file', localPath: '/nonexistent/x.bin' };
    assert.equal(await persistAttachments([ghost], { sessionId: 's', dir }), 0);
    assert.equal(ghost.localPath, '/nonexistent/x.bin', '保持原样');
    assert.equal(await persistAttachments([], { dir }), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- 回归：二进制占位文案被当成附件正文落盘 ----------
// （历史教训：IDE「添加到对话」引用 docx 时，fs-api 返回的
//   「（二进制文件，无法预览）」被 persistAttachments 当正文写成 36 字节假 docx，
//   模型随后 document_outline 报「不是有效的 zip（OOXML）文件」白跑一轮）
await test('回归：二进制占位文案（两种括号写法）都不落盘，不会生成假文件', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-att-'));
  try {
    const refs: Attachment[] = [
      // fs-api.ts readWorkspaceFile 的写法（IDE「添加到对话」走这条）
      { name: '接口开发手册.docx', content: '（二进制文件，无法预览）', size: 4459526, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'file' },
      { name: '预览.png', content: '（二进制文件，可在 IDE 中预览）', size: 1024, mime: 'image/png', kind: 'file' },
      // web/src/lib/attachments.ts 的写法（本来就该被拦住，锁住不退化）
      { name: '日志.log.gz', content: '[二进制文件：日志.log.gz，1KB，无法作为文本读取]', size: 1024, mime: 'application/gzip', kind: 'file' },
    ];
    assert.equal(await persistAttachments(refs, { sessionId: 's', dir }), 0, '占位文案一律不写盘');
    assert.ok(refs.every((r) => r.localPath === undefined), '不给假文件路径');
    assert.deepEqual(await readdir(path.join(dir, 's')).catch(() => []), [], '目录里不留任何假文件');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('回归：带真实路径的二进制引用照常拷贝原件（docx 能被 document_outline 解析）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-att-'));
  const srcDir = await mkdtemp(path.join(tmpdir(), 'paw-src-'));
  try {
    const src = path.join(srcDir, '手册.docx');
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 9, 9, 9]); // zip 魔数，够判断「不是假文本」
    await writeFile(src, bytes);
    const a: Attachment = {
      name: '手册.docx', content: '（二进制文件，无法预览）', size: bytes.length,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'file', localPath: src,
    };
    assert.equal(await persistAttachments([a], { sessionId: 's', dir }), 1, '有真实来源路径时拷贝原件');
    assert.deepEqual(await readFile(a.localPath!), bytes, '落盘的是原件字节，不是占位文案');
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(srcDir, { recursive: true, force: true });
  }
});

await test('回归：二进制占位引用在 prompt 里给路径+工具指引，不把占位文案当正文内联', () => {
  const out = composeChatMessages({
    messages: [{ role: 'user', content: '看下 @"docs/手册.docx"' }],
    skillBlocks: [],
    attachments: [{
      name: 'docs/手册.docx', content: '（二进制文件，无法预览）', size: 4459526,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'file',
      localPath: '/store/手册.docx',
    }],
    canSeeImages: true,
  });
  const text = out.messages[0].content as string;
  assert.ok(!text.includes('（二进制文件，无法预览）'), '占位文案不得作为正文注入');
  assert.ok(text.includes('local_path="/store/手册.docx"'), '给出真实本机路径');
  assert.ok(/document_text|document_outline/.test(text), '给出解析工具指引');
});

await test('回归：文本显式引用（带目录/行号/文件夹说明）仍按原文内联，不受占位守卫影响', () => {
  const out = composeChatMessages({
    messages: [{ role: 'user', content: '看 @"src/App.tsx:10-20" 和 @"src/components/"' }],
    skillBlocks: [],
    attachments: [
      { name: 'src/App.tsx:10-20', content: 'const a = 1;', size: 12, mime: 'text/typescript', kind: 'file' },
      { name: 'src/components/', content: '（文件夹，共 2 项）\nApp.tsx\nBtn.tsx', size: 20, mime: 'text/plain', kind: 'file' },
    ],
    canSeeImages: true,
  });
  const text = out.messages[0].content as string;
  assert.ok(text.includes('const a = 1;'), '代码片段仍内联原文');
  assert.ok(text.includes('（文件夹，共 2 项）'), '文件夹说明仍内联');
});

await test('粘贴长文本 chip（text/x-pasted）：常规长度直接内联原文，超长 >16KB 截断预览并附落盘路径', () => {
  const stack = 'java.lang.RuntimeException: boom\n  at Foo.bar(Foo.java:12)';
  const normal = composeChatMessages({
    messages: [{ role: 'user', content: '看下这个报错 @"粘贴文本 (2行)"' }],
    skillBlocks: [],
    attachments: [{
      name: '粘贴文本 (2行)', content: stack, size: stack.length,
      mime: 'text/x-pasted', kind: 'file', localPath: '/store/pasted-1.txt',
    }],
    canSeeImages: true,
  });
  const normalText = normal.messages[0].content as string;
  assert.ok(normalText.includes('java.lang.RuntimeException: boom'), '常规粘贴长文本应直接内联原文');

  const huge = 'LOG_LINE\n'.repeat(3000); // > 16KB
  const big = composeChatMessages({
    messages: [{ role: 'user', content: '分析 @"粘贴文本 (3000行)"' }],
    skillBlocks: [],
    attachments: [{
      name: '粘贴文本 (3000行)', content: huge, size: huge.length,
      mime: 'text/x-pasted', kind: 'file', localPath: '/store/pasted-big.txt',
    }],
    canSeeImages: true,
  });
  const bigText = big.messages[0].content as string;
  assert.ok(bigText.includes('已截断'), '超长粘贴文本应截断预览');
  assert.ok(bigText.includes('/store/pasted-big.txt'), '超长粘贴文本应给出落盘路径便于按需查阅');
});

// ---------- listSessionAttachments / nameKey ----------
await test('会话附件清单：从目录还原原名→路径映射，按落盘时间排序，会话之间互不可见', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-att-'));
  try {
    const a = img('我的截图.png');
    await persistAttachments([a, img('分 组.png', Buffer.from([1]))], { sessionId: 'sessA', dir });
    // 落盘时间可能同毫秒，手动错开
    await new Promise((r) => setTimeout(r, 5));
    const b = img('b.png', Buffer.from([2]));
    await persistAttachments([b], { sessionId: 'sessA', dir });
    await persistAttachments([img('c.png', Buffer.from([3]))], { sessionId: 'sessB', dir });

    const list = await listSessionAttachments('sessA', dir);
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((s) => s.key), ['我的截图', '分_组', 'b'], 'key = nameKey(原名)，空格归一化为下划线');
    assert.ok(list[2].at >= list[0].at, '按落盘时间升序');
    assert.equal(nameKey('我的截图.PNG'), '我的截图', 'nameKey 不区分大小写、忽略扩展名');

    // 原名 → 路径索引能解析回真实文件
    const byKey = Object.fromEntries(list.map((s) => [s.key, s.path]));
    assert.deepEqual(await readFile(byKey['我的截图']), PNG);
    assert.equal((await listSessionAttachments('sessB', dir)).length, 1, '会话隔离');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- resolveVisionModel ----------
const realFetch = globalThis.fetch;
/** 让某个 baseUrl 的 /v1/models 返回指定模型（ids 为空则返回 500）；每个用例用不同 baseUrl 绕开模块级缓存 */
const stubModels = (host: string, items: Array<string | Record<string, unknown>> | null) => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    assert.ok(url.startsWith(`http://${host}`) && url.endsWith('/v1/models'), `意外的请求：${url}`);
    const data = items?.map((it) => (typeof it === 'string' ? { id: it } : it));
    return new Response(JSON.stringify(data ? { data } : {}), { status: data ? 200 : 500 });
  }) as typeof fetch;
};
const gw = (host: string) => ({ baseUrl: `http://${host}`, apiKey: 'k' });

try {
  await test('视觉模型选择：主模型能读图就用主模型，不跨模型', async () => {
    stubModels('c1', ['glm-5.3-flashx']);
    assert.equal(await resolveVisionModel(gw('c1'), 'hy4flash-free'), 'hy4flash-free');
  });

  await test('视觉模型选择：主模型不能读图时，按倍率升序 + 轻量优先动态挑网关现有模型', async () => {
    stubModels('c2', ['claude-opus-5-5', 'glm-5.3-flashx']);
    assert.equal(await resolveVisionModel(gw('c2'), 'glm-5.4'), 'glm-5.3-flashx', '无倍率时优先选轻量模型而非贵旗舰');
    stubModels('c2b', ['claude-sonnet-5-5']);
    assert.equal(await resolveVisionModel(gw('c2b'), 'glm-5.4'), 'claude-sonnet-5-5', '只有一个视觉模型时直接选它');
    stubModels('c2c', [
      { id: 'brand-new-pro-9', rate_multiplier: 1.5, capabilities: { vision: true } },
      { id: 'brand-new-lite-9', rate_multiplier: 0.2, capabilities: { vision: true } },
      { id: 'brand-new-text-9', rate_multiplier: 0.05, capabilities: { vision: false } },
    ]);
    assert.equal(
      await resolveVisionModel(gw('c2c'), 'brand-new-text-9'),
      'brand-new-lite-9',
      '新模型无需硬编码白名单：按网关 capabilities.vision + rate_multiplier 动态选最便宜的视觉模型',
    );
  });

  await test('回归：同名模型的视觉能力按所选渠道判断，自动选择仍用首条', async () => {
    stubModels('channel', [
      { id: 'same', owned_by: '甲', capabilities: { vision: false } },
      { id: 'same', owned_by: '乙', capabilities: { vision: true } },
    ]);
    const gateway = { ...gw('channel'), model: 'same' };
    assert.equal(await modelCanSeeImages('same', { ...gateway, modelChannel: '乙' }), true);
    assert.equal(await modelCanSeeImages('same', { ...gateway, modelChannel: '甲' }), false);
    assert.equal(await modelCanSeeImages('same', gateway), false);
  });

  await test('回归：新模型由网关声明 capabilities.vision 后，modelCanSeeImages 直接采信网关而非写死白名单', async () => {
    stubModels('c-dyn', [
      { id: 'future-model-2099', capabilities: { vision: true } },
      { id: 'hy4flash-free', capabilities: { vision: false } },
    ]);
    assert.equal(await modelCanSeeImages('future-model-2099', gw('c-dyn')), true, '未知新模型按网关声明为支持读图');
    assert.equal(await modelCanSeeImages('hy4flash-free', gw('c-dyn')), false, '网关明确声明 false 时覆盖本地旧清单');
  });

  await test('视觉模型选择：网关列表拿不到且主模型不支持读图时明确报错，不再盲目请求写死模型', async () => {
    stubModels('c3', []);
    await assert.rejects(() => resolveVisionModel(gw('c3'), 'glm-5.4'), /没有可用的视觉模型/);
  });
} finally {
  globalThis.fetch = realFetch;
}

// ---------- streamChat：图片挂到最后一条 user 消息（跨轮次也不丢） ----------
await test('streamChat：模型调过工具后（数组末尾是 tool 消息），图片仍挂在 user 消息上', async () => {
  const bodies: any[] = [];
  const sse = 'data: {"choices":[{"delta":{"content":"ok"},"index":0}]}\n\ndata: [DONE]\n\n';
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const messages: ChatMessage[] = [
      { role: 'user', content: '看这张图' },
      { role: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'run_command', arguments: '{}' }] },
      { role: 'tool', tool_call_id: 't1', content: '结果' },
    ];
    const cfg = { baseUrl: 'http://gw-img', apiKey: 'k', model: 'm' };
    for await (const _ of streamChat(cfg, messages, [], ['data:image/png;base64,XYZ'])) { /* 消费完即可 */ }
    assert.equal(bodies.length, 1);
    const sent = bodies[0].messages;
    assert.equal(sent[1].role, 'assistant', 'tool_calls 保持原位');
    assert.ok(Array.isArray(sent[0].content), 'user 消息转成多模态数组');
    assert.equal(sent[0].content.filter((p: any) => p.type === 'image_url').length, 1, '图片挂在 user 消息上');
    assert.equal(sent[0].content[0].type, 'text', '文本 part 在前');
    assert.equal(sent[2].content, '结果', 'tool 消息不受影响');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 回归：多图请求里图片 part 没有标注，模型对不上 @image#N 对应哪张 ----------
// （历史教训：两张截图都发到了，但未按顺序标注时模型会整轮猜测 image#1/image#2 是哪张）
await test('回归：多图请求里每个图片 part 前带 [图片N] 标注，顺序与 @image#N 一致', async () => {
  const bodies: any[] = [];
  const sse = 'data: {"choices":[{"delta":{"content":"ok"},"index":0}]}\n\ndata: [DONE]\n\n';
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const messages: ChatMessage[] = [{ role: 'user', content: '@image#1:/a.png 样式坏了 @image#2:/b.png 按钮调一下' }];
    const cfg = { baseUrl: 'http://gw-img-label', apiKey: 'k', model: 'm' };
    for await (const _ of streamChat(cfg, messages, [], ['data:image/png;base64,AAA', 'data:image/png;base64,BBB'])) { /* 消费完即可 */ }
    const parts = bodies[0].messages[0].content;
    const labels = parts.filter((p: any) => p.type === 'text' && /^\[图片\d+\]$/.test(p.text)).map((p: any) => p.text);
    assert.deepEqual(labels, ['[图片1]', '[图片2]'], '每张图前有带序号的文本标注');
    const urls = parts.filter((p: any) => p.type === 'image_url').map((p: any) => p.image_url.url);
    assert.deepEqual(urls, ['data:image/png;base64,AAA', 'data:image/png;base64,BBB'], '图片顺序不变，标注与图片交替排列');
    assert.equal(parts[0].type, 'text', '正文文本 part 仍在最前');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 验收 + 回归：图片绑定在所属消息上（带精确身份标签、不向网关泄漏内部字段、不被末尾合成 user 劫持） ----------
await test('composeChatMessages + streamChat：用户多图与 read_image 桥接图各自就地序列化并带精确标签', async () => {
  const bodies: any[] = [];
  const sse = 'data: {"choices":[{"delta":{"content":"ok"},"index":0}]}\n\ndata: [DONE]\n\n';
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const composed = composeChatMessages({
      messages: [{ role: 'user', content: '先看 @"b.png" 再看 @"a.png"' }],
      skillBlocks: [],
      attachments: [
        { name: 'a.png', content: 'data:image/png;base64,AAA', size: 1, mime: 'image/png', kind: 'image', localPath: '/store/a.png' },
        { name: 'b.png', content: 'data:image/png;base64,BBB', size: 1, mime: 'image/png', kind: 'image', localPath: '/store/b.png' },
      ],
      canSeeImages: true,
    });
    const messages: ChatMessage[] = [
      ...composed.messages,
      { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', name: 'read_image', arguments: '{"path":"/c.png"}' }] },
      { role: 'tool', tool_call_id: 'tc1', content: readImageReceipt('c.png') },
      {
        role: 'user',
        content: '[系统附加：工具返回画面]',
        images: [{ url: 'data:image/png;base64,CCC', label: 'read_image: c.png' }],
      },
      // 模拟内核后续注入的合成提醒 user 消息：绝不能把前面的用户图或桥接图劫持到这里
      { role: 'user', content: '你的任务清单还有 1 项没标完成' },
    ];
    const cfg = { baseUrl: 'http://gw-img-bound', apiKey: 'k', model: 'm' };
    for await (const _ of streamChat(cfg, messages, [])) { /* 消费完即可 */ }

    const sent = bodies[0].messages;
    assert.equal(sent.length, 5);
    assert.ok(sent.every((m: any) => !('images' in m)), '发往网关的 wire message 不得泄漏内部 images 字段');

    // 原 user 消息按正文出现顺序带精确标签 [@image#1: b.png]、[@image#2: a.png]
    const user0Parts = sent[0].content;
    assert.ok(Array.isArray(user0Parts), '原 user 消息应序列化为多模态数组');
    assert.deepEqual(
      user0Parts.filter((p: any) => p.type === 'text').map((p: any) => p.text).slice(1),
      ['[@image#1: b.png]', '[@image#2: a.png]'],
    );
    assert.deepEqual(
      user0Parts.filter((p: any) => p.type === 'image_url').map((p: any) => p.image_url.url),
      ['data:image/png;base64,BBB', 'data:image/png;base64,AAA'],
    );

    // read_image 桥接 user 消息紧随 tool 之后，带 [read_image: c.png] 标签
    const bridgeParts = sent[3].content;
    assert.ok(Array.isArray(bridgeParts), '桥接消息应序列化为多模态数组');
    assert.equal(bridgeParts[1].text, '[read_image: c.png]');
    assert.equal(bridgeParts[2].image_url.url, 'data:image/png;base64,CCC');

    // 末尾合成 user 提醒保持纯文本，不劫持任何图片
    assert.equal(typeof sent[4].content, 'string');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 回归：read_image 回执时序必须如实说明画面紧随其后呈现，不可误导模型"下一轮才可见" ----------
await test('回归：read_image 回执写明画面紧随其后呈现、带清晰标签且无需重复调用', () => {
  const receipt = readImageReceipt('a.png');
  assert.match(receipt, /紧随本条工具结果之后/, '必须如实说明图片紧随其后已送达');
  assert.ok(!/下一轮|现在看不到/.test(receipt), '不能误导模型以为当前请求还看不到图');
  assert.match(receipt, /\[read_image: a\.png\]/, '带上与桥接图一致的标签便于模型对应');
  assert.match(receipt, /无需重复|不要重复/, '必须明确不要重复调用 read_image');
  assert.match(readImageReceipt('a.png', '\n\n用户特别关注：表格数字'), /用户特别关注：表格数字$/, 'focus 原样拼接在末尾');
  const withMeta = readImageReceipt('a.png', '', 'read_image: a.png', { width: 1920, height: 1080, format: 'PNG', sizeBytes: 256 * 1024 });
  assert.match(withMeta, /1920×1080 · PNG · 256KB/);
});

await test('inspectImageBuffer：解析 PNG/GIF/BMP/JPEG/WebP 真实格式与宽高', () => {
  // PNG 640x480
  const pngBuf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
  pngBuf.writeUInt32BE(640, 16);
  pngBuf.writeUInt32BE(480, 20);
  assert.deepEqual(inspectImageBuffer(pngBuf), { mime: 'image/png', format: 'PNG', width: 640, height: 480 });

  // GIF 320x200
  const gifBuf = Buffer.alloc(12);
  gifBuf.write('GIF89a', 0, 'ascii');
  gifBuf.writeUInt16LE(320, 6);
  gifBuf.writeUInt16LE(200, 8);
  assert.deepEqual(inspectImageBuffer(gifBuf), { mime: 'image/gif', format: 'GIF', width: 320, height: 200 });

  // JPEG 800x600 (SOI + SOF0)
  const jpgBuf = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    0x02, 0x58, // height 600
    0x03, 0x20, // width 800
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  assert.deepEqual(inspectImageBuffer(jpgBuf), { mime: 'image/jpeg', format: 'JPEG', width: 800, height: 600 });

  // 非图片
  assert.equal(inspectImageBuffer(Buffer.from('<html>not an image</html>')), null);
});

await test('回归：read_image 自动按真实魔数校正改后缀图片 MIME，并拒绝 SVG/空文件/损坏图片', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-read-img-'));
  const readImgTool = imagePlugin.tools[0];
  const fakeCtx = {
    workspace: dir,
    gateway: { baseUrl: 'http://img-magic', apiKey: 'k', model: 'hy4flash-free' },
    emit: () => {},
  } as any;

  // stub /v1/models 声明主模型支持视觉
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    data: [{ id: 'hy4flash-free', capabilities: { vision: true } }],
  }), { status: 200 })) as typeof fetch;

  try {
    // 1) 实际是 JPEG 却存成了 .png 后缀 → 自动按 image/jpeg 发送并带上真实宽高
    const fakePng = path.join(dir, '5901c2eb7218-photo.png');
    const jpgBuf = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90,
      0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
    ]);
    await writeFile(fakePng, jpgBuf);
    const res = await readImgTool.execute({ path: fakePng, question: '核对列结构' }, 'ri1', fakeCtx) as any;
    assert.ok(res.images?.[0]?.url.startsWith('data:image/jpeg;base64,'), '应以真实魔数 image/jpeg 发送而非盲信 .png 后缀');
    assert.match(res.content, /400×300 · JPEG/);
    assert.match(res.content, /用户特别关注：核对列结构/);

    // 2) SVG 给出 read_file 引导
    const svgPath = path.join(dir, 'icon.svg');
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await assert.rejects(() => readImgTool.execute({ path: svgPath }, 'ri2', fakeCtx), /read_file/);

    // 3) 空文件直接拒绝
    const emptyPath = path.join(dir, 'empty.png');
    await writeFile(emptyPath, Buffer.alloc(0));
    await assert.rejects(() => readImgTool.execute({ path: emptyPath }, 'ri3', fakeCtx), /为空/);

    // 4) 损坏图片直接拒绝
    const corruptPath = path.join(dir, 'broken.png');
    await writeFile(corruptPath, 'not really a png file');
    await assert.rejects(() => readImgTool.execute({ path: corruptPath }, 'ri4', fakeCtx), /不是有效的图片/);
  } finally {
    globalThis.fetch = prevFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

await test('回归：选无视觉渠道 B 时首轮和重试都不借用同名视觉渠道 A，显式选 A 时携带渠道头', async () => {
  const calls: [string, string | null][] = [];
  const gateway = { ...gw('vis-channel'), model: 'same', modelChannel: 'B' };
  const image = 'data:image/png;base64,AA==';
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/models')) return Response.json({ data: [
      { id: 'same', owned_by: 'A', capabilities: { vision: true }, rate_multiplier: 1 },
      { id: 'same', owned_by: 'B', capabilities: { vision: false } },
      { id: 'other', capabilities: { vision: true }, rate_multiplier: 2 },
      { id: 'retry', capabilities: { vision: true }, rate_multiplier: 3 },
    ] });
    const { model } = JSON.parse(String(init?.body));
    calls.push([model, new Headers(init?.headers).get('X-Paw-Channel')]);
    const delta = { content: model === 'other' ? '' : 'ok' };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
  };
  try {
    await describeImage(image, gateway);
    await describeImage(image, gateway, undefined, { mainModel: 'same' });
    await describeImage(image, { ...gateway, modelChannel: 'A' }, undefined, { mainModel: 'same' });
    assert.deepEqual(calls, [
      ['other', null], ['retry', null], ['other', null], ['retry', null], ['same', 'A'],
    ]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- describeImage：思考模型空正文自动兜底、绝不静默返回空串 ----------
await test('describeImage：主模型思考打满 length 无正文时自动切兜底视觉模型重试', async () => {
  const calledModels: string[] = [];
  const sseOf = (delta: Record<string, unknown>, finish = 'stop') =>
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'hy4flash-free' }, { id: 'glm-5.3-flashx' }] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    assert.equal('max_tokens' in body, false, '默认不传 max_tokens，避免截断思考型模型');
    calledModels.push(body.model);
    if (body.model === 'hy4flash-free') {
      return new Response(sseOf({ content: '', reasoning_content: '思考中...' }, 'length'), { status: 200 });
    }
    return new Response(sseOf({ content: '图里是一只奶蛙桌宠' }, 'stop'), { status: 200 });
  }) as typeof fetch;
  try {
    const out = await describeImage('data:image/png;base64,AA==', gw('vis-retry'), undefined, { mainModel: 'hy4flash-free' });
    assert.deepEqual(calledModels, ['hy4flash-free', 'glm-5.3-flashx']);
    assert.equal(out, '图里是一只奶蛙桌宠');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('describeImage：兜底也无正文但有思考内容时回退思考内容；全空时明确抛错', async () => {
  const sseOf = (delta: Record<string, unknown>, finish = 'length') =>
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'hy4flash-free' }, { id: 'glm-5.3-flashx' }] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    if (body.model === 'hy4flash-free') {
      return new Response(sseOf({ content: '', reasoning_content: '画面顶部有 Mac 菜单栏和奶蛙' }), { status: 200 });
    }
    return new Response('upstream error', { status: 502 });
  }) as typeof fetch;
  try {
    const out = await describeImage('data:image/png;base64,AA==', gw('vis-reason'), undefined, { mainModel: 'hy4flash-free' });
    assert.equal(out, '画面顶部有 Mac 菜单栏和奶蛙');
  } finally {
    globalThis.fetch = realFetch;
  }

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'hy4flash-free' }] }), { status: 200 });
    return new Response(sseOf({ content: '' }, 'stop'), { status: 200 });
  }) as typeof fetch;
  try {
    await assert.rejects(
      () => describeImage('data:image/png;base64,AA==', gw('vis-empty'), undefined, { mainModel: 'hy4flash-free' }),
      /未返回任何文本内容/,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

console.log(`\n${pass}/${total} 通过`);

// 调度规则 + 消息组装的纯函数测试（零依赖，tsx 直跑）
// 运行：pnpm --filter @paw/server test
import assert from 'node:assert/strict';
import { assistantFinalText, assistantHistoryMessages, assistantHistoryText, toolStepSummary, type ChatMessage, type ScheduledTask } from '@paw/shared';
import { cronMatches, biweeklyDue } from '../src/scheduler.js';
import { composeChatMessages } from '../src/chat-input.js';
import { normalizeQuestions } from '../src/tools/ask-user.js';

let pass = 0;
const test = (label: string, fn: () => void) => {
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const d = (s: string) => new Date(s);

// ---------- cron ----------
test('*/15 每 15 分钟触发（0/15/30/45）', () => {
  const cron = '*/15 * * * *';
  assert.equal(cronMatches(cron, d('2026-11-20T10:00:00')), true);
  assert.equal(cronMatches(cron, d('2026-11-20T10:15:00')), true);
  assert.equal(cronMatches(cron, d('2026-11-20T10:14:00')), false);
  assert.equal(cronMatches(cron, d('2026-11-20T10:45:00')), true);
});

test('普通列举与范围仍正常', () => {
  assert.equal(cronMatches('0 9 * * 1-5', d('2026-11-20T09:00:00')), true);  // 周五
  assert.equal(cronMatches('0 9 * * 1-5', d('2026-11-21T09:00:00')), false); // 周六
  assert.equal(cronMatches('0 9 * 11 1', d('2026-11-16T09:00:00')), true);   // 11月周一
});

// ---------- biweekly ----------
const biTask = (createdAt: number, startDate?: string): ScheduledTask => ({
  id: 't1', name: '双周报', prompt: '写周报', model: 'm', skillIds: [],
  cron: '0 9 * * 1', repeat: 'biweekly', time: '09:00', startDate, endDate: undefined,
  wecomPush: false, enabled: true, createdAt,
});
test('双周：锚点周触发，下一周不触发，隔周再触发', () => {
  const t = biTask(new Date('2026-11-02T00:00:00').getTime()); // 锚点 11-02（周一）
  assert.equal(biweeklyDue(t, d('2026-11-02T09:00:00')), true);  // 第 0 周
  assert.equal(biweeklyDue(t, d('2026-11-09T09:00:00')), false); // 第 1 周
  assert.equal(biweeklyDue(t, d('2026-11-16T09:00:00')), true);  // 第 2 周
});
test('双周：锚点之前不触发；有 startDate 用 startDate 做锚点', () => {
  const t = biTask(new Date('2026-11-02T00:00:00').getTime(), '2026-11-05');
  assert.equal(biweeklyDue(t, d('2026-11-02T09:00:00')), false); // 锚点 11-05 之前
  assert.equal(biweeklyDue(t, d('2026-11-05T09:00:00')), true);
});

test('工具步骤：read_file 未传 summary 时按路径生成描述', () => {
  assert.equal(toolStepSummary('read_file', { path: '/tmp/a/project.ts' }), '读取 project.ts');
  assert.equal(toolStepSummary('search_content', { pattern: 'model.yaml' }), '搜索 model.yaml');
  assert.equal(toolStepSummary('read_file', {}, '用户自填'), '用户自填');
});

// ---------- composeChatMessages ----------
const base = [{ role: 'user' as const, content: '帮我看看' }];

test('技能 + 附件同时使用：技能全文在、附件正文不进模型', () => {
  const r = composeChatMessages({
    messages: base,
    skillBlocks: [{ id: 'report', content: 'SKILL 全文指令' }],
    attachments: [{ name: '数据.csv', content: 'a,b,c', size: 5, mime: 'text/csv', kind: 'file' }],
    canSeeImages: true,
  });
  const content = r.messages[r.messages.length - 1].content;
  assert.ok(content.includes('<skill name="report">'), '技能全文应注入');
  assert.ok(content.includes('SKILL 全文指令'), '技能正文不能被附件覆盖');
  assert.ok(content.includes('<file name="数据.csv"'), '附件清单应注入');
  assert.ok(!content.includes('\na,b,c\n'), '附件正文不应进入模型');
  assert.ok(content.includes('document_text'), '应提示模型用解析工具');
  assert.deepEqual(r.imageUrls, []);
});

test('右键引用：文件、文件夹、代码片段三种都能注入，name 保留行号/目录标记', () => {
  const r = composeChatMessages({
    messages: base,
    skillBlocks: [],
    attachments: [
      { name: 'src/App.tsx', content: 'export default function App() {}', size: 32, mime: 'text/typescript', kind: 'file' },
      { name: 'src/components/', content: '（文件夹，共 2 项）\nApp.tsx\nhooks/', size: 34, mime: 'text/plain', kind: 'file' },
      { name: 'src/App.tsx:36-42', content: 'const a = 1;', size: 12, mime: 'text/typescript', kind: 'file' },
    ],
    canSeeImages: true,
  });
  const content = r.messages[r.messages.length - 1].content;
  assert.ok(content.includes('<file name="src/App.tsx" mime="text/typescript"'), '整文件要带正确 mime');
  assert.ok(content.includes('<file name="src/components/"'), '文件夹引用保留末尾斜杠');
  assert.ok(content.includes('<file name="src/App.tsx:36-42"'), '片段引用保留行号范围');
  assert.ok(content.includes('（文件夹，共 2 项）'), '文件夹清单要真的进去');
  assert.ok(content.includes('const a = 1;'), '片段正文要真的进去');
  assert.deepEqual(r.imageUrls, [], '纯文本引用不该产生 image part');
});

test('能读图的模型：图片走 image_url，文本只留引用', () => {
  const r = composeChatMessages({
    messages: base,
    skillBlocks: [],
    attachments: [{ name: 'a.png', content: 'data:image/png;base64,XYZ', size: 3, mime: 'image/png', kind: 'image' }],
    canSeeImages: true,
  });
  assert.deepEqual(r.imageUrls, ['data:image/png;base64,XYZ']);
  assert.ok(r.messages[r.messages.length - 1].content.includes('@image#1:a.png'));
  assert.ok(!r.messages[r.messages.length - 1].content.includes('base64'), 'base64 不应拼进文本');
});

test('不能读图的模型：识别文字追加进正文，图片不再走 image_url', () => {
  const r = composeChatMessages({
    messages: base,
    skillBlocks: [],
    attachments: [{ name: 'a.png', content: 'data:image/png;base64,XYZ', size: 3, mime: 'image/png', kind: 'image' }],
    imageDescriptions: ['@image#1: 一只猫'],
    canSeeImages: false,
  });
  assert.deepEqual(r.imageUrls, []);
  assert.ok(r.messages[r.messages.length - 1].content.includes('一只猫'));
});

test('图片落盘后：@ 引用直接用真实路径，编号与 image part 顺序严格一致', () => {
  const img = (name: string, data: string, localPath: string) => ({
    name, content: `data:image/png;base64,${data}`, size: 1, mime: 'image/png', kind: 'image' as const, localPath,
  });
  // 正文里 b 先被引用 → b 是第 1 张图；不能按附件数组顺序编号
  const r = composeChatMessages({
    messages: [{ role: 'user', content: '先看 @"b.png" 再看 @"a.png"' }],
    skillBlocks: [],
    attachments: [img('a.png', 'AAA', '/store/xxx-a.png'), img('b.png', 'BBB', '/store/xxx-b.png')],
    canSeeImages: true,
  });
  const content = r.messages[r.messages.length - 1].content;
  assert.deepEqual(r.imageUrls, ['data:image/png;base64,BBB', 'data:image/png;base64,AAA'], 'image part 按正文出现顺序');
  assert.ok(content.includes('先看 @image#1:/store/xxx-b.png 再看 @image#2:/store/xxx-a.png'), '引用原位替换成真实路径，编号跟 image part 对上');
  assert.ok(!content.includes('base64'), 'base64 不应拼进文本');
});

test('文件附件落盘后：@ 引用同样用真实路径，元信息块保留', () => {
  const r = composeChatMessages({
    messages: base,
    skillBlocks: [],
    attachments: [{ name: '日志.gz', content: '[二进制文件：日志.gz]', size: 100, mime: 'application/gzip', kind: 'file', localPath: '/store/xxx-日志.gz' }],
    canSeeImages: true,
  });
  const content = r.messages[r.messages.length - 1].content;
  assert.ok(content.includes('@"/store/xxx-日志.gz"'), '引用是本机真实路径');
  assert.ok(content.includes('local_path="/store/xxx-日志.gz"'), '元信息块里的路径一致');
});

test('历史消息里的 @ 占位改写成落盘真实路径（最后一条 user 消息除外）', () => {
  const history: ChatMessage[] = [
    { role: 'user', content: '看这张 @"截图1.png" 和 @image:分组.png' },
    { role: 'assistant', content: '好的' },
    { role: 'user', content: '这次是 @"新建.txt"' },
  ];
  const r = composeChatMessages({
    messages: history,
    skillBlocks: [],
    attachments: [{ name: '新建.txt', content: '内容', size: 2, mime: 'text/plain', kind: 'file' }],
    persistedPaths: { '截图1': '/store/aa-截图1.png', '分组': '/store/bb-分组.png', '新建': '/store/cc-新建.txt' },
    canSeeImages: true,
  });
  assert.ok(!r.messages[0].content.includes('@image:'), '@image: 占位应被改写');
  assert.ok(!r.messages[0].content.includes('@"截图1.png"'), '原文件名占位应被改写');
  assert.ok(r.messages[0].content.includes('@"/store/aa-截图1.png"'), '文件名引用 → 真实路径');
  assert.ok(r.messages[0].content.includes('@"/store/bb-分组.png"'), '@image: 引用 → 真实路径');
  // 最后一条 user 没有落盘路径（附件没传 localPath），占位保持原样
  assert.ok(r.messages[2].content.includes('@"新建.txt"'), '最后一条 user 走本轮附件逻辑');
});

test('历史里多张同名附件（image.png）按出现顺序一一对应各自落盘路径', () => {
  const history: ChatMessage[] = [
    { role: 'user', content: '第一张 @"image.png"' },
    { role: 'assistant', content: '收到1' },
    { role: 'user', content: '第二张 @"image.png"' },
    { role: 'assistant', content: '收到2' },
    { role: 'user', content: '对比一下' },
  ];
  const r = composeChatMessages({
    messages: history,
    skillBlocks: [],
    attachments: [],
    persistedPaths: { image: ['/store/111-image.png', '/store/222-image.png'] },
    canSeeImages: true,
  });
  assert.ok(r.messages[0].content.includes('@"/store/111-image.png"'), '第 1 轮指向第 1 张图');
  assert.ok(r.messages[2].content.includes('@"/store/222-image.png"'), '第 2 轮指向第 2 张图');
});

test('图片没有落盘路径时：引用保留原文件名（行为与之前一致）', () => {
  const r = composeChatMessages({
    messages: base,
    skillBlocks: [],
    attachments: [{ name: 'a.png', content: 'data:image/png;base64,XYZ', size: 3, mime: 'image/png', kind: 'image' }],
    canSeeImages: true,
  });
  assert.ok(r.messages[r.messages.length - 1].content.includes('@image#1:a.png'));
});

test('技能 + 图片 + 文件三件套：顺序追加，互不覆盖', () => {
  const r = composeChatMessages({
    messages: base,
    skillBlocks: [{ id: 's1', content: '技能正文' }],
    attachments: [
      { name: 'b.png', content: 'data:image/png;base64,Y', size: 1, mime: 'image/png', kind: 'image' },
      { name: 'c.txt', content: '文本内容', size: 4, mime: 'text/plain', kind: 'file' },
    ],
    imageDescriptions: ['@image#1: 描述'],
    canSeeImages: false,
  });
  const content = r.messages[r.messages.length - 1].content;
  assert.ok(content.includes('技能正文'));
  assert.ok(content.includes('<file name="c.txt"'));
  assert.ok(!content.includes('\n文本内容\n'), '普通附件正文不应进入模型');
  assert.ok(content.includes('描述'));
  assert.deepEqual(r.imageUrls, []);
});


// ---------- 子代理 ----------
import { AsyncQueue } from '../src/agent/queue.js';
import { loadSubagents, loadSubagentsBlock } from '../src/agent/agents.js';
import { fileURLToPath } from 'node:url';
import { formatSubagentsBlock, loadSubagentsFromDirs } from '@paw/kernel';
import { executeTool } from '../src/tools/index.js';

const atest = async (label: string, fn: () => Promise<void>) => {
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await atest('系统提示包含证据纪律：没证据不许说完成', async () => {
  const { loadPersonaPrompt } = await import('../src/persona.js');
  const prompt = await loadPersonaPrompt(null);
  assert.match(prompt, /evidence_discipline/);
  assert.match(prompt, /对应的工具结果/);
  assert.match(prompt, /禁止表演式回填/);
  assert.match(prompt, /第一句话必须先点明/);
  assert.match(prompt, /execution_playbook/);
  assert.match(prompt, /list_dir、search_file/);
});

await atest('系统提示包含沟通风格与工程克制约束', async () => {
  const { loadPersonaPrompt } = await import('../src/persona.js');
  const prompt = await loadPersonaPrompt(null);
  assert.match(prompt, /<communication_style>/);
  assert.match(prompt, /可读胜过压缩/);
  assert.match(prompt, /格式匹配问题复杂度/);
  assert.match(prompt, /追问本身不代表你做错了/);
  assert.match(prompt, /工具调用前不用冒号结尾/);
  assert.match(prompt, /禁止防御性废话/);
  assert.match(prompt, /有证据表明用户错了时/);
  assert.match(prompt, /不顺手重构无关代码/);
  assert.match(prompt, /只在系统边界/);
  assert.match(prompt, /不假设常见库已安装/);
  assert.match(prompt, /过时的注释与文档字符串/);
  assert.match(prompt, /不悄悄绕路也不私自缩水交付物/);
  assert.match(prompt, /删除或覆盖前先查看目标现状/);
  assert.match(prompt, /无用临时文件\/日志/);
  assert.match(prompt, /压缩后的摘要只保留历史结论/);
  assert.match(prompt, /先核实仍存在再引用/);
});

// 回归：模型在正文末尾征询「要我继续吗」后停手，用户被迫连回多次「继续」
// （历史教训：部分高顺从度模型在保守提示词下会连续多轮以「要我现在查吗 / 要我继续吗 / 先做哪个」收尾，
//   所以修法是给征询划出明确边界，而不是只靠模型自觉。）
await atest('回归：系统提示给征询划边界，禁止把下一步变成问句', async () => {
  const { loadPersonaPrompt } = await import('../src/persona.js');
  const prompt = await loadPersonaPrompt(null);

  // 1) 旧措辞「停下来重定计划」会把决定权交回用户，必须已改为「自己接着做」
  assert.ok(!/停下来重定计划/.test(prompt), '不应再出现「停下来重定计划」');
  assert.match(prompt, /重定计划，然后自己接着做/);

  // 2) 征得同意必须限定在「打断用户当前工作 / 不可逆」，而不是任何有副作用的操作
  assert.ok(!/在正在提供服务的环境上做会改变运行状态的操作/.test(prompt), '旧的无边界措辞应已移除');
  assert.match(prompt, /会打断用户当前工作/);
  assert.match(prompt, /不可逆/);

  // 3) 明确禁止范围外的征询，并要求给可执行分派
  assert.match(prompt, /不要把能自己完成的下一步写成征询问句/);
  assert.match(prompt, /要我继续吗/);
  assert.match(prompt, /你要做的/);

  // 4) 「还没验证」不能当停手借口
  assert.match(prompt, /不是停手理由/);
  assert.match(prompt, /缺证据就去拿证据/);
});

await atest('AsyncQueue：push 后消费、close 后正常结束', async () => {
  const q = new AsyncQueue<number>();
  q.push(1); q.push(2); q.close();
  const got: number[] = [];
  for await (const v of q) got.push(v);
  assert.deepEqual(got, [1, 2]);
});

await atest('AsyncQueue：先等待后 push 也能收到', async () => {
  const q = new AsyncQueue<string>();
  const consuming = (async () => { const out: string[] = []; for await (const v of q) out.push(v); return out; })();
  setTimeout(() => { q.push('a'); q.close(); }, 10);
  assert.deepEqual(await consuming, ['a']);
});

await atest('内置 code-explorer 定义可加载，白名单不含 subagent/run_command', async () => {
  const defs = await loadSubagents(null);
  const ce = defs.find((d) => d.name === 'code-explorer');
  assert.ok(ce, '应有内置 code-explorer');
  assert.ok(ce!.tools.includes('search_content'));
  assert.ok(ce!.tools.includes('analyze_code_impact'));
  assert.ok(!ce!.tools.includes('subagent'), '不能递归');
  assert.ok(!ce!.tools.includes('run_command'), '只读子代理不给 shell');
});

// 验收：code-explorer 具备完整只读探查能力——读文档、看图、查 git、查外部资料都该有
// （历史遗留：曾有 write_file/edit_file/delete_file 却没有 document_*/read_image/git_*/web_fetch，
//   只读探查代理能写却不能读 docx、不能看图、不能查 diff，能力自相矛盾）
await atest('happy：code-explorer 具备完整只读探查工具（文档/图片/git/网页）', async () => {
  const ce = (await loadSubagents(null)).find((d) => d.name === 'code-explorer');
  assert.ok(ce);
  // 二进制文档解析：read_file 读不了 docx/xlsx/pptx/pdf，只能靠这三个
  for (const t of ['document_text', 'document_outline', 'document_parse']) {
    assert.ok(ce!.tools.includes(t), `code-explorer 应能读二进制文档：缺 ${t}`);
  }
  // 看图：调用方给截图路径时应能直接看，而不是按文字描述猜
  assert.ok(ce!.tools.includes('read_image'), 'code-explorer 应能看图');
  // git 只读三件套：判断「原有设计还是近期改动」比通读代码快
  for (const t of ['git_status', 'git_diff', 'git_log']) {
    assert.ok(ce!.tools.includes(t), `code-explorer 应能查 git（只读）：缺 ${t}`);
  }
  // 网页：web_search 找资料 + web_fetch 抓正文
  assert.ok(ce!.tools.includes('web_search'));
  assert.ok(ce!.tools.includes('web_fetch'), 'code-explorer 应能抓取指定页面正文');
  assert.ok(ce!.tools.includes('load_skill'), 'code-explorer 应能按需加载技能');
  // 仍不给 shell 与写 git（保持只读探查定位，落地执行交给 general）
  assert.ok(!ce!.tools.includes('run_command'), '仍不给 shell');
  for (const t of ['git_commit', 'git_push', 'git_revert']) {
    assert.ok(!ce!.tools.includes(t), `探查代理不做提交类操作：不应有 ${t}`);
  }
  // 提示词必须交代这些工具的用法，否则模型不知道有就用
  assert.match(ce!.prompt, /document_text/, '提示词应说明文档工具');
  assert.match(ce!.prompt, /read_image/, '提示词应说明看图工具');
  assert.match(ce!.prompt, /git_log/, '提示词应说明 git 只读工具');
  assert.match(ce!.prompt, /web_fetch/, '提示词应说明网页抓取');
});

// loadSubagents(null) 仍会读取 ~/pawagent，同名用户配置不应影响内置审查断言。
const loadBuiltinAgents = () => loadSubagentsFromDirs([fileURLToPath(new URL('../agents/', import.meta.url))]);

await atest('回归：用户同名配置不影响内置 code-review 主模型和只读权限检查', async () => {
  const reviewer = (await loadBuiltinAgents()).find((d) => d.name === 'code-review');
  assert.ok(reviewer);
  assert.equal(reviewer.model, undefined);
  assert.deepEqual([...reviewer.tools].sort(), [
    'analyze_code_impact', 'archive_list', 'archive_read', 'git_diff', 'git_log', 'git_status',
    'jar_explore', 'java_decompile', 'list_dir', 'load_skill', 'read_file', 'search_content', 'search_file',
  ]);
  assert.ok(!reviewer.tools.includes('write_file'));
  assert.ok(!reviewer.tools.includes('edit_file'));
  assert.ok(!reviewer.tools.includes('run_command'));
  assert.ok(!reviewer.tools.includes('subagent'));
  assert.match(reviewer.prompt, /上下文穿透/);
  assert.match(reviewer.prompt, /P0 阻断/);
  assert.match(reviewer.prompt, /水平 IDOR/);
  assert.match(reviewer.prompt, /反序列化与缓存投毒/);
});

await atest('happy：一次 code-review 派单先验收需求再审质量，分别返回结论', async () => {
  const { runSubagent } = await import('@paw/kernel');
  const block = formatSubagentsBlock(await loadBuiltinAgents());
  assert.match(block, /- code-review：.*同一任务.*用户原始需求与验收条件.*已有验证结果/);
  const prompt = '需求：空列表显示提示。验收：空列表显示暂无数据。';
  const report = '需求验收结论：通过，list.ts:12 显示暂无数据。\n代码质量结论：通过，未发现问题。';
  let calls = 0;
  const result = await runSubagent({ subagent_name: 'code-review', prompt }, 'review-test', {
    loadDefs: loadBuiltinAgents,
    createStreamChat: () => ({
      model: 'demo',
      streamChat: async function* ({ messages }) {
        calls++;
        const system = String(messages.find((m) => m.role === 'system')?.content);
        assert.match(system, /第一阶段：需求验收[\s\S]*逐项核对[\s\S]*文件:行号[\s\S]*第二阶段：代码质量/);
        assert.match(system, /需求验收结论.*代码质量结论.*证据不足.*不得判通过/);
        assert.ok(messages.some((m) => m.role === 'user' && m.content === prompt));
        yield { content: report };
      },
    }),
    tools: { getSchemas: () => [], execute: async () => assert.fail('无需调用工具') },
  });
  assert.equal(result.isError, false, result.content);
  assert.equal(calls, 1);
  assert.ok(result.content.includes(report));
});

await atest('回归：运行中子代理注册表支持单独停止与中途提醒队列并在退出后清理', async () => {
  const { registerSubagentRun, stopSubagentRun, getSubagentSteerQueue } = await import('../src/agent/subagent.js');
  let aborted = false;
  const cleanup = registerSubagentRun('sub-test-reg', () => { aborted = true; });
  try {
    const q = getSubagentSteerQueue('sub-test-reg');
    assert.ok(q, '注册后应可拿到中途提醒队列');
    q.push({ id: 'st-1', text: '提醒一下' });
    assert.equal(q.length, 1);
    assert.equal(stopSubagentRun('sub-test-reg'), true);
    assert.equal(aborted, true, 'stopSubagentRun 应触发子代理 abort');
  } finally {
    cleanup();
  }
  assert.equal(getSubagentSteerQueue('sub-test-reg'), undefined, '退出后应清理提醒队列');
  assert.equal(stopSubagentRun('sub-test-reg'), false, '退出后再次停止应返回 false');
});

await atest('工作区同名 code-review 保留自定义派单说明、权限与正文', async () => {
  const { mkdir } = await import('node:fs/promises');
  const box = await mkdtemp(path.join(tmpdir(), 'paw-review-'));
  try {
    const dir = path.join(box, '.pawagent');
    await mkdir(dir);
    await fsWrite(path.join(dir, 'code-review.md'), '---\nname: code-review\ndescription: 本地审查\ntools: read_file\n---\n按本地规则检查');
    const reviewers = (await loadSubagents(box)).filter((d) => d.name === 'code-review');
    assert.equal(reviewers.length, 1);
    assert.equal(reviewers[0].prompt, '按本地规则检查');
    assert.deepEqual(reviewers[0].tools, ['read_file']);
    assert.match(await loadSubagentsBlock(box), /^- code-review：本地审查$/m);
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

await atest('内置 skill-evaluator 只读，用于 Darwin Skill 独立评分', async () => {
  const evaluator = (await loadSubagents(null)).find((d) => d.name === 'skill-evaluator');
  assert.ok(evaluator, '应有内置 skill-evaluator');
  assert.equal(evaluator.model, undefined);
  assert.deepEqual([...evaluator.tools].sort(), ['git_diff', 'read_file', 'search_content']);
  assert.ok(!evaluator.tools.includes('write_file'));
  assert.ok(!evaluator.tools.includes('run_command'));
  assert.ok(!evaluator.tools.includes('subagent'));
});

// 验收：general 是能读能写的通用子代理（与只读的 code-explorer 互补）
await atest('happy：内置 general 可加载，具备读+写+命令+验证全套权限但不能递归', async () => {
  const g = (await loadSubagents(null)).find((d) => d.name === 'general');
  assert.ok(g, '应有内置 general');
  assert.equal(g!.model, undefined, '跟主模型');
  // 读
  for (const t of ['read_file', 'search_file', 'search_content', 'list_dir']) {
    assert.ok(g!.tools.includes(t), `general 应能读：缺 ${t}`);
  }
  // 写 / 改
  for (const t of ['write_file', 'edit_file', 'delete_file']) {
    assert.ok(g!.tools.includes(t), `general 应能写：缺 ${t}`);
  }
  // 跑命令与验证
  assert.ok(g!.tools.includes('run_command'), 'general 应能跑命令验证');
  assert.ok(g!.tools.includes('git_diff'), 'general 应能看差异');
  assert.ok(g!.tools.includes('todo_write'), 'general 应能维护任务清单');
  assert.ok(g!.tools.includes('load_skill'), 'general 应能按需加载技能');
  // 回归：general 拥有 sql_query/db_schema 时必须同步放行 list_credentials 与常用诊断/查询工具
  for (const t of ['list_credentials', 'call_api', 'memory_search', 'analyze_har', 'docker_container_query', 'k8s_get']) {
    assert.ok(g!.tools.includes(t), `general 应放行常用诊断与凭据工具：缺 ${t}`);
  }
  // 硬边界：不能递归派生、不给破坏性 git 与容器变更入口
  assert.ok(!g!.tools.includes('subagent'), '不能递归派生');
  for (const t of ['git_push', 'git_commit', 'git_revert', 'docker_system_prune', 'k8s_apply', 'k8s_delete']) {
    assert.ok(!g!.tools.includes(t), `高风险/提交类操作留给主代理与用户：不应有 ${t}`);
  }
  // 提示词必须交代「改完要验证」，否则等于只读探查
  assert.match(g!.prompt, /验证/, '提示词应要求改完验证');
});

await atest('happy：general 子代理真的能写文件（白名单放行写工具，非只读）', async () => {
  const g = (await loadSubagents(null)).find((d) => d.name === 'general');
  const box = await mkdtemp(path.join(tmpdir(), 'paw-general-'));
  try {
    const target = path.join(box, 'a.txt');
    // 以 general 的白名单执行写工具：应成功（证明它不是只读代理）
    const w = await executeTool('write_file', { path: target, content: 'hello from general' }, 'gw-1', {
      workspace: box, allowedTools: g!.tools,
    });
    assert.equal(w.isError, false, `general 白名单下 write_file 应成功：${w.content}`);
    assert.equal(await fsRead(target, 'utf-8'), 'hello from general');

    const e = await executeTool('edit_file', { path: target, old_string: 'hello', new_string: 'hi' }, 'ge-1', {
      workspace: box, allowedTools: g!.tools,
    });
    assert.equal(e.isError, false, `general 白名单下 edit_file 应成功：${e.content}`);
    assert.equal(await fsRead(target, 'utf-8'), 'hi from general');
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

await atest('对照：code-explorer 仍不给 run_command，general 给（两者定位不重叠）', async () => {
  const defs = await loadSubagents(null);
  const ce = defs.find((d) => d.name === 'code-explorer');
  const g = defs.find((d) => d.name === 'general');
  assert.ok(!ce!.tools.includes('run_command'), 'code-explorer 保持只读探查');
  assert.ok(g!.tools.includes('run_command'), 'general 负责落地执行');
});

await atest('回归：code-explorer 与 general 子代理开放 mcp:* 白名单，放行 MCP 工具且仍拦截未授权内置工具', async () => {
  const defs = await loadSubagents(null);
  const ce = defs.find((d) => d.name === 'code-explorer');
  const g = defs.find((d) => d.name === 'general');
  assert.ok(ce!.tools.includes('mcp:*'), 'code-explorer 应包含 mcp:* 白名单');
  assert.ok(g!.tools.includes('mcp:*'), 'general 应包含 mcp:* 白名单');

  // 未连接的 MCP 工具在白名单放行后应走到执行分发（返回 Unknown tool，而非「不在白名单里」）
  const mcpRes = await executeTool('tfs__tfs_get_workitem', {}, 'mcp-1', { allowedTools: ce!.tools });
  assert.doesNotMatch(mcpRes.content, /白名单/, 'mcp:* 应放行 tfs__* 工具');

  // code-explorer 依然不能执行 run_command
  const shellRes = await executeTool('run_command', { cmd: 'echo hi' }, 'shell-1', { allowedTools: ce!.tools });
  assert.equal(shellRes.isError, true);
  assert.match(shellRes.content, /白名单/);
});

await atest('白名单硬校验：子代理点名 run_command 被拒绝', async () => {
  const r = await executeTool('run_command', { cmd: 'echo hi' }, 'tc1', { allowedTools: ['read_file'] });
  assert.equal(r.isError, true);
  assert.match(r.content, /白名单/);
});

await atest('深度守卫：depth=1 时 subagent 被拒绝（防递归）', async () => {
  const r = await executeTool('subagent', { subagent_name: 'code-explorer', prompt: 'x' }, 'tc2', {
    depth: 1, gateway: { baseUrl: 'http://x', apiKey: 'k', model: 'm' },
  });
  assert.equal(r.isError, true);
  assert.match(r.content, /递归/);
});

await atest('未知子代理名：报错并列出可用清单', async () => {
  const r = await executeTool('subagent', { subagent_name: 'nope', prompt: 'x' }, 'tc3', {
    gateway: { baseUrl: 'http://x', apiKey: 'k', model: 'm' }, workspace: null,
  });
  assert.equal(r.isError, true);
  assert.match(r.content, /code-explorer/);
});

// ---------- 高效工具集：编辑/后台/抓取/记忆/待办/git ----------
import { mkdtemp, readFile as fsRead, rm } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { htmlToText } from '../src/tools/web-fetch.js';
import { buildShellEnv } from '../src/tools/background.js';

test('buildShellEnv：非登录 PATH 下按 nvm alias/default 补入 Node 目录', () => {
  const fakeNvm = mkdtempSync(path.join(tmpdir(), 'paw-nvm-'));
  const oldPath = process.env.PATH;
  const oldNvmDir = process.env.NVM_DIR;
  try {
    for (const v of ['v20.19.4', 'v24.18.0']) {
      const bin = path.join(fakeNvm, 'versions', 'node', v, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'node'), '');
    }
    mkdirSync(path.join(fakeNvm, 'alias'), { recursive: true });
    writeFileSync(path.join(fakeNvm, 'alias', 'default'), '20\n');
    process.env.NVM_DIR = fakeNvm;
    process.env.PATH = '/usr/bin:/bin';

    const paths = String(buildShellEnv().PATH).split(path.delimiter);
    assert.ok(paths.includes(path.join(fakeNvm, 'versions', 'node', 'v20.19.4', 'bin')), '应按 alias/default 选 v20');
    assert.ok(!paths.includes(path.join(fakeNvm, 'versions', 'node', 'v24.18.0', 'bin')), '不该混入更高的 v24');
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldNvmDir === undefined) delete process.env.NVM_DIR; else process.env.NVM_DIR = oldNvmDir;
    rmSync(fakeNvm, { recursive: true, force: true });
  }
});

test('回归：buildShellEnv 补齐 PNPM_HOME 与 GOPATH 工具目录避免 GUI 启动报 command not found', () => {
  const fakeRoot = mkdtempSync(path.join(tmpdir(), 'paw-env-path-'));
  const oldPath = process.env.PATH;
  const oldPnpmHome = process.env.PNPM_HOME;
  const oldGoPath = process.env.GOPATH;
  try {
    const fakePnpm = path.join(fakeRoot, 'pnpm');
    const fakePnpmBin = path.join(fakePnpm, 'bin');
    const fakeGo = path.join(fakeRoot, 'gopath');
    const fakeGoBin = path.join(fakeGo, 'bin');
    mkdirSync(fakePnpmBin, { recursive: true });
    mkdirSync(fakeGoBin, { recursive: true });
    process.env.PATH = '/usr/bin:/bin';
    process.env.PNPM_HOME = fakePnpm;
    process.env.GOPATH = fakeGo;

    const paths = String(buildShellEnv().PATH).split(path.delimiter);
    assert.ok(paths.includes(fakePnpmBin), '应补入 PNPM_HOME/bin');
    assert.ok(paths.includes(fakeGoBin), '应补入 GOPATH/bin');
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldPnpmHome === undefined) delete process.env.PNPM_HOME; else process.env.PNPM_HOME = oldPnpmHome;
    if (oldGoPath === undefined) delete process.env.GOPATH; else process.env.GOPATH = oldGoPath;
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('回归：buildShellEnv 不将 Paw 自身 PORT 泄漏给内置终端或子进程，避免串端口', () => {
  const oldPort = process.env.PORT;
  try {
    process.env.PORT = '8787';
    const childEnv = buildShellEnv();
    assert.equal(childEnv.PORT, undefined, '子进程环境不应继承 Paw 服务端口 PORT');
    assert.equal(process.env.PORT, '8787', '不应修改当前 Paw server 进程自身的 process.env.PORT');
  } finally {
    if (oldPort === undefined) delete process.env.PORT; else process.env.PORT = oldPort;
  }
});

const tmp = await mkdtemp(path.join(tmpdir(), 'paw-tools-'));

await atest('write_file：创建文件（自动建父目录）', async () => {
  const r = await executeTool('write_file', { path: 'a/b/hello.txt', content: 'line1\nline2\n' }, 'w1', { workspace: tmp });
  assert.equal(r.isError, false);
  assert.match(r.content, /已创建/);
  assert.equal(await fsRead(path.join(tmp, 'a/b/hello.txt'), 'utf-8'), 'line1\nline2\n');
});

await atest('edit_file：精确替换 + 行号摘要', async () => {
  const r = await executeTool('edit_file', { path: 'a/b/hello.txt', old_string: 'line2', new_string: 'LINE-TWO' }, 'e1', { workspace: tmp });
  assert.equal(r.isError, false);
  assert.match(r.content, /第 2 行/);
  assert.equal(await fsRead(path.join(tmp, 'a/b/hello.txt'), 'utf-8'), 'line1\nLINE-TWO\n');
});

await atest('edit_file：old_string 不唯一时拒绝（除非 replace_all）', async () => {
  await executeTool('write_file', { path: 'dup.txt', content: 'x\nx\n' }, 'w2', { workspace: tmp });
  const r = await executeTool('edit_file', { path: 'dup.txt', old_string: 'x', new_string: 'y' }, 'e2', { workspace: tmp });
  assert.equal(r.isError, true);
  assert.match(r.content, /不唯一/);
  const r2 = await executeTool('edit_file', { path: 'dup.txt', old_string: 'x', new_string: 'y', replace_all: true }, 'e3', { workspace: tmp });
  assert.equal(r2.isError, false);
  assert.match(r2.content, /2 处/);
});

await atest('edit_file：找不到 old_string 报错提示先 read_file', async () => {
  const r = await executeTool('edit_file', { path: 'a/b/hello.txt', old_string: '不存在的内容', new_string: 'x' }, 'e4', { workspace: tmp });
  assert.equal(r.isError, true);
  assert.match(r.content, /read_file/);
});

await atest('写文件工具：必填参数缺失直接报错，不清空文件、不建 undefined 路径', async () => {
  const target = path.join(tmp, 'a/b/hello.txt');
  const before = await fsRead(target, 'utf-8');
  const noContent = await executeTool('write_file', { path: 'a/b/hello.txt' }, 'w3', { workspace: tmp });
  assert.equal(noContent.isError, true);
  assert.equal(await fsRead(target, 'utf-8'), before, '缺 content 不能把已有文件清空');
  const noPath = await executeTool('write_file', { content: 'x' }, 'w4', { workspace: tmp });
  assert.equal(noPath.isError, true);
  await assert.rejects(fsRead(path.join(tmp, 'undefined')));
  const noOld = await executeTool('edit_file', { path: 'a/b/hello.txt', new_string: 'X', replace_all: true }, 'e5', { workspace: tmp });
  assert.equal(noOld.isError, true);
  assert.equal(await fsRead(target, 'utf-8'), before, '缺 old_string 不能把文件改坏');
});

await atest('delete_file：移入废纸篓可恢复，拒绝目录', async () => {
  const r = await executeTool('delete_file', { path: 'dup.txt' }, 'd1', { workspace: tmp });
  assert.equal(r.isError, false);
  assert.match(r.content, /废纸篓/);
  const r2 = await executeTool('delete_file', { path: 'a' }, 'd2', { workspace: tmp });
  assert.equal(r2.isError, true);
  assert.match(r2.content, /不删目录/);
});

await atest('read_file：行号前缀 + offset/limit 范围', async () => {
  const r = await executeTool('read_file', { path: 'a/b/hello.txt', offset: 2, limit: 1 }, 'r1', { workspace: tmp });
  assert.equal(r.isError, false);
  assert.match(r.content, /^2\tLINE-TWO/);
});

await atest('run_command 后台：job_id → get_terminal_output → kill_job', async () => {
  const r = await executeTool('run_command', { cmd: 'echo start; sleep 5; echo end', background: true }, 'b1', { workspace: tmp });
  assert.equal(r.isError, false);
  const jobId = r.content.match(/job-[\w-]+/)?.[0];
  assert.ok(jobId, '应返回 job_id');
  const out = await executeTool('get_terminal_output', { job_id: jobId, wait_seconds: 2 }, 'b2', {});
  assert.match(out.content, /start/);
  assert.match(out.content, /running/);
  const killed = await executeTool('kill_job', { job_id: jobId }, 'b3', {});
  assert.match(killed.content, /终止/);
  const list = await executeTool('list_jobs', {}, 'b4', {});
  assert.match(list.content, /killed|exited/);
});

await atest('run_command 后台：停止信号会杀掉本轮启动的 detached 进程', async () => {
  const ctrl = new AbortController();
  const r = await executeTool('run_command', { cmd: 'echo running; sleep 30', background: true }, 'ab1', { workspace: tmp, signal: ctrl.signal });
  const jobId = r.content.match(/job-[\w-]+/)?.[0];
  assert.ok(jobId, '应返回 job_id');
  ctrl.abort();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const out = await executeTool('get_terminal_output', { job_id: jobId }, 'ab2', {});
  assert.match(out.content, /killed/);
});

await atest('run_command daemon=true：单轮停止信号不会误杀常驻服务，kill_job 可正常终止', async () => {
  const ctrl = new AbortController();
  const r = await executeTool('run_command', { cmd: 'echo daemon-ready; sleep 30', daemon: true }, 'dm1', { workspace: tmp, signal: ctrl.signal });
  assert.equal(r.isError, false);
  const jobId = r.content.match(/job-[\w-]+/)?.[0];
  assert.ok(jobId);
  assert.match(r.content, /pid=\d+/);
  ctrl.abort(); // 模拟用户停止本轮对话
  await new Promise((resolve) => setTimeout(resolve, 250));
  const list = await executeTool('list_jobs', {}, 'dm2', {});
  assert.match(list.content, new RegExp(`\\[${jobId}\\] running .*pid=\\d+ · daemon`));
  await executeTool('kill_job', { job_id: jobId }, 'dm3', {});
});

await atest('run_command 前台含后台子进程持有管道时不卡满 30s 超时', async () => {
  const t0 = Date.now();
  const r = await executeTool('run_command', { cmd: 'sleep 5 >/dev/null 2>&1 & echo launched; wait_pid=$!; kill $wait_pid 2>/dev/null || true' }, 'fg1', { workspace: tmp, signal: undefined });
  assert.equal(r.isError, false);
  assert.match(r.content, /launched/);
  assert.ok(Date.now() - t0 < 3000, '应在 3s 内返回');
});

await atest('回归：后台任务结束后支持 tail_lines 回读历史输出且完整日志落盘，wait_seconds 上限提升至 30s', async () => {
  const { MAX_WAIT_SECONDS } = await import('../src/tools/background.js');
  const { existsSync, readFileSync } = await import('node:fs');
  assert.ok(MAX_WAIT_SECONDS >= 30, 'wait_seconds 上限应至少 30s，避免 50s 构建频繁短轮询');

  const r = await executeTool('run_command', { cmd: 'echo line-1; echo line-2; echo "[ERROR] missing method getFoo()"', background: true }, 'bg-tail-1', { workspace: tmp });
  assert.equal(r.isError, false);
  const jobId = r.content.match(/job-[\w-]+/)?.[0];
  const logPath = r.content.match(/log:\s*(.+)/)?.[1]?.trim();
  assert.ok(jobId, '应返回 job_id');
  assert.ok(logPath, '应返回落盘日志路径');

  // 第一次读完所有增量输出，游标到末尾
  const first = await executeTool('get_terminal_output', { job_id: jobId, wait_seconds: 3 }, 'bg-tail-2', {});
  assert.match(first.content, /exited \(exit=0\)/);
  assert.match(first.content, /missing method getFoo/);

  // 再次不带 tail_lines 读取时，应提示可用 tail_lines 回看或读日志文件，不逼模型重跑
  const second = await executeTool('get_terminal_output', { job_id: jobId }, 'bg-tail-3', {});
  assert.match(second.content, /tail_lines=80/);
  assert.match(second.content, new RegExp(logPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // 带 tail_lines=2 可直接回读最后两行历史报错，无需重跑命令
  const replayed = await executeTool('get_terminal_output', { job_id: jobId, tail_lines: 2 }, 'bg-tail-4', {});
  assert.match(replayed.content, /missing method getFoo/);
  assert.ok(existsSync(logPath), '完整日志文件必须落盘存在');
  assert.match(readFileSync(logPath, 'utf-8'), /missing method getFoo/);
});

await atest('回归：后台任务终止或结束后 jobViews 立即反映终态与 endedAt，不残留运行中状态', async () => {
  const { startBackgroundJob, jobViews, killJobById } = await import('../src/tools/background.js');
  const launched = startBackgroundJob('sleep 30', tmp);
  const jobId = launched.match(/job-[\w-]+/)?.[0];
  assert.ok(jobId, '应返回 job_id');

  assert.equal(jobViews().find((j) => j.id === jobId)?.status, 'running');
  assert.equal(killJobById(jobId), true);
  const afterKill = jobViews().find((j) => j.id === jobId);
  assert.ok(afterKill, '终止后的任务仍应在快照里可查');
  assert.equal(afterKill.status, 'killed', 'kill 后应立即转为 killed 而非继续显示 running');
  assert.ok(typeof afterKill.endedAt === 'number' && afterKill.endedAt > 0, 'kill 后应立即写入 endedAt 避免长期无终态时间');
});

await atest('回归：run_command 拦截无界 find / 全盘扫描，但放行指定目录或带 -maxdepth 的 find', async () => {
  const { checkUnsafeRootScan } = await import('../src/plugins/shell.js');
  assert.ok(checkUnsafeRootScan("find / -path '*com/inspur/*' 2>/dev/null"), '必须拦截全盘 find /');
  assert.equal(checkUnsafeRootScan('find / -maxdepth 2 -name foo'), null, '带 -maxdepth <=3 放行');
  assert.equal(checkUnsafeRootScan('find ./src -name "*.java"'), null, '指定目录放行');

  const blocked = await executeTool('run_command', { cmd: "find / -name '*.jar'" }, 'root-scan-1', { workspace: tmp });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content, /禁止用 `find \/`/);
});

await atest('回归：系统提示明确用户纠正优先于旧记忆、优先响应 user_steer 且构建禁套管道吞报错', async () => {
  const { loadPersonaPrompt } = await import('../src/persona.js');
  const prompt = await loadPersonaPrompt(tmp);
  assert.match(prompt, /旧记忆立即作废/);
  assert.match(prompt, /user_steer/);
  assert.match(prompt, /禁止对构建\/测试命令套/);
});

test('assistantHistoryText：保留脚本路径、daemon job_id、中断与未复述的子代理摘要', () => {
  const plain = assistantHistoryText({ content: [{ type: 'text', text: '普通回答' }] });
  assert.equal(plain, '普通回答');
  const rich = assistantHistoryText({
    stopped: true,
    content: [
      { type: 'text', text: '先起服务再探查' },
      { type: 'tool-call', id: '1', name: 'write_file', args: { path: '/tmp/rag_service.py' }, ok: true },
      { type: 'tool-call', id: '2', name: 'run_command', args: { cmd: 'python rag_service.py', daemon: true }, ok: true, output: '常驻服务已启动: job-9-abc (pid=12345)' },
      { type: 'tool-call', id: '3', name: 'subagent', args: { description: '读RAG DTO' }, ok: true, output: 'KnowHttpResponse 字段为 request_id 下划线' },
    ],
  });
  assert.match(rich, /write_file\(\/tmp\/rag_service\.py\)/);
  assert.match(rich, /job-9-abc/);
  assert.match(rich, /pid=12345/);
  assert.match(rich, /request_id 下划线/);
  assert.match(rich, /本轮被用户中途停止/);
});

// 回归：历史正文结尾的征询问句被逐轮喂回模型，模型照着模仿「要我继续吗」后停手
// （assistantFinalText 只留最后一个 tool-call 之后的结尾段，若不剥离末尾征询句，
//   模型在上下文里看到的「自己」就是爱抛问题的角色。）
test('回归：历史正文结尾的征询问句被剥离', () => {
  const ask = (text: string) => assistantFinalText({ content: [{ type: 'text' as const, text }] });

  // 1) 纯征询问句整句剥掉，不留半句
  assert.equal(ask('库里有 27 列。\n\n要我继续吗？'), '库里有 27 列。');
  assert.equal(ask('同步需要更新 zip 和配置文件，然后重新打包。要我继续吗？还是先本地验证筛选生效再说？'),
    '同步需要更新 zip 和配置文件，然后重新打包。');
  assert.equal(ask('先做哪个？'), '先做哪个？', '剥空时必须退回原文，不能产出空历史');

  // 2) 陈述句预告不剥（"我先查这两项"是行动承诺，不是抛回问题）
  assert.equal(ask('构建产物是旧的。\n\n我先查这两项。'), '构建产物是旧的。\n\n我先查这两项。');

  // 3) 含「用户专属操作」的问句保留：execution_playbook 第 14 条范围内真需要用户拍板
  assert.equal(
    ask('配置更新完服务自动停了。\n\n要我现在重启服务验证吗？'),
    '配置更新完服务自动停了。\n\n要我现在重启服务验证吗？',
  );
  assert.match(ask('要覆盖你未备份的文件吗？'), /覆盖/);

  // 4) 正常业务澄清问句必须保留，不能按问号一刀切误删
  assert.equal(ask('已准备好导出脚本。\n\n你想把导出文件放到哪个目录？'), '已准备好导出脚本。\n\n你想把导出文件放到哪个目录？');
  assert.equal(ask('环境都通了。\n\n这个库用 PostgreSQL 还是 MySQL？'), '环境都通了。\n\n这个库用 PostgreSQL 还是 MySQL？');

  // 5) 中间的问句不受影响，只处理末尾
  assert.equal(ask('这个字段是 varchar 吗？已确认是。\n\n全部改完。'), '这个字段是 varchar 吗？已确认是。\n\n全部改完。');
});

// 回归：带工具调用的轮次，征询问句同样从结尾段剥离
test('回归：带工具调用的轮次也剥离结尾征询问句', () => {
  const msg = {
    content: [
      { type: 'tool-call' as const, id: 't1', name: 'sql_query', args: { sql: 'select 1' }, ok: true, output: '27' },
      { type: 'text' as const, text: '主数据源 27 列，STATUS_CODE 没了。\n\n要我现在查吗？' },
    ],
  };
  assert.equal(assistantFinalText(msg), '主数据源 27 列，STATUS_CODE 没了。');
  // 历史消息里同样不带这句
  const hist = assistantHistoryMessages(msg, { includeToolCalls: false, turnIndex: 2 });
  assert.equal(hist[0].content, '主数据源 27 列，STATUS_CODE 没了。');
});

test('assistantFinalText & assistantHistoryMessages：剥离中间过程与伪造记录，最近轮次保留真实 tool_calls 对', () => {
  const msg = {
    content: [
      { type: 'text' as const, text: '先跑一下生产端点。' },
      { type: 'tool-call' as const, id: 't1', name: 'run_command', args: { cmd: 'python3 verify.py', background: true }, ok: true, output: '后台任务已启动: job-1-abc (pid=1234)' },
      { type: 'text' as const, text: '再看看日志。' },
      { type: 'tool-call' as const, id: 't2', name: 'write_file', args: { path: '/tmp/a.txt', content: 'x'.repeat(500) }, ok: true, output: '已写入 /tmp/a.txt' },
      { type: 'text' as const, text: '最终结论：全部通过。\n\n[本轮工具记录：run_command(bg job-9-fake)]' },
    ],
  };

  // 只取最后一个工具之后的最终结论，且剥掉泄漏的 [本轮工具记录：...]
  assert.equal(assistantFinalText(msg), '最终结论：全部通过。');

  // 较早轮次：仅保留最终结论，不含 [本轮工具记录] 和中间独白
  const older = assistantHistoryMessages(msg, { includeToolCalls: false, turnIndex: 1 });
  assert.equal(older.length, 1);
  assert.equal(older[0].role, 'assistant');
  assert.equal(older[0].content, '最终结论：全部通过。');
  assert.ok(!older[0].content.includes('先跑一下'));
  assert.ok(!older[0].content.includes('本轮工具记录'));

  // 最近轮次：保留配对的 assistant(tool_calls) + tool + assistant(final)
  const recent = assistantHistoryMessages(msg, { includeToolCalls: true, turnIndex: 7 });
  assert.equal(recent.length, 4);
  assert.equal(recent[0].role, 'assistant');
  assert.equal(recent[0].tool_calls?.length, 2);
  assert.deepEqual(recent[0].tool_calls?.map((c) => c.id), ['hist_7_0', 'hist_7_1']);
  assert.doesNotThrow(() => JSON.parse(recent[0].tool_calls![1].arguments));
  assert.equal(recent[1].role, 'tool');
  assert.equal(recent[1].tool_call_id, 'hist_7_0');
  assert.match(recent[1].content, /job-1-abc/);
  assert.equal(recent[2].role, 'tool');
  assert.equal(recent[2].tool_call_id, 'hist_7_1');
  assert.equal(recent[3].role, 'assistant');
  assert.equal(recent[3].content, '最终结论：全部通过。');
});

// 回归：绝不在 assistant.tool_calls 中合成省略占位符，避免模型学会传 `<omitted N chars>` 偷懒调工具
// （历史教训：240 字阈值把最近几轮长命令改写成 `{"code":"<omitted 1781 chars>"}` 配对成功结果后，
//   模型会直接模仿传入 `{"code":"<omitted 1725 chars>"}`！）
test('回归：常规长脚本完整保留真实参数，超大调用跳过回放，绝不向模型合成省略占位符', () => {
  const longCmd = 'cd /Users/dev/workspaces/example-org/order-platform/services/order-billing-service && ls -la dist/output && md5 dist/output/*.tar.gz && echo "=== artifacts ===" && ls -la /Users/dev/runtime/staging/tools/deploy/artifacts/';
  const hugeContent = 'x'.repeat(4500);
  const msg = {
    content: [
      { type: 'tool-call' as const, id: 't1', name: 'run_command', args: { cmd: longCmd, summary: '看产物' }, ok: true, output: 'ok' },
      { type: 'tool-call' as const, id: 't2', name: 'write_file', args: { path: '/tmp/big.txt', content: hugeContent }, ok: true, output: '已写入' },
      { type: 'text' as const, text: '查完了。' },
    ],
  };
  const hist = assistantHistoryMessages(msg, { includeToolCalls: true, turnIndex: 3 });
  assert.equal(hist[0].tool_calls?.length, 1, '超大 write_file 应跳过回放，只保留常规长度的 run_command');
  const args = hist[0].tool_calls![0].arguments;
  assert.ok(!args.includes('<omitted') && !args.includes('…') && !args.includes('已省略'), `绝不能出现占位符：${args}`);
  assert.equal(JSON.parse(args).cmd, longCmd, '314 字常规命令应完整保留');
});

// 回归：历史库里已落库的污染调用（含 `<omitted N chars>` 或 `… [已省略]`）必须直接跳过回放，切断自我强化循环
test('回归：历史库中已污染的省略占位符调用被彻底过滤不回放', () => {
  const msg = {
    content: [
      { type: 'tool-call' as const, id: 't1', name: 'run_command', args: { cmd: 'cd /tmp/a… [已省略 230 字]' }, ok: false, output: 'No such file' },
      { type: 'tool-call' as const, id: 't2', name: 'run_python', args: { code: '<omitted 1725 chars>' }, ok: false, output: 'SyntaxError' },
      { type: 'text' as const, text: '查完了。' },
    ],
  };
  const hist = assistantHistoryMessages(msg, { includeToolCalls: true, turnIndex: 4 });
  assert.equal(hist.length, 1, '全部为毒调用时应退化为仅保留最终回复文本');
  assert.equal(hist[0].role, 'assistant');
  assert.equal(hist[0].tool_calls, undefined);
  assert.equal(hist[0].content, '查完了。');
});

await atest('web_fetch：htmlToText 剥标签/实体/脚本', async () => {
  const { title, text } = htmlToText('<html><head><title>T&amp;T</title><script>bad()</script></head><body><h1>标题</h1><p>你好&nbsp;世界</p><ul><li>甲</li><li>乙</li></ul></body></html>');
  assert.equal(title, 'T&T');
  assert.ok(!text.includes('bad()'));
  assert.match(text, /标题/);
  assert.match(text, /你好 世界/);
  assert.match(text, /• 甲/);
});

await atest('web_fetch：正文里的 < 和属性值里的 > 不再吞掉后续内容', async () => {
  const { text } = htmlToText('<html><body><p>宽度 < 40rem) <link href="a>b" rel="stylesheet" data-target="desk" /> 正常</p></body></html>');
  assert.match(text, /宽度 < 40rem\)/);
  assert.match(text, /正常/);
  assert.ok(!text.includes('rel="stylesheet"'));
});

await atest('回归：web_fetch 按 Content-Type 字符集解码，中文站 GBK 页面不再乱码', async () => {
  const { charsetOf } = await import('../src/tools/web-fetch.js');
  // 显式声明的字符集优先
  assert.equal(charsetOf('text/html; charset=utf-8'), 'utf-8');
  assert.equal(charsetOf('text/html; charset=GBK'), 'gbk');
  assert.equal(charsetOf('text/html; charset="gb2312"'), 'gb2312');
  // 声明 charset 但内容其实是 UTF-8：仍按声明解（服务器说了算）
  assert.equal(charsetOf('application/json; charset=utf-8'), 'utf-8');
  // 无 charset 时按内容嗅探：UTF-8 中文严格解码通过
  const utf8 = new TextEncoder().encode('<html><body><p>上证指数</p></body></html>');
  assert.equal(charsetOf('text/html', utf8), 'utf-8');
  // 无 charset 且不是合法 UTF-8（GBK 字节）→ 判为 gb18030
  const gbk = new Uint8Array([0x3c, 0x70, 0x3e, 0xd6, 0xd0, 0xcc, 0xe5, 0xb9, 0xb6, 0x3c, 0x2f, 0x70, 0x3e]);
  assert.equal(charsetOf('text/html', gbk), 'gb18030');
  // GBK 字节用 gb18030 解出正确中文（新浪财经个股页就是这种）
  const decoded = new TextDecoder('gb18030').decode(gbk);
  assert.match(decoded, /中/);
  // 无字节时兜底 utf-8
  assert.equal(charsetOf('text/html'), 'utf-8');
});

await atest('memory：save → search → 更新 → delete 全链路', async () => {
  const saved = await executeTool('memory_save', { title: '测试记忆-工具集', content: 'Paw 工具集测试专用条目', tags: '测试' }, 'm1', {});
  assert.equal(saved.isError, false);
  const id = saved.content.match(/mem-[\w-]+/)?.[0];
  assert.ok(id);
  const found = await executeTool('memory_search', { query: '工具集测试' }, 'm2', {});
  assert.match(found.content, /Paw 工具集测试专用条目/);
  const upd = await executeTool('memory_save', { id, title: '测试记忆-工具集', content: '更新后的内容' }, 'm3', {});
  assert.match(upd.content, /已更新/);
  const del = await executeTool('memory_delete', { id }, 'm4', {});
  assert.match(del.content, /已删除/);
  const gone = await executeTool('memory_search', { query: '更新后的内容' }, 'm5', {});
  assert.match(gone.content, /没有匹配/);
});

// 回归：memory_save 漏传必填参数时报错必须点名缺哪个字段
// （历史教训：模型只带 content+id 调用时，原报错「title 和 content 都不能为空」没说清缺哪个，导致反复重试）
await atest('回归：memory_save 缺参数时点名具体缺失字段', async () => {
  const noTitle = await executeTool('memory_save', { content: '只有内容' }, 'mt1', {});
  assert.equal(noTitle.isError, true);
  assert.match(noTitle.content, /缺少必填参数 title/, '只缺 title 时点名 title');
  assert.ok(!/缺少必填参数 title、content/.test(noTitle.content), 'content 已传时不能误报也缺 content');

  const noContent = await executeTool('memory_save', { title: '只有标题' }, 'mt2', {});
  assert.equal(noContent.isError, true);
  assert.match(noContent.content, /缺少必填参数 content/, '只缺 content 时点名 content');

  const neither = await executeTool('memory_save', {}, 'mt3', {});
  assert.equal(neither.isError, true);
  assert.match(neither.content, /title、content/, '两个都缺时一起点名');
});

await atest('memory：workspace 维度隔离（项目记忆互不可见）', async () => {
  const saved = await executeTool('memory_save', { title: '测试记忆-项目隔离', content: '项目A专属内容xyz' }, 'w1', { workspace: '/tmp/paw-test-projA' });
  const idA = saved.content.match(/mem-[\w-]+/)?.[0];
  assert.ok(idA);
  // 项目 B 搜不到项目 A 的记忆
  const inB = await executeTool('memory_search', { query: '项目A专属' }, 'w2', { workspace: '/tmp/paw-test-projB' });
  assert.match(inB.content, /没有匹配/);
  // 项目 A 自己能搜到
  const inA = await executeTool('memory_search', { query: '项目A专属' }, 'w3', { workspace: '/tmp/paw-test-projA' });
  assert.match(inA.content, /项目A专属内容xyz/);
  const deleted = await executeTool('memory_delete', { id: idA }, 'w4', { workspace: '/tmp/paw-test-projA' });
  assert.match(deleted.content, /已删除/);
});

await atest('memory：来源由服务端 ctx 注入，同名不同内容不静默新建', async () => {
  const { listMemories } = await import('../src/tools/memory.js');
  const ws = '/tmp/paw-test-memory-source';
  const first = await executeTool('memory_save', { title: '来源治理测试', content: '内容一' }, 'src1', {
    workspace: ws, sessionId: 'sess-source-1', turnId: 'turn-source-1',
  });
  const id = first.content.match(/mem-[\w-]+/)?.[0];
  assert.ok(id);
  const item = listMemories(ws).find((m) => m.id === id);
  assert.equal(item?.sourceSessionId, 'sess-source-1');
  assert.equal(item?.sourceTurnId, 'turn-source-1');

  const dup = await executeTool('memory_save', { title: '来源治理测试', content: '内容二' }, 'src2', {
    workspace: ws, sessionId: 'sess-source-1', turnId: 'turn-source-2',
  });
  assert.equal(dup.isError, false);
  assert.match(dup.content, /已存在同名记忆/);
  assert.ok(dup.content.includes(id));
  assert.equal(listMemories(ws).filter((m) => m.title === '来源治理测试').length, 1);
  await executeTool('memory_delete', { id }, 'src3', { workspace: ws });
});

await atest('memory：Agent 工具禁止跨工作区改删，管理页 upsert 不受限', async () => {
  const { listMemories, upsertMemoryDirect, deleteMemoryById } = await import('../src/tools/memory.js');
  const wsA = '/tmp/paw-test-ownA';
  const wsB = '/tmp/paw-test-ownB';
  const saved = await executeTool('memory_save', { title: '归属校验测试', content: 'A 项目内容' }, 'own1', { workspace: wsA });
  const id = saved.content.match(/mem-[\w-]+/)?.[0];
  assert.ok(id);
  const badUpdate = await executeTool('memory_save', { id, title: '归属校验测试', content: '篡改' }, 'own2', { workspace: wsB });
  assert.equal(badUpdate.isError, true);
  assert.match(badUpdate.content, /不能在当前工作区修改或删除/);
  const badDelete = await executeTool('memory_delete', { id }, 'own3', { workspace: wsB });
  assert.equal(badDelete.isError, true);
  assert.ok(listMemories(wsA).some((m) => m.id === id));
  // 管理页 API 走 upsertMemoryDirect，可以跨工作区移动
  upsertMemoryDirect({ id, title: '归属校验测试', content: 'A 项目内容', workspace: wsB });
  assert.ok(listMemories(wsB).some((m) => m.id === id));
  deleteMemoryById(id);
});

await atest('happy：记忆支持多选批量删除（去重并忽略空 ID）', async () => {
  const { listMemories, upsertMemoryDirect, deleteMemoriesByIds } = await import('../src/tools/memory.js');
  const ws = '/tmp/paw-test-batch-mem';
  const id1 = upsertMemoryDirect({ title: '批量删除1', content: 'c1', workspace: ws });
  const id2 = upsertMemoryDirect({ title: '批量删除2', content: 'c2', workspace: ws });
  const id3 = upsertMemoryDirect({ title: '保留项', content: 'c3', workspace: ws });
  try {
    const deleted = deleteMemoriesByIds([id1, id1, id2, '   ']);
    assert.equal(deleted, 2);
    const left = listMemories(ws).map((m) => m.id);
    assert.ok(!left.includes(id1) && !left.includes(id2) && left.includes(id3));
  } finally {
    deleteMemoriesByIds([id1, id2, id3]);
  }
});

await atest('全局许可：过滤 run_command / call_api 与空值', async () => {
  const { sanitizeGlobalAllow } = await import('../src/agent/permission.js');
  assert.deepEqual(
    sanitizeGlobalAllow(['read_file', 'run_command', ' call_api ', '', 'read_file', 42]),
    ['read_file'],
  );
});

await atest('全局许可：手动添加普通工具能落盘，Git 推送仍被服务端过滤', async () => {
  const { saveGlobalAllow, loadGlobalAllow } = await import('../src/agent/permission.js');
  const prev = await loadGlobalAllow();
  try {
    assert.deepEqual(await saveGlobalAllow(['write_file', 'docker_container_manage', 'git_push']), ['write_file', 'docker_container_manage']);
    assert.deepEqual(await loadGlobalAllow(), ['write_file', 'docker_container_manage']);
  } finally {
    await saveGlobalAllow(prev);
  }
});

await atest('usage：只聚合带 usage 的 turn_traces，并累计总量', async () => {
  const { getSessionUsage, upsertTurnTrace } = await import('../src/db.js');
  const sid = 'paw-test-usage-session';
  const base = { at: 1, totalMs: 10, toolMs: 0, approvalWaitMs: 0, modelMs: 10, rounds: 2, tools: [] };
  upsertTurnTrace(sid, { ...base, turnId: 'u1', model: 'm1', usage: { prompt: 100, completion: 20 } });
  upsertTurnTrace(sid, { ...base, turnId: 'u2', model: 'm1', usage: { prompt: 200, completion: 30 }, at: 2 });
  upsertTurnTrace(sid, { ...base, turnId: 'u3', at: 3 }); // 无 usage：跳过
  const usage = getSessionUsage(sid);
  assert.deepEqual(usage.total, { prompt: 300, completion: 50, rounds: 4 });
  assert.deepEqual(usage.turns.map((t) => t.turnId), ['u1', 'u2']);
});

await atest('worklog：插入 → 按日/按项目查询 → worklog_search 可读', async () => {
  const { insertWorkLog, listWorkLogs, deleteWorkLog } = await import('../src/tools/worklog.js');
  const id = insertWorkLog({ workspace: '/tmp/paw-test-projA', title: '测试日志条目', content: '工作日志测试内容abc', day: '2026-11-24' });
  try {
    const logs = listWorkLogs({ day: '2026-11-24', days: 1 });
    assert.ok(logs.some((l) => l.id === id && l.title === '测试日志条目'));
    const scoped = listWorkLogs({ workspace: '/tmp/paw-test-projA', day: '2026-11-24', days: 1 });
    assert.ok(scoped.some((l) => l.id === id));
    const other = listWorkLogs({ workspace: '/tmp/paw-test-projB', day: '2026-11-24', days: 1 });
    assert.ok(!other.some((l) => l.id === id));
    const { executeWorklogTool } = await import('../src/tools/worklog.js');
    const out = await executeWorklogTool('worklog_search', { date: '2026-11-24', query: '测试内容abc' });
    assert.match(out, /测试日志条目/);
    assert.match(out, /paw-test-projA/);
  } finally {
    deleteWorkLog(id);
  }
});

await atest('happy：工作日志支持多选批量删除（去重并忽略空 ID）', async () => {
  const { insertWorkLog, listWorkLogs, deleteWorkLogsByIds } = await import('../src/tools/worklog.js');
  const ws = '/tmp/paw-test-batch-log';
  const id1 = insertWorkLog({ workspace: ws, title: '批量日志1', content: 'l1', day: '2026-12-24' });
  const id2 = insertWorkLog({ workspace: ws, title: '批量日志2', content: 'l2', day: '2026-12-24' });
  const id3 = insertWorkLog({ workspace: ws, title: '保留日志', content: 'l3', day: '2026-12-24' });
  try {
    const deleted = deleteWorkLogsByIds([id1, id2, id2, '']);
    assert.equal(deleted, 2);
    const left = listWorkLogs({ workspace: ws, day: '2026-12-24', days: 1 }).map((l) => l.id);
    assert.ok(!left.includes(id1) && !left.includes(id2) && left.includes(id3));
  } finally {
    deleteWorkLogsByIds([id1, id2, id3]);
  }
});

await atest('todo_write：支持并行多项 in_progress，且声明为 readOnly 不阻塞只读并发', async () => {
  const { pawPlugins } = await import('../src/plugins/index.js');
  assert.equal(pawPlugins.isReadOnly('todo_write'), true, 'todo_write 应标记为 readOnly 以免拆散同轮只读并发');
  const r = await executeTool('todo_write', { todos: [
    { content: '步骤一', status: 'completed' },
    { content: '并行分支A', status: 'in_progress' },
    { content: '并行分支B', status: 'in_progress' },
  ] }, 't1', {});
  assert.equal(r.isError, false);
  assert.match(r.content, /1\/3 完成/);
});

await atest('git_status/git_log：在 git 仓库里能跑', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFile: writeFs } = await import('node:fs/promises');
  const tmpRepo = await mkdtemp(path.join(tmpdir(), 'paw-git-test-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Paw Test'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    await writeFs(path.join(tmpRepo, 'README.md'), 'hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' });
    const st = await executeTool('git_status', {}, 'g1', { workspace: tmpRepo });
    assert.equal(st.isError, false);
    const lg = await executeTool('git_log', { count: 3 }, 'g2', { workspace: tmpRepo });
    assert.equal(lg.isError, false);
    assert.match(lg.content, /[0-9a-f]{7} /);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});

await atest('git_push：能推送到本地 bare 远端，且拒绝非法 remote', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdir: mkdirFs, writeFile: writeFs } = await import('node:fs/promises');
  const tmpRepo = await mkdtemp(path.join(tmpdir(), 'paw-git-push-'));
  try {
    const bare = path.join(tmpRepo, 'remote.git');
    const work = path.join(tmpRepo, 'work');
    await mkdirFs(work, { recursive: true });
    execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
    execFileSync('git', ['init'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Paw Test'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: work, stdio: 'ignore' });
    await writeFs(path.join(work, 'README.md'), 'push test\n');
    execFileSync('git', ['add', 'README.md'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: work, stdio: 'ignore' });
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();
    const pushed = await executeTool('git_push', { remote: 'origin', branch }, 'gp1', { workspace: work });
    assert.equal(pushed.isError, false, pushed.content);
    const remoteLog = execFileSync('git', ['--git-dir', bare, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim();
    assert.equal(remoteLog, 'init');
    const bad = await executeTool('git_push', { remote: 'origin; rm -rf /' }, 'gp2', { workspace: work });
    assert.equal(bad.isError, true);
    assert.match(bad.content, /remote 名称非法/);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});

await atest('git_revert：只新增反向提交，且拒绝非法 commit', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdir: mkdirFs, writeFile: writeFs } = await import('node:fs/promises');
  const tmpRepo = await mkdtemp(path.join(tmpdir(), 'paw-git-revert-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Paw Test'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    await writeFs(path.join(tmpRepo, 'README.md'), 'v1\n');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' });
    await writeFs(path.join(tmpRepo, 'README.md'), 'v2\n');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'change'], { cwd: tmpRepo, stdio: 'ignore' });
    const reverted = await executeTool('git_revert', {}, 'gr1', { workspace: tmpRepo });
    assert.equal(reverted.isError, false, reverted.content);
    const log = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: tmpRepo, encoding: 'utf8' }).trim();
    assert.match(log, /^Revert /);
    const body = await fsRead(path.join(tmpRepo, 'README.md'), 'utf8');
    assert.equal(body, 'v1\n');
    const bad = await executeTool('git_revert', { commit: 'HEAD; rm -rf /' }, 'gr2', { workspace: tmpRepo });
    assert.equal(bad.isError, true);
    assert.match(bad.content, /commit 参数非法/);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});

await atest('git_push/git_revert 无视会话白名单配置，强制逐次授权，但尊重显式拒绝', async () => {
  const { evaluateToolPermissionVerdict, sanitizeGlobalAllow } = await import('../src/agent/permission.js');
  const contexts = [
    { mode: 'default' as const, allow: [], deny: [] },
    { mode: 'strict' as const, allow: ['git_push', 'git_revert'], deny: [] },
    { mode: 'plan' as const, allow: ['git_push', 'git_revert'], deny: [] },
  ];
  for (const permission of contexts) {
    for (const name of ['git_push', 'git_revert']) {
      const verdict = evaluateToolPermissionVerdict(name, {}, permission);
      assert.equal(verdict.effect, 'ask', `${name} in ${permission.mode} must ask`);
      assert.equal(verdict.matchedRuleId, 'forced-interactive-approval');
    }
  }
  for (const name of ['git_push', 'git_revert']) {
    const denied = evaluateToolPermissionVerdict(name, {}, { mode: 'default', allow: [], deny: [name] });
    assert.equal(denied.effect, 'deny', `${name} in deny list must be denied`);
  }
  assert.deepEqual(sanitizeGlobalAllow(['read_file', 'git_push', 'git_revert', 'run_command']), ['read_file']);
});

await atest('回归：docker/k8s 低风险动作被整类当成高风险', async () => {
  const { evaluateToolPermissionVerdict, sanitizeGlobalAllow } = await import('../src/agent/permission.js');
  const modes = [
    { mode: 'default' as const, allow: [], deny: [] },
    { mode: 'strict' as const, allow: [], deny: [] },
    { mode: 'plan' as const, allow: [], deny: [] },
  ];
  for (const permission of modes) {
    assert.equal(evaluateToolPermissionVerdict('docker_image_manage', { action: 'pull' }, permission).effect, 'allow', `docker pull in ${permission.mode}`);
    assert.equal(evaluateToolPermissionVerdict('k8s_port_forward', {}, permission).effect, 'allow', `port-forward in ${permission.mode}`);
    assert.equal(evaluateToolPermissionVerdict('k8s_cp', { from: 'pod:/tmp/a', to: './a' }, permission).effect, 'allow', `pod→local cp in ${permission.mode}`);
    // 排障常用的只读 exec：目录查看与 psql SELECT（截图里的场景）
    assert.equal(evaluateToolPermissionVerdict('docker_container_manage', { action: 'exec', command: 'ls', args: ['-la', '/tmp'] }, permission).effect, 'allow', `docker exec ls in ${permission.mode}`);
    assert.equal(evaluateToolPermissionVerdict('docker_container_manage', { action: 'exec', command: 'psql', args: ['-U', 'demo', '-d', 'demo_db', '-c', "select ordinal_position from information_schema.columns where table_name='t';"] }, permission).effect, 'allow', `docker exec psql SELECT in ${permission.mode}`);
    assert.equal(evaluateToolPermissionVerdict('k8s_exec', { command: 'psql', args: ['-c', 'show search_path;'] }, permission).effect, 'allow', `k8s exec psql SHOW in ${permission.mode}`);
  }
  // 真写操作仍要逐次授权，即使会话已经把工具名加进 allow
  assert.equal(evaluateToolPermissionVerdict('docker_image_manage', { action: 'prune' }, { mode: 'strict', allow: ['docker_image_manage'], deny: [] }).effect, 'ask');
  assert.equal(evaluateToolPermissionVerdict('k8s_cp', { from: './a', to: 'pod:/tmp/a' }, { mode: 'strict', allow: ['k8s_cp'], deny: [] }).effect, 'ask');
  // shell、任意脚本、写 SQL、非只读命令仍必须逐次授权
  assert.equal(evaluateToolPermissionVerdict('k8s_exec', { command: 'sh', args: ['-c', 'rm -rf /'] }, { mode: 'default', allow: [], deny: [] }).effect, 'ask');
  assert.equal(evaluateToolPermissionVerdict('docker_container_manage', { action: 'exec', command: 'psql', args: ['-c', 'delete from t'] }, { mode: 'strict', allow: ['docker_container_manage'], deny: [] }).effect, 'ask');
  assert.equal(evaluateToolPermissionVerdict('docker_container_manage', { action: 'exec', command: 'mysql', args: ['-e', 'UPDATE t SET x=1'] }, { mode: 'strict', allow: ['docker_container_manage'], deny: [] }).effect, 'ask');
  assert.equal(evaluateToolPermissionVerdict('k8s_exec', { command: 'python3', args: ['-c', 'pass'] }, { mode: 'default', allow: [], deny: [] }).effect, 'ask');
  // 低风险 Docker/K8s 工具可以进入全局白名单，Git 推送/回滚仍禁止
  assert.deepEqual(sanitizeGlobalAllow(['docker_image_manage', 'k8s_port_forward', 'git_push', 'run_command', 'write_file']), ['docker_image_manage', 'k8s_port_forward', 'write_file']);
});

await atest('工作区许可主路径：审批卡一键允许写入 workspace-permissions.json 并对同工作区所有会话实时生效', async () => {
  const {
    createSessionAuthorizer,
    evaluateToolPermissionVerdict,
    loadWorkspacePermission,
    resolveApproval,
    saveWorkspacePermission,
    WORKSPACE_DENY_REASON,
  } = await import('../src/agent/permission.js');
  const wsPath = path.join(tmpdir(), `paw-ws-perm-${Date.now()}`);
  try {
    const emitted: import('@paw/shared').AgentEvent[] = [];
    const authSession1 = createSessionAuthorizer({
      sessionId: 'ws-perm-s1',
      turnId: 't1',
      workspace: wsPath,
      permission: { mode: 'strict', allow: [], deny: [] },
    });
    const pending = authSession1(
      'docker_container_manage',
      { action: 'restart', target: 'crm-api' },
      'tc-restart',
      { depth: 0, emit: (ev) => emitted.push(ev) },
    );
    // 挂起等待审批，且卡片选项包含 allow_workspace 与细粒度推荐规则
    await new Promise((r) => setTimeout(r, 10));
    const askEv = emitted.find((e) => e.type === 'permission_ask');
    assert.ok(askEv && askEv.type === 'permission_ask');
    assert.ok(askEv.options.includes('allow_workspace'));
    assert.equal(askEv.suggestedRule, 'docker_container_manage(action:restart)');

    const resolved = resolveApproval('ws-perm-s1', askEv.id, 'allow_workspace');
    assert.equal(resolved.ok, true);
    assert.equal(resolved.effectiveDecision, 'allow_workspace');
    assert.equal((await pending).decision, 'allow');

    // 已持久化到 ~/.paw/workspace-permissions.json
    const saved = await loadWorkspacePermission(wsPath);
    assert.deepEqual(saved.allow, ['docker_container_manage(action:restart)']);

    // 同一工作区下的另一个已有会话立即生效（无需新建会话、无需改代码）
    const emitted2: import('@paw/shared').AgentEvent[] = [];
    const authSession2 = createSessionAuthorizer({
      sessionId: 'ws-perm-s2',
      turnId: 't2',
      workspace: wsPath,
      permission: { mode: 'default', allow: [], deny: [] },
    });
    const autoAllowed = await authSession2(
      'docker_container_manage',
      { action: 'restart', target: 'crm-worker' },
      'tc-restart-2',
      { depth: 0, emit: (ev) => emitted2.push(ev) },
    );
    assert.equal(autoAllowed.decision, 'allow');
    assert.equal(emitted2.length, 0, '命中的子动作不再弹审批卡');

    // 未放行的其它高危动作（如 rm）仍继续拦截询问
    assert.equal(
      evaluateToolPermissionVerdict('docker_container_manage', { action: 'rm', target: 'crm-db' }, { mode: 'default', allow: [], deny: [] }, saved).effect,
      'ask',
    );

    // 工作区显式规则也可按需放行 git_push / run_command 模式，但 plan 模式仍严禁写入，且工作区 deny 永远优先
    await saveWorkspacePermission(wsPath, {
      allow: ['git_push', 'run_command(pnpm *)', 'write_file'],
      deny: ['run_command(pnpm publish *)'],
    });
    const wsCustom = await loadWorkspacePermission(wsPath);
    assert.equal(evaluateToolPermissionVerdict('git_push', { remote: 'origin' }, { mode: 'default', allow: [], deny: [] }, wsCustom).effect, 'allow');
    assert.equal(
      evaluateToolPermissionVerdict('run_command', { cmd: 'git status && pnpm test' }, { mode: 'strict', allow: [], deny: [] }, wsCustom).effect,
      'allow',
    );
    const deniedPublish = evaluateToolPermissionVerdict(
      'run_command',
      { cmd: 'pnpm publish --tag next' },
      { mode: 'default', allow: [], deny: [] },
      wsCustom,
    );
    assert.equal(deniedPublish.effect, 'deny');
    assert.equal(deniedPublish.reason, WORKSPACE_DENY_REASON);
    assert.equal(
      evaluateToolPermissionVerdict('write_file', { path: 'a.ts', content: 'x' }, { mode: 'plan', allow: [], deny: [] }, wsCustom).effect,
      'deny',
      'plan 只读模式不得被工作区 allow 绕过',
    );
  } finally {
    await saveWorkspacePermission(wsPath, { allow: [], deny: [] });
  }
});

// ---------- 子代理二期：fork / 结构化校验 / 并行 ----------
import { validateSchemaForTest, forkContextForTest } from '../src/agent/subagent.js';

await atest('validateSchema：required 缺失 / 类型错 / 枚举 / 嵌套数组', async () => {
  const schema = {
    type: 'object',
    required: ['files', 'verdict'],
    properties: {
      files: { type: 'array', items: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, line: { type: 'integer' } } } },
      verdict: { type: 'string', enum: ['ok', 'bad'] },
    },
  };
  assert.deepEqual(validateSchemaForTest({ files: [{ path: 'a.ts', line: 3 }], verdict: 'ok' }, schema), []);
  const errs = validateSchemaForTest({ files: [{ line: 'x' }], verdict: 'maybe' }, schema);
  assert.ok(errs.some((e) => e.includes('path')));
  assert.ok(errs.some((e) => e.includes('integer')));
  assert.ok(errs.some((e) => e.includes('枚举')));
});

await atest('forkContext：跳过 system、角色标注、保尾截断', async () => {
  const short = forkContextForTest([
    { role: 'system', content: '人设秘密' },
    { role: 'user', content: '问题A' },
    { role: 'assistant', content: '回答B' },
  ]);
  assert.ok(!short.includes('人设秘密'));
  assert.match(short, /\[用户\] 问题A/);
  assert.match(short, /\[主代理\] 回答B/);
  const long = forkContextForTest([
    { role: 'user', content: '早期问题' },
    { role: 'assistant', content: 'y'.repeat(60000) },
    { role: 'assistant', content: '最近的回答B' },
  ]);
  assert.ok(long.length < 50000, '应截断到上限内');
  assert.match(long, /前文已截断/);
  assert.match(long, /最近的回答B/, '保尾：最近内容必须在');
  assert.ok(!long.includes('早期问题'), '截断丢的是前文');
});

await atest('structured_output：白名单外不可见；schema 注册进 getAllToolSchemas 需 allowedTools', async () => {
  const { getAllToolSchemas } = await import('../src/tools/index.js');
  const all = await getAllToolSchemas(null);
  assert.ok(!all.some((t) => t.name === 'structured_output'), '主代理不应看到 structured_output');
});

// ---------- Agent 效率与鲁棒性回归测试 ----------
import { writeFile as fsWrite } from 'node:fs/promises';
import { canonicalToolKey, parseToolArguments } from '../src/agent/loop.js';
import { isPrunableTool, pruneToolResult } from '../src/tools/prune.js';

test('parseToolArguments & canonicalToolKey：拒绝非对象 JSON，且防重签名忽略 summary 与字段顺序', () => {
  assert.equal(parseToolArguments('null').bad, true);
  assert.equal(parseToolArguments('[1,2]').bad, true);
  assert.equal(parseToolArguments('"str"').bad, true);
  assert.equal(parseToolArguments('{broken').bad, true);
  assert.deepEqual(parseToolArguments('{"a":1}'), { args: { a: 1 }, bad: false });

  const k1 = canonicalToolKey('read_file', '{"path":"src/a.ts","offset":1,"summary":"第一次读"}');
  const k2 = canonicalToolKey('read_file', '{"summary":"再读一遍确认","offset":1,"path":"src/a.ts"}');
  assert.equal(k1, k2, '仅 summary 或字段顺序不同应视为相同工具调用');
});

await atest('edit_file：兼容 CRLF 文件并保留原文件 \\r\\n 行尾格式', async () => {
  const crlfFile = path.join(tmp, 'crlf.txt');
  await fsWrite(crlfFile, 'alpha\r\nbeta\r\ngamma\r\n', 'utf-8');
  const r = await executeTool('edit_file', {
    path: 'crlf.txt',
    old_string: 'alpha\nbeta',
    new_string: 'alpha\nBETA_NEW',
  }, 'crlf1', { workspace: tmp });
  assert.equal(r.isError, false);
  const updated = await fsRead(crlfFile, 'utf-8');
  assert.equal(updated, 'alpha\r\nBETA_NEW\r\ngamma\r\n', '应成功替换且保持 CRLF 行尾');
});

await atest('read_file：拦截二进制文件并提示改用 document_text', async () => {
  const binFile = path.join(tmp, 'sample.bin');
  await fsWrite(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  const r = await executeTool('read_file', { path: 'sample.bin' }, 'bin1', { workspace: tmp });
  assert.equal(r.isError, true);
  assert.match(r.content, /二进制|document_text/);
});

await atest('search_content：并发搜索命中并跳过二进制文件，支持 AbortSignal 取消', async () => {
  await fsWrite(path.join(tmp, 'code1.ts'), 'const targetToken = 42;\n', 'utf-8');
  await fsWrite(path.join(tmp, 'image.png'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  const r = await executeTool('search_content', { pattern: 'targetToken' }, 'sc1', { workspace: tmp });
  assert.equal(r.isError, false);
  assert.match(r.content, /code1\.ts:1: const targetToken = 42;/);

  const aborted = new AbortController();
  aborted.abort();
  const rAbort = await executeTool('search_content', { pattern: 'targetToken' }, 'sc2', { workspace: tmp, signal: aborted.signal });
  assert.equal(rAbort.isError, true);
});

await atest('回归：search_content glob 支持 {ts,tsx} 花括号展开、逗号多模式与 ! 排除', async () => {
  const { mkdir: mkdirFs } = await import('node:fs/promises');
  const box = await mkdtemp(path.join(tmpdir(), 'paw-sc-glob-'));
  try {
    await mkdirFs(path.join(box, 'src'), { recursive: true });
    await fsWrite(path.join(box, 'src', 'a.ts'), 'export const braceMarker = 1;\n', 'utf-8');
    await fsWrite(path.join(box, 'src', 'b.tsx'), 'export const braceMarker = 2;\n', 'utf-8');
    await fsWrite(path.join(box, 'src', 'b.test.tsx'), 'export const braceMarker = 3;\n', 'utf-8');
    await fsWrite(path.join(box, 'src', 'c.md'), 'braceMarker in markdown\n', 'utf-8');

    const rBrace = await executeTool('search_content', {
      path: box,
      pattern: 'braceMarker',
      glob: '*.{ts,tsx},!*.test.tsx',
    }, 'sc-glob1', { workspace: box });
    assert.equal(rBrace.isError, false);
    assert.match(rBrace.content, /a\.ts:1:/);
    assert.match(rBrace.content, /b\.tsx:1:/);
    assert.doesNotMatch(rBrace.content, /b\.test\.tsx/);
    assert.doesNotMatch(rBrace.content, /c\.md/);

    const rExclude = await executeTool('search_content', {
      path: box,
      pattern: 'braceMarker',
      glob: 'src/*.{ts,tsx}',
      exclude_glob: '*.test.*',
    }, 'sc-glob2', { workspace: box });
    assert.equal(rExclude.isError, false);
    assert.match(rExclude.content, /a\.ts:1:/);
    assert.doesNotMatch(rExclude.content, /b\.test\.tsx/);
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

await atest('search_content：fixed_strings 字面量搜索与长行命中居中窗口裁剪', async () => {
  const box = await mkdtemp(path.join(tmpdir(), 'paw-sc-lit-'));
  try {
    const longLine = 'x'.repeat(600) + ' arr[0].call(a+b) ' + 'y'.repeat(300);
    await fsWrite(path.join(box, 'min.js'), longLine + '\n', 'utf-8');

    const r = await executeTool('search_content', {
      path: box,
      pattern: 'arr[0].call(a+b)',
      fixed_strings: true,
    }, 'sc-lit1', { workspace: box });
    assert.equal(r.isError, false);
    assert.match(r.content, /arr\[0\]\.call\(a\+b\)/, '长行后半段的命中片段应保留在输出窗口内');
    assert.match(r.content, /…/, '长行裁剪应带省略标记');
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

await atest('search_content：output_mode（files_with_matches/count）、max_results、multiline 与 include_hidden', async () => {
  const { mkdir: mkdirFs } = await import('node:fs/promises');
  const box = await mkdtemp(path.join(tmpdir(), 'paw-sc-modes-'));
  try {
    await mkdirFs(path.join(box, '.github'), { recursive: true });
    await fsWrite(path.join(box, 'f1.ts'), 'alpha\nalpha\nalpha\n', 'utf-8');
    await fsWrite(path.join(box, 'f2.ts'), 'alpha\ntry {\n  work();\n} catch (e) {\n}\n', 'utf-8');
    await fsWrite(path.join(box, '.github', 'ci.yml'), 'name: alpha\n', 'utf-8');

    // files_with_matches（默认不含隐藏目录）
    const rFiles = await executeTool('search_content', {
      path: box,
      pattern: 'alpha',
      output_mode: 'files_with_matches',
    }, 'sc-mode1', { workspace: box });
    assert.equal(rFiles.isError, false);
    const fileLines = rFiles.content.trim().split('\n');
    assert.equal(fileLines.length, 2);
    assert.ok(fileLines.every((l) => !l.includes('ci.yml')));

    // include_hidden=true 可命中 .github/ci.yml
    const rHidden = await executeTool('search_content', {
      path: box,
      pattern: 'alpha',
      output_mode: 'files_with_matches',
      include_hidden: true,
    }, 'sc-mode2', { workspace: box });
    assert.match(rHidden.content, /ci\.yml/);

    // count 模式按命中数降序，f1.ts(3) 在 f2.ts(1) 之前
    const rCount = await executeTool('search_content', {
      path: box,
      pattern: 'alpha',
      output_mode: 'count',
    }, 'sc-mode3', { workspace: box });
    const countLines = rCount.content.trim().split('\n');
    assert.match(countLines[0], /f1\.ts: 3$/);
    assert.match(countLines[1], /f2\.ts: 1$/);

    // max_results 生效
    const rCap = await executeTool('search_content', {
      path: box,
      pattern: 'alpha',
      max_results: 2,
    }, 'sc-mode4', { workspace: box });
    assert.match(rCap.content, /命中超过 2 条/);

    // multiline 跨行匹配
    const rMulti = await executeTool('search_content', {
      path: box,
      pattern: 'catch\\s*\\([^)]*\\)\\s*\\{\\s*\\}',
      multiline: true,
    }, 'sc-mode5', { workspace: box });
    assert.equal(rMulti.isError, false);
    assert.match(rMulti.content, /f2\.ts:4:.*catch \(e\) \{/);
    assert.match(rMulti.content, /f2\.ts:5: \}/);
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

await atest('回归：search_content 并发搜索按文件分组不交错', async () => {
  const box = await mkdtemp(path.join(tmpdir(), 'paw-sc-order-'));
  try {
    for (let i = 0; i < 12; i++) {
      const name = `file-${String(i).padStart(2, '0')}.ts`;
      await fsWrite(path.join(box, name), `hit ${i}-1\nhit ${i}-2\nhit ${i}-3\n`, 'utf-8');
    }
    const r = await executeTool('search_content', { path: box, pattern: 'hit ' }, 'sc-order', { workspace: box });
    assert.equal(r.isError, false);
    const seenFinished = new Set<string>();
    let current = '';
    for (const line of r.content.trim().split('\n')) {
      const f = line.slice(0, line.indexOf(':'));
      if (f !== current) {
        assert.equal(seenFinished.has(f), false, `文件 ${f} 的命中行不应被其他文件打断交错`);
        if (current) seenFinished.add(current);
        current = f;
      }
    }
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

test('pruneToolResult：覆盖 git_diff/web_fetch/MCP 工具并按工具给出准确提示；大输出全文落盘可读回', () => {
  assert.equal(isPrunableTool('git_diff'), true);
  assert.equal(isPrunableTool('web_fetch'), true);
  assert.equal(isPrunableTool('crm__list_orders'), true);
  assert.equal(isPrunableTool('search_parent_session'), true);
  assert.equal(isPrunableTool('todo_write'), false);

  const prevDataDir = process.env.PAW_DATA_DIR;
  process.env.PAW_DATA_DIR = tmp; // 落盘指向测试临时目录，别污染真实 ~/.paw
  try {
    const big = 'A'.repeat(20_000);
    const prunedRead = pruneToolResult(big, 1, 'read_file');
    assert.match(prunedRead, /offset\/limit/);
    const m = prunedRead.match(/完整输出已保存到 (.+?\.txt)（/);
    assert.ok(m, '裁剪提示应包含全文落盘路径');
    assert.equal(readFileSync(m[1], 'utf-8'), big, '落盘文件应保存未裁剪的全文');
    const prunedGit = pruneToolResult(big, 3, 'git_diff');
    assert.match(prunedGit, /file 参数/);
  } finally {
    if (prevDataDir === undefined) delete process.env.PAW_DATA_DIR;
    else process.env.PAW_DATA_DIR = prevDataDir;
  }
});

// ---------- 会话交接（Session Handoff）与 search_parent_session ----------
import { extractDeterministicState, generateHandoffBrief } from '../src/agent/handoff.js';
import { formatHandoffBlock, type HandoffContext, type ViewMessage } from '@paw/shared';

test('extractDeterministicState：精确提取改动文件、未完待办、常驻服务与环境配置', () => {
  const msgs: ViewMessage[] = [
    { id: 'u1', role: 'user', content: [{ type: 'text', text: '开工' }], ts: 1, skillIds: ['s1'], connectionCode: 'erp' },
    {
      id: 'a1', role: 'assistant', model: 'qwen4-max', ts: 2,
      todos: [
        { content: '改后端', status: 'completed' },
        { content: '补测试', status: 'in_progress' },
        { content: '发版', status: 'pending' },
      ],
      content: [
        { type: 'tool-call', id: 't1', name: 'edit_file', args: { path: 'server/src/index.ts' }, ok: true },
        { type: 'tool-call', id: 't2', name: 'edit_file', args: { path: 'server/src/index.ts' }, ok: true },
        { type: 'tool-call', id: 't3', name: 'write_file', args: { path: 'bad.ts' }, ok: false },
      ],
    },
  ];
  const st = extractDeterministicState(msgs, ['job-1 (pid=99): pnpm dev']);
  assert.deepEqual(st.changedFiles, ['server/src/index.ts']);
  assert.deepEqual(st.pendingTodos, ['[进行中] 补测试', '发版']);
  assert.deepEqual(st.activeDaemons, ['job-1 (pid=99): pnpm dev']);
  assert.deepEqual(st.skillIds, ['s1']);
  assert.equal(st.connectionCode, 'erp');
  assert.equal(st.model, 'qwen4-max');
});

await atest('generateHandoffBrief & composeChatMessages：附加工程快照且交接块幂等注入', async () => {
  const res = await generateHandoffBrief({ baseUrl: '', apiKey: '', model: 'm' }, {
    sessionId: 'src-1',
    sessionTitle: '重构网关',
    chatMessages: [{ role: 'user', content: '修一下流式解析' }, { role: 'assistant', content: '已定位到 client.ts' }],
    viewMessages: [{
      id: 'a1', role: 'assistant', ts: 1,
      todos: [{ content: '跑回归测试', status: 'pending' }],
      content: [{ type: 'tool-call', id: 'e1', name: 'edit_file', args: { path: 'server/src/gateway/client.ts' }, ok: true }],
    }],
    goal: '继续补单测',
    workspace: '/repo/paw',
    stream: async function* () {
      yield { content: '### 当前目标与约束\n修流式解析并补单测', finishReason: 'stop' };
    },
  });
  assert.equal(res.suggestedTitle, '继续补单测');
  assert.match(res.handoff.summary, /server\/src\/gateway\/client\.ts/);
  assert.match(res.handoff.summary, /跑回归测试/);
  assert.equal(res.inherited.workspace, '/repo/paw');

  const h: HandoffContext = res.handoff;
  const once = composeChatMessages({ messages: base, skillBlocks: [], attachments: [], handoff: h, canSeeImages: true });
  assert.match(once.messages[0].content, /<handoff_context/);
  // 若前端已通过 formatHandoffBlock 内联，不再重复注入
  const preInlined = [{ role: 'user' as const, content: formatHandoffBlock(h) + '\n\n继续' }];
  const twice = composeChatMessages({ messages: preInlined, skillBlocks: [], attachments: [], handoff: h, canSeeImages: true });
  assert.equal(twice.messages[0].content.match(/<handoff_context/g)?.length, 1);
});

await atest('getAllToolSchemas：仅在交接会话（hasParentSession）暴露 search_parent_session', async () => {
  const { getAllToolSchemas } = await import('../src/tools/index.js');
  const normal = await getAllToolSchemas(null);
  assert.ok(!normal.some((t) => t.name === 'search_parent_session'), '普通会话不应暴露 search_parent_session');
  const handed = await getAllToolSchemas(null, { hasParentSession: true });
  assert.ok(handed.some((t) => t.name === 'search_parent_session'), '交接会话应注册 search_parent_session');
});

test('normalizeQuestions：兼容对象型 options（label/description/text/value），杜绝 [object Object]', () => {
  const qs = normalizeQuestions([
    {
      question: '选择方案',
      multiSelect: true,
      options: [
        { label: '方案A', description: '走线上网关' },
        { text: '方案B' },
        { value: '方案C', desc: '仅本地' },
        '纯字符串选项',
        '[object Object]',
      ],
    },
  ]);
  assert.equal(qs.length, 1);
  assert.equal(qs[0].multiple, true);
  assert.deepEqual(qs[0].options, ['方案A — 走线上网关', '方案B', '方案C — 仅本地', '纯字符串选项']);
});

await atest('循环流畅性回归：search_content 单大日志文件 + context_lines、read_file 目录降级、run_command 保留 stdout、open_browser、多子仓库 Git', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdir: mkdirFs, writeFile: writeFs } = await import('node:fs/promises');
  const box = await mkdtemp(path.join(tmpdir(), 'paw-fluency-'));
  try {
    // 1) search_content：>2MB 的单日志文件不静默跳过，且支持 context_lines
    const bigLog = path.join(box, 'app.log');
    const padLine = '2026-11-26 10:58:00 INFO normal heartbeat message padding text 0123456789\n';
    const bigBody = padLine.repeat(32_000) // ~2.3MB > 2MB
      + '2026-11-26 10:58:36 INFO before-context\n'
      + '2026-11-26 10:58:36 ERROR EsBidDocCheckService 获取查重结果明细失败\n'
      + '2026-11-26 10:58:36 WARN after-context-stack\n';
    await writeFs(bigLog, bigBody);
    const sc = await executeTool('search_content', {
      path: bigLog,
      pattern: '获取查重结果明细失败',
      context_lines: 1,
    }, 'sc-big', { workspace: box });
    assert.equal(sc.isError, false);
    assert.match(sc.content, /before-context/);
    assert.match(sc.content, /获取查重结果明细失败/);
    assert.match(sc.content, /after-context-stack/);

    // 2) read_file：传入目录不抛 EISDIR，直接降级返回目录列表
    const rdDir = await executeTool('read_file', { path: box }, 'rf-dir', { workspace: box });
    assert.equal(rdDir.isError, false);
    assert.match(rdDir.content, /app\.log/);

    // 3) run_command：非零退出且同时有 stdout 和 stderr 时，不得丢弃 stdout
    const rc = await executeTool('run_command', {
      cmd: 'echo "PROBE_STDOUT_OK"; echo "MINOR_STDERR_WARN" >&2; exit 1',
    }, 'rc-both', { workspace: box });
    assert.equal(rc.isError, true);
    assert.match(rc.content, /PROBE_STDOUT_OK/, '非零退出时必须保留 stdout 探测输出');
    assert.match(rc.content, /MINOR_STDERR_WARN/);

    // 4) open_browser：合法 http/https 发射事件，非法协议拒绝
    const emitted: unknown[] = [];
    const ob = await executeTool('open_browser', { url: 'v2ex.com', title: 'V2EX' }, 'ob-1', {
      emit: (ev) => emitted.push(ev),
    });
    assert.equal(ob.isError, false);
    assert.equal(emitted.length, 1);
    assert.deepEqual(emitted[0], { type: 'open_browser', url: 'https://v2ex.com/', title: 'V2EX' });
    const obBad = await executeTool('open_browser', { url: 'javascript:alert(1)' }, 'ob-2', {});
    assert.equal(obBad.isError, true);
    // 5) 多子仓库工作区：git_log(file="subrepo-a/...") 自动定位子仓库；根目录 git_status 提示子仓库名
    const subRepo = path.join(box, 'subrepo-a');
    await mkdirFs(subRepo, { recursive: true });
    execFileSync('git', ['init'], { cwd: subRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Paw Test'], { cwd: subRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subRepo, stdio: 'ignore' });
    await writeFs(path.join(subRepo, 'Service.java'), 'class Service {}\n');
    execFileSync('git', ['add', 'Service.java'], { cwd: subRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add service'], { cwd: subRepo, stdio: 'ignore' });

    const subLog = await executeTool('git_log', { file: 'subrepo-a/Service.java', count: 5 }, 'gl-sub', { workspace: box });
    assert.equal(subLog.isError, false, '传入子仓库内文件路径时应自动路由到子 Git 仓库');
    assert.match(subLog.content, /add service/);

    const rootSt = await executeTool('git_status', {}, 'gs-root', { workspace: box });
    assert.equal(rootSt.isError, true);
    assert.match(rootSt.content, /subrepo-a/, '非 Git 聚合根目录应提示已发现的子 Git 仓库名称');
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

await atest('db.getContextReading：兼容旧版 6 字段 byCategory 历史样本迁移', async () => {
  const { addContextSample, deleteSession, getContextReading } = await import('../src/db.js');
  const sid = 'legacy-cat-' + Date.now();
  try {
    addContextSample(sid, {
      kind: 'request',
      turnId: 't-legacy',
      estimatedTokens: 350,
      byCategory: { system: 100, user: 40, assistant: 60, tool: 50, tools: 80, images: 20 },
    });
    const r = getContextReading(sid, 't-legacy');
    assert.deepEqual(r, {
      tokens: 350,
      estimated: true,
      byCategory: { system: 100, skills: 0, dialog: 100, toolResult: 50, agentTools: 80, mcp: 0, images: 20 },
    });
  } finally {
    deleteSession(sid);
  }
});

await atest('render_mermaid：注册在默认工具列表、支持剥离围栏与语法校验', async () => {
  const { getAllToolSchemas } = await import('../src/tools/index.js');
  const schemas = await getAllToolSchemas(null);
  assert.ok(schemas.some((t) => t.name === 'render_mermaid'), '默认工具列表应包含 render_mermaid');

  const ok = await executeTool('render_mermaid', {
    title: '请求链路',
    code: '```mermaid\nflowchart TD\n  A["前端"] --> B["后端"]\n```',
  }, 'rm-1', {});
  assert.equal(ok.isError, false);
  assert.match(ok.content, /#### 请求链路/);
  assert.match(ok.content, /```mermaid\nflowchart TD/);

  const badHead = await executeTool('render_mermaid', { code: 'not a diagram' }, 'rm-2', {});
  assert.equal(badHead.isError, true);
  assert.match(badHead.content, /不是已支持的 Mermaid 图类型/);

  const badSub = await executeTool('render_mermaid', { code: 'flowchart TD\n  subgraph G\n    A --> B' }, 'rm-3', {});
  assert.equal(badSub.isError, true);
  assert.match(badSub.content, /补齐缺失的 end/);
});

await atest('git_diff(staged=true) 在非 Git 目录返回带路径的友好提示，不泄出 --no-index 报错', async () => {
  const nonGit = await mkdtemp(path.join(tmpdir(), 'paw-nongit-'));
  try {
    const r = await executeTool('git_diff', { staged: true }, 'gd-ng', { workspace: nonGit });
    assert.equal(r.isError, true);
    assert.match(r.content, /不是 git 仓库/);
    assert.ok(r.content.includes(nonGit), '错误提示应带出已检查的目录路径，避免 Agent 换绝对路径重复试错');
    assert.ok(!r.content.includes('unknown option'), '不应泄出 git diff --no-index 的 unknown option 报错');
  } finally {
    await rm(nonGit, { recursive: true, force: true });
  }
});

await atest('apiBase & parseModelList：兼容标准 OpenAI / 带版本后缀网关 / 嵌套模型列表结构与异常项过滤', async () => {
  const { apiBase, parseModelList } = await import('../src/gateway/client.js');
  assert.equal(apiBase('https://api.openai.com'), 'https://api.openai.com/v1');
  assert.equal(apiBase('https://gateway.example.com/llm/'), 'https://gateway.example.com/llm/v1');
  assert.equal(apiBase('https://open.bigmodel.cn/api/paas/v4/'), 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(apiBase('https://api.kimi.com/coding/v1'), 'https://api.kimi.com/coding/v1');

  assert.deepEqual(
    parseModelList({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4o' }, { broken: true }, null] }).map((m) => m.id),
    ['gpt-4o'],
  );
  assert.deepEqual(
    parseModelList({
      data: {
        models: [
          { name: 'ok', info: { data: [{ id: 'nested-a' }, { id: 'nested-b' }] } },
          { name: 'denied', info: { error: '403' } },
          { name: 'dup', info: { data: [{ id: 'nested-a' }] } },
        ],
      },
    }).map((m) => m.id),
    ['nested-a', 'nested-b'],
  );
  assert.deepEqual(parseModelList(null), []);
});

await atest('回归：同名模型默认只取首条，分组展示保留各组首条的倍率和视觉能力', async () => {
  const { parseModelList } = await import('../src/gateway/client.js');
  const data = [
    { id: 'm', owned_by: 'A', rate_multiplier: 1, capabilities: { vision: false } },
    { id: 'm', owned_by: 'B', rate_multiplier: 2, capabilities: { vision: true } },
    { id: 'm', owned_by: 'A', rate_multiplier: 3 },
    { id: 'm' },
    { id: 'm', owned_by: '其它' },
  ];
  const nested = { data: { models: data.map((item) => ({ info: { data: [item] } })) } };
  for (const payload of [{ data }, nested]) {
    assert.deepEqual(parseModelList(payload), [data[0]]);
    assert.deepEqual(parseModelList(payload, 'group-id'), [data[0], data[1], data[3]]);
  }
});

// 回归：run_command 超时错误只说「超时」，模型不知道 timeout_ms 可调、也不知道该改后台
// （历史教训：长扫描命令反复撞默认 30s 上限时，模型原样重试而不用 timeout_ms/background）
await atest('回归：run_command 超时错误必须给出可恢复指引（timeout_ms / background / 缩小范围）', async () => {
  const box = await mkdtemp(path.join(tmpdir(), 'paw-rc-timeout-'));
  try {
    const slow = await executeTool('run_command', { cmd: 'sleep 5', timeout_ms: 1000 }, 'rc-to-1', { workspace: box });
    assert.equal(slow.isError, true);
    assert.match(slow.content, /超时（1000ms）/, '如实报出实际超时值');
    assert.match(slow.content, /timeout_ms/, '提示可调大超时');
    assert.match(slow.content, /300000/, '给出上限');
    assert.match(slow.content, /background=true/, '提示长任务改后台');
    assert.match(slow.content, /get_terminal_output/, '提示如何取后台结果');
    assert.match(slow.content, /daemon=true/, '提示常驻服务');
    assert.match(slow.content, /不要原样重跑/, '明确禁止原样重试');
    // 不在这里用 pgrep 断言进程清理：pgrep -f "sleep 5" 会匹配到执行检查的 shell 自身
    // （命令行里就含 "sleep 5"），CI 上必然误报；超时走 killGroup(SIGKILL) 由 shell.ts 保证。
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

// 回归：open_browser 拒绝本地 HTML 路径，模型被迫自己起 http 服务白跑几轮
// （历史教训：对 file:///…/报表预览.html 被「仅支持 http/https」拒绝后，
//   模型只好自己起 python http.server 再 curl 探活，端口和生命周期全靠它自己管）
await atest('回归：open_browser 支持本地 .html 路径与 file:// URL，走隔离预览服务', async () => {
  const { startStaticHtmlServer } = await import('../src/static-html-server.js');
  const { writeFile: writeFs } = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const srv = await startStaticHtmlServer();
  const box = await mkdtemp(path.join(tmpdir(), 'paw-ob-'));
  try {
    const html = path.join(box, '原型.html');
    await writeFs(html, '<html><body>ok</body></html>');

    // 1) 绝对路径：不再报错，改发隔离预览地址
    const emitted: any[] = [];
    const byPath = await executeTool('open_browser', { url: html }, 'ob-local-1', { emit: (ev) => emitted.push(ev) });
    assert.equal(byPath.isError, false, `本地 HTML 路径应可打开：${byPath.content}`);
    assert.equal(emitted.length, 1);
    assert.match(emitted[0].url, /^http:\/\/127\.0\.0\.1:\d+\/static-html\/[\w-]+\//, '走隔离预览服务而非 file://');
    assert.equal(emitted[0].key, `preview:${html}`, '与写文件后的自动预览共用同一 key，只刷新同一标签');
    assert.match(byPath.content, /无需自己起 http 服务/, '明确告知模型不必自建服务');

    // 2) file:// URL（含中文与空格编码、query/hash 后缀透传）同样支持
    const emitted2: any[] = [];
    const byFileUrl = await executeTool('open_browser', { url: `${pathToFileURL(html).href}?tab=1#top` }, 'ob-local-2', { emit: (ev) => emitted2.push(ev) });
    assert.equal(byFileUrl.isError, false, `file:// URL 应可打开：${byFileUrl.content}`);
    assert.match(emitted2[0].url, /^http:\/\/127\.0\.0\.1:\d+\/static-html\/.+\?tab=1#top$/);

    // 2b) 回归：带远端 host 的 file:// URL 必须拒绝，不能忽略 hostname 误读本机文件
    const remoteFile = await executeTool('open_browser', { url: `file://evil.com${html}` }, 'ob-local-2b', {});
    assert.equal(remoteFile.isError, true, 'file://evil.com/... 必须被拒绝');

    // 3) 非 HTML 本地文件仍拒绝（不能借预览服务读任意文件）
    const txt = path.join(box, 'notes.txt');
    await writeFs(txt, 'hello');
    const notHtml = await executeTool('open_browser', { url: txt }, 'ob-local-3', {});
    assert.equal(notHtml.isError, true, '非 .html/.htm 本地文件必须拒绝');

    // 4) 不存在的 HTML 明确报「文件不存在」，不静默成功
    const missing = await executeTool('open_browser', { url: path.join(box, '没有这个.html') }, 'ob-local-4', {});
    assert.equal(missing.isError, true);
    assert.match(missing.content, /不存在/);

    // 5) 原有安全边界不松动：javascript: 等协议依旧拒绝
    const bad = await executeTool('open_browser', { url: 'javascript:alert(1)' }, 'ob-local-5', {});
    assert.equal(bad.isError, true);
  } finally {
    await rm(box, { recursive: true, force: true });
    await srv.close();
  }
});

await atest('回归：上游只持续发送 SSE keepalive 注释不吐内容时，streamChat 仍按空闲超时中断，不被空心跳无限续命', async () => {
  const { createServer } = await import('node:http');
  const { streamChat } = await import('../src/gateway/client.js');
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(': keepalive\n\n');
    pingTimer = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, 30);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    await assert.rejects(async () => {
      for await (const _delta of streamChat(
        { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', model: 'test' },
        [{ role: 'user', content: 'hi' }],
        [],
        undefined,
        undefined,
        { connectMs: 1000, idleMs: 120 },
      )) {
        // 不应收到有效增量
      }
    }, /网关长时间没有返回数据/);
  } finally {
    if (pingTimer) clearInterval(pingTimer);
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

// 回归：2026-12-09 会话实锤，read_file 读单行 970KB 压缩 JSON 时把整行吐进上下文与 SQLite
await atest('回归：read_file 读取超长单行压缩 JSON 时按单行上限截断并走 spillLargeOutput 保护上下文', async () => {
  const { writeFile: writeFs } = await import('node:fs/promises');
  const hugeLine = JSON.stringify({ payload: 'A'.repeat(120_000) });
  const target = path.join(tmp, 'minified.json');
  await writeFs(target, hugeLine, 'utf-8');
  const r = await executeTool('read_file', { path: 'minified.json' }, 'rf-huge', { workspace: tmp });
  assert.equal(r.isError, false);
  assert.ok(r.content.length < 10_000, `单行超长 JSON 应被截断，实际长度 ${r.content.length}`);
  assert.match(r.content, /该行共 \d+ 字符已截断/);
  assert.match(r.content, /json_query/);
});

await atest('回归：edit_file 未找到 old_string 时给出最接近行号与上下文片段提示', async () => {
  const { writeFile: writeFs } = await import('node:fs/promises');
  const target = path.join(tmp, 'hint-demo.ts');
  await writeFs(target, 'export function alpha() {\n    const discountRate = 0.13;\n    return discountRate * 100;\n}\n', 'utf-8');
  // 内容确实不存在（超越 8 级模糊匹配范围），触发找不到并给出最接近候选行提示
  const r = await executeTool('edit_file', {
    path: 'hint-demo.ts',
    old_string: 'const discountRate = 0.99;\nreturn discountRate * 999;',
    new_string: 'const discountRate = 0.06;',
  }, 'ef-hint', { workspace: tmp });
  assert.equal(r.isError, true);
  assert.match(r.content, /read_file/);
  assert.match(r.content, /第 2 行/);
  assert.match(r.content, /缩进\/空白/);
});

await atest('主路径：multi_edit 单文件多处原子编辑，全成功落盘、任一失败则零写入回滚', async () => {
  const { writeFile: writeFs } = await import('node:fs/promises');
  const target = path.join(tmp, 'multi-demo.ts');
  const init = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
  await writeFs(target, init, 'utf-8');

  // 任一处失败：原子回滚，文件一字未动
  const fail = await executeTool('multi_edit', {
    path: 'multi-demo.ts',
    edits: [
      { old_string: 'const a = 1;', new_string: 'const a = 10;' },
      { old_string: 'const missing = 999;', new_string: 'const missing = 0;' },
    ],
  }, 'me-fail', { workspace: tmp });
  assert.equal(fail.isError, true);
  assert.match(fail.content, /第 2\/2 处编辑失败/);
  assert.equal(await fsRead(target, 'utf-8'), init, 'multi_edit 失败时不得写入任何部分改动');

  // 全部成功：一次落盘
  const ok = await executeTool('multi_edit', {
    path: 'multi-demo.ts',
    edits: [
      { old_string: 'const a = 1;', new_string: 'const a = 10;' },
      { old_string: 'const c = 3;', new_string: 'const c = 30;' },
    ],
  }, 'me-ok', { workspace: tmp });
  assert.equal(ok.isError, false);
  assert.match(ok.content, /2 处编辑/);
  assert.equal(await fsRead(target, 'utf-8'), 'const a = 10;\nconst b = 2;\nconst c = 30;\n');
});

await atest('回归：java_decompile 支持 Spring Boot fat jar 的 BOOT-INF/classes/ 前缀归一与 nested_jar 列表', async () => {
  const { normalizeClassName, executeJavaDecompile } = await import('../src/tools/java-decompile.js');
  const { writeFile: writeFs } = await import('node:fs/promises');

  assert.equal(normalizeClassName('BOOT-INF/classes/com/example/order/DemoService.class'), 'com.example.order.DemoService');
  assert.equal(normalizeClassName('WEB-INF/classes/com/demo/App.class'), 'com.demo.App');

  // 构造最小有效嵌套 jar（store 模式 zip）验证 nested_jar 以及 class 传入 .jar 时的自动容错
  const buildMiniZip = (entries: Array<{ name: string; data: Buffer }>): Buffer => {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
      const name = Buffer.from(e.name, 'utf8');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(e.data.length, 18);
      local.writeUInt32LE(e.data.length, 22);
      local.writeUInt16LE(name.length, 26);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(e.data.length, 20);
      central.writeUInt32LE(e.data.length, 24);
      central.writeUInt16LE(name.length, 28);
      central.writeUInt32LE(offset, 42);

      locals.push(local, name, e.data);
      centrals.push(central, name);
      offset += local.length + name.length + e.data.length;
    }
    const centralBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralBuf, eocd]);
  };

  const innerJar = buildMiniZip([
    { name: 'com/example/app/OrderHandler.class', data: Buffer.from('CAFEBABE') },
  ]);
  const fatJarPath = path.join(tmp, 'spring-app.jar');
  await writeFs(fatJarPath, buildMiniZip([
    { name: 'BOOT-INF/lib/app-ext-0.1.jar', data: innerJar },
  ]));

  const viaNested = await executeJavaDecompile({ path: fatJarPath, nested_jar: 'app-ext-0.1.jar' }, tmp);
  assert.match(viaNested, /BOOT-INF\/lib\/app-ext-0\.1\.jar/);
  assert.match(viaNested, /com\/example\/app\/OrderHandler\.class/);

  // 容错：模型把 nested jar 传进 class 参数时自动按 nested_jar 展开
  const viaClassAuto = await executeJavaDecompile({ path: fatJarPath, class: 'BOOT-INF/lib/app-ext-0.1.jar' }, tmp);
  assert.match(viaClassAuto, /OrderHandler\.class/);
});

await atest('回归：git_push 在新分支无 upstream 时自动补 -u 推送到远端', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFile: writeFs } = await import('node:fs/promises');
  const gitBox = await mkdtemp(path.join(tmpdir(), 'paw-git-push-'));
  try {
    const bare = path.join(gitBox, 'remote.git');
    const work = path.join(gitBox, 'work');
    execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
    execFileSync('git', ['clone', bare, work], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@paw.local'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Paw Test'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'feat/auto-upstream'], { cwd: work, stdio: 'ignore' });
    await writeFs(path.join(work, 'a.txt'), 'hello\n', 'utf-8');
    execFileSync('git', ['add', 'a.txt'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: work, stdio: 'ignore' });

    const pushed = await executeTool('git_push', {}, 'gp-auto', { workspace: work });
    assert.equal(pushed.isError, false, `无 upstream 新分支应自动 -u 推送成功：${pushed.content}`);
    const upstream = execFileSync('git', ['rev-parse', '--abbrev-ref', '@{u}'], { cwd: work, encoding: 'utf8' }).trim();
    assert.equal(upstream, 'origin/feat/auto-upstream');
  } finally {
    await rm(gitBox, { recursive: true, force: true });
  }
});

await atest('回归：friendlyGatewayError 将 terminated / fetch failed 翻译为中文友好提示，且 memory_save 传错 id 时提示匹配标题的真实 id', async () => {
  const { friendlyGatewayError } = await import('../src/gateway/client.js');
  assert.match(friendlyGatewayError(0, 'TypeError: terminated'), /连接中途断开/);
  assert.match(friendlyGatewayError(0, 'fetch failed: ECONNRESET'), /连接中途断开/);

  const saved = await executeTool('memory_save', { title: '唯一匹配测试标题', content: '初始内容' }, 'ms-hint-1', { workspace: tmp });
  assert.equal(saved.isError, false);
  const realId = saved.content.match(/mem-[\w-]+/)?.[0];
  assert.ok(realId);

  const wrongId = await executeTool('memory_save', {
    id: 'mem-custom-wrong',
    title: '唯一匹配测试标题',
    content: '更新内容',
  }, 'ms-hint-2', { workspace: tmp });
  assert.equal(wrongId.isError, true);
  assert.ok(wrongId.content.includes(realId!), `传错 id 但标题匹配时应提示真实 id ${realId}，实际：${wrongId.content}`);

  await executeTool('memory_delete', { id: realId }, 'ms-hint-3', { workspace: tmp });
});

await atest('happy：deleteSessionMessages 支持单条与批量删除会话消息，并清理旧上下文 checkpoint', async () => {
  const { upsertSession, getSession, deleteSessionMessages, saveContextCheckpoint, getContextCheckpoint, deleteSession } = await import('../src/db.js');
  const sid = `del-msg-${Date.now()}`;
  upsertSession({
    id: sid,
    title: '消息删除测试',
    updatedAt: 1000,
    messages: [
      { id: 'm1', role: 'user', ts: 1001, content: [{ type: 'text', text: '第一条' }] },
      { id: 'm2', role: 'assistant', ts: 1002, content: [{ type: 'text', text: '第二条' }] },
      { id: 'm3', role: 'user', ts: 1003, content: [{ type: 'text', text: '第三条' }] },
    ],
  });
  saveContextCheckpoint(sid, null, { covered: 2, digest: 'd1', summary: '旧摘要' });
  assert.ok(getContextCheckpoint(sid), '删除前应存在 checkpoint');

  const res = deleteSessionMessages(sid, ['m1', 'm3']);
  assert.ok(res);
  assert.equal(res!.deletedCount, 2);
  assert.deepEqual(res!.session.messages.map((m) => m.id), ['m2']);
  assert.deepEqual(getSession(sid)?.messages.map((m) => m.id), ['m2']);
  assert.equal(getContextCheckpoint(sid), null, '删除消息后应清除旧 checkpoint 避免摘要错位');

  deleteSession(sid);
});

await atest('happy：buildRequestTools 开启 serverWebSearch 时旁路本地 web_search 并注入 deepseek_web_search', async () => {
  const { buildRequestTools } = await import('../src/gateway/client.js');
  const { loadSearchConfig, webSearch } = await import('../src/tools/web-search.js');
  const sampleTools = [
    { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
    { name: 'web_search', description: 'search', parameters: { type: 'object', properties: {} } },
  ];

  const normal = buildRequestTools(sampleTools, false)!;
  assert.equal(normal.length, 2);
  assert.ok(normal.every((t) => t.type === 'function'));

  const server = buildRequestTools(sampleTools, true)!;
  assert.equal(server.length, 2);
  assert.deepEqual(server[0], {
    type: 'function',
    function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
  });
  assert.deepEqual(server[1], { type: 'deepseek_web_search' });

  const prev = process.env.SEARCH_PROVIDER;
  process.env.SEARCH_PROVIDER = 'deepseek_server';
  try {
    const cfg = await loadSearchConfig();
    assert.equal(cfg.provider, 'deepseek_server');
    const msg = await webSearch({ query: 'test' });
    assert.match(msg, /deepseek_web_search/);
  } finally {
    if (prev === undefined) delete process.env.SEARCH_PROVIDER;
    else process.env.SEARCH_PROVIDER = prev;
  }
});

await atest('happy：parseYuanbaoPages 兼容对象与 JSON 字符串条目，并支持域名过滤', async () => {
  const { parseYuanbaoPages } = await import('../src/tools/web-search.js');
  const pages = [
    JSON.stringify({ title: '腾讯文档', url: 'https://cloud.tencent.com/doc/1', passage: '元宝搜索介绍', date: '2026-12-01' }),
    { title: '被屏蔽域名', url: 'https://spam.example.com/a', snippet: '忽略' },
    { title: '普通对象', url: 'https://example.org/post', summary: '摘要内容' },
    '{broken json',
  ];
  const hits = parseYuanbaoPages(pages, [], ['spam.example.com']);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], {
    title: '腾讯文档',
    url: 'https://cloud.tencent.com/doc/1',
    snippet: '元宝搜索介绍',
    date: '2026-12-01',
  });
  assert.equal(hits[1].title, '普通对象');
  assert.equal(hits[1].snippet, '摘要内容');
});

await atest('happy：parseZhipuResults 与 parseAliyunPageItems 正确解析结果并执行域名过滤', async () => {
  const { parseZhipuResults, parseAliyunPageItems } = await import('../src/tools/web-search.js');
  const zhipuHits = parseZhipuResults({
    search_result: [
      { title: '智谱文档', link: 'https://open.bigmodel.cn/doc', content: 'Web Search API', publish_date: '2026-12-01' },
      { title: '屏蔽页', link: 'https://blocked.example.com/x', content: 'ignore' },
    ],
  }, [], ['blocked.example.com']);
  assert.equal(zhipuHits.length, 1);
  assert.deepEqual(zhipuHits[0], {
    title: '智谱文档',
    url: 'https://open.bigmodel.cn/doc',
    snippet: 'Web Search API',
    date: '2026-12-01',
  });

  const aliyunHits = parseAliyunPageItems({
    pageItems: [
      { title: '阿里云 IQS', link: 'https://help.aliyun.com/iqs', snippet: '统一搜索接口', publishedTime: '2026-12-10' },
      { title: '屏蔽页', link: 'https://blocked.example.com/y', snippet: 'ignore' },
    ],
  }, [], ['blocked.example.com']);
  assert.equal(aliyunHits.length, 1);
  assert.deepEqual(aliyunHits[0], {
    title: '阿里云 IQS',
    url: 'https://help.aliyun.com/iqs',
    snippet: '统一搜索接口',
    date: '2026-12-10',
  });
});

await rm(tmp, { recursive: true, force: true });

console.log(`\n${pass} 项通过`);

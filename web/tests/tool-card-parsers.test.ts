import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  activeRunStatusLabel,
  extractErrorSnippet,
  foldGroupLabel,
  groupExecutionBlocks,
  hasRichExecutionOutput,
  resolveExecutionCardOpen,
  summarizeSubagentGroup,
} from '../src/lib/tool-execution.js';
import { formatBytes, parseFileListOutput } from '../src/lib/file-list.js';
import { parseGitLogOutput, parseGitStatusOutput } from '../src/lib/git-output.js';
import { looksLikeRichMarkdown, tokenizeJsonLine, tryFormatJson } from '../src/lib/format-output.js';
import {
  parseArchiveListOutput,
  parseArchiveReadOutput,
  parseCliFixedTable,
  parseMemorySearchOutput,
  parseUserSteer,
} from '../src/lib/extra-cards.js';
import { buildLocalImageUrl, parseReadImageResult, stripAttachmentHash } from '../src/lib/read-image.js';
import { hasBrowserScreenshotOutput, parseBrowserVisualResult } from '../src/lib/browser-card.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('list_dir 按目录优先排序、去掉重复路径前缀并格式化体积', () => {
  const raw = [
    '/Users/dev/proj/README.md (2048B)',
    '/Users/dev/proj/src/',
    '/Users/dev/proj/package.json (512B)',
  ].join('\n');
  const res = parseFileListOutput('list_dir', raw, '/Users/dev/proj');
  assert.ok(res);
  assert.equal(res.dirCount, 1);
  assert.equal(res.fileCount, 2);
  assert.equal(res.rootDisplay, '~/proj');
  assert.equal(res.entries[0].name, 'src');
  assert.equal(res.entries[0].isDir, true);
  assert.equal(res.entries[1].name, 'package.json');
  assert.equal(res.entries[1].sizeLabel, '512 B');
  assert.equal(res.entries[2].sizeLabel, '2.0 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
});

test('search_file 提取相对目录并保留截断提示', () => {
  const raw = [
    '/Users/dev/proj/web/src/a.tsx',
    '/Users/dev/proj/web/src/sub/b.tsx',
    '… 命中超过 200 条，已截断',
  ].join('\n');
  const res = parseFileListOutput('search_file', raw, '/Users/dev/proj/web');
  assert.ok(res);
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].name, 'a.tsx');
  assert.equal(res.entries[0].dirDisplay, 'src');
  assert.equal(res.entries[1].dirDisplay, 'src/sub');
  assert.ok(res.truncatedNote?.includes('200'));
});

test('git_status 与 git_log 结构化解析', () => {
  const st = parseGitStatusOutput('## main...origin/main [ahead 1]\n M web/src/styles.css\n?? new.ts\n');
  assert.ok(st);
  assert.equal(st.branch, 'main');
  assert.equal(st.tracking, 'origin/main');
  assert.equal(st.aheadBehind, 'ahead 1');
  assert.equal(st.entries.length, 2);
  assert.equal(st.entries[0].tone, 'mod');
  assert.equal(st.entries[1].tone, 'untracked');

  const log = parseGitLogOutput('609bb4b 2026-12-05 CBQZOVO feat(tools): 优化卡片\n591c9db 2026-12-04 CBQZOVO feat(vision): 动态判定');
  assert.ok(log);
  assert.equal(log.length, 2);
  assert.equal(log[0].hash, '609bb4b');
  assert.equal(log[0].author, 'CBQZOVO');
  assert.equal(log[0].subject, 'feat(tools): 优化卡片');
});

test('JSON 识别美化与词法切分，以及富 Markdown 判定', () => {
  const formatted = tryFormatJson('{"ok":true,"count":3,"msg":"hi","err":null}');
  assert.ok(formatted);
  const tokens = tokenizeJsonLine('  "ok": true,');
  assert.ok(tokens.some((t) => t.type === 'key' && t.text === '"ok"'));
  assert.ok(tokens.some((t) => t.type === 'bool' && t.text === 'true'));
  assert.equal(tryFormatJson('plain text'), null);

  assert.equal(looksLikeRichMarkdown('## 标题\n- 条目'), true);
  assert.equal(looksLikeRichMarkdown('ok'), false);
});

test('回归：memory_search / archive_list / archive_read / user_steer / docker ps 固定列表解析', () => {
  const mem = parseMemorySearchOutput('[mem-123] 皮肤路线 (UI,theme,layout)\n正文第一行\n正文第二行');
  assert.ok(mem);
  assert.equal(mem.length, 1);
  assert.equal(mem[0].id, 'mem-123');
  assert.deepEqual(mem[0].tags, ['UI', 'theme', 'layout']);
  assert.equal(mem[0].body, '正文第一行\n正文第二行');

  const arcList = parseArchiveListOutput('归档: /tmp/demo.zip\n条目 2 (文件 1, 目录 1)\n-   112B  config/env.json\nd      -  assets/');
  assert.ok(arcList);
  assert.equal(arcList.archiveName, 'demo.zip');
  assert.equal(arcList.entries.length, 2);
  assert.equal(arcList.entries[0].name, 'env.json');
  assert.equal(arcList.entries[0].dir, 'config');
  assert.equal(arcList.entries[1].isDir, true);

  const arcRead = parseArchiveReadOutput('[archive_read] /tmp/demo.zip ! config/env.json (184 字节)\n{"ok":true}');
  assert.ok(arcRead);
  assert.equal(arcRead.archiveName, 'demo.zip');
  assert.equal(arcRead.entryPath, 'config/env.json');
  assert.equal(arcRead.sizeLabel, '184 字节');
  assert.equal(arcRead.body, '{"ok":true}');

  const steer = parseUserSteer('@"image.png"好了好了\n\n[附带图片: image.png (/Users/dev/.paw/attachments/1.png, 需要查看画面)]');
  assert.equal(steer.text, '好了好了');
  assert.deepEqual(steer.attachments, ['image.png']);

  const cliTbl = parseCliFixedTable([
    'CONTAINER ID   IMAGE          STATUS         NAMES',
    '22198e104628   paw-rag:2.0    Up 10 days     paw-rag',
    '5c29f6971341   qdrant:latest  Up 10 days     paw-rag-qdrant',
  ].join('\n'));
  assert.ok(cliTbl);
  assert.deepEqual(cliTbl.headers, ['CONTAINER ID', 'IMAGE', 'STATUS', 'NAMES']);
  assert.equal(cliTbl.rows.length, 2);
  assert.equal(cliTbl.rows[0][3], 'paw-rag');
});

test('回归：read_image 解析器剥离内部回执文案与 12 位哈希前缀，提取分辨率/关注重点与缩略图地址', () => {
  assert.equal(stripAttachmentHash('5901c2eb7218-image.png'), 'image.png');
  assert.equal(stripAttachmentHash('normal.png'), 'normal.png');

  const url = buildLocalImageUrl('/Users/dev/.paw/attachments/sess1/5901c2eb7218-image.png');
  assert.equal(
    url,
    '/api/fs/raw?root=%2FUsers%2Fdev%2F.paw%2Fattachments%2Fsess1&path=5901c2eb7218-image.png',
  );

  const direct = parseReadImageResult(
    {
      path: '/Users/dev/.paw/attachments/sess1/5901c2eb7218-image.png',
      question: '看表格列结构',
    },
    '已读取图片 5901c2eb7218-image.png（1920×1080 · PNG · 248KB），画面紧随本条工具结果之后以 [read_image: 5901c2eb7218-image.png] 呈现，请直接查看画面并继续，无需重复调用 read_image。\n\n用户特别关注：看表格列结构',
  );
  assert.equal(direct.mode, 'direct');
  assert.equal(direct.displayName, 'image.png');
  assert.equal(direct.dimensions, '1920×1080');
  assert.equal(direct.format, 'PNG');
  assert.equal(direct.sizeText, '248KB');
  assert.equal(direct.question, '看表格列结构');
  assert.equal(direct.description, undefined, '视觉直读模式不把内部回执原文当作画面描述');

  const described = parseReadImageResult(
    { path: '/work/demo/ui.png' },
    '页面顶部是导航栏，中间是一个包含 6 列的数据表格。',
  );
  assert.equal(described.mode, 'described');
  assert.equal(described.displayName, 'ui.png');
  assert.equal(described.description, '页面顶部是导航栏，中间是一个包含 6 列的数据表格。');
});

test('主路径：parseBrowserVisualResult 解析 browser_screenshot 与 browser_snapshot 截图预览信息', () => {
  const shot = parseBrowserVisualResult(JSON.stringify({
    tabId: 2,
    url: 'http://localhost:5200/#/main',
    title: '示例管理后台',
    screenshotPath: '/tmp/paw-browser-shots/shot-1700.png',
    width: 1280,
    height: 800,
    sizeBytes: 153600,
  }));
  assert.equal(shot.title, '示例管理后台');
  assert.equal(shot.url, 'http://localhost:5200/#/main');
  assert.equal(shot.dimensions, '1280×800');
  assert.equal(shot.sizeText, '150.0 KB');
  assert.equal(
    shot.previewUrl,
    '/api/fs/raw?root=%2Ftmp%2Fpaw-browser-shots&path=shot-1700.png',
  );

  const snap = parseBrowserVisualResult(JSON.stringify({
    tabId: 2,
    url: 'http://localhost:5200/#/main',
    title: '示例管理后台',
    totalElements: 120,
    elements: [{ ref: 1, tag: 'input' }, { ref: 2, tag: 'a' }],
  }));
  assert.equal(snap.elementCount, 2);
  assert.equal(snap.totalElements, 120);
  assert.equal(snap.previewUrl, '');

  const fullJpeg = parseBrowserVisualResult(JSON.stringify({
    screenshotPath: '/tmp/paw-browser-shots/shot-1701.jpg',
    format: 'jpeg',
    fullPage: true,
    width: 1280,
    height: 3600,
    sizeBytes: 204800,
  }));
  assert.equal(fullJpeg.format, 'JPEG');
  assert.equal(fullJpeg.fullPage, true);
  assert.equal(fullJpeg.dimensions, '1280×3600');
});

test('回归：browser_screenshot 与带截图的 browser_snapshot 被识别为视觉成果块，纯 DOM browser_snapshot 不误判为截图', () => {
  assert.equal(
    hasBrowserScreenshotOutput('browser_screenshot', JSON.stringify({ screenshotPath: '/tmp/paw-browser-shots/shot-1.png' })),
    true,
  );
  assert.equal(
    hasBrowserScreenshotOutput('browser_snapshot', JSON.stringify({ elements: [], screenshotPath: '/tmp/paw-browser-shots/shot-2.png' })),
    true,
  );
  assert.equal(
    hasBrowserScreenshotOutput('browser_snapshot', JSON.stringify({ elements: [{ ref: 1, tag: 'button' }] })),
    false,
  );
  assert.equal(
    hasBrowserScreenshotOutput('browser_act', JSON.stringify({ screenshotPath: '/tmp/paw-browser-shots/shot-3.png' })),
    false,
  );
});

test('回归：中途提醒把粘贴文本占位符和 file 原文显示在标题和正文里', () => {
  const name = '粘贴文本 (452字)';
  const content = '原文[附带文件：不是附件]\n</file>\n后面的内容也要保留';
  const block = `<file name="${name}" mime="text/plain" size="1098">\n${content}\n</file>`;
  const parsed = parseUserSteer(`@"${name}"这个还没做完呢。\n\n${block}`);
  assert.equal(parsed.text, '这个还没做完呢。');
  assert.deepEqual(parsed.items, [{ name, kind: 'text', content }]);
  const mixed = parseUserSteer(`[附带图片：a.png]\n${block.replace(name, '粘贴文本 #2 (3行)')}`);
  assert.equal(mixed.text, '');
  assert.deepEqual(mixed.attachments, ['a.png', '粘贴文本 #2 (3行)']);
  assert.equal(parseUserSteer(block.replace(name, 'demo.txt')).text.includes('demo.txt'), true);
});

test('回归：中途提醒剥离 @"image.png" 占位符与全角括号系统送达提示', () => {
  const s1 = parseUserSteer(
    '@"image.png"可以了\n\n[附带图片：image.png（画面已随本提醒一并送达，请直接查看，无需调用 read_image）]',
  );
  assert.equal(s1.text, '可以了');
  assert.deepEqual(s1.attachments, ['image.png']);
  assert.deepEqual(s1.items, [{ name: 'image.png', kind: 'image' }]);

  const sPasted = parseUserSteer(
    '我保存的时候别的数据被冲掉了 @"粘贴文本 (16行)"\n\n[附带文件: 粘贴文本 (16行)]',
  );
  assert.equal(sPasted.text, '我保存的时候别的数据被冲掉了');
  assert.deepEqual(sPasted.items, [{ name: '粘贴文本 (16行)', kind: 'text' }]);

  const sFile = parseUserSteer('看这个日志\n\n[附带文件: error.log (/tmp/error.log)]');
  assert.deepEqual(sFile.items, [{ name: 'error.log', kind: 'file' }]);

  const s2 = parseUserSteer(
    '@"image.png"@"image.png"再看一眼\n\n[附带图片：image.png（画面已随本提醒一并送达）]\n[附带图片：image.png（画面已随本提醒一并送达）]',
  );
  assert.equal(s2.text, '再看一眼');
  assert.deepEqual(s2.attachments, ['image.png', 'image.png']);

  const s3 = parseUserSteer(
    '@"截图 (1).png"\n\n[附带图片：截图 (1).png（画面已随本提醒一并送达，请直接查看，无需调用 read_image）]',
  );
  assert.equal(s3.text, '');
  assert.deepEqual(s3.attachments, ['截图 (1).png']);
});

test('happy：Shell/Python/Log 执行卡片运行中与失败默认展开，普通执行成功收起为单行摘要，且尊重手动切换', () => {
  assert.equal(resolveExecutionCardOpen(null, { running: true, failed: false }), true);
  assert.equal(resolveExecutionCardOpen(null, { running: false, failed: false }), false);
  assert.equal(resolveExecutionCardOpen(null, { running: false, failed: true }), true);
  assert.equal(resolveExecutionCardOpen(null, { running: false, failed: false, hasRichResult: true }), true);
  assert.equal(resolveExecutionCardOpen(true, { running: false, failed: false }), true);
  assert.equal(resolveExecutionCardOpen(false, { running: true, failed: true }), false);

  assert.equal(hasRichExecutionOutput('all passed'), false);
  assert.equal(hasRichExecutionOutput('```mermaid\ngraph TD\nA-->B\n```'), true);
  assert.equal(hasRichExecutionOutput('NAME   STATUS   PORT\nweb    Up       3000\napi    Up       8080'), true);

  for (const rel of [
    '../src/components/tool-cards/ShellCard.tsx',
    '../src/components/tool-cards/PythonCard.tsx',
    '../src/components/tool-cards/LogCard.tsx',
  ]) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.match(src, /resolveExecutionCardOpen/, rel);
    assert.doesNotMatch(src, /useState\(true\)/, `${rel} 不应默认强制展开所有成功执行`);
  }
});

test('happy：失败错误摘要剥离 ANSI 并优先定位错误行，并行子代理与连续成功工具按组汇总', () => {
  assert.equal(extractErrorSnippet('\x1b[31mError: HTTP 502 Bad Gateway\x1b[0m\ndetails'), 'Error: HTTP 502 Bad Gateway');
  assert.equal(extractErrorSnippet('normal line\nHTTP 403 Forbidden\nmore'), 'HTTP 403 Forbidden');
  assert.equal(extractErrorSnippet('', '执行失败'), '执行失败');

  const subSrc = readFileSync(fileURLToPath(new URL('../src/components/tool-cards/SubagentCard.tsx', import.meta.url)), 'utf8');
  assert.match(subSrc, /tool-error-preview/, '失败子代理在收起态应渲染错误摘要');
  const genSrc = readFileSync(fileURLToPath(new URL('../src/components/tool-cards/GenericCard.tsx', import.meta.url)), 'utf8');
  assert.match(genSrc, /tool-error-preview/, '通用/MCP 工具失败在收起态也应渲染错误摘要');

  const blocks = [
    { type: 'tool-call' as const, id: 'c1', name: 'run_command', ok: true, output: 'ok' },
    { type: 'tool-call' as const, id: 'c2', name: 'run_command', ok: true, output: 'ok' },
    { type: 'tool-call' as const, id: 'c3', name: 'run_command', ok: true, output: 'ok' },
    { type: 'tool-call' as const, id: 'c4', name: 'run_command', ok: false, output: 'boom' },
    { type: 'tool-call' as const, id: 'sa1', name: 'subagent', ok: true, subagent: { id: 'a', name: '前端检查', agentName: 'explorer', status: 'completed' as const, steps: [] } },
    { type: 'tool-call' as const, id: 'sa2', name: 'subagent', subagent: { id: 'b', name: '后端检查', agentName: 'explorer', status: 'running' as const, steps: [] } },
  ];
  const grouped = groupExecutionBlocks(blocks);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0].fold?.length, 3);
  assert.equal(foldGroupLabel(grouped[0].fold!), '已完成 3 条命令');
  assert.equal(grouped[1].block.type === 'tool-call' && grouped[1].block.id, 'c4', '失败工具不得被折叠隐藏');
  assert.equal(grouped[2].subagents?.length, 2);
  assert.deepEqual(summarizeSubagentGroup(grouped[2].subagents!), { total: 2, completed: 1, running: 1, failed: 0 });

  assert.equal(
    activeRunStatusLabel([{ type: 'tool-call', id: 's1', name: 'subagent', subagent: { id: 'a', name: '前端检查', agentName: 'explorer', status: 'running', steps: [] } }]),
    '正在运行子代理：前端检查',
  );
  assert.equal(
    activeRunStatusLabel([{ type: 'tool-call', id: 't1', name: 'read_file', summary: '读取配置' }]),
    '正在执行：读取配置',
  );
  assert.equal(activeRunStatusLabel([{ type: 'reasoning', text: '分析中' }]), '正在深度思考…');
  assert.equal(activeRunStatusLabel([{ type: 'text', text: '结论' }]), '正在生成回复…');
});

test('回归：带权限确认卡的工具不得进折叠组或并行组，否则审批卡被甩到结论之后', () => {
  const blocks = [
    { type: 'tool-call' as const, id: 'cmd1', name: 'run_command', ok: true, output: 'ok' },
    { type: 'tool-call' as const, id: 'cmd2', name: 'run_command', ok: true, output: 'ok' },
    { type: 'tool-call' as const, id: 'cmd3', name: 'run_command', ok: true, output: 'ok' },
    { type: 'tool-call' as const, id: 'sa1', name: 'subagent', ok: true, subagent: { id: 'a', name: '前端检查', agentName: 'explorer', status: 'completed' as const, steps: [] } },
    { type: 'tool-call' as const, id: 'sa2', name: 'subagent', ok: true, subagent: { id: 'b', name: '后端检查', agentName: 'explorer', status: 'completed' as const, steps: [] } },
  ];
  const grouped = groupExecutionBlocks(blocks, { pinnedToolIds: new Set(['cmd2', 'sa1']) });
  assert.deepEqual(grouped.map((g) => g.block.type === 'tool-call' && g.block.id), ['cmd1', 'cmd2', 'cmd3', 'sa1', 'sa2']);
  assert.ok(grouped.every((g) => !g.fold && !g.subagents && !g.group), '被钉住的工具必须单独成块，审批卡才能紧跟工具');

  const rowSrc = readFileSync(fileURLToPath(new URL('../src/components/MessageRow.tsx', import.meta.url)), 'utf8');
  assert.match(rowSrc, /groupExecutionBlocks\(bodyBlocks, \{ pinnedToolIds, streaming \}\)/);
});

test('回归：流式期间不折叠已完成工具，避免已展开的卡片在眼前突然收起', () => {
  const blocks = [1, 2, 3].map((i) => ({ type: 'tool-call' as const, id: 'c' + i, name: 'run_command', ok: true, output: 'ok' }));
  assert.equal(groupExecutionBlocks(blocks, { streaming: true }).every((g) => !g.fold), true);
  assert.equal(groupExecutionBlocks(blocks).some((g) => g.fold), true, '结束后仍按原策略折叠');
});

test('回归：命令工具名与 Shell 卡片注册表保持一致，避免 execute_command 漏折叠或 exec 走通用卡片', () => {
  const shared = readFileSync(fileURLToPath(new URL('../src/components/tool-cards/shared.tsx', import.meta.url)), 'utf8');
  assert.match(shared, /new Set<string>\(SHELL_TOOL_NAMES\)/, 'Shell 卡片必须复用同一份工具名');
  const blocks = ['run_command', 'bash', 'shell', 'execute_command', 'run_shell'].map((name, i) => ({
    type: 'tool-call' as const, id: 'x' + i, name, ok: true, output: 'ok',
  }));
  const grouped = groupExecutionBlocks(blocks);
  assert.deepEqual(grouped[0].fold?.map((t) => t.name), blocks.map((b) => b.name), '五种命令工具都应可折叠');
  assert.equal(foldGroupLabel(grouped[0].fold!), '已完成 5 项检查与执行', '混用多种命令名时按混合组文案');
  const same = groupExecutionBlocks(blocks.map((b) => ({ ...b, name: 'execute_command' })));
  assert.equal(foldGroupLabel(same[0].fold!), '已完成 5 条命令');
});

console.log(`\n${pass}/${total} 通过`);

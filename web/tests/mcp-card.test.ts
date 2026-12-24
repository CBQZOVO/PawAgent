// MCP 工具卡片与连接选择器：模型/用户都得能一眼看出「这是哪个 MCP 服务」。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolView } from '@paw/shared';

// 卡片链路会间接引入 katex/prosemirror 的 .css，Node ESM 单测下把 .css 当空模块
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
    return nextLoad(url, context);
  },
});

const { default: McpCard, splitMcpToolName } = await import('../src/components/tool-cards/McpCard.js');

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const renderCard = (tool: ToolView) => renderToStaticMarkup(createElement(McpCard, { tool }));

test('主路径：MCP 工具卡片标出服务名与 MCP 徽标，工具名去掉命名空间前缀', () => {
  const html = renderCard({
    id: 'c1', name: 'tfs__tfs_update_workitem', ok: true,
    summary: '更新工作项 1492656 状态',
    args: { id: 1492656, state: 'Resolved' },
    output: '{"ok":true}',
  });
  assert.match(html, /mcp-server-pill/, '应渲染服务名标签');
  assert.match(html, />tfs</, '标签里应是服务名 tfs');
  assert.match(html, /is-mcp/, '应有 MCP 徽标');
  assert.match(html, /tfs_update_workitem/, '工具名应去掉服务前缀');
  assert.ok(!html.includes('tfs__tfs_update_workitem'), '不该再出现带命名空间前缀的完整工具名');
});

test('回归：非 MCP 工具名不误判成 MCP（单下划线、前缀下划线都不算）', () => {
  assert.equal(splitMcpToolName('read_file'), null);
  assert.equal(splitMcpToolName('run_command'), null);
  assert.equal(splitMcpToolName('__leading'), null);
  assert.equal(splitMcpToolName('trailing__'), null);
  assert.deepEqual(splitMcpToolName('tfs__tfs_get_workitem'), { server: 'tfs', tool: 'tfs_get_workitem' });
});

test('回归：失败时先给错误摘要，展开后才看全文', () => {
  const html = renderCard({
    id: 'c2', name: 'tfs__tfs_get_workitem', ok: false,
    output: 'Tool error: 服务端返回 500',
  });
  assert.match(html, /tool-error-preview/, '失败卡片应显示错误摘要条');
  assert.match(html, /查看详情/);
});

test('happy：MCP 卡片与服务标签的样式已就位', () => {
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  assert.match(css, /\.mcp-server-pill\s*\{/, '服务名标签要有样式');
  assert.match(css, /\.simple-badge\.is-mcp\s*\{/, 'MCP 徽标要有样式');
  assert.match(css, /\.msg-skill-chip\.is-mcp\s*\{/, '消息气泡上的 MCP chip 要有样式');
});

test('回归：MCP 工具卡片不复用 McpPage 的 .mcp-card 类名，避免被外层 padding 包出白边', () => {
  const html = renderCard({
    id: 'c3', name: 'heimdall__namespace_list', ok: false,
    output: '403 Forbidden',
  });
  assert.match(html, /class="tool-card mcp-tool-card"/);
  assert.ok(!/\bmcp-card\b/.test(html), '不得挂载会与 McpPage 冲突的 .mcp-card');
});

console.log(`\nmcp-card tests: ${pass}/${total} passed`);

import assert from 'node:assert/strict';
import {
  buildMcpBridgeConfig,
  handleMcpBridgeMessage,
  MCP_BRIDGE_TOKEN,
  verifyMcpBridgeAuth,
} from '../src/gateway/mcp-bridge.js';
import { buildCliArgs } from '../src/gateway/local-cli.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}\n`, err);
    process.exitCode = 1;
  }
}

await test('happy：MCP 桥接鉴权只放行当前进程 Bearer token', () => {
  assert.equal(verifyMcpBridgeAuth(undefined), false);
  assert.equal(verifyMcpBridgeAuth('Bearer wrong'), false);
  assert.equal(verifyMcpBridgeAuth(`Bearer ${MCP_BRIDGE_TOKEN}`), true);
  const cfg = buildMcpBridgeConfig('/tmp/my proj', 9001);
  assert.equal(cfg.mcpServers.paw.type, 'http');
  assert.equal(cfg.mcpServers.paw.url, 'http://127.0.0.1:9001/api/mcp-bridge?workspace=%2Ftmp%2Fmy%20proj');
  assert.equal(cfg.mcpServers.paw.headers.Authorization, `Bearer ${MCP_BRIDGE_TOKEN}`);
});

await test('happy：initialize / ping / notifications/initialized 协议响应正常', async () => {
  const init = await handleMcpBridgeMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init?.id, 1);
  assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, 'paw');

  const ping = await handleMcpBridgeMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 2, result: {} });

  const notif = await handleMcpBridgeMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif, null);
});

await test('happy：tools/list 暴露 Paw 自有工具并排除递归/外部 MCP 工具', async () => {
  const res = await handleMcpBridgeMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const tools = ((res?.result as { tools: Array<{ name: string }> })?.tools) ?? [];
  assert.ok(tools.some((t) => t.name === 'git_status'), '应暴露 git_status 等 Paw 工具');
  assert.ok(!tools.some((t) => t.name === 'subagent'), '不得暴露递归 subagent 工具');
  assert.ok(!tools.some((t) => t.name === 'ask_user'), '不得暴露交互 ask_user 工具');
  assert.ok(!tools.some((t) => t.name.includes('__')), '不得暴露外部 MCP 工具避免嵌套环路');

  const blocked = await handleMcpBridgeMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'subagent', arguments: {} } });
  assert.equal(blocked?.error?.code, -32602);
});

await test('happy：buildCliArgs 为 claude / codebuddy 挂载临时 --mcp-config', () => {
  const mockJson = JSON.stringify({ mcpServers: { paw: { type: 'http', url: 'http://127.0.0.1:8787/api/mcp-bridge' } } });
  const claudeArgs = buildCliArgs('claude', 'hi', 'claude-opus-5-5', 'high', true, mockJson);
  assert.ok(claudeArgs.includes('--mcp-config') && claudeArgs.includes(mockJson));
  const cbArgs = buildCliArgs('codebuddy', 'hi', 'glm-5.3-flash', 'high', true, mockJson);
  assert.ok(cbArgs.includes('--mcp-config') && cbArgs.includes(mockJson));
});

await test('回归：导入 mcp-bridge.ts 不得静态依赖 ../tools/index.js，避免服务端启动循环依赖触发 db TDZ 崩溃', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/gateway/mcp-bridge.ts', import.meta.url), 'utf8');
  assert.ok(!/^import\s+.*['"]\.\.\/tools\/index\.js['"]/m.test(src), '不得在顶层静态 import ../tools/index.js');
});

console.log(`\nmcp-bridge tests: ${passed} passed`);

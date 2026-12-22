// MCP 服务清单块：模型必须看得见「有 MCP 在用、每个服务能干什么」。
// 没有这条时已连接的 MCP 服务等于不存在——实测 6 个服务里 5 个五天内一次都没被用到。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const dir = await mkdtemp(path.join(tmpdir(), 'paw-mcp-block-'));
const pawFile = path.join(dir, 'mcp.json');
process.env.PAW_MCP_CONFIG = pawFile;
process.env.PAW_LEGACY_MCP_CONFIG = path.join(dir, 'paw-mcp-legacy.json');
process.env.PAW_WORKBUDDY_MCP_CONFIG = path.join(dir, 'workbuddy-mcp.json');

// 最小 MCP 服务端：只实现客户端握手与 tools/list 用到的两个方法
const MCP_TOOLS = [
  { name: 'list_defects', description: '查询缺陷列表', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_defect', description: '查询单个缺陷', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
];
const mcpHttp = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const msg = JSON.parse(raw || '{}');
    const reply = (result: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    };
    if (msg.method === 'initialize') {
      reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-defect', version: '1.0.0' },
      });
      return;
    }
    if (msg.method === 'tools/list') {
      reply({ tools: MCP_TOOLS });
      return;
    }
    if (msg.method === 'tools/call') {
      reply({ content: [{ type: 'text', text: 'ok' }] });
      return;
    }
    res.writeHead(202).end(); // 通知类消息无需回包
  });
});
mcpHttp.listen(0, '127.0.0.1');
await once(mcpHttp, 'listening');
const port = (mcpHttp.address() as AddressInfo).port;
await writeFile(pawFile, JSON.stringify({
  mcpServers: { defect: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } },
}), 'utf-8');

const { initMcp, disconnectAllMcp, mcpServerSummaries, mcpServersBlock, formatMcpServersBlock, formatSelectedMcpServerBlock, mcpToolNamesForServer, mcpToolSchemas } = await import('../src/mcp.js');
const { composeChatMessages } = await import('../src/chat-input.js');

try {
  await initMcp();

  await test('主路径：连接上的 MCP 服务出现在清单里（服务名 + 工具全名）', () => {
    const summaries = mcpServerSummaries();
    assert.equal(summaries.length, 1, '应识别出 1 个已连接的 MCP 服务');
    assert.equal(summaries[0].name, 'defect');
    assert.equal(summaries[0].toolCount, 2);
    assert.deepEqual(summaries[0].toolNames, ['defect__get_defect', 'defect__list_defects']);

    const block = mcpServersBlock();
    assert.match(block, /<available_mcp_servers>/);
    assert.match(block, /<\/available_mcp_servers>/);
    assert.match(block, /defect/);
    assert.match(block, /defect__list_defects/);
    assert.match(block, /defect__get_defect/);
    // 必须告诉模型怎么把工具捞出来，否则清单等于没用
    assert.match(block, /tool_search/);
    assert.ok(mcpToolSchemas().some((t) => t.name === 'defect__list_defects'), 'MCP 工具应进入模型工具清单');
  });

  await test('主路径：MCP 清单进到本轮最后一条 user 消息，模型才看得见 MCP', () => {
    const composed = composeChatMessages({
      messages: [
        { role: 'user', content: '第一轮提问' },
        { role: 'assistant', content: '第一轮回答' },
        { role: 'user', content: '第二轮提问' },
      ],
      skillBlocks: [],
      attachments: [],
      canSeeImages: false,
      mcpBlock: mcpServersBlock(),
    });
    const last = composed.messages[composed.messages.length - 1];
    assert.equal(last.role, 'user');
    assert.match(String(last.content), /<available_mcp_servers>/, '清单必须出现在最后一条 user 消息里');
    assert.match(String(last.content), /defect__list_defects/);
    // 早期消息不能被塞进清单：长对话里埋在历史深处模型根本注意不到
    assert.doesNotMatch(String(composed.messages[0].content), /available_mcp_servers/);
  });

  await test('回归：没有 MCP 服务时不注入空清单块', () => {
    assert.equal(formatMcpServersBlock([]), '', '无 MCP 服务时不应产生空块');
    const composed = composeChatMessages({
      messages: [{ role: 'user', content: '提问' }],
      skillBlocks: [],
      attachments: [],
      canSeeImages: false,
      mcpBlock: formatMcpServersBlock([]),
    });
    assert.doesNotMatch(String(composed.messages[0].content), /available_mcp_servers/);
  });

  await test('回归：工具与服务过多时截断，避免清单本身撑爆上下文', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      name: `srv${i}`,
      toolCount: 20,
      toolNames: Array.from({ length: 20 }, (_, j) => `srv${i}__tool_${j}`),
    }));
    const block = formatMcpServersBlock(many);
    assert.match(block, /另有 10 个 MCP 服务未列出/, '超出的服务应给出计数而不是全部展开');
    assert.match(block, /srv0__tool_0/);
    assert.match(block, /等 20 个/, '单服务工具过多时只列前若干个');
    assert.ok(!block.includes('srv25__tool_0'), '被截断掉的服务不应展开工具');
    assert.ok(!block.includes('srv0__tool_12'), '单服务超出的工具不应全部展开');
  });

  await test('主路径：用户指定 MCP 服务后注入 <selected_mcp_server>，并列出该服务的工具', () => {
    const selected = formatSelectedMcpServerBlock('defect');
    assert.match(selected, /<selected_mcp_server name="defect">/);
    assert.match(selected, /defect__list_defects/);
    assert.match(selected, /defect__get_defect/);
    assert.equal(formatSelectedMcpServerBlock('not-exist'), '', '未连接的服务不应生成指定块');

    const composed = composeChatMessages({
      messages: [{ role: 'user', content: '看下缺陷' }],
      skillBlocks: [],
      attachments: [],
      canSeeImages: false,
      mcpBlock: mcpServersBlock(),
      selectedMcpBlock: selected,
    });
    const content = String(composed.messages[0].content);
    assert.match(content, /<selected_mcp_server/, '指定块必须进到本轮 user 消息');
    assert.doesNotMatch(content, /<available_mcp_servers>/, '已指定服务时不再重复注入全量清单');
  });

  await test('主路径：指定的服务工具进常驻清单，模型不必先 tool_search', () => {
    assert.deepEqual(mcpToolNamesForServer('defect'), ['defect__get_defect', 'defect__list_defects']);
    assert.deepEqual(mcpToolNamesForServer('not-exist'), []);
  });
} finally {
  await disconnectAllMcp();
  mcpHttp.close();
  await rm(dir, { recursive: true, force: true });
}

console.log(`\nmcp-servers-block tests: ${pass}/${total} passed`);

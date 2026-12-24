// Paw 内置工具 MCP 桥接服务：
// 以无状态 Streamable HTTP JSON-RPC 2.0 形式把 Paw 自有工具（git_*/memory_*/worklog_*/call_api/sql_query 等）
// 临时挂载给本地 Agent CLI（Claude Code / CodeBuddy 的 --mcp-config），
// 进程级随机 Bearer token 鉴权，不向浏览器或外部进程裸露工具执行入口。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BRIDGE_CONFIG_PATH = path.join(os.homedir(), '.paw', 'mcp-bridge.json');

function loadOrCreateBridgeToken(): string {
  try {
    if (existsSync(BRIDGE_CONFIG_PATH)) {
      const parsed = JSON.parse(readFileSync(BRIDGE_CONFIG_PATH, 'utf8')) as { token?: unknown };
      if (typeof parsed?.token === 'string' && parsed.token.trim().length >= 16) {
        return parsed.token.trim();
      }
    }
  } catch { /* 读取失败则重新生成 */ }
  const token = randomUUID();
  try {
    mkdirSync(path.dirname(BRIDGE_CONFIG_PATH), { recursive: true });
    writeFileSync(BRIDGE_CONFIG_PATH, JSON.stringify({ token }, null, 2), { mode: 0o600 });
  } catch { /* 写入失败仍保留进程内 token */ }
  return token;
}

export const MCP_BRIDGE_TOKEN = loadOrCreateBridgeToken();

const EXCLUDED_BRIDGE_TOOLS = new Set([
  'subagent',
  'ask_user',
  'spawn_session',
  'list_spawned_sessions',
  'structured_output',
]);

export function getMcpBridgeUrl(workspace?: string | null, port = Number(process.env.PORT || 8787)): string {
  const base = `http://127.0.0.1:${port}/api/mcp-bridge`;
  return workspace ? `${base}?workspace=${encodeURIComponent(workspace)}` : base;
}

export function buildMcpBridgeConfig(workspace?: string | null, port?: number): {
  mcpServers: {
    paw: {
      type: 'http';
      url: string;
      headers: Record<string, string>;
    };
  };
} {
  return {
    mcpServers: {
      paw: {
        type: 'http',
        url: getMcpBridgeUrl(workspace, port),
        headers: {
          Authorization: `Bearer ${MCP_BRIDGE_TOKEN}`,
        },
      },
    },
  };
}

export function verifyMcpBridgeAuth(authHeader?: string | null): boolean {
  if (!authHeader) return false;
  const expected = `Bearer ${MCP_BRIDGE_TOKEN}`;
  return authHeader === expected;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export async function listBridgeToolSchemas(workspace?: string | null) {
  // 懒加载 ../tools/index.js：避免顶层循环依赖（index → mcp-bridge → tools → agent/subagent → db → worklog）导致启动报 db TDZ
  const { getAllToolSchemas } = await import('../tools/index.js');
  const all = await getAllToolSchemas(workspace);
  // 只暴露 Paw 自有工具：排除递归代理工具及外部 MCP（避免和 CLI 自身挂载的 MCP 环路嵌套）
  return all.filter((t) => !EXCLUDED_BRIDGE_TOOLS.has(t.name) && !t.name.includes('__'));
}

export async function handleMcpBridgeMessage(
  msg: JsonRpcRequest,
  opts: { workspace?: string | null; signal?: AbortSignal } = {},
): Promise<JsonRpcResponse | null> {
  const id = msg.id ?? null;
  const method = msg.method || '';

  // notification（无 id 或 notifications/*）不回包
  if (method.startsWith('notifications/') || (msg.id === undefined && method !== 'initialize')) {
    return null;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion = typeof msg.params?.protocolVersion === 'string'
        ? msg.params.protocolVersion
        : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'paw', version: '1.0.0' },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      const schemas = await listBridgeToolSchemas(opts.workspace);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: schemas.map((s) => ({
            name: s.name,
            description: s.description,
            inputSchema: s.parameters,
          })),
        },
      };
    }

    if (method === 'tools/call') {
      const params = msg.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};
      if (!name) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: '缺少工具名 name' } };
      }
      if (EXCLUDED_BRIDGE_TOOLS.has(name) || name.includes('__')) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `工具 ${name} 不通过 MCP 桥接暴露` } };
      }
      const { executeTool } = await import('../tools/index.js');
      const res = await executeTool(name, args, `mcp-bridge-${randomUUID().slice(0, 8)}`, {
        workspace: opts.workspace,
        signal: opts.signal,
      });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: res.content }],
          isError: !!res.isError,
        },
      };
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的 MCP 方法：${method}` } };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

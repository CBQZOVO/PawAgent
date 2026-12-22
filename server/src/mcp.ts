// MCP 接入：把外部 MCP server 的工具并入 Paw 工具注册表。
// 支持三种传输：stdio（~/.workbuddy/mcp.json 或 ~/.paw/mcp.json）、
// Streamable HTTP 与 SSE（~/.paw/mcp.json）。
// 用官方 @modelcontextprotocol/sdk，支持启动时连接、界面增删改与热重连。
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { buildShellEnv, killProcessTree, resolveBin } from './tools/background.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { ToolSchema, ToolResult, MessageImage } from '@paw/shared';
import { DATA_DIR } from './paths.js';

export interface McpServerConfig {
  type: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  disabled?: boolean;
}

interface RawServerCfg {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  /** 为 true 时跳过连接；若同时无 url/command 则视为屏蔽 ~/.workbuddy/mcp.json 同名项的墓碑 */
  disabled?: boolean;
  /** 来自哪个配置文件（只给页面展示） */
  source?: string;
}

interface ConnectedServer {
  name: string;
  client: Client;
  /** stdio 子进程 pid：client.close() 超时后按进程组兜底清理 */
  pid?: number;
  tools: Map<string, { schema: ToolSchema; originalName: string; readOnly: boolean }>;
}

/** 页面展示用：配置过的所有 server 都留一份，连接失败与已禁用的也保留 */
export interface McpServerView {
  name: string;
  status: 'connecting' | 'connected' | 'failed' | 'disabled';
  transport: 'HTTP' | 'SSE' | 'STDIO';
  source: string;
  target: string;
  toolCount: number;
  error?: string;
  /** 401/Unauthorized：需要用户补全 OAuth/Authorization 才能连上 */
  authRequired?: boolean;
  config: McpServerConfig;
}

const servers: ConnectedServer[] = [];
const serverViews = new Map<string, McpServerView>();
// 每个 MCP 服务名对应的连接代际号：每次重连/删除都会递增，旧连接异步返回后发现代际号过期就直接关闭丢弃，防止竞态覆盖
const connectGeneration = new Map<string, number>();
// 同一服务的并发失效只需重连一次，避免多条工具调用各自触发连接风暴
const reconnecting = new Map<string, Promise<void>>();
// 重连失败次数：连续失败时退避，避免多条工具调用把坏服务反复拉起
const reconnectAttempts = new Map<string, number>();
const prefix = (server: string, tool: string) => `${server}__${tool}`; // 命名空间，避免重名
const MCP_CONNECT_TIMEOUT_MS = 20_000; // 单个服务建立连接与拉取工具列表的超时上限，防止死进程拖挂服务

const PAW_MCP_SOURCE_LABEL = '~/.paw/mcp.json';

function legacyPawMcpPath(): string {
  return process.env.PAW_LEGACY_MCP_CONFIG
    ? path.resolve(process.env.PAW_LEGACY_MCP_CONFIG)
    : path.join(os.homedir(), 'paw-mcp.json');
}

/** Paw MCP 配置文件路径：~/.paw/mcp.json；首次使用若不存在且旧 ~/paw-mcp.json 存在，自动迁移一份过来 */
function pawMcpPath(): string {
  const target = process.env.PAW_MCP_CONFIG
    ? path.resolve(process.env.PAW_MCP_CONFIG)
    : path.join(DATA_DIR, 'mcp.json');
  if (!existsSync(target)) {
    const legacy = legacyPawMcpPath();
    if (legacy !== target && existsSync(legacy)) {
      try {
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(legacy, target);
        chmodSync(target, 0o600);
      } catch { /* 迁移失败则忽略，按空配置处理 */ }
    }
  }
  return target;
}

function workbuddyMcpPath(): string {
  return process.env.PAW_WORKBUDDY_MCP_CONFIG
    ? path.resolve(process.env.PAW_WORKBUDDY_MCP_CONFIG)
    : path.join(os.homedir(), '.workbuddy', 'mcp.json');
}

function normalizeConfig(cfg: RawServerCfg): McpServerConfig {
  const type: 'stdio' | 'http' | 'sse' =
    cfg.type === 'sse'
      ? 'sse'
      : cfg.type === 'http' || (!!cfg.url && cfg.type !== 'stdio')
        ? 'http'
        : 'stdio';
  const description = cfg.description?.trim() || undefined;
  const disabled = cfg.disabled ? true : undefined;
  if (type === 'http' || type === 'sse') {
    const out: McpServerConfig = { type, url: (cfg.url || '').trim() };
    if (cfg.headers && Object.keys(cfg.headers).length) out.headers = cfg.headers;
    if (description) out.description = description;
    if (disabled) out.disabled = true;
    return out;
  }
  const out: McpServerConfig = { type: 'stdio', command: (cfg.command || '').trim() };
  if (cfg.args?.length) out.args = cfg.args;
  if (cfg.env && Object.keys(cfg.env).length) out.env = cfg.env;
  if (description) out.description = description;
  if (disabled) out.disabled = true;
  return out;
}

async function readMcpFile(filePath: string): Promise<Record<string, RawServerCfg>> {
  try {
    const d = JSON.parse(await readFile(filePath, 'utf-8')) as { mcpServers?: Record<string, RawServerCfg> };
    return d && typeof d.mcpServers === 'object' && d.mcpServers ? d.mcpServers : {};
  } catch {
    return {};
  }
}

// 串行化 ~/.paw/mcp.json 的读-改-写操作，防止同时点保存/删除/导入时后写的请求把前一个请求改掉的配置覆盖丢失
let mcpConfigLock: Promise<void> = Promise.resolve();
async function withPawMcpLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = mcpConfigLock;
  let release!: () => void;
  mcpConfigLock = new Promise<void>((r) => { release = r; });
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

async function writePawMcpFile(mcpServers: Record<string, RawServerCfg>): Promise<void> {
  const filePath = pawMcpPath();
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify({ mcpServers }, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
  await rename(tmp, filePath);
}

/** 加载 MCP 配置：WorkBuddy 的 stdio servers + Paw 自己的配置（覆盖或禁用同名项） */
async function loadConfigs(): Promise<Record<string, RawServerCfg>> {
  const out: Record<string, RawServerCfg> = {};
  // 1. WorkBuddy stdio servers（只收 stdio，跳过 WorkBuddy 内部 http 代理）
  const wb = await readMcpFile(workbuddyMcpPath());
  for (const [name, c] of Object.entries(wb)) {
    if (c?.command) out[name] = { ...c, type: 'stdio', source: '~/.workbuddy/mcp.json' };
  }
  // 2. Paw 自己的（支持 http/sse/stdio，覆盖同名；纯墓碑 { disabled: true } 则移除）
  const paw = await readMcpFile(pawMcpPath());
  for (const [name, c] of Object.entries(paw)) {
    if (!c) continue;
    if (c.disabled && !c.command && !c.url) {
      delete out[name];
    } else {
      out[name] = { ...c, source: PAW_MCP_SOURCE_LABEL };
    }
  }
  return out;
}

async function disconnectOne(s: ConnectedServer): Promise<void> {
  // SDK 的 close() 自己会等 4s（stdin.end + SIGTERM + SIGKILL）；
  // 这里只给它 1.2s，超时后按进程组兜底，避免退出时挂着一把坏 stdio server。
  await Promise.race([
    s.client.close().catch(() => {}),
    new Promise<void>((r) => setTimeout(r, 1200)),
  ]);
  if (s.pid) {
    killProcessTree(s.pid, 'SIGTERM');
    await new Promise<void>((r) => setTimeout(r, 500));
    killProcessTree(s.pid, 'SIGKILL');
  }
}

async function disconnectServer(name: string): Promise<void> {
  connectGeneration.set(name, (connectGeneration.get(name) ?? 0) + 1);
  const matching = servers.filter((s) => s.name === name);
  for (let i = servers.length - 1; i >= 0; i--) {
    if (servers[i].name === name) servers.splice(i, 1);
  }
  await Promise.all(matching.map(disconnectOne));
}

/** 进程退出前断开所有 MCP：stdio 子进程不能变成孤儿 */
export async function disconnectAllMcp(): Promise<void> {
  const all = [...servers];
  servers.length = 0;
  await Promise.all(all.map(disconnectOne));
}

function transportLabel(type: McpServerConfig['type']): McpServerView['transport'] {
  if (type === 'http') return 'HTTP';
  if (type === 'sse') return 'SSE';
  return 'STDIO';
}

async function connectOne(name: string, rawCfg: RawServerCfg): Promise<McpServerView> {
  await disconnectServer(name);
  const myGen = (connectGeneration.get(name) ?? 0) + 1;
  connectGeneration.set(name, myGen);
  const cfg = normalizeConfig(rawCfg);
  const view: McpServerView = {
    name,
    status: cfg.disabled ? 'disabled' : 'connecting',
    transport: transportLabel(cfg.type),
    source: rawCfg.source || PAW_MCP_SOURCE_LABEL,
    target: cfg.type === 'stdio'
      ? [cfg.command, ...(cfg.args || [])].filter(Boolean).join(' ')
      : (cfg.url || ''),
    toolCount: 0,
    config: cfg,
  };
  serverViews.set(name, view);
  if (cfg.disabled) return view;
  const client = new Client({ name: 'paw', version: '0.1.0' });
  try {
    const connectSignal = AbortSignal.timeout(MCP_CONNECT_TIMEOUT_MS);
    let stdioPid: number | undefined;
    if (cfg.type === 'http') {
      const transport = new StreamableHTTPClientTransport(new URL(cfg.url!), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      });
      await client.connect(transport, { signal: connectSignal });
    } else if (cfg.type === 'sse') {
      const transport = new SSEClientTransport(new URL(cfg.url!), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      });
      await client.connect(transport, { signal: connectSignal });
    } else {
      const shellEnv = Object.fromEntries(
        Object.entries(buildShellEnv()).filter(([, v]) => v !== undefined),
      ) as Record<string, string>;
      const transport = new StdioClientTransport({
        command: resolveBin(cfg.command!), args: cfg.args || [], env: { ...shellEnv, ...cfg.env },
      });
      await client.connect(transport, { signal: connectSignal });
      stdioPid = transport.pid ?? undefined;
    }
    const listed = await client.listTools(undefined, { signal: AbortSignal.timeout(MCP_CONNECT_TIMEOUT_MS) });
    if (connectGeneration.get(name) !== myGen) {
      await client.close().catch(() => {});
      return serverViews.get(name) ?? view;
    }
    const tools = new Map<string, { schema: ToolSchema; originalName: string; readOnly: boolean }>();
    for (const t of listed.tools) {
      const p = t.inputSchema as ToolSchema['parameters'];
      const annotations = (t as { annotations?: { readOnlyHint?: boolean } }).annotations;
      tools.set(prefix(name, t.name), {
        schema: {
          name: prefix(name, t.name),
          description: `[${name}] ${t.description || t.name}`,
          parameters: p?.properties ? p : { type: 'object', properties: {} },
        },
        originalName: t.name,
        readOnly: annotations?.readOnlyHint === true,
      });
    }
    servers.push({ name, client, tools, pid: stdioPid });
    view.status = 'connected';
    view.toolCount = tools.size;
    console.log(`  MCP ${name}: ${tools.size} 个工具`);
  } catch (e) {
    await client.close().catch(() => {});
    if (connectGeneration.get(name) !== myGen) {
      return serverViews.get(name) ?? view;
    }
    view.status = 'failed';
    view.authRequired = isMcpAuthError(e);
    view.error = view.authRequired
      ? '需要 OAuth/认证：请在 MCP 配置里填写 headers.Authorization，或先完成服务端授权'
      : (e as Error).message.slice(0, 200);
    console.warn(`  MCP ${name} 连接失败，跳过：${view.error}`);
  }
  return view;
}

/** 启动时连接所有 MCP server，发现工具（失败的不阻塞其他） */
export async function initMcp(): Promise<void> {
  const configs = await loadConfigs();
  await Promise.all(Object.entries(configs).map(([name, cfg]) => connectOne(name, cfg)));
}

/** 重新加载全部 MCP 配置并热重连 */
export async function reloadMcp(): Promise<void> {
  const existing = [...serverViews.keys()];
  await Promise.all(existing.map((n) => disconnectServer(n)));
  serverViews.clear();
  await initMcp();
}

/** 重连单个 MCP server */
export async function reconnectMcpServer(name: string): Promise<McpServerView> {
  const configs = await loadConfigs();
  const cfg = configs[name];
  if (!cfg) throw new Error(`未找到 MCP 服务：${name}`);
  return connectOne(name, cfg);
}

/** 校验并规范化 MCP 配置输入 */
export function validateMcpInput(name: string, input: Partial<McpServerConfig>): { name: string; config: McpServerConfig } {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('服务名称不能为空');
  if (cleanName.includes('__')) throw new Error('服务名称不能包含双下划线 __');
  if (!/^[\w.-]+$/.test(cleanName)) throw new Error('服务名称仅支持字母、数字、下划线、短横线和点');

  const rawType = String(input.type || '').toLowerCase();
  const type: McpServerConfig['type'] =
    rawType === 'sse'
      ? 'sse'
      : rawType === 'http' || rawType === 'streamablehttp' || (!!input.url && rawType !== 'stdio')
        ? 'http'
        : 'stdio';
  const description = String(input.description || '').trim() || undefined;
  const disabled = input.disabled === true ? true : undefined;

  if (type === 'http' || type === 'sse') {
    const url = String(input.url || '').trim();
    if (!url) throw new Error(`${type.toUpperCase()} 模式必须填写服务地址（URL）`);
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error(`无效的 URL：${url}`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('URL 必须以 http:// 或 https:// 开头');
    }
    const headers: Record<string, string> = {};
    if (input.headers && typeof input.headers === 'object') {
      for (const [k, v] of Object.entries(input.headers)) {
        if (k.trim()) headers[k.trim()] = String(v ?? '').trim();
      }
    }
    const config: McpServerConfig = { type, url };
    if (Object.keys(headers).length) config.headers = headers;
    if (description) config.description = description;
    if (disabled) config.disabled = true;
    return { name: cleanName, config };
  }

  const command = String(input.command || '').trim();
  if (!command) throw new Error('STDIO 模式必须填写启动命令');
  const args = Array.isArray(input.args)
    ? input.args.map((a) => String(a).trim()).filter(Boolean)
    : [];
  const env: Record<string, string> = {};
  if (input.env && typeof input.env === 'object') {
    for (const [k, v] of Object.entries(input.env)) {
      if (k.trim()) env[k.trim()] = String(v ?? '');
    }
  }
  const config: McpServerConfig = { type: 'stdio', command };
  if (args.length) config.args = args;
  if (Object.keys(env).length) config.env = env;
  if (description) config.description = description;
  if (disabled) config.disabled = true;
  return { name: cleanName, config };
}

/** 批量导入多个 MCP 服务（写入 ~/.paw/mcp.json 并并行热连接启用项） */
export async function importMcpServers(
  entries: Record<string, Partial<McpServerConfig>>,
  options?: { connect?: boolean },
): Promise<McpServerView[]> {
  const rawList = Object.entries(entries || {});
  if (!rawList.length) throw new Error('mcpServers 为空，至少需要一个服务');

  const validated: Array<{ name: string; config: McpServerConfig }> = [];
  for (const [rawName, rawCfg] of rawList) {
    if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
      throw new Error(`服务「${rawName}」配置必须是对象`);
    }
    try {
      validated.push(validateMcpInput(rawName, rawCfg));
    } catch (e) {
      throw new Error(`服务「${rawName}」：${(e as Error).message}`);
    }
  }

  await withPawMcpLock(async () => {
    const paw = await readMcpFile(pawMcpPath());
    for (const { name, config } of validated) {
      paw[name] = { ...config };
    }
    await writePawMcpFile(paw);
  });

  if (options?.connect === false) {
    return validated.map(({ name, config }) => {
      const view: McpServerView = {
        name,
        status: config.disabled ? 'disabled' : 'failed',
        transport: transportLabel(config.type),
        source: PAW_MCP_SOURCE_LABEL,
        target: config.type === 'stdio'
          ? [config.command, ...(config.args || [])].filter(Boolean).join(' ')
          : (config.url || ''),
        toolCount: 0,
        config,
      };
      serverViews.set(name, view);
      return view;
    });
  }

  return Promise.all(validated.map(({ name, config }) => connectOne(name, { ...config, source: PAW_MCP_SOURCE_LABEL })));
}

/** 新增或编辑一个 MCP 服务（写入 ~/.paw/mcp.json 并立即热连接；支持重命名） */
export async function upsertMcpServer(
  rawName: string,
  input: Partial<McpServerConfig>,
  originalName?: string,
  options?: { connect?: boolean },
): Promise<McpServerView> {
  const { name, config } = validateMcpInput(rawName, input);
  const prev = originalName?.trim();
  if (prev && prev !== name) {
    await disconnectServer(prev);
    serverViews.delete(prev);
  }

  await withPawMcpLock(async () => {
    const paw = await readMcpFile(pawMcpPath());
    const wb = await readMcpFile(workbuddyMcpPath());
    if (prev && prev !== name) {
      if (wb[prev]?.command) paw[prev] = { disabled: true };
      else delete paw[prev];
    }
    paw[name] = { ...config };
    await writePawMcpFile(paw);
  });

  if (options?.connect === false) {
    const view: McpServerView = {
      name,
      status: config.disabled ? 'disabled' : 'failed',
      transport: transportLabel(config.type),
      source: PAW_MCP_SOURCE_LABEL,
      target: config.type === 'stdio'
        ? [config.command, ...(config.args || [])].filter(Boolean).join(' ')
        : (config.url || ''),
      toolCount: 0,
      config,
    };
    serverViews.set(name, view);
    return view;
  }
  return connectOne(name, { ...config, source: PAW_MCP_SOURCE_LABEL });
}

/** 删除一个 MCP 服务（若是 WorkBuddy 导入项则写 disabled 屏蔽，不改动外部文件） */
export async function deleteMcpServer(name: string): Promise<void> {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('服务名称不能为空');
  await disconnectServer(cleanName);
  serverViews.delete(cleanName);

  await withPawMcpLock(async () => {
    const paw = await readMcpFile(pawMcpPath());
    const wb = await readMcpFile(workbuddyMcpPath());
    if (wb[cleanName]?.command) {
      paw[cleanName] = { disabled: true };
    } else {
      delete paw[cleanName];
    }
    await writePawMcpFile(paw);
  });
}

/** 把所有 MCP 工具转成 Paw 的 ToolSchema（给模型看） */
export function mcpToolSchemas(): ToolSchema[] {
  return servers.flatMap((s) => [...s.tools.values()].map((t) => t.schema));
}

/** 单个 MCP 服务在清单里的摘要 */
export interface McpServerSummary {
  name: string;
  description?: string;
  toolCount: number;
  /** 带命名空间前缀的全名（如 tfs__tfs_get_workitem），即模型实际调用的名字 */
  toolNames: string[];
}

/** 已连接且有工具的 MCP 服务摘要（连接失败/未启用的服务不在其中：模型对它们无事可做） */
export function mcpServerSummaries(): McpServerSummary[] {
  return servers
    .filter((s) => s.tools.size > 0)
    .map((s) => ({
      name: s.name,
      description: serverViews.get(s.name)?.config.description?.trim() || undefined,
      toolCount: s.tools.size,
      toolNames: [...s.tools.keys()].sort(),
    }));
}

const MCP_BLOCK_MAX_SERVERS = 20;
const MCP_BLOCK_MAX_TOOLS = 6;

/**
 * 生成 <available_mcp_servers> 块（与 <available_skills> 同构）。
 *
 * 没有这条时模型完全不知道 MCP 存在：工具要么不在清单里（只能盲搜 tool_search），
 * 要么以普通工具形式出现（看不出背后是外部服务）。实测 6 个已连接 MCP 服务里
 * 5 个五天内一次都没被用到——模型不知道它们能干什么。
 */
export function formatMcpServersBlock(summaries: McpServerSummary[]): string {
  if (!summaries.length) return '';
  const lines = summaries.slice(0, MCP_BLOCK_MAX_SERVERS).map((s) => {
    const shown = s.toolNames.slice(0, MCP_BLOCK_MAX_TOOLS);
    const more = s.toolNames.length > shown.length ? ` 等 ${s.toolNames.length} 个` : '';
    const desc = s.description ? `：${s.description}` : '';
    return `- **${s.name}**（${s.toolCount} 个工具）${desc} 工具：${shown.join('、')}${more}`;
  });
  const rest = summaries.length - MCP_BLOCK_MAX_SERVERS;
  if (rest > 0) lines.push(`…另有 ${rest} 个 MCP 服务未列出`);
  return [
    '<available_mcp_servers>',
    'The following MCP servers are connected. Their tools are provided by external MCP servers (not by Paw) and are named "<server>__<tool>".',
    'If a tool is missing from your tool list, load it first with tool_search: query "<server>__" to list that server\'s tools, or "select:tool_a,tool_b" to load exact ones. Then call them like any other tool.',
    ...lines,
    '</available_mcp_servers>',
  ].join('\n');
}

/** 当前已连接 MCP 服务的清单块（无连接时返回空串，调用方据此不注入） */
export function mcpServersBlock(): string {
  return formatMcpServersBlock(mcpServerSummaries());
}

/** 某个已连接 MCP 服务的工具全名（`<server>__<tool>`）；服务不存在或未连接时返回空数组 */
export function mcpToolNamesForServer(serverName: string): string[] {
  const target = servers.find((s) => s.name === serverName);
  return target ? [...target.tools.keys()].sort() : [];
}

/**
 * 用户为本轮消息指定了某个 MCP 服务时注入的说明块。
 * 选中后该服务的工具会直接常驻（不必先 tool_search），这里告诉模型「本轮优先用它」。
 */
export function formatSelectedMcpServerBlock(serverName: string): string {
  const summary = mcpServerSummaries().find((s) => s.name === serverName);
  if (!summary) return '';
  const shown = summary.toolNames.slice(0, 12);
  const more = summary.toolNames.length > shown.length ? ` 等 ${summary.toolNames.length} 个` : '';
  return [
    `<selected_mcp_server name="${summary.name}">`,
    '用户这条消息指定用这个 MCP 服务。它的工具已经可以直接调用（无需先用 tool_search 加载），优先用它们完成任务。',
    `工具：${shown.join('、')}${more}`,
    '工具名里的前缀就是服务名（如 tfs__tfs_get_workitem 属于 tfs）。',
    '</selected_mcp_server>',
  ].join('\n');
}

/** 查询已连接 MCP 工具是否显式声明了 annotations.readOnlyHint === true */
export function isMcpToolReadOnly(name: string): boolean {
  const sep = name.indexOf('__');
  if (sep < 0) return false;
  const serverName = name.slice(0, sep);
  const server = servers.find((s) => s.name === serverName);
  return server?.tools.get(name)?.readOnly === true;
}

const MCP_CALL_TIMEOUT_MS = 60_000;
const MAX_MCP_OUTPUT_CHARS = 100_000;

/** 识别“需要认证”：HTTP/SSE MCP server 常见 401 */
export function isMcpAuthError(error: unknown): boolean {
  const e = error as { message?: string; code?: number } | null;
  const msg = e?.message || '';
  return /\b401\b|unauthorized|invalid\s*token|token\s*expired/i.test(msg);
}

/** 识别“服务端 session 已失效”：不同 MCP server 的文案不一致，统一在这里兜底 */
export function isMcpSessionStaleError(error: unknown): boolean {
  const e = error as { message?: string; code?: number } | null;
  const msg = e?.message || '';
  return /未知或已过期的 MCP 会话|-32000|session.*(expired|not found|unknown|invalid)/i.test(msg)
    || e?.code === 404;
}

/** 同一服务的并发失效共用一次重连；失败也释放等待方，由调用方返回原始错误 */
function reconnectMcpOnce(serverName: string): Promise<void> {
  let pending = reconnecting.get(serverName);
  if (!pending) {
    const attempt = reconnectAttempts.get(serverName) || 0;
    const delay = attempt === 0 ? 0 : Math.min(8000, 1000 * 2 ** Math.min(3, attempt)) + Math.random() * 250;
    pending = (async () => {
      await new Promise<void>((r) => setTimeout(r, delay));
      await reconnectMcpServer(serverName);
      reconnectAttempts.delete(serverName);
    })()
      .catch((e) => {
        reconnectAttempts.set(serverName, Math.min(5, attempt + 1));
        throw e;
      })
      .finally(() => { reconnecting.delete(serverName); });
    reconnecting.set(serverName, pending);
  }
  return pending;
}

/** 将 MCP SDK 返回的 content（含 text / image / structuredContent / _meta）转为统一 ToolResult */
export function formatMcpCallResult(
  name: string,
  r: { content?: unknown; structuredContent?: unknown; _meta?: unknown; isError?: unknown },
): ToolResult {
  const contents = (Array.isArray(r.content) ? r.content : []) as {
    type?: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }[];
  let text = contents
    .filter((c) => c.type === 'text')
    .map((c) => c.text || '')
    .join('\n');
  const images: MessageImage[] = [];
  for (const c of contents) {
    if (c.type === 'image' && typeof c.data === 'string' && c.data.trim()) {
      const mime = (typeof c.mimeType === 'string' && c.mimeType.startsWith('image/')) ? c.mimeType : 'image/png';
      const url = c.data.startsWith('data:') ? c.data : `data:${mime};base64,${c.data}`;
      images.push({ url, label: `${name}#${images.length + 1}` });
    }
  }
  // MCP 规范里的结构化结果以前被静默丢弃；序列化后模型也能读到机器可读部分
  if (r.structuredContent !== undefined) {
    text += `${text ? '\n' : ''}[structuredContent]\n${JSON.stringify(r.structuredContent)}`;
  }
  if (r._meta && typeof r._meta === 'object' && Object.keys(r._meta as object).length) {
    text += `${text ? '\n' : ''}[_meta]\n${JSON.stringify(r._meta)}`;
  }
  if (text.length > MAX_MCP_OUTPUT_CHARS) {
    text = text.slice(0, MAX_MCP_OUTPUT_CHARS) + `\n…[MCP 输出过大已截断，原始 ${text.length} 字符]`;
  }
  if (images.length) {
    const imgHint = `已附带 ${images.length} 张图片，画面紧随本条工具结果之后呈现，请直接查看画面并继续。`;
    text = text ? `${text}\n${imgHint}` : imgHint;
  }
  return {
    tool_call_id: name,
    content: text || '(工具无文本输出)',
    ...(images.length ? { images } : {}),
    isError: !!r.isError,
  };
}

/** 执行一个 MCP 工具；name 带 server__ 前缀，找不到返回 null（交给内置工具处理） */
export async function executeMcpTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult | null> {
  const sep = name.indexOf('__');
  if (sep < 0) return null;
  const serverName = name.slice(0, sep);
  const server = servers.find((s) => s.name === serverName);
  const tool = server?.tools.get(name);
  if (!server || !tool) return null;

  const call = async (client: Client, originalName: string) => {
    const timeoutSig = AbortSignal.timeout(MCP_CALL_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
    try {
      return await client.callTool({ name: originalName, arguments: args }, undefined, { signal: combined });
    } catch (e) {
      if (timeoutSig.aborted && !signal?.aborted) {
        throw new Error(`MCP 工具响应超时（${MCP_CALL_TIMEOUT_MS / 1000}s）`);
      }
      throw e;
    }
  };

  try {
    let r: Awaited<ReturnType<Client['callTool']>>;
    try {
      r = await call(server.client, tool.originalName);
    } catch (e) {
      if (!isMcpSessionStaleError(e)) throw e;
      // Streamable HTTP 的 session id 由 SDK 缓存：服务端过期后必须换新连接，否则后续调用会一直复用坏 id
      await reconnectMcpOnce(serverName);
      const fresh = servers.find((s) => s.name === serverName);
      const freshTool = fresh?.tools.get(name);
      if (!fresh || !freshTool) throw e;
      r = await call(fresh.client, freshTool.originalName);
    }
    return formatMcpCallResult(name, r as { content?: unknown; structuredContent?: unknown; _meta?: unknown; isError?: unknown });
  } catch (e) {
    return { tool_call_id: name, content: `MCP 工具调用失败：${(e as Error).message}`, isError: true };
  }
}

/** 所有配置过的 server（含失败项，给 API 展示） */
export function mcpServerViews(): McpServerView[] {
  return [...serverViews.values()];
}

/** 已连接 server 的名字（兼容旧调用方） */
export function mcpServerNames(): string[] {
  return servers.map((s) => s.name);
}

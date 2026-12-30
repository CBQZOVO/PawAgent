// Paw 宿主 ReAct 主循环适配（内核引擎在 @paw/kernel；工具元信息全部由 pawPlugins 声明）
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONTEXT_WINDOW_TOKENS, toolStepSummary, type AgentEvent, type ChatMessage } from '@paw/shared';
import { isReadOnlySql } from '../tools/sql.js';
import { contextBudgetTokens } from './context.js';
import {
  canonicalToolKey,
  isSafeReadOnlyShellCommand,
  parseToolArguments,
  runAgent as kernelRunAgent,
  type SteeringInput,
  type StreamChatFn,
  type ToolResourceAccess,
  type ToolRuntime,
} from '@paw/kernel';
import { streamChat, type GatewayConfig } from '../gateway/client.js';
import { loadSearchConfig } from '../tools/web-search.js';
import { isLocalCliModel, streamLocalCliEvents } from '../gateway/local-cli.js';
import { loadPersonaPrompt, withPersona } from '../persona.js';
import { loadWorkspaceBlock } from '../workspace.js';
import { getAllToolSchemas, executeTool, REMOTE_DOCUMENT_TOOL_NAMES } from '../tools/index.js';
import { isPrunableTool, pruneToolResult } from '../tools/prune.js';
import { normalizeQuestions } from '../tools/ask-user.js';
import { pawPlugins } from '../plugins/index.js';
import { isMcpToolReadOnly, mcpToolNamesForServer } from '../mcp.js';
import { dbCheckpointStore } from './session-context.js';

export { canonicalToolKey, parseToolArguments };

/** 纯元信息/外部只读工具：完全不碰本地工作区文件，与任何文件读写都零冲突，可任意并发 */
const ISOLATED_META_READONLY_TOOLS = new Set([
  'todo_write',
  'render_mermaid',
  'render_table',
  'web_search',
  'web_fetch',
  'search_parent_session',
  'read_session',
  'memory_search',
  'worklog_list',
  'load_skill',
  'list_skills',
  'text_codec',
  'timestamp_convert',
  'db_schema',
]);

/**
 * 把路径解析为磁盘真实路径（解开软链接）：
 * 例如 macOS 上 /tmp 其实是 /private/tmp 的软链接，如果不解开，
 * `write_file('/tmp/a.ts')` 和 `read_file('/private/tmp/a.ts')` 会被当成两个不同文件而并发冲突。
 */
/** 同一路径在一轮里会被多个工具重复解析，realpathSync 是同步阻塞调用，做有界缓存 */
const canonicalCache = new Map<string, string>();
function realpathCached(p: string): string {
  const hit = canonicalCache.get(p);
  if (hit) return hit;
  const real = realpathSync(p);
  if (canonicalCache.size >= 2000) {
    const first = canonicalCache.keys().next().value;
    if (first !== undefined) canonicalCache.delete(first);
  }
  canonicalCache.set(p, real);
  return real;
}

function resolveCanonicalPath(absPath: string): string {
  try {
    return realpathCached(absPath);
  } catch {
    // 如果目标文件还没创建（如新建文件），就一层层往上找最近已存在的父目录解开软链，再把尾段拼回去
    const tail: string[] = [];
    let cur = absPath;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return absPath;
      tail.unshift(path.basename(cur));
      try {
        const realParent = realpathCached(parent);
        const resolved = path.join(realParent, ...tail);
        if (canonicalCache.size >= 2000) {
          const first = canonicalCache.keys().next().value;
          if (first !== undefined) canonicalCache.delete(first);
        }
        canonicalCache.set(absPath, resolved);
        return resolved;
      } catch {
        cur = parent;
      }
    }
  }
}

/**
 * 把工具参数里的文件路径统一归一化成资源锁键（`file:<canonicalPath>`）：
 * - 展开 `~/` 家目录与相对路径；
 * - 解开软链接；
 * - Windows 和 macOS（默认 APFS）大小写不敏感，统一转小写，防止 `Foo.ts` 与 `foo.ts` 并发写同一个文件。
 */
function normalizeFileResourceKey(rawPath: unknown, workspace?: string | null): string | null {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  const expanded = trimmed === '~'
    ? os.homedir()
    : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      ? path.join(os.homedir(), trimmed.slice(2))
      : trimmed;
  const base = workspace ? path.resolve(workspace) : process.cwd();
  const abs = path.resolve(base, expanded);
  const canonical = resolveCanonicalPath(abs);
  const norm = process.platform === 'win32' || process.platform === 'darwin'
    ? canonical.toLowerCase()
    : canonical;
  return `file:${norm}`;
}

export function createPawToolRuntime(
  cfg: GatewayConfig,
  opts: {
    workspace?: string | null;
    parentSessionId?: string;
    referencedSessionIds?: string[];
    connectionCode?: string;
    /** 本轮必须常驻的工具名（如用户选中的 MCP 服务的工具：不必先 tool_search） */
    eagerToolNames?: string[];
    authorize?: ToolRuntime['authorize'];
  } = {},
): ToolRuntime {
  return {
    getSchemas: () => getAllToolSchemas(opts.workspace, {
      hasParentSession: !!opts.parentSessionId,
      hasReferencedSessions: !!(opts.referencedSessionIds && opts.referencedSessionIds.length > 0),
    }),
    // 插件声明 deferTools 的工具族不进常驻清单，只在 tool_search 检索后注入；命中时一并按需附带该插件 SOP
    getDeferredToolNames: () => pawPlugins.getDeferredToolNames(),
    // 用户本轮点名的工具（如选中的 MCP 服务的工具）：即使在延迟清单里也直接可见
    getEagerToolNames: () => opts.eagerToolNames ?? [],
    getPromptBlocksForTools: (names) => pawPlugins.collectDeferredPromptBlocks(names, { workspace: opts.workspace }),
    authorize: opts.authorize
      ? (name, args, toolCallId, ctx) => opts.authorize!(name, args, toolCallId, {
          ...ctx,
          workspace: ctx.workspace ?? opts.workspace,
        })
      : undefined,
    execute: (name, args, toolCallId, ctx) => executeTool(name, args, toolCallId, {
      signal: ctx.signal,
      workspace: opts.workspace,
      depth: ctx.depth,
      allowedTools: ctx.allowedTools,
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      parentSessionId: opts.parentSessionId,
      referencedSessionIds: opts.referencedSessionIds,
      connectionCode: opts.connectionCode,
      gateway: cfg,
      emit: ctx.emit,
      parentMessages: ctx.parentMessages,
      outputSchema: ctx.outputSchema,
      authorize: opts.authorize,
    }),
    isReadOnly: (name, args) => pawPlugins.isReadOnly(name, args) || isMcpToolReadOnly(name),
    isMutating: (name, args) => pawPlugins.isMutating(name, args),
    isPrunable: isPrunableTool,
    /**
     * 告诉内核 DAG 调度器每个工具会「读哪些资源、写哪些资源」：
     * - edit_file / write_file / delete_file 只锁自己的单文件路径，改不同文件可安全并发；
     * - read_file 只读自己的单文件路径，与改其他文件互不阻塞；
     * - run_command 只有被全称谓词证明是前台只读命令时才视作只读，否则作为全局写屏障（writes: ['*']）独占串行。
     */
    getResourceAccess: (name, args): ToolResourceAccess => {
      if (name === 'subagent') return { lane: 'subagent', reads: ['*'], writes: [] };
      // 远程文档解析只上传文件，不改工作区；不该被当作全局写屏障拖慢同轮其他工具
      if (REMOTE_DOCUMENT_TOOL_NAMES.has(name)) return { lane: 'normal', reads: ['*'], writes: [] };
      if (ISOLATED_META_READONLY_TOOLS.has(name)) return { lane: 'normal', reads: [], writes: [] };
      if (name === 'read_file') {
        const key = normalizeFileResourceKey(args.path, opts.workspace);
        return { lane: 'normal', reads: [key ?? '*'], writes: [] };
      }
      if (name === 'write_file' || name === 'edit_file' || name === 'multi_edit' || name === 'delete_file') {
        const key = normalizeFileResourceKey(args.path, opts.workspace);
        return key
          ? { lane: 'normal', reads: [key], writes: [key] }
          : { lane: 'normal', reads: ['*'], writes: ['*'] };
      }
      if (name === 'run_command') {
        const safeShell = !args.daemon && !args.background && typeof args.cmd === 'string' && isSafeReadOnlyShellCommand(args.cmd);
        return safeShell
          ? { lane: 'normal', reads: ['*'], writes: [] }
          : { lane: 'normal', reads: ['*'], writes: ['*'] };
      }
      if (name === 'sql_query') {
        const readOnly = typeof args.sql === 'string' && isReadOnlySql(args.sql);
        return readOnly
          ? { lane: 'normal', reads: ['*'], writes: [] }
          : { lane: 'normal', reads: ['*'], writes: ['*'] };
      }
      if (pawPlugins.isReadOnly(name, args) || isMcpToolReadOnly(name) || ((name === 'call_api' || name === 'http_request') && !pawPlugins.isMutating(name, args))) {
        return { lane: 'normal', reads: ['*'], writes: [] };
      }
      return { lane: 'normal', reads: ['*'], writes: ['*'] };
    },
    formatHistoryResult: (name, content, roundReads) => {
      if (pawPlugins.hasTool(name)) {
        return pawPlugins.formatHistoryResult(name, content, roundReads) ?? content;
      }
      if (isPrunableTool(name)) {
        return pruneToolResult(content, roundReads, name);
      }
      return content;
    },
    summarizeCall: toolStepSummary,
    normalizeAskQuestions: normalizeQuestions,
  };
}

export interface RunAgentOptions {
  images?: string[];
  signal?: AbortSignal;
  workspace?: string | null;
  depth?: number;
  allowedTools?: string[];
  maxRounds?: number;
  systemOverride?: string;
  sessionId?: string;
  parentSessionId?: string;
  referencedSessionIds?: string[];
  turnId?: string;
  connectionCode?: string;
  /** 用户为本轮指定的 MCP 服务：其工具直接常驻，模型不必先 tool_search */
  mcpServer?: string;
  rawHistory?: ChatMessage[];
  unattended?: boolean;
  outputSchema?: Record<string, unknown>;
  drainSteering?: () => SteeringInput[];
  hasSteering?: () => boolean;
  authorize?: ToolRuntime['authorize'];
  extraSystemNote?: string;
}

export async function* runAgent(
  cfg: GatewayConfig,
  input: ChatMessage[],
  options: RunAgentOptions = {},
): AsyncGenerator<AgentEvent> {
  const { workspace, systemOverride, parentSessionId, referencedSessionIds, connectionCode, authorize, extraSystemNote } = options;
  // 本地 Agent CLI 直连原生事件流：思维链与工具卡片严格分离，不经过内核重复工具环
  if (isLocalCliModel(cfg.model)) {
    yield* streamLocalCliEvents(cfg.model, input, options.signal, {
      cwd: workspace,
      effort: cfg.effort,
      sessionId: options.sessionId,
    });
    return;
  }
  const basePersona = systemOverride ? '' : await loadPersonaPrompt(workspace);
  const persona = basePersona && extraSystemNote
    ? `${basePersona}\n\n${extraSystemNote}`
    : (basePersona || extraSystemNote || '');
  let resolvedSystemOverride = systemOverride;
  if (systemOverride) {
    const wsBlock = await loadWorkspaceBlock(workspace);
    resolvedSystemOverride = systemOverride
      + (wsBlock ? '\n\n' + wsBlock : '')
      + (extraSystemNote ? '\n\n' + extraSystemNote : '');
  }
  const searchCfg = await loadSearchConfig();
  const serverWebSearch = searchCfg.provider === 'deepseek_server';
  const provider: StreamChatFn = (s) => streamChat({ ...cfg, workspace, serverWebSearch }, s.messages, s.tools, s.images, s.signal);
  const tools = createPawToolRuntime(cfg, {
    workspace, parentSessionId, referencedSessionIds, connectionCode, authorize,
    eagerToolNames: options.mcpServer ? mcpToolNamesForServer(options.mcpServer) : undefined,
  });

  yield* kernelRunAgent({
    streamChat: provider,
    model: cfg.model,
    tools,
    store: dbCheckpointStore,
    input,
    images: options.images,
    signal: options.signal,
    depth: options.depth,
    allowedTools: options.allowedTools,
    maxRounds: options.maxRounds,
    windowTokens: CONTEXT_WINDOW_TOKENS,
    budgetTokens: contextBudgetTokens(),
    systemPrompt: persona || undefined,
    injectSystemPrompt: withPersona,
    systemOverride: resolvedSystemOverride,
    sessionId: options.sessionId,
    turnId: options.turnId,
    rawHistory: options.rawHistory,
    unattended: options.unattended,
    outputSchema: options.outputSchema,
    drainSteering: options.drainSteering,
    hasSteering: options.hasSteering,
  });
}

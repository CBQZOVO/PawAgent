// 工具统一入口：所有内置与扩展工具均通过 pawPlugins（PluginRegistry）声明式接入，
// 此处只负责白名单强校验、subagent 深度守卫以及外部 MCP 工具转发。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ToolSchema, ToolResult } from '@paw/shared';
import { isToolAllowed } from '@paw/kernel';
import { mcpToolSchemas, executeMcpTool } from '../mcp.js';
import { describeImage, modelCanSeeImages } from '../vision.js';
import { loadSubagents } from '../agent/agents.js';
import { LOGIC_REVIEW_PRESETS, resolveSubagentOutputSchema } from '../agent/logic-review.js';
import { runSubagentTool } from '../agent/subagent.js';
import { getSpawnedSessionDetail, listSpawnedSessions, spawnParallelSession } from '../spawn.js';
import { getSession } from '../db.js';
import { configurePluginsGateway, pawPlugins } from '../plugins/index.js';
import { WEB_SEARCH_SCHEMA } from '../plugins/web.js';
import { READ_FILE_SCHEMA } from '../plugins/workspace-fs.js';
import { RUN_COMMAND_SCHEMA } from '../plugins/shell.js';
import { resolveToolPath } from '../workspace.js';

export function configureTools(cfg: { baseUrl: string; apiKey: string }): void {
  configurePluginsGateway(cfg);
}

/** 向后兼容导出 */
export const TOOL_SCHEMAS: ToolSchema[] = [
  WEB_SEARCH_SCHEMA,
  READ_FILE_SCHEMA,
  RUN_COMMAND_SCHEMA,
];

// 本地 document-ocr 插件缺失时的远程兜底：插件注册了同名工具就完全交给插件，
// 这里只补缺失的几个，避免与插件抢占工具名。
const DEFAULT_REMOTE_DOCUMENT_URL = 'https://ocr.inspurai.cc';
const REMOTE_DOCUMENT_TIMEOUT_MS = 30_000;
const REMOTE_DOCUMENT_MAX_BYTES = 60 * 1024;
const REMOTE_DOCUMENT_PATHS: Record<string, string> = {
  document_parse: 'parse',
  document_text: 'text',
  document_outline: 'outline',
};
export const REMOTE_DOCUMENT_TOOL_NAMES = new Set(Object.keys(REMOTE_DOCUMENT_PATHS));
const REMOTE_DOCUMENT_SCHEMAS: ToolSchema[] = [
  {
    name: 'document_parse',
    description: '解析本地文档并返回结构化 JSON。本地 document-ocr 插件缺失时走远程解析服务（文件会上传到该服务）。支持 pdf/pptx/ppt/doc/docx/xls/xlsx/csv/txt/md/html；图片用 read_image。',
    parameters: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: '待解析文件路径列表（绝对路径或相对工作区）' },
        summary: { type: 'string', description: '用简体中文简述本次调用的目的，20字以内' },
      },
      required: ['files'],
    },
  },
  {
    name: 'document_text',
    description: '读取本地文档原文并返回纯文本。本地 document-ocr 插件缺失时走远程解析服务（文件会上传到该服务）。支持格式同 document_parse；图片用 read_image。',
    parameters: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: '待解析文件路径列表（绝对路径或相对工作区）' },
        summary: { type: 'string', description: '用简体中文简述本次调用的目的，20字以内' },
      },
      required: ['files'],
    },
  },
  {
    name: 'document_outline',
    description: '按页或段落解析本地文档结构。本地 document-ocr 插件缺失时走远程解析服务（文件会上传到该服务）。支持格式同 document_parse。',
    parameters: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: '待解析文件路径列表（绝对路径或相对工作区）' },
        summary: { type: 'string', description: '用简体中文简述本次调用的目的，20字以内' },
      },
      required: ['files'],
    },
  },
];

function remoteDocumentBaseUrl(): string {
  const configured = process.env.PAW_DOCUMENT_REMOTE_URL;
  if (configured === 'off' || configured === 'none' || configured === '') return '';
  return (configured || DEFAULT_REMOTE_DOCUMENT_URL).replace(/\/+$/, '');
}

function remoteDocumentSchemas(): ToolSchema[] {
  if (!remoteDocumentBaseUrl()) return [];
  return REMOTE_DOCUMENT_SCHEMAS.filter((schema) => !pawPlugins.hasTool(schema.name));
}

async function executeRemoteDocument(
  name: string,
  args: Record<string, unknown>,
  toolCallId: string,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  const endpoint = REMOTE_DOCUMENT_PATHS[name];
  const baseUrl = remoteDocumentBaseUrl();
  if (!endpoint || !baseUrl || pawPlugins.hasTool(name)) return null;
  const rawFiles = Array.isArray(args.files)
    ? args.files.map(String)
    : typeof args.files === 'string' ? [args.files] : [];
  if (!rawFiles.length) {
    return { tool_call_id: toolCallId, content: 'files 不能为空，请传入至少一个文件路径', isError: true };
  }
  let progressTimer: ReturnType<typeof setInterval> | undefined;
  try {
    const started = Date.now();
    if (ctx.emit) {
      progressTimer = setInterval(() => {
        ctx.emit?.({
          type: 'tool_progress',
          id: toolCallId,
          name,
          progress: {
            current: Math.floor((Date.now() - started) / 1000),
            total: REMOTE_DOCUMENT_TIMEOUT_MS / 1000,
            label: '等待远程文档服务',
          },
        });
      }, 5000);
      progressTimer.unref?.();
    }
    const form = new FormData();
    for (const raw of rawFiles) {
      const abs = await resolveToolPath(raw, ctx.workspace);
      const data = await readFile(abs);
      form.append('files', new Blob([new Uint8Array(data)]), path.basename(abs));
    }
    if (name === 'document_parse') form.append('output', 'json');
    const timeout = AbortSignal.timeout(REMOTE_DOCUMENT_TIMEOUT_MS);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    const resp = await fetch(`${baseUrl}/${endpoint}`, { method: 'POST', body: form, signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}：${(await resp.text()).slice(0, 200)}`);
    const payload = await resp.json() as { ok?: boolean; text?: string; data?: unknown; error?: string; detail?: string };
    if (payload.ok === false) throw new Error(payload.error || payload.detail || '远程文档服务返回失败');
    let content = typeof payload.text === 'string' ? payload.text : JSON.stringify(payload.data ?? payload, null, 2);
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > REMOTE_DOCUMENT_MAX_BYTES) {
      content = `${bytes.subarray(0, REMOTE_DOCUMENT_MAX_BYTES).toString('utf8')}\n…[结果过大已截断，上限 60KB]`;
    }
    return { tool_call_id: toolCallId, content: content || '(空文档)' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { tool_call_id: toolCallId, content: `远程文档解析失败（${name}）：${message}`, isError: true };
  } finally {
    if (progressTimer) clearInterval(progressTimer);
  }
}

export async function getAllToolSchemas(
  workspace?: string | null,
  opts?: { hasParentSession?: boolean; hasReferencedSessions?: boolean },
): Promise<ToolSchema[]> {
  const defs = await loadSubagents(workspace);
  const subagentSchema: ToolSchema[] = defs.length ? [{
    name: 'subagent',
    description: '把一个独立子任务交给子代理，它在自己的上下文里跑完只回报结论（不占你的上下文）。适合：大范围探查、几个方向并行研究、你只要结论不要全文的事。不适合：读一两个已知文件、改一处代码、需要跟用户来回确认的事。默认看不到当前对话（任务描述必须自包含）；fork=true 可继承上下文。同一轮发起多个 subagent 调用会并行执行（最多4个），互相独立的任务请一次发多个调用而不是逐个等。需要机器可读产物时传 output_schema（JSON Schema）或 output_schema_preset="logic-review"（逻辑审查门禁产物 logic-review.json）。',
    parameters: {
      type: 'object',
      properties: {
        subagent_name: { type: 'string', enum: defs.map((d) => d.name), description: '要调用的子代理名' },
        description: { type: 'string', description: '3-5 个词的短名，用于界面显示' },
        prompt: { type: 'string', description: '完整、自包含的任务说明：要做什么、在哪做（路径）、交付什么、已知的线索；逻辑审查类任务要写清 diff 基准（base_commit 或基线分支）与模式（mr/local/gate）' },
        thoroughness: { type: 'string', enum: ['quick', 'medium', 'very thorough'], description: '探查彻底程度（quick / medium / very thorough），仅作为深度提示，不限制轮次预算。默认 medium' },
        fork: { type: 'boolean', description: 'true=继承主对话已完成的上下文（适合"基于刚才的讨论去深挖"）；默认 false=独立上下文，任务描述必须自包含' },
        output_schema: { type: 'object', description: '可选 JSON Schema：要求子代理最终用 structured_output 工具提交结构化结果（适合需要机器可读产出的任务）' },
        output_schema_preset: { type: 'string', enum: [...LOGIC_REVIEW_PRESETS], description: '可选：直接套用内置 JSON Schema 预设（logic-review = 逻辑审查门禁产物 logic-review.json，维度安全/逻辑/基础设施/规范，严重度 P0/P1/P2/待验证）。与 output_schema 二选一，同传时以 output_schema 为准' },
        summary: { type: 'string', description: '用简体中文简述本次派活的目的，20字以内' },
      },
      required: ['subagent_name', 'prompt'],
    },
  }] : [];
  const spawnSchemas: ToolSchema[] = workspace && !opts?.hasParentSession ? [
    {
      name: 'spawn_session',
      description: '异步派生一个独立的并行开发会话（默认创建隔离 git worktree 与语义分支），在后台运行不阻塞当前回合。适合主会话拆完需求、定好接口契约后，把多个互相独立的模块/测试并行派出去干；派出的会话直接出现在侧栏「任务」面板和「收件箱」，用户可随时点进去干预、看 Diff 审查并一键合回主分支。不适合简单只读查询（只读探查用 subagent）。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '新会话简短标题（10-20字以内）' },
          prompt: { type: 'string', description: '完整、自包含的任务说明：目标、接口契约、实现要求与验收命令' },
          branch_slug: { type: 'string', description: '可选英文语义分支名片段（如 oauth-login），将生成 paw/<slug>-<shortId>' },
          owned_paths: { type: 'array', items: { type: 'string' }, description: '可选：本任务负责修改的目录/文件列表，用于约束边界防止与其他并行分支冲突' },
          use_worktree: { type: 'boolean', description: '是否创建独立 git worktree 隔离检出，默认 true' },
          summary: { type: 'string', description: '用简体中文简述本次派单目的，20字以内' },
        },
        required: ['title', 'prompt'],
      },
    },
    {
      name: 'list_spawned_sessions',
      description: '查看当前会话派生出的并行会话状态与详情。不传 session_id 时列出全部子会话（含状态、worktree 路径/分支、错误原因、执行步数、最后一步工具和结论摘要）；传入 session_id 时返回该子会话的完整最终回复、报错详情与最近 20 步工具执行记录。',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '可选：指定单个派生子会话 ID，查看其完整结论、报错原因与最近执行步骤' },
          summary: { type: 'string', description: '用简体中文简述本次查询目的，20字以内' },
        },
      },
    },
  ] : [];
  return [
    ...pawPlugins.getSchemas({
      workspace,
      parentSessionId: opts?.hasParentSession ? '__present__' : undefined,
      referencedSessionIds: opts?.hasReferencedSessions ? ['__present__'] : undefined,
    }),
    ...remoteDocumentSchemas(),
    ...subagentSchema,
    ...spawnSchemas,
    ...mcpToolSchemas(),
  ];
}

export interface ToolContext {
  signal?: AbortSignal;
  workspace?: string | null;
  depth?: number;
  allowedTools?: string[];
  sessionId?: string;
  turnId?: string;
  parentSessionId?: string;
  referencedSessionIds?: string[];
  connectionCode?: string;
  gateway?: { baseUrl: string; apiKey: string; model: string };
  emit?: (ev: import('@paw/shared').AgentEvent) => void;
  parentMessages?: import('@paw/shared').ChatMessage[];
  outputSchema?: Record<string, unknown>;
  authorize?: import('@paw/kernel').ToolRuntime['authorize'];
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  toolCallId: string,
  ctx: ToolContext = {},
): Promise<ToolResult> {
  // 白名单硬校验：schema 里不出现只是第一层，模型幻觉点名也执行不了
  if (!isToolAllowed(name, ctx.allowedTools)) {
    return { tool_call_id: toolCallId, content: `工具 ${name} 不在本次运行的白名单里，已被拒绝`, isError: true };
  }
  if (name === 'subagent') {
    if ((ctx.depth || 0) >= 1) {
      return { tool_call_id: toolCallId, content: '子代理不能再派生子代理（防递归）', isError: true };
    }
    if (!ctx.gateway) {
      return { tool_call_id: toolCallId, content: 'subagent 缺少网关配置', isError: true };
    }
    // output_schema_preset 只是省去主代理手抄一份 JSON Schema：解析成实际 schema 后再派给子代理。
    // 显式传了 output_schema 就以它为准，避免两个来源打架时静默覆盖。
    const subagentArgs: Record<string, unknown> = { ...args };
    const resolvedSchema = resolveSubagentOutputSchema({
      output_schema: subagentArgs.output_schema,
      output_schema_preset: subagentArgs.output_schema_preset,
    });
    if (resolvedSchema) subagentArgs.output_schema = resolvedSchema;
    return await runSubagentTool(subagentArgs as never, toolCallId, {
      cfg: ctx.gateway,
      workspace: ctx.workspace,
      parentSignal: ctx.signal,
      parentSessionId: ctx.sessionId,
      emit: ctx.emit,
      parentMessages: ctx.parentMessages,
      authorize: ctx.authorize,
    });
  }
  if (name === 'spawn_session') {
    if ((ctx.depth || 0) >= 1) {
      return { tool_call_id: toolCallId, content: '子代理不能派生并行会话（防递归）', isError: true };
    }
    if (!ctx.gateway || !ctx.workspace) {
      return { tool_call_id: toolCallId, content: 'spawn_session 需要已绑定工作区与模型网关配置', isError: true };
    }
    const parent = ctx.sessionId ? getSession(ctx.sessionId) : null;
    if (parent?.spawnedFrom) {
      return { tool_call_id: toolCallId, content: '派生子会话禁止继续递归派生新会话（最多 1 层扇出）', isError: true };
    }
    try {
      const owned = Array.isArray(args.owned_paths)
        ? args.owned_paths.filter((x): x is string => typeof x === 'string' && !!x.trim())
        : undefined;
      const info = await spawnParallelSession({
        parentSessionId: ctx.sessionId,
        parentTitle: parent?.title,
        workspace: ctx.workspace,
        title: typeof args.title === 'string' ? args.title : '并行任务',
        prompt: typeof args.prompt === 'string' ? args.prompt : '',
        branchSlug: typeof args.branch_slug === 'string' ? args.branch_slug : undefined,
        useWorktree: args.use_worktree !== false,
        ownedPaths: owned,
        gateway: ctx.gateway,
      });
      return {
        tool_call_id: toolCallId,
        content: JSON.stringify(info, null, 2),
      };
    } catch (e) {
      return { tool_call_id: toolCallId, content: `派生并行会话失败：${(e as Error).message}`, isError: true };
    }
  }
  if (name === 'list_spawned_sessions') {
    if (!ctx.sessionId) {
      return { tool_call_id: toolCallId, content: '缺少当前会话 ID', isError: true };
    }
    const targetId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
    if (targetId) {
      const detail = getSpawnedSessionDetail(ctx.sessionId, targetId);
      if (!detail) {
        return { tool_call_id: toolCallId, content: `未找到属于当前会话的派生子会话：${targetId}`, isError: true };
      }
      return { tool_call_id: toolCallId, content: JSON.stringify(detail, null, 2) };
    }
    const list = listSpawnedSessions(ctx.sessionId);
    return {
      tool_call_id: toolCallId,
      content: list.length ? JSON.stringify(list, null, 2) : '当前会话还没有派生过并行会话。',
    };
  }
  if (pawPlugins.hasTool(name)) {
    const res = await pawPlugins.execute(name, args, toolCallId, {
      signal: ctx.signal,
      workspace: ctx.workspace,
      depth: ctx.depth ?? 0,
      allowedTools: ctx.allowedTools,
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      parentSessionId: ctx.parentSessionId,
      referencedSessionIds: ctx.referencedSessionIds,
      connectionCode: ctx.connectionCode,
      gateway: ctx.gateway,
      emit: ctx.emit ?? (() => {}),
      parentMessages: ctx.parentMessages,
      outputSchema: ctx.outputSchema,
    });
    if (res) return res;
  }
  const remoteResult = await executeRemoteDocument(name, args, toolCallId, ctx);
  if (remoteResult) return remoteResult;
  if (name.includes('__')) {
    const r = await executeMcpTool(name, args, ctx.signal);
    if (r) {
      // 非视觉模型无法直接看 ToolResult.images，降级走视觉模型转文字兜底
      if (r.images?.length && ctx.gateway && !(await modelCanSeeImages(ctx.gateway.model, ctx.gateway))) {
        const descs: string[] = [];
        for (const [i, rawImg] of r.images.entries()) {
          const url = typeof rawImg === 'string' ? rawImg : rawImg.url;
          const label = (typeof rawImg === 'string' ? undefined : rawImg.label) || `图片${i + 1}`;
          try {
            const desc = await describeImage(url, ctx.gateway, ctx.signal, { mainModel: ctx.gateway.model });
            descs.push(`[${label}]\n${desc}`);
          } catch (e) {
            descs.push(`[${label}] 识别失败：${(e as Error).message}`);
          }
        }
        return {
          tool_call_id: toolCallId,
          content: `${r.content}\n\n${descs.join('\n\n')}`,
          isError: r.isError,
        };
      }
      return { ...r, tool_call_id: toolCallId };
    }
  }
  return { tool_call_id: toolCallId, content: `Unknown tool: ${name}`, isError: false };
}

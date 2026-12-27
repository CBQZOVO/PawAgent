// 子代理 Paw 宿主适配（核心编排在 @paw/kernel）
import { CONTEXT_WINDOW_TOKENS, type AgentEvent, type ChatMessage, type ToolResult } from '@paw/shared';
import {
  forkContextBlock,
  runSubagent,
  validateSchema,
  type SubagentArgs,
} from '@paw/kernel';
import { streamChat, type GatewayConfig } from '../gateway/client.js';
import { loadSkillsBlock } from '../skills.js';
import { loadWorkspaceBlock } from '../workspace.js';
import { closeSilentBrowserIfUsed } from '../tools/browser-control.js';
import { upsertSession, upsertTurnTrace } from '../db.js';
import { loadSubagents } from './agents.js';
import { contextBudgetTokens } from './context.js';
import { createPawToolRuntime } from './loop.js';
import { dbCheckpointStore } from './session-context.js';

export { validateSchema, type SubagentArgs };
export const validateSchemaForTest = (v: unknown, s: Record<string, unknown>) => validateSchema(v, s);
export const forkContextForTest = forkContextBlock;

export interface SubagentSteerEntry {
  id: string;
  text: string;
  images?: Array<{ url: string; label?: string }>;
}

const activeSubagentRuns = new Map<string, { abort: () => void }>();
const activeSubagentSteerQueues = new Map<string, SubagentSteerEntry[]>();

/** 注册运行中的子代理，支持按 runId 单独停止和中途提醒，不影响父会话 */
export function registerSubagentRun(id: string, abort: () => void): () => void {
  const entry = { abort };
  activeSubagentRuns.set(id, entry);
  const steerQ: SubagentSteerEntry[] = [];
  activeSubagentSteerQueues.set(id, steerQ);
  return () => {
    if (activeSubagentRuns.get(id) === entry) activeSubagentRuns.delete(id);
    if (activeSubagentSteerQueues.get(id) === steerQ) activeSubagentSteerQueues.delete(id);
  };
}

export function stopSubagentRun(id: string): boolean {
  const entry = activeSubagentRuns.get(id);
  if (!entry) return false;
  entry.abort();
  return true;
}

export function getSubagentSteerQueue(id: string): SubagentSteerEntry[] | undefined {
  return activeSubagentSteerQueues.get(id);
}

export interface SubagentContext {
  cfg: GatewayConfig;
  workspace?: string | null;
  parentSignal?: AbortSignal;
  parentSessionId?: string;
  emit?: (ev: AgentEvent) => void;
  parentMessages?: ChatMessage[];
  authorize?: import('@paw/kernel').ToolRuntime['authorize'];
}

export async function runSubagentTool(
  args: SubagentArgs,
  toolCallId: string,
  ctx: SubagentContext,
): Promise<ToolResult> {
  // 子代理（general / code-explorer / code-review）白名单放行了 load_skill，必须同步注入 <available_skills>，
  // 否则子代理只能用 tool_search 盲搜 "skill" 或靠报错猜技能名。
  const [wsBlock, skillsBlock] = await Promise.all([
    loadWorkspaceBlock(ctx.workspace),
    loadSkillsBlock(ctx.workspace),
  ]);
  return runSubagent(args, toolCallId, {
    loadDefs: () => loadSubagents(ctx.workspace),
    createStreamChat: (modelOverride) => {
      const subCfg: GatewayConfig = modelOverride && modelOverride !== ctx.cfg.model
        ? { ...ctx.cfg, model: modelOverride, modelChannel: undefined } : ctx.cfg;
      return {
        model: subCfg.model,
        streamChat: (s) => streamChat(subCfg, s.messages, s.tools, s.images, s.signal),
      };
    },
    tools: createPawToolRuntime(ctx.cfg, { workspace: ctx.workspace, authorize: ctx.authorize }),
    workspacePrompt: wsBlock || undefined,
    skillsPrompt: skillsBlock || undefined,
    store: dbCheckpointStore,
    windowTokens: CONTEXT_WINDOW_TOKENS,
    budgetTokens: contextBudgetTokens(),
    parentSignal: ctx.parentSignal,
    parentSessionId: ctx.parentSessionId,
    emit: ctx.emit,
    parentMessages: ctx.parentMessages,
    registerRun: (id, controls) => {
      const cleanup = registerSubagentRun(id, controls.abort);
      return () => {
        const leftover = getSubagentSteerQueue(id);
        if (leftover?.length) {
          const ids = leftover.map((e) => e.id).filter(Boolean);
          if (ids.length) ctx.emit?.({ type: 'steer_unconsumed', ids });
        }
        cleanup();
      };
    },
    drainSteering: (id) => {
      const q = getSubagentSteerQueue(id);
      return q && q.length ? q.splice(0).map((e) => ({ text: e.text, images: e.images })) : [];
    },
    hasSteering: (id) => {
      const q = getSubagentSteerQueue(id);
      return Boolean(q && q.length > 0);
    },
    onSessionSave: (record) => upsertSession({
      ...record,
      workspace: ctx.workspace || undefined,
    }),
    // 统一在子代理收口落库轨迹：覆盖 /api/chat、scheduler、spawn 等全部入口
    onTrace: (trace) => upsertTurnTrace(trace.turnId, trace),
    // 子代理结束/中断/超时后自动回收其名下的静默 CDP 浏览器窗口，不泄漏内存
    onCleanup: (runId) => closeSilentBrowserIfUsed(runId),
  });
}

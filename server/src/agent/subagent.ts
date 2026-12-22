// 子代理 Paw 宿主适配（核心编排在 @paw/kernel）
import { CONTEXT_WINDOW_TOKENS, type AgentEvent, type ChatMessage, type ToolResult } from '@paw/shared';
import {
  forkContextBlock,
  runSubagent,
  validateSchema,
  type SubagentArgs,
} from '@paw/kernel';
import { streamChat, type GatewayConfig } from '../gateway/client.js';
import { loadWorkspaceBlock } from '../workspace.js';
import { upsertSession, upsertTurnTrace } from '../db.js';
import { loadSubagents } from './agents.js';
import { contextBudgetTokens } from './context.js';
import { createPawToolRuntime } from './loop.js';
import { dbCheckpointStore } from './session-context.js';

export { validateSchema, type SubagentArgs };
export const validateSchemaForTest = (v: unknown, s: Record<string, unknown>) => validateSchema(v, s);
export const forkContextForTest = forkContextBlock;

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
  const wsBlock = await loadWorkspaceBlock(ctx.workspace);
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
    store: dbCheckpointStore,
    windowTokens: CONTEXT_WINDOW_TOKENS,
    budgetTokens: contextBudgetTokens(),
    parentSignal: ctx.parentSignal,
    parentSessionId: ctx.parentSessionId,
    emit: ctx.emit,
    parentMessages: ctx.parentMessages,
    onSessionSave: (record) => upsertSession({
      ...record,
      workspace: ctx.workspace || undefined,
    }),
    // 统一在子代理收口落库轨迹：覆盖 /api/chat、scheduler、spawn 等全部入口
    onTrace: (trace) => upsertTurnTrace(trace.turnId, trace),
  });
}

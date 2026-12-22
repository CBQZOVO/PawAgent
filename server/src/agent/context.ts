import { CONTEXT_BUDGET_TOKENS, CONTEXT_WINDOW_TOKENS, type ChatMessage, type ToolSchema } from '@paw/shared';
import {
  compactMessages as kernelCompactMessages,
  inspectContext as kernelInspectContext,
  type CompactResult,
  type StreamChatFn,
} from '@paw/kernel';
import { streamChat, type GatewayConfig } from '../gateway/client.js';

/**
 * 上下文软预算（超过就压缩历史）：可用 PAW_CONTEXT_BUDGET_TOKENS 覆盖（单位 token）。
 * 硬窗口 1M 只是模型能力上限，真正决定"上下文涨到多大就压缩"的是这个软预算。
 */
export function contextBudgetTokens(): number {
  const raw = process.env.PAW_CONTEXT_BUDGET_TOKENS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return CONTEXT_BUDGET_TOKENS;
}

export function inspectContext(messages: ChatMessage[], tools: ToolSchema[], images: string[] = []) {
  return kernelInspectContext(messages, tools, images, CONTEXT_WINDOW_TOKENS, contextBudgetTokens());
}

export async function compactMessages(
  cfg: GatewayConfig,
  messages: ChatMessage[],
  tools: ToolSchema[],
  options: {
    manual?: boolean;
    signal?: AbortSignal;
    images?: string[];
    historyEnd?: number;
    stream?: typeof streamChat;
  } = {},
): Promise<CompactResult> {
  const streamFn = options.stream ?? streamChat;
  const provider: StreamChatFn = (opts) => streamFn(cfg, opts.messages, opts.tools, opts.images, opts.signal);
  return kernelCompactMessages(provider, messages, tools, {
    manual: options.manual,
    signal: options.signal,
    images: options.images,
    historyEnd: options.historyEnd,
    windowTokens: CONTEXT_WINDOW_TOKENS,
    budgetTokens: contextBudgetTokens(),
  });
}

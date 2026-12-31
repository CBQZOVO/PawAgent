// ReAct 主循环内核：调模型 → 解析 tool_calls → 因果分批执行 → 裁剪回填 → 再调，直到收尾。
// 零宿主耦合：模型流、工具运行时、持久化检查点、人设注入均通过 RunAgentParams 注入。
import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  ChatMessage,
  CheckpointStore,
  MessageImage,
  StreamChatFn,
  TodoItem,
  ToolCall,
  ToolResult,
  ToolRuntime,
} from './types.js';
import { isToolAllowed } from './agents.js';
import { compactMessages } from './context.js';
import { isConversationHistory, prepareSessionContext } from './session-context.js';
import { pruneToolResult } from './prune.js';
import { AsyncQueue } from './queue.js';
import { scheduleToolBatches, type ToolResourceAccess } from './dag.js';
import {
  createModelRepetitionLoopError,
  createRepetitionLoopDetector,
  isModelRepetitionLoopError,
  type RepetitionLoopDetection,
} from './repetition.js';
import {
  buildToolSearchSchema,
  DEFAULT_DEFER_TOOLS_THRESHOLD,
  searchToolCatalog,
  splitDeferredTools,
  TOOL_SEARCH_NAME,
} from './tool-search.js';

const envMaxRounds = process.env.PAW_MAX_ROUNDS !== undefined ? Number(process.env.PAW_MAX_ROUNDS) : undefined;
// 默认不限制工具轮次（Infinity），让长程/无人值守任务能够自然完成，
// 由重复调用提醒、连续失败提醒、上下文自动压缩和用户手动停止兜底；
// 仍支持通过 params.maxRounds（如 /btw maxRounds=1）或 PAW_MAX_ROUNDS>0 显式限轮。
const DEFAULT_MAX_ROUNDS = envMaxRounds !== undefined && Number.isFinite(envMaxRounds) && envMaxRounds > 0
  ? Math.max(4, envMaxRounds)
  : Infinity;
const REPEAT_REMIND_AT = [3, 5, 8];
const DEFAULT_MAX_PARALLEL_CALLS = 10;
const DEFAULT_MAX_PARALLEL_SUBAGENTS = 4;

/** 解析工具 JSON 参数：必须是普通键值对象，拒绝数组/null/原始值 */
export function parseToolArguments(raw: string): { args: Record<string, unknown>; bad: boolean } {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown>, bad: false };
    }
    return { args: {}, bad: true };
  } catch {
    return { args: {}, bad: true };
  }
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const obj = v as Record<string, unknown>;
  const entries = Object.keys(obj).sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return '{' + entries.join(',') + '}';
}

/** 归一化工具调用签名：剔除仅用于 UI 展示的 summary 字段并按 key 排序 */
export function canonicalToolKey(name: string, raw: string): string {
  const { args, bad } = parseToolArguments(raw);
  if (bad) return `${name}\u0000RAW:${(raw || '').trim()}`;
  const { summary: _uiOnly, ...rest } = args;
  return `${name}\u0000${stableStringify(rest)}`;
}

function repeatReminder(toolName: string, count: number): string {
  if (count <= REPEAT_REMIND_AT[0]) {
    return '你在用完全相同的参数重复调用同一个工具。先仔细看上一次的结果：如果任务没完成，换一个思路或换参数，不要重复同一个调用。';
  }
  return `重复调用提醒：工具 \`${toolName}\` 已经累计 ${count} 次使用同一份参数且期间没有任何状态推进。不要再这样调用它了——看最新结果，换动作、换参数，或者证据够了就直接收尾给结论。`;
}

/** 会真正改动文件的工具；run_command 虽然是 mutating，但不能拿来冒充「已改文件」的证据。 */
const FILE_WRITE_TOOLS = new Set(['edit_file', 'multi_edit', 'write_file', 'delete_file', 'archive_extract', 'psd_extract_layer']);

export interface ClaimEvidence {
  wrote: boolean;
  verified: boolean;
}

/** 正文声称「已改文件 / 编译通过」但本轮没有对应工具证据时，返回不可信原因。 */
export function detectUnsupportedClaim(text: string, evidence: ClaimEvidence): string[] {
  const reasons: string[] = [];
  const writeClaim = /(?:全|全部)?修(?:复|好)?了|改完了|已改完|已完成(?:修改|修复|改动|建表|部署)|已落盘|写好了/.test(text);
  if (writeClaim && !evidence.wrote) reasons.push('声称已修改文件，但本轮没有任何成功的文件写入');
  // 明确交接上一轮结果时不算本轮虚报，例如「上一步的状态交接一下：编译 BUILD SUCCESS」
  const handoff = /交接一下|上一步的状态|上一轮的结果|上一轮已完成/.test(text);
  const verifyClaim = /BUILD\s+SUCCESS/i.test(text)
    || /编译[^。；\n]{0,12}(?:成功|通过|全过|都过)/.test(text)
    || /自测[^。；\n]{0,12}(?:通过|全过|都过|PASS)/i.test(text)
    || /验证全过/.test(text)
    || /\b\d+\/\d+\s+PASS\b/i.test(text);
  if (verifyClaim && !evidence.verified && !handoff) reasons.push('声称编译/自测通过，但本轮没有对应的成功输出');
  return reasons;
}

/** 正文混入内部推演草稿时，返回不可信原因。只匹配明确的英文自言自语，避免误伤技术术语。 */
export function detectReasoningLeak(text: string): string[] {
  const leaked = /\bHmm,?\s+(?:wait|actually)/i.test(text)
    || /\bLet me (?:look|check|see|think|re-?read)/i.test(text)
    || /\bLooking at the cleaned-up text/i.test(text)
    || /\bpass through\. Good\b/i.test(text)
    || /此处原文乱码，译不出/.test(text)
    || /^\|\s*thinking\s*\|/im.test(text);
  return leaked ? ['正文混入了内部推演草稿或乱码'] : [];
}

const PREMATURE_STOP_USER_ONLY_RE = /(重启|停止|杀掉|kill|覆盖|删除|删掉|清空|推送|push|部署|上线|回滚|revert|改线上|生产环境|不可逆|打断|会影响你|正在调试)/i;
const PREMATURE_STOP_SOLICITATION_RE = /(?:(?:要我|需要我|要不要我|是否需要我)(?:现在|直接|先|接着)?(?:继续|查|看|改|修|跑|做|执行|帮|验证|接着|处理|动手)[^。！？!?\n]{0,20}|是否继续|先做哪个|还是先[^。！？!?\n]{1,30}再说)[？?]\s*$/;
const PREMATURE_STOP_PROMISE_RE = /(?:^|[。！？!?\n])\s*(?:接下来|下面|现在|我先|让我先?|先去|马上)(?:我(?:来|先|去|将|会))?(?:去|来)?(?:查|看|检查|搜|读|改|修|跑|执行|验证|测试|分析|对比|核对|确认)[^。！？!?\n]{1,40}[。…：:]?\s*$/;

/**
 * 检测模型无工具调用就准备收尾时的两类高置信度「假停手」：
 * 1) 结尾抛回「要我继续吗 / 先做哪个」等越界征询；
 * 2) 结尾口头承诺「接下来我先查…」却未发出任何工具调用。
 * 含高风险/需用户拍板操作（重启、删除、覆盖、推送等）或正常业务提问时返回 null，不误触发。
 */
export function detectPrematureStop(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const tail = trimmed.slice(-240);
  const lastSegment = tail.split(/\n+/).filter((line) => line.trim()).pop()?.trim() || tail;
  if (PREMATURE_STOP_USER_ONLY_RE.test(lastSegment)) return null;
  if (PREMATURE_STOP_SOLICITATION_RE.test(lastSegment)) return '结尾在征询是否继续';
  if (PREMATURE_STOP_PROMISE_RE.test(lastSegment)) return '承诺下一步操作但本轮未发出工具调用';
  return null;
}

function claimGuardReminder(reasons: string[], evidence: ClaimEvidence): string {
  return `<system-reminder priority="highest">\n上一条正文已被系统判定不可信：${reasons.join('；')}。\n`
    + `本轮工具记录：${evidence.wrote ? '有成功的文件写入' : '无成功的文件写入'}；${evidence.verified ? '有成功的编译/测试输出' : '无成功的编译/测试输出'}。\n`
    + '那份正文已作废，不要重复其中的结论。只基于工具结果重说一遍：哪些已执行、哪些已验证、哪些没做，缺口是什么。'
    + '不要道歉，不要写「抱歉」「我错了」，直接给更正后的事实。\n</system-reminder>';
}

export type SteeringInput = string | { text: string; images?: MessageImage[] };

function normalizeSteering(items?: SteeringInput[]): { combined: string; images: MessageImage[] } {
  if (!items?.length) return { combined: '', images: [] };
  const texts: string[] = [];
  const images: MessageImage[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      if (item.trim()) texts.push(item);
    } else {
      if (item.text.trim()) texts.push(item.text);
      if (item.images?.length) images.push(...item.images);
    }
  }
  return { combined: texts.join('\n\n'), images };
}

export interface RunAgentParams {
  streamChat: StreamChatFn;
  model: string;
  tools: ToolRuntime;
  input: ChatMessage[];
  store?: CheckpointStore;
  images?: string[];
  signal?: AbortSignal;
  depth?: number;
  allowedTools?: string[];
  maxRounds?: number;
  maxParallelCalls?: number;
  maxParallelSubagents?: number;
  windowTokens?: number;
  /** 上下文软预算：超过就触发历史压缩（缺省用内核默认 128K） */
  budgetTokens?: number;
  /** 工具总数超过该阈值时将 MCP/扩展工具延迟加载，仅通过 tool_search 按需水合（默认 45，设 0 关闭） */
  deferToolsThreshold?: number;
  /** 主代理固定人设/系统提示（不参与压缩） */
  systemPrompt?: string;
  /** 可选自定义人设注入方式（例如注入到首条 user 消息）；缺省直接作为 system 消息发送 */
  injectSystemPrompt?: (messages: ChatMessage[], prompt: string) => ChatMessage[];
  /** 子代理 system prompt（直接置顶为 system 消息，不走 systemPrompt/injectSystemPrompt） */
  systemOverride?: string;
  sessionId?: string;
  /** 可选：context_samples 落库归属会话（缺省同 sessionId；子代理传自身 sub-xxx 避免污染父会话采样） */
  sampleSessionId?: string;
  turnId?: string;
  rawHistory?: ChatMessage[];
  unattended?: boolean;
  outputSchema?: Record<string, unknown>;
  /** 运行中拉取用户中途提醒（插话）消息队列；每次调用清空并返回待注入内容 */
  drainSteering?: () => SteeringInput[];
  /** 只读探针：当前是否有待处理的中途提醒（用于多批次工具执行间隙提前跳出、加快提醒响应） */
  hasSteering?: () => boolean;
}

/** 对多模态图片 dataUrl 取摘要键，避免在去重 Map 里直接持有多份数 MB 字符串 */
function imageDigest(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}

/** 兼容旧调用方传顶层 images[]：一次性绑定到初始最后一条 user 消息上，后续全程跟消息走，不再靠全局 lastUser 漂移 */
function attachLegacyImages(input: ChatMessage[], images?: string[]): ChatMessage[] {
  if (!images?.length || input.some((m) => m.images?.length)) return [...input];
  const lastUser = input.map((m) => m.role).lastIndexOf('user');
  if (lastUser < 0) return [...input];
  const next = [...input];
  next[lastUser] = {
    ...next[lastUser],
    images: images.map((url, k) => ({ url, label: `@image#${k + 1}` })),
  };
  return next;
}

/** 从当前未压缩/未清理的消息中提取仍在上下文里的技能名（带完整 </skill> 闭合标签），避免同会话跨轮反复 load_skill 灌入重复规则 */
export function collectLoadedSkillsInContext(messages: readonly ChatMessage[]): Set<string> {
  const loaded = new Set<string>();
  const re = /<skill\s+name="([^"]+)"[^>]*>[\s\S]*?<\/skill>/g;
  for (const m of messages) {
    if (m.role !== 'tool' && m.role !== 'user') continue;
    if (typeof m.content !== 'string' || !m.content.includes('<skill ')) continue;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(m.content)) !== null) {
      const id = match[1]?.trim();
      if (id) loaded.add(id.toLowerCase());
    }
  }
  return loaded;
}

/** 从当前消息列表重建「图片摘要 → 上下文标签」索引（初始加载与上下文压缩后共用） */
function indexContextImages(messages: ChatMessage[]): Map<string, string> {
  const seen = new Map<string, string>();
  for (const m of messages) {
    for (const img of m.images ?? []) {
      const digest = imageDigest(img.url);
      if (!seen.has(digest)) seen.set(digest, img.label || '已附图片');
    }
  }
  return seen;
}

export async function* runAgent(params: RunAgentParams): AsyncGenerator<AgentEvent> {
  const {
    streamChat,
    model,
    tools,
    input,
    store,
    images,
    signal,
    depth = 0,
    allowedTools,
    systemPrompt,
    injectSystemPrompt,
    systemOverride,
    sessionId,
    sampleSessionId,
    turnId,
    rawHistory,
    unattended,
    outputSchema,
    windowTokens,
    drainSteering,
    hasSteering,
  } = params;
  const maxRounds = params.maxRounds || DEFAULT_MAX_ROUNDS;
  const maxParallelCalls = params.maxParallelCalls || DEFAULT_MAX_PARALLEL_CALLS;
  const maxParallelSubagents = params.maxParallelSubagents || DEFAULT_MAX_PARALLEL_SUBAGENTS;
  const budgetTokens = params.budgetTokens;
  const runId = randomUUID();
  const usageTotal = { prompt: 0, completion: 0 };

  const effectiveInput = attachLegacyImages(input, images);
  const pinned: ChatMessage | undefined = !systemOverride && systemPrompt
    ? { role: 'system', content: systemPrompt }
    : undefined;
  let messages = pinned ? [pinned, ...effectiveInput] : [...effectiveInput];
  if (systemOverride) {
    messages.unshift({ role: 'system', content: systemOverride });
  }

  const all = [...(await tools.getSchemas())];
  if (allowedTools?.includes('structured_output') && !all.some((t) => t.name === 'structured_output')) {
    all.push({
      name: 'structured_output',
      description: '提交最终结构化结果。data 必须符合任务给定的 JSON Schema。这是你完成任务的唯一正确收尾方式——提交后无需再输出正文。',
      parameters: {
        type: 'object',
        properties: { data: { type: 'object', description: '符合任务 JSON Schema 的结果对象' } },
        required: ['data'],
      },
    });
  }
  const canAskUser = depth === 0 && !unattended && (!allowedTools || allowedTools.includes('ask_user'));
  const visibleTools = (allowedTools ? all.filter((t) => isToolAllowed(t.name, allowedTools)) : all)
    .filter((t) => canAskUser || t.name !== 'ask_user');
  const envDefer = process.env.PAW_DEFER_TOOLS_THRESHOLD !== undefined
    ? Number(process.env.PAW_DEFER_TOOLS_THRESHOLD)
    : undefined;
  const deferThreshold = params.deferToolsThreshold
    ?? (envDefer !== undefined && Number.isFinite(envDefer) ? envDefer : DEFAULT_DEFER_TOOLS_THRESHOLD);
  // 聚焦型白名单（如 code-review 仅 13 个工具）里显式点名的工具保持常驻，省去首轮 tool_search；
  // 宽白名单（如 general / code-explorer 超过 20 个工具）仍遵守 hostDeferredTools 按需加载，避免首轮 schema 膨胀。
  const explicitAllowed = (allowedTools ?? []).filter((n) => !n.includes('*'));
  const namedEagerTools = explicitAllowed.length <= 20 ? explicitAllowed : [];
  const hostDeferredTools = tools.getDeferredToolNames?.() ?? [];
  const hostEagerTools = tools.getEagerToolNames?.() ?? [];
  const { eager: initialEagerTools, deferred: initialDeferredTools } = splitDeferredTools(visibleTools, deferThreshold, {
    deferredNames: hostDeferredTools,
    eagerNames: [...namedEagerTools, ...hostEagerTools],
  });
  const deferredByName = new Map(initialDeferredTools.map((t) => [t.name, t]));
  const hydratedToolNames = new Set(initialEagerTools.map((t) => t.name));
  const injectedPromptBlocks = new Set<string>();
  const toolSchemas = initialDeferredTools.length > 0
    ? [...initialEagerTools, buildToolSearchSchema(initialDeferredTools.length, initialDeferredTools.map((t) => t.name))]
    : initialEagerTools;

  const summarize = (name: string, args?: Record<string, unknown>, provided?: string) =>
    tools.summarizeCall ? tools.summarizeCall(name, args, provided) : (provided || name);
  const isReadOnly = (name: string, args?: Record<string, unknown>) => tools.isReadOnly?.(name, args) ?? false;
  const isMutating = (name: string, args: Record<string, unknown>) => tools.isMutating?.(name, args) ?? false;
  const isPrunable = (name: string) => tools.isPrunable?.(name) ?? false;

  let lastSig = '';
  let repeatCount = 0;
  const recentCallCounts = new Map<string, number>();
  /** 读密集探查会话里签名会一直不同，限制上限避免无界增长（只影响提醒启发式，不影响正确性） */
  const noteCall = (p: { sig: string }) => {
    const c = (recentCallCounts.get(p.sig) || 0) + 1;
    recentCallCounts.set(p.sig, c);
    if (recentCallCounts.size > 500) {
      const oldest = recentCallCounts.keys().next().value;
      if (oldest !== undefined) recentCallCounts.delete(oldest);
    }
    return c;
  };
  let errorRounds = 0;
  let lastTodos: TodoItem[] = [];
  /** 当前上下文中已存在的图片索引（sha256(dataUrl) → 已有标签）：
   *  - 同一张图被重复 read_image 时不重复发图，而是直接把工具回执改写为指路文案；
   *  - 发生上下文压缩折叠旧消息后自动重算，避免已释放的图片被误判为仍在上下文里。 */
  let seenImages = indexContextImages(messages);
  let totalDuplicateImageCalls = 0;
  let todoNudged = false;
  let prematureStopNudged = false;
  /** 整轮累计的完成性证据：写文件与验证输出都必须在当前 turn 内真实成功过 */
  let turnWrote = false;
  let turnVerified = false;
  let guardNudged = false;
  // 一次回复的所有模型轮次共用同一组工具卡片，部分网关每轮都从 call_0 开始编号。
  const seenIds = new Set<string>();

  for (let round = 0; round < maxRounds; round++) {
    if (signal?.aborted) return;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let reasoningText = '';
    let answerText = '';
    let finish = '';

    // 所有多模态图片都绑定在所属 ChatMessage.images 上（用户图跟原 user 消息，read_image 图跟紧随其后的桥接 user 消息），
    // 不再通过顶层 images 旁路回改旧消息，从而既跨轮保留画面，又保持历史前缀不变以命中 Prompt Cache。
    const budgetOptions = { signal, windowTokens, budgetTokens };
    const plan = round === 0 && store && sessionId && rawHistory && isConversationHistory(rawHistory)
      ? await prepareSessionContext(streamChat, store, sessionId, rawHistory, effectiveInput, pinned, toolSchemas, budgetOptions)
      : await compactMessages(streamChat, messages, toolSchemas, budgetOptions);
    if (signal?.aborted) return;
    messages = plan.messages;
    if (plan.summary) seenImages = indexContextImages(messages);
    yield {
      type: 'context_usage',
      reading: {
        tokens: plan.insight.estimatedTokens,
        estimated: true,
        budgetTokens: plan.insight.thresholdTokens,
        byCategory: plan.insight.byCategory,
      },
    };

    const wire = pinned && injectSystemPrompt && systemPrompt
      ? injectSystemPrompt(messages.slice(1), systemPrompt)
      : messages;
    let usage: { prompt: number; completion: number } | undefined;
    try {
      for (let streamAttempt = 0; streamAttempt < 2; streamAttempt++) {
        toolAcc.clear();
        reasoningText = '';
        answerText = '';
        finish = '';
        usage = undefined;
        const detector = createRepetitionLoopDetector();
        const reqCtrl = new AbortController();
        const onOuterAbort = () => reqCtrl.abort(signal?.reason);
        if (signal?.aborted) reqCtrl.abort(signal.reason);
        else signal?.addEventListener('abort', onOuterAbort, { once: true });
        let repetitionDetected: RepetitionLoopDetection | undefined;
        try {
          for await (const d of streamChat({ messages: wire, tools: toolSchemas, signal: reqCtrl.signal, model })) {
            if (d.reasoning) {
              const hit = detector.observeDelta('reasoning', 'main', d.reasoning);
              if (hit) {
                repetitionDetected = hit;
                reqCtrl.abort();
                break;
              }
              reasoningText += d.reasoning;
              yield { type: 'reasoning', delta: d.reasoning };
            }
            if (d.content) {
              const hit = detector.observeDelta('text', 'main', d.content);
              if (hit) {
                repetitionDetected = hit;
                reqCtrl.abort();
                break;
              }
              answerText += d.content;
              yield { type: 'text', delta: d.content };
            }
            if (d.toolCalls) {
              for (const tc of d.toolCalls) {
                const cur = toolAcc.get(tc.index) || { id: '', name: '', args: '' };
                if (tc.id) cur.id = tc.id;
                if (tc.name) cur.name = tc.name;
                if (tc.arguments) {
                  const hit = detector.observeDelta('tool_input', String(tc.index), tc.arguments);
                  if (hit) {
                    repetitionDetected = hit;
                    reqCtrl.abort();
                    break;
                  }
                  cur.args += tc.arguments;
                }
                toolAcc.set(tc.index, cur);
              }
              if (repetitionDetected) break;
            }
            if (d.finishReason) finish = d.finishReason;
            if (d.usage) usage = d.usage;
          }
          // 单次响应内完全相同的工具调用重复 >= 5 次也视为模型退化死循环
          if (!repetitionDetected && toolAcc.size >= 5) {
            for (const tc of toolAcc.values()) {
              if (!tc.name) continue;
              const hit = detector.observeToolCall(tc.name, canonicalToolKey(tc.name, tc.args));
              if (hit) {
                repetitionDetected = hit;
                break;
              }
            }
          }
          if (repetitionDetected) {
            throw createModelRepetitionLoopError(repetitionDetected);
          }
          break;
        } catch (err) {
          if (signal?.aborted) throw err;
          if (isModelRepetitionLoopError(err) && streamAttempt === 0) {
            if (answerText) {
              yield { type: 'text', delta: '\n\n[系统：检测到模型输出陷入重复循环，正在自动重试本轮请求。]\n' };
            }
            continue;
          }
          throw err;
        } finally {
          signal?.removeEventListener('abort', onOuterAbort);
        }
      }
    } finally {
      const targetSampleSessionId = sampleSessionId ?? sessionId;
      if (targetSampleSessionId && !signal?.aborted) {
        store?.addSample?.(targetSampleSessionId, {
          kind: 'request',
          model,
          turnId,
          runId,
          round: round + 1,
          ...plan.insight,
          usage,
          finishReason: finish || null,
          beforeTokens: plan.beforeTokens,
          reclaimedTokens: plan.beforeTokens - plan.insight.estimatedTokens,
          compacted: !!plan.summary,
          failure: plan.failure,
        });
      }
    }
    if (usage) {
      usageTotal.prompt += usage.prompt;
      usageTotal.completion += usage.completion;
      yield {
        type: 'context_usage',
        reading: {
          tokens: usage.prompt,
          estimated: false,
          budgetTokens: plan.insight.thresholdTokens,
          byCategory: plan.insight.byCategory,
        },
      };
    }

    if (signal?.aborted) return;
    const seenInRound = new Set<string>();
    const calls: ToolCall[] = [...toolAcc.values()]
      .filter((t) => t.name)
      .filter((t) => {
        const key = canonicalToolKey(t.name, t.args);
        if (seenInRound.has(key)) return false;
        seenInRound.add(key);
        return true;
      })
      .map((t) => {
        const id = t.id && !seenIds.has(t.id) ? t.id : randomUUID();
        seenIds.add(id);
        return { id, name: t.name, arguments: t.args };
      });

    if (calls.length === 0) {
      const evidence: ClaimEvidence = { wrote: turnWrote, verified: turnVerified };
      const guardReasons = [...detectReasoningLeak(answerText), ...detectUnsupportedClaim(answerText, evidence)];
      if (guardReasons.length && !guardNudged && round < maxRounds - 1) {
        guardNudged = true;
        messages.push({ role: 'assistant', content: answerText, reasoning_content: reasoningText || undefined });
        messages.push({ role: 'user', content: claimGuardReminder(guardReasons, evidence) });
        yield { type: 'text', delta: '\n\n[系统校正：上一条回复中的不可信内容已作废，正在依据工具记录重述。]\n' };
        continue;
      }
      const unfinished = lastTodos.filter((t) => t.status !== 'completed');
      if (unfinished.length > 0 && !todoNudged && round < maxRounds - 1) {
        todoNudged = true;
        messages.push({ role: 'assistant', content: answerText, reasoning_content: reasoningText || undefined });
        messages.push({
          role: 'user',
          content: `你的任务清单还有 ${unfinished.length} 项没标完成：\n`
            + unfinished.map((t) => `- ${t.content}（${t.status === 'in_progress' ? '进行中' : '待办'}）`).join('\n')
            + '\n\n上面的正文已经发给用户了，不要重复。'
            + '如果还没做完，直接调用工具继续完成剩余项并验证结果；'
            + '如果已经做完，调用 todo_write 重新提交完整清单（全部标 completed）；'
            + '只有确实做不了或需要用户拍板时才说明原因。',
        });
        continue;
      }
      const prematureStopReason = toolSchemas.length > 0 ? detectPrematureStop(answerText) : null;
      if (prematureStopReason && !prematureStopNudged && round < maxRounds - 1) {
        prematureStopNudged = true;
        messages.push({ role: 'assistant', content: answerText, reasoning_content: reasoningText || undefined });
        messages.push({
          role: 'user',
          content: `<system-reminder>\n不要停下来征询「要我继续吗」或只口头预告下一步（检测到：${prematureStopReason}）。`
            + '上面的正文已经发给用户了，不要重复；请直接调用工具完成剩余步骤并验证结果。'
            + '只有涉及重启正在调试的服务、覆盖未备份文件、推送远端、删除数据，或缺少只有用户知道的信息时才停下等待。\n</system-reminder>',
        });
        continue;
      }
      messages.push({ role: 'assistant', content: answerText, reasoning_content: reasoningText || undefined });
      // 本轮准备收尾前再检查一次：若用户在生成期间发了「中途提醒」，立刻注入并续跑一轮
      const endSteers = round < maxRounds - 1 ? normalizeSteering(drainSteering?.()) : { combined: '', images: [] };
      if (endSteers.combined) {
        const sid = `steer-${randomUUID().slice(0, 8)}`;
        yield { type: 'tool_start', id: sid, name: 'user_steer', summary: `中途提醒：${endSteers.combined.slice(0, 48)}` };
        yield { type: 'tool_done', id: sid, name: 'user_steer', ok: true, output: endSteers.combined };
        messages.push({
          role: 'user',
          content: `<system-reminder>\n用户在你执行过程中发来了中途提醒（插话），请立刻优先响应：\n${endSteers.combined}\n</system-reminder>`,
          ...(endSteers.images.length ? { images: endSteers.images } : {}),
        });
        continue;
      }
      yield { type: 'done', usage: usageTotal.prompt || usageTotal.completion ? usageTotal : undefined, rounds: round + 1 };
      return;
    }

    messages.push({ role: 'assistant', content: answerText, tool_calls: calls, reasoning_content: reasoningText || undefined });

    const parsed = calls.map((call) => {
      const { args, bad } = parseToolArguments(call.arguments);
      const sig = canonicalToolKey(call.name, call.arguments);
      return { call, args, bad, sig };
    });

    const todoCall = [...parsed].reverse().find((p) => p.call.name === 'todo_write' && !p.bad);
    if (todoCall && Array.isArray(todoCall.args.todos)) {
      lastTodos = (todoCall.args.todos as { id?: unknown; content?: unknown; status?: unknown; dependsOn?: unknown }[])
        .filter((t) => typeof t?.content === 'string')
        .map((t) => ({
          ...(typeof t.id === 'string' && t.id.trim() ? { id: t.id.trim() } : {}),
          content: String(t.content),
          status: (t.status === 'in_progress' || t.status === 'completed' ? t.status : 'pending') as TodoItem['status'],
          ...(Array.isArray(t.dependsOn)
            ? { dependsOn: t.dependsOn.filter((d): d is string => typeof d === 'string' && !!d.trim()) }
            : {}),
        }));
    }

    const results = new Map<string, ToolResult>();
    for (const p of parsed) {
      if (!p.bad) continue;
      const errMsg = finish === 'length'
        ? '工具参数 JSON 因触发单次输出长度上限被截断。请拆分操作、减小单次内容体积，或改用 edit_file 分段修改。'
        : '工具参数不是合法的 JSON 对象（可能被截断或格式错误）。请修正 arguments 后重新调用。';
      results.set(p.call.id, { tool_call_id: p.call.id, content: errMsg, isError: true });
      yield { type: 'tool_start', id: p.call.id, name: p.call.name, summary: summarize(p.call.name) };
      yield { type: 'tool_done', id: p.call.id, name: p.call.name, ok: false, output: errMsg };
    }

    if (canAskUser && tools.normalizeAskQuestions) {
      const askCalls = parsed.filter((p) => p.call.name === 'ask_user' && !p.bad);
      for (const askCall of askCalls) {
        const questions = tools.normalizeAskQuestions(askCall.args.questions);
        if (questions.length) {
          // ask_user 会终止本轮，同批的其他工具调用不能静默消失：
          // 给每一次调用补可见的 tool_start/tool_done，并明确说明未执行。
          for (const p of parsed) {
            if (p.bad || results.has(p.call.id)) continue;
            const isAsk = p.call.id === askCall.call.id;
            const output = isAsk
              ? '提问已发出，等待用户回答'
              : '本轮同时调用了 ask_user，该工具未执行；用户回答后请重新发起。';
            results.set(p.call.id, { tool_call_id: p.call.id, content: output, isError: !isAsk });
            yield { type: 'tool_start', id: p.call.id, name: p.call.name,
              summary: summarize(p.call.name, p.args, typeof p.args.summary === 'string' ? p.args.summary : undefined) };
            yield { type: 'tool_done', id: p.call.id, name: p.call.name, ok: isAsk, output };
          }
          yield { type: 'ask', questions };
          return;
        }
        results.set(askCall.call.id, {
          tool_call_id: askCall.call.id,
          content: '错误：ask_user 的 questions 为空。要么给出至少一个问题（每题必须有 question 字段），要么不用这个工具、直接继续。',
          isError: true,
        });
      }
    }

    // 同会话内若该技能的完整规则仍在当前未清理/未压缩的上下文中，直接返回短回执避免跨轮重复灌入数千字 SKILL.md
    const loadedSkillsInContext = collectLoadedSkillsInContext(messages);
    for (const p of parsed) {
      if (p.bad || results.has(p.call.id) || p.call.name !== 'load_skill') continue;
      const skillName = typeof p.args.name === 'string' ? p.args.name.trim() : '';
      if (!skillName || !loadedSkillsInContext.has(skillName.toLowerCase())) continue;
      const output = `技能「${skillName}」的完整规则已在当前会话上下文中，直接遵循上方已加载的规则即可，无需重复加载。`;
      results.set(p.call.id, { tool_call_id: p.call.id, content: output });
      yield {
        type: 'tool_start',
        id: p.call.id,
        name: p.call.name,
        summary: summarize(p.call.name, p.args, typeof p.args.summary === 'string' ? p.args.summary : undefined),
        args: p.args,
      };
      yield { type: 'tool_done', id: p.call.id, name: p.call.name, ok: true, output };
    }

    // 内置 tool_search：从 deferred 清单检索并把命中工具水合进当前会话的 toolSchemas
    if (deferredByName.size > 0) {
      for (const p of parsed) {
        if (p.bad || results.has(p.call.id) || p.call.name !== TOOL_SEARCH_NAME) continue;
        const query = typeof p.args.query === 'string' ? p.args.query : '';
        const rawMax = typeof p.args.max_results === 'number' && Number.isFinite(p.args.max_results)
          ? Math.min(20, Math.max(1, Math.floor(p.args.max_results)))
          : 8;
        const catalog = [...deferredByName.values()].map((t) => ({
          name: t.name,
          description: t.description,
          deferred: true,
        }));
        const matchedNames = searchToolCatalog(query, catalog, rawMax);
        const loaded: string[] = [];
        const lines: string[] = [];
        for (const name of matchedNames) {
          const schema = deferredByName.get(name);
          if (!schema) continue;
          if (!hydratedToolNames.has(name)) {
            hydratedToolNames.add(name);
            toolSchemas.push(schema);
            loaded.push(name);
          }
          lines.push(`- ${schema.name}: ${(schema.description || '').slice(0, 120)}`);
        }
        let extraGuidance = '';
        if (loaded.length > 0 && tools.getPromptBlocksForTools) {
          try {
            const blocks = await tools.getPromptBlocksForTools(loaded);
            const fresh = blocks.filter((b) => {
              if (injectedPromptBlocks.has(b)) return false;
              injectedPromptBlocks.add(b);
              return true;
            });
            if (fresh.length) extraGuidance = `\n\n${fresh.join('\n\n')}`;
          } catch { /* 按需 SOP 获取失败不影响工具水合 */ }
        }
        let missMsg = `未找到与「${query}」匹配的延迟工具（共 ${deferredByName.size} 个延迟工具可用）。可尝试更换关键词或传 MCP 服务前缀（如 server__）。`;
        if (!lines.length) {
          if (depth >= 1 && /\b(subagent|code[-_]?review|delegate)\b/i.test(query)) {
            missMsg = '子代理禁止递归派生子代理，白名单中不含 subagent / code-review 工具；请直接完成自查验证并在汇报中说明留给主代理发起审查，无需继续搜索。';
          } else if (/\b(skills?|available_skills)\b/i.test(query)) {
            missMsg = 'tool_search 仅用于加载工具，不用于查找技能；请直接查看上下文中的 <available_skills> 清单并调用 load_skill(name=...)。';
          }
        }
        const output = lines.length
          ? `已加载 ${loaded.length} 个新工具（共命中 ${lines.length} 个，下一轮可直接调用）：\n${lines.join('\n')}${extraGuidance}`
          : missMsg;
        results.set(p.call.id, { tool_call_id: p.call.id, content: output });
        yield {
          type: 'tool_start',
          id: p.call.id,
          name: p.call.name,
          summary: `搜索延迟工具: ${query.slice(0, 20) || '全部'}`,
          args: p.args,
        };
        yield { type: 'tool_done', id: p.call.id, name: p.call.name, ok: true, output };
      }
    }

    const activeCalls = parsed.filter((p) => p.call.name !== 'todo_write');
    const roundSig = activeCalls.length ? activeCalls.map((p) => p.sig).join('\n') : '';
    repeatCount = roundSig && roundSig === lastSig ? repeatCount + 1 : 0;
    lastSig = roundSig;
    let roundReminder = REPEAT_REMIND_AT.includes(repeatCount) && activeCalls[0]
      ? repeatReminder(activeCalls.map((p) => p.call.name).join('/'), repeatCount)
      : '';
    if (!roundReminder) {
      for (const p of activeCalls) {
        const c = noteCall(p);
        if (!roundReminder && (c === 4 || c === 6 || c === 9)) {
          roundReminder = repeatReminder(p.call.name, c);
        }
      }
    } else {
      for (const p of activeCalls) noteCall(p);
    }

    const runnableCalls = parsed.filter((p) => !results.has(p.call.id));
    const roundReads = runnableCalls.filter((p) => isPrunable(p.call.name)).length;

    // 根据每个工具的读写资源集合（Bernstein 冲突条件）构建因果 DAG 并切成并发波次：
    // - 宿主若提供 getResourceAccess（如 server 端按文件路径区分），不同文件的 edit_file / write_file 会自动合并到同一波并行；
    // - 未提供时退化为安全保守策略：只读工具共用只读池，写工具作为全局写屏障（writes: ['*']）独占串行。
    const classifyAccess = (name: string, args: Record<string, unknown>): ToolResourceAccess => {
      if (tools.getResourceAccess) return tools.getResourceAccess(name, args);
      if (name === 'subagent') return { lane: 'subagent', reads: ['*'], writes: [] };
      if (isReadOnly(name, args)) return { lane: 'normal', reads: ['*'], writes: [] };
      return { lane: 'normal', reads: ['*'], writes: ['*'] };
    };
    const scheduledBatches = scheduleToolBatches(runnableCalls, (p) => classifyAccess(p.call.name, p.args));

    for (let bi = 0; bi < scheduledBatches.length; bi++) {
      const scheduled = scheduledBatches[bi];
      if (signal?.aborted) return;

      // 批次间提前抢占：一旦收到用户中途提醒，不再启动尚未开始的后续批次，
      // 立刻跳过剩余未执行工具并把提醒送入下一轮推理，把等待耗时从多轮串联压到秒级。
      if (hasSteering?.()) {
        for (let restBi = bi; restBi < scheduledBatches.length; restBi++) {
          for (const skipped of scheduledBatches[restBi].items) {
            results.set(skipped.call.id, {
              tool_call_id: skipped.call.id,
              content: '[已跳过：用户发来了中途提醒，请先响应用户提醒再决定是否继续]',
              isError: false,
            });
          }
        }
        break;
      }

      if (scheduled.lane === 'subagent') {
        const subBatch = scheduled.items;
        const queue = new AsyncQueue<AgentEvent>();
        let cursor = 0;
        const launch = async (p: typeof parsed[number]) => {
          const summary = summarize(p.call.name, p.args, typeof p.args.summary === 'string' ? p.args.summary : undefined);
          queue.push({ type: 'tool_start', id: p.call.id, name: p.call.name, summary, args: p.args });
          const execCtx = {
            signal,
            depth,
            sessionId,
            turnId,
            unattended,
            emit: (ev: AgentEvent) => queue.push(ev),
            parentMessages: p.args.fork === true ? wire : undefined,
          };
          let r: ToolResult;
          if (tools.authorize) {
            const auth = await tools.authorize(p.call.name, p.args, p.call.id, execCtx)
              .catch((e: Error) => ({ decision: 'deny' as const, reason: e.message, rejectedByUser: true }));
            if (auth.decision === 'deny') {
              const reason = auth.reason ? `：${auth.reason}` : '';
              r = {
                tool_call_id: p.call.id,
                content: `用户拒绝执行 ${p.call.name}${reason}`,
                isError: true,
                rejectedByUser: auth.rejectedByUser ?? true,
              };
            } else {
              r = await tools.execute(p.call.name, p.args, p.call.id, execCtx)
                .catch((e: Error) => ({ tool_call_id: p.call.id, content: `Tool error: ${e.message}`, isError: true }));
            }
          } else {
            r = await tools.execute(p.call.name, p.args, p.call.id, execCtx)
              .catch((e: Error) => ({ tool_call_id: p.call.id, content: `Tool error: ${e.message}`, isError: true }));
          }
          results.set(p.call.id, r);
          queue.push({ type: 'tool_done', id: p.call.id, name: p.call.name, ok: !r.isError, output: r.content });
        };
        const workers = Array.from({ length: Math.min(maxParallelSubagents, subBatch.length) }, async () => {
          while (cursor < subBatch.length && !signal?.aborted) {
            await launch(subBatch[cursor++]);
          }
        });
        const allDone = Promise.all(workers).finally(() => queue.close());
        for await (const ev of queue) yield ev;
        await allDone;
        continue;
      }

      const batch = scheduled.items;
      for (const p of batch) {
        yield {
          type: 'tool_start',
          id: p.call.id,
          name: p.call.name,
          summary: summarize(p.call.name, p.args, typeof p.args.summary === 'string' ? p.args.summary : undefined),
          args: p.args,
        };
      }
      const queue = new AsyncQueue<AgentEvent>();
      let cursor = 0;
      const workers = Array.from({ length: Math.min(maxParallelCalls, batch.length) }, async () => {
        while (cursor < batch.length && !signal?.aborted) {
          const p = batch[cursor++];
          const execCtx = {
            signal,
            depth,
            allowedTools,
            sessionId,
            turnId,
            unattended,
            outputSchema,
            emit: (ev: AgentEvent) => queue.push(ev),
          };
          let r: ToolResult;
          if (tools.authorize) {
            const auth = await tools.authorize(p.call.name, p.args, p.call.id, execCtx)
              .catch((e: Error) => ({ decision: 'deny' as const, reason: e.message, rejectedByUser: true }));
            if (auth.decision === 'deny') {
              const reason = auth.reason ? `：${auth.reason}` : '';
              r = {
                tool_call_id: p.call.id,
                content: `用户拒绝执行 ${p.call.name}${reason}`,
                isError: true,
                rejectedByUser: auth.rejectedByUser ?? true,
              };
            } else {
              r = await tools.execute(p.call.name, p.args, p.call.id, execCtx)
                .catch((e: Error) => ({ tool_call_id: p.call.id, content: `Tool error: ${e.message}`, isError: true }));
            }
          } else {
            r = await tools.execute(p.call.name, p.args, p.call.id, execCtx)
              .catch((e: Error) => ({ tool_call_id: p.call.id, content: `Tool error: ${e.message}`, isError: true }));
          }
          results.set(p.call.id, r);
          queue.push({ type: 'tool_done', id: p.call.id, name: p.call.name, ok: !r.isError, output: r.content });
        }
      });
      const allDone = Promise.all(workers).finally(() => queue.close());
      for await (const ev of queue) yield ev;
      await allDone;
    }
    if (signal?.aborted) return;

    const hasStateProgress = parsed.some((p) => {
      if (!isMutating(p.call.name, p.args)) return false;
      const r = results.get(p.call.id);
      return !!r && !r.isError;
    });
    if (hasStateProgress) recentCallCounts.clear();
    if (parsed.some((p) => FILE_WRITE_TOOLS.has(p.call.name) && !results.get(p.call.id)?.isError)) turnWrote = true;
    if (parsed.some((p) => {
      const r = results.get(p.call.id);
      return !!r && !r.isError && /(BUILD\s+SUCCESS|MAVEN_EXIT=0|Tests run:|\b\d+\/\d+\s+PASS\b)/i.test(r.content);
    })) turnVerified = true;

    const roundBridgeImages: MessageImage[] = [];
    const usedLabels = new Set(seenImages.values());
    let roundDuplicateImageCalls = 0;
    for (const { call } of parsed) {
      const result = results.get(call.id) ?? { tool_call_id: call.id, content: '工具未返回结果', isError: true };
      let historyContent = result.content;
      // load_skill 经简称解析后若命中的规范技能已在当前未压缩上下文中，同样折叠为短回执，不重复灌入数千字规则
      if (call.name === 'load_skill' && !result.isError && historyContent.includes('<skill ')) {
        const m = /<skill\s+name="([^"]+)"[^>]*>[\s\S]*?<\/skill>/.exec(historyContent);
        const canonical = m?.[1]?.trim();
        if (canonical) {
          const key = canonical.toLowerCase();
          if (loadedSkillsInContext.has(key)) {
            historyContent = `技能「${canonical}」的完整规则已在当前会话上下文中，直接遵循上方已加载的规则即可，无需重复加载。`;
          } else {
            loadedSkillsInContext.add(key);
          }
        }
      }
      // read_image 这类工具直接回图片：不回填改写旧 user 消息，而是去重后在本轮 tool 结果紧下方追加专用桥接 user 消息
      if (result.images?.length) {
        const newLabels: string[] = [];
        const existingLabels: string[] = [];
        for (const rawImg of result.images) {
          const img: MessageImage = typeof rawImg === 'string' ? { url: rawImg } : rawImg;
          const digest = imageDigest(img.url);
          const existing = seenImages.get(digest);
          if (existing) {
            existingLabels.push(existing);
            continue;
          }
          const baseLabel = img.label || `${call.name}#${seenImages.size + 1}`;
          let label = baseLabel;
          if (usedLabels.has(label)) {
            let seq = 2;
            while (usedLabels.has(`${baseLabel} (#${seq})`)) seq++;
            label = `${baseLabel} (#${seq})`;
          }
          usedLabels.add(label);
          seenImages.set(digest, label);
          roundBridgeImages.push({ url: img.url, label });
          newLabels.push(label);
          if (img.label && label !== img.label) {
            historyContent = historyContent.replace(`[${img.label}]`, `[${label}]`);
          }
        }
        if (newLabels.length === 0 && existingLabels.length > 0) {
          roundDuplicateImageCalls++;
          const refs = [...new Set(existingLabels)].map((l) => `[${l}]`).join('、');
          historyContent = `所请求的画面已在当前上下文中（见上方 ${refs}），无需重复调用 ${call.name}，请直接查看上方该图并继续。`;
        } else if (existingLabels.length > 0) {
          const refs = [...new Set(existingLabels)].map((l) => `[${l}]`).join('、');
          historyContent += `\n（注：部分画面已在上方 ${refs} 中，未重复附加。）`;
        }
      }
      if (tools.formatHistoryResult) {
        historyContent = tools.formatHistoryResult(call.name, historyContent, roundReads);
      } else if (isPrunable(call.name)) {
        historyContent = pruneToolResult(historyContent, roundReads, call.name);
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: historyContent });
    }

    const validStructured = parsed.some((p) => p.call.name === 'structured_output' && !p.bad && !results.get(p.call.id)?.isError);
    const anyFailedInRound = parsed.some((p) => results.get(p.call.id)?.isError);
    if (validStructured && !anyFailedInRound) {
      yield { type: 'done', usage: usageTotal.prompt || usageTotal.completion ? usageTotal : undefined, rounds: round + 1 };
      return;
    }

    const reminders: string[] = [];
    if (roundReminder) reminders.push(roundReminder);
    if (roundDuplicateImageCalls > 0) {
      totalDuplicateImageCalls += roundDuplicateImageCalls;
      if (totalDuplicateImageCalls >= 2) {
        reminders.push('你已多次重复读取上下文中已有的图片，请停止调用 read_image，直接基于上方已有画面继续。');
      }
    }
    const failedNames = [...new Set(parsed
      .filter((p) => {
        if (canAskUser && p.call.name === 'ask_user') return false;
        const r = results.get(p.call.id);
        return !!r?.isError && !r.rejectedByUser;
      })
      .map((p) => p.call.name))];
    if (failedNames.length) {
      errorRounds++;
      reminders.push(errorRounds >= 2
        ? `连续第 ${errorRounds} 轮出现工具失败（${failedNames.join('、')}）。停下来重新检查假设：换工具、缩小范围或先查清 schema/路径/字段名；不要继续用同一套调用硬顶。`
        : `本轮工具失败（${failedNames.join('、')}）。先读错误原因，检查路径/schema/字段名；不要原样重试同一条命令。预期超过 30 秒的命令改用 background=true + get_terminal_output。`);
    } else {
      errorRounds = 0;
    }
    if (Number.isFinite(maxRounds) && round === maxRounds - 3) {
      reminders.push('⚠️ 工具轮次预算只剩 2 轮：停止继续探索，立刻基于已有发现给出结论；没查清的地方直接说明缺口。');
    }
    // 没有下一轮时把提醒留给宿主退回队列，不能提前确认已送达。
    const midSteers = round < maxRounds - 1 ? normalizeSteering(drainSteering?.()) : { combined: '', images: [] };
    if (midSteers.combined) {
      const sid = `steer-${randomUUID().slice(0, 8)}`;
      yield { type: 'tool_start', id: sid, name: 'user_steer', summary: `中途提醒：${midSteers.combined.slice(0, 48)}` };
      yield { type: 'tool_done', id: sid, name: 'user_steer', ok: true, output: midSteers.combined };
      reminders.push(`用户在你执行过程中发来了中途提醒（插话），请立刻优先响应并在接下来的行动中遵循：\n${midSteers.combined}`);
      if (midSteers.images.length) {
        roundBridgeImages.push(...midSteers.images);
      }
    }
    if (reminders.length) {
      const lastMsg = messages[messages.length - 1];
      if (lastMsg?.role === 'tool') {
        lastMsg.content += `\n\n<system-reminder>\n${reminders.join('\n')}\n</system-reminder>`;
      } else {
        messages.push({ role: 'user', content: reminders.join('\n') });
      }
    }
    if (roundBridgeImages.length) {
      // 工具返回的新画面紧跟在本轮 tool 结果之后以独立 user 消息呈现：
      // 1) 紧贴工具回执，避免模型在末尾找不到图而反复重调；
      // 2) 只追加、不篡改前面消息，整段多轮历史保持 Prompt Cache 命中；
      // 3) 兼容所有 OpenAI 协议网关（不依赖非标的 tool role image_url）。
      messages.push({
        role: 'user',
        content: '[系统附加：以下为刚刚工具调用返回的原始图片画面，请直接查看画面并继续完成任务，无需重复调用 read_image]',
        images: roundBridgeImages,
      });
    }
  }

  yield { type: 'error', message: `__LIMIT__工具轮次预算（${maxRounds} 轮）用完了，先停在这里：上面是已经查到的内容。可以让我接着做，或把范围缩小一点。` };
}

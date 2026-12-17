// 会话合并与流式事件归位的纯函数（便于单测覆盖启动竞态与并行子代理场景）。
import { toolStepSummary, type AgentEvent, type ContentBlock, type Session, type SubagentStep, type ViewMessage, type WidgetBlock } from '@paw/shared';

// 每次发送独立缓冲，工具边界和收尾必须连同尚未显示的增量同步提交。
export function createEventBuffer(apply: (batch: AgentEvent[]) => void) {
  let events: AgentEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!events.length) return;
    const batch = events;
    events = [];
    apply(batch);
  };
  const isTextDelta = (ev: AgentEvent) => ev.type === 'text' || ev.type === 'reasoning';
  const push = (ev: AgentEvent) => {
    const last = events[events.length - 1];
    // 只折叠相邻同源片段，避免每个 token 都查找卡片、复制步骤数组。
    if (ev.type === 'subagent_event' && isTextDelta(ev.event)
      && last?.type === 'subagent_event' && last.id === ev.id && last.event.type === ev.event.type) {
      events[events.length - 1] = { ...ev, event: { ...ev.event, delta: last.event.delta + ev.event.delta } };
      return;
    }
    events.push(ev);
    if (isTextDelta(ev) || ev.type === 'tool_progress' || (ev.type === 'subagent_event' && isTextDelta(ev.event))) {
      if (timer === null) timer = setTimeout(flush, 16);
    } else {
      flush();
    }
  };
  return { push, flush };
}

type ToolBlock = Extract<ContentBlock, { type: 'tool-call' }>;
// 开始事件不带服务端时间，只有收到直播事件的客户端能估算耗时。
export type LocalSubagent = NonNullable<ToolBlock['subagent']> & { receivedAt?: number };

const isToolBlock = (b: ContentBlock): b is ToolBlock => b.type === 'tool-call';
const isWidgetBlock = (b: ContentBlock): b is WidgetBlock => b.type === 'widget';

/** widget 事件 → 消息块：App 的 autoOpen 副作用也用同一份构造，避免两处字段漂移 */
export function widgetBlockFromEvent(ev: Extract<AgentEvent, { type: 'widget' }>): WidgetBlock {
  return {
    type: 'widget',
    id: ev.id,
    widgetId: ev.widgetId,
    title: ev.title,
    placement: ev.placement,
    connectionCode: ev.connectionCode,
    data: ev.data,
    dataRef: ev.dataRef,
    options: ev.options,
    status: 'streaming',
  };
}

/**
 * tool_done 归位：只更新 ok；普通工具写 output，子代理卡片不写。
 * 子代理正文由 subagent_done 按 runId 写入；外层 id 来自网关 tool_call id，
 * 并行时可能重复，用它写 output 会把后完成的结论串进另一张卡片。
 */
export function applyToolDone(blocks: ContentBlock[], ev: Extract<AgentEvent, { type: 'tool_done' }>): ContentBlock[] {
  const i = blocks.findIndex((b) => b.type === 'tool-call' && b.id === ev.id);
  if (i < 0) return blocks;
  const hit = blocks[i] as ToolBlock;
  const out = [...blocks];
  out[i] = hit.subagent ? { ...hit, ok: ev.ok } : { ...hit, ok: ev.ok, output: ev.output };
  return out;
}

/** 将一批流式事件顺序应用到单条 assistant 消息上（帧级批量合并时只克隆一次消息结构） */
export function applyEventsToMessage(hit: ViewMessage, events: AgentEvent[]): ViewMessage {
  if (!events.length) return hit;
  const m: ViewMessage = { ...hit, content: [...hit.content] };
  for (const ev of events) {
    if (ev.type === 'subagent_start' || ev.type === 'subagent_event' || ev.type === 'subagent_done') {
      const id = ev.id;
      let i = -1;
      if (ev.type === 'subagent_start') {
        if (ev.toolCallId) i = m.content.findIndex((b) => isToolBlock(b) && b.id === ev.toolCallId);
        if (i < 0) i = m.content.findIndex((b) => isToolBlock(b) && b.name === 'subagent' && !b.subagent);
        if (i < 0) {
          m.content.push({ type: 'tool-call', id: ev.toolCallId || id, name: 'subagent', summary: ev.name });
          i = m.content.length - 1;
        }
      } else {
        i = m.content.findIndex((b) => isToolBlock(b) && b.subagent?.id === id);
      }
      if (i < 0) continue;
      const cur = m.content[i];
      if (!isToolBlock(cur)) continue;
      const t: ToolBlock = { ...cur };
      if (ev.type === 'subagent_start') {
        const sub: LocalSubagent = { id, name: ev.name, agentName: ev.agentName, status: 'running', steps: [], receivedAt: Date.now() };
        t.subagent = sub;
      } else if (ev.type === 'subagent_event' && t.subagent) {
        const sub = { ...t.subagent, steps: [...t.subagent.steps] };
        const inner = ev.event;
        if (inner.type === 'text' || inner.type === 'reasoning') {
          const kind = inner.type === 'text' ? 'text' : 'reasoning';
          const lastStep = sub.steps[sub.steps.length - 1];
          if (lastStep?.kind === kind) sub.steps[sub.steps.length - 1] = { ...lastStep, text: lastStep.text + inner.delta };
          else sub.steps.push({ kind, text: inner.delta });
        } else if (inner.type === 'tool_start') {
          sub.steps.push({
            id: inner.id,
            kind: 'tool',
            text: toolStepSummary(inner.name, inner.args, inner.summary),
            tool: inner.name,
          });
        } else if (inner.type === 'tool_done') {
          // 只保留最近 40 步，旧调用可能已被裁掉。仅无 ID 的旧事件按工具名兜底。
          const j = inner.id
            ? sub.steps.findIndex((x) => x.kind === 'tool' && x.id === inner.id)
            : sub.steps.findIndex((x) => x.kind === 'tool' && x.tool === inner.name && x.ok === undefined);
          if (j >= 0) sub.steps[j] = { ...sub.steps[j], ok: inner.ok };
        }
        if (sub.steps.length > 40) sub.steps = sub.steps.slice(-40);
        t.subagent = sub;
      } else if (ev.type === 'subagent_done' && t.subagent) {
        t.subagent = { ...t.subagent, status: ev.status, seconds: ev.seconds, rounds: ev.rounds, tokens: ev.tokens };
        t.ok = ev.status === 'completed' || ev.status === 'limit';
        t.output = ev.summary;
      }
      m.content[i] = t;
      continue;
    }
    if (ev.type === 'ask') {
      m.content.push({ type: 'ask', questions: ev.questions });
      continue;
    }
    if (ev.type === 'widget') {
      if (!m.content.some((b) => isWidgetBlock(b) && b.id === ev.id)) {
        m.content.push(widgetBlockFromEvent(ev));
      }
      continue;
    }
    if (ev.type === 'widget_update') {
      const i = m.content.findIndex((b) => isWidgetBlock(b) && b.id === ev.id);
      if (i >= 0) {
        const cur = m.content[i] as WidgetBlock;
        m.content[i] = {
          ...cur,
          ...(ev.data !== undefined ? { data: ev.data } : {}),
          ...(ev.options !== undefined ? { options: ev.options } : {}),
          ...(ev.status !== undefined ? { status: ev.status } : {}),
        };
      }
      continue;
    }
    switch (ev.type) {
      case 'reasoning': {
        // 连续思考增量合并；一旦中间夹了正文/工具，就另起一块，保留真实先后顺序
        const lastB = m.content[m.content.length - 1];
        if (lastB?.type === 'reasoning') {
          m.content[m.content.length - 1] = { type: 'reasoning', text: lastB.text + ev.delta };
        } else {
          m.content.push({ type: 'reasoning', text: ev.delta });
        }
        break;
      }
      case 'text': {
        const lastB = m.content[m.content.length - 1];
        if (lastB?.type === 'text') m.content[m.content.length - 1] = { type: 'text', text: lastB.text + ev.delta };
        else m.content.push({ type: 'text', text: ev.delta });
        break;
      }
      case 'tool_start': {
        m.content.push({ type: 'tool-call', id: ev.id, name: ev.name, summary: ev.summary, args: ev.args });
        if (ev.name === 'todo_write' && Array.isArray(ev.args?.todos)) {
          m.todos = (ev.args.todos as { content?: unknown; status?: unknown }[])
            .filter((t) => typeof t?.content === 'string')
            .map((t) => ({
              content: String(t.content),
              status: (t.status === 'in_progress' || t.status === 'completed' ? t.status : 'pending') as 'pending' | 'in_progress' | 'completed',
            }));
        }
        break;
      }
      case 'tool_progress': {
        const i = m.content.findIndex((b) => isToolBlock(b) && b.id === ev.id);
        const cur = i >= 0 ? m.content[i] : undefined;
        if (cur && isToolBlock(cur)) m.content[i] = { ...cur, progress: ev.progress };
        break;
      }
      case 'tool_done': m.content = applyToolDone(m.content, ev); break;
      case 'done':
        // 一轮结束仍未显式 ready 的部件一律收尾，卡片不能一直挂「更新中…」
        m.content = m.content.map((b) => b.type === 'widget' && b.status === 'streaming' ? { ...b, status: 'ready' } : b);
        break;
      case 'error': m.error = (m.error ? m.error + '\n' : '') + ev.message; break;
      default: break;
    }
  }
  return m;
}

/**
 * 启动合并：服务端列表是真相源。
 * - 两边都有 → 用服务端版本；
 * - 只有服务端 → 保留；
 * - 只有本地且是本次页面新建的 → 保留（等推送）；
 * - 只有本地且不是本次新建 → 服务端已删除，丢弃（旧缓存不得让已删会话复活）。
 * 返回顺序：本地新建的在前（新会话排最上），其余按服务端顺序。
 */
export function mergeSessions(server: Session[], local: Session[], createdThisMount: Set<string>): Session[] {
  const byId = new Map(server.map((s) => [s.id, s]));
  const out: Session[] = [...server];
  for (let i = local.length - 1; i >= 0; i--) {
    const s = local[i];
    if (!byId.has(s.id) && createdThisMount.has(s.id)) {
      out.unshift(s);
      byId.set(s.id, s);
    }
  }
  return out;
}

/** 权限卡插回触发它的工具块后面；找不到工具块的旧数据兜底到末尾，不能丢。 */
export type InterleavedAsk<B, A> = { kind: 'block'; block: B } | { kind: 'asks'; asks: A[] };

export function interleavePermissionAsks<B extends { id: string }, A extends { toolCallId: string }>(
  blocks: B[],
  asks: A[],
): InterleavedAsk<B, A>[] {
  const byTool = new Map<string, A[]>();
  for (const ask of asks) {
    if (!ask.toolCallId) continue;
    const cur = byTool.get(ask.toolCallId) ?? [];
    cur.push(ask);
    byTool.set(ask.toolCallId, cur);
  }
  const out: InterleavedAsk<B, A>[] = [];
  for (const block of blocks) {
    out.push({ kind: 'block', block });
    const hit = byTool.get(block.id);
    if (hit?.length) {
      out.push({ kind: 'asks', asks: hit });
      byTool.delete(block.id);
    }
  }
  const orphans = [...byTool.values()].flat();
  if (orphans.length) out.push({ kind: 'asks', asks: orphans });
  return out;
}

/**
 * 子代理完成后，最后一轮正文同时落在 steps 末尾和下方的「结论摘要」Markdown 里；
 * 过滤掉与结论摘要完全重复的末尾 text 步骤，保留中间轮次的旁白，避免展开卡片看到两份结论。
 */
export function visibleSubagentSteps(steps: SubagentStep[], summary: string, running: boolean): SubagentStep[] {
  if (running || !summary || steps.length === 0) return steps;
  const last = steps[steps.length - 1];
  if (last.kind === 'text' && last.text.trim() === summary.trim()) {
    return steps.slice(0, -1);
  }
  return steps;
}

/**
 * 子代理卡片展开态：未手动操作时运行中自动展开、完成后默认收起；
 * 一旦用户点击头部，无论是否仍在运行都尊重其显式折叠/展开选择（避免 `open || running` 导致运行中点不动）。
 */
export function resolveSubagentCardVisible(userOpen: boolean | null, running: boolean): boolean {
  return userOpen !== null ? userOpen : running;
}

/** 判断某个子代理会话是否仍在运行中（优先看父会话里对应工具块的状态，回退到父会话运行态） */
export function isSubagentSessionRunning(
  subagentId: string,
  parentSession: Session | undefined,
  parentRunning: boolean,
): boolean {
  if (!parentRunning) return false;
  if (!parentSession) return true;
  for (let i = parentSession.messages.length - 1; i >= 0; i--) {
    const m = parentSession.messages[i];
    if (m.role !== 'assistant') continue;
    for (const blk of m.content) {
      if (blk.type === 'tool-call' && blk.subagent?.id === subagentId) {
        return blk.subagent.status === 'running';
      }
    }
  }
  return true;
}

/** 会话被手动停止时，把本轮仍停留在 running 的子代理卡片同步标为 aborted，避免落库后永久卡在运行态 */
export function stopRunningSubagents(content: ContentBlock[]): ContentBlock[] {
  let changed = false;
  const next = content.map((b) => {
    if (b.type === 'tool-call' && b.subagent?.status === 'running') {
      changed = true;
      return { ...b, ok: b.ok ?? false, subagent: { ...b.subagent, status: 'aborted' as const } };
    }
    return b;
  });
  return changed ? next : content;
}

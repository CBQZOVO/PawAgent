// 会话存储：SQLite 为主（server），localStorage 做即时缓存/离线兜底。
// 类型定义在 shared，前后端共用。
import { assistantHistoryMessages, formatHandoffBlock, messageText, normalizeMessage, type ChatMessage, type Session, type ViewMessage } from '@paw/shared';

export type { ToolView, ViewMessage, Session } from '@paw/shared';

const KEY = 'paw.sessions.v1';
/** 会话模型选择单独存：Session 是 SQLite 真相源，模型只是本地输入偏好，不值得为此扩服务端 schema */
const MODEL_KEY = 'paw.session-models.v1';
/** 最近一次主动使用的模型：冷启动进入新对话时恢复，避免每次重开 Agent 都退回列表第一个 */
const LAST_MODEL_KEY = 'paw.last-model.v1';

export function loadSessions(): Session[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as Session[];
    if (!Array.isArray(arr)) return [];
    // 老缓存里 content 还是字符串（块模型之前写的），进来先归一化
    return arr.map((s) => ({ ...s, messages: (s.messages || []).map((m) => normalizeMessage(m as unknown as Record<string, unknown>)) }));
  } catch {
    return [];
  }
}

export function saveSessions(sessions: Session[]): void {
  try {
    // localStorage 只做离线兜底，SQLite 才是真相源。瘦身规则：
    // - 只留最近 100 个会话；
    // - 附件正文置空（base64 有几 MB）；
    // - 工具输出里含内嵌图片（生图 base64）的也置空，避免缓存写入卡主线程。
    const lite = sessions.slice(0, 100).map((s) => ({
      ...s,
      messages: s.messages.map((m: ViewMessage) => ({
        ...m,
        attachments: m.attachments?.map((a) => ({
          ...a,
          // 已瘦身为轻量服务端 URL（~60B）的附件保留，便于离线/缓存首屏悬停预览；大体积 base64/正文置空
          content: a.content.startsWith('/api/attachments/') ? a.content : '',
        })),
        // 生图结果含几 MB base64：缓存里只留卡片不留正文（SQLite 才是真相源）
        content: m.content.map((b) =>
          b.type === 'tool-call' && b.output?.includes('data:image/') ? { ...b, output: undefined } : b),
      })),
    }));
    localStorage.setItem(KEY, JSON.stringify(lite));
  } catch {
    /* 超配额就算了，SQLite 才是真相源 */
  }
}

export interface ModelChoice { model: string; modelChannel?: string }
type StoredModel = string | ModelChoice;

export function modelChoice(value: StoredModel): ModelChoice {
  if (typeof value === 'string') return { model: value };
  const { model, modelChannel } = value;
  return modelChannel ? { model, modelChannel } : { model };
}

function isChoice(value: unknown): value is ModelChoice {
  const v = value as Partial<ModelChoice> | null;
  return typeof v?.model === 'string' && !!v.model && (v.modelChannel === undefined || typeof v.modelChannel === 'string');
}

export function loadSessionModels(): Record<string, StoredModel> {
  try {
    const raw = localStorage.getItem(MODEL_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, StoredModel> = {};
    for (const [id, model] of Object.entries(parsed)) {
      if ((typeof model === 'string' && model) || isChoice(model)) out[id] = model;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveSessionModels(models: Record<string, StoredModel>): void {
  try {
    localStorage.setItem(MODEL_KEY, JSON.stringify(models));
  } catch {
    /* 隐私模式/超配额就算了：下次只能用默认模型，不影响聊天 */
  }
}

export function loadLastModel(): StoredModel {
  try {
    const raw = localStorage.getItem(LAST_MODEL_KEY) || '';
    if (!raw.startsWith('{')) return raw;
    const parsed: unknown = JSON.parse(raw);
    return isChoice(parsed) ? parsed : raw;
  } catch {
    return '';
  }
}

export function saveLastModel(model: StoredModel): void {
  if (!model) return;
  try {
    localStorage.setItem(LAST_MODEL_KEY, typeof model === 'string' ? model : JSON.stringify(model));
  } catch {
    /* 隐私模式/超配额就算了 */
  }
}

/** 从历史消息里倒序提取最近一次实际用过的模型（老会话/清缓存后也能还原） */
export function lastMessageModel(messages?: readonly ViewMessage[]): StoredModel | undefined {
  if (!messages?.length) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isChoice(msg) && msg.modelChannel) return modelChoice(msg);
    const m = msg?.model;
    if (typeof m === 'string' && m) return m;
  }
  return undefined;
}

/**
 * 编辑/重新发送时优先使用当前已选模型（用户在停止并编辑重发前切换模型或渠道应立即生效）；
 * 仅当当前尚未选定模型时，才回退到原消息记录的模型。
 */
export function resolveRewindModel(
  current: ModelChoice,
  msg?: { model?: string; modelChannel?: string },
): ModelChoice {
  if (current.model) return modelChoice(current);
  if (msg?.model) return modelChoice({ model: msg.model, modelChannel: msg.modelChannel });
  return modelChoice(current);
}

/** 按优先级挑第一个仍在可用列表里的模型；列表未就绪或全不可用时返回 fallback */
export function resolvePreferredModel(
  candidates: readonly (StoredModel | null | undefined)[],
  available: readonly (string | { id: string; group: string })[],
  fallback: StoredModel,
): StoredModel {
  if (!available.length) return fallback;
  for (const c of candidates) {
    if (!c) continue;
    const { model, modelChannel } = modelChoice(c);
    if (available.some((m) => typeof m === 'string' ? m === model
      : m.id === model && (!modelChannel || m.group === modelChannel))) return c;
  }
  return fallback;
}

/** 网关模型列表会变：只恢复仍然可用的模型，否则沿用当前选择或兜底默认 */
export function resolveSessionModel(saved: StoredModel | undefined, available: string[], fallback: string): string {
  return modelChoice(resolvePreferredModel([saved], available, fallback)).model;
}

/** 最近几轮带工具调用的助手消息保留精简后的真实 tool_calls + tool 结果对 */
const RECENT_TOOL_HISTORY_TURNS = 4;

/** ViewMessage[] → 网关 ChatMessage[]（最近几轮保留精简真实 tool_calls，更早轮次只保留最终回复） */
export function toChatMessages(messages: ViewMessage[]): ChatMessage[] {
  const valid = messages.filter((m) => m.content.length || m.attachments?.length || m.handoff?.summary);
  // 找出最后 RECENT_TOOL_HISTORY_TURNS 条包含工具调用的 assistant 索引
  const recentToolIndices = new Set<number>();
  for (let i = valid.length - 1; i >= 0 && recentToolIndices.size < RECENT_TOOL_HISTORY_TURNS; i--) {
    const m = valid[i];
    if (m.role === 'assistant' && m.content.some((b) => b.type === 'tool-call')) {
      recentToolIndices.add(i);
    }
  }

  const out: ChatMessage[] = [];
  for (let i = 0; i < valid.length; i++) {
    const m = valid[i];
    if (m.role === 'user') {
      // 附件引用拼回：只给**正文里没有占位符**的旧消息用。
      // 新消息的正文（编辑器序列化）已经原位带 `@"文件名"` 占位符，
      // 再拼一遍就是「文件发两遍」——server 的 replace 会把两遍都命中（2026-11-22 实锤）
      const rawText = messageText(m);
      const atts = m.attachments ?? [];
      const isLastUser = i === valid.length - 1;
      // 历史用户消息里的文件夹附件（inode/directory）及未落盘大文件不会进入服务端 ~/.paw/attachments 目录，
      // 服务端 rewriteHistoryRefs 无法从落盘目录反查其路径；因此在历史消息上直接将 @"名" 原位替换为真实 localPath，
      // 避免后续轮次里模型只看到裸露的 @"leqi" 而丢失目录路径（最后一条 user 消息仍留给服务端做完整附件块注入）。
      let text = rawText;
      if (!isLastUser && atts.some((a) => a.localPath)) {
        const byName = new Map<string, typeof atts>();
        for (const a of atts) {
          if (!a.localPath) continue;
          const list = byName.get(a.name) || [];
          list.push(a);
          byName.set(a.name, list);
        }
        text = rawText.replace(/@"([^"]+)"/g, (raw, name: string) => {
          const hit = byName.get(name)?.shift();
          if (!hit?.localPath) return raw;
          return hit.mime === 'inode/directory'
            ? `@"${hit.localPath}"（文件夹）`
            : `@"${hit.localPath}"`;
        });
      }
      const hasPlaceholders = atts.some((a) => rawText.includes(`@"${a.name}"`));
      const refs = atts.length && !hasPlaceholders
        ? '\n' + atts.map((a) => {
            if (!isLastUser && a.localPath) {
              return a.mime === 'inode/directory'
                ? `@"${a.localPath}"（文件夹）`
                : `@"${a.localPath}"`;
            }
            return a.kind === 'image' ? `@image:${a.name}` : `@"${a.name}"`;
          }).join(' ')
        : '';
      const skillRefs = m.skillIds?.length ? '\n' + m.skillIds.map((id) => `@skill:${id}`).join(' ') : '';
      // 仅对非最后一条历史消息补充轻量会话 ID 锚点，避免后续追问时模型忘记该调用哪个 session_id
      const sessionRefNote = !isLastUser && m.referencedSessions?.length
        ? '\n[引用会话：' + m.referencedSessions.map((r) => `「${r.title}」(session_id=${r.sessionId})`).join('、') + ']'
        : '';
      const handoffPrefix = m.handoff?.summary ? formatHandoffBlock(m.handoff) + '\n\n' : '';
      out.push({ role: 'user', content: handoffPrefix + text + refs + skillRefs + sessionRefNote });
      continue;
    }
    // 跨轮次不回传旧 reasoning_content（遵循 DeepSeek/GLM 多轮规范，避免思维链在长会话累积 20w+ token）；
    // 最近几轮保留真实精简 tool_calls + tool 对，更早轮次只保留最终回复，不再把 `[本轮工具记录：...]` 拼进 assistant 正文。
    out.push(...assistantHistoryMessages(m, {
      includeToolCalls: recentToolIndices.has(i),
      turnIndex: i,
    }));
  }
  return out;
}

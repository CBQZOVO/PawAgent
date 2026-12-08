import type { Session } from '@paw/shared';
import type { SessionFinishStatus } from '../components/Sidebar';

/** 异步收件箱条目类型：按需要人介入的紧急度从高到低排列 */
export type InboxItemKind = 'approval' | 'ask' | 'error' | 'task' | 'done';

export interface InboxItem {
  session: Session;
  kind: InboxItemKind;
  /** 是否需要优先介入（用于侧栏红/琥珀角标高亮） */
  urgent: boolean;
  /** 权限审批必须点允许/拒绝，不允许直接“标为已读”消掉 */
  canMarkRead: boolean;
}

export interface InboxInput {
  runningIds: Set<string>;
  waitingPermIds?: Set<string>;
  unreadFinished?: Map<string, SessionFinishStatus>;
  /** 当前正停留在对话页观看的会话：除了挂着审批卡，其余无需再进收件箱打扰 */
  viewingSessionId?: string;
}

const KIND_PRIORITY: Record<InboxItemKind, number> = {
  approval: 0,
  ask: 1,
  error: 2,
  task: 3,
  done: 4,
};

function hasPendingAsk(s: Session): boolean {
  const last = s.messages[s.messages.length - 1];
  if (!last || last.role !== 'assistant' || !last.content?.length) return false;
  return last.content.some((b) => b.type === 'ask' && !b.answer);
}

function hasTrailingError(s: Session): boolean {
  const last = s.messages[s.messages.length - 1];
  return Boolean(last?.error);
}

/**
 * 判断会话是否具有持久化未读水位：
 * - lastReadAt === undefined 的存量老会话默认视为已读，避免升级后旧历史涌入收件箱
 * - lastReadAt === 0（如后台定时任务新建）或 updatedAt > lastReadAt 视为未读
 */
export function hasPersistedUnread(session: Session): boolean {
  return typeof session.lastReadAt === 'number' && session.updatedAt > session.lastReadAt;
}

/**
 * 构建异步收件箱待办流：
 * 统一收口 4 类异步中断事件（权限审批 / ask_user / 报错 / 后台会话与定时任务产出），
 * 排除子代理会话与已归档会话，按「紧急度 > 最近更新时间」排序。
 */
export function buildInboxItems(
  sessions: Session[],
  input: InboxInput,
): InboxItem[] {
  const items: InboxItem[] = [];

  for (const s of sessions) {
    if (s.source === 'subagent' || s.archived) continue;

    // 1. 挂着未决权限审批卡：最高优，哪怕正在运行也必须提醒人拍板
    if (input.waitingPermIds?.has(s.id)) {
      items.push({ session: s, kind: 'approval', urgent: true, canMarkRead: false });
      continue;
    }

    // 正在正常流式执行中的会话暂不进收件箱
    if (input.runningIds.has(s.id)) continue;

    // 2. 挂着未答复的 ask_user 问题卡
    if (hasPendingAsk(s)) {
      items.push({ session: s, kind: 'ask', urgent: true, canMarkRead: false });
      continue;
    }

    // 正在前台看的会话不需要再推异步完成提醒
    if (input.viewingSessionId && s.id === input.viewingSessionId) continue;

    // 3. 内存态刚结束的后台未读，或跨重启持久化的未读水位（updatedAt > lastReadAt）
    const memStatus = input.unreadFinished?.get(s.id);
    const persistedUnread = hasPersistedUnread(s);
    if (!memStatus && !persistedUnread) continue;

    const status = memStatus ?? s.lastFinishStatus ?? (hasTrailingError(s) ? 'error' : 'done');
    let kind: InboxItemKind;
    if (status === 'ask') kind = 'ask';
    else if (status === 'error') kind = 'error';
    else if (s.source === 'task') kind = 'task';
    else kind = 'done';

    items.push({
      session: s,
      kind,
      urgent: kind === 'ask' || kind === 'error',
      canMarkRead: true,
    });
  }

  items.sort((a, b) => {
    const pDiff = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
    if (pDiff !== 0) return pDiff;
    return b.session.updatedAt - a.session.updatedAt;
  });

  return items;
}

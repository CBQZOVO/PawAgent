import type { Session } from '@paw/shared';
import type { SessionFinishStatus } from '../components/Sidebar';

/** 任务面板里每个会话的统一运行态：等待输入优先于运行中（挂着审批卡时实际卡在等人） */
export type SessionTaskStatus = 'waiting' | 'running' | 'error' | 'done';

export interface TaskStatusInput {
  runningIds: Set<string>;
  waitingPermIds?: Set<string>;
  unreadFinished?: Map<string, SessionFinishStatus>;
}

export interface TaskCounts {
  total: number;
  waiting: number;
  running: number;
  error: number;
  done: number;
}

export interface TaskWorkspaceGroup {
  /** 分组唯一 key（主仓库路径，或 wt-repo:<name>，或 __recent__） */
  key: string;
  /** 展示名称（仓库名或「其他会话」） */
  label: string;
  /** 关联的主工作区路径（可用于新建会话 / 新建并行会话；虚拟分组或无工作区为 null） */
  workspaceRoot: string | null;
  sessions: Array<{ session: Session; status: SessionTaskStatus }>;
  counts: TaskCounts;
}

const STATUS_PRIORITY: Record<SessionTaskStatus, number> = {
  waiting: 0,
  running: 1,
  error: 2,
  done: 3,
};

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).slice(-1)[0] || p;
}

/** 判断会话最后一条助手消息是否挂着未提交的 ask_user 问题卡 */
function hasPendingAskCard(s: Session): boolean {
  const last = s.messages[s.messages.length - 1];
  if (!last || last.role !== 'assistant' || !last.content?.length) return false;
  return last.content.some((b) => b.type === 'ask' && !b.answer);
}

/** 判断会话最后一条消息是否以错误收尾 */
function hasTrailingError(s: Session): boolean {
  const last = s.messages[s.messages.length - 1];
  return Boolean(last?.error);
}

/**
 * 推导单个会话在任务面板里的状态（纯前端派生，不引入新接口）：
 * 1. waiting：挂着未决权限审批卡，或未读状态为 ask，或最后一条消息挂着未答复的 ask 卡片
 * 2. running：正在流式执行中
 * 3. error：未读状态为 error，或最后一条消息报错
 * 4. done：其余已完成/空闲会话
 */
export function resolveSessionTaskStatus(
  session: Session,
  input: TaskStatusInput,
): SessionTaskStatus {
  const unread = input.unreadFinished?.get(session.id);
  if (input.waitingPermIds?.has(session.id)) return 'waiting';
  if (input.runningIds.has(session.id)) return 'running';
  if (unread === 'ask' || hasPendingAskCard(session)) return 'waiting';
  if (unread === 'error' || hasTrailingError(session)) return 'error';
  return 'done';
}

/**
 * 从 worktree 检出目录反推源仓库名。
 * 服务端 createWorktree 的命名约定为 `<repoBasename>-paw-<sessionId>`。
 */
export function inferWorktreeRepoName(workspace: string, sessionId: string): string | null {
  const name = baseName(workspace);
  const suffix = `-paw-${sessionId}`;
  if (name.endsWith(suffix) && name.length > suffix.length) {
    return name.slice(0, -suffix.length);
  }
  return null;
}

/**
 * 将会话归并到所属工作区（仓库）分组：
 * - 普通带 workspace 的会话：直接归到该 workspace
 * - worktree 并行会话：按源仓库名归并到已登记的主工作区（同一仓库下的多个并行 agent 聚合在一起）
 * - 无 workspace：归入「其他会话」
 */
export function resolveTaskWorkspace(
  session: Session,
  knownWorkspaces: string[],
): { key: string; label: string; workspaceRoot: string | null } {
  if (!session.workspace) {
    return { key: '__recent__', label: '其他会话', workspaceRoot: null };
  }
  if (session.worktreeBranch) {
    // 优先使用显式持久化的主仓库路径，兼容旧会话再回退目录名反推
    if (session.worktreeSource) {
      return {
        key: session.worktreeSource,
        label: baseName(session.worktreeSource),
        workspaceRoot: session.worktreeSource,
      };
    }
    const repoName = inferWorktreeRepoName(session.workspace, session.id);
    if (repoName) {
      const matched = knownWorkspaces.find((w) => baseName(w) === repoName);
      if (matched) {
        return { key: matched, label: baseName(matched), workspaceRoot: matched };
      }
      return { key: `wt-repo:${repoName}`, label: repoName, workspaceRoot: null };
    }
  }
  return {
    key: session.workspace,
    label: baseName(session.workspace),
    workspaceRoot: session.workspace,
  };
}

export function emptyTaskCounts(): TaskCounts {
  return { total: 0, waiting: 0, running: 0, error: 0, done: 0 };
}

function addCount(counts: TaskCounts, status: SessionTaskStatus): void {
  counts.total += 1;
  counts[status] += 1;
}

/** 汇总所有会话的各状态数量（自动排除已归档会话） */
export function summarizeTaskCounts(
  sessions: Session[],
  input: TaskStatusInput,
): TaskCounts {
  const counts = emptyTaskCounts();
  for (const s of sessions) {
    if (s.archived) continue;
    addCount(counts, resolveSessionTaskStatus(s, input));
  }
  return counts;
}

/**
 * 从活跃会话中拆出「置顶」分组条目（已按状态优先级 + 最近更新时间排序），
 * 置顶会话只展示在顶部的「置顶」分组里，不再重复出现在原工作区分组。
 */
export function partitionPinnedTasks(
  sessions: Session[],
  input: TaskStatusInput,
  filter: SessionTaskStatus | 'all' = 'all',
): { pinned: Array<{ session: Session; status: SessionTaskStatus }>; unpinned: Session[] } {
  const pinned: Array<{ session: Session; status: SessionTaskStatus }> = [];
  const unpinned: Session[] = [];
  for (const session of sessions) {
    if (session.archived) continue;
    if (session.pinned) {
      const status = resolveSessionTaskStatus(session, input);
      if (filter === 'all' || status === filter) {
        pinned.push({ session, status });
      }
    } else {
      unpinned.push(session);
    }
  }
  pinned.sort((a, b) => {
    const pDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (pDiff !== 0) return pDiff;
    return b.session.updatedAt - a.session.updatedAt;
  });
  return { pinned, unpinned };
}

/**
 * 按工作区聚合任务，组内按「等待输入 > 运行中 > 出错 > 已完成」+ 最近更新时间排序，
 * 分组间把有活跃任务（waiting/running）的工作区排在最前。已归档会话不计入主任务看板。
 */
export function groupTasksByWorkspace(
  sessions: Session[],
  knownWorkspaces: string[],
  input: TaskStatusInput,
  filter: SessionTaskStatus | 'all' = 'all',
): TaskWorkspaceGroup[] {
  const map = new Map<string, TaskWorkspaceGroup>();

  for (const session of sessions) {
    if (session.archived) continue;
    const status = resolveSessionTaskStatus(session, input);
    if (filter !== 'all' && status !== filter) continue;

    const target = resolveTaskWorkspace(session, knownWorkspaces);
    let group = map.get(target.key);
    if (!group) {
      group = {
        key: target.key,
        label: target.label,
        workspaceRoot: target.workspaceRoot,
        sessions: [],
        counts: emptyTaskCounts(),
      };
      map.set(target.key, group);
    }
    group.sessions.push({ session, status });
    addCount(group.counts, status);
  }

  // 「全部」视图下保留已登记但暂无会话的工作区，方便新建会话、切换或移除工作区
  if (filter === 'all') {
    for (const ws of knownWorkspaces) {
      if (!ws || map.has(ws)) continue;
      map.set(ws, {
        key: ws,
        label: baseName(ws),
        workspaceRoot: ws,
        sessions: [],
        counts: emptyTaskCounts(),
      });
    }
  }

  const groups = [...map.values()];
  for (const g of groups) {
    g.sessions.sort((a, b) => {
      const pDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
      if (pDiff !== 0) return pDiff;
      return b.session.updatedAt - a.session.updatedAt;
    });
  }

  groups.sort((a, b) => {
    // 「其他会话」无活跃任务时沉底
    const aActive = a.counts.waiting * 100 + a.counts.running * 10 + a.counts.error;
    const bActive = b.counts.waiting * 100 + b.counts.running * 10 + b.counts.error;
    if (aActive !== bActive) return bActive - aActive;
    if (a.key === '__recent__' && b.key !== '__recent__') return 1;
    if (b.key === '__recent__' && a.key !== '__recent__') return -1;
    const aLatest = a.sessions[0]?.session.updatedAt ?? 0;
    const bLatest = b.sessions[0]?.session.updatedAt ?? 0;
    return bLatest - aLatest;
  });

  return groups;
}

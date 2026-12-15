// ADE 异步并行会话派生引擎：
// 允许统筹父会话（或用户手动）把独立任务派生为独立 git worktree + 语义分支的一等公民会话，
// 在后台异步执行，跑完/出错自动写 lastReadAt=0 进异步收件箱，不阻塞父回合。
import type { AgentEvent, Session, SessionSummary, ViewMessage } from '@paw/shared';
import { getSession, listSessionSummaries, upsertSession } from './db.js';
import { runAgent } from './agent/loop.js';
import { appendText, appendTool, setToolResult } from './agent/blocks.js';
import { composeChatMessages } from './chat-input.js';
import { modelCanSeeImages } from './vision.js';
import { notifyDone } from './notify.js';
import { createWorktree, isWorktreePath } from './worktree.js';

const uid = () => Math.random().toString(36).slice(2, 10);

/** 单父会话同时运行中的最大派生并发数（防模型失控刷爆会话与磁盘） */
export const MAX_CONCURRENT_SPAWNS = 4;
/** 派生任务无进展空闲超时（10 分钟没有任何事件才判定卡死；有持续输出/工具推进时不断续期） */
export const SPAWN_IDLE_TIMEOUT_MS = 10 * 60_000;
/** 派生任务总时长默认不设硬上限（0 = 不限），只靠空闲超时防真正卡死；长程无人值守任务可自然跑完 */
export const SPAWN_MAX_DURATION_MS = 0;

export interface SpawnSessionRequest {
  /** 统筹父会话 ID（手动从空白处派生时可为空） */
  parentSessionId?: string;
  parentTitle?: string;
  /** 源工作区/主仓库路径 */
  workspace: string;
  /** 新会话标题 */
  title: string;
  /** 完整自包含的任务说明 */
  prompt: string;
  /** 可选英文语义分支后缀，如 auth-oauth -> paw/auth-oauth-<shortId> */
  branchSlug?: string;
  /** 是否创建独立 git worktree 隔离分支（默认 true） */
  useWorktree?: boolean;
  /** 声明负责的文件/目录范围，用于事前防冲突提示 */
  ownedPaths?: string[];
  /** 网关配置与模型 */
  gateway: { baseUrl: string; apiKey: string; model: string };
  /** 仅用于单测注入的假执行器，避免测试时真实调用大模型 */
  _runner?: (session: Session, finalPrompt: string, signal: AbortSignal) => Promise<{ ok: boolean; output: string; error?: string }>;
  /** 仅用于单测注入事件流，验证运行期间增量落库路径 */
  _events?: (signal: AbortSignal) => AsyncIterable<AgentEvent>;
  /** 仅用于单测覆盖超时阈值 */
  _timeouts?: { idleMs?: number; maxMs?: number };
}

export interface SpawnedSessionInfo {
  sessionId: string;
  title: string;
  workspace: string;
  worktreeBranch?: string;
  worktreeSource?: string;
  worktreeBaseBranch?: string;
  status: 'running';
}

export interface SpawnedSessionStatus {
  sessionId: string;
  title: string;
  status: 'running' | 'done' | 'error' | 'ask';
  workspace?: string;
  worktreeBranch?: string;
  worktreeBaseBranch?: string;
  updatedAt: number;
  archived?: boolean;
  error?: string;
  toolSteps?: number;
  lastTool?: string;
  resultPreview?: string;
}

export interface SpawnedSessionDetail extends SpawnedSessionStatus {
  finalReply: string;
  recentSteps: Array<{
    name: string;
    summary?: string;
    ok?: boolean;
    outputPreview?: string;
  }>;
}

interface RunningSpawnEntry {
  parentSessionId: string;
  controller: AbortController;
  manualStop?: boolean;
  deleted?: boolean;
}

const runningSpawns = new Map<string, RunningSpawnEntry>();

export function getRunningSpawnIds(): string[] {
  return [...runningSpawns.keys()];
}

export function isSpawnedSessionRunning(sessionId: string): boolean {
  return runningSpawns.has(sessionId);
}

/** 立即中止指定后台派生会话并释放并发槽位（避免关闭或删除后后台继续烧 token） */
export function stopSpawnedSession(sessionId: string, opts?: { deleted?: boolean }): boolean {
  const entry = runningSpawns.get(sessionId);
  if (!entry) return false;
  entry.manualStop = true;
  if (opts?.deleted) entry.deleted = true;
  runningSpawns.delete(sessionId);
  entry.controller.abort();
  return true;
}

/** 中止全部后台派生会话（清空会话列表等场景） */
export function stopAllSpawnedSessions(opts?: { deleted?: boolean }): number {
  const ids = [...runningSpawns.keys()];
  let count = 0;
  for (const id of ids) {
    if (stopSpawnedSession(id, opts)) count++;
  }
  return count;
}

/** 构造注入给派生子会话的首条提示词：附带隔离边界、文件所有权与收尾约定 */
export function buildSpawnedPrompt(
  prompt: string,
  opts: { ownedPaths?: string[]; branch?: string; baseBranch?: string; parentTitle?: string },
): string {
  const header: string[] = [];
  if (opts.parentTitle) {
    header.push(`【并行开发任务】由统筹会话「${opts.parentTitle}」派生。`);
  }
  if (opts.branch) {
    header.push(
      `【Git 隔离环境】你当前运行在独立 git worktree 分支 \`${opts.branch}\`（基于 \`${opts.baseBranch || 'HEAD'}\`）。`
      + '请只在本工作区内修改与测试；完成后请将改动 commit 到当前分支，不要直接合并或 push 主分支；避免占用固定开发端口。',
    );
  }
  if (opts.ownedPaths && opts.ownedPaths.length > 0) {
    header.push(`【文件所有权边界】本任务负责修改：${opts.ownedPaths.map((p) => `\`${p}\``).join('、')}。尽量不要改动职责外的共享文件，以免与其他并行分支冲突。`);
  }
  if (header.length === 0) return prompt.trim();
  return `${header.join('\n')}\n\n---\n\n${prompt.trim()}`;
}

/** 统计同一父会话下当前仍在后台运行的派生会话数 */
export function countRunningSpawnsForParent(parentSessionId: string): number {
  let n = 0;
  for (const entry of runningSpawns.values()) {
    if (entry.parentSessionId === parentSessionId) n++;
  }
  return n;
}

/**
 * 异步派生一个新的并行会话（默认带独立 git worktree + 语义分支）：
 * 1. 防递归守卫：派生出来的子会话不可继续派生（最多 1 层扇出）；
 * 2. 并发上限守卫：同一父会话最多同时运行 MAX_CONCURRENT_SPAWNS 个子会话；
 * 3. 立即落库（侧栏任务面板立刻可见），后台异步跑完后写 lastReadAt=0 进异步收件箱。
 */
export async function spawnParallelSession(req: SpawnSessionRequest): Promise<SpawnedSessionInfo> {
  const title = req.title.trim() || '并行任务';
  const rawPrompt = req.prompt.trim();
  if (!rawPrompt) throw new Error('缺少任务说明（prompt）');
  if (!req.workspace.trim()) throw new Error('缺少工作区路径（workspace）');

  const parentId = req.parentSessionId?.trim() || '';
  let parentTitle = req.parentTitle?.trim();
  let sourceWorkspace = req.workspace.trim();

  if (parentId) {
    const parent = getSession(parentId);
    if (parent?.spawnedFrom || parent?.parentId || parent?.source === 'subagent') {
      throw new Error('派生子会话禁止继续递归派生新会话（最多允许 1 层并行扇出）');
    }
    if (!parentTitle && parent?.title) parentTitle = parent.title;
    // 如果父会话本身在 worktree 里，派生目标源仓库优先取它的主仓库
    if (parent?.worktreeSource) sourceWorkspace = parent.worktreeSource;
    if (countRunningSpawnsForParent(parentId) >= MAX_CONCURRENT_SPAWNS) {
      throw new Error(`当前会话已有 ${MAX_CONCURRENT_SPAWNS} 个并行任务正在运行，请等待部分完成后再派生`);
    }
  }

  const sid = uid();
  let sessionWorkspace = sourceWorkspace;
  let worktreeBranch: string | undefined;
  let worktreeSource: string | undefined;
  let worktreeBaseBranch: string | undefined;
  let worktreeBaseCommit: string | undefined;

  if (req.useWorktree !== false && !isWorktreePath(sourceWorkspace)) {
    const wt = await createWorktree(sourceWorkspace, sid, { branchSlug: req.branchSlug || title });
    sessionWorkspace = wt.path;
    worktreeBranch = wt.branch;
    worktreeSource = wt.source;
    worktreeBaseBranch = wt.baseBranch;
    worktreeBaseCommit = wt.baseCommit;
  }

  const finalPrompt = buildSpawnedPrompt(rawPrompt, {
    ownedPaths: req.ownedPaths,
    branch: worktreeBranch,
    baseBranch: worktreeBaseBranch,
    parentTitle,
  });

  const now = Date.now();
  const assistant: ViewMessage = { id: uid(), role: 'assistant', content: [], ts: now, model: req.gateway.model };
  const userMsg: ViewMessage = { id: uid(), role: 'user', content: [{ type: 'text', text: finalPrompt }], ts: now };
  const session: Session = {
    id: sid,
    title,
    messages: [userMsg, assistant],
    updatedAt: now,
    workspace: sessionWorkspace,
    worktreeBranch,
    worktreeSource,
    worktreeBaseBranch,
    worktreeBaseCommit,
    spawnedFrom: parentId ? { sessionId: parentId, title: parentTitle || '父会话' } : undefined,
    lastReadAt: 0,
  };
  upsertSession(session);

  const controller = new AbortController();
  const idleMs = req._timeouts?.idleMs ?? SPAWN_IDLE_TIMEOUT_MS;
  const maxMs = req._timeouts?.maxMs ?? SPAWN_MAX_DURATION_MS;
  let abortReason: 'idle' | 'max' | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      abortReason = 'idle';
      controller.abort();
    }, idleMs);
  };
  resetIdleTimer();
  const maxTimer = maxMs > 0
    ? setTimeout(() => {
      abortReason = 'max';
      controller.abort();
    }, maxMs)
    : null;
  const formatAbortMessage = () => {
    if (abortReason === 'idle') {
      const mins = Math.max(1, Math.round(idleMs / 60_000));
      return `并行任务超过 ${mins} 分钟无新进展，已自动中止`;
    }
    const mins = Math.max(1, Math.round(maxMs / 60_000));
    return `并行任务已达最大时长上限（${mins} 分钟），已自动中止`;
  };
  const spawnEntry: RunningSpawnEntry = { parentSessionId: parentId || '__manual__', controller };
  runningSpawns.set(sid, spawnEntry);

  // 后台异步执行：不阻塞调用方，运行期间按节点增量落库（让用户点进子会话和父会话查进度都能实时看到进展），
  // 跑完后写入终态与 lastReadAt=0 推入异步收件箱。
  void (async () => {
    let ok = true;
    let output = '';
    let reasoning = '';
    let errText = '';
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flushProgressNow = () => {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (spawnEntry.deleted || spawnEntry.manualStop) return;
      assistant.reasoning = reasoning || undefined;
      const latest = getSession(sid);
      upsertSession({
        ...session,
        ...(latest ? { title: latest.title, archived: latest.archived, lastReadAt: latest.lastReadAt } : {}),
        messages: [userMsg, assistant],
        updatedAt: Date.now(),
      });
    };
    const scheduleProgressFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(flushProgressNow, 800);
    };
    try {
      if (req._runner) {
        const res = await req._runner(session, finalPrompt, controller.signal);
        ok = res.ok;
        output = res.output;
        if (output) appendText(assistant, output);
        if (res.error) errText = res.error;
      } else {
        const stream = req._events
          ? req._events(controller.signal)
          : runAgent(
            req.gateway,
            composeChatMessages({
              messages: [{ role: 'user', content: finalPrompt }],
              skillBlocks: [],
              attachments: [],
              canSeeImages: await modelCanSeeImages(req.gateway.model, req.gateway),
            }).messages,
            {
              workspace: sessionWorkspace,
              signal: controller.signal,
              sessionId: sid,
              unattended: true,
            },
          );
        for await (const ev of stream) {
          resetIdleTimer();
          if (ev.type === 'text') {
            output += ev.delta;
            appendText(assistant, ev.delta);
            scheduleProgressFlush();
          } else if (ev.type === 'reasoning') {
            reasoning += ev.delta;
            scheduleProgressFlush();
          } else if (ev.type === 'tool_start') {
            appendTool(assistant, { type: 'tool-call', id: ev.id, name: ev.name, summary: ev.summary, args: ev.args });
            flushProgressNow();
          } else if (ev.type === 'tool_done') {
            setToolResult(assistant, ev.id, ev.ok, ev.output);
            flushProgressNow();
          } else if (ev.type === 'error') {
            ok = false;
            errText = errText ? `${errText}\n${ev.message}` : ev.message;
            flushProgressNow();
          }
        }
      }
      if (controller.signal.aborted && abortReason) {
        ok = false;
        const msg = formatAbortMessage();
        if (!errText.includes(msg)) errText = (errText ? `${errText}\n` : '') + msg;
      }
    } catch (e) {
      ok = false;
      // fetch/streamChat 在 controller.abort() 后会抛原始 AbortError("This operation was aborted")，
      // 优先翻译为可读的超时原因，避免用户只看到裸英文中止提示。
      if (controller.signal.aborted && abortReason) {
        errText = formatAbortMessage();
      } else {
        errText = (e as Error).message || '并行任务执行异常';
      }
    } finally {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (idleTimer) clearTimeout(idleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      runningSpawns.delete(sid);
    }

    // 会话在运行中被删除：绝不回写复活，也不弹系统通知
    if (spawnEntry.deleted) return;

    if (spawnEntry.manualStop) {
      assistant.reasoning = reasoning || undefined;
      assistant.stopped = true;
      assistant.error = undefined;
      const latest = getSession(sid);
      if (!latest) return;
      upsertSession({
        ...session,
        title: latest.title,
        archived: latest.archived,
        lastReadAt: latest.lastReadAt,
        messages: [userMsg, assistant],
        updatedAt: Date.now(),
        lastFinishStatus: 'done',
      });
      return;
    }

    if (ok && !output.trim() && assistant.content.length === 0) {
      ok = false;
      errText = '模型没有返回内容';
    }
    assistant.reasoning = reasoning || undefined;
    assistant.error = errText || undefined;
    const latest = getSession(sid);
    upsertSession({
      ...session,
      ...(latest ? { title: latest.title, archived: latest.archived } : {}),
      messages: [userMsg, assistant],
      updatedAt: Date.now(),
      // 显式标为未读并记录收尾态，确保进入异步收件箱
      lastReadAt: 0,
      lastFinishStatus: ok ? 'done' : 'error',
    });
    notifyDone(ok ? `并行任务「${title}」已完成` : `并行任务「${title}」执行失败`, 'Paw', sid);
  })();

  return {
    sessionId: sid,
    title,
    workspace: sessionWorkspace,
    worktreeBranch,
    worktreeSource,
    worktreeBaseBranch,
    status: 'running',
  };
}

function extractAssistantDigest(session: Session | null): {
  error?: string;
  toolSteps: number;
  lastTool?: string;
  fullText: string;
  recentSteps: SpawnedSessionDetail['recentSteps'];
} {
  if (!session?.messages?.length) {
    return { toolSteps: 0, fullText: '', recentSteps: [] };
  }
  const assistants = session.messages.filter((m) => m.role === 'assistant');
  const last = assistants[assistants.length - 1];
  if (!last) return { toolSteps: 0, fullText: '', recentSteps: [] };

  const textParts: string[] = [];
  const tools: Array<{ name: string; summary?: string; ok?: boolean; output?: string }> = [];
  for (const b of last.content || []) {
    if (b.type === 'text' && b.text) textParts.push(b.text);
    else if (b.type === 'tool-call') {
      tools.push({ name: b.name, summary: b.summary, ok: b.ok, output: b.output });
    }
  }
  const lastT = tools[tools.length - 1];
  return {
    error: last.error || undefined,
    toolSteps: tools.length,
    lastTool: lastT ? `${lastT.name}${lastT.summary ? `（${lastT.summary}）` : ''}` : undefined,
    fullText: textParts.join('\n').trim(),
    recentSteps: tools.slice(-20).map((t) => ({
      name: t.name,
      ...(t.summary ? { summary: t.summary } : {}),
      ...(t.ok !== undefined ? { ok: t.ok } : {}),
      ...(t.output ? { outputPreview: t.output.slice(0, 400) } : {}),
    })),
  };
}

/** 查询某个统筹父会话派生出的所有子会话当前状态（附带工作区、错误原因、执行步数与末段结论摘要） */
export function listSpawnedSessions(parentSessionId: string): SpawnedSessionStatus[] {
  const summaries: SessionSummary[] = listSessionSummaries();
  return summaries
    .filter((s) => s.spawnedFrom?.sessionId === parentSessionId)
    .map((s) => {
      const full = getSession(s.id);
      const digest = extractAssistantDigest(full);
      const resultPreview = digest.fullText
        ? (digest.fullText.length > 600 ? `…${digest.fullText.slice(-600)}` : digest.fullText)
        : undefined;
      return {
        sessionId: s.id,
        title: s.title,
        status: runningSpawns.has(s.id)
          ? 'running'
          : (s.lastFinishStatus === 'error' ? 'error' : s.lastFinishStatus === 'ask' ? 'ask' : 'done'),
        workspace: full?.workspace ?? s.workspace,
        worktreeBranch: s.worktreeBranch,
        worktreeBaseBranch: s.worktreeBaseBranch,
        updatedAt: s.updatedAt,
        archived: s.archived,
        ...(digest.error ? { error: digest.error } : {}),
        ...(digest.toolSteps > 0 ? { toolSteps: digest.toolSteps } : {}),
        ...(digest.lastTool ? { lastTool: digest.lastTool } : {}),
        ...(resultPreview ? { resultPreview } : {}),
      };
    });
}

/** 查询单个派生子会话的完整结论、报错原因与最近 20 步工具执行记录（仅允许其父会话读取） */
export function getSpawnedSessionDetail(parentSessionId: string, sessionId: string): SpawnedSessionDetail | null {
  const full = getSession(sessionId);
  if (!full || full.spawnedFrom?.sessionId !== parentSessionId) return null;
  const digest = extractAssistantDigest(full);
  const status: SpawnedSessionStatus['status'] = runningSpawns.has(full.id)
    ? 'running'
    : (full.lastFinishStatus === 'error' ? 'error' : full.lastFinishStatus === 'ask' ? 'ask' : 'done');
  const finalReply = digest.fullText.length > 8000
    ? `…（已截断前部）\n${digest.fullText.slice(-8000)}`
    : digest.fullText;
  return {
    sessionId: full.id,
    title: full.title,
    status,
    workspace: full.workspace,
    worktreeBranch: full.worktreeBranch,
    worktreeBaseBranch: full.worktreeBaseBranch,
    updatedAt: full.updatedAt,
    archived: full.archived,
    ...(digest.error ? { error: digest.error } : {}),
    toolSteps: digest.toolSteps,
    ...(digest.lastTool ? { lastTool: digest.lastTool } : {}),
    finalReply,
    recentSteps: digest.recentSteps,
  };
}

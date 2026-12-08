// ADE 异步并行会话派生引擎：
// 允许统筹父会话（或用户手动）把独立任务派生为独立 git worktree + 语义分支的一等公民会话，
// 在后台异步执行，跑完/出错自动写 lastReadAt=0 进异步收件箱，不阻塞父回合。
import type { Session, SessionSummary, ViewMessage } from '@paw/shared';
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
  worktreeBranch?: string;
  worktreeBaseBranch?: string;
  updatedAt: number;
  archived?: boolean;
}

const runningSpawns = new Map<string, { parentSessionId: string; controller: AbortController }>();

export function getRunningSpawnIds(): string[] {
  return [...runningSpawns.keys()];
}

export function isSpawnedSessionRunning(sessionId: string): boolean {
  return runningSpawns.has(sessionId);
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
  const timeout = setTimeout(() => controller.abort(), 20 * 60_000);
  runningSpawns.set(sid, { parentSessionId: parentId || '__manual__', controller });

  // 后台异步执行：不阻塞调用方，跑完后更新落库并推入异步收件箱
  void (async () => {
    let ok = true;
    let output = '';
    let reasoning = '';
    let errText = '';
    try {
      if (req._runner) {
        const res = await req._runner(session, finalPrompt, controller.signal);
        ok = res.ok;
        output = res.output;
        if (output) appendText(assistant, output);
        if (res.error) errText = res.error;
      } else {
        const composed = composeChatMessages({
          messages: [{ role: 'user', content: finalPrompt }],
          skillBlocks: [],
          attachments: [],
          canSeeImages: await modelCanSeeImages(req.gateway.model, req.gateway),
        });
        for await (const ev of runAgent(req.gateway, composed.messages, {
          workspace: sessionWorkspace,
          signal: controller.signal,
          sessionId: sid,
          unattended: true,
        })) {
          if (ev.type === 'text') { output += ev.delta; appendText(assistant, ev.delta); }
          else if (ev.type === 'reasoning') reasoning += ev.delta;
          else if (ev.type === 'tool_start') {
            appendTool(assistant, { type: 'tool-call', id: ev.id, name: ev.name, summary: ev.summary, args: ev.args });
          } else if (ev.type === 'tool_done') {
            setToolResult(assistant, ev.id, ev.ok, ev.output);
          } else if (ev.type === 'error') {
            ok = false;
            errText = errText ? `${errText}\n${ev.message}` : ev.message;
          }
        }
        if (controller.signal.aborted) {
          ok = false;
          errText = (errText ? `${errText}\n` : '') + '并行任务超时（20 分钟），已中止';
        }
      }
    } catch (e) {
      ok = false;
      errText = (e as Error).message || '并行任务执行异常';
    } finally {
      clearTimeout(timeout);
      runningSpawns.delete(sid);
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

/** 查询某个统筹父会话派生出的所有子会话当前状态 */
export function listSpawnedSessions(parentSessionId: string): SpawnedSessionStatus[] {
  const summaries: SessionSummary[] = listSessionSummaries();
  return summaries
    .filter((s) => s.spawnedFrom?.sessionId === parentSessionId)
    .map((s) => ({
      sessionId: s.id,
      title: s.title,
      status: runningSpawns.has(s.id)
        ? 'running'
        : (s.lastFinishStatus === 'error' ? 'error' : s.lastFinishStatus === 'ask' ? 'ask' : 'done'),
      worktreeBranch: s.worktreeBranch,
      worktreeBaseBranch: s.worktreeBaseBranch,
      updatedAt: s.updatedAt,
      archived: s.archived,
    }));
}

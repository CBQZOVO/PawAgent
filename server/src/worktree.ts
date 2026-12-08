// 会话级 git worktree 隔离（并行会话）：
// 同一个仓库想让多个会话同时跑而互不踩踏，靠共享一份 checkout 是做不到的——
// 两个 agent 同时改一个文件必冲突。git worktree 是原生解法：每个会话一个独立检出 + 独立分支，
// 共用同一份提交历史，结束后把分支合回主仓库即可。
//
// 设计取向：worktree 检出路径**直接作为会话的 workspace**（meta.workspace 存它），
// 下游的 chat 循环、git 工具、IDE、文件快照全都按 workspace 工作，不需要任何特判；
// 代价只在侧栏分组展示和 setWorkspaceRoot 登记处各加一个小的识别逻辑。
import { existsSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR } from './paths.js';
import { buildShellEnv } from './tools/background.js';

const execFileAsync = promisify(execFile);

/** 所有 worktree 检出的统一存放处（随 PAW_DATA_DIR 重定向，测试不碰真实数据） */
export const WORKTREES_DIR = path.join(DATA_DIR, 'worktrees');

/** 会话分支统一前缀：侧栏识别与清理时靠它辨认「这是 Paw 创建的隔离检出」 */
const BRANCH_PREFIX = 'paw/';

/** 判断路径是否是 Paw 管理的 worktree 检出目录（用于避免把检出目录登记进用户的工作区列表） */
export function isWorktreePath(p: string): boolean {
  const rel = path.relative(WORKTREES_DIR, path.resolve(p));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: { ...buildShellEnv(), GIT_TERMINAL_PROMPT: '0' },
    timeout: 15000,
    maxBuffer: 4e6,
    windowsHide: true,
  });
  return stdout.trim();
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  /** 主仓库绝对路径 */
  source: string;
  /** 切出时的基准分支（detached HEAD 时为空串，回退用 baseCommit） */
  baseBranch: string;
  /** 切出时的基准 commit hash */
  baseCommit: string;
}

export interface WorktreeMergePreview {
  branch: string;
  baseBranch: string;
  sourceRepo: string;
  ahead: number;
  changedFiles: string[];
  wtDirty: boolean;
  wtDirtyFiles: string[];
  mainDirty: boolean;
  conflicts: string[];
  canMerge: boolean;
}

/** 清洗可选的语义化分支后缀（仅保留小写 ASCII 字母/数字/连字符，最多 24 字符） */
export function sanitizeBranchSlug(raw?: string): string {
  if (!raw) return '';
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
}

/** 从 worktree 检出目录反推主仓库绝对路径（用于兼容早期未落 worktreeSource 的会话） */
export async function resolveMainRepoFromWorktree(wtPath: string): Promise<string> {
  const wt = path.resolve(wtPath);
  const commonDir = await git(['rev-parse', '--git-common-dir'], wt);
  const commonAbs = path.resolve(wt, commonDir);
  const mainRepo = path.dirname(commonAbs);
  if (commonAbs.startsWith(wt + path.sep) || commonAbs === wt) {
    throw new Error('目标目录是主仓库本身而不是 worktree 检出');
  }
  return mainRepo;
}

/** 解析 git status --porcelain 输出中的文件名列表 */
function parsePorcelainFiles(statusOut: string): string[] {
  if (!statusOut.trim()) return [];
  return statusOut
    .split('\n')
    .filter((l) => l.length >= 4)
    .map((l) => l.slice(3).trim().replace(/^"|"$/g, ''));
}

/**
 * 使用 git merge-tree --write-tree 在纯内存中做三方合并预检，完全不触碰、不污染主仓库工作区。
 * 返回冲突文件列表（空数组表示无冲突）。
 */
export async function detectMergeConflicts(
  sourceRepo: string,
  baseBranch: string,
  wtBranch: string,
): Promise<string[]> {
  try {
    await git(['merge-tree', '--write-tree', baseBranch, wtBranch], sourceRepo);
    return [];
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout || ''}\n${e.stderr || ''}`;
    const files = new Set<string>();
    for (const line of combined.split('\n')) {
      // git merge-tree 冲突行常见格式：CONFLICT (content): Merge conflict in <path>
      const m = line.match(/Merge conflict in (.+)$/);
      if (m?.[1]) files.add(m[1].trim());
      // 也可能包含 add/add、modify/delete 等：CONFLICT (...): ... in <path>
      const m2 = line.match(/^CONFLICT \([^)]+\):.*\bin (.+)$/);
      if (m2?.[1]) files.add(m2[1].trim());
    }
    if (files.size > 0) return [...files];
    // 兜底：若 merge-tree 返回非零但未能解析出具体文件名，标记存在冲突
    if (combined.includes('CONFLICT')) return ['(存在合并冲突，请先同步基准分支检查)'];
    throw err;
  }
}

/**
 * 为一个会话在源仓库的当前 HEAD 上创建独立检出 + 分支 `paw/<slug>-<shortId>`（无 slug 时为 `paw/<sessionId>`）。
 * 目录名带源仓库名，侧栏/终端里能认出它属于哪个仓库。
 * 注意：源仓库至少要有一个提交（空仓库 HEAD 不存在，worktree add 无从检出）。
 */
export async function createWorktree(
  sourceWorkspace: string,
  sessionId: string,
  opts?: { branchSlug?: string },
): Promise<WorktreeInfo> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(sessionId)) {
    throw new Error('sessionId 含非法字符，无法用作 git 分支名');
  }
  const src = path.resolve(sourceWorkspace);
  const inside = await git(['rev-parse', '--is-inside-work-tree'], src).catch(() => '');
  if (inside !== 'true') throw new Error(`目录不是 git 仓库，无法创建并行会话：${src}`);
  const head = await git(['rev-parse', '--verify', 'HEAD'], src).catch(() => '');
  if (!head) throw new Error('该仓库还没有任何提交，请先提交后再创建并行会话');
  const baseBranch = await git(['symbolic-ref', '--short', 'HEAD'], src).catch(() => 'HEAD');

  const slug = sanitizeBranchSlug(opts?.branchSlug);
  const shortId = sessionId.slice(-6);
  const branch = slug ? `${BRANCH_PREFIX}${slug}-${shortId}` : `${BRANCH_PREFIX}${sessionId}`;
  mkdirSync(WORKTREES_DIR, { recursive: true });
  const wtPath = path.join(WORKTREES_DIR, `${path.basename(src)}-paw-${sessionId}`);
  if (existsSync(wtPath)) {
    throw new Error(`worktree 检出目录已存在（同名会话残留？）：${wtPath}`);
  }
  // -b 从 HEAD 起新分支并检出：源仓库的未提交改动不会带过来（隔离的语义就是各改各的）
  await git(['worktree', 'add', '-b', branch, wtPath], src);
  return { path: wtPath, branch, source: src, baseBranch, baseCommit: head };
}

/** 合并前预检：统计领先提交数、改动文件、双侧脏状态，并用 merge-tree 做零污染冲突检测。 */
export async function previewWorktreeMerge(opts: {
  wtPath: string;
  branch: string;
  sourceRepo?: string;
  baseBranch?: string;
}): Promise<WorktreeMergePreview> {
  const wt = path.resolve(opts.wtPath);
  const sourceRepo = opts.sourceRepo ? path.resolve(opts.sourceRepo) : await resolveMainRepoFromWorktree(wt);
  const baseBranch = opts.baseBranch && opts.baseBranch !== 'HEAD'
    ? opts.baseBranch
    : await git(['symbolic-ref', '--short', 'HEAD'], sourceRepo).catch(() => 'main');

  const [wtStatus, mainStatus, aheadRaw, diffFilesRaw] = await Promise.all([
    git(['status', '--porcelain'], wt).catch(() => ''),
    git(['status', '--porcelain'], sourceRepo).catch(() => ''),
    git(['rev-list', '--count', `${baseBranch}..${opts.branch}`], sourceRepo).catch(() => '0'),
    git(['diff', '--name-only', `${baseBranch}...${opts.branch}`], sourceRepo).catch(() => ''),
  ]);
  const wtDirtyFiles = parsePorcelainFiles(wtStatus);
  const wtDirty = wtDirtyFiles.length > 0;
  const mainDirty = parsePorcelainFiles(mainStatus).length > 0;
  const ahead = Number.parseInt(aheadRaw, 10) || 0;
  const changedFiles = diffFilesRaw ? diffFilesRaw.split('\n').filter(Boolean) : [];
  const conflicts = ahead > 0
    ? await detectMergeConflicts(sourceRepo, baseBranch, opts.branch).catch(() => [])
    : [];

  return {
    branch: opts.branch,
    baseBranch,
    sourceRepo,
    ahead,
    changedFiles,
    wtDirty,
    wtDirtyFiles,
    mainDirty,
    conflicts,
    canMerge: !mainDirty && conflicts.length === 0 && (ahead > 0 || wtDirty),
  };
}

/**
 * 将 worktree 隔离分支受控合回主仓库基准分支：
 * 1. 主仓库有未提交改动时立即拒绝，绝不破坏用户现场；
 * 2. 可选自动提交 worktree 内尚未提交的改动到隔离分支；
 * 3. 先用 merge-tree 做无污染冲突预检，有冲突则拒绝直接往主分支强合；
 * 4. 支持 squash（默认，压成 1 条干净提交）和 merge（--no-ff 保留分支提交历史）。
 */
export async function mergeWorktreeToBase(opts: {
  wtPath: string;
  branch: string;
  sourceRepo?: string;
  baseBranch?: string;
  mode?: 'squash' | 'merge';
  commitMessage?: string;
  autoCommitDirty?: boolean;
}): Promise<{ ok: true; commitHash: string; baseBranch: string; mode: 'squash' | 'merge' }> {
  const wt = path.resolve(opts.wtPath);
  const sourceRepo = opts.sourceRepo ? path.resolve(opts.sourceRepo) : await resolveMainRepoFromWorktree(wt);
  const baseBranch = opts.baseBranch && opts.baseBranch !== 'HEAD'
    ? opts.baseBranch
    : await git(['symbolic-ref', '--short', 'HEAD'], sourceRepo).catch(() => 'main');
  const mode = opts.mode === 'merge' ? 'merge' : 'squash';

  const mainStatus = await git(['status', '--porcelain'], sourceRepo);
  if (mainStatus.trim()) {
    throw new Error('主仓库存在未提交改动，请先提交或暂存（git stash）主仓库改动后再合并');
  }

  const wtStatus = await git(['status', '--porcelain'], wt);
  if (wtStatus.trim()) {
    if (!opts.autoCommitDirty) {
      throw new Error('当前并行分支还有未提交改动，请先提交或勾选「自动提交未保存改动」');
    }
    await git(['add', '-A'], wt);
    await git(['commit', '-m', opts.commitMessage?.trim() || `chore: ${opts.branch} 并行开发改动`], wt);
  }

  const aheadRaw = await git(['rev-list', '--count', `${baseBranch}..${opts.branch}`], sourceRepo);
  if ((Number.parseInt(aheadRaw, 10) || 0) === 0) {
    throw new Error(`分支 ${opts.branch} 相对 ${baseBranch} 没有新提交可合并`);
  }

  const conflicts = await detectMergeConflicts(sourceRepo, baseBranch, opts.branch);
  if (conflicts.length > 0) {
    throw new Error(`与 ${baseBranch} 存在合并冲突（${conflicts.join(', ')}），请先在当前分支同步 ${baseBranch} 并解决冲突`);
  }

  // 主仓库已确认干净，若当前不在基准分支则先切换过去
  const curMainBranch = await git(['symbolic-ref', '--short', 'HEAD'], sourceRepo).catch(() => '');
  if (curMainBranch !== baseBranch) {
    await git(['checkout', baseBranch], sourceRepo);
  }

  const msg = opts.commitMessage?.trim() || `feat: merge ${opts.branch} into ${baseBranch}`;
  if (mode === 'squash') {
    await git(['merge', '--squash', opts.branch], sourceRepo);
    await git(['commit', '-m', msg], sourceRepo);
  } else {
    await git(['merge', '--no-ff', '-m', msg, opts.branch], sourceRepo);
  }
  const commitHash = await git(['rev-parse', '--short', 'HEAD'], sourceRepo);
  return { ok: true, commitHash, baseBranch, mode };
}

/**
 * 在 worktree 分支内同步合入基准分支（把冲突隔离在 worktree 内解决，不污染主仓库）。
 * 若发生冲突，返回冲突文件清单，供该 worktree 的 Agent 或用户在 IDE 里解决。
 */
export async function syncBaseIntoWorktree(opts: {
  wtPath: string;
  sourceRepo?: string;
  baseBranch?: string;
}): Promise<{ ok: boolean; baseBranch: string; conflicts: string[] }> {
  const wt = path.resolve(opts.wtPath);
  const sourceRepo = opts.sourceRepo ? path.resolve(opts.sourceRepo) : await resolveMainRepoFromWorktree(wt);
  const baseBranch = opts.baseBranch && opts.baseBranch !== 'HEAD'
    ? opts.baseBranch
    : await git(['symbolic-ref', '--short', 'HEAD'], sourceRepo).catch(() => 'main');
  try {
    await git(['merge', '--no-edit', baseBranch], wt);
    return { ok: true, baseBranch, conflicts: [] };
  } catch {
    const raw = await git(['diff', '--name-only', '--diff-filter=U'], wt).catch(() => '');
    const conflicts = raw ? raw.split('\n').filter(Boolean) : [];
    if (conflicts.length === 0) throw new Error(`同步 ${baseBranch} 失败，请检查工作区状态`);
    return { ok: false, baseBranch, conflicts };
  }
}

/**
 * 清理一个 worktree 检出（删除会话时调用）。
 * 有未提交改动时**拒绝删除**并返回 dirty：隔离会话里的改动只存在于这个检出，
 * 一把梭删掉等于销毁工作成果，宁可留下来让用户自己处置。
 */
export async function removeWorktree(
  wtPath: string,
  branch?: string,
): Promise<{ removed: boolean; dirty?: boolean }> {
  const wt = path.resolve(wtPath);
  const status = await git(['status', '--porcelain'], wt).catch(() => null);
  if (status === null) {
    // 目录已不在 git 管辖内（多半被手动删了）：没有可清理的检出，分支交给 prune 之后的尽力而为
    return { removed: false };
  }
  if (status) return { removed: false, dirty: true };

  // 从检出反查主仓库位置：worktree remove 和 branch -D 必须在主仓库上执行
  //（分支被该检出占用时，别处删不掉）。--git-common-dir 从链接检出里返回主仓库 .git 的绝对路径。
  const commonDir = await git(['rev-parse', '--git-common-dir'], wt);
  const commonAbs = path.resolve(wt, commonDir);
  const mainRepo = path.dirname(commonAbs);
  if (commonAbs.startsWith(wt + path.sep) || commonAbs === wt) {
    throw new Error('目标目录是主仓库本身而不是 worktree 检出，拒绝删除');
  }
  await git(['worktree', 'remove', wt], mainRepo);
  if (branch?.startsWith(BRANCH_PREFIX)) {
    // 分支删不掉不阻塞清理（比如分支被外部引用），检出本身已移除
    await git(['branch', '-D', branch], mainRepo).catch(() => {});
  }
  return { removed: true };
}

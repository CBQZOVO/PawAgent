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

export interface WorktreeInfo { path: string; branch: string }

/**
 * 为一个会话在源仓库的当前 HEAD 上创建独立检出 + 分支 `paw/<sessionId>`。
 * 目录名带源仓库名，侧栏/终端里能认出它属于哪个仓库。
 * 注意：源仓库至少要有一个提交（空仓库 HEAD 不存在，worktree add 无从检出）。
 */
export async function createWorktree(sourceWorkspace: string, sessionId: string): Promise<WorktreeInfo> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(sessionId)) {
    throw new Error('sessionId 含非法字符，无法用作 git 分支名');
  }
  const src = path.resolve(sourceWorkspace);
  const inside = await git(['rev-parse', '--is-inside-work-tree'], src).catch(() => '');
  if (inside !== 'true') throw new Error(`目录不是 git 仓库，无法创建并行会话：${src}`);
  const head = await git(['rev-parse', '--verify', 'HEAD'], src).catch(() => '');
  if (!head) throw new Error('该仓库还没有任何提交，请先提交后再创建并行会话');

  const branch = BRANCH_PREFIX + sessionId;
  mkdirSync(WORKTREES_DIR, { recursive: true });
  const wtPath = path.join(WORKTREES_DIR, `${path.basename(src)}-paw-${sessionId}`);
  if (existsSync(wtPath)) {
    throw new Error(`worktree 检出目录已存在（同名会话残留？）：${wtPath}`);
  }
  // -b 从 HEAD 起新分支并检出：源仓库的未提交改动不会带过来（隔离的语义就是各改各的）
  await git(['worktree', 'add', '-b', branch, wtPath], src);
  return { path: wtPath, branch };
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

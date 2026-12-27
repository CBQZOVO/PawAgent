// Git 快捷工具：status / diff / log 只读，commit / branch / stash 做常规操作。
// 对标 Qoder/dsh 的工程操作——Agent 改代码前后高频看状态/差异/落提交，
// 专用工具比 run_command 拼 git 命令更稳（固定参数、限制输出、参数转义）。
// push 通过 git_push 工具提供（不支持 force），revert 通过 git_revert 提供；两者都强制弹授权卡片。
// 不做 reset --hard 这类改写历史的破坏性操作。
import { exec } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ToolSchema } from '@paw/shared';
import { getWorkspaceRoot, resolveToolPath } from '../workspace.js';
import { buildShellEnv } from './background.js';

const execAsync = promisify(exec);
const MAX_OUT = 60000; // 输出上限（diff 可能很大）

export const GIT_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'git_status',
    description: 'Show git working tree status of the current workspace: branch, ahead/behind, staged/modified/untracked files (short format). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
    },
  },
  {
    name: 'git_diff',
    description: 'Show git diff of the current workspace (read-only). Default: unstaged changes. staged=true for index diff; commit="HEAD~1" to compare commits; file to limit to one path. Output truncated at 60KB.',
    parameters: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: 'Show staged (index) diff instead of working tree' },
        commit: { type: 'string', description: 'Optional commit/range to diff against, e.g. "HEAD~1" or "main..feature"' },
        file: { type: 'string', description: 'Optional file path to limit the diff' },
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
    },
  },
  {
    name: 'git_log',
    description: 'Show recent git commits of the current workspace (read-only): hash, date, author, subject. Default 10, max 50.',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'number', description: 'Number of commits (default 10, max 50)' },
        file: { type: 'string', description: 'Optional file path to show its history' },
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
    },
  },
  {
    name: 'git_commit',
    description: 'Create a commit. Stages first (default: all tracked changes via `git add -u`; pass `files` to pick specific paths, or all=true to include untracked). Does NOT push. Call git_status/git_diff before committing so you know what goes in.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit message (required). One concise summary line; blank line + body for details.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Optional paths to stage and commit (relative to repo or absolute)' },
        all: { type: 'boolean', description: 'Stage everything including untracked files (`git add -A`). Only when the user explicitly wants all of it.' },
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
      required: ['message'],
    },
  },
  {
    name: 'git_branch',
    description: 'List, create, switch or delete local branches. Branch operations only — never rewrites commits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'switch', 'delete'], description: 'list (default) | create / switch / delete need `name`' },
        name: { type: 'string', description: 'Branch name for create / switch / delete' },
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
    },
  },
  {
    name: 'git_stash',
    description: 'Save or restore uncommitted changes: push (default) cleans the tree, pop restores, list shows entries, drop removes the latest. Handy before switching branches with uncommitted work.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['push', 'pop', 'list', 'drop'], description: 'push (default) | pop | list | drop' },
        message: { type: 'string', description: 'Optional stash message for push' },
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
    },
  },
  {
    name: 'git_push',
    description: 'Push local commits to a remote (default: origin and current branch). No force push. Always requires interactive approval. Call git_status first so you know what will be published.',
    parameters: {
      type: 'object',
      properties: {
        remote: { type: 'string', description: 'Remote name (default: origin). Remote URLs are not accepted.' },
        branch: { type: 'string', description: 'Branch to push (default: current branch)' },
        set_upstream: { type: 'boolean', description: 'Add -u so the local branch tracks the remote branch' },
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
    },
  },
  {
    name: 'git_revert',
    description: 'Revert a commit by creating a new inverse commit. Never rewrites history and never uses reset --hard. Only accepts HEAD, HEAD~N or a 7-40 char hex commit. Always requires interactive approval.',
    parameters: {
      type: 'object',
      properties: {
        commit: { type: 'string', description: 'Commit to revert: HEAD (default), HEAD~1, or full/short hex hash' },
        path: { type: 'string', description: 'Optional repo path (absolute). Defaults to workspace root' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
    },
  },
];

export const GIT_TOOL_NAMES = new Set(['git_status', 'git_diff', 'git_log', 'git_commit', 'git_branch', 'git_stash', 'git_push', 'git_revert']);

/** 只允许安全的 git 子命令参数：拒绝 shell 元字符，file 参数单独转义 */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** git push 只接受常规 remote/branch 名：挡掉选项注入和 refspec 花招，不接受 URL */
function isSafeGitRef(s: string): boolean {
  return !!s
    && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(s)
    && !s.includes('..') && !s.includes('@{') && !s.includes('//')
    && !s.endsWith('.lock') && !s.endsWith('/') && !s.endsWith('.');
}

/** git revert 只接受 HEAD / HEAD~N / 7~40 位 hex commit，避免任意 refspec 和选项注入 */
function isSafeRevertTarget(s: string): boolean {
  return s === 'HEAD' || /^HEAD~[1-9]\d*$/.test(s) || /^[0-9a-fA-F]{7,40}$/.test(s);
}

async function findChildGitRepos(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const subs: string[] = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      if (existsSync(path.join(dir, e.name, '.git'))) subs.push(e.name);
      if (subs.length >= 12) break;
    }
    return subs;
  } catch {
    return [];
  }
}

/** 微服务多仓库工作区适配：若工作区根目录自身无 .git，但传入的 file/files 落在子 Git 仓库内，自动切到该子仓库执行 */
function resolveGitTarget(
  baseCwd: string,
  explicitPath: boolean,
  args: Record<string, unknown>,
): { cwd: string; file?: string; files?: string[] } {
  const rawFile = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined;
  const rawFiles = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : undefined;
  // 模型常把单个文件路径直接传给 git_log / git_diff 的 path 参数：
  // 直接当作 exec cwd 会触发 spawn ENOTDIR，自动拆成父目录 + 目标文件。
  if (explicitPath && existsSync(baseCwd)) {
    try {
      if (statSync(baseCwd).isFile()) {
        return { cwd: path.dirname(baseCwd), file: rawFile || path.basename(baseCwd), files: rawFiles };
      }
    } catch { /* ignore stat errors */ }
  }
  if (explicitPath || existsSync(path.join(baseCwd, '.git'))) {
    return { cwd: baseCwd, file: rawFile, files: rawFiles };
  }
  const probe = rawFile ?? rawFiles?.[0];
  if (!probe) return { cwd: baseCwd, file: rawFile, files: rawFiles };
  const absProbe = path.resolve(baseCwd, probe);
  let cur = absProbe;
  const rootResolved = path.resolve(baseCwd);
  const rootPrefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
  while (cur.startsWith(rootPrefix)) {
    if (existsSync(path.join(cur, '.git'))) {
      const toRel = (p: string) => path.relative(cur, path.resolve(baseCwd, p)) || '.';
      return {
        cwd: cur,
        file: rawFile ? toRel(rawFile) : undefined,
        files: rawFiles ? rawFiles.map(toRel) : undefined,
      };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { cwd: baseCwd, file: rawFile, files: rawFiles };
}

async function runGit(cmd: string, cwd: string, signal?: AbortSignal, timeout = 15000): Promise<string> {
  try {
    // git 默认把非 ASCII 路径转义成八进制（"人加班-行业分布.txt" → "\344\272\272..."），
    // 模型读不懂这种转义，git_status / git_diff 的结果会变成一堆乱码。统一关掉这个转义。
    const gitCmd = cmd.startsWith('git ') ? `git -c core.quotepath=false ${cmd.slice(4)}` : cmd;
    // push 等远端操作不能卡在交互式登录提示上：失败就带着 git 的错误文案返回
    const { stdout, stderr } = await execAsync(gitCmd, {
      cwd, env: { ...buildShellEnv(), GIT_TERMINAL_PROMPT: '0' }, timeout, maxBuffer: 4e6, signal,
    });
    const out = (stdout + (stderr ? '\n' + stderr : '')).trim();
    return out.length > MAX_OUT ? out.slice(0, MAX_OUT) + '\n…[输出过长已截断]' : out || '（无输出）';
  } catch (e) {
    const err = e as Error & { stderr?: string; stdout?: string };
    const msg = (err.stderr || err.message || '').trim();
    // git diff --cached 在非 git 目录会退化为 --no-index 并报 unknown option `cached'，一并归类为非 git 仓库
    if (/not a git repository|unknown option [`']cached['`]/i.test(msg)) {
      const subRepos = await findChildGitRepos(cwd);
      if (subRepos.length) {
        throw new Error(`当前目录（${cwd}）不是 Git 仓库，但发现以下子目录是独立 Git 仓库：${subRepos.join('、')}。请通过 path 参数传入具体子仓库路径。`);
      }
      throw new Error(`当前目录（${cwd}）不是 git 仓库（无需重复尝试 git 工具，请改用 read_file / list_dir / search_content 查看文件）`);
    }
    throw new Error(msg.slice(0, 500));
  }
}

async function describeGitRefsHint(cwd: string, signal?: AbortSignal): Promise<string> {
  const env = { ...buildShellEnv(), GIT_TERMINAL_PROMPT: '0' };
  const hasHead = await execAsync('git rev-parse --verify HEAD', { cwd, env, timeout: 5000, signal })
    .then(() => true)
    .catch(() => false);
  if (!hasHead) {
    return '（当前仓库尚无任何提交，请直接调用 git_diff 或 git_diff(staged=true) 查看改动，不要传 commit 范围）';
  }
  const branches = await execAsync('git branch --format="%(refname:short)"', { cwd, env, timeout: 5000, signal })
    .then((r) => r.stdout.trim().split(/\r?\n/).map((b) => b.trim()).filter(Boolean))
    .catch(() => [] as string[]);
  if (branches.length) {
    return `（当前仓库本地分支：${branches.slice(0, 12).join('、')}；请改用实际存在的分支/提交，或直接查看工作区/暂存区 diff）`;
  }
  return '';
}

export async function executeGitTool(name: string, args: Record<string, unknown>, workspace?: string | null, signal?: AbortSignal): Promise<string> {
  const hasExplicitPath = typeof args.path === 'string' && !!args.path.trim();
  const resolvedWs = workspace === undefined ? await getWorkspaceRoot() : workspace;
  // 无工作区会话（含子代理）未传 path 时，绝不能静默回退到 process.cwd()（打包版会落在 Paw.app/Contents/Resources/app/server）
  if (!hasExplicitPath && !resolvedWs) {
    throw new Error('当前会话未绑定工作区，无法定位 Git 仓库；请通过 path 参数传入目标仓库路径，或改用 read_file / list_dir / search_content。');
  }
  const baseCwd = hasExplicitPath
    ? await resolveToolPath(String(args.path).trim(), resolvedWs)
    : resolvedWs!;
  const resolved = resolveGitTarget(baseCwd, hasExplicitPath, args);
  const cwd = resolved.cwd;
  const file = resolved.file ? ` -- ${shellQuote(resolved.file)}` : '';
  if (name === 'git_status') {
    return runGit('git status --short --branch', cwd, signal);
  }
  if (name === 'git_diff') {
    const staged = args.staged === true ? ' --cached' : '';
    const commit = typeof args.commit === 'string' && args.commit ? ` ${shellQuote(args.commit)}` : '';
    if (/^[;&|`$]/.test(String(args.commit || ''))) throw new Error('commit 参数含非法字符');
    try {
      return await runGit(`git diff${staged}${commit}${file}`, cwd, signal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (commit && /bad revision|unknown revision|ambiguous argument/i.test(msg)) {
        const hint = await describeGitRefsHint(cwd, signal);
        if (hint) throw new Error(`${msg}\n${hint}`);
      }
      throw err;
    }
  }
  if (name === 'git_log') {
    const count = Math.min(50, Math.max(1, Number(args.count) || 10));
    return runGit(`git log -${count} --format='%h %ad %an %s' --date=short${file}`, cwd, signal);
  }
  if (name === 'git_commit') {
    const message = String(args.message ?? '').trim();
    if (!message) throw new Error('git_commit 需要非空的 message');
    const files = resolved.files ?? [];
    if (files.length) await runGit(`git add -- ${files.map(shellQuote).join(' ')}`, cwd, signal);
    else if (args.all === true) await runGit('git add -A', cwd, signal);
    // 默认只 stage 已跟踪文件的改动：避免把 .env、node_modules 里的新东西卷进去
    else await runGit('git add -u', cwd, signal);
    const staged = await runGit('git diff --cached --name-only', cwd, signal);
    if (staged === '（无输出）') throw new Error('暂存区是空的，没有可提交的改动（新文件请用 files 或 all=true 显式指定）');
    return runGit(`git commit -m ${shellQuote(message)}`, cwd, signal);
  }
  if (name === 'git_branch') {
    const action = String(args.action || 'list');
    const bname = String(args.name ?? '').trim();
    if (action === 'list') return runGit('git branch -vv', cwd, signal);
    if (!bname) throw new Error(`git_branch ${action} 需要 name`);
    if (/^[;&|`$]/.test(bname)) throw new Error('分支名含非法字符');
    if (action === 'create') { await runGit(`git branch ${shellQuote(bname)}`, cwd, signal); return `已创建分支 ${bname}（未切换）`; }
    // 用 checkout 而不是 switch：兼容老版本 git
    if (action === 'switch') return runGit(`git checkout ${shellQuote(bname)}`, cwd, signal);
    if (action === 'delete') return runGit(`git branch -d ${shellQuote(bname)}`, cwd, signal);
    throw new Error(`未知分支操作: ${action}`);
  }
  if (name === 'git_stash') {
    const action = String(args.action || 'push');
    const msg = String(args.message ?? '').trim();
    if (action === 'list') return runGit('git stash list', cwd, signal);
    if (action === 'push') return runGit(msg ? `git stash push -m ${shellQuote(msg)}` : 'git stash push', cwd, signal);
    if (action === 'pop') return runGit('git stash pop', cwd, signal);
    if (action === 'drop') return runGit('git stash drop', cwd, signal);
    throw new Error(`未知 stash 操作: ${action}`);
  }
  if (name === 'git_push') {
    const remote = typeof args.remote === 'string' && args.remote.trim() ? args.remote.trim() : 'origin';
    const branch = typeof args.branch === 'string' && args.branch.trim() ? args.branch.trim() : '';
    if (!isSafeGitRef(remote)) throw new Error('remote 名称非法（只接受普通远端名，不接受 URL 或特殊字符）');
    if (branch && !isSafeGitRef(branch)) throw new Error('branch 名称非法');
    // 新分支首次推送若未设 upstream，默认自动补 -u（避免每次都先失败一次再重试）；显式 set_upstream=false 时不加
    let pushBranch = branch;
    let needUpstream = args.set_upstream === true;
    if (!needUpstream && args.set_upstream !== false) {
      const hasUpstream = await runGit('git rev-parse --abbrev-ref --symbolic-full-name @{u}', cwd, signal)
        .then(() => true)
        .catch(() => false);
      if (!hasUpstream) needUpstream = true;
    }
    // 未显式传 branch 但需要建 upstream 时，显式带上当前分支名（或 HEAD），避免旧版 git 报 "has no upstream branch"
    if (needUpstream && !pushBranch) {
      const cur = await runGit('git rev-parse --abbrev-ref HEAD', cwd, signal).catch(() => '');
      if (cur && cur !== 'HEAD' && isSafeGitRef(cur)) pushBranch = cur;
      else pushBranch = 'HEAD';
    }
    const upstream = needUpstream ? ' -u' : '';
    return runGit(`git push${upstream} ${shellQuote(remote)}${pushBranch ? ` ${shellQuote(pushBranch)}` : ''}`, cwd, signal, 60000);
  }
  if (name === 'git_revert') {
    const target = typeof args.commit === 'string' && args.commit.trim() ? args.commit.trim() : 'HEAD';
    if (!isSafeRevertTarget(target)) {
      throw new Error('commit 参数非法（只接受 HEAD、HEAD~N 或 7~40 位十六进制 hash）');
    }
    return runGit(`git revert --no-edit ${target}`, cwd, signal);
  }
  throw new Error(`Unknown git tool: ${name}`);
}
// 后台命令：run_command(background=true) 立即返回 job_id，
// get_terminal_output 轮询输出，kill_job 终止。对标 Qoder Bash 后台 + dsh job_*。
// 解决痛点：pnpm dev / 长测试以前 30s 超时被杀，Agent 没法跑长任务。
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, type WriteStream } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ToolProgress, ToolSchema } from '@paw/shared';
import { DATA_DIR } from '../paths.js';
import { buildWindowsPowerShellSpawn, decodeProcessOutput, getEnvPath, getEnvPathKey, withWindowsUtf8Env } from './win-shell.js';

const EXTRA_PATH_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/go/bin',
  '/usr/local/share/dotnet',
  path.join(homedir(), 'Library', 'pnpm', 'bin'),
  path.join(homedir(), 'Library', 'pnpm'),
  path.join(homedir(), '.local', 'share', 'pnpm'),
  path.join(homedir(), 'go', 'bin'),
  path.join(homedir(), '.bun', 'bin'),
  path.join(homedir(), '.local', 'bin'),
  path.join(homedir(), 'bin'),
  path.join(homedir(), '.cargo', 'bin'),
  path.join(homedir(), '.dotnet', 'tools'),
];

/** 收集与环境变量相关的用户工具目录（如 PNPM_HOME / GOPATH），零子进程开销 */
function getDynamicExtraPathDirs(isWin: boolean): string[] {
  const dirs: string[] = [];
  const pnpmHome = process.env.PNPM_HOME?.trim();
  if (pnpmHome) {
    dirs.push(path.join(pnpmHome, 'bin'), pnpmHome);
  }
  const goPath = process.env.GOPATH?.trim();
  if (goPath) {
    for (const entry of goPath.split(path.delimiter).filter(Boolean)) {
      dirs.push(path.join(entry, 'bin'));
    }
  }
  if (isWin) {
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'pnpm'));
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    dirs.push(
      path.join(homedir(), 'go', 'bin'),
      path.join(homedir(), '.bun', 'bin'),
      path.join(homedir(), '.local', 'bin'),
      path.join(homedir(), '.cargo', 'bin'),
      path.join(homedir(), '.dotnet', 'tools'),
    );
  } else {
    dirs.push(...EXTRA_PATH_DIRS);
  }
  return [...new Set(dirs)];
}

/** Conda 常见安装位置，按优先级探测 */
const CONDA_BASE_DIRS = [
  path.join(homedir(), 'anaconda3'),
  path.join(homedir(), 'miniconda3'),
  path.join(homedir(), 'miniforge3'),
  '/opt/anaconda3',
  '/opt/miniconda3',
  '/opt/homebrew/anaconda3',
  '/opt/homebrew/Caskroom/miniconda/base',
  '/opt/homebrew/Caskroom/miniforge/base',
  '/usr/local/anaconda3',
  '/usr/local/Caskroom/miniconda/base',
];

/**
 * 找 Conda base：先探常见安装目录，都没有再读 ~/.conda/environments.txt（conda 自己维护的注册表）。
 * 只认磁盘上真实存在的目录，不 spawn conda（那要几百毫秒）。找不到返回 null。
 */
function findCondaBase(): string | null {
  const isWin = process.platform === 'win32';
  const candidates = [...CONDA_BASE_DIRS];
  if (isWin && process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, 'anaconda3'),
      path.join(process.env.LOCALAPPDATA, 'miniconda3'),
      path.join(process.env.LOCALAPPDATA, 'miniforge3'),
    );
  }
  try {
    const txt = readFileSync(path.join(homedir(), '.conda', 'environments.txt'), 'utf-8');
    for (const line of txt.split(/\r?\n/)) {
      const dir = line.trim();
      const isAbs = isWin ? /^[a-zA-Z]:[\\/]/.test(dir) : dir.startsWith('/');
      if (dir && isAbs && !candidates.includes(dir)) candidates.push(dir);
    }
  } catch { /* 没注册表，只靠静态列表 */ }
  for (const dir of candidates) {
    if (isWin) {
      if (existsSync(path.join(dir, 'Scripts', 'conda.exe'))) return dir;
    } else if (existsSync(path.join(dir, 'bin', 'conda'))) {
      return dir;
    }
  }
  return null;
}

/** 版本号倒序，v24.18.0 排在 v24.5.0、v20.19.4 前面。 */
function nodeVersionDesc(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff) return diff;
  }
  return b.localeCompare(a);
}

/**
 * nvm 的 Node 不在 GUI App 继承的 PATH 里，非登录 shell 又不会读 ~/.zshrc。
 * 优先按 ~/.nvm/alias/default 选版本（如 24 → v24.x 最新），没配就取已安装的最高版本。
 */
function findNvmNodeBin(): string | null {
  const nvmDir = process.env.NVM_DIR || path.join(homedir(), '.nvm');
  const versionsDir = path.join(nvmDir, 'versions', 'node');
  let versions: string[];
  try {
    versions = readdirSync(versionsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(path.join(versionsDir, e.name, 'bin', 'node')))
      .map((e) => e.name)
      .sort(nodeVersionDesc);
  } catch { return null; }
  if (!versions.length) return null;

  let alias = '';
  try { alias = readFileSync(path.join(nvmDir, 'alias', 'default'), 'utf-8').trim().replace(/^v/, ''); }
  catch { /* 没设 default，取最高版本 */ }
  const wanted = /^\d+(?:\.|$)/.test(alias)
    ? versions.find((v) => {
        const ver = v.replace(/^v/, '');
        return ver === alias || ver.startsWith(`${alias}.`);
      })
    : undefined;
  return path.join(versionsDir, wanted || versions[0], 'bin');
}

/** 把裸命令名解析成 PATH 中的绝对路径，避免在工作区目录里种一个同名可执行文件被优先执行。找不到时原样返回，保留 ENOENT 语义。 */
export function resolveBin(name: string): string {
  if (!name || path.isAbsolute(name) || name.includes('/') || name.includes('\\')) return name;
  const dirs = [
    ...getEnvPath(process.env).split(path.delimiter).filter(Boolean),
    ...getDynamicExtraPathDirs(process.platform === 'win32'),
  ];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try { if (existsSync(candidate)) return candidate; } catch { /* 忽略不可访问目录 */ }
  }
  return name;
}

export function buildShellEnv(): NodeJS.ProcessEnv {
  // 剔除 Paw 自身服务注入的内部 PORT（如桌面端 main.cjs 设置的 PORT=8787），
  // 避免用户在内置终端或 run_command 启动 dev 脚本（如 PORT="${PORT:-5298}"）时被串端口。
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.PORT;
  const isWin = process.platform === 'win32';
  const pathKey = getEnvPathKey(base, process.platform);
  const raw = base[pathKey] || (isWin ? '' : '/usr/bin:/bin:/usr/sbin:/sbin');
  const parts = raw.split(path.delimiter).filter(Boolean);
  const seen = new Set(isWin ? parts.map((p) => p.toLowerCase()) : parts);
  const hasDir = (d: string) => seen.has(isWin ? d.toLowerCase() : d);

  const nvmNodeBin = isWin ? null : findNvmNodeBin();
  const extraDirs = [
    ...(nvmNodeBin ? [nvmNodeBin] : []),
    ...getDynamicExtraPathDirs(isWin),
  ];
  const missing = extraDirs.filter((d) => !hasDir(d) && existsSync(d));
  if (!missing.length && parts.some((d) => /conda|anaconda|miniconda|miniforge/i.test(d))) {
    return withWindowsUtf8Env(base);
  }

  let insertAt = 0;
  while (insertAt < parts.length && /venv|conda|nvm|pyenv|fnm|volta/i.test(parts[insertAt])) insertAt++;
  const toInsert: string[] = [...missing];
  const condaBase = findCondaBase();
  if (condaBase) {
    const condaBins = isWin
      ? [condaBase, path.join(condaBase, 'Scripts'), path.join(condaBase, 'Library', 'bin')]
      : [path.join(condaBase, 'bin')];
    for (const b of condaBins.reverse()) {
      if (existsSync(b) && !hasDir(b)) toInsert.unshift(b);
    }
  }
  if (!toInsert.length) return withWindowsUtf8Env(base);
  const merged = [...parts.slice(0, insertAt), ...toInsert, ...parts.slice(insertAt)];
  return withWindowsUtf8Env({ ...base, [pathKey]: merged.join(path.delimiter) });
}

interface Job {
  id: string;
  cmd: string;
  cwd: string;
  proc: ChildProcess;
  daemon?: boolean;       // 常驻服务：不随单轮对话停止信号被连带杀死
  chunks: string[];       // 输出分片（读取时拼接）
  bytes: number;
  status: 'running' | 'exited' | 'killed';
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  readCursor: number;     // get_terminal_output 增量读取游标（分片下标）
  logPath?: string;       // 完整输出落盘路径，便于任务结束后回看报错而不重跑
  logStream?: WriteStream;
}

const MAX_JOBS = 20;               // 同时保留的 job 上限（超出清理最老的已结束 job）
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 每个 job 输出上限 2MB，超出丢最老的
const MAX_BG_RETURN_CHARS = 16_000;       // 单次 get_terminal_output 返回文本上限，避免撑爆上下文
const jobs = new Map<string, Job>();
let seq = 0;

function openJobLog(id: string): { logPath?: string; logStream?: WriteStream } {
  try {
    const dir = path.join(DATA_DIR, 'logs', 'bg-jobs');
    mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, `${id}.log`);
    const logStream = createWriteStream(logPath, { flags: 'a', encoding: 'utf-8' });
    logStream.on('error', () => { /* 磁盘异常时不阻塞后台任务执行 */ });
    return { logPath, logStream };
  } catch {
    return {};
  }
}

export const BG_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'get_terminal_output',
    description: 'Read output of a background command started by run_command(background=true). Returns new output since last read plus job status. Wait with wait_seconds (max 30; returns immediately once new output arrives or the job exits) instead of adding sleep or polling in short 5-8s loops. Pass tail_lines (e.g. 80) to re-read the last N lines of a job even after it has exited, instead of re-running the same slow build/test command. Do not claim completion until status is exited with a success code; on failure read the error (or the saved logPath) and change approach.',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id returned by run_command' },
        wait_seconds: { type: 'number', description: 'Optional: wait up to N seconds (max 30) for new output or job exit before returning. Default 0' },
        tail_lines: { type: 'number', description: 'Optional: return the last N lines of the full job output (1-500), useful for inspecting errors after a job exits without re-running it' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'kill_job',
    description: 'Terminate a background or daemon job started by run_command (SIGTERM, then SIGKILL after 3s). Always prefer kill_job over raw kill/lsof commands so you never kill an unrelated process.',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id to kill' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'list_jobs',
    description: 'List background and daemon command jobs with job_id, PID, status, runtime and command line.',
    parameters: { type: 'object', properties: { summary: { type: 'string', description: '用简体中文简述目的，20字以内' } } },
  },
];

export const BG_TOOL_NAMES = new Set(['get_terminal_output', 'kill_job', 'list_jobs']);

function pushChunk(job: Job, text: string) {
  job.chunks.push(text);
  job.bytes += Buffer.byteLength(text);
  job.logStream?.write(text);
  while (job.bytes > MAX_OUTPUT_BYTES && job.chunks.length > 1) {
    job.bytes -= Buffer.byteLength(job.chunks.shift()!);
    if (job.readCursor > 0) job.readCursor--;
  }
}

function evictOldJobs() {
  if (jobs.size <= MAX_JOBS) return;
  const finished = [...jobs.values()].filter((j) => j.status !== 'running')
    .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
  for (const j of finished) {
    if (jobs.size <= MAX_JOBS) break;
    jobs.delete(j.id);
  }
}

/** 启动后台命令。cwd 由调用方固定（工作区）。daemon=true 时不绑单轮 abort，跨轮持续存活。 */
export function startBackgroundJob(
  cmd: string,
  cwd: string,
  signal?: AbortSignal,
  opts?: { daemon?: boolean },
): string {
  evictOldJobs();
  const daemon = opts?.daemon === true;
  const id = `job-${++seq}-${Date.now().toString(36)}`;
  // POSIX 用 detached 当进程组 leader 便于 kill(-pid)；
  // Windows 走 PowerShell UTF-8 EncodedCommand（避免 cmd.exe CP936 乱码），不开 detached 且设 windowsHide 避免弹黑框
  const env = buildShellEnv();
  const proc = process.platform === 'win32'
    ? (() => {
        const ps = buildWindowsPowerShellSpawn(cmd);
        return spawn(ps.file, ps.args, {
          shell: false, cwd, env,
          detached: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      })()
    : spawn(cmd, {
        shell: true, cwd, env,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
  const { logPath, logStream } = openJobLog(id);
  const job: Job = {
    id, cmd, cwd, proc, daemon, chunks: [], bytes: 0,
    status: 'running', exitCode: null, startedAt: Date.now(), readCursor: 0,
    logPath, logStream,
  };
  proc.stdout?.on('data', (d: Buffer) => pushChunk(job, decodeProcessOutput(d)));
  proc.stderr?.on('data', (d: Buffer) => pushChunk(job, '[stderr] ' + decodeProcessOutput(d)));
  const finishJob = (status: 'exited' | 'killed', code: number | null) => {
    if (job.status !== 'killed') job.status = status;
    if (job.exitCode === null && code !== null) job.exitCode = code;
    if (!job.endedAt) job.endedAt = Date.now();
    job.logStream?.end();
    job.logStream = undefined;
  };
  proc.on('exit', (code, sig) => {
    finishJob('exited', code ?? (sig ? -1 : 0));
  });
  // 个别平台/子进程异常退出时 exit 可能早于 stdio 关闭或漏掉信号码，close 作为兜底收敛终态
  proc.on('close', (code, sig) => {
    if (job.status === 'running' || !job.endedAt) {
      finishJob('exited', code ?? (sig ? -1 : 0));
    }
  });
  proc.on('error', (e) => {
    pushChunk(job, `[spawn error] ${e.message}`);
    finishJob('exited', -1);
  });
  jobs.set(id, job);
  // 普通批处理后台任务：用户在对话里点停止 → 本轮 signal abort 时跟着终止。
  // 常驻服务（daemon=true）：跨轮提供服务，不随单轮停止被误杀，由 kill_job 或应用退出清理。
  if (signal && !daemon) {
    const onAbort = () => {
      markJobKilled(job);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const pidInfo = proc.pid ? ` (pid=${proc.pid})` : '';
  const modeLabel = daemon ? '常驻服务已启动' : '后台任务已启动';
  const logInfo = logPath ? `\nlog: ${logPath}` : '';
  return `${modeLabel}: ${id}${pidInfo}\ncmd: ${cmd}\ncwd: ${cwd}${logInfo}\n用 get_terminal_output(job_id="${id}", wait_seconds=20) 查看输出，kill_job(job_id="${id}") 终止。`;
}

function jobHeader(j: Job): string {
  const secs = ((j.endedAt || Date.now()) - j.startedAt) / 1000;
  const pid = j.proc.pid ? ` · pid=${j.proc.pid}` : '';
  const tag = j.daemon ? ' · daemon' : '';
  return `[${j.id}] ${j.status}${j.exitCode !== null ? ` (exit=${j.exitCode})` : ''}${pid}${tag} · ${secs.toFixed(1)}s · ${j.cmd}`;
}

/** 跨平台杀整棵进程树：Windows 走 taskkill /T /F，POSIX 走负 PID 进程组 */
export function killProcessTree(pid: number, sig: NodeJS.Signals = 'SIGTERM'): void {
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch { /* 已退出 */ }
    return;
  }
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* 已退出 */ } }
}

function killTree(proc: ChildProcess, sig: NodeJS.Signals): void {
  if (!proc.pid) return;
  killProcessTree(proc.pid, sig);
}

export const MAX_WAIT_SECONDS = 30;
const MAX_TAIL_LINES = 500;

function trimBgOutput(text: string, logPath?: string): string {
  if (text.length <= MAX_BG_RETURN_CHARS) return text;
  const head = text.slice(0, 3000);
  const tail = text.slice(-11000);
  const logHint = logPath ? `完整日志已保存：${logPath}（可用 read_log / read_file 或 get_terminal_output(tail_lines=...) 查看）` : '可用 get_terminal_output(tail_lines=...) 查看尾部';
  return `${head}\n\n…[中间省略 ${text.length - 14000} 字；${logHint}]…\n\n${tail}`;
}

async function getOutput(
  args: Record<string, unknown>,
  signal?: AbortSignal,
  onProgress?: (progress: ToolProgress) => void,
): Promise<string> {
  const j = jobs.get(String(args.job_id));
  if (!j) return `没有这个 job（可能已被清理）。用 list_jobs 看现存任务。`;
  const rawTail = Number(args.tail_lines);
  const tailLines = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(MAX_TAIL_LINES, Math.floor(rawTail)) : 0;

  if (tailLines > 0) {
    const full = j.chunks.join('');
    if (!full) {
      return `${jobHeader(j)}\n（该任务尚无任何输出${j.logPath ? `；日志路径：${j.logPath}` : ''}）`;
    }
    const lines = full.split(/\r?\n/);
    const sliced = lines.slice(-tailLines).join('\n');
    const logNote = j.logPath ? `\n[完整日志：${j.logPath}]` : '';
    return `${jobHeader(j)}\n${trimBgOutput(sliced, j.logPath)}${logNote}`;
  }

  const wait = Math.min(MAX_WAIT_SECONDS, Math.max(0, Number(args.wait_seconds) || 0));
  let waited = 0;
  if (wait > 0 && j.readCursor >= j.chunks.length && j.status === 'running') {
    const t0 = Date.now();
    let lastSec = -1;
    onProgress?.({ current: 0, total: wait, label: '等待后台输出' });
    while (Date.now() - t0 < wait * 1000 && j.readCursor >= j.chunks.length && j.status === 'running') {
      if (signal?.aborted) return `${jobHeader(j)}\n（等待已被取消）`;
      await new Promise((r) => setTimeout(r, 250));
      waited = Math.floor((Date.now() - t0) / 1000);
      if (waited > lastSec) {
        lastSec = waited;
        onProgress?.({ current: waited, total: wait, label: '等待后台输出' });
      }
    }
  }
  const fresh = j.chunks.slice(j.readCursor).join('');
  j.readCursor = j.chunks.length;
  if (fresh) {
    const logNote = j.status !== 'running' && j.logPath ? `\n[完整日志：${j.logPath}]` : '';
    return `${jobHeader(j)}\n${trimBgOutput(fresh, j.logPath)}${logNote}`;
  }
  if (j.status !== 'running') {
    const replayHint = j.chunks.length > 0
      ? `（任务已结束，自上次读取后无新输出。可用 get_terminal_output(job_id="${j.id}", tail_lines=80) 回看历史输出${j.logPath ? `，或读完整日志：${j.logPath}` : ''}，无需重跑命令）`
      : `（任务已结束且无输出${j.logPath ? `；日志路径：${j.logPath}` : ''}）`;
    return `${jobHeader(j)}\n${replayHint}`;
  }
  const idleHint = waited > 0 ? `（等待 ${waited}s 后仍无新输出，可稍后再查）` : '（自上次读取后无新输出）';
  return `${jobHeader(j)}\n${idleHint}`;
}

/** 兜底核对子进程真实退出态，避免进程已结束但事件未回写导致前端一直显示运行中 */
function reconcileJobStatus(j: Job): void {
  if (j.status !== 'running') return;
  if (j.proc.exitCode !== null || j.proc.signalCode !== null) {
    j.status = 'exited';
    j.exitCode = j.proc.exitCode ?? (j.proc.signalCode ? -1 : 0);
    if (!j.endedAt) j.endedAt = Date.now();
    j.logStream?.end();
    j.logStream = undefined;
  }
}

/** 统一标记任务已终止并立即写入 endedAt，避免进程已死或 exit 未及时到达时永远卡在无终态时间 */
function markJobKilled(j: Job): boolean {
  reconcileJobStatus(j);
  if (j.status !== 'running') return false;
  j.status = 'killed';
  if (!j.endedAt) j.endedAt = Date.now();
  j.logStream?.end();
  j.logStream = undefined;
  killTree(j.proc, 'SIGTERM');
  setTimeout(() => { if (j.exitCode === null) killTree(j.proc, 'SIGKILL'); }, 3000).unref();
  return true;
}

async function killJob(args: Record<string, unknown>): Promise<string> {
  const j = jobs.get(String(args.job_id));
  if (!j) return `没有这个 job: ${args.job_id}`;
  if (!markJobKilled(j)) return `${jobHeader(j)}\n任务已结束，无需终止。`;
  return `已发送终止信号: ${jobHeader(j)}`;
}

function listJobs(): string {
  if (!jobs.size) return '（没有后台任务）';
  return [...jobs.values()].map((j) => {
    reconcileJobStatus(j);
    return jobHeader(j);
  }).join('\n');
}

/** 返回当前仍在运行的常驻服务摘要（供会话交接单确定性提取，避免新会话重复起服务撞端口） */
export function getRunningDaemons(): string[] {
  return [...jobs.values()]
    .filter((j) => j.daemon && j.status === 'running')
    .map((j) => `${j.id}${j.proc.pid ? ` (pid=${j.proc.pid})` : ''}: ${j.cmd}`);
}

export async function executeBgTool(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  onProgress?: (progress: ToolProgress) => void,
): Promise<string> {
  if (name === 'get_terminal_output') return getOutput(args, signal, onProgress);
  if (name === 'kill_job') return killJob(args);
  if (name === 'list_jobs') return listJobs();
  throw new Error(`Unknown bg tool: ${name}`);
}

/** server 退出时清理所有还在跑的后台任务，不留孤儿 */
export function killAllJobs(): void {
  for (const j of jobs.values()) {
    reconcileJobStatus(j);
    if (j.status === 'running') {
      j.status = 'killed';
      if (!j.endedAt) j.endedAt = Date.now();
      j.logStream?.end();
      j.logStream = undefined;
      killTree(j.proc, 'SIGKILL');
    }
  }
}

/** 前端展示用的 job 快照（不含进程句柄和输出缓冲，可 JSON 序列化） */
export interface BgJobView {
  id: string;
  cmd: string;
  cwd: string;
  daemon: boolean;
  status: 'running' | 'exited' | 'killed';
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
}

/** 顶栏「后台任务」徽标的数据源 */
export function jobViews(): BgJobView[] {
  return [...jobs.values()].map((j) => {
    reconcileJobStatus(j);
    return {
      id: j.id, cmd: j.cmd, cwd: j.cwd, daemon: !!j.daemon,
      status: j.status, exitCode: j.exitCode, startedAt: j.startedAt, endedAt: j.endedAt ?? null,
    };
  });
}

/** 前端面板的「终止」按钮：和 kill_job 工具同一套逻辑 */
export function killJobById(id: string): boolean {
  const j = jobs.get(id);
  if (!j) return false;
  return markJobKilled(j);
}
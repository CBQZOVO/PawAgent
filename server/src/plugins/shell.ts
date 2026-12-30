import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import type { ToolProgress } from '@paw/shared';
import { redactSecrets, withShellCredentials } from '../credentials.js';
import { BG_TOOL_SCHEMAS, buildShellEnv, executeBgTool, killProcessTree, startBackgroundJob } from '../tools/background.js';
import { buildWindowsPowerShellSpawn, decodeProcessOutput } from '../tools/win-shell.js';
import { RUN_PYTHON_SCHEMA, executeRunPython } from '../tools/python.js';
import { RUN_POWERSHELL_SCHEMA, executeRunPowerShell } from '../tools/powershell.js';
import { DB_SCHEMA_SCHEMA, SQL_QUERY_SCHEMA, executeDbSchema, executeSqlQuery } from '../tools/sql.js';
import { spillLargeOutput } from '../tools/output-guard.js';
import { getWorkspaceRoot } from '../workspace.js';
import type { ServerToolExecCtx } from './types.js';

type RunOptions = {
  cwd: string;
  timeout: number;
  signal?: AbortSignal;
  onProgress?: (progress: ToolProgress) => void;
  env?: NodeJS.ProcessEnv;
  input?: string;
};

/** 跑前台命令：独立进程组 + 整组杀，避免停止后孙进程残留成孤儿 */
function runProcess(file: string, args: string[] | null, opts: RunOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const hasInput = opts.input !== undefined;
    const child = spawn(file, args ?? [], {
      shell: args === null, cwd: opts.cwd, env: opts.env ? { ...buildShellEnv(), ...opts.env } : buildShellEnv(),
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (hasInput && child.stdin) {
      child.stdin.on('error', () => { /* 子进程提前退出时的 EPIPE 忽略，由 close 退出码报错 */ });
      child.stdin.end(opts.input, 'utf-8');
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let progressTimer: ReturnType<typeof setInterval> | undefined;
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      killProcessTree(child.pid, sig);
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (progressTimer) clearInterval(progressTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const finishWithCode = (code: number | null) => settle(() => {
      const out = decodeProcessOutput(Buffer.concat(outChunks));
      const err = decodeProcessOutput(Buffer.concat(errChunks));
      if (code === 0) {
        resolve({ stdout: out, stderr: err });
        return;
      }
      // 非零退出时必须同时保留 stdout 与 stderr：原先 `err || out` 在 stderr 有一行告警时会把整段 stdout 探测结果丢光
      const combined = [out.trim(), err.trim() ? `[stderr]\n${err.trim()}` : ''].filter(Boolean).join('\n');
      const trimmed = combined.length > 6000
        ? combined.slice(0, 4500) + '\n…[中间省略]…\n' + combined.slice(-1500)
        : combined;
      reject(new Error((trimmed ? trimmed + '\n' : '') + `[退出码 ${code}]`));
    });
    const onAbort = () => {
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 800);
      settle(() => reject(new Error('命令已被取消')));
    };

    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener('abort', onAbort);
    timer = setTimeout(() => {
      killGroup('SIGKILL');
      // 超时错误必须带恢复路径：2026-12-03 会话里 19 次 run_command 失败全是默认 30s 到点，
      // 模型不知道 timeout_ms 可调、也不知道该改后台，只能换个写法硬顶（find 扫 jar 尤其容易踩）。
      settle(() => reject(new Error(
        `命令超时（${opts.timeout}ms）已被终止。命令本身可能没跑完，按下面任一方式重试，不要原样重跑：\n`
        + '1) 预计更慢时传更大的 timeout_ms（上限 300000，即 5 分钟）\n'
        + '2) 批处理/长任务用 background=true 立即返回 job_id，再用 get_terminal_output(wait_seconds) 轮询\n'
        + '3) 常驻服务用 daemon=true\n'
        + '4) 缩小范围：先 list_dir/search_file 定位，再用 read_file 精读，别用 find/grep 扫整棵目录树',
      )));
    }, opts.timeout);
    if (opts.onProgress) {
      const started = Date.now();
      progressTimer = setInterval(() => {
        opts.onProgress?.({
          current: Math.floor((Date.now() - started) / 1000),
          total: Math.ceil(opts.timeout / 1000),
          label: '命令执行中',
        });
      }, 5000);
      progressTimer.unref?.();
    }

    child.stdout?.on('data', (d: Buffer) => {
      if (outBytes < 4e6) { outChunks.push(d); outBytes += d.length; }
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (errBytes < 4e6) { errChunks.push(d); errBytes += d.length; }
    });
    child.on('error', (e) => settle(() => reject(e)));
    child.on('exit', (code) => {
      exitDrainTimer = setTimeout(() => finishWithCode(code), 200);
      exitDrainTimer.unref?.();
    });
    child.on('close', (code) => finishWithCode(code));
  });
}

export function runShell(cmd: string, opts: RunOptions): Promise<{ stdout: string; stderr: string }> {
  if (process.platform === 'win32') {
    const ps = buildWindowsPowerShellSpawn(cmd);
    return runProcess(ps.file, ps.args, opts);
  }
  return runProcess(cmd, null, opts);
}

/** 结构化插件工具用 argv 数组执行，避免把用户参数拼进 shell 造成命令注入 */
export function runCli(argv: string[], opts: RunOptions): Promise<{ stdout: string; stderr: string }> {
  if (!argv.length) return Promise.reject(new Error('缺少可执行命令'));
  return runProcess(argv[0], argv.slice(1), opts);
}

/** 拦截无界全盘根目录扫描（如 `find / -path ...`），避免必超时的无效全盘遍历 */
export function checkUnsafeRootScan(cmd: string): string | null {
  const s = cmd.trim();
  if (!/(?:^|[;&|\n]\s*)find\s+\/(?:\s|$)/.test(s)) return null;
  if (/-maxdepth\s+[1-3]\b/.test(s)) return null;
  return '禁止用 `find /` 全盘扫描根目录（极易 30s 超时且拖慢系统）；请缩小到具体目录（如工作区、`~/.m2/repository`）或使用 search_file / jar_explore。';
}

export const RUN_COMMAND_SCHEMA: ToolSchema = {
  name: 'run_command',
  description: 'Run a shell command in the current workspace directory. Use only for real shell commands (git/build/test/system). For file discovery or reading use list_dir/search_file/search_content/read_file instead of ls/find/grep/cat (NEVER run `find /`); for Python scripts use run_python; for database queries (psql/mysql/sqlite3, local or in Docker) use sql_query/db_schema instead. Default timeout 30s (max 300s via timeout_ms). For batch commands >30s (mvn/gradle/builds/tests/downloads), set background=true and poll with get_terminal_output(wait_seconds=20..30) — do NOT pipe builds through `| tail` or `| grep | head` (it buffers output, hides real errors, and masks non-zero exit codes as 0); use get_terminal_output(tail_lines=80) or the saved log file to inspect errors without re-running. For persistent servers/services (uvicorn, pnpm dev, mock APIs), set daemon=true (survives turn stop; do NOT use nohup ... & in foreground) and stop with kill_job(job_id). Never kill PIDs from `lsof -ti:<port>` without `-sTCP:LISTEN` (it includes client connections and will kill callers!). Multi-line scripts should be written to a file with write_file, not crammed into shell quotes.',
  parameters: {
    type: 'object',
    properties: {
      cmd: { type: 'string', description: 'Shell command to run' },
      background: { type: 'boolean', description: 'Run batch job in background and return job_id immediately (aborted if user stops the turn)' },
      daemon: { type: 'boolean', description: 'Start a persistent background server/service that survives across turns until kill_job(job_id) is called' },
      credentials: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional credential codes from list_credentials (env/tls/custom/docker_registry) to inject into foreground command env; outputs are automatically redacted',
      },
      timeout_ms: { type: 'number', description: 'Foreground timeout in ms (default 30000, max 300000)' },
      summary: { type: 'string', description: '用简体中文简述要执行什么，25字以内' },
    },
    required: ['cmd'],
  },
};

export const shellPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'shell',
  tools: [
    {
      schema: RUN_COMMAND_SCHEMA,
      meta: { mutating: true, prunable: true },
      execute: async (args, id, ctx) => {
        const wsRoot = ctx.workspace === undefined ? await getWorkspaceRoot() : ctx.workspace;
        const cmdStr = String(args.cmd);
        const rootScanErr = checkUnsafeRootScan(cmdStr);
        if (rootScanErr) throw new Error(rootScanErr);
        const credCodes = Array.isArray(args.credentials)
          ? args.credentials.filter((v): v is string => typeof v === 'string' && !!v.trim())
          : [];
        if (args.background === true || args.daemon === true) {
          if (credCodes.length > 0) {
            throw new Error('携带 credentials 注入时不支持 background/daemon 后台模式，请在前台执行');
          }
          return startBackgroundJob(cmdStr, wsRoot || homedir(), ctx.signal, { daemon: args.daemon === true });
        }
        const timeout = Math.min(300000, Math.max(1000, Number(args.timeout_ms) || 30000));
        if (/<omitted(?:\s+\d+\s+(?:chars|items))?>|…\s*\[已省略\s*\d+\s*字\]/.test(cmdStr)) {
          throw new Error('cmd 中包含历史压缩占位符（<omitted ...> / … [已省略]），不能原样复制执行，请写出完整的 shell 命令');
        }
        return withShellCredentials(credCodes, 'shell', async ({ env: credEnv, secretsToRedact }) => {
          let stdout = '';
          let stderr = '';
          try {
            const res = await runShell(cmdStr, {
              timeout, cwd: wsRoot || homedir(), signal: ctx.signal,
              env: Object.keys(credEnv).length > 0 ? credEnv : undefined,
              onProgress: (progress) => ctx.emit({ type: 'tool_progress', id, name: 'run_command', progress }),
            });
            stdout = res.stdout;
            stderr = res.stderr;
          } catch (e) {
            if (secretsToRedact.length > 0) {
              throw new Error(redactSecrets((e as Error).message || String(e), secretsToRedact));
            }
            throw e;
          }
          const daemonHint = /\bnohup\b[\s\S]*&/.test(cmdStr)
            ? '\n[提示：常驻服务请优先用 run_command(daemon=true) 启动，便于通过 list_jobs / kill_job 管理且不会被轮次超时误杀]'
            : '';
          const sqlHint = /\b(psql|mysql|sqlite3)\b/.test(cmdStr)
            ? '\n[提示：数据库读写请优先用 sql_query（原生支持 credential、docker_container、sql_file 执行超长 SQL 与交互式结果表格）]'
            : '';
          const logHint = /\b(tail|head)\b[^\n]*\.(log|out)\b/i.test(cmdStr)
            ? '\n[提示：查看服务日志请优先用 read_log（支持尾部高效读取、级别/正则/时间过滤与多行异常堆栈聚合）]'
            : '';
          const buildPipeHint = /\b(mvn|mvnw|gradle|gradlew|pnpm|npm|pytest|cargo|go\s+test)\b[\s\S]*\|\s*(tail|head|grep)\b/i.test(cmdStr)
            ? '\n[提示：构建/测试命令请勿套 `| tail` / `| grep | head`，否则会吞掉非零退出码并截断报错上下文；长构建请用 background=true 跑原命令后用 get_terminal_output(wait_seconds=25, tail_lines=80) 查看]'
            : '';
          const rawOut = stdout + (stderr ? '\n[stderr]\n' + stderr : '') + daemonHint + sqlHint + logHint + buildPipeHint;
          const safeOut = secretsToRedact.length > 0 ? redactSecrets(rawOut, secretsToRedact) : rawOut;
          return spillLargeOutput(safeOut, { toolName: 'run_command' });
        });
      },
    },
    {
      schema: RUN_PYTHON_SCHEMA,
      meta: { mutating: true, prunable: true },
      execute: async (args, id, ctx) => {
        const out = await executeRunPython(args, {
          workspace: ctx.workspace,
          signal: ctx.signal,
          onProgress: (progress) => ctx.emit({ type: 'tool_progress', id, name: 'run_python', progress }),
          runCli,
        });
        return spillLargeOutput(out, { toolName: 'run_python' });
      },
    },
    {
      schema: RUN_POWERSHELL_SCHEMA,
      meta: { mutating: true, prunable: true },
      execute: async (args, id, ctx) => {
        const out = await executeRunPowerShell(args, {
          workspace: ctx.workspace,
          signal: ctx.signal,
          onProgress: (progress) => ctx.emit({ type: 'tool_progress', id, name: 'run_powershell', progress }),
          runCli,
        });
        return spillLargeOutput(out, { toolName: 'run_powershell' });
      },
    },
    {
      schema: DB_SCHEMA_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const wsRoot = ctx.workspace === undefined ? await getWorkspaceRoot() : ctx.workspace;
        return executeDbSchema(args, {
          cwd: wsRoot || homedir(),
          signal: ctx.signal,
          onProgress: (progress) => ctx.emit({ type: 'tool_progress', id, name: 'db_schema', progress }),
          runCli,
        });
      },
    },
    {
      schema: SQL_QUERY_SCHEMA,
      meta: { mutating: true, prunable: true },
      execute: async (args, id, ctx) => {
        const wsRoot = ctx.workspace === undefined ? await getWorkspaceRoot() : ctx.workspace;
        return executeSqlQuery(args, {
          cwd: wsRoot || homedir(),
          signal: ctx.signal,
          onProgress: (progress) => ctx.emit({ type: 'tool_progress', id, name: 'sql_query', progress }),
          runCli,
        });
      },
    },
    ...BG_TOOL_SCHEMAS.map((schema) => ({
      schema,
      meta: {
        readOnly: schema.name === 'list_jobs' || schema.name === 'get_terminal_output',
        mutating: schema.name === 'kill_job',
        prunable: schema.name === 'get_terminal_output',
      },
      execute: (args: Record<string, unknown>, id: string, ctx: ServerToolExecCtx) =>
        executeBgTool(schema.name, args, ctx.signal, (progress) =>
          ctx.emit({ type: 'tool_progress', id, name: schema.name, progress })),
    })),
  ],
};

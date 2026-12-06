// Docker/K8s 内置插件共用：参数校验、工作区路径校验、子进程调用。
// 所有 CLI 参数都走 argv 数组（不经 shell），避免用户参数拼进命令造成注入。
import path from 'node:path';
import { redactSecrets } from '../credentials.js';
import { resolveBin } from '../tools/background.js';
import { getWorkspaceRoot } from '../workspace.js';
import { runCli } from './shell.js';
import type { ServerToolExecCtx } from './types.js';

/** 容器名、镜像名、namespace、service 名等通用标识 */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/;
/** Kubernetes 资源类型：deployments.apps、pods、svc 等 */
export const RESOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9_./-]*$/;

export function reqStr(args: Record<string, unknown>, key: string, label: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`缺少 ${label}`);
  return v.trim();
}

export function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function optNum(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const v = args[key];
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function checkPattern(v: string, label: string, re: RegExp = NAME_RE): string {
  if (!re.test(v)) throw new Error(`${label} 不合法：${v}`);
  return v;
}

/** 文件必须在工作区内，返回绝对路径给 CLI 使用 */
export function workspaceFile(v: string, cwd: string, label = '文件'): string {
  if (path.isAbsolute(v)) throw new Error(`${label}必须是工作区内相对路径：${v}`);
  const abs = path.resolve(cwd, v);
  const rel = path.relative(cwd, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${label}越界：${v}`);
  return abs;
}

/** 容器/Pod 内排障常用只读命令；刻意不含 sh/bash/python/node 等解释器与可写文本工具。 */
const READONLY_EXEC_BINS = new Set([
  'pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'which', 'whoami', 'uname',
  'basename', 'dirname', 'realpath', 'du', 'df', 'diff', 'nl', 'grep', 'egrep', 'fgrep', 'cut', 'tr', 'jq',
  'ps', 'top', 'htop', 'free', 'uptime', 'hostname', 'id', 'date', 'env', 'printenv',
  'ip', 'ifconfig', 'netstat', 'ss', 'ping', 'ping6', 'traceroute', 'nslookup', 'dig', 'lsof', 'mount', 'find',
]);
const SQL_CLIENT_BINS = new Set(['psql', 'mysql']);
const READONLY_SQL = /^(?:select|show|describe|desc|explain|with)\b/i;

function isReadOnlySql(sql: string): boolean {
  const s = sql.trim();
  return READONLY_SQL.test(s) && !s.replace(/;\s*$/, '').includes(';');
}

function isReadOnlySqlClientArgs(argv: string[]): boolean {
  let sql = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-c' || a === '--command' || a === '-e' || a === '--execute') {
      sql = argv[++i] ?? '';
      continue;
    }
    if (a === '-f' || a === '--file' || a.startsWith('\\') || /[;&|`<>$]/.test(a)) return false;
  }
  return !!sql && isReadOnlySql(sql);
}

/** 静态判定容器/Pod exec 参数是否为纯只读排障命令 */
export function isReadOnlyExecArgs(args: Record<string, unknown>): boolean {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command || /[\0\r\n]/.test(command)) return false;
  const extra = Array.isArray(args.args) ? args.args : [];
  if (!extra.every((v): v is string => typeof v === 'string' && !/[\0\r\n]/.test(v))) return false;
  const argv = [command, ...extra];
  const bin = command.split('/').pop() ?? command;
  if (SQL_CLIENT_BINS.has(bin)) return isReadOnlySqlClientArgs(argv.slice(1));
  if (bin === 'curl') {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === '-X' || a === '--request') {
        const method = (argv[++i] ?? '').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') return false;
      } else if (/^(-d|--data|--data-binary|--json|-o|--output|-O|--remote-name|-T|--upload-file|-F|--form)$/.test(a)) {
        return false;
      }
    }
    return true;
  }
  if (bin === 'find' && argv.slice(1).some((a) => /^(-exec|-execdir|-ok|-okdir|-delete|-fprint|-fprint0|-fprintf|-fls)$/.test(a))) {
    return false;
  }
  return READONLY_EXEC_BINS.has(bin);
}

export function isReadOnlyDockerManageArgs(args: Record<string, unknown>): boolean {
  return args.action === 'pull' || (args.action === 'exec' && isReadOnlyExecArgs(args));
}

/** kubectl cp 源为 pod:path 且目标为本地路径时集群侧只读 */
export function isReadOnlyK8sCpArgs(args: Record<string, unknown>): boolean {
  const from = typeof args.from === 'string' ? args.from.trim() : '';
  const to = typeof args.to === 'string' ? args.to.trim() : '';
  return /^(?:[^/\s:]+\/)?[^/\s:]+:.+$/.test(from) && !!to && !to.includes(':');
}

export async function execCli(
  argv: string[],
  id: string,
  ctx: ServerToolExecCtx,
  toolName: string,
  timeout = 60000,
  opts?: { env?: NodeJS.ProcessEnv; redact?: readonly string[] },
): Promise<string> {
  const cwd = ctx.workspace || await getWorkspaceRoot() || process.cwd();
  const redact = opts?.redact ?? [];
  try {
    const { stdout, stderr } = await runCli([resolveBin(argv[0]), ...argv.slice(1)], {
      cwd,
      timeout,
      signal: ctx.signal,
      onProgress: (progress) => ctx.emit({ type: 'tool_progress', id, name: toolName, progress }),
      env: opts?.env,
    });
    const out = stdout + (stderr ? `\n[stderr]\n${stderr}` : '');
    return redact.length > 0 ? redactSecrets(out, redact) : out;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') throw new Error(`未找到 ${argv[0]}，请先安装并确保它在 PATH 中`);
    if (redact.length > 0) {
      throw new Error(redactSecrets(err.message || String(e), redact));
    }
    throw e;
  }
}

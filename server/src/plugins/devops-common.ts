// Docker/K8s 内置插件共用：参数校验、工作区路径校验、子进程调用。
// 所有 CLI 参数都走 argv 数组（不经 shell），避免用户参数拼进命令造成注入。
import path from 'node:path';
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

export async function execCli(
  argv: string[], id: string, ctx: ServerToolExecCtx, toolName: string, timeout = 60000,
): Promise<string> {
  const cwd = ctx.workspace || await getWorkspaceRoot() || process.cwd();
  try {
    const { stdout, stderr } = await runCli([resolveBin(argv[0]), ...argv.slice(1)], {
      cwd,
      timeout,
      signal: ctx.signal,
      onProgress: (progress) => ctx.emit({ type: 'tool_progress', id, name: toolName, progress }),
    });
    return stdout + (stderr ? `\n[stderr]\n${stderr}` : '');
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') throw new Error(`未找到 ${argv[0]}，请先安装并确保它在 PATH 中`);
    throw e;
  }
}

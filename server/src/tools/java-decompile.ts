// Java 只读反编译工具：java_decompile。
// 默认 mode=source：用随插件内置的 CFR 输出 Java 源码；mode=bytecode 走本机 JDK javap。
// CFR 来源 https://github.com/mstrobel/cfr （MIT），jar 放在 server/vendor/，随包分发。
// 子进程走 execFile（不经 shell），避免命令注入。
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ToolSchema } from '@paw/shared';
import { getWorkspaceRoot, resolveToolPath } from '../workspace.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
// 开发态 server/src/tools → server/vendor；打包态 server/dist/tools → server/vendor
const CFR_JAR = path.resolve(HERE, '../../vendor/cfr-0.152.jar');
const DEFAULT_LINES = 400;
const MAX_LINES = 2000;
const EXEC_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 8 * 1024 * 1024;

export const JAVA_DECOMPILE_SCHEMA: ToolSchema = {
  name: 'java_decompile',
  description: 'Read/decompile Java files read-only. ALWAYS prefer default mode=source (decompiles to clean Java source code via bundled CFR, no extra download). Only use mode=bytecode (JDK javap) as a fallback when CFR fails or when the user explicitly asks for JVM bytecode instructions. Pass a .class file path to decompile it; pass a .jar path with no class to list entries, then pass class (e.g. com.example.Foo or com/example/Foo.class) to decompile a class from that jar. Requires a JDK installed (java/javap/jar resolved from PATH, JAVA_HOME or standard install dirs).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to a .class file or .jar archive (absolute, or relative to workspace root)' },
      class: { type: 'string', description: 'For .jar only: fully qualified class name or entry path, e.g. com.example.Foo or com/example/Foo.class. Omit to list jar entries' },
      mode: { type: 'string', enum: ['source', 'bytecode'], description: 'source (default, strongly preferred): decompile to readable Java source via bundled CFR. bytecode: JDK javap disassembly — ONLY use when CFR fails or user explicitly requests bytecode' },
      filter: { type: 'string', description: 'For jar entry listing only: case-insensitive substring to filter entry names' },
      signatures_only: { type: 'boolean', description: 'bytecode mode only: show class/field/method signatures without instructions (default false)' },
      verbose: { type: 'boolean', description: 'bytecode mode only: include constant pool, flags and line number tables (javap -v)' },
      offset: { type: 'number', description: 'Output line offset for pagination (default 0)' },
      limit: { type: 'number', description: 'Max output lines (default 400, max 2000)' },
      summary: { type: 'string', description: '用简体中文简述本次调用的目的，20字以内' },
    },
    required: ['path'],
  },
};

async function isFile(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

/** 打包后的桌面 app PATH 里可能没有 JDK，依次查 PATH / JAVA_HOME / 标准安装目录。 */
async function findJdkBin(name: 'java' | 'javap' | 'jar'): Promise<string> {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (await isFile(candidate)) return candidate;
  }
  if (process.env.JAVA_HOME) {
    const candidate = path.join(process.env.JAVA_HOME, 'bin', exe);
    if (await isFile(candidate)) return candidate;
  }
  const roots = process.platform === 'darwin'
    ? ['/Library/Java/JavaVirtualMachines', path.join(os.homedir(), 'Library/Java/JavaVirtualMachines')]
    : process.platform === 'linux' ? ['/usr/lib/jvm', '/opt/java'] : [];
  for (const root of roots) {
    let names: string[] = [];
    try { names = await readdir(root); } catch { continue; }
    for (const n of names) {
      const mac = path.join(root, n, 'Contents', 'Home', 'bin', exe);
      if (await isFile(mac)) return mac;
      const linux = path.join(root, n, 'bin', exe);
      if (await isFile(linux)) return linux;
    }
  }
  throw new Error(`找不到 JDK 的 ${name} 命令：请安装 JDK，或把 JAVA_HOME 指向 JDK 根目录`);
}

/** .class 路径 / jar 内部路径统一成全限定类名。 */
function normalizeClassName(raw: string): string {
  let s = raw.trim();
  if (s.endsWith('.class')) s = s.slice(0, -'.class'.length);
  s = s.replace(/^\/+/, '').replace(/\\/g, '/').replace(/\//g, '.');
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(s)) {
    throw new Error(`类名不合法：${raw}（示例：com.example.Foo 或 com/example/Foo.class）`);
  }
  return s;
}

/** CFR 的 --jarfilter 用正则匹配类全名；顺带把该类及其内部类一起反编译。 */
function cfrJarFilter(cls: string): string {
  return `^${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\$.*)?$`;
}

async function run(exe: string, cmdArgs: string[], signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error('反编译已取消');
  try {
    const { stdout, stderr } = await execFileAsync(exe, cmdArgs, {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      signal,
    });
    return stdout + (stderr.trim() ? `\n[反编译提示] ${stderr.trim()}` : '');
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    if (signal?.aborted) throw new Error('反编译已取消');
    const detail = (err.stderr || err.stdout || err.message || '').trim();
    throw new Error(`${path.basename(exe)} 执行失败：${detail.slice(0, 800) || '未知错误'}`);
  }
}

/** 源码级反编译：jar 用 --jarfilter 锁定单个类，独立 class 直接交给 CFR。 */
async function runCfr(target: string, cls: string | null, signal?: AbortSignal): Promise<string> {
  if (!await isFile(CFR_JAR)) {
    throw new Error(`内置 CFR 缺失：${CFR_JAR}（请检查安装包是否完整）`);
  }
  const java = await findJdkBin('java');
  const args = cls ? ['-jar', CFR_JAR, target, '--jarfilter', cfrJarFilter(cls)] : ['-jar', CFR_JAR, target];
  try {
    return await run(java, args, signal);
  } catch (e) {
    throw new Error(`${(e as Error).message}；若因 class 版本过新失败，可试 mode=bytecode`);
  }
}

function paginate(text: string, offset: number, limit: number, header: string): string {
  const lines = text.replace(/\n$/, '').split('\n');
  const slice = lines.slice(offset, offset + limit);
  const notes: string[] = [];
  if (offset > 0) notes.push(`（已跳过前 ${offset} 行）`);
  if (offset + limit < lines.length) notes.push(`（共 ${lines.length} 行，继续读用 offset=${offset + limit}）`);
  return [header, ...slice, ...notes].join('\n');
}

export async function executeJavaDecompile(
  args: Record<string, unknown>,
  workspace?: string | null,
  signal?: AbortSignal,
): Promise<string> {
  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  if (!rawPath) throw new Error('缺少 path 参数：请传 .class 文件或 .jar 包的路径（绝对路径，或相对工作区）');

  const abs = await resolveToolPath(rawPath, workspace === undefined ? await getWorkspaceRoot() : workspace);
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) throw new Error(`路径不存在或不是文件：${abs}`);
  const ext = path.extname(abs).toLowerCase();
  if (ext !== '.class' && ext !== '.jar') {
    throw new Error(`不支持的文件类型 ${ext || '(无后缀)'}：java_decompile 只处理 .class 与 .jar；普通 zip 请改用 archive_list / archive_read / archive_extract`);
  }

  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const limit = Math.min(MAX_LINES, Math.max(1, Math.floor(Number(args.limit) || DEFAULT_LINES)));
  const sourceMode = args.mode !== 'bytecode';

  if (sourceMode) {
    if (ext === '.class') {
      const out = await runCfr(abs, null, signal);
      return paginate(out, offset, limit, `class 源码反编译：${abs}`);
    }
    const rawClass = typeof args.class === 'string' && args.class.trim() ? args.class : '';
    if (!rawClass) return listJar(abs, args, offset, limit, signal);
    const cls = normalizeClassName(rawClass);
    const out = await runCfr(abs, cls, signal);
    return paginate(out, offset, limit, `jar 内 class 源码反编译：${abs} ! ${cls}`);
  }

  // bytecode 模式：JDK javap
  const flags = ['-p'];
  if (args.signatures_only !== true) flags.push('-c');
  if (args.verbose === true) flags.push('-v');
  const javap = await findJdkBin('javap');
  if (ext === '.class') {
    const out = await run(javap, [...flags, abs], signal);
    return paginate(out, offset, limit, `class 反汇编：${abs}`);
  }
  const rawClass = typeof args.class === 'string' && args.class.trim() ? args.class : '';
  if (!rawClass) return listJar(abs, args, offset, limit, signal);
  const cls = normalizeClassName(rawClass);
  const out = await run(javap, ['-classpath', abs, ...flags, cls], signal);
  return paginate(out, offset, limit, `jar 内 class 反汇编：${abs} ! ${cls}`);
}

async function listJar(
  jarPath: string,
  args: Record<string, unknown>,
  offset: number,
  limit: number,
  signal?: AbortSignal,
): Promise<string> {
  const jar = await findJdkBin('jar');
  const out = await run(jar, ['tf', jarPath], signal);
  const filter = typeof args.filter === 'string' ? args.filter.trim().toLowerCase() : '';
  const entries = out.split('\n').map((l) => l.trim()).filter((l) => !!l && (!filter || l.toLowerCase().includes(filter)));
  const example = entries.find((e) => e.endsWith('.class'));
  const hint = example ? `要反编译某个类，再传 class=${example}` : '该 jar 没有 .class 条目';
  return paginate(entries.join('\n'), offset, limit, `jar 条目：${jarPath}（匹配 ${entries.length} 项；${hint}）`);
}

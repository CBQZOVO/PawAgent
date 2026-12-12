// Java 只读反编译工具：java_decompile。
// 默认 mode=source：用随插件内置的 CFR 输出 Java 源码；mode=bytecode 走本机 JDK javap。
// CFR 来源 https://github.com/mstrobel/cfr （MIT），jar 放在 server/vendor/，随包分发。
// 子进程走 execFile（不经 shell），避免命令注入。
import { execFile } from 'node:child_process';
import { mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ToolSchema } from '@paw/shared';
import { getWorkspaceRoot, resolveToolPath } from '../workspace.js';
import { readZipEntries, readZipEntryBuffer } from './archive.js';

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
  description: 'Fallback Java decompiler. If the jar_explore tool is available, prefer it for exploring jars/classes (faster, paginated, no JDK needed, canonical ids); use java_decompile only when jar_explore is missing or when you specifically need javap-level bytecode detail. Read/decompile Java files read-only. ALWAYS prefer default mode=source (decompiles to clean Java source code via bundled CFR, no extra download). Only use mode=bytecode (JDK javap) as a fallback when CFR fails or when the user explicitly asks for JVM bytecode instructions. Pass a .class file path to decompile it; pass a .jar path with no class to list entries, then pass class (e.g. com.example.Foo, com/example/Foo.class, or BOOT-INF/classes/com/example/Foo.class) to decompile a class from that jar. For Spring Boot fat jars, pass nested_jar (e.g. BOOT-INF/lib/foo.jar) to list or decompile classes inside a nested jar. Requires a JDK installed (java/javap/jar resolved from PATH, JAVA_HOME or standard install dirs).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to a .class file or .jar archive (absolute, or relative to workspace root)' },
      nested_jar: { type: 'string', description: 'Optional nested jar entry inside a Spring Boot fat jar (e.g. BOOT-INF/lib/foo-1.0.jar). Omit class to list its entries, or pass class to decompile a class inside it' },
      class: { type: 'string', description: 'For .jar only: fully qualified class name or entry path, e.g. com.example.Foo, com/example/Foo.class, or BOOT-INF/classes/com/example/Foo.class. Omit to list jar entries' },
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

/** .class 路径 / jar 内部路径统一成全限定类名（自动剥离 Spring Boot / WAR 的 BOOT-INF/classes/、WEB-INF/classes/ 前缀）。 */
export function normalizeClassName(raw: string): string {
  let s = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  s = s.replace(/^(?:BOOT-INF|WEB-INF)\/classes\//i, '');
  if (s.endsWith('.class')) s = s.slice(0, -'.class'.length);
  s = s.replace(/\//g, '.');
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(s)) {
    throw new Error(`类名不合法：${raw}（示例：com.example.Foo、com/example/Foo.class 或 BOOT-INF/classes/com/example/Foo.class；若要查看嵌套 jar 请传 nested_jar）`);
  }
  return s;
}

/** 从 Spring Boot fat jar 提取单个嵌套 jar 到临时目录，用完由调用方清理 */
async function extractNestedJar(outerJar: string, nestedEntry: string): Promise<{ tmpDir: string; jarFile: string; resolvedEntry: string }> {
  const { entries, fileSize } = await readZipEntries(outerJar);
  let hit = entries.find((e) => e.name === nestedEntry);
  if (!hit) {
    const matches = entries.filter((e) => !e.isDir && (e.name.endsWith('/' + nestedEntry) || e.name.includes(nestedEntry)));
    if (matches.length === 1) hit = matches[0];
    else if (matches.length > 1) {
      throw new Error(`嵌套 jar "${nestedEntry}" 匹配到 ${matches.length} 项：${matches.slice(0, 5).map((m) => m.name).join(', ')}；请传完整条目路径`);
    }
  }
  if (!hit || hit.isDir) throw new Error(`jar 中未找到嵌套 jar 条目：${nestedEntry}`);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'paw-nested-jar-'));
  const fh = await open(outerJar, 'r');
  try {
    const data = await readZipEntryBuffer(fh, fileSize, hit);
    const jarFile = path.join(tmpDir, path.basename(hit.name) || 'nested.jar');
    await writeFile(jarFile, data);
    return { tmpDir, jarFile, resolvedEntry: hit.name };
  } catch (e) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    await fh.close();
  }
}

/** 若类位于 Spring Boot/WAR 的 BOOT-INF/classes/ 或 WEB-INF/classes/ 下，先提取主类及内部类 .class 到临时目录再反编译 */
async function extractFatJarClass(jarPath: string, cls: string): Promise<{ tmpDir: string; classFile: string } | null> {
  const relClass = cls.replace(/\./g, '/') + '.class';
  const relInnerPrefix = cls.replace(/\./g, '/') + '$';
  const { entries, fileSize } = await readZipEntries(jarPath);
  const prefixes = ['BOOT-INF/classes/', 'WEB-INF/classes/'];
  const mainEntry = entries.find((e) => !e.isDir && prefixes.some((p) => e.name === p + relClass));
  if (!mainEntry) return null;
  const matchedPrefix = prefixes.find((p) => mainEntry.name.startsWith(p))!;
  const related = entries.filter((e) =>
    !e.isDir && (e.name === mainEntry.name || (e.name.startsWith(matchedPrefix + relInnerPrefix) && e.name.endsWith('.class'))),
  );
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'paw-fatjar-cls-'));
  const fh = await open(jarPath, 'r');
  try {
    let classFile = '';
    for (const entry of related) {
      const data = await readZipEntryBuffer(fh, fileSize, entry);
      const dest = path.join(tmpDir, path.basename(entry.name));
      await writeFile(dest, data);
      if (entry === mainEntry) classFile = dest;
    }
    return { tmpDir, classFile };
  } catch (e) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    await fh.close();
  }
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

  let rawClass = typeof args.class === 'string' && args.class.trim() ? args.class.trim() : '';
  let nestedJarArg = typeof args.nested_jar === 'string' && args.nested_jar.trim() ? args.nested_jar.trim() : '';
  // 容错：模型查看 Spring Boot fat jar 时常直接把 BOOT-INF/lib/xxx.jar 传进 class 参数，自动转按 nested_jar 处理
  if (ext === '.jar' && !nestedJarArg && /\.jar$/i.test(rawClass)) {
    nestedJarArg = rawClass;
    rawClass = '';
  }

  let effectiveJar = abs;
  let displayTarget = abs;
  let nestedCleanup: string | null = null;
  if (ext === '.jar' && nestedJarArg) {
    const extracted = await extractNestedJar(abs, nestedJarArg);
    effectiveJar = extracted.jarFile;
    displayTarget = `${abs} ! ${extracted.resolvedEntry}`;
    nestedCleanup = extracted.tmpDir;
  }

  try {
    if (sourceMode) {
      if (ext === '.class') {
        const out = await runCfr(abs, null, signal);
        return paginate(out, offset, limit, `class 源码反编译：${abs}`);
      }
      if (!rawClass) return listJar(effectiveJar, args, offset, limit, signal, displayTarget);
      const cls = normalizeClassName(rawClass);
      // 若目标类在 Spring Boot/WAR fat jar 的 BOOT-INF/classes/ 下，先提取 .class 交给 CFR，避免 CFR 空输出
      const fatExtracted = await extractFatJarClass(effectiveJar, cls);
      if (fatExtracted) {
        try {
          const out = await runCfr(fatExtracted.classFile, null, signal);
          return paginate(out, offset, limit, `jar 内 class 源码反编译：${displayTarget} ! ${cls}`);
        } finally {
          await rm(fatExtracted.tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }
      const out = await runCfr(effectiveJar, cls, signal);
      return paginate(out, offset, limit, `jar 内 class 源码反编译：${displayTarget} ! ${cls}`);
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
    if (!rawClass) return listJar(effectiveJar, args, offset, limit, signal, displayTarget);
    const cls = normalizeClassName(rawClass);
    const fatExtracted = await extractFatJarClass(effectiveJar, cls);
    if (fatExtracted) {
      try {
        const out = await run(javap, [...flags, fatExtracted.classFile], signal);
        return paginate(out, offset, limit, `jar 内 class 反汇编：${displayTarget} ! ${cls}`);
      } finally {
        await rm(fatExtracted.tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    const out = await run(javap, ['-classpath', effectiveJar, ...flags, cls], signal);
    return paginate(out, offset, limit, `jar 内 class 反汇编：${displayTarget} ! ${cls}`);
  } finally {
    if (nestedCleanup) await rm(nestedCleanup, { recursive: true, force: true }).catch(() => {});
  }
}

async function listJar(
  jarPath: string,
  args: Record<string, unknown>,
  offset: number,
  limit: number,
  signal?: AbortSignal,
  displayPath = jarPath,
): Promise<string> {
  // 优先用纯 JS 随机读中央目录列条目：毫秒级、不拉 JVM、不依赖 JDK jar 命令；异常时回退 jar tf
  let allNames: string[];
  try {
    const { entries } = await readZipEntries(jarPath);
    allNames = entries.map((e) => e.name).filter(Boolean);
  } catch {
    const jar = await findJdkBin('jar');
    const out = await run(jar, ['tf', jarPath], signal);
    allNames = out.split('\n').map((l) => l.trim()).filter(Boolean);
  }
  const filter = typeof args.filter === 'string' ? args.filter.trim().toLowerCase() : '';
  const entries = allNames.filter((l) => !filter || l.toLowerCase().includes(filter));
  const example = entries.find((e) => e.endsWith('.class'));
  const nestedExample = !example ? entries.find((e) => e.endsWith('.jar')) : undefined;
  const hint = example
    ? `要反编译某个类，再传 class=${example}`
    : nestedExample
      ? `该 jar 含嵌套依赖包，传 nested_jar=${nestedExample} 查看其内部类`
      : '该 jar 没有 .class 条目';
  return paginate(entries.join('\n'), offset, limit, `jar 条目：${displayPath}（匹配 ${entries.length} 项；${hint}）`);
}

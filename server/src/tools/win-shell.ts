// Windows PowerShell 启动与编码兼容层：
// 1. 优先 pwsh.exe（PowerShell 7+），其次 Windows PowerShell（powershell.exe）；
// 2. 通过 -EncodedCommand（UTF-16LE Base64）传参，彻底绕开 CreateProcess 引号转义与 ANSI 代码页乱码；
// 3. 启动前置 UTF-8（无 BOM）编码初始化，并对仍输出 CP936/GBK 的原生 Windows 命令（ipconfig/ping/tasklist 等）做自动回退解码。
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface PowerShellResolution {
  exe: string;
  isPwsh: boolean;
}

/** 非交互执行时的 UTF-8 初始化：try/catch 兜底无控制台句柄时的 IOException */
export const PS_UTF8_PRELUDE = [
  'try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
  'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
].join('; ');

/** 交互式终端（ConPTY）的 UTF-8 初始化：同步把代码页切到 65001，配合 xterm.js 避免中文乱码 */
export const PS_INTERACTIVE_UTF8_CMD = `${PS_UTF8_PRELUDE}; chcp 65001 > $null`;

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
let gb18030Decoder: TextDecoder | null = null;

function getGb18030Decoder(): TextDecoder {
  if (!gb18030Decoder) gb18030Decoder = new TextDecoder('gb18030');
  return gb18030Decoder;
}

/** 编码为 PowerShell -EncodedCommand 所需的 UTF-16LE Base64 */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * 大小写不敏感地查找环境变量里的 PATH 键名。
 * Windows 上 process.env 是大小写不敏感代理，但 `{ ...process.env }` 展开成普通对象后
 * 通常只保留 `Path` 或 `path`；直接读 `env.PATH` 会得到 undefined。
 */
export function getEnvPathKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') || (platform === 'win32' ? 'Path' : 'PATH');
}

/** 大小写不敏感地读取环境变量中的 PATH 值（兼容普通对象与 process.env）。 */
export function getEnvPath(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? (env[key] || '') : '';
}

/** 收集 Windows 上 PowerShell 7（pwsh.exe）常见安装路径（Path / MSI / Scoop / dotnet tool / Store） */
export function getWindowsPwshCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const pathDirs = getEnvPath(env).split(';').filter(Boolean);
  const candidates = [
    ...pathDirs.map((d) => path.win32.join(d, 'pwsh.exe')),
    ...(env.ProgramFiles ? [path.win32.join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe')] : []),
    ...(env['ProgramFiles(x86)'] ? [path.win32.join(env['ProgramFiles(x86)'], 'PowerShell', '7', 'pwsh.exe')] : []),
    ...(env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'PowerShell', '7', 'pwsh.exe')] : []),
    ...(env.USERPROFILE ? [
      path.win32.join(env.USERPROFILE, '.dotnet', 'tools', 'pwsh.exe'),
      path.win32.join(env.USERPROFILE, 'scoop', 'apps', 'pwsh', 'current', 'pwsh.exe'),
    ] : []),
    // pwsh.exe 仅在 Microsoft Store 实际安装 PowerShell 7 后才会出现在 WindowsApps
    ...(env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
  ];
  return [...new Set(candidates)];
}

/** 探测 Windows 上可用的 PowerShell（优先 PowerShell 7 pwsh.exe，其次系统自带 powershell.exe） */
export function resolveWindowsPowerShell(opts: {
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
} = {}): PowerShellResolution {
  const env = opts.env ?? process.env;
  const check = opts.exists ?? existsSync;
  const pathDirs = getEnvPath(env).split(';').filter(Boolean);

  for (const p of getWindowsPwshCandidates(env)) {
    try { if (check(p)) return { exe: p, isPwsh: true }; } catch { /* 忽略不可访问目录 */ }
  }

  const sysRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const winPsCandidates = [
    path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ...pathDirs.map((d) => path.win32.join(d, 'powershell.exe')),
  ];
  for (const p of winPsCandidates) {
    try { if (check(p)) return { exe: p, isPwsh: false }; } catch { /* 忽略不可访问目录 */ }
  }

  return { exe: 'powershell.exe', isPwsh: false };
}

/** 为 run_command / background 生成 Windows PowerShell 启动参数（UTF-8 无 BOM + EncodedCommand） */
export function buildWindowsPowerShellSpawn(
  cmd: string,
  opts: { env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean; sta?: boolean } = {},
): { file: string; args: string[]; isPwsh: boolean } {
  const { exe, isPwsh } = resolveWindowsPowerShell(opts);
  const fullScript = `${PS_UTF8_PRELUDE}\n${cmd}`;
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive'];
  if (opts.sta) args.push('-STA');
  args.push('-EncodedCommand', encodePowerShellCommand(fullScript));
  return { file: exe, args, isPwsh };
}

/** 为 IDE 内置终端（node-pty）生成 PowerShell 启动参数 */
export function buildWindowsInteractivePsArgs(): string[] {
  return ['-NoLogo', '-NoExit', '-Command', PS_INTERACTIVE_UTF8_CMD];
}

/**
 * 解码子进程输出：
 * - 非 Windows 直接按 UTF-8 解码；
 * - Windows 优先按严格 UTF-8 解码（并剥离 UTF-8 BOM），遇到非法 UTF-8 字节序列时回退 GB18030/CP936，
 *   兼顾 PowerShell/Node/Python 的 UTF-8 输出与 ipconfig/ping/tasklist 等原生命令的 GBK 输出。
 */
export function decodeProcessOutput(buf: Buffer, platform: NodeJS.Platform = process.platform): string {
  if (!buf.length) return '';
  const slice = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
    ? buf.subarray(3)
    : buf;
  if (platform !== 'win32') return slice.toString('utf-8');
  try {
    return utf8FatalDecoder.decode(slice);
  } catch {
    return getGb18030Decoder().decode(slice);
  }
}

/** 为 Windows 子进程补充 UTF-8 环境变量（不覆盖用户已有显式设置） */
export function withWindowsUtf8Env(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env;
  const next = { ...env };
  if (!next.PYTHONUTF8) next.PYTHONUTF8 = '1';
  if (!next.PYTHONIOENCODING) next.PYTHONIOENCODING = 'utf-8';
  if (!next.LESSCHARSET) next.LESSCHARSET = 'utf-8';
  return next;
}

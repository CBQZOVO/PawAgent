// 专用 PowerShell 执行工具：run_powershell。
// 以临时 UTF-8 BOM `.ps1` 文件 + `-ExecutionPolicy Bypass -File` 方式执行多行脚本，
// 兼容 Windows 11 默认的 Windows PowerShell 5.1（无 BOM 会按系统 ANSI/CP936 解析中文导致乱码或语法报错）
// 以及 PowerShell 7+（pwsh.exe）。
import { stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ToolSchema } from '@paw/kernel';
import type { ToolProgress } from '@paw/shared';
import { redactSecrets, withShellCredentials } from '../credentials.js';
import { buildShellEnv } from './background.js';
import { PS_UTF8_PRELUDE, getEnvPath, getWindowsPwshCandidates } from './win-shell.js';
import { getWorkspaceRoot, resolveToolPath } from '../workspace.js';

export type PowerShellRunner = (
  argv: string[],
  opts: {
    cwd: string;
    timeout: number;
    signal?: AbortSignal;
    onProgress?: (progress: ToolProgress) => void;
    env?: NodeJS.ProcessEnv;
    input?: string;
  },
) => Promise<{ stdout: string; stderr: string }>;

export type PowerShellVersionPref = 'auto' | '5.1' | '7';

export interface PowerShellBinary {
  exe: string;
  isPwsh: boolean;
}

export const RUN_POWERSHELL_SCHEMA: ToolSchema = {
  name: 'run_powershell',
  description: 'Run a PowerShell script directly from a UTF-8 BOM .ps1 file without shell quoting issues. Compatible with Windows 11 default Windows PowerShell 5.1 and PowerShell 7 (pwsh). Automatically sets UTF-8 console encoding and disables CLIXML progress noise ($ProgressPreference = "SilentlyContinue"). IMPORTANT for PS 5.1 compatibility: avoid `&&`/`||` (use `;` and `if ($?) { ... }`), avoid `??`/`? :` ternary, and avoid `ConvertFrom-Json -AsHashtable`. Set `version` to "5.1" to force Windows PowerShell 5.1, "7" for pwsh, or omit/"auto" to prefer pwsh and fall back to 5.1.',
  parameters: {
    type: 'object',
    properties: {
      script: {
        type: 'string',
        description: 'Plain multi-line PowerShell script source code (no escaping needed). Write PS 5.1-compatible syntax by default unless version="7" is explicitly requested.',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional command-line arguments passed to the script ($args / param())',
      },
      cwd: { type: 'string', description: 'Optional working directory (absolute, or relative to workspace root; defaults to workspace root)' },
      version: {
        type: 'string',
        enum: ['auto', '5.1', '7'],
        description: 'PowerShell runtime preference: "auto" (default: pwsh if installed, else Windows PowerShell 5.1), "5.1" (force Windows PowerShell 5.1), or "7" (force pwsh)',
      },
      credentials: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional credential codes from list_credentials (env/tls/custom/docker_registry) to inject as environment variables; outputs are automatically redacted',
      },
      timeout_ms: { type: 'number', description: 'Execution timeout in ms (default 30000, max 300000)' },
      summary: { type: 'string', description: '用简体中文简述要执行什么，25字以内' },
    },
    required: ['script'],
  },
};

async function isFile(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

/** 定位 PowerShell 可执行文件：支持 Windows 11 默认 5.1（powershell.exe）与 PowerShell 7（pwsh.exe） */
export async function findPowerShellBin(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  version?: PowerShellVersionPref;
  isFile?: (p: string) => Promise<boolean>;
} = {}): Promise<PowerShellBinary> {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const env = opts.env ?? buildShellEnv();
  const pref: PowerShellVersionPref = opts.version === '5.1' || opts.version === '7' ? opts.version : 'auto';
  const checkFile = opts.isFile ?? isFile;

  if (isWin) {
    const pathDirs = getEnvPath(env).split(';').filter(Boolean);
    const pwshCandidates = getWindowsPwshCandidates(env);
    const sysRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
    const winPsCandidates = [
      path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ...pathDirs.map((d) => path.win32.join(d, 'powershell.exe')),
    ];

    if (pref === 'auto' || pref === '7') {
      for (const p of pwshCandidates) {
        if (await checkFile(p)) return { exe: p, isPwsh: true };
      }
      if (pref === '7') {
        throw new Error('找不到 PowerShell 7（pwsh.exe）：请先安装 PowerShell 7，或省略 version 参数以使用 Windows 默认的 PowerShell 5.1');
      }
    }

    for (const p of winPsCandidates) {
      if (await checkFile(p)) return { exe: p, isPwsh: false };
    }
    throw new Error('找不到 Windows PowerShell 5.1（powershell.exe）：请确认系统目录 System32\\WindowsPowerShell\\v1.0 正常');
  }

  if (pref === '5.1') {
    throw new Error('Windows PowerShell 5.1 仅在 Windows 上可用；当前系统请使用 version="auto" 或 "7"（pwsh）');
  }
  const pathDirs = getEnvPath(env).split(':').filter(Boolean);
  const posixCandidates = [
    ...pathDirs.map((dir) => path.posix.join(dir, 'pwsh')),
    '/opt/homebrew/bin/pwsh',
    '/usr/local/bin/pwsh',
    '/usr/bin/pwsh',
    '/snap/bin/pwsh',
  ];
  for (const candidate of [...new Set(posixCandidates)]) {
    if (await checkFile(candidate)) return { exe: candidate, isPwsh: true };
  }
  throw new Error('找不到 PowerShell 解释器（pwsh）：当前非 Windows 系统请先安装 PowerShell 7');
}

/** 构造适合 PowerShell 5.1 与 7+ 共用的脚本正文（带 UTF-8 BOM，避免 PS 5.1 按 CP936 误读中文） */
export function buildPowerShellScriptContent(rawScript: string): string {
  const normalized = rawScript.replace(/\r\n/g, '\n');
  // 禁用进度流，避免 PS 5.1 的 Invoke-WebRequest / Expand-Archive 往 stderr 倾泻 CLIXML 乱码
  const header = `${PS_UTF8_PRELUDE}\n$ProgressPreference = 'SilentlyContinue'\n`;
  return `\uFEFF${header}${normalized}\n`;
}

/** 拦截历史压缩占位符被模型原样照抄进 script */
const OMITTED_PLACEHOLDER_RE = /<omitted\s+\d+\s+(?:chars|items)>|…\s*\[已省略\s*\d+\s*字\]/;

/** 针对高频 Windows PowerShell 5.1 语法/策略报错给出精准修复提示 */
export function powershellErrorHint(errMsg: string): string {
  if (/token ['"](?:&&|\|\|)['"] is not a valid statement separator/i.test(errMsg)) {
    return 'Windows PowerShell 5.1 不支持 `&&` / `||` 链接符，请改用 `;` 配合 `if ($?) { ... }` 或 `$ErrorActionPreference = "Stop"`。';
  }
  if (/(?:cannot find a parameter|parameter cannot be found).*AsHashtable/i.test(errMsg)) {
    return 'Windows PowerShell 5.1 的 `ConvertFrom-Json` 不支持 `-AsHashtable`，请直接用对象属性访问或手动构建 hashtable。';
  }
  if (/unexpected token ['"]\?['"]|token ['"]\?\?['"]/i.test(errMsg)) {
    return 'Windows PowerShell 5.1 不支持 `? :` 三元运算符与 `??` 空合并运算符，请改用 `if (...) { ... } else { ... }`。';
  }
  if (/PSSecurityException|running scripts is disabled|execution policy/i.test(errMsg)) {
    return '脚本执行策略受限，已默认使用 `-ExecutionPolicy Bypass`；若受组策略强制锁定，请检查系统 ExecutionPolicy 设置。';
  }
  if (/is not recognized as the name of a cmdlet/i.test(errMsg)) {
    return '命令或 cmdlet 未找到，请确认命令拼写、模块是否已安装，或该命令是否在 Path 中。';
  }
  return '';
}

function cleanScriptPaths(text: string, tmpFile: string): string {
  if (!text || !text.includes(tmpFile)) return text;
  return text.split(tmpFile).join('<powershell>');
}

let tempSeq = 0;

export async function executeRunPowerShell(
  args: Record<string, unknown>,
  opts: {
    workspace?: string | null;
    signal?: AbortSignal;
    onProgress?: (progress: ToolProgress) => void;
    runCli: PowerShellRunner;
  },
): Promise<string> {
  const rawScript = typeof args.script === 'string' ? args.script : '';
  const script = rawScript.replace(/\r\n/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
  if (!script.trim()) throw new Error('缺少 script 参数：请提供要执行的 PowerShell 脚本');
  if (OMITTED_PLACEHOLDER_RE.test(script)) {
    throw new Error('script 中包含历史压缩占位符（<omitted ...> / … [已省略]），不能原样复制执行，请重新写出完整的 PowerShell 脚本');
  }

  const wsRoot = opts.workspace === undefined ? await getWorkspaceRoot() : opts.workspace;
  const baseCwd = wsRoot || os.homedir();
  const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';
  const cwd = rawCwd ? await resolveToolPath(rawCwd, baseCwd) : baseCwd;
  const cwdStat = await stat(cwd).catch(() => null);
  if (!cwdStat?.isDirectory()) {
    throw new Error(`工作目录不存在或不是目录：${cwd}`);
  }

  const timeout = Math.min(300_000, Math.max(1000, Number(args.timeout_ms) || 30_000));
  const scriptArgs = Array.isArray(args.args) ? args.args.map((v) => String(v)) : [];
  const credCodes = Array.isArray(args.credentials)
    ? args.credentials.filter((v): v is string => typeof v === 'string' && !!v.trim())
    : [];
  const versionPref: PowerShellVersionPref =
    args.version === '5.1' || args.version === '7' ? args.version : 'auto';
  const psBin = await findPowerShellBin({ version: versionPref });

  const tmpFile = path.join(os.tmpdir(), `paw-ps-${process.pid}-${Date.now()}-${++tempSeq}.ps1`);
  await writeFile(tmpFile, buildPowerShellScriptContent(script), 'utf-8');

  try {
    const argv = [
      psBin.exe,
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      // -ExecutionPolicy 仅在 Windows 有效；非 Windows 上 pwsh 不需要该参数
      ...(process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : []),
      '-File',
      tmpFile,
      ...scriptArgs,
    ];

    return await withShellCredentials(credCodes, 'shell', async ({ env: credEnv, secretsToRedact }) => {
      try {
        const { stdout, stderr } = await opts.runCli(argv, {
          cwd,
          timeout,
          signal: opts.signal,
          onProgress: opts.onProgress,
          env: Object.keys(credEnv).length > 0 ? credEnv : undefined,
        });
        const cleanErr = cleanScriptPaths(stderr, tmpFile);
        const rawOut = stdout + (cleanErr ? '\n[stderr]\n' + cleanErr : '');
        return secretsToRedact.length ? redactSecrets(rawOut, secretsToRedact) : rawOut;
      } catch (e) {
        const msg = cleanScriptPaths((e as Error).message || String(e), tmpFile);
        const hint = powershellErrorHint(msg);
        const finalMsg = hint ? `${msg}\n[修复提示：${hint}]` : msg;
        throw new Error(secretsToRedact.length ? redactSecrets(finalMsg, secretsToRedact) : finalMsg);
      }
    });
  } finally {
    await unlink(tmpFile).catch(() => {});
  }
}

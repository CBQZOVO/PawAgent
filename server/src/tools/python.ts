// 专用 Python 执行工具：run_python。
// 直接以临时 .py 文件 + execFile/spawn 方式执行多行 Python 代码，
// 避免在 run_command 里拼 `python3 -c "..."` 踩引号/转义坑，也无需在工作区残留临时脚本。
import { stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ToolSchema } from '@paw/kernel';
import type { ToolProgress } from '@paw/shared';
import { redactSecrets, withShellCredentials } from '../credentials.js';
import { buildShellEnv } from './background.js';
import { getEnvPath } from './win-shell.js';
import { getWorkspaceRoot, resolveToolPath } from '../workspace.js';

export const RUN_PYTHON_SCHEMA: ToolSchema = {
  name: 'run_python',
  description: 'Run a Python script directly without shell quoting or escaping. Prefer this over run_command("python3 -c ...") whenever running ad-hoc Python snippets, data processing, JSON/CSV parsing, calculations, or quick scripts. Do NOT use run_python to invoke psql/mysql/sqlite3 via subprocess — use sql_query directly instead (supports docker_container, auto LIMIT, and interactive table rendering). Auto-detects workspace .venv/venv or python3/python. Supports clean multi-line code, optional argv (sys.argv[1:]), cwd, and timeout_ms (default 30000, max 300000). Write defensive, first-try-clean Python (imports at top, guard None/empty/missing keys/non-JSON lines).',
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'Plain multi-line Python source code (no shell escaping). Before writing, double-check: (1) declare all imports at top (re, json, os, zipfile, base64, pathlib, etc.); (2) wrap json.loads on unknown/line-based files in try/except json.JSONDecodeError or check raw[:200] first; (3) guard dict with .get(), list before [0], regex m=re.search(...) with `if m:`, zip members with `zf.namelist()`, base64 decode with padding/try-except; (4) use `"中文".encode("utf-8")` instead of non-ASCII `b"..."`, avoid `nonlocal` for module-level vars; (5) read text with `encoding="utf-8", errors="replace"` and check `Path(p).exists()` when unsure.',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional command-line arguments passed as sys.argv[1:]',
      },
      cwd: { type: 'string', description: 'Optional working directory (absolute, or relative to workspace root; defaults to workspace root)' },
      credentials: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional credential codes from list_credentials (env/tls/custom/docker_registry) to inject as environment variables; outputs are automatically redacted',
      },
      timeout_ms: { type: 'number', description: 'Execution timeout in ms (default 30000, max 300000)' },
      summary: { type: 'string', description: '用简体中文简述要执行什么，25字以内' },
    },
    required: ['code'],
  },
};

export type PythonRunner = (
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

async function isFile(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

const WIN_APPS_RE = /[\\/]microsoft[\\/]windowsapps(?:[\\/]|$)/i;

/**
 * 按优先级定位 Python 解释器：
 * - POSIX：工作区 .venv / venv → PATH 中的 python3 / python
 * - Windows：工作区 .venv / venv → Path 中的 python.exe / py.exe（跳过 Microsoft\WindowsApps 占位 stub，最后才兜底）
 *   注意：buildShellEnv() 返回普通对象，Windows 下键名通常是 Path/path，不能直接读 env.PATH。
 */
export async function findPythonBin(
  cwd: string,
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    isFile?: (p: string) => Promise<boolean>;
  } = {},
): Promise<string> {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const pathLib = isWin ? path.win32 : path.posix;
  const delim = isWin ? ';' : ':';
  const checkFile = opts.isFile ?? isFile;

  const venvCandidates = isWin
    ? [
        pathLib.join(cwd, '.venv', 'Scripts', 'python.exe'),
        pathLib.join(cwd, 'venv', 'Scripts', 'python.exe'),
      ]
    : [
        pathLib.join(cwd, '.venv', 'bin', 'python3'),
        pathLib.join(cwd, '.venv', 'bin', 'python'),
        pathLib.join(cwd, 'venv', 'bin', 'python3'),
        pathLib.join(cwd, 'venv', 'bin', 'python'),
      ];

  for (const candidate of venvCandidates) {
    if (await checkFile(candidate)) return candidate;
  }

  const env = opts.env ?? buildShellEnv();
  const pathDirs = getEnvPath(env).split(delim).filter(Boolean);
  if (isWin) {
    const realDirs = pathDirs.filter((d) => !WIN_APPS_RE.test(d));
    const stubDirs = pathDirs.filter((d) => WIN_APPS_RE.test(d));
    for (const name of ['python.exe', 'py.exe', 'python3.exe']) {
      for (const dir of realDirs) {
        const candidate = pathLib.join(dir, name);
        if (await checkFile(candidate)) return candidate;
      }
    }
    // 仅在没有真实 python.exe / py.exe 时才回退到 WindowsApps（例如纯 Microsoft Store 安装）
    for (const name of ['python.exe', 'python3.exe']) {
      for (const dir of stubDirs) {
        const candidate = pathLib.join(dir, name);
        if (await checkFile(candidate)) return candidate;
      }
    }
    throw new Error('找不到 Python 解释器（python.exe / py.exe）：请先安装 Python 或将其加入 Path');
  }

  for (const name of ['python3', 'python']) {
    for (const dir of pathDirs) {
      const candidate = pathLib.join(dir, name);
      if (await checkFile(candidate)) return candidate;
    }
  }

  throw new Error('找不到 Python 解释器（python3 / python）：请先安装 Python 或将其加入 PATH');
}

let tempSeq = 0;

/** 拦截历史压缩占位符被模型原样照抄进 code（避免白跑解释器并报无意义 SyntaxError） */
const OMITTED_PLACEHOLDER_RE = /<omitted\s+\d+\s+(?:chars|items)>|…\s*\[已省略\s*\d+\s*字\]/;

/** 根据高频 Python 报错追加 1 行精准修复指引，帮助模型一次改对而不是反复盲猜 */
export function pythonErrorHint(errMsg: string, code: string): string {
  if (/JSONDecodeError:\s*Extra data/.test(errMsg)) {
    return '输入可能是 NDJSON（每行一个 JSON）或拼接 JSON，请先 print(repr(text[:200])) 确认格式，再按行解析或用 json.JSONDecoder().raw_decode 循环读取。';
  }
  if (/JSONDecodeError:\s*Expecting value/.test(errMsg)) {
    return '输入为空或非 JSON（如子命令无输出/带前缀日志），请先检查退出码与 stderr 并 print(repr(raw[:200]))。';
  }
  if (/JSONDecodeError:/.test(errMsg)) {
    return '文件内容并非严格标准 JSON（可能夹杂注释/单引号/非 JSON 行），请先 print(repr(line[:200])) 确认样本，并用 try/except json.JSONDecodeError 跳过非 JSON 行。';
  }
  if (/KeyError:.*There is no item named .* in the archive/.test(errMsg)) {
    return '归档内不存在该路径，请先用 zf.namelist() 打印或模糊匹配真实条目名，再调用 zf.read()。';
  }
  if (/NameError:\s*name ['"][^'"]+['"] is not defined/.test(errMsg)) {
    return '漏写了顶部 import 或变量未定义，请检查并补齐脚本顶部的 import 语句及变量作用域。';
  }
  if (/SyntaxError:\s*bytes can only contain ASCII/.test(errMsg)) {
    return 'bytes 字面量不能直接写非 ASCII 字符，请改用 "中文".encode("utf-8")。';
  }
  if (/SyntaxError:\s*no binding for nonlocal/.test(errMsg)) {
    return 'nonlocal 仅用于嵌套函数外层局部变量；模块级变量请改用 global、可变容器（如 count = [0]）或通过返回值传递。';
  }
  if (/AttributeError:\s*'NoneType' object has no attribute '(?:group|groups|groupdict|span|start|end)'/.test(errMsg)) {
    return '正则未命中返回了 None，请先判 `if m:` 再取 `m.group(...)`。';
  }
  if (/binascii\.Error:/.test(errMsg)) {
    return 'Base64 解码失败（非法的字符或缺少 "=" padding），请先检查样本、按 `s += "=" * (-len(s) % 4)` 补齐并用 try/except 兜底。';
  }
  if (/TypeError:\s*string indices must be integers/.test(errMsg)) {
    return '对象实际是 str 而非 dict（常见于双重 JSON 编码或直接遍历了字符串），请先 print(type(obj), repr(obj)[:120])，需要时再 json.loads 一次。';
  }
  if (/TypeError:\s*a bytes-like object is required, not 'str'/.test(errMsg)) {
    return 'bytes 与 str 混用，请统一转换（str.encode("utf-8") 或 bytes.decode("utf-8", errors="replace")）。';
  }
  if (/UnicodeDecodeError:/.test(errMsg)) {
    return '文件并非纯 UTF-8 文本，请改用 `encoding="utf-8", errors="replace"` 或按二进制 `"rb"` 读取。';
  }
  if (/FileNotFoundError:/.test(errMsg)) {
    return '目标文件或命令不存在，请先用 Path(p).exists() / list_dir / search_file 确认真实路径。';
  }
  if (/(?:KeyError|IndexError):/.test(errMsg)) {
    return '先打印实际 keys() / 样本结构与长度，再按真实字段名或非空判断后取值（字典优先用 .get()，列表先判非空）。';
  }
  if (/(?:psycopg2\.OperationalError|pymysql\.err|sqlite3\.OperationalError)/.test(errMsg)
    || (/\b(psql|mysql|sqlite3)\b/.test(code) && /\bsubprocess\b/.test(code))) {
    return '数据库读写请直接用 sql_query（原生支持 credential、docker_container 与 sql_file 执行超长 CLOB/多行脚本），不要在 Python 里手写密码连接或 subprocess 调 psql/mysql。';
  }
  return '';
}

/** 把 traceback 里临时脚本路径替换成 <python>，避免暴露无意义的 tmp 路径 */
function cleanTracebackPaths(text: string, tmpFile: string): string {
  if (!text || !text.includes(tmpFile)) return text;
  return text.split(tmpFile).join('<python>');
}

export async function executeRunPython(
  args: Record<string, unknown>,
  opts: {
    workspace?: string | null;
    signal?: AbortSignal;
    onProgress?: (progress: ToolProgress) => void;
    runCli: PythonRunner;
  },
): Promise<string> {
  const rawCode = typeof args.code === 'string' ? args.code : '';
  // 裁掉模型常带的首尾纯空行，确保 traceback 行号与前端卡片展示行号一一对应
  const code = rawCode.replace(/\r\n/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
  if (!code.trim()) throw new Error('缺少 code 参数：请提供要执行的 Python 代码');
  if (OMITTED_PLACEHOLDER_RE.test(code)) {
    throw new Error('code 中包含历史压缩占位符（<omitted ...> / … [已省略]），不能原样复制执行，请重新写出完整的 Python 代码');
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
  const pythonBin = await findPythonBin(cwd);

  const tmpFile = path.join(os.tmpdir(), `paw-py-${process.pid}-${Date.now()}-${++tempSeq}.py`);
  await writeFile(tmpFile, code, 'utf-8');

  try {
    const argv = path.basename(pythonBin).toLowerCase() === 'py.exe'
      ? [pythonBin, '-3', '-u', tmpFile, ...scriptArgs]
      : [pythonBin, '-u', tmpFile, ...scriptArgs];

    return await withShellCredentials(credCodes, 'python', async ({ env: credEnv, secretsToRedact }) => {
      try {
        const { stdout, stderr } = await opts.runCli(argv, {
          cwd,
          timeout,
          signal: opts.signal,
          onProgress: opts.onProgress,
          env: {
            ...credEnv,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
          },
        });
        const cleanErr = cleanTracebackPaths(stderr, tmpFile);
        const sqlHint = /\b(psql|mysql|sqlite3)\b/.test(code) && /\bsubprocess\b/.test(code)
          ? '\n[提示：数据库读写请改用 sql_query（原生支持 credential、docker_container、sql_file 执行超长 SQL 与交互式结果表格）]'
          : '';
        const rawOut = stdout + (cleanErr ? '\n[stderr]\n' + cleanErr : '') + sqlHint;
        return secretsToRedact.length ? redactSecrets(rawOut, secretsToRedact) : rawOut;
      } catch (e) {
        const msg = cleanTracebackPaths((e as Error).message || String(e), tmpFile);
        const hint = pythonErrorHint(msg, code);
        const finalMsg = hint ? `${msg}\n[修复提示：${hint}]` : msg;
        throw new Error(secretsToRedact.length ? redactSecrets(finalMsg, secretsToRedact) : finalMsg);
      }
    });
  } finally {
    await unlink(tmpFile).catch(() => {});
  }
}

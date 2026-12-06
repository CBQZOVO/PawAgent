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
import { getWorkspaceRoot, resolveToolPath } from '../workspace.js';

export const RUN_PYTHON_SCHEMA: ToolSchema = {
  name: 'run_python',
  description: 'Run a Python script directly without shell quoting or escaping. Prefer this over run_command("python3 -c ...") whenever running ad-hoc Python snippets, data processing, JSON/CSV parsing, calculations, or quick scripts. Do NOT use run_python to invoke psql/mysql/sqlite3 via subprocess — use sql_query directly instead (supports docker_container, auto LIMIT, and interactive table rendering). Auto-detects workspace .venv/venv or python3/python. Supports clean multi-line code, optional argv (sys.argv[1:]), cwd, and timeout_ms (default 30000, max 300000).',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'Python source code to execute (plain multi-line Python, no shell escaping)' },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional command-line arguments passed as sys.argv[1:]',
      },
      cwd: { type: 'string', description: 'Optional working directory (absolute, or relative to workspace root; defaults to workspace root)' },
      credentials: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional credential codes from list_credentials (env/tls/custom) to inject as environment variables; outputs are automatically redacted',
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
  },
) => Promise<{ stdout: string; stderr: string }>;

async function isFile(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

/** 按优先级定位 Python 解释器：工作区 .venv / venv → PATH 中的 python3 / python */
export async function findPythonBin(cwd: string): Promise<string> {
  const isWin = process.platform === 'win32';
  const venvCandidates = isWin
    ? [
        path.join(cwd, '.venv', 'Scripts', 'python.exe'),
        path.join(cwd, 'venv', 'Scripts', 'python.exe'),
      ]
    : [
        path.join(cwd, '.venv', 'bin', 'python3'),
        path.join(cwd, '.venv', 'bin', 'python'),
        path.join(cwd, 'venv', 'bin', 'python3'),
        path.join(cwd, 'venv', 'bin', 'python'),
      ];

  for (const candidate of venvCandidates) {
    if (await isFile(candidate)) return candidate;
  }

  const env = buildShellEnv();
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = isWin ? ['python.exe', 'python3.exe', 'py.exe'] : ['python3', 'python'];
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (await isFile(candidate)) return candidate;
    }
  }

  throw new Error('找不到 Python 解释器（python3 / python）：请先安装 Python 或将其加入 PATH');
}

let tempSeq = 0;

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
          ? '\n[提示：数据库查询请改用 sql_query（原生支持 docker_container、自动 LIMIT 与交互式结果表格，且多条只读查询可并发执行）]'
          : '';
        const rawOut = stdout + (cleanErr ? '\n[stderr]\n' + cleanErr : '') + sqlHint;
        return secretsToRedact.length ? redactSecrets(rawOut, secretsToRedact) : rawOut;
      } catch (e) {
        const msg = cleanTracebackPaths((e as Error).message || String(e), tmpFile);
        throw new Error(secretsToRedact.length ? redactSecrets(msg, secretsToRedact) : msg);
      }
    });
  } finally {
    await unlink(tmpFile).catch(() => {});
  }
}

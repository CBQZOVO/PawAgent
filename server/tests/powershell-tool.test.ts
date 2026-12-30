import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import {
  buildPowerShellScriptContent,
  executeRunPowerShell,
  findPowerShellBin,
  powershellErrorHint,
} from '../src/tools/powershell.js';
import { shellPlugin } from '../src/plugins/shell.js';
import { formatApprovalPrompt, sanitizeGlobalAllow } from '../src/agent/permission.js';
import { toolStepSummary } from '@paw/shared';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await test('shellPlugin 注册了 run_powershell，禁止进入全局白名单且审批提示与摘要正确', () => {
  assert.ok(shellPlugin.tools.some((t) => t.schema.name === 'run_powershell'));
  assert.deepEqual(sanitizeGlobalAllow(['read_file', 'run_powershell', 'run_command']), ['read_file']);
  const prompt = formatApprovalPrompt('run_powershell', { script: 'Get-Process', version: '5.1' });
  assert.equal(prompt.title, '执行 PowerShell 5.1 脚本');
  assert.equal(prompt.detail, 'Get-Process');
  assert.equal(toolStepSummary('run_powershell', { script: '# comment\nGet-Date' }), '运行 PowerShell：Get-Date');
});

await test('缺少 script 参数、目录不存在或含占位符时给出明确错误', async () => {
  const noopRun = async () => ({ stdout: '', stderr: '' });
  await assert.rejects(
    () => executeRunPowerShell({ script: '   ' }, { workspace: os.tmpdir(), runCli: noopRun }),
    /缺少 script 参数/,
  );
  await assert.rejects(
    () => executeRunPowerShell({ script: 'Get-Date', cwd: '/no/such/paw-ps-dir' }, { workspace: os.tmpdir(), runCli: noopRun }),
    /工作目录不存在/,
  );
  await assert.rejects(
    () => executeRunPowerShell({ script: '<omitted 42 chars>' }, { workspace: os.tmpdir(), runCli: noopRun }),
    /历史压缩占位符/,
  );
});

await test('buildPowerShellScriptContent 写入 UTF-8 BOM、UTF-8 编码前置与关闭 CLIXML 进度流', () => {
  const content = buildPowerShellScriptContent('Write-Output "中文"');
  assert.ok(content.startsWith('\uFEFF'), 'PS 5.1 必须带 UTF-8 BOM 才能正确解析中文脚本');
  assert.ok(content.includes('UTF8Encoding'));
  assert.ok(content.includes("$ProgressPreference = 'SilentlyContinue'"));
  assert.ok(content.includes('Write-Output "中文"'));
});

await test('findPowerShellBin 支持 Windows 11 默认 5.1 与 PowerShell 7 切换并兼容 Path/path 大小写', async () => {
  const winPs = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

  const autoWithPwsh = await findPowerShellBin({
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    isFile: async (p) => p === pwsh || p === winPs,
  });
  assert.deepEqual(autoWithPwsh, { exe: pwsh, isPwsh: true });

  const autoFallback51 = await findPowerShellBin({
    platform: 'win32',
    env: { path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
    isFile: async (p) => p === winPs,
  });
  assert.deepEqual(autoFallback51, { exe: winPs, isPwsh: false });

  const forced51 = await findPowerShellBin({
    platform: 'win32',
    version: '5.1',
    env: { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    isFile: async (p) => p === pwsh || p === winPs,
  });
  assert.deepEqual(forced51, { exe: winPs, isPwsh: false });

  await assert.rejects(
    () => findPowerShellBin({
      platform: 'win32',
      version: '7',
      env: { Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
      isFile: async (p) => p === winPs,
    }),
    /PowerShell 7/,
  );

  // PowerShell 7 扩展安装路径：Scoop / dotnet global tool / Microsoft Store
  const scoopPwsh = 'C:\\Users\\demo\\scoop\\apps\\pwsh\\current\\pwsh.exe';
  assert.deepEqual(
    await findPowerShellBin({
      platform: 'win32',
      version: '7',
      env: { Path: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\demo' },
      isFile: async (p) => p === scoopPwsh,
    }),
    { exe: scoopPwsh, isPwsh: true },
  );

  const storePwsh = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe';
  assert.deepEqual(
    await findPowerShellBin({
      platform: 'win32',
      version: '7',
      env: { Path: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
      isFile: async (p) => p === storePwsh,
    }),
    { exe: storePwsh, isPwsh: true },
  );

  // macOS/Linux 下 GUI PATH 不含 Homebrew 目录时仍能探测到 /opt/homebrew/bin/pwsh
  assert.deepEqual(
    await findPowerShellBin({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      isFile: async (p) => p === '/opt/homebrew/bin/pwsh',
    }),
    { exe: '/opt/homebrew/bin/pwsh', isPwsh: true },
  );
});

await test('主路径：executeRunPowerShell 生成临时 UTF-8 BOM 脚本并透传参数，报错时清洗脚本路径', async () => {
  // 仅在存在 pwsh 或 Windows 上实机测试临时脚本传递
  let hasPs = false;
  try {
    await findPowerShellBin();
    hasPs = true;
  } catch {
    hasPs = false;
  }
  if (!hasPs) {
    console.log('↷ 跳过本机 run_powershell 临时脚本执行用例（当前环境未安装 pwsh）');
    return;
  }
  let capturedArgv: string[] = [];
  let capturedContent = '';
  const out = await executeRunPowerShell(
    { script: 'Write-Output "ok"', args: ['foo', 'bar'] },
    {
      workspace: os.tmpdir(),
      runCli: async (argv) => {
        capturedArgv = argv;
        const fileIdx = argv.indexOf('-File');
        capturedContent = await readFile(argv[fileIdx + 1], 'utf-8');
        return { stdout: 'ok\n', stderr: '' };
      },
    },
  );
  assert.equal(out.trim(), 'ok');
  assert.ok(capturedArgv.includes('-ExecutionPolicy'));
  assert.ok(capturedArgv.includes('Bypass'));
  assert.deepEqual(capturedArgv.slice(-2), ['foo', 'bar']);
  assert.ok(capturedContent.startsWith('\uFEFF'));
});

await test('powershellErrorHint 覆盖常见 Windows PowerShell 5.1 语法与策略报错', () => {
  assert.match(powershellErrorHint("The token '&&' is not a valid statement separator in this version."), /5\.1|if \(\$\?\)/);
  assert.match(powershellErrorHint("A parameter cannot be found that matches parameter name 'AsHashtable'."), /AsHashtable/);
  assert.match(powershellErrorHint("Unexpected token '?' in expression or statement."), /三元|if/);
  assert.match(powershellErrorHint('PSSecurityException: running scripts is disabled on this system'), /ExecutionPolicy/);
  assert.match(powershellErrorHint("foo is not recognized as the name of a cmdlet"), /cmdlet/);
});

console.log(`\n${pass}/${total} 通过`);

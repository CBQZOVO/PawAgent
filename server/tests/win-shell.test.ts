// Windows PowerShell 解析、-EncodedCommand 编码与 UTF-8/GB18030 输出解码单测
import assert from 'node:assert/strict';
import {
  buildWindowsInteractivePsArgs,
  buildWindowsPowerShellSpawn,
  decodeProcessOutput,
  encodePowerShellCommand,
  getEnvPath,
  getEnvPathKey,
  PS_UTF8_PRELUDE,
  resolveWindowsPowerShell,
  withWindowsUtf8Env,
} from '../src/tools/win-shell.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('resolveWindowsPowerShell 优先 pwsh.exe，其次系统自带 powershell.exe', () => {
  const withPwsh = resolveWindowsPowerShell({
    env: { PATH: 'C:\\Tools;C:\\Program Files\\PowerShell\\7', SystemRoot: 'C:\\Windows' },
    exists: (p) => p === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  });
  assert.equal(withPwsh.isPwsh, true);
  assert.equal(withPwsh.exe, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');

  const onlyWinPs = resolveWindowsPowerShell({
    env: { PATH: 'C:\\Tools', SystemRoot: 'C:\\Windows' },
    exists: (p) => p === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  });
  assert.equal(onlyWinPs.isPwsh, false);
  assert.equal(onlyWinPs.exe, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

test('buildWindowsPowerShellSpawn 使用 UTF-16LE -EncodedCommand 且前置 UTF-8 初始化', () => {
  const cmd = 'Write-Output "中文路径 C:\\工作\\测试"';
  const spec = buildWindowsPowerShellSpawn(cmd, {
    env: { SystemRoot: 'C:\\Windows' },
    exists: () => false,
    sta: true,
  });
  assert.equal(spec.file, 'powershell.exe');
  assert.ok(spec.args.includes('-NoProfile'));
  assert.ok(spec.args.includes('-NonInteractive'));
  assert.ok(spec.args.includes('-STA'));
  const encIdx = spec.args.indexOf('-EncodedCommand');
  assert.ok(encIdx >= 0);
  const decoded = Buffer.from(spec.args[encIdx + 1], 'base64').toString('utf16le');
  assert.equal(decoded, `${PS_UTF8_PRELUDE}\n${cmd}`);
  assert.equal(encodePowerShellCommand('abc'), Buffer.from('abc', 'utf16le').toString('base64'));
});

test('回归：Windows 下 PowerShell/原生命令输出 UTF-8（含 BOM）与 GBK/CP936 均不乱码', () => {
  // 1. UTF-8 正常中文
  const utf8 = Buffer.from('构建成功：共 3 个文件', 'utf-8');
  assert.equal(decodeProcessOutput(utf8, 'win32'), '构建成功：共 3 个文件');

  // 2. 带 UTF-8 BOM 的输出自动去 BOM
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('目录列表', 'utf-8')]);
  assert.equal(decodeProcessOutput(utf8Bom, 'win32'), '目录列表');

  // 3. 原生 Windows 命令（如 ipconfig / ping）输出的 GBK/CP936 字节流自动回退 GB18030 解码
  // "中文" 的 GBK 编码为 D6 D0 CE C4
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  assert.equal(decodeProcessOutput(gbk, 'win32'), '中文');
});

test('buildWindowsInteractivePsArgs 含 chcp 65001 与 UTF8Encoding 初始化', () => {
  const args = buildWindowsInteractivePsArgs();
  assert.equal(args[0], '-NoLogo');
  assert.equal(args[1], '-NoExit');
  assert.equal(args[2], '-Command');
  assert.ok(args[3].includes('UTF8Encoding'));
  assert.ok(args[3].includes('chcp 65001'));
});

test('withWindowsUtf8Env 仅在 win32 补齐缺失的 UTF-8 环境变量，不覆盖用户显式配置', () => {
  const mac = withWindowsUtf8Env({ PATH: '/usr/bin' }, 'darwin');
  assert.equal(mac.PYTHONUTF8, undefined);

  const win = withWindowsUtf8Env({ PATH: 'C:\\Windows', PYTHONIOENCODING: 'gbk' }, 'win32');
  assert.equal(win.PYTHONUTF8, '1');
  assert.equal(win.PYTHONIOENCODING, 'gbk');
  assert.equal(win.LESSCHARSET, 'utf-8');
});

test('回归：getEnvPathKey / getEnvPath 兼容 Windows 下的 Path、path、PATH 大小写', () => {
  assert.equal(getEnvPathKey({ Path: 'C:\\Tools' }, 'win32'), 'Path');
  assert.equal(getEnvPathKey({ path: 'C:\\Tools' }, 'win32'), 'path');
  assert.equal(getEnvPathKey({ PATH: 'C:\\Tools' }, 'win32'), 'PATH');
  assert.equal(getEnvPathKey({}, 'win32'), 'Path');
  assert.equal(getEnvPathKey({}, 'darwin'), 'PATH');
  assert.equal(getEnvPath({ Path: 'C:\\Py' }), 'C:\\Py');
  assert.equal(getEnvPath({ path: 'C:\\Py' }), 'C:\\Py');
  assert.equal(getEnvPath({ PATH: '/usr/bin' }), '/usr/bin');
  assert.equal(getEnvPath({}), '');
});

console.log(`\nwin-shell: ${pass}/${total} passed`);

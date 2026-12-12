// 统一单测入口：自动发现并隔离执行 <pkg>/tests/*.test.ts，避免 package.json 拼接几十条 && 长命令。
// 用法：
//   node scripts/run-tests.mjs <kernel|server|web> [关键字过滤...]
//   pnpm --filter @paw/server test [archive]
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const pkgName = process.argv[2];
const filters = process.argv.slice(3).filter((arg) => arg !== '--');

if (!pkgName || !['kernel', 'server', 'web'].includes(pkgName)) {
  console.error('用法：node scripts/run-tests.mjs <kernel|server|web> [过滤关键字...]');
  process.exit(2);
}

const pkgDir = path.join(repoRoot, pkgName);
const testsDir = path.join(pkgDir, 'tests');
if (!existsSync(testsDir)) {
  console.error(`找不到测试目录：${testsDir}`);
  process.exit(1);
}

// 统一解析 tsx CLI 入口，直接用当前 node 进程拉起（跨平台、无 pnpm 重复启动开销）
function resolveTsxCli() {
  for (const base of [pkgDir, path.join(repoRoot, 'server'), path.join(repoRoot, 'kernel'), repoRoot]) {
    const pkgJson = path.join(base, 'package.json');
    if (!existsSync(pkgJson)) continue;
    try {
      return createRequire(pkgJson).resolve('tsx/cli');
    } catch { /* 尝试下一个包 */ }
  }
  console.error('无法定位 tsx/cli，请先执行 pnpm install');
  process.exit(1);
}

const tsxCli = resolveTsxCli();

// 某些测试需要在 import 前隔离环境变量（例如 units.test.ts 需经 run-units.ts 切临时 PAW_DATA_DIR）
const ENTRY_OVERRIDES = {
  server: { 'units.test.ts': 'run-units.ts' },
};

const allTestFiles = readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort((a, b) => {
    // 核心聚合单测优先执行，尽早暴露基础回归
    if (a === 'units.test.ts') return -1;
    if (b === 'units.test.ts') return 1;
    return a.localeCompare(b);
  });

const selected = filters.length
  ? allTestFiles.filter((f) => filters.some((kw) => f.toLowerCase().includes(kw.toLowerCase())))
  : allTestFiles;

if (!selected.length) {
  console.error(filters.length
    ? `在 ${pkgName}/tests 中没有匹配 "${filters.join(', ')}" 的 *.test.ts 文件`
    : `${pkgName}/tests 中没有任何 *.test.ts 文件`);
  process.exit(1);
}

const tsxExtraArgs = pkgName === 'web' && existsSync(path.join(pkgDir, 'tsconfig.json'))
  ? ['--tsconfig', path.join(pkgDir, 'tsconfig.json')]
  : [];

const overrides = ENTRY_OVERRIDES[pkgName] || {};
const t0 = Date.now();

for (const file of selected) {
  const entry = overrides[file] || file;
  const fullEntry = path.join(testsDir, entry);
  const res = spawnSync(process.execPath, [tsxCli, ...tsxExtraArgs, fullEntry], {
    cwd: pkgDir,
    stdio: 'inherit',
  });
  if (res.error) {
    console.error(`✗ 无法启动测试 ${pkgName}/tests/${entry}:`, res.error.message);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`✗ 测试失败：${pkgName}/tests/${entry} (exit ${res.status ?? 'signal'})`);
    process.exit(res.status || 1);
  }
}

const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`✓ @paw/${pkgName}: ${selected.length} 个测试文件全部通过 (${sec}s)`);

// CI 检查：确保所有测试文件都会被对应包的 test 脚本执行，避免新建测试因命名不规范或漏注册被跳过。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const packages = [
  { dir: 'kernel', script: 'kernel/package.json' },
  { dir: 'server', script: 'server/package.json' },
  { dir: 'web', script: 'web/package.json' },
];

const problems = [];
for (const { dir, script } of packages) {
  const pkg = JSON.parse(readFileSync(path.join(root, script), 'utf8'));
  const command = String(pkg.scripts?.test ?? '');
  const files = readdirSync(path.join(root, dir, 'tests'));
  const usesAutoRunner = command.includes('scripts/run-tests.mjs') && command.includes(dir);

  if (usesAutoRunner) {
    if (!existsSync(path.join(root, 'scripts/run-tests.mjs'))) {
      problems.push(`${script} 引用了缺失的 scripts/run-tests.mjs`);
    }
    const tsTests = files.filter((f) => f.endsWith('.test.ts'));
    if (!tsTests.length) problems.push(`${dir}/tests 下未找到任何 *.test.ts 文件`);
    for (const file of files) {
      if (/\.(?:test|spec)\.(?:tsx|js|mjs|cjs)$|\.spec\.ts$/i.test(file)) {
        problems.push(`${dir}/tests/${file} 命名不符合 *.test.ts 规范，自动测试入口不会执行`);
      }
    }
    continue;
  }

  for (const file of files) {
    if (!file.endsWith('.test.ts')) continue;
    const aliases = file === 'units.test.ts' ? [file, 'run-units.ts'] : [file];
    if (!aliases.some((a) => command.includes(a))) problems.push(`${dir}/tests/${file} 未注册到 ${script}`);
  }
}

if (problems.length) {
  console.error('✗ 测试入口检查未通过：');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log('✓ 所有包的测试入口与 *.test.ts 命名均正常');

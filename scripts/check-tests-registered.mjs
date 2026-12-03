// CI 检查：新建的 *.test.ts 必须进入所属包的 test 脚本，否则不会被 pnpm test 执行。
// 不引入新依赖，只做字符串检查；units.test.ts 允许被 run-units.ts 间接启动。
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const packages = [
  { dir: 'kernel', script: 'kernel/package.json' },
  { dir: 'server', script: 'server/package.json' },
  { dir: 'web', script: 'web/package.json' },
];

const missing = [];
for (const { dir, script } of packages) {
  const pkg = JSON.parse(readFileSync(path.join(root, script), 'utf8'));
  const command = String(pkg.scripts?.test ?? '');
  for (const file of readdirSync(path.join(root, dir, 'tests'))) {
    if (!file.endsWith('.test.ts')) continue;
    const aliases = file === 'units.test.ts' ? [file, 'run-units.ts'] : [file];
    if (!aliases.some((a) => command.includes(a))) missing.push(`${dir}/tests/${file}`);
  }
}

if (missing.length) {
  console.error('✗ 以下测试文件没有加入 package.json 的 test 脚本，CI 不会执行：');
  for (const file of missing) console.error(`  - ${file}`);
  process.exit(1);
}
console.log('✓ 所有测试文件都已注册到 test 脚本');

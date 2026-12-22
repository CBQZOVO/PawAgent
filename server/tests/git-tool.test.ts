import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executeGitTool } from '../src/tools/git.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}\n `, err);
    process.exitCode = 1;
  }
}

const CHINESE_NAME = '人加班-行业分布.txt';

await test('回归：git_status / git_diff 输出中文文件名不得转义成八进制（模型读不懂 \\344\\272\\272）', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-git-quotepath-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@paw.local'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'paw-test'], { cwd: dir });
    await writeFile(path.join(dir, CHINESE_NAME), '内容\n');
    execFileSync('git', ['add', '-A'], { cwd: dir });

    const status = await executeGitTool('git_status', {}, dir);
    assert.ok(status.includes(CHINESE_NAME), `git_status 必须原样输出中文文件名，实际：${status}`);
    assert.ok(!/\\3\d\d/.test(status), `git_status 不得出现八进制转义，实际：${status}`);

    execFileSync('git', ['commit', '-q', '-m', '初始提交'], { cwd: dir });
    await writeFile(path.join(dir, CHINESE_NAME), '改过的内容\n');
    const diff = await executeGitTool('git_diff', {}, dir);
    assert.ok(diff.includes(CHINESE_NAME), `git_diff 必须原样输出中文文件名，实际：${diff}`);
    assert.ok(!/\\3\d\d/.test(diff), `git_diff 不得出现八进制转义，实际：${diff}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('主路径：git_status 仍能正常报告分支与改动（关掉转义不影响其他输出）', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-git-status-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@paw.local'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'paw-test'], { cwd: dir });
    await writeFile(path.join(dir, 'plain.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', '初始提交'], { cwd: dir });
    await writeFile(path.join(dir, 'plain.txt'), 'y\n');
    const status = await executeGitTool('git_status', {}, dir);
    assert.match(status, /## main/);
    assert.match(status, /M\s+plain\.txt/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\ngit-tool tests: ${passed} passed`);

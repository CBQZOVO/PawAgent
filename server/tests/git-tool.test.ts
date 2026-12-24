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

await test('happy：readGitDiffSummary 正确统计已修改与未跟踪文件的增删行数', async () => {
  const { parseGitNumstat, readGitDiffSummary } = await import('../src/fs-api.js');
  const parsed = parseGitNumstat('3\t1\tsrc/a.ts\n-\t-\tlogo.png\n');
  assert.deepEqual(parsed.get('src/a.ts'), { added: 3, removed: 1 });
  assert.deepEqual(parsed.get('logo.png'), { added: 0, removed: 0 });

  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-git-summary-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@paw.local'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'paw-test'], { cwd: dir });
    await writeFile(path.join(dir, 'tracked.txt'), 'line1\nline2\n');
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
    await writeFile(path.join(dir, 'tracked.txt'), 'line1\nline2-mod\nline3\n');
    await writeFile(path.join(dir, 'newfile.txt'), 'a\nb\n');
    const summary = await readGitDiffSummary(dir);
    assert.equal(summary.repo, true);
    assert.equal(summary.files.length, 2);
    assert.equal(summary.totalAdded, 4);
    assert.equal(summary.totalRemoved, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\ngit-tool tests: ${passed} passed`);

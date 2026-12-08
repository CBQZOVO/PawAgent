// 会话级 worktree 隔离测试（并行会话）。
// 用临时 PAW_DATA_DIR + 真实 git 仓库造场景，不 mock、不碰 ~/.paw。运行：pnpm --filter @paw/server test
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// PAW_DATA_DIR 必须在 import 前设置：worktree.ts/workspace.ts 在模块加载时就解析数据目录
const dataDir = await mkdtemp(path.join(tmpdir(), 'paw-worktree-test-'));
process.env.PAW_DATA_DIR = dataDir;

const {
  createWorktree,
  mergeWorktreeToBase,
  previewWorktreeMerge,
  removeWorktree,
  isWorktreePath,
  syncBaseIntoWorktree,
} = await import('../src/worktree.js');
const { listWorkspaces, setWorkspaceRoot } = await import('../src/workspace.js');
const exec = promisify(execFile);

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

async function git(args: string[], cwd: string): Promise<string> {
  return (await exec('git', args, { cwd })).stdout.trim();
}

// 造一个带初始提交的真实仓库
const repo = path.join(await mkdtemp(path.join(tmpdir(), 'paw-worktree-repo-')), 'demo');
await exec('git', ['init', '-q', repo]);
await exec('git', ['-C', repo, 'config', 'user.email', 'test@paw.local']);
await exec('git', ['-C', repo, 'config', 'user.name', 'paw-test']);
await writeFile(path.join(repo, 'README.md'), '# demo\n');
await exec('git', ['-C', repo, 'add', '.']);
await exec('git', ['-C', repo, 'commit', '-q', '-m', 'init']);

try {
  await test('验收：并行会话主路径——创建检出、隔离改动、干净清理', async () => {
    // 1. 创建：返回的检出目录真实存在，且检出了独立分支
    const wt = await createWorktree(repo, 'sess01');
    assert.equal(wt.branch, 'paw/sess01');
    assert.ok(existsSync(wt.path), 'worktree 目录应已创建');
    assert.ok(existsSync(path.join(wt.path, 'README.md')), '检出里应有仓库文件');
    assert.equal(await git(['rev-parse', '--abbrev-ref', 'HEAD'], wt.path), 'paw/sess01', '检出应处于隔离分支');
    assert.match(await git(['worktree', 'list'], repo), /paw\/sess01/);

    // 2. 隔离：在检出里的改动不影响源仓库工作区
    await writeFile(path.join(wt.path, 'feature.ts'), 'export const x = 1;\n');
    await exec('git', ['-C', wt.path, 'add', '.']);
    await exec('git', ['-C', wt.path, 'commit', '-q', '-m', 'feature']);
    const srcStatus = await git(['status', '--porcelain'], repo);
    assert.equal(srcStatus, '', '源仓库工作区应保持干净');
    const srcLog = await git(['log', '--oneline', 'HEAD'], repo);
    assert.ok(!srcLog.includes('feature'), '源仓库 HEAD 不应包含检出里的提交');

    // 3. 清理：检出目录和分支都消失，源仓库完好
    const res = await removeWorktree(wt.path, wt.branch);
    assert.deepEqual(res, { removed: true });
    assert.ok(!existsSync(wt.path), '检出目录应已删除');
    await assert.rejects(() => git(['rev-parse', '--verify', 'paw/sess01'], repo), undefined, '分支应已删除');
    assert.ok(existsSync(path.join(repo, 'README.md')), '源仓库应完好');
  });

  await test('有未提交改动时拒绝清理并返回 dirty', async () => {
    const wt = await createWorktree(repo, 'dirty1');
    await writeFile(path.join(wt.path, 'wip.txt'), '半成品\n');
    const res = await removeWorktree(wt.path, wt.branch);
    assert.equal(res.removed, false);
    assert.equal(res.dirty, true, '应返回 dirty 而不是删掉工作成果');
    assert.ok(existsSync(wt.path), '检出应被保留');
    // 收尾：手动删掉半成品后能正常清理
    await exec('git', ['-C', wt.path, 'clean', '-fdq']);
    const res2 = await removeWorktree(wt.path, wt.branch);
    assert.equal(res2.removed, true);
  });

  await test('非 git 目录创建会报错', async () => {
    const plain = await mkdtemp(path.join(tmpdir(), 'paw-worktree-plain-'));
    await assert.rejects(() => createWorktree(plain, 'nope1'), /不是 git 仓库/);
  });

  await test('空仓库（无提交）创建会报错', async () => {
    const empty = path.join(await mkdtemp(path.join(tmpdir(), 'paw-worktree-empty-')), 'fresh');
    await exec('git', ['init', '-q', empty]);
    await assert.rejects(() => createWorktree(empty, 'nope2'), /没有.*提交/);
  });

  await test('拒绝把主仓库本身当 worktree 清理', async () => {
    await assert.rejects(() => removeWorktree(repo), /主仓库|不是 git|porcelain/i);
  });

  await test('isWorktreePath 只认 Paw 的检出目录', async () => {
    const wt = await createWorktree(repo, 'idpath');
    assert.equal(isWorktreePath(wt.path), true);
    assert.equal(isWorktreePath(path.join(wt.path, 'sub', 'dir')), true);
    assert.equal(isWorktreePath(repo), false);
    assert.equal(isWorktreePath(path.join(repo, 'src')), false);
    await removeWorktree(wt.path, wt.branch);
  });

  await test('worktree 路径设为当前工作区时不登记进工作区列表', async () => {
    const wt = await createWorktree(repo, 'reg001');
    await setWorkspaceRoot(wt.path);
    await setWorkspaceRoot(repo); // 切走：检出路径从未入库，列表里不该有残留
    const list = await listWorkspaces();
    assert.ok(!list.includes(wt.path), '检出目录不应混入用户的工作区列表');
    assert.ok(list.includes(repo), '普通目录应登记');
    await removeWorktree(wt.path, wt.branch);
  });

  await test('语义化分支名 + 无冲突 Squash Merge 完整合回主分支', async () => {
    const wt = await createWorktree(repo, 'sess-abc123', { branchSlug: 'OAuth Login!' });
    assert.equal(wt.branch, 'paw/oauth-login-abc123');
    assert.equal(wt.source, path.resolve(repo));
    assert.ok(wt.baseBranch && wt.baseCommit);

    await writeFile(path.join(wt.path, 'feature.txt'), 'oauth ok\n');
    await exec('git', ['-C', wt.path, 'add', 'feature.txt']);
    await exec('git', ['-C', wt.path, 'commit', '-m', 'add oauth']);

    const preview = await previewWorktreeMerge({
      wtPath: wt.path,
      branch: wt.branch,
      sourceRepo: wt.source,
      baseBranch: wt.baseBranch,
    });
    assert.equal(preview.ahead, 1);
    assert.deepEqual(preview.changedFiles, ['feature.txt']);
    assert.equal(preview.conflicts.length, 0);
    assert.equal(preview.canMerge, true);

    const merged = await mergeWorktreeToBase({
      wtPath: wt.path,
      branch: wt.branch,
      sourceRepo: wt.source,
      baseBranch: wt.baseBranch,
      mode: 'squash',
      commitMessage: 'feat: oauth login',
    });
    assert.equal(merged.ok, true);
    assert.equal(existsSync(path.join(repo, 'feature.txt')), true);
    await removeWorktree(wt.path, wt.branch);
  });

  await test('主仓库有未提交改动时拒绝合并（保护用户现场）', async () => {
    const wt = await createWorktree(repo, 'dirtymain', { branchSlug: 'safe' });
    await writeFile(path.join(wt.path, 'ok.txt'), '1\n');
    await exec('git', ['-C', wt.path, 'add', 'ok.txt']);
    await exec('git', ['-C', wt.path, 'commit', '-m', 'add ok']);

    // 主仓库制造未提交改动
    await writeFile(path.join(repo, 'untracked-main.txt'), 'wip\n');
    try {
      const preview = await previewWorktreeMerge({
        wtPath: wt.path,
        branch: wt.branch,
        sourceRepo: wt.source,
        baseBranch: wt.baseBranch,
      });
      assert.equal(preview.mainDirty, true);
      assert.equal(preview.canMerge, false);
      await assert.rejects(
        () => mergeWorktreeToBase({
          wtPath: wt.path,
          branch: wt.branch,
          sourceRepo: wt.source,
          baseBranch: wt.baseBranch,
        }),
        /主仓库存在未提交改动/,
      );
    } finally {
      await exec('git', ['-C', repo, 'clean', '-fd', 'untracked-main.txt']);
      await removeWorktree(wt.path, wt.branch);
    }
  });

  await test('merge-tree 无污染检测冲突，且 syncBaseIntoWorktree 把冲突隔离在 worktree 内', async () => {
    await writeFile(path.join(repo, 'shared.txt'), 'line1\n');
    await exec('git', ['-C', repo, 'add', 'shared.txt']);
    await exec('git', ['-C', repo, 'commit', '-m', 'base shared']);

    const wt = await createWorktree(repo, 'conf01', { branchSlug: 'conflict' });
    // worktree 改同一行
    await writeFile(path.join(wt.path, 'shared.txt'), 'from-wt\n');
    await exec('git', ['-C', wt.path, 'add', 'shared.txt']);
    await exec('git', ['-C', wt.path, 'commit', '-m', 'wt change']);
    // 主仓库也改同一行
    await writeFile(path.join(repo, 'shared.txt'), 'from-main\n');
    await exec('git', ['-C', repo, 'add', 'shared.txt']);
    await exec('git', ['-C', repo, 'commit', '-m', 'main change']);

    const preview = await previewWorktreeMerge({
      wtPath: wt.path,
      branch: wt.branch,
      sourceRepo: wt.source,
      baseBranch: wt.baseBranch,
    });
    assert.ok(preview.conflicts.includes('shared.txt'));
    assert.equal(preview.canMerge, false);
    // 主仓库工作区保持完全干净
    assert.equal(await git(['status', '--porcelain'], repo), '');

    // 把主分支同步进 worktree，冲突隔离在 worktree 内
    const synced = await syncBaseIntoWorktree({
      wtPath: wt.path,
      sourceRepo: wt.source,
      baseBranch: wt.baseBranch,
    });
    assert.equal(synced.ok, false);
    assert.ok(synced.conflicts.includes('shared.txt'));
    // 中止冲突后清理
    await exec('git', ['-C', wt.path, 'merge', '--abort']);
    await removeWorktree(wt.path, wt.branch);
  });
} finally {
  await exec('git', ['worktree', 'prune'], { cwd: repo }).catch(() => {});
}

console.log(`\nworktree: ${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;

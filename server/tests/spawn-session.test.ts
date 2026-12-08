// ADE 异步派生会话测试：验证语义化 worktree 派生、1 层防递归守卫、并发上限、收件箱未读落盘与状态查询。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const dataDir = await mkdtemp(path.join(tmpdir(), 'paw-spawn-test-'));
process.env.PAW_DATA_DIR = dataDir;
// 单测期间关闭系统通知，避免往宿主机通知中心弹假通知
process.env.PAW_NOTIFY = '0';

const { getSession, upsertSession } = await import('../src/db.js');
const { deliverNotification } = await import('../src/notify.js');
const { removeWorktree } = await import('../src/worktree.js');
const {
  MAX_CONCURRENT_SPAWNS,
  buildSpawnedPrompt,
  listSpawnedSessions,
  spawnParallelSession,
} = await import('../src/spawn.js');

const exec = promisify(execFile);
const repo = path.join(await mkdtemp(path.join(tmpdir(), 'paw-spawn-repo-')), 'demo');
await exec('git', ['init', '-q', repo]);
await exec('git', ['-C', repo, 'config', 'user.email', 'test@paw.local']);
await exec('git', ['-C', repo, 'config', 'user.name', 'paw-test']);
await writeFile(path.join(repo, 'README.md'), '# demo\n');
await exec('git', ['-C', repo, 'add', '.']);
await exec('git', ['-C', repo, 'commit', '-m', 'init']);

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const fakeGateway = { baseUrl: 'http://127.0.0.1:1', apiKey: 'test', model: 'test-model' };

try {
  await test('buildSpawnedPrompt 注入隔离分支、文件所有权与父会话信息', () => {
    const p = buildSpawnedPrompt('实现登录页', {
      parentTitle: '重构认证模块',
      branch: 'paw/login-ui-1234',
      baseBranch: 'main',
      ownedPaths: ['web/src/Login.tsx'],
    });
    assert.ok(p.includes('重构认证模块'));
    assert.ok(p.includes('paw/login-ui-1234'));
    assert.ok(p.includes('web/src/Login.tsx'));
    assert.ok(p.endsWith('实现登录页'));
  });

  await test('spawnParallelSession 异步创建 worktree 会话、完成后写收件箱未读且禁止 2 层递归派生', async () => {
    upsertSession({
      id: 'coord-1',
      title: '统筹会话',
      workspace: repo,
      updatedAt: 1000,
      messages: [],
    });

    let finish!: () => void;
    const gate = new Promise<void>((r) => { finish = r; });

    const info = await spawnParallelSession({
      parentSessionId: 'coord-1',
      workspace: repo,
      title: '登录接口',
      prompt: '实现 /api/login',
      branchSlug: 'login-api',
      ownedPaths: ['server/src/auth.ts'],
      gateway: fakeGateway,
      _runner: async () => {
        await gate;
        return { ok: true, output: '已完成登录接口并通过测试' };
      },
    });

    assert.ok(info.worktreeBranch?.startsWith('paw/login-api-'));
    assert.equal(info.worktreeSource, path.resolve(repo));

    // 运行中状态可被父会话查询到
    const runningList = listSpawnedSessions('coord-1');
    assert.equal(runningList.length, 1);
    assert.equal(runningList[0].status, 'running');

    // 禁止子会话继续递归派生（1 层扇出守卫）
    await assert.rejects(
      () => spawnParallelSession({
        parentSessionId: info.sessionId,
        workspace: info.workspace,
        title: '套娃任务',
        prompt: '不应允许',
        gateway: fakeGateway,
        _runner: async () => ({ ok: true, output: 'no' }),
      }),
      /禁止继续递归派生/,
    );

    // 放行后台任务完成，校验落盘与收件箱未读水位
    finish();
    await new Promise((r) => setTimeout(r, 40));
    const saved = getSession(info.sessionId);
    assert.equal(saved?.lastReadAt, 0);
    assert.equal(saved?.lastFinishStatus, 'done');
    assert.equal(listSpawnedSessions('coord-1')[0].status, 'done');

    await removeWorktree(info.workspace, info.worktreeBranch);
  });

  await test(`并发上限守卫：同一父会话最多同时运行 ${MAX_CONCURRENT_SPAWNS} 个派生会话`, async () => {
    upsertSession({
      id: 'coord-cap',
      title: '并发测试',
      workspace: repo,
      updatedAt: 1000,
      messages: [],
    });
    const releases: Array<() => void> = [];
    const spawned: Array<{ workspace: string; branch?: string }> = [];

    for (let i = 0; i < MAX_CONCURRENT_SPAWNS; i++) {
      const p = new Promise<void>((r) => releases.push(r));
      const info = await spawnParallelSession({
        parentSessionId: 'coord-cap',
        workspace: repo,
        title: `子任务 ${i}`,
        prompt: `do ${i}`,
        useWorktree: false,
        gateway: fakeGateway,
        _runner: async () => { await p; return { ok: true, output: 'ok' }; },
      });
      spawned.push({ workspace: info.workspace, branch: info.worktreeBranch });
    }

    await assert.rejects(
      () => spawnParallelSession({
        parentSessionId: 'coord-cap',
        workspace: repo,
        title: '超限任务',
        prompt: 'overflow',
        useWorktree: false,
        gateway: fakeGateway,
        _runner: async () => ({ ok: true, output: 'no' }),
      }),
      /正在运行/,
    );

    for (const r of releases) r();
    await new Promise((r) => setTimeout(r, 40));
  });

  await test('回归：桌面端桥在线时服务端通知优先走 Electron 桥而不回落 osascript（避免脚本编辑器图标）', async () => {
    const token = 'notify-bridge-secret';
    const received: Array<{ title: string; body: string }> = [];
    const srv = http.createServer((req, res) => {
      if (req.url !== '/notify' || req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        received.push(JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const bridgeFile = path.join(dataDir, 'bridge-notify.json');
    await writeFile(bridgeFile, JSON.stringify({ url: `http://127.0.0.1:${addr.port}`, token }), 'utf-8');

    let osascriptCalled = false;
    try {
      const ch = await deliverNotification('并行任务「登录接口」已完成', 'Paw', {
        bridgeFile,
        envValue: '1',
        platform: 'darwin',
        execOsascript: async () => { osascriptCalled = true; },
      });
      assert.equal(ch, 'desktop');
      assert.equal(osascriptCalled, false);
      assert.deepEqual(received, [{ title: 'Paw', body: '并行任务「登录接口」已完成' }]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // 桌面端桥不可用时（纯浏览器/CLI 模式），macOS 才回落 osascript
    let fallbackScript = '';
    const chFallback = await deliverNotification('并行任务「子任务 0」已完成', 'Paw', {
      bridgeFile: path.join(dataDir, 'non-existent-bridge.json'),
      envValue: '1',
      platform: 'darwin',
      execOsascript: async (script) => { fallbackScript = script; },
    });
    assert.equal(chFallback, 'osascript');
    assert.ok(fallbackScript.includes('并行任务「子任务 0」已完成'));

    // PAW_NOTIFY=0 时完全静默
    const chOff = await deliverNotification('不会发出', 'Paw', {
      bridgeFile,
      envValue: '0',
      platform: 'darwin',
      execOsascript: async () => { throw new Error('should not run'); },
    });
    assert.equal(chOff, 'disabled');
  });
} finally {
  await exec('git', ['worktree', 'prune'], { cwd: repo }).catch(() => {});
}

console.log(`\nspawn-session: ${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;

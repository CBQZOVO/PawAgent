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

const { getSession, deleteSession, upsertSession } = await import('../src/db.js');
const { deliverNotification } = await import('../src/notify.js');
const { removeWorktree } = await import('../src/worktree.js');
const {
  MAX_CONCURRENT_SPAWNS,
  buildSpawnedPrompt,
  getSpawnedSessionDetail,
  isSpawnedSessionRunning,
  listSpawnedSessions,
  spawnParallelSession,
  stopSpawnedSession,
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

  await test('回归：派生任务超时中止时翻译为可读中文原因，不再把 AbortError 裸露为 This operation was aborted', async () => {
    const info = await spawnParallelSession({
      workspace: repo,
      title: '超时翻译回归',
      prompt: 'test abort message',
      useWorktree: false,
      gateway: { baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'm' },
      _timeouts: { idleMs: 60, maxMs: 5000 },
      _runner: (_s, _p, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }),
    });
    const deadline = Date.now() + 2000;
    while (isSpawnedSessionRunning(info.sessionId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const saved = getSession(info.sessionId);
    assert.equal(saved?.lastFinishStatus, 'error');
    const errMsg = saved?.messages?.[1]?.error || '';
    assert.ok(!errMsg.includes('This operation was aborted'), `不应裸露 AbortError 英文原文，实际: ${errMsg}`);
    assert.match(errMsg, /无新进展，已自动中止/);
  });

  await test('主路径：listSpawnedSessions 附带错误原因/工作区/摘要，getSpawnedSessionDetail 支持父会话查子会话详情并隔离跨会话访问', async () => {
    const parentId = 'parent-inspect-1';
    upsertSession({ id: parentId, title: '统筹主会话', messages: [], updatedAt: Date.now(), workspace: repo });
    const info = await spawnParallelSession({
      parentSessionId: parentId,
      workspace: repo,
      title: '可查详情的子任务',
      prompt: '检查详情',
      useWorktree: false,
      gateway: { baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'm' },
      _runner: async (s) => {
        s.messages[1].content.push({ type: 'tool-call', id: 'tc1', name: 'write_file', summary: '写入脚本', ok: true, output: 'ok' });
        return { ok: false, output: '已完成 80%，准备收尾时失败', error: '模拟构建失败：缺少依赖' };
      },
    });
    const deadline = Date.now() + 2000;
    while (isSpawnedSessionRunning(info.sessionId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const list = listSpawnedSessions(parentId);
    const hit = list.find((x) => x.sessionId === info.sessionId);
    assert.ok(hit);
    assert.equal(hit!.status, 'error');
    assert.equal(hit!.error, '模拟构建失败：缺少依赖');
    assert.equal(hit!.workspace, repo);
    assert.equal(hit!.toolSteps, 1);
    assert.ok(hit!.lastTool?.includes('write_file'));
    assert.ok(hit!.resultPreview?.includes('已完成 80%'));

    const detail = getSpawnedSessionDetail(parentId, info.sessionId);
    assert.ok(detail);
    assert.equal(detail!.error, '模拟构建失败：缺少依赖');
    assert.equal(detail!.recentSteps.length, 1);
    assert.equal(detail!.recentSteps[0].name, 'write_file');
    assert.ok(detail!.finalReply.includes('已完成 80%'));

    // 跨父会话隔离：其他会话不能查该子会话详情
    assert.equal(getSpawnedSessionDetail('other-parent', info.sessionId), null);
  });

  await test('回归：派生并行会话运行期间实时落盘中间进度，list_spawned_sessions 与 getSession 在未结束前即可看到工具步骤', async () => {
    const parentId = 'parent-live-progress';
    upsertSession({ id: parentId, title: '统筹实时观测', messages: [], updatedAt: Date.now(), workspace: repo });

    let releaseEnd!: () => void;
    const endGate = new Promise<void>((r) => { releaseEnd = r; });

    const info = await spawnParallelSession({
      parentSessionId: parentId,
      workspace: repo,
      title: '运行中可见进度',
      prompt: '执行两步工具',
      useWorktree: false,
      gateway: fakeGateway,
      _events: async function* () {
        yield { type: 'tool_start', id: 'live-tc-1', name: 'read_file', summary: '读取配置', args: { path: 'README.md' } };
        yield { type: 'tool_done', id: 'live-tc-1', name: 'read_file', ok: true, output: '# demo' };
        yield { type: 'text', delta: '已读取完成，准备修改' };
        await endGate;
      },
    });

    // 等待第一步 tool_done 落盘，此时任务仍在运行中
    const waitStart = Date.now();
    while (Date.now() - waitStart < 1500) {
      const snap = getSession(info.sessionId);
      if ((snap?.messages[1]?.content?.length ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(isSpawnedSessionRunning(info.sessionId), true, '任务此时仍应处于运行态');
    const liveDetail = getSpawnedSessionDetail(parentId, info.sessionId);
    assert.equal(liveDetail?.status, 'running');
    assert.equal(liveDetail?.toolSteps, 1, '运行中父会话必须能看到已执行的工具步数，而不是 0');
    assert.equal(liveDetail?.recentSteps[0]?.name, 'read_file');

    releaseEnd();
    const deadline = Date.now() + 2000;
    while (isSpawnedSessionRunning(info.sessionId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const finalDetail = getSpawnedSessionDetail(parentId, info.sessionId);
    assert.equal(finalDetail?.status, 'done');
    assert.ok(finalDetail?.finalReply.includes('已读取完成'));
  });

  await test('回归：stopSpawnedSession 立即中止后台派生会话并释放并发槽，删除运行中会话不再复活', async () => {
    const parentId = 'parent-stop-1';
    upsertSession({ id: parentId, title: '统筹停止测试', messages: [], updatedAt: Date.now(), workspace: repo });

    let aborted1 = false;
    const info1 = await spawnParallelSession({
      parentSessionId: parentId,
      workspace: repo,
      title: '可手动停止的子任务',
      prompt: '长任务',
      useWorktree: false,
      gateway: fakeGateway,
      _runner: async (_s, _p, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted1 = true; reject(new Error('This operation was aborted')); }, { once: true });
      }),
    });

    assert.equal(isSpawnedSessionRunning(info1.sessionId), true);
    assert.equal(stopSpawnedSession(info1.sessionId), true);
    assert.equal(aborted1, true, '必须触发 AbortController 中止底层请求');
    assert.equal(isSpawnedSessionRunning(info1.sessionId), false, '停止后必须立即释放运行态与并发槽');
    await new Promise((r) => setTimeout(r, 40));
    const saved1 = getSession(info1.sessionId);
    assert.equal(saved1?.messages[1]?.stopped, true);
    assert.equal(saved1?.messages[1]?.error, undefined, '手动停止不应写入原始 AbortError');

    // 删除运行中会话：中止后不得回写复活
    const info2 = await spawnParallelSession({
      parentSessionId: parentId,
      workspace: repo,
      title: '删除时中止的子任务',
      prompt: '长任务2',
      useWorktree: false,
      gateway: fakeGateway,
      _runner: async (_s, _p, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
      }),
    });
    stopSpawnedSession(info2.sessionId, { deleted: true });
    deleteSession(info2.sessionId);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(getSession(info2.sessionId), null, '已删除的运行中派生会话绝不能被后台任务复活');
  });
} finally {
  await exec('git', ['worktree', 'prune'], { cwd: repo }).catch(() => {});
}

console.log(`\nspawn-session: ${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Session } from '@paw/shared';
import {
  groupTasksByWorkspace,
  inferWorktreeRepoName,
  partitionPinnedTasks,
  resolveSessionTaskStatus,
  summarizeTaskCounts,
} from '../src/lib/task-board.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const mkSession = (overrides: Partial<Session> & { id: string }): Session => ({
  title: overrides.id,
  messages: [],
  updatedAt: 1000,
  ...overrides,
});

test('resolveSessionTaskStatus 优先级：等待审批 > 运行中 > ask > 出错 > 已完成', () => {
  const s = mkSession({ id: 's1' });
  // 运行中且挂着审批卡 -> waiting（不是 running）
  assert.equal(
    resolveSessionTaskStatus(s, {
      runningIds: new Set(['s1']),
      waitingPermIds: new Set(['s1']),
    }),
    'waiting',
  );
  // 仅运行中 -> running
  assert.equal(
    resolveSessionTaskStatus(s, { runningIds: new Set(['s1']) }),
    'running',
  );
  // 未读 ask -> waiting
  assert.equal(
    resolveSessionTaskStatus(s, {
      runningIds: new Set(),
      unreadFinished: new Map([['s1', 'ask']]),
    }),
    'waiting',
  );
  // 末尾消息带未答复 ask 块 -> waiting；已答复 -> done
  const withAsk = mkSession({
    id: 's2',
    messages: [{
      id: 'm1',
      role: 'assistant',
      ts: 1000,
      content: [{ type: 'ask', questions: [{ question: '继续？', options: ['是', '否'] }] }],
    }],
  });
  assert.equal(resolveSessionTaskStatus(withAsk, { runningIds: new Set() }), 'waiting');
  const answeredAsk = mkSession({
    id: 's2b',
    messages: [{
      id: 'm1',
      role: 'assistant',
      ts: 1000,
      content: [{ type: 'ask', questions: [{ question: '继续？', options: ['是', '否'] }], answer: '是' }],
    }],
  });
  assert.equal(resolveSessionTaskStatus(answeredAsk, { runningIds: new Set() }), 'done');

  // 末尾消息出错 -> error
  const withErr = mkSession({
    id: 's3',
    messages: [{ id: 'm1', role: 'assistant', ts: 1000, content: [], error: 'timeout' }],
  });
  assert.equal(resolveSessionTaskStatus(withErr, { runningIds: new Set() }), 'error');

  // 普通会话 -> done
  assert.equal(resolveSessionTaskStatus(s, { runningIds: new Set() }), 'done');
});

test('inferWorktreeRepoName 能从 worktree 目录名还原源仓库名', () => {
  assert.equal(
    inferWorktreeRepoName('/Users/me/.paw/worktrees/PawAgent-paw-abc123', 'abc123'),
    'PawAgent',
  );
  assert.equal(
    inferWorktreeRepoName('/Users/me/.paw/worktrees/my-app-paw-s_1', 's_1'),
    'my-app',
  );
  assert.equal(
    inferWorktreeRepoName('/Users/me/work/PawAgent', 'abc123'),
    null,
  );
});

test('groupTasksByWorkspace 把同一仓库的 worktree 并行会话聚合到主仓库下，并按状态优先级排序', () => {
  const mainRepo = '/repo/PawAgent';
  const otherRepo = '/repo/Other';
  const sessions: Session[] = [
    mkSession({ id: 'done1', workspace: mainRepo, updatedAt: 5000 }),
    mkSession({
      id: 'wtRun',
      workspace: '/Users/me/.paw/worktrees/PawAgent-paw-wtRun',
      worktreeBranch: 'paw/wtRun',
      updatedAt: 2000,
    }),
    mkSession({
      id: 'wtWait',
      workspace: '/Users/me/.paw/worktrees/PawAgent-paw-wtWait',
      worktreeBranch: 'paw/wtWait',
      updatedAt: 1000,
    }),
    mkSession({ id: 'otherDone', workspace: otherRepo, updatedAt: 9000 }),
    mkSession({ id: 'free', updatedAt: 8000 }),
  ];

  const input = {
    runningIds: new Set(['wtRun', 'wtWait']),
    waitingPermIds: new Set(['wtWait']),
  };

  const counts = summarizeTaskCounts(sessions, input);
  assert.deepEqual(counts, { total: 5, waiting: 1, running: 1, error: 0, done: 3 });

  const groups = groupTasksByWorkspace(sessions, [mainRepo, otherRepo], input);
  assert.equal(groups.length, 3);
  // 有活跃任务的 PawAgent 排第一，且聚合了主会话 + 两个 worktree 并行会话
  assert.equal(groups[0].key, mainRepo);
  assert.equal(groups[0].label, 'PawAgent');
  assert.deepEqual(
    groups[0].sessions.map((x) => [x.session.id, x.status]),
    [['wtWait', 'waiting'], ['wtRun', 'running'], ['done1', 'done']],
  );
  // 「其他会话」沉底
  assert.equal(groups[2].key, '__recent__');

  // 状态筛选只保留匹配任务
  const onlyWaiting = groupTasksByWorkspace(sessions, [mainRepo, otherRepo], input, 'waiting');
  assert.equal(onlyWaiting.length, 1);
  assert.deepEqual(onlyWaiting[0].sessions.map((x) => x.session.id), ['wtWait']);
});

test('已归档会话自动排除在任务面板汇总与工作区分组之外；空工作区在全部视图下保留', () => {
  const repo = '/repo/PawAgent';
  const emptyRepo = '/repo/EmptyProject';
  const sessions: Session[] = [
    mkSession({ id: 'active1', workspace: repo, updatedAt: 2000 }),
    mkSession({ id: 'arch1', workspace: repo, archived: true, updatedAt: 3000 }),
  ];
  const counts = summarizeTaskCounts(sessions, { runningIds: new Set() });
  assert.equal(counts.total, 1);
  const groups = groupTasksByWorkspace(sessions, [repo, emptyRepo], { runningIds: new Set() });
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].sessions.map((x) => x.session.id), ['active1']);
  assert.equal(groups[1].key, emptyRepo);
  assert.equal(groups[1].sessions.length, 0);
  // 指定状态筛选时不显示空工作区
  const onlyDone = groupTasksByWorkspace(sessions, [repo, emptyRepo], { runningIds: new Set() }, 'done');
  assert.equal(onlyDone.length, 1);
});

test('回归：派生并行任务与合回主分支弹窗使用 .modal 容器类名，避免背景透明样式崩坏', () => {
  const spawnSrc = readFileSync(resolve(import.meta.dirname, '../src/components/SpawnSessionModal.tsx'), 'utf8');
  const mergeSrc = readFileSync(resolve(import.meta.dirname, '../src/components/WorktreeMergeModal.tsx'), 'utf8');
  const css = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');

  assert.doesNotMatch(spawnSrc, /\bmodal-card\b/, 'SpawnSessionModal 不应使用未定义的 modal-card 类名');
  assert.doesNotMatch(mergeSrc, /\bmodal-card\b/, 'WorktreeMergeModal 不应使用未定义的 modal-card 类名');
  assert.match(spawnSrc, /className="modal wt-modal"/);
  assert.match(mergeSrc, /className="modal wt-modal"/);
  assert.match(css, /\.modal\.wt-modal\s*\{[^}]*overflow:\s*hidden/, 'styles.css 应通过 .modal.wt-modal 压过通用 .modal 的尺寸设置');
});

test('置顶会话拆分到「置顶」分组且不重复出现在原工作区分组，已归档会话自动排除', () => {
  const repo = '/repo/PawAgent';
  const sessions: Session[] = [
    mkSession({ id: 'p-done', workspace: repo, pinned: true, updatedAt: 5000 }),
    mkSession({ id: 'p-run', workspace: repo, pinned: true, updatedAt: 2000 }),
    mkSession({ id: 'p-arch', workspace: repo, pinned: true, archived: true, updatedAt: 9000 }),
    mkSession({ id: 'normal', workspace: repo, updatedAt: 3000 }),
  ];
  const input = { runningIds: new Set(['p-run']) };
  const { pinned, unpinned } = partitionPinnedTasks(sessions, input, 'all');
  // 置顶组内运行中排在已完成前面，且已归档会话不出现
  assert.deepEqual(pinned.map((x) => x.session.id), ['p-run', 'p-done']);
  assert.deepEqual(unpinned.map((s) => s.id), ['normal']);
  // 状态筛选同时作用于置顶组
  const onlyRunning = partitionPinnedTasks(sessions, input, 'running');
  assert.deepEqual(onlyRunning.pinned.map((x) => x.session.id), ['p-run']);
  // 置顶会话仍计入顶部状态总数汇总
  const counts = summarizeTaskCounts(sessions, input);
  assert.equal(counts.total, 3);
  assert.equal(counts.running, 1);
});

console.log(`\n${pass}/${total} 通过`);

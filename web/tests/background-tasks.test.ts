import assert from 'node:assert/strict';
import type { BgJobView } from '../src/api/client.js';
import { computeBgPopoverPos, getBgChipMeta, shortJobCwd } from '../src/lib/background-tasks.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const mkJob = (overrides: Partial<BgJobView> & { id: string }): BgJobView => ({
  cmd: 'echo ok',
  cwd: '/Users/bollo/Workspaces/09-Live2D/demo',
  daemon: false,
  status: 'exited',
  exitCode: 0,
  startedAt: 1000,
  endedAt: 2000,
  ...overrides,
});

test('回归：后台任务面板位于顶栏左侧时不能向左溢出视口被裁切', () => {
  // 模拟顶栏标题右侧紧跟徽标（anchor.left=260），面板默认左对齐且 left >= margin
  const pos = computeBgPopoverPos({ left: 260, bottom: 52 }, { width: 1280, height: 800 });
  assert.equal(pos.left, 260);
  assert.equal(pos.top, 60);
  assert.ok(pos.left + pos.width <= 1280 - 12);

  // 模拟徽标靠近窗口右侧时自动向左夹紧，不溢出右边界
  const rightClamped = computeBgPopoverPos({ left: 1120, bottom: 52 }, { width: 1280, height: 800 });
  assert.equal(rightClamped.left, 1280 - rightClamped.width - 12);
  assert.ok(rightClamped.left >= 12);

  // 模拟窄屏时宽度自动收缩并保留左右边距
  const narrow = computeBgPopoverPos({ left: 100, bottom: 52 }, { width: 360, height: 640 });
  assert.equal(narrow.width, 336);
  assert.equal(narrow.left, 12);
});

test('回归：后台任务全部结束后徽标必须区分已完成与运行中状态', () => {
  const allDoneOk = [
    mkJob({ id: 'j1', status: 'exited', exitCode: 0 }),
    mkJob({ id: 'j2', status: 'exited', exitCode: 0 }),
    mkJob({ id: 'j3', status: 'exited', exitCode: 0 }),
  ];
  assert.deepEqual(getBgChipMeta(allDoneOk), { label: '3 个已完成', tone: 'ok' });

  const withFail = [
    mkJob({ id: 'j1', status: 'exited', exitCode: 0 }),
    mkJob({ id: 'j2', status: 'exited', exitCode: 1 }),
  ];
  assert.deepEqual(getBgChipMeta(withFail), { label: '2 个已结束', tone: 'fail' });

  const withRunning = [
    mkJob({ id: 'j1', status: 'running', exitCode: null, endedAt: null }),
    mkJob({ id: 'j2', status: 'exited', exitCode: 0 }),
  ];
  assert.deepEqual(getBgChipMeta(withRunning), { label: '1 个运行中', tone: 'running' });
});

test('shortJobCwd 提取末级目录名', () => {
  assert.equal(shortJobCwd('/Users/bollo/Workspaces/09-Live2D/面部捕捉'), '面部捕捉');
  assert.equal(shortJobCwd('C:\\repo\\sub\\app\\'), 'app');
});

console.log(`background-tasks tests: ${pass}/${total} passed`);

// 内置浏览器「设备视口预设」测试：
// 覆盖 iPhone / 华为 / 小米 / 平板（含 iPad） / PC 桌面分组预设、横竖屏尺寸计算、等比缩放算法与 BrowserPanel UI 接线。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BROWSER_DEVICE_PRESETS,
  RESPONSIVE_DEVICE_ID,
  computeViewportScale,
  findDevicePreset,
  getDeviceDimensions,
  groupDevicePresets,
} from '../src/lib/browser-devices.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('主路径：预设覆盖 iPhone、华为、小米、iPad/平板与 PC 桌面全部分组', () => {
  const groups = groupDevicePresets();
  const categories = groups.map((g) => g.category);
  assert.deepEqual(categories, ['iphone', 'huawei', 'xiaomi', 'tablet', 'desktop']);

  // 关键品牌与机型均需存在
  const names = BROWSER_DEVICE_PRESETS.map((p) => p.name);
  assert.ok(names.some((n) => n.includes('iPhone')));
  assert.ok(names.some((n) => n.includes('华为')));
  assert.ok(names.some((n) => n.includes('小米')));
  assert.ok(names.some((n) => n.includes('iPad')));
  assert.ok(groups.find((g) => g.category === 'desktop')!.items.some((p) => p.width === 1920 && p.height === 1080));
  assert.ok(groups.find((g) => g.category === 'desktop')!.items.some((p) => p.width === 1440 && p.height === 900));

  // ID 唯一且默认自适应返回 null
  const ids = new Set(BROWSER_DEVICE_PRESETS.map((p) => p.id));
  assert.equal(ids.size, BROWSER_DEVICE_PRESETS.length);
  assert.equal(findDevicePreset(RESPONSIVE_DEVICE_ID), null);
  assert.equal(findDevicePreset('not-exist'), null);
});

test('横竖屏切换：可旋转设备互换宽高，PC 桌面保持原尺寸', () => {
  const iphone = findDevicePreset('iphone-15-16');
  assert.ok(iphone);
  assert.deepEqual(getDeviceDimensions(iphone, 'portrait'), { width: 393, height: 852 });
  assert.deepEqual(getDeviceDimensions(iphone, 'landscape'), { width: 852, height: 393 });

  const ipad = findDevicePreset('ipad-pro-11');
  assert.ok(ipad);
  assert.deepEqual(getDeviceDimensions(ipad, 'landscape'), { width: 1194, height: 834 });

  const pc = findDevicePreset('pc-1920x1080');
  assert.ok(pc);
  assert.deepEqual(getDeviceDimensions(pc, 'landscape'), { width: 1920, height: 1080 });
});

test('视口缩放：小于面板保持 1，大于面板按比例缩小且不低于 0.1', () => {
  assert.equal(computeViewportScale({ width: 393, height: 852 }, { width: 600, height: 900 }), 1);
  assert.equal(computeViewportScale({ width: 1920, height: 1080 }, { width: 960, height: 800 }), 0.5);
  assert.equal(computeViewportScale({ width: 2560, height: 1440 }, { width: 100, height: 100 }), 0.1);
  assert.equal(computeViewportScale({ width: 393, height: 852 }, { width: 0, height: 0 }), 1);
});

test('UI 接线：BrowserPanel 在右上角工具栏渲染手机图标、分组下拉与设备框', () => {
  const panel = readFileSync(fileURLToPath(new URL('../src/components/BrowserPanel.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');

  assert.match(panel, /bp-device-trigger/);
  assert.match(panel, /bp-device-menu/);
  assert.match(panel, /bp-device-bar/);
  assert.match(panel, /bp-device-frame/);
  assert.match(panel, /自适应窗口（默认）/);
  assert.match(panel, /<Smartphone/);
  assert.match(panel, /groupDevicePresets\(\)/);
  assert.match(css, /\.bp-device-menu\s*\{/);
  assert.match(css, /\.bp-device-frame\s*\{/);
});

console.log(`\n${pass}/${total} passed`);

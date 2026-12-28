// ADE 右侧终端面板与 Ctrl+Shift+` 新建终端 Tab 快捷键测试
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isNewTerminalShortcut, nextTerminalCreateToken } from '../src/lib/terminal-shortcut.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('主路径：isNewTerminalShortcut 识别 Ctrl+Shift+` 与 Cmd+Shift+`，排除不匹配组合键', () => {
  assert.equal(isNewTerminalShortcut({ ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, code: 'Backquote' }), true);
  assert.equal(isNewTerminalShortcut({ ctrlKey: false, metaKey: true, shiftKey: true, altKey: false, code: 'Backquote' }), true);
  // 无 Shift 是切换终端（toggle），不能误判成新建 Tab
  assert.equal(isNewTerminalShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, code: 'Backquote' }), false);
  // 带 Alt 或非 Backquote 不触发
  assert.equal(isNewTerminalShortcut({ ctrlKey: true, metaKey: false, shiftKey: true, altKey: true, code: 'Backquote' }), false);
  assert.equal(isNewTerminalShortcut({ ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, code: 'KeyT' }), false);
});

test('主路径：nextTerminalCreateToken 全局单调递增，避免 ADE 与 IDE 撞号', () => {
  const t1 = nextTerminalCreateToken();
  const t2 = nextTerminalCreateToken();
  const t3 = nextTerminalCreateToken();
  assert.ok(t2 > t1 && t3 > t2);
});

test('UI 接线：App.tsx 在 ADE 右侧面板挂载 TerminalPanel(side) 并绑定 Ctrl+Shift+` 新建 Tab', () => {
  const app = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8');
  const ide = readFileSync(fileURLToPath(new URL('../src/components/IdePanel.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');

  assert.match(app, /openAdeTerminalNewTab/);
  assert.match(app, /isNewTerminalShortcut\(e\)/);
  assert.match(app, /<TerminalPanel\s+side\s/);
  assert.match(app, /aria-label="右侧终端"/);

  // IdePanel 内 Ctrl+Shift+` 必须写在 .xterm 早期 return 之前，焦点在终端里也能连续开新 Tab
  const idxShortcut = ide.indexOf('if (isNewTerminalShortcut(e))');
  const idxXtermGuard = ide.indexOf("if (target?.closest('.xterm')) return;");
  assert.ok(idxShortcut > 0 && idxXtermGuard > 0 && idxShortcut < idxXtermGuard,
    'isNewTerminalShortcut 应在 .xterm 忽略逻辑之前处理');

  assert.match(css, /\.term-panel-side\s*\{/);
});

console.log(`\n${pass}/${total} passed`);

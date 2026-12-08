import assert from 'node:assert/strict';
import { findTextOffsets, isChatFindShortcut, stepMatchIndex } from '../src/lib/chat-find';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('findTextOffsets 不区分大小写且返回全部不重叠偏移', () => {
  assert.deepEqual(findTextOffsets('removeCache and REMOVECACHE', 'removecache'), [0, 16]);
  assert.deepEqual(findTextOffsets('aaaa', 'aa'), [0, 2]);
  assert.deepEqual(findTextOffsets('中文检索测试中文', '中文'), [0, 6]);
  assert.deepEqual(findTextOffsets('hello', '   '), []);
});

test('stepMatchIndex 支持上下循环回绕与空结果处理', () => {
  assert.equal(stepMatchIndex(-1, 0, 1), -1);
  assert.equal(stepMatchIndex(0, 3, 1), 1);
  assert.equal(stepMatchIndex(2, 3, 1), 0);
  assert.equal(stepMatchIndex(0, 3, -1), 2);
  assert.equal(stepMatchIndex(-1, 3, -1), 2);
});

test('isChatFindShortcut 正确识别 Mac Cmd+F 与 Windows Ctrl+F，排除带 Shift/Alt 组合键', () => {
  assert.equal(isChatFindShortcut({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, code: 'KeyF', key: 'f' }), true);
  assert.equal(isChatFindShortcut({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, code: 'KeyF', key: 'F' }), true);
  assert.equal(isChatFindShortcut({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, code: 'KeyF', key: 'f' }), false);
  assert.equal(isChatFindShortcut({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, code: 'KeyF', key: 'f' }), false);
});

console.log(`\nchat-find: ${pass}/${total} passed`);

import assert from 'node:assert/strict';
import { tokenizePythonLine } from '../src/lib/python-highlight.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('tokenizePythonLine 识别关键字、内置函数、装饰器、字符串、数字与注释', () => {
  const dec = tokenizePythonLine('@staticmethod');
  assert.deepEqual(dec, [{ type: 'dec', text: '@staticmethod' }]);

  const line = tokenizePythonLine('def q(sql): return print(len("hi"), 42) # 注释');
  assert.ok(line.some((t) => t.type === 'kw' && t.text === 'def'));
  assert.ok(line.some((t) => t.type === 'kw' && t.text === 'return'));
  assert.ok(line.some((t) => t.type === 'builtin' && t.text === 'print'));
  assert.ok(line.some((t) => t.type === 'builtin' && t.text === 'len'));
  assert.ok(line.some((t) => t.type === 'str' && t.text === '"hi"'));
  assert.ok(line.some((t) => t.type === 'num' && t.text === '42'));
  assert.ok(line.some((t) => t.type === 'cmt' && t.text === '# 注释'));
});

console.log(`\n${pass}/${total} 通过`);

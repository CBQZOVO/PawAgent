import assert from 'node:assert/strict';
import { normalizePythonCode, tokenizePythonLine } from '../src/lib/python-highlight.js';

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

test('回归：模型传入前导空行时裁掉首尾纯空行，避免代码从第 2 行开始', () => {
  assert.equal(normalizePythonCode('\n\nimport zipfile\nprint(1)\n\n'), 'import zipfile\nprint(1)');
  assert.equal(normalizePythonCode('  \n    x = 1\n'), '    x = 1');
});

console.log(`\n${pass}/${total} 通过`);

import assert from 'node:assert/strict';
import { codeLangOf, tokenizeCodeLine } from '../src/lib/code-highlight.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('codeLangOf 按扩展名映射语言，未知扩展名返回 undefined', () => {
  assert.equal(codeLangOf('CalcDraftDTO.java'), 'java');
  assert.equal(codeLangOf('/a/b/c/app.tsx'), 'ts');
  assert.equal(codeLangOf('x.PY'), 'python');
  assert.equal(codeLangOf('README.md'), undefined);
});

test('java 行复用 Java tokenizer：注解、关键字、字符串、数字分色', () => {
  const tokens = tokenizeCodeLine('@JsonAlias("SQ_LJSRE") private BigDecimal sqLjsre;', 'java');
  assert.ok(tokens);
  assert.ok(tokens.some((t) => t.type === 'ann' && t.text === '@JsonAlias'));
  assert.ok(tokens.some((t) => t.type === 'str' && t.text === '"SQ_LJSRE"'));
  assert.ok(tokens.some((t) => t.type === 'kw' && t.text === 'private'));
  assert.ok(tokens.some((t) => t.type === 'type' && t.text === 'BigDecimal'));
});

test('python 行复用 Python tokenizer，dec/builtin 映射到通用调色板', () => {
  const tokens = tokenizeCodeLine('@app.route("/x")  # 注释', 'python');
  assert.ok(tokens);
  assert.ok(tokens.some((t) => t.type === 'ann' && t.text === '@app.route'));
  assert.ok(tokens.some((t) => t.type === 'cmt' && t.text === '# 注释'));
});

test('通用 tokenizer 支持 C 系语言的关键字、字符串、注释', () => {
  const ts = tokenizeCodeLine('const url = "https://x"; // fetch', 'ts');
  assert.ok(ts);
  assert.ok(ts.some((t) => t.type === 'kw' && t.text === 'const'));
  assert.ok(ts.some((t) => t.type === 'str' && t.text === '"https://x"'));
  assert.ok(ts.some((t) => t.type === 'cmt' && t.text === '// fetch'));

  const go = tokenizeCodeLine('func main() { defer close() }', 'go');
  assert.ok(go);
  assert.ok(go.some((t) => t.type === 'kw' && t.text === 'func'));
  assert.ok(go.some((t) => t.type === 'kw' && t.text === 'defer'));

  const sql = tokenizeCodeLine('SELECT * FROM t -- 过滤', 'sql');
  assert.ok(sql);
  assert.ok(sql.some((t) => t.type === 'kw' && t.text === 'SELECT'));
  assert.ok(sql.some((t) => t.type === 'cmt' && t.text === '-- 过滤'));

  const sh = tokenizeCodeLine('#!/bin/sh\necho "hi" # 注释', 'sh');
  assert.ok(sh);
  assert.ok(sh.some((t) => t.type === 'kw' && t.text === 'echo'));
  assert.ok(sh.some((t) => t.type === 'cmt' && t.text === '# 注释'));
});

test('块注释续行整行按注释着色，未支持语言返回 null 走纯文本', () => {
  const cont = tokenizeCodeLine(' * 本期累计 persistent 进行了重新编辑', 'ts');
  assert.ok(cont);
  assert.deepEqual(cont, [{ type: 'cmt', text: ' * 本期累计 persistent 进行了重新编辑' }]);
  assert.equal(tokenizeCodeLine('plain text', 'plaintext'), null);
});

test('回归：URL 里的 // 和字符串里的 // 不被误判成注释', () => {
  const ts = tokenizeCodeLine('const u = "https://x/a";', 'ts');
  assert.ok(ts);
  // 字符串整体是一个 str token，不能被 // 截断
  assert.ok(ts.some((t) => t.type === 'str' && t.text === '"https://x/a"'));
  assert.ok(!ts.some((t) => t.type === 'cmt'));
});

console.log(`\n${pass}/${total} 通过`);

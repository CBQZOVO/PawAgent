import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  adaptReplacementForMatch,
  findEditMatch,
  levenshteinDistance,
} from '../src/tools/edit-matchers.js';
import { executeEditTool } from '../src/tools/edit.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}\n `, err);
    process.exitCode = 1;
  }
}

await test('levenshteinDistance：基础编辑距离正确', () => {
  assert.equal(levenshteinDistance('abc', 'abc'), 0);
  assert.equal(levenshteinDistance('kitten', 'sitting'), 3);
  assert.equal(levenshteinDistance('', 'hello'), 5);
});

await test('edit-matchers：8 级渐进策略覆盖精确、引号、行号前缀、转义、Unicode、缩进与块锚点', () => {
  // 1. exact
  const exact = findEditMatch({ content: 'const a = 1;\nconst b = 2;', search: 'const a = 1;', replaceAll: false });
  assert.equal(exact.status, 'matched');
  assert.equal(exact.strategy, 'exact');

  // 2. quote_normalized + 保留原文弯引号风格
  const curlyContent = 'const msg = \u201chello\u201d;';
  const curly = findEditMatch({ content: curlyContent, search: 'const msg = "hello";', replaceAll: false });
  assert.equal(curly.status, 'matched');
  assert.equal(curly.strategy, 'quote_normalized');
  assert.equal(
    adaptReplacementForMatch('quote_normalized', 'const msg = "hello";', curly.actualString, 'const msg = "world";'),
    'const msg = \u201cworld\u201d;',
  );

  // 3. line_number_prefix_stripped（模型误把 read_file 的行号抄进来）
  const code = 'function foo() {\n  return 1;\n}';
  const withLineNums = '1: function foo() {\n2:   return 1;\n3: }';
  const stripped = findEditMatch({ content: code, search: withLineNums, replaceAll: false });
  assert.equal(stripped.status, 'matched');
  assert.equal(stripped.strategy, 'line_number_prefix_stripped');

  // 4. unicode_escape_normalized
  const uni = findEditMatch({ content: 'const title = "你好";', search: 'const title = "\\u4f60\\u597d";', replaceAll: false });
  assert.equal(uni.status, 'matched');
  assert.equal(uni.strategy, 'unicode_escape_normalized');

  // 5. indentation_flexible + 自动平移基础缩进
  const indented = 'function outer() {\n    if (ok) {\n      run();\n    }\n}';
  const searchUnindented = 'if (ok) {\n  run();\n}';
  const flex = findEditMatch({ content: indented, search: searchUnindented, replaceAll: false });
  assert.equal(flex.status, 'matched');
  assert.ok(flex.strategy === 'line_trimmed' || flex.strategy === 'indentation_flexible');
  const adapted = adaptReplacementForMatch(flex.strategy, searchUnindented, flex.actualString, 'if (ok) {\n  runFast();\n}');
  assert.equal(adapted, '    if (ok) {\n      runFast();\n    }');

  // 6. block_anchor（首尾行锚定 + 中间行高相似度）
  const anchorContent = 'function calc(x: number) {\n  const result = x * 2 + 1;\n  return result;\n}';
  const anchorSearch = 'function calc(x: number) {\n  const result = x * 2 + 2;\n  return result;\n}';
  const anchor = findEditMatch({ content: anchorContent, search: anchorSearch, replaceAll: false });
  assert.equal(anchor.status, 'matched');
  assert.equal(anchor.strategy, 'block_anchor');
});

await test('edit-matchers：多处不同候选返回 ambiguous，replaceAll=true 禁用宽泛匹配器', () => {
  const dup = '  if (a) {\n    go();\n  }\n    if (a) {\n      go();\n    }';
  const amb = findEditMatch({ content: dup, search: 'if (a) {\n  go();\n}', replaceAll: false });
  assert.equal(amb.status, 'ambiguous');

  const noBroad = findEditMatch({
    content: '    if (a) {\n      go();\n    }',
    search: 'if (a) {\n  go();\n}',
    replaceAll: true,
  });
  assert.equal(noBroad.status, 'not_found');
});

await test('edit_file 端到端：误抄行号、缩进差异与 CRLF 文件均可无损替换', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-edit-match-'));
  try {
    const file = path.join(dir, 'sample.ts');
    await writeFile(file, 'function demo() {\r\n    const count = 1;\r\n    return count;\r\n}\r\n', 'utf-8');

    // 误抄行号 + LF 输入编辑 CRLF 文件
    const res1 = await executeEditTool(
      'edit_file',
      {
        path: file,
        old_string: '2:     const count = 1;\n3:     return count;',
        new_string: '2:     const count = 2;\n3:     return count;',
      },
      dir,
    );
    assert.match(res1, /去行号前缀匹配/);
    const after1 = await readFile(file, 'utf-8');
    assert.equal(after1, 'function demo() {\r\n    const count = 2;\r\n    return count;\r\n}\r\n');

    // 相对缩进不同自动平移
    const res2 = await executeEditTool(
      'edit_file',
      {
        path: file,
        old_string: 'const count = 2;\nreturn count;',
        new_string: 'const count = 42;\nreturn count;',
      },
      dir,
    );
    assert.match(res2, /已替换 1 处/);
    const after2 = await readFile(file, 'utf-8');
    assert.equal(after2, 'function demo() {\r\n    const count = 42;\r\n    return count;\r\n}\r\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('回归：multi_edit 含单条无变化项时跳过该项并继续应用其余有效编辑', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-multi-edit-noop-'));
  try {
    const file = path.join(dir, 'doc.md');
    await writeFile(file, 'line1: alpha\nline2: beta\nline3: gamma\n', 'utf-8');
    const out = await executeEditTool(
      'multi_edit',
      {
        path: file,
        edits: [
          { old_string: 'line1: alpha', new_string: 'line1: ALPHA' },
          { old_string: 'line2: beta', new_string: 'line2: beta' },
          { old_string: 'line3: gamma', new_string: 'line3: GAMMA' },
        ],
      },
      dir,
    );
    assert.match(out, /已原子完成 2 处编辑（跳过 1 处无变化项）/);
    assert.equal(await readFile(file, 'utf-8'), 'line1: ALPHA\nline2: beta\nline3: GAMMA\n');

    // 若全部项都无变化仍报错提醒；若无变化项原文根本不存在也报错（防静默跳过错片段）
    await assert.rejects(
      () => executeEditTool('multi_edit', {
        path: file,
        edits: [{ old_string: 'line2: beta', new_string: 'line2: beta' }],
      }, dir),
      /无需修改/,
    );
    await assert.rejects(
      () => executeEditTool('multi_edit', {
        path: file,
        edits: [
          { old_string: 'line1: ALPHA', new_string: 'line1: done' },
          { old_string: 'not-exist', new_string: 'not-exist' },
        ],
      }, dir),
      /找不到/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\nedit-matchers tests: ${passed} passed`);

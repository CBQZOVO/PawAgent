import assert from 'node:assert/strict';
import {
  parseSearchContentOutput,
  shortenDirPath,
  splitMatchHighlights,
} from '../src/lib/search-content.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('回归：search_content 带上下文输出按文件分组并折叠重复绝对路径', () => {
  const raw = [
    '/Users/bollo/.paw/skill/idp-dev-kit/SKILL.md-13- ',
    '/Users/bollo/.paw/skill/idp-dev-kit/SKILL.md:14: ## 执行约定',
    '/Users/bollo/.paw/skill/idp-dev-kit/SKILL.md-15- ',
    '--',
    '/Users/bollo/.paw/skill/idp-dev-kit/SKILL.md-22- ',
    '/Users/bollo/.paw/skill/idp-dev-kit/SKILL.md:23: ## 0. 目录结构',
    '/Users/bollo/.paw/skill/idp-dev-kit/SKILL.md-24- ',
  ].join('\n');

  const res = parseSearchContentOutput(raw);
  assert.ok(res);
  assert.equal(res.files.length, 1);
  assert.equal(res.totalMatches, 2);
  assert.equal(res.files[0].fileName, 'SKILL.md');
  assert.equal(res.files[0].dirDisplay, '~/.paw/skill/idp-dev-kit');
  assert.equal(res.files[0].hunks.length, 2);
  assert.equal(res.files[0].hunks[0][1].lineNo, 14);
  assert.equal(res.files[0].hunks[0][1].isMatch, true);
  assert.equal(res.files[0].hunks[0][1].text, '## 执行约定');
  assert.equal(res.files[0].hunks[0][0].isMatch, false);
});

test('多文件命中时自动去掉公共根目录并保留相对路径', () => {
  const raw = [
    '/Users/bollo/proj/src/a/foo.ts:10: const x = 1;',
    '/Users/bollo/proj/src/b/bar.ts:20: const y = 2;',
    '… 命中超过 200 条，已截断（缩小范围）',
  ].join('\n');

  const res = parseSearchContentOutput(raw, '/Users/bollo/proj');
  assert.ok(res);
  assert.equal(res.files.length, 2);
  assert.equal(res.files[0].dirDisplay, 'src/a');
  assert.equal(res.files[1].dirDisplay, 'src/b');
  assert.ok(res.truncatedNote?.includes('200'));
});

test('shortenDirPath 折叠家目录与深层路径', () => {
  assert.equal(shortenDirPath('/Users/alice/a/b/c/d/e'), '~/…/d/e');
  assert.equal(shortenDirPath('C:\\Users\\alice\\repo\\src'), '~/repo/src');
  assert.equal(shortenDirPath('/work/app/src', '/work/app'), 'src');
});

test('无命中或错误提示返回 null 以便回退纯文本展示', () => {
  assert.equal(parseSearchContentOutput('没有命中（扫描了 12 个文件）。换个正则/放宽 glob 再试'), null);
  assert.equal(parseSearchContentOutput('路径不存在：/nope'), null);
});

test('splitMatchHighlights 高亮匹配片段且对非法正则安全兜底', () => {
  const segs = splitMatchHighlights('## 0. 目录结构', '目录|结构');
  assert.deepEqual(segs, [
    { text: '## 0. ', hit: false },
    { text: '目录', hit: true },
    { text: '结构', hit: true },
  ]);
  const bad = splitMatchHighlights('abc', '[unclosed');
  assert.deepEqual(bad, [{ text: 'abc', hit: false }]);
});

test('回归：splitMatchHighlights 在 fixedStrings=true 时正确高亮含正则元字符的字面量', () => {
  const segs = splitMatchHighlights('call arr[0].fn(a+b) ok', 'arr[0].fn(a+b)', false, true);
  assert.deepEqual(segs, [
    { text: 'call ', hit: false },
    { text: 'arr[0].fn(a+b)', hit: true },
    { text: ' ok', hit: false },
  ]);
});

test('parseSearchContentOutput 支持 files_with_matches 与 count 输出模式', () => {
  const filesOut = [
    '/Users/bollo/proj/src/a.ts',
    '/Users/bollo/proj/src/sub/b.ts',
    '… 命中文件超过 200 个，已截断（缩小 path 或加 glob 过滤）',
  ].join('\n');
  const resFiles = parseSearchContentOutput(filesOut, '/Users/bollo/proj', 'files_with_matches');
  assert.ok(resFiles);
  assert.equal(resFiles.mode, 'files_with_matches');
  assert.equal(resFiles.files.length, 2);
  assert.equal(resFiles.files[0].fileName, 'a.ts');
  assert.equal(resFiles.files[0].dirDisplay, 'src');
  assert.equal(resFiles.files[1].dirDisplay, 'src/sub');
  assert.ok(resFiles.truncatedNote?.includes('200'));

  const countOut = [
    '/Users/bollo/proj/src/a.ts: 12',
    '/Users/bollo/proj/src/b.ts: 3',
  ].join('\n');
  const resCount = parseSearchContentOutput(countOut, '/Users/bollo/proj', 'count');
  assert.ok(resCount);
  assert.equal(resCount.mode, 'count');
  assert.equal(resCount.totalMatches, 15);
  assert.equal(resCount.files[0].matchCount, 12);
  assert.equal(resCount.files[1].matchCount, 3);
});

console.log(`\n${pass}/${total} 通过`);

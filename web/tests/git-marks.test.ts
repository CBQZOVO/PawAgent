// Git 状态 → 文件树标注：字母/颜色语义，以及折叠目录的改动计数。
import assert from 'node:assert/strict';
import { buildGitMarks } from '../src/lib/git-marks.js';
import type { GitStatusFile } from '../src/api/client.js';

let pass = 0;
const test = (label: string, fn: () => void) => {
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const root = '/work/demo';
const f = (rel: string, status: string): GitStatusFile =>
  ({ path: root + '/' + rel, status, staged: status[0] !== ' ', unstaged: status[1] !== ' ' });

test('porcelain 两位状态映射成 IDEA 语义的字母与颜色', () => {
  const m = buildGitMarks([
    f('a.ts', ' M'), f('b.ts', 'M '), f('c.ts', 'MM'), f('new.ts', 'A '), f('staged-then-edited.ts', 'AM'),
    f('u.ts', '??'), f('del.ts', ' D'), f('renamed.ts', 'R '), f('conflict.ts', 'UU'), f('ignored.log', '!!'),
  ], root);
  const pick = (rel: string) => {
    const mark = m.marks.get(root + '/' + rel);
    assert.ok(mark, rel + ' 应有标注');
    return mark!;
  };
  assert.deepEqual([pick('a.ts').letter, pick('a.ts').cls], ['M', 'modified']);
  assert.deepEqual([pick('b.ts').letter, pick('b.ts').cls], ['M', 'modified']);
  assert.equal(pick('b.ts').title, '修改已暂存', '只按颜色分不出暂存与否，靠 title 区分');
  assert.deepEqual([pick('c.ts').letter, pick('c.ts').cls], ['MM', 'modified']);
  assert.deepEqual([pick('new.ts').letter, pick('new.ts').cls], ['A', 'added']);
  assert.deepEqual([pick('staged-then-edited.ts').letter, pick('staged-then-edited.ts').cls], ['AM', 'modified'], '工作区又有改动时按工作区一侧上色');
  assert.deepEqual([pick('u.ts').letter, pick('u.ts').cls], ['U', 'untracked']);
  assert.deepEqual([pick('del.ts').letter, pick('del.ts').cls], ['D', 'deleted']);
  assert.deepEqual([pick('renamed.ts').letter, pick('renamed.ts').cls], ['R', 'renamed']);
  assert.deepEqual([pick('conflict.ts').letter, pick('conflict.ts').cls], ['!', 'conflict']);
  assert.equal(m.marks.has(root + '/ignored.log'), false, '被忽略的文件不标注');
});

test('折叠目录显示内部改动数，根目录自身不计数，工作区外不计入', () => {
  const m = buildGitMarks([
    f('web/src/components/A.tsx', ' M'), f('web/src/components/B.tsx', '??'), f('web/src/lib/c.ts', ' M'), f('docs/d.md', ' M'),
    { path: '/elsewhere/x.ts', status: ' M', staged: false, unstaged: true },
  ], root);
  assert.equal(m.dirCounts.get(root + '/web/src/components'), 2);
  assert.equal(m.dirCounts.get(root + '/web/src'), 3);
  assert.equal(m.dirCounts.get(root + '/web'), 3);
  assert.equal(m.dirCounts.get(root + '/docs'), 1);
  assert.equal(m.dirCounts.has(root), false);
  assert.equal([...m.dirCounts.keys()].some((k) => k === '/'), false, '工作区外的上级目录不能出现');
});

test('未跟踪目录标在目录自身，并让上层目录显示计数', () => {
  const m = buildGitMarks([{ path: root + '/web/newdir', status: '??', staged: false, unstaged: true }], root);
  assert.equal(m.marks.get(root + '/web/newdir')?.letter, 'U');
  assert.equal(m.dirCounts.get(root + '/web'), 1);
});

test('没有改动时是空标注', () => {
  const m = buildGitMarks([], root);
  assert.equal(m.marks.size, 0);
  assert.equal(m.dirCounts.size, 0);
});

console.log(`\n${pass} 通过`);

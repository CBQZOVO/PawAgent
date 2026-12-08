import assert from 'node:assert/strict';
import {
  displayReviewPath,
  extractCodeSnippet,
  formatLineRange,
  formatReviewFeedback,
  type DiffReviewComment,
} from '../src/lib/diff-review.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('extractCodeSnippet 按 1-based 行号提取代码并限制最大行数', () => {
  const src = ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n');
  assert.equal(extractCodeSnippet(src, 2, 4), 'l2\nl3\nl4');
  // 反转区间也能正常工作
  assert.equal(extractCodeSnippet(src, 4, 2), 'l2\nl3\nl4');
  // 超出 maxLines 时自动截断并提示
  assert.equal(extractCodeSnippet(src, 1, 5, 2), 'l1\nl2\n...（其余 3 行已省略）');
  // 越界行号安全处理
  assert.equal(extractCodeSnippet(src, 10, 12), '');
});

test('displayReviewPath 与 formatLineRange 正确格式化文件与行号', () => {
  assert.equal(displayReviewPath('/repo/app/src/a.ts', '/repo/app'), 'src/a.ts');
  assert.equal(displayReviewPath('/other/b.ts', '/repo/app'), '/other/b.ts');
  assert.equal(formatLineRange(12, 12), 'L12');
  assert.equal(formatLineRange(18, 12), 'L12-L18');
});

test('formatReviewFeedback 按文件分组、行号排序并生成精准回注消息', () => {
  const comments: DiffReviewComment[] = [
    {
      id: 'c2',
      filePath: '/repo/app/src/util.ts',
      startLine: 25,
      endLine: 27,
      side: 'modified',
      snippet: 'if (x > 0) {\n  return x;\n}',
      comment: '这里 x === 0 的边界条件没处理',
      createdAt: 2,
    },
    {
      id: 'c1',
      filePath: '/repo/app/src/util.ts',
      startLine: 5,
      endLine: 5,
      side: 'original',
      snippet: 'const limit = 10;',
      comment: '不要删掉默认上限',
      createdAt: 1,
    },
    {
      id: 'c3',
      filePath: '/repo/app/src/index.ts',
      startLine: 10,
      endLine: 10,
      side: 'modified',
      snippet: 'run();',
      comment: '   ', // 空白评论忽略
      createdAt: 3,
    },
  ];

  const msg = formatReviewFeedback(comments, '/repo/app');
  assert.ok(msg.startsWith('请根据以下 Diff 代码审查意见逐条修复问题：'));
  // 行号靠前的 c1 排在 c2 前面
  const i1 = msg.indexOf('1. `src/util.ts:L5`（删除/旧代码）');
  const i2 = msg.indexOf('2. `src/util.ts:L25-L27`');
  assert.ok(i1 > 0 && i2 > i1);
  assert.ok(msg.includes('审查意见：不要删掉默认上限'));
  assert.ok(msg.includes('审查意见：这里 x === 0 的边界条件没处理'));
  // 空白评论不应出现
  assert.ok(!msg.includes('src/index.ts'));
  assert.equal(formatReviewFeedback([], '/repo/app'), '');
});

console.log(`\n${pass}/${total} 通过`);

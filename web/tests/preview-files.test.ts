import assert from 'node:assert/strict';
import type { ViewMessage } from '@paw/shared';
import { collectPreviewFiles, findExistingPreviewFile } from '../src/lib/preview-files';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('回归：同名不同目录的 README.md 各自独立保留，点开根目录写入卡片不会串到子目录 patch-all/README.md', () => {
  const root = '/repo/tax-otf-personalincometax';
  const messages: ViewMessage[] = [
    {
      id: 'a1',
      role: 'assistant',
      ts: 1,
      content: [
        { type: 'tool-call', id: 't1', name: 'read_file', args: { path: `${root}/patch-all/README.md` } },
        { type: 'tool-call', id: 't2', name: 'read_file', args: { path: `${root}/patch-comprehensive/README.md` } },
        { type: 'tool-call', id: 't3', name: 'read_file', args: { path: 'patch-comprehensive/README.md' } },
        { type: 'tool-call', id: 't4', name: 'write_file', args: { path: 'README.md' } },
      ],
    },
  ];
  const files = collectPreviewFiles(messages, root);
  // patch-comprehensive/README.md 的绝对路径与相对路径归一为同一项，共 3 个不同目录的 README.md
  assert.equal(files.length, 3);

  const hitRoot = findExistingPreviewFile(files, 'README.md', root);
  assert.equal(hitRoot?.path, 'README.md');

  const hitPatchAll = findExistingPreviewFile(files, 'patch-all/README.md', root);
  assert.equal(hitPatchAll?.path, `${root}/patch-all/README.md`);

  // 即使列表中仅有子目录 README.md，点击根目录 README.md 也绝不能错误回退到子目录文件
  const onlySub = files.filter((f) => f.key !== 'README.md');
  assert.equal(findExistingPreviewFile(onlySub, 'README.md', root), undefined);
});

console.log(`\npreview-files: ${pass}/${total} passed`);

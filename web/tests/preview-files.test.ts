import assert from 'node:assert/strict';
import type { Attachment, ViewMessage } from '@paw/shared';
import {
  buildPreviewFileAttachment,
  collectPreviewFiles,
  findExistingPreviewFile,
  resolveLocalFileLink,
  resolvePreviewAbsPath,
  type PreviewFile,
} from '../src/lib/preview-files';
import { buildHtmlPreviewUrl, resolveHtmlPreviewTarget } from '../src/lib/file-preview';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => void | Promise<void>) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await test('回归：同名不同目录的 README.md 各自独立保留，点开根目录写入卡片不会串到子目录 packages/sub/README.md', () => {
  const root = '/repo/demo-service';
  const messages: ViewMessage[] = [
    {
      id: 'a1',
      role: 'assistant',
      ts: 1,
      content: [
        { type: 'tool-call', id: 't1', name: 'read_file', args: { path: `${root}/packages/sub/README.md` } },
        { type: 'tool-call', id: 't2', name: 'read_file', args: { path: `${root}/packages/core/README.md` } },
        { type: 'tool-call', id: 't3', name: 'read_file', args: { path: 'packages/core/README.md' } },
        { type: 'tool-call', id: 't4', name: 'write_file', args: { path: 'README.md' } },
      ],
    },
  ];
  const files = collectPreviewFiles(messages, root);
  // packages/core/README.md 的绝对路径与相对路径归一为同一项，共 3 个不同目录的 README.md
  assert.equal(files.length, 3);

  const hitRoot = findExistingPreviewFile(files, 'README.md', root);
  assert.equal(hitRoot?.path, 'README.md');

  const hitSub = findExistingPreviewFile(files, 'packages/sub/README.md', root);
  assert.equal(hitSub?.path, `${root}/packages/sub/README.md`);

  // 即使列表中仅有子目录 README.md，点击根目录 README.md 也绝不能错误回退到子目录文件
  const onlySub = files.filter((f) => f.key !== 'README.md');
  assert.equal(findExistingPreviewFile(onlySub, 'README.md', root), undefined);
});

await test('本次会话文件右键：在 Finder 中显示的路径解析覆盖绝对路径、相对路径和无路径附件', () => {
  assert.equal(resolvePreviewAbsPath('/repo/a/b.md', '/repo'), '/repo/a/b.md');
  assert.equal(resolvePreviewAbsPath('README.md', '/repo'), '/repo/README.md');
  assert.equal(resolvePreviewAbsPath('./src/index.ts', '/repo/'), '/repo/src/index.ts');
  assert.equal(resolvePreviewAbsPath(undefined, '/repo'), '');
  assert.equal(resolvePreviewAbsPath('README.md', ''), '');
});

await test('本次会话文件右键「添加到 Paw 对话」：覆盖跨工作区文本文件、二进制文件与内联附件', async () => {
  const root = '/repo/main';
  const calls: Array<{ fsRoot: string; fsPath: string }> = [];
  const deps = {
    async getFsFile(fsRoot: string, fsPath: string) {
      calls.push({ fsRoot, fsPath });
      if (fsPath.endsWith('.docx')) {
        return { content: '（二进制文件）', size: 12000, binary: true };
      }
      return { content: '# 标题\n正文', size: 16 };
    },
    async getFsTree() {
      return { entries: [{ name: 'a.ts', dir: false }], total: 1 };
    },
  };

  // 1. 跨工作区绝对路径文本文件：按父目录拆 root 读取，避免 root 越界
  const extFile: PreviewFile = {
    key: '/other/docs/spec.md',
    name: 'spec.md',
    path: '/other/docs/spec.md',
    source: 'tool',
  };
  const r1 = await buildPreviewFileAttachment(extFile, root, deps);
  assert.deepEqual(calls[0], { fsRoot: '/other/docs', fsPath: 'spec.md' });
  assert.equal(r1.error, undefined);
  assert.equal(r1.attachment?.name, '/other/docs/spec.md');
  assert.equal(r1.attachment?.mime, 'text/markdown');
  assert.equal(r1.attachment?.content, '# 标题\n正文');
  assert.equal(r1.attachment?.localPath, undefined);

  // 2. 工作区内二进制文件：name 保持相对路径，localPath 带绝对路径供后端读原件
  const binFile: PreviewFile = {
    key: 'docs/report.docx',
    name: 'report.docx',
    path: 'docs/report.docx',
    source: 'tool',
  };
  const r2 = await buildPreviewFileAttachment(binFile, root, deps);
  assert.deepEqual(calls[1], { fsRoot: '/repo/main', fsPath: 'docs/report.docx' });
  assert.equal(r2.attachment?.name, 'docs/report.docx');
  assert.equal(r2.attachment?.localPath, '/repo/main/docs/report.docx');

  // 3. 无本地路径的内联图片附件：直接复用原 Attachment，不触发磁盘读取
  const inlineImg: Attachment = {
    name: 'image.png',
    content: 'data:image/png;base64,AAAA',
    size: 4,
    mime: 'image/png',
    kind: 'image',
  };
  const r3 = await buildPreviewFileAttachment({ key: 'image.png', name: 'image.png', inline: inlineImg, source: 'attachment' }, root, deps);
  assert.equal(calls.length, 2);
  assert.equal(r3.attachment, inlineImg);
});

await test('回归：点击产物卡片预览相对路径 HTML（如 site/404.html）先按会话工作区拼绝对路径，不再把相对目录编成 root 导致路径越界', () => {
  const ws = '/Users/dev/workspaces/demo-site';
  const t1 = resolveHtmlPreviewTarget('site/404.html', ws);
  assert.deepEqual(t1, { root: ws, file: `${ws}/site/404.html` });
  const url1 = buildHtmlPreviewUrl(t1!.root, t1!.file, 11);
  assert.ok(url1.endsWith('/site/404.html?_paw=11'));
  // 不应出现把 "site" 编成 c2l0ZQ 的错误 URL
  assert.ok(!url1.includes('/preview/c2l0ZQ/'));

  // 工作区根目录的相对 HTML
  const t2 = resolveHtmlPreviewTarget('404.html', ws);
  assert.deepEqual(t2, { root: ws, file: `${ws}/404.html` });

  // 工作区外的绝对路径 HTML：以自身父目录为 root，允许预览
  const t3 = resolveHtmlPreviewTarget('/tmp/demo/index.html', ws);
  assert.deepEqual(t3, { root: '/tmp/demo', file: '/tmp/demo/index.html' });

  // 无工作区的裸相对路径返回 null
  assert.equal(resolveHtmlPreviewTarget('site/404.html', ''), null);
});

await test('回归：聊天里的工作区相对文件链接按本地文件打开，不再当作域名拼成 https 浏览器地址', () => {
  const ws = '/Users/bollo/workspaces/gs-cloud/tax-otf';
  const href = 'patch-comprehensive/output/Cloud60OTF20261216RE个税算税底稿与人员信息报送补丁.gs';
  assert.equal(resolveLocalFileLink(href, ws), href);
  // URL 编码的中文文件名要解码后交给预览面板
  assert.equal(resolveLocalFileLink('patch-comprehensive/output/%E8%A1%A5%E4%B8%81.gs', ws), 'patch-comprehensive/output/补丁.gs');
  // 工作区内绝对路径和 file:// 同样按本地文件处理
  assert.equal(resolveLocalFileLink(`${ws}/output/a.gs`, ws), `${ws}/output/a.gs`);
  assert.equal(resolveLocalFileLink('file:///Users/bollo/out/a%20b.gs', ws), '/Users/bollo/out/a b.gs');
  // 显式网页链接、裸域名、同源根相对地址仍走原逻辑
  assert.equal(resolveLocalFileLink('https://example.com/a.gs', ws), null);
  assert.equal(resolveLocalFileLink('example.com/docs', ws), null);
  assert.equal(resolveLocalFileLink('/api/fs/file', ws), null);
  // 无路径的单文件相对链接（如 README.md）也是本地文件
  assert.equal(resolveLocalFileLink('README.md', ws), 'README.md');
});

console.log(`\npreview-files: ${pass}/${total} passed`);

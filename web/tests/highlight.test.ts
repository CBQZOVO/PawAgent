// highlight.ts 现在只剩扩展名/图标配色工具：语法着色早已交给 Monaco，
// 旧的 highlightLine tokenizer 连同实现一起删除，针对它的测试也一并移除。
// 这里只测模块里还在被生产代码使用的那部分（extOf / fileHue）。
import assert from 'node:assert/strict';
import { extOf, fileHue } from '../src/lib/highlight.js';
import { isRawPreviewable, isVideoPreviewable, isHtmlPreviewable, buildHtmlPreviewUrl } from '../src/lib/file-preview.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('extOf 识别常见文件与无扩展名配置', () => {
  assert.equal(extOf('/a/b/c.tsx'), 'tsx');
  assert.equal(extOf('/a/Dockerfile'), 'sh');
  assert.equal(extOf('/a/Makefile'), 'sh');
  assert.equal(extOf('/a/.gitignore'), 'gitignore');
  assert.equal(extOf('/a/.eslintrc.json'), 'json');
});

test('fileHue 给不同扩展名分配配色变量', () => {
  assert.equal(fileHue('ts'), 'var(--gh-link)');
  assert.equal(fileHue('py'), 'var(--gh-link)');
  assert.equal(fileHue('css'), 'var(--gh-term-cyan)');
  assert.equal(fileHue('png'), 'var(--gh-term-magenta)');
  assert.equal(fileHue('unknown'), 'var(--gh-fg-muted)');
});

test('HTML 与图片/PDF 各走各的预览分支', () => {
  assert.equal(isHtmlPreviewable('html'), true);
  assert.equal(isHtmlPreviewable('HTM'), true);
  assert.equal(isHtmlPreviewable('md'), false);
  assert.equal(isHtmlPreviewable('pdf'), false);
  assert.equal(isRawPreviewable('pdf'), true);
  assert.equal(isRawPreviewable('html'), false);
});

test('视频扩展名走原生预览并用 <video> 播放', () => {
  for (const ext of ['mp4', 'm4v', 'webm', 'mov']) {
    assert.equal(isRawPreviewable(ext), true, `${ext} 应命中原生预览白名单`);
    assert.equal(isVideoPreviewable(ext.toUpperCase()), true, '大小写不敏感');
  }
  assert.equal(isVideoPreviewable('mp3'), false, '音频暂不进视频播放分支');
  assert.equal(isRawPreviewable('mkv'), false, 'Chromium 不保证能解 mkv，不进白名单');
});

test('HTML 预览走本地 HTTP URL，相对资源才有解析基准', () => {
  const url = buildHtmlPreviewUrl('/tmp/ws', '/tmp/ws/demo/index.html', 3);
  assert.ok(url.includes('/api/fs/preview/'));
  assert.ok(url.endsWith('/demo/index.html?_paw=3'));
  const enc = url.split('/api/fs/preview/')[1].split('/')[0];
  assert.equal(Buffer.from(enc, 'base64url').toString('utf8'), '/tmp/ws');
});

console.log(`\n${pass}/${total} 通过`);

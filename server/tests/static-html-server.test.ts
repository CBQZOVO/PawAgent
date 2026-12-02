// 独立静态 HTML 服务：目录 token、相对资源、越界与非白名单类型。
// 运行：pnpm --filter @paw/server test
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startStaticHtmlServer } from '../src/static-html-server.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const root = await mkdtemp(path.join(tmpdir(), 'paw-static-html-'));
const server = await startStaticHtmlServer();
try {
  await mkdir(path.join(root, 'assets'));
  await writeFile(path.join(root, 'demo.html'), '<link rel="stylesheet" href="./assets/a.css">');
  await writeFile(path.join(root, 'assets', 'a.css'), 'body{color:red}');
  await writeFile(path.join(root, 'secret.bin'), 'not for preview');

  const token = server.registerDir(root);
  const base = `http://127.0.0.1:${server.getPort()}/static-html`;

  await test('端口只绑回环，buildUrl 指向独立端口', () => {
    assert.ok(server.getPort() > 0);
    const url = server.buildUrl(path.join(root, 'demo.html'));
    assert.ok(url?.startsWith(`http://127.0.0.1:${server.getPort()}/static-html/`));
    assert.equal(server.registerDir(root), token, '同一目录应复用 token');
  });

  await test('HTML 与同目录相对 CSS 都能取到', async () => {
    const html = await fetch(`${base}/${token}/demo.html`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type') || '', /^text\/html/);
    assert.match(await html.text(), /stylesheet/);
    const css = await fetch(`${base}/${token}/assets/a.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') || '', /^text\/css/);
    assert.equal(await css.text(), 'body{color:red}');
  });

  await test('未知 token / 越界路径 / 非白名单类型一律拒绝', async () => {
    assert.equal((await fetch(`${base}/bad-token/demo.html`)).status, 404);
    assert.equal((await fetch(`${base}/${token}/secret.bin`)).status, 404);
    const escape = await fetch(`${base}/${token}/%2e%2e%2fsecret.bin`);
    assert.ok(escape.status >= 400);
  });

  await test('HEAD 可用，POST 拒绝', async () => {
    assert.equal((await fetch(`${base}/${token}/demo.html`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/${token}/demo.html`, { method: 'POST' })).status, 405);
  });
} finally {
  await server.close();
  await rm(root, { recursive: true, force: true });
}

console.log(`\n${pass}/${total} 通过`);

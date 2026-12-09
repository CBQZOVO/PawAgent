import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 必须在任何会引入 connections 的模块之前设置 PAW_DATA_DIR，否则 saveConnections 会改写用户真实的 ~/.paw/connections.json。
// permission.ts 静态引入了 plugins/index.js（→ web.ts → connections.ts），所以这里连 permission 也要动态 import。
const dataDir = mkdtempSync(path.join(tmpdir(), 'paw-browser-control-data-'));
process.env.PAW_DATA_DIR = dataDir;

const { executeBrowserControl, maybeAttachBrowserScreenshot } = await import('../src/tools/browser-control.js');
const {
  sanitizeGlobalAllow,
  formatApprovalPrompt,
  createSessionAuthorizer,
  resolveApproval,
} = await import('../src/agent/permission.js');
const {
  loadConnections,
  matchConnectionByUrl,
  registerConnectionSsoProvider,
  saveConnections,
  unregisterConnectionSsoProvider,
} = await import('../src/connections.js');
const { webPlugin } = await import('../src/plugins/web.js');

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await test('webPlugin 注册 browser_* 工具且权限系统保护 browser_act', () => {
  const names = webPlugin.tools.map((t) => t.schema.name);
  for (const n of ['open_browser', 'browser_snapshot', 'browser_screenshot', 'browser_act', 'browser_network', 'browser_console']) {
    assert.ok(names.includes(n), `missing tool ${n}`);
  }
  const snap = webPlugin.tools.find((t) => t.schema.name === 'browser_snapshot')!;
  const shot = webPlugin.tools.find((t) => t.schema.name === 'browser_screenshot')!;
  const act = webPlugin.tools.find((t) => t.schema.name === 'browser_act')!;
  assert.equal(snap.meta?.readOnly, true);
  assert.equal(shot.meta?.readOnly, true);
  assert.equal(act.meta?.mutating, true);
  assert.deepEqual(sanitizeGlobalAllow(['browser_snapshot', 'browser_screenshot', 'browser_act']), ['browser_snapshot', 'browser_screenshot']);
  const prompt = formatApprovalPrompt('browser_act', { action: 'click', ref: 3 });
  assert.ok(prompt.title.includes('click'));
  assert.ok(prompt.detail.includes('ref=3'));
});

await test('主路径：executeBrowserControl 通过 Bearer Token 与回环桥通信', async () => {
  const token = 'test-secret-token';
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ endpoint: req.url, echo: parsed }));
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  const bridge = { url: `http://127.0.0.1:${addr.port}`, token };

  try {
    const netOut = await executeBrowserControl('browser_network', { url_pattern: 'getCardData', include_body: true }, undefined, bridge);
    const netJson = JSON.parse(netOut);
    assert.equal(netJson.endpoint, '/network');
    assert.equal(netJson.echo.url_pattern, 'getCardData');

    const shotOut = await executeBrowserControl('browser_screenshot', { tab_id: 2 }, undefined, bridge);
    const shotJson = JSON.parse(shotOut);
    assert.equal(shotJson.endpoint, '/screenshot');
    assert.equal(shotJson.echo.tab_id, 2);

    await assert.rejects(
      () => executeBrowserControl('browser_snapshot', {}, undefined, { url: bridge.url, token: 'wrong' }),
      /Unauthorized/,
    );
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

await test('主路径：open_browser 命中已配置 SSO 的系统 URL 时自动换票并携带 persist partition', async () => {
  const ssoType = 'test-sso-provider-auto';
  const connCode = 'test_sso_sys_auto';
  registerConnectionSsoProvider({
    type: ssoType,
    label: 'Test SSO',
    resolveSsoUrl: async ({ targetPath, query }) => ({
      url: `http://127.0.0.1:19876/sso/login?ticket=TK123&next=${encodeURIComponent(targetPath)}&id=${query?.id || ''}`,
      partition: `persist:conn-${connCode}`,
    }),
  });
  saveConnections([
    ...loadConnections().filter((c) => c.code !== connCode),
    {
      code: connCode,
      kind: 'generic',
      name: '测试 SSO 系统',
      baseUrl: 'http://127.0.0.1:19876',
      auth: { type: 'none' },
      sso: { type: ssoType },
    },
  ]);

  try {
    const matched = matchConnectionByUrl('http://127.0.0.1:19876/apps/fastdweb/card?id=42');
    assert.ok(matched);
    assert.equal(matched.conn.code, connCode);
    assert.equal(matched.hasSso, true);
    assert.equal(matched.path, '/apps/fastdweb/card');
    assert.equal(matched.query.id, '42');

    const openTool = webPlugin.tools.find((t) => t.schema.name === 'open_browser')!;
    const emitted: unknown[] = [];
    const out = await openTool.execute(
      { url: 'http://127.0.0.1:19876/apps/fastdweb/card?id=42' },
      'call-1',
      {
        workspace: process.cwd(),
        emit: (ev: unknown) => emitted.push(ev),
      } as never,
    );
    assert.ok(String(out).includes('SSO'));
    assert.equal(emitted.length, 1);
    const ev = emitted[0] as { type: string; url: string; partition?: string };
    assert.equal(ev.type, 'open_browser');
    assert.ok(ev.url.includes('ticket=TK123'));
    assert.equal(ev.partition, `persist:conn-${connCode}`);
  } finally {
    unregisterConnectionSsoProvider(ssoType);
  }
});

await test('回归：open_browser 传连接的完整页面地址（path 正好等于 basePath、带 hash 路由）被路径前缀校验挡下', async () => {
  const ssoType = 'test-sso-provider-fullurl';
  const connCode = 'test_sso_sys_fullurl';
  const seen: string[] = [];
  registerConnectionSsoProvider({
    type: ssoType,
    label: 'Test SSO',
    resolveSsoUrl: async ({ targetPath }) => {
      seen.push(String(targetPath));
      return {
        url: `http://127.0.0.1:19877/sso/login?next=${encodeURIComponent(String(targetPath))}`,
        partition: `persist:conn-${connCode}`,
      };
    },
  });
  saveConnections([
    ...loadConnections().filter((c) => c.code !== connCode),
    {
      code: connCode,
      kind: 'generic',
      name: '测试完整地址系统',
      // baseUrl 本身就是具体页面：路径前缀校验会把「正好等于 basePath」的地址判成越界
      baseUrl: 'http://127.0.0.1:19877/platform/runtime/sys/web/index.html#/main',
      auth: { type: 'none' },
      sso: { type: ssoType },
    },
  ]);

  try {
    const openTool = webPlugin.tools.find((t) => t.schema.name === 'open_browser')!;
    const emitted: unknown[] = [];
    const full = 'http://127.0.0.1:19877/platform/runtime/sys/web/index.html#/main';
    await openTool.execute(
      { url: full, connection: connCode },
      'call-full',
      { workspace: process.cwd(), emit: (ev: unknown) => emitted.push(ev) } as never,
    );
    assert.deepEqual(seen, ['/platform/runtime/sys/web/index.html#/main'], 'hash 路由必须原样传给 SSO 换票');
    assert.equal(emitted.length, 1);

    // 不传 connection 时走自动匹配，同样要原样打开
    seen.length = 0;
    emitted.length = 0;
    await openTool.execute(
      { url: full },
      'call-full-auto',
      { workspace: process.cwd(), emit: (ev: unknown) => emitted.push(ev) } as never,
    );
    assert.deepEqual(seen, ['/platform/runtime/sys/web/index.html#/main']);
    assert.equal(emitted.length, 1);
  } finally {
    unregisterConnectionSsoProvider(ssoType);
  }
});

await test('回归：browser_act 可在已登录页面执行任意 JS，不能用 allow_session 整工具常驻放行', async () => {
  assert.ok(!sanitizeGlobalAllow(['browser_act']).includes('browser_act'), 'browser_act 不得进全局白名单');
  const prompt = formatApprovalPrompt('browser_act', { action: 'eval', script: 'return document.cookie' });
  assert.ok(prompt.detail.includes('JS：'), 'eval 审批卡必须展示待执行的 JS');

  // strict 模式才会弹卡（default 模式按既有设计全部放行，run_command 同理）
  const authorize = createSessionAuthorizer({
    sessionId: 's-guard',
    turnId: 't1',
    workspace: null,
    permission: { mode: 'strict', allow: [], deny: [] },
    timeoutMs: 5000,
  });
  const events: Array<{ type: string; id?: string; options?: string[] }> = [];
  const pending = authorize(
    'browser_act',
    { action: 'eval', script: 'return document.cookie' },
    'call-1',
    { workspace: null, sessionId: 's-guard', depth: 0, emit: (ev: unknown) => events.push(ev as never) } as never,
  );
  await new Promise((r) => setTimeout(r, 0));
  const ask = events.find((e) => e.type === 'permission_ask');
  assert.ok(ask, 'browser_act 必须弹确认卡');
  assert.ok(!ask.options?.includes('allow_session'), 'browser_act 确认卡不应提供 allow_session');
  const resolved = resolveApproval('s-guard', ask.id!, 'allow_session');
  assert.equal(resolved.effectiveDecision, 'allow_once', '服务端应把 allow_session 强制降级为 allow_once');
  await pending;
});

await test('主路径：browser_screenshot 在视觉模型下直接附带截图原图，非视觉模型保留纯 JSON', async () => {
  const fakePngPath = path.join(dataDir, 'shot-123.png');
  const fakePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  writeFileSync(fakePngPath, fakePngBytes);

  const jsonOutput = JSON.stringify({
    tabId: 2,
    url: 'http://localhost:5200/#/main',
    title: '企业数字化云平台',
    screenshotPath: fakePngPath,
    width: 1280,
    height: 800,
    sizeBytes: fakePngBytes.length,
  }, null, 2);

  const gw = { baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'vision-model' };
  const attached = await maybeAttachBrowserScreenshot('call-shot-1', 'browser_screenshot', jsonOutput, gw, async () => true);
  assert.equal(typeof attached, 'object');
  if (typeof attached === 'object') {
    assert.equal(attached.tool_call_id, 'call-shot-1');
    assert.equal(attached.content, jsonOutput);
    assert.equal(attached.images?.length, 1);
    assert.equal(attached.images?.[0].label, 'browser_screenshot: shot-123.png');
    assert.ok(attached.images?.[0].url.startsWith('data:image/png;base64,'));
  }

  const plain = await maybeAttachBrowserScreenshot('call-shot-2', 'browser_screenshot', jsonOutput, gw, async () => false);
  assert.equal(plain, jsonOutput);
});

rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${pass}/${total} 通过`);

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  for (const n of ['open_browser', 'browser_snapshot', 'browser_screenshot', 'browser_act', 'browser_network', 'browser_console', 'browser_intercept']) {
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
    const matched = matchConnectionByUrl('http://127.0.0.1:19876/apps/demo-app/card?id=42');
    assert.ok(matched);
    assert.equal(matched.conn.code, connCode);
    assert.equal(matched.hasSso, true);
    assert.equal(matched.path, '/apps/demo-app/card');
    assert.equal(matched.query.id, '42');

    const openTool = webPlugin.tools.find((t) => t.schema.name === 'open_browser')!;
    const emitted: unknown[] = [];
    const out = await openTool.execute(
      { url: 'http://127.0.0.1:19876/apps/demo-app/card?id=42' },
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
    title: '示例管理后台',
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

  // JPEG 截图应按扩展名识别 image/jpeg MIME
  const fakeJpgPath = path.join(dataDir, 'shot-456.jpg');
  writeFileSync(fakeJpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  const jpgOutput = JSON.stringify({ screenshotPath: fakeJpgPath, format: 'jpeg' });
  const jpgAttached = await maybeAttachBrowserScreenshot('call-shot-3', 'browser_screenshot', jpgOutput, gw, async () => true);
  assert.equal(typeof jpgAttached, 'object');
  if (typeof jpgAttached === 'object') {
    assert.ok(jpgAttached.images?.[0].url.startsWith('data:image/jpeg;base64,'), 'JPEG 截图必须带 image/jpeg MIME');
  }
});

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgeMod = require(path.resolve(__dirname, '../../desktop/src/browser-bridge.cjs'));

await test('主路径：browser-bridge 辅助函数正确处理对象预览、级别归一、组合键、正则降级与状态筛选', () => {
  // CDP ObjectPreview 不再只打印 "Object"
  const formatted = bridgeMod.formatRemoteArgs([
    { value: 'payload:' },
    {
      type: 'object',
      description: 'Object',
      preview: { properties: [{ name: 'id', value: '42' }, { name: 'ok', value: 'true' }], overflow: false },
    },
    {
      type: 'object',
      subtype: 'array',
      description: 'Array(2)',
      preview: { subtype: 'array', properties: [{ name: '0', value: 'a' }, { name: '1', value: 'b' }], overflow: true },
    },
  ]);
  assert.equal(formatted, 'payload: { id: 42, ok: true } [a, b, …]');

  // 控制台级别归一化（回归：warn / assert 之前匹配不到 warning / error）
  assert.equal(bridgeMod.normalizeConsoleLevel('warn'), 'warning');
  assert.equal(bridgeMod.normalizeConsoleLevel('assert'), 'error');
  assert.equal(bridgeMod.normalizeConsoleLevel('verbose'), 'debug');

  // 组合键解析
  const combo = bridgeMod.parseKeyCombo('Control+Shift+a');
  assert.equal(combo.key, 'a');
  assert.equal(combo.code, 'KeyA');
  assert.equal(combo.mods.ctrl, true);
  assert.equal(combo.mods.shift, true);
  assert.equal(combo.cdpModifiers, 2 | 8);

  // 回归：非法正则（如 URL 中未转义的 [ 或 ?）自动降级子串匹配而不是 500
  const matcher = bridgeMod.compilePattern('api/items?[id=1');
  assert.ok(matcher('https://example.com/api/items?[id=1&ok=1'));
  assert.equal(matcher('https://example.com/other'), false);

  // 状态码筛选
  assert.equal(bridgeMod.matchesStatusFilter({ status: 502, failed: false }, 'error'), true);
  assert.equal(bridgeMod.matchesStatusFilter({ status: 200, failed: true }, 'error'), true);
  assert.equal(bridgeMod.matchesStatusFilter({ status: 404, failed: false }, '4xx'), true);
  assert.equal(bridgeMod.matchesStatusFilter({ status: 200, failed: false }, '4xx'), false);
  assert.equal(bridgeMod.matchesStatusFilter({ status: 500, failed: false }, '500'), true);
});

await test('主路径：startBrowserBridge 完整串联 network 脱敏/过滤、console 统计、CDP 整页截图与组合键 press', async () => {
  const mockApp = new EventEmitter();
  const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

  function makeMockWebContents(id: number, url: string, title: string) {
    const wc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const dbg = new EventEmitter() as EventEmitter & Record<string, unknown>;
    let attached = false;
    dbg.isAttached = () => attached;
    dbg.attach = () => { attached = true; };
    dbg.sendCommand = async (method: string, params: Record<string, unknown> = {}) => {
      cdpCalls.push({ method, params });
      if (method === 'Network.getResponseBody' || method === 'Fetch.getResponseBody') {
        return { body: JSON.stringify({ code: 0, data: { status: 1, keep: 'ok' }, items: [1, 2] }), base64Encoded: false };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') };
      }
      return {};
    };
    wc.id = id;
    wc.debugger = dbg;
    wc.getType = () => 'webview';
    wc.isDestroyed = () => false;
    wc.getURL = () => url;
    wc.getTitle = () => title;
    wc.goBack = () => {};
    wc.goForward = () => {};
    wc.reload = () => {};
    wc.executeJavaScript = async (code: string) => {
      if (code.includes('scrollWidth')) return { width: 1280, height: 2400 };
      if (code.includes('findTarget') && code.includes('isElVisible') && code.includes('includes(txt)')) return true;
      if (code.includes('textExcerpt')) {
        return { url, title, readyState: 'complete', elements: [{ ref: 1, tag: 'button', text: '保存' }], textExcerpt: 'hello' };
      }
      return { ok: true };
    };
    return { wc, dbg };
  }

  const tmpBridgeFile = path.join(dataDir, 'test-bridge.json');
  const tmpHarDir = path.join(dataDir, 'har');
  const handle = bridgeMod.startBrowserBridge(mockApp, { bridgeFile: tmpBridgeFile, harDir: tmpHarDir });
  const info = await handle.ready;

  const { wc: wc1, dbg: dbg1 } = makeMockWebContents(10, 'https://app.test/#/list', '列表页');
  const { wc: wc2 } = makeMockWebContents(11, 'https://app.test/#/detail', '详情页');
  mockApp.emit('web-contents-created', {}, wc1);
  mockApp.emit('web-contents-created', {}, wc2);

  try {
    // 1. 模拟两条网络请求：一条 JSON 500（带敏感请求头），一条图片 200
    dbg1.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'r1',
      type: 'XHR',
      timestamp: 100,
      request: {
        method: 'POST',
        url: 'https://app.test/api/order?[v=1',
        headers: { Authorization: 'Bearer secret-jwt', 'Content-Type': 'application/json' },
        postData: '{"id":1}',
      },
    });
    dbg1.emit('message', {}, 'Network.responseReceived', {
      requestId: 'r1',
      timestamp: 100.12,
      response: { status: 500, mimeType: 'application/json', headers: { 'X-Trace-Id': 'tr-9', 'Set-Cookie': 'sid=abc' } },
    });
    dbg1.emit('message', {}, 'Network.loadingFinished', { requestId: 'r1', timestamp: 100.15, encodedDataLength: 512 });

    dbg1.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'r2',
      type: 'Fetch',
      timestamp: 101,
      request: { method: 'GET', url: 'https://app.test/api/avatar.png', headers: {} },
    });
    dbg1.emit('message', {}, 'Network.responseReceived', {
      requestId: 'r2',
      timestamp: 101.05,
      response: { status: 200, mimeType: 'image/png', headers: {} },
    });
    dbg1.emit('message', {}, 'Network.loadingFinished', { requestId: 'r2', timestamp: 101.08, encodedDataLength: 2048 });

    // 按 status=error + 非法正则 url_pattern 过滤，校验敏感头脱敏
    const errNet = JSON.parse(await executeBrowserControl('browser_network', {
      tab_id: 10,
      method: 'post',
      status: 'error',
      url_pattern: 'order?[v=1',
      include_body: true,
    }, undefined, info));
    assert.equal(errNet.total, 1);
    assert.equal(errNet.items[0].requestId, 'r1');
    assert.equal(errNet.items[0].sizeBytes, 512);
    assert.equal(errNet.items[0].requestHeaders.authorization, '[redacted]');
    assert.equal(errNet.items[0].responseHeaders['set-cookie'], '[redacted]');
    assert.equal(errNet.items[0].responseHeaders['x-trace-id'], 'tr-9');
    assert.ok(errNet.items[0].responseBody.includes('"code":0'));

    // 二进制响应体返回摘要而非乱码
    const binNet = JSON.parse(await executeBrowserControl('browser_network', {
      tab_id: 10,
      request_id: 'r2',
    }, undefined, info));
    assert.ok(binNet.items[0].responseBody.startsWith('[binary response: image/png'));

    // 清空网络缓存
    const clearedNet = JSON.parse(await executeBrowserControl('browser_network', { tab_id: 10, clear: true }, undefined, info));
    assert.equal(clearedNet.cleared, 2);

    // 2. 控制台日志：object preview + warn 归一化 + counts + pattern + clear
    dbg1.emit('message', {}, 'Runtime.consoleAPICalled', {
      type: 'warning',
      args: [{ value: 'slow query' }, { type: 'object', preview: { properties: [{ name: 'ms', value: '820' }] } }],
      stackTrace: { callFrames: [{ url: 'https://app.test/app.js', lineNumber: 41 }] },
    });
    dbg1.emit('message', {}, 'Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'TypeError: boom',
        url: 'https://app.test/app.js',
        lineNumber: 99,
        stackTrace: { callFrames: [{ functionName: 'render', url: 'https://app.test/app.js', lineNumber: 99 }] },
      },
    });

    const conOut = JSON.parse(await executeBrowserControl('browser_console', {
      tab_id: 10,
      level: 'warn',
      pattern: '820',
    }, undefined, info));
    assert.equal(conOut.total, 1);
    assert.equal(conOut.counts.warning, 1);
    assert.equal(conOut.counts.error, 1);
    assert.equal(conOut.items[0].line, 42);
    assert.ok(conOut.items[0].text.includes('{ ms: 820 }'));

    const errCon = JSON.parse(await executeBrowserControl('browser_console', { tab_id: 10, level: 'error' }, undefined, info));
    assert.equal(errCon.items[0].stack?.[0], 'render@https://app.test/app.js:100');

    // 3. 整页 JPEG 截图走 CDP Page.captureScreenshot
    const fullShot = JSON.parse(await executeBrowserControl('browser_screenshot', {
      tab_id: 10,
      full_page: true,
      format: 'jpeg',
      quality: 80,
    }, undefined, info));
    assert.equal(fullShot.fullPage, true);
    assert.equal(fullShot.format, 'jpeg');
    assert.equal(fullShot.height, 2400);
    assert.ok(existsSync(fullShot.screenshotPath));
    rmSync(fullShot.screenshotPath, { force: true });

    // 4. press 走 CDP Input.dispatchKeyEvent
    const pressOut = JSON.parse(await executeBrowserControl('browser_act', {
      tab_id: 10,
      action: 'press',
      key: 'Control+a',
    }, undefined, info));
    assert.equal(pressOut.ok, true);
    assert.equal(pressOut.via, 'cdp');
    assert.ok(cdpCalls.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.modifiers === 2));

    // 5. 多标签页 snapshot 自动附带 tabs 列表
    const snapOut = JSON.parse(await executeBrowserControl('browser_snapshot', { tab_id: 10 }, undefined, info));
    assert.equal(snapOut.tabs?.length, 2);

    // 6. HAR 录制主路径：开始录制 → 捕获 SSO 302 跳转与带敏感头的业务 POST → 停止并落盘标准 HAR 1.2
    const harStart = handle.startHar(10);
    assert.equal(harStart.ok, true);
    assert.equal(harStart.tabId, 10);

    // 模拟 SSO 302 重定向链（同一 requestId 复用）
    dbg1.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'sso-1',
      type: 'Document',
      timestamp: 200.0,
      request: { method: 'GET', url: 'https://sso.test/login?ticket=abc', headers: { Cookie: 'sso=secret' } },
    });
    dbg1.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'sso-1',
      type: 'Document',
      timestamp: 200.1,
      redirectResponse: {
        status: 302,
        statusText: 'Found',
        protocol: 'h2',
        mimeType: 'text/html',
        headers: { Location: 'https://app.test/home', 'Set-Cookie': 'sid=xyz' },
      },
      request: { method: 'GET', url: 'https://app.test/home', headers: { Cookie: 'sid=xyz' } },
    });
    dbg1.emit('message', {}, 'Network.responseReceived', {
      requestId: 'sso-1',
      timestamp: 200.2,
      response: { status: 200, statusText: 'OK', protocol: 'h2', mimeType: 'text/html', headers: { 'Content-Type': 'text/html' } },
    });
    dbg1.emit('message', {}, 'Network.loadingFinished', { requestId: 'sso-1', timestamp: 200.25, encodedDataLength: 1024 });

    // 模拟业务 XHR POST
    dbg1.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'api-1',
      type: 'XHR',
      timestamp: 201.0,
      request: {
        method: 'POST',
        url: 'https://app.test/api/calc?year=2026',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer topsecret' },
        postData: '{"amount":100}',
      },
    });
    dbg1.emit('message', {}, 'Network.responseReceived', {
      requestId: 'api-1',
      timestamp: 201.08,
      response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'tok=1' } },
    });
    dbg1.emit('message', {}, 'Network.loadingFinished', { requestId: 'api-1', timestamp: 201.1, encodedDataLength: 256 });

    const harStatus = handle.getHarStatus(10);
    assert.equal(harStatus.recording, true);
    assert.equal(harStatus.count, 3); // 302 跳转前 + 跳转后 + 业务 POST

    const harRes = await handle.stopHar(10);
    assert.equal(harRes.ok, true);
    assert.equal(harRes.entryCount, 3);
    assert.ok(harRes.name.endsWith('.har'));
    assert.ok(existsSync(harRes.path));

    const harJson = JSON.parse(harRes.content);
    assert.equal(harJson.log.version, '1.2');
    assert.equal(harJson.log.entries.length, 3);
    // 第 1 条为 302 重定向且 Cookie/Set-Cookie 已脱敏
    assert.equal(harJson.log.entries[0].response.status, 302);
    assert.equal(harJson.log.entries[0].response.redirectURL, 'https://app.test/home');
    assert.equal(
      harJson.log.entries[0].request.headers.find((h: { name: string }) => h.name === 'Cookie')?.value,
      '[redacted]',
    );
    // 第 3 条为业务 POST：queryString、postData、Authorization 脱敏与响应体均齐全
    const apiEntry = harJson.log.entries[2];
    assert.equal(apiEntry.request.method, 'POST');
    assert.deepEqual(apiEntry.request.queryString, [{ name: 'year', value: '2026' }]);
    assert.equal(apiEntry.request.postData.text, '{"amount":100}');
    assert.equal(
      apiEntry.request.headers.find((h: { name: string }) => h.name === 'Authorization')?.value,
      '[redacted]',
    );
    assert.ok(apiEntry.response.content.text.includes('"code":0'));

    // cancelHar 可干净取消录制
    assert.equal(handle.startHar(10).ok, true);
    assert.equal(handle.cancelHar(10).ok, true);
    assert.equal(handle.getHarStatus(10).recording, false);

    // 7. 抓包改包主路径：规则 Mock / 规则改响应（JSON Patch + 剥离压缩头）/ 手动断点拦截与放行 / 重放列表与详情
    const interceptUtils = createRequire(import.meta.url)(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../desktop/src/intercept-utils.cjs'));
    assert.equal(interceptUtils.matchesUrlFilter('/api/orders/*', 'https://app.test/api/orders/calc?id=1'), true);
    assert.equal(
      interceptUtils.applyBodyModification('{"a":1,"nested":{"x":1,"y":2}}', 'json_patch', '{"nested":{"x":99}}'),
      '{"a":1,"nested":{"x":99,"y":2}}',
    );
    const stripped = interceptUtils.mergeHeaderEntries(
      [{ name: 'Content-Type', value: 'application/json' }, { name: 'Content-Encoding', value: 'gzip' }, { name: 'Content-Length', value: '123' }],
      'X-Mock: 1',
      true,
    );
    assert.equal(stripped.some((h: { name: string }) => /content-encoding|content-length/i.test(h.name)), false);
    assert.equal(stripped.find((h: { name: string }) => h.name === 'X-Mock')?.value, '1');

    // 7a. 规则 Mock + 规则改响应
    const ruleState = await handle.setInterceptRules(10, [
      { id: 'rule-mock', name: 'Mock', enabled: true, method: 'GET', urlPattern: '/api/mock-me', action: 'mock', statusCode: 201, body: '{"mocked":true}' },
      { id: 'rule-res', name: '改响应', enabled: true, method: 'POST', urlPattern: '/api/calc', action: 'modify_response', statusCode: 200, bodyMode: 'json_patch', body: '{"data":{"status":9}}' },
    ]);
    assert.equal(ruleState.rules.length, 2);
    assert.ok(cdpCalls.some((c) => c.method === 'Fetch.enable'));

    // 触发 Mock 规则命中
    dbg1.emit('message', {}, 'Fetch.requestPaused', {
      requestId: 'f-mock-1',
      request: { method: 'GET', url: 'https://app.test/api/mock-me', headers: {} },
    });
    await new Promise((r) => setTimeout(r, 20));
    const mockFulfill = cdpCalls.find((c) => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'f-mock-1');
    assert.ok(mockFulfill, '应触发 Fetch.fulfillRequest 返回 Mock 数据');
    assert.equal(mockFulfill!.params.responseCode, 201);
    assert.equal(Buffer.from(String(mockFulfill!.params.body), 'base64').toString('utf-8'), '{"mocked":true}');

    // 触发「改响应」JSON Patch 规则命中，且自动剔除 Content-Encoding/Content-Length
    dbg1.emit('message', {}, 'Fetch.requestPaused', {
      requestId: 'f-res-1',
      request: { method: 'POST', url: 'https://app.test/api/calc', headers: {} },
      responseStatusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Content-Encoding', value: 'gzip' },
        { name: 'Content-Length', value: '88' },
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    const resFulfill = cdpCalls.find((c) => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'f-res-1');
    assert.ok(resFulfill, '改响应规则应通过 Fetch.fulfillRequest 回写');
    const patchedBody = JSON.parse(Buffer.from(String(resFulfill!.params.body), 'base64').toString('utf-8'));
    assert.equal(patchedBody.data.status, 9);
    assert.equal(patchedBody.data.keep, 'ok');
    assert.equal(
      (resFulfill!.params.responseHeaders as Array<{ name: string }>).some((h) => /content-encoding|content-length/i.test(h.name)),
      false,
    );

    // 7b. 手动断点拦截：命中请求暂停 → 改请求体后放行 → 关断点自动释放
    await handle.setInterceptConfig(10, { enabled: true, stage: 'request', urlFilter: '/api/submit' });
    dbg1.emit('message', {}, 'Fetch.requestPaused', {
      requestId: 'f-bp-1',
      request: { method: 'POST', url: 'https://app.test/api/submit', headers: { 'Content-Type': 'application/json' }, postData: '{"a":1}' },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(handle.getInterceptState(10).paused.length, 1);
    assert.equal(handle.getInterceptState(10).paused[0].requestId, 'f-bp-1');

    const afterResolve = await handle.resolvePausedRequest(10, {
      requestId: 'f-bp-1',
      action: 'continue',
      method: 'POST',
      url: 'https://app.test/api/submit',
      headersText: 'Content-Type: application/json\nX-Debug: 1',
      body: '{"a":2,"extra":"hidden"}',
    });
    assert.equal(afterResolve.paused.length, 0);
    const bpContinue = cdpCalls.find((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'f-bp-1');
    assert.ok(bpContinue, '手动放行应调用 Fetch.continueRequest');
    assert.equal(Buffer.from(String(bpContinue!.params.postData), 'base64').toString('utf-8'), '{"a":2,"extra":"hidden"}');

    // 关闭断点与清空规则后自动 Fetch.disable
    await handle.setInterceptRules(10, []);
    await handle.setInterceptConfig(10, { enabled: false });
    assert.ok(cdpCalls.some((c) => c.method === 'Fetch.disable'));

    // 7c. 重放列表与详情：能取到原始请求体并过滤 Cookie 等禁改头
    const recent = handle.listRecentRequests(10, { filter: '/api/calc' });
    assert.equal(recent.items.length, 1);
    const detail = await handle.getRequestDetail(10, 'api-1');
    assert.equal(detail.method, 'POST');
    assert.equal(detail.body, '{"amount":100}');
    assert.ok(detail.headersText.includes('Authorization: Bearer topsecret'));

    // 8. 回归：browser_act(viewport) 与 browser_screenshot(width/height/mobile) 原生支持 CDP 视口模拟，无需外部脚本
    const vpOut = JSON.parse(await executeBrowserControl('browser_act', {
      tab_id: 10,
      action: 'viewport',
      width: 390,
      height: 844,
    }, undefined, info));
    assert.equal(vpOut.ok, true);
    assert.equal(vpOut.viewport.width, 390);
    assert.equal(vpOut.viewport.height, 844);
    assert.equal(vpOut.viewport.mobile, true);
    assert.ok(cdpCalls.some((c) => c.method === 'Emulation.setDeviceMetricsOverride' && c.params.width === 390 && c.params.height === 844));

    const vpReset = JSON.parse(await executeBrowserControl('browser_act', {
      tab_id: 10,
      action: 'viewport',
      reset: true,
    }, undefined, info));
    assert.equal(vpReset.reset, true);
    assert.ok(cdpCalls.some((c) => c.method === 'Emulation.clearDeviceMetricsOverride'));

    const mobileShot = JSON.parse(await executeBrowserControl('browser_screenshot', {
      tab_id: 10,
      width: 390,
      height: 844,
      full_page: true,
    }, undefined, info));
    assert.ok(existsSync(mobileShot.screenshotPath));
    rmSync(mobileShot.screenshotPath, { force: true });
  } finally {
    handle.stop();
  }
});

// 回归：内置浏览器页面里 target=_blank / window.open 点击没反应。
// Electron 33 的 <webview> 已移除 new-window 事件，渲染进程监听不到；必须在 guest webContents 上
// 装 setWindowOpenHandler，否则请求被静默丢弃。handler 必须 deny 原生弹窗并把 URL + 来源 tabId 交出去，
// 渲染进程靠 tabId 继承 partition 才能保住 SSO 登录态。
await test('回归：guest 的 target=_blank / window.open 被 setWindowOpenHandler 接管并回传来源 tabId', async () => {
  const mockApp = new EventEmitter();
  const opened: Array<{ url: string; tabId: number }> = [];
  const tmpBridgeFile = path.join(dataDir, 'test-bridge-popup.json');
  const tmpHarDir = path.join(dataDir, 'har-popup');

  let handler: ((details: { url: string }) => { action: string }) | null = null;
  const wc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const dbg = new EventEmitter() as EventEmitter & Record<string, unknown>;
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.sendCommand = async () => ({});
  wc.id = 42;
  wc.debugger = dbg;
  wc.getType = () => 'webview';
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://app.test/home';
  wc.getTitle = () => '首页';
  wc.setWindowOpenHandler = (fn: typeof handler) => { handler = fn; };

  const handle = bridgeMod.startBrowserBridge(mockApp, {
    bridgeFile: tmpBridgeFile,
    harDir: tmpHarDir,
    onOpenUrl: (payload: { url: string; tabId: number }) => { opened.push(payload); },
  });
  await handle.ready;

  try {
    mockApp.emit('web-contents-created', {}, wc);
    assert.ok(handler, 'webview guest 必须装上 setWindowOpenHandler，否则 target=_blank 点了没反应');

    // http(s) 弹窗：拒绝原生窗口，回传 URL 与来源 tabId
    const res = handler!({ url: 'https://app.test/detail?id=1' });
    assert.equal(res.action, 'deny', '必须 deny 原生弹窗，交给内置浏览器开新标签页');
    assert.deepEqual(opened, [{ url: 'https://app.test/detail?id=1', tabId: 42 }]);

    // 非 http(s)（javascript:）不外发，仍然拒绝
    const jsRes = handler!({ url: 'javascript:alert(1)' });
    assert.equal(jsRes.action, 'deny');
    assert.equal(opened.length, 1, '非 http(s) 地址不应转给渲染进程');

    // 回归：两步弹窗 `const w = window.open('', '_blank'); w.location.href = '...'`
    // 第一步 url 为 about:blank，放行隐藏代理窗口并在其导航到 http(s) 后转发给内置浏览器并销毁代理窗口
    const blankRes = handler!({ url: 'about:blank' }) as { action: string; overrideBrowserWindowOptions?: { show?: boolean } };
    assert.equal(blankRes.action, 'allow', 'about:blank 两步弹窗应放行隐藏代理窗口承接后续 location 赋值');
    assert.equal(blankRes.overrideBrowserWindowOptions?.show, false, '代理窗口必须隐藏，避免原生窗口闪烁');

    const childWc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    childWc.getURL = () => 'about:blank';
    let destroyed = false;
    let prevented = false;
    const childWin = new EventEmitter() as EventEmitter & Record<string, unknown>;
    childWin.webContents = childWc;
    childWin.isDestroyed = () => destroyed;
    childWin.destroy = () => { destroyed = true; };

    wc.emit('did-create-window', childWin);
    childWc.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'https://app.test/two-step?id=2');
    assert.equal(prevented, true, '代理窗口跳往目标地址时必须阻止自身导航');
    assert.equal(destroyed, true, '转发到内置浏览器后必须立即销毁隐藏代理窗口');
    assert.deepEqual(opened[1], { url: 'https://app.test/two-step?id=2', tabId: 42 });
  } finally {
    handle.stop();
  }
});

// 回归：内置浏览器下载（<webview> 分区 will-download、POST 表单导出、blob 弹窗）必须触发保存对话框。
// 之前 POST 表单弹窗被当成 GET 转发丢失请求体，blob: 弹窗被直接 deny，且未挂主窗口 will-download 处理。
await test('回归：POST 表单与 blob 下载弹窗放行隐藏代理窗口，触发 will-download 并在完成后销毁代理窗口', async () => {
  const mockApp = new EventEmitter();
  const opened: Array<{ url: string; tabId: number }> = [];
  const downloads: string[] = [];
  const tmpBridgeFile = path.join(dataDir, 'test-bridge-download.json');
  const tmpHarDir = path.join(dataDir, 'har-download');

  let handler: ((details: { url: string; postBody?: unknown; disposition?: string }) => { action: string; overrideBrowserWindowOptions?: { show?: boolean } }) | null = null;
  const ses = new EventEmitter();
  const wc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const dbg = new EventEmitter() as EventEmitter & Record<string, unknown>;
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.sendCommand = async () => ({});
  wc.id = 55;
  wc.session = ses;
  wc.debugger = dbg;
  wc.getType = () => 'webview';
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://app.test/list';
  wc.getTitle = () => '列表';
  wc.setWindowOpenHandler = (fn: typeof handler) => { handler = fn; };

  const handle = bridgeMod.startBrowserBridge(mockApp, {
    bridgeFile: tmpBridgeFile,
    harDir: tmpHarDir,
    onOpenUrl: (payload: { url: string; tabId: number }) => { opened.push(payload); },
    onWillDownload: (_ev: unknown, item: { getFilename: () => string }) => {
      downloads.push(item.getFilename());
    },
  });
  await handle.ready;

  try {
    mockApp.emit('web-contents-created', {}, wc);
    assert.ok(handler);

    // 1. 普通 <webview> 分区下载：触发 onWillDownload
    const directItem = new EventEmitter() as EventEmitter & { getFilename: () => string };
    directItem.getFilename = () => 'report.xlsx';
    ses.emit('will-download', {}, directItem, wc);
    assert.deepEqual(downloads, ['report.xlsx']);

    // 2. <form method="POST" target="_blank"> 导出：必须放行隐藏代理窗口（不得转成 GET onOpenUrl）
    const postRes = handler!({ url: 'https://app.test/export', postBody: { data: [] } });
    assert.equal(postRes.action, 'allow', '带 postBody 的表单弹窗必须放行，否则 POST 导出丢请求体');
    assert.equal(postRes.overrideBrowserWindowOptions?.show, false);
    assert.equal(opened.length, 0, 'POST 导出不应转成 GET 标签页');

    const postWc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    postWc.session = ses;
    let postDestroyed = false;
    const postWin = new EventEmitter() as EventEmitter & Record<string, unknown>;
    postWin.webContents = postWc;
    postWin.isDestroyed = () => postDestroyed;
    postWin.destroy = () => { postDestroyed = true; };

    wc.emit('did-create-window', postWin);
    const postItem = new EventEmitter() as EventEmitter & { getFilename: () => string };
    postItem.getFilename = () => 'export.csv';
    ses.emit('will-download', {}, postItem, postWc);
    assert.deepEqual(downloads, ['report.xlsx', 'export.csv']);
    assert.equal(postDestroyed, false, '下载尚未完成前不应销毁代理窗口');
    postItem.emit('done', {}, 'completed');
    assert.equal(postDestroyed, true, '下载完成后必须销毁隐藏代理窗口');

    // 3. window.open('blob:...') 下载：必须放行隐藏代理窗口，不能被 deny 吞掉
    const blobRes = handler!({ url: 'blob:https://app.test/uuid-123' });
    assert.equal(blobRes.action, 'allow', 'blob: 弹窗必须放行以支持下载或预览');
    assert.equal(blobRes.overrideBrowserWindowOptions?.show, false);
  } finally {
    handle.stop();
  }
});

// 回归：内置浏览器 <webview> 必须支持独立缩放（Cmd/Ctrl +/-/0 与工具栏按钮），
// 否则按放大只能放大宿主对话区，网页内部字号纹丝不动。
await test('回归：webview 支持 Cmd/Ctrl +/-/0 独立缩放、setZoom/getZoom 与 dom-ready 保持缩放', async () => {
  assert.equal(bridgeMod.stepZoomFactor(1, 1), 1.1);
  assert.equal(bridgeMod.stepZoomFactor(1.1, 1), 1.25);
  assert.equal(bridgeMod.stepZoomFactor(1, -1), 0.9);
  assert.equal(bridgeMod.stepZoomFactor(3, 1), 3);
  assert.equal(bridgeMod.stepZoomFactor(0.5, -1), 0.5);
  assert.equal(bridgeMod.stepZoomFactor(1.5, 0), 1);

  const mockApp = new EventEmitter();
  const zoomEvents: Array<{ tabId: number; factor: number }> = [];
  const tmpBridgeFile = path.join(dataDir, 'test-bridge-zoom.json');
  const tmpHarDir = path.join(dataDir, 'har-zoom');

  let curZoom = 1;
  let visualLimits: [number, number] | null = null;
  const wc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const dbg = new EventEmitter() as EventEmitter & Record<string, unknown>;
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.sendCommand = async () => ({});
  wc.id = 66;
  wc.debugger = dbg;
  wc.getType = () => 'webview';
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://app.test/designer';
  wc.getTitle = () => '表单设计器';
  wc.getZoomFactor = () => curZoom;
  wc.setZoomFactor = (f: number) => { curZoom = f; };
  wc.setVisualZoomLevelLimits = async (min: number, max: number) => { visualLimits = [min, max]; };

  const handle = bridgeMod.startBrowserBridge(mockApp, {
    bridgeFile: tmpBridgeFile,
    harDir: tmpHarDir,
    onZoomChange: (payload: { tabId: number; factor: number }) => { zoomEvents.push(payload); },
  });
  await handle.ready;

  try {
    mockApp.emit('web-contents-created', {}, wc);

    // 1. 网页内按 Cmd +：阻止默认并放大到 110%
    let prevented = false;
    wc.emit('before-input-event', { preventDefault: () => { prevented = true; } }, { type: 'keyDown', key: '=', meta: true });
    assert.equal(prevented, true);
    assert.equal(curZoom, 1.1);
    assert.deepEqual(zoomEvents[0], { tabId: 66, factor: 1.1 });

    // 2. 工具栏按钮放大 -> 125%，重置 -> 100%，缩小 -> 90%
    assert.equal(handle.setZoom(66, { action: 'in' }).factor, 1.25);
    assert.equal(handle.getZoom(66).factor, 1.25);

    // 3. 页面重新加载触发 dom-ready：保持自定义缩放并启用触控板双指缩放
    curZoom = 1; // 模拟 Chromium 跳转时复位
    wc.emit('dom-ready');
    assert.equal(curZoom, 1.25, 'dom-ready 应重新应用用户设定的缩放比例');
    assert.deepEqual(visualLimits, [1, 3], 'dom-ready 应开启触控板双指缩放');

    // 4. 网页内按 Cmd 0 复位到 100%
    wc.emit('before-input-event', { preventDefault: () => {} }, { type: 'keyDown', key: '0', meta: true });
    assert.equal(curZoom, 1);
  } finally {
    handle.stop();
  }
});

// 主路径：控制台抽屉的数据来源 listConsole —— 读日志、按级别/关键字过滤、清空。
// 控制台数据本来只在桥接层（给 Agent 的 browser_console 用），UI 抽屉要复用同一份。
await test('主路径：listConsole 读取控制台日志并支持级别过滤、关键字筛选与清空', async () => {
  const mockApp = new EventEmitter();
  const tmpBridgeFile = path.join(dataDir, 'test-bridge-console.json');
  const tmpHarDir = path.join(dataDir, 'har-console');

  const wc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const dbg = new EventEmitter() as EventEmitter & Record<string, unknown>;
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.sendCommand = async () => ({});
  wc.id = 77;
  wc.debugger = dbg;
  wc.getType = () => 'webview';
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://app.test/home';
  wc.getTitle = () => '首页';

  const handle = bridgeMod.startBrowserBridge(mockApp, { bridgeFile: tmpBridgeFile, harDir: tmpHarDir });
  await handle.ready;

  try {
    mockApp.emit('web-contents-created', {}, wc);

    // 页面的 console.warn / console.error 与未捕获异常
    dbg.emit('message', {}, 'Runtime.consoleAPICalled', {
      type: 'warning',
      args: [{ value: 'slow query' }],
      stackTrace: { callFrames: [{ url: 'https://app.test/app.js', lineNumber: 40 }] },
    });
    dbg.emit('message', {}, 'Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'TypeError: boom',
        url: 'https://app.test/app.js',
        lineNumber: 11,
        exception: { description: 'TypeError: boom\n    at foo' },
        stackTrace: { callFrames: [{ functionName: 'foo', url: 'https://app.test/app.js', lineNumber: 11 }] },
      },
    });
    dbg.emit('message', {}, 'Log.entryAdded', {
      entry: { level: 'info', text: 'page loaded', url: 'https://app.test/home', lineNumber: 2 },
    });

    // 默认读取：三条都在，counts 按级别归一
    const all = handle.listConsole(77);
    assert.equal(all.tabId, 77);
    assert.equal(all.total, 3);
    assert.equal(all.items.length, 3);
    assert.equal(all.counts.warning, 1);
    assert.equal(all.counts.error, 1);
    assert.equal(all.counts.info, 1);
    assert.equal(all.items[0].level, 'warning');
    assert.equal(all.items[0].line, 41, '行号应按 1 起算');
    assert.ok(all.items[1].stack?.length, '未捕获异常应带堆栈');

    // 按级别过滤
    const errs = handle.listConsole(77, { level: 'error' });
    assert.equal(errs.total, 1);
    assert.equal(errs.items[0].level, 'error');
    assert.match(errs.items[0].text, /TypeError: boom/);

    // 按关键字过滤
    const hits = handle.listConsole(77, { pattern: 'slow' });
    assert.equal(hits.total, 1);
    assert.equal(hits.items[0].text, 'slow query');

    // 清空
    const cleared = handle.listConsole(77, { clear: true });
    assert.equal(cleared.cleared, 3);
    assert.equal(handle.listConsole(77).total, 0);

    // 没有可读页面时安全返回空结果，不抛
    assert.deepEqual(handle.listConsole(9999).items, []);
  } finally {
    handle.stop();
  }
});

// 回归：2026-12-09 会话实锤，Angular 页面内 browser_act(action="eval") 返回 ZoneAwarePromise 会被序列化成
// {"__zone_symbol__state": null}，不写 return 拿不到结果，页面异常也被吞成笼统的 Script failed to execute。
await test('回归：browser_act eval 自动解包类 Angular ZoneAwarePromise thenable、支持无 return 单表达式并透传真实异常消息', async () => {
  // 1) 无 return 单表达式自动求值返回
  const exprRes = await (0, eval)(bridgeMod.buildEvalScript('10 + 32'));
  assert.deepEqual(exprRes, { __pawOk: true, value: 42 });

  // 2) 类 Angular ZoneAwarePromise 自定义 thenable 自动解包为真实解析值
  const zoneScript = bridgeMod.buildEvalScript(`
    const zoneLike = {
      __zone_symbol__state: null,
      then(resolve) { setTimeout(() => resolve({ ok: true, rows: [1, 2] }), 5); }
    };
    return zoneLike;
  `);
  const zoneRes = await (0, eval)(zoneScript);
  assert.deepEqual(zoneRes, { __pawOk: true, value: { ok: true, rows: [1, 2] } });

  // 3) 页面内异常透传真实错误消息
  const errRes = await (0, eval)(bridgeMod.buildEvalScript('throw new Error("页面表单校验失败")'));
  assert.equal(errRes.__pawOk, false);
  assert.equal(errRes.error, '页面表单校验失败');

  // 4) wrapSafePageScript 同样透传同步异常消息
  const safeErr = (0, eval)(bridgeMod.wrapSafePageScript('throw new Error("未找到节点 ref=9")'));
  assert.deepEqual(safeErr, { __pawOk: false, error: '未找到节点 ref=9' });
});

await test('回归：DOM_TRAVERSAL_HELPER 支持 :has-text(...) 与 text=... 伪选择器且正则转义正确', () => {
  type MockEl = {
    nodeType: number;
    tag: string;
    innerText: string;
    textContent: string;
    children: MockEl[];
    getAttribute: (k: string) => string | null;
    getBoundingClientRect: () => { width: number; height: number };
    ownerDocument?: { defaultView: { getComputedStyle: () => { display: string; visibility: string; opacity: string } } };
  };
  const win = { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) };
  const makeEl = (tag: string, text: string, children: MockEl[] = []): MockEl => ({
    nodeType: 1,
    tag,
    innerText: text,
    textContent: text,
    children,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    ownerDocument: { defaultView: win },
  });
  const btnSave = makeEl('button', '保存   草稿');
  const btnSubmit = makeEl('button', '确认提交');
  const wrapper = makeEl('div', '保存 草稿 确认提交', [btnSave, btnSubmit]);
  const mockRoot = {
    querySelectorAll: (sel: string) => {
      if (sel === '*') return [wrapper, btnSave, btnSubmit];
      if (sel === 'button') return [btnSave, btnSubmit];
      if (sel === 'div') return [wrapper];
      return [];
    },
    querySelector: (sel: string) => (sel === '#save' ? btnSave : null),
  };

  const runner = new Function('document', 'window', `${bridgeMod.DOM_TRAVERSAL_HELPER}; return { queryWithPseudo };`);
  const { queryWithPseudo } = runner(mockRoot, win) as { queryWithPseudo: (r: unknown, s: string) => MockEl | null };

  assert.equal(queryWithPseudo(mockRoot, 'button:has-text("保存 草稿")'), btnSave, ':has-text 应归一化空白并命中');
  assert.equal(queryWithPseudo(mockRoot, 'span:has-text("不存在"), button:has-text("确认提交")'), btnSubmit, '多候选逗号分隔应命中后者');
  assert.equal(queryWithPseudo(mockRoot, 'text=确认提交'), btnSubmit, 'text=... 应优先命中叶子元素而非外层 wrapper');
  assert.equal(queryWithPseudo(mockRoot, '#save'), btnSave, '标准 CSS 选择器仍正常');
});

await test('回归：Retina 屏默认视口截图超过 1600px 宽时自动等比缩放，避免发送 3700px 超大 PNG 拖慢视觉模型', async () => {
  const mockApp = new EventEmitter();
  const tmpBridgeFile = path.join(dataDir, 'test-bridge-retina.json');
  const tmpHarDir = path.join(dataDir, 'har-retina');
  let resizedWidth: number | null = null;

  const wc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const dbg = new EventEmitter() as EventEmitter & Record<string, unknown>;
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.sendCommand = async () => ({});
  wc.id = 88;
  wc.debugger = dbg;
  wc.getType = () => 'webview';
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://app.test/retina';
  wc.getTitle = () => 'Retina 页';
  wc.capturePage = async () => ({
    getSize: () => ({ width: 3730, height: 2533 }),
    resize: (opts: { width: number }) => {
      resizedWidth = opts.width;
      return {
        getSize: () => ({ width: opts.width, height: 1087 }),
        toPNG: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      };
    },
    toPNG: () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });

  const handle = bridgeMod.startBrowserBridge(mockApp, { bridgeFile: tmpBridgeFile, harDir: tmpHarDir });
  const info = await handle.ready;
  mockApp.emit('web-contents-created', {}, wc);

  try {
    const shot = JSON.parse(await executeBrowserControl('browser_screenshot', { tab_id: 88 }, undefined, info));
    assert.equal(resizedWidth, 1600, '宽于 1600px 的默认视口截图应自动缩放到 1600px');
    assert.equal(shot.width, 1600);
    assert.equal(shot.height, 1087);
    assert.ok(existsSync(shot.screenshotPath));
    rmSync(shot.screenshotPath, { force: true });
  } finally {
    handle.stop();
  }
});

await test('主路径：http_request 支持 GET/POST JSON、跨源重定向剥离敏感头，且受权限系统保护', async () => {
  const { executeHttpRequest } = await import('../src/tools/http-request.js');
  const httpTool = webPlugin.tools.find((t) => t.schema.name === 'http_request');
  assert.ok(httpTool, 'webPlugin 应注册 http_request');
  assert.equal(typeof httpTool!.meta?.mutating, 'function');
  const isMut = httpTool!.meta!.mutating as (args: Record<string, unknown>) => boolean;
  assert.equal(isMut({ method: 'GET' }), false);
  assert.equal(isMut({ method: 'HEAD' }), false);
  assert.equal(isMut({ method: 'POST' }), true);
  assert.deepEqual(sanitizeGlobalAllow(['read_file', 'http_request']), ['read_file']);
  const prompt = formatApprovalPrompt('http_request', { method: 'POST', url: 'http://localhost:5200/api/orders', body: { id: 1 } });
  assert.match(prompt.title, /POST/);
  assert.match(prompt.detail, /localhost:5200\/api\/orders/);

  let targetHeaders: Record<string, string | string[] | undefined> = {};
  const srvTarget = http.createServer((req, res) => {
    targetHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ redirected: true, url: req.url }));
  });
  await new Promise<void>((resolve) => srvTarget.listen(0, '127.0.0.1', resolve));
  const targetPort = (srvTarget.address() as { port: number }).port;

  const srvMain = http.createServer((req, res) => {
    if (req.url?.startsWith('/echo')) {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Trace-Id': 'tr-http' });
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'],
          custom: req.headers['x-demo'],
          body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) : null,
        }));
      });
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/landed` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => srvMain.listen(0, '127.0.0.1', resolve));
  const mainPort = (srvMain.address() as { port: number }).port;

  try {
    const getOut = await executeHttpRequest({
      url: `http://127.0.0.1:${mainPort}/echo`,
      query: { page: 2, tag: 'demo' },
      headers: { 'X-Demo': 'paw' },
    });
    assert.match(getOut, /GET .*200/);
    assert.match(getOut, /"page=2&tag=demo"|"url": "\/echo\?page=2&tag=demo"/);
    assert.match(getOut, /"custom": "paw"/);
    assert.match(getOut, /x-trace-id: tr-http/);

    const postOut = await executeHttpRequest({
      url: `http://127.0.0.1:${mainPort}/echo`,
      method: 'POST',
      body: { amount: 100 },
    });
    assert.match(postOut, /"contentType": "application\/json"/);
    assert.match(postOut, /"amount": 100/);

    const redirOut = await executeHttpRequest({
      url: `http://127.0.0.1:${mainPort}/redirect`,
      headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'X-Keep': 'ok' },
    });
    assert.match(redirOut, /"redirected": true/);
    assert.equal(targetHeaders.authorization, undefined, '跨源重定向必须剥离 Authorization');
    assert.equal(targetHeaders.cookie, undefined, '跨源重定向必须剥离 Cookie');
    assert.equal(targetHeaders['x-keep'], 'ok');
  } finally {
    await new Promise<void>((resolve) => srvMain.close(() => resolve()));
    await new Promise<void>((resolve) => srvTarget.close(() => resolve()));
  }
});

await test('主路径：browser_screenshot clip、坐标 click/scroll、drag、set_value 与 batch 顺序执行', async () => {
  const shotSchema = webPlugin.tools.find((t) => t.schema.name === 'browser_screenshot')!.schema;
  const actSchema = webPlugin.tools.find((t) => t.schema.name === 'browser_act')!.schema;
  const shotProps = (shotSchema.parameters as { properties: Record<string, unknown> }).properties;
  const actProps = (actSchema.parameters as { properties: Record<string, { enum?: string[]; type?: string }> }).properties;
  assert.ok('clip' in shotProps, 'browser_screenshot 必须暴露 clip 参数');
  assert.ok(actProps.action.enum?.includes('drag'));
  assert.ok(actProps.action.enum?.includes('set_value'));
  assert.ok(actProps.action.enum?.includes('batch'));
  assert.equal(actProps.steps.type, 'array', 'steps 必须保持纯 array 类型以兼容 OpenAI JSON Schema');
  assert.equal(actProps.drag_steps.type, 'number');

  const mockApp = new EventEmitter();
  const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const evalCodes: string[] = [];

  const wc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const dbg = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let attached = false;
  dbg.isAttached = () => attached;
  dbg.attach = () => { attached = true; };
  dbg.sendCommand = async (method: string, params: Record<string, unknown> = {}) => {
    cdpCalls.push({ method, params });
    if (method === 'Page.captureScreenshot') {
      return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') };
    }
    return {};
  };
  wc.id = 88;
  wc.debugger = dbg;
  wc.getType = () => 'webview';
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://app.test/canvas';
  wc.getTitle = () => 'Canvas';
  wc.executeJavaScript = async (code: string) => {
    evalCodes.push(code);
    return { ok: true, tag: 'input', value: 'Paw', length: 3 };
  };

  const handle = bridgeMod.startBrowserBridge(mockApp, {
    bridgeFile: path.join(dataDir, 'test-bridge-cua.json'),
    harDir: path.join(dataDir, 'har-cua'),
  });
  const info = await handle.ready;
  mockApp.emit('web-contents-created', {}, wc);

  try {
    // 1. 区域裁剪截图
    const clipShot = JSON.parse(await executeBrowserControl('browser_screenshot', {
      tab_id: 88,
      clip: { x: 10, y: 20, width: 300, height: 150 },
    }, undefined, info));
    assert.equal(clipShot.width, 300);
    assert.equal(clipShot.height, 150);
    const shotCall = cdpCalls.find((c) => c.method === 'Page.captureScreenshot');
    assert.deepEqual(shotCall?.params.clip, { x: 10, y: 20, width: 300, height: 150, scale: 1 });
    rmSync(clipShot.screenshotPath, { force: true });

    // 2. 坐标级拖拽
    const dragOut = JSON.parse(await executeBrowserControl('browser_act', {
      tab_id: 88,
      action: 'drag',
      from_x: 100,
      from_y: 200,
      to_x: 300,
      to_y: 200,
      drag_steps: 4,
    }, undefined, info));
    assert.equal(dragOut.ok, true);
    assert.equal(dragOut.steps, 4);
    assert.ok(cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed' && c.params.x === 100));
    assert.ok(cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased' && c.params.x === 300));

    // 3. 坐标级点击（无 ref/selector）
    const clickOut = JSON.parse(await executeBrowserControl('browser_act', {
      tab_id: 88,
      action: 'click',
      x: 42,
      y: 84,
    }, undefined, info));
    assert.equal(clickOut.ok, true);
    assert.equal(clickOut.via, 'cdp');

    // 4. set_value 表单赋值
    const setOut = JSON.parse(await executeBrowserControl('browser_act', {
      tab_id: 88,
      action: 'set_value',
      ref: 1,
      text: 'Paw',
    }, undefined, info));
    assert.equal(setOut.ok, true);
    assert.ok(evalCodes.some((c) => c.includes("action === 'set_value'")));

    // 5. batch 顺序执行（混合坐标 + DOM，且拒绝嵌套 batch）
    const batchOut = JSON.parse(await executeBrowserControl('browser_act', {
      tab_id: 88,
      action: 'batch',
      stop_on_error: false,
      steps: [
        { action: 'click', x: 10, y: 20 },
        { action: 'set_value', ref: 1, text: 'Paw' },
        { action: 'batch', steps: [{ action: 'click', x: 1, y: 1 }] },
      ],
    }, undefined, info));
    assert.equal(batchOut.executed, 3);
    assert.equal(batchOut.results[0].ok, true);
    assert.equal(batchOut.results[1].ok, true);
    assert.equal(batchOut.results[2].ok, false);
    assert.match(batchOut.results[2].error, /嵌套 batch/);
    assert.equal(batchOut.ok, false);
  } finally {
    handle.stop();
  }
});

await test('主路径：子代理 open_browser 默认走静默 CDP 窗口、按 owner_id 自动隔离、不抢占用户可见标签页且可回收', async () => {
  const { closeSilentBrowserIfUsed } = await import('../src/tools/browser-control.js');
  const mockApp = new EventEmitter();
  let nextHiddenId = 200;
  const createdWindows: Array<{ id: number; partition?: string; destroyed: boolean; url: string; title: string }> = [];

  const makeMockWc = (id: number, initialUrl: string, initialTitle: string, isWebview: boolean) => {
    const wc: any = new EventEmitter();
    let curUrl = initialUrl;
    let curTitle = initialTitle;
    let destroyed = false;
    const dbg: any = new EventEmitter();
    dbg.isAttached = () => true;
    dbg.attach = () => {};
    dbg.sendCommand = async () => ({});
    wc.id = id;
    wc.debugger = dbg;
    wc.getType = () => (isWebview ? 'webview' : 'window');
    wc.isDestroyed = () => destroyed;
    wc.getURL = () => curUrl;
    wc.getTitle = () => curTitle;
    wc.loadURL = async (u: string) => {
      curUrl = u;
      curTitle = `Title:${u}`;
    };
    wc.executeJavaScript = async () => ({
      url: curUrl,
      title: curTitle,
      readyState: 'complete',
      viewport: { width: 1280, height: 900, scrollX: 0, scrollY: 0, scrollWidth: 1280, scrollHeight: 900 },
      text: `body of ${curUrl}`,
      elements: [],
    });
    wc._markDestroyed = () => {
      if (destroyed) return;
      destroyed = true;
      wc.emit('destroyed');
    };
    return wc;
  };

  const visibleWc = makeMockWc(10, 'https://user.visible/app', 'User Visible Tab', true);
  const bridgeFile = path.join(dataDir, 'test-bridge-silent.json');
  const handle = bridgeMod.startBrowserBridge(mockApp, {
    bridgeFile,
    harDir: path.join(dataDir, 'har-silent'),
    hiddenIdleMs: 5_000,
    createHiddenWindow: ({ partition }: { partition?: string }) => {
      const id = nextHiddenId++;
      const wc = makeMockWc(id, 'about:blank', '', false);
      const rec = { id, partition, destroyed: false, url: 'about:blank', title: '' };
      createdWindows.push(rec);
      const origLoad = wc.loadURL;
      wc.loadURL = async (u: string) => {
        await origLoad(u);
        rec.url = u;
        rec.title = wc.getTitle();
      };
      return {
        webContents: wc,
        isDestroyed: () => rec.destroyed,
        destroy: () => {
          rec.destroyed = true;
          wc._markDestroyed();
        },
      };
    },
  });
  await handle.ready;
  mockApp.emit('web-contents-created', {}, visibleWc);

  const prevBridgeEnv = process.env.PAW_BROWSER_BRIDGE_FILE;
  process.env.PAW_BROWSER_BRIDGE_FILE = bridgeFile;

  const openTool = webPlugin.tools!.find((t) => t.schema.name === 'open_browser')!;
  const snapTool = webPlugin.tools!.find((t) => t.schema.name === 'browser_snapshot')!;

  try {
    const emitted: unknown[] = [];
    // 1. 子代理 A 调用 open_browser：应走静默 CDP，不发右侧面板 open_browser 事件
    const openA = await openTool.execute(
      { url: 'http://127.0.0.1:5319/' },
      'oa1',
      { depth: 1, turnId: 'sub-a', sessionId: 'parent-1', emit: (ev) => emitted.push(ev) } as any,
    );
    assert.equal(emitted.length, 0, '子代理静默打开不得向右侧面板派发 open_browser 事件');
    assert.match(String(openA), /tab_id=200/);
    assert.match(String(openA), /后台静默 CDP 窗口/);

    // 2. 子代理 B 并发打开另一个端口：各自独立隐藏窗口
    const openB = await openTool.execute(
      { url: 'http://127.0.0.1:5384/' },
      'ob1',
      { depth: 1, turnId: 'sub-b', sessionId: 'parent-1', emit: (ev) => emitted.push(ev) } as any,
    );
    assert.match(String(openB), /tab_id=201/);

    // 3. 两个子代理与主代理都不传 tab_id 调 browser_snapshot，应各自精准落到自己的页面
    const snapA = JSON.parse(String(await snapTool.execute({}, 'sa1', { depth: 1, turnId: 'sub-a', sessionId: 'parent-1', emit: () => {} } as any)));
    const snapB = JSON.parse(String(await snapTool.execute({}, 'sb1', { depth: 1, turnId: 'sub-b', sessionId: 'parent-1', emit: () => {} } as any)));
    const snapMain = JSON.parse(String(await snapTool.execute({}, 'sm1', { depth: 0, turnId: 'turn-main', sessionId: 'parent-1', emit: () => {} } as any)));

    assert.equal(snapA.tabId, 200);
    assert.equal(snapA.url, 'http://127.0.0.1:5319/');
    assert.equal(snapA.hidden, true);
    assert.equal(snapB.tabId, 201);
    assert.equal(snapB.url, 'http://127.0.0.1:5384/');
    assert.equal(snapMain.tabId, 10, '主代理默认仍绑定用户可见标签页，不被后台子代理劫持');
    assert.equal(snapMain.url, 'https://user.visible/app');

    // 4. 子代理 A 同窗口二次 open_browser 复用原窗口（不无限新建）
    const openA2 = await openTool.execute(
      { url: 'http://127.0.0.1:5319/settings' },
      'oa2',
      { depth: 1, turnId: 'sub-a', sessionId: 'parent-1', emit: () => {} } as any,
    );
    assert.match(String(openA2), /tab_id=200/, '同 owner 同 partition 应复用原静默窗口');
    assert.equal(createdWindows.length, 2);

    // 5. 回收子代理 A：仅销毁 200，不影响 201 和用户可见标签页 10
    await closeSilentBrowserIfUsed('sub-a');
    assert.equal(createdWindows[0].destroyed, true, 'sub-a 隐藏窗口应已销毁');
    assert.equal(createdWindows[1].destroyed, false, 'sub-b 隐藏窗口不应受影响');
    assert.equal(visibleWc.isDestroyed(), false, '用户可见标签页绝不能被回收');
  } finally {
    if (prevBridgeEnv === undefined) delete process.env.PAW_BROWSER_BRIDGE_FILE;
    else process.env.PAW_BROWSER_BRIDGE_FILE = prevBridgeEnv;
    handle.stop();
  }
});

await test('回归：子代理调用 open_browser 时若桌面端控制桥未就绪，必须报错而不是返回假成功', async () => {
  const prevBridgeEnv = process.env.PAW_BROWSER_BRIDGE_FILE;
  process.env.PAW_BROWSER_BRIDGE_FILE = path.join(dataDir, 'nonexistent-bridge.json');
  const openTool = webPlugin.tools!.find((t) => t.schema.name === 'open_browser')!;
  try {
    await assert.rejects(
      () => openTool.execute(
        { url: 'http://127.0.0.1:5319/' },
        'o-err',
        { depth: 1, turnId: 'sub-err', sessionId: 'p1', emit: () => {} } as any,
      ),
      /内置浏览器控制桥未就绪/,
    );
  } finally {
    if (prevBridgeEnv === undefined) delete process.env.PAW_BROWSER_BRIDGE_FILE;
    else process.env.PAW_BROWSER_BRIDGE_FILE = prevBridgeEnv;
  }
});

await test('回归：静默 CDP 窗口空闲超时自动销毁，不泄漏后台窗口', async () => {
  const mockApp = new EventEmitter();
  let destroyed = false;
  const bridgeFile = path.join(dataDir, 'test-bridge-idle.json');
  const handle = bridgeMod.startBrowserBridge(mockApp, {
    bridgeFile,
    harDir: path.join(dataDir, 'har-idle'),
    hiddenIdleMs: 60,
    createHiddenWindow: () => {
      const wc: any = new EventEmitter();
      const dbg: any = new EventEmitter();
      dbg.isAttached = () => true;
      dbg.attach = () => {};
      dbg.sendCommand = async () => ({});
      wc.id = 301;
      wc.debugger = dbg;
      wc.getType = () => 'window';
      wc.isDestroyed = () => destroyed;
      wc.getURL = () => 'http://127.0.0.1:5999/';
      wc.getTitle = () => 'IdleTest';
      wc.loadURL = async () => {};
      return {
        webContents: wc,
        isDestroyed: () => destroyed,
        destroy: () => {
          destroyed = true;
          wc.emit('destroyed');
        },
      };
    },
  });
  const info = await handle.ready;
  try {
    const { openSilentBrowser } = await import('../src/tools/browser-control.js');
    const opened = await openSilentBrowser({ url: 'http://127.0.0.1:5999/', ownerId: 'sub-idle' }, undefined, info);
    assert.equal(opened.tabId, 301);
    assert.equal(destroyed, false);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(destroyed, true, '超过 hiddenIdleMs 后静默窗口应自动销毁');
  } finally {
    handle.stop();
  }
});

await test('主路径：browser_intercept 支持规则配置、断点开关、列表查询与接口重放（API 测试）', async () => {
  const mockApp = new EventEmitter();
  const dbg = new EventEmitter() as any;
  const cdpCalls: Array<{ method: string; params?: any }> = [];
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.sendCommand = async (method: string, params?: any) => {
    cdpCalls.push({ method, params });
    if (method === 'Network.getResponseBody') {
      return { base64Encoded: false, body: JSON.stringify({ ok: true, id: 1 }) };
    }
    return {};
  };
  let lastExecScript = '';
  const wc: any = new EventEmitter();
  wc.id = 401;
  wc.debugger = dbg;
  wc.getType = () => 'webview';
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://api.example.com/app';
  wc.getTitle = () => 'API Test';
  wc.executeJavaScript = async (script: string) => {
    lastExecScript = script;
    return { ok: true, status: 200, statusText: 'OK', durationMs: 12, size: 15, mimeType: 'application/json', headersText: 'content-type: application/json', body: '{"replayed":true}', truncated: false };
  };
  const bridgeFile = path.join(dataDir, 'intercept-tool-bridge.json');
  const handle = bridgeMod.startBrowserBridge(mockApp, {
    port: 0,
    bridgeFile,
  });
  const info = await handle.ready;
  mockApp.emit('web-contents-created', {}, wc);
  try {
    // 1. 模拟一条已捕获的 XHR 请求
    dbg.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'req-api-1',
      type: 'Fetch',
      request: {
        method: 'POST',
        url: 'https://api.example.com/v1/orders',
        headers: { 'Content-Type': 'application/json', 'X-Trace': 't-1' },
        postData: '{"amount":10}',
      },
    });
    dbg.emit('message', {}, 'Network.responseReceived', {
      requestId: 'req-api-1',
      type: 'Fetch',
      response: {
        status: 200,
        mimeType: 'application/json',
        headers: { 'content-type': 'application/json' },
      },
    });
    dbg.emit('message', {}, 'Network.loadingFinished', {
      requestId: 'req-api-1',
      encodedDataLength: 32,
    });

    // 2. 配置自动 Mock 规则
    const rulesOut = JSON.parse(await executeBrowserControl('browser_intercept', {
      tab_id: 401,
      action: 'set_rules',
      rules: [{
        name: 'mock orders',
        method: 'POST',
        urlPattern: '/v1/orders',
        action: 'mock',
        statusCode: 201,
        bodyMode: 'replace',
        body: { ok: true, mocked: true },
        headers: { 'content-type': 'application/json' },
      }],
    }, undefined, info));
    assert.equal(rulesOut.rules.length, 1);
    assert.equal(rulesOut.rules[0].body, '{"ok":true,"mocked":true}');
    assert.equal(rulesOut.rules[0].statusCode, 201);
    assert.ok(cdpCalls.some((c) => c.method === 'Fetch.enable'));

    // 3. 开启/关闭手动断点
    const cfgOn = JSON.parse(await executeBrowserControl('browser_intercept', {
      tab_id: 401,
      action: 'config',
      enabled: true,
      stage: 'both',
      url_filter: '/v1/*',
    }, undefined, info));
    assert.equal(cfgOn.enabled, true);
    assert.equal(cfgOn.stage, 'both');
    assert.equal(cfgOn.urlFilter, '/v1/*');

    // 4. 列表与详情
    const listOut = JSON.parse(await executeBrowserControl('browser_intercept', {
      tab_id: 401,
      action: 'list_requests',
      url_filter: 'orders',
    }, undefined, info));
    assert.equal(listOut.items.length, 1);
    assert.equal(listOut.items[0].requestId, 'req-api-1');

    const detailOut = JSON.parse(await executeBrowserControl('browser_intercept', {
      tab_id: 401,
      action: 'request_detail',
      request_id: 'req-api-1',
    }, undefined, info));
    assert.equal(detailOut.method, 'POST');
    assert.equal(detailOut.body, '{"amount":10}');
    assert.equal(detailOut.responseBody, '{"ok":true,"id":1}');

    // 5. 页面上下文重放（支持 headers 对象与 JSON body）
    const replayOut = JSON.parse(await executeBrowserControl('browser_intercept', {
      tab_id: 401,
      action: 'replay',
      method: 'POST',
      url: 'https://api.example.com/v1/orders',
      headers: { 'Content-Type': 'application/json', 'X-Test': '1' },
      body: { amount: 99 },
    }, undefined, info));
    assert.equal(replayOut.ok, true);
    assert.equal(replayOut.status, 200);
    assert.match(lastExecScript, /"X-Test":\s*"1"/);
    assert.match(lastExecScript, /amount/);

    // 6. 关闭断点并核验 general.md 已暴露工具
    const stateOff = JSON.parse(await executeBrowserControl('browser_intercept', {
      tab_id: 401,
      action: 'config',
      enabled: false,
    }, undefined, info));
    assert.equal(stateOff.enabled, false);
    const generalMd = readFileSync(path.resolve(__dirname, '../agents/general.md'), 'utf-8');
    assert.match(generalMd, /\bbrowser_intercept\b/);
  } finally {
    handle.stop();
  }
});

rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${pass}/${total} 通过`);

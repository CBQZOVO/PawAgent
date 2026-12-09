// Electron 内置浏览器（<webview>）CDP 控制桥：
// 自动挂载到 BrowserPanel 创建的每个 <webview>，通过本机回环 HTTP + Bearer Token
// 向 Paw Server 暴露 snapshot / act / network / console 能力，直接复用用户已登录态（含 SSO partition）。
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const BRIDGE_FILE = path.join(os.homedir(), '.paw', 'browser-bridge.json');
const MAX_NET_RECORDS = 150;
const MAX_CONSOLE_RECORDS = 150;
const MAX_BODY_CHARS = 16_000;

/** 生成在 <webview> 页面上下文执行的 DOM 快照脚本 */
const SNAPSHOT_SCRIPT = `(() => {
  const MAX_EL = 80;
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  };
  const selector = 'a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="link"], [onclick], .lee-btn, .f-rt-btn, .btn';
  // 先清掉上一次快照留下的 ref，否则页面重渲染后 browser_act(ref=N) 会点到已失效的旧元素
  for (const stale of document.querySelectorAll('[data-paw-ref]')) stale.removeAttribute('data-paw-ref');
  const nodes = Array.from(document.querySelectorAll(selector));
  const elements = [];
  let ref = 1;
  for (const el of nodes) {
    if (elements.length >= MAX_EL) break;
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    if (!text && tag !== 'input' && tag !== 'textarea' && tag !== 'select') continue;
    el.setAttribute('data-paw-ref', String(ref));
    const item = { ref, tag };
    const type = el.getAttribute('type');
    if (type) item.type = type;
    const name = el.getAttribute('name') || el.id;
    if (name) item.name = name;
    if (text) item.text = text;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const val = String(el.value || '').slice(0, 80);
      if (val && type !== 'password') item.value = val;
    }
    if (el.disabled) item.disabled = true;
    elements.push(item);
    ref++;
  }
  const bodyText = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 4000);
  return {
    url: location.href,
    title: document.title || '',
    readyState: document.readyState,
    elements,
    textExcerpt: bodyText,
  };
})()`;

function formatRemoteArgs(args) {
  if (!Array.isArray(args)) return '';
  return args.map((a) => {
    if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
    if (a.description) return a.description;
    return `[${a.type || 'object'}]`;
  }).join(' ');
}

function startBrowserBridge(app, options = {}) {
  const onNotify = typeof options?.notify === 'function' ? options.notify : null;
  const token = crypto.randomBytes(24).toString('hex');
  /** @type {Map<number, { wc: Electron.WebContents, network: any[], netMap: Map<string, any>, console: any[], attached: boolean }>} */
  const views = new Map();
  let lastActiveId = null;

  function attachWebview(wc) {
    const id = wc.id;
    const state = {
      wc,
      network: [],
      netMap: new Map(),
      console: [],
      attached: false,
    };
    views.set(id, state);
    lastActiveId = id;

    const markActive = () => { lastActiveId = id; };
    wc.on('did-navigate', markActive);
    wc.on('did-navigate-in-page', markActive);
    wc.on('focus', markActive);

    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
      }
      state.attached = true;
      void wc.debugger.sendCommand('Network.enable', { maxResourceBufferSize: 2 * 1024 * 1024 }).catch(() => {});
      void wc.debugger.sendCommand('Runtime.enable').catch(() => {});
      void wc.debugger.sendCommand('Log.enable').catch(() => {});

      wc.debugger.on('message', (_event, method, params) => {
        if (method === 'Network.requestWillBeSent') {
          const type = params.type || 'Other';
          if (!['XHR', 'Fetch', 'Document'].includes(type)) return;
          const rec = {
            requestId: params.requestId,
            method: params.request?.method || 'GET',
            url: params.request?.url || '',
            type,
            postData: typeof params.request?.postData === 'string' ? params.request.postData.slice(0, 4000) : undefined,
            ts: Date.now(),
            startMono: params.timestamp || 0,
            status: undefined,
            mimeType: undefined,
            durationMs: undefined,
            failed: false,
            errorText: undefined,
          };
          state.netMap.set(params.requestId, rec);
          state.network.push(rec);
          if (state.network.length > MAX_NET_RECORDS) {
            const old = state.network.shift();
            if (old) state.netMap.delete(old.requestId);
          }
        } else if (method === 'Network.responseReceived') {
          const rec = state.netMap.get(params.requestId);
          if (rec) {
            rec.status = params.response?.status;
            rec.mimeType = params.response?.mimeType;
            if (params.timestamp && rec.startMono) {
              rec.durationMs = Math.max(0, Math.round((params.timestamp - rec.startMono) * 1000));
            }
          }
        } else if (method === 'Network.loadingFailed') {
          const rec = state.netMap.get(params.requestId);
          if (rec) {
            rec.failed = true;
            rec.errorText = params.errorText || 'failed';
          }
        } else if (method === 'Runtime.consoleAPICalled') {
          state.console.push({
            level: params.type || 'log',
            text: formatRemoteArgs(params.args).slice(0, 2000),
            ts: Date.now(),
          });
          if (state.console.length > MAX_CONSOLE_RECORDS) state.console.shift();
        } else if (method === 'Runtime.exceptionThrown') {
          const d = params.exceptionDetails || {};
          const msg = d.exception?.description || d.text || 'Uncaught exception';
          state.console.push({
            level: 'error',
            text: String(msg).slice(0, 2000),
            url: d.url,
            line: d.lineNumber,
            ts: Date.now(),
          });
          if (state.console.length > MAX_CONSOLE_RECORDS) state.console.shift();
        } else if (method === 'Log.entryAdded') {
          const e = params.entry || {};
          state.console.push({
            level: e.level || 'info',
            text: String(e.text || '').slice(0, 2000),
            url: e.url,
            line: e.lineNumber,
            ts: Date.now(),
          });
          if (state.console.length > MAX_CONSOLE_RECORDS) state.console.shift();
        }
      });

      wc.debugger.on('detach', () => { state.attached = false; });
    } catch (e) {
      console.warn('[paw] webview debugger 挂载失败：', e && e.message ? e.message : e);
    }

    wc.on('destroyed', () => {
      views.delete(id);
      if (lastActiveId === id) {
        const rest = Array.from(views.keys());
        lastActiveId = rest.length ? rest[rest.length - 1] : null;
      }
    });
  }

  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() === 'webview') {
      attachWebview(wc);
    }
  });

  function resolveView(tabId) {
    if (tabId !== undefined && tabId !== null) {
      const hit = views.get(Number(tabId));
      if (hit && !hit.wc.isDestroyed()) return hit;
    }
    if (lastActiveId !== null) {
      const hit = views.get(lastActiveId);
      if (hit && !hit.wc.isDestroyed()) return hit;
    }
    for (const v of views.values()) {
      if (!v.wc.isDestroyed()) return v;
    }
    return null;
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      // 必须按 Buffer 收集再整体解码：直接 body += chunk 会在多字节 UTF-8（中文 text/script）跨 chunk 时截断成乱码
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          reject(new Error('Body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        if (!body.trim()) return resolve({});
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, status, data) {
    const payload = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(payload);
  }

  async function captureViewScreenshot(view) {
    const img = await view.wc.capturePage();
    const png = img.toPNG();
    const size = typeof img.getSize === 'function' ? img.getSize() : undefined;
    const dir = path.join(os.tmpdir(), 'paw-browser-shots');
    fs.mkdirSync(dir, { recursive: true });
    const screenshotPath = path.join(dir, `shot-${Date.now()}.png`);
    fs.writeFileSync(screenshotPath, png);
    return {
      screenshotPath,
      ...(size && size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : {}),
      sizeBytes: png.length,
    };
  }

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const urlPath = (req.url || '/').split('?')[0];

    try {
      if (req.method === 'GET' && urlPath === '/tabs') {
        const tabs = [];
        for (const [id, v] of views.entries()) {
          if (v.wc.isDestroyed()) continue;
          tabs.push({
            id,
            url: v.wc.getURL(),
            title: v.wc.getTitle(),
            active: id === lastActiveId,
            networkCount: v.network.length,
            consoleCount: v.console.length,
          });
        }
        return sendJson(res, 200, { tabs });
      }

      const body = await readJson(req);
      // 桌面端原生系统通知通道：服务端触发的通知（并行任务/定时任务/插件）经此由 Electron 主进程发出，
      // 确保通知栏显示 Paw 图标与应用名，而不是 macOS osascript 的「脚本编辑器」。不依赖内置浏览器标签页。
      if (req.method === 'POST' && urlPath === '/notify') {
        if (!onNotify) {
          return sendJson(res, 501, { error: 'Desktop notify handler not configured' });
        }
        onNotify({
          title: typeof body.title === 'string' ? body.title : 'Paw',
          body: typeof body.body === 'string' ? body.body : '',
          sessionId: typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined,
        });
        return sendJson(res, 200, { ok: true });
      }

      const view = resolveView(body.tab_id);
      if (!view) {
        return sendJson(res, 404, { error: '当前没有打开的内置浏览器标签页：请先调用 open_browser 打开页面' });
      }

      if (urlPath === '/snapshot') {
        const snap = await view.wc.executeJavaScript(SNAPSHOT_SCRIPT, true);
        let shot;
        if (body.screenshot === true) {
          shot = await captureViewScreenshot(view);
        }
        return sendJson(res, 200, { tabId: view.wc.id, ...snap, ...(shot || {}) });
      }

      if (urlPath === '/screenshot') {
        const shot = await captureViewScreenshot(view);
        return sendJson(res, 200, {
          tabId: view.wc.id,
          url: view.wc.getURL(),
          title: view.wc.getTitle(),
          ...shot,
        });
      }

      if (urlPath === '/act') {
        const action = String(body.action || '');
        if (action === 'navigate') {
          const targetUrl = String(body.url || '').trim();
          if (!/^https?:\/\//i.test(targetUrl)) {
            return sendJson(res, 400, { error: 'navigate 仅支持 http(s) 地址' });
          }
          await view.wc.loadURL(targetUrl);
          return sendJson(res, 200, { ok: true, url: view.wc.getURL(), title: view.wc.getTitle() });
        }
        if (action === 'wait') {
          const ms = Math.min(10_000, Math.max(100, Number(body.ms) || 1000));
          await new Promise((r) => setTimeout(r, ms));
          return sendJson(res, 200, { ok: true, waitedMs: ms, url: view.wc.getURL() });
        }
        if (action === 'eval') {
          const script = String(body.script || '');
          if (!script.trim()) return sendJson(res, 400, { error: 'eval 缺少 script 参数' });
          const result = await view.wc.executeJavaScript(`(() => { ${script} })()`, true);
          return sendJson(res, 200, { ok: true, result });
        }

        const ref = body.ref !== undefined && body.ref !== null ? Number(body.ref) : null;
        const selector = typeof body.selector === 'string' && body.selector.trim() ? body.selector.trim() : null;
        const text = typeof body.text === 'string' ? body.text : '';
        const key = typeof body.key === 'string' ? body.key : 'Enter';
        const deltaY = Number(body.delta_y) || 400;

        const js = `(() => {
          const ref = ${JSON.stringify(ref)};
          const selector = ${JSON.stringify(selector)};
          const action = ${JSON.stringify(action)};
          const text = ${JSON.stringify(text)};
          const key = ${JSON.stringify(key)};
          const deltaY = ${JSON.stringify(deltaY)};
          if (action === 'scroll') {
            window.scrollBy({ top: deltaY, behavior: 'instant' });
            return { ok: true, scrollY: window.scrollY };
          }
          const el = ref !== null
            ? document.querySelector('[data-paw-ref="' + ref + '"]')
            : (selector ? document.querySelector(selector) : document.activeElement);
          if (!el) throw new Error('找不到目标元素（请先调 browser_snapshot 获取最新 ref 或检查 selector）');
          el.scrollIntoView({ block: 'center', inline: 'center' });
          if (action === 'click') {
            el.focus?.();
            el.click();
            return { ok: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').slice(0, 60) };
          }
          if (action === 'type') {
            el.focus?.();
            const proto = Object.getPrototypeOf(el);
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, text);
            else el.value = text;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, tag: el.tagName.toLowerCase(), length: text.length };
          }
          if (action === 'press') {
            el.focus?.();
            el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
            return { ok: true, key };
          }
          throw new Error('不支持的 action：' + action);
        })()`;
        const outcome = await view.wc.executeJavaScript(js, true);
        return sendJson(res, 200, { ...outcome, url: view.wc.getURL() });
      }

      if (urlPath === '/network') {
        const limit = Math.min(50, Math.max(1, Number(body.limit) || 20));
        const pattern = typeof body.url_pattern === 'string' && body.url_pattern.trim()
          ? new RegExp(body.url_pattern.trim(), 'i')
          : null;
        const reqId = typeof body.request_id === 'string' && body.request_id.trim() ? body.request_id.trim() : '';
        const includeBody = body.include_body === true || Boolean(reqId);

        let list = view.network;
        if (reqId) list = list.filter((r) => r.requestId === reqId);
        else if (pattern) list = list.filter((r) => pattern.test(r.url));
        const slice = list.slice(-limit);

        const items = [];
        for (const r of slice) {
          const item = {
            requestId: r.requestId,
            method: r.method,
            url: r.url,
            type: r.type,
            status: r.status,
            mimeType: r.mimeType,
            durationMs: r.durationMs,
            ...(r.failed ? { failed: true, errorText: r.errorText } : {}),
            ...(r.postData ? { postData: r.postData } : {}),
          };
          if (includeBody && view.attached && !r.failed && items.length < 5) {
            try {
              const resBody = await view.wc.debugger.sendCommand('Network.getResponseBody', { requestId: r.requestId });
              const raw = resBody.base64Encoded
                ? Buffer.from(resBody.body || '', 'base64').toString('utf-8')
                : String(resBody.body || '');
              item.responseBody = raw.length > MAX_BODY_CHARS
                ? raw.slice(0, MAX_BODY_CHARS) + `\n…[已截断，共 ${raw.length} 字符]`
                : raw;
            } catch { /* 响应体可能已被回收 */ }
          }
          items.push(item);
        }
        return sendJson(res, 200, { tabId: view.wc.id, total: list.length, items });
      }

      if (urlPath === '/console') {
        const limit = Math.min(100, Math.max(1, Number(body.limit) || 40));
        const lvl = typeof body.level === 'string' && body.level !== 'all' ? body.level.toLowerCase() : '';
        let list = view.console;
        if (lvl) list = list.filter((c) => String(c.level).toLowerCase() === lvl);
        return sendJson(res, 200, { tabId: view.wc.id, total: list.length, items: list.slice(-limit) });
      }

      return sendJson(res, 404, { error: `Unknown endpoint: ${urlPath}` });
    } catch (e) {
      return sendJson(res, 500, { error: (e && e.message) ? e.message : String(e) });
    }
  });

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return;
    const info = { url: `http://127.0.0.1:${addr.port}`, token, pid: process.pid };
    try {
      fs.mkdirSync(path.dirname(BRIDGE_FILE), { recursive: true });
      fs.writeFileSync(BRIDGE_FILE, JSON.stringify(info, null, 2), { encoding: 'utf-8', mode: 0o600 });
      // mode 只在新建文件时生效；文件已存在（上次异常退出残留）时必须显式 chmod，否则 token 可能对同机其他用户可读
      fs.chmodSync(BRIDGE_FILE, 0o600);
    } catch (e) {
      console.warn('[paw] 写入 browser-bridge.json 失败：', e && e.message ? e.message : e);
    }
  });

  function stop() {
    try { server.close(); } catch { /* ignore */ }
    try {
      if (fs.existsSync(BRIDGE_FILE)) {
        const cur = JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf-8'));
        if (cur && cur.pid === process.pid) fs.unlinkSync(BRIDGE_FILE);
      }
    } catch { /* ignore */ }
  }

  return { stop };
}

module.exports = { startBrowserBridge };

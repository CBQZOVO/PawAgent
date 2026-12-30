// Paw Electron 主进程：
// 1. spawn tsx 拉起现有 server 子进程（浏览器版同款，不改 server 架构）
// 2. BrowserWindow 加载 http://127.0.0.1:8787（server 托管 web/dist）
// 3. preload 暴露原生能力（选文件夹等），后续本地工具都走这条 IPC 通道
// 4. 窗口全关 / app 退出时杀掉 server 子进程，不留孤儿
const { app, BrowserWindow, ipcMain, dialog, screen, shell, Notification, Menu, session } = require('electron');
const { startBrowserBridge } = require('./browser-bridge.cjs');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

// 开发模式：先清掉宿主可能注入的 ELECTRON_RUN_AS_NODE（跟 run.cjs 一致）
delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.NODE_OPTIONS;

// 打包后 app 布局为 Contents/Resources/app/{desktop,server,web}，
// __dirname = Resources/app/desktop/src → ROOT = Resources/app；
// 开发时 __dirname = <项目>/desktop/src → ROOT = <项目>。两种布局相对关系一致。
const ROOT = path.resolve(__dirname, '../..');
const APP_ICON = path.join(__dirname, '../assets/Paw.png'); // Dock/窗口用 PNG；打包用 assets/Paw.icns
const SERVER_PORT = Number(process.env.PAW_PORT || 8787);
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;
const APP_VERSION = (() => { try { return require('../package.json').version; } catch { return 'unknown'; } })();
let serverProc = null;
let serverStopping = null;
let win = null;
let creatingWindow = null;

app.setName('Paw');

// 单实例锁：冷启动时连点 Dock / 多次双击只保留一个实例，后续实例把已有窗口唤起聚焦
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  if (!win || win.isDestroyed()) {
    if (app.isReady() && !creatingWindow) {
      void createWindow().catch((e) => dialog.showErrorBox('Paw 启动失败', e.message || String(e)));
    }
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

/** 只认 Paw 自己的 health 响应；端口被别的进程占用时不能误判为“已有 server” */
function probeHealth(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (done) return; done = true; resolve(ok); };
    const req = http.get(`${SERVER_URL}/api/health`, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 4096) body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return finish(false);
        try {
          const d = JSON.parse(body);
          // 复用已有 server 时必须版本一致，否则旧前端/新接口会静默错配
          finish(d.ok === true && (!d.version || d.version === APP_VERSION));
        } catch { finish(false); }
      });
    });
    req.on('error', () => finish(false));
    req.setTimeout(timeoutMs, () => { req.destroy(); finish(false); });
  });
}

async function startServer(shouldAbort) {
  // 关窗后马上从 Dock 复活时，必须等旧 server 真正退出，否则会复用正在退出的进程
  if (serverStopping) await serverStopping;
  if (shouldAbort?.()) return false;
  // 已在跑（比如用户手动起了浏览器版 server）就复用，不重复拉起
  if (await probeHealth(1500)) {
    console.log('[desktop] 检测到已有 server，复用');
    return true;
  }
  // 用编译后的纯 JS（server/dist/index.js），不依赖 tsx/esbuild 运行时转译。
  // 打包时 server/dist 和 shared/dist 会一起打进去；开发时若没编译，回落到 tsx 跑源码。
  const builtIndex = path.join(ROOT, 'server/dist/index.js');
  const devTsxCli = path.join(ROOT, 'server/node_modules/tsx/dist/cli.mjs');
  const useBuilt = fs.existsSync(builtIndex);
  // 用随包携带的 node 二进制，不用 process.execPath（那是 Electron 本体，跑 .mjs 会被当 app 启动）；
  // 开发时没这个内置 node，回落到 PATH 里的 node。Windows 的二进制叫 node.exe。
  const bundledNode = path.join(ROOT, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  const nodeExe = fs.existsSync(bundledNode) ? bundledNode : 'node';
  const serverArgs = useBuilt ? [builtIndex] : [devTsxCli, 'src/index.ts'];
  // server 会自行读取 ~/.paw/gateway-config.json（优先于环境变量 GATEWAY_URL/GATEWAY_KEY）
  serverProc = spawn(nodeExe, serverArgs, {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT: String(SERVER_PORT) },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // 从 Finder 双击启动时 process.stdout 管道不存在，直接 write 会 EPIPE 崩主进程。
  // 用 console + try/catch 兜底，同时落日志文件方便排查。
  const LOG = path.join(ROOT, 'server.log');
  const log = (tag, d) => {
    const line = `[${tag}] ${d}`;
    try { process.stdout.write(line); } catch { /* 双击启动无 stdout，忽略 */ }
    try { fs.appendFileSync(LOG, line); } catch { /* 只读包等情况忽略 */ }
  };
  serverProc.stdout.on('data', (d) => log('server', d));
  serverProc.stderr.on('data', (d) => log('server-err', d));
  serverProc.on('exit', (code) => {
    console.log(`[desktop] server 退出 code=${code}`);
    serverProc = null;
  });
  // 等 server 就绪（最多 20s）；前 3s 用 150ms 高频探测，减少冷启动白等时间
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (shouldAbort?.()) return false;
    if (await probeHealth(1500)) return true;
    const waitMs = Date.now() - t0 < 3000 ? 150 : 500;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  if (shouldAbort?.()) return false;
  throw new Error(`server 启动超时或版本不匹配（期望 ${APP_VERSION}，端口 ${SERVER_PORT} 上可能是旧版本）`);
}

function killServer() {
  if (serverStopping) return serverStopping;
  const proc = serverProc;
  if (!proc || proc.killed) { serverProc = null; return Promise.resolve(); }
  serverStopping = new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(forceTimer);
      serverStopping = null;
      serverProc = null;
      resolve();
    };
    proc.once('exit', finish);
    const forceTimer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} finish(); }, 5000);
    forceTimer.unref?.();
    try { proc.kill('SIGTERM'); } catch { finish(); }
  });
  return serverStopping;
}

// 默认窗口大小：2560x1440。
// 显示器装不下就铺满光标所在屏幕的可用工作区（等效全屏）；
// 显示器够大就用 2560x1440。
function resolveWindowBounds() {
  const DEFAULT_WIDTH = 2560;
  const DEFAULT_HEIGHT = 1440;

  // 优先用光标所在显示器的工作区尺寸判断；无显示器（罕见）时退化为默认尺寸
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wa = display ? display.workArea : null;
  if (wa && (wa.width < DEFAULT_WIDTH || wa.height < DEFAULT_HEIGHT)) {
    return { width: wa.width, height: wa.height }; // 铺满可用工作区
  }
  return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
}

/** 菜单被移除后，Electron 默认 accelerator 也会失效；在主窗口上补回缩放与 DevTools。 */
function setupWindowShortcuts(target) {
  target.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = input.meta || input.control;
    const key = input.key;
    const zoom = () => target.webContents.getZoomLevel();

    if (mod && (key === '+' || key === '=')) {
      event.preventDefault();
      target.webContents.setZoomLevel(Math.min(6, zoom() + 1));
      return;
    }
    if (mod && (key === '-' || key === '_')) {
      event.preventDefault();
      target.webContents.setZoomLevel(Math.max(-6, zoom() - 1));
      return;
    }
    if (mod && key === '0') {
      event.preventDefault();
      target.webContents.setZoomLevel(0);
      return;
    }
    if (mod && (key === 'q' || key === 'Q')) {
      event.preventDefault();
      app.quit();
      return;
    }
    if (key === 'F12') {
      event.preventDefault();
      target.webContents.toggleDevTools();
    }
  });
}

/** 极简冷启动 Loading 页：在后台 server 启动期间立即给出可见反馈，避免点完 Dock 没反应 */
function startupLoadingHtml() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>'
    + 'html,body{height:100%;margin:0;background:#fff;color:#171717;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;-webkit-app-region:drag;user-select:none}'
    + '.wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px}'
    + '.title{font-size:20px;font-weight:650;letter-spacing:-0.02em;color:#171717}'
    + '.row{display:flex;align-items:center;gap:8px;font-size:13px;color:#71717a}'
    + '.spin{width:14px;height:14px;border-radius:50%;border:2px solid #e4e4e7;border-top-color:#18181b;animation:s .75s linear infinite}'
    + '@keyframes s{to{transform:rotate(360deg)}}'
    + '</style></head><body><div class="wrap">'
    + '<div class="title">Paw</div>'
    + '<div class="row"><span class="spin"></span><span>正在启动本地服务…</span></div>'
    + '</div></body></html>';
}

async function createWindow() {
  if (creatingWindow) return creatingWindow;
  creatingWindow = (async () => {
    await app.whenReady();
    win = new BrowserWindow({
      ...resolveWindowBounds(),
      minWidth: 900,
      minHeight: 600,
      title: 'Paw',
      icon: APP_ICON,
      show: true,
      // 让原生材质透过网页的透明侧栏，主内容由 .main 自己铺白底。
      ...(process.platform === 'darwin' ? {
        backgroundColor: '#00000000',
        vibrancy: 'sidebar',
        visualEffectState: 'active',
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { x: 14, y: 24 },
      } : { backgroundColor: '#f3f6fb' }),
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        // 内置浏览器用 <webview> 加载网页：iframe 会被目标站点的 X-Frame-Options/CSP 拦住
        webviewTag: true,
      },
    });
    const currentWin = win;
    currentWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(startupLoadingHtml()));
    setupWindowShortcuts(currentWin);

  // 拖文件到窗口空白处时，Electron 默认把页面导航到 file:// ——
  // 用户看到的就是「拖进来一个文件，界面突然变成文件内容/白屏」。
  // 只允许留在自己的 server 页面，其它导航一律拦掉（2026-11-22 用户报的）。
  win.webContents.on('will-navigate', (e, url) => {
    // 字符串前缀会被 http://127.0.0.1:8787@evil.com 之类绕过，必须比较 origin
    let sameOrigin = false;
    try { sameOrigin = new URL(url).origin === new URL(SERVER_URL).origin; } catch { /* 无效 URL */ }
    if (!sameOrigin) {
      e.preventDefault();
      console.warn('[paw] 已阻止导航到', url);
    }
  });
  // target=_blank / window.open：不在系统浏览器里开，转给渲染进程的内置浏览器面板
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) win.webContents.send('paw:open-url', url);
    return { action: 'deny' };
  });

  // 渲染进程崩溃兜底。
  // Electron 默认什么都不做：renderer 一挂，窗口就永远白着，只能手动退出重开
  // （2026-11-22 用户「用着用着白屏了」，日志是 EXC_BREAKPOINT + cppgc::internal::Fatal，
  //  即 Blink 堆分配失败，跟具体业务代码无关）。
  // 这里自动 reload；但同一分钟内崩 3 次以上就不再重试，避免页面本身有问题时无限刷新。
  let crashTimes = [];
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error(`[paw] 渲染进程退出：${details.reason}（exitCode=${details.exitCode}）`);
    if (!win || win.isDestroyed()) return;
    const now = Date.now();
    crashTimes = crashTimes.filter((t) => now - t < 60_000);
    crashTimes.push(now);
    if (crashTimes.length > 3) {
      console.error('[paw] 一分钟内反复崩溃，停止自动重载（请看控制台错误）');
      // 别再留白屏，给一句人话 + 出路
      win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
        '<body style="font:14px -apple-system,BlinkMacSystemFont,sans-serif;padding:48px;color:#2D2F33;background:#fff">'
        + '<h2 style="margin:0 0 12px">界面崩溃了</h2>'
        + '<p style="margin:0 0 8px;line-height:1.7">已经自动重新加载 3 次仍然崩溃，先停在这里。</p>'
        + '<p style="margin:0;color:#747B8B;line-height:1.7">请退出 Paw 后重新打开；如果反复出现，把控制台日志发给开发者。</p>'
        + '</body>'));
      return;
    }
    console.log('[paw] 自动重载界面…');
    win.reload();
  });

    win.on('closed', () => { win = null; });
    try {
      const ready = await startServer(() => !currentWin || currentWin.isDestroyed());
      if (!ready || !currentWin || currentWin.isDestroyed()) return;
      currentWin.loadURL(SERVER_URL);
    } catch (e) {
      if (currentWin && !currentWin.isDestroyed()) currentWin.destroy();
      throw e;
    }
  })().finally(() => {
    creatingWindow = null;
  });
  return creatingWindow;
}

// ===== 原生能力 IPC（后续本地工具都加在这里）=====
// 选文件夹：返回选中绝对路径，取消返回 null
let quitConfirmed = false;
let quitConfirming = false;

async function confirmDialog({ title, message, detail, confirmLabel }) {
  const opts = {
    type: 'question',
    buttons: ['取消', confirmLabel],
    defaultId: 0,
    cancelId: 0,
    title,
    message,
    ...(detail ? { detail } : {}),
  };
  const parentWin = win && !win.isDestroyed() ? win : undefined;
  const r = parentWin
    ? await dialog.showMessageBox(parentWin, opts)
    : await dialog.showMessageBox(opts);
  return r.response === 1;
}

// 渲染进程在无浏览器且无右侧面板时按 Cmd/Ctrl+W 触发：先弹窗确认再关窗，避免误关
ipcMain.handle('paw:closeWindow', async () => {
  if (!win || win.isDestroyed()) return;
  const ok = await confirmDialog({
    title: '关闭 Paw',
    message: '确定要关闭 Paw 窗口吗？',
    confirmLabel: '关闭窗口',
  });
  if (ok && win && !win.isDestroyed()) win.close();
});

ipcMain.handle('paw:pickFolder', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 Paw 工作区目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});
let pdfPrintSessionReady = false;
function getPdfPrintPartition() {
  const partition = 'paw-pdf-print';
  if (!pdfPrintSessionReady) {
    pdfPrintSessionReady = true;
    const ses = session.fromPartition(partition);
    // 临时 HTML 通过 file:// 加载，其 <base href="http://127.0.0.1:PORT/"> 请求本机 KaTeX 字体会触发 CORS；
    // 仅为该打印专用 session 对本机环回地址放行 CORS，保持 webSecurity 与 sandbox 完整开启。
    ses.webRequest.onHeadersReceived(
      { urls: ['http://127.0.0.1:*/*', 'http://localhost:*/*'] },
      (details, callback) => {
        const headers = { ...(details.responseHeaders || {}) };
        headers['Access-Control-Allow-Origin'] = ['*'];
        callback({ responseHeaders: headers });
      },
    );
  }
  return partition;
}

// Markdown 导出 PDF：渲染进程把渲染好的正文和样式打包成独立 HTML，这里选路径并用后台隐藏窗口打印为 PDF。
function sanitizePdfBaseName(raw) {
  const cleaned = typeof raw === 'string'
    ? path.basename(raw.trim()).replace(/\.(md|markdown|mdx|pdf)$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').trim()
    : '';
  return cleaned.slice(0, 120) || 'document';
}

function createPdfPrintWindow() {
  return new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: {
      offscreen: true,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: getPdfPrintPartition(),
    },
  });
}

async function renderHtmlToPdfBuffer(printWin, html, opts = {}) {
  const tmpHtml = path.join(os.tmpdir(), `paw-pdf-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`);
  await fs.promises.writeFile(tmpHtml, html, 'utf-8');
  try {
    await printWin.loadFile(tmpHtml);
    await Promise.race([
      printWin.webContents.executeJavaScript(`
        Promise.all([
          document.fonts ? document.fonts.ready : Promise.resolve(),
          ...Array.from(document.images).map((img) =>
            img.complete ? Promise.resolve() : new Promise((res) => { img.onload = img.onerror = res; })
          ),
        ])
      `).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const displayHeaderFooter = opts.displayHeaderFooter === true;
    return await printWin.webContents.printToPDF({
      printBackground: opts.printBackground === true,
      pageSize: 'A4',
      margins: displayHeaderFooter
        // 左右对称预留 0.75in（约 19mm）装订/打孔安全区，兼容单面与双面打印
        ? { top: 0.45, bottom: 0.52, left: 0.75, right: 0.75 }
        : { top: 0.45, bottom: 0.45, left: 0.75, right: 0.75 },
      displayHeaderFooter,
      ...(displayHeaderFooter ? {
        headerTemplate: '<span></span>',
        footerTemplate: '<div style="font-size:9px;color:#9ca3af;width:100%;text-align:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
      } : {}),
    });
  } finally {
    await fs.promises.unlink(tmpHtml).catch(() => {});
  }
}

// 走 Electron 自带 printToPDF，不加第三方依赖；写临时文件加载，避免大文档触发 data: URL 长度限制。
ipcMain.handle('paw:exportPdf', async (_e, payload) => {
  if (!win || win.isDestroyed()) throw new Error('窗口不可用，无法导出 PDF');
  const baseName = sanitizePdfBaseName(payload?.name);
  const html = typeof payload?.html === 'string' ? payload.html : '';
  if (!html) throw new Error('导出内容为空，无法生成 PDF');
  const r = await dialog.showSaveDialog(win, {
    title: typeof payload?.title === 'string' && payload.title.trim() ? payload.title.trim() : '导出为 PDF',
    defaultPath: path.join(os.homedir(), 'Downloads', `${baseName}.pdf`),
    filters: [{ name: 'PDF 文件', extensions: ['pdf'] }],
  });
  if (r.canceled || !r.filePath) return null;
  const printWin = createPdfPrintWindow();
  try {
    const pdf = await renderHtmlToPdfBuffer(printWin, html, {
      printBackground: payload?.printBackground === true,
      displayHeaderFooter: payload?.displayHeaderFooter === true,
    });
    await fs.promises.writeFile(r.filePath, pdf);
  } finally {
    if (!printWin.isDestroyed()) printWin.destroy();
  }
  return r.filePath;
});

// 批量分别导出多个 PDF 到选定文件夹：复用同一个隐藏渲染窗口顺序输出，避免反复创建销毁窗口。
ipcMain.handle('paw:exportPdfBatch', async (_e, payload) => {
  if (!win || win.isDestroyed()) throw new Error('窗口不可用，无法导出 PDF');
  const items = Array.isArray(payload?.items)
    ? payload.items.filter((x) => x && typeof x.html === 'string' && x.html.length > 0)
    : [];
  if (!items.length) throw new Error('没有可导出的 PDF 内容');
  const r = await dialog.showOpenDialog(win, {
    title: typeof payload?.title === 'string' && payload.title.trim() ? payload.title.trim() : '选择 PDF 导出目录',
    defaultPath: path.join(os.homedir(), 'Downloads'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const dir = r.filePaths[0];
  const printWin = createPdfPrintWindow();
  const files = [];
  const used = new Set();
  try {
    for (const item of items) {
      const base = sanitizePdfBaseName(item.name);
      let candidate = `${base}.pdf`;
      let seq = 2;
      while (used.has(candidate.toLowerCase()) || fs.existsSync(path.join(dir, candidate))) {
        candidate = `${base} (${seq++}).pdf`;
      }
      used.add(candidate.toLowerCase());
      const outPath = path.join(dir, candidate);
      const pdf = await renderHtmlToPdfBuffer(printWin, item.html, {
        printBackground: payload?.printBackground === true,
        displayHeaderFooter: payload?.displayHeaderFooter === true,
      });
      await fs.promises.writeFile(outPath, pdf);
      files.push(outPath);
    }
  } finally {
    if (!printWin.isDestroyed()) printWin.destroy();
  }
  return { dir, files };
});
// 在 Finder / 文件管理器里显示指定路径（Tab 右键菜单用）
ipcMain.handle('paw:reveal', async (_e, target) => {
  if (typeof target === 'string' && target) shell.showItemInFolder(target);
});
// 内置浏览器里打不开的站点：显式交给系统浏览器（只放行 http/https）
ipcMain.handle('paw:openExternal', async (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});
// 内置浏览器 HAR 录制：复用 browser-bridge 已挂载的 CDP Network 通道
ipcMain.handle('paw:harStart', async (_e, tabId) => browserBridge?.startHar(tabId) ?? { error: '浏览器控制桥未就绪' });
ipcMain.handle('paw:harStatus', async (_e, tabId) => browserBridge?.getHarStatus(tabId) ?? { recording: false, count: 0, tabId: null });
ipcMain.handle('paw:harStop', async (_e, tabId) => browserBridge?.stopHar(tabId) ?? { error: '浏览器控制桥未就绪' });
ipcMain.handle('paw:harCancel', async (_e, tabId) => browserBridge?.cancelHar(tabId) ?? { ok: true });
// 内置浏览器抓包改包：断点拦截 / 规则 Mock / 重放改包
ipcMain.handle('paw:interceptState', async (_e, tabId) => browserBridge?.getInterceptState(tabId) ?? { tabId: null, enabled: false, stage: 'request', urlFilter: '', rules: [], hitCounts: {}, paused: [] });
ipcMain.handle('paw:interceptConfig', async (_e, tabId, cfg) => browserBridge?.setInterceptConfig(tabId, cfg) ?? { error: '浏览器控制桥未就绪' });
ipcMain.handle('paw:interceptRules', async (_e, tabId, rules) => browserBridge?.setInterceptRules(tabId, rules) ?? { error: '浏览器控制桥未就绪' });
ipcMain.handle('paw:interceptResolve', async (_e, tabId, payload) => browserBridge?.resolvePausedRequest(tabId, payload) ?? { error: '浏览器控制桥未就绪' });
ipcMain.handle('paw:interceptReleaseAll', async (_e, tabId) => browserBridge?.releaseAllPaused(tabId) ?? { tabId: null, enabled: false, stage: 'request', urlFilter: '', rules: [], hitCounts: {}, paused: [] });
ipcMain.handle('paw:netList', async (_e, tabId, opts) => browserBridge?.listRecentRequests(tabId, opts) ?? { tabId: null, items: [] });
ipcMain.handle('paw:netDetail', async (_e, tabId, reqId) => browserBridge?.getRequestDetail(tabId, reqId) ?? { error: '浏览器控制桥未就绪' });
ipcMain.handle('paw:netReplay', async (_e, tabId, payload) => browserBridge?.replayRequest(tabId, payload) ?? { error: '浏览器控制桥未就绪' });
ipcMain.handle('paw:consoleList', async (_e, tabId, opts) => browserBridge?.listConsole(tabId, opts) ?? { tabId: null, total: 0, counts: {}, items: [] });
ipcMain.handle('paw:browserZoom', async (_e, tabId, opts) => browserBridge?.setZoom(tabId, opts) ?? { tabId: null, factor: 1 });
ipcMain.handle('paw:browserZoomGet', async (_e, tabId) => browserBridge?.getZoom(tabId) ?? { tabId: null, factor: 1 });
// 系统通知：由 App 自己发，通知栏才是 Paw 的图标和应用名（osascript 发的身份不可控）。
// 点一下把窗口叫回前台——这是 osascript 做不到的。
// 同时供渲染进程 IPC（paw:notify）和服务端回环桥（POST /notify）复用。
function showSystemNotification(payload) {
  if (!Notification.isSupported()) return;
  const title = typeof payload?.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Paw';
  const body = typeof payload?.body === 'string' ? payload.body : '';
  const sessionId = typeof payload?.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : '';
  const n = new Notification({ title, body, icon: APP_ICON });
  n.on('click', () => {
    app.focus({ steal: true });
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (sessionId) win.webContents.send('paw:open-session', sessionId);
  });
  n.show();
}

ipcMain.handle('paw:notify', (_e, payload) => {
  showSystemNotification(payload);
});

// 用后台隐藏窗口打开本地腾讯文档 editor_sdk 预览页并分页截图，让没装 LibreOffice 的机器也能视觉核验。
async function renderOfficePreviewInHiddenWindow({ url, outdir, maxPages = 6, waitMs = 12_000, width = 1280, height = 960 }) {
  fs.mkdirSync(outdir, { recursive: true });
  const renderWin = new BrowserWindow({
    show: false,
    width,
    height,
    backgroundColor: '#ffffff',
    webPreferences: {
      offscreen: true,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  try {
    await renderWin.loadURL(url);
    const deadline = Date.now() + waitMs;
    // 轮询等待 editor_sdk 画布或文档正文渲染完成，避免截到加载中白屏
    while (Date.now() < deadline) {
      const ready = await renderWin.webContents.executeJavaScript(`(() => {
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const hasCanvas = canvases.some((c) => c.width >= 200 && c.height >= 200);
        const textLen = (document.body && document.body.innerText ? document.body.innerText.trim().length : 0);
        const loading = !!document.querySelector('[class*="loading"], [class*="spinner"]');
        return (hasCanvas || textLen > 20) && !loading;
      })()`).catch(() => false);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    await new Promise((r) => setTimeout(r, 600));

    const images = [];
    let prevHash = '';
    const isSlide = /\/static\/slide\//.test(url);
    for (let i = 1; i <= maxPages; i++) {
      const img = await renderWin.webContents.capturePage();
      const png = img.toPNG();
      const hash = require('node:crypto').createHash('md5').update(png).digest('hex');
      if (i > 1 && hash === prevHash) break;
      prevHash = hash;
      const outPath = path.join(outdir, `page-${String(i).padStart(2, '0')}.png`);
      await fs.promises.writeFile(outPath, png);
      images.push(outPath);
      if (i >= maxPages) break;

      // 翻到下一页：PPT 发 PageDown，Word/表格滚动主视口容器
      if (isSlide) {
        renderWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'PageDown' });
        renderWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'PageDown' });
        await new Promise((r) => setTimeout(r, 450));
      } else {
        const moved = await renderWin.webContents.executeJavaScript(`(() => {
          const all = [document.scrollingElement, ...Array.from(document.querySelectorAll('div, main, section'))].filter(Boolean);
          let best = null;
          let bestDelta = 0;
          for (const el of all) {
            const delta = (el.scrollHeight || 0) - (el.clientHeight || 0);
            if (delta > bestDelta && el.clientHeight >= 200) {
              bestDelta = delta;
              best = el;
            }
          }
          if (!best) return false;
          const before = best.scrollTop;
          best.scrollTop = Math.min(best.scrollHeight - best.clientHeight, before + Math.round(best.clientHeight * 0.92));
          return best.scrollTop > before + 4;
        })()`).catch(() => false);
        if (!moved) break;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    return { ok: true, engine: 'editor_sdk', totalCaptured: images.length, images };
  } finally {
    if (!renderWin.isDestroyed()) renderWin.destroy();
  }
}

let browserBridge = null;
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  if (process.platform === 'win32') app.setAppUserModelId('com.paw.desktop');
  if (process.platform === 'darwin') app.dock.setIcon(APP_ICON);
  browserBridge = startBrowserBridge(app, {
    notify: showSystemNotification,
    onRenderOffice: renderOfficePreviewInHiddenWindow,
    // 供子代理与 background=true 静默 CDP 验证创建不可见窗口：不抢焦点、不弹右侧面板、支持复用 SSO partition
    createHiddenWindow: ({ width, height, partition }) => new BrowserWindow({
      show: false,
      width: width || 1280,
      height: height || 900,
      backgroundColor: '#ffffff',
      skipTaskbar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        ...(partition ? { partition } : {}),
      },
    }),
    onInterceptUpdate: (state) => {
      if (win && !win.isDestroyed()) win.webContents.send('paw:intercept-update', state);
    },
    // 内置浏览器里 target=_blank / window.open：渲染进程据此在同 partition 下开新标签页
    onOpenUrl: (payload) => {
      if (win && !win.isDestroyed()) win.webContents.send('paw:browser-open-url', payload);
    },
    // 内置浏览器（含所有 persist:conn-* 分区与隐藏下载代理窗口）触发文件下载时，
    // 统一挂到主窗口弹出原生保存对话框，避免隐藏代理窗口或 webview 分区导致弹窗不显示。
    onWillDownload: (_event, item) => {
      if (!item || (typeof item.getSavePath === 'function' && item.getSavePath())) return;
      const rawName = (typeof item.getFilename === 'function' && item.getFilename()) || 'download';
      const safeName = path.basename(rawName) || 'download';
      let downloadsDir = path.join(os.homedir(), 'Downloads');
      try { downloadsDir = app.getPath('downloads') || downloadsDir; } catch { /* ignore */ }
      const defaultPath = path.join(downloadsDir, safeName);
      const parentWin = win && !win.isDestroyed() ? win : undefined;
      const savePath = parentWin
        ? dialog.showSaveDialogSync(parentWin, { title: '保存文件', defaultPath })
        : dialog.showSaveDialogSync({ title: '保存文件', defaultPath });
      if (!savePath) {
        item.cancel();
        return;
      }
      item.setSavePath(savePath);
    },
    // 内置浏览器 <webview> 独立缩放变更时同步给工具栏显示当前百分比
    onZoomChange: (payload) => {
      if (win && !win.isDestroyed()) win.webContents.send('paw:browser-zoom', payload);
    },
  });
  try { await createWindow(); }
  catch (e) {
    dialog.showErrorBox('Paw 启动失败', (e && e.message) ? e.message : String(e));
    app.quit();
  }
});
app.on('window-all-closed', () => {
  killServer();
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  // macOS 冷启动连点 Dock 时 activate 可能早于 ready 触发，必须等 ready 完成（whenReady 会自行拉起窗口）
  if (!app.isReady()) return;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  // 即使后台存在静默 CDP 隐藏窗口，主窗口关闭后点 Dock 图标仍应重新拉起主窗口
  if (!creatingWindow) {
    void createWindow().catch((e) => dialog.showErrorBox('Paw 启动失败', e.message || String(e)));
  }
});
const cleanupAll = () => {
  browserBridge?.stop();
  killServer();
};
app.on('before-quit', (e) => {
  if (!quitConfirmed && win && !win.isDestroyed()) {
    e.preventDefault();
    if (quitConfirming) return;
    quitConfirming = true;
    void confirmDialog({
      title: '退出 Paw',
      message: '确定要退出 Paw 吗？',
      detail: '运行中的任务将会中断。',
      confirmLabel: '退出',
    }).then((ok) => {
      quitConfirming = false;
      if (ok) {
        quitConfirmed = true;
        app.quit();
      }
    });
    return;
  }
  cleanupAll();
});
process.on('exit', cleanupAll);

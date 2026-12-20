// preload：把原生能力安全地暴露给渲染进程（window.pawDesktop）。
// contextIsolation 开启，渲染进程拿不到 Node API，只能用这里白名单的方法。
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('pawDesktop', {
  isDesktop: true,
  platform: process.platform, // 'darwin' → 前端给红绿灯留位 + 拖拽区
  /** 非 IDE 页面按 Cmd/Ctrl+W 时关闭窗口（IDE 页面由 IdePanel 拦截关标签） */
  closeWindow: () => ipcRenderer.invoke('paw:closeWindow'),
  /** 弹 macOS 原生文件夹选择器，返回选中绝对路径（取消返回 null） */
  pickFolder: () => ipcRenderer.invoke('paw:pickFolder'),
  /** 在 Finder（macOS）/ 文件管理器里显示指定文件或目录 */
  reveal: (target) => ipcRenderer.invoke('paw:reveal', target),
  /** 内置浏览器打不开时显式用系统浏览器打开（http/https） */
  openExternal: (url) => ipcRenderer.invoke('paw:openExternal', url),
  /** 内置浏览器 HAR 录制：开始 / 查询计数 / 停止并导出 / 取消 */
  harStart: (tabId) => ipcRenderer.invoke('paw:harStart', tabId),
  harStatus: (tabId) => ipcRenderer.invoke('paw:harStatus', tabId),
  harStop: (tabId) => ipcRenderer.invoke('paw:harStop', tabId),
  harCancel: (tabId) => ipcRenderer.invoke('paw:harCancel', tabId),
  /** 内置浏览器抓包改包：断点 / 规则 Mock / 重放 */
  interceptState: (tabId) => ipcRenderer.invoke('paw:interceptState', tabId),
  interceptConfig: (tabId, cfg) => ipcRenderer.invoke('paw:interceptConfig', tabId, cfg),
  interceptRules: (tabId, rules) => ipcRenderer.invoke('paw:interceptRules', tabId, rules),
  interceptResolve: (tabId, payload) => ipcRenderer.invoke('paw:interceptResolve', tabId, payload),
  interceptReleaseAll: (tabId) => ipcRenderer.invoke('paw:interceptReleaseAll', tabId),
  netList: (tabId, opts) => ipcRenderer.invoke('paw:netList', tabId, opts),
  netDetail: (tabId, reqId) => ipcRenderer.invoke('paw:netDetail', tabId, reqId),
  netReplay: (tabId, payload) => ipcRenderer.invoke('paw:netReplay', tabId, payload),
  /** 内置浏览器控制台日志：读取 / 按级别与关键字过滤 / 清空 */
  consoleList: (tabId, opts) => ipcRenderer.invoke('paw:consoleList', tabId, opts),
  /** 内置浏览器 <webview> 独立缩放（放大 / 缩小 / 重置） */
  browserZoom: (tabId, opts) => ipcRenderer.invoke('paw:browserZoom', tabId, opts),
  browserZoomGet: (tabId) => ipcRenderer.invoke('paw:browserZoomGet', tabId),
  onBrowserZoom: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('paw:browser-zoom', listener);
    return () => ipcRenderer.removeListener('paw:browser-zoom', listener);
  },
  onInterceptUpdate: (cb) => {
    const listener = (_e, state) => cb(state);
    ipcRenderer.on('paw:intercept-update', listener);
    return () => ipcRenderer.removeListener('paw:intercept-update', listener);
  },
  /** 把当前临时纸面导出为 PDF，返回保存路径（取消返回 null） */
  exportPdf: (payload) => ipcRenderer.invoke('paw:exportPdf', payload),
  /** 批量分别导出多个 PDF 到选定目录，返回 { dir, files }（取消返回 null） */
  exportPdfBatch: (payload) => ipcRenderer.invoke('paw:exportPdfBatch', payload),
  /** 系统通知：桌面版由 App 自己发，带 Paw 图标，点一下回到窗口 */
  notify: (payload) => ipcRenderer.invoke('paw:notify', payload),
  /** Electron 拦下的 target=_blank 链接：交给渲染进程打开内置浏览器标签 */
  onOpenUrl: (cb) => {
    const listener = (_e, url) => cb(url);
    ipcRenderer.on('paw:open-url', listener);
    return () => ipcRenderer.removeListener('paw:open-url', listener);
  },
  /** 内置浏览器页面里的 target=_blank / window.open：带来源 tabId，渲染进程据此继承 partition */
  onBrowserOpenUrl: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('paw:browser-open-url', listener);
    return () => ipcRenderer.removeListener('paw:browser-open-url', listener);
  },
  /** 点击桌面系统通知时直达对应会话 */
  onOpenSession: (cb) => {
    const listener = (_e, sessionId) => cb(sessionId);
    ipcRenderer.on('paw:open-session', listener);
    return () => ipcRenderer.removeListener('paw:open-session', listener);
  },
  /** Electron 33 起 File.path 不再暴露；用官方 API 取拖入/上传文件的本机路径 */
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return undefined; }
  },
});

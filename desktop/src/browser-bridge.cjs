// Electron 内置浏览器（<webview>）CDP 控制桥：
// 自动挂载到 BrowserPanel 创建的每个 <webview>，通过本机回环 HTTP + Bearer Token
// 向 Paw Server 暴露 snapshot / screenshot / act / network / console 能力，直接复用用户已登录态（含 SSO partition）。
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  matchesUrlFilter,
  matchesRule,
  applyBodyModification,
  parseHeaderLines,
  normalizeHeaderEntries,
  mergeHeaderEntries,
  formatHeaderLines,
} = require('./intercept-utils.cjs');

const BRIDGE_FILE = path.join(os.homedir(), '.paw', 'browser-bridge.json');
const HAR_DIR = path.join(os.homedir(), '.paw', 'har');
const MAX_NET_RECORDS = 200;
const MAX_CONSOLE_RECORDS = 200;
// 与 Chrome 一致的网页缩放档位（50% ~ 300%），供内置浏览器 <webview> 独立缩放使用
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function stepZoomFactor(current, delta) {
  const cur = Number.isFinite(Number(current)) && Number(current) > 0 ? Number(current) : 1;
  if (delta === 0) return 1;
  if (delta > 0) {
    for (const s of ZOOM_STEPS) {
      if (s > cur + 0.001) return s;
    }
    return ZOOM_STEPS[ZOOM_STEPS.length - 1];
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (ZOOM_STEPS[i] < cur - 0.001) return ZOOM_STEPS[i];
  }
  return ZOOM_STEPS[0];
}
const MAX_BODY_CHARS = 16_000;
const MAX_EVAL_RESULT_CHARS = 32_000;
const MAX_SHOT_FILES = 50;
const MAX_HAR_FILES = 50;
const MAX_HAR_ENTRIES = 500;
const MAX_HAR_POST_CHARS = 64_000;
const MAX_HAR_BODY_CHARS = 64_000;
const MAX_HAR_CONTENT_CHARS = 200_000;
const MAX_FULL_PAGE_HEIGHT = 12_000;
// Retina 屏（2x/3x DPR）默认视口截图高达 3700×2500+，像素数超标 5 倍、拖慢视觉模型 prefill；
// 常规视口截图自动缩放到 1600px 宽，文字清晰可读且体积/视觉 token 骤降。
const MAX_DEFAULT_VIEWPORT_SHOT_WIDTH = 1600;

const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;
const KEEP_REQ_HEADER_RE = /^(content-type|accept|x-requested-with|x-trace-id|x-request-id|origin|referer|authorization|cookie|x-auth-token)$/i;
const KEEP_RES_HEADER_RE = /^(content-type|content-length|location|cache-control|x-trace-id|x-request-id|x-ratelimit-remaining|set-cookie)$/i;
const BINARY_MIME_RE = /^(image|audio|video|font)\/|^application\/(octet-stream|pdf|zip|gzip|x-tar|vnd\.ms-excel|vnd\.openxmlformats|wasm|protobuf)/i;

/**
 * 在页面上下文内递归遍历主文档、open Shadow DOM 与同源 iframe 的公共脚本片段。
 * 为什么必须跨 iframe / shadowRoot：企业门户 常把业务页面嵌在同源 iframe 或 Web Component 中，
 * 只扫顶层 document 会导致 snapshot 找不到任何按钮、act 按 ref/selector 失败。
 */
const DOM_TRAVERSAL_HELPER = `
  const collectRoots = (rootDoc) => {
    const roots = [{ root: rootDoc, doc: rootDoc, frame: '' }];
    const seen = new Set([rootDoc]);
    const walkShadow = (container, doc, frame) => {
      let all;
      try { all = container.querySelectorAll('*'); } catch { return; }
      for (const el of all) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push({ root: el.shadowRoot, doc, frame });
          walkShadow(el.shadowRoot, doc, frame);
        }
      }
    };
    const walkDoc = (doc, framePrefix) => {
      walkShadow(doc, doc, framePrefix);
      let frames;
      try { frames = doc.querySelectorAll('iframe, frame'); } catch { return; }
      let idx = 0;
      for (const fr of frames) {
        idx++;
        let childDoc = null;
        try { childDoc = fr.contentDocument; } catch { childDoc = null; }
        if (!childDoc || seen.has(childDoc)) continue;
        seen.add(childDoc);
        const label = (fr.getAttribute('title') || fr.getAttribute('name') || fr.id || ('iframe#' + idx)).slice(0, 40);
        const nextFrame = framePrefix ? (framePrefix + ' > ' + label) : label;
        roots.push({ root: childDoc, doc: childDoc, frame: nextFrame, iframeEl: fr });
        walkDoc(childDoc, nextFrame);
      }
    };
    walkDoc(rootDoc, '');
    return roots;
  };
  const queryWithPseudo = (root, rawSel) => {
    const sel = String(rawSel || '').trim();
    if (!sel) return null;
    // 支持 Playwright 风格的 text=保存 / text="保存"
    const textOnly = /^text=(?:"([^"]+)"|'([^']+)'|(.+))$/i.exec(sel);
    if (textOnly) {
      const needle = (textOnly[1] || textOnly[2] || textOnly[3] || '').trim();
      if (!needle) return null;
      let fallback = null;
      const all = root.querySelectorAll('*');
      for (const el of all) {
        const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!txt || !txt.includes(needle)) continue;
        // 优先叶子或最深层的可见元素，避免命中整个 <body>
        const hasChildMatch = Array.from(el.children || []).some((ch) =>
          (ch.innerText || ch.textContent || '').includes(needle));
        if (hasChildMatch) continue;
        if (isElVisible(el)) return el;
        if (!fallback) fallback = el;
      }
      return fallback;
    }
    // 支持逗号分隔多候选与 :has-text("...") 伪选择器（模型频繁使用该语法）
    const parts = [];
    let cur = '';
    let quote = '';
    let paren = 0;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (quote) {
        if (ch === quote && sel[i - 1] !== '\\\\') quote = '';
        cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === '(') {
        paren++;
        cur += ch;
      } else if (ch === ')' && paren > 0) {
        paren--;
        cur += ch;
      } else if (ch === ',' && paren === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur.trim());
    for (const part of parts) {
      const hasTextRe = /:has-text\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\\s*\\)/i;
      const m = hasTextRe.exec(part);
      if (m) {
        const needle = (m[1] ?? m[2] ?? m[3] ?? '').trim();
        const baseSel = part.replace(hasTextRe, '').trim() || '*';
        let list;
        try { list = root.querySelectorAll(baseSel); } catch { continue; }
        let fallback = null;
        for (const el of list) {
          const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!txt.includes(needle)) continue;
          if (isElVisible(el)) return el;
          if (!fallback) fallback = el;
        }
        if (fallback) return fallback;
        continue;
      }
      try {
        const hit = root.querySelector(part);
        if (hit) return hit;
      } catch {}
    }
    return null;
  };
  const findTarget = (ref, selector) => {
    const roots = collectRoots(document);
    if (ref !== null) {
      const sel = '[data-paw-ref="' + ref + '"]';
      for (const r of roots) {
        try {
          const hit = r.root.querySelector(sel);
          if (hit) return { el: hit, doc: r.doc, frame: r.frame, iframeEl: r.iframeEl };
        } catch {}
      }
      return null;
    }
    if (selector) {
      for (const r of roots) {
        try {
          const hit = queryWithPseudo(r.root, selector);
          if (hit) return { el: hit, doc: r.doc, frame: r.frame, iframeEl: r.iframeEl };
        } catch {}
      }
      return null;
    }
    const active = document.activeElement;
    return active ? { el: active, doc: document, frame: '' } : null;
  };
  const isElVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const win = el.ownerDocument?.defaultView || window;
    const cs = win.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  };
`;

/** 生成在 <webview> 页面上下文执行的 DOM 快照脚本 */
function buildSnapshotScript({ selector, maxElements, maxTextChars }) {
  return `(() => {
    ${DOM_TRAVERSAL_HELPER}
    const MAX_EL = ${JSON.stringify(maxElements)};
    const MAX_TEXT = ${JSON.stringify(maxTextChars)};
    const scopeSelector = ${JSON.stringify(selector || null)};
    const interactiveSelector = [
      'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
      '[contenteditable="true"]', '[contenteditable=""]',
      '[role="button"]', '[role="tab"]', '[role="menuitem"]', '[role="link"]',
      '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="combobox"]',
      '[role="option"]', '[role="textbox"]',
      '[onclick]', '[tabindex]:not([tabindex="-1"])',
      '.lee-btn', '.f-rt-btn', '.btn'
    ].join(', ');

    const allRoots = collectRoots(document);
    // 先清掉上一次快照留下的 ref（含 shadowRoot 和同源 iframe），避免页面重渲染后误点旧元素
    for (const r of allRoots) {
      try {
        for (const stale of r.root.querySelectorAll('[data-paw-ref]')) stale.removeAttribute('data-paw-ref');
      } catch {}
    }

    let searchRoots = allRoots;
    if (scopeSelector) {
      const scoped = [];
      for (const r of allRoots) {
        try {
          const hit = r.root.querySelector(scopeSelector);
          if (hit) scoped.push({ root: hit, doc: r.doc, frame: r.frame, iframeEl: r.iframeEl });
        } catch {}
      }
      if (scoped.length === 0) {
        throw new Error('snapshot selector 未匹配到任何元素：' + scopeSelector);
      }
      searchRoots = scoped;
    }

    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const seenEl = new Set();
    const elements = [];
    let totalInteractive = 0;
    let ref = 1;

    for (const r of searchRoots) {
      let nodes;
      try { nodes = Array.from(r.root.querySelectorAll(interactiveSelector)); } catch { continue; }
      for (const el of nodes) {
        if (seenEl.has(el)) continue;
        seenEl.add(el);
        if (!isElVisible(el)) continue;
        const tag = el.tagName.toLowerCase();
        const isEditable = el.isContentEditable === true;
        const isFormField = tag === 'input' || tag === 'textarea' || tag === 'select' || isEditable;
        const rawText = (
          el.innerText || el.value || el.getAttribute('aria-label') ||
          el.getAttribute('title') || el.getAttribute('placeholder') || ''
        ).replace(/\\s+/g, ' ').trim().slice(0, 80);
        if (!rawText && !isFormField) continue;

        totalInteractive++;
        if (elements.length >= MAX_EL) continue;

        el.setAttribute('data-paw-ref', String(ref));
        const rect = el.getBoundingClientRect();
        const inViewport = rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
        const item = { ref, tag };
        if (r.frame) item.frame = r.frame;
        const type = el.getAttribute('type');
        if (type) item.type = type;
        const role = el.getAttribute('role');
        if (role) item.role = role;
        const name = el.getAttribute('name') || el.id;
        if (name) item.name = name;
        if (rawText) item.text = rawText;
        const placeholder = el.getAttribute('placeholder');
        if (placeholder && placeholder !== rawText) item.placeholder = placeholder.slice(0, 60);
        if (tag === 'a') {
          const href = el.getAttribute('href');
          if (href && !href.startsWith('javascript:')) item.href = href.slice(0, 120);
        }
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          const val = String(el.value || '').slice(0, 80);
          if (val && type !== 'password') item.value = val;
        }
        if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
          item.checked = Boolean(el.checked);
        } else if (el.hasAttribute('aria-checked')) {
          item.checked = el.getAttribute('aria-checked') === 'true';
        }
        if (tag === 'select' && el.options) {
          const opts = Array.from(el.options).slice(0, 20).map((o) => ({
            value: String(o.value || '').slice(0, 40),
            label: String(o.text || '').trim().slice(0, 40),
            ...(o.selected ? { selected: true } : {}),
          }));
          if (opts.length) item.options = opts;
        }
        if (isEditable) item.contentEditable = true;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
        if (el.readOnly) item.readOnly = true;
        const ariaExp = el.getAttribute('aria-expanded');
        if (ariaExp === 'true' || ariaExp === 'false') item.expanded = ariaExp === 'true';
        const ariaSel = el.getAttribute('aria-selected');
        if (ariaSel === 'true') item.selected = true;
        if (!inViewport) item.inViewport = false;

        elements.push(item);
        ref++;
      }
    }

    const textParts = [];
    if (scopeSelector) {
      for (const r of searchRoots) {
        const t = (r.root.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
        if (t) textParts.push(r.frame ? ('[' + r.frame + ']\\n' + t) : t);
      }
    } else {
      const mainText = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
      if (mainText) textParts.push(mainText);
      // 补采同源 iframe 正文（顶层文档正文通常不包含 iframe 内容）
      for (const r of allRoots) {
        if (!r.frame || r.root !== r.doc) continue;
        const ft = (r.doc.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
        if (ft) textParts.push('[' + r.frame + ']\\n' + ft);
      }
    }
    const combinedText = textParts.join('\\n\\n');
    const textExcerpt = combinedText.slice(0, MAX_TEXT);
    const scrollEl = document.scrollingElement || document.documentElement || document.body;

    return {
      url: location.href,
      title: document.title || '',
      readyState: document.readyState,
      viewport: {
        width: vw,
        height: vh,
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
        scrollHeight: Math.round(scrollEl?.scrollHeight || 0),
      },
      totalElements: totalInteractive,
      ...(totalInteractive > elements.length ? { truncated: true } : {}),
      elements,
      textExcerpt,
      ...(combinedText.length > MAX_TEXT ? { textTruncated: true, textTotalChars: combinedText.length } : {}),
    };
  })()`;
}

/** 格式化 CDP RemoteObject（支持 ObjectPreview，避免 console.log 对象只显示 "Object"） */
function formatRemoteObject(arg) {
  if (!arg || typeof arg !== 'object') return String(arg ?? '');
  if (arg.value !== undefined) {
    return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  }
  if (arg.preview && Array.isArray(arg.preview.properties)) {
    const isArr = arg.subtype === 'array' || arg.preview.subtype === 'array';
    const props = arg.preview.properties.slice(0, 12).map((p) => {
      const val = p.value !== undefined ? p.value : `[${p.type || 'unknown'}]`;
      return isArr ? val : `${p.name}: ${val}`;
    });
    const tail = arg.preview.overflow ? ', …' : '';
    return isArr ? `[${props.join(', ')}${tail}]` : `{ ${props.join(', ')}${tail} }`;
  }
  if (arg.description) return arg.description;
  return `[${arg.type || 'object'}]`;
}

function formatRemoteArgs(args) {
  if (!Array.isArray(args)) return '';
  return args.map(formatRemoteObject).join(' ');
}

function normalizeConsoleLevel(raw) {
  const s = String(raw || 'log').toLowerCase();
  if (s === 'warn' || s === 'warning') return 'warning';
  if (s === 'error' || s === 'assert') return 'error';
  if (s === 'verbose' || s === 'debug' || s === 'trace') return 'debug';
  if (s === 'info') return 'info';
  return 'log';
}

function sanitizeHeaders(rawHeaders, keepRe) {
  if (!rawHeaders || typeof rawHeaders !== 'object') return undefined;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (!keepRe.test(k)) continue;
    out[k.toLowerCase()] = SENSITIVE_HEADER_RE.test(k) ? '[redacted]' : String(v ?? '').slice(0, 300);
    count++;
  }
  return count > 0 ? out : undefined;
}

function compilePattern(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  try {
    const re = new RegExp(s, 'i');
    return (text) => re.test(text);
  } catch {
    // 非法正则（如 URL 中未转义的 ? / [）降级为不区分大小写子串匹配，避免工具 500 重试
    const needle = s.toLowerCase();
    return (text) => String(text || '').toLowerCase().includes(needle);
  }
}

function matchesStatusFilter(rec, statusFilter) {
  const f = String(statusFilter || '').trim().toLowerCase();
  if (!f || f === 'all') return true;
  if (f === 'error' || f === 'failed') {
    return Boolean(rec.failed) || (typeof rec.status === 'number' && rec.status >= 400);
  }
  if (/^[1-5]xx$/.test(f)) {
    const bucket = Number(f[0]);
    return typeof rec.status === 'number' && Math.floor(rec.status / 100) === bucket;
  }
  const exact = Number(f);
  if (Number.isInteger(exact)) return rec.status === exact;
  return true;
}

function pruneOldScreenshots(dir) {
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => /^shot-\d+/.test(f))
      .map((f) => {
        const full = path.join(dir, f);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(MAX_SHOT_FILES)) {
      try { fs.unlinkSync(stale.full); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** 解析组合键（如 Control+a / Meta+Enter / Shift+Tab）供 CDP Input.dispatchKeyEvent 或 DOM KeyboardEvent 使用 */
function parseKeyCombo(rawKey) {
  const parts = String(rawKey || 'Enter').split('+').map((p) => p.trim()).filter(Boolean);
  const mods = { alt: false, ctrl: false, meta: false, shift: false };
  let mainKey = 'Enter';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const low = p.toLowerCase();
    if (i < parts.length - 1) {
      if (low === 'ctrl' || low === 'control') { mods.ctrl = true; continue; }
      if (low === 'meta' || low === 'cmd' || low === 'command') { mods.meta = true; continue; }
      if (low === 'alt' || low === 'option') { mods.alt = true; continue; }
      if (low === 'shift') { mods.shift = true; continue; }
    }
    mainKey = p;
  }
  const specialMap = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    home: { key: 'Home', code: 'Home', keyCode: 36 },
    end: { key: 'End', code: 'End', keyCode: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  };
  const sp = specialMap[mainKey.toLowerCase()];
  const key = sp ? sp.key : mainKey;
  const code = sp ? sp.code : (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key);
  const keyCode = sp ? sp.keyCode : (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const text = sp ? sp.text : (key.length === 1 && !mods.ctrl && !mods.meta && !mods.alt ? key : undefined);
  const cdpModifiers = (mods.alt ? 1 : 0) | (mods.ctrl ? 2 : 0) | (mods.meta ? 4 : 0) | (mods.shift ? 8 : 0);
  return { key, code, keyCode, text, mods, cdpModifiers };
}

function sanitizeHarHeaders(headers) {
  if (!headers || typeof headers !== 'object') return [];
  const out = [];
  for (const [k, v] of Object.entries(headers)) {
    const val = SENSITIVE_HEADER_RE.test(k) ? '[redacted]' : String(v ?? '').slice(0, 1000);
    out.push({ name: k, value: val });
  }
  return out;
}

function findHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v ?? '');
  }
  return '';
}

function parseQueryString(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const out = [];
    for (const [name, value] of u.searchParams.entries()) {
      out.push({ name, value });
    }
    return out;
  } catch {
    return [];
  }
}

function makeHarFilename(pageUrl, ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let host = 'browser';
  try {
    const h = new URL(pageUrl).hostname.replace(/[^a-zA-Z0-9.-]+/g, '_');
    if (h) host = h.slice(0, 48);
  } catch { /* ignore */ }
  return `${stamp}-${host}.har`;
}

function buildHarDocument(session) {
  const startedIso = new Date(session.startedAt || Date.now()).toISOString();
  const entries = (session.entries || []).map((r) => {
    const reqBodySize = r.postData ? Buffer.byteLength(r.postData, 'utf-8') : 0;
    const resTextSize = r.responseBody !== undefined ? Buffer.byteLength(r.responseBody, 'utf-8') : 0;
    const contentSize = r.sizeBytes !== undefined ? r.sizeBytes : resTextSize;
    return {
      pageref: 'page_1',
      startedDateTime: new Date(r.ts || session.startedAt || Date.now()).toISOString(),
      time: r.durationMs ?? 0,
      request: {
        method: r.method || 'GET',
        url: r.url || '',
        httpVersion: r.httpVersion || 'HTTP/1.1',
        cookies: [],
        headers: r.requestHeaders || [],
        queryString: parseQueryString(r.url || ''),
        ...(r.postData !== undefined ? {
          postData: {
            mimeType: r.requestMimeType || 'application/octet-stream',
            text: r.postData,
          },
        } : {}),
        headersSize: -1,
        bodySize: reqBodySize,
      },
      response: {
        status: r.status ?? 0,
        statusText: r.statusText || (r.failed ? (r.errorText || 'Failed') : ''),
        httpVersion: r.httpVersion || 'HTTP/1.1',
        cookies: [],
        headers: r.responseHeaders || [],
        content: {
          size: contentSize,
          mimeType: r.mimeType || 'application/octet-stream',
          ...(r.responseBody !== undefined ? { text: r.responseBody } : {}),
        },
        redirectURL: r.redirectURL || '',
        headersSize: -1,
        bodySize: r.sizeBytes !== undefined ? r.sizeBytes : -1,
        ...(r.failed ? { _error: r.errorText || 'failed' } : {}),
      },
      cache: {},
      timings: { send: 0, wait: r.durationMs ?? 0, receive: 0 },
      _resourceType: r.type || 'Other',
    };
  });
  return {
    log: {
      version: '1.2',
      creator: { name: 'Paw Browser', version: '1.0' },
      pages: [{
        startedDateTime: startedIso,
        id: 'page_1',
        title: session.pageTitle || session.pageUrl || 'Paw Browser',
        pageTimings: { onContentLoad: -1, onLoad: -1 },
      }],
      entries,
    },
  };
}

function pruneHarFiles(dir) {
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.har'))
      .map((f) => {
        const full = path.join(dir, f);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(MAX_HAR_FILES)) {
      try { fs.unlinkSync(old.full); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * 构造在页面内安全执行的同步脚本包装：捕获真实异常消息并原样带回，
 * 避免 Electron executeJavaScript 把所有异常吞成笼统的 "Script failed to execute..."。
 */
function wrapSafePageScript(body) {
  return `(() => {
    try {
      const __v = (() => { ${body} })();
      return { __pawOk: true, value: __v };
    } catch (__e) {
      return { __pawOk: false, error: (__e && __e.message) ? String(__e.message) : String(__e) };
    }
  })()`;
}

/**
 * 构造 browser_act(action="eval") 的安全异步执行脚本：
 * 1. 自动识别单表达式（不写 return 也能拿到返回值，不再强迫模型用 throw new Error 偷渡结果）；
 * 2. 显式解包 Angular ZoneAwarePromise / 任意 thenable（2026-12-09 实锤：Angular 页面直接返回
 *    new Promise(...) 会被序列化成 {"__zone_symbol__state": null}）；
 * 3. 在页面内做 JSON-safe 兜底，避免返回 DOM 节点/循环引用时 Electron IPC 克隆失败；
 * 4. 捕获真实异常消息并透传。
 */
function buildEvalScript(rawScript) {
  const trimmed = String(rawScript || '').trim();
  // 如果看起来是不含 return 语句的单表达式，尝试作为 `return (...)` 编译；语法不通则按语句块执行
  const tryExpr = !/\breturn\b/.test(trimmed);
  return `(async () => {
    const __NativePromise = (async () => {})().constructor;
    const __AsyncFn = (async () => {}).constructor;
    const __resolveThenable = (val) => new __NativePromise((resolve, reject) => {
      const step = (v, depth) => {
        if (depth > 8 || v === null || (typeof v !== 'object' && typeof v !== 'function')) {
          resolve(v);
          return;
        }
        let thenFn;
        try { thenFn = v.then; } catch { resolve(v); return; }
        if (typeof thenFn === 'function') {
          try {
            thenFn.call(v, (next) => step(next, depth + 1), (err) => reject(err));
          } catch (err) {
            reject(err);
          }
          return;
        }
        resolve(v);
      };
      step(val, 0);
    });
    const __sanitize = (val) => {
      if (val === undefined || val === null) return val;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
      if (typeof val === 'bigint') return val.toString();
      const __seen = new WeakSet();
      const __clone = (v, depth) => {
        if (v === undefined || v === null) return v;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
        if (typeof v === 'bigint') return v.toString();
        if (typeof v === 'function') return '[Function' + (v.name ? ' ' + v.name : '') + ']';
        if (typeof v !== 'object') return String(v);
        if (depth > 8) return '[MaxDepth]';
        if (typeof Window !== 'undefined' && v instanceof Window) return '[Window]';
        if (typeof Document !== 'undefined' && v instanceof Document) return '[Document]';
        if (typeof Element !== 'undefined' && v instanceof Element) {
          return '[Element <' + v.tagName.toLowerCase() + (v.id ? '#' + v.id : '') + '>]';
        }
        if (v instanceof Date) return v.toISOString();
        if (v instanceof RegExp) return String(v);
        if (v instanceof Error) return { name: v.name, message: v.message };
        if (__seen.has(v)) return '[Circular]';
        __seen.add(v);
        if (Array.isArray(v)) {
          return v.slice(0, 200).map((item) => __clone(item, depth + 1));
        }
        const out = {};
        let keys;
        try { keys = Object.keys(v); } catch { return String(v); }
        for (let i = 0; i < Math.min(keys.length, 200); i++) {
          const k = keys[i];
          try { out[k] = __clone(v[k], depth + 1); } catch { out[k] = '[Unreadable]'; }
        }
        return out;
      };
      try {
        return __clone(val, 0);
      } catch {
        return String(val);
      }
    };
    try {
      const __src = ${JSON.stringify(trimmed)};
      let __fn = null;
      if (${JSON.stringify(tryExpr)}) {
        try { __fn = new __AsyncFn('return (\\n' + __src + '\\n);'); } catch {}
      }
      if (!__fn) {
        __fn = new __AsyncFn(__src);
      }
      const __raw = await __resolveThenable(__fn());
      return { __pawOk: true, value: __sanitize(__raw) };
    } catch (__e) {
      return { __pawOk: false, error: (__e && __e.message) ? String(__e.message) : String(__e) };
    }
  })()`;
}

async function execSafePageScript(wc, wrappedScript) {
  const res = await wc.executeJavaScript(wrappedScript, true);
  if (res && typeof res === 'object' && '__pawOk' in res) {
    if (!res.__pawOk) throw new Error(res.error || '页面脚本执行失败');
    return res.value;
  }
  return res;
}

function isLocalOfficePreviewUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.pathname.startsWith('/static/');
  } catch {
    return false;
  }
}

function startBrowserBridge(app, options = {}) {
  const onNotify = typeof options?.notify === 'function' ? options.notify : null;
  const onRenderOffice = typeof options?.onRenderOffice === 'function' ? options.onRenderOffice : null;
  const createHiddenWindow = typeof options?.createHiddenWindow === 'function' ? options.createHiddenWindow : null;
  const hiddenIdleMs = Math.max(50, Number(options?.hiddenIdleMs) || 5 * 60_000);
  const maxHiddenWindows = Math.max(1, Math.min(16, Math.floor(Number(options?.maxHiddenWindows) || 8)));
  const onInterceptUpdate = typeof options?.onInterceptUpdate === 'function' ? options.onInterceptUpdate : null;
  const onOpenUrl = typeof options?.onOpenUrl === 'function' ? options.onOpenUrl : null;
  const onWillDownload = typeof options?.onWillDownload === 'function' ? options.onWillDownload : null;
  const onZoomChange = typeof options?.onZoomChange === 'function' ? options.onZoomChange : null;
  const bridgeFile = typeof options?.bridgeFile === 'string' ? options.bridgeFile : BRIDGE_FILE;
  const harDir = typeof options?.harDir === 'string' ? options.harDir : HAR_DIR;
  const token = crypto.randomBytes(24).toString('hex');
  /** @type {Map<number, { wc: Electron.WebContents, hidden?: boolean, ownerId?: string, network: any[], netMap: Map<string, any>, console: any[], attached: boolean, listenersBound: boolean }>} */
  const views = new Map();
  /** @type {Map<number, { win: any, wc: any, ownerId?: string, partition?: string, lastUsedAt: number, idleTimer: ReturnType<typeof setTimeout> | null }>} */
  const hiddenWindows = new Map();
  /** @type {Map<string, number>} ownerId → 静默 CDP 窗口 tabId */
  const ownerHiddenTabs = new Map();
  let lastActiveId = null;
  // 按 session 去重绑定 will-download：既覆盖默认 session，也覆盖每个 SSO 的 persist:conn-* 分区，
  // 避免 <webview> 或隐藏代理窗口发起下载时保存对话框弹不出来（macOS 上挂在隐藏窗口上的 sheet 不可见）。
  const downloadHookedSessions = new WeakSet();
  /** @type {Map<any, () => void>} 隐藏代理窗口的 webContents → 收到下载后的收尾回调 */
  const proxyDownloadHooks = new Map();

  function hookSessionDownloads(ses) {
    if (!ses || typeof ses.on !== 'function' || downloadHookedSessions.has(ses)) return;
    downloadHookedSessions.add(ses);
    ses.on('will-download', (event, item, dlWc) => {
      const onProxyDl = proxyDownloadHooks.get(dlWc);
      if (onProxyDl) {
        try { onProxyDl(item); } catch { /* ignore */ }
      }
      if (onWillDownload) {
        try { onWillDownload(event, item, dlWc); } catch { /* ignore */ }
      }
    });
  }

  function ensureDebuggerAttached(state) {
    const wc = state.wc;
    if (!wc || wc.isDestroyed() || !wc.debugger) return false;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
      }
      if (!state.attached) {
        state.attached = true;
        void wc.debugger.sendCommand('Network.enable', { maxResourceBufferSize: 2 * 1024 * 1024 }).catch(() => {});
        void wc.debugger.sendCommand('Runtime.enable').catch(() => {});
        void wc.debugger.sendCommand('Log.enable').catch(() => {});
      }
      return true;
    } catch {
      state.attached = false;
      return false;
    }
  }

  function serializeInterceptState(state) {
    if (!state) {
      return { tabId: null, enabled: false, stage: 'request', urlFilter: '', rules: [], hitCounts: {}, paused: [] };
    }
    const ic = state.intercept;
    return {
      tabId: state.wc.id,
      enabled: ic.enabled,
      stage: ic.stage,
      urlFilter: ic.urlFilter,
      rules: ic.rules,
      hitCounts: Object.fromEntries(ic.hitCounts.entries()),
      paused: Array.from(ic.paused.values()),
    };
  }

  function emitInterceptState(state) {
    if (onInterceptUpdate) {
      try { onInterceptUpdate(serializeInterceptState(state)); } catch { /* ignore */ }
    }
  }

  async function releaseAllPausedForState(state) {
    if (!state || !state.intercept.paused.size) return;
    const list = Array.from(state.intercept.paused.values());
    state.intercept.paused.clear();
    if (state.wc && !state.wc.isDestroyed() && state.attached && state.wc.debugger) {
      for (const item of list) {
        const cmd = item.stage === 'response' ? 'Fetch.continueResponse' : 'Fetch.continueRequest';
        try { await state.wc.debugger.sendCommand(cmd, { requestId: item.requestId }); } catch { /* ignore */ }
      }
    }
    emitInterceptState(state);
  }

  async function syncFetchDomain(state) {
    if (!state || !state.wc || state.wc.isDestroyed() || !state.wc.debugger) return;
    const ic = state.intercept;
    const activeRules = ic.rules.filter((r) => r && r.enabled && r.urlPattern && String(r.urlPattern).trim());
    const needRequest = (ic.enabled && (ic.stage === 'request' || ic.stage === 'both'))
      || activeRules.some((r) => r.action === 'mock' || r.action === 'modify_request');
    const needResponse = (ic.enabled && (ic.stage === 'response' || ic.stage === 'both'))
      || activeRules.some((r) => r.action === 'modify_response');
    const needFetch = needRequest || needResponse;

    if (!needFetch) {
      await releaseAllPausedForState(state);
      if (ic.fetchActive && state.attached) {
        ic.fetchActive = false;
        try { await state.wc.debugger.sendCommand('Fetch.disable'); } catch { /* ignore */ }
      }
      return;
    }

    if (!ensureDebuggerAttached(state)) return;
    // 只拦截 XHR / Fetch，避免静态资源（JS/CSS/图片）被断点拖慢或卡死页面
    const patterns = [];
    if (needRequest) {
      patterns.push({ resourceType: 'XHR', requestStage: 'Request' });
      patterns.push({ resourceType: 'Fetch', requestStage: 'Request' });
    }
    if (needResponse) {
      patterns.push({ resourceType: 'XHR', requestStage: 'Response' });
      patterns.push({ resourceType: 'Fetch', requestStage: 'Response' });
    }
    try {
      await state.wc.debugger.sendCommand('Fetch.enable', { patterns });
      ic.fetchActive = true;
    } catch {
      ic.fetchActive = false;
    }
  }

  async function handleRequestPaused(state, params) {
    const wc = state.wc;
    const requestId = params.requestId;
    const isResponse = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
    const fallbackContinue = async () => {
      try {
        await wc.debugger.sendCommand(isResponse ? 'Fetch.continueResponse' : 'Fetch.continueRequest', { requestId });
      } catch { /* ignore */ }
    };

    try {
      const ic = state.intercept;
      const req = params.request || {};
      const method = req.method || 'GET';
      const url = req.url || '';

      // 1. 优先匹配自动规则（Mock / 改请求 / 改响应）
      if (!isResponse) {
        const rule = ic.rules.find((r) => (r.action === 'mock' || r.action === 'modify_request') && matchesRule(r, method, url));
        if (rule) {
          ic.hitCounts.set(rule.id, (ic.hitCounts.get(rule.id) || 0) + 1);
          emitInterceptState(state);
          if (rule.action === 'mock') {
            const bodyText = typeof rule.body === 'string' ? rule.body : '';
            const headers = mergeHeaderEntries(
              [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }],
              rule.headersText || '',
              true,
            );
            await wc.debugger.sendCommand('Fetch.fulfillRequest', {
              requestId,
              responseCode: Number(rule.statusCode) || 200,
              responseHeaders: headers,
              body: Buffer.from(bodyText, 'utf-8').toString('base64'),
            });
            return;
          }
          if (rule.action === 'modify_request') {
            const origBody = typeof req.postData === 'string' ? req.postData : '';
            const nextBody = applyBodyModification(origBody, rule.bodyMode || 'json_patch', rule.body || '');
            const cmdParams = { requestId };
            if (rule.headersText && rule.headersText.trim()) {
              cmdParams.headers = mergeHeaderEntries(req.headers, rule.headersText, false);
            }
            if (nextBody !== origBody || (rule.bodyMode === 'replace' && typeof rule.body === 'string')) {
              cmdParams.postData = Buffer.from(nextBody, 'utf-8').toString('base64');
            }
            await wc.debugger.sendCommand('Fetch.continueRequest', cmdParams);
            return;
          }
        }
      } else {
        const rule = ic.rules.find((r) => r.action === 'modify_response' && matchesRule(r, method, url));
        if (rule) {
          ic.hitCounts.set(rule.id, (ic.hitCounts.get(rule.id) || 0) + 1);
          emitInterceptState(state);
          let origBody = '';
          try {
            const rb = await wc.debugger.sendCommand('Fetch.getResponseBody', { requestId });
            origBody = rb.base64Encoded ? Buffer.from(rb.body || '', 'base64').toString('utf-8') : String(rb.body || '');
          } catch { /* 空响应体或不可读 */ }
          const nextBody = applyBodyModification(origBody, rule.bodyMode || 'json_patch', rule.body || '');
          const nextHeaders = mergeHeaderEntries(params.responseHeaders, rule.headersText || '', true);
          await wc.debugger.sendCommand('Fetch.fulfillRequest', {
            requestId,
            responseCode: Number(rule.statusCode) || params.responseStatusCode || 200,
            responseHeaders: nextHeaders,
            body: Buffer.from(nextBody, 'utf-8').toString('base64'),
          });
          return;
        }
      }

      // 2. 检查手动断点开关与过滤条件
      const stageMatch = ic.enabled && (
        ic.stage === 'both'
        || (ic.stage === 'request' && !isResponse)
        || (ic.stage === 'response' && isResponse)
      );
      if (!stageMatch || !matchesUrlFilter(ic.urlFilter, url)) {
        await fallbackContinue();
        return;
      }

      // 3. 命中手动断点：响应阶段先读出响应体，挂入 paused 队列并推送给前端
      let bodyText = typeof req.postData === 'string' ? req.postData : '';
      let headersText = formatHeaderLines(req.headers);
      if (isResponse) {
        headersText = formatHeaderLines(params.responseHeaders);
        try {
          const rb = await wc.debugger.sendCommand('Fetch.getResponseBody', { requestId });
          bodyText = rb.base64Encoded ? Buffer.from(rb.body || '', 'base64').toString('utf-8') : String(rb.body || '');
        } catch {
          bodyText = '';
        }
      }
      ic.paused.set(requestId, {
        requestId,
        stage: isResponse ? 'response' : 'request',
        method,
        url,
        statusCode: params.responseStatusCode ?? 200,
        headersText,
        body: bodyText,
        ts: Date.now(),
      });
      emitInterceptState(state);
    } catch {
      await fallbackContinue();
    }
  }

  function attachWebview(wc, attachOpts = {}) {
    const id = wc.id;
    const isHidden = attachOpts.hidden === true;
    const state = {
      wc,
      hidden: isHidden,
      ownerId: typeof attachOpts.ownerId === 'string' ? attachOpts.ownerId : undefined,
      network: [],
      netMap: new Map(),
      console: [],
      harSession: null,
      intercept: {
        enabled: false,
        stage: 'request',
        urlFilter: '',
        rules: [],
        paused: new Map(),
        hitCounts: new Map(),
        fetchActive: false,
      },
      attached: false,
      listenersBound: false,
      zoomFactor: 1,
      customZoom: false,
    };
    views.set(id, state);
    if (!isHidden) {
      lastActiveId = id;
    }

    const applyZoomFactor = (next) => {
      const raw = Number(next);
      const clamped = Number.isFinite(raw) ? Math.min(3, Math.max(0.5, Math.round(raw * 100) / 100)) : 1;
      state.zoomFactor = clamped;
      state.customZoom = clamped !== 1;
      try {
        if (typeof wc.setZoomFactor === 'function') wc.setZoomFactor(clamped);
      } catch { /* ignore */ }
      if (!isHidden && onZoomChange) {
        try { onZoomChange({ tabId: id, factor: clamped }); } catch { /* ignore */ }
      }
      return clamped;
    };
    state.applyZoomFactor = applyZoomFactor;

    if (!isHidden) {
      const markActive = () => { lastActiveId = id; };
      wc.on('did-navigate', markActive);
      wc.on('did-navigate-in-page', markActive);
      wc.on('focus', markActive);
      hookSessionDownloads(wc.session);
    }

    // <webview> 是独立的 guest webContents，宿主窗体的 Cmd/Ctrl +/-/0 只缩放外层壳和对话区。
    // 在 guest 上补齐同样的缩放快捷键，并启用触控板双指缩放；导航/重载后重新应用用户设定的缩放比例。
    wc.on('dom-ready', () => {
      try {
        if (typeof wc.setVisualZoomLevelLimits === 'function') {
          void Promise.resolve(wc.setVisualZoomLevelLimits(1, 3)).catch(() => {});
        }
        if (state.customZoom && typeof wc.setZoomFactor === 'function') {
          wc.setZoomFactor(state.zoomFactor);
        }
      } catch { /* ignore */ }
    });
    wc.on('before-input-event', (event, input) => {
      if (!input || input.type !== 'keyDown' || input.alt) return;
      if (!(input.meta || input.control)) return;
      const key = input.key;
      const current = (() => {
        try {
          if (typeof wc.getZoomFactor === 'function') {
            const z = wc.getZoomFactor();
            if (Number.isFinite(z) && z > 0) return z;
          }
        } catch { /* ignore */ }
        return state.zoomFactor || 1;
      })();
      if (key === '+' || key === '=' || key === 'Add') {
        try { event.preventDefault(); } catch { /* ignore */ }
        applyZoomFactor(stepZoomFactor(current, 1));
      } else if (key === '-' || key === '_' || key === 'Subtract') {
        try { event.preventDefault(); } catch { /* ignore */ }
        applyZoomFactor(stepZoomFactor(current, -1));
      } else if (key === '0') {
        try { event.preventDefault(); } catch { /* ignore */ }
        applyZoomFactor(1);
      }
    });

    // Electron 33 的 <webview> 已经移除 new-window 事件，guest 里的 target=_blank / window.open
    // 只能靠 guest 自己的 setWindowOpenHandler 接管（宿主窗口那个 handler 管不到 guest）。
    // 不接管时请求被静默丢弃，用户看到的就是「点了没反应」。
    // 分三种场景处理：
    // 1. 普通 GET 的 http(s) 弹窗：deny 原生弹窗，把 URL + 来源 tabId 交给渲染进程在内置浏览器开新标签页
    //    （必须带上 tabId：渲染进程要靠它继承 partition，否则新标签页丢掉登录态）。
    // 2. 带 POST 表单体（<form method="POST" target="_blank">）、blob:/data: 弹窗或 save-to-disk：
    //    不能转成 GET（会丢 POST body，blob 也跨不了 webview），临时放行隐藏代理窗口承接：
    //    若触发 will-download 则由主窗口弹保存框并在下载完成后销毁代理窗口；若是 PDF/HTML 预览则加载完成后展示。
    // 3. 两步弹窗 `const w = window.open('', '_blank'); w.location.href = '...'`：
    //    第一步 url 为空串或 about:blank，放行隐藏代理窗口，监听其首次导航到 http(s) 后转给内置浏览器并销毁。
    const pendingPopups = [];
    const proxyWindows = new Set();
    if (typeof wc.setWindowOpenHandler === 'function') {
      wc.setWindowOpenHandler((details) => {
        // 静默 CDP 窗口不向右侧面板派发新标签页，也不弹原生窗口，防止后台子代理打扰用户界面
        if (isHidden) return { action: 'deny' };
        const target = String(details?.url || '').trim();
        const isPassthrough = Boolean(details?.postBody)
          || details?.disposition === 'save-to-disk'
          || /^(blob|data):/i.test(target);
        if (isPassthrough) {
          pendingPopups.push('passthrough');
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              show: false,
              width: 960,
              height: 720,
              skipTaskbar: true,
            },
          };
        }
        if (onOpenUrl && /^https?:\/\//i.test(target)) {
          try { onOpenUrl({ url: target, tabId: id }); } catch { /* ignore */ }
          return { action: 'deny' };
        }
        if (onOpenUrl && (!target || /^about:blank$/i.test(target))) {
          pendingPopups.push('blank');
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              show: false,
              width: 1,
              height: 1,
              skipTaskbar: true,
            },
          };
        }
        return { action: 'deny' };
      });
    }
    if (typeof wc.on === 'function') {
      wc.on('did-create-window', (childWin) => {
        const mode = pendingPopups.shift();
        if (!mode || !childWin || !childWin.webContents) return;
        proxyWindows.add(childWin);
        const childWc = childWin.webContents;
        hookSessionDownloads(childWc.session);
        let handled = false;
        let sawDownload = false;
        let timer = null;
        let showTimer = null;
        const cleanupHooks = () => {
          proxyWindows.delete(childWin);
          proxyDownloadHooks.delete(childWc);
          if (timer) { clearTimeout(timer); timer = null; }
          if (showTimer) { clearTimeout(showTimer); showTimer = null; }
        };
        const destroyChild = () => {
          cleanupHooks();
          try { if (typeof childWin.isDestroyed !== 'function' || !childWin.isDestroyed()) childWin.destroy(); } catch { /* ignore */ }
        };
        // 若代理窗口触发下载：保活到下载结束（或取消）再销毁，避免提前销毁中断下载流
        proxyDownloadHooks.set(childWc, (item) => {
          sawDownload = true;
          handled = true;
          if (timer) { clearTimeout(timer); timer = null; }
          if (showTimer) { clearTimeout(showTimer); showTimer = null; }
          if (item && typeof item.once === 'function') {
            item.once('done', () => destroyChild());
          } else {
            destroyChild();
          }
        });
        if (typeof childWin.on === 'function') {
          childWin.on('closed', cleanupHooks);
        }

        if (mode === 'passthrough') {
          // POST 导出 / blob 预览：若是页面/PDF 预览（未触发下载），加载完成后展示出来；
          // 若仅触发下载（Chromium 会以 ERR_ABORTED 终止页面加载并走 will-download），保持隐藏直至下载完销毁。
          if (typeof childWc.on === 'function') {
            childWc.on('did-finish-load', () => {
              if (handled || sawDownload) return;
              showTimer = setTimeout(() => {
                if (handled || sawDownload) return;
                if (typeof childWin.isDestroyed === 'function' && childWin.isDestroyed()) return;
                handled = true;
                cleanupHooks();
                try {
                  if (typeof childWin.center === 'function') childWin.center();
                  if (typeof childWin.show === 'function') childWin.show();
                } catch { /* ignore */ }
              }, 150);
              if (typeof showTimer.unref === 'function') showTimer.unref();
            });
          }
          timer = setTimeout(() => {
            if (!handled && !sawDownload) destroyChild();
          }, 15_000);
          if (typeof timer.unref === 'function') timer.unref();
          return;
        }

        const forward = (rawUrl) => {
          const next = String(rawUrl || '').trim();
          if (handled || sawDownload || !/^https?:\/\//i.test(next)) return;
          handled = true;
          try { onOpenUrl?.({ url: next, tabId: id }); } catch { /* ignore */ }
          destroyChild();
        };
        forward(typeof childWc.getURL === 'function' ? childWc.getURL() : '');
        if (handled) return;
        childWc.on('will-navigate', (e, navUrl) => {
          if (/^https?:\/\//i.test(String(navUrl || ''))) {
            try { e.preventDefault(); } catch { /* ignore */ }
            forward(navUrl);
          }
        });
        childWc.on('will-redirect', (e, navUrl) => {
          if (/^https?:\/\//i.test(String(navUrl || ''))) {
            try { e.preventDefault(); } catch { /* ignore */ }
            forward(navUrl);
          }
        });
        childWc.on('did-start-navigation', (_e, navUrl, _inPlace, isMainFrame) => {
          if (isMainFrame !== false && /^https?:\/\//i.test(String(navUrl || ''))) {
            forward(navUrl);
          }
        });
        // 兜底：若页面只往 about:blank 写了打印/预览 HTML 而未跳转到 http(s)，展示给用户；否则销毁避免泄漏隐藏窗口
        timer = setTimeout(async () => {
          if (handled || sawDownload) return;
          if (typeof childWin.isDestroyed === 'function' && childWin.isDestroyed()) {
            cleanupHooks();
            return;
          }
          let hasHtml = false;
          try {
            if (typeof childWc.executeJavaScript === 'function') {
              hasHtml = Boolean(await childWc.executeJavaScript('Boolean(document.body && document.body.innerHTML.trim())'));
            }
          } catch { /* ignore */ }
          if (handled || sawDownload) return;
          if (hasHtml && typeof childWin.show === 'function') {
            cleanupHooks();
            try {
              if (typeof childWin.setSize === 'function') childWin.setSize(960, 720);
              if (typeof childWin.center === 'function') childWin.center();
              childWin.show();
            } catch { /* ignore */ }
          } else {
            destroyChild();
          }
        }, 10_000);
        if (typeof timer.unref === 'function') timer.unref();
      });
    }

    if (wc.debugger && !state.listenersBound) {
      state.listenersBound = true;
      wc.debugger.on('message', (_event, method, params) => {
        if (method === 'Network.requestWillBeSent') {
          const type = params.type || 'Other';
          const har = state.harSession;
          if (har) {
            // SSO / 302 重定向会复用同一个 requestId 并携带 redirectResponse：先封口上一跳，再开启新的一跳
            const prevHar = har.map.get(params.requestId);
            if (prevHar && params.redirectResponse) {
              const rr = params.redirectResponse;
              prevHar.status = rr.status;
              prevHar.statusText = rr.statusText || '';
              prevHar.httpVersion = rr.protocol || prevHar.httpVersion || 'HTTP/1.1';
              prevHar.mimeType = rr.mimeType || prevHar.mimeType;
              prevHar.responseHeaders = sanitizeHarHeaders(rr.headers);
              prevHar.redirectURL = params.request?.url || findHeaderValue(rr.headers, 'location');
              if (params.timestamp && prevHar.startMono) {
                prevHar.durationMs = Math.max(0, Math.round((params.timestamp - prevHar.startMono) * 1000));
              }
            }
            if (['XHR', 'Fetch', 'Document'].includes(type) && har.entries.length < MAX_HAR_ENTRIES) {
              const harRec = {
                requestId: params.requestId,
                method: params.request?.method || 'GET',
                url: params.request?.url || '',
                type,
                httpVersion: 'HTTP/1.1',
                requestHeaders: sanitizeHarHeaders(params.request?.headers),
                requestMimeType: findHeaderValue(params.request?.headers, 'content-type') || undefined,
                postData: typeof params.request?.postData === 'string' ? params.request.postData.slice(0, MAX_HAR_POST_CHARS) : undefined,
                ts: Date.now(),
                startMono: params.timestamp || 0,
                status: undefined,
                statusText: '',
                mimeType: undefined,
                responseHeaders: [],
                responseBody: undefined,
                redirectURL: '',
                durationMs: undefined,
                sizeBytes: undefined,
                failed: false,
                errorText: undefined,
              };
              har.entries.push(harRec);
              har.map.set(params.requestId, harRec);
            }
          }
          if (!['XHR', 'Fetch', 'Document'].includes(type)) return;
          const rec = {
            requestId: params.requestId,
            method: params.request?.method || 'GET',
            url: params.request?.url || '',
            type,
            requestHeaders: sanitizeHeaders(params.request?.headers, KEEP_REQ_HEADER_RE),
            rawRequestHeaders: normalizeHeaderEntries(params.request?.headers),
            postData: typeof params.request?.postData === 'string' ? params.request.postData.slice(0, 4000) : undefined,
            rawPostData: typeof params.request?.postData === 'string' ? params.request.postData.slice(0, MAX_HAR_POST_CHARS) : undefined,
            ts: Date.now(),
            startMono: params.timestamp || 0,
            status: undefined,
            mimeType: undefined,
            responseHeaders: undefined,
            durationMs: undefined,
            sizeBytes: undefined,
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
            rec.responseHeaders = sanitizeHeaders(params.response?.headers, KEEP_RES_HEADER_RE);
            if (params.timestamp && rec.startMono) {
              rec.durationMs = Math.max(0, Math.round((params.timestamp - rec.startMono) * 1000));
            }
          }
          const harRec = state.harSession?.map.get(params.requestId);
          if (harRec) {
            harRec.status = params.response?.status;
            harRec.statusText = params.response?.statusText || '';
            harRec.httpVersion = params.response?.protocol || harRec.httpVersion || 'HTTP/1.1';
            harRec.mimeType = params.response?.mimeType;
            harRec.responseHeaders = sanitizeHarHeaders(params.response?.headers);
            if (params.timestamp && harRec.startMono) {
              harRec.durationMs = Math.max(0, Math.round((params.timestamp - harRec.startMono) * 1000));
            }
          }
        } else if (method === 'Network.loadingFinished') {
          const rec = state.netMap.get(params.requestId);
          if (rec) {
            if (params.timestamp && rec.startMono) {
              rec.durationMs = Math.max(0, Math.round((params.timestamp - rec.startMono) * 1000));
            }
            if (typeof params.encodedDataLength === 'number' && params.encodedDataLength >= 0) {
              rec.sizeBytes = Math.round(params.encodedDataLength);
            }
          }
          const har = state.harSession;
          const harRec = har?.map.get(params.requestId);
          if (har && harRec) {
            if (params.timestamp && harRec.startMono) {
              harRec.durationMs = Math.max(0, Math.round((params.timestamp - harRec.startMono) * 1000));
            }
            if (typeof params.encodedDataLength === 'number' && params.encodedDataLength >= 0) {
              harRec.sizeBytes = Math.round(params.encodedDataLength);
            }
            // 在 loadingFinished 立刻拉取响应体，防止后续页面跳转（如 SSO 跳业务页）把 CDP 内存缓冲区淘汰
            if (harRec.mimeType && BINARY_MIME_RE.test(harRec.mimeType)) {
              harRec.responseBody = `[binary response: ${harRec.mimeType}${harRec.sizeBytes !== undefined ? `, ${harRec.sizeBytes} bytes` : ''}]`;
            } else if (state.attached && wc.debugger) {
              const p = Promise.resolve()
                .then(() => wc.debugger.sendCommand('Network.getResponseBody', { requestId: params.requestId }))
                .then((resBody) => {
                  const raw = resBody.base64Encoded
                    ? Buffer.from(resBody.body || '', 'base64').toString('utf-8')
                    : String(resBody.body || '');
                  harRec.responseBody = raw.length > MAX_HAR_BODY_CHARS
                    ? raw.slice(0, MAX_HAR_BODY_CHARS) + `\n…[已截断，共 ${raw.length} 字符]`
                    : raw;
                })
                .catch(() => { /* 响应体为空或已被回收 */ })
                .finally(() => { har.pendingBodies.delete(p); });
              har.pendingBodies.add(p);
            }
          }
        } else if (method === 'Network.loadingFailed') {
          const rec = state.netMap.get(params.requestId);
          if (rec) {
            rec.failed = true;
            rec.errorText = params.errorText || 'failed';
            if (params.timestamp && rec.startMono) {
              rec.durationMs = Math.max(0, Math.round((params.timestamp - rec.startMono) * 1000));
            }
          }
          const harRec = state.harSession?.map.get(params.requestId);
          if (harRec) {
            harRec.failed = true;
            harRec.errorText = params.errorText || 'failed';
            if (params.timestamp && harRec.startMono) {
              harRec.durationMs = Math.max(0, Math.round((params.timestamp - harRec.startMono) * 1000));
            }
          }
        } else if (method === 'Runtime.consoleAPICalled') {
          const topFrame = params.stackTrace?.callFrames?.[0];
          state.console.push({
            level: normalizeConsoleLevel(params.type),
            text: formatRemoteArgs(params.args).slice(0, 2000),
            ...(topFrame?.url ? { url: topFrame.url, line: (topFrame.lineNumber || 0) + 1 } : {}),
            ts: Date.now(),
          });
          if (state.console.length > MAX_CONSOLE_RECORDS) state.console.shift();
        } else if (method === 'Runtime.exceptionThrown') {
          const d = params.exceptionDetails || {};
          const msg = d.exception?.description || d.text || 'Uncaught exception';
          const frames = Array.isArray(d.stackTrace?.callFrames)
            ? d.stackTrace.callFrames.slice(0, 5).map((f) => `${f.functionName || '(anonymous)'}@${f.url || ''}:${(f.lineNumber || 0) + 1}`)
            : [];
          state.console.push({
            level: 'error',
            text: String(msg).slice(0, 2000),
            ...(d.url ? { url: d.url } : {}),
            ...(typeof d.lineNumber === 'number' ? { line: d.lineNumber + 1 } : {}),
            ...(frames.length ? { stack: frames } : {}),
            ts: Date.now(),
          });
          if (state.console.length > MAX_CONSOLE_RECORDS) state.console.shift();
        } else if (method === 'Fetch.requestPaused') {
          void handleRequestPaused(state, params);
        } else if (method === 'Log.entryAdded') {
          const e = params.entry || {};
          state.console.push({
            level: normalizeConsoleLevel(e.level || 'info'),
            text: String(e.text || '').slice(0, 2000),
            ...(e.url ? { url: e.url } : {}),
            ...(typeof e.lineNumber === 'number' ? { line: e.lineNumber + 1 } : {}),
            ts: Date.now(),
          });
          if (state.console.length > MAX_CONSOLE_RECORDS) state.console.shift();
        }
      });

      wc.debugger.on('detach', () => {
        state.attached = false;
        state.intercept.fetchActive = false;
        state.intercept.paused.clear();
        emitInterceptState(state);
      });
    }

    if (!ensureDebuggerAttached(state)) {
      console.warn('[paw] webview debugger 挂载失败：webview id =', id);
    }

    wc.on('destroyed', () => {
      for (const cw of proxyWindows) {
        try { if (typeof cw.isDestroyed !== 'function' || !cw.isDestroyed()) cw.destroy(); } catch { /* ignore */ }
      }
      proxyWindows.clear();
      state.intercept.paused.clear();
      views.delete(id);
      const hiddenEntry = hiddenWindows.get(id);
      if (hiddenEntry) {
        if (hiddenEntry.idleTimer) clearTimeout(hiddenEntry.idleTimer);
        hiddenWindows.delete(id);
        if (hiddenEntry.ownerId && ownerHiddenTabs.get(hiddenEntry.ownerId) === id) {
          ownerHiddenTabs.delete(hiddenEntry.ownerId);
        }
      }
      if (lastActiveId === id) {
        const visibleIds = Array.from(views.entries()).filter(([, v]) => !v.hidden).map(([k]) => k);
        lastActiveId = visibleIds.length ? visibleIds[visibleIds.length - 1] : null;
      }
    });
  }

  function destroyHiddenWindow(tabId) {
    const entry = hiddenWindows.get(tabId);
    if (!entry) return false;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    hiddenWindows.delete(tabId);
    if (entry.ownerId && ownerHiddenTabs.get(entry.ownerId) === tabId) {
      ownerHiddenTabs.delete(entry.ownerId);
    }
    views.delete(tabId);
    try {
      if (entry.win && (typeof entry.win.isDestroyed !== 'function' || !entry.win.isDestroyed())) {
        if (typeof entry.win.destroy === 'function') entry.win.destroy();
        else if (typeof entry.win.close === 'function') entry.win.close();
      }
    } catch { /* ignore */ }
    return true;
  }

  function touchHiddenWindow(tabId) {
    const entry = hiddenWindows.get(tabId);
    if (!entry) return;
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      destroyHiddenWindow(tabId);
    }, hiddenIdleMs);
    if (typeof entry.idleTimer.unref === 'function') entry.idleTimer.unref();
  }

  function closeAllHiddenWindows() {
    const ids = Array.from(hiddenWindows.keys());
    const closed = [];
    for (const id of ids) {
      if (destroyHiddenWindow(id)) closed.push(id);
    }
    return closed;
  }

  async function loadUrlWithTimeout(wc, url, waitMs) {
    let timer;
    try {
      await Promise.race([
        Promise.resolve(wc.loadURL(url)).catch((err) => {
          // 客户端重定向（meta refresh / location.replace）时 Electron 会抛 ERR_ABORTED (-3)，属于正常导航
          const code = err && (err.code || err.errno);
          if (code === 'ERR_ABORTED' || code === -3) return;
          throw err;
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`静默浏览器加载超时（>${Math.round(waitMs / 1000)}s）：${url}`)), waitMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() === 'webview') {
      attachWebview(wc);
    }
  });

  function resolveView(tabId, ownerId) {
    if (tabId !== undefined && tabId !== null) {
      const hit = views.get(Number(tabId));
      if (hit && !hit.wc.isDestroyed()) {
        if (hit.hidden) touchHiddenWindow(hit.wc.id);
        return hit;
      }
    }
    // 子代理或静默上下文未显式传 tab_id 时，优先绑定到自己名下的静默 CDP 窗口，杜绝串到用户可见标签页或其它并发子代理
    if (typeof ownerId === 'string' && ownerId.trim()) {
      const ownedTabId = ownerHiddenTabs.get(ownerId.trim());
      if (ownedTabId !== undefined) {
        const hit = views.get(ownedTabId);
        if (hit && !hit.wc.isDestroyed()) {
          touchHiddenWindow(ownedTabId);
          return hit;
        }
        ownerHiddenTabs.delete(ownerId.trim());
      }
    }
    if (lastActiveId !== null) {
      const hit = views.get(lastActiveId);
      if (hit && !hit.wc.isDestroyed() && !hit.hidden) return hit;
    }
    for (const v of views.values()) {
      if (!v.wc.isDestroyed() && !v.hidden) return v;
    }
    return null;
  }

  function listTabsSummary(ownerId, includeTabId) {
    const tabs = [];
    for (const [id, v] of views.entries()) {
      if (v.wc.isDestroyed()) continue;
      if (v.hidden && id !== includeTabId && (!ownerId || v.ownerId !== ownerId)) continue;
      tabs.push({
        id,
        url: v.wc.getURL(),
        title: v.wc.getTitle(),
        active: id === lastActiveId,
        ...(v.hidden ? { hidden: true } : {}),
        networkCount: v.network.length,
        consoleCount: v.console.length,
      });
    }
    return tabs;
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

  async function captureViewScreenshot(view, opts = {}) {
    const format = String(opts.format || 'png').toLowerCase() === 'jpeg' ? 'jpeg' : 'png';
    const quality = format === 'jpeg' ? Math.min(100, Math.max(10, Number(opts.quality) || 82)) : undefined;
    const fullPage = opts.full_page === true;
    const ref = opts.ref !== undefined && opts.ref !== null ? Number(opts.ref) : null;
    const selector = typeof opts.selector === 'string' && opts.selector.trim() ? opts.selector.trim() : null;
    const rawClip = opts.clip && typeof opts.clip === 'object' ? opts.clip : null;
    const explicitClip = rawClip
      && Number.isFinite(Number(rawClip.width)) && Number(rawClip.width) > 0
      && Number.isFinite(Number(rawClip.height)) && Number(rawClip.height) > 0
      ? {
          x: Math.max(0, Number(rawClip.x) || 0),
          y: Math.max(0, Number(rawClip.y) || 0),
          width: Math.max(1, Math.round(Number(rawClip.width))),
          height: Math.max(1, Math.round(Number(rawClip.height))),
          scale: 1,
        }
      : null;

    const dir = path.join(os.tmpdir(), 'paw-browser-shots');
    fs.mkdirSync(dir, { recursive: true });
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const screenshotPath = path.join(dir, `shot-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`);

    // 元素截图、裁剪区域截图或整页截图优先走 CDP Page.captureScreenshot（支持 clip 与 captureBeyondViewport）
    if ((ref !== null || selector || explicitClip || fullPage) && ensureDebuggerAttached(view)) {
      let clip;
      let width;
      let height;
      if (explicitClip) {
        clip = explicitClip;
        width = explicitClip.width;
        height = explicitClip.height;
      } else if (ref !== null || selector) {
        const rect = await execSafePageScript(view.wc, wrapSafePageScript(`
          ${DOM_TRAVERSAL_HELPER}
          const hit = findTarget(${JSON.stringify(ref)}, ${JSON.stringify(selector)});
          if (!hit) throw new Error('找不到截图目标元素（请先调 browser_snapshot 获取最新 ref 或检查 selector）');
          hit.el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = hit.el.getBoundingClientRect();
          let offsetX = 0;
          let offsetY = 0;
          if (hit.iframeEl) {
            const fr = hit.iframeEl.getBoundingClientRect();
            offsetX = fr.left;
            offsetY = fr.top;
          }
          return {
            x: Math.max(0, Math.floor(r.left + offsetX + window.scrollX)),
            y: Math.max(0, Math.floor(r.top + offsetY + window.scrollY)),
            width: Math.max(1, Math.ceil(r.width)),
            height: Math.max(1, Math.ceil(r.height)),
            dpr: window.devicePixelRatio || 1,
          };
        `));
        clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
        width = rect.width;
        height = rect.height;
      } else if (fullPage) {
        const metrics = await view.wc.executeJavaScript(`(() => {
          const se = document.scrollingElement || document.documentElement || document.body;
          return {
            width: Math.max(window.innerWidth || 0, se?.scrollWidth || 0, 1),
            height: Math.min(${MAX_FULL_PAGE_HEIGHT}, Math.max(window.innerHeight || 0, se?.scrollHeight || 0, 1)),
          };
        })()`, true);
        clip = { x: 0, y: 0, width: Math.ceil(metrics.width), height: Math.ceil(metrics.height), scale: 1 };
        width = clip.width;
        height = clip.height;
      }

      const cdpParams = {
        format,
        ...(quality !== undefined ? { quality } : {}),
        ...(clip ? { clip } : {}),
        captureBeyondViewport: true,
        fromSurface: true,
      };
      const res = await view.wc.debugger.sendCommand('Page.captureScreenshot', cdpParams);
      const buf = Buffer.from(res.data || '', 'base64');
      fs.writeFileSync(screenshotPath, buf);
      pruneOldScreenshots(dir);
      return {
        screenshotPath,
        format,
        ...(fullPage ? { fullPage: true } : {}),
        ...(ref !== null || selector ? { elementShot: true } : {}),
        ...(width && height ? { width, height } : {}),
        sizeBytes: buf.length,
      };
    }

    // 默认视口截图走 Electron 原生 capturePage（无需额外 CDP 往返）
    let img = await view.wc.capturePage();
    const rawSize = typeof img.getSize === 'function' ? img.getSize() : undefined;
    const isCustomViewport = Boolean(opts.width && opts.height);
    if (!isCustomViewport && rawSize && rawSize.width > MAX_DEFAULT_VIEWPORT_SHOT_WIDTH && typeof img.resize === 'function') {
      img = img.resize({ width: MAX_DEFAULT_VIEWPORT_SHOT_WIDTH, quality: 'good' });
    }
    const buf = format === 'jpeg' && typeof img.toJPEG === 'function'
      ? img.toJPEG(quality || 82)
      : img.toPNG();
    const size = typeof img.getSize === 'function' ? img.getSize() : rawSize;
    fs.writeFileSync(screenshotPath, buf);
    pruneOldScreenshots(dir);
    return {
      screenshotPath,
      format,
      ...(size && size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : {}),
      sizeBytes: buf.length,
    };
  }

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const urlPath = (req.url || '/').split('?')[0];

    try {
      if (req.method === 'GET' && urlPath === '/tabs') {
        return sendJson(res, 200, { tabs: listTabsSummary() });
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

      // 隐藏窗口渲染本地腾讯文档 editor_sdk 预览页并输出 PNG，供无 LibreOffice 机器做视觉核验。
      // 不依赖用户打开内置浏览器标签页；仅放行本机回环 /static/ URL，杜绝 SSRF。
      if (req.method === 'POST' && urlPath === '/render-office') {
        if (!onRenderOffice) {
          return sendJson(res, 501, { error: 'Desktop office render handler not configured' });
        }
        if (!isLocalOfficePreviewUrl(body.url)) {
          return sendJson(res, 400, { error: '仅允许渲染本地 editor_sdk 预览 URL（http://127.0.0.1:<port>/static/...）' });
        }
        const outdir = typeof body.outdir === 'string' && body.outdir.trim() ? body.outdir.trim() : '';
        if (!outdir) {
          return sendJson(res, 400, { error: '缺少 outdir' });
        }
        const result = await onRenderOffice({
          url: body.url,
          outdir,
          maxPages: Math.min(20, Math.max(1, Number(body.maxPages) || 6)),
          waitMs: Math.min(30_000, Math.max(1500, Number(body.waitMs) || 12_000)),
          width: Math.min(2400, Math.max(640, Number(body.width) || 1280)),
          height: Math.min(2400, Math.max(480, Number(body.height) || 960)),
        });
        return sendJson(res, 200, result);
      }

      // 静默 CDP 浏览器窗口：供子代理（及 background=true 调用）在不打开/不抢占右侧面板的前提下
      // 同步加载目标 URL 并返回真实 tabId，后续所有 browser_* 命令直接按 tab_id 或 owner_id 隔离执行。
      if (req.method === 'POST' && urlPath === '/open') {
        if (!createHiddenWindow) {
          return sendJson(res, 501, { error: '桌面端未配置静默浏览器窗口能力' });
        }
        const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
        if (!/^https?:\/\//i.test(targetUrl)) {
          return sendJson(res, 400, { error: '静默浏览器仅支持 http(s) 地址' });
        }
        const partition = typeof body.partition === 'string' && body.partition.trim() ? body.partition.trim() : undefined;
        const ownerId = typeof body.owner_id === 'string' && body.owner_id.trim() ? body.owner_id.trim() : undefined;
        const width = Math.min(2400, Math.max(320, Math.round(Number(body.width) || 1280)));
        const height = Math.min(2400, Math.max(320, Math.round(Number(body.height) || 900)));
        const waitMs = Math.min(25_000, Math.max(1000, Number(body.wait_ms) || 15_000));

        let reusedId = null;
        if (body.tab_id !== undefined && body.tab_id !== null && hiddenWindows.has(Number(body.tab_id))) {
          const existing = hiddenWindows.get(Number(body.tab_id));
          if (existing && !existing.wc.isDestroyed() && existing.partition === partition) {
            reusedId = Number(body.tab_id);
          }
        } else if (ownerId && ownerHiddenTabs.has(ownerId)) {
          const existingId = ownerHiddenTabs.get(ownerId);
          const existing = hiddenWindows.get(existingId);
          if (existing && !existing.wc.isDestroyed()) {
            if (existing.partition === partition) {
              reusedId = existingId;
            } else {
              // 切换了不同的 SSO/cookie partition：必须重建隐藏窗口才能生效
              destroyHiddenWindow(existingId);
            }
          } else {
            ownerHiddenTabs.delete(ownerId);
          }
        }

        let targetWc;
        if (reusedId !== null) {
          const entry = hiddenWindows.get(reusedId);
          targetWc = entry.wc;
          touchHiddenWindow(reusedId);
        } else {
          while (hiddenWindows.size >= maxHiddenWindows) {
            let oldestId = null;
            let oldestAt = Infinity;
            for (const [hid, hent] of hiddenWindows.entries()) {
              if (hent.lastUsedAt < oldestAt) {
                oldestAt = hent.lastUsedAt;
                oldestId = hid;
              }
            }
            if (oldestId === null) break;
            destroyHiddenWindow(oldestId);
          }
          const hWin = createHiddenWindow({ width, height, partition });
          if (!hWin || !hWin.webContents) {
            return sendJson(res, 500, { error: '创建静默浏览器窗口失败' });
          }
          targetWc = hWin.webContents;
          attachWebview(targetWc, { hidden: true, ownerId });
          hiddenWindows.set(targetWc.id, {
            win: hWin,
            wc: targetWc,
            ownerId,
            partition,
            lastUsedAt: Date.now(),
            idleTimer: null,
          });
          if (ownerId) ownerHiddenTabs.set(ownerId, targetWc.id);
          touchHiddenWindow(targetWc.id);
        }

        try {
          await loadUrlWithTimeout(targetWc, targetUrl, waitMs);
        } catch (err) {
          // 首次新建即加载失败时立即释放窗口，避免残留空窗
          if (reusedId === null) destroyHiddenWindow(targetWc.id);
          throw err;
        }
        touchHiddenWindow(targetWc.id);
        return sendJson(res, 200, {
          ok: true,
          tabId: targetWc.id,
          url: (typeof targetWc.getURL === 'function' && targetWc.getURL()) || targetUrl,
          title: (typeof targetWc.getTitle === 'function' && targetWc.getTitle()) || '',
          hidden: true,
          reused: reusedId !== null,
        });
      }

      // 回收静默 CDP 窗口（只允许关闭隐藏窗口，绝不误关用户可见的内置浏览器标签页）
      if (req.method === 'POST' && urlPath === '/close') {
        const closed = [];
        if (body.all === true) {
          closed.push(...closeAllHiddenWindows());
        } else {
          if (body.tab_id !== undefined && body.tab_id !== null) {
            const tid = Number(body.tab_id);
            if (destroyHiddenWindow(tid)) closed.push(tid);
          }
          if (typeof body.owner_id === 'string' && body.owner_id.trim()) {
            const oid = body.owner_id.trim();
            const tid = ownerHiddenTabs.get(oid);
            if (tid !== undefined && destroyHiddenWindow(tid)) closed.push(tid);
            for (const [hid, hent] of Array.from(hiddenWindows.entries())) {
              if (hent.ownerId === oid && destroyHiddenWindow(hid)) closed.push(hid);
            }
          }
        }
        return sendJson(res, 200, { ok: true, closed });
      }

      const ownerId = typeof body.owner_id === 'string' && body.owner_id.trim() ? body.owner_id.trim() : undefined;
      const view = resolveView(body.tab_id, ownerId);
      if (!view) {
        return sendJson(res, 404, { error: '当前没有打开的内置浏览器标签页：请先调用 open_browser 打开页面' });
      }

      if (urlPath === '/snapshot') {
        const selector = typeof body.selector === 'string' && body.selector.trim() ? body.selector.trim() : undefined;
        const maxElements = Math.min(200, Math.max(1, Number(body.max_elements) || 80));
        const maxTextChars = Math.min(12_000, Math.max(200, Number(body.max_text_chars) || 4000));
        const snap = await execSafePageScript(
          view.wc,
          wrapSafePageScript(`return (${buildSnapshotScript({ selector, maxElements, maxTextChars })});`),
        );
        let shot;
        if (body.screenshot === true) {
          shot = await captureViewScreenshot(view, body);
        }
        const tabs = listTabsSummary(ownerId, view.wc.id);
        return sendJson(res, 200, {
          tabId: view.wc.id,
          ...(view.hidden ? { hidden: true } : {}),
          ...(tabs.length > 1 ? { tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active, ...(t.hidden ? { hidden: true } : {}) })) } : {}),
          ...snap,
          ...(shot || {}),
        });
      }

      if (urlPath === '/screenshot') {
        const hasTempViewport = Number(body.width) > 0 && Number(body.height) > 0;
        if (hasTempViewport) {
          if (!ensureDebuggerAttached(view)) {
            return sendJson(res, 500, { error: '浏览器调试器未挂载，无法模拟视口尺寸' });
          }
          const width = Math.min(3840, Math.max(200, Math.round(Number(body.width))));
          const height = Math.min(3840, Math.max(200, Math.round(Number(body.height))));
          const mobile = typeof body.mobile === 'boolean' ? body.mobile : width <= 500;
          const deviceScaleFactor = Math.min(3, Math.max(1, Number(body.device_scale_factor) || (mobile ? 2 : 1)));
          await view.wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor,
            mobile,
          });
          await new Promise((r) => setTimeout(r, 80));
        }
        try {
          const shot = await captureViewScreenshot(view, body);
          return sendJson(res, 200, {
            tabId: view.wc.id,
            url: view.wc.getURL(),
            title: view.wc.getTitle(),
            ...shot,
          });
        } finally {
          if (hasTempViewport && view.attached && view.wc.debugger) {
            if (view.viewportOverride) {
              await view.wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', view.viewportOverride).catch(() => {});
            } else {
              await view.wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
            }
          }
        }
      }

      if (urlPath === '/act') {
        const executeSingleAct = async (actBody) => {
          const action = String(actBody.action || '');
          const hasCoords = Number.isFinite(Number(actBody.x)) && Number.isFinite(Number(actBody.y));
          const cx = hasCoords ? Math.max(0, Number(actBody.x)) : 0;
          const cy = hasCoords ? Math.max(0, Number(actBody.y)) : 0;

          // 坐标级拖拽（Canvas / 滑块 / 自定义控件），最多 256 个插值点
          if (action === 'drag') {
            if (!ensureDebuggerAttached(view)) {
              return { status: 500, data: { error: '浏览器调试器未挂载，无法执行拖拽操作' } };
            }
            const fromX = Number(actBody.from_x);
            const fromY = Number(actBody.from_y);
            const toX = Number(actBody.to_x);
            const toY = Number(actBody.to_y);
            if (![fromX, fromY, toX, toY].every(Number.isFinite)) {
              return { status: 400, data: { error: 'drag 需要有效的 from_x / from_y / to_x / to_y 坐标' } };
            }
            const steps = Math.min(256, Math.max(1, Math.round(Number(actBody.drag_steps ?? actBody.steps) || 12)));
            const dbg = view.wc.debugger;
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromX, y: fromY });
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: fromX, y: fromY, button: 'left', clickCount: 1 });
            for (let i = 1; i <= steps; i++) {
              const t = i / steps;
              await dbg.sendCommand('Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: fromX + (toX - fromX) * t,
                y: fromY + (toY - fromY) * t,
                button: 'left',
              });
            }
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toX, y: toY, button: 'left', clickCount: 1 });
            return { status: 200, data: { ok: true, action: 'drag', via: 'cdp', from: [fromX, fromY], to: [toX, toY], steps, url: view.wc.getURL() } };
          }

          // 坐标级点击 / 双击 / 悬停 / 滚轮（无 ref/selector 时走 CDP 真实输入事件，适配 Canvas/SVG）
          if (hasCoords && actBody.ref === undefined && !actBody.selector
            && (action === 'click' || action === 'double_click' || action === 'hover' || action === 'scroll')) {
            if (!ensureDebuggerAttached(view)) {
              return { status: 500, data: { error: '浏览器调试器未挂载，无法执行坐标操作' } };
            }
            const dbg = view.wc.debugger;
            if (action === 'hover') {
              await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
              return { status: 200, data: { ok: true, action, via: 'cdp', x: cx, y: cy, url: view.wc.getURL() } };
            }
            if (action === 'scroll') {
              const deltaX = Number(actBody.delta_x) || 0;
              const deltaY = Number(actBody.delta_y ?? 400) || 0;
              await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX, deltaY });
              return { status: 200, data: { ok: true, action, via: 'cdp', x: cx, y: cy, deltaX, deltaY, url: view.wc.getURL() } };
            }
            const clickCount = action === 'double_click' ? 2 : 1;
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount });
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount });
            return { status: 200, data: { ok: true, action, via: 'cdp', x: cx, y: cy, clickCount, url: view.wc.getURL() } };
          }

          return null;
        };

        // 批量顺序执行动作（最多 50 步，大幅减少表单/多步流程的模型往返次数）
        if (String(body.action || '') === 'batch') {
          const steps = Array.isArray(body.steps) ? body.steps.slice(0, 50) : [];
          if (!steps.length) return sendJson(res, 400, { error: 'batch 需要非空的 steps 数组' });
          const stopOnError = body.stop_on_error !== false;
          const callLocalActFallback = async (step) => {
            const addr = server.address();
            const port = addr && typeof addr === 'object' ? addr.port : 0;
            const r = await fetch(`http://127.0.0.1:${port}/act`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({ ...step, tab_id: view.wc.id, ...(ownerId ? { owner_id: ownerId } : {}) }),
            });
            const d = await r.json().catch(() => ({}));
            return r.ok ? d : { ok: false, error: d.error || `HTTP ${r.status}` };
          };
          const results = [];
          for (let i = 0; i < steps.length; i++) {
            const step = steps[i] && typeof steps[i] === 'object' ? steps[i] : {};
            const stepAction = String(step.action || '');
            if (stepAction === 'batch') {
              results.push({ index: i, ok: false, error: '不支持嵌套 batch' });
              if (stopOnError) break;
              continue;
            }
            try {
              const cua = await executeSingleAct(step);
              if (cua) {
                results.push({ index: i, action: stepAction, ok: cua.status < 400, ...cua.data });
                if (cua.status >= 400 && stopOnError) break;
                continue;
              }
              const subRes = await callLocalActFallback(step);
              results.push({ index: i, action: stepAction, ...subRes });
              if (subRes.ok === false && stopOnError) break;
            } catch (err) {
              results.push({ index: i, action: stepAction, ok: false, error: err && err.message ? err.message : String(err) });
              if (stopOnError) break;
            }
          }
          const ok = results.every((r) => r.ok !== false);
          return sendJson(res, 200, { ok, executed: results.length, total: steps.length, results, url: view.wc.getURL() });
        }

        const directCua = await executeSingleAct(body);
        if (directCua) return sendJson(res, directCua.status, directCua.data);

        const action = String(body.action || '');
        if (action === 'viewport') {
          if (!ensureDebuggerAttached(view)) {
            return sendJson(res, 500, { error: '浏览器调试器未挂载，无法模拟视口尺寸' });
          }
          if (body.reset === true || (!body.width && !body.height)) {
            view.viewportOverride = null;
            await view.wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
            return sendJson(res, 200, { ok: true, reset: true, url: view.wc.getURL() });
          }
          const width = Math.min(3840, Math.max(200, Math.round(Number(body.width) || 390)));
          const height = Math.min(3840, Math.max(200, Math.round(Number(body.height) || 844)));
          const mobile = typeof body.mobile === 'boolean' ? body.mobile : width <= 500;
          const deviceScaleFactor = Math.min(3, Math.max(1, Number(body.device_scale_factor) || (mobile ? 2 : 1)));
          const metrics = { width, height, deviceScaleFactor, mobile };
          await view.wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', metrics);
          view.viewportOverride = metrics;
          await new Promise((r) => setTimeout(r, 60));
          return sendJson(res, 200, { ok: true, viewport: metrics, url: view.wc.getURL() });
        }
        if (action === 'navigate') {
          const targetUrl = String(body.url || '').trim();
          if (!/^https?:\/\//i.test(targetUrl)) {
            return sendJson(res, 400, { error: 'navigate 仅支持 http(s) 地址' });
          }
          await view.wc.loadURL(targetUrl);
          return sendJson(res, 200, { ok: true, url: view.wc.getURL(), title: view.wc.getTitle() });
        }
        if (action === 'back') {
          if (typeof view.wc.goBack === 'function') view.wc.goBack();
          return sendJson(res, 200, { ok: true, url: view.wc.getURL(), title: view.wc.getTitle() });
        }
        if (action === 'forward') {
          if (typeof view.wc.goForward === 'function') view.wc.goForward();
          return sendJson(res, 200, { ok: true, url: view.wc.getURL(), title: view.wc.getTitle() });
        }
        if (action === 'reload') {
          if (typeof view.wc.reload === 'function') view.wc.reload();
          return sendJson(res, 200, { ok: true, url: view.wc.getURL(), title: view.wc.getTitle() });
        }
        if (action === 'wait') {
          const waitSelector = typeof body.selector === 'string' && body.selector.trim() ? body.selector.trim() : '';
          const waitText = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : '';
          if (!waitSelector && !waitText) {
            const ms = Math.min(15_000, Math.max(100, Number(body.ms) || 1000));
            await new Promise((r) => setTimeout(r, ms));
            return sendJson(res, 200, { ok: true, waitedMs: ms, url: view.wc.getURL() });
          }
          // 条件等待：轮询直到 selector 可见或页面包含目标文本，避免固定 sleep 过慢或偶发失败
          const timeoutMs = Math.min(15_000, Math.max(200, Number(body.ms) || 5000));
          const startedAt = Date.now();
          let matched = false;
          while (Date.now() - startedAt < timeoutMs) {
            const hit = await view.wc.executeJavaScript(`(() => {
              ${DOM_TRAVERSAL_HELPER}
              const sel = ${JSON.stringify(waitSelector)};
              const txt = ${JSON.stringify(waitText)};
              if (sel) {
                const target = findTarget(null, sel);
                if (!target || !isElVisible(target.el)) return false;
              }
              if (txt) {
                const roots = collectRoots(document);
                let found = false;
                for (const r of roots) {
                  if (r.root !== r.doc) continue;
                  const t = r.doc.body?.innerText || '';
                  if (t.includes(txt)) { found = true; break; }
                }
                if (!found) return false;
              }
              return true;
            })()`, true);
            if (hit) {
              matched = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 200));
          }
          const waitedMs = Date.now() - startedAt;
          if (!matched) {
            return sendJson(res, 408, {
              error: `等待超时（${waitedMs}ms）：未出现${waitSelector ? `元素 ${waitSelector}` : ''}${waitText ? `文本「${waitText}」` : ''}`,
            });
          }
          return sendJson(res, 200, { ok: true, matched: true, waitedMs, url: view.wc.getURL() });
        }
        if (action === 'eval') {
          const script = String(body.script || '');
          if (!script.trim()) return sendJson(res, 400, { error: 'eval 缺少 script 参数' });
          const result = await execSafePageScript(view.wc, buildEvalScript(script));
          let safeResult = result;
          try {
            const serialized = JSON.stringify(result);
            if (serialized && serialized.length > MAX_EVAL_RESULT_CHARS) {
              safeResult = serialized.slice(0, MAX_EVAL_RESULT_CHARS) + `\n…[eval 返回值已截断，共 ${serialized.length} 字符]`;
            }
          } catch {
            safeResult = String(result);
          }
          return sendJson(res, 200, { ok: true, result: safeResult });
        }

        const ref = body.ref !== undefined && body.ref !== null ? Number(body.ref) : null;
        const selector = typeof body.selector === 'string' && body.selector.trim() ? body.selector.trim() : null;
        const text = typeof body.text === 'string' ? body.text : '';
        const key = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : 'Enter';
        const deltaY = body.delta_y !== undefined ? Number(body.delta_y) : 400;
        const deltaX = body.delta_x !== undefined ? Number(body.delta_x) : 0;
        const clear = body.clear !== false;
        const pressEnter = body.press_enter === true;

        if (action === 'press') {
          const combo = parseKeyCombo(key);
          // 先聚焦目标元素（若传了 ref/selector）
          if (ref !== null || selector) {
            await execSafePageScript(view.wc, wrapSafePageScript(`
              ${DOM_TRAVERSAL_HELPER}
              const hit = findTarget(${JSON.stringify(ref)}, ${JSON.stringify(selector)});
              if (!hit) throw new Error('找不到目标元素（请先调 browser_snapshot 获取最新 ref 或检查 selector）');
              hit.el.scrollIntoView({ block: 'center', inline: 'center' });
              hit.el.focus?.();
              return true;
            `));
          }
          // 优先通过 CDP Input.dispatchKeyEvent 触发真实浏览器键盘行为（如 Enter 提交、Escape 关闭弹窗、组合键）
          if (ensureDebuggerAttached(view)) {
            await view.wc.debugger.sendCommand('Input.dispatchKeyEvent', {
              type: combo.text ? 'keyDown' : 'rawKeyDown',
              key: combo.key,
              code: combo.code,
              windowsVirtualKeyCode: combo.keyCode,
              nativeVirtualKeyCode: combo.keyCode,
              modifiers: combo.cdpModifiers,
              ...(combo.text ? { text: combo.text, unmodifiedText: combo.text } : {}),
            });
            await view.wc.debugger.sendCommand('Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: combo.key,
              code: combo.code,
              windowsVirtualKeyCode: combo.keyCode,
              nativeVirtualKeyCode: combo.keyCode,
              modifiers: combo.cdpModifiers,
            });
            return sendJson(res, 200, { ok: true, key, via: 'cdp', url: view.wc.getURL() });
          }
          // 未挂载 debugger 时降级为带修饰键的 DOM KeyboardEvent
          const outcome = await view.wc.executeJavaScript(`(() => {
            const el = document.activeElement || document.body;
            const init = {
              key: ${JSON.stringify(combo.key)},
              code: ${JSON.stringify(combo.code)},
              keyCode: ${JSON.stringify(combo.keyCode)},
              ctrlKey: ${JSON.stringify(combo.mods.ctrl)},
              metaKey: ${JSON.stringify(combo.mods.meta)},
              altKey: ${JSON.stringify(combo.mods.alt)},
              shiftKey: ${JSON.stringify(combo.mods.shift)},
              bubbles: true,
              cancelable: true,
            };
            el.dispatchEvent(new KeyboardEvent('keydown', init));
            el.dispatchEvent(new KeyboardEvent('keyup', init));
            return { ok: true, key: ${JSON.stringify(key)}, via: 'dom' };
          })()`, true);
          return sendJson(res, 200, { ...outcome, url: view.wc.getURL() });
        }

        const js = `
          ${DOM_TRAVERSAL_HELPER}
          const ref = ${JSON.stringify(ref)};
          const selector = ${JSON.stringify(selector)};
          const action = ${JSON.stringify(action)};
          const text = ${JSON.stringify(text)};
          const deltaY = ${JSON.stringify(deltaY)};
          const deltaX = ${JSON.stringify(deltaX)};
          const clear = ${JSON.stringify(clear)};
          const pressEnter = ${JSON.stringify(pressEnter)};

          if (action === 'scroll') {
            if (ref !== null || selector) {
              const hit = findTarget(ref, selector);
              if (!hit) throw new Error('找不到滚动容器（请检查 ref 或 selector）');
              const el = hit.el;
              el.scrollBy({ top: deltaY, left: deltaX, behavior: 'instant' });
              return {
                ok: true,
                target: el.tagName.toLowerCase(),
                scrollX: Math.round(el.scrollLeft),
                scrollY: Math.round(el.scrollTop),
                scrollHeight: Math.round(el.scrollHeight),
                clientHeight: Math.round(el.clientHeight),
                atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 2,
              };
            }
            window.scrollBy({ top: deltaY, left: deltaX, behavior: 'instant' });
            const se = document.scrollingElement || document.documentElement || document.body;
            const sy = Math.round(window.scrollY || 0);
            const ch = Math.round(window.innerHeight || se?.clientHeight || 0);
            const sh = Math.round(se?.scrollHeight || 0);
            return {
              ok: true,
              scrollX: Math.round(window.scrollX || 0),
              scrollY: sy,
              scrollHeight: sh,
              clientHeight: ch,
              atBottom: sy + ch >= sh - 2,
            };
          }

          const hit = findTarget(ref, selector);
          if (!hit) {
            const frameCount = collectRoots(document).filter((r) => Boolean(r.frame)).length;
            const hint = frameCount > 0 ? ('（已穿透扫描 ' + frameCount + ' 个同源 iframe）') : '';
            throw new Error('找不到目标元素' + hint + '：' + (ref !== null ? ('ref=' + ref) : (selector || 'activeElement')) + '（请先调 browser_snapshot 获取最新 ref 或检查 selector）');
          }
          const el = hit.el;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const rect = el.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const mouseInit = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: el.ownerDocument?.defaultView || window };

          if (action === 'hover') {
            el.dispatchEvent(new MouseEvent('pointerover', mouseInit));
            el.dispatchEvent(new MouseEvent('mouseover', mouseInit));
            el.dispatchEvent(new MouseEvent('mouseenter', { ...mouseInit, bubbles: false }));
            el.dispatchEvent(new MouseEvent('mousemove', mouseInit));
            return { ok: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').slice(0, 60) };
          }
          if (action === 'click' || action === 'double_click') {
            el.focus?.();
            el.dispatchEvent(new MouseEvent('pointerdown', mouseInit));
            el.dispatchEvent(new MouseEvent('mousedown', mouseInit));
            el.dispatchEvent(new MouseEvent('pointerup', mouseInit));
            el.dispatchEvent(new MouseEvent('mouseup', mouseInit));
            el.click();
            if (action === 'double_click') {
              el.dispatchEvent(new MouseEvent('dblclick', { ...mouseInit, detail: 2 }));
            }
            return { ok: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').slice(0, 60) };
          }
          if (action === 'select') {
            if (el.tagName.toLowerCase() !== 'select') {
              throw new Error('select 仅适用于 <select> 下拉框（当前元素为 <' + el.tagName.toLowerCase() + '>）');
            }
            const opts = Array.from(el.options || []);
            const matched = opts.find((o) => o.value === text) || opts.find((o) => String(o.text || '').trim() === text) || opts.find((o) => String(o.text || '').includes(text));
            if (!matched) {
              throw new Error('下拉框中未找到匹配选项：' + text);
            }
            el.focus?.();
            el.value = matched.value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, tag: 'select', value: matched.value, label: String(matched.text || '').trim() };
          }
          if (action === 'set_value') {
            el.focus?.();
            const tag = el.tagName.toLowerCase();
            if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
              const nextChecked = text === 'true' || text === '1' || text === 'on' || text === 'checked';
              el.checked = nextChecked;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true, tag, type: el.type, checked: nextChecked };
            }
            if (tag === 'select') {
              const opts = Array.from(el.options || []);
              const matched = opts.find((o) => o.value === text) || opts.find((o) => String(o.text || '').trim() === text) || opts.find((o) => String(o.text || '').includes(text));
              if (!matched) throw new Error('下拉框中未找到匹配选项：' + text);
              el.value = matched.value;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true, tag, value: matched.value, label: String(matched.text || '').trim() };
            }
            if (el.isContentEditable) {
              el.innerText = text;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              return { ok: true, tag, length: text.length };
            }
            const proto = Object.getPrototypeOf(el);
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, text);
            else el.value = text;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, tag, value: String(el.value ?? '').slice(0, 120), length: text.length };
          }
          if (action === 'type') {
            el.focus?.();
            if (el.isContentEditable) {
              const next = clear ? text : ((el.innerText || '') + text);
              el.innerText = next;
              el.dispatchEvent(new Event('input', { bubbles: true }));
            } else {
              const prev = String(el.value || '');
              const next = clear ? text : (prev + text);
              const proto = Object.getPrototypeOf(el);
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, next);
              else el.value = next;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
            if (pressEnter) {
              const init = { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true };
              el.dispatchEvent(new KeyboardEvent('keydown', init));
              el.dispatchEvent(new KeyboardEvent('keyup', init));
              if (el.form && typeof el.form.requestSubmit === 'function') {
                try { el.form.requestSubmit(); } catch {}
              }
            }
            return { ok: true, tag: el.tagName.toLowerCase(), length: text.length, ...(pressEnter ? { submitted: true } : {}) };
          }
          throw new Error('不支持的 action：' + action);
        `;
        const outcome = await execSafePageScript(view.wc, wrapSafePageScript(js));
        return sendJson(res, 200, { ...outcome, url: view.wc.getURL() });
      }

      if (urlPath === '/network') {
        if (body.clear === true) {
          const cleared = view.network.length;
          view.network.length = 0;
          view.netMap.clear();
          return sendJson(res, 200, { tabId: view.wc.id, cleared, total: 0, items: [] });
        }
        const limit = Math.min(50, Math.max(1, Number(body.limit) || 20));
        const urlMatcher = compilePattern(body.url_pattern);
        const methodFilter = typeof body.method === 'string' && body.method.trim() ? body.method.trim().toUpperCase() : '';
        const statusFilter = typeof body.status === 'string' && body.status.trim() ? body.status.trim() : '';
        const reqId = typeof body.request_id === 'string' && body.request_id.trim() ? body.request_id.trim() : '';
        const includeBody = body.include_body === true || Boolean(reqId);

        let list = view.network;
        if (reqId) {
          list = list.filter((r) => r.requestId === reqId);
        } else {
          if (urlMatcher) list = list.filter((r) => urlMatcher(r.url));
          if (methodFilter) list = list.filter((r) => String(r.method).toUpperCase() === methodFilter);
          if (statusFilter) list = list.filter((r) => matchesStatusFilter(r, statusFilter));
        }
        const slice = list.slice(-limit);

        const items = [];
        let bodyFetched = 0;
        const canFetchBody = includeBody && ensureDebuggerAttached(view);
        for (const r of slice) {
          const item = {
            requestId: r.requestId,
            method: r.method,
            url: r.url,
            type: r.type,
            status: r.status,
            mimeType: r.mimeType,
            durationMs: r.durationMs,
            ...(r.sizeBytes !== undefined ? { sizeBytes: r.sizeBytes } : {}),
            ...(r.requestHeaders ? { requestHeaders: r.requestHeaders } : {}),
            ...(r.responseHeaders ? { responseHeaders: r.responseHeaders } : {}),
            ...(r.failed ? { failed: true, errorText: r.errorText } : {}),
            ...(r.postData ? { postData: r.postData } : {}),
          };
          if (canFetchBody && !r.failed && bodyFetched < 5) {
            if (r.mimeType && BINARY_MIME_RE.test(r.mimeType)) {
              item.responseBody = `[binary response: ${r.mimeType}${r.sizeBytes !== undefined ? `, ${r.sizeBytes} bytes` : ''}]`;
            } else {
              try {
                const resBody = await view.wc.debugger.sendCommand('Network.getResponseBody', { requestId: r.requestId });
                bodyFetched++;
                const raw = resBody.base64Encoded
                  ? Buffer.from(resBody.body || '', 'base64').toString('utf-8')
                  : String(resBody.body || '');
                item.responseBody = raw.length > MAX_BODY_CHARS
                  ? raw.slice(0, MAX_BODY_CHARS) + `\n…[已截断，共 ${raw.length} 字符]`
                  : raw;
              } catch { /* 响应体可能已被回收 */ }
            }
          }
          items.push(item);
        }
        return sendJson(res, 200, { tabId: view.wc.id, total: list.length, items });
      }

      if (urlPath === '/console') {
        if (body.clear === true) {
          const cleared = view.console.length;
          view.console.length = 0;
          return sendJson(res, 200, { tabId: view.wc.id, cleared, total: 0, counts: {}, items: [] });
        }
        const limit = Math.min(100, Math.max(1, Number(body.limit) || 40));
        const rawLvl = typeof body.level === 'string' && body.level.trim() && body.level.toLowerCase() !== 'all'
          ? normalizeConsoleLevel(body.level)
          : '';
        const textMatcher = compilePattern(body.pattern);

        const counts = {};
        for (const c of view.console) {
          const k = normalizeConsoleLevel(c.level);
          counts[k] = (counts[k] || 0) + 1;
        }

        let list = view.console;
        if (rawLvl) list = list.filter((c) => normalizeConsoleLevel(c.level) === rawLvl);
        if (textMatcher) list = list.filter((c) => textMatcher(c.text));
        return sendJson(res, 200, { tabId: view.wc.id, total: list.length, counts, items: list.slice(-limit) });
      }

      if (urlPath === '/intercept') {
        const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'state';
        const toHeadersText = (rawText, rawObj) => {
          if (typeof rawText === 'string') return rawText;
          if (rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)) {
            return Object.entries(rawObj)
              .filter(([k]) => String(k).trim())
              .map(([k, v]) => `${String(k).trim()}: ${String(v ?? '')}`)
              .join('\n');
          }
          return undefined;
        };
        const toBodyText = (rawBody) => {
          if (typeof rawBody === 'string') return rawBody;
          if (rawBody !== undefined && rawBody !== null && typeof rawBody === 'object') {
            return JSON.stringify(rawBody);
          }
          return undefined;
        };
        const tabId = view.wc.id;

        if (action === 'state') {
          return sendJson(res, 200, getInterceptState(tabId));
        }
        if (action === 'config') {
          const out = await setInterceptConfig(tabId, {
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body.stage === 'string' ? { stage: body.stage } : {}),
            ...(typeof (body.url_filter ?? body.urlFilter) === 'string' ? { urlFilter: body.url_filter ?? body.urlFilter } : {}),
          });
          return sendJson(res, out?.error ? 400 : 200, out);
        }
        if (action === 'set_rules') {
          const rawRules = Array.isArray(body.rules) ? body.rules : [];
          const normalizedRules = rawRules.map((r, idx) => ({
            id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `rule-${Date.now()}-${idx}`,
            name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : `规则 ${idx + 1}`,
            enabled: r.enabled !== false,
            method: typeof r.method === 'string' && r.method.trim() ? r.method.trim().toUpperCase() : 'ALL',
            urlPattern: String(r.urlPattern ?? r.url_pattern ?? '').trim(),
            action: r.action === 'modify_request' || r.action === 'modify_response' ? r.action : 'mock',
            ...(r.statusCode !== undefined || r.status_code !== undefined
              ? { statusCode: Number(r.statusCode ?? r.status_code) || 200 }
              : {}),
            bodyMode: r.bodyMode === 'replace' || r.body_mode === 'replace' ? 'replace' : 'json_patch',
            body: toBodyText(r.body) ?? '',
            ...(toHeadersText(r.headersText ?? r.headers_text, r.headers) !== undefined
              ? { headersText: toHeadersText(r.headersText ?? r.headers_text, r.headers) }
              : {}),
          }));
          const out = await setInterceptRules(tabId, normalizedRules);
          return sendJson(res, out?.error ? 400 : 200, out);
        }
        if (action === 'resolve') {
          const requestId = String(body.request_id ?? body.requestId ?? '').trim();
          if (!requestId) return sendJson(res, 400, { error: 'resolve 缺少 request_id' });
          const headersText = toHeadersText(body.headers_text ?? body.headersText, body.headers);
          const payloadBody = toBodyText(body.body);
          const out = await resolvePausedRequest(tabId, {
            requestId,
            action: body.resolve_action === 'drop' ? 'drop' : 'continue',
            ...(typeof body.url === 'string' ? { url: body.url } : {}),
            ...(typeof body.method === 'string' ? { method: body.method } : {}),
            ...(headersText !== undefined ? { headersText } : {}),
            ...(payloadBody !== undefined ? { body: payloadBody } : {}),
            ...(body.status_code !== undefined || body.statusCode !== undefined
              ? { statusCode: Number(body.status_code ?? body.statusCode) }
              : {}),
          });
          return sendJson(res, out?.error ? 400 : 200, out);
        }
        if (action === 'release_all') {
          return sendJson(res, 200, await releaseAllPaused(tabId));
        }
        if (action === 'list_requests') {
          return sendJson(res, 200, listRecentRequests(tabId, {
            filter: body.url_filter ?? body.filter ?? '',
            limit: body.limit,
            clear: body.clear === true,
          }));
        }
        if (action === 'request_detail') {
          const requestId = String(body.request_id ?? body.requestId ?? '').trim();
          if (!requestId) return sendJson(res, 400, { error: 'request_detail 缺少 request_id' });
          const out = await getRequestDetail(tabId, requestId);
          return sendJson(res, out?.error ? 404 : 200, out);
        }
        if (action === 'replay') {
          const targetUrl = String(body.url ?? '').trim();
          if (!targetUrl) return sendJson(res, 400, { error: 'replay 缺少 url' });
          const headersText = toHeadersText(body.headers_text ?? body.headersText, body.headers) ?? '';
          const payloadBody = toBodyText(body.body);
          const out = await replayRequest(tabId, {
            method: typeof body.method === 'string' && body.method.trim() ? body.method.trim().toUpperCase() : 'GET',
            url: targetUrl,
            headersText,
            ...(payloadBody !== undefined ? { body: payloadBody } : {}),
          });
          return sendJson(res, 200, out);
        }
        return sendJson(res, 400, { error: `不支持的 intercept action：${action}` });
      }

      return sendJson(res, 404, { error: `Unknown endpoint: ${urlPath}` });
    } catch (e) {
      return sendJson(res, 500, { error: (e && e.message) ? e.message : String(e) });
    }
  });

  let listenReady = null;
  const readyPromise = new Promise((resolve) => { listenReady = resolve; });

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return;
    const info = { url: `http://127.0.0.1:${addr.port}`, token, pid: process.pid };
    try {
      fs.mkdirSync(path.dirname(bridgeFile), { recursive: true });
      fs.writeFileSync(bridgeFile, JSON.stringify(info, null, 2), { encoding: 'utf-8', mode: 0o600 });
      // mode 只在新建文件时生效；文件已存在（上次异常退出残留）时必须显式 chmod，否则 token 可能对同机其他用户可读
      fs.chmodSync(bridgeFile, 0o600);
    } catch (e) {
      console.warn('[paw] 写入 browser-bridge.json 失败：', e && e.message ? e.message : e);
    }
    listenReady?.(info);
  });

  function startHar(tabId) {
    const view = resolveView(tabId);
    if (!view) return { error: '当前没有可录制的浏览器页面' };
    if (!ensureDebuggerAttached(view)) return { error: '浏览器调试器挂载失败，请刷新页面后重试' };
    view.harSession = {
      startedAt: Date.now(),
      pageUrl: view.wc.getURL() || '',
      pageTitle: view.wc.getTitle() || '',
      entries: [],
      map: new Map(),
      pendingBodies: new Set(),
    };
    return { ok: true, tabId: view.wc.id };
  }

  function getHarStatus(tabId) {
    const view = resolveView(tabId);
    if (!view || !view.harSession) return { recording: false, count: 0, tabId: view?.wc.id ?? null };
    return { recording: true, count: view.harSession.entries.length, tabId: view.wc.id };
  }

  function cancelHar(tabId) {
    const view = resolveView(tabId);
    if (view) view.harSession = null;
    return { ok: true };
  }

  async function stopHar(tabId) {
    const view = resolveView(tabId);
    if (!view || !view.harSession) return { error: '当前未在录制 HAR' };
    const session = view.harSession;
    view.harSession = null;
    if (session.pendingBodies.size > 0) {
      await Promise.race([
        Promise.allSettled([...session.pendingBodies]),
        new Promise((r) => setTimeout(r, 600)),
      ]);
    }
    if (!session.entries.length) {
      return { ok: true, empty: true, entryCount: 0 };
    }
    const harDoc = buildHarDocument(session);
    const jsonStr = JSON.stringify(harDoc, null, 2);
    const fileName = makeHarFilename(session.pageUrl || session.entries[0]?.url || '', session.startedAt);
    fs.mkdirSync(harDir, { recursive: true });
    const filePath = path.join(harDir, fileName);
    fs.writeFileSync(filePath, jsonStr, 'utf-8');
    pruneHarFiles(harDir);
    return {
      ok: true,
      path: filePath,
      name: fileName,
      content: jsonStr.slice(0, MAX_HAR_CONTENT_CHARS),
      truncated: jsonStr.length > MAX_HAR_CONTENT_CHARS,
      size: Buffer.byteLength(jsonStr, 'utf-8'),
      entryCount: session.entries.length,
    };
  }

  function getInterceptState(tabId) {
    return serializeInterceptState(resolveView(tabId));
  }

  async function setInterceptConfig(tabId, cfg = {}) {
    const view = resolveView(tabId);
    if (!view) return { error: '当前没有可拦截的浏览器页面' };
    if (typeof cfg.enabled === 'boolean') view.intercept.enabled = cfg.enabled;
    if (cfg.stage === 'request' || cfg.stage === 'response' || cfg.stage === 'both') {
      view.intercept.stage = cfg.stage;
    }
    if (typeof cfg.urlFilter === 'string') view.intercept.urlFilter = cfg.urlFilter;
    if (!view.intercept.enabled) {
      await releaseAllPausedForState(view);
    }
    await syncFetchDomain(view);
    const out = serializeInterceptState(view);
    emitInterceptState(view);
    return out;
  }

  async function setInterceptRules(tabId, rules) {
    const view = resolveView(tabId);
    if (!view) return { error: '当前没有可配置的浏览器页面' };
    view.intercept.rules = Array.isArray(rules) ? rules : [];
    await syncFetchDomain(view);
    const out = serializeInterceptState(view);
    emitInterceptState(view);
    return out;
  }

  async function resolvePausedRequest(tabId, payload = {}) {
    const view = resolveView(tabId);
    if (!view) return { error: '浏览器页面已关闭' };
    const reqId = payload.requestId;
    const item = view.intercept.paused.get(reqId);
    if (!item) return serializeInterceptState(view);
    view.intercept.paused.delete(reqId);

    try {
      if (payload.action === 'drop') {
        await view.wc.debugger.sendCommand('Fetch.failRequest', { requestId: reqId, errorReason: 'Aborted' });
      } else if (item.stage === 'request') {
        const cmdParams = { requestId: reqId };
        if (typeof payload.url === 'string' && payload.url.trim()) cmdParams.url = payload.url.trim();
        if (typeof payload.method === 'string' && payload.method.trim()) cmdParams.method = payload.method.trim().toUpperCase();
        if (typeof payload.headersText === 'string') {
          const parsed = parseHeaderLines(payload.headersText);
          if (parsed.length) cmdParams.headers = parsed;
        }
        if (typeof payload.body === 'string' && (payload.body !== item.body || payload.body.length > 0)) {
          cmdParams.postData = Buffer.from(payload.body, 'utf-8').toString('base64');
        }
        await view.wc.debugger.sendCommand('Fetch.continueRequest', cmdParams);
      } else {
        // 响应阶段：未修改时走 continueResponse 零开销放行；修改后走 fulfillRequest 并剥离长度/编码头
        const nextCode = Number(payload.statusCode) || item.statusCode || 200;
        const nextHeadersText = typeof payload.headersText === 'string' ? payload.headersText : item.headersText;
        const nextBody = typeof payload.body === 'string' ? payload.body : item.body;
        const changed = nextCode !== item.statusCode || nextHeadersText !== item.headersText || nextBody !== item.body;
        if (changed) {
          const headers = mergeHeaderEntries([], nextHeadersText, true);
          await view.wc.debugger.sendCommand('Fetch.fulfillRequest', {
            requestId: reqId,
            responseCode: nextCode,
            responseHeaders: headers,
            body: Buffer.from(nextBody, 'utf-8').toString('base64'),
          });
        } else {
          await view.wc.debugger.sendCommand('Fetch.continueResponse', { requestId: reqId });
        }
      }
    } catch { /* 请求可能已被页面取消 */ }

    const out = serializeInterceptState(view);
    emitInterceptState(view);
    return out;
  }

  async function releaseAllPaused(tabId) {
    const view = resolveView(tabId);
    if (!view) return serializeInterceptState(null);
    await releaseAllPausedForState(view);
    return serializeInterceptState(view);
  }

  function listRecentRequests(tabId, opts = {}) {
    const view = resolveView(tabId);
    if (!view) return { tabId: null, items: [] };
    if (opts.clear === true) {
      view.network.length = 0;
      view.netMap.clear();
      return { tabId: view.wc.id, items: [] };
    }
    const filter = typeof opts.filter === 'string' ? opts.filter.trim() : '';
    const limit = Math.min(100, Math.max(1, Number(opts.limit) || 50));
    const list = view.network
      .filter((r) => (r.type === 'XHR' || r.type === 'Fetch') && matchesUrlFilter(filter, r.url))
      .slice(-limit)
      .reverse()
      .map((r) => ({
        requestId: r.requestId,
        method: r.method,
        url: r.url,
        status: r.status,
        mimeType: r.mimeType,
        durationMs: r.durationMs,
        sizeBytes: r.sizeBytes,
        failed: r.failed,
        errorText: r.errorText,
        ts: r.ts,
      }));
    return { tabId: view.wc.id, items: list };
  }

  async function getRequestDetail(tabId, requestId) {
    const view = resolveView(tabId);
    if (!view) return { error: '浏览器页面已关闭' };
    const r = view.netMap.get(requestId);
    if (!r) return { error: '未找到该请求记录' };
    let responseBody = '';
    if (!r.failed && ensureDebuggerAttached(view)) {
      if (r.mimeType && BINARY_MIME_RE.test(r.mimeType)) {
        responseBody = `[binary response: ${r.mimeType}${r.sizeBytes !== undefined ? `, ${r.sizeBytes} bytes` : ''}]`;
      } else {
        try {
          const resBody = await view.wc.debugger.sendCommand('Network.getResponseBody', { requestId: r.requestId });
          responseBody = resBody.base64Encoded
            ? Buffer.from(resBody.body || '', 'base64').toString('utf-8')
            : String(resBody.body || '');
        } catch { /* 响应体可能已被回收 */ }
      }
    }
    // 重放时过滤浏览器禁改头（Cookie/Host/Origin/Content-Length），保留 Content-Type / Authorization / X-* 等业务头
    const skipReplayHeader = /^(cookie|host|origin|referer|content-length|sec-|user-agent|accept-encoding|connection)/i;
    const replayHeaders = (r.rawRequestHeaders || []).filter((h) => !skipReplayHeader.test(h.name));
    return {
      requestId: r.requestId,
      method: r.method,
      url: r.url,
      status: r.status,
      mimeType: r.mimeType,
      durationMs: r.durationMs,
      headersText: formatHeaderLines(replayHeaders),
      body: r.rawPostData ?? r.postData ?? '',
      responseBody,
    };
  }

  async function replayRequest(tabId, payload = {}) {
    const view = resolveView(tabId);
    if (!view) return { error: '当前没有可重放的浏览器页面' };
    const method = String(payload.method || 'GET').toUpperCase();
    const url = String(payload.url || '').trim();
    if (!url) return { error: '请输入请求 URL' };
    const headers = {};
    for (const h of parseHeaderLines(payload.headersText || '')) {
      headers[h.name] = h.value;
    }
    const hasBody = method !== 'GET' && method !== 'HEAD' && typeof payload.body === 'string' && payload.body.length > 0;
    const script = `(async () => {
      const t0 = performance.now();
      try {
        const res = await fetch(${JSON.stringify(url)}, {
          method: ${JSON.stringify(method)},
          headers: ${JSON.stringify(headers)},
          credentials: 'include',
          ${hasBody ? `body: ${JSON.stringify(payload.body)},` : ''}
        });
        const text = await res.text();
        const hdrs = [];
        res.headers.forEach((v, k) => hdrs.push(k + ': ' + v));
        return {
          ok: true,
          status: res.status,
          statusText: res.statusText,
          durationMs: Math.round(performance.now() - t0),
          size: text.length,
          mimeType: res.headers.get('content-type') || '',
          headersText: hdrs.join('\\n'),
          body: text.slice(0, ${MAX_HAR_CONTENT_CHARS}),
          truncated: text.length > ${MAX_HAR_CONTENT_CHARS},
        };
      } catch (e) {
        return { ok: false, error: (e && e.message) ? e.message : String(e), durationMs: Math.round(performance.now() - t0) };
      }
    })()`;
    try {
      return await view.wc.executeJavaScript(script, true);
    } catch (e) {
      return { ok: false, error: (e && e.message) ? e.message : String(e) };
    }
  }

  function stop() {
    closeAllHiddenWindows();
    try { server.close(); } catch { /* ignore */ }
    try {
      if (fs.existsSync(bridgeFile)) {
        const cur = JSON.parse(fs.readFileSync(bridgeFile, 'utf-8'));
        if (cur && cur.pid === process.pid) fs.unlinkSync(bridgeFile);
      }
    } catch { /* ignore */ }
  }

  function listConsole(tabId, opts = {}) {
    const view = resolveView(tabId);
    if (!view) return { tabId: null, total: 0, counts: {}, items: [] };
    if (opts.clear === true) {
      const cleared = view.console.length;
      view.console.length = 0;
      return { tabId: view.wc.id, cleared, total: 0, counts: {}, items: [] };
    }
    const limit = Math.min(100, Math.max(1, Number(opts.limit) || 40));
    const rawLvl = typeof opts.level === 'string' && opts.level.trim() && opts.level.toLowerCase() !== 'all'
      ? normalizeConsoleLevel(opts.level)
      : '';
    const textMatcher = compilePattern(opts.pattern);

    const counts = {};
    for (const c of view.console) {
      const k = normalizeConsoleLevel(c.level);
      counts[k] = (counts[k] || 0) + 1;
    }

    let list = view.console;
    if (rawLvl) list = list.filter((c) => normalizeConsoleLevel(c.level) === rawLvl);
    if (textMatcher) list = list.filter((c) => textMatcher(c.text));
    return { tabId: view.wc.id, total: list.length, counts, items: list.slice(-limit) };
  }

  function resolveExactOrActiveView(tabId) {
    if (tabId !== undefined && tabId !== null) {
      const hit = views.get(Number(tabId));
      return hit && !hit.wc.isDestroyed() ? hit : null;
    }
    return resolveView(tabId);
  }

  function getZoom(tabId) {
    const view = resolveExactOrActiveView(tabId);
    if (!view) return { tabId: null, factor: 1 };
    let factor = view.zoomFactor || 1;
    try {
      if (typeof view.wc.getZoomFactor === 'function') {
        const z = view.wc.getZoomFactor();
        if (Number.isFinite(z) && z > 0) factor = Math.round(z * 100) / 100;
      }
    } catch { /* ignore */ }
    return { tabId: view.wc.id, factor };
  }

  function setZoom(tabId, opts = {}) {
    const view = resolveExactOrActiveView(tabId);
    if (!view || typeof view.applyZoomFactor !== 'function') return { tabId: null, factor: 1 };
    const o = opts && typeof opts === 'object' ? opts : {};
    const cur = getZoom(view.wc.id).factor;
    let next = cur;
    if (typeof o.factor === 'number') next = o.factor;
    else if (o.action === 'in') next = stepZoomFactor(cur, 1);
    else if (o.action === 'out') next = stepZoomFactor(cur, -1);
    else if (o.action === 'reset') next = 1;
    const factor = view.applyZoomFactor(next);
    return { tabId: view.wc.id, factor };
  }

  return {
    stop,
    closeAllHiddenWindows,
    ready: readyPromise,
    startHar,
    getHarStatus,
    stopHar,
    cancelHar,
    getInterceptState,
    setInterceptConfig,
    setInterceptRules,
    resolvePausedRequest,
    releaseAllPaused,
    listRecentRequests,
    getRequestDetail,
    replayRequest,
    listConsole,
    getZoom,
    setZoom,
  };
}

module.exports = {
  startBrowserBridge,
  formatRemoteArgs,
  normalizeConsoleLevel,
  parseKeyCombo,
  compilePattern,
  matchesStatusFilter,
  buildHarDocument,
  sanitizeHarHeaders,
  makeHarFilename,
  stepZoomFactor,
  buildEvalScript,
  wrapSafePageScript,
  DOM_TRAVERSAL_HELPER,
  isLocalOfficePreviewUrl,
};

// 内置浏览器 CDP 控制工具：browser_snapshot / browser_screenshot / browser_act / browser_network / browser_console / browser_intercept。
// 通过桌面端 Electron 主进程写入的 ~/.paw/browser-bridge.json 与本机回环桥通信，
// 直接操控右侧内置浏览器（自动复用 SSO 登录态），支持 DOM 快照、页面截图、交互操作、抓包与控制台排错。
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ToolResult, ToolSchema } from '@paw/kernel';
import type { GatewayConfig } from '../gateway/client.js';
import { modelCanSeeImages } from '../vision.js';

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const BRIDGE_TIMEOUT_MS = 30_000;

export const BROWSER_CONTROL_SCHEMAS: ToolSchema[] = [
  {
    name: 'browser_snapshot',
    description: 'Inspect the DOM structure and interactive elements of the currently open page in Paw\'s built-in desktop browser (reuses the user\'s authenticated/SSO session, supports same-origin iframes and open Shadow DOM). Returns page URL, title, viewport/scroll metrics, visible text excerpt, numbered interactive elements (ref=1,2,...) with state/options for browser_act, and open tabs summary when multiple tabs exist. CRITICAL: returns DOM JSON ONLY and displays NO screenshot image to the user unless screenshot=true. NEVER claim "see the screenshot" after calling browser_snapshot alone—call browser_screenshot whenever you want to inspect or show a visual screenshot.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector to scope snapshot to a specific container (e.g. modal, form, table)' },
        max_elements: { type: 'number', description: 'Max interactive elements to return (default 80, max 200)' },
        max_text_chars: { type: 'number', description: 'Max visible text characters to return (default 4000, max 12000)' },
        tab_id: { type: 'number', description: 'Optional tab webContents ID (defaults to active tab)' },
        screenshot: { type: 'boolean', description: 'Also capture a screenshot (default false)' },
        summary: { type: 'string', description: '用简体中文简述查看页面什么元素或内容，20字以内' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a screenshot (viewport, full page, or specific element) of the currently open page in Paw\'s built-in desktop browser (reuses the user\'s authenticated/SSO session). Supports optional width/height/mobile CDP viewport emulation (e.g. 390x844 mobile) without writing external headless Chrome scripts. Vision models receive the screenshot image directly alongside page URL, title, and screenshotPath (no need to call read_image).',
    parameters: {
      type: 'object',
      properties: {
        full_page: { type: 'boolean', description: 'Capture full scrollable page beyond viewport via CDP (default false, max height 12000px)' },
        width: { type: 'number', description: 'Optional temporary CDP viewport width in px (200-3840, e.g. 390 for mobile) for this screenshot; restored automatically afterwards' },
        height: { type: 'number', description: 'Optional temporary CDP viewport height in px (200-3840, e.g. 844 for mobile) for this screenshot' },
        mobile: { type: 'boolean', description: 'Optional mobile device emulation flag when width/height are set (defaults to true when width <= 500)' },
        device_scale_factor: { type: 'number', description: 'Optional DPR (1-3) when width/height are set' },
        ref: { type: 'number', description: 'Optional element ref from browser_snapshot to capture only that element' },
        selector: { type: 'string', description: 'Optional CSS selector to capture only that element' },
        clip: {
          type: 'object',
          description: 'Optional CSS pixel region to crop ({ x, y, width, height }) via CDP',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
          required: ['x', 'y', 'width', 'height'],
        },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default png; jpeg is much smaller for full_page screenshots)' },
        quality: { type: 'number', description: 'JPEG quality 10-100 (default 82, only applies when format=jpeg)' },
        tab_id: { type: 'number', description: 'Optional tab webContents ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述截图查看什么内容，20字以内' },
      },
    },
  },
  {
    name: 'browser_act',
    description: 'Interact with the currently open page in Paw\'s built-in desktop browser (supports same-origin iframes and Shadow DOM): click, double_click, hover, drag (CDP coordinates), type, set_value (direct React/Vue form setter for input/textarea/select/checkbox/radio), select (<select> option), press (key or combo like Control+a / Escape / Tab), scroll (window, container, or coordinates), batch (execute up to 50 actions sequentially in one round), navigate, back, forward, reload, wait (fixed ms or smart wait for selector/text), viewport (CDP device emulation), or eval (async JS). DOM actions take ref/selector; coordinate actions take x/y CSS pixels (from_x/from_y/to_x/to_y for drag).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'double_click', 'hover', 'drag', 'type', 'set_value', 'select', 'press', 'scroll', 'batch', 'navigate', 'back', 'forward', 'reload', 'wait', 'viewport', 'eval'],
          description: 'Action to perform',
        },
        ref: { type: 'number', description: 'Element ref number from browser_snapshot (for click/double_click/hover/type/set_value/select/press/scroll)' },
        selector: { type: 'string', description: 'CSS selector fallback (for element actions, container scroll, or wait condition)' },
        x: { type: 'number', description: 'Optional CSS pixel X coordinate (for coordinate-level click/double_click/hover/scroll without ref/selector, e.g. Canvas/SVG)' },
        y: { type: 'number', description: 'Optional CSS pixel Y coordinate (for coordinate-level click/double_click/hover/scroll without ref/selector)' },
        from_x: { type: 'number', description: 'Drag start X in CSS pixels (for action=drag)' },
        from_y: { type: 'number', description: 'Drag start Y in CSS pixels (for action=drag)' },
        to_x: { type: 'number', description: 'Drag end X in CSS pixels (for action=drag)' },
        to_y: { type: 'number', description: 'Drag end Y in CSS pixels (for action=drag)' },
        drag_steps: { type: 'number', description: 'Interpolation step count (1-256, default 12) for action=drag' },
        steps: {
          type: 'array',
          description: 'Sequential action objects (max 50) for action=batch',
          items: { type: 'object' },
        },
        stop_on_error: { type: 'boolean', description: 'Stop batch on first failed step (for action=batch, default true)' },
        text: { type: 'string', description: 'Text to type (action=type), option value/label (action=select), or target text to wait for (action=wait)' },
        clear: { type: 'boolean', description: 'Clear existing value before typing (for action=type, default true; set false to append)' },
        press_enter: { type: 'boolean', description: 'Press Enter / submit form right after typing (for action=type, default false)' },
        key: { type: 'string', description: 'Keyboard key or combo (for action=press, e.g. Enter, Escape, Tab, ArrowDown, Control+a, Meta+a; default Enter)' },
        delta_y: { type: 'number', description: 'Vertical scroll pixels (for action=scroll, default 400)' },
        delta_x: { type: 'number', description: 'Horizontal scroll pixels (for action=scroll, default 0)' },
        width: { type: 'number', description: 'Target viewport width in px (for action=viewport, 200-3840, e.g. 390)' },
        height: { type: 'number', description: 'Target viewport height in px (for action=viewport, 200-3840, e.g. 844)' },
        mobile: { type: 'boolean', description: 'Enable mobile emulation (for action=viewport, defaults to true when width <= 500)' },
        device_scale_factor: { type: 'number', description: 'Device scale factor 1-3 (for action=viewport)' },
        reset: { type: 'boolean', description: 'Clear viewport emulation and restore default size (for action=viewport)' },
        url: { type: 'string', description: 'Target http(s) URL (for action=navigate)' },
        ms: { type: 'number', description: 'Milliseconds to wait or condition wait timeout (for action=wait, default 1000 for sleep / 5000 for selector/text, max 15000)' },
        script: { type: 'string', description: 'Async JavaScript body to evaluate in page context (for action=eval, supports await and return ...)' },
        tab_id: { type: 'number', description: 'Optional tab ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述页面操作目的，20字以内' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_network',
    description: 'Inspect XHR/Fetch/Document network requests captured via CDP from Paw\'s built-in desktop browser (including status, timing, size, sanitized headers, request postData, and response body). Supports filtering by URL regex/substring, HTTP method, status class (error/4xx/5xx/2xx/500), and clearing the buffer before reproducing a bug.',
    parameters: {
      type: 'object',
      properties: {
        url_pattern: { type: 'string', description: 'Optional regex or substring to filter request URLs (case-insensitive)' },
        method: { type: 'string', description: 'Optional HTTP method filter (e.g. GET, POST, PUT, DELETE)' },
        status: { type: 'string', description: 'Optional status filter: error (failed or >=400), 2xx, 3xx, 4xx, 5xx, or exact code like 500' },
        request_id: { type: 'string', description: 'Fetch full response body for a specific requestId' },
        include_body: { type: 'boolean', description: 'Include response bodies for up to 5 matched requests (default false, auto true if request_id is set)' },
        clear: { type: 'boolean', description: 'Clear captured network records before a new test step (default false)' },
        limit: { type: 'number', description: 'Max recent requests to return (default 20, max 50)' },
        tab_id: { type: 'number', description: 'Optional tab ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述排查哪个接口，20字以内' },
      },
    },
  },
  {
    name: 'browser_console',
    description: 'Read recent console logs, warnings, and uncaught JavaScript exceptions (with object previews, source locations, and stack frames) from Paw\'s built-in desktop browser. Also returns per-level counts.',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['all', 'error', 'warning', 'log', 'info', 'debug'], description: 'Filter by log level (default all)' },
        pattern: { type: 'string', description: 'Optional regex or substring to filter log text (case-insensitive)' },
        clear: { type: 'boolean', description: 'Clear captured console logs before reproducing an issue (default false)' },
        limit: { type: 'number', description: 'Max recent console entries (default 40, max 100)' },
        tab_id: { type: 'number', description: 'Optional tab ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述查看控制台日志的目的，20字以内' },
      },
    },
  },
  {
    name: 'browser_intercept',
    description: 'API testing & packet interception tool for Paw\'s built-in desktop browser (reuses the page\'s authenticated/SSO session and cookies via CDP Fetch & in-page fetch). Actions: state (get current rules, hit counts, paused packets), config (toggle manual breakpoint interception, stage, url_filter), set_rules (replace automatic rules for mock/modify_response/modify_request with json_patch or replace bodyMode), resolve (continue/drop a paused request with optional edits), release_all (continue all paused requests), list_requests (list recent XHR/Fetch requests), request_detail (inspect editable headers/body/response of a captured request), replay (send a modified API request inside the page context with credentials: include for live API testing).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['state', 'config', 'set_rules', 'resolve', 'release_all', 'list_requests', 'request_detail', 'replay'],
          description: 'Intercept / API testing action to execute',
        },
        enabled: { type: 'boolean', description: 'Enable or disable manual breakpoint interception (for action=config)' },
        stage: { type: 'string', enum: ['request', 'response', 'both'], description: 'Interception stage (for action=config)' },
        url_filter: { type: 'string', description: 'Substring or * wildcard URL filter (for action=config or action=list_requests)' },
        rules: {
          type: 'array',
          description: 'Automatic intercept/mock rules (for action=set_rules). Each rule: { id?, name?, enabled?, method?, urlPattern, action: "mock"|"modify_response"|"modify_request", statusCode?, bodyMode?: "json_patch"|"replace", body?, headers? | headersText? }',
          items: { type: 'object' },
        },
        request_id: { type: 'string', description: 'Target requestId (for action=resolve or action=request_detail)' },
        resolve_action: { type: 'string', enum: ['continue', 'drop'], description: 'Whether to continue or drop the paused request (for action=resolve, default continue)' },
        method: { type: 'string', description: 'HTTP method (for action=replay or action=resolve)' },
        url: { type: 'string', description: 'Target request URL (for action=replay or action=resolve)' },
        headers: { type: 'object', description: 'Optional request/response headers as a key-value map (alternative to headers_text)' },
        headers_text: { type: 'string', description: 'Optional headers in "Key: Value" lines (for action=replay or action=resolve)' },
        body: { description: 'Optional request/response body as string or JSON object (for action=replay or action=resolve)' },
        status_code: { type: 'number', description: 'Optional HTTP status code override (for action=resolve on response stage)' },
        clear: { type: 'boolean', description: 'Clear captured request history (for action=list_requests)' },
        limit: { type: 'number', description: 'Max recent requests to list (for action=list_requests, default 50, max 100)' },
        tab_id: { type: 'number', description: 'Optional tab ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述改包或接口测试目的，20字以内' },
      },
      required: ['action'],
    },
  },
];

export interface BridgeInfo {
  url: string;
  token: string;
  pid?: number;
}

const BRIDGE_FILE = () => process.env.PAW_BROWSER_BRIDGE_FILE || path.join(os.homedir(), '.paw', 'browser-bridge.json');

/** 记录在当前 server 进程里打开过静默 CDP 窗口的 ownerId（子代理结束时仅对用过的做回收，避免无谓 HTTP 调用） */
const activeSilentOwners = new Set<string>();

export function hasSilentBrowserOwner(ownerId?: string): boolean {
  return Boolean(ownerId && activeSilentOwners.has(ownerId));
}

export function clearSilentBrowserOwner(ownerId?: string): void {
  if (ownerId) activeSilentOwners.delete(ownerId);
}

async function readBridgeInfo(): Promise<BridgeInfo> {
  try {
    const raw = await readFile(BRIDGE_FILE(), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<BridgeInfo>;
    if (parsed.url && parsed.token) return { url: parsed.url, token: parsed.token, pid: parsed.pid };
  } catch { /* fall through */ }
  throw new Error('内置浏览器控制桥未就绪：该能力仅在 Paw 桌面端（Electron）运行且打开内置浏览器时可用');
}

export async function callBrowserBridge(
  endpoint: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  bridgeOverride?: BridgeInfo,
): Promise<Record<string, unknown>> {
  const bridge = bridgeOverride ?? await readBridgeInfo();
  const timeoutSignal = AbortSignal.timeout(BRIDGE_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(`${bridge.url}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.token}`,
    },
    body: JSON.stringify(payload),
    signal: combinedSignal,
  }).catch((e: unknown) => {
    const err = e as Error;
    if (timeoutSignal.aborted && !signal?.aborted) {
      throw new Error(`内置浏览器控制桥请求超时（>${BRIDGE_TIMEOUT_MS / 1000}s），页面可能已无响应`);
    }
    throw new Error(`无法连接 Paw 内置浏览器控制桥：${err.message}`);
  });

  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `浏览器控制失败（HTTP ${res.status}）`);
  }
  return data;
}

export interface SilentOpenResult {
  tabId: number;
  url: string;
  title: string;
  hidden: boolean;
  reused?: boolean;
}

export async function openSilentBrowser(
  opts: {
    url: string;
    partition?: string;
    ownerId?: string;
    width?: number;
    height?: number;
    waitMs?: number;
    tabId?: number;
  },
  signal?: AbortSignal,
  bridgeOverride?: BridgeInfo,
): Promise<SilentOpenResult> {
  const payload: Record<string, unknown> = {
    url: opts.url,
    ...(opts.partition ? { partition: opts.partition } : {}),
    ...(opts.ownerId ? { owner_id: opts.ownerId } : {}),
    ...(opts.width ? { width: opts.width } : {}),
    ...(opts.height ? { height: opts.height } : {}),
    ...(opts.waitMs ? { wait_ms: opts.waitMs } : {}),
    ...(opts.tabId !== undefined ? { tab_id: opts.tabId } : {}),
  };
  const data = await callBrowserBridge('/open', payload, signal, bridgeOverride);
  if (opts.ownerId) activeSilentOwners.add(opts.ownerId);
  return {
    tabId: Number(data.tabId),
    url: String(data.url || opts.url),
    title: String(data.title || ''),
    hidden: data.hidden !== false,
    reused: data.reused === true,
  };
}

export async function closeSilentBrowser(
  opts: { tabId?: number; ownerId?: string; all?: boolean },
  bridgeOverride?: BridgeInfo,
): Promise<void> {
  if (opts.ownerId) activeSilentOwners.delete(opts.ownerId);
  const payload: Record<string, unknown> = {
    ...(opts.tabId !== undefined ? { tab_id: opts.tabId } : {}),
    ...(opts.ownerId ? { owner_id: opts.ownerId } : {}),
    ...(opts.all ? { all: true } : {}),
  };
  try {
    await callBrowserBridge('/close', payload, undefined, bridgeOverride);
  } catch { /* 清理期桥已关闭或窗口已销毁时忽略 */ }
}

export async function closeSilentBrowserIfUsed(ownerId?: string, bridgeOverride?: BridgeInfo): Promise<void> {
  if (!ownerId || !activeSilentOwners.has(ownerId)) return;
  await closeSilentBrowser({ ownerId }, bridgeOverride);
}

export async function executeBrowserControl(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  bridgeOverride?: BridgeInfo,
  ownerId?: string,
): Promise<string> {
  const payload = ownerId && args.tab_id === undefined
    ? { ...args, owner_id: ownerId }
    : args;
  if (name === 'browser_snapshot') {
    const data = await callBrowserBridge('/snapshot', payload, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_screenshot') {
    const data = await callBrowserBridge('/screenshot', payload, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_act') {
    const data = await callBrowserBridge('/act', payload, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_network') {
    const data = await callBrowserBridge('/network', payload, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_console') {
    const data = await callBrowserBridge('/console', payload, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_intercept') {
    const data = await callBrowserBridge('/intercept', payload, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  throw new Error(`Unknown browser control tool: ${name}`);
}

/**
 * 若 browser_screenshot 或 browser_snapshot(screenshot=true) 返回了本机 PNG 截图，
 * 且当前主模型支持视觉输入，则直接把图片附在 ToolResult.images 上送达模型，省去额外一次 read_image 往返。
 * 文本 content 仍保留完整 JSON，供前端卡片渲染缩略图与非视觉模型按需调 read_image。
 */
export async function maybeAttachBrowserScreenshot(
  toolCallId: string,
  toolName: string,
  output: string,
  gateway?: GatewayConfig,
  canSeeImagesFn: (model: string, gw: GatewayConfig) => Promise<boolean> = modelCanSeeImages,
): Promise<string | ToolResult> {
  if (toolName !== 'browser_screenshot' && toolName !== 'browser_snapshot') return output;
  if (!gateway) return output;

  let screenshotPath = '';
  try {
    const parsed = JSON.parse(output) as { screenshotPath?: unknown };
    if (typeof parsed.screenshotPath === 'string') screenshotPath = parsed.screenshotPath.trim();
  } catch {
    return output;
  }
  if (!screenshotPath) return output;

  try {
    if (!(await canSeeImagesFn(gateway.model, gateway))) return output;
    const st = await stat(screenshotPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_SCREENSHOT_BYTES) return output;
    const buf = await readFile(screenshotPath);
    const ext = path.extname(screenshotPath).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : (ext === '.webp' ? 'image/webp' : 'image/png');
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    const label = `${toolName}: ${path.basename(screenshotPath)}`;
    return {
      tool_call_id: toolCallId,
      content: output,
      images: [{ url: dataUrl, label }],
    };
  } catch {
    return output;
  }
}

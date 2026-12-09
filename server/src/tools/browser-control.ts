// 内置浏览器 CDP 控制工具：browser_snapshot / browser_screenshot / browser_act / browser_network / browser_console。
// 通过桌面端 Electron 主进程写入的 ~/.paw/browser-bridge.json 与本机回环桥通信，
// 直接操控右侧内置浏览器（自动复用 SSO 登录态），支持 DOM 快照、页面截图、交互操作、抓包与控制台排错。
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ToolResult, ToolSchema } from '@paw/kernel';
import type { GatewayConfig } from '../gateway/client.js';
import { modelCanSeeImages } from '../vision.js';

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

const BRIDGE_FILE = path.join(os.homedir(), '.paw', 'browser-bridge.json');

export const BROWSER_CONTROL_SCHEMAS: ToolSchema[] = [
  {
    name: 'browser_snapshot',
    description: 'Inspect the DOM structure and interactive elements of the currently open page in Paw\'s built-in desktop browser (reuses the user\'s authenticated/SSO session). Returns page URL, title, visible text excerpt, and numbered interactive elements (ref=1,2,...) for browser_act. Note: this returns DOM JSON by default, NOT an image—use browser_screenshot when you need to visually inspect page rendering/layout (or set screenshot=true here to also capture a PNG).',
    parameters: {
      type: 'object',
      properties: {
        tab_id: { type: 'number', description: 'Optional tab webContents ID (defaults to active tab)' },
        screenshot: { type: 'boolean', description: 'Also capture a PNG screenshot (default false)' },
        summary: { type: 'string', description: '用简体中文简述查看页面什么元素或内容，20字以内' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of the currently open page in Paw\'s built-in desktop browser (reuses the user\'s authenticated/SSO session). Use this whenever you need to visually verify page rendering, layout, charts, tables, or UI state. Vision models receive the screenshot image directly alongside page URL, title, and screenshotPath (no need to call read_image).',
    parameters: {
      type: 'object',
      properties: {
        tab_id: { type: 'number', description: 'Optional tab webContents ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述截图查看什么内容，20字以内' },
      },
    },
  },
  {
    name: 'browser_act',
    description: 'Interact with the currently open page in Paw\'s built-in desktop browser: click, type, press key, scroll, navigate, wait, or run JavaScript (eval). Use ref from browser_snapshot or a CSS selector.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'press', 'scroll', 'navigate', 'wait', 'eval'], description: 'Action to perform' },
        ref: { type: 'number', description: 'Element ref number from browser_snapshot (for click/type/press)' },
        selector: { type: 'string', description: 'CSS selector fallback if ref is not used' },
        text: { type: 'string', description: 'Text to type (for action=type)' },
        key: { type: 'string', description: 'Keyboard key (for action=press, default Enter)' },
        delta_y: { type: 'number', description: 'Vertical scroll pixels (for action=scroll, default 400)' },
        url: { type: 'string', description: 'Target http(s) URL (for action=navigate)' },
        ms: { type: 'number', description: 'Milliseconds to wait (for action=wait, max 10000)' },
        script: { type: 'string', description: 'JavaScript body to evaluate in page context (for action=eval, use return ...)' },
        tab_id: { type: 'number', description: 'Optional tab ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述页面操作目的，20字以内' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_network',
    description: 'Inspect XHR/Fetch/Document network requests captured via CDP from Paw\'s built-in desktop browser (including status, timing, request postData, and response body). Ideal for debugging authenticated frontend API calls like Card/getCardData without curl auth issues.',
    parameters: {
      type: 'object',
      properties: {
        url_pattern: { type: 'string', description: 'Optional regex to filter request URLs (case-insensitive)' },
        request_id: { type: 'string', description: 'Fetch full response body for a specific requestId' },
        include_body: { type: 'boolean', description: 'Include response bodies for up to 5 matched requests (default false, auto true if request_id is set)' },
        limit: { type: 'number', description: 'Max recent requests to return (default 20, max 50)' },
        tab_id: { type: 'number', description: 'Optional tab ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述排查哪个接口，20字以内' },
      },
    },
  },
  {
    name: 'browser_console',
    description: 'Read recent console logs, warnings, and uncaught JavaScript exceptions from Paw\'s built-in desktop browser.',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['all', 'error', 'warning', 'log', 'info'], description: 'Filter by log level (default all)' },
        limit: { type: 'number', description: 'Max recent console entries (default 40, max 100)' },
        tab_id: { type: 'number', description: 'Optional tab ID (defaults to active tab)' },
        summary: { type: 'string', description: '用简体中文简述查看控制台日志的目的，20字以内' },
      },
    },
  },
];

interface BridgeInfo {
  url: string;
  token: string;
  pid?: number;
}

async function readBridgeInfo(): Promise<BridgeInfo> {
  try {
    const raw = await readFile(BRIDGE_FILE, 'utf-8');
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
  const res = await fetch(`${bridge.url}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.token}`,
    },
    body: JSON.stringify(payload),
    signal,
  }).catch((e: unknown) => {
    throw new Error(`无法连接 Paw 内置浏览器控制桥：${(e as Error).message}`);
  });

  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `浏览器控制失败（HTTP ${res.status}）`);
  }
  return data;
}

export async function executeBrowserControl(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  bridgeOverride?: BridgeInfo,
): Promise<string> {
  if (name === 'browser_snapshot') {
    const data = await callBrowserBridge('/snapshot', args, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_screenshot') {
    const data = await callBrowserBridge('/screenshot', args, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_act') {
    const data = await callBrowserBridge('/act', args, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_network') {
    const data = await callBrowserBridge('/network', args, signal, bridgeOverride);
    return JSON.stringify(data, null, 2);
  }
  if (name === 'browser_console') {
    const data = await callBrowserBridge('/console', args, signal, bridgeOverride);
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
    const dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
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

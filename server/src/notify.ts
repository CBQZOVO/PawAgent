// 桌面系统通知：服务端触发的后台提醒（并行任务 / 定时任务 / 插件 / 浏览器版兜底）。
// 优先通过 Electron 桌面端回环桥（~/.paw/browser-bridge.json -> POST /notify）由 Paw App 自己发出，
// 避免 macOS 下 osascript 永远显示「脚本编辑器」图标和应用名；
// 仅当桌面端未运行时（纯浏览器/CLI 模式）才在 macOS 回落 osascript。
// 发通知是副作用，任何失败都静默忽略，不影响主流程。
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DEFAULT_BRIDGE_FILE = path.join(os.homedir(), '.paw', 'browser-bridge.json');

export type NotifyChannel = 'disabled' | 'desktop' | 'osascript' | 'skipped';

export interface NotifyOptions {
  /** 可选目标会话 ID：桌面端点击通知时自动聚焦窗口并直达该会话 */
  sessionId?: string;
  /** 仅测试用：覆盖桌面端桥信息文件路径 */
  bridgeFile?: string;
  /** 仅测试用：覆盖 osascript 执行器 */
  execOsascript?: (script: string) => Promise<void>;
  /** 仅测试用：覆盖当前平台 */
  platform?: NodeJS.Platform;
  /** 仅测试用：覆盖 PAW_NOTIFY 环境变量 */
  envValue?: string;
}

/** 默认开启；设 PAW_NOTIFY=0/off/false 关闭。 */
function enabled(envValue = process.env.PAW_NOTIFY): boolean {
  const v = (envValue || '').trim().toLowerCase();
  return v !== '0' && v !== 'off' && v !== 'false';
}

/** 压平换行并限长，避免超长文本破坏通知气泡。 */
function normalizeText(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').trim().slice(0, 200);
}

/** 转成 AppleScript 字符串字面量：先压平换行、限长，再转义反斜杠和双引号。 */
function literal(text: string): string {
  const flat = normalizeText(text);
  return `"${flat.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function tryDesktopBridge(
  title: string,
  body: string,
  bridgeFile: string,
  sessionId?: string,
): Promise<boolean> {
  try {
    const raw = await readFile(bridgeFile, 'utf-8');
    const info = JSON.parse(raw) as { url?: unknown; token?: unknown };
    if (typeof info?.url !== 'string' || !info.url || typeof info?.token !== 'string' || !info.token) {
      return false;
    }
    const res = await fetch(`${info.url}/notify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${info.token}`,
      },
      body: JSON.stringify({ title, body, ...(sessionId ? { sessionId } : {}) }),
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 发出一条系统通知并返回实际走过的通道；异常静默吞掉。 */
export async function deliverNotification(
  body: string,
  title = 'Paw',
  opts: NotifyOptions = {},
): Promise<NotifyChannel> {
  if (!enabled(opts.envValue)) return 'disabled';
  const cleanTitle = normalizeText(title) || 'Paw';
  const cleanBody = normalizeText(body);
  const bridgeFile = opts.bridgeFile || process.env.PAW_DESKTOP_BRIDGE_FILE || DEFAULT_BRIDGE_FILE;

  if (await tryDesktopBridge(cleanTitle, cleanBody, bridgeFile, opts.sessionId)) {
    return 'desktop';
  }

  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') return 'skipped';

  const script = `display notification ${literal(cleanBody)} with title ${literal(cleanTitle)} sound name "Glass"`;
  try {
    if (opts.execOsascript) {
      await opts.execOsascript(script);
    } else {
      await run('osascript', ['-e', script], { timeout: 5000 });
    }
    return 'osascript';
  } catch {
    return 'skipped';
  }
}

/** 弹一条系统通知，异步发出、不等结果。可选附带 sessionId 供桌面端点击直达会话。 */
export function notifyDone(body: string, title = 'Paw', sessionId?: string): void {
  void deliverNotification(body, title, sessionId ? { sessionId } : {}).catch(() => {});
}

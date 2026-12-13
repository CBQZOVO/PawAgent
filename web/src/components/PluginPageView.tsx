import { useEffect, useRef, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import type { PluginPageInfo } from '../api/client';
import type { ToolsTab } from './ToolsPage';

export type PluginBridgeAction =
  | { type: 'paw:start-chat'; prompt: string; autoSend?: boolean }
  | { type: 'paw:open-session'; sessionId: string }
  | { type: 'paw:navigate'; page: 'chat' | 'database' | 'tasks' | 'memory' | 'tools'; tab?: ToolsTab }
  | { type: 'paw:open-connection'; code: string; title?: string };

/** 外部插件自定义页面容器：顶栏提供标题与刷新，主体全高同源 iframe，并提供受控同源 postMessage 桥接 */
export default function PluginPageView({
  page,
  onBridgeAction,
}: {
  page: PluginPageInfo;
  onBridgeAction?: (action: PluginBridgeAction) => void;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onActionRef = useRef(onBridgeAction);
  onActionRef.current = onBridgeAction;

  const src = reloadKey > 0
    ? `${page.url}${page.url.includes('?') ? '&' : '?'}_r=${reloadKey}`
    : page.url;

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      // 安全边界：仅接受同源且来自当前插件 iframe 的受控动作消息
      if (e.origin !== window.location.origin) return;
      if (iframeRef.current && e.source !== iframeRef.current.contentWindow) return;
      const data = e.data as Partial<PluginBridgeAction> | null;
      if (!data || typeof data.type !== 'string') return;
      if (
        data.type === 'paw:start-chat'
        || data.type === 'paw:open-session'
        || data.type === 'paw:navigate'
        || data.type === 'paw:open-connection'
      ) {
        onActionRef.current?.(data as PluginBridgeAction);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  return (
    <div className="plugin-page-shell">
      <header className="topbar plugin-page-topbar">
        <span className="top-title">{page.label}</span>
        <span className="top-sub">插件：{page.pluginName}</span>
        <div className="plugin-page-actions">
          <button
            className="mcp-refresh"
            onClick={() => setReloadKey((k) => k + 1)}
            title="刷新页面"
          >
            <RefreshCw size={13} /> 刷新
          </button>
          <a
            className="mcp-refresh"
            href={page.url}
            target="_blank"
            rel="noreferrer"
            title="在新标签页打开"
          >
            <ExternalLink size={13} /> 新窗口
          </a>
        </div>
      </header>
      <iframe
        ref={iframeRef}
        key={`${page.key}:${reloadKey}`}
        className="plugin-page-iframe"
        src={src}
        title={page.label}
      />
    </div>
  );
}

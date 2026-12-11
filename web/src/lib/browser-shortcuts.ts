/**
 * 内置浏览器「系统连接收藏夹」辅助逻辑：
 * 1. 从 /api/connections 返回的连接与已启用 SSO 插件清单里，挑出可一键 SSO 直达的系统连接；
 * 2. 点击快捷方式换票成功后，按「复用同连接标签 / 复用空白新标签 / 新开标签」计算新标签态。
 */
export interface BrowserConnectionItem {
  code: string;
  name: string;
  baseUrl: string;
  description?: string;
  sso?: { type?: string; [key: string]: unknown };
  hasSecret?: boolean;
  credentialCode?: string;
}

export interface BrowserSsoProvider {
  type: string;
  label?: string;
}

export interface BrowserConnectionShortcut {
  code: string;
  name: string;
  baseUrl: string;
  host: string;
  description?: string;
  ssoType: string;
  ssoLabel: string;
  hasCredential: boolean;
  credentialCode?: string;
  /** 与 server/src/plugins/web.ts open_browser 的 key 保持一致，避免 Agent 打开与书签打开重复开两个 Tab */
  dedupeKey: string;
}

export interface ShortcutTabLike {
  id: string;
  dedupeKey: string;
  url: string;
  title: string;
  partition?: string;
  history: string[];
  index: number;
}

/**
 * 筛选可在内置浏览器一键 SSO 直达的系统连接：
 * - 只保留 baseUrl 为 http(s) 且配置了已启用 SSO 插件的连接（避免纯 API 连接混进书签栏）；
 * - 带凭证/密钥（hasSecret 或绑定 credentialCode）的排在前面，同组内保留用户配置顺序。
 */
export function selectBrowserConnectionShortcuts(
  connections: BrowserConnectionItem[],
  ssoProviders: BrowserSsoProvider[],
): BrowserConnectionShortcut[] {
  const ssoMap = new Map<string, string>();
  for (const p of ssoProviders) {
    if (p?.type) ssoMap.set(p.type, p.label || p.type);
  }
  const out: BrowserConnectionShortcut[] = [];
  for (const c of connections) {
    if (!c?.code || !c.baseUrl) continue;
    const ssoType = c.sso?.type?.trim();
    if (!ssoType || !ssoMap.has(ssoType)) continue;
    let host = '';
    try {
      const u = new URL(c.baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      host = u.host;
    } catch {
      continue;
    }
    const hasCredential = Boolean(c.hasSecret || c.credentialCode);
    out.push({
      code: c.code,
      name: (c.name || c.code).trim(),
      baseUrl: c.baseUrl,
      host,
      ...(c.description?.trim() ? { description: c.description.trim() } : {}),
      ssoType,
      ssoLabel: ssoMap.get(ssoType) || ssoType,
      hasCredential,
      ...(c.credentialCode ? { credentialCode: c.credentialCode } : {}),
      dedupeKey: `sso:${c.code}:/`,
    });
  }
  // 稳定排序：带凭证/密钥的排在前面
  return out
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => Number(b.item.hasCredential) - Number(a.item.hasCredential) || a.idx - b.idx)
    .map((x) => x.item);
}

/**
 * 在当前标签集合中打开已换票的系统连接：
 * 1. 已有同 dedupeKey 标签 → 用新票 URL 刷新它并激活（避免 5 分钟后旧票失效或重复开 Tab）；
 * 2. 当前停在空白「新标签页」→ 原地填充（空白页尚未挂载 <webview>，填上 partition 后首次挂载即隔离会话）；
 * 3. 否则追加新标签页并激活。
 */
export function upsertShortcutTab<T extends ShortcutTabLike>(
  tabs: T[],
  activeId: string,
  input: {
    dedupeKey: string;
    url: string;
    title: string;
    partition?: string;
    newTabId: string;
  },
): {
  tabs: T[];
  activeId: string;
  /** 复用已挂载的旧标签时，由调用方显式驱动 webview 导航/刷新 */
  existingTabId: string | null;
  urlChanged: boolean;
} {
  const existing = tabs.find((t) => t.dedupeKey === input.dedupeKey);
  if (existing) {
    const urlChanged = existing.url !== input.url;
    return {
      tabs: tabs.map((t) => t.id === existing.id ? {
        ...t,
        url: input.url,
        title: input.title || t.title,
        partition: input.partition ?? t.partition,
        history: urlChanged ? [input.url] : t.history,
        index: urlChanged ? 0 : t.index,
      } : t),
      activeId: existing.id,
      existingTabId: existing.id,
      urlChanged,
    };
  }

  const active = tabs.find((t) => t.id === activeId);
  if (active && !active.url) {
    return {
      tabs: tabs.map((t) => t.id === active.id ? {
        ...t,
        dedupeKey: input.dedupeKey,
        url: input.url,
        title: input.title,
        partition: input.partition,
        history: [input.url],
        index: 0,
      } : t),
      activeId: active.id,
      existingTabId: null,
      urlChanged: true,
    };
  }

  const created = {
    id: input.newTabId,
    dedupeKey: input.dedupeKey,
    url: input.url,
    title: input.title,
    partition: input.partition,
    history: [input.url],
    index: 0,
  } as T;
  return {
    tabs: [...tabs, created],
    activeId: created.id,
    existingTabId: null,
    urlChanged: true,
  };
}

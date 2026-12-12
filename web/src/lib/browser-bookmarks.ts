/**
 * 内置浏览器「网页书签」存储与辅助逻辑：
 * 1. 支持把任意已打开的 http(s) 页面一键收藏为书签，修改名称或移除，持久化到 localStorage；
 * 2. 若收藏的是带独立 partition 的系统深层页面，一并记录 partition 以便下次打开沿用登录态；
 * 3. 点击书签时按「复用同 URL 标签 / 复用空白新标签 / 新开标签」计算新标签态。
 */
import type { ShortcutTabLike } from './browser-shortcuts.js';

export const BROWSER_BOOKMARKS_STORAGE_KEY = 'paw.browser.bookmarks.v1';

export interface BrowserBookmark {
  id: string;
  url: string;
  title: string;
  partition?: string;
  createdAt: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 归一化书签 URL：仅允许 http/https，保留 query 与 hash（兼容 SPA 路由页面） */
export function normalizeBookmarkUrl(raw?: string | null): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export function bookmarkHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function defaultBookmarkTitle(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname || url;
  } catch {
    return url;
  }
}

export function loadBrowserBookmarks(storage?: StorageLike | null): BrowserBookmark[] {
  const store = storage ?? (typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null);
  if (!store) return [];
  try {
    const raw = store.getItem(BROWSER_BOOKMARKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: BrowserBookmark[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const url = normalizeBookmarkUrl((item as { url?: string }).url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const id = typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id.trim()
        ? (item as { id: string }).id.trim()
        : `bm_${out.length + 1}`;
      const rawTitle = typeof (item as { title?: unknown }).title === 'string'
        ? (item as { title: string }).title.trim()
        : '';
      const partition = typeof (item as { partition?: unknown }).partition === 'string' && (item as { partition: string }).partition.trim()
        ? (item as { partition: string }).partition.trim()
        : undefined;
      const createdAt = typeof (item as { createdAt?: unknown }).createdAt === 'number'
        ? (item as { createdAt: number }).createdAt
        : Date.now();
      out.push({
        id,
        url,
        title: rawTitle || defaultBookmarkTitle(url),
        ...(partition ? { partition } : {}),
        createdAt,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function saveBrowserBookmarks(bookmarks: BrowserBookmark[], storage?: StorageLike | null): void {
  const store = storage ?? (typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null);
  if (!store) return;
  try {
    store.setItem(BROWSER_BOOKMARKS_STORAGE_KEY, JSON.stringify(bookmarks));
  } catch {
    // 忽略隐私模式或配额异常，不阻塞页面正常浏览
  }
}

export function findBookmarkByUrl(bookmarks: BrowserBookmark[], rawUrl?: string | null): BrowserBookmark | undefined {
  const url = normalizeBookmarkUrl(rawUrl);
  if (!url) return undefined;
  return bookmarks.find((b) => normalizeBookmarkUrl(b.url) === url);
}

/**
 * 新增或更新书签（同 URL 去重）：
 * - 已存在同 URL 时更新标题（若传入）并返回已有条目；
 * - 不存在时追加到书签列表末尾。
 */
export function upsertBrowserBookmark(
  bookmarks: BrowserBookmark[],
  input: {
    url: string;
    title?: string;
    partition?: string;
    id?: string;
    now?: number;
  },
): { bookmarks: BrowserBookmark[]; item: BrowserBookmark; added: boolean } | null {
  const url = normalizeBookmarkUrl(input.url);
  if (!url) return null;
  const title = (input.title ?? '').trim() || defaultBookmarkTitle(url);
  const partition = input.partition?.trim() || undefined;
  const existing = bookmarks.find((b) => normalizeBookmarkUrl(b.url) === url);
  if (existing) {
    const updated: BrowserBookmark = {
      ...existing,
      url,
      title,
      ...(partition ? { partition } : existing.partition ? { partition: existing.partition } : {}),
    };
    return {
      bookmarks: bookmarks.map((b) => (b.id === existing.id ? updated : b)),
      item: updated,
      added: false,
    };
  }
  const item: BrowserBookmark = {
    id: input.id || `bm_${Math.random().toString(36).slice(2, 10)}`,
    url,
    title,
    ...(partition ? { partition } : {}),
    createdAt: input.now ?? Date.now(),
  };
  return {
    bookmarks: [...bookmarks, item],
    item,
    added: true,
  };
}

export function updateBrowserBookmark(
  bookmarks: BrowserBookmark[],
  id: string,
  patch: { title?: string; url?: string },
): { bookmarks: BrowserBookmark[]; item: BrowserBookmark } | null {
  const target = bookmarks.find((b) => b.id === id);
  if (!target) return null;
  const nextUrl = patch.url !== undefined ? normalizeBookmarkUrl(patch.url) : target.url;
  if (!nextUrl) return null;
  const nextTitle = patch.title !== undefined
    ? (patch.title.trim() || defaultBookmarkTitle(nextUrl))
    : target.title;
  const updated: BrowserBookmark = { ...target, url: nextUrl, title: nextTitle };
  // 如果改后的 URL 与其他已有书签撞车，去掉被覆盖的旧重复项，避免书签栏出现重复条目
  const nextList = bookmarks
    .filter((b) => b.id === id || normalizeBookmarkUrl(b.url) !== nextUrl)
    .map((b) => (b.id === id ? updated : b));
  return { bookmarks: nextList, item: updated };
}

export function removeBrowserBookmark(bookmarks: BrowserBookmark[], id: string): BrowserBookmark[] {
  return bookmarks.filter((b) => b.id !== id);
}

/**
 * 点击网页书签时的标签页打开策略：
 * 1. 已有相同归一化 URL（且若书签指定了 partition 则 partition 一致）的标签 → 直接切过去，不重复开 Tab；
 * 2. 当前停在空白「新标签页」→ 原地填充；
 * 3. 否则新开标签页并激活。
 */
export function openBookmarkTab<T extends ShortcutTabLike>(
  tabs: T[],
  activeId: string,
  bookmark: BrowserBookmark,
  newTabId: string,
): {
  tabs: T[];
  activeId: string;
  reusedTabId: string | null;
} {
  const targetUrl = normalizeBookmarkUrl(bookmark.url) ?? bookmark.url;
  const existing = tabs.find((t) => {
    const tabUrl = normalizeBookmarkUrl(t.url);
    if (!tabUrl || tabUrl !== targetUrl) return false;
    if (bookmark.partition && t.partition && t.partition !== bookmark.partition) return false;
    return true;
  });
  if (existing) {
    return { tabs, activeId: existing.id, reusedTabId: existing.id };
  }

  const active = tabs.find((t) => t.id === activeId);
  if (active && !active.url) {
    return {
      tabs: tabs.map((t) => (t.id === active.id ? {
        ...t,
        dedupeKey: targetUrl,
        url: targetUrl,
        title: bookmark.title || defaultBookmarkTitle(targetUrl),
        partition: bookmark.partition ?? t.partition,
        history: [targetUrl],
        index: 0,
      } : t)),
      activeId: active.id,
      reusedTabId: null,
    };
  }

  const created = {
    id: newTabId,
    dedupeKey: targetUrl,
    url: targetUrl,
    title: bookmark.title || defaultBookmarkTitle(targetUrl),
    ...(bookmark.partition ? { partition: bookmark.partition } : {}),
    history: [targetUrl],
    index: 0,
  } as T;
  return {
    tabs: [...tabs, created],
    activeId: created.id,
    reusedTabId: null,
  };
}

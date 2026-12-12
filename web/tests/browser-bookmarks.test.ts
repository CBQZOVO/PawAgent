// 内置浏览器「网页书签」测试：
// 覆盖收藏/去重/编辑/移除、localStorage 持久化、标签页打开策略及 BrowserPanel UI 接线。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BROWSER_BOOKMARKS_STORAGE_KEY,
  findBookmarkByUrl,
  loadBrowserBookmarks,
  openBookmarkTab,
  removeBrowserBookmark,
  saveBrowserBookmarks,
  updateBrowserBookmark,
  upsertBrowserBookmark,
  type StorageLike,
} from '../src/lib/browser-bookmarks.js';
import type { ShortcutTabLike } from '../src/lib/browser-shortcuts.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
  };
}

test('主路径：收藏已打开页面、编辑名称、持久化读写并移除', () => {
  const storage = createMemoryStorage();
  const added = upsertBrowserBookmark([], {
    url: 'https://docs.example.com/guide#intro',
    title: '开发指南',
    partition: 'persist:conn-erp',
    id: 'bm-1',
    now: 1700000000000,
  });
  assert.ok(added);
  assert.equal(added.added, true);
  assert.equal(added.bookmarks.length, 1);
  assert.equal(added.item.partition, 'persist:conn-erp');

  // 同 URL 再次收藏不重复插入
  const dup = upsertBrowserBookmark(added.bookmarks, {
    url: 'https://docs.example.com/guide#intro',
    title: '开发指南 v2',
  });
  assert.ok(dup);
  assert.equal(dup.added, false);
  assert.equal(dup.bookmarks.length, 1);
  assert.equal(dup.item.title, '开发指南 v2');

  // 编辑名称与 URL
  const edited = updateBrowserBookmark(dup.bookmarks, 'bm-1', {
    title: '团队文档',
    url: 'https://docs.example.com/guide#start',
  });
  assert.ok(edited);
  assert.equal(edited.item.title, '团队文档');
  assert.equal(edited.item.url, 'https://docs.example.com/guide#start');

  // 持久化后重新加载可完整还原
  saveBrowserBookmarks(edited.bookmarks, storage);
  assert.ok(storage.getItem(BROWSER_BOOKMARKS_STORAGE_KEY));
  const reloaded = loadBrowserBookmarks(storage);
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].title, '团队文档');
  assert.equal(reloaded[0].partition, 'persist:conn-erp');
  assert.ok(findBookmarkByUrl(reloaded, 'https://docs.example.com/guide#start'));

  // 移除书签
  const afterRemove = removeBrowserBookmark(reloaded, 'bm-1');
  assert.equal(afterRemove.length, 0);
});

test('安全校验：拒绝 javascript:/file: 等非 http(s) 地址', () => {
  assert.equal(upsertBrowserBookmark([], { url: 'javascript:alert(1)', title: 'bad' }), null);
  assert.equal(upsertBrowserBookmark([], { url: 'file:///etc/passwd', title: 'bad' }), null);
});

test('点击书签：已有同 URL 标签直接切换，空白页原地打开，其余新开标签并保留 partition', () => {
  const bm = {
    id: 'bm-1',
    url: 'https://app.example.com/#/orders',
    title: '订单中心',
    partition: 'persist:conn-app',
    createdAt: 1,
  };

  // 1. 复用空白页
  const blankTabs: ShortcutTabLike[] = [
    { id: 't1', dedupeKey: 'blank:t1', url: '', title: '新标签页', history: [''], index: 0 },
  ];
  const r1 = openBookmarkTab(blankTabs, 't1', bm, 't2');
  assert.equal(r1.tabs.length, 1);
  assert.equal(r1.activeId, 't1');
  assert.equal(r1.tabs[0].url, 'https://app.example.com/#/orders');
  assert.equal(r1.tabs[0].partition, 'persist:conn-app');

  // 2. 已有同 URL 标签直接激活
  const existingTabs: ShortcutTabLike[] = [
    { id: 't1', dedupeKey: bm.url, url: bm.url, title: '订单中心', partition: 'persist:conn-app', history: [bm.url], index: 0 },
    { id: 't2', dedupeKey: 'https://other.example.com/', url: 'https://other.example.com/', title: '其他', history: ['https://other.example.com/'], index: 0 },
  ];
  const r2 = openBookmarkTab(existingTabs, 't2', bm, 't3');
  assert.equal(r2.tabs.length, 2);
  assert.equal(r2.activeId, 't1');
  assert.equal(r2.reusedTabId, 't1');

  // 3. 当前是其他页面时新开标签页
  const otherTabs: ShortcutTabLike[] = [
    { id: 't2', dedupeKey: 'https://other.example.com/', url: 'https://other.example.com/', title: '其他', history: ['https://other.example.com/'], index: 0 },
  ];
  const r3 = openBookmarkTab(otherTabs, 't2', bm, 't3');
  assert.equal(r3.tabs.length, 2);
  assert.equal(r3.activeId, 't3');
  assert.equal(r3.tabs[1].partition, 'persist:conn-app');
});

test('UI 接线：BrowserPanel 在地址栏渲染收藏星标、书签编辑弹层与书签栏', () => {
  const panel = readFileSync(fileURLToPath(new URL('../src/components/BrowserPanel.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');

  assert.match(panel, /className=\{'bp-star-btn'/, '地址栏内必须渲染收藏星标按钮');
  assert.match(panel, /className="bp-bm-popover"/, '点击星标后必须支持编辑/移除书签弹层');
  assert.match(panel, /className=\{'bp-bm-chip'/, '书签栏必须渲染用户收藏的网页书签');
  assert.match(css, /\.bp-star-btn\s*\{/);
  assert.match(css, /\.bp-bm-popover\s*\{/);
});

console.log(`\n${pass}/${total} 通过`);

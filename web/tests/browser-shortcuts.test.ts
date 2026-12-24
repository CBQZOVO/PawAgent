// 内置浏览器「系统连接收藏夹」测试：
// 覆盖 SSO 连接筛选排序、带凭证优先、复用同连接标签/空白标签，以及 UI 接线检查。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  selectBrowserConnectionShortcuts,
  upsertShortcutTab,
  type ShortcutTabLike,
} from '../src/lib/browser-shortcuts.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('主路径：筛选已启用 SSO 的系统连接，带凭证优先，并剔除纯 API 与未启用插件的连接', () => {
  const shortcuts = selectBrowserConnectionShortcuts(
    [
      { code: 'api-only', name: '纯接口网关', baseUrl: 'https://api.example.com', hasSecret: true },
      { code: 'sso-no-cred', name: '无凭证 SSO', baseUrl: 'https://portal.example.com/app', sso: { type: 'corp-sso' }, hasSecret: false },
      { code: 'sso-disabled', name: '插件未启用', baseUrl: 'https://old.example.com', sso: { type: 'missing-plugin' }, hasSecret: true },
      { code: 'erp-dev', name: 'ERP 开发环境', baseUrl: 'https://erp-dev.example.com:8443/home', sso: { type: 'corp-sso' }, hasSecret: true, credentialCode: 'dev-account', description: '开发环境' },
      { code: 'bad-proto', name: '非法协议', baseUrl: 'javascript:alert(1)', sso: { type: 'corp-sso' }, hasSecret: true },
    ],
    [{ type: 'corp-sso', label: '企业单点登录' }],
  );

  assert.equal(shortcuts.length, 2, '只应保留 2 条已启用 SSO 的 http(s) 连接');
  assert.equal(shortcuts[0].code, 'erp-dev', '带凭证的连接必须排在前面');
  assert.equal(shortcuts[0].host, 'erp-dev.example.com:8443');
  assert.equal(shortcuts[0].hasCredential, true);
  assert.equal(shortcuts[0].credentialCode, 'dev-account');
  assert.equal(shortcuts[0].ssoLabel, '企业单点登录');
  assert.equal(shortcuts[0].dedupeKey, 'sso:erp-dev:/', 'dedupeKey 必须与 open_browser 保持一致');
  assert.equal(shortcuts[1].code, 'sso-no-cred');
  assert.equal(shortcuts[1].hasCredential, false);
});

test('点击快捷方式：当前停在空白新标签页时原地复用并写入 partition，不留多余空标签', () => {
  const blankTabs: ShortcutTabLike[] = [
    { id: 't1', dedupeKey: 'blank:t1', url: '', title: '新标签页', history: [''], index: 0 },
  ];
  const res = upsertShortcutTab(blankTabs, 't1', {
    dedupeKey: 'sso:erp-dev:/',
    url: 'https://erp-dev.example.com/?ticket=abc',
    title: 'ERP 开发环境',
    partition: 'persist:conn-erp-dev',
    newTabId: 't2',
  });

  assert.equal(res.tabs.length, 1);
  assert.equal(res.activeId, 't1');
  assert.equal(res.existingTabId, null, '空白页尚未挂载 webview，不应走旧 tab 的显式导航分支');
  assert.equal(res.tabs[0].partition, 'persist:conn-erp-dev');
  assert.equal(res.tabs[0].dedupeKey, 'sso:erp-dev:/');
  assert.equal(res.tabs[0].url, 'https://erp-dev.example.com/?ticket=abc');
});

test('点击快捷方式：已有同连接标签时刷新新票 URL 并激活，不重复开 Tab', () => {
  const tabs: ShortcutTabLike[] = [
    { id: 't1', dedupeKey: 'sso:erp-dev:/', url: 'https://erp-dev.example.com/?ticket=old', title: 'ERP 开发环境', partition: 'persist:conn-erp-dev', history: ['https://erp-dev.example.com/?ticket=old'], index: 0 },
    { id: 't2', dedupeKey: 'https://docs.example.com/', url: 'https://docs.example.com/', title: '文档', history: ['https://docs.example.com/'], index: 0 },
  ];
  const res = upsertShortcutTab(tabs, 't2', {
    dedupeKey: 'sso:erp-dev:/',
    url: 'https://erp-dev.example.com/?ticket=fresh',
    title: 'ERP 开发环境',
    partition: 'persist:conn-erp-dev',
    newTabId: 't3',
  });

  assert.equal(res.tabs.length, 2);
  assert.equal(res.activeId, 't1');
  assert.equal(res.existingTabId, 't1');
  assert.equal(res.urlChanged, true);
  assert.equal(res.tabs[0].url, 'https://erp-dev.example.com/?ticket=fresh');
});

test('点击快捷方式：当前已有其他页面时新开标签页并携带独立 partition', () => {
  const tabs: ShortcutTabLike[] = [
    { id: 't1', dedupeKey: 'https://docs.example.com/', url: 'https://docs.example.com/', title: '文档', history: ['https://docs.example.com/'], index: 0 },
  ];
  const res = upsertShortcutTab(tabs, 't1', {
    dedupeKey: 'sso:erp-dev:/',
    url: 'https://erp-dev.example.com/?ticket=xyz',
    title: 'ERP 开发环境',
    partition: 'persist:conn-erp-dev',
    newTabId: 't2',
  });

  assert.equal(res.tabs.length, 2);
  assert.equal(res.activeId, 't2');
  assert.equal(res.tabs[1].partition, 'persist:conn-erp-dev');
});

test('UI 接线：BrowserPanel 渲染收藏夹栏与起始页卡片，连接变更实时同步', () => {
  const panel = readFileSync(fileURLToPath(new URL('../src/components/BrowserPanel.tsx', import.meta.url)), 'utf-8');
  const connPage = readFileSync(fileURLToPath(new URL('../src/components/ConnectionsPage.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');

  assert.match(panel, /resolveBusinessPage\(item\.code/, '点击快捷方式必须走 resolveBusinessPage 自动换票并带 partition');
  assert.match(panel, /className="bp-bookmarks"/, '工具栏下方必须渲染收藏夹栏');
  assert.match(panel, /className="bp-home-shortcuts"/, '起始页/新标签页必须渲染快捷直达卡片');
  assert.match(connPage, /CONNECTIONS_CHANGED/, 'ConnectionsPage 保存/删改连接后必须广播变更事件');
  assert.match(css, /\.bp-bookmarks\s*\{/);
  assert.match(css, /\.bp-shortcut-card\s*\{/);
});

test('回归：系统连接卡片副标签不再与标题同行，避免把名称挤没', () => {
  const connPage = readFileSync(fileURLToPath(new URL('../src/components/ConnectionsPage.tsx', import.meta.url)), 'utf-8');
  const css = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');

  const topMatch = connPage.match(/<div className="mcp-card-top">([\s\S]*?)<\/div>/);
  assert.ok(topMatch, 'ConnectionsPage 应渲染 .mcp-card-top');
  assert.ok(!topMatch[1].includes('可开页面'), '可开页面标签不应再挤在标题行');
  assert.ok(!topMatch[1].includes('凭证:'), '凭证标签不应再挤在标题行');

  const badgesMatch = connPage.match(/<div className="conn-card-badges">([\s\S]*?)<\/div>/);
  assert.ok(badgesMatch, '副标签应放进独立的 .conn-card-badges 容器');
  assert.match(badgesMatch[1], /可开页面/);
  assert.match(badgesMatch[1], /凭证:/);

  assert.match(css, /\.conn-card-badges\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.conn-card-badges\s+\.mcp-card-badge\s*\{[^}]*text-overflow:\s*ellipsis/);
});

console.log(`\n${pass}/${total} 通过`);

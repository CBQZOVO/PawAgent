// 编辑器工具栏布局回归测试：验证分组结构与极限窄宽下的容器防溢出约束。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// ComposerEditor 会导入 prosemirror.css，Node ESM 单测下将 .css 视为空模块
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
    return nextLoad(url, context);
  },
});

const { default: Composer } = await import('../src/components/Composer.js');

let pass = 0;
const test = (label: string, fn: () => void) => {
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const renderComposer = (overrides: Partial<Parameters<typeof Composer>[0]> = {}) =>
  renderToStaticMarkup(createElement(Composer, {
    input: '你再重新整理一下所有的数据，',
    attachments: [],
    readingFiles: false,
    busy: false,
    compacting: false,
    model: 'glm-5.3-flashx-ultra-long-model-name',
    models: [{ id: 'glm-5.3-flashx-ultra-long-model-name', group: 'glm' }],
    modelMenu: false,
    modelSearch: '',
    modelsRefreshing: false,
    contextSessionId: 's1',
    contextMessages: [],
    selectedSkills: [],
    selectedConnection: null,
    onSelectConnection: () => {},
    selectedMcpServer: null,
    onSelectMcpServer: () => {},
    focusRef: createRef(),
    permissionMode: 'default',
    onSetPermissionMode: () => {},
    btwMode: false,
    onToggleBtw: () => {},
    planArmed: false,
    onTogglePlan: () => {},
    onInput: () => {},
    onAddFiles: () => {},
    onRemoveFile: () => {},
    onSkillPaste: () => {},
    onRestoreAttachment: () => {},
    onToggleSkill: () => {},
    onClearSkills: () => {},
    onToggleModel: () => {},
    onCloseModel: () => {},
    onModelSearch: () => {},
    onSelectModel: () => {},
    onSend: () => {},
    onStop: () => {},
    ...overrides,
  }));

const duplicate = { model: 'same', models: [{ id: 'same', group: 'A' }, { id: 'same', group: 'B' }], modelMenu: true };

test('回归：跨渠道同名模型无渠道时不双勾，按钮只显示纯模型名', () => {
  const html = renderComposer(duplicate);
  assert.equal(html.match(/popup-item selected/g)?.length ?? 0, 0);
  assert.match(html, /model-btn-name">same</);
  assert.match(html, /title="same · 自动"/);
});

test('happy：选择同名模型的第二个渠道后仅该渠道选中，按钮只显示纯模型名', () => {
  const html = renderComposer({ ...duplicate, modelChannel: 'B' });
  assert.equal(html.match(/popup-item selected/g)?.length, 1);
  assert.match(html, /model-group">B<\/div><button class="popup-item selected"/);
  assert.match(html, /model-btn-name">same</);
  assert.match(html, /title="same · B"/);
});

const css = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');

test('回归：极限压缩下主操作区只保留上下文环/模型/发送，不再把模式按钮挤在同一不可折行里导致发送按钮溢出', () => {
  const html = renderComposer({ planArmed: true, btwMode: true, busy: true });
  assert.match(html, /class="composer-shell"/, 'composer-wrap 内应有 composer-shell 以配合容器查询缩放外边距');
  assert.match(html, /class="composer-tools"/, '左侧工具与模式应归入 composer-tools');
  assert.match(html, /class="composer-mode-group"/, '权限/计划//btw 应归入统一的 composer-mode-group');

  const actionsIdx = html.indexOf('class="composer-actions"');
  assert.ok(actionsIdx > 0, '应存在 composer-actions');
  const actionsHtml = html.slice(actionsIdx);
  assert.doesNotMatch(actionsHtml, /plan-arm-pill/, '计划按钮不应放在 composer-actions 内挤占发送按钮空间');
  assert.doesNotMatch(actionsHtml, /btw-toggle-chip/, '/btw 按钮不应放在 composer-actions 内挤占发送按钮空间');
  assert.match(actionsHtml, /context-meter-wrap/, 'composer-actions 应保留上下文用量环');
  assert.match(actionsHtml, /model-wrap/, 'composer-actions 应保留模型选择器');
  assert.match(actionsHtml, /send-btn/, 'composer-actions 应保留发送/停止按钮');

  // 权限按钮不再与 ToolsPage 里的 .perm-chip 冲突
  assert.doesNotMatch(html, /class="[^"]*\bperm-chip\b/, 'Composer 权限按钮不应复用 ToolsPage 的 perm-chip 类名');

  // CSS 容器查询与防溢出约束
  assert.match(css, /\.composer-wrap\s*\{[^}]*container:\s*composer\s*\/\s*inline-size/, 'composer-wrap 应启用 composer inline-size 容器查询');
  assert.match(css, /@container\s+composer\s*\(max-width:/, '应通过 @container composer 响应式切换双行与紧凑布局');
  assert.doesNotMatch(css, /\.ide-mode\s+\.composer-bar\s*\{\s*flex-wrap:\s*nowrap/, '不应保留强制单行不折行的 .ide-mode .composer-bar hack');
  assert.match(css, /\.composer-actions\s*\{[^}]*min-width:\s*0/, 'composer-actions 必须允许收缩 (min-width: 0)');
  assert.match(css, /\.composer\s+\.model-btn-name\s*\{[^}]*text-overflow:\s*ellipsis/, '模型名在任何模式下都应支持省略截断');
});

test('happy：编辑器工具栏完整展示附件、技能、连接、权限、计划、/btw、工作区、模型与发送按钮', () => {
  const html = renderComposer({ planArmed: true });
  assert.match(html, /title="上传文件"/);
  assert.match(html, /title="选择技能"/);
  assert.match(html, /title="选择系统连接或 MCP 服务"/, '连接入口同时承载系统连接与 MCP 服务');
  assert.match(html, /当前权限：默认模式/);
  assert.match(html, /plan-arm-pill active/);
  assert.match(html, /plan-arm-dot/, '计划模式激活态用指示点而非拉长文案');
  assert.match(html, /btw-toggle-chip/);
  assert.match(html, /ws-picker/);
  assert.match(html, /glm-5\.3-flashx-ultra-long-model-name/);
  assert.match(html, /class="send-btn"/);
});

test('回归：拖拽分隔线时禁用 webview/iframe 指针事件防卡死，浏览器面板支持全屏模式', () => {
  assert.match(css, /body\.paw-resizing\s+webview,\s*body\.paw-resizing\s+iframe[^}]*pointer-events:\s*none\s*!important/);
  assert.match(css, /\.browser-panel\.full\s*\{[^}]*position:\s*fixed/);
});

test('happy：ADE 分栏调整时消息、队列和输入框共用容器宽度，IDE 消息仍填满分栏', () => {
  // cqi 只能相对祖先容器解析，声明在容器自身会回退到视口宽度
  assert.match(css, /\.chat-layout:not\(\.ide-mode\) \.chat-col\s*\{[^}]*container:\s*conversation\s*\/\s*inline-size/);
  assert.match(css, /\.chat-layout:not\(\.ide-mode\) \.chat-col > \*\s*\{[^}]*--conversation-width:\s*clamp\([^;]+cqi/);
  assert.doesNotMatch(css, /\.chat-layout:not\(\.ide-mode\) \.chat-col\s*\{[^}]*cqi/);
  for (const selector of ['.messages > *', '.queue-card', '.composer', '.error-bar', '.compact-notice']) {
    const rule = css.split(`\n${selector} {`)[1]?.split('}')[0] ?? '';
    assert.match(rule, /max-width:\s*var\(--conversation-width, 860px\)/, selector);
  }
  assert.match(css, /\.chat-layout\.ide-mode \.messages > \*\s*\{[^}]*max-width:\s*none/);
});

test('happy：工具卡片去阴影与渐变，执行区与最终回答建立清晰视觉留白和对比度令牌', () => {
  assert.match(css, /--text-muted:\s*#667085/);
  assert.match(css, /\.tool-card\s*\{[^}]*box-shadow:\s*none/);
  assert.match(css, /\.tool-card\.open\s*\{[^}]*box-shadow:\s*none/);
  assert.match(css, /\.messages\s*\{[^}]*overflow-anchor:\s*auto/);
  assert.match(css, /\.assistant-row > :is\(\.tool-card, \.tool-fold, \.turn-fold, \.subagent-group, \.reason-block\) \+ \.answer\s*\{\s*margin-top:\s*14px/);
  assert.match(css, /\.subagent-group-head\s*\{/);
});

test('happy：侧栏工具菜单可折叠并持久化，工作区分组去外框，运行状态条与产物卡片样式统一', () => {
  const sidebarSrc = readFileSync(new URL('../src/components/Sidebar.tsx', import.meta.url), 'utf8');
  assert.match(sidebarSrc, /NAV_OPEN_KEY = 'paw-sidebar-nav-open'/);
  assert.match(sidebarSrc, /className=\{'side-nav-toggle'/);
  assert.match(css, /\.task-ws-group\s*\{[^}]*border:\s*0/);
  assert.match(css, /\.run-status-banner\s*\{/);
  assert.match(css, /\.deliverable-card\s*\{[^}]*border-radius:\s*10px/);
  assert.match(css, /\.empty-prompt-card\s*\{[^}]*box-shadow:\s*none/);
  const activeTaskRule = css.split('\n.task-row.active {')[1]?.split('}')[0] ?? '';
  assert.doesNotMatch(activeTaskRule, /inset\s+\d+px\s+0/, '回归：圆角任务行选中态不得使用左侧 inset 阴影导致圆角折弯');
  assert.match(activeTaskRule, /background:\s*var\(--side-selected\)/);
});

test('happy：保留轻量导航、无框顶栏、圆形主操作和可折叠侧栏搜索', () => {
  const sidebarSrc = readFileSync(new URL('../src/components/Sidebar.tsx', import.meta.url), 'utf8');
  assert.match(css, /\.new-btn\s*\{[^}]*background:\s*transparent/, '新会话入口应为扁平轻量导航行，不使用高饱和渐变块');
  assert.match(css, /\.send-btn\s*\{[^}]*background:\s*var\(--brand\)/, '发送按钮跟随主色');
  assert.match(css, /\.topbar-icon\s*\{[^}]*border:\s*1px solid transparent/, '顶栏图标应为无边框幽灵按钮');
  assert.match(css, /\.chat-col\.is-empty\s+\.messages\s*\{[^}]*justify-content:\s*safe center/, '空会话欢迎态应垂直居中留白');
  assert.match(sidebarSrc, /const \[searchOpen, setSearchOpen\] = useState\(false\)/, '侧栏搜索栏默认折叠，点击顶栏搜索图标展开');
});

test('回归：工具进度条不依赖主色，工作区分组带分隔线与树状缩进导轨且行尾操作 hover 显隐', () => {
  const sidebarSrc = readFileSync(new URL('../src/components/Sidebar.tsx', import.meta.url), 'utf8');
  const progressRule = css.split('\n.todo-progress-fill {')[1]?.split('}')[0] ?? '';
  assert.doesNotMatch(progressRule, /var\(--brand\)/, '进度条填充色不应随主色改变');
  assert.match(css, /\.todo-progress-fill\.is-done\s*\{[^}]*background:\s*#22C55E/, '完成态进度条应呈柔和绿色');
  assert.match(css, /\.task-ws-group \+ \.task-ws-group\s*\{[^}]*border-top:/, '相邻工作区分组之间应有清晰分隔线');
  assert.match(css, /\.task-ws-list\s*\{[^}]*border-left:/, '工作区下会话列表应有树状缩进导轨线以区分层级');
  assert.match(css, /\.task-ws-actions\s*\{[^}]*opacity:\s*0/, '工作区行尾操作按钮默认隐藏，hover 再显现');
  assert.match(sidebarSrc, /showMeta \? ' has-meta' : ' compact'/, '已完成普通会话行应采用紧凑单行展示');
});

test('回归：隐藏的项目操作不应占用项目名宽度，展开工具列表后仍能滚动查看会话', () => {
  const actions = css.split('\n.task-ws-actions {')[1]?.split('}')[0] ?? '';
  assert.match(actions, /max-width:\s*0/);
  assert.match(css, /\.task-ws-head:focus-within \.task-ws-actions\s*\{[^}]*max-width:\s*max-content/);
  const tools = css.split('\n.side-nav-list {')[1]?.split('}')[0] ?? '';
  assert.match(tools, /max-height:/);
  assert.match(tools, /overflow-y:\s*auto/);
});

test('happy：对话运行中输入框亮起橙色呼吸灯边框', () => {
  const idle = renderComposer();
  assert.doesNotMatch(idle, /composer is-running/, '空闲时不该有运行态边框');
  const running = renderComposer({ busy: true });
  assert.match(running, /composer is-running/, '运行中应挂上 is-running 类');
  assert.match(css, /\.composer\.is-running[^{]*\{[^}]*border-color:\s*#F9D8C6/, '运行态边框应是浅粉橘');
  assert.match(css, /@keyframes composer-breathe[\s\S]{0,400}?border-color:\s*#FADFCC/, '呼吸灯的静息色要浅');
  assert.match(css, /@keyframes composer-breathe[\s\S]{0,400}?border-color:\s*#F3AC80/, '呼吸灯的峰值色是暖橘');
  // 光晕幅度要克制：超过 4px 就太抢眼了
  const breathe = css.slice(css.indexOf('@keyframes composer-breathe'));
  const spreads = [...breathe.matchAll(/box-shadow:\s*0 0 (\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(spreads.length > 0, '呼吸动画应有光晕');
  assert.ok(Math.max(...spreads) <= 4, `光晕最大扩散应不超过 4px，实测 ${Math.max(...spreads)}px`);
  assert.match(css, /@keyframes composer-breathe\s*\{/, '应有呼吸动画');
  assert.match(css, /\.composer\.is-running[^{]*\{[^}]*animation:\s*composer-breathe/, '运行态应挂上呼吸动画');
  assert.match(css, /prefers-reduced-motion:[^}]*\.composer\.is-running[^}]*animation:\s*none/, '应尊重系统的减弱动效设置');
});

test('happy：输入框保留模式、模型和发送操作，工作区在下方独立切换', () => {
  const html = renderComposer();
  const [editor, footer] = html.split('class="composer-footer"');
  assert.match(editor!, /composer-mode-group.*model-btn-name.*send-btn/);
  assert.doesNotMatch(editor!, /class="ws-picker"/);
  assert.match(footer ?? '', /ws-picker.*ws-chip.*footnote/);
});

test('回归：侧栏颜色来自窗口背后，不能将渐变画进侧栏或白色对话区', () => {
  const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split('}')[0] ?? '';
  assert.match(rule('html.paw-mac'), /background:\s*transparent/);
  assert.match(rule('.paw-mac .sidebar'), /background:\s*transparent/);
  assert.match(rule('.sidebar'), /background:\s*var\(--side\)/);
  assert.match(rule('.main'), /background:\s*var\(--bg\)/);
  for (const selector of ['.sidebar', '.paw-mac .sidebar', '.chat-col']) {
    assert.doesNotMatch(rule(selector), /gradient\(/, selector);
  }
  assert.match(rule('.bubble'), /background:\s*var\(--bubble-bg\)/);
});

test('回归：新会话输入框居中后窄分栏中的上下文菜单不能超出窗口上沿', () => {
  const menu = css.split('\n.chat-col.is-empty .context-meter-menu {')[1]?.split('}')[0] ?? '';
  assert.match(menu, /max-height:[^;]*vh/);
  assert.match(menu, /overflow-y:\s*auto/);
});

test('回归：任务和收件箱胶囊应铺满侧栏内宽、两项等宽且外框清晰', () => {
  const track = css.split('\n.side-view-switch {')[1]?.split('}')[0] ?? '';
  assert.doesNotMatch(track, /width:\s*fit-content|align-self:\s*flex-start/);
  assert.match(track, /margin:\s*\d+px var\(--side-inset\) \d+px/);
  assert.match(track, /display:\s*grid/);
  assert.match(track, /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(track, /border:\s*1px solid (?!transparent)/);
  assert.match(css, /\.side-view-btn\.active\s*\{[^}]*background:\s*var\(--bg\)[^}]*box-shadow:/);
});

test('回归：侧栏会话选中时不应额外加粗标题', () => {
  assert.doesNotMatch(css, /\.task-row\.active(?:\s+\.task-row-title)?\s*\{[^}]*font-weight:/);
  assert.doesNotMatch(css, /\.session-item\.active\b[^{]*\{[^}]*font-weight:/);
});

console.log(`\n${pass}/16 composer-layout tests passed`);

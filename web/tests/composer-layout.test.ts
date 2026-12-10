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
  assert.match(html, /title="选择系统连接"/);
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

console.log(`\n${pass}/3 composer-layout tests passed`);

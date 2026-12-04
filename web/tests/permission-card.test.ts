// 权限确认卡：全局许可入口必须和服务端给出的会话放行选项一致。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PermissionDecision } from '@paw/shared';
import PermissionCard, { type PermissionAskItem } from '../src/components/PermissionCard.js';
import ToolsPage, { mergeToolRuleSelection } from '../src/components/ToolsPage.js';

let pass = 0;
const test = (label: string, fn: () => void) => {
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const ask = (tool: string, options: PermissionDecision[]): PermissionAskItem => ({
  id: 'a1',
  sessionId: 's1',
  messageId: 'm1',
  toolCallId: 't1',
  tool,
  title: tool,
  detail: 'detail',
  options,
  status: 'pending',
});

const render = (tool: string, options: PermissionDecision[]) => renderToStaticMarkup(createElement(PermissionCard, {
  ask: ask(tool, options),
  onDecide: () => {},
  onAllowGlobal: () => {},
}));

const globalButton = (html: string) => html.match(/<button[^>]*>所有新会话允许<\/button>/)?.[0] ?? '';

test('回归：高风险工具全局入口要可见但禁用并说明原因', () => {
  const highRiskOptions: PermissionDecision[] = ['allow_once', 'deny', 'deny_session'];
  for (const tool of ['git_push', 'git_revert', 'docker_container_manage', 'k8s_apply']) {
    const button = globalButton(render(tool, highRiskOptions));
    assert.ok(button, `${tool} 应显示全局入口，不能静默消失`);
    assert.match(button, /disabled/);
    assert.match(button, /高风险工具必须逐次授权/);
  }
});

test('普通工具仍可从权限卡加入全局许可', () => {
  const button = globalButton(render('write_file', ['allow_once', 'deny', 'allow_session', 'deny_session']));
  assert.ok(button);
  assert.doesNotMatch(button, /disabled/);
});

test('高风险或终端工具在工作区会话中显示细粒度「本工作区允许」按钮且可点击', () => {
  const html = renderToStaticMarkup(createElement(PermissionCard, {
    ask: {
      ...ask('docker_container_manage', ['allow_once', 'allow_workspace', 'deny', 'deny_session']),
      workspace: '/tmp/demo-ws',
      suggestedRule: 'docker_container_manage(exec:psql *)',
    },
    onDecide: () => {},
    onAllowGlobal: () => {},
  }));
  const wsBtn = html.match(/<button[^>]*>本工作区允许 docker_container_manage\(exec:psql \*\)<\/button>/)?.[0] ?? '';
  assert.ok(wsBtn, '应展示带细粒度推荐规则的本工作区允许按钮');
  assert.doesNotMatch(wsBtn, /disabled/);
});

test('happy：权限许可页同时支持当前工作区细粒度规则与全局许可管理', () => {
  const html = renderToStaticMarkup(createElement(ToolsPage, {
    initialTab: 'permissions',
    activeWorkspace: '/Users/demo/project',
    initialWorkspaceMap: {
      '/Users/demo/project': {
        allow: ['run_command(pnpm *)'],
        deny: ['git_push'],
      },
    },
    globalAllow: ['write_file'],
    onAddGlobal: async () => ({ ok: true, rejected: false }),
    onRemoveGlobal: () => {},
  }));
  assert.match(html, /工作区工具许可/);
  assert.match(html, /run_command\(pnpm \*\)/);
  assert.match(html, /git_push/);
  assert.match(html, /输入工具名/);
  assert.match(html, /添加/);
  assert.match(html, /write_file/);
});

test('happy：已有工具可多选，下拉里没有的再自己输入', () => {
  assert.deepEqual(
    mergeToolRuleSelection(['write_file', 'docker_container_manage'], 'run_command(pnpm *)'),
    ['write_file', 'docker_container_manage', 'run_command(pnpm *)'],
  );
  assert.deepEqual(mergeToolRuleSelection(['write_file'], '   '), ['write_file']);
  assert.deepEqual(mergeToolRuleSelection([], 'git_push'), ['git_push']);
});

test('回归：权限页工作区与规则类型不再使用原生下拉', () => {
  const html = renderToStaticMarkup(createElement(ToolsPage, {
    initialTab: 'permissions',
    activeWorkspace: '/Users/demo/project',
    initialKnownTools: ['write_file', 'git_push'],
    globalAllow: [],
    onAddGlobal: async () => ({ ok: true, rejected: false }),
    onRemoveGlobal: () => {},
  }));
  assert.doesNotMatch(html, /<select/);
  assert.match(html, /选择工作区/);
  assert.match(html, /选择工具/);
  assert.match(html, /可多选/);
});

console.log(`\n${pass}/6 permission-card tests passed`);

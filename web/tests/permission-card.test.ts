// 权限确认卡：全局许可入口必须和服务端给出的会话放行选项一致。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PermissionDecision } from '@paw/shared';
import PermissionCard, { type PermissionAskItem } from '../src/components/PermissionCard.js';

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

test('回归：高风险工具权限卡仍显示“所有新会话允许”，点了加不进全局许可', () => {
  const highRiskOptions: PermissionDecision[] = ['allow_once', 'deny', 'deny_session'];
  for (const tool of ['git_push', 'git_revert', 'docker_container_manage', 'k8s_apply']) {
    assert.ok(!render(tool, highRiskOptions).includes('所有新会话允许'), `${tool} 不应提供全局许可入口`);
  }
});

test('普通工具仍可从权限卡加入全局许可', () => {
  assert.match(render('write_file', ['allow_once', 'deny', 'allow_session', 'deny_session']), /所有新会话允许/);
});

console.log(`\n${pass}/2 permission-card tests passed`);

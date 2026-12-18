import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ViewMessage } from '@paw/shared';
import type { LocalSubagent } from '../lib/session-sync';
import { activeRunStatusLabel, fmtDuration } from '../lib/tool-execution';

const labels = { running: '运行中', completed: '已完成', aborted: '已中止', timeout: '超时', error: '失败', limit: '达到上限' };

function collect(message: ViewMessage) {
  const tools = new Map<string, number>();
  const agents: LocalSubagent[] = [];
  let calls = 0;
  let todos: ViewMessage['todos'];
  let hasTodoWrite = false;
  for (const b of message.content) {
    if (b.type !== 'tool-call' || b.name === 'user_steer') continue;
    calls++;
    tools.set(b.name, (tools.get(b.name) ?? 0) + 1);
    if (b.subagent) agents.push(b.subagent);
    if (b.name !== 'todo_write') continue;
    hasTodoWrite = true;
    if (b.ok === true && Array.isArray(b.args?.todos)) {
      todos = b.args.todos.filter(t => typeof t?.content === 'string');
    }
  }
  // tool_start 会提前覆盖 message.todos，只有缺少清单工具块时才信任它。
  todos ??= hasTodoWrite ? [] : message.todos ?? [];
  return { calls, tools, agents, todos, done: todos.filter(t => t.status === 'completed').length };
}

function AgentHud({ message, running }: { message: ViewMessage; running: boolean }) {
  const live = running && !message.error && !message.stopped && message.durationMs == null;
  const { calls, tools, agents, todos, done } = useMemo(() => collect(message), [message]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  if (!live && !calls && !todos.length) return null;
  const status = live ? activeRunStatusLabel(message.content) : message.stopped ? '已停止' : message.error ? '出错' : '本轮统计';
  const duration = live ? now - message.ts : message.durationMs;
  const todoPct = todos.length ? Math.round((done / todos.length) * 100) : 0;
  const inProgressTodos = todos.filter(t => t.status === 'in_progress');
  return (
    <details className="agent-hud">
      <summary className="run-status-banner" title={status}>
        {live && <span className="run-status-dot" aria-hidden="true" />}
        <span className="run-status-text">{status}</span>
        <span className="hud-metrics">
          {duration != null && <span className="run-status-elapsed">{fmtDuration(duration)}</span>}
          <span className="hud-metric-pill">工具 {calls}</span>
          {agents.length > 0 && <span className="hud-metric-pill">子代理 {agents.length}</span>}
          {todos.length > 0 && <span className="hud-metric-pill">任务 {done}/{todos.length}</span>}
        </span>
        <ChevronDown size={14} className="hud-chevron" aria-hidden="true" />
      </summary>
      <div className="hud-body">
        <div className="hud-overview">
          <span className="hud-overview-status">{status}{duration != null && ` · 耗时 ${fmtDuration(duration)}`}</span>
          {todos.length > 0 && (
            <span className="hud-todo-summary">
              <span>任务 {done}/{todos.length} 已完成</span>
              <span className="hud-mini-bar" aria-hidden="true">
                <span className="hud-mini-bar-fill" style={{ width: `${todoPct}%` }} />
              </span>
            </span>
          )}
        </div>
        {inProgressTodos.length > 0 && (
          <div className="hud-todos">
            {inProgressTodos.map((t, i) => (
              <div key={i} className="hud-todo-active">
                <span className="hud-todo-dot" aria-hidden="true" />
                <span>{live ? '进行中' : '未完成'}：{t.content}</span>
              </div>
            ))}
          </div>
        )}
        {agents.length > 0 && (
          <div className="hud-agents">
            {agents.map(a => {
              const active = a.status === 'running';
              const elapsed = a.seconds != null ? fmtDuration(a.seconds * 1000)
                : active && live && a.receivedAt != null ? `约 ${fmtDuration(now - a.receivedAt)}` : '';
              const stateClass = active && live ? 'is-running'
                : a.status === 'completed' ? 'is-done'
                  : 'is-warn';
              return (
                <div key={a.id} className={'hud-agent ' + stateClass}>
                  <span className="hud-agent-main">
                    <span className="hud-agent-dot" aria-hidden="true" />
                    <span className="hud-agent-type">{a.agentName}</span>
                    <span className="hud-agent-name" title={a.name}>{a.name}</span>
                  </span>
                  <span className="hud-agent-status">{active && !live ? '未返回结果' : labels[a.status]} {elapsed}</span>
                </div>
              );
            })}
          </div>
        )}
        {calls > 0 && (
          <div className="hud-tools">
            <span className="hud-tools-label">本轮工具 {calls} 次</span>
            <div className="hud-tool-chips">
              {Array.from(tools, ([name, count]) => (
                <span key={name} className="hud-tool-chip">{name} × {count}</span>
              ))}
            </div>
          </div>
        )}
      </div>
    </details>
  );
}

export default memo(AgentHud);

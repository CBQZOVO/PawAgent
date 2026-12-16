import { useState } from 'react';
import { Check, ChevronDown, Circle, ListChecks } from 'lucide-react';
import type { CardProps, ToolCardMeta } from './types';
import { LoadingDots, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = { name: 'todo', order: 80, toolNames: ['todo_write'] };

/** todo_write：进度条 + 勾选列表，默认展开 */
export default function TodoCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(true);
  const todos = (Array.isArray(tool.args?.todos) ? tool.args!.todos : []) as { content?: string; status?: string }[];
  const doneCount = todos.filter((t) => t.status === 'completed').length;
  const pct = todos.length ? Math.round((doneCount / todos.length) * 100) : 0;
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  return (
    <div className={'tool-card todo-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <ListChecks size={13} className="search-globe" />
        <span className="tool-title">{tool.summary || '任务清单'}</span>
        {doneCount < todos.length && !busy ? (
          <span className="tool-name todo-gap">{doneCount}/{todos.length} · 差 {todos.length - doneCount} 项</span>
        ) : (
          <span className="tool-name">{doneCount}/{todos.length}</span>
        )}
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {open && (
        <div className="todo-body">
          <div className="todo-progress"><div className={'todo-progress-fill' + (pct >= 100 ? ' is-done' : '')} style={{ width: `${pct}%` }} /></div>
          {todos.map((t, i) => {
            const item = t as { id?: string; content?: string; status?: string; dependsOn?: string[] };
            return (
              <div key={i} className={'todo-item ' + (item.status || 'pending')}>
                {item.status === 'completed' ? <Check size={13} className="todo-check" />
                  : item.status === 'in_progress'
                    ? (busy
                      ? <span className="todo-doing"><LoadingDots /></span>
                      : <span className="todo-stalled" title="这轮已经结束，这一项没有收尾"><Circle size={11} /></span>)
                    : <Circle size={11} className="todo-pending" />}
                <span>
                  {item.id ? `[${item.id}] ` : ''}
                  {item.content}
                  {item.dependsOn?.length ? ` (依赖: ${item.dependsOn.join(', ')})` : ''}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

import { useState } from 'react';
import { Bot, Brain, Check, ChevronDown, ExternalLink } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { visibleSubagentSteps } from '../../lib/session-sync';
import type { CardProps, ToolCardMeta } from './types';
import { LoadingDots } from './shared';
import Markdown from '../Markdown';

export const cardMeta: ToolCardMeta = {
  name: 'subagent',
  order: 10,
  matches: (tool) => tool.name === 'subagent' && !!tool.subagent,
};

const STATUS_TEXT: Record<string, string> = {
  running: '运行中', completed: '完成', error: '失败', aborted: '被停止', timeout: '超时', limit: '轮次上限',
};

/** 老会话的 tool.output 带 `[子代理 …]` 状态头，新版只有正文；展示时统一只留结论正文 */
function summaryBody(output: string): string {
  return output.replace(/^\[子代理[^\]]*\]\s*\n?/, '').trim();
}

/** 子代理卡片：运行中实时步骤，完成后收成摘要 */
export default function SubagentCard({ tool, stopped, onOpenSession }: CardProps) {
  const [open, setOpen] = useState(false);
  const subagent = tool.subagent;
  if (!subagent) return null;
  const running = subagent.status === 'running' && !stopped;
  const visible = open || running;
  const dotClass = subagent.status === 'completed' ? ' ok' : running ? ' running' : ' fail';
  const dot = subagent.status === 'completed' ? <Check size={11} /> : running ? <LoadingDots light /> : '!';
  const summary = running ? '' : summaryBody(tool.output || '');
  const steps = visibleSubagentSteps(subagent.steps, summary, running);

  return (
    <div className={'tool-card subagent-card' + (visible ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <span className={'tool-dot' + dotClass}>{dot}</span>
        <Bot size={13} className="search-globe" />
        <span className="tool-title">{subagent.name}</span>
        <span className="tool-name">{subagent.agentName}</span>
        {!running && subagent.seconds !== undefined && (
          <span className="subagent-meta">
            {STATUS_TEXT[subagent.status]} · {subagent.seconds.toFixed(0)}s
            {subagent.tokens ? ` · ${(subagent.tokens.prompt + subagent.tokens.completion).toLocaleString()} tok` : ''}
          </span>
        )}
        <ChevronDown size={12} className={visible ? 'rot' : ''} />
      </button>
      {visible && (
        <div className="subagent-body">
          {steps.map((st, i) => (
            st.kind === 'tool' ? (
              <div key={i} className="subagent-step tool">
                <span className={'subagent-step-dot' + (st.ok === false ? ' fail' : st.ok ? ' ok' : '')} />
                <code>{st.tool}</code>
                <span>{toolStepSummary(st.tool || '', {}, st.text !== st.tool ? st.text : undefined)}</span>
              </div>
            ) : st.kind === 'reasoning' ? (
              // 子代理的思考过程：与工具步骤交错展示，让用户看得到它「先想再搜」而不是无脑铺开搜索
              <div key={i} className="subagent-step reasoning">
                <Brain size={11} className="subagent-reasoning-icon" />
                <span>{st.text}</span>
              </div>
            ) : st.kind === 'error' ? (
              <div key={i} className="subagent-step error">{st.text}</div>
            ) : st.kind === 'text' ? (
              <div key={i} className="subagent-step text">{st.text}</div>
            ) : null
          ))}
          {running && <div className="subagent-running"><LoadingDots /> 子代理正在工作…</div>}
          {stopped && subagent.status === 'running' && <div className="subagent-running stopped-hint">已停止</div>}
          {summary && (
            <>
              <div className="subagent-summary-label">结论摘要</div>
              <div className="tool-output subagent-output subagent-markdown">
                <Markdown>{summary}</Markdown>
              </div>
            </>
          )}
          {!running && onOpenSession && (
            <button className="subagent-open-session" onClick={() => onOpenSession(subagent.id)}>
              <ExternalLink size={11} /> 查看完整过程
            </button>
          )}
        </div>
      )}
    </div>
  );
}

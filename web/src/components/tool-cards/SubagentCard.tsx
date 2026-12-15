import { useState } from 'react';
import { Bot, Brain, Check, ChevronDown, ChevronRight, ExternalLink, ListTree } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { resolveSubagentCardVisible, visibleSubagentSteps } from '../../lib/session-sync';
import { extractErrorSnippet } from '../../lib/tool-execution';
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

/** 把步骤文本里的 `code` 和 **bold** 渲染成轻量样式，避免裸露反引号 */
function InlineFormattedText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          return <code className="sa-inline-code" key={i}>{part.slice(1, -1)}</code>;
        }
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          return <strong key={i}>{part.slice(2, -2)}</strong>;
        }
        return <span key={i}>{part}</span>;
      })}
    </>
  );
}

/** 子代理卡片：运行中实时滚动展示步骤；完成后结论置顶，执行轨迹默认折叠且限高滚动，避免拉出几千像素长卡片 */
export default function SubagentCard({ tool, stopped, onOpenSession }: CardProps) {
  // null 表示跟随默认策略（运行中展开、结束后收起）；用户点击后锁定显式状态，支持运行中手动折叠
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const subagent = tool.subagent;
  if (!subagent) return null;

  const running = subagent.status === 'running' && !stopped;
  const failed = !running && subagent.status !== 'completed';
  const visible = resolveSubagentCardVisible(userOpen, running);
  const dotClass = subagent.status === 'completed' ? ' ok' : running ? ' running' : ' fail';
  const dot = subagent.status === 'completed' ? <Check size={11} /> : running ? <LoadingDots light /> : '!';
  const summary = running ? '' : summaryBody(tool.output || '');
  const steps = visibleSubagentSteps(subagent.steps, summary, running);
  const errorStep = steps.find((s) => s.kind === 'error');
  const errorPreview = failed
    ? extractErrorSnippet(errorStep?.text || summary, STATUS_TEXT[subagent.status] || '子代理执行异常')
    : '';
  const toolStepCount = steps.filter((s) => s.kind === 'tool').length;
  // 运行中或无结论摘要时直接展开轨迹；完成后若有摘要，默认收起轨迹避免撑爆页面
  const showSteps = running || !summary || stepsExpanded;

  return (
    <div className={'tool-card subagent-card' + (visible ? ' open' : '')}>
      <button className="tool-head" onClick={() => setUserOpen(!visible)}>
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

      {!visible && failed && (
        <div className="tool-error-preview" onClick={() => setUserOpen(true)}>
          <span className="tool-error-preview-text">{errorPreview}</span>
          <span className="tool-error-preview-link">查看详情</span>
        </div>
      )}

      {visible && (
        <div className="subagent-body">
          {summary && (
            <div className="sa-summary-box">
              <div className="sa-summary-head">
                <span className="sa-summary-label">结论摘要</span>
                {!running && onOpenSession && (
                  <button
                    type="button"
                    className="tc-mini-btn"
                    onClick={() => onOpenSession(subagent.id)}
                  >
                    <ExternalLink size={11} /> 查看完整过程
                  </button>
                )}
              </div>
              <div className="tool-output tool-markdown subagent-output subagent-markdown">
                <Markdown>{summary}</Markdown>
              </div>
            </div>
          )}

          {steps.length > 0 && (
            <div className="sa-timeline-section">
              {!running && (
                <button
                  type="button"
                  className="sa-timeline-toggle"
                  onClick={() => setStepsExpanded((v) => !v)}
                >
                  {showSteps ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <ListTree size={12} />
                  <span>执行过程</span>
                  <span className="sa-step-count">
                    {toolStepCount > 0 ? `${toolStepCount} 次工具 · ${steps.length} 步` : `${steps.length} 步`}
                  </span>
                </button>
              )}

              {showSteps && (
                <div className="sa-timeline-scroll">
                  {steps.map((st, i) => (
                    st.kind === 'tool' ? (
                      <div key={i} className="subagent-step tool">
                        <span className={'subagent-step-dot' + (st.ok === false ? ' fail' : st.ok ? ' ok' : '')} />
                        <code>{st.tool}</code>
                        <span className="sa-tool-desc">
                          {toolStepSummary(st.tool || '', {}, st.text !== st.tool ? st.text : undefined)}
                        </span>
                      </div>
                    ) : st.kind === 'reasoning' ? (
                      <div key={i} className="subagent-step reasoning">
                        <Brain size={11} className="subagent-reasoning-icon" />
                        <span><InlineFormattedText text={st.text} /></span>
                      </div>
                    ) : st.kind === 'error' ? (
                      <div key={i} className="subagent-step error">{st.text}</div>
                    ) : st.kind === 'text' ? (
                      <div key={i} className="subagent-step text">
                        <InlineFormattedText text={st.text} />
                      </div>
                    ) : null
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 底部状态条：运行指示 / 停止提示 / 跳转入口归拢到一条里；运行中也允许点开实时看完整过程 */}
          {(running || (stopped && subagent.status === 'running') || (!summary && onOpenSession)) && (
            <div className="subagent-footer">
              {running && <div className="subagent-running"><LoadingDots /> 子代理正在工作…</div>}
              {stopped && subagent.status === 'running' && <div className="subagent-running stopped-hint">已停止</div>}
              {!summary && onOpenSession && (
                <button type="button" className="subagent-open-session" onClick={() => onOpenSession(subagent.id)}>
                  <ExternalLink size={11} /> 查看完整过程
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

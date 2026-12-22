import { memo, useState } from 'react';
import { Activity, ArrowRightLeft, Bot, Brain, Check, ChevronDown, ClipboardType, Copy, CornerUpLeft, Database, FileDown, Folder, Link2, MessageSquare, Pencil, Play, Plug, Sparkles, Trash2 } from 'lucide-react';
import FileBadge from './FileBadge';
import { messageText, splitAttachmentPlaceholders, type ContentBlock, type PermissionDecision, type ToolCallBlock, type ViewMessage } from '@paw/shared';
import { extractSources } from '../lib/search-results';
import { extractSkillRefs } from '../lib/skill-refs';
import { interleavePermissionAsks } from '../lib/session-sync';
import { attachmentKey, chipLabel, isDbContextAttachment, isPastedTextAttachment } from '../lib/attachments';
import { buildUserMessageCopyPayload, saveComposerClipboard } from '../lib/composer-clipboard';
import { hasBrowserScreenshotOutput } from '../lib/browser-card';
import { fmtDuration, foldGroupLabel, formatMessageTime, formatMessageTimeFull, groupExecutionBlocks, summarizeSubagentGroup } from '../lib/tool-execution';
import Markdown from './Markdown';
import AttachmentHoverArea from './AttachmentHoverArea';
import MessageEditor from './composer/MessageEditor';
import SourcesBlock from './SourcesBlock';
import ToolCard from './ToolCard';
import AskCard from './AskCard';
import PermissionCard, { type PermissionAskItem } from './PermissionCard';
import { WidgetCard, type WidgetHostApi } from './WidgetFrame';
import DeliverableCards from './DeliverableCards';

/** 一条消息：用户气泡右对齐（带复制）；助手 = 思考折叠 + 工具卡片 + 正文 + 底部工具条 */
/** 单块思考：每段独立折叠，不会因为后面的工具/正文又被并回顶部那一块 */
function ReasoningBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;
  return (
    <div className="reason-block">
      <button className="reason-head" onClick={() => setOpen((v) => !v)}>
        <Brain size={13} />
        <span>{open ? '收起思考' : '深度思考'}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {open && (
        <div className="reason-body">
          {text.split(/\n{2,}/).filter((p) => p.trim()).map((p, i) => <p key={i}>{p}</p>)}
        </div>
      )}
    </div>
  );
}

function MessageRow({ m, fallbackModel, streaming, workspace, onOpenSession, onPreviewAttachment, onPreviewFile, onOpenFilePanel, onRewind, onRevert, onFork, onExportPdf, onDelete, selectMode, selected, onToggleSelect, onAnswerAsk, widgetHost, permissionAsks, onDecidePermission, onAllowGlobal, onOpenTrace, planApproval, onApprovePlan }: {  m: ViewMessage;
  fallbackModel?: string;
  streaming?: boolean;
  /** 当前会话工作区根目录（解析产物相对路径用） */
  workspace?: string | null;
  onOpenSession?: (id: string) => void;
  /** 点附件卡片 → 右侧文件预览面板打开它 */
  onPreviewAttachment?: (a: import('@paw/shared').Attachment) => void;
  /** 点工具卡片或产物卡片里的文件名 → 预览该文件 */
  onPreviewFile?: (path: string) => void;
  /** 点「查看所有产物」→ 打开右侧文件预览面板 */
  onOpenFilePanel?: () => void;
  /** 编辑这条用户消息后重发：传新文本 */
  onRewind?: (newText: string, attachments: import('@paw/shared').Attachment[]) => Promise<boolean>;
  /** 回退：把对话和产物恢复到这条消息之前（会先弹确认框，由上层弹） */
  onRevert?: () => void;
  /** 从此消息分叉：保留原会话，工作区回退到分叉点 */
  onFork?: () => void;
  /** 导出当前消息/本轮问答为 PDF */
  onExportPdf?: () => void;
  /** 从当前会话历史中删除此消息（不动工作区文件） */
  onDelete?: () => void;
  /** 对话内多选导出模式 */
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  /** ask_user 卡片提交：答复文本作为下一条用户消息发出去 */
  onAnswerAsk?: (text: string) => boolean | Promise<boolean> | void;
  /** 自定义部件的宿主能力（清单 + 桥接回调） */
  widgetHost?: WidgetHostApi;
  /** 本条助手消息关联的严格模式权限确认卡 */
  permissionAsks?: PermissionAskItem[];
  onDecidePermission?: (id: string, decision: PermissionDecision) => void;
  /** 把工具加入全局许可（只影响之后新建的会话） */
  onAllowGlobal?: (ask: PermissionAskItem) => void;
  /** 点击耗时徽标打开本轮执行轨迹 */
  onOpenTrace?: () => void;
  /** 只读计划模式下，最后一条已完成的助手消息可批准计划并开始执行 */
  planApproval?: boolean;
  onApprovePlan?: () => void;
}) {
  const [showHandoff, setShowHandoff] = useState(false);
  const [copied, setCopied] = useState(false);
  // 已展开的探查/执行折叠组：key 用组里第一个工具的 id（比下标稳，流式时 items 会重算）
  const [openFolds, setOpenFolds] = useState<Set<string>>(new Set());
  // 用户手动折叠的并行子代理组（默认展开呈现进度列表）
  const [closedSubGroups, setClosedSubGroups] = useState<Set<string>>(new Set());
  // 轮次折叠（整轮过程收起）是否展开
  const [turnOpen, setTurnOpen] = useState(false);
  // 用户消息原地编辑（气泡变输入框）
  const [editing, setEditing] = useState(false);

  const copy = () => {
    // 用户消息：把选中的技能和附件一起复制，并同步写入剪贴板附件快照，
    // 粘贴到任意会话输入框时可将图片/文件完整还原为内联芯片（不再退化成 @image:xxx 纯文本）。
    const text = messageText(m);
    let copiedText = text;
    if (m.role === 'user') {
      const parsed = extractSkillRefs(text);
      const allSkills = [...new Set([...parsed.skillIds, ...(m.skillIds || [])])];
      const payload = buildUserMessageCopyPayload(parsed.text, m.attachments ?? [], allSkills);
      copiedText = payload.text;
      if (payload.attachments.length) {
        saveComposerClipboard(copiedText, payload.attachments);
      }
    }
    navigator.clipboard.writeText(copiedText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => { /* 剪贴板被拒（非安全上下文/权限）时静默失败，别抛未处理 rejection */ });
  };
  // 存量消息：content 里可能带 @skill:xxx 纯文本（复制粘贴来的），渲染时提取成 chip
  const rawText = messageText(m);
  const parsedUser = m.role === 'user' ? extractSkillRefs(rawText) : null;
  const displayText = parsedUser?.text ?? rawText;
  const displaySkills = [...new Set([...(parsedUser?.skillIds || []), ...(m.skillIds || [])])];

  if (m.role === 'user') {
    const timeText = formatMessageTime(m.ts);
    const timeFull = formatMessageTimeFull(m.ts);
    // 附件全部做成 inline chip 放在气泡内（WorkBuddy 同款：图片也只是「图标 + 名字」，
    // 不是缩略图）。挂在气泡外会显得像「空消息 + 一张卡片」，也跟文字脱节。
    const bubbleAtts = m.attachments ?? [];
    const bubbleSegs = splitAttachmentPlaceholders(displayText, bubbleAtts) ?? [
      ...bubbleAtts.map((att) => ({ kind: 'chip' as const, att })),
      { kind: 'text' as const, text: displayText },
    ];
    const startEdit = () => setEditing(true);
    if (editing) {
      return (
        <div className="row user-row" data-message-id={m.id}>
          <MessageEditor text={displayText} attachments={bubbleAtts} onCancel={() => setEditing(false)} onSubmit={onRewind} />
        </div>
      );
    }
    return (
      <div className={'row user-row' + (selectMode ? ' selectable' : '') + (selected ? ' is-selected' : '')} data-message-id={m.id}>
        {selectMode && (
          <label className="msg-select-check" title={selected ? '取消选中此消息' : '选中此消息（导出 PDF / 删除）'}>
            <input type="checkbox" checked={!!selected} onChange={() => onToggleSelect?.()} />
          </label>
        )}
        <div className="user-bubble-wrap">
          {m.handoff && (
            <div className={'msg-handoff-card' + (showHandoff ? ' open' : '')}>
              <button type="button" className="msg-handoff-head" onClick={() => setShowHandoff((v) => !v)}>
                <ArrowRightLeft size={12} />
                <span>会话交接单 · 来自「{m.handoff.fromTitle}」</span>
                <ChevronDown size={12} className={showHandoff ? 'rot' : ''} />
              </button>
              {showHandoff && (
                <div className="msg-handoff-body">
                  <Markdown>{m.handoff.summary}</Markdown>
                  {onOpenSession && (
                    <button type="button" className="msg-handoff-jump" onClick={() => onOpenSession(m.handoff!.fromSessionId)}>
                      查看原会话 →
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          <AttachmentHoverArea className="bubble" attachments={bubbleAtts}>
            {bubbleSegs.map((seg, i) => {
              if (seg.kind === 'text') return <span key={i}>{seg.text}</span>;
              const a = seg.att;
              return <span className={'bubble-chip' + (isDbContextAttachment(a) ? ' is-db' : isPastedTextAttachment(a) ? ' is-pasted' : '')} key={i}
                data-preview-image={a.kind === 'image' ? attachmentKey(a.name, a.size) : undefined}
                onClick={onPreviewAttachment ? () => onPreviewAttachment(a) : undefined}
                style={onPreviewAttachment ? { cursor: 'pointer' } : undefined}
                title={a.kind === 'image' ? undefined : a.name}>
                {a.kind === 'image'
                  ? <span className="attach-img-icon">▣</span>
                  : a.mime === 'inode/directory'
                    ? <Folder size={12} />
                    : isDbContextAttachment(a)
                      ? <Database size={12} />
                      : isPastedTextAttachment(a)
                        ? <ClipboardType size={12} />
                        : <FileBadge name={a.name} size={12} />}
                <span className="bubble-chip-name">{chipLabel(a.name)}</span>
              </span>;
            })}
          </AttachmentHoverArea>
          {/* 技能、引用会话和连接放气泡外面（右对齐），气泡内只留文字更干净 */}
          {(displaySkills.length || m.connectionCode || m.mcpServer || m.referencedSessions?.length) ? (
            <div className="msg-extras">
              {(m.referencedSessions || []).map((r) => (
                onOpenSession ? (
                  <button
                    type="button"
                    className="msg-skill-chip msg-session-ref-chip"
                    key={`ref-${r.sessionId}`}
                    title={`点击跳转到引用会话：${r.title}`}
                    onClick={() => onOpenSession(r.sessionId)}
                  >
                    <MessageSquare size={12} /> {r.title}
                  </button>
                ) : (
                  <span className="msg-skill-chip msg-session-ref-chip" key={`ref-${r.sessionId}`} title={`引用会话：${r.title}`}>
                    <MessageSquare size={12} /> {r.title}
                  </span>
                )
              ))}
              {displaySkills.map((id) => (
                <span className="msg-skill-chip" key={id} title={`本次使用了技能 ${id}`}>
                  <Sparkles size={12} /> {id}
                </span>
              ))}
              {m.connectionCode && (
                <span className="msg-skill-chip" title={`这条消息指定用系统连接 ${m.connectionCode}`}>
                  <Link2 size={12} /> {m.connectionCode}
                </span>
              )}
              {m.mcpServer && (
                <span className="msg-skill-chip is-mcp" title={`这条消息指定用 MCP 服务 ${m.mcpServer}`}>
                  <Plug size={12} /> {m.mcpServer}
                </span>
              )}
            </div>
          ) : null}
          {/* 具体时间常驻显示，操作按钮 hover 气泡时亮起 */}
          <div className="user-meta">
            {timeText && <span className="user-time" title={timeFull}>{timeText}</span>}
            <span className="user-meta-actions">
              <button className="user-act" onClick={copy} title={copied ? '已复制' : '复制'}>
                {copied ? <Check size={12} /> : <Copy size={12} />}
              </button>
              {onRevert && (
                <button className="user-act" onClick={onRevert} title="将对话及产物回退到此消息前">
                  <CornerUpLeft size={12} />
                </button>
              )}
              {onFork && (
                <button className="user-act" onClick={onFork} title="从此消息分叉出新会话（原会话保留）">
                  <ArrowRightLeft size={12} />
                </button>
              )}
              {onRewind && (
                <button className="user-act" onClick={startEdit} title="编辑">
                  <Pencil size={12} />
                </button>
              )}
              {onDelete && (
                <button className="user-act danger" onClick={onDelete} title="删除此消息">
                  <Trash2 size={12} />
                </button>
              )}
            </span>
          </div>
        </div>
      </div>
    );
  }
  // 直接按 content 数组的顺序渲染：text 块是 markdown，tool-call 块是卡片。
  // 两家（CodeBuddy 的 timeline、dsh 的 ContentBlock[]）都是这么遍历的。
  const blocks = m.content;

  // ── 轮次折叠 ──────────────────────────────────────────────────────
  // 回复结束后，把中间所有过程（工具调用、中间稿、提问卡）收成一行，
  // 只留最后那段正文。CodeBuddy、Mano 都是这个形态（dsh 里叫 turn-process）。
  // 流式进行中不折——过程要实时可见，这时折叠等于把正在发生的事藏起来。
  let lastTextIdx = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.type === 'text' && b.text.trim()) { lastTextIdx = i; break; }
  }
  const headRaw = lastTextIdx > 0 ? blocks.slice(0, lastTextIdx) : [];
  // 视觉成果块（widget / 成功的 render_mermaid / generate_image / 带截图的 browser_screenshot）：
  // 即使在最后一段正文前发出，回复结束后也必须留在折叠区外完整可见，不藏进「已处理 N 步」。
  const isDeliverableBlock = (b: ContentBlock): boolean =>
    b.type === 'widget'
    || (b.type === 'tool-call' && b.name === 'render_mermaid' && b.ok !== false && !!b.output)
    || (b.type === 'tool-call' && b.name === 'generate_image' && b.ok !== false && !!b.output)
    || (b.type === 'tool-call' && b.ok !== false && hasBrowserScreenshotOutput(b.name, b.output));
  const head = headRaw.filter((b) => !isDeliverableBlock(b) && b.type !== 'reasoning');
  // 有交错思考块的新消息不折过程：折叠会把中间的正文藏起来，用户就看不到「正文→思考→正文」的顺序。
  const turnFold = m.role === 'assistant' && !streaming && head.length > 0
    && !blocks.some((b) => b.type === 'reasoning');
  /** 折叠区之外、按顺序正常渲染的块（思考片段和成果块都留在原位，不被折进过程里） */
  const bodyBlocks = turnFold
    ? blocks.filter((b, i) => i >= lastTextIdx || isDeliverableBlock(b) || b.type === 'reasoning')
    : blocks;
  /** 折叠条上的步数：工具调用数（提问卡不算「步」） */
  const headSteps = head.filter((b) => b.type === 'tool-call').length;

  // 权限卡按 toolCallId 插回触发它的工具块后面：否则同一轮后续正文/工具会把卡顶到整轮末尾。
  // 找不到对应工具块的旧数据统一兜底到末尾，不能丢。
  const permissionList = permissionAsks ?? [];
  // 带审批卡的工具不进折叠/并行组：组内只有首个工具能匹配到权限卡，其余会被甩到消息末尾。
  const pinnedToolIds = new Set(permissionList.map((a) => a.toolCallId).filter(Boolean));
  const items = groupExecutionBlocks(bodyBlocks, { pinnedToolIds, streaming });
  const canRenderAsks = !!onDecidePermission && permissionList.length > 0;
  const renderAsks = (list: PermissionAskItem[], key: string) => (
    <div className="perm-list" key={key}>
      {list.map((a) => (
        <PermissionCard key={`${a.id}-${a.failedAt || 0}`} ask={a} onDecide={onDecidePermission!} onAllowGlobal={onAllowGlobal} />
      ))}
    </div>
  );
  return (
    <div className={'row assistant-row' + (selectMode ? ' selectable' : '') + (selected ? ' is-selected' : '')} data-message-id={m.id}>
      {selectMode && (
        <label className="msg-select-check" title={selected ? '取消选中此回复' : '选中此回复（导出 PDF / 删除）'}>
          <input type="checkbox" checked={!!selected} onChange={() => onToggleSelect?.()} />
        </label>
      )}
      {/* 新消息用 content 里的 reasoning 块按顺序穿插渲染；只有存量消息才回退到 m.reasoning */}
      {!blocks.some((b) => b.type === 'reasoning') && <ReasoningBlock text={m.reasoning || ''} />}
      {turnFold && (
        <div className="turn-fold">
          <button className="turn-fold-head" onClick={() => setTurnOpen((v) => !v)}>
            <ChevronDown size={12} className={`fold-chev${turnOpen ? '' : ' closed'}`} />
            <span>{headSteps > 0 ? `已处理 ${headSteps} 步` : '处理过程'}</span>
            {m.durationMs ? <span className="turn-fold-time">{fmtDuration(m.durationMs)}</span> : null}
          </button>
          {turnOpen && (
            <div className="turn-fold-body">
              {interleavePermissionAsks(head.map((b, i) => ({ id: 'id' in b && typeof b.id === 'string' ? b.id : '', b, i })), permissionList).map((entry, idx) => {
                if (entry.kind === 'asks') return canRenderAsks ? renderAsks(entry.asks, `hperm-${idx}`) : null;
                const { b, i } = entry.block;
                if (b.type === 'ask') {
                  return <AskCard key={`hask-${i}`} questions={b.questions} answer={b.answer}
                    onSubmit={onAnswerAsk ?? (() => {})} />;
                }
                if (b.type === 'tool-call') {
                  return <ToolCard key={b.id} tool={b} busy={false} stopped={m.stopped}
                    onOpenSession={onOpenSession} onPreviewFile={onPreviewFile} />;
                }
                if (b.type !== 'text') return null;
                const src = extractSources(b.text);
                return (
                  <div className="answer" key={`htxt-${i}`}>
                    <Markdown>{src?.body ?? b.text}</Markdown>
                    <SourcesBlock items={src?.items || []} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {interleavePermissionAsks(items.map((it, i) => ({ id: 'id' in it.block && typeof it.block.id === 'string' ? it.block.id : '', it, i })), permissionList).map((entry, idx) => {
        if (entry.kind === 'asks') return canRenderAsks ? renderAsks(entry.asks, `perm-${idx}`) : null;
        const { it, i } = entry.block;
        if (it.subagents) {
          const key = `sg-${it.subagents[0].id}`;
          const open = !closedSubGroups.has(key);
          const stat = summarizeSubagentGroup(it.subagents);
          const statLabel = stat.failed > 0
            ? `${stat.completed}/${stat.total} 已完成 · ${stat.failed} 失败`
            : `${stat.completed}/${stat.total} 已完成`;
          return (
            <div className="subagent-group" key={key}>
              <button
                type="button"
                className="subagent-group-head"
                onClick={() => setClosedSubGroups((prev) => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })}
              >
                <span className={'tool-dot' + (stat.running > 0 ? ' running' : stat.failed > 0 ? ' fail' : ' ok')}>
                  {stat.running > 0 ? <LoadingDots light /> : stat.failed > 0 ? '!' : <Check size={11} />}
                </span>
                <Bot size={14} className="search-globe" />
                <span>并行执行</span>
                <span className={'subagent-group-stat' + (stat.failed > 0 ? ' has-fail' : '')}>{statLabel}</span>
                <ChevronDown size={12} className={`fold-chev${open ? '' : ' closed'}`} />
              </button>
              {open && (
                <div className="subagent-group-body">
                  {it.subagents.map((t) => (
                    <ToolCard key={t.subagent?.id || t.id} tool={t} busy={streaming && t.ok === undefined} stopped={m.stopped}
                      onOpenSession={onOpenSession} onPreviewFile={onPreviewFile} />
                  ))}
                </div>
              )}
            </div>
          );
        }
        if (it.fold) {
          const key = it.fold[0].id;
          const open = openFolds.has(key);
          return (
            <div className="tool-fold" key={key}>
              <button
                type="button"
                className="tool-fold-head"
                onClick={() => setOpenFolds((prev) => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })}
              >
                <span className="tool-dot ok"><Check size={11} /></span>
                <span>{foldGroupLabel(it.fold)}</span>
                <span className="tool-fold-hint">{open ? '收起详情' : '展开详情'}</span>
                <ChevronDown size={12} className={`fold-chev${open ? '' : ' closed'}`} />
              </button>
              {open && (
                <div className="tool-fold-body">
                  {it.fold.map((t) => (
                    <ToolCard key={t.id} tool={t} busy={streaming && t.ok === undefined} stopped={m.stopped}
                      onOpenSession={onOpenSession} onPreviewFile={onPreviewFile} />
                  ))}
                </div>
              )}
            </div>
          );
        }
        if (it.block.type === 'ask') {
          return <AskCard key={`ask-${i}`} questions={it.block.questions} answer={it.block.answer}
            onSubmit={onAnswerAsk ?? (() => {})} />;
        }
        if (it.block.type === 'tool-call') {
          return <ToolCard key={it.block.id} tool={it.block} members={it.group} busy={streaming} stopped={m.stopped}
            onOpenSession={onOpenSession} onPreviewFile={onPreviewFile} />;
        }
        if (it.block.type === 'widget') {
          return widgetHost ? <WidgetCard key={it.block.id} block={it.block} host={widgetHost} messageId={m.id} /> : null;
        }
        if (it.block.type === 'reasoning') {
          return <ReasoningBlock key={`rsn-${i}`} text={it.block.text} />;
        }
        const src = extractSources(it.block.text);
        return (
          <div className="answer" key={`txt-${i}`}>
            <Markdown>{src?.body ?? it.block.text}</Markdown>
            <SourcesBlock items={src?.items || []} />
          </div>
        );
      })}
      {!streaming && blocks.length > 0 && (
        <DeliverableCards
          m={m}
          workspace={workspace}
          onPreviewFile={onPreviewFile}
          onOpenAll={onOpenFilePanel}
        />
      )}
      {m.error && <div className="msg-error">⚠️ {m.error}</div>}
      {blocks.length > 0 ? (
        // 底部工具条：生成中标识 + 耗时轨迹入口 + 复制 + 模型名（跟着最后一块走，不跟着正文走）
        <div className="msg-actions">
          {planApproval && !streaming && !m.stopped && !!messageText(m).trim() && onApprovePlan && (
            <button type="button" className="plan-approve-btn" onClick={onApprovePlan}
              title="退出只读计划模式，按上面的计划开始执行">
              <Play size={12} /> 批准计划并开始执行
            </button>
          )}
          {streaming && <span className="generating-hint"><LoadingDots /> 生成中…</span>}
          {m.stopped && <span className="generating-hint stopped-hint">已停止{m.durationMs ? ` · ${fmtDuration(m.durationMs)}` : ''}</span>}
          {!streaming && !m.stopped && m.durationMs && !turnFold ? (
            onOpenTrace ? (
              <button type="button" className="trace-trigger" onClick={onOpenTrace} title="查看本轮执行轨迹与耗时分解">
                <Activity size={12} /> 已完成 {fmtDuration(m.durationMs)}
              </button>
            ) : (
              <span className="generating-hint">已完成 {fmtDuration(m.durationMs)}</span>
            )
          ) : !streaming && !m.stopped && m.durationMs && turnFold && onOpenTrace ? (
            <button type="button" className="trace-trigger" onClick={onOpenTrace} title="查看本轮执行轨迹与耗时分解">
              <Activity size={12} /> 轨迹
            </button>
          ) : null}
          {!streaming && onFork && (
            <button className="action-btn" onClick={onFork} title="从此消息分叉出新会话（原会话保留）">
              <ArrowRightLeft size={13} />
            </button>
          )}
          {!streaming && onExportPdf && (
            <button className="action-btn" onClick={onExportPdf} title="导出本轮问答为 PDF">
              <FileDown size={13} />
            </button>
          )}
          {!streaming && onDelete && (
            <button className="action-btn danger" onClick={onDelete} title="删除此回复">
              <Trash2 size={13} />
            </button>
          )}
          <button className="action-btn" onClick={copy} title={copied ? '已复制' : '复制'}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          {(m.model || fallbackModel) && <span className="action-model">{m.model || fallbackModel}</span>}
          {(() => {
            const at = !streaming && m.durationMs != null ? m.ts + m.durationMs : m.ts;
            const text = formatMessageTime(at);
            return text ? <span className="msg-time" title={formatMessageTimeFull(at)}>{text}</span> : null;
          })()}
        </div>
      ) : m.stopped ? (
        <div className="thinking stopped-hint">已停止生成</div>
      ) : streaming ? (
        <div className="thinking">
          <LoadingDots /> 深度思考中…
        </div>
      ) : null}
    </div>
  );
}

function LoadingDots({ light }: { light?: boolean }) {
  return <span className={'loading-dots' + (light ? ' loading-dots-light' : '')} aria-label="生成中"><i /><i /><i /></span>;
}

/**
 * 只按「消息内容 + 是否在流式」判断要不要重渲染，忽略回调函数的引用变化。
 *
 * 为什么需要：一轮流式回复里每个 delta 都会 setSessions，父组件重渲染会把
 * 列表里所有消息一起 render（那个会话有 167 个工具卡片）。长任务跑到后面
 * 就是每帧上千个 VNode，把 Blink 的堆压爆（2026-11-22 白屏的直接诱因）。
 * 回调都是内联箭头，引用每次都变，默认的浅比较在这里等于没 memo，
 * 所以显式比较。回调里用的都是 setState / ref，忽略引用不会读到过期状态；
 * 而 m 变了（新消息、内容更新）一定会重新渲染，不会漏更新。
 */
export default memo(MessageRow, (a, b) =>
  a.m === b.m
  && a.streaming === b.streaming
  && a.workspace === b.workspace
  && a.fallbackModel === b.fallbackModel
  && a.widgetHost === b.widgetHost
  && a.permissionAsks === b.permissionAsks
  && a.planApproval === b.planApproval
  && Boolean(a.selectMode) === Boolean(b.selectMode)
  && Boolean(a.selected) === Boolean(b.selected)
  && Boolean(a.onFork) === Boolean(b.onFork)
  && Boolean(a.onExportPdf) === Boolean(b.onExportPdf)
  && Boolean(a.onDelete) === Boolean(b.onDelete)
  && Boolean(a.onRewind) === Boolean(b.onRewind));

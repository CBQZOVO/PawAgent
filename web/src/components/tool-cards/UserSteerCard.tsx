import { useMemo, useState } from 'react';
import { ChevronDown, ClipboardType, FileText, Image as ImageIcon, MessageSquareWarning, Paperclip } from 'lucide-react';
import { parseUserSteer, type UserSteerAttachmentKind } from '../../lib/extra-cards';
import type { CardProps, ToolCardMeta } from './types';
import { ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'user-steer',
  order: 54,
  toolNames: ['user_steer'],
};

function renderKindIcon(kind: UserSteerAttachmentKind) {
  if (kind === 'image') return <ImageIcon size={11} />;
  if (kind === 'text') return <ClipboardType size={11} />;
  return <FileText size={11} />;
}

/** user_steer（中途强行提醒）：剥离内部 `[附带图片/文件: ...]` 系统提示路径，以清爽的提醒条+附件胶囊展示 */
export default function UserSteerCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const parsed = useMemo(() => {
    const src = tool.output || (typeof tool.args?.text === 'string' ? tool.args.text : '') || tool.summary || '';
    return parseUserSteer(src);
  }, [tool.output, tool.args, tool.summary]);

  const cleanTitle = parsed.text
    ? `中途提醒：${parsed.text.replace(/\s+/g, ' ').slice(0, 48)}`
    : '中途提醒';

  const summaryBadge = useMemo(() => {
    if (!parsed.items.length) return null;
    const kinds = new Set(parsed.items.map((it) => it.kind));
    const n = parsed.items.length;
    if (kinds.size === 1) {
      const only = parsed.items[0].kind;
      if (only === 'image') return { icon: <ImageIcon size={11} />, label: `${n} 张图片` };
      if (only === 'text') return { icon: <ClipboardType size={11} />, label: `${n} 段文本` };
      return { icon: <FileText size={11} />, label: `${n} 个文件` };
    }
    return { icon: <Paperclip size={11} />, label: `${n} 个附件` };
  }, [parsed.items]);

  return (
    <div className={'tool-card steer-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <MessageSquareWarning size={13} className="steer-icon" />
        <span className="tool-title">{cleanTitle}</span>
        {summaryBadge && (
          <span className="steer-att-pill">
            {summaryBadge.icon} {summaryBadge.label}
          </span>
        )}
        <span className="tool-name">提醒</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && (parsed.text || parsed.items.length > 0) && (
        <div className="tool-output steer-output">
          {parsed.text && <div className="steer-text">{parsed.text}</div>}
          {parsed.items.length > 0 && (
            <div className="steer-attachments">
              {parsed.items.map((item, i) => item.content !== undefined ? (
                <details key={i} style={{ minWidth: 0, maxWidth: '100%' }}>
                  <summary className="steer-att-chip" style={{ cursor: 'pointer' }}>
                    {renderKindIcon(item.kind)} {item.name} <ChevronDown size={11} />
                  </summary>
                  <div className="steer-text" style={{ overflowWrap: 'anywhere' }}>{item.content}</div>
                </details>
              ) : (
                <span className="steer-att-chip" key={i}>
                  {renderKindIcon(item.kind)} {item.name}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

import { useMemo, useState } from 'react';
import { ChevronDown, Image as ImageIcon, MessageSquareWarning } from 'lucide-react';
import { parseUserSteer } from '../../lib/extra-cards';
import type { CardProps, ToolCardMeta } from './types';
import { ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'user-steer',
  order: 54,
  toolNames: ['user_steer'],
};

/** user_steer（中途强行提醒）：剥离内部 `[附带图片: ...]` 系统提示路径，以清爽的提醒条+附件胶囊展示 */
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

  return (
    <div className={'tool-card steer-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <MessageSquareWarning size={13} className="steer-icon" />
        <span className="tool-title">{cleanTitle}</span>
        {parsed.attachments.length > 0 && (
          <span className="steer-att-pill">
            <ImageIcon size={11} /> {parsed.attachments.length} 张图片
          </span>
        )}
        <span className="tool-name">提醒</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && (parsed.text || parsed.attachments.length > 0) && (
        <div className="tool-output steer-output">
          {parsed.text && <div className="steer-text">{parsed.text}</div>}
          {parsed.attachments.length > 0 && (
            <div className="steer-attachments">
              {parsed.attachments.map((name, i) => (
                <span className="steer-att-chip" key={i}>
                  <ImageIcon size={11} /> {name}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

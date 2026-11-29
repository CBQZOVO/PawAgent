import { useState } from 'react';
import { ChevronDown, Eye, Sparkles } from 'lucide-react';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'simple',
  order: 40,
  toolNames: ['load_skill', 'describe_image'],
};

/** load_skill / describe_image：结构一样，只是图标、标题不同 */
export default function SimpleCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const isSkill = tool.name === 'load_skill';
  const icon = isSkill ? <Sparkles size={13} className="search-globe" /> : <Eye size={13} className="search-globe" />;
  const name = isSkill ? '技能' : '视觉转交';
  const skillName = isSkill && typeof tool.args?.name === 'string' ? tool.args.name.trim() : '';
  const defaultTitle = isSkill ? (skillName ? `加载技能 ${skillName}` : '加载技能') : '识别图片内容';
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  return (
    <div className={'tool-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        {icon}
        <span className="tool-title">{tool.summary || defaultTitle}</span>
        <span className="tool-name">{name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {open && tool.output && <ToolOutputText text={tool.output} className="tool-output" />}
    </div>
  );
}

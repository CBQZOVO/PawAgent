import { useState } from 'react';
import { ChevronDown, Eye, Sparkles } from 'lucide-react';
import type { CardProps, ToolCardMeta } from './types';
import Markdown from '../Markdown';
import { ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'simple',
  order: 40,
  toolNames: ['load_skill', 'describe_image'],
};

/** load_skill / describe_image：按 Markdown 排版展示，避免原始 # / ** 等宽堆砌 */
export default function SimpleCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const isSkill = tool.name === 'load_skill';
  const icon = isSkill ? <Sparkles size={13} className="simple-icon-skill" /> : <Eye size={13} className="simple-icon-vision" />;
  const name = isSkill ? '技能' : '视觉识别';
  const skillName = isSkill && typeof tool.args?.name === 'string' ? tool.args.name.trim() : '';
  const defaultTitle = isSkill ? (skillName ? `加载技能 ${skillName}` : '加载技能') : '识别图片内容';
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  return (
    <div className={'tool-card simple-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        {icon}
        <span className="tool-title">{tool.summary || defaultTitle}</span>
        <span className={'simple-badge ' + (isSkill ? 'is-skill' : 'is-vision')}>{name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {open && tool.output && (
        <div className="tool-output tool-markdown simple-markdown">
          <Markdown>{tool.output}</Markdown>
        </div>
      )}
    </div>
  );
}

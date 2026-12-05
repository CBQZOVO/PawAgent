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

/** 剥离 load_skill 协议外层的 <skill name="...">...</skill> 标签，避免破坏首行 # 标题渲染 */
function cleanSimpleOutput(output: string, isSkill: boolean): { body: string; skillTag?: string } {
  if (!isSkill) return { body: output };
  const openM = /^\s*<skill\b[^>]*\bname=["']([^"']+)["'][^>]*>\s*/i.exec(output);
  let body = output.replace(/^\s*<skill\b[^>]*>\s*/i, '').replace(/\s*<\/skill>\s*$/i, '');
  // 去掉首尾可能残留的空白行
  body = body.trim();
  return { body, skillTag: openM?.[1] };
}

/** load_skill / describe_image：按 Markdown 排版展示，避免原始 # / ** 等宽堆砌 */
export default function SimpleCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const isSkill = tool.name === 'load_skill';
  const icon = isSkill ? <Sparkles size={13} className="simple-icon-skill" /> : <Eye size={13} className="simple-icon-vision" />;
  const name = isSkill ? '技能' : '视觉识别';
  const cleaned = tool.output ? cleanSimpleOutput(tool.output, isSkill) : null;
  const skillName = isSkill
    ? ((typeof tool.args?.name === 'string' && tool.args.name.trim()) || cleaned?.skillTag || '')
    : '';
  const defaultTitle = isSkill ? (skillName ? `加载技能 ${skillName}` : '加载技能') : '识别图片内容';
  const titleText = tool.summary && tool.summary !== tool.name ? tool.summary : defaultTitle;
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;
  return (
    <div className={'tool-card simple-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        {icon}
        <span className="tool-title">{titleText}</span>
        {isSkill && skillName && <span className="simple-skill-pill">{skillName}</span>}
        <span className={'simple-badge ' + (isSkill ? 'is-skill' : 'is-vision')}>{name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>
      {open && cleaned?.body && (
        <div className="tool-output tool-markdown simple-markdown">
          <Markdown>{cleaned.body}</Markdown>
        </div>
      )}
    </div>
  );
}

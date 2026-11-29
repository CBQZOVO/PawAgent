import { Check } from 'lucide-react';
import type { CardProps, ToolCardMeta } from './types';

export const cardMeta: ToolCardMeta = {
  name: 'image',
  order: 30,
  matches: (tool) => tool.name === 'generate_image' && !!tool.output?.match(/!\[生成图片\]\((data:image\/[^)]+)\)/),
};

/** generate_image：结果里带 ![生成图片](data:...) 时渲染成图片卡片 */
export default function ImageCard({ tool }: CardProps) {
  const match = tool.output?.match(/!\[生成图片\]\((data:image\/[^)]+)\)/);
  if (!match) return null;
  const modelTag = tool.output?.match(/_模型：([^_]+)_/)?.[1];
  return (
    <div className="image-tool">
      <div className="tool-head-static">
        <span className="tool-dot ok"><Check size={11} /></span>
        <span className="tool-title">生成图片</span>
        {modelTag && <span className="tool-name">{modelTag}</span>}
      </div>
      <img className="gen-image" src={match[1]} alt="生成的图片" />
      <a className="gen-image-download" href={match[1]} download="paw-generated.png">下载图片</a>
    </div>
  );
}

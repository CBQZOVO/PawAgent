import type { ToolCardProps } from './tool-cards/types';
import { toolCardRegistry } from './tool-cards/registry';

/**
 * 工具卡片分发器：只从自动扫描的注册表里取第一个命中的卡片。
 * 新增卡片：在 tool-cards/ 下加一个 *.tsx，导出 default 组件和 cardMeta 即可，不用改这里。
 */
export default function ToolCard(props: ToolCardProps) {
  const { tool } = props;
  const hit = toolCardRegistry.find(({ meta }) =>
    meta.toolNames?.includes(tool.name) || meta.matches?.(tool));
  if (!hit) return null;
  const Card = hit.Card;
  return <Card {...props} />;
}

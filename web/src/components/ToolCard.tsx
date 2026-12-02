import { memo } from 'react';
import type { ToolCardProps } from './tool-cards/types';
import { toolCardRegistry } from './tool-cards/registry';

/**
 * 工具卡片分发器：只从自动扫描的注册表里取第一个命中的卡片。
 * 新增卡片：在 tool-cards/ 下加一个 *.tsx，导出 default 组件和 cardMeta 即可，不用改这里。
 */
function ToolCard(props: ToolCardProps) {
  const { tool } = props;
  const hit = toolCardRegistry.find(({ meta }) =>
    meta.toolNames?.includes(tool.name) || meta.matches?.(tool));
  if (!hit) return null;
  const Card = hit.Card;
  return <Card {...props} />;
}

/**
 * 流式期间正文每帧都变，父消息会重渲染；已完成的工具卡必须跳过，
 * 否则一轮 167 张卡会让每帧产生上千个 VNode，直接掉帧/白屏。
 * 回调由父级内联传入，引用每次都变，这里按 MessageRow 的既有约定忽略引用。
 */
export default memo(ToolCard, (a, b) =>
  a.tool === b.tool
  && a.busy === b.busy
  && a.stopped === b.stopped
  && (!a.members && !b.members
    || (a.members?.length === b.members?.length && !!a.members?.every((m, i) => m === b.members?.[i]))));

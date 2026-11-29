import type { ComponentType } from 'react';
import type { ToolCallBlock, ToolView } from '@paw/shared';

/** 所有工具卡片共用的入参；主组件只负责按 tool.name 分发 */
export interface ToolCardProps {
  tool: ToolView;
  /** 这条消息还在流式输出吗：结束了就把"进行中"的状态停下来 */
  busy?: boolean;
  /** 本轮被用户停止：没拿到 tool_done 的卡片按已停止渲染 */
  stopped?: boolean;
  /** 连续改同一个文件的调用（≥2 时才传）：合并成一张卡片 */
  members?: ToolCallBlock[];
  onOpenSession?: (id: string) => void;
  /** 点文件名 → 右侧文件预览面板打开它 */
  onPreviewFile?: (path: string) => void;
}

export type CardProps = ToolCardProps;

/** 每张卡片自己声明何时生效，主分发器不再写 if-else */
export interface ToolCardMeta {
  name: string;
  /** 数字越小越优先；兜底卡片用大数字 */
  order?: number;
  /** 精确工具名匹配，满足其一即可 */
  toolNames?: string[];
  /** 自定义匹配（如带特定输出的 generate_image / web_search） */
  matches?: (tool: ToolView) => boolean;
}

export interface ToolCardModule {
  default: ComponentType<ToolCardProps>;
  cardMeta: ToolCardMeta;
}

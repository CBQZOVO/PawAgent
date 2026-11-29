import type { ToolCardModule } from './types';

/**
 * 扫描本目录下的所有 *.tsx 卡片模块。
 * 新增卡片只要导出 default 组件和 cardMeta，无需改 ToolCard.tsx。
 */
const modules = import.meta.glob<ToolCardModule>('./*.tsx', { eager: true });

export const toolCardRegistry = Object.values(modules)
  .filter((m) => m.cardMeta?.name && typeof m.default === 'function')
  .map((m) => ({ meta: m.cardMeta, Card: m.default }))
  .sort((a, b) => (a.meta.order ?? 500) - (b.meta.order ?? 500));

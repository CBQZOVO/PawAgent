import type { BgJobView } from '../api/client';

export interface BgPopoverPos {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * 计算顶栏「后台任务」浮层在视口内的安全定位：
 * 1. 默认与徽标左对齐（徽标位于 topbar 左侧标题旁，避免 right:0 向左展开被侧栏或 chat-col overflow:hidden 裁掉）；
 * 2. 同时约束右边界与左边界，窄屏或 IDE 分栏下都不会被裁切。
 */
export function computeBgPopoverPos(
  anchor: { left: number; bottom: number },
  viewport: { width: number; height: number },
  opts?: { preferredWidth?: number; margin?: number; gap?: number },
): BgPopoverPos {
  const margin = opts?.margin ?? 12;
  const gap = opts?.gap ?? 8;
  const preferredWidth = opts?.preferredWidth ?? 420;
  const width = Math.max(260, Math.min(preferredWidth, viewport.width - margin * 2));
  const rawLeft = anchor.left;
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const left = Math.min(Math.max(margin, rawLeft), maxLeft);
  const top = Math.max(margin, Math.round(anchor.bottom + gap));
  const maxHeight = Math.max(180, Math.min(480, viewport.height - top - margin));
  return { top, left: Math.round(left), width: Math.round(width), maxHeight: Math.round(maxHeight) };
}

export interface BgChipMeta {
  label: string;
  tone: 'running' | 'ok' | 'fail';
}

/**
 * 顶栏徽标文案与视觉色调：
 * - 有运行中任务：蓝底转圈 +「N 个运行中」
 * - 全部已完成且均成功：柔和绿标 +「N 个已完成」
 * - 全部已结束但含失败/终止：柔和红标 +「N 个已结束」
 */
export function getBgChipMeta(visible: BgJobView[]): BgChipMeta {
  const runningCount = visible.filter((j) => j.status === 'running').length;
  if (runningCount > 0) {
    return { label: `${runningCount} 个运行中`, tone: 'running' };
  }
  const hasFail = visible.some((j) => j.status === 'killed' || (j.status === 'exited' && j.exitCode !== 0));
  if (hasFail) {
    return { label: `${visible.length} 个已结束`, tone: 'fail' };
  }
  return { label: `${visible.length} 个已完成`, tone: 'ok' };
}

/** 提取工作目录末级名称，避免命令过长时完全看不出是在哪个项目跑的 */
export function shortJobCwd(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

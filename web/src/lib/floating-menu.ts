export interface FloatingAnchor {
  top: number;
  bottom: number;
  right: number;
}

export interface FloatingSize {
  width: number;
  height: number;
}

/**
 * 计算悬浮下拉菜单的 fixed 坐标：
 * 1. 下方放得下就向下展开；
 * 2. 下方放不下时优先向上翻转（避免侧栏底部菜单的「删除会话」被窗口裁切）；
 * 3. 若上下都放不下（极矮窗口），钳制在视口 [margin, viewport.height - margin] 内，由 CSS max-height 滚动兜底。
 */
export function computeFloatingMenuPosition(
  anchor: FloatingAnchor,
  menuSize: FloatingSize,
  viewport: FloatingSize,
  gap = 4,
  margin = 8,
): { left: number; top: number } {
  const effectiveHeight = Math.min(menuSize.height, Math.max(0, viewport.height - margin * 2));
  const left = Math.max(margin, Math.min(anchor.right - menuSize.width, viewport.width - margin - menuSize.width));
  const spaceBelow = viewport.height - margin - (anchor.bottom + gap);
  const spaceAbove = anchor.top - gap - margin;

  let top: number;
  if (spaceBelow >= effectiveHeight) {
    top = anchor.bottom + gap;
  } else if (spaceAbove >= effectiveHeight) {
    top = anchor.top - gap - effectiveHeight;
  } else if (spaceAbove > spaceBelow) {
    top = margin;
  } else {
    top = Math.max(margin, viewport.height - margin - effectiveHeight);
  }
  return { left, top };
}

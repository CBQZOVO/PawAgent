// 对话内查找（Cmd/Ctrl+F）的纯函数逻辑，便于在 Node 中直接单测。

/** 在纯文本中查找所有不区分大小写、不重叠的命中起始偏移 */
export function findTextOffsets(text: string, query: string): number[] {
  const needle = query.trim().toLowerCase();
  if (!needle || !text) return [];
  const lower = text.toLowerCase();
  const out: number[] = [];
  let pos = 0;
  while (pos <= lower.length - needle.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx < 0) break;
    out.push(idx);
    pos = idx + needle.length;
  }
  return out;
}

/** 上/下一个命中下标（循环回绕；无命中返回 -1） */
export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}

/** 判断按键事件是否为对话内查找快捷键（macOS Cmd+F / Windows & Linux Ctrl+F） */
export function isChatFindShortcut(e: {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  code?: string;
  key?: string;
}): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return false;
  return e.code === 'KeyF' || e.key?.toLowerCase() === 'f';
}

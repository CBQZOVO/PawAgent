import { extOf, fileBadgeStyle, fileIconSrc } from '../lib/file-preview';

/** 聊天与 chip 里的文件类型图标：优先使用 /icons/file-types/*.png，未命中扩展名回退彩色缩写徽章 */
export default function FileBadge({ name, size = 12 }: { name: string; size?: number }) {
  const iconSrc = fileIconSrc(name);
  if (iconSrc) {
    const px = Math.max(14, Math.round(size * 1.25));
    return (
      <img
        className="file-type-icon"
        src={iconSrc}
        width={px}
        height={px}
        alt=""
        aria-hidden
        draggable={false}
      />
    );
  }
  const b = fileBadgeStyle(extOf(name));
  return (
    <span className="file-badge" style={{
      backgroundColor: b.color, color: b.fg,
      fontSize: Math.round(size * 0.58), minWidth: Math.round(size * 1.7), height: Math.round(size * 1.15),
    }}>{b.label}</span>
  );
}

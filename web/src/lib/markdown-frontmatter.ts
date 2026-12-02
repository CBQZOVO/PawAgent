// Markdown 预览用的轻量 frontmatter 解析：只认文件开头严格 `---` ... `---` 块。
// 正文中间的 `---` 是水平分割线，不能误伤；未闭合就当普通 Markdown 渲染。
export interface FrontmatterField {
  key: string;
  value: string;
  /** 缩进层级：顶层 0，metadata 下的子键 1 */
  depth: number;
}

export interface ParsedFrontmatter {
  fields: FrontmatterField[];
  body: string;
}

/** 解析开头 frontmatter 并返回剥掉它的正文；没有或格式不完整时返回 null。 */
export function parseFrontmatter(content: string): ParsedFrontmatter | null {
  const src = content.replace(/^\uFEFF/, ''); // BOM 不应破坏首行判断
  if (!src.startsWith('---')) return null;
  const lines = src.split(/\r?\n/);
  if (lines[0].trim() !== '---') return null;

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break; }
  }
  if (end < 0) return null;

  const fields: FrontmatterField[] = [];
  for (const raw of lines.slice(1, end)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    // 键取到第一个冒号为止，值里再出现冒号（如 "场景：①原型"）属于正文内容
    const m = line.match(/^(\s*)([^:#\s][^:]*?)\s*:\s*(.*)$/);
    if (!m) continue;
    let value = m[3].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    const indent = m[1].replace(/\t/g, '  ').length;
    fields.push({ key: m[2].trim(), value, depth: Math.min(2, Math.floor(indent / 2)) });
  }

  return { fields, body: lines.slice(end + 1).join('\n') };
}

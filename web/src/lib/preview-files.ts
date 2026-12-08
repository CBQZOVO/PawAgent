// 右侧文件预览面板的纯函数：按完整路径去重汇总文件，避免同名不同目录（如多个 README.md）互相覆盖或点错。
import { messageTools, type Attachment, type ViewMessage } from '@paw/shared';
import { extractMessageDeliverables } from './deliverables';

export interface PreviewFile {
  /** 唯一标识：工具文件用完整路径（防同名不同目录撞车），内联附件用 localPath || name */
  key: string;
  /** 标签页/徽章展示用的文件名 */
  name: string;
  /** 磁盘文件路径（相对工作区或绝对路径）；附件带 localPath 时也写入 */
  path?: string;
  /** 消息附件对象（无本地路径时直接用 content 展示） */
  inline?: Attachment;
  source: 'tool' | 'attachment';
  /** 文件夹预览标记（从目录预览点开子目录时置 true） */
  isDir?: boolean;
}

export function basenameOf(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

/** 归一化路径用于去重比较：去掉前导 ./ 并统一斜杠；若在 root 下则统一转为相对路径，避免同一文件因绝对/相对写法重复 */
function normPathKey(p: string, root?: string): string {
  const s = p.replace(/\\/g, '/').replace(/^\.\//, '');
  if (root) {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (r && s.startsWith(`${r}/`)) return s.slice(r.length + 1);
  }
  return s;
}

/** 从消息里汇总所有可预览文件（按完整路径去重，工具文件优先——能读到最新全文） */
export function collectPreviewFiles(messages: ViewMessage[], root?: string): PreviewFile[] {
  const map = new Map<string, PreviewFile>();
  for (const m of messages) {
    for (const t of messageTools(m)) {
      const candidates: unknown[] = [];
      if (['read_file', 'write_file', 'edit_file', 'generate_image'].includes(t.name)) {
        candidates.push(t.args?.path);
      } else if (['document_parse', 'document_text', 'document_outline'].includes(t.name)) {
        candidates.push(t.args?.files);
      }
      for (const raw of candidates) {
        const paths = Array.isArray(raw) ? raw : [raw];
        for (const p of paths) {
          if (typeof p !== 'string' || !p) continue;
          const key = normPathKey(p, root);
          const name = basenameOf(p);
          if (!map.has(key)) map.set(key, { key, name, path: p, source: 'tool' });
        }
      }
    }
    for (const d of extractMessageDeliverables(m)) {
      const key = normPathKey(d.path, root);
      if (!map.has(key)) map.set(key, { key, name: d.name || basenameOf(d.path), path: d.path, source: 'tool' });
    }
    for (const a of m.attachments || []) {
      const key = a.localPath ? normPathKey(a.localPath, root) : a.name;
      const existing = map.get(key);
      // 附件保留了 Electron 本机路径时，右侧面板可以直接交给 Office 引擎预览原件。
      if (existing) {
        if (!existing.path && a.localPath) existing.path = a.localPath;
        continue;
      }
      map.set(key, { key, name: a.name, inline: a, path: a.localPath, source: 'attachment' });
    }
  }
  return [...map.values()];
}

/**
 * 为工具卡片点击的 path 查找已有 PreviewFile：
 * 严格按归一化完整路径匹配（支持 root 下绝对/相对路径互通），
 * 绝不按裸文件名回退，防止根目录 README.md 误命中子目录 patch-all/README.md（或反之）。
 */
export function findExistingPreviewFile(
  allFiles: readonly PreviewFile[],
  targetPath: string,
  root?: string,
): PreviewFile | undefined {
  const norm = normPathKey(targetPath, root);
  return allFiles.find((f) => (f.path && normPathKey(f.path, root) === norm) || normPathKey(f.key, root) === norm);
}

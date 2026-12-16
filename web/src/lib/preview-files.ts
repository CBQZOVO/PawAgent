// 右侧文件预览面板的纯函数：按完整路径去重汇总文件，避免同名不同目录（如多个 README.md）互相覆盖或点错。
import { messageTools, type Attachment, type ViewMessage } from '@paw/shared';
import { extractMessageDeliverables } from './deliverables';
import { extOf } from './highlight';

const REF_MAX_CHARS = 200_000;
const REF_MIME: Record<string, string> = {
  ts: 'text/typescript', tsx: 'text/typescript', js: 'text/javascript', jsx: 'text/javascript',
  mjs: 'text/javascript', cjs: 'text/javascript', json: 'application/json',
  css: 'text/css', scss: 'text/css', less: 'text/css', html: 'text/html', vue: 'text/html',
  md: 'text/markdown', py: 'text/x-python', java: 'text/x-java', kt: 'text/x-kotlin',
  go: 'text/x-go', rs: 'text/x-rust', yml: 'text/yaml', yaml: 'text/yaml',
  sh: 'text/x-sh', sql: 'text/x-sql', xml: 'text/xml',
};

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

/** 常见顶级域名：用来区分 `example.com/docs` 这类裸网址和 `dir/file.gs` 这类本地相对路径 */
const COMMON_TLDS = new Set([
  'com', 'cn', 'net', 'org', 'io', 'dev', 'app', 'me', 'co', 'cc', 'tv', 'ai',
  'info', 'biz', 'xyz', 'top', 'site', 'online', 'tech', 'store', 'shop', 'pro', 'club', 'vip',
  'gov', 'edu', 'mil', 'int', 'mobi', 'asia', 'hk', 'tw', 'jp', 'uk', 'de', 'fr', 'ru', 'au', 'ca', 'us', 'in', 'sg', 'kr',
]);
const FILE_EXT_RE = /\.[a-z0-9][a-z0-9_-]{0,15}$/i;
const LOCAL_ABS_RE = /^(?:[a-z]:[\\/]|\/(?:Users|home|Volumes|private|tmp|var|mnt|opt|srv|data)\/)/i;

function decodeHrefPath(raw: string): string {
  // 只解 URL 编码片段；裸 % 或非法编码保持原样，避免 decodeURIComponent 抛错
  if (!/%[0-9a-f]{2}/i.test(raw)) return raw;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function isDomainLike(segment: string): boolean {
  const host = segment.replace(/:\d+$/, '');
  if (/^localhost$/i.test(host)) return true;
  const m = /^(?:[a-z0-9-]+\.)+([a-z]{2,})$/i.exec(host);
  return !!m && COMMON_TLDS.has(m[1].toLowerCase());
}

/**
 * 把聊天正文里指向本机文件的链接解析成预览面板可用的路径；返回 null 表示按普通网址处理。
 *
 * Agent 常把产物写成工作区相对路径链接（如 `[补丁](patch-comprehensive/output/xxx.gs)`），
 * 这类 href 没有协议头。之前交给 normalizeBrowserUrl 会补成 `https://patch-comprehensive/...`
 * 打开空白浏览器页（2026-12-16 用户报的）。这里负责识别 `file://`、本机绝对路径、
 * 相对路径文件链接，交给右侧文件预览面板打开，而不是当域名补全。
 */
export function resolveLocalFileLink(href: string, workspace?: string | null): string | null {
  const raw = (href ?? '').trim();
  if (!raw) return null;
  if (/^file:/i.test(raw)) {
    try {
      const u = new URL(raw);
      let p = decodeURIComponent(u.pathname);
      if (/^\/[a-z]:\//i.test(p)) p = p.slice(1); // file:///C:/x → C:/x
      return p || null;
    } catch { return null; }
  }
  // 显式协议（http/https/mailto/...）、协议相对地址、锚点、查询串都不是本地文件
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|[#?])/i.test(raw)) return null;

  const path = decodeHrefPath(raw);
  if (LOCAL_ABS_RE.test(path)) return path;

  const ws = (workspace || '').replace(/[\\/]+$/, '');
  if (path.startsWith('/')) {
    // 工作区内的绝对路径；其它根相对路径（/api/...、/assets/...）仍按同源地址放行
    return ws && (path === ws || path.startsWith(`${ws}/`) || path.startsWith(`${ws}\\`)) ? path : null;
  }

  if (/^\.{1,2}[\\/]/.test(path)) return path;
  const segments = path.replace(/\\/g, '/').split('/');
  const last = segments[segments.length - 1] || '';
  if (!FILE_EXT_RE.test(last)) return null;
  // 首段像域名（example.com/docs/a.md、localhost:3000）时别抢内置浏览器
  if (isDomainLike(segments[0])) return null;
  return path;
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
 * 绝不按裸文件名回退，防止根目录 README.md 误命中子目录 packages/sub/README.md（或反之）。
 */
export function findExistingPreviewFile(
  allFiles: readonly PreviewFile[],
  targetPath: string,
  root?: string,
): PreviewFile | undefined {
  const norm = normPathKey(targetPath, root);
  return allFiles.find((f) => (f.path && normPathKey(f.path, root) === norm) || normPathKey(f.key, root) === norm);
}

/** 把预览项的 path（可能是相对工作区的路径）解析为本机绝对路径，供「在 Finder 中显示」和二进制附件 localPath 使用 */
export function resolvePreviewAbsPath(filePath: string | undefined, root: string): string {
  if (!filePath) return '';
  if (filePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(filePath)) return filePath;
  if (!root) return '';
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const trimmedRoot = root.replace(/[\\/]+$/, '');
  const trimmedRel = filePath.replace(/^\.[\\/]/, '');
  return `${trimmedRoot}${sep}${trimmedRel}`;
}

/** 拆出 fs 接口所需的 (root, subPath)：绝对路径用父目录作 root，避免跨工作区文件触发 root 越界报错 */
export function splitFsRootAndPath(filePath: string, fallbackRoot: string): { fsRoot: string; fsPath: string } {
  const isAbs = filePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(filePath);
  const lastSep = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const fsRoot = isAbs && lastSep >= 0 ? filePath.slice(0, lastSep || 1) : fallbackRoot;
  const fsPath = isAbs ? (filePath.split(/[\\/]/).pop() || filePath) : filePath;
  return { fsRoot, fsPath };
}

function refNameOf(absOrRelPath: string, root: string): string {
  if (!root) return absOrRelPath;
  const trimmedRoot = root.replace(/[\\/]+$/, '');
  if (absOrRelPath.startsWith(`${trimmedRoot}/`) || absOrRelPath.startsWith(`${trimmedRoot}\\`)) {
    return absOrRelPath.slice(trimmedRoot.length + 1);
  }
  return absOrRelPath;
}

export interface PreviewFileFsDeps {
  getFsFile: (root: string, file: string) => Promise<{ content: string; size: number; binary?: boolean; error?: string }>;
  getFsTree: (root: string, sub?: string) => Promise<{ entries: { name: string; dir: boolean }[]; truncated?: boolean; total?: number; error?: string }>;
}

/**
 * 把「本次会话文件」里的条目转成可挂入输入框的 Attachment：
 * - 已有内联附件（如粘贴图片 / 上传文档）直接复用原对象，保留 base64 与 localPath；
 * - 磁盘目录 / 文件按绝对路径拆父目录读取，兼容 Agent 跨工作区访问的文件。
 */
export async function buildPreviewFileAttachment(
  file: PreviewFile,
  root: string,
  deps: PreviewFileFsDeps,
): Promise<{ attachment?: Attachment; error?: string }> {
  if (file.inline) return { attachment: file.inline };
  if (!file.path) return { error: '文件没有可读取的路径' };

  const absPath = resolvePreviewAbsPath(file.path, root) || file.path;
  const { fsRoot, fsPath } = splitFsRootAndPath(file.path, root);
  if (!fsRoot) return { error: '未指定工作区，无法读取相对路径文件' };

  if (file.isDir) {
    const r = await deps.getFsTree(fsRoot, fsPath);
    if (r.error) return { error: r.error };
    const list = (r.entries || []).map((e) => (e.dir ? `${e.name}/` : e.name)).join('\n');
    const total = r.total ?? r.entries.length;
    const tail = r.truncated ? `\n…（共 ${total} 项，仅列出前 ${r.entries.length} 项）` : '';
    return {
      attachment: {
        name: `${refNameOf(absPath, root)}/`,
        content: `（文件夹，共 ${total} 项）\n${list}${tail}`,
        size: list.length,
        mime: 'text/plain',
        kind: 'file',
      },
    };
  }

  const f = await deps.getFsFile(fsRoot, fsPath);
  if (f.error) return { error: f.error };
  return {
    attachment: {
      name: refNameOf(absPath, root),
      content: f.content.slice(0, REF_MAX_CHARS),
      size: f.size,
      mime: REF_MIME[extOf(absPath)] || 'text/plain',
      kind: 'file',
      // 二进制文件（docx/xlsx/pdf/图片等）必须带上本机绝对路径，供后端读取原件
      ...(f.binary ? { localPath: absPath } : {}),
    },
  };
}

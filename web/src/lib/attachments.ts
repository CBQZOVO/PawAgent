// 附件状态管理的纯函数（便于单测覆盖各种增删组合）
import { splitAttachmentPlaceholders, type Attachment, type SessionRef } from '@paw/shared';

export const MAX_ATTACHMENTS = 10;
export const PASTE_TEXT_MIME = 'text/x-pasted';
export const DB_CONTEXT_MIME = 'text/x-db-context';
export const PASTE_COLLAPSE_MIN_LINES = 6;
export const PASTE_COLLAPSE_MIN_CHARS = 300;

export function isPastedTextAttachment(a: Pick<Attachment, 'mime'>): boolean {
  return a.mime === PASTE_TEXT_MIME;
}

export function isDbContextAttachment(a: Pick<Attachment, 'mime'>): boolean {
  return a.mime === DB_CONTEXT_MIME;
}

/** 把数据库浏览器的 SQL / 查询结果 / 表结构封装为专用数据库 chip 附件 */
export function createDbContextAttachment(
  opts: { label: string; content: string },
  existing: Attachment[] = [],
): Attachment {
  // 去掉斜杠和双引号，避免被 chipLabel 当路径截断或破坏 @"name" 占位符语法
  const base = (opts.label || '数据库查询')
    .replace(/[\\/"\r\n]+/g, '·')
    .trim()
    .slice(0, 64) || '数据库查询';
  const usedNames = new Set(existing.map((a) => a.name));
  let name = base;
  let seq = 2;
  while (usedNames.has(name)) {
    name = `${base} #${seq}`;
    seq++;
  }
  const size = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(opts.content).length : opts.content.length;
  return {
    name,
    content: opts.content,
    size,
    mime: DB_CONTEXT_MIME,
    kind: 'file',
  };
}

/** 判断粘贴的纯文本是否应压缩为 [粘贴文本] chip（多行堆栈/长文本折叠，短文本与带附件引用的草稿保持原样） */
export function shouldCollapsePastedText(text: string, existingCount = 0): boolean {
  if (!text || existingCount >= MAX_ATTACHMENTS) return false;
  // 复制自本输入框带附件占位符的草稿，保持原样让 parseDraft 还原原附件
  if (/@"[^"\n]+"/.test(text)) return false;
  const lineCount = text.split('\n').length;
  return lineCount >= PASTE_COLLAPSE_MIN_LINES || text.length >= PASTE_COLLAPSE_MIN_CHARS;
}

/** 把粘贴的长文本封装为标准文本附件，供输入框行内 chip 与右侧预览面板复用 */
export function createPastedTextAttachment(text: string, existing: Attachment[] = []): Attachment {
  const lineCount = text.split('\n').length;
  const metric = lineCount > 1 ? `${lineCount}行` : `${text.length}字`;
  const usedNames = new Set(existing.map((a) => a.name));
  const pastedCount = existing.filter(isPastedTextAttachment).length;
  let seq = pastedCount + 1;
  let name = seq === 1 && !usedNames.has(`粘贴文本 (${metric})`)
    ? `粘贴文本 (${metric})`
    : `粘贴文本 #${seq} (${metric})`;
  while (usedNames.has(name)) {
    seq++;
    name = `粘贴文本 #${seq} (${metric})`;
  }
  const size = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length;
  return {
    name,
    content: text,
    size,
    mime: PASTE_TEXT_MIME,
    kind: 'file',
  };
}

/** 标记来自拖放的「文件夹本体」File：readOne 走文件夹附件分支，不读正文 */
export const dirFiles = new WeakSet<File>();

export function attachmentKey(name: string, size: number) {
  return JSON.stringify([name, size]);
}

export function inlineMediaSrc(content: string, mime: string) {
  if (content.startsWith('data:') || content.startsWith('blob:') || content.startsWith('/api/attachments/')) return content;
  return `data:${mime};base64,${content}`;
}

/**
 * chip 上显示的名字：只留文件名，目录路径和文件夹的尾斜杠都去掉。
 * `name` 本身必须原样保留——占位符 `@"名"`、去重键、后端识别「显式引用」都靠它，
 * 这里只影响渲染，完整路径仍在 title 提示里。
 */
export function chipLabel(name: string): string {
  const range = /:\d+(?:-\d+)?$/.exec(name);
  const suffix = range ? range[0] : '';
  const path = range ? name.slice(0, -suffix.length) : name;
  const isDir = /[\\/]$/.test(path);
  const base = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
  return base + (isDir ? '/' : '') + suffix;
}

/** 判重键：名字+大小只用于展示；本地路径/内容指纹用来区分两个同名同大小的不同文件 */
function dedupeKey(a: Attachment) {
  const c = a.content || '';
  return `${a.name}|${a.size}|${a.localPath || ''}|${c.length}|${c.slice(0, 64)}|${c.slice(-64)}`;
}

/** 追加附件：只去掉真正重复（同路径或同内容）的，不同目录下的同名文件都应保留 */
export function addAttachments(prev: Attachment[], incoming: Attachment[]): Attachment[] {
  const seen = new Set(prev.map(dedupeKey));
  const fresh = incoming.filter((a) => {
    const k = dedupeKey(a);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return [...prev, ...fresh].slice(0, MAX_ATTACHMENTS);
}

/** 删除指定下标的附件 */
export function removeAttachment(prev: Attachment[], index: number): Attachment[] {
  if (index < 0 || index >= prev.length) return prev;
  return prev.filter((_, i) => i !== index);
}

/** 清空全部 */
export function clearAttachments(): Attachment[] {
  return [];
}

/** 按会话隔离的输入框草稿：切换会话时把待发送附件、技能、引用会话与连接连同文本一起保存/恢复 */
export interface SessionDraft {
  text: string;
  attachments: Attachment[];
  skillIds: string[];
  referencedSessions: SessionRef[];
  connectionCode: string | null;
  mcpServer: string | null;
}

export function emptySessionDraft(): SessionDraft {
  return { text: '', attachments: [], skillIds: [], referencedSessions: [], connectionCode: null, mcpServer: null };
}

export function isSessionDraftEmpty(d: SessionDraft): boolean {
  return !d.text && !d.attachments.length && !d.skillIds.length && !d.referencedSessions.length && !d.connectionCode && !d.mcpServer;
}

/**
 * 切换会话草稿：把离开会话的完整待发送状态写入 drafts，再取出并移除目标会话的草稿。
 * 只存纯文本会导致切回时输入框里的 `@"image.png"` 找不到对应 Attachment 而退化成纯文本占位符。
 */
export function switchSessionDraft(
  drafts: Map<string, SessionDraft>,
  fromId: string,
  toId: string,
  current: SessionDraft,
): SessionDraft {
  if (fromId) {
    if (isSessionDraftEmpty(current)) drafts.delete(fromId);
    else {
      drafts.set(fromId, {
        text: current.text,
        attachments: [...current.attachments],
        skillIds: [...current.skillIds],
        referencedSessions: [...current.referencedSessions],
        connectionCode: current.connectionCode,
        mcpServer: current.mcpServer,
      });
    }
  }
  const next = toId ? (drafts.get(toId) ?? emptySessionDraft()) : emptySessionDraft();
  if (toId) drafts.delete(toId);
  return next;
}

/** 生成消息里的引用文本（WorkBuddy 格式：图片 @image#N:名，文件 @"名"） */
export function attachmentRefs(atts: Attachment[]): string {
  let imgIdx = 0;
  return atts.map((a) => a.kind === 'image' ? `@image#${++imgIdx}:${a.name}` : `@"${a.name}"`).join(' ');
}

/**
 * 队列单行预览用：剥离正文里已被独立渲染成 chip 的附件占位符（如 @"image.png"），
 * 避免正文区裸露 @"..." 又在右侧重复显示 chip。
 */
export function stripAttachmentPlaceholdersForDisplay(text: string, atts: Attachment[]): string {
  if (!text) return '';
  if (!atts.length) return text.replace(/\s+/g, ' ').trim();
  const segs = splitAttachmentPlaceholders(text, atts);
  if (!segs) return text.replace(/\s+/g, ' ').trim();
  return segs
    .filter((s): s is { kind: 'text'; text: string } => s.kind === 'text')
    .map((s) => s.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── 读文件（输入框、编辑框、拖拽共用）────────────────────────────────
// 只有图片需要 base64（模型要 image_url part）；其它一律按文本读。
// 不靠扩展名白名单猜——白名单永远会漏，.sh 就漏过一次，模型收到的是一串 base64。

/** 二进制嗅探：前 2KB 出现 NUL 或 C0 控制字符就当二进制（\t\n\r\f\v 不算） */
function looksBinary(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0008\u000E-\u001F]/.test(text.slice(0, 2000));
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function readOne(f: File): Promise<Attachment> {
  // 文件夹本体：不读正文，靠本机路径让 Agent 自己浏览（桌面端才有路径）
  if (dirFiles.has(f)) {
    const desktop = (window as unknown as {
      pawDesktop?: { getPathForFile?: (file: File) => string | undefined };
    }).pawDesktop;
    const localPath = desktop?.getPathForFile?.(f) ?? (f as File & { path?: string }).path;
    return {
      name: f.name, content: `[文件夹附件：${f.name}]`, size: 0,
      mime: 'inode/directory', kind: 'file' as const,
      ...(localPath ? { localPath } : {}),
    };
  }
  const isSvg = /\.svg$/i.test(f.name) || f.type === 'image/svg+xml';
  const isImage = f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(f.name);
  let name = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
  let mime = f.type || 'text/plain';
  let content: string;
  let size = f.size;

  // 先取本机路径：桌面端拖入的 PDF 已有 localPath，直接走磁盘路径预览与落盘，
  // 绝不再把几十 MB PDF base64 编码成 70MB+ 字符串塞进内存和 SQLite。
  const desktop = (window as unknown as {
    pawDesktop?: { getPathForFile?: (file: File) => string | undefined };
  }).pawDesktop;
  const localPath = desktop?.getPathForFile?.(f) ?? (f as File & { path?: string }).path;
  const isPdf = /\.pdf$/i.test(f.name) || mime === 'application/pdf';

  if (isSvg) {
    // 模型厂商不接受 SVG → canvas 渲染成 PNG（2x 缩放）
    try {
      const svgText = await f.text();
      const pngUrl = await new Promise<string>((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const scale = 2;
          const cv = document.createElement('canvas');
          cv.width = (img.width || 300) * scale;
          cv.height = (img.height || 300) * scale;
          cv.getContext('2d')?.drawImage(img, 0, 0, cv.width, cv.height);
          resolve(cv.toDataURL('image/png'));
        };
        img.onerror = reject;
        img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgText)));
      });
      content = pngUrl;
      mime = 'image/png';
      name = name.replace(/\.svg$/i, '.png');
      size = Math.round(pngUrl.length * 0.75);
    } catch {
      content = await f.text();
      return { name, content: content.slice(0, 200000), size, mime: 'text/plain', kind: 'file' as const };
    }
  } else if (isPdf && localPath) {
    content = `[二进制文件：${f.name}，${humanSize(f.size)}，无法作为文本读取]`;
  } else if (isImage || (isPdf && f.size <= 64 * 1024 * 1024)) {
    // 图片给视觉模型；纯 Web 端（无 localPath）的 PDF 才读为 data URL，服务端保存时会自动落盘为轻量 URL。
    content = await new Promise<string>((res, reject) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = r.onabort = () => reject(new Error(`读取「${f.name}」失败`));
      r.readAsDataURL(f);
    });
  } else {
    const asText = await f.text();
    content = looksBinary(asText)
      ? `[二进制文件：${f.name}，${humanSize(f.size)}，无法作为文本读取]`
      : asText;
  }

  return {
    name,
    content: isImage || content.startsWith('data:') ? content : content.slice(0, 200000), // 图片/PDF base64 绝不截断
    size, mime, kind: (isImage ? 'image' : 'file') as 'image' | 'file',
    ...(localPath ? { localPath } : {}),
  };
}

/** 读一批文件；图片超 8MB 直接给错误（模型处理不了，不浪费一次请求） */
export async function readFiles(files: File[] | FileList): Promise<{ attachments: Attachment[]; error?: string }> {
  const list = Array.from(files);
  const tooBig = list.find((f) => f.type.startsWith('image/') && f.size > 8 * 1024 * 1024);
  if (tooBig) {
    return { attachments: [], error: `图片「${tooBig.name}」超过 8MB，模型处理不了，请压缩后再传` };
  }
  try {
    return { attachments: await Promise.all(list.map(readOne)) };
  } catch {
    return { attachments: [], error: '附件读取失败，请重新选择文件。' };
  }
}

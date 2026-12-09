import { shortenDirPath } from './search-content';

export type ReadImageMode = 'direct' | 'described' | 'unknown';

export interface ParsedReadImage {
  rawPath: string;
  rawFileName: string;
  displayName: string;
  dirDisplay: string;
  previewUrl: string;
  mode: ReadImageMode;
  dimensions?: string;
  format?: string;
  sizeText?: string;
  question?: string;
  description?: string;
}

const HASH_PREFIX_RE = /^[0-9a-f]{12}-/i;
const RECEIPT_RE = /^已读取图片\s+([^（，\n]+?)(?:（([^）]+)）)?，画面紧随本条工具结果之后[\s\S]*$/;
const FOCUS_RE = /\n*用户特别关注：([\s\S]+)$/;

/** 去掉会话附件落盘时添加的 12 位内容哈希前缀，如 `5901c2eb7218-image.png` → `image.png` */
export function stripAttachmentHash(fileName: string): string {
  const cleaned = fileName.replace(HASH_PREFIX_RE, '');
  return cleaned || fileName;
}

/**
 * 为绝对路径构造 `/api/fs/raw` 缩略图地址（把文件所在目录作为 root，文件名作为 path，
 * 兼容工作区内图片与 `~/.paw/attachments/<session>/...` 历史附件图片）。
 */
export function buildLocalImageUrl(rawPath?: string): string {
  if (!rawPath) return '';
  const trimmed = rawPath.trim();
  const isAbs = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isAbs) return '';
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (lastSep < 0) return '';
  const dir = trimmed.slice(0, lastSep || 1);
  const name = trimmed.slice(lastSep + 1);
  if (!name) return '';
  return `/api/fs/raw?root=${encodeURIComponent(dir)}&path=${encodeURIComponent(name)}`;
}

/** 解析 read_image 的入参与输出，过滤给模型看的内部回执提示，提取可展示的结构化信息 */
export function parseReadImageResult(
  args?: Record<string, unknown>,
  output?: string,
): ParsedReadImage {
  const rawPath = typeof args?.path === 'string' ? args.path.trim() : '';
  const normPath = rawPath.replace(/\\/g, '/');
  const slashIdx = normPath.lastIndexOf('/');
  const pathFileName = slashIdx >= 0 ? normPath.slice(slashIdx + 1) : normPath;
  const dirDisplay = slashIdx > 0 ? shortenDirPath(normPath.slice(0, slashIdx)) : '';
  const argQuestion = typeof args?.question === 'string' && args.question.trim()
    ? args.question.trim()
    : undefined;

  let rawFileName = pathFileName;
  let mode: ReadImageMode = 'unknown';
  let dimensions: string | undefined;
  let format: string | undefined;
  let sizeText: string | undefined;
  let question = argQuestion;
  let description: string | undefined;

  const trimmedOut = (output || '').trim();
  if (trimmedOut) {
    const receiptMatch = RECEIPT_RE.exec(trimmedOut);
    if (receiptMatch) {
      mode = 'direct';
      if (!rawFileName && receiptMatch[1]) {
        rawFileName = receiptMatch[1].trim();
      }
      if (receiptMatch[2]) {
        const parts = receiptMatch[2].split('·').map((s) => s.trim()).filter(Boolean);
        for (const p of parts) {
          if (/^\d+[×x]\d+$/i.test(p)) dimensions = p.replace(/x/i, '×');
          else if (/^(PNG|JPEG|JPG|GIF|WEBP|BMP)$/i.test(p)) format = p.toUpperCase();
          else if (/^\d+(?:\.\d+)?\s*(?:B|KB|MB)$/i.test(p)) sizeText = p;
        }
      }
      if (!question) {
        const focusMatch = FOCUS_RE.exec(trimmedOut);
        if (focusMatch?.[1]?.trim()) question = focusMatch[1].trim();
      }
    } else {
      mode = 'described';
      description = trimmedOut;
    }
  }

  return {
    rawPath,
    rawFileName,
    displayName: stripAttachmentHash(rawFileName),
    dirDisplay,
    previewUrl: buildLocalImageUrl(rawPath),
    mode,
    dimensions,
    format,
    sizeText,
    question,
    description,
  };
}

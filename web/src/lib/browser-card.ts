import { buildLocalImageUrl } from './read-image';

export interface ParsedBrowserVisual {
  url?: string;
  title?: string;
  screenshotPath?: string;
  previewUrl: string;
  format?: string;
  fullPage?: boolean;
  elementShot?: boolean;
  dimensions?: string;
  sizeText?: string;
  elementCount?: number;
  totalElements?: number;
}

function formatSizeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function detectImageFormat(rawFormat: unknown, screenshotPath?: string): string | undefined {
  if (typeof rawFormat === 'string' && rawFormat.trim()) {
    const f = rawFormat.trim().toLowerCase();
    return f === 'jpg' || f === 'jpeg' ? 'JPEG' : f.toUpperCase();
  }
  if (!screenshotPath) return undefined;
  const lower = screenshotPath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'JPEG';
  if (lower.endsWith('.webp')) return 'WEBP';
  return 'PNG';
}

/** 解析 browser_screenshot / browser_snapshot 输出的 JSON，提取截图地址与页面元信息 */
export function parseBrowserVisualResult(output?: string): ParsedBrowserVisual {
  const trimmed = (output || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return { previewUrl: '' };

  try {
    const data = JSON.parse(trimmed) as Record<string, unknown>;
    const url = typeof data.url === 'string' && data.url.trim() ? data.url.trim() : undefined;
    const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : undefined;
    const screenshotPath = typeof data.screenshotPath === 'string' && data.screenshotPath.trim()
      ? data.screenshotPath.trim()
      : undefined;
    const width = typeof data.width === 'number' && data.width > 0 ? Math.round(data.width) : undefined;
    const height = typeof data.height === 'number' && data.height > 0 ? Math.round(data.height) : undefined;
    const dimensions = width && height ? `${width}×${height}` : undefined;
    const sizeText = typeof data.sizeBytes === 'number' && data.sizeBytes > 0
      ? formatSizeBytes(data.sizeBytes)
      : undefined;
    const elementCount = Array.isArray(data.elements) ? data.elements.length : undefined;
    const totalElements = typeof data.totalElements === 'number' ? data.totalElements : undefined;

    return {
      url,
      title,
      screenshotPath,
      previewUrl: buildLocalImageUrl(screenshotPath),
      format: detectImageFormat(data.format, screenshotPath),
      fullPage: data.fullPage === true ? true : undefined,
      elementShot: data.elementShot === true ? true : undefined,
      dimensions,
      sizeText,
      elementCount,
      totalElements,
    };
  } catch {
    return { previewUrl: '' };
  }
}

/** 判断浏览器工具结果是否包含可展示的截图：用于避免截图卡片在回答结束后被折进「已处理 N 步」 */
export function hasBrowserScreenshotOutput(toolName: string, output?: string): boolean {
  if (toolName !== 'browser_screenshot' && toolName !== 'browser_snapshot') return false;
  return Boolean(parseBrowserVisualResult(output).previewUrl);
}

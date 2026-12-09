import { buildLocalImageUrl } from './read-image';

export interface ParsedBrowserVisual {
  url?: string;
  title?: string;
  screenshotPath?: string;
  previewUrl: string;
  dimensions?: string;
  sizeText?: string;
  elementCount?: number;
}

function formatSizeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

    return {
      url,
      title,
      screenshotPath,
      previewUrl: buildLocalImageUrl(screenshotPath),
      dimensions,
      sizeText,
      elementCount,
    };
  } catch {
    return { previewUrl: '' };
  }
}

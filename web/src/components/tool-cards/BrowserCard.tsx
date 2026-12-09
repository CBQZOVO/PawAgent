import { useMemo, useState } from 'react';
import { Camera, ChevronDown, ExternalLink, Globe2 } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseBrowserVisualResult } from '../../lib/browser-card';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'browser-visual',
  order: 64,
  toolNames: ['browser_screenshot', 'browser_snapshot'],
};

/**
 * browser_screenshot / browser_snapshot 专用卡片：
 * - browser_screenshot 默认展开直接展示页面截图，点击可在右侧放大预览；
 * - browser_snapshot 默认折叠展示元素数徽标，若带 screenshot=true 也在展开区顶部渲染截图预览。
 */
export default function BrowserCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const isScreenshot = tool.name === 'browser_screenshot';
  const parsed = useMemo(() => parseBrowserVisualResult(tool.output), [tool.output]);
  const [open, setOpen] = useState(() => isScreenshot || Boolean(parsed.previewUrl));
  const [imgBroken, setImgBroken] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const showImage = Boolean(parsed.previewUrl && !imgBroken && tool.ok !== false);
  const canOpenPreview = Boolean(parsed.screenshotPath && onPreviewFile);

  const badgeText = isScreenshot
    ? [parsed.fullPage ? '整页' : (parsed.elementShot ? '元素' : null), parsed.dimensions || parsed.sizeText].filter(Boolean).join(' · ') || null
    : (parsed.elementCount !== undefined
      ? `${parsed.elementCount}${parsed.totalElements && parsed.totalElements > parsed.elementCount ? `/${parsed.totalElements}` : ''} 个元素${parsed.screenshotPath ? ' · 含截图' : ''}`
      : (parsed.screenshotPath ? '含截图' : null));

  const HeadIcon = isScreenshot ? Camera : Globe2;

  return (
    <div className={'tool-card bv-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <HeadIcon size={13} className="search-globe" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {badgeText && <span className="tc-stat-pill">{badgeText}</span>}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        tool.ok === false ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output bv-output">
            {showImage && (
              <div className="bv-shot-section">
                <div className="ri-meta-bar">
                  <div className="ri-meta-file" title={parsed.url || parsed.screenshotPath}>
                    <span className="ri-file-name">{parsed.title || '浏览器截图'}</span>
                    {parsed.url && <span className="ri-file-dir">{parsed.url}</span>}
                  </div>
                  <div className="ri-meta-tags">
                    {parsed.fullPage && <span className="ri-tag">整页</span>}
                    {parsed.elementShot && <span className="ri-tag">元素</span>}
                    {parsed.dimensions && <span className="ri-tag">{parsed.dimensions}</span>}
                    <span className="ri-tag">{parsed.format || 'PNG'}</span>
                    {parsed.sizeText && <span className="ri-tag">{parsed.sizeText}</span>}
                    {canOpenPreview && (
                      <button
                        type="button"
                        className="tc-mini-btn"
                        onClick={() => onPreviewFile!(parsed.screenshotPath!)}
                        title="在右侧面板放大预览原图"
                      >
                        <ExternalLink size={11} /> 预览原图
                      </button>
                    )}
                  </div>
                </div>
                <div className="bv-shot-body">
                  <button
                    type="button"
                    className={'bv-shot-box' + (canOpenPreview ? ' is-clickable' : '')}
                    onClick={canOpenPreview ? () => onPreviewFile!(parsed.screenshotPath!) : undefined}
                    title={canOpenPreview ? '点击放大预览原图' : (parsed.title || '浏览器截图')}
                  >
                    <img
                      className="bv-shot-img"
                      src={parsed.previewUrl}
                      alt={parsed.title || '内置浏览器页面截图'}
                      loading="lazy"
                      onError={() => setImgBroken(true)}
                    />
                  </button>
                </div>
              </div>
            )}

            {(!isScreenshot || !showImage) && (
              <ToolOutputText text={tool.output} className="tool-output bv-json-output" />
            )}
          </div>
        )
      )}
    </div>
  );
}

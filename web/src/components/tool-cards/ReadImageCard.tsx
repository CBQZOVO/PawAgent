import { useContext, useMemo, useState } from 'react';
import { Check, ChevronDown, Copy, ExternalLink, Eye, Image as ImageIcon } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { parseReadImageResult } from '../../lib/read-image';
import { MarkdownWorkspaceContext } from '../MermaidBlock';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'read-image',
  order: 62,
  toolNames: ['read_image'],
};

/** read_image 专用卡片：缩略图预览 + 分辨率/格式/大小徽标 + 关注重点 + 点击放大原图，隐藏给模型看的内部回执文案 */
export default function ReadImageCard({ tool, busy, stopped, onPreviewFile }: CardProps) {
  const [open, setOpen] = useState(false);
  const [imgBroken, setImgBroken] = useState(false);
  const [copied, setCopied] = useState(false);
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const workspace = useContext(MarkdownWorkspaceContext);
  const parsed = useMemo(
    () => parseReadImageResult(tool.args, tool.output, workspace),
    [tool.args, tool.output, workspace],
  );

  const badgeText = parsed.dimensions
    || (parsed.mode === 'described' ? '视觉转写' : parsed.displayName || null);

  const canOpenPreview = Boolean(parsed.rawPath && onPreviewFile);
  const showThumb = Boolean(parsed.previewUrl && !imgBroken && tool.ok !== false);

  const handleCopyDescription = () => {
    if (!parsed.description) return;
    void navigator.clipboard.writeText(parsed.description)
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); })
      .catch(() => {});
  };

  return (
    <div className={'tool-card ri-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <ImageIcon size={13} className="ri-head-icon" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {badgeText && <span className="tc-stat-pill">{badgeText}</span>}
        <span className="tool-name">read_image</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && (
        tool.ok === false && tool.output ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output ri-output">
            <div className="ri-meta-bar">
              <div className="ri-meta-file" title={parsed.rawPath || parsed.displayName}>
                <span className="ri-file-name">{parsed.displayName || '本地图片'}</span>
                {parsed.dirDisplay && <span className="ri-file-dir">{parsed.dirDisplay}</span>}
              </div>
              <div className="ri-meta-tags">
                {parsed.dimensions && <span className="ri-tag">{parsed.dimensions}</span>}
                {parsed.format && <span className="ri-tag">{parsed.format}</span>}
                {parsed.sizeText && <span className="ri-tag">{parsed.sizeText}</span>}
                {parsed.mode === 'direct' && <span className="ri-tag is-mode"><Eye size={10} /> 视觉直读</span>}
                {parsed.mode === 'described' && <span className="ri-tag is-mode">视觉转写</span>}
                {canOpenPreview && (
                  <button
                    type="button"
                    className="tc-mini-btn"
                    onClick={() => onPreviewFile!(parsed.rawPath)}
                    title={`在右侧面板预览 ${parsed.displayName}`}
                  >
                    <ExternalLink size={11} /> 预览原图
                  </button>
                )}
              </div>
            </div>

            {(showThumb || parsed.question) && (
              <div className={'ri-body' + (showThumb && parsed.question ? ' has-both' : '')}>
                {showThumb && (
                  <button
                    type="button"
                    className={'ri-thumb-box' + (canOpenPreview ? ' is-clickable' : '')}
                    onClick={canOpenPreview ? () => onPreviewFile!(parsed.rawPath) : undefined}
                    title={canOpenPreview ? '点击放大预览原图' : parsed.displayName}
                  >
                    <img
                      className="ri-thumb"
                      src={parsed.previewUrl}
                      alt={parsed.displayName || '读取的图片'}
                      loading="lazy"
                      onError={() => setImgBroken(true)}
                    />
                  </button>
                )}
                {parsed.question && (
                  <div className="ri-focus">
                    <div className="ri-focus-label">关注重点</div>
                    <div className="ri-focus-text">{parsed.question}</div>
                  </div>
                )}
              </div>
            )}

            {parsed.mode === 'described' && parsed.description && (
              <div className="ri-desc-wrap">
                <div className="ri-desc-head">
                  <span>画面描述</span>
                  <button type="button" className="tc-mini-btn" onClick={handleCopyDescription}>
                    {copied ? <Check size={11} /> : <Copy size={11} />}
                    {copied ? '已复制' : '复制'}
                  </button>
                </div>
                <pre className="ri-desc-text">{parsed.description}</pre>
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

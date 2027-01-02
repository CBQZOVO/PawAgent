import { createContext, isValidElement, memo, useContext, useEffect, useId, useRef, useState, type ComponentPropsWithoutRef, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { Components } from 'react-markdown';
import { Check, ChevronDown, Code2, Copy, Download, Eye, Image as ImageIcon, Maximize2, Minus, Plus, RotateCcw, X } from 'lucide-react';
import { buildMermaidExportFilename, detectMermaidLabel, extractCodeBlockText, isMermaidLanguage, isSafeMermaidSvg, parseSvgExportSize, textFromChildren } from '../lib/markdown-mermaid';
import { resolveMarkdownImageSrc } from '../lib/markdown-schema';

/** mermaid 渲染时会往 body 挂临时节点，固定 id 在并发/双跑时会撞车，所以每次渲染递增 */
let renderSeq = 0;

/** 单例加载并初始化 mermaid：并发挂载多个图时只初始化一次，不产生竞态 */
let mermaidPromise: Promise<typeof import('mermaid')['default']> | null = null;
function getMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => {
      const m = mod.default;
      m.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        // base 主题 + Paw 浅色品牌调色板：柔蓝灰节点 / 清爽子图 / 清晰文字对比度
        theme: 'base',
        // 关闭 htmlLabels（改用原生 SVG <text> 按实际 getBBox 撑开节点宽度），
        // 避免 Mermaid 12 对无空格中文长标签按 200px wrappingWidth 截断裁剪，也避免 .answer 字体样式侵入 foreignObject
        htmlLabels: false,
        themeVariables: {
          background: '#ffffff',
          primaryColor: '#eff6ff',
          primaryTextColor: '#1e293b',
          primaryBorderColor: '#93c5fd',
          secondaryColor: '#f8fafc',
          secondaryTextColor: '#334155',
          secondaryBorderColor: '#cbd5e1',
          tertiaryColor: '#ffffff',
          tertiaryBorderColor: '#e2e8f0',
          clusterBkg: '#f8fafc',
          clusterBorder: '#cbd5e1',
          edgeLabelBackground: '#ffffff',
          lineColor: '#64748b',
          titleColor: '#0f172a',
          actorBkg: '#eff6ff',
          actorBorder: '#93c5fd',
          actorTextColor: '#1e293b',
          signalColor: '#475569',
          noteBkgColor: '#fefce8',
          noteBorderColor: '#fde047',
          fontFamily: 'ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
          fontSize: '14px',
        },
        flowchart: {
          curve: 'basis',
          htmlLabels: false,
          wrappingWidth: 360,
          nodeSpacing: 38,
          rankSpacing: 46,
          padding: 16,
        },
        sequence: {
          diagramMarginX: 24,
          diagramMarginY: 16,
          actorMargin: 48,
          boxMargin: 10,
          messageMargin: 32,
        },
      });
      return m;
    }).catch((err) => {
      // 加载失败清空缓存，允许下次重试
      mermaidPromise = null;
      throw err;
    });
  }
  return mermaidPromise;
}

/** 串行渲染队列：mermaid 内部有全局解析器/测量容器，多图同帧并发渲染容易串台且卡主线程 */
let renderQueue: Promise<unknown> = Promise.resolve();
function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const next = renderQueue.then(task, task);
  renderQueue = next.catch(() => undefined);
  return next;
}

/** LRU SVG 缓存（按源码索引）：切会话、切文件、流式续写时命中即 0ms 渲染，不再闪白 */
const MAX_CACHE = 64;
const svgCache = new Map<string, string>();
function cacheGet(code: string): string | undefined {
  const hit = svgCache.get(code);
  if (hit !== undefined) {
    svgCache.delete(code);
    svgCache.set(code, hit);
  }
  return hit;
}
function cacheSet(code: string, svg: string) {
  if (svgCache.has(code)) svgCache.delete(code);
  svgCache.set(code, svg);
  if (svgCache.size > MAX_CACHE) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
}

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.25;
const clampZoom = (z: number) => Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100;

/**
 * 一段 Mermaid 图：
 * - 按需加载 mermaid + 视口懒渲染（IntersectionObserver，提前 300px 触发），不拖慢长文档首屏；
 * - LRU 缓存 + 220ms 防抖 + 串行队列：流式生成时不逐字报错闪烁、多图并发不卡主线程；
 * - 内置缩放、全屏预览、源码切换与一键复制，大图不糊、小图不拉伸。
 */
const MermaidBlock = memo(function MermaidBlock({ code }: { code: string }) {
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const hostRef = useRef<HTMLDivElement>(null);
  const cached = cacheGet(code);
  const [svg, setSvg] = useState<string | null>(() => cached ?? null);
  const [error, setError] = useState('');
  const [visible, setVisible] = useState(() => cached !== undefined || typeof IntersectionObserver === 'undefined');
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [expanded, setExpanded] = useState(false);
  const [modalZoom, setModalZoom] = useState(1);
  const [modalPan, setModalPan] = useState({ x: 0, y: 0 });
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState(false);
  const lightboxBodyRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; panX: number; panY: number } | null>(null);

  const resetModalView = () => {
    dragRef.current = null;
    setModalZoom(1);
    setModalPan({ x: 0, y: 0 });
  };

  // 离屏图表暂不触发渲染，滚到距视口 300px 内再开始
  useEffect(() => {
    if (visible) return;
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '300px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const hit = cacheGet(code);
    if (hit !== undefined) {
      setSvg(hit);
      setError('');
      return;
    }
    if (!code) {
      setSvg(null);
      setError('');
      return;
    }

    let cancelled = false;
    // 防抖 220ms：流式输出逐 token 变化时不反复调 mermaid.render()，也避免中途狂闪语法错误
    const timer = setTimeout(() => {
      void enqueueRender(async () => {
        if (cancelled) return;
        const id = `paw-mermaid-${baseId}-${++renderSeq}`;
        try {
          const mermaid = await getMermaid();
          if (cancelled) return;
          const result = await mermaid.render(id, code);
          if (cancelled) return;
          const out = result.svg.trimStart();
          if (!isSafeMermaidSvg(out)) {
            throw new Error('图表输出含不安全内容');
          }
          cacheSet(code, out);
          setSvg(out);
          setError('');
        } catch (e) {
          if (!cancelled) setError((e as Error).message?.trim() || '图表语法错误');
        } finally {
          // 清理 mermaid 渲染或失败时可能残留在 body 里的临时节点
          document.getElementById(id)?.remove();
          document.getElementById(`d${id}`)?.remove();
        }
      });
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [baseId, code, visible]);

  // 全屏预览按 Esc 关闭
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  // 图表区域滚轮缩放；用原生非 passive 监听，避免 React onWheel 无法阻止页面滚动
  useEffect(() => {
    if (!expanded) return;
    const el = lightboxBodyRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      setModalZoom((z) => clampZoom(z + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [expanded]);

  // 回到 100% 时清掉拖动偏移，避免图表停在视野外
  useEffect(() => {
    if (modalZoom === 1) {
      setModalPan((pan) => (pan.x || pan.y ? { x: 0, y: 0 } : pan));
    }
  }, [modalZoom]);

  const onLightboxPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (modalZoom <= 1 || e.button !== 0) return;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      panX: modalPan.x,
      panY: modalPan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onLightboxPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setModalPan({
      x: drag.panX + e.clientX - drag.startX,
      y: drag.panY + e.clientY - drag.startY,
    });
  };

  const onLightboxPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const copySource = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  };

  /** 把当前渲染出的 SVG 光栅化为 2x 高清白底 PNG 并触发浏览器/桌面端下载 */
  const exportPng = async () => {
    if (!svg || exporting) return;
    setExporting(true);
    try {
      const liveSvg = hostRef.current?.querySelector('.mermaid-stage svg') as SVGSVGElement | null;
      let width: number;
      let height: number;
      let serialized: string;
      if (liveSvg) {
        const clone = liveSvg.cloneNode(true) as SVGSVGElement;
        const parsed = parseSvgExportSize(svg);
        const rect = liveSvg.getBoundingClientRect();
        width = parsed.width || Math.ceil(rect.width) || 800;
        height = parsed.height || Math.ceil(rect.height) || 600;
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
        clone.setAttribute('width', String(width));
        clone.setAttribute('height', String(height));
        clone.style.maxWidth = 'none';
        serialized = new XMLSerializer().serializeToString(clone);
      } else {
        const parsed = parseSvgExportSize(svg);
        width = parsed.width;
        height = parsed.height;
        serialized = svg.replace(
          /<svg\b([^>]*)>/i,
          (_m, attrs: string) => `<svg${attrs.includes('xmlns=') ? '' : ' xmlns="http://www.w3.org/2000/svg"'}${attrs.replace(/\b(?:width|height)\s*=\s*["'][^"']*["']/gi, '')} width="${width}" height="${height}">`,
        );
      }

      // 用 base64 data URI 加载 SVG，避免 Chromium/Electron 对含 foreignObject 的 blob URL 触发 canvas 污染
      const bytes = new TextEncoder().encode(serialized);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const dataUrl = `data:image/svg+xml;base64,${btoa(bin)}`;

      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('SVG 加载失败'));
        el.src = dataUrl;
      });

      const pad = 24;
      const maxEdge = 8192;
      const scale = Math.min(2, maxEdge / Math.max(width + pad * 2, height + pad * 2));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round((width + pad * 2) * scale);
      canvas.height = Math.round((height + pad * 2) * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(scale, scale);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width + pad * 2, height + pad * 2);
      ctx.drawImage(img, pad, pad, width, height);

      const pngUrl = canvas.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = pngUrl;
      a.download = buildMermaidExportFilename(label);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setExported(true);
      setTimeout(() => setExported(false), 1600);
    } catch {
      // 兜底：若极少数图表触发浏览器限制则静默恢复按钮状态
    } finally {
      setExporting(false);
    }
  };

  const label = detectMermaidLabel(code);
  const canShowDiagram = !!svg && !showSource;

  return (
    <div ref={hostRef} className={'mermaid-block' + (error && !svg ? ' mermaid-error' : '')}>
      <div className="mermaid-bar">
        <span className="mermaid-tag">{label}</span>
        <div className="mermaid-tools">
          {canShowDiagram && (
            <>
              <button
                type="button"
                className="mermaid-tool-btn"
                title="缩小"
                aria-label="缩小图表"
                disabled={zoom <= ZOOM_MIN}
                onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
              >
                <Minus size={13} />
              </button>
              <button
                type="button"
                className="mermaid-tool-btn mermaid-zoom-val"
                title="点击重置缩放"
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="mermaid-tool-btn"
                title="放大"
                aria-label="放大图表"
                disabled={zoom >= ZOOM_MAX}
                onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
              >
                <Plus size={13} />
              </button>
              <span className="mermaid-tool-sep" />
              <button
                type="button"
                className="mermaid-tool-btn"
                title="全屏查看"
                aria-label="全屏查看图表"
                onClick={() => { resetModalView(); setExpanded(true); }}
              >
                <Maximize2 size={13} />
              </button>
            </>
          )}
          {svg && (
            <>
              <button
                type="button"
                className="mermaid-tool-btn"
                title="导出高清 PNG 图片"
                aria-label="导出 PNG 图片"
                disabled={exporting}
                onClick={() => void exportPng()}
              >
                {exported ? <Check size={13} /> : <Download size={13} />}
                <span>{exported ? '已导出' : 'PNG'}</span>
              </button>
              <button
                type="button"
                className={'mermaid-tool-btn' + (showSource ? ' active' : '')}
                title={showSource ? '切回图表' : '查看源码'}
                onClick={() => setShowSource((v) => !v)}
              >
                {showSource ? <Eye size={13} /> : <Code2 size={13} />}
                <span>{showSource ? '图表' : '源码'}</span>
              </button>
            </>
          )}
          <button
            type="button"
            className="mermaid-tool-btn"
            title="复制 Mermaid 源码"
            onClick={copySource}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="mermaid-source">{code}</pre>
      ) : svg ? (
        <div className="mermaid-canvas">
          <div
            className="mermaid-stage"
            style={zoom !== 1 ? { width: `${Math.round(zoom * 100)}%` } : undefined}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
          {error && <div className="mermaid-inline-warn">最新片段语法未闭合或有误：{error}</div>}
        </div>
      ) : error ? (
        <div className="mermaid-error-body">
          <div className="mermaid-error-head">Mermaid 图渲染失败：{error}</div>
          <pre className="mermaid-source">{code}</pre>
        </div>
      ) : (
        <div className="mermaid-loading">
          <span className="mermaid-loading-dot" />
          <span>正在渲染图表…</span>
        </div>
      )}

      {expanded && svg && createPortal(
        <div className="mermaid-lightbox" role="dialog" aria-modal="true" onClick={() => setExpanded(false)}>
          <div className="mermaid-lightbox-panel" onClick={(e) => e.stopPropagation()}>
            <div className="mermaid-lightbox-head">
              <span className="mermaid-tag">{label}</span>
              <div className="mermaid-tools">
                <button
                  type="button"
                  className="mermaid-tool-btn"
                  title="缩小"
                  disabled={modalZoom <= ZOOM_MIN}
                  onClick={() => setModalZoom((z) => clampZoom(z - ZOOM_STEP))}
                >
                  <Minus size={14} />
                </button>
                <button
                  type="button"
                  className="mermaid-tool-btn mermaid-zoom-val"
                  title="重置缩放"
                  onClick={resetModalView}
                >
                  {Math.round(modalZoom * 100)}%
                </button>
                <button
                  type="button"
                  className="mermaid-tool-btn"
                  title="放大"
                  disabled={modalZoom >= ZOOM_MAX}
                  onClick={() => setModalZoom((z) => clampZoom(z + ZOOM_STEP))}
                >
                  <Plus size={14} />
                </button>
                {modalZoom !== 1 && (
                  <button
                    type="button"
                    className="mermaid-tool-btn"
                    title="还原 100%"
                    onClick={resetModalView}
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
                <span className="mermaid-tool-sep" />
                <button
                  type="button"
                  className="mermaid-tool-btn"
                  title="导出高清 PNG 图片"
                  aria-label="导出 PNG 图片"
                  disabled={exporting}
                  onClick={() => void exportPng()}
                >
                  {exported ? <Check size={13} /> : <Download size={13} />}
                  <span>{exported ? '已导出' : '导出 PNG'}</span>
                </button>
                <span className="mermaid-tool-sep" />
                <button
                  type="button"
                  className="mermaid-tool-btn"
                  title="关闭 (Esc)"
                  aria-label="关闭全屏预览"
                  onClick={() => setExpanded(false)}
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            <div
              ref={lightboxBodyRef}
              className={'mermaid-lightbox-body' + (modalZoom > 1 ? ' is-pannable' : '')}
              onPointerDown={onLightboxPointerDown}
              onPointerMove={onLightboxPointerMove}
              onPointerUp={onLightboxPointerEnd}
              onPointerCancel={onLightboxPointerEnd}
              onLostPointerCapture={onLightboxPointerEnd}
            >
              <div
                className="mermaid-stage mermaid-lightbox-stage"
                style={{ transform: `translate(${modalPan.x}px, ${modalPan.y}px) scale(${modalZoom})` }}
                dangerouslySetInnerHTML={{ __html: svg }}
              />
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
});

/** 普通 Markdown 代码块：外层包 relative 容器，右上角悬浮复制按钮，不随横向滚动漂移也不干扰选字 */
export const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  children,
  ...props
}: ComponentPropsWithoutRef<'pre'>) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const text = extractCodeBlockText(children);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const onCopy = () => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1600);
    }).catch(() => undefined);
  };

  return (
    <div className="md-code-block">
      {text && (
        <button
          type="button"
          className={'md-code-copy' + (copied ? ' copied' : '')}
          title={copied ? '已复制' : '复制内容'}
          aria-label={copied ? '已复制' : '复制代码块内容'}
          onClick={onCopy}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      )}
      <pre {...props}>{children}</pre>
    </div>
  );
});

/** 从图片地址提取简洁文件名作为卡片默认标题 */
function deriveImageLabel(alt: string | undefined, resolved: string): string {
  const trimmedAlt = (alt || '').trim();
  if (trimmedAlt) return trimmedAlt;
  try {
    const parsed = new URL(resolved, 'http://localhost');
    const pathParam = parsed.searchParams.get('path');
    const raw = pathParam || parsed.pathname;
    const base = raw.split(/[\\/]/).filter(Boolean).pop();
    if (base) return decodeURIComponent(base);
  } catch { /* 忽略非法 URL */ }
  return '图片';
}

/** 为聊天正文与工具卡片里的 Markdown 图片提供当前会话工作区根目录，用于解析相对路径图片 */
export const MarkdownWorkspaceContext = createContext<string | undefined>(undefined);

/** 聊天正文图片：可折叠卡片包裹 + 默认限制最大宽高，点击图片或放大按钮可查看原图 */
const MarkdownImage = memo(function MarkdownImage({
  src,
  alt,
  loading,
  className,
  ...props
}: ComponentPropsWithoutRef<'img'>) {
  const workspace = useContext(MarkdownWorkspaceContext);
  const [expanded, setExpanded] = useState(true);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const resolved = resolveMarkdownImageSrc(typeof src === 'string' ? src : undefined, workspace);
  useEffect(() => {
    if (!lightboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen]);

  if (!resolved) return null;
  const label = deriveImageLabel(alt, resolved);
  return (
    <>
      <figure className={'md-img-card' + (expanded ? ' open' : ' collapsed')}>
        <figcaption className="md-img-card-head">
          <button
            type="button"
            className="md-img-card-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? '收起图片' : '展开图片'}
          >
            <ChevronDown size={14} className={'md-img-card-chevron' + (expanded ? '' : ' collapsed')} />
            <ImageIcon size={14} className="md-img-card-icon" />
            <span className="md-img-card-title" title={label}>{label}</span>
            {naturalSize && (
              <span className="md-img-card-size">{naturalSize.w} × {naturalSize.h}</span>
            )}
          </button>
          <button
            type="button"
            className="md-img-card-zoom"
            aria-label="查看大图"
            title="查看大图"
            onClick={() => setLightboxOpen(true)}
          >
            <Maximize2 size={13} />
          </button>
        </figcaption>
        {expanded && (
          <div className="md-img-card-body">
            <img
              {...props}
              src={resolved}
              alt={alt ?? ''}
              loading={loading ?? 'lazy'}
              className={className ? `md-inline-img ${className}` : 'md-inline-img'}
              title={props.title || (alt ? `${alt}（点击查看大图）` : '点击查看大图')}
              onLoad={(e) => {
                props.onLoad?.(e);
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onClick={() => setLightboxOpen(true)}
            />
          </div>
        )}
      </figure>
      {lightboxOpen && createPortal(
        <div
          className="md-img-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={label}
          onClick={() => setLightboxOpen(false)}
        >
          <button
            type="button"
            className="md-img-lightbox-close"
            aria-label="关闭预览"
            onClick={(e) => { e.stopPropagation(); setLightboxOpen(false); }}
          >
            <X size={18} />
          </button>
          <img
            src={resolved}
            alt={alt ?? ''}
            className="md-img-lightbox-img"
            onClick={(e) => e.stopPropagation()}
          />
          {alt && <div className="md-img-lightbox-caption">{alt}</div>}
        </div>,
        document.body,
      )}
    </>
  );
});

/** 两处 Markdown 渲染共用：在 pre 层拦截 language-mermaid，普通代码块附带右上角复制按钮，本地 file:// / 绝对路径图片走 /api/fs/raw */
export const mermaidComponents: Components = {
  pre: ({ children, ...props }) => {
    const first = Array.isArray(children) ? children[0] : children;
    const className = isValidElement<{ className?: unknown }>(first) ? first.props.className : undefined;
    if (isMermaidLanguage(className)) {
      return <MermaidBlock code={textFromChildren(first).trim()} />;
    }
    return <MarkdownCodeBlock {...props}>{children}</MarkdownCodeBlock>;
  },
  img: (props) => <MarkdownImage {...props} />,
};

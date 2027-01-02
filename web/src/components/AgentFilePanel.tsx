import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, Copy, Download, ExternalLink, Eye, FileText, FileX, Folder, Plus, RefreshCw, X } from 'lucide-react';
import { type Attachment } from '@paw/shared';
import { downloadOfficeEngine, getFsFile, getFsTree, getOfficeDownloadProgress, getOfficePreview, OfficeError, type FsEntry, type FsFile, type OfficeDownloadProgress } from '../api/client';
import { inlineMediaSrc } from '../lib/attachments';
import { canReveal, revealItemLabel, revealPath } from '../lib/desktop';
import { extOf, fileBadgeStyle, fileIconSrc, isHtmlPreviewable, isRawPreviewable, MONACO_LANG } from '../lib/file-preview';
import {
  basenameOf,
  buildPreviewFileAttachment,
  collectPreviewFiles,
  findExistingPreviewFile,
  resolvePreviewAbsPath,
  splitFsRootAndPath,
  type PreviewFile,
} from '../lib/preview-files';
export { collectPreviewFiles, type PreviewFile };
import ConfirmDialog from './ConfirmDialog';
import ContextMenu, { type CtxItem } from './ContextMenu';
import MarkdownPreview from './MarkdownPreview';
import CodeEditor from './CodeEditor';

/**
 * Agent 模式右侧文件预览面板：把本次会话里出现过的文件汇总成列表，
 * 点开在右侧 tab 预览。覆盖三种来源：
 *  1. Agent 工具读写的工作区文件（read_file / write_file / edit_file / generate_image 的 args.path）
 *  2. 用户挂上的附件（消息里的 attachments，内联 content）
 *  3. 右键「添加到对话」的引用（也在 attachments 里，content 带片段）
 *
 * 工作区文件从磁盘读全文（可编辑/保存），内联附件直接用 content 渲染。
 */

/** 文件类型图标：优先使用 /icons/file-types/*.png，未命中回退彩色圆角方块 + 缩写 */
function FileBadge({ name, size }: { name: string; size?: number }) {
  const iconSrc = fileIconSrc(name);
  if (iconSrc) {
    const px = size ? Math.max(14, Math.round(size * 1.25)) : 16;
    return <img className="file-type-icon" src={iconSrc} width={px} height={px} alt="" aria-hidden draggable={false} />;
  }
  const b = fileBadgeStyle(extOf(name));
  const scaled = size ? { fontSize: Math.round(size * 0.58), minWidth: Math.round(size * 1.7), height: Math.round(size * 1.15) } : undefined;
  return <span className="afp-badge" style={{ backgroundColor: b.color, color: b.fg, ...scaled }}>{b.label}</span>;
}

/** 腾讯文档引擎可预览的 Office 扩展（含 PDF；引擎不可用时 PDF 回退浏览器原生 iframe） */
const OFFICE_EXT = new Set(['doc', 'docx', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'pdf', 'xmind']);
function isOfficeExt(ext: string): boolean {
  return OFFICE_EXT.has(ext.toLowerCase());
}
function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 收集当前页面样式，供后台隐藏窗口渲染 PDF 用；跨源样式表读不到就跳过 */
function collectDocumentStyles(): string {
  return Array.from(document.styleSheets).map((sheet) => {
    try { return Array.from(sheet.cssRules).map((rule) => rule.cssText).join('\n'); }
    catch { return ''; }
  }).join('\n');
}

/** 把已渲染的正文打包成独立 HTML，字体走本站 /assets，公式/表格样式跟预览一致 */
function buildPdfHtml(source: Element): string {
  const printStyles = `
    html, body { margin: 0; background: #fff !important; color: #1f2328 !important; }
    .md-preview { max-width: none !important; margin: 0 !important; padding: 0 !important; color: #1f2328 !important; font-size: 12pt; line-height: 1.6; }
    .md-flex { display: block !important; }
    .md-body { width: 100% !important; }
    .md-outline { display: none !important; }
    .md-preview table { width: 100%; }
    .md-preview pre, .md-preview blockquote { break-inside: avoid; }
    .md-preview h1, .md-preview h2, .md-preview h3 { break-after: avoid; }
  `;
  return `<!doctype html><html><head><meta charset="utf-8"><base href="${location.origin}/">`
    + `<style>${collectDocumentStyles()}\n${printStyles}</style></head>`
    + `<body><article class="md-preview">${source.outerHTML}</article></body></html>`;
}

let pdfExporting = false;
/** 导出当前 Markdown 预览为 PDF：桌面端后台窗口渲染，浏览器端走系统打印为 PDF */
async function exportMarkdownPdf(name: string) {
  if (pdfExporting) return;
  const source = document.querySelector('.afp-md .md-body');
  if (!source) return;
  const desktop = (window as unknown as {
    pawDesktop?: { isDesktop?: boolean; exportPdf?: (p: { name: string; html: string }) => Promise<string | null> };
  }).pawDesktop;
  if (desktop?.isDesktop && desktop.exportPdf) {
    pdfExporting = true;
    try {
      await desktop.exportPdf({ name, html: buildPdfHtml(source) });
    } catch (e) {
      console.error('[exportPdf] failed:', e);
      window.alert(`导出 PDF 失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      pdfExporting = false;
    }
    return;
  }
  // 浏览器里没有 printToPDF，只能临时把正文提成打印纸面并调系统打印
  const sheet = document.createElement('div');
  sheet.className = 'paw-pdf-sheet';
  const article = document.createElement('article');
  article.className = 'md-preview';
  article.appendChild(source.cloneNode(true));
  sheet.appendChild(article);
  document.body.appendChild(sheet);
  document.body.classList.add('paw-pdf-exporting');
  try {
    window.print();
  } finally {
    document.body.classList.remove('paw-pdf-exporting');
    sheet.remove();
  }
}

/** Office/PDF 只读预览：引擎未安装时先问用户是否下载，确认后装到 ~/.paw/office/ 再预览 */
function OfficePreview({ file }: { file: PreviewFile }) {
  const path = file.path || '';
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [fileMissing, setFileMissing] = useState(false);
  const [copyHint, setCopyHint] = useState('');
  const [loading, setLoading] = useState(true);
  const [askDownload, setAskDownload] = useState(false);
  const [showDownload, setShowDownload] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<OfficeDownloadProgress | null>(null);
  const [attempt, setAttempt] = useState(0);
  const downloadingRef = useRef(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    // StrictMode 会 mount → cleanup → mount；重挂时必须把标记恢复，否则下载回调永远被当成卸载后丢弃
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // 下载期间轮询服务端字节统计；不复用 /api/office/status（它会探测/启动引擎）。
  useEffect(() => {
    if (!downloading) return;
    let cancelled = false;
    const poll = () => {
      void getOfficeDownloadProgress().then((p) => {
        if (!cancelled && mountedRef.current) setProgress(p);
      });
    };
    poll();
    const timer = window.setInterval(poll, 500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [downloading]);

  useEffect(() => {
    if (!path) { setLoading(false); return; }
    // 下载进行中切标签页时不重发预览，避免在下载完成前重复弹出确认框；
    // 下载成功时通过 attempt+1 触发预览，下载失败时保留报错与重试按钮而不再次自动弹窗。
    if (downloadingRef.current) return;
    let cancelled = false;
    setUrl(''); setError(''); setFileMissing(false); setAskDownload(false); setShowDownload(false); setLoading(true);
    void getOfficePreview(path).then((d) => {
      if (!cancelled) setUrl(d.url);
    }).catch((e: unknown) => {
      if (cancelled) return;
      if (e instanceof OfficeError && e.code === 'OFFICE_FILE_NOT_FOUND') {
        setFileMissing(true);
      } else if (e instanceof OfficeError && e.code === 'OFFICE_ENGINE_MISSING') {
        setAskDownload(true);
        setShowDownload(true);
      } else {
        setError(e instanceof Error ? e.message : '预览加载失败');
      }
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [path, attempt]);

  const install = () => {
    setAskDownload(false);
    setError(''); setUrl('');
    downloadingRef.current = true;
    setProgress(null);
    setDownloading(true);
    void downloadOfficeEngine().then(() => {
      downloadingRef.current = false;
      if (!mountedRef.current) return;
      setDownloading(false);
      setAttempt((v) => v + 1);
    }).catch((e: unknown) => {
      downloadingRef.current = false;
      if (!mountedRef.current) return;
      setDownloading(false);
      setError(e instanceof Error ? e.message : '引擎下载失败');
      setShowDownload(true);
    });
  };

  const copyPath = () => {
    const finish = (ok: boolean) => {
      if (!mountedRef.current) return;
      setCopyHint(ok ? '已复制' : '复制失败');
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopyHint(''), 1800);
    };
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = path;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      finish(ok);
    };
    if (navigator.clipboard) void navigator.clipboard.writeText(path).then(() => finish(true)).catch(fallback);
    else fallback();
  };

  const prompt = askDownload ? createPortal(
    <ConfirmDialog
      title="下载 Office 预览引擎？"
      body="预览 Word / Excel / PPT / PDF 需要腾讯文档本地引擎（约 230MB）。下载后会保存到 ~/.paw/office/，只有第一次需要。"
      confirmText="下载并预览"
      cancelText="暂不下载"
      onCancel={() => { setAskDownload(false); setError('已取消下载，文档暂不能预览。'); }}
      onConfirm={install}
    />,
    document.body,
  ) : null;

  let content: ReactNode;
  if (!path) {
    content = <div className="afp-office-missing">
      <div className="afp-office-missing-icon"><FileX size={26} strokeWidth={1.5} /></div>
      <div className="afp-office-missing-title">文件不存在或已被移动</div>
      <div className="afp-office-missing-desc">这个附件没有可预览的本地文件。</div>
    </div>;
  } else if (downloading) {
    const pct = progress?.total ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100)) : null;
    const downloadedDone = !!progress && !progress.downloading && progress.downloaded > 0;
    content = <div className="afp-office-fallback">
      <div className="afp-office-msg">
        {downloadedDone ? '引擎下载完成，正在启动预览…'
          : pct !== null ? `正在下载 Office 预览引擎 ${pct}%`
          : '正在下载 Office 预览引擎…'}
      </div>
      {pct !== null && <div className="afp-office-progress"><div className="afp-office-progress-fill" style={{ width: `${pct}%` }} /></div>}
      <div className="afp-office-path">
        {progress?.downloaded ? `${formatMb(progress.downloaded)}${progress.total ? ` / ${formatMb(progress.total)}` : ''}` : '准备中…'}
      </div>
    </div>;
  } else if (fileMissing) {
    content = <div className="afp-office-missing">
      <div className="afp-office-missing-icon"><FileX size={26} strokeWidth={1.5} /></div>
      <div className="afp-office-missing-title">文件不存在或已被移动</div>
      <div className="afp-office-missing-desc">找不到这个路径下的文件，可能已被删除、重命名或移到别处。</div>
      <div className="afp-office-missing-path" title={path}>{path}</div>
      <button className={'afp-office-copy' + (copyHint ? ' copied' : '')} onClick={copyPath}>
        {copyHint === '已复制' ? <Check size={12} /> : <Copy size={12} />} {copyHint || '复制路径'}
      </button>
    </div>;
  } else if (error) {
    content = <div className="afp-office-fallback">
      <div className="afp-office-msg">无法启动 Office 预览服务</div>
      <div className="afp-office-path">{error}</div>
      {showDownload && <button className="afp-office-open" onClick={() => setAskDownload(true)}><Download size={12} /> 下载引擎</button>}
      {canReveal() && <button className="afp-office-open" onClick={() => revealPath(path)}><ExternalLink size={12} /> {revealItemLabel()}</button>}
      <button className={'afp-office-copy' + (copyHint ? ' copied' : '')} onClick={copyPath}>
        {copyHint === '已复制' ? <Check size={12} /> : <Copy size={12} />} {copyHint || '复制路径'}
      </button>
      <div className="afp-office-path">{path}</div>
    </div>;
  } else if (loading || !url) {
    content = <div className="afp-office-fallback"><div className="afp-office-msg">正在加载 Office 预览…</div></div>;
  } else {
    content = <iframe className="afp-office-frame" src={url} title={file.name}
      allow="clipboard-read; clipboard-write; fullscreen"
      onError={() => setError('预览页面加载失败')} />;
  }
  return <>{prompt}{content}</>;
}

/** 文件夹预览：单层目录列表（复用 /api/fs/tree），点子文件/子文件夹在面板里继续打开 */
function FolderPreview({ file, onOpenPath }: { file: PreviewFile; onOpenPath: (p: string, dir?: boolean) => void }) {
  const path = file.path || '';
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [error, setError] = useState('');
  const [ctx, setCtx] = useState<{ x: number; y: number; path: string } | null>(null);

  // 与 FilePreview 同一套绝对路径拆法：父目录当 root、文件夹名当子路径，必在 root 内
  const isAbs = path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path);
  const lastSep = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const fsRoot = isAbs && lastSep >= 0 ? path.slice(0, lastSep || 1) : path;
  const fsSub = isAbs && lastSep >= 0 ? path.slice(lastSep + 1) || '.' : path;

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    setEntries(null); setError('');
    void getFsTree(fsRoot, fsSub).then((d) => {
      if (cancelled) return;
      if (d.error) setError(d.error);
      else setEntries(d.entries);
    });
    return () => { cancelled = true; };
  }, [path, fsRoot, fsSub]);

  if (!path) return <div className="afp-office-fallback"><div className="afp-office-msg">原始文件夹不存在或已被移动</div></div>;
  if (error) return <div className="afp-office-fallback">
    <div className="afp-office-msg">文件夹读取失败</div>
    <div className="afp-office-path">{error}</div>
    <div className="afp-office-path">{path}</div>
  </div>;
  if (!entries) return <div className="afp-office-fallback"><div className="afp-office-msg">正在读取目录…</div></div>;
  if (!entries.length) return <div className="afp-office-fallback"><div className="afp-office-msg">空文件夹</div></div>;
  const ctxItems: CtxItem[] = ctx ? [{
    label: revealItemLabel(),
    icon: <ExternalLink size={14} />,
    hint: ctx.path,
    onClick: () => revealPath(ctx.path),
  }] : [];
  return (
    <>
      <div className="afp-dir-list">
        {entries.map((e) => (
          <button key={e.path} className="afp-dir-row" onClick={() => onOpenPath(e.path, e.dir)}
            onContextMenu={(ev) => { ev.preventDefault(); setCtx({ x: ev.clientX, y: ev.clientY, path: e.path }); }}
            title={e.path}>
            {e.dir ? <Folder size={14} /> : <FileBadge name={e.name} size={13} />}
            <span className="name">{e.name}</span>
            <span className="kind">{e.dir ? '文件夹' : '文件'}</span>
            <ChevronRight size={12} className="arrow" />
          </button>
        ))}
      </div>
      {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={ctxItems} onClose={() => setCtx(null)} />}
    </>
  );
}

export default function AgentFilePanel({ files, root, editorTheme, onAddToChat, onAddRef, previewRequest, width, onClosePanel, onPreviewHtml }: {
  files: PreviewFile[];
  root: string;
  editorTheme: 'light' | 'dark';
  onAddToChat?: (name: string, start: number | null, end: number | null) => void;
  /** 右键「添加到 Paw 对话」：把本次会话文件作为引用加入输入框 */
  onAddRef?: (a: Attachment) => void;
  /** HTML 产物点「预览」时在内置浏览器打开 */
  onPreviewHtml?: (path: string) => void;
  /** 外部指定要预览的文件：附件卡片传 attachment，工具卡片的文件名传 path；id 变化触发打开 */
  previewRequest?: { id: number; attachment?: Attachment; path?: string } | null;
  /** 面板宽度（由 App 的可拖拽分隔线控制） */
  width?: number;
  /** 最后一个标签关闭时收起整个面板 */
  onClosePanel?: () => void;
}) {
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  /** 从文件夹预览里点开的子文件/子目录（不在消息列表 files 里，单独登记供 tab 与预览查找） */
  const [extraFiles, setExtraFiles] = useState<PreviewFile[]>([]);
  /** '__newtab__' = WorkBuddy 那种「新标签页」首页；其余是文件 key */
  const [activeKey, setActiveKey] = useState<string | null>('__newtab__');
  const [loadTick, setLoadTick] = useState(0);
  const [diskCache, setDiskCache] = useState<Record<string, FsFile>>({});
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; key: string } | null>(null);
  const [homeMenu, setHomeMenu] = useState<{ x: number; y: number; file: PreviewFile } | null>(null);
  // 点卡片指定的附件优先于同名工具文件：看的就是消息里挂的那一份
  const allFiles = useMemo<PreviewFile[]>(() => {
    const base = previewRequest?.attachment
      ? [{ key: previewRequest.attachment.name, name: previewRequest.attachment.name, inline: previewRequest.attachment, path: previewRequest.attachment.localPath, source: 'attachment' as const },
        ...files.filter((f) => f.key !== previewRequest.attachment!.name)]
      : files;
    if (!extraFiles.length) return base;
    const seen = new Set(base.map((f) => f.key));
    return [...base, ...extraFiles.filter((f) => !seen.has(f.key))];
  }, [files, previewRequest, extraFiles]);

  // 外部请求打开文件：附件卡片 → 加附件 tab；工具卡片文件名 → 激活同名工具文件 tab
  useEffect(() => {
    if (!previewRequest) return;
    let key: string;
    if (previewRequest.attachment) {
      const a = previewRequest.attachment;
      key = a.name;
      setOpenKeys((prev) => prev.includes(key) ? prev : [...prev, key]);
    } else if (previewRequest.path) {
      const p = previewRequest.path;
      const base = basenameOf(p);
      // 工具文件通常已在 files 里；若来自脚本产物或历史会话，补一条到 extraFiles 确保能立刻预览。
      // 严禁把带目录的 path（如 sub/README.md）按同名回退到另一个目录的 README.md。
      const existing = findExistingPreviewFile(allFiles, p, root);
      if (existing) {
        key = existing.key;
      } else {
        const entry: PreviewFile = { key: p, name: base, path: p, source: 'tool' };
        key = entry.key;
        setExtraFiles((prev) => prev.some((x) => x.key === entry.key) ? prev : [...prev, entry]);
      }
      setOpenKeys((prev) => prev.includes(key) ? prev : [...prev, key]);
    } else return;
    setActiveKey(key);
  }, [previewRequest?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const openFile = (f: PreviewFile) => {
    setOpenKeys((prev) => prev.includes(f.key) ? prev : [...prev, f.key]);
    setActiveKey(f.key);
  };
  /** 点文件夹预览里的子文件/子文件夹：以绝对路径为 key 登记并打开 tab */
  const openPath = (p: string, dir?: boolean) => {
    const existing = allFiles.find((f) => f.key === p || f.path === p);
    if (existing) { openFile(existing); return; }
    const entry: PreviewFile = {
      key: p, name: p.split(/[\\/]/).pop() || p, path: p, source: 'tool',
      ...(dir ? { isDir: true } : {}),
    };
    setExtraFiles((prev) => prev.some((f) => f.key === p) ? prev : [...prev, entry]);
    openFile(entry);
  };
  const closeTabs = (keys: string[]) => {
    const kill = new Set(keys);
    if (!kill.size) return;
    const next = openKeys.filter((k) => !kill.has(k));
    setOpenKeys(next);
    setExtraFiles((prev) => prev.filter((f) => !kill.has(f.key)));
    if (activeKey && kill.has(activeKey)) setActiveKey(next[next.length - 1] ?? '__newtab__');
    // 最后一个文件标签关掉后，整个预览面板就没内容了，交回宿主收起；再点预览回到文件列表
    if (!next.length) {
      setActiveKey('__newtab__');
      onClosePanel?.();
    }
  };
  const closeFile = (key: string) => closeTabs([key]);

  const addFileToChat = async (file: PreviewFile) => {
    if (!onAddRef) return;
    const { attachment, error } = await buildPreviewFileAttachment(file, root, { getFsFile, getFsTree });
    if (error || !attachment) {
      window.alert(`添加到对话失败：${error || '无法读取文件'}`);
      return;
    }
    onAddRef(attachment);
  };

  const tabMenuItems: CtxItem[] = tabMenu ? (() => {
    const idx = openKeys.indexOf(tabMenu.key);
    const target = allFiles.find((f) => f.key === tabMenu.key);
    const absPath = resolvePreviewAbsPath(target?.path, root);
    return [
      { label: '关闭', icon: <X size={14} />, onClick: () => closeTabs([tabMenu.key]) },
      { label: '关闭全部', icon: <X size={14} />, onClick: () => closeTabs([...openKeys]) },
      { label: '关闭右边', icon: <ChevronRight size={14} />,
        disabled: idx < 0 || idx === openKeys.length - 1,
        onClick: () => closeTabs(openKeys.slice(idx + 1)) },
      { separator: true, label: '', onClick: () => {} },
      { label: revealItemLabel(), icon: <ExternalLink size={14} />,
        disabled: !absPath, hint: absPath || '无本地路径',
        onClick: () => { if (absPath) revealPath(absPath); } },
    ];
  })() : [];

  const homeMenuItems: CtxItem[] = homeMenu ? (() => {
    const target = homeMenu.file;
    const absPath = resolvePreviewAbsPath(target.path, root);
    const base = basenameOf(target.name);
    return [
      {
        label: revealItemLabel(),
        icon: <ExternalLink size={14} />,
        disabled: !absPath,
        hint: absPath || '无本地路径',
        onClick: () => { if (absPath) revealPath(absPath); },
      },
      {
        label: '添加到 Paw 对话',
        icon: <Plus size={14} />,
        disabled: !onAddRef,
        hint: base,
        onClick: () => void addFileToChat(target),
      },
    ];
  })() : [];

  const active = allFiles.find((f) => f.key === activeKey) ?? null;

  return (
    <aside className="agent-file-panel" style={width ? { flexBasis: width, width } : undefined}>
      <div className="afp-tabs">
        {/* 新标签页（WorkBuddy 同款首页）：点 + 或这个 tab 都回到文件总览 */}
        <div className={'afp-tab afp-newtab-tab' + (activeKey === '__newtab__' ? ' active' : '')}
          onClick={() => setActiveKey('__newtab__')} title="新标签页">
          <FileText size={12} /> <span>新标签页</span>
        </div>
        {openKeys.map((k) => {
          const f = allFiles.find((x) => x.key === k);
          if (!f) return null;
          const base = f.name.split(/[\\/]/).pop() || f.name;
          const isDir = f.isDir || f.inline?.mime === 'inode/directory';
          return (
            <div key={k} className={'afp-tab' + (k === activeKey ? ' active' : '')} onClick={() => setActiveKey(k)}
              onContextMenu={(e) => {
                e.preventDefault();
                setActiveKey(k);
                setHomeMenu(null);
                setTabMenu({ x: e.clientX, y: e.clientY, key: k });
              }} title={f.path || f.name}>
              {isDir ? <Folder size={13} /> : <FileBadge name={f.name} />}
              <span className="afp-tab-name">{base}</span>
              <button className="afp-tab-close" onClick={(e) => { e.stopPropagation(); closeFile(k); }} title="关闭"><X size={12} /></button>
            </div>
          );
        })}
        <button className="afp-tab-add" onClick={() => setActiveKey('__newtab__')} title="新标签页">＋</button>
      </div>
      {activeKey === '__newtab__' || !active ? (
        <div className="afp-home">
          {allFiles.length === 0 ? (
            <div className="afp-home-empty">
              <div className="afp-home-empty-icon">📄</div>
              <div className="afp-home-empty-title">还没有文件</div>
              <div className="afp-home-empty-sub">让 Agent 读写文件，或在对话里挂上附件<br />就能在这里预览了</div>
            </div>
          ) : (
            <>
              <div className="afp-home-label">本次会话文件 <span className="afp-home-count">{allFiles.length}</span></div>
              {allFiles.map((f) => {
                const isDir = f.isDir || f.inline?.mime === 'inode/directory';
                return (
                <button key={f.key} className="afp-home-row" onClick={() => openFile(f)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabMenu(null);
                    setHomeMenu({ x: e.clientX, y: e.clientY, file: f });
                  }} title={f.path || f.name}>
                  {isDir ? <Folder size={13} /> : <FileBadge name={f.name} />}
                  <span className="afp-home-text">
                    <span className="afp-home-name">{f.name.split(/[\\/]/).pop() || f.name}</span>
                    {f.path && f.path !== f.name && <span className="afp-home-path">{f.path}</span>}
                  </span>
                  <span className={'afp-home-src ' + f.source}>{f.source === 'tool' ? 'Agent' : '附件'}</span>
                </button>
                );
              })}
            </>
          )}
        </div>
      ) : (
        <div className="afp-preview">
          <FilePreview file={active} root={root} editorTheme={editorTheme}
            cache={diskCache[active.key]} loadTick={loadTick}
            onReload={() => setLoadTick((v) => v + 1)}
            onCache={(d) => setDiskCache((prev) => ({ ...prev, [active.key]: d }))}
            onAddToChat={onAddToChat}
            onOpenPath={openPath}
            onPreviewHtml={onPreviewHtml} />
        </div>
      )}
      {tabMenu && <ContextMenu x={tabMenu.x} y={tabMenu.y} items={tabMenuItems} onClose={() => setTabMenu(null)} />}
      {homeMenu && <ContextMenu x={homeMenu.x} y={homeMenu.y} items={homeMenuItems} onClose={() => setHomeMenu(null)} />}
    </aside>
  );
}

/** 单个文件预览：工作区文件从磁盘读，内联附件直接用 content */
function FilePreview({ file, root, editorTheme, cache, loadTick, onReload, onCache, onAddToChat, onOpenPath, onPreviewHtml }: {
  file: PreviewFile;
  root: string;
  editorTheme: 'light' | 'dark';
  cache?: FsFile;
  loadTick: number;
  onReload: () => void;
  onCache: (d: FsFile) => void;
  onAddToChat?: (name: string, start: number | null, end: number | null) => void;
  onOpenPath: (p: string, dir?: boolean) => void;
  onPreviewHtml?: (path: string) => void;
}) {
  const ext = extOf(file.name);
  const raw = isRawPreviewable(ext);
  const isOffice = isOfficeExt(ext);
  // 文件夹附件（拖入整个文件夹）或目录预览点开的子目录：走目录浏览，不走文件读取
  const isFolder = !!file.isDir || file.inline?.mime === 'inode/directory';
  const [loading, setLoading] = useState(false);

  // 磁盘文件：root 用「文件所在目录」——工具能读绝对路径，但 fs 接口强制 root 隔离；
  // 会话工作区可能是别的项目（工具跨工作区改文件），直接用 active.workspace 会「路径越界」→ 空白。
  // 文件所在目录当 root + 文件名当 path，一定在根内，语义就是读这个绝对路径文件。
  const { fsRoot, fsPath } = file.path ? splitFsRootAndPath(file.path, root) : { fsRoot: root, fsPath: '' };

  // 工作区文件：从磁盘读全文（第一次 / 手动刷新）
  useEffect(() => {
    if (!file.path || raw || isOffice || isFolder) return;
    let cancelled = false;
    setLoading(true);
    void getFsFile(fsRoot, fsPath).then((d) => {
      if (!cancelled) onCache(d.error ? { path: fsPath, content: `（读取失败：${d.error}）`, lines: 0, truncated: false, size: 0 } : d);
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.key, fsRoot, fsPath, loadTick, raw, isOffice, isFolder]);

  const content = cache?.content ?? file.inline?.content ?? '';
  const isImage = file.inline?.kind === 'image' || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name);
  const isPdf = /\.pdf$/i.test(file.name);
  // 与 IdePanel 的 isMarkdown 保持一致：mdx 也走 MarkdownPreview，不落到 Monaco 纯源码
  const isMd = /^(md|markdown|mdx)$/i.test(ext);
  const isHtml = isHtmlPreviewable(ext) && !!file.path;

  const src = useMemo(() => {
    if (file.inline?.content && (isImage || isPdf)) {
      return inlineMediaSrc(file.inline.content, file.inline.mime || (isPdf ? 'application/pdf' : 'image/png'));
    }
    if (file.path && fsRoot) {
      return `/api/fs/raw?root=${encodeURIComponent(fsRoot)}&path=${encodeURIComponent(fsPath)}`;
    }
    return '';
  }, [file, fsRoot, fsPath, isImage, isPdf]);

  const toolbar = (
    <div className="afp-preview-bar">
      <span className="afp-preview-name" title={file.path || file.name}>{file.path || file.name}</span>
      {isHtml && onPreviewHtml && <button onClick={() => onPreviewHtml(file.path!)} title="在内置浏览器预览">
        <Eye size={12} /><span>预览</span>
      </button>}
      {isMd && <button onClick={() => void exportMarkdownPdf(file.name)} title="导出 PDF"><Download size={12} /><span>PDF</span></button>}
      {file.source === 'tool' && <button onClick={onReload} title="重新读取磁盘"><RefreshCw size={12} className={loading ? 'spin' : ''} /></button>}
    </div>
  );

  if (isImage) return <>{toolbar}<div className="afp-img-wrap"><img src={src} alt={file.name} className="afp-img" /></div></>;
  // 文件夹：目录浏览（子项点击在面板里继续打开）
  if (isFolder) return <>{toolbar}<FolderPreview file={file} onOpenPath={onOpenPath} /></>;
  // PDF 与其它 Office 文件统一走腾讯文档引擎；没有本机路径时明确提示不存在。
  if (isOffice) return <>{toolbar}<OfficePreview file={file} /></>;
  if (isMd) return <>{toolbar}<div className="afp-md"><MarkdownPreview content={content} root={root || fsRoot} filePath={file.path || file.name} defaultOutlineOpen={false} /></div></>;

  // 文本文件一律走 Monaco 只读预览：语法高亮 + 行号 + 选区，跟 VSCode 同款观感。
  // path 用文件名（内联附件没有真实路径），CodeEditor 的 readOnly 模式会加 preview: 前缀避免跟 IDE model 串。
  return <>
    {toolbar}
    <div className="afp-code">
      <CodeEditor root={root} path={file.path || file.name} ext={ext} content={content}
        language={MONACO_LANG[ext] || ext} theme={editorTheme} readOnly />
    </div>
  </>;
}

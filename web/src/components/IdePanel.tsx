import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, Code2, Columns2, Copy, ExternalLink, Eye, File, FileCode2, FileDiff, FilePlus2, FileText, Folder, FolderOpen, FolderPlus, GitBranch, MessageSquarePlus, Package, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Plus, RefreshCw, Search, Send, SquareTerminal, Trash2, X } from 'lucide-react';
import { createFsEntry, deleteFsFile, getFsFile, getFsTree, getGitOriginal, getGitStatus, pickWorkspaceFolder, renameFsEntry, searchWorkspaceFiles, setWorkspace, type FsEntry, type FsFile } from '../api/client';
import { revealItemLabel, revealPath } from '../lib/desktop';
import { buildEntryPathFormats } from '../lib/copy-paths';
import { buildGitMarks, EMPTY_GIT_MARKS, type GitMark, type GitMarks } from '../lib/git-marks';
import { displayReviewPath, extractCodeSnippet, formatLineRange, formatReviewFeedback, type DiffReviewComment } from '../lib/diff-review';
import { extOf, fileHue } from '../lib/highlight';
import { isHtmlPreviewable, isRawPreviewable, isVideoPreviewable, MONACO_LANG } from '../lib/file-preview';
import { useColumnResize, storedWidth } from '../hooks/useColumnResize';
import { DiffEditor, type DiffOnMount } from '@monaco-editor/react';
import './../monaco-setup'; // 本地 worker + loader（必须在 DiffEditor 前加载）
import MarkdownPreview from './MarkdownPreview';
import ContextMenu, { type CtxItem } from './ContextMenu';
import CodeEditor from './CodeEditor';
import TerminalPanel from './TerminalPanel';
import { isNewTerminalShortcut, nextTerminalCreateToken } from '../lib/terminal-shortcut';
import Tips from './Tips';

type EditorTheme = 'light' | 'dark';
const THEME_KEY = 'paw-editor-theme';
/** Markdown 视图模式：源码 / 预览 / 左右分栏（按文件记住） */
type MdView = 'code' | 'preview' | 'split';
const MD_VIEW_KEY = 'paw-md-view';
const TERM_H_KEY = 'paw-term-height';
const TERM_OPEN_KEY = 'paw-term-open';
const TERM_DEFAULT_H = 260;
const isMarkdown = (ext: string) => ext === 'md' || ext === 'markdown' || ext === 'mdx';
/** 图片/PDF 交给浏览器原生预览（跟后端 RAW_MIME 保持一致） */
const isRawPreview = isRawPreviewable;

/** 单个引用最多带这么多字符（和上传附件的 20 万上限保持一致） */
const REF_MAX_CHARS = 200_000;
/** 引用里的 mime：模型靠它判断语言，不认识的按纯文本 */
const REF_MIME: Record<string, string> = {
  ts: 'text/typescript', tsx: 'text/typescript', js: 'text/javascript', jsx: 'text/javascript',
  mjs: 'text/javascript', cjs: 'text/javascript', json: 'application/json',
  css: 'text/css', scss: 'text/css', less: 'text/css', html: 'text/html', vue: 'text/html',
  md: 'text/markdown', py: 'text/x-python', java: 'text/x-java', kt: 'text/x-kotlin',
  go: 'text/x-go', rs: 'text/x-rust', yml: 'text/yaml', yaml: 'text/yaml',
  sh: 'text/x-sh', sql: 'text/x-sql', xml: 'text/xml',
};

function applyEditorTheme(t: EditorTheme) {
  document.documentElement.setAttribute('data-editor-theme', t);
  localStorage.setItem(THEME_KEY, t);
}

interface SearchHit { file: string; line: number; text: string }

/** 文件树内联新建的目标：只有「文件」「文件夹」需要自定义名称才走这里，具体类型直接落地 */
interface PendingCreate { parent: string; dir: boolean }
type SearchMode = 'content' | 'files';
/** 右键/键盘打开菜单都需要的最小事件形状 */
type CtxTrigger = { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void };

/** 模块级自增 token：面板切换/重挂时也不会与 TerminalPanel 已处理的 token 撞车 */
let nextTermReqToken = 0;

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || p;
const isUnderDir = (p: string, dir: string) => p.startsWith(dir + '/') || p.startsWith(dir + '\\');

function copyText(text: string) {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    return;
  }
  fallbackCopy(text);
}
function fallbackCopy(text: string) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  } catch { /* 剪贴板不可用时静默忽略 */ }
}

/** Git 状态字母徽标（文件树和标签页共用）：M 修改 / A 新增 / U 未跟踪 / R 重命名 / ! 冲突 */
function GitLetter({ mark, className }: { mark: GitMark | undefined; className: string }) {
  if (!mark) return null;
  return <span className={`${className} ${mark.cls}`} title={`Git：${mark.title}`}>{mark.letter}</span>;
}

/** IDEA 风格目录标识：只在工作区内的 src 下给 main/test/resources/java 加小徽标 */
function javaKind(name: string, dirPath: string, root: string): { cls: string; label: string } | null {
  const n = name.toLowerCase();
  if (n === 'src') return { cls: 'src', label: 'SRC' };
  const rel = (isUnderDir(dirPath, root) ? dirPath.slice(root.length + 1) : dirPath).replace(/\\/g, '/');
  const inSrc = /(^|\/)src\//.test(rel);
  if (!inSrc) return null;
  if (n === 'main') return { cls: 'main', label: 'MAIN' };
  if (n === 'test') return { cls: 'test', label: 'TEST' };
  if (n === 'resources' || n === 'resource') return { cls: 'resources', label: 'RES' };
  if (n === 'java') return { cls: 'java', label: 'JAVA' };
  return null;
}

/** 文件树内联输入：新建 / 重命名共用一个最小实现，回车提交、Esc 取消 */
function EntryInput({ initial = '', placeholder, onCommit, onCancel }: {
  initial?: string; placeholder: string;
  onCommit: (value: string) => Promise<boolean> | boolean | void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);
  const finish = async (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const trimmed = value.trim();
    if (commit && trimmed) {
      const ok = await onCommit(trimmed);
      if (ok === false) {
        done.current = false;
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    } else {
      onCancel();
    }
  };
  return (
    <input
      ref={inputRef}
      className="tree-name-input"
      value={value}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); void finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); void finish(false); }
      }}
      onBlur={() => void finish(false)}
    />
  );
}

interface TreeNodeProps {
  entry: FsEntry;
  root: string;
  depth: number;
  activePath: string | null;
  changedPaths: Set<string>;
  /** 文件树整体刷新计数：变化时已展开目录重新拉一次，清掉外部命令行改动造成的旧缓存 */
  reloadTick: number;
  onOpen: (path: string) => void;
  /** 右键：把条目抛给面板统一弹菜单（文件/文件夹都能引用到对话） */
  onContext: (e: CtxTrigger, entry: FsEntry) => void;
  pending?: PendingCreate | null;
  renaming?: string | null;
  /** Git 状态标注：文件按路径取字母徽标，目录取内部改动数 */
  gitMarks?: GitMarks;
  onCommitCreate?: (parent: string, name: string, dir: boolean) => Promise<boolean>;
  onCancelCreate?: () => void;
  onCommitRename?: (from: string, name: string) => Promise<boolean>;
  onCancelRename?: () => void;
}

/**
 * 文件树节点：目录懒加载单层，文件点击开标签。
 * memo 很关键：终端每帧输出、拖分割线、滚动都会让 IdePanel 重渲染，
 * 不 memo 的话几百个树节点跟着全部重建（含 icon 组件），点文件时明显卡顿。
 */
const TreeNode = memo(function TreeNode({ entry, root, depth, activePath, changedPaths, reloadTick, onOpen, onContext, pending, renaming, gitMarks, onCommitCreate, onCancelCreate, onCommitRename, onCancelRename }: TreeNodeProps) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<FsEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [total, setTotal] = useState(0);
  const [displayPrefix, setDisplayPrefix] = useState('');
  const [listedRoot, setListedRoot] = useState(entry.path);
  const lastReload = useRef(reloadTick);
  // 大目录搜索：6300+ 子目录的扁平模块目录按字母截断后，后面的永远点不到
  const [query, setQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);

  const load = useCallback(async (q?: string) => {
    setLoading(true);
    const r = await getFsTree(root, entry.path, q);
    setChildren(r.entries || []);
    setTruncated(!!r.truncated);
    setTotal(r.total ?? (r.entries?.length || 0));
    setDisplayPrefix(r.prefix || '');
    setListedRoot(r.listedRoot || entry.path);
    setLoading(false);
  }, [root, entry.path]);

  // 输入防抖：避免每敲一个字母就打一次接口
  useEffect(() => {
    if (!showSearch) return;
    const t = setTimeout(() => void load(query), 220);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, showSearch]);

  // 刷新按钮 / 删除文件后：已展开目录重新读盘；收起的目录清掉缓存与折叠态，下次展开再拉。
  useEffect(() => {
    if (lastReload.current === reloadTick) return;
    lastReload.current = reloadTick;
    if (!entry.dir) return;
    if (open) void load(query);
    else { setChildren(null); setDisplayPrefix(''); setListedRoot(entry.path); }
  }, [reloadTick, open, entry.dir, entry.path, load, query]);

  // 目录一律不自动展开：打开工作区就把几千个目录全铺开，既慢又没有意义。
  // 用户点哪个展哪个，状态与内容永远一致（不要只改 open 不拉 children）。
  // 唯独右键「新建文件/文件夹」目标落在本目录时自动展开，让内联输入框立即可见。
  const wantsCreateHere = entry.dir && !!pending && (pending.parent === listedRoot || pending.parent === entry.path);
  useEffect(() => {
    if (!wantsCreateHere) return;
    if (!open) setOpen(true);
    if (children === null && !loading) void load();
  }, [wantsCreateHere, open, children, loading, load]);

  const toggle = async () => {
    if (!entry.dir) { onOpen(entry.path); return; }
    const next = !open;
    setOpen(next);
    if (next && children === null && !loading) await load();
  };

  const ext = extOf(entry.name);
  const nodeName = displayPrefix || entry.name;
  const folded = !!displayPrefix;
  const changed = changedPaths.has(entry.path)
    || (folded && [...changedPaths].some((p) => isUnderDir(p, listedRoot)));
  const kind = entry.dir
    ? javaKind(entry.name, entry.path, root)
    : /^(pom\.xml|build\.gradle(\.kts)?)$/i.test(entry.name) ? { cls: 'maven', label: 'MVN' } : null;
  // Git 标注：文件显示 M/A/U/R 等字母；目录显示内部改动数（折叠的包用真实最深目录去查）
  const gitMark = entry.dir ? undefined : gitMarks?.marks.get(entry.path);
  const gitCount = entry.dir ? gitMarks?.dirCounts.get(folded ? listedRoot : entry.path) ?? 0 : 0;
  const gitCls = gitMark ? ` git-${gitMark.cls}` : gitCount ? ' git-dir-dirty' : '';
  const gitBadge = gitMark
    ? <GitLetter mark={gitMark} className="tree-git-badge" />
    : gitCount
      ? <span className="tree-git-badge count" title={`此文件夹内有 ${gitCount} 个 Git 改动`}>{gitCount}</span>
      : null;
  const contextEntry = folded ? { ...entry, name: nodeName, path: listedRoot } : entry;
  const renameTarget = contextEntry.path;
  const renameInitial = folded ? baseName(listedRoot) : entry.name;
  const isRenaming = renaming === renameTarget;
  const rowCls = 'tree-row' + (activePath === entry.path ? ' active' : '') + (changed ? ' changed' : '')
    + (folded ? ' tree-package-folded' : '') + (kind ? ` tree-kind-${kind.cls}` : '') + gitCls;
  const rowIcons = (
    <>
      {entry.dir ? (
        <>
          {open ? <ChevronDown size={12} className="tree-arrow" /> : <ChevronRight size={12} className="tree-arrow" />}
          {folded
            ? <Package size={13} className="tree-package-icon" />
            : open ? <FolderOpen size={13} className="tree-folder" /> : <Folder size={13} className="tree-folder" />}
        </>
      ) : (
        <>
          <span className="tree-arrow-spacer" />
          <FileCode2 size={13} style={{ color: fileHue(ext) }} />
        </>
      )}
      {kind && <span className={`tree-kind-badge ${kind.cls}`}>{kind.label}</span>}
    </>
  );
  return (
    <div className="tree-node">
      {isRenaming ? (
        <div className={rowCls} style={{ paddingLeft: 8 + depth * 14 }}>
          {rowIcons}
          <EntryInput initial={renameInitial} placeholder="新名称"
            onCommit={(name) => onCommitRename?.(renameTarget, name)} onCancel={() => onCancelRename?.()} />
        </div>
      ) : (
        <button
          className={rowCls}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => void toggle()}
          onContextMenu={(e) => onContext(e, contextEntry)}
          onKeyDown={(e) => {
            if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            onContext({ clientX: r.right - 8, clientY: r.bottom,
              preventDefault() {}, stopPropagation() {} }, contextEntry);
          }}
          title={folded ? listedRoot : entry.path}
        >
          {rowIcons}
          <span className="tree-name">{nodeName}</span>
          {gitBadge}
          {changed && <span className="tree-changed-dot" title="Agent 本轮修改过" />}
        </button>
      )}
      {entry.dir && open && (
        <div className="tree-children">
          {/* 项数过多时给搜索入口：不搜索就只能看到字母序前 400 项 */}
          {(truncated || showSearch) && (
            <div className="tree-filter" style={{ paddingLeft: 20 + depth * 14 }}>
              <Search size={11} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`在 ${total} 项中筛选…`}
                aria-label={`在 ${entry.name} 中筛选`}
              />
              {query && <button className="tree-filter-clear" aria-label="清空筛选" onClick={() => setQuery('')}><X size={10} /></button>}
            </div>
          )}
          {loading && <div className="tree-loading" style={{ paddingLeft: 22 + depth * 14 }}>加载中…</div>}
          {wantsCreateHere && !loading && (
            <div className="tree-new-row" style={{ paddingLeft: 34 + depth * 14 }}>
              <EntryInput placeholder={pending.dir ? '文件夹名称' : '文件名称'}
                onCommit={(name) => onCommitCreate?.(listedRoot, name, pending.dir)} onCancel={() => onCancelCreate?.()} />
            </div>
          )}
          {children?.map((c) => (
            <TreeNode key={c.path} entry={c} root={root} depth={depth + 1}
              activePath={activePath} changedPaths={changedPaths} reloadTick={reloadTick}
              onOpen={onOpen} onContext={onContext}
              pending={pending} renaming={renaming} gitMarks={gitMarks}
              onCommitCreate={onCommitCreate} onCancelCreate={onCancelCreate}
              onCommitRename={onCommitRename} onCancelRename={onCancelRename} />
          ))}
          {children && children.length === 0 && !loading && (
            <div className="tree-loading" style={{ paddingLeft: 22 + depth * 14 }}>{query ? '无匹配' : '（空）'}</div>
          )}
          {truncated && (
            <div className="tree-loading" style={{ paddingLeft: 22 + depth * 14 }}>
              共 {total} 项，仅显示前 {children?.length} 项
              {!showSearch && <button className="tree-filter-more" onClick={() => setShowSearch(true)}>筛选</button>}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export interface IdeTab { path: string; name: string }

const TREE_DEFAULT = 260;
const TREE_MIN = 180;
const TREE_MAX = 520;
/** 代码区保底宽度：文件树再宽也不能把代码挤没了 */
const CODE_MIN = 340;

/**
 * IDE 面板：左文件树 + 右代码查看器（标签页/行号/语法着色）。
 * Agent 改过的文件打变更点；正在看的文件被改时自动重载。
 */
export default function IdePanel({ root, changedPaths, reloadTick, chatHidden, onToggleChat, onAddRef, onPreviewHtml, onSendReview, openDiffTarget }: {
  root: string;
  changedPaths: Set<string>;   // 本会话 Agent 写/改/删过的文件绝对路径
  reloadTick: number;          // 每次工具写文件后 +1，触发当前标签重载
  chatHidden: boolean;         // 右侧对话区是否收起（代码区铺满）
  onToggleChat: () => void;
  /** 把文件 / 文件夹 / 代码片段作为引用塞进对话框（右键菜单用） */
  onAddRef: (a: import('@paw/shared').Attachment) => void;
  /** 打开 .html 时自动在内置浏览器预览（走本地 HTTP，相对资源才解析得了） */
  onPreviewHtml?: (path: string, forceReload?: boolean) => void;
  /** Diff 审查回注：把整理好的逐行审查评论直接发回当前会话 */
  onSendReview?: (feedback: string) => void;
  /** 外部请求直接打开指定文件的 Diff 视图（如合并预检弹窗点击变更文件） */
  openDiffTarget?: { path: string; seq: number } | null;
}) {
  const [tree, setTree] = useState<FsEntry[]>([]);
  const [treeErr, setTreeErr] = useState('');
  const [workspaceMissing, setWorkspaceMissing] = useState(false);
  /** 递增触发所有已展开目录重新读盘（刷新按钮 / 删除文件后） */
  const [treeReloadTick, setTreeReloadTick] = useState(0);
  const [tabs, setTabs] = useState<IdeTab[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [file, setFile] = useState<FsFile | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  /** 本地编辑未保存的文件集合（跟 Agent 改动的 changedPaths 区分开） */
  const [dirtyPaths, setDirtyPaths] = useState<Set<string>>(new Set());
  const [treeWidth, setTreeWidth] = useState(() => storedWidth('paw-ide-tree', TREE_DEFAULT, TREE_MIN, TREE_MAX));
  const [treeHidden, setTreeHidden] = useState(false);
  const [editorTheme, setEditorTheme] = useState<EditorTheme>(() =>
    (localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'));
  useEffect(() => { applyEditorTheme(editorTheme); }, [editorTheme]);
  // Markdown：默认预览（打开 .md 就是想读它），可切源码 / 分栏
  const [mdView, setMdView] = useState<MdView>(() => {
    const v = localStorage.getItem(MD_VIEW_KEY);
    return v === 'code' || v === 'split' ? v : 'preview';
  });
  const changeMdView = (v: MdView) => { setMdView(v); localStorage.setItem(MD_VIEW_KEY, v); };
  // Diff 视图：当前标签与 git HEAD 的整个文件对比。对话里的变更卡片只有单次编辑的片段，
  // 多轮改同一文件拼不出全貌——入口放在编辑器标签栏（仅 git 仓库内显示）
  const [diffPath, setDiffPath] = useState<string | null>(null);
  const [diffOriginal, setDiffOriginal] = useState<{ path: string; content: string } | null>(null);
  const diffSeqRef = useRef(0);
  // Diff 审查回注：支持跨多个文件累积逐行评论，一键发回当前会话让 Agent 精准修复
  const [reviewComments, setReviewComments] = useState<DiffReviewComment[]>([]);
  const [reviewDraft, setReviewDraft] = useState<{
    filePath: string;
    startLine: number;
    endLine: number;
    side: 'modified' | 'original';
    snippet: string;
    text: string;
  } | null>(null);
  const [reviewListOpen, setReviewListOpen] = useState(false);
  const [reviewSentHint, setReviewSentHint] = useState(false);
  const reviewInputRef = useRef<HTMLTextAreaElement>(null);
  const diffEditorRef = useRef<Parameters<DiffOnMount>[0] | null>(null);
  const diffDisposablesRef = useRef<Array<{ dispose: () => void }>>([]);
  const diffDecoRef = useRef<{ mod: string[]; orig: string[] }>({ mod: [], orig: [] });
  const diffContextRef = useRef<{ path: string | null; modified: string; original: string }>({
    path: null,
    modified: '',
    original: '',
  });
  diffContextRef.current = {
    path: activePath,
    modified: file?.content ?? '',
    original: diffOriginal?.path === activePath ? diffOriginal.content : '',
  };
  useEffect(() => {
    setReviewComments([]);
    setReviewDraft(null);
    setReviewListOpen(false);
  }, [root]);
  useEffect(() => {
    if (reviewDraft) requestAnimationFrame(() => reviewInputRef.current?.focus());
  }, [reviewDraft?.filePath, reviewDraft?.startLine, reviewDraft?.endLine, reviewDraft?.side]);
  const openReviewDraft = useCallback((side: 'modified' | 'original', startLine: number, endLine: number) => {
    const ctxNow = diffContextRef.current;
    if (!ctxNow.path) return;
    const source = side === 'original' ? ctxNow.original : ctxNow.modified;
    const snippet = extractCodeSnippet(source, startLine, endLine);
    setReviewDraft({
      filePath: ctxNow.path,
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
      side,
      snippet,
      text: '',
    });
  }, []);
  const submitReviewDraft = () => {
    if (!reviewDraft) return;
    const comment = reviewDraft.text.trim();
    if (!comment) return;
    setReviewComments((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        filePath: reviewDraft.filePath,
        startLine: reviewDraft.startLine,
        endLine: reviewDraft.endLine,
        side: reviewDraft.side,
        snippet: reviewDraft.snippet,
        comment,
        createdAt: Date.now(),
      },
    ]);
    setReviewDraft(null);
  };
  const sendReviewToChat = () => {
    if (!onSendReview || reviewComments.length === 0) return;
    const msg = formatReviewFeedback(reviewComments, root);
    if (!msg) return;
    onSendReview(msg);
    setReviewComments([]);
    setReviewDraft(null);
    setReviewListOpen(false);
    setReviewSentHint(true);
    setTimeout(() => setReviewSentHint(false), 2000);
  };
  const onDiffMount: DiffOnMount = useCallback((editor, monaco) => {
    diffEditorRef.current = editor;
    diffDisposablesRef.current.forEach((d) => d.dispose());
    diffDisposablesRef.current = [];
    const bindPane = (
      pane: ReturnType<Parameters<DiffOnMount>[0]['getModifiedEditor']>,
      side: 'modified' | 'original',
    ) => {
      diffDisposablesRef.current.push(
        pane.addAction({
          id: `paw.diffReview.${side}`,
          label: '添加审查评论',
          contextMenuGroupId: 'navigation',
          contextMenuOrder: 0.4,
          run: (ed) => {
            const sel = ed.getSelection();
            const pos = ed.getPosition();
            const start = sel && !sel.isEmpty() ? sel.startLineNumber : (pos?.lineNumber ?? 1);
            const end = sel && !sel.isEmpty() ? sel.endLineNumber : start;
            openReviewDraft(side, start, end);
          },
        }),
        pane.onMouseDown((e) => {
          const t = e.target.type;
          const line = e.target.position?.lineNumber;
          if (!line) return;
          if (
            t === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS
            || t === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN
          ) {
            openReviewDraft(side, line, line);
          }
        }),
      );
    };
    bindPane(editor.getModifiedEditor(), 'modified');
    bindPane(editor.getOriginalEditor(), 'original');
  }, [openReviewDraft]);
  useEffect(() => () => {
    diffDisposablesRef.current.forEach((d) => d.dispose());
    diffDisposablesRef.current = [];
  }, []);
  const toggleDiff = async () => {
    if (!activePath || !file || file.error) return;
    if (diffPath === activePath) { setDiffPath(null); setDiffOriginal(null); return; }
    const seq = ++diffSeqRef.current;
    const p = activePath;
    const r = await getGitOriginal(root, p);
    // 序号守卫：等待期间切了文件/又点了一次，旧响应作废
    if (seq !== diffSeqRef.current || 'error' in r) return;
    setDiffOriginal({ path: p, content: r.content });
    setDiffPath(p);
  };
  // 内置终端：开关 + 高度都持久化；收起只隐藏视图，shell 会话保留
  const [termOpen, setTermOpen] = useState(() => localStorage.getItem(TERM_OPEN_KEY) === '1');
  const [termHeight, setTermHeight] = useState(() => storedWidth(TERM_H_KEY, TERM_DEFAULT_H, 140, 1200));
  const toggleTerm = () => setTermOpen((v) => { localStorage.setItem(TERM_OPEN_KEY, v ? '0' : '1'); return !v; });
  const panelRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  // 右键菜单（文件树条目 / 代码选区）
  const [ctx, setCtx] = useState<{ x: number; y: number; items: CtxItem[] } | null>(null);
  // 文件树内联新建 / 重命名
  const [pending, setPending] = useState<PendingCreate | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  // Git 标注：文件树 / 标签页的 M、U、A 徽标，以及状态栏的分支信息
  const [gitMarks, setGitMarks] = useState<GitMarks>(EMPTY_GIT_MARKS);
  const [gitBranch, setGitBranch] = useState<{ name: string; ahead: number; behind: number } | null>(null);
  // 全局搜索：内容（search_content）/ 文件名（search_file）分开两个 tab
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMode, setSearchMode] = useState<SearchMode>('content');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchFiles, setSearchFiles] = useState<string[]>([]);
  const [searchNote, setSearchNote] = useState('');
  const [searching, setSearching] = useState(false);
  // 搜索结果跳行：附带目标 path，防止切到其他文件时误跳旧行号；tick 递增保证同一行可重复定位
  const [reveal, setReveal] = useState<{ path: string; line: number; tick: number } | null>(null);
  // 终端：当前新建会话的工作目录 + 新开会话触发计数
  const [termCwd, setTermCwd] = useState(root);
  const [termCreateToken, setTermCreateToken] = useState(0);
  const openFileSeqRef = useRef(0);
  const treeLoadSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const activeStateRef = useRef({ activePath, file, fileLoading });
  activeStateRef.current = { activePath, file, fileLoading };
  // 代码区保底 340px：面板变窄时文件树自动让位（而不是把代码压成一条缝）
  const treeResize = useColumnResize(treeWidth, setTreeWidth, {
    min: TREE_MIN,
    startWidth: () => treeRef.current?.offsetWidth ?? treeWidth,
    max: () => Math.max(TREE_MIN, Math.min(TREE_MAX, (panelRef.current?.clientWidth ?? 0) - CODE_MIN - 9)),
    storeKey: 'paw-ide-tree', defaultWidth: TREE_DEFAULT,
  });

  const gitStatusSeqRef = useRef(0);
  /** 只读拉一次 git status；不是仓库 / 超时都清空标注，不弹错。序号守卫防止旧响应盖掉新的 */
  const loadGitStatus = useCallback(async () => {
    const seq = ++gitStatusSeqRef.current;
    const s = await getGitStatus(root);
    if (seq !== gitStatusSeqRef.current) return;
    setGitMarks(s.repo ? buildGitMarks(s.files, root) : EMPTY_GIT_MARKS);
    setGitBranch(s.repo && s.branch ? { name: s.branch, ahead: s.ahead, behind: s.behind } : null);
  }, [root]);

  const loadTree = useCallback(async () => {
    void loadGitStatus();
    const seq = ++treeLoadSeqRef.current;
    const r = await getFsTree(root, '.');
    if (seq !== treeLoadSeqRef.current) return;
    const missing = !!r.error && /ENOENT|no such file/i.test(r.error);
    setWorkspaceMissing(missing);
    if (r.error && !missing) { setTreeErr(r.error); setTree([]); }
    else if (missing) { setTreeErr(''); setTree([]); }
    else { setTreeErr(''); setTree(r.entries || []); }
    setTreeReloadTick((v) => v + 1);
  }, [root, loadGitStatus]);

  useEffect(() => {
    void loadTree();
    setTabs([]);
    setActivePath(null);
    setFile(null);
    setDirtyPaths(new Set());
    setPending(null);
    setRenaming(null);
    setReveal(null);
    setSearchHits([]);
    setSearchFiles([]);
    setSearchNote('');
    setSearching(false);
    setDiffPath(null);
    setDiffOriginal(null);
  }, [loadTree]);

  // Agent 写/改/删文件后 App 会递增 reloadTick：重读根目录并让已展开目录跟着刷新，
  // 否则文件被删了树里还留着，点“添加到对话”只会报文件不存在。
  const lastAgentReloadRef = useRef(reloadTick);
  useEffect(() => {
    if (lastAgentReloadRef.current === reloadTick) return;
    lastAgentReloadRef.current = reloadTick;
    void loadTree();
  }, [reloadTick, loadTree]);
  useEffect(() => { setTermCwd(root); }, [root]);
  // 终端里 commit / checkout / 切分支之后回到窗口：文件树标注要跟上，不必手动点刷新
  useEffect(() => {
    const onFocus = () => { void loadGitStatus(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadGitStatus]);
  useEffect(() => () => { searchAbortRef.current?.abort(); }, []);

  const chooseWorkspace = useCallback(async () => {
    try {
      const desktop = (window as unknown as { pawDesktop?: { pickFolder: () => Promise<string | null> } }).pawDesktop;
      const picked = desktop ? await desktop.pickFolder() : await pickWorkspaceFolder();
      if (picked) await setWorkspace(picked);
    } catch { /* 用户取消选择：保持当前空态 */ }
  }, []);

  const openFile = useCallback(async (path: string, line?: number) => {
    const name = baseName(path);
    setTabs((prev) => prev.some((t) => t.path === path) ? prev : [...prev, { path, name }]);
    if (line && line > 0) setReveal((prev) => ({ path, line, tick: (prev?.tick || 0) + 1 }));
    else setReveal(null);
    const cur = activeStateRef.current;
    if (path === cur.activePath && cur.file && !cur.file.error && !cur.fileLoading) return;
    setActivePath(path);
    const seq = ++openFileSeqRef.current;
    setFileLoading(true);
    const f = await getFsFile(root, path);
    if (seq !== openFileSeqRef.current) return;
    setFile(f);
    setFileLoading(false);
  }, [root]);

  // 外部直达某文件的 Diff 视图（如合并预检弹窗点击变更文件）
  useEffect(() => {
    if (!openDiffTarget?.path) return;
    const targetPath = openDiffTarget.path;
    const seq = ++diffSeqRef.current;
    void openFile(targetPath);
    void getGitOriginal(root, targetPath).then((r) => {
      if (seq !== diffSeqRef.current || 'error' in r) return;
      setDiffOriginal({ path: targetPath, content: r.content });
      setDiffPath(targetPath);
    });
  }, [openDiffTarget?.path, openDiffTarget?.seq, root, openFile]);

  /** 引用用的相对路径 */
  const relOf = useCallback((abs: string) =>
    isUnderDir(abs, root) ? abs.slice(root.length + 1) : abs, [root]);

  /** 文件 / 文件夹 → 对话引用（内容用后端已有的 <file> 注入通道） */
  const addEntryRef = useCallback(async (entry: FsEntry) => {
    if (entry.dir) {
      const r = await getFsTree(root, entry.path);
      if (r.error) { window.alert(`添加到对话失败：${r.error}`); return; }
      const list = (r.entries || []).map((e) => (e.dir ? `${e.name}/` : e.name)).join('\n');
      const total = r.total ?? r.entries.length;
      const tail = r.truncated ? `\n…（共 ${total} 项，仅列出前 ${r.entries.length} 项）` : '';
      onAddRef({
        name: `${relOf(entry.path)}/`,
        content: `（文件夹，共 ${total} 项）\n${list}${tail}`,
        size: list.length,
        mime: 'text/plain',
        kind: 'file',
      });
      return;
    }
    const f = await getFsFile(root, entry.path);
    if (f.error) { window.alert(`添加到对话失败：${f.error}`); return; }
    onAddRef({
      name: relOf(entry.path),
      content: f.content.slice(0, REF_MAX_CHARS),
      size: f.size,
      mime: REF_MIME[extOf(entry.path)] || 'text/plain',
      kind: 'file',
      // 二进制（docx/xlsx/zip…）读出的 content 只是「（二进制文件…）」提示文案，不是正文：
      // 必须把真实绝对路径交给后端，否则落盘会把提示文案写成假文件，模型 document_outline 直接失败。
      ...(f.binary ? { localPath: entry.path } : {}),
    });
  }, [root, relOf, onAddRef]);

  /** 选中行 → 对话引用，名字带行号范围（`App.tsx:36-42`） */
  const addCodeRef = useCallback((start: number, end: number) => {
    if (!activePath) return;
    if (!file || file.error) { window.alert(`添加到对话失败：${file?.error || '文件未加载'}`); return; }
    const text = file.content.split('\n').slice(start - 1, end).join('\n');
    onAddRef({
      name: `${relOf(activePath)}:${start}-${end}`,
      content: text,
      size: text.length,
      mime: REF_MIME[extOf(activePath)] || 'text/plain',
      kind: 'file',
    });
  }, [file, activePath, relOf, onAddRef]);

  /** Monaco 右键「添加到 Paw 对话」：有选中行就带片段，没有就整个文件 */
  const addEditorToChat = useCallback((start: number | null, end: number | null) => {
    if (!activePath || !file) return;
    if (start !== null && end !== null) { addCodeRef(start, end); return; }
    void addEntryRef({ name: activePath.split(/[\\/]/).pop() || activePath, path: activePath, dir: false });
  }, [activePath, file, addCodeRef, addEntryRef]);

  /** 右键删除文件/文件夹：走服务端废纸篓，删完刷新树并关掉受影响的 tab */
  const deleteEntry = useCallback(async (entry: FsEntry) => {
    const affected = (p: string) => p === entry.path || (entry.dir && isUnderDir(p, entry.path));
    const what = entry.dir ? '文件夹及其内容' : '文件';
    if (!window.confirm(`删除 ${entry.name}？${what}会移入废纸篓，可恢复。`)) return;
    const r = await deleteFsFile(root, entry.path, entry.dir);
    if ('error' in r) { window.alert(`删除失败：${r.error}`); return; }
    const remaining = tabs.filter((t) => !affected(t.path));
    setTabs(remaining);
    setDirtyPaths((prev) => new Set([...prev].filter((p) => !affected(p))));
    if (activePath && affected(activePath)) {
      const fallback = remaining[remaining.length - 1]?.path ?? null;
      setActivePath(fallback);
      if (fallback) {
        // 与 openFile / renameEntry 一样用序号守卫，避免旧响应覆盖后来打开的文件
        const seq = ++openFileSeqRef.current;
        void getFsFile(root, fallback).then((f) => { if (seq === openFileSeqRef.current) setFile(f); });
      } else setFile(null);
    }
    await loadTree();
  }, [root, tabs, activePath, loadTree]);

  const cancelCreate = useCallback(() => setPending(null), []);
  const cancelRename = useCallback(() => setRenaming(null), []);

  const createEntry = useCallback(async (parent: string, name: string, dir: boolean): Promise<boolean> => {
    const r = await createFsEntry(root, parent, name, dir);
    if ('error' in r) { window.alert(`新建失败：${r.error}`); return false; }
    setPending(null);
    await loadTree();
    if (!dir) await openFile(r.path);
    return true;
  }, [root, loadTree, openFile]);

  const renameEntry = useCallback(async (from: string, name: string): Promise<boolean> => {
    const r = await renameFsEntry(root, from, name);
    if ('error' in r) { window.alert(`重命名失败：${r.error}`); return false; }
    setRenaming(null);
    const to = r.path;
    if (to === from) return true;
    const move = (p: string) => p === from ? to : isUnderDir(p, from) ? to + p.slice(from.length) : p;
    setTabs((prev) => prev.map((t) => ({ ...t, path: move(t.path), name: t.path === from ? baseName(to) : t.name })));
    setDirtyPaths((prev) => new Set([...prev].map(move)));
    const curActive = activeStateRef.current.activePath;
    setActivePath((prev) => prev ? move(prev) : prev);
    if (curActive && move(curActive) !== curActive) {
      const nextActive = move(curActive);
      const seq = ++openFileSeqRef.current;
      void getFsFile(root, nextActive).then((f) => {
        if (seq === openFileSeqRef.current) setFile(f);
      });
    }
    await loadTree();
    return true;
  }, [root, loadTree]);

  const runSearch = useCallback(async (q: string, mode: SearchMode) => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    setSearchHits([]);
    setSearchFiles([]);
    if (q.trim().length < 2) { setSearching(false); setSearchNote(''); return; }
    const ac = new AbortController();
    searchAbortRef.current = ac;
    setSearching(true);
    const r = await searchWorkspaceFiles(root, q, undefined, ac.signal, mode);
    if (ac.signal.aborted || r.aborted) return;
    setSearching(false);
    if (r.error) { setSearchNote(r.error); return; }
    const hits: SearchHit[] = [];
    const files: string[] = [];
    const notes: string[] = [];
    for (const line of (r.output || '').split('\n')) {
      if (mode === 'files') {
        if (/^(?:\/|[a-zA-Z]:\\)/.test(line)) files.push(line);
        else if (line.startsWith('…') || line.startsWith('没有匹配的文件')) notes.push(line);
      } else {
        const m = /^(.+?):(\d+): (.*)$/.exec(line);
        if (m && Number(m[2]) > 0) hits.push({ file: m[1], line: Number(m[2]), text: m[3] });
        else if (line.startsWith('…') || line.startsWith('没有命中') || line.startsWith('正则无效') || line.startsWith('路径不存在')) notes.push(line);
      }
    }
    setSearchHits(hits);
    setSearchFiles(files);
    const count = `${(mode === 'files' ? files : hits).length} 条结果`;
    setSearchNote(notes.length ? `${notes.join(' ')} · ${count}` : count);
  }, [root]);

  useEffect(() => {
    if (!searchOpen) {
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      setSearching(false);
      return;
    }
    const t = setTimeout(() => void runSearch(searchQuery, searchMode), 250);
    return () => clearTimeout(t);
  }, [searchOpen, searchQuery, searchMode, runSearch]);

  const dirOf = useCallback((p: string) => {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return i > 0 ? p.slice(0, i) : root;
  }, [root]);

  /**
   * IDEA 式「新建」二级菜单。具体类型（README / Java 类 / …）点了直接用默认名落地，不再弹输入框；
   * 只有「文件」「文件夹」需要自定义名称，才走内联输入。模板内容由服务端 templateForFile 按扩展名生成。
   */
  const buildNewItems = useCallback((parent: string, hint?: string): CtxItem[] => {
    const direct = (name: string): CtxItem['onClick'] => () => { void createEntry(parent, name, false); };
    return [{
      label: '新建', icon: <Plus size={13} />, hint,
      children: [
        { label: '文件', icon: <FilePlus2 size={13} />, hint: '自定义名称', onClick: () => setPending({ parent, dir: false }) },
        { label: '文件夹', icon: <FolderPlus size={13} />, onClick: () => setPending({ parent, dir: true }) },
        { separator: true, label: '' },
        { label: 'README.md', icon: <FileText size={13} />, hint: 'Markdown', onClick: direct('README.md') },
        { label: 'Java 类', icon: <FileCode2 size={13} />, hint: 'Main.java', onClick: direct('Main.java') },
        { label: 'Go 文件', icon: <FileCode2 size={13} />, hint: 'main.go', onClick: direct('main.go') },
        { label: 'Vue 组件', icon: <FileCode2 size={13} />, hint: 'App.vue', onClick: direct('App.vue') },
        { separator: true, label: '' },
        { label: '.gitlab-ci.yml', icon: <FileText size={13} />, hint: 'GitLab CI', onClick: direct('.gitlab-ci.yml') },
        { label: '.gitignore', icon: <FileText size={13} />, hint: '多语言全量模板', onClick: direct('.gitignore') },
      ],
    }];
  }, [createEntry]);

  /** 生成复制路径菜单项：完整路径 / 相对工作区 / Java 包路径 + IDEA 全格式子菜单 */
  const buildCopyItems = useCallback((targetPath: string, isDir: boolean, withShortcuts = false): CtxItem[] => {
    const f = buildEntryPathFormats(root, targetPath, isDir);
    const hasJvmItems = !!(f.javaPackage || f.javaFqn || f.javaImport);
    const moreItems: CtxItem[] = [
      { label: '完整路径（Absolute Path）', hint: f.absolute, onClick: () => copyText(f.absolute) },
      { label: '相对工作区路径（Content Root）', hint: f.relative, onClick: () => copyText(f.relative) },
      ...(f.sourceRootRelative ? [{
        label: '相对源码根路径（Source Root）',
        hint: f.sourceRootRelative,
        onClick: () => copyText(f.sourceRootRelative!),
      }] : []),
      ...(hasJvmItems ? [
        { separator: true, label: '' },
        ...(f.javaPackage ? [{ label: '包路径（Package）', hint: f.javaPackage, onClick: () => copyText(f.javaPackage!) }] : []),
        ...(f.javaFqn ? [{ label: '完整类名 / 引用（Reference）', hint: f.javaFqn, onClick: () => copyText(f.javaFqn!) }] : []),
        ...(f.javaImport ? [{ label: 'Import 语句', hint: f.javaImport, onClick: () => copyText(f.javaImport!) }] : []),
      ] : []),
      { separator: true, label: '' },
      { label: isDir ? '文件夹名（Name）' : '文件名（File Name）', hint: f.name, onClick: () => copyText(f.name) },
      ...(f.stem && f.stem !== f.javaFqn ? [{ label: '名称（不含扩展名）', hint: f.stem, onClick: () => copyText(f.stem!) }] : []),
      ...(f.posixAbsolute ? [{ label: 'POSIX 路径（/ 分隔）', hint: f.posixAbsolute, onClick: () => copyText(f.posixAbsolute!) }] : []),
      { label: 'File URI', hint: f.fileUri, onClick: () => copyText(f.fileUri) },
    ];
    return [
      {
        label: '复制完整路径',
        icon: <Copy size={13} />,
        hint: withShortcuts ? '⌥⌘C' : f.absolute,
        onClick: () => copyText(f.absolute),
      },
      {
        label: '复制相对路径',
        icon: <Copy size={13} />,
        hint: withShortcuts ? '⌥⇧⌘C' : f.relative,
        onClick: () => copyText(f.relative),
      },
      ...(f.javaPackage ? [{
        label: '复制包路径',
        icon: <Package size={13} />,
        hint: f.javaPackage,
        onClick: () => copyText(f.javaPackage!),
      }] : []),
      {
        label: '复制路径 / 引用',
        icon: <Copy size={13} />,
        children: moreItems,
      },
    ];
  }, [root]);

  const onTreeContext = useCallback((e: CtxTrigger, entry: FsEntry) => {
    e.preventDefault();
    e.stopPropagation();
    setCtx({
      x: e.clientX, y: e.clientY,
      items: [
        {
          label: revealItemLabel(),
          icon: <ExternalLink size={13} />,
          hint: entry.path,
          onClick: () => revealPath(entry.path),
        },
        {
          label: '添加到 Paw 对话',
          icon: <Plus size={13} />,
          hint: entry.name,
          onClick: () => void addEntryRef(entry),
        },
        { separator: true, label: '' },
        ...buildCopyItems(entry.path, entry.dir),
        { separator: true, label: '' },
        ...buildNewItems(entry.dir ? entry.path : dirOf(entry.path), '当前目录'),
        {
          label: '重命名',
          icon: <Pencil size={13} />,
          hint: baseName(entry.path),
          onClick: () => setRenaming(entry.path),
        },
        {
          label: '在此打开终端',
          icon: <SquareTerminal size={13} />,
          hint: entry.dir ? baseName(entry.path) : baseName(dirOf(entry.path)),
          onClick: () => {
            setTermCwd(entry.dir ? entry.path : dirOf(entry.path));
            setTermCreateToken(++nextTermReqToken);
            setTermOpen(true);
            localStorage.setItem(TERM_OPEN_KEY, '1');
          },
        },
        {
          label: entry.dir ? '删除文件夹' : '删除文件',
          icon: <Trash2 size={13} />,
          hint: '移入废纸篓',
          onClick: () => void deleteEntry(entry),
        },
      ],
    });
  }, [addEntryRef, buildCopyItems, buildNewItems, deleteEntry, dirOf]);

  /** 代码区右键：有选中就给片段，没选中就给整个文件 */
  // Agent 改了正在看的文件 → 自动重载内容
  useEffect(() => {
    if (activePath && changedPaths.has(activePath) && reloadTick > 0) {
      void getFsFile(root, activePath).then(setFile);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadTick]);

  /** 打开 HTML 文件 → 内置浏览器自动预览；Agent 改完文件再推一次刷新 */
  useEffect(() => {
    if (activePath && isHtmlPreviewable(extOf(activePath))) onPreviewHtml?.(activePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, reloadTick, onPreviewHtml]);

  const closeTab = (path: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => t.path !== path);
      if (activePath === path) {
        const fallback = next[next.length - 1]?.path ?? null;
        setActivePath(fallback);
        if (fallback) void getFsFile(root, fallback).then(setFile);
        else setFile(null);
      }
      return next;
    });
  };

  /** 切到某个 tab 并加载内容（关闭其他/全部关闭后重建当前态用） */
  const activateTab = useCallback((path: string | null) => {
    setActivePath(path);
    if (path) void getFsFile(root, path).then(setFile);
    else setFile(null);
  }, [root]);

  /** Tab 右键：关掉除它以外的；它自己变成唯一 tab，内容不变 */
  const closeOtherTabs = (path: string) => {
    const keep = tabs.find((t) => t.path === path);
    if (!keep) return;
    setTabs([keep]);
    activateTab(path);
  };
  const closeAllTabs = () => {
    setTabs([]);
    activateTab(null);
  };

  // 菜单里提示的快捷键在这里真正落地：
  // - 终端和普通输入框内不抢键
  // - Monaco 内把 Cmd+F（文件内查找）和 Cmd+K（编辑器 chord）留给 Monaco，用 Shift+Cmd+F 呼出全局搜索
  // - 用 e.code 识别按键，避免 macOS Option 组合产生 ç / ® 导致失效
  const chordRef = useRef(false);
  const chordTimerRef = useRef<number | null>(null);
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    // 弹窗打开时不让 IDE 快捷键在背后关标签 / 切终端
    if (document.querySelector('.modal-backdrop, .trace-backdrop')) return;
    // Ctrl+Shift+` / Cmd+Shift+`：与 VS Code / Agy 一致，焦点在终端内也直接弹出新终端 Tab
    if (isNewTerminalShortcut(e)) {
      e.preventDefault();
      setTermOpen(true);
      localStorage.setItem(TERM_OPEN_KEY, '1');
      setTermCreateToken(nextTerminalCreateToken());
      return;
    }
    if (searchOpen && e.key === 'Escape') { e.preventDefault(); setSearchOpen(false); return; }
    const target = e.target as HTMLElement | null;
    if (target?.closest('.xterm')) return;
    const inMonaco = !!target?.closest('.monaco-editor');
    if (!inMonaco && target?.closest('input, textarea, [contenteditable="true"]')) return;
    if (e.key === 'Meta' || e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt') return;
    if (chordRef.current) {
      chordRef.current = false;
      if (chordTimerRef.current !== null) { window.clearTimeout(chordTimerRef.current); chordTimerRef.current = null; }
      if (e.code === 'KeyW') { e.preventDefault(); closeAllTabs(); return; }
    }
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    if (e.code === 'KeyK' && !e.altKey && !e.shiftKey && !inMonaco) {
      chordRef.current = true;
      if (chordTimerRef.current !== null) window.clearTimeout(chordTimerRef.current);
      chordTimerRef.current = window.setTimeout(() => { chordRef.current = false; chordTimerRef.current = null; }, 1200);
      e.preventDefault(); return;
    }
    if (e.code === 'KeyW' && !e.altKey && !e.shiftKey && activePath) { e.preventDefault(); closeTab(activePath); return; }
    if (e.code === 'KeyW' && !e.altKey && e.shiftKey && activePath) { e.preventDefault(); closeOtherTabs(activePath); return; }
    if (e.code === 'KeyF' && !e.altKey && !workspaceMissing && (e.shiftKey || !inMonaco || searchOpen)) {
      e.preventDefault(); setSearchOpen((v) => !v); return;
    }
    if (e.code === 'Backquote' && !e.altKey && !e.shiftKey) { e.preventDefault(); toggleTerm(); return; }
    if (e.altKey && e.code === 'KeyC' && activePath) {
      e.preventDefault(); copyText(e.shiftKey ? relOf(activePath) : activePath); return;
    }
    if (e.altKey && e.code === 'KeyR' && !e.shiftKey && activePath) { e.preventDefault(); revealPath(activePath); }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (chordTimerRef.current !== null) window.clearTimeout(chordTimerRef.current);
    };
  }, []);

  /** 标签页右键菜单：添加到 Paw 对话 / 关闭 / 复制路径 / 在文件管理器中显示 */
  const onTabContext = (e: CtxTrigger, tab: IdeTab) => {
    e.preventDefault();
    e.stopPropagation();
    setTabs((prev) => prev.some((t) => t.path === tab.path) ? prev : [...prev, tab]);
    activateTab(tab.path);
    setCtx({
      x: e.clientX, y: e.clientY,
      items: [
        { label: '添加到 Paw 对话', icon: <Plus size={13} />, hint: tab.name,
          onClick: () => void addEntryRef({ name: tab.name, path: tab.path, dir: false }) },
        { label: '关闭', hint: '⌘W', onClick: () => closeTab(tab.path) },
        { label: '关闭其他', hint: '⇧⌘W', disabled: tabs.length <= 1, onClick: () => closeOtherTabs(tab.path) },
        { separator: true, label: '', onClick: () => {} },
        { label: '全部关闭', hint: '⌘K W', onClick: closeAllTabs },
        { separator: true, label: '' },
        ...buildCopyItems(tab.path, false, true),
        { separator: true, label: '' },
        { label: revealItemLabel(), hint: '⌥⌘R', onClick: () => revealPath(tab.path) },
      ],
    });
  };

  const ext = activePath ? extOf(activePath) : '';
  const hasFile = !fileLoading && !!file && !file.error;
  const md = isMarkdown(ext) && hasFile;
  // Monaco 的语言 ID 跟扩展名大部分同名，几个特例显式映射
  const monacoLang = MONACO_LANG[ext] || ext;
  // 图片/PDF：浏览器原生渲染（/api/fs/raw 返回真实字节 + 正确 MIME），不显示「二进制无法预览」
  const rawPreview = hasFile && isRawPreview(ext) && !!activePath;
  const rawUrl = activePath
    ? `/api/fs/raw?root=${encodeURIComponent(root)}&path=${encodeURIComponent(activePath)}`
    : '';
  // 编辑区太窄时不给分栏（两边都读不了），自动退回预览
  const [editorNarrow, setEditorNarrow] = useState(false);
  useEffect(() => {
    const el = editorRef.current;
    if (!md || !el) return;
    const observer = new ResizeObserver(([entry]) => setEditorNarrow(entry.contentRect.width < 720));
    observer.observe(el);
    return () => observer.disconnect();
  }, [md]);
  // 超大 Markdown 强制源码视图：react-markdown 解析几 MB 的表格/列表会把主线程钉住
  const mdHuge = md && (file?.content.length ?? 0) > 400_000;
  const view: MdView = md ? (mdHuge ? 'code' : mdView === 'split' && editorNarrow ? 'preview' : mdView) : 'code';
  const showPreview = view === 'preview' || view === 'split';
  // Diff 视图只在当前标签开启时渲染；关闭标签/切走后 diffPath 留着，切回来不用重新拉
  const diffOn = !!activePath && diffPath === activePath && diffOriginal?.path === activePath && hasFile;
  const diffData = diffOn ? diffOriginal : null;
  // 在 Diff 编辑器里高亮已添加审查评论的行，一眼看清哪些行留过意见
  useEffect(() => {
    const ed = diffEditorRef.current;
    if (!ed || !diffOn || !activePath) return;
    const modComments = reviewComments.filter((c) => c.filePath === activePath && c.side === 'modified');
    const origComments = reviewComments.filter((c) => c.filePath === activePath && c.side === 'original');
    const toDecos = (list: DiffReviewComment[]) => list.map((c) => ({
      range: { startLineNumber: c.startLine, startColumn: 1, endLineNumber: c.endLine, endColumn: 1 },
      options: {
        isWholeLine: true,
        className: 'ide-diff-reviewed-line',
        linesDecorationsClassName: 'ide-diff-reviewed-gutter',
        hoverMessage: { value: `**审查评论**：${c.comment}` },
      },
    }));
    diffDecoRef.current.mod = ed.getModifiedEditor().deltaDecorations(diffDecoRef.current.mod, toDecos(modComments));
    diffDecoRef.current.orig = ed.getOriginalEditor().deltaDecorations(diffDecoRef.current.orig, toDecos(origComments));
  }, [diffOn, activePath, reviewComments]);
  const diffPane = (
    <div className="ide-code-pane ide-diff-pane">
      {diffData && (
        <div className="ide-diff-toolbar">
          <div className="ide-diff-toolbar-left">
            <MessageSquarePlus size={13} />
            <span>点击行号或选中代码右键，添加逐行审查评论</span>
            {reviewSentHint && <span className="ide-diff-sent-hint">已发回会话</span>}
          </div>
          <div className="ide-diff-toolbar-right">
            {reviewComments.length > 0 && (
              <button
                type="button"
                className={'ide-diff-count-btn' + (reviewListOpen ? ' active' : '')}
                onClick={() => setReviewListOpen((v) => !v)}
              >
                {reviewComments.length} 条评论
                <ChevronDown size={12} className={reviewListOpen ? '' : 'collapsed'} />
              </button>
            )}
            {onSendReview && (
              <button
                type="button"
                className="ide-diff-send-btn"
                disabled={reviewComments.length === 0}
                title={reviewComments.length ? '把所有审查评论连同文件/行号发回当前会话让 Agent 修复' : '先点击行号添加审查评论'}
                onClick={sendReviewToChat}
              >
                <Send size={12} /> 发回会话
              </button>
            )}
          </div>
        </div>
      )}
      {diffData && reviewDraft && (
        <div className="ide-diff-composer">
          <div className="ide-diff-composer-head">
            <span className="ide-diff-loc">
              {displayReviewPath(reviewDraft.filePath, root)}:{formatLineRange(reviewDraft.startLine, reviewDraft.endLine)}
              {reviewDraft.side === 'original' && '（旧代码）'}
            </span>
            <button type="button" className="ide-diff-close" aria-label="取消评论" onClick={() => setReviewDraft(null)}>
              <X size={13} />
            </button>
          </div>
          {reviewDraft.snippet && (
            <pre className="ide-diff-snippet">{reviewDraft.snippet}</pre>
          )}
          <textarea
            ref={reviewInputRef}
            className="ide-diff-textarea"
            rows={2}
            placeholder="写下审查意见（例如：这里边界条件没处理）… ⌘/Ctrl+Enter 添加"
            value={reviewDraft.text}
            onChange={(e) => setReviewDraft((d) => (d ? { ...d, text: e.target.value } : null))}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                submitReviewDraft();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setReviewDraft(null);
              }
            }}
          />
          <div className="ide-diff-composer-actions">
            <button type="button" className="ide-diff-btn-ghost" onClick={() => setReviewDraft(null)}>取消</button>
            <button
              type="button"
              className="ide-diff-btn-primary"
              disabled={!reviewDraft.text.trim()}
              onClick={submitReviewDraft}
            >
              添加评论
            </button>
          </div>
        </div>
      )}
      {diffData && reviewListOpen && reviewComments.length > 0 && (
        <div className="ide-diff-review-list">
          {reviewComments.map((c) => (
            <div key={c.id} className="ide-diff-review-item">
              <div className="ide-diff-review-item-head">
                <span className="ide-diff-loc">
                  {displayReviewPath(c.filePath, root)}:{formatLineRange(c.startLine, c.endLine)}
                  {c.side === 'original' && '（旧）'}
                </span>
                <button
                  type="button"
                  className="ide-diff-close"
                  aria-label="删除这条评论"
                  onClick={() => setReviewComments((prev) => prev.filter((x) => x.id !== c.id))}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="ide-diff-review-item-text">{c.comment}</div>
            </div>
          ))}
        </div>
      )}
      {diffData && (
        <div className="ide-diff">
          <DiffEditor
            original={diffData.content}
            modified={file!.content}
            language={monacoLang}
            theme={editorTheme === 'dark' ? 'vs-dark' : 'vs'}
            onMount={onDiffMount}
            loading={<div className="ide-code-empty">Diff 加载中…</div>}
            options={{
              readOnly: true,
              renderSideBySide: true,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              automaticLayout: true,
              fontSize: 15,
              lineHeight: 26,
              diffWordWrap: 'off',
              renderOverviewRuler: false,
              padding: { top: 6, bottom: 18 },
            }}
          />
        </div>
      )}
      {diffOn && (dirtyPaths.has(activePath!) || file?.truncated) && (
        <div className="monaco-save-hint">以磁盘内容为准：未保存的编辑不参与对比</div>
      )}
    </div>
  );

  const codePane = (
    <div className="ide-code-pane">
      {fileLoading && <div className="ide-code-empty">加载中…</div>}
      {!fileLoading && !file && (
        <div className="ide-code-empty">
          <File size={34} strokeWidth={1.3} />
          <p>点击左侧文件查看内容</p>
          <small>Agent 修改过的文件会标 <span className="ide-tab-dot inline" /> 并自动刷新</small>
        </div>
      )}
      {!fileLoading && file?.error && <div className="ide-code-empty">{file.error}</div>}
      {rawPreview && (ext === 'pdf'
        ? <iframe className="ide-raw-frame" src={rawUrl} title={activePath || ''} />
        : isVideoPreviewable(ext)
          ? <div className="ide-raw-image-wrap ide-raw-video-wrap"><video className="ide-raw-video" src={rawUrl} controls preload="metadata" title={activePath || ''} /></div>
          : <div className="ide-raw-image-wrap"><img className="ide-raw-image" src={rawUrl} alt={activePath || ''} /></div>
      )}
      {hasFile && !rawPreview && (
        <CodeEditor
          root={root}
          path={activePath!}
          ext={ext}
          content={file.content}
          language={monacoLang}
          theme={editorTheme}
          onDirtyChange={(d) => setDirtyPaths((prev) => {
            const next = new Set(prev);
            if (d) next.add(activePath!); else next.delete(activePath!);
            return next;
          })}
          onSaved={(size) => {
            setFile((f) => f ? { ...f, size } : f);
            void loadGitStatus();
            if (activePath && isHtmlPreviewable(extOf(activePath))) onPreviewHtml?.(activePath, true);
          }}
          onAddToChat={addEditorToChat}
          reveal={reveal || undefined}
        />
      )}
    </div>
  );

  return (
    <div className={'ide-panel' + (treeHidden ? ' tree-hidden' : '')} ref={panelRef}
      style={{ '--ide-tree-width': `${treeWidth}px` } as CSSProperties}>
      {treeHidden && (
        <Tips label="显示文件树">
          <button className="ide-tree-reveal" aria-label="显示文件树" onClick={() => setTreeHidden(false)}>
            <PanelLeftOpen size={15} />
          </button>
        </Tips>
      )}
      <div className="ide-tree" ref={treeRef} style={treeHidden ? { display: 'none' } : undefined}>
        <div className="ide-tree-head">
          <Folder size={14} />
          <span className="ide-tree-root" title={root}>{root.split(/[\\/]/).filter(Boolean).pop()}</span>
          <Tips label="全局搜索代码（⇧⌘F）">
            <button className={'ide-icon-btn' + (searchOpen ? ' active' : '')} aria-label="全局搜索代码"
              disabled={workspaceMissing}
              onClick={() => setSearchOpen((v) => !v)}><Search size={14} /></button>
          </Tips>
          <Tips label="新建文件">
            <button className="ide-icon-btn" aria-label="新建文件" disabled={workspaceMissing}
              onClick={() => setPending({ parent: root, dir: false })}><FilePlus2 size={14} /></button>
          </Tips>
          <Tips label="新建文件夹">
            <button className="ide-icon-btn" aria-label="新建文件夹" disabled={workspaceMissing}
              onClick={() => setPending({ parent: root, dir: true })}><FolderPlus size={14} /></button>
          </Tips>
          <Tips label="刷新文件树">
            <button className="ide-icon-btn" aria-label="刷新文件树" onClick={() => void loadTree()}><RefreshCw size={14} /></button>
          </Tips>
          <Tips label="隐藏文件树">
            <button className="ide-icon-btn" aria-label="隐藏文件树" onClick={() => setTreeHidden(true)}><PanelLeftClose size={14} /></button>
          </Tips>
        </div>
        <div className="ide-tree-body" onContextMenu={(e) => {
          if (workspaceMissing || (e.target as HTMLElement).closest('.tree-row')) return;
          e.preventDefault();
          setCtx({
            x: e.clientX, y: e.clientY,
            items: [
              ...buildNewItems(root),
              { separator: true, label: '', onClick: () => {} },
              { label: '刷新文件树', icon: <RefreshCw size={13} />, onClick: () => void loadTree() },
            ],
          });
        }}>
          {workspaceMissing && (
            <div className="ide-workspace-missing">
              <FolderPlus size={28} strokeWidth={1.4} />
              <strong>工作区不存在</strong>
              <p>当前工作区目录已被移动或删除。</p>
              <button onClick={() => void chooseWorkspace()}>新建工作区（文件夹）</button>
            </div>
          )}
          {!workspaceMissing && treeErr && <div className="tree-loading">{treeErr}</div>}
          {!workspaceMissing && pending?.parent === root && (
            <div className="tree-new-row" style={{ paddingLeft: 20 }}>
              <EntryInput placeholder={pending.dir ? '文件夹名称' : '文件名称'}
                onCommit={(name) => createEntry(root, name, pending.dir)} onCancel={cancelCreate} />
            </div>
          )}
          {!workspaceMissing && tree.map((e) => (
            <TreeNode key={e.path} entry={e} root={root} depth={0}
              activePath={activePath} changedPaths={changedPaths} reloadTick={treeReloadTick}
              onOpen={openFile} onContext={onTreeContext}
              pending={pending} renaming={renaming} gitMarks={gitMarks}
              onCommitCreate={createEntry}
              onCancelCreate={cancelCreate}
              onCommitRename={renameEntry}
              onCancelRename={cancelRename} />
          ))}
          {!workspaceMissing && !treeErr && tree.length === 0 && <div className="tree-loading">空目录，右键新建文件或文件夹</div>}
        </div>
      </div>
      {!treeHidden && <div className="col-resizer in-ide" title="拖动调整文件树宽度（双击还原）" {...treeResize} />}
      <div className="ide-editor" ref={editorRef}>
        {searchOpen && (
          <div className="ide-search-panel">
            <div className="ide-search-head">
              <Search size={14} />
              <input autoFocus value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') setSearchOpen(false); }}
                placeholder={searchMode === 'files' ? '按文件名搜索（至少 2 个字符）' : '在工作区搜索内容（正则，至少 2 个字符）'}
                aria-label="工作区搜索" />
              {searchQuery && <button className="ide-search-clear" aria-label="清空搜索" onClick={() => setSearchQuery('')}><X size={12} /></button>}
              <button className="ide-search-close" aria-label="关闭搜索" onClick={() => setSearchOpen(false)}><X size={14} /></button>
            </div>
            <div className="ide-search-tabs" role="tablist">
              <button role="tab" aria-selected={searchMode === 'files'}
                className={'ide-search-tab' + (searchMode === 'files' ? ' active' : '')}
                onClick={() => { setSearchMode('files'); setSearchHits([]); setSearchFiles([]); setSearchNote(''); }}>文件</button>
              <button role="tab" aria-selected={searchMode === 'content'}
                className={'ide-search-tab' + (searchMode === 'content' ? ' active' : '')}
                onClick={() => { setSearchMode('content'); setSearchHits([]); setSearchFiles([]); setSearchNote(''); }}>内容</button>
            </div>
            <div className="ide-search-note">{searching ? '搜索中…' : searchNote || '输入关键词开始搜索'}</div>
            <div className="ide-search-list">
              {searchMode === 'files'
                ? searchFiles.map((f) => (
                  <button key={f} className="ide-search-hit ide-search-file-hit"
                    onClick={() => { void openFile(f); setSearchOpen(false); }}>
                    <FileCode2 size={13} style={{ color: fileHue(extOf(f)) }} />
                    <span className="ide-search-file">{relOf(f)}</span>
                  </button>
                ))
                : searchHits.map((h, i) => (
                  <button key={`${h.file}:${h.line}:${i}`} className="ide-search-hit"
                    onClick={() => { void openFile(h.file, h.line); setSearchOpen(false); }}>
                    <span className="ide-search-file">{relOf(h.file)}</span>
                    <span className="ide-search-line">:{h.line}</span>
                    <span className="ide-search-text" title={h.text}>{h.text}</span>
                  </button>
                ))}
            </div>
          </div>
        )}
        <div className="ide-tabs">
          {tabs.map((t) => (
            <div key={t.path} className={'ide-tab' + (t.path === activePath ? ' active' : '') + (changedPaths.has(t.path) || dirtyPaths.has(t.path) ? ' changed' : '')}
              role="tab" tabIndex={0} aria-selected={t.path === activePath}
              onClick={() => void openFile(t.path)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void openFile(t.path); return; }
                if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
                e.preventDefault();
                const r = e.currentTarget.getBoundingClientRect();
                onTabContext({ clientX: r.right - 8, clientY: r.bottom,
                  preventDefault() {}, stopPropagation() {} }, t);
              }}
              onContextMenu={(e) => onTabContext(e, t)} title={t.path}>
              <FileCode2 size={12} style={{ color: fileHue(extOf(t.name)) }} />
              <span>{t.name}</span>
              <GitLetter mark={gitMarks.marks.get(t.path)} className="ide-tab-git" />
              {(changedPaths.has(t.path) || dirtyPaths.has(t.path)) && <span className="ide-tab-dot" />}
              <button className="ide-tab-close" onClick={(e) => { e.stopPropagation(); closeTab(t.path); }} title="关闭"><X size={11} /></button>
            </div>
          ))}
          {tabs.length === 0 && <span className="ide-tabs-hint">从左侧文件树点开文件</span>}
          {/* 右侧常驻操作：Diff 视图（git 仓库内）+ Markdown 视图（仅 .md）+ 对话区收起/展开 */}
          <div className="ide-tabs-actions">
            {hasFile && !rawPreview && gitBranch && (
              <Tips label={diffOn ? '退出 diff 视图' : '与 git HEAD 比对：看整个文件的未提交改动'}>
                <button className={'ide-icon-btn' + (diffOn ? ' active' : '')} aria-label="diff 视图"
                  onClick={() => void toggleDiff()}>
                  <FileDiff size={14} />
                </button>
              </Tips>
            )}
            {md && (
              <div className="md-view-switch" role="group" aria-label="Markdown 视图">
                <Tips label={mdHuge ? '文件过大，预览已禁用（用源码视图翻）' : '渲染预览'}>
                  <button className={'md-view-btn' + (view === 'preview' ? ' active' : '')} disabled={mdHuge}
                    aria-label="渲染预览" onClick={() => changeMdView('preview')}><Eye size={14} /></button>
                </Tips>
                <Tips label={editorNarrow ? '分栏（编辑区太窄，暂不可用）' : mdHuge ? '文件过大，预览已禁用' : '源码 + 预览分栏'}>
                  <button className={'md-view-btn' + (view === 'split' ? ' active' : '')} disabled={editorNarrow || mdHuge}
                    aria-label="分栏预览" onClick={() => changeMdView('split')}><Columns2 size={14} /></button>
                </Tips>
                <Tips label="Markdown 源码">
                  <button className={'md-view-btn' + (view === 'code' ? ' active' : '')}
                    aria-label="Markdown 源码" onClick={() => changeMdView('code')}><Code2 size={14} /></button>
                </Tips>
              </div>
            )}
            <Tips label={chatHidden ? '展开对话区' : '收起对话区（代码区铺满）'}>
              <button className={'ide-icon-btn ide-panel-toggle' + (chatHidden ? ' active' : '')}
                aria-label={chatHidden ? '展开对话区' : '收起对话区'} onClick={onToggleChat}>
                {chatHidden ? <PanelRightOpen size={15} /> : <PanelRightClose size={15} />}
              </button>
            </Tips>
          </div>
        </div>
        {diffOn ? (
          diffPane
        ) : view === 'split' ? (
          <div className="ide-split">
            {codePane}
            <div className="ide-split-preview">
              <MarkdownPreview content={file!.content} root={root} filePath={activePath!} />
            </div>
          </div>
        ) : showPreview ? (
          <div className="ide-code ide-preview-pane">
            <MarkdownPreview content={file!.content} root={root} filePath={activePath!} />
            {(file?.notice || file?.truncated) && <div className="code-truncated">{file.notice || `… 已加载 ${file.lines} 行，超出部分未加载`}</div>}
          </div>
        ) : codePane}
        {/* 内置终端：真实 shell，命令全放开；占编辑区下方，高度可拖 */}
        {termOpen && (
          <TerminalPanel cwd={termCwd} createToken={termCreateToken} height={termHeight} onResize={setTermHeight} onClose={toggleTerm} />
        )}
        <div className="ide-statusbar">
          <span className="ide-status-path" title={activePath || root}>{activePath || root}</span>
          {file && !file.error && (
            <>
              {rawPreview ? <span>浏览器原生预览</span> : <span>{file.lines} 行</span>}
              <span>{(file.size / 1024).toFixed(1)} KB</span>
              <span>{ext.toUpperCase() || 'TEXT'}</span>
              {!rawPreview && <span>UTF-8</span>}
              {diffOn && <span className="ide-status-view">Diff·HEAD</span>}
              {md && <span className="ide-status-view">{view === 'preview' ? '预览' : view === 'split' ? '分栏' : '源码'}</span>}
            </>
          )}
          {gitBranch && (
            <span className="ide-status-branch" title={
              `当前分支 ${gitBranch.name}` + (gitBranch.ahead ? `，领先远端 ${gitBranch.ahead} 个提交` : '') + (gitBranch.behind ? `，落后远端 ${gitBranch.behind} 个提交` : '')
            }>
              <GitBranch size={12} />
              <span className="ide-status-branch-name">{gitBranch.name}</span>
              {gitBranch.ahead > 0 && <span className="up">↑{gitBranch.ahead}</span>}
              {gitBranch.behind > 0 && <span className="down">↓{gitBranch.behind}</span>}
            </span>
          )}
          <Tips label={termOpen ? '收起终端（会话保留）' : '打开内置终端'}>
            <button className={'ide-term-btn' + (termOpen ? ' active' : '')} aria-label="切换终端" onClick={toggleTerm}>
              <SquareTerminal size={13} /> 终端
            </button>
          </Tips>
          <Tips label={editorTheme === 'light' ? '切到 GitHub Dark' : '切到 GitHub Light'}>
            <button className="ide-theme-btn" onClick={() => setEditorTheme((t) => (t === 'light' ? 'dark' : 'light'))}>
              {editorTheme === 'light' ? 'GitHub Light' : 'GitHub Dark'}
            </button>
          </Tips>
        </div>
      </div>
      {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={ctx.items} onClose={() => setCtx(null)} />}
    </div>
  );
}
// IDE 模式文件服务：目录树（懒加载单层）+ 读文件（带行号上限）。
// 安全边界：所有路径必须落在指定工作区内（resolve 后前缀校验），防目录穿越。
import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, realpath, rename as fsRename, rm, writeFile, stat, open } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { executeEditTool } from './tools/edit.js';
import { executeFsTool } from './tools/fs.js';
import { templateForFile } from './tools/file-templates.js';
import { buildShellEnv } from './tools/background.js';

// IDE 文件树是按需懒加载单层目录，不隐藏 dist/build/out（构建产物目录常需在树中直接查看）；
// 仅跳过体量巨大或纯内部机制目录。
const SKIP = new Set(['node_modules', '.git', '.next', '.nuxt',
  'coverage', '__pycache__', '.venv', 'venv', 'target', '.idea', '.gradle', '.paw-trash']);
const MAX_ENTRIES = 400;
/**
 * 读文件上限。
 *
 * 行数不再是瓶颈：前端是虚拟滚动，只渲染视口内几十行，20 万行的 DOM 高度
 * 也只有 520 万像素（远低于浏览器 3355 万的上限）。真正占内存的是字节数，
 * 所以只按 8MB 兜底（超过就预览前 8MB），避免有人点开 500MB 的日志把进程撑爆。
 */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_LINES = 200_000;

export interface TreeEntry { name: string; path: string; dir: boolean; size?: number }
export interface TreeResult {
  entries: TreeEntry[];
  truncated: boolean;
  /** 该目录下的真实总项数（截断时前端据此提示「共 N 项」） */
  total: number;
  /** Java 包连续单子目录折叠后的显示名，如 com.example.demo */
  prefix?: string;
  /** 折叠后条目实际所在的目录（新建文件应以这里为父目录） */
  listedRoot?: string;
}

/** 路径必须在工作区内（或就是工作区根本身） */
function insideRoot(root: string, p: string): string | null {
  const abs = path.resolve(root, p);
  const rel = path.relative(path.resolve(root), abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

/**
 * 词法校验 + 真实路径校验：read/write/preview 都会跟随软链，
 * 必须保证软链指向的真实文件也仍在工作区内（断链按不存在处理）。
 */
async function insideRootReal(root: string, p: string): Promise<string | null> {
  const abs = insideRoot(root, p);
  if (!abs) return null;
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const st = await lstat(abs).catch(() => null);
  if (st) {
    const real = await realpath(abs).catch(() => null);
    return real && insideRoot(realRoot, real) ? real : null;
  }
  const parent = await realpath(path.dirname(abs)).catch(() => null);
  return parent && insideRoot(realRoot, parent) ? abs : null;
}

/** 只在工作区内的 Java 源码根以下折叠包目录，工作区根及源根本身（.../src/main/java）不折叠 */
function isJavaPackageDir(root: string, dir: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(dir)).replace(/\\/g, '/');
  if (!rel || rel === '.' || rel.startsWith('..')) return false;
  return /(?:^|\/)src\/(?:main\/|test\/)?java\/.+/.test(rel);
}
function isPackageSegment(name: string): boolean {
  return /^[a-z_$][A-Za-z0-9_$]*$/.test(name);
}

/**
 * 连续单子目录的 Java 包折叠：com/example/demo/api → 节点 com.example.demo，子项 api/core。
 * 只在“当前目录只有一个可见包子目录且没有其他可见项”时继续，遇到分叉或读取失败立即停。
 */
async function collapseJavaPackage(root: string, dir: string, items: Dirent[]) {
  if (!isJavaPackageDir(root, dir)) return { dir, items, prefix: undefined };
  let listedDir = dir;
  let current: Dirent[] = items;
  const parts = [path.basename(dir)];
  for (let i = 0; i < 12; i++) {
    const visible = current.filter((it) => !SKIP.has(it.name));
    if (visible.length !== 1 || !visible[0].isDirectory() || !isPackageSegment(visible[0].name)) break;
    const seg = visible[0].name;
    const next = path.join(listedDir, seg);
    const realNext = await insideRootReal(root, next);
    if (!realNext) break;
    let nextItems: Dirent[];
    try { nextItems = await readdir(realNext, { withFileTypes: true }); }
    catch { break; }
    listedDir = next;
    parts.push(seg);
    current = nextItems;
  }
  if (listedDir === dir) return { dir, items, prefix: undefined };
  return { dir: listedDir, items: current, prefix: parts.join('.') };
}

/**
 * 列目录单层。
 *
 * filter：大目录必须能搜。真实项目里存在数千子目录的扁平模块目录（超大型单体仓库），
 * 按字母截断到 400 等于 c 之后的模块永远点不到。有 filter 时先过滤再截断，
 * 用户输入几个字母就能定位到任意深处的模块。
 */
export async function listTree(root: string, sub: string, filter?: string): Promise<TreeResult | { error: string }> {
  // readdir 会跟随软链：用真实路径读盘，但保留词法路径作为展示/Java 折叠的基准
  const dir = insideRoot(root, sub || '.');
  const realDir = await insideRootReal(root, sub || '.');
  if (!dir || !realDir) return { error: '路径越界' };
  let items;
  try { items = await readdir(realDir, { withFileTypes: true }); }
  catch (e) { return { error: (e as Error).message }; }
  const collapsed = await collapseJavaPackage(root, dir, items);
  const visible = collapsed.items.filter((i) => !SKIP.has(i.name));
  const q = (filter || '').trim().toLowerCase();
  const matched = q ? visible.filter((i) => i.name.toLowerCase().includes(q)) : visible;
  // 目录在前、按名排序（IDE 惯例）
  const sorted = matched.sort((a, b) =>
    (a.isDirectory() === b.isDirectory()) ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1);
  const entries: TreeEntry[] = sorted.slice(0, MAX_ENTRIES).map((it) => ({
    name: it.name,
    path: path.join(collapsed.dir, it.name),
    dir: it.isDirectory(),
    // 不取 size：树里不显示文件大小，逐项串行 stat 纯属白干（网络盘上尤其慢）
  }));
  return {
    entries, truncated: sorted.length > MAX_ENTRIES, total: sorted.length,
    ...(collapsed.prefix ? { prefix: collapsed.prefix, listedRoot: collapsed.dir } : {}),
  };
}

export async function readWorkspaceFile(root: string, file: string): Promise<
  { path: string; content: string; lines: number; truncated: boolean; binary?: boolean; size: number; notice?: string } | { error: string }> {
  const abs = await insideRootReal(root, file);
  if (!abs) return { error: '路径越界' };
  let s;
  try { s = await stat(abs); } catch { return { error: '文件不存在' }; }
  if (s.isDirectory()) return { error: '这是目录' };

  // 大文件不再一律拒绝：只读前 1MB 给出预览（真实项目里 4 万行的 liquibase
  // changelog、生成的 city.json 都超 1MB，直接拒绝等于看不到任何内容）。
  const oversize = s.size > MAX_FILE_BYTES;
  let text: string;
  try {
    if (oversize) {
      const fh = await open(abs, 'r');
      try {
        const buf = Buffer.alloc(MAX_FILE_BYTES);
        const { bytesRead } = await fh.read(buf, 0, MAX_FILE_BYTES, 0);
        text = buf.subarray(0, bytesRead).toString('utf-8');
      } finally { await fh.close(); }
      // 末尾可能是被截断的半个 UTF-8 字符或多半行，丢掉最后一行
      const cut = text.lastIndexOf('\n');
      if (cut > 0) text = text.slice(0, cut);
    } else {
      text = await readFile(abs, 'utf-8');
    }
  } catch { return { error: '读取失败' }; }

  if (text.includes('\u0000')) {
    // IDE 里图片/PDF 走 /api/fs/raw 浏览器原生预览；这里只给个说明性文本，
    // 供「加入对话」等仍按文本消费的链路用，不再说「无法预览」
    const hint = isRawPreviewable(abs) ? '（二进制文件，可在 IDE 中预览）' : '（二进制文件，无法预览）';
    return { path: abs, content: hint, lines: 0, truncated: false, binary: true, size: s.size };
  }
  const all = text.split('\n');
  const truncated = oversize || all.length > MAX_LINES;
  const content = all.length > MAX_LINES ? all.slice(0, MAX_LINES).join('\n') : text;
  // 不再对 content 做第二次 split：8MB/20 万行时那是又一次几十 MB 的临时分配
  const shown = Math.min(all.length, MAX_LINES);
  const notice = oversize
    ? `文件 ${(s.size / 1024 / 1024).toFixed(1)}MB，已预览前 ${shown} 行（读满 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限）。完整内容用 Agent 的 read_file 分段读。`
    : all.length > MAX_LINES
      ? `文件共 ${all.length} 行，已预览前 ${MAX_LINES} 行。`
      : undefined;
  // lines 报「已加载的行数」；oversize 时总行数未知，不给误导性的数字
  return { path: abs, content, lines: shown, truncated, size: s.size, notice };
}

/** 能交给浏览器原生预览的 MIME（图片 + PDF + 视频） */
const RAW_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  pdf: 'application/pdf',
  // 视频：动辄几百 MB 且浏览器要求 HTTP Range（206）才能拖进度条，
  // 路由层对视频走 openWorkspaceVideo + createReadStream 流式响应，绝不整读进内存
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};
/** raw 接口一次性把整个文件吐给浏览器，给足上限（PDF 常超 8MB）但不能无界 */
const MAX_RAW_BYTES = 64 * 1024 * 1024;

/** 是否是可原生预览的二进制（图片/PDF）——给前端和 readWorkspaceFile 共用 */
export function isRawPreviewable(file: string): boolean {
  return !!RAW_MIME[path.extname(file).slice(1).toLowerCase()];
}

/** IDE 编辑器手动保存：同样限制在工作区内，只写文本，拒绝二进制/目录 */
export async function writeWorkspaceFile(root: string, file: string, content: string): Promise<{ ok: true; size: number } | { error: string }> {
  const abs = await insideRootReal(root, file);
  if (!abs) return { error: '路径越界' };
  let s;
  try { s = await stat(abs); } catch { return { error: '文件不存在' }; }
  if (!s.isFile()) return { error: '不是文件' };
  if (isRawPreviewable(abs)) return { error: '二进制文件不能从编辑器保存' };
  if (content.includes('\u0000')) return { error: '内容含二进制字符' };
  try {
    await writeFile(abs, content, 'utf-8');
    const st = await stat(abs);
    return { ok: true, size: st.size };
  } catch (e) { return { error: `保存失败：${(e as Error).message}` }; }
}

/** IDE 文件树右键删除：限制在工作区内，复用 delete_file 的废纸篓逻辑（可恢复） */
export async function deleteWorkspaceFile(root: string, file: string): Promise<{ ok: true; message: string } | { error: string }> {
  const abs = insideRoot(root, file);
  if (!abs) return { error: '路径越界' };
  try {
    const message = await executeEditTool('delete_file', { path: abs }, root);
    return { ok: true, message };
  } catch (e) { return { error: (e as Error).message }; }
}

/**
 * IDE 文件树右键删除文件夹：整个目录移进 ~/.paw-trash，保留层级以便人工恢复。
 * 工作区根本身不允许删；软链先 realpath 校验，防止删到工作区外的目标。
 */
export async function deleteWorkspaceDir(root: string, dir: string): Promise<{ ok: true; message: string } | { error: string }> {
  const rootAbs = path.resolve(root);
  const abs = insideRoot(root, dir);
  if (!abs || abs === rootAbs) return { error: '路径越界或不能删除工作区根目录' };
  const realRoot = await realpath(root).catch(() => rootAbs);
  const realAbs = await realpath(abs).catch(() => null);
  if (!realAbs || !insideRoot(realRoot, realAbs)) return { error: '路径越界' };
  const s = await lstat(abs).catch(() => null);
  if (!s) return { error: '文件夹不存在' };
  if (!s.isDirectory()) return { error: '这不是文件夹' };
  const trashRoot = path.join(os.homedir(), '.paw-trash');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rel = abs.replace(/^([a-zA-Z]):[\\/]+/, '$1/').replace(/^[\\/]+/, '');
  const dest = path.join(trashRoot, stamp, rel);
  if (dest === abs || insideRoot(abs, dest)) return { error: '废纸篓目标与源目录重叠，已取消删除' };
  try {
    await mkdir(path.dirname(dest), { recursive: true });
    try {
      await fsRename(abs, dest);
    } catch (e) {
      // 跨盘符时 rename 会报 EXDEV：先整目录复制到废纸篓，确认成功后再删源
      if ((e as NodeJS.ErrnoException)?.code !== 'EXDEV') throw e;
      await cp(abs, dest, { recursive: true });
      await rm(abs, { recursive: true, force: true });
    }
    return { ok: true, message: `已删除 ${abs}（移入废纸篓 ${dest}，可恢复）` };
  } catch (e) { return { error: (e as Error).message }; }
}

function validEntryName(raw: string): string | null {
  const name = raw.trim();
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) return null;
  return name;
}

/** IDE 文件树新建：只允许一个名称段，父目录必须在工作区内（含软链真实路径校验） */
export async function createWorkspaceEntry(
  root: string, parent: string, name: string, dir: boolean,
): Promise<{ ok: true; path: string } | { error: string }> {
  const safeName = validEntryName(name);
  if (!safeName) return { error: '名称不合法（不能包含 / 或 \\）' };
  const base = insideRoot(root, parent || '.');
  if (!base || !(await stat(base).catch(() => null))?.isDirectory()) return { error: '父目录不存在或越界' };
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const realBase = await realpath(base).catch(() => null);
  if (!realBase || !insideRoot(realRoot, realBase)) return { error: '父目录不存在或越界' };
  const abs = path.join(base, safeName);
  if (!insideRoot(root, abs)) return { error: '路径越界' };
  if (await lstat(abs).catch(() => null)) return { error: '同名文件或目录已存在' };
  try {
    if (dir) await mkdir(abs);
    else await writeFile(abs, templateForFile(safeName), { encoding: 'utf-8', flag: 'wx' });
    return { ok: true, path: abs };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') return { error: '同名文件或目录已存在' };
    return { error: (e as Error).message };
  }
}

/** IDE 文件树重命名：只支持同一目录下的改名，不提供跨目录移动（避免误操作） */
export async function renameWorkspaceEntry(
  root: string, from: string, newName: string,
): Promise<{ ok: true; path: string } | { error: string }> {
  const rootAbs = path.resolve(root);
  const src = insideRoot(root, from);
  const safeName = validEntryName(newName);
  if (!src) return { error: '路径越界' };
  if (src === rootAbs) return { error: '不能重命名工作区根目录' };
  if (!safeName) return { error: '名称不合法（不能包含 / 或 \\）' };
  const realRoot = await realpath(root).catch(() => rootAbs);
  const realParent = await realpath(path.dirname(src)).catch(() => null);
  if (!realParent || !insideRoot(realRoot, realParent)) return { error: '路径越界' };
  const srcStat = await lstat(src).catch(() => null);
  if (!srcStat) return { error: '源文件或目录不存在' };
  const dst = path.join(path.dirname(src), safeName);
  if (!insideRoot(root, dst)) return { error: '路径越界' };
  if (src === dst) return { ok: true, path: src };
  const dstStat = await lstat(dst).catch(() => null);
  // 大小写不敏感文件系统（macOS/Windows）允许仅改大小写（指向同一个 inode）
  const sameEntry = !!dstStat
    && src.toLowerCase() === dst.toLowerCase()
    && dstStat.dev === srcStat.dev
    && dstStat.ino === srcStat.ino;
  if (dstStat && !sameEntry) return { error: '同名文件或目录已存在' };
  try {
    await fsRename(src, dst);
    return { ok: true, path: dst };
  } catch (e) { return { error: (e as Error).message }; }
}

/** IDE 全局搜索：直接复用 Agent 的 search_content，保持两边行为一致 */
export async function searchWorkspace(
  root: string, pattern: string, glob?: string, signal?: AbortSignal,
): Promise<string> {
  return executeFsTool('search_content', { pattern, path: root, glob }, root, signal);
}

/** IDE 全局文件名搜索：复用 search_file，输出每行一个绝对路径（与普通搜索面板同一入口） */
export async function searchWorkspaceNames(
  root: string, pattern: string, signal?: AbortSignal,
): Promise<string> {
  return executeFsTool('search_file', { pattern: `*${pattern}*`, path: root }, root, signal);
}

/**
 * HTML 预览静态资源：相对路径的 CSS/JS/图片/字体都从这里取。
 * 路径仍限制在工作区内；独立 MIME 表避免把工作区任意文件当脚本/HTML 执行。
 */
const PREVIEW_MIME: Record<string, string> = {
  ...RAW_MIME,
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8', txt: 'text/plain; charset=utf-8',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
};
const MAX_PREVIEW_BYTES = 32 * 1024 * 1024;

export async function readPreviewAsset(root: string, file: string): Promise<
  { mime: string; data: Buffer } | { error: string }> {
  const abs = insideRoot(root, file);
  if (!abs) return { error: '路径越界' };
  const mime = PREVIEW_MIME[path.extname(abs).slice(1).toLowerCase()];
  if (!mime) return { error: '不支持的预览资源类型' };
  const real = await insideRootReal(root, file);
  if (!real) return { error: '路径越界' };
  let s;
  try { s = await stat(real); } catch { return { error: '文件不存在' }; }
  if (!s.isFile()) return { error: '不是文件' };
  if (s.size > MAX_PREVIEW_BYTES) return { error: '资源超过 32MB' };
  try { return { mime, data: await readFile(real) }; } catch { return { error: '读取失败' }; }
}

/**
 * 工作区内二进制只读接口：Markdown 里的图片 + IDE 里点开的图片/PDF 都走这里。
 * 返回原始字节 + 正确 MIME，浏览器自己渲染；路径仍限制在工作区内。
 */
export async function readWorkspaceImage(root: string, file: string): Promise<
  { mime: string; data: Buffer } | { error: string }> {
  const abs = insideRoot(root, file);
  if (!abs) return { error: '路径越界' };
  const mime = RAW_MIME[path.extname(abs).slice(1).toLowerCase()];
  if (!mime) return { error: '不是支持预览的格式' };
  const real = await insideRootReal(root, file);
  if (!real) return { error: '路径越界' };
  let s;
  try { s = await stat(real); } catch { return { error: '文件不存在' }; }
  if (!s.isFile()) return { error: '不是文件' };
  if (s.size > MAX_RAW_BYTES) return { error: '文件超过 64MB，浏览器无法预览' };
  try { return { mime, data: await readFile(real) }; } catch { return { error: '读取失败' }; }
}

/** 是否视频类二进制（路由据此走流式 Range 响应，而不是整读内存） */
export function isVideoFile(file: string): boolean {
  const mime = RAW_MIME[path.extname(file).slice(1).toLowerCase()];
  return !!mime && mime.startsWith('video/');
}

/**
 * 视频预览只做路径/类型/大小校验并返回元信息，字节由路由用 createReadStream 按 Range 切片读出。
 * 视频（录屏/渲染产物）动辄几百 MB，且浏览器（尤其 Safari）要求 206 分段响应才能边下边播、
 * 拖进度条——所以不能像图片那样 readFile 整读。流式读取不占进程内存，上限放宽到 2GB。
 */
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
export async function openWorkspaceVideo(root: string, file: string): Promise<
  { mime: string; size: number; abs: string } | { error: string }> {
  const abs = insideRoot(root, file);
  if (!abs) return { error: '路径越界' };
  const mime = RAW_MIME[path.extname(abs).slice(1).toLowerCase()];
  if (!mime || !mime.startsWith('video/')) return { error: '不是支持预览的格式' };
  const real = await insideRootReal(root, file);
  if (!real) return { error: '路径越界' };
  let s;
  try { s = await stat(real); } catch { return { error: '文件不存在' }; }
  if (!s.isFile()) return { error: '不是文件' };
  if (s.size > MAX_VIDEO_BYTES) return { error: '文件超过 2GB，浏览器无法预览' };
  return { mime, size: s.size, abs: real };
}

/** 解析 HTTP Range 头（bytes=a-b / bytes=a- / bytes=-n）。不合法或起点越界返回 null（含 0 字节文件，调用方回退整文件响应） */
export function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end: number;
  if (!m[1]) {
    // 尾部 N 字节（bytes=-n）：Safari 探测视频元数据常用
    const n = Number(m[2]);
    if (n <= 0) return null;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    if (start >= size) return null;
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  return { start, end: Math.max(start, end) };
}
// 给 IDE 文件树标 M/U/A 用。只跑 `git status`，不带任何写操作；
// 提交/推送仍只走 Agent 的 git_commit / git_push（后者强制授权），不在 IDE 里做一键按钮。
export interface GitStatusFile { path: string; status: string; staged: boolean; unstaged: boolean }
export interface GitStatusResult {
  repo: boolean;
  branch: string;
  ahead: number;
  behind: number;
  files: GitStatusFile[];
}

const execFileAsync = promisify(execFile);
const GIT_STATUS_TIMEOUT_MS = 8000;

/**
 * 解析 `git status --porcelain=v1 --branch -z`。
 * 用 -z 而不是按行切：重命名是 `R  新路径\0旧路径\0`，非 ASCII / 含空格路径也不会被引号转义。
 * toAbs 把「相对仓库根」的路径换成绝对路径——必须按文件树使用的根目录来拼，
 * 不能直接用 rev-parse 的物理路径：macOS 上 /tmp 是 /private/tmp 的软链，拼出来会和树里的路径对不上。
 */
export function parseGitStatusPorcelain(out: string, toAbs: (rel: string) => string): Omit<GitStatusResult, 'repo'> {
  const result = { branch: '', ahead: 0, behind: 0, files: [] as GitStatusFile[] };
  const parts = out.split('\0');
  let i = 0;
  for (; i < parts.length; i++) {
    const tok = parts[i];
    if (!tok) continue;
    if (!tok.startsWith('## ')) break;
    const header = tok.slice(3);
    result.branch = header.includes('...') ? header.slice(0, header.indexOf('...')) : header.replace(/ \[.*\]$/, '');
    // 同时领先又落后时格式是 "[ahead 2, behind 1]"，behind 前面没有左括号
    const ahead = /ahead (\d+)/.exec(header);
    const behind = /behind (\d+)/.exec(header);
    result.ahead = ahead ? Number(ahead[1]) : 0;
    result.behind = behind ? Number(behind[1]) : 0;
    i++;
    break;
  }
  for (; i < parts.length; i++) {
    // 每条是「XY␠路径」，XY 是暂存区/工作区两个状态位
    const tok = parts[i];
    if (tok.length < 4) continue;
    const x = tok[0];
    const y = tok[1];
    let rel = tok.slice(3);
    // 重命名/复制：条目本身是新路径，紧随其后的是原路径
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
    // 被忽略的文件（--ignored 才会出现）不标注
    if (x === '!' && y === '!') continue;
    // 未跟踪目录带尾斜杠：去掉后标在目录自身上
    if (rel.endsWith('/') || rel.endsWith('\\')) rel = rel.slice(0, -1);
    if (!rel) continue;
    // 未跟踪（??）两边都不算「有暂存/未暂存改动」，否则前端会把它当未暂存修改上色
    result.files.push({
      path: toAbs(rel),
      status: x + y,
      staged: x !== ' ' && x !== '?',
      unstaged: y !== ' ' && y !== '?',
    });
  }
  return result;
}

/** 工作区根目录的 Git 状态；不是仓库、git 不存在或超时都按「无标注」处理，不报错 */
export async function readGitStatus(root: string, expandUntracked = false): Promise<GitStatusResult> {
  const none: GitStatusResult = { repo: false, branch: '', ahead: 0, behind: 0, files: [] };
  if (!root) return none;
  const opts = { cwd: root, env: { ...buildShellEnv(), GIT_TERMINAL_PROMPT: '0' }, timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: 4e6 };
  try {
    const args = ['status', '--porcelain=v1', '--branch', '-z'];
    // 摘要按文件计数，不能把整个新目录当成一项；文件树沿用 Git 默认行为。
    if (expandUntracked) args.push('--untracked-files=all');
    const [status, toplevel, realRoot] = await Promise.all([
      execFileAsync('git', args, opts),
      execFileAsync('git', ['rev-parse', '--show-toplevel'], opts),
      realpath(root),
    ]);
    const top = toplevel.stdout.trim();
    if (!top) return none;
    // 工作区可能是仓库的子目录。git 给的路径相对「仓库根」，先还原成仓库根下的绝对位置，
    // 再换算成相对「工作区根」的位置接回去——这样得到的路径和文件树里的完全一致（保留传入根目录的写法）。
    // 落在工作区之外的改动和文件树无关，直接滤掉，免得把仓库其它目录的状态也送到前端。
    const topAbs = (rel: string) => path.resolve(top, rel);
    const parsed = parseGitStatusPorcelain(status.stdout, (rel) => path.resolve(root, path.relative(realRoot, topAbs(rel))));
    const inside = (abs: string) => {
      const rel = path.relative(root, abs);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    return { repo: true, ...parsed, files: parsed.files.filter((f) => inside(f.path)) };
  } catch {
    return none;
  }
}

export interface GitDiffFileSummary {
  path: string;
  relPath: string;
  name: string;
  code: string;
  added: number;
  removed: number;
}

export interface GitDiffSummaryResult {
  repo: boolean;
  branch: string;
  totalAdded: number;
  totalRemoved: number;
  files: GitDiffFileSummary[];
}

/** 解析 `git diff --numstat HEAD` 输出（按相对仓库根路径返回增删行数） */
export function parseGitNumstat(output: string): Map<string, { added: number; removed: number }> {
  const map = new Map<string, { added: number; removed: number }>();
  for (const raw of output.split(/\r?\n/)) {
    if (!raw) continue;
    const parts = raw.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? 0 : (Number.parseInt(parts[0], 10) || 0);
    const removed = parts[1] === '-' ? 0 : (Number.parseInt(parts[1], 10) || 0);
    const filePath = parts.slice(2).join('\t').trim();
    if (!filePath) continue;
    map.set(filePath, { added, removed });
  }
  return map;
}

/**
 * 对话底部 Git Diff 摘要卡片数据源：返回工作区未提交改动文件及增删行数。
 * 复用 readGitStatus 过滤工作区外路径，未跟踪文本文件统计总行数计为 added。
 */
export async function readGitDiffSummary(root: string): Promise<GitDiffSummaryResult> {
  const empty: GitDiffSummaryResult = { repo: false, branch: '', totalAdded: 0, totalRemoved: 0, files: [] };
  if (!root) return empty;
  const opts = { cwd: root, env: { ...buildShellEnv(), GIT_TERMINAL_PROMPT: '0' }, timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: 4e6 };
  try {
    const [status, numstatRes, toplevelRes, realRoot] = await Promise.all([
      readGitStatus(root, true),
      execFileAsync('git', ['-c', 'core.quotepath=false', 'diff', '--numstat', 'HEAD'], opts).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['rev-parse', '--show-toplevel'], opts),
      realpath(root),
    ]);
    if (!status.repo) return empty;
    const top = toplevelRes.stdout.trim();
    const numstat = parseGitNumstat(numstatRes.stdout);
    const files: GitDiffFileSummary[] = [];
    for (const f of status.files) {
      const relPath = path.relative(root, f.path).replace(/\\/g, '/');
      const realFile = path.resolve(realRoot, relPath);
      const relToTop = top ? path.relative(top, realFile).replace(/\\/g, '/') : relPath;
      const name = path.basename(f.path);
      const code = f.status || 'M';
      let statCounts = numstat.get(relToTop) ?? numstat.get(relPath);
      if (!statCounts && (code === '?' || code === 'A' || code === '??')) {
        try {
          const st = await lstat(f.path);
          if (st.isFile() && st.size <= 200_000) {
            const text = await readFile(f.path, 'utf8');
            if (!text.includes('\0')) {
              const lines = text ? text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0) : 0;
              statCounts = { added: Math.max(0, lines), removed: 0 };
            }
          }
        } catch { /* ignore */ }
      }
      files.push({
        path: f.path,
        relPath,
        name,
        code,
        added: statCounts?.added ?? 0,
        removed: statCounts?.removed ?? 0,
      });
    }
    const totalAdded = files.reduce((s, f) => s + f.added, 0);
    const totalRemoved = files.reduce((s, f) => s + f.removed, 0);
    return { repo: true, branch: status.branch, totalAdded, totalRemoved, files };
  } catch {
    return empty;
  }
}

/**
 * IDE 编辑器 Diff 视图的数据源：取文件在 git HEAD 里的原文，作为「整个文件未提交改动」的对比基准。
 * 对话里的 FileChangeCard 只能看单次 edit 的片段 diff，多轮编辑同一文件时拼不出全貌；
 * 这里统一以 HEAD 为基准——Agent 提交后的新一轮改动刚好就是本次会话改的东西。
 * 未跟踪/新建的文件 HEAD 里没有：found:false，前端用空原文展示（整篇按新增）。
 */
export async function readGitOriginal(root: string, file: string): Promise<{ repo: boolean; found: boolean; content: string } | { error: string }> {
  const abs = await insideRootReal(root, file);
  if (!abs) return { error: '路径越界' };
  const opts = { cwd: root, env: { ...buildShellEnv(), GIT_TERMINAL_PROMPT: '0' }, timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: 8e6 };
  try {
    const top = (await execFileAsync('git', ['rev-parse', '--show-toplevel'], opts)).stdout.trim();
    if (!top) return { repo: false, found: false, content: '' };
    // git show 的路径相对仓库根；工作区可能是仓库的子目录（与 readGitStatus 同一套换算）
    const rel = path.relative(top, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { repo: true, found: false, content: '' };
    try {
      const content = (await execFileAsync('git', ['show', `HEAD:${rel}`], opts)).stdout;
      return { repo: true, found: true, content };
    } catch {
      // HEAD 里没有这个文件：新文件或未跟踪。这是正常分支，不是错误
      return { repo: true, found: false, content: '' };
    }
  } catch {
    // 不是仓库 / git 不存在 / 超时：与 readGitStatus 一致按「无 git」处理
    return { repo: false, found: false, content: '' };
  }
}
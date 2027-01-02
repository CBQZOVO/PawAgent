/**
 * 文件预览共用工具：扩展名解析 / 图标配色 / 是否原生预览（图片/PDF）。
 * 从 highlight.ts 拆出来——那边只该管文件名，不该塞预览语义。
 */
export { extOf, fileHue } from './highlight';

/** 图片/PDF/视频：浏览器原生预览（跟后端 RAW_MIME 对齐） */
const RAW_PREVIEW_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif', 'pdf', 'mp4', 'm4v', 'webm', 'mov']);
export function isRawPreviewable(ext: string): boolean {
  return RAW_PREVIEW_EXT.has(ext.toLowerCase());
}

/** 视频：IDE 里用 <video> 播放（配合后端 /api/fs/raw 的流式 Range 支持，可拖进度条） */
const VIDEO_PREVIEW_EXT = new Set(['mp4', 'm4v', 'webm', 'mov']);
export function isVideoPreviewable(ext: string): boolean {
  return VIDEO_PREVIEW_EXT.has(ext.toLowerCase());
}

/** HTML：在内置浏览器里预览（不是浏览器原生的图片/PDF 预览） */
const HTML_PREVIEW_EXT = new Set(['html', 'htm']);
export function isHtmlPreviewable(ext: string): boolean {
  return HTML_PREVIEW_EXT.has(ext.toLowerCase());
}

/** 工作区绝对路径编码成 URL 段：base64url 不含 / 和 ?，能稳定放在路径里 */
function encodeWorkspaceRoot(root: string): string {
  const bytes = encodeURIComponent(root).replace(/%([0-9A-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)));
  return btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 解析 HTML 预览的 (root, 绝对文件路径)：
 * - 产物卡片/工具调用常给出相对工作区路径（如 `site/404.html`），必须先拼上会话工作区变成绝对路径，
 *   不能把相对目录 `site` 当成 root 编码进 `/api/fs/preview/<root>/...`（否则后端校验路径越界）。
 * - 绝对路径若在工作区内则用工作区作 root，若在工作区外则退回文件所在目录作 root，支持任意本机 HTML 预览。
 */
export function resolveHtmlPreviewTarget(file: string, workspace?: string | null): { root: string; file: string } | null {
  const raw = file.trim();
  if (!raw) return null;
  const isAbs = raw.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(raw);
  const ws = (workspace || '').trim().replace(/[\\/]+$/, '');
  let absFile = raw;
  if (!isAbs) {
    if (!ws) return null;
    const sep = ws.includes('\\') && !ws.includes('/') ? '\\' : '/';
    absFile = `${ws}${sep}${raw.replace(/^\.[\\/]/, '')}`;
  }
  const lastSep = Math.max(absFile.lastIndexOf('/'), absFile.lastIndexOf('\\'));
  if (lastSep < 0) return null;
  const dir = absFile.slice(0, lastSep || 1);
  const inWs = !!ws && (absFile.startsWith(`${ws}/`) || absFile.startsWith(`${ws}\\`));
  return { root: inWs ? ws : dir, file: absFile };
}

/**
 * HTML 预览 URL：走本地 HTTP 静态路由而不是 srcDoc。
 * 只有真实 URL 才能让 ./style.css、img/a.png 这类相对路径按文件所在目录解析。
 * tick 变更时追加参数，让内置浏览器刷新同一文件的新内容。
 */
export function buildHtmlPreviewUrl(root: string, file: string, tick = 0): string {
  const rel = file.startsWith(root + '/') || file.startsWith(root + '\\') ? file.slice(root.length + 1) : file;
  const relPath = rel.split(/[\\/]/).map(encodeURIComponent).join('/');
  const origin = typeof window === 'undefined' ? 'http://127.0.0.1:8787' : window.location.origin;
  const url = `${origin}/api/fs/preview/${encodeWorkspaceRoot(root)}/${relPath}`;
  return tick > 0 ? `${url}${url.includes('?') ? '&' : '?'}_paw=${tick}` : url;
}

/** 文件名/扩展名 → /icons/file-types/*.png 静态图标路径（未命中的扩展名返回 null，由调用方回退到彩色缩写徽章） */
const FILE_TYPE_ICON_MAP: Record<string, string> = {
  bat: 'bat', cmd: 'bat',
  bower: 'bower',
  c: 'c', h: 'c',
  conf: 'config', cfg: 'config', ini: 'config', toml: 'config', env: 'config', properties: 'config',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  cs: 'csharp', csharp: 'csharp',
  css: 'css',
  go: 'go',
  html: 'html', htm: 'html',
  jade: 'jade', pug: 'jade',
  java: 'java',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'json', json5: 'json',
  less: 'less',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  php: 'php',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  py: 'python', pyw: 'python', pyi: 'python',
  jsx: 'react', tsx: 'react',
  rb: 'ruby',
  sass: 'sass', scss: 'sass',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell',
  sql: 'sql',
  ts: 'typescript', mts: 'typescript', cts: 'typescript',
  vue: 'vue',
  xml: 'xml', svg: 'xml', xsd: 'xml', xsl: 'xml',
  yaml: 'yaml', yml: 'yaml',
  zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive', tgz: 'archive', bz2: 'archive', xz: 'archive', jar: 'archive', war: 'archive',
  eml: 'email', msg: 'email',
  xls: 'xls', xlsx: 'xlsx', xlsm: 'xlsx', csv: 'csv', et: 'et', ett: 'et',
  ofd: 'ofd',
  pdf: 'pdf',
  ppt: 'ppt', pptx: 'pptx', pps: 'pptx', ppsx: 'pptx', dps: 'wpp', dpt: 'wpp',
  doc: 'doc', docx: 'docx', rtf: 'wps', wps: 'wps', wpt: 'wps',
  txt: 'text', log: 'text',
  xmind: 'xmind',
  mp3: 'audio', wav: 'audio', m4a: 'audio', flac: 'audio', aac: 'audio', ogg: 'audio', opus: 'audio', wma: 'audio',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', ico: 'image', avif: 'image', tif: 'image', tiff: 'image',
};

export function fileIconSrc(nameOrExt: string): string | null {
  const lower = nameOrExt.toLowerCase();
  const base = lower.split(/[\\/]/).pop() || lower;
  if (base === 'bower.json' || base === '.bowerrc') return '/icons/file-types/bower.png';
  if (base === '.env' || base.startsWith('.env.')) return '/icons/file-types/config.png';
  const ext = base.includes('.') ? base.split('.').pop() || '' : base;
  const hit = FILE_TYPE_ICON_MAP[ext];
  return hit ? `/icons/file-types/${hit}.png` : null;
}

/**
 * 文件类型徽章：CodeBuddy 那种彩色小方块 + 类型缩写，用在 tab / 文件列表。
 * 配色取 Material Icon Theme 的经典色，一眼能认出语言。
 */
export function fileBadge(ext: string): { label: string; color: string } {
  const e = ext.toLowerCase();
  const table: Record<string, [string, string]> = {
    ts: ['TS', '#3178c6'], tsx: ['TS', '#3178c6'],
    js: ['JS', '#f0db4f'], jsx: ['JS', '#f0db4f'], mjs: ['JS', '#f0db4f'], cjs: ['JS', '#f0db4f'],
    py: ['Py', '#3572A5'],
    md: ['M↓', '#519aba'], markdown: ['M↓', '#519aba'],
    json: ['{}', '#cbcb41'], jsonc: ['{}', '#cbcb41'],
    yaml: ['Y', '#cb171e'], yml: ['Y', '#cb171e'], toml: ['T', '#9c4221'],
    sh: ['$_', '#89e051'], bash: ['$_', '#89e051'], zsh: ['$_', '#89e051'],
    html: ['<>', '#e34c26'], css: ['#', '#563d7c'], scss: ['S#', '#c6538c'],
    java: ['J', '#b07219'], kt: ['K', '#a97bff'], kts: ['K', '#a97bff'],
    go: ['Go', '#00ADD8'], rs: ['R', '#dea584'], c: ['C', '#555555'], cpp: ['C+', '#f34b7d'],
    sql: ['DB', '#e38c00'], xml: ['<>', '#e34c26'], svg: ['<>', '#ffb13b'],
    vue: ['V', '#41b883'], pdf: ['PDF', '#b30b00'],
    png: ['IMG', '#a074c4'], jpg: ['IMG', '#a074c4'], jpeg: ['IMG', '#a074c4'], gif: ['IMG', '#a074c4'], webp: ['IMG', '#a074c4'],
    lock: ['🔒', '#bbbbbb'], log: ['≡', '#aaaaaa'], txt: ['≡', '#87919e'],
  };
  const hit = table[e];
  if (hit) return { label: hit[0], color: hit[1] };
  return { label: (e.slice(0, 2) || '?').toUpperCase(), color: '#87919e' };
}

/** 徽章配色 + 前景文字色：浅底配深字，深底配白字（供 chip 缩写徽章复用） */
export function fileBadgeStyle(ext: string): { label: string; color: string; fg: string } {
  const b = fileBadge(ext);
  const r = parseInt(b.color.slice(1, 3), 16);
  const g = parseInt(b.color.slice(3, 5), 16);
  const bl = parseInt(b.color.slice(5, 7), 16);
  const fg = r * 0.299 + g * 0.587 + bl * 0.114 > 160 ? '#1f2328' : '#fff';
  return { ...b, fg };
}

/** 扩展名 → Monaco language id（同名的不用列）；跟 IdePanel 保持同一份映射 */
export const MONACO_LANG: Record<string, string> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  yml: 'yaml', xml: 'xml', svg: 'xml',
  c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp',
  cs: 'csharp', go: 'go', rs: 'rust', java: 'java', php: 'php', rb: 'ruby',
  kt: 'kotlin', kts: 'kotlin', swift: 'swift', sql: 'sql',
  ps1: 'powershell', bat: 'bat', dockerfile: 'dockerfile',
  txt: 'plaintext',
};

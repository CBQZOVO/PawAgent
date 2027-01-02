import { defaultSchema } from 'rehype-sanitize';
import { buildLocalImageUrl } from './read-image';

/**
 * Markdown 预览的 HTML 白名单。
 *
 * 基线是 GitHub 自己那套（hast-util-sanitize defaultSchema）：
 * script / on* 事件 / javascript: 协议一律清掉。
 * 在此之上补 GitHub README 的常见写法：div/p 居中、img 尺寸、figure 等。
 * 单独成模块是为了能脱离 React 直接跑管道测试。
 */
export const mdSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    // 放行 file:// 本地文件链接（Gemini/Agy 回复常用 [file](file:///abs/path#L10-L20)），
    // 点击时由应用内拦截并交给右侧文件预览面板打开；javascript:/data: 等危险协议仍被拦截
    href: [...new Set([...(defaultSchema.protocols?.href || ['http', 'https', 'mailto']), 'file'])],
    // 放行 file:// 本地图片协议：否则 rehype-sanitize 会直接剥掉 <img src="file:///...">，
    // 实际渲染前由 resolveMarkdownImageSrc 改写为受控的 /api/fs/raw 接口，绕过浏览器对 file:// 的安全拦截
    src: [...new Set([...(defaultSchema.protocols?.src || ['http', 'https']), 'file'])],
  },
  tagNames: [...(defaultSchema.tagNames || []), 'figure', 'figcaption', 'mark', 'abbr', 'center'],
  attributes: {
    ...defaultSchema.attributes,
    div: [...(defaultSchema.attributes?.div || []), 'align'],
    p: [...(defaultSchema.attributes?.p || []), 'align'],
    img: [...(defaultSchema.attributes?.img || []), 'width', 'height', 'loading', 'align'],
    a: [...(defaultSchema.attributes?.a || []), 'target', 'rel'],
    source: [...(defaultSchema.attributes?.source || []), 'src', 'type', 'media'],
    code: [...(defaultSchema.attributes?.code || []), ['className', /^language-./, 'math-inline', 'math-display']],
    span: [...(defaultSchema.attributes?.span || []), 'className'],
  },
};

const SAFE_URL_PROTOCOL_RE = /^(https?|ircs?|mailto|xmpp|file)$/i;

/**
 * react-markdown 默认的 urlTransform 只放行 http/https/irc/mailto/xmpp，
 * 会把 file:// 本地文件链接悄悄剥成空字符串 `href=""`（点击导致浏览器刷新当前页）。
 * 这里与 defaultUrlTransform 保持同构，额外放行 file: 协议；
 * javascript:/data:/vbscript: 等危险协议仍返回空字符串，并由 rehype-sanitize 双重拦截。
 */
export function mdUrlTransform(url: string): string {
  const value = (url ?? '').trim();
  const colon = value.indexOf(':');
  const questionMark = value.indexOf('?');
  const numberSign = value.indexOf('#');
  const slash = value.indexOf('/');
  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign) ||
    SAFE_URL_PROTOCOL_RE.test(value.slice(0, colon))
  ) {
    return value;
  }
  return '';
}

const OS_ABS_PREFIX_RE = /^\/(?:Users|home|tmp|var|private|Volumes|opt|mnt|root)\//;

function normalizeAbsPath(raw: string): string {
  const norm = raw.replace(/\\/g, '/');
  const drive = /^[a-zA-Z]:/.exec(norm)?.[0] || '';
  const rest = drive ? norm.slice(drive.length) : norm;
  const leadingSlash = rest.startsWith('/');
  const stack: string[] = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return `${drive}${leadingSlash ? '/' : ''}${stack.join('/')}`;
}

function safeDecodeUriPath(raw: string): string {
  const withoutQueryOrHash = raw.replace(/[?#].*$/, '');
  try {
    return decodeURIComponent(withoutQueryOrHash);
  } catch {
    return withoutQueryOrHash;
  }
}

/**
 * 右侧面板 MarkdownPreview 的图片资源路径解析：
 * - 远程 URL / data / blob / 协议相对 URL / 已指向 /api/ 的地址原样透传；
 * - file:// 与本机绝对路径（含跨工作区与 Windows 盘符）走 buildLocalImageUrl；
 * - 仓库根相对路径（如 /assets/logo.png）去掉前导斜杠交给当前 root，避免服务端 path.resolve 判定越界；
 * - 相对当前 Markdown 文件的路径先解码 %XX 与去掉 ?/#，再按文件所在目录拼接（跨工作区或无工作区时自动回退到图片真实目录）。
 */
export function resolveWorkspaceSrc(src: string | undefined, root: string, filePath: string): string | undefined {
  if (!src) return undefined;
  const trimmed = src.trim();
  if (!trimmed) return undefined;
  if (/^(https?:|data:|blob:|\/\/)/i.test(trimmed) || trimmed.startsWith('/api/')) return trimmed;

  if (/^file:\/\//i.test(trimmed)) {
    const raw = trimmed.replace(/^file:\/\/(?:localhost)?/i, '');
    const decoded = safeDecodeUriPath(raw);
    const localPath = /^\/[a-zA-Z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
    return buildLocalImageUrl(localPath) || undefined;
  }

  // Windows 盘符绝对路径（C:\... 或 C:/...）
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return buildLocalImageUrl(safeDecodeUriPath(trimmed)) || undefined;
  }

  const normRoot = root.trim().replace(/\\/g, '/').replace(/\/+$/, '');

  // 以 / 开头：区分本机绝对路径（如 /Users/...）与仓库根相对路径（如 /assets/logo.png）
  if (trimmed.startsWith('/')) {
    const decoded = safeDecodeUriPath(trimmed);
    if (!normRoot || decoded.startsWith(`${normRoot}/`) || OS_ABS_PREFIX_RE.test(decoded)) {
      return buildLocalImageUrl(normalizeAbsPath(decoded)) || undefined;
    }
    const repoRel = decoded.replace(/^\/+/, '');
    if (!repoRel) return undefined;
    return `/api/fs/raw?root=${encodeURIComponent(root)}&path=${encodeURIComponent(repoRel)}`;
  }

  const decodedRel = safeDecodeUriPath(trimmed).replace(/\\/g, '/');
  const normFile = filePath.replace(/\\/g, '/');
  const baseDir = normFile.includes('/') ? normFile.slice(0, normFile.lastIndexOf('/')) : '';
  const joined = [baseDir, decodedRel].filter(Boolean).join('/');
  const joinedIsAbs = joined.startsWith('/') || /^[a-zA-Z]:\//.test(joined);

  // 当前 Markdown 文件本身位于工作区外，或会话未绑定工作区时，按解析后的真实绝对路径构造 /api/fs/raw
  if (joinedIsAbs && (!normRoot || (!joined.startsWith(`${normRoot}/`) && joined !== normRoot))) {
    return buildLocalImageUrl(normalizeAbsPath(joined)) || undefined;
  }

  if (!normRoot) return trimmed;
  return `/api/fs/raw?root=${encodeURIComponent(root)}&path=${encodeURIComponent(joined)}`;
}

/**
 * 聊天 Markdown 中的本地图片地址（file:///...、file://localhost/...、绝对路径或工作区相对路径）
 * → 服务端只读图片接口 /api/fs/raw?root=<dir>&path=<name>。
 * 为什么必须改写：Paw Web/Electron 运行在 http://127.0.0.1 下，浏览器会拦截直接加载 file:// 图片，
 * 裸绝对路径（/Users/.../a.png）与工作区相对路径（Avatars/.../a.png）都会被当成站点根路径导致 404 裂图。
 */
export function resolveMarkdownImageSrc(src: string | undefined, workspace?: string | null): string | undefined {
  if (!src) return undefined;
  const trimmed = src.trim();
  if (!trimmed) return undefined;
  // 远程 URL、data/blob、协议相对 URL（//cdn...）及已指向 /api/ 的接口原样透传
  if (/^(https?:|data:|blob:|\/\/)/i.test(trimmed) || trimmed.startsWith('/api/')) return trimmed;

  let localPath = '';
  if (/^file:\/\//i.test(trimmed)) {
    const raw = trimmed.replace(/^file:\/\/(?:localhost)?/i, '');
    const decoded = safeDecodeUriPath(raw);
    // 兼容 Windows file:///C:/path/to/img.png
    localPath = /^\/[a-zA-Z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
  } else if (trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    localPath = safeDecodeUriPath(trimmed);
  }

  if (localPath) {
    return buildLocalImageUrl(localPath) || undefined;
  }

  // 工作区相对路径（排除其他 URI scheme）：在提供 workspace 时交给 /api/fs/raw（服务端校验不越界）
  if (workspace?.trim() && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    const rel = safeDecodeUriPath(trimmed);
    return buildLocalImageUrl(rel, workspace) || trimmed;
  }
  return trimmed;
}
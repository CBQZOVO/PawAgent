/**
 * 文件 / 文件夹路径与引用格式化（对齐 IntelliJ IDEA 的 Copy Path/Reference）。
 * 纯函数实现，供文件树右键菜单、标签页右键菜单与单元测试共用。
 */

export interface EntryPathFormats {
  /** 完整绝对路径（Absolute Path） */
  absolute: string;
  /** 相对工作区路径（Path From Content Root，统一用 / 分隔） */
  relative: string;
  /** 相对源码根 / 资源根路径（Path From Source Root，如 com/foo/Bar.java 或 mapper/a.xml） */
  sourceRootRelative?: string;
  /** Java/JVM 包路径（仅位于 src/(main|test)?/(java|kotlin|groovy|scala)/ 下且包段合法时返回，如 com.foo.bar） */
  javaPackage?: string;
  /** Java/JVM 完整限定类名（Qualified Name / Reference，如 com.foo.bar.OrderService） */
  javaFqn?: string;
  /** Java import 语句（如 import com.foo.bar.OrderService;） */
  javaImport?: string;
  /** 文件名或文件夹名（File Name） */
  name: string;
  /** 不含扩展名的文件名（仅普通带后缀文件返回，忽略 .gitignore 等点文件） */
  stem?: string;
  /** POSIX 风格绝对路径（仅 Windows 路径含反斜杠时与 absolute 不同） */
  posixAbsolute?: string;
  /** file:// URI */
  fileUri: string;
}

const JVM_CLASS_EXT = /\.(java|kt|kts|groovy|scala)$/i;
const JAVA_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** 统一去掉末尾路径分隔符（保留根 `/` 或 `C:/`） */
function stripTrailingSep(p: string): string {
  if (/^[A-Za-z]:[\\/]+$/.test(p)) return p.slice(0, 3);
  if (/^[\\/]+$/.test(p)) return p[0];
  return p.replace(/[\\/]+$/, '');
}

/** 转为 / 分隔路径 */
function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** 计算相对工作区路径（统一用 /）；不在工作区内时退回规范化后的原路径 */
export function relativeFromWorkspace(root: string, abs: string): string {
  const cleanRoot = stripTrailingSep(root);
  const cleanAbs = stripTrailingSep(abs);
  const rootPosix = toPosix(cleanRoot);
  const absPosix = toPosix(cleanAbs);
  if (absPosix === rootPosix) return '.';
  const prefix = rootPosix.endsWith('/') ? rootPosix : `${rootPosix}/`;
  if (absPosix.startsWith(prefix)) return absPosix.slice(prefix.length);
  return absPosix;
}

function toFileUri(abs: string): string {
  const posix = toPosix(abs);
  const encoded = posix
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  if (/^[A-Za-z]:\//.test(encoded)) return `file:///${encoded}`;
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

/**
 * 提取源码根相对路径：
 * 1. 优先匹配 Java/JVM 标准源码根与资源根：src/(main|test)/(java|kotlin|groovy|scala|resources?)、src/java、src/resources?
 * 2. 否则兜底匹配通用项目的 src/ 根目录（如 web/src/components/App.tsx -> components/App.tsx）
 */
function extractSourceRoot(relPosix: string): { subPath: string; isJvmCodeRoot: boolean } | null {
  const jvmMatch = /(?:^|\/)src\/(?:(?:main|test)\/)?(?:java|kotlin|groovy|scala)\/(.+)$/i.exec(relPosix);
  if (jvmMatch) return { subPath: jvmMatch[1], isJvmCodeRoot: true };

  const resMatch = /(?:^|\/)src\/(?:(?:main|test)\/)?resources?\/(.+)$/i.exec(relPosix);
  if (resMatch) return { subPath: resMatch[1], isJvmCodeRoot: false };

  const genericSrc = /(?:^|\/)src\/(.+)$/i.exec(relPosix);
  if (genericSrc) {
    // 跳过标准 JVM 源码容器目录本身（src/main、src/main/java、src/test/resources 等）
    if (/^(?:(?:main|test)(?:\/(?:java|kotlin|groovy|scala|resources?))?|java|kotlin|groovy|scala|resources?)$/i.test(genericSrc[1])) {
      return null;
    }
    return { subPath: genericSrc[1], isJvmCodeRoot: false };
  }

  return null;
}

export function buildEntryPathFormats(root: string, absPath: string, isDir: boolean): EntryPathFormats {
  const absolute = stripTrailingSep(absPath);
  const relative = relativeFromWorkspace(root, absolute);
  const posix = toPosix(absolute);
  const name = posix.split('/').filter(Boolean).pop() || absolute;

  let stem: string | undefined;
  if (!isDir) {
    const dot = name.lastIndexOf('.');
    if (dot > 0) stem = name.slice(0, dot);
  }

  const srcRoot = extractSourceRoot(relative);
  const sourceRootRelative = srcRoot?.subPath;

  let javaPackage: string | undefined;
  let javaFqn: string | undefined;
  let javaImport: string | undefined;

  if (srcRoot?.isJvmCodeRoot) {
    const segments = srcRoot.subPath.split('/').filter(Boolean);
    const pkgSegments = isDir ? segments : segments.slice(0, -1);
    if (pkgSegments.length > 0 && pkgSegments.every((s) => JAVA_IDENT.test(s))) {
      javaPackage = pkgSegments.join('.');
    }
    if (!isDir && JVM_CLASS_EXT.test(name) && stem && JAVA_IDENT.test(stem)) {
      javaFqn = javaPackage ? `${javaPackage}.${stem}` : stem;
      if (javaPackage) javaImport = `import ${javaFqn};`;
    }
  }

  return {
    absolute,
    relative,
    ...(sourceRootRelative ? { sourceRootRelative } : {}),
    ...(javaPackage ? { javaPackage } : {}),
    ...(javaFqn ? { javaFqn } : {}),
    ...(javaImport ? { javaImport } : {}),
    name,
    ...(stem ? { stem } : {}),
    ...(posix !== absolute ? { posixAbsolute: posix } : {}),
    fileUri: toFileUri(absolute),
  };
}

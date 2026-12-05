/**
 * list_dir / search_file 输出解析器：
 * 将满屏重复的绝对路径拆成「公共目录 + 文件名 + 友好体积」，便于卡片结构化展示。
 */
import { shortenDirPath } from './search-content.js';

export interface FileListEntry {
  fullPath: string;
  name: string;
  dirDisplay: string;
  isDir: boolean;
  sizeBytes?: number;
  sizeLabel?: string;
}

export interface FileListParsed {
  kind: 'list_dir' | 'search_file';
  rootDisplay: string;
  entries: FileListEntry[];
  dirCount: number;
  fileCount: number;
  truncatedNote?: string;
}

const SIZE_SUFFIX_RE = /^(.+?)\s+\((\d+)B\)$/;
const TRUNCATED_RE = /^…\s*(?:共|命中超过)/;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function splitEntryPath(rawPath: string): { dir: string; name: string } {
  const norm = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  if (idx < 0) return { dir: '', name: norm };
  return { dir: norm.slice(0, idx), name: norm.slice(idx + 1) || norm };
}

function commonPrefix(dirs: string[]): string {
  if (dirs.length === 0) return '';
  if (dirs.length === 1) return dirs[0];
  const split = dirs.map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '').split('/'));
  const first = split[0];
  let len = 0;
  while (len < first.length && split.every((s) => s[len] === first[len])) len++;
  return len > 1 ? first.slice(0, len).join('/') : '';
}

/** 解析 list_dir / search_file 文本输出；空目录或无命中提示时返回 null */
export function parseFileListOutput(
  kind: 'list_dir' | 'search_file',
  text: string,
  rootArg?: string,
): FileListParsed | null {
  if (!text || !text.trim()) return null;
  const rawLines = text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length) return null;

  // 提示性文案直接回退纯文本
  if (rawLines.length === 1 && (/^（空目录）/.test(rawLines[0]) || /^没有匹配的文件/.test(rawLines[0]) || /^路径不存在/.test(rawLines[0]))) {
    return null;
  }

  let truncatedNote: string | undefined;
  const parsedRaw: Array<{ fullPath: string; dir: string; name: string; isDir: boolean; sizeBytes?: number }> = [];

  for (const line of rawLines) {
    if (TRUNCATED_RE.test(line)) {
      truncatedNote = line;
      continue;
    }
    if (kind === 'list_dir') {
      if (line.endsWith('/')) {
        const fullPath = line.slice(0, -1);
        const { dir, name } = splitEntryPath(fullPath);
        parsedRaw.push({ fullPath, dir, name, isDir: true });
        continue;
      }
      const sizeM = SIZE_SUFFIX_RE.exec(line);
      if (sizeM) {
        const fullPath = sizeM[1];
        const sizeBytes = Number(sizeM[2]);
        const { dir, name } = splitEntryPath(fullPath);
        parsedRaw.push({ fullPath, dir, name, isDir: false, sizeBytes });
        continue;
      }
    }
    // 路径行（至少含路径分隔符或文件名）
    if (line.includes('/') || line.includes('\\') || /^[.\w-]+$/.test(line)) {
      const isDir = line.endsWith('/');
      const fullPath = isDir ? line.slice(0, -1) : line;
      const { dir, name } = splitEntryPath(fullPath);
      parsedRaw.push({ fullPath, dir, name, isDir });
    }
  }

  if (!parsedRaw.length) return null;

  const uniqueDirs = Array.from(new Set(parsedRaw.map((e) => e.dir).filter(Boolean)));
  const normRoot = rootArg ? rootArg.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const allUnderRoot = !!normRoot && parsedRaw.every((e) => e.dir === normRoot || e.dir.startsWith(normRoot + '/'));
  const baseDir = allUnderRoot ? normRoot : commonPrefix(uniqueDirs);

  // list_dir 默认目录在前、文件在后，各自按名称排序
  if (kind === 'list_dir') {
    parsedRaw.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  let dirCount = 0;
  let fileCount = 0;
  const entries: FileListEntry[] = parsedRaw.map((e) => {
    if (e.isDir) dirCount++;
    else fileCount++;
    const relDir = kind === 'list_dir' ? '' : shortenDirPath(e.dir, baseDir);
    return {
      fullPath: e.fullPath,
      name: e.name,
      dirDisplay: relDir === '.' ? '' : relDir,
      isDir: e.isDir,
      sizeBytes: e.sizeBytes,
      sizeLabel: e.sizeBytes !== undefined ? formatBytes(e.sizeBytes) : undefined,
    };
  });

  return {
    kind,
    rootDisplay: shortenDirPath(baseDir || normRoot),
    entries,
    dirCount,
    fileCount,
    truncatedNote,
  };
}

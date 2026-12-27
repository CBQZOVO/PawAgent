// 文件写入/编辑/批量编辑/删除工具：write_file / edit_file / multi_edit / delete_file。
// 让 Agent 改代码不用整文件重写或写临时 Python 脚本做多处替换（省 token、原子性更高），删除走废纸篓可恢复。
import { copyFile, readFile, writeFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { ToolSchema } from '@paw/shared';
import { resolveToolPath } from '../workspace.js';
import {
  adaptReplacementForMatch,
  findEditMatch,
  STRATEGY_LABELS,
} from './edit-matchers.js';

const MAX_EDIT_BYTES = 5 * 1024 * 1024; // 超过 5MB 不做文本编辑（多半是数据/产物）
const MAX_MULTI_EDITS = 30;

export const EDIT_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'write_file',
    description: 'Create a new file or fully overwrite an existing one. Parent directories are created automatically. For small changes to an existing file prefer edit_file / multi_edit (cheaper and safer). Absolute path, or relative to workspace root.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (absolute, or relative to workspace root)' },
        content: { type: 'string', description: 'Full file content to write' },
        summary: { type: 'string', description: '用简体中文简述要写什么文件，20字以内' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Surgical find-and-replace edit on an existing file. old_string must match EXACTLY (including whitespace/indentation) and be unique unless replace_all=true. For multiple edits in the same file, prefer multi_edit (atomic, one round). If old_string is not found, the error includes the closest matching lines so you can fix whitespace/context immediately.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (absolute, or relative to workspace root)' },
        old_string: { type: 'string', description: 'Exact text to replace (copy from read_file output, keep indentation)' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false; then old_string must be unique)' },
        summary: { type: 'string', description: '用简体中文简述本次修改，20字以内' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'multi_edit',
    description: 'Apply multiple sequential find-and-replace edits to a single file atomically in one call (instead of multiple edit_file calls or writing a Python script). All edits are validated in memory before writing; if any edit fails, the file is left untouched and the failing edit index with closest matching lines is reported.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (absolute, or relative to workspace root)' },
        edits: {
          type: 'array',
          description: 'Ordered list of {old_string, new_string, replace_all?} edits applied sequentially (max 30)',
          items: {
            type: 'object',
            properties: {
              old_string: { type: 'string', description: 'Exact text to find (non-empty)' },
              new_string: { type: 'string', description: 'Replacement text' },
              replace_all: { type: 'boolean', description: 'Replace all occurrences for this hunk (default false)' },
            },
            required: ['old_string', 'new_string'],
          },
        },
        summary: { type: 'string', description: '用简体中文简述本次批量修改，20字以内' },
      },
      required: ['path', 'edits'],
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file safely: it is moved to a trash folder (~/.paw-trash) instead of being destroyed, so it can be restored. Refuses directories. Absolute path, or relative to workspace root.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to delete (absolute, or relative to workspace root)' },
        summary: { type: 'string', description: '用简体中文简述要删什么，20字以内' },
      },
      required: ['path'],
    },
  },
];

export const EDIT_TOOL_NAMES = new Set(['write_file', 'edit_file', 'multi_edit', 'delete_file']);

/** 当精确匹配失败时，扫描文件定位最接近的候选行及上下文（帮助模型一眼看出缩进/文字差异，省掉一次重读） */
export function findClosestMatchHint(text: string, oldStr: string): string {
  const fileLines = text.replace(/\r\n/g, '\n').split('\n');
  const queryLines = oldStr.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!queryLines.length || !fileLines.length) return '';

  // 1. 先检查是否仅差缩进或空白（最常见失败原因）
  const anchor = queryLines[0];
  for (let i = 0; i < fileLines.length; i++) {
    if (fileLines[i].trim() !== anchor) continue;
    let allTrimMatch = true;
    for (let k = 1; k < queryLines.length; k++) {
      if ((fileLines[i + k]?.trim() ?? '') !== queryLines[k]) { allTrimMatch = false; break; }
    }
    if (allTrimMatch) {
      const start = Math.max(0, i);
      const end = Math.min(fileLines.length, i + Math.min(queryLines.length, 6));
      const excerpt = fileLines.slice(start, end).map((l, idx) => `  ${start + idx + 1}\t${l}`).join('\n');
      return `\n最接近的位置（第 ${start + 1} 行，疑似缩进/空白差异）：\n${excerpt}`;
    }
  }

  // 2. 退回按最长非空行做子串/词元重合打分，找出最相近的 1 处上下文
  const keyLine = [...queryLines].sort((a, b) => b.length - a.length)[0];
  const tokens = keyLine.split(/[^A-Za-z0-9_\u4e00-\u9fff]+/).filter((t) => t.length >= 2);
  if (!tokens.length) return '';
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < fileLines.length; i++) {
    const fl = fileLines[i];
    if (!fl.trim()) continue;
    let score = 0;
    if (fl.includes(keyLine.slice(0, Math.min(24, keyLine.length)))) score += 3;
    for (const t of tokens) {
      if (fl.includes(t)) score += 1;
    }
    const ratio = score / (tokens.length + 3);
    if (score >= 2 && ratio > bestScore) {
      bestScore = ratio;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return '';
  const start = Math.max(0, bestIdx - 1);
  const end = Math.min(fileLines.length, bestIdx + 4);
  const excerpt = fileLines.slice(start, end).map((l, idx) => `  ${start + idx + 1}\t${l}`).join('\n');
  return `\n最接近的候选片段（第 ${bestIdx + 1} 行附近）：\n${excerpt}`;
}

/** 单次文本替换核心（供 edit_file 与 multi_edit 共用，兼容 CRLF 自动对齐与 8 级渐进模糊匹配） */
function applySingleEdit(
  text: string,
  oldStr: string,
  newStr: string,
  replaceAll: boolean,
  labelPrefix = '',
): { next: string; summary: string } {
  if (!oldStr) throw new Error(`${labelPrefix}old_string 不能为空`);
  if (oldStr === newStr) throw new Error(`${labelPrefix}old_string 和 new_string 相同，无需修改`);

  const hasCrlf = text.includes('\r\n');
  const normText = hasCrlf ? text.replace(/\r\n/g, '\n') : text;
  const normOld = oldStr.replace(/\r\n/g, '\n');
  const normNew = newStr.replace(/\r\n/g, '\n');

  const matched = findEditMatch({ content: normText, search: normOld, replaceAll });
  if (matched.status === 'not_found') {
    const hint = findClosestMatchHint(text, oldStr);
    throw new Error(`${labelPrefix}old_string 在文件里找不到。请先 read_file 拿到最新内容，逐字符复制（含缩进/空白）再试${hint}`);
  }
  if (matched.status === 'ambiguous') {
    throw new Error(`${labelPrefix}old_string 经${STRATEGY_LABELS[matched.strategy]}命中 ${matched.candidateCount} 处不同片段，不唯一。请加更多上下文让它唯一`);
  }
  if (matched.candidateCount > 1 && !replaceAll) {
    throw new Error(`${labelPrefix}old_string 出现 ${matched.candidateCount} 次，不唯一。加更多上下文让它唯一，或设 replace_all=true`);
  }

  const adaptedNew = adaptReplacementForMatch(matched.strategy, normOld, matched.actualString, normNew);
  if (adaptedNew === matched.actualString) {
    throw new Error(`${labelPrefix}old_string 和 new_string 相同，无需修改`);
  }

  // 若原文件为 CRLF，把替换片段还原为 CRLF 以保持行尾风格一致
  const targetOld = hasCrlf ? matched.actualString.replace(/\n/g, '\r\n') : matched.actualString;
  const targetNew = hasCrlf ? adaptedNew.replace(/\n/g, '\r\n') : adaptedNew;
  const count = text.split(targetOld).length - 1;
  if (count === 0) {
    // 混合换行符文件的兜底：直接在归一化文本上替换
    const idx = normText.indexOf(matched.actualString);
    const line = normText.slice(0, idx).split('\n').length;
    const removed = matched.actualString.split('\n').length;
    const added = adaptedNew.split('\n').length;
    const next = replaceAll
      ? normText.split(matched.actualString).join(adaptedNew)
      : normText.replace(matched.actualString, adaptedNew);
    const appliedCount = replaceAll ? matched.candidateCount : 1;
    const strategyNote = matched.strategy === 'exact' ? '' : `，经${STRATEGY_LABELS[matched.strategy]}`;
    return {
      next,
      summary: `已替换 ${appliedCount} 处（第 ${line} 行起，-${removed} 行 / +${added} 行${strategyNote}）`,
    };
  }
  const idx = text.indexOf(targetOld);
  const line = text.slice(0, idx).split('\n').length;
  const removed = targetOld.split('\n').length;
  const added = targetNew.split('\n').length;
  const next = replaceAll ? text.split(targetOld).join(targetNew) : text.replace(targetOld, targetNew);
  const appliedCount = replaceAll ? count : 1;
  const strategyNote = matched.strategy === 'exact' ? '' : `，经${STRATEGY_LABELS[matched.strategy]}`;
  return {
    next,
    summary: `已替换 ${appliedCount} 处（第 ${line} 行起，-${removed} 行 / +${added} 行${strategyNote}）`,
  };
}

async function writeFileTool(p: string, content: string): Promise<string> {
  await mkdir(path.dirname(p), { recursive: true });
  let existed = false;
  let oldBytes = 0;
  try { const s = await stat(p); existed = true; oldBytes = s.size; } catch { /* 新文件 */ }
  await writeFile(p, content, 'utf-8');
  const bytes = Buffer.byteLength(content, 'utf-8');
  return existed
    ? `已覆写 ${p}（${oldBytes}B → ${bytes}B，${content.split('\n').length} 行）`
    : `已创建 ${p}（${bytes}B，${content.split('\n').length} 行）`;
}

async function editFileTool(p: string, oldStr: string, newStr: string, replaceAll: boolean): Promise<string> {
  const s = await stat(p).catch(() => null);
  if (!s) throw new Error(`文件不存在: ${p}（新建文件请用 write_file）`);
  if (s.size > MAX_EDIT_BYTES) throw new Error('文件超过 5MB，不做文本编辑');
  const text = await readFile(p, 'utf-8');
  const { next, summary } = applySingleEdit(text, oldStr, newStr, replaceAll);
  await writeFile(p, next, 'utf-8');
  return `${p}: ${summary}`;
}

interface MultiEditHunk {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

async function multiEditTool(p: string, rawEdits: unknown): Promise<string> {
  if (!Array.isArray(rawEdits) || !rawEdits.length) {
    throw new Error('缺少 edits 参数：请提供非空的编辑列表 [{old_string, new_string, replace_all?}]');
  }
  if (rawEdits.length > MAX_MULTI_EDITS) {
    throw new Error(`单次 multi_edit 最多支持 ${MAX_MULTI_EDITS} 处修改（当前 ${rawEdits.length} 处）`);
  }
  const s = await stat(p).catch(() => null);
  if (!s) throw new Error(`文件不存在: ${p}（新建文件请用 write_file）`);
  if (s.size > MAX_EDIT_BYTES) throw new Error('文件超过 5MB，不做文本编辑');

  const hunks: MultiEditHunk[] = rawEdits.map((item, i) => {
    if (!item || typeof item !== 'object') throw new Error(`第 ${i + 1} 处编辑不是合法对象`);
    const r = item as Record<string, unknown>;
    if (typeof r.old_string !== 'string' || !r.old_string) {
      throw new Error(`第 ${i + 1} 处编辑缺少非空 old_string`);
    }
    if (typeof r.new_string !== 'string') {
      throw new Error(`第 ${i + 1} 处编辑缺少字符串类型 new_string`);
    }
    return { old_string: r.old_string, new_string: r.new_string, replace_all: r.replace_all === true };
  });

  // 全量在内存顺序应用，任一实质性 hunk 失败则整次中止、磁盘文件保持原样；
  // 若单条 hunk 恰好 old_string === new_string（无变化）且原文在文件中存在，记为跳过而不连累同批其余有效编辑。
  let current = await readFile(p, 'utf-8');
  const summaries: string[] = [];
  let appliedHunks = 0;
  let skippedNoop = 0;
  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    const labelPrefix = `第 ${i + 1}/${hunks.length} 处编辑失败：`;
    const normOld = h.old_string.replace(/\r\n/g, '\n');
    const normNew = h.new_string.replace(/\r\n/g, '\n');
    if (normOld === normNew) {
      const normCurrent = current.includes('\r\n') ? current.replace(/\r\n/g, '\n') : current;
      const check = findEditMatch({ content: normCurrent, search: normOld, replaceAll: h.replace_all === true });
      if (check.status === 'not_found') {
        const hint = findClosestMatchHint(current, h.old_string);
        throw new Error(`${labelPrefix}old_string 在文件里找不到。请先 read_file 拿到最新内容，逐字符复制（含缩进/空白）再试${hint}`);
      }
      skippedNoop++;
      summaries.push(`#${i + 1} 无变化，已跳过`);
      continue;
    }
    const res = applySingleEdit(current, h.old_string, h.new_string, h.replace_all === true, labelPrefix);
    current = res.next;
    appliedHunks++;
    summaries.push(`#${i + 1} ${res.summary}`);
  }
  if (appliedHunks === 0) {
    throw new Error('所有编辑项的 old_string 和 new_string 均相同，无需修改');
  }
  await writeFile(p, current, 'utf-8');
  const header = skippedNoop > 0
    ? `${p}: 已原子完成 ${appliedHunks} 处编辑（跳过 ${skippedNoop} 处无变化项）`
    : `${p}: 已原子完成 ${hunks.length} 处编辑`;
  return `${header}\n${summaries.join('\n')}`;
}

/** 删除 = 移进 ~/.paw-trash（保留原目录结构 + 时间戳防重名），可人工恢复 */
async function deleteFileTool(p: string): Promise<string> {
  const s = await stat(p).catch(() => null);
  if (!s) throw new Error(`文件不存在: ${p}`);
  if (s.isDirectory()) throw new Error('delete_file 只删文件，不删目录（目录请用 run_command 谨慎处理）');
  const trashRoot = path.join(os.homedir(), '.paw-trash');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // 去掉开头的 / 或 Windows 盘符冒号（如 C:\foo → C/foo），保留目录层级以便人工恢复
  const rel = p.replace(/^([a-zA-Z]):[\\/]+/, '$1/').replace(/^[\\/]+/, '');
  const dest = path.join(trashRoot, stamp, rel);
  await mkdir(path.dirname(dest), { recursive: true });
  try {
    await rename(p, dest);
  } catch (e) {
    // 跨盘符（如 Windows D:\ → C:\Users\...\.paw-trash）时 rename 会报 EXDEV，回退复制+删除
    if ((e as NodeJS.ErrnoException)?.code === 'EXDEV') {
      await copyFile(p, dest);
      await unlink(p);
    } else {
      throw e;
    }
  }
  return `已删除 ${p}（移入废纸篓 ${dest}，可恢复）`;
}

export async function executeEditTool(name: string, args: Record<string, unknown>, root?: string | null): Promise<string> {
  // 必填参数缺失直接报错。不能兜底成空串：write_file 缺 content 会把已有文件清空、
  // edit_file 缺 old_string 配 replace_all 会把 new_string 插进每个字符之间——
  // 而且都回「成功」，模型以为改好了（假成功最难纠正）。
  if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('缺少 path 参数：请传入要操作的文件路径（绝对路径，或相对工作区根目录）');
  const p = await resolveToolPath(args.path, root);
  if (name === 'write_file') {
    if (typeof args.content !== 'string') throw new Error('缺少 content 参数：write_file 需要完整的文件内容。只想改一部分请用 edit_file');
    return writeFileTool(p, args.content);
  }
  if (name === 'edit_file') {
    if (typeof args.old_string !== 'string' || !args.old_string) throw new Error('缺少 old_string 参数：需要被替换的原文，不能为空（先用 read_file 拿到最新内容再逐字符复制）');
    return editFileTool(p, args.old_string, String(args.new_string ?? ''), args.replace_all === true);
  }
  if (name === 'multi_edit') {
    return multiEditTool(p, args.edits);
  }
  if (name === 'delete_file') return deleteFileTool(p);
  throw new Error(`Unknown edit tool: ${name}`);
}

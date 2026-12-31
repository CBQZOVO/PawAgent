import { toolStepSummary, type ContentBlock, type ToolCallBlock } from '@paw/shared';
import { containsMermaidBlock } from './markdown-mermaid';
import { parseCliFixedTable } from './extra-cards';

export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s ? `${m}m${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h${rm}m` : `${h}h`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 格式化消息具体时刻：当天显示 HH:mm，跨天显示 YYYY-MM-DD HH:mm */
export function formatMessageTime(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const cur = new Date(now);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = d.getFullYear() === cur.getFullYear()
    && d.getMonth() === cur.getMonth()
    && d.getDate() === cur.getDate();
  if (sameDay) return hm;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

/** 完整时刻（悬停提示用）：YYYY-MM-DD HH:mm:ss */
export function formatMessageTimeFull(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 纯探查类工具：只读、无副作用 */
export const PROBE_TOOLS = new Set([
  'read_file', 'list_dir', 'search_file', 'search_content',
  'git_status', 'git_diff', 'git_log',
  'memory_search', 'search_parent_session',
  'archive_list', 'archive_read', 'archive_search',
  'psd_inspect', 'psd_metadata', 'psd_preview',
  'java_decompile', 'jar_explore', 'read_log', 'db_schema',
  'json_query', 'diff_files', 'text_codec', 'timestamp_convert',
  'browser_snapshot', 'browser_network', 'browser_console',
]);

/** 命令执行类工具：连续成功多个时可与探查步骤一并归组为轻量时间线 */
export const SHELL_TOOL_NAMES = ['run_command', 'bash', 'shell', 'execute_command', 'run_shell'] as const;
export const EXEC_FOLD_TOOLS = new Set<string>([...SHELL_TOOL_NAMES, 'run_python', 'run_powershell']);

/** 连续几个以上才折叠：两张卡片折起来反而多一次点击 */
export const FOLD_MIN = 3;

export interface ExecutionGroupItem {
  block: ContentBlock;
  /** 连续修改同一文件的编辑调用合并组 */
  group?: ToolCallBlock[];
  /** 连续已完成的探查 / 命令执行调用折叠组 */
  fold?: ToolCallBlock[];
  /** 连续并行子代理调用组（>=2 个） */
  subagents?: ToolCallBlock[];
}

/**
 * 执行类工具卡片（Shell / Python / Log）的默认展开策略：
 * - 用户手动点过头部后永远尊重用户选择，不再自动折叠或展开
 * - 运行中：展开，方便实时看进度
 * - 失败或被中断：展开，不隐藏错误信息
 * - 包含重要结构化成果（Mermaid / 表格 / ERROR 日志等）：保持展开
 * - 普通执行成功：收起为单行摘要，避免多张日志卡淹没最终结论
 */
export function resolveExecutionCardOpen(
  userOpen: boolean | null,
  opts: { running: boolean; failed: boolean; hasRichResult?: boolean },
): boolean {
  if (userOpen !== null) return userOpen;
  return opts.running || opts.failed || Boolean(opts.hasRichResult);
}

/** 检测命令输出是否包含重要结构化成果（Mermaid 图或 CLI 表格），这类结果默认保持可见 */
export function hasRichExecutionOutput(output?: string): boolean {
  if (!output) return false;
  return containsMermaidBlock(output) || parseCliFixedTable(output) !== null;
}

/**
 * 流式期间每帧都会重算分组，而大输出全文解析一次要零点几毫秒；
 * 工具块对象未变时结论也不变，按块缓存避免每帧重复解析。
 */
const richOutputCache = new WeakMap<ToolCallBlock, boolean>();
function blockHasRichOutput(b: ToolCallBlock): boolean {
  const cached = richOutputCache.get(b);
  if (cached !== undefined) return cached;
  const rich = hasRichExecutionOutput(b.output);
  richOutputCache.set(b, rich);
  return rich;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const ERROR_LINE_RE = /(error|failed|exception|http\s+[45]\d\d|errno|econn|enoent|denied|timeout|fatal|traceback|syntaxerror|typeerror|referenceerror|失败|异常|错误|拒绝|超时)/i;

/** 从失败工具的输出中提取一行最关键的错误摘要，收起态下仍可直接定位问题 */
export function extractErrorSnippet(output?: string, fallback = '执行失败'): string {
  if (!output) return fallback;
  const lines = output
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return fallback;
  const hit = lines.find((l) => ERROR_LINE_RE.test(l)) ?? lines[0];
  return hit.length > 140 ? `${hit.slice(0, 139)}…` : hit;
}

/** 折叠组的一行说明：同类给精准动词，混合则区分纯探查与综合执行 */
export function foldGroupLabel(group: ToolCallBlock[]): string {
  const kinds = new Set(group.map((t) => t.name));
  if (kinds.size === 1) {
    switch (group[0].name) {
      case 'read_file': return `读取 ${group.length} 个文件`;
      case 'search_content': return `搜索内容 ${group.length} 次`;
      case 'search_file': return `查找文件 ${group.length} 次`;
      case 'list_dir': return `列出 ${group.length} 个目录`;
      case 'archive_read': return `读取归档 ${group.length} 次`;
      case 'archive_search': return `搜索归档 ${group.length} 次`;
      case 'java_decompile': return `反编译 ${group.length} 个类`;
      case 'jar_explore': return `探查 JAR ${group.length} 次`;
      case 'db_schema': return `查看表结构 ${group.length} 次`;
      case 'json_query': return `查询 JSON ${group.length} 次`;
      case 'run_command':
      case 'shell':
      case 'bash':
      case 'execute_command':
      case 'run_shell':
        return `已完成 ${group.length} 条命令`;
      case 'run_python':
        return `已完成 ${group.length} 段 Python`;
      case 'run_powershell':
        return `已完成 ${group.length} 段 PowerShell`;
      default:
        return `已完成 ${group.length} 项步骤`;
    }
  }
  const allProbe = group.every((t) => PROBE_TOOLS.has(t.name));
  return allProbe ? `探查 ${group.length} 步` : `已完成 ${group.length} 项检查与执行`;
}

/** 统计并行子代理组的完成进度 */
export function summarizeSubagentGroup(subagents: ToolCallBlock[]): {
  total: number;
  completed: number;
  running: number;
  failed: number;
} {
  let completed = 0;
  let running = 0;
  let failed = 0;
  for (const t of subagents) {
    const st = t.subagent?.status;
    if (st === 'completed') completed++;
    else if (st === 'running') running++;
    else failed++;
  }
  return { total: subagents.length, completed, running, failed };
}

/** 提取流式运行中 Agent 当前正在执行的轻量状态文案（供顶部状态条展示，一目了然） */
export function activeRunStatusLabel(blocks: ContentBlock[]): string {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.type === 'tool-call') {
      if (b.subagent?.status === 'running') {
        return `正在运行子代理：${b.subagent.name}`;
      }
      if (b.ok === undefined) {
        const desc = toolStepSummary(b.name, b.args, b.summary);
        return desc ? `正在执行：${desc}` : `正在调用 ${b.name}`;
      }
    }
  }
  const last = blocks[blocks.length - 1];
  if (last?.type === 'reasoning') return '正在深度思考…';
  return '正在生成回复…';
}

/**
 * 将助手消息块分组：
 * 1. 连续修改同一文件的 edit_file / multi_edit / write_file 合并成一组；
 * 2. 连续 2 个及以上子代理调用归入并行进度组；
 * 3. 连续 3 个及以上已成功完成的探查 / 命令调用收起为时间线摘要组（运行中或失败的调用不藏进折叠组）。
 *
 * pinnedToolIds：带权限确认卡的工具调用绝不进任何组，否则审批卡只能落到消息末尾，
 * 看起来像审批记录丢了。streaming：流式期间不折叠，避免已展开的卡片在眼前突然收起。
 */
export function groupExecutionBlocks(
  blocks: ContentBlock[],
  opts: { pinnedToolIds?: ReadonlySet<string>; streaming?: boolean } = {},
): ExecutionGroupItem[] {
  const pinned = opts.pinnedToolIds;
  const isPinned = (b: ContentBlock) => pinned?.has((b as ToolCallBlock).id) === true;
  const isFileChange = (b: ContentBlock): b is ToolCallBlock =>
    b.type === 'tool-call' && !isPinned(b)
    && (b.name === 'edit_file' || b.name === 'multi_edit' || b.name === 'write_file');
  const isSubagent = (b: ContentBlock): b is ToolCallBlock =>
    b.type === 'tool-call' && !isPinned(b) && b.name === 'subagent' && !!b.subagent;
  const isFoldableCompleted = (b: ContentBlock): b is ToolCallBlock =>
    b.type === 'tool-call'
    && !opts.streaming
    && !isPinned(b)
    && (PROBE_TOOLS.has(b.name) || EXEC_FOLD_TOOLS.has(b.name))
    && b.ok === true
    && !blockHasRichOutput(b);

  const items: ExecutionGroupItem[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (isFileChange(b)) {
      const path = String(b.args?.path ?? '');
      const group = [b];
      let j = i + 1;
      while (j < blocks.length) {
        const nb = blocks[j];
        if (!isFileChange(nb) || String(nb.args?.path ?? '') !== path) break;
        group.push(nb);
        j++;
      }
      if (group.length > 1) {
        items.push({ block: b, group });
        i = j - 1;
        continue;
      }
    }
    if (isSubagent(b)) {
      const subagents = [b];
      let j = i + 1;
      while (j < blocks.length) {
        const nb = blocks[j];
        if (!isSubagent(nb)) break;
        subagents.push(nb);
        j++;
      }
      if (subagents.length >= 2) {
        items.push({ block: b, subagents });
        i = j - 1;
        continue;
      }
    }
    if (isFoldableCompleted(b)) {
      const fold = [b];
      let j = i + 1;
      while (j < blocks.length) {
        const nb = blocks[j];
        if (!isFoldableCompleted(nb)) break;
        fold.push(nb);
        j++;
      }
      if (fold.length >= FOLD_MIN) {
        items.push({ block: b, fold });
        i = j - 1;
        continue;
      }
    }
    items.push({ block: b });
  }
  return items;
}

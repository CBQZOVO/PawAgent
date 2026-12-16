// 工具动态搜索与延迟加载（参考 ZCode tool/search/search.ts）：
// 当挂载大量 MCP/扩展工具导致首轮 schema 体积过大时，将非核心工具标为 deferred，
// 仅暴露 tool_search，由模型按需检索并水合到当前会话的工具清单中。
import type { ToolSchema } from './types.js';

export const TOOL_SEARCH_NAME = 'tool_search';
export const DEFAULT_TOOL_SEARCH_MAX_RESULTS = 8;
export const DEFAULT_DEFER_TOOLS_THRESHOLD = 45;

export interface ToolSearchCandidate {
  name: string;
  description?: string;
  searchHint?: string;
  deferred?: boolean;
  aliases?: string[];
}

function splitMcpName(name: string): { server: string; tool: string } | null {
  const m1 = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m1) return { server: m1[1], tool: m1[2] };
  const idx = name.indexOf('__');
  if (idx > 0 && idx + 2 < name.length) {
    return { server: name.slice(0, idx), tool: name.slice(idx + 2) };
  }
  return null;
}

function tokenizeTool(tool: ToolSearchCandidate) {
  const mcp = splitMcpName(tool.name);
  const coarse = mcp
    ? [mcp.server.toLowerCase(), mcp.tool.toLowerCase()]
    : [tool.name.toLowerCase()];
  const parts = mcp
    ? coarse.flatMap((s) => s.split(/[\s_.-]+/)).filter(Boolean)
    : tool.name
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_.-]+/g, ' ')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
  return { coarse, parts, full: parts.join(' '), mcp: Boolean(mcp), mcpInfo: mcp };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveExact(name: string, catalog: readonly ToolSearchCandidate[]): ToolSearchCandidate | undefined {
  const low = name.toLowerCase();
  return catalog.find(
    (t) => t.name.toLowerCase() === low || t.aliases?.some((a) => a.toLowerCase() === low),
  );
}

/**
 * 轻量级加权词法打分检索（零外部依赖）：
 * - `select:a,b`：按名称精确加载多个工具（兼容 MCP 短名）
 * - `server__` / `mcp__server__`：按前缀列出某 MCP 服务下的工具
 * - `+term`：必选词过滤，普通词按字段权重打分排序
 */
export function searchToolCatalog(
  query: string,
  catalog: readonly ToolSearchCandidate[],
  maxResults = DEFAULT_TOOL_SEARCH_MAX_RESULTS,
): string[] {
  const deferred = catalog.filter((t) => t.deferred !== false);
  const trimmed = query.trim();
  if (!trimmed) return deferred.slice(0, maxResults).map((t) => t.name);

  const select = /^select:(.+)$/i.exec(trimmed);
  if (select) {
    return [
      ...new Set(
        select[1].split(',').flatMap((raw) => {
          const name = raw.trim();
          if (!name) return [];
          const exact = resolveExact(name, deferred) ?? resolveExact(name, catalog);
          if (exact) return [exact.name];
          const low = name.toLowerCase();
          return catalog
            .filter((t) => {
              const mcp = splitMcpName(t.name);
              return mcp && mcp.tool.toLowerCase() === low;
            })
            .map((t) => t.name);
        }),
      ),
    ];
  }

  const text = trimmed.toLowerCase();
  const exact = resolveExact(text, deferred) ?? resolveExact(text, catalog);
  if (exact) return [exact.name];

  if ((text.startsWith('mcp__') && text.length > 5) || (text.endsWith('__') && text.length > 2)) {
    const names = deferred
      .filter((t) => t.name.toLowerCase().startsWith(text))
      .slice(0, maxResults)
      .map((t) => t.name);
    if (names.length > 0) return names;
  }

  const terms = text.split(/\s+/).filter(Boolean);
  const required = terms.filter((t) => t.startsWith('+') && t.length > 1).map((t) => t.slice(1));
  const keywords = required.length > 0
    ? [...required, ...terms.filter((t) => !(t.startsWith('+') && t.length > 1))]
    : terms;
  const patterns = new Map(
    keywords.map((term) => [term, new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(term)}(?:$|[^a-z0-9_])`, 'i')]),
  );

  return deferred
    .map((tool) => {
      const tok = tokenizeTool(tool);
      const description = tool.description?.toLowerCase() ?? '';
      const hint = tool.searchHint?.toLowerCase() ?? '';
      const matchesRequired = required.every(
        (term) =>
          tok.parts.some((p) => p.includes(term))
          || tok.coarse.some((p) => p.includes(term))
          || patterns.get(term)!.test(description)
          || patterns.get(term)!.test(hint)
          || description.includes(term),
      );
      if (!matchesRequired) return { name: tool.name, score: 0 };

      let score = 0;
      for (const term of keywords) {
        if (tok.parts.includes(term)) score += tok.mcp ? 12 : 10;
        else if (tok.parts.some((p) => p.includes(term))) score += tok.mcp ? 6 : 5;

        if (tok.coarse.includes(term)) score += tok.mcp ? 12 : 10;
        else if (tok.coarse.some((p) => p.includes(term))) score += tok.mcp ? 4 : 3;

        if (tok.full.includes(term) && score === 0) score += 3;
        if (hint && (patterns.get(term)!.test(hint) || hint.includes(term))) score += 4;
        if (patterns.get(term)!.test(description) || (/[\u4e00-\u9fff]/.test(term) && description.includes(term))) {
          score += 2;
        }
      }
      return { name: tool.name, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map((item) => item.name);
}

/** 始终常驻的核心工具：不受延迟加载阈值影响 */
const ALWAYS_EAGER_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'multi_edit',
  'delete_file',
  'list_dir',
  'search_file',
  'search_content',
  'run_command',
  'run_python',
  'todo_write',
  'ask_user',
  'subagent',
  'structured_output',
  'load_skill',
  'memory_search',
  'memory_save',
]);

/**
 * 当工具总数超过 deferThreshold 时，把非核心的 MCP / 扩展工具拆分为 deferred，
 * 返回初始常驻清单（eager）和待水合清单（deferred）。未超阈值时全量直出。
 */
export function splitDeferredTools(
  allTools: readonly ToolSchema[],
  deferThreshold = DEFAULT_DEFER_TOOLS_THRESHOLD,
): { eager: ToolSchema[]; deferred: ToolSchema[] } {
  if (deferThreshold <= 0 || allTools.length <= deferThreshold) {
    return { eager: [...allTools], deferred: [] };
  }
  const eager: ToolSchema[] = [];
  const deferred: ToolSchema[] = [];
  for (const tool of allTools) {
    if (ALWAYS_EAGER_TOOLS.has(tool.name) || !tool.name.includes('__')) {
      eager.push(tool);
    } else {
      deferred.push(tool);
    }
  }
  if (!deferred.length) return { eager: [...allTools], deferred: [] };
  return { eager, deferred };
}

export function buildToolSearchSchema(deferredCount: number): ToolSchema {
  return {
    name: TOOL_SEARCH_NAME,
    description: `Search and load deferred tools (${deferredCount} available, e.g. MCP integrations) into this session. Supports keyword search ("+required keyword"), MCP prefix ("server__"), or exact loading ("select:tool_a,tool_b"). Loaded tools become immediately callable on the next step.`,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords, MCP prefix (e.g. "harbor__"), or "select:name1,name2"',
        },
        max_results: {
          type: 'number',
          description: 'Max tools to load (default 8, max 20)',
        },
      },
      required: ['query'],
    },
  };
}

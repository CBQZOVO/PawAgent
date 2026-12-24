export interface ToolSearchItem {
  fullName: string;
  server?: string;
  displayName: string;
  description: string;
}

export interface ParsedToolSearch {
  loadedCount?: number;
  matchedCount?: number;
  items: ToolSearchItem[];
  emptyMessage?: string;
}

/**
 * 解析内核 tool_search 返回的文本清单，供 ToolSearchCard 渲染为结构化工具列表：
 * - MCP 工具拆出服务名 pill（heimdall）与短工具名（deployment_create），并剥离描述里重复的 `[heimdall]` 前缀；
 * - 自动忽略尾部按需附带的 `<devops-*-sop>` 内部提示块，避免把系统 SOP 铺进卡片列表。
 */
export function parseToolSearchOutput(output?: string): ParsedToolSearch {
  if (!output?.trim()) return { items: [] };
  const lines = output.split(/\r?\n/);
  const head = lines[0]?.trim() ?? '';
  const countM = /已加载\s+(\d+)\s+个新工具（共命中\s+(\d+)\s+个/.exec(head);
  if (!countM) {
    if (head.startsWith('未找到')) {
      return { loadedCount: 0, matchedCount: 0, items: [], emptyMessage: head };
    }
    return { items: [] };
  }

  const loadedCount = Number(countM[1]);
  const matchedCount = Number(countM[2]);
  const items: ToolSearchItem[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // 尾部附带的插件 SOP 块（<devops-k8s-sop> 等）给模型看即可，不混进工具条目
    if (/^<[a-z0-9_-]+>$/i.test(line)) break;
    const m = /^-\s+([^\s:]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const fullName = m[1];
    let description = m[2].trim();
    const sep = fullName.indexOf('__');
    let server: string | undefined;
    let displayName = fullName;
    if (sep > 0 && sep + 2 < fullName.length) {
      server = fullName.slice(0, sep);
      displayName = fullName.slice(sep + 2);
      const tagPrefix = `[${server}]`;
      if (description.toLowerCase().startsWith(tagPrefix.toLowerCase())) {
        description = description.slice(tagPrefix.length).trim();
      }
    }
    items.push({ fullName, server, displayName, description });
  }
  return { loadedCount, matchedCount, items };
}

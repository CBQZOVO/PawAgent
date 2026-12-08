// read_session：阅读用户通过 @会话 引用的其他会话内容（短会话直接内联摘要，长会话支持分页/关键词按需读取）。
import {
  assistantHistoryText,
  messageText,
  type Session,
  type SessionRef,
  type ToolCallBlock,
  type ToolSchema,
  type ViewMessage,
} from '@paw/shared';
import { getSession } from '../db.js';

export const READ_SESSION_SCHEMA: ToolSchema = {
  name: 'read_session',
  description: 'Read or search messages from another Paw session referenced by the user via @session. Supports: (1) browsing sequentially via 1-based start and limit, (2) keyword search via query, or (3) viewing the latest messages when both query and start are omitted.',
  parameters: {
    type: 'object',
    properties: {
      session_id: {
        type: 'string',
        description: 'Target session ID from <referenced_sessions> (optional when only one session is referenced).',
      },
      query: {
        type: 'string',
        description: 'Keywords to search (space-separated, case-insensitive). Omit to browse sequentially or view the latest turns.',
      },
      start: {
        type: 'number',
        description: '1-based starting message index for sequential reading (ignored when query is provided).',
      },
      limit: {
        type: 'number',
        description: 'Max messages to return (default 8, max 20).',
      },
      include_tools: {
        type: 'boolean',
        description: 'Include tool call inputs/outputs (default true for keyword search, false for browsing).',
      },
      summary: {
        type: 'string',
        description: '用简体中文简述要阅读的会话内容，20字以内',
      },
    },
  },
};

const MAX_INLINE_PER_SESSION = 4500;
const MAX_TOTAL_INLINE = 12000;
const MAX_SUMMARY_MSG_CHARS = 900;
const MAX_TOOL_SNIPPET_CHARS = 1800;

function stripBase64(s: string): string {
  return s.replace(/data:image\/[^)\s"']+/g, '[图片数据已省略]');
}

function escapeAttr(s: string): string {
  return s.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
}

function formatMessageText(m: ViewMessage, includeTools: boolean): string {
  const parts: string[] = [];
  const prose = stripBase64(
    m.role === 'assistant' ? assistantHistoryText(m) : messageText(m).trim(),
  );
  if (prose) parts.push(prose);
  if (includeTools && m.role === 'assistant') {
    for (const b of m.content || []) {
      if (b.type !== 'tool-call') continue;
      const t = b as ToolCallBlock;
      const argsText = t.args ? JSON.stringify(t.args) : '';
      const outText = typeof t.output === 'string' ? stripBase64(t.output) : '';
      const piece = `[tool:${t.name}${t.ok === false ? ' 失败' : ''}] ${argsText.slice(0, 300)}${outText ? `\n${outText}` : ''}`;
      parts.push(piece);
    }
  }
  return parts.join('\n\n') || '（无文本）';
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + '…';
}

function excerptAround(text: string, terms: string[], maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lower = text.toLowerCase();
  let firstHit = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (firstHit < 0 || idx < firstHit)) firstHit = idx;
  }
  if (firstHit < 0) return text.slice(0, maxChars) + '…';
  const start = Math.max(0, firstHit - 300);
  const end = Math.min(text.length, start + maxChars);
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

/**
 * 为用户通过 @会话 引用的其他会话生成 <referenced_sessions> 注入块：
 * - 短会话直接给完整紧凑记录，模型一轮即可作答；
 * - 长会话只给开篇 + 最近几轮摘要，避免撑爆上下文，并提示模型用 read_session 按需细读或检索。
 */
export function buildReferencedSessionsBlock(
  refs: readonly SessionRef[],
  getSessionFn: (id: string) => Session | null = getSession,
): string | undefined {
  if (!refs.length) return undefined;
  const seen = new Set<string>();
  const unique: SessionRef[] = [];
  for (const ref of refs) {
    const id = typeof ref?.sessionId === 'string' ? ref.sessionId.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push({ sessionId: id, title: ref.title || id });
  }
  if (!unique.length) return undefined;

  let remainingBudget = MAX_TOTAL_INLINE;
  const blocks: string[] = [];

  for (const ref of unique) {
    const session = getSessionFn(ref.sessionId);
    if (!session) {
      blocks.push(
        `<session id="${escapeAttr(ref.sessionId)}" title="${escapeAttr(ref.title)}">（该会话不存在或已被删除）</session>`,
      );
      continue;
    }
    const messages = session.messages || [];
    const attrs = [
      `id="${escapeAttr(session.id)}"`,
      `title="${escapeAttr(session.title || ref.title)}"`,
      `messages_count="${messages.length}"`,
      ...(session.workspace ? [`workspace="${escapeAttr(session.workspace)}"`] : []),
    ].join(' ');

    if (!messages.length) {
      blocks.push(`<session ${attrs}>（该会话暂无历史消息）</session>`);
      continue;
    }

    const formatted = messages.map((m, i) => {
      const role = m.role === 'user' ? '用户' : '助手';
      return `#${i + 1} [${role}]\n${formatMessageText(m, false)}`;
    });
    const fullText = formatted.join('\n\n---\n\n');
    const inlineLimit = Math.min(MAX_INLINE_PER_SESSION, remainingBudget);

    if (fullText.length <= inlineLimit) {
      remainingBudget -= fullText.length;
      blocks.push(`<session ${attrs}>\n${fullText}\n</session>`);
      continue;
    }

    // 长会话：展示开篇第 1 条 + 最近 4 条，其余引导用 read_session 按需分页或检索
    const tailCount = Math.min(4, Math.max(1, messages.length - 1));
    const tailStart = messages.length - tailCount;
    const parts: string[] = [];
    parts.push(`#1 [${messages[0].role === 'user' ? '用户' : '助手'}]\n${truncateText(formatMessageText(messages[0], false), MAX_SUMMARY_MSG_CHARS)}`);
    if (tailStart > 1) {
      parts.push(`…（中间省略第 2~${tailStart} 条消息，共 ${tailStart - 1} 条；如需完整内容或工具输出，请调用 read_session 工具传入 session_id="${session.id}"）…`);
    }
    for (let i = Math.max(1, tailStart); i < messages.length; i++) {
      const m = messages[i];
      const role = m.role === 'user' ? '用户' : '助手';
      parts.push(`#${i + 1} [${role}]\n${truncateText(formatMessageText(m, false), MAX_SUMMARY_MSG_CHARS)}`);
    }
    const summaryText = parts.join('\n\n---\n\n');
    remainingBudget = Math.max(0, remainingBudget - summaryText.length);
    blocks.push(`<session ${attrs} truncated="true">\n${summaryText}\n</session>`);
  }

  return [
    '<referenced_sessions>',
    '用户在本条消息中通过 @会话 引用了以下其他会话。你可以直接参考下方内容；如需查阅被省略的历史轮次、详细工具输出或按关键词检索，请调用 `read_session` 工具（传入对应的 session_id）。',
    '',
    blocks.join('\n\n'),
    '</referenced_sessions>',
  ].join('\n');
}

export function executeReadSession(
  args: Record<string, unknown>,
  referencedSessionIds?: string[],
  getSessionFn: (id: string) => Session | null = getSession,
): string {
  const explicitId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
  const sessionId = explicitId || (referencedSessionIds?.length === 1 ? referencedSessionIds[0] : '');
  if (!sessionId) {
    if (referencedSessionIds && referencedSessionIds.length > 1) {
      return `当前引用了多个会话（${referencedSessionIds.join(', ')}），请传入 session_id 指定要阅读哪一个。`;
    }
    throw new Error('缺少 session_id 参数，请传入要阅读的会话 ID。');
  }

  const session = getSessionFn(sessionId);
  if (!session) {
    return `会话（${sessionId}）不存在或已被删除。`;
  }
  const messages = session.messages || [];
  if (!messages.length) {
    return `会话「${session.title}」（${session.id}）没有任何历史消息。`;
  }

  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const limit = Math.min(20, Math.max(1, Number(args.limit) || 8));

  if (query) {
    const includeTools = args.include_tools !== false;
    const lowerQuery = query.toLowerCase();
    const terms = lowerQuery.split(/\s+/).filter(Boolean);
    const scored: { idx: number; score: number; role: string; snippet: string }[] = [];

    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const hay = formatMessageText(m, includeTools);
      if (!hay) continue;
      const lowerHay = hay.toLowerCase();
      let score = 0;
      if (lowerHay.includes(lowerQuery)) score += 3;
      for (const term of terms) {
        if (lowerHay.includes(term)) score += 1;
      }
      if (score > 0) {
        scored.push({
          idx: i + 1,
          score,
          role: m.role === 'user' ? '用户' : '助手',
          snippet: excerptAround(hay, terms, MAX_TOOL_SNIPPET_CHARS),
        });
      }
    }

    if (!scored.length) {
      return `在会话「${session.title}」（共 ${messages.length} 条消息）中未找到匹配「${query}」的内容。可换更短的关键词，或省略 query 按 start/limit 顺序浏览。`;
    }

    scored.sort((a, b) => b.score - a.score || b.idx - a.idx);
    const top = scored.slice(0, limit).sort((a, b) => a.idx - b.idx);
    const lines = top.map((h) => `#${h.idx} [${h.role}]\n${h.snippet}`);
    return `会话「${session.title}」（${session.id}）命中 ${scored.length} 条（展示最相关的 ${top.length} 条）：\n\n${lines.join('\n\n---\n\n')}`;
  }

  const includeTools = args.include_tools === true;
  const hasStart = typeof args.start === 'number' && Number.isFinite(args.start) && args.start >= 1;
  const startIdx = hasStart
    ? Math.min(messages.length, Math.floor(args.start as number)) - 1
    : Math.max(0, messages.length - limit);
  const endIdx = Math.min(messages.length, startIdx + limit);
  const slice = messages.slice(startIdx, endIdx);
  const formatted = slice.map((m, i) => {
    const role = m.role === 'user' ? '用户' : '助手';
    return `#${startIdx + i + 1} [${role}]\n${truncateText(formatMessageText(m, includeTools), MAX_TOOL_SNIPPET_CHARS)}`;
  });

  const rangeLabel = `第 ${startIdx + 1}~${endIdx} 条 / 共 ${messages.length} 条`;
  const moreHint = endIdx < messages.length
    ? `\n\n（后续还有 ${messages.length - endIdx} 条，可继续传 start=${endIdx + 1} 读取）`
    : '';
  return `会话「${session.title}」（${session.id}，${rangeLabel}）：\n\n${formatted.join('\n\n---\n\n')}${moreHint}`;
}

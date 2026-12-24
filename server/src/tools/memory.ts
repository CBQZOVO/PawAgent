// 长期记忆：memory_save / memory_search / memory_delete。
// 对标 Qoder UpdateMemory/SearchMemory、CodeBuddy update_memory、dsh 记忆机制。
// 统一复用 ~/.paw/paw.db（见 db.ts / paths.ts），避免打包应用下写只读 cwd 崩溃或升级丢数据。
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ToolSchema } from '@paw/shared';
import { db } from '../db.js';
import { DATA_DIR, LEGACY_DIRS } from '../paths.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '',
    workspace TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);
// 旧库补列：workspace 存量记忆归为通用（''）；来源列可空，老记录显示为空
try {
  const cols = db.prepare('PRAGMA table_info(memories)').all() as { name: string }[];
  if (cols.length && !cols.some((c) => c.name === 'workspace')) {
    db.exec("ALTER TABLE memories ADD COLUMN workspace TEXT NOT NULL DEFAULT ''");
  }
  for (const col of ['source_session_id', 'source_turn_id']) {
    if (cols.length && !cols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE memories ADD COLUMN ${col} TEXT`);
    }
  }
} catch { /* 新库已带列 */ }

/** 一次性迁移旧版落在 server/data/paw.db 里的记忆条目（之前 memory.ts 单独打开了 cwd/data/paw.db） */
function migrateLegacyMemoriesOnce(): void {
  if (process.env.PAW_DATA_DIR) return; // 测试环境使用隔离目录，不迁入宿主机旧数据
  const currentDb = path.resolve(DATA_DIR, 'paw.db');
  const count = (db.prepare('SELECT COUNT(1) AS n FROM memories').get() as { n: number } | undefined)?.n ?? 0;
  if (count > 0) return;
  for (const dir of LEGACY_DIRS) {
    const candidate = path.resolve(dir, 'paw.db');
    if (candidate === currentDb || !existsSync(candidate)) continue;
    let legacy: DatabaseSync | null = null;
    try {
      legacy = new DatabaseSync(candidate, { open: true });
      const rows = legacy.prepare('SELECT id, title, content, tags, created_at, updated_at FROM memories').all() as {
        id: string; title: string; content: string; tags: string; created_at: number; updated_at: number;
      }[];
      if (!rows.length) continue;
      const ins = db.prepare(`INSERT OR IGNORE INTO memories(id,title,content,tags,created_at,updated_at) VALUES(?,?,?,?,?,?)`);
      for (const r of rows) ins.run(r.id, r.title, r.content, r.tags || '', r.created_at, r.updated_at);
      break;
    } catch { /* 旧库无 memories 表或不可读则跳过 */ }
    finally { try { legacy?.close(); } catch { /* ignore */ } }
  }
}
migrateLegacyMemoriesOnce();

export interface Memory {
  id: string;
  title: string;
  content: string;
  tags: string;
  workspace: string;
  updatedAt: number;
  /** 来源由服务端注入，模型不能自填；老记录为空 */
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
}

export interface MemorySource {
  sessionId?: string;
  turnId?: string;
}

function rowToMemory(r: Record<string, unknown>): Memory {
  return {
    id: r.id as string, title: r.title as string, content: r.content as string,
    tags: (r.tags as string) || '', workspace: (r.workspace as string) || '', updatedAt: r.updated_at as number,
    sourceSessionId: (r.source_session_id as string) || undefined,
    sourceTurnId: (r.source_turn_id as string) || undefined,
  };
}

/** 按标题 + workspace 查同名记忆（不跨工作区） */
export function findMemoryByTitle(title: string, workspace?: string | null): Memory | undefined {
  const row = db.prepare('SELECT * FROM memories WHERE title=? AND workspace=? ORDER BY updated_at DESC LIMIT 1')
    .get(title.trim(), normWs(workspace)) as Record<string, unknown> | undefined;
  return row ? rowToMemory(row) : undefined;
}

export const MEMORY_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'memory_save',
    description: 'Save a durable memory across sessions: user preferences, project facts, decisions, lessons learned. Memories are scoped to the current workspace (project) by default. If id is given, updates that memory; otherwise creates a new one. Keep title short and content factual. Do NOT save secrets/passwords.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title, e.g. "报工脚本位置" / "用户偏好简洁回复"' },
        content: { type: 'string', description: 'The fact/preference/lesson to remember (concise, factual)' },
        tags: { type: 'string', description: 'Optional comma-separated tags for retrieval, e.g. "报工,oms,脚本"' },
        id: { type: 'string', description: 'Optional existing memory id to update (from memory_search)' },
        summary: { type: 'string', description: '用简体中文简述要记什么，20字以内' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'memory_search',
    description: 'Search long-term memories by keyword (matches title/content/tags). Returns full content of top hits. Use before asking the user something they may have told you before.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to search (space-separated terms are OR-matched)' },
        limit: { type: 'number', description: 'Max results (default 5, max 20)' },
        summary: { type: 'string', description: '用简体中文简述要找什么记忆，20字以内' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_delete',
    description: 'Delete an outdated or wrong memory by id (from memory_search).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id to delete' },
        summary: { type: 'string', description: '用简体中文简述目的，20字以内' },
      },
      required: ['id'],
    },
  },
];

export const MEMORY_TOOL_NAMES = new Set(['memory_save', 'memory_search', 'memory_delete']);

/** workspace 入参归一：undefined/null/空 → ''（通用记忆） */
function normWs(workspace: string | null | undefined): string {
  return typeof workspace === 'string' ? workspace.trim() : '';
}

/** Agent 工具层只允许修改当前工作区或通用记忆，防止模型跨项目误改 */
function assertWorkspaceOwnership(id: string, ws: string, candidateTitle?: string): void {
  const row = db.prepare('SELECT workspace FROM memories WHERE id=?').get(id) as { workspace: string } | undefined;
  if (!row) {
    const byTitle = candidateTitle ? findMemoryByTitle(candidateTitle, ws) : undefined;
    const hint = byTitle
      ? `（发现同名记忆实际 id 为 "${byTitle.id}"，请改用该 id 更新，或省略 id 新建）`
      : '（不带 id 则新建，或先用 memory_search 获取真实 id）';
    throw new Error(`没有这条记忆: ${id}${hint}`);
  }
  if (row.workspace && row.workspace !== ws) {
    throw new Error(`记忆 ${id} 属于工作区 ${row.workspace}，不能在当前工作区修改或删除`);
  }
}

function saveMemory(args: Record<string, unknown>, workspace?: string | null, source?: MemorySource): string {
  const title = String(args.title || '').trim();
  const content = String(args.content || '').trim();
  // 必须点名缺哪个字段：只说「都不能为空」时模型不知道自己漏了 title，
  // 2026-12-03 会话里它带着 content+id 反复重试，白烧一整轮（schema required 是 title+content）。
  if (!title || !content) {
    const missing = [!title && 'title', !content && 'content'].filter(Boolean).join('、');
    throw new Error(`缺少必填参数 ${missing}（title 和 content 都必填：title 是简短标题，content 是要记住的事实）`);
  }
  const tags = String(args.tags || '').trim();
  const ws = normWs(workspace);
  const now = Date.now();
  const id = typeof args.id === 'string' && args.id ? args.id : null;
  if (id) {
    assertWorkspaceOwnership(id, ws, title);
    const r = db.prepare(`UPDATE memories SET title=?, content=?, tags=?, updated_at=?,
      source_session_id=COALESCE(?, source_session_id), source_turn_id=COALESCE(?, source_turn_id) WHERE id=?`)
      .run(title, content, tags, now, source?.sessionId || null, source?.turnId || null, id);
    if (r.changes === 0) throw new Error(`没有这条记忆: ${id}（不带 id 则新建）`);
    return `已更新记忆 ${id}: ${title}`;
  }
  const existing = findMemoryByTitle(title, ws);
  if (existing) {
    if (existing.content === content) return `已存在相同记忆 ${existing.id}: ${title}，无需重复保存`;
    return `已存在同名记忆 ${existing.id}: ${title}（旧内容：${existing.content.slice(0, 120)}）。若要更新请传 id: "${existing.id}" 重调，或修改标题另建。`;
  }
  const newId = `mem-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(`INSERT INTO memories(id,title,content,tags,workspace,created_at,updated_at,source_session_id,source_turn_id)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(newId, title, content, tags, ws, now, now, source?.sessionId || null, source?.turnId || null);
  return `已记住 ${newId}: ${title}`;
}

function searchMemories(args: Record<string, unknown>, workspace?: string | null): string {
  const query = String(args.query || '').trim();
  const limit = Math.min(20, Math.max(1, Number(args.limit) || 5));
  const ws = normWs(workspace);
  // 只看当前项目的记忆 + 通用记忆
  const rows = db.prepare("SELECT id,title,content,tags,workspace,updated_at FROM memories WHERE workspace=? OR workspace='' ORDER BY updated_at DESC")
    .all(ws) as { id: string; title: string; content: string; tags: string; updated_at: number }[];
  if (!query) {
    return rows.slice(0, limit).map((r) => `[${r.id}] ${r.title}\n${r.content}`).join('\n\n') || '（还没有记忆）';
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = rows.map((r) => {
    const hay = `${r.title} ${r.content} ${r.tags}`.toLowerCase();
    const score = terms.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0);
    return { r, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || b.r.updated_at - a.r.updated_at);
  if (!scored.length) return `没有匹配「${query}」的记忆`;
  return scored.slice(0, limit).map(({ r }) => `[${r.id}] ${r.title}${r.tags ? ` (${r.tags})` : ''}\n${r.content}`).join('\n\n');
}

function deleteMemory(args: Record<string, unknown>, workspace?: string | null): string {
  const id = String(args.id || '');
  assertWorkspaceOwnership(id, normWs(workspace));
  db.prepare('DELETE FROM memories WHERE id=?').run(id);
  return `已删除记忆 ${id}`;
}

export async function executeMemoryTool(
  name: string,
  args: Record<string, unknown>,
  workspace?: string | null,
  source?: MemorySource,
): Promise<string> {
  if (name === 'memory_save') return saveMemory(args, workspace, source);
  if (name === 'memory_search') return searchMemories(args, workspace);
  if (name === 'memory_delete') return deleteMemory(args, workspace);
  throw new Error(`Unknown memory tool: ${name}`);
}

/** 每轮注入的紧凑记忆索引（只有标题+tags，全文靠 memory_search 取，省 token）。
 *  只注入当前项目 + 通用的记忆，项目记忆标注来源。 */
export function loadMemoryIndex(workspace?: string | null): string {
  const ws = normWs(workspace);
  const rows = db.prepare("SELECT id,title,tags,workspace FROM memories WHERE workspace=? OR workspace='' ORDER BY updated_at DESC LIMIT 40")
    .all(ws) as { id: string; title: string; tags: string; workspace: string }[];
  if (!rows.length) return '';
  const lines = rows.map((r) => `- [${r.id}] ${r.title}${r.tags ? ` (${r.tags})` : ''}${ws && r.workspace === '' ? ' ·通用' : ''}`);
  return [
    '<long_term_memory>',
    '这些是跨会话记住的事实/偏好/经验（只有索引，标了 ·通用 的是跨项目记忆）。需要细节时用 memory_search 查全文，提到文件/函数/配置时先核实仍存在再引用；',
    '发现记忆过时或错误时用 memory_save(id=...) 更新或 memory_delete 删除；',
    '只把跨会话且会改变后续行为的新事实主动 memory_save（自动按当前项目归档），不存已完成工作的流水账。',
    ...lines,
    '</long_term_memory>',
  ].join('\n');
}

// ---------------- 管理 API 用（查看/编辑页面） ----------------
/** 管理页列表：不传 workspace 返回全部（前端自己筛），传了返回该项目+通用 */
export function listMemories(workspace?: string | null, limit = 500): Memory[] {
  const rows = (workspace
    ? db.prepare("SELECT * FROM memories WHERE workspace=? OR workspace='' ORDER BY updated_at DESC LIMIT ?").all(workspace, limit)
    : db.prepare('SELECT * FROM memories ORDER BY updated_at DESC LIMIT ?').all(limit)) as Record<string, unknown>[];
  return rows.map(rowToMemory);
}

/** 管理页/自动记忆共用的新建+更新。返回 id。来源由服务端注入，管理页不传则保留原值。 */
export function upsertMemoryDirect(m: {
  id?: string;
  title: string;
  content: string;
  tags?: string;
  workspace?: string | null;
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
}): string {
  const now = Date.now();
  if (m.id) {
    const r = db.prepare(`UPDATE memories SET title=?, content=?, tags=?, updated_at=?,
      workspace=COALESCE(?, workspace),
      source_session_id=COALESCE(?, source_session_id), source_turn_id=COALESCE(?, source_turn_id) WHERE id=?`)
      .run(m.title, m.content, m.tags || '', now,
        m.workspace === undefined ? null : normWs(m.workspace),
        m.sourceSessionId || null, m.sourceTurnId || null, m.id);
    if (r.changes === 0) throw new Error(`没有这条记忆: ${m.id}`);
    return m.id;
  }
  const id = `mem-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(`INSERT INTO memories(id,title,content,tags,workspace,created_at,updated_at,source_session_id,source_turn_id)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(id, m.title, m.content, m.tags || '', normWs(m.workspace), now, now,
      m.sourceSessionId || null, m.sourceTurnId || null);
  return id;
}

export function deleteMemoryById(id: string): boolean {
  return db.prepare('DELETE FROM memories WHERE id=?').run(id).changes > 0;
}

export function deleteMemoriesByIds(ids: string[]): number {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (!unique.length) return 0;
  const placeholders = unique.map(() => '?').join(',');
  return Number(db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...unique).changes);
}
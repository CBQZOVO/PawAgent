// SQLite 会话持久化：用 Node 22 内置 node:sqlite，零依赖。
// 表结构极简：一个会话一行，messages 存 JSON（不拆表，代码干净、改动小）。
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { messageText, normalizeMessage, type ContextCategory, type ContextReading, type Session, type SessionPermission, type ScheduledTask, type SessionSearchResult, type SessionSummary, type SessionUsage, type TaskRun, type TurnTrace, type ViewMessage } from '@paw/shared';
import { friendlyGatewayError } from './gateway/client.js';
import { DATA_DIR, LEGACY_DIRS, dataFile } from './paths.js';

// 库放 ~/.paw，不跟 app 包走（重装会清空包内目录，见 paths.ts）
const DB_FILE = dataFile('paw.db', LEGACY_DIRS);
export const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    messages TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE IF NOT EXISTS context_checkpoints (
    session_id TEXT PRIMARY KEY, covered INTEGER NOT NULL, digest TEXT NOT NULL, summary TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS context_samples (
    seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_context_samples ON context_samples(session_id, at DESC, seq DESC);
  CREATE TRIGGER IF NOT EXISTS trim_context_samples AFTER INSERT ON context_samples BEGIN
    DELETE FROM context_samples WHERE seq IN (
      SELECT seq FROM context_samples WHERE session_id=NEW.session_id ORDER BY at DESC, seq DESC LIMIT -1 OFFSET 100
    );
  END;
  CREATE TABLE IF NOT EXISTS turn_traces (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (session_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS idx_turn_traces ON turn_traces(session_id, at DESC);
  CREATE TRIGGER IF NOT EXISTS trim_turn_traces AFTER INSERT ON turn_traces BEGIN
    DELETE FROM turn_traces WHERE session_id=NEW.session_id AND turn_id IN (
      SELECT turn_id FROM turn_traces WHERE session_id=NEW.session_id ORDER BY at DESC LIMIT -1 OFFSET 100
    );
  END;
  -- 轻量历史消息检索索引：仅存 user/assistant 纯文本，剥离 base64 图片与工具输出，配合 FTS5 trigram 实现毫秒级全文搜索
  CREATE TABLE IF NOT EXISTS session_search_index (
    rowid INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    msg_idx INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    text_lower TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ssi_session ON session_search_index(session_id);
  CREATE TABLE IF NOT EXISTS session_search_meta (
    session_id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
    text,
    content='session_search_index',
    content_rowid='rowid',
    tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS ssi_ai AFTER INSERT ON session_search_index BEGIN
    INSERT INTO session_search_fts(rowid, text) VALUES (NEW.rowid, NEW.text);
  END;
  CREATE TRIGGER IF NOT EXISTS ssi_ad AFTER DELETE ON session_search_index BEGIN
    INSERT INTO session_search_fts(session_search_fts, rowid, text) VALUES ('delete', OLD.rowid, OLD.text);
  END;
`);
// 旧库补 meta 列（存 workspace/source/taskId 等会话归属，避免刷新后丢失）
try {
  const cols = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  if (cols.length && !cols.some((c) => c.name === 'meta')) {
    db.exec("ALTER TABLE sessions ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
  }
} catch { /* 新库无需迁移 */ }
// 定时任务：任务定义（整个存 JSON）+ 执行历史
// 迁移：旧版有 tool/args 列，重建为 data JSON 列（定时任务无重要数据，直接清）
try {
  const cols = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  if (cols.length && !cols.some((c) => c.name === 'data')) db.exec('DROP TABLE IF EXISTS tasks');
} catch { /* 新库没有表 */ }
db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, data TEXT NOT NULL, enabled INTEGER NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_runs (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, at INTEGER NOT NULL,
    ok INTEGER NOT NULL, output TEXT NOT NULL, seconds REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(task_id, at DESC);
`);

/** 清洗历史消息：旧版本把错误拼在 content 里（> ⚠️ gateway 502: {...}），
 *  提取到独立的 error 字段并翻译成人话，避免刷新后还看到一坨 JSON+HTML。
 *  content 现在是块数组，尾巴一般落在最后一个 text 块上。 */
function migrateLegacyError(m: ViewMessage): ViewMessage {
  if (m.role !== 'assistant') return m;
  const text = messageText(m);
  if (!text) return m;
  const match = text.match(/\n\n> ⚠️ (gateway \d+: .+)$/s);
  if (!match) return m;
  const content = [...m.content];
  for (let i = content.length - 1; i >= 0; i--) {
    const b = content[i];
    if (b.type !== 'text') continue;
    const idx = b.text.indexOf(match[0]);
    if (idx >= 0) content[i] = { type: 'text', text: b.text.slice(0, idx) };
    break;
  }
  return { ...m, content, error: friendlyGatewayError(502, match[1].replace(/^gateway (\d+): /, '')) };
}

/** 会话归属元数据（workspace/source/taskId/runId/handoffFrom/handoffTo/forkFrom/permission），单独存 JSON 方便扩展 */
type SessionMeta = Pick<Session, 'workspace' | 'source' | 'taskId' | 'runId' | 'parentId' | 'handoffFrom' | 'handoffTo' | 'forkFrom' | 'permission' | 'worktreeBranch' | 'worktreeSource' | 'worktreeBaseBranch' | 'worktreeBaseCommit' | 'spawnedFrom' | 'archived' | 'pinned' | 'lastReadAt' | 'lastFinishStatus'>;
interface SessionRow {
  id: string;
  title: string;
  messages: string;
  updated_at: number;
  meta: string | null;
}

function parseHandoffLink(raw: unknown): Session['handoffFrom'] {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { sessionId?: unknown; title?: unknown };
  if (typeof r.sessionId !== 'string' || !r.sessionId) return undefined;
  return { sessionId: r.sessionId, title: typeof r.title === 'string' && r.title ? r.title : '原会话' };
}

/** 校验并归一化会话分叉来源指针（任一必需字段非法则返回 undefined，兼容旧库数据） */
function parseForkLink(raw: unknown): Session['forkFrom'] {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { sessionId?: unknown; messageId?: unknown; ts?: unknown };
  if (typeof r.sessionId !== 'string' || !r.sessionId.trim()) return undefined;
  if (typeof r.messageId !== 'string' || !r.messageId.trim()) return undefined;
  if (typeof r.ts !== 'number' || !Number.isFinite(r.ts)) return undefined;
  return { sessionId: r.sessionId, messageId: r.messageId, ts: r.ts };
}

export function parseSessionPermission(raw: unknown): SessionPermission | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { mode?: unknown; allow?: unknown; deny?: unknown };
  if (r.mode !== 'default' && r.mode !== 'strict' && r.mode !== 'plan') return undefined;
  const clean = (arr: unknown) =>
    Array.isArray(arr) ? [...new Set(arr.filter((x): x is string => typeof x === 'string' && !!x.trim()))] : [];
  // run_command 禁止整工具级会话放行
  const allow = clean(r.allow).filter((name) => name !== 'run_command');
  const deny = clean(r.deny);
  return { mode: r.mode, allow, deny };
}

function parseSessionMeta(raw: string | null): SessionMeta {
  try {
    const m = JSON.parse(raw || '{}') as SessionMeta;
    const handoffFrom = parseHandoffLink(m.handoffFrom);
    const handoffTo = parseHandoffLink(m.handoffTo);
    const spawnedFrom = parseHandoffLink(m.spawnedFrom);
    const forkFrom = parseForkLink(m.forkFrom);
    const permission = parseSessionPermission(m.permission);
    return {
      ...(typeof m.workspace === 'string' && m.workspace ? { workspace: m.workspace } : {}),
      ...(m.source === 'task' || m.source === 'subagent' ? { source: m.source } : {}),
      ...(typeof m.taskId === 'string' && m.taskId ? { taskId: m.taskId } : {}),
      ...(typeof m.runId === 'string' && m.runId ? { runId: m.runId } : {}),
      ...(typeof m.parentId === 'string' && m.parentId ? { parentId: m.parentId } : {}),
      ...(handoffFrom ? { handoffFrom } : {}),
      ...(handoffTo ? { handoffTo } : {}),
      ...(spawnedFrom ? { spawnedFrom } : {}),
      ...(forkFrom ? { forkFrom } : {}),
      ...(permission ? { permission } : {}),
      ...(typeof m.worktreeBranch === 'string' && m.worktreeBranch ? { worktreeBranch: m.worktreeBranch } : {}),
      ...(typeof m.worktreeSource === 'string' && m.worktreeSource ? { worktreeSource: m.worktreeSource } : {}),
      ...(typeof m.worktreeBaseBranch === 'string' && m.worktreeBaseBranch ? { worktreeBaseBranch: m.worktreeBaseBranch } : {}),
      ...(typeof m.worktreeBaseCommit === 'string' && m.worktreeBaseCommit ? { worktreeBaseCommit: m.worktreeBaseCommit } : {}),
      ...(m.archived === true ? { archived: true } : {}),
      ...(m.pinned === true ? { pinned: true } : {}),
      ...(typeof m.lastReadAt === 'number' && Number.isFinite(m.lastReadAt) ? { lastReadAt: m.lastReadAt } : {}),
      ...(m.lastFinishStatus === 'done' || m.lastFinishStatus === 'ask' || m.lastFinishStatus === 'error'
        ? { lastFinishStatus: m.lastFinishStatus } : {}),
    };
  } catch { return {}; }
}

/** 存量会话一次性迁移（通过 PRAGMA user_version 门控，避免每次启动全量读取数百 MB 会话 JSON）：
 *  - 旧版本把错误拼在 content 里 → 提取到独立 error 字段并翻译成人话；
 *  - 老定时任务会话没有 source 标记 → 用「首条用户消息 ≈ 任务 prompt」补标记。
 *  逐条按 id 读取，绝不一次性把全库大 JSON 读进内存；完成后标记 user_version=1。 */
const SESSION_SCHEMA_VERSION = 1;
function migrateSessionsOnce(): void {
  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  if ((versionRow?.user_version ?? 0) >= SESSION_SCHEMA_VERSION) return;

  const tasks = (db.prepare('SELECT data FROM tasks').all() as { data: string }[])
    .map((r) => { try { return JSON.parse(r.data) as { id: string; prompt: string }; } catch { return null; } })
    .filter((t): t is { id: string; prompt: string } => !!t);
  const stubs = db.prepare('SELECT id, meta FROM sessions').all() as { id: string; meta: string | null }[];
  const getMsgStmt = db.prepare('SELECT messages FROM sessions WHERE id=?');
  const updStmt = db.prepare('UPDATE sessions SET messages=?, meta=? WHERE id=?');
  for (const stub of stubs) {
    const rawRow = getMsgStmt.get(stub.id) as { messages?: string } | undefined;
    if (!rawRow?.messages) continue;
    let msgs: ViewMessage[];
    try { msgs = JSON.parse(rawRow.messages) as ViewMessage[]; } catch { continue; }
    const meta = parseSessionMeta(stub.meta);
    let changed = false;
    msgs = msgs.map((raw) => {
      // 数据模型升级：content 从 string + tools 数组升成块数组（见 shared 的 ContentBlock）。
      // 只转旧格式，已是数组的跳过——否则每次启动都会以为有变化、反复写库。
      let m = raw;
      if (!Array.isArray((m as unknown as { content?: unknown }).content)) {
        // 第一次真要改库之前留个整库快照：这个迁移会重写所有老会话的 messages
        const bak = path.join(DATA_DIR, 'paw.db.bak-before-content-blocks');
        if (!existsSync(bak)) { try { copyFileSync(path.join(DATA_DIR, 'paw.db'), bak); } catch { /* 备份失败不阻塞迁移 */ } }
        m = normalizeMessage(raw as unknown as Record<string, unknown>);
        changed = true;
      }
      const n = migrateLegacyError(m);
      if (n !== m) changed = true;
      return n;
    });
    let { workspace, source, taskId } = meta;
    if (!source) {
      const firstUserMsg = msgs.find((m) => m.role === 'user');
      const firstUser = firstUserMsg ? messageText(firstUserMsg).trim() : '';
      if (firstUser) {
        const match = tasks.find((t) => {
          const p = t.prompt?.trim();
          if (!p) return false;
          // 会话首条消息可能是 prompt 原文，或 prompt 前 24 字（标题场景）；双向前缀匹配
          return firstUser.startsWith(p.slice(0, 40)) || p.startsWith(firstUser.slice(0, 40));
        });
        if (match) { source = 'task'; taskId = match.id; changed = true; }
      }
    }
    if (!changed) continue;
    updStmt.run(JSON.stringify(msgs), serializeSessionMeta({ ...meta, workspace, source, taskId }), stub.id);
  }
  db.exec(`PRAGMA user_version = ${SESSION_SCHEMA_VERSION}`);
}
migrateSessionsOnce();

/** 会话列表：只返回摘要（不解析消息 JSON），正文按需走 getSession */
export function listSessionSummaries(): SessionSummary[] {
  const rows = db.prepare('SELECT id, title, updated_at, meta FROM sessions ORDER BY updated_at DESC').all() as unknown as { id: string; title: string; updated_at: number; meta: string | null }[];
  return rows.map((r) => ({ id: r.id, title: r.title, updatedAt: r.updated_at, ...parseSessionMeta(r.meta) }));
}

export function getSession(id: string): Session | null {
  const r = db.prepare('SELECT id, title, messages, updated_at, meta FROM sessions WHERE id=?').get(id) as unknown as SessionRow | undefined;
  return r ? {
    id: r.id, title: r.title, messages: JSON.parse(r.messages), updatedAt: r.updated_at,
    ...parseSessionMeta(r.meta),
  } : null;
}

const selSearchIndexStmt = db.prepare(
  'SELECT rowid, msg_idx, message_id, role, text FROM session_search_index WHERE session_id=? ORDER BY msg_idx ASC, rowid ASC',
);
const delSearchRowStmt = db.prepare('DELETE FROM session_search_index WHERE rowid=?');
const delSearchIndexStmt = db.prepare('DELETE FROM session_search_index WHERE session_id=?');
const insSearchIndexStmt = db.prepare(
  'INSERT INTO session_search_index(session_id, msg_idx, message_id, role, text, text_lower) VALUES(?,?,?,?,?,?)',
);
const upsertSearchMetaStmt = db.prepare(`INSERT INTO session_search_meta(session_id, updated_at) VALUES(?,?)
  ON CONFLICT(session_id) DO UPDATE SET updated_at=excluded.updated_at`);

/** 增量同步单个会话的轻量文本索引（仅对发生变化的 user/assistant 文本行做 FTS5 增删，避免流式期间反复全量重建） */
function reindexSessionMessages(
  sessionId: string,
  updatedAt: number,
  source: Session['source'] | undefined,
  messages: readonly ViewMessage[],
): void {
  if (source === 'task' || source === 'subagent') {
    delSearchIndexStmt.run(sessionId);
    upsertSearchMetaStmt.run(sessionId, updatedAt);
    return;
  }

  const desired: Array<{ msgIdx: number; messageId: string; role: string; text: string }> = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const flat = messageText(m).replace(/\s+/g, ' ').trim();
    if (!flat) continue;
    desired.push({ msgIdx: i, messageId: m.id, role: m.role, text: flat });
  }

  const existing = selSearchIndexStmt.all(sessionId) as Array<{
    rowid: number; msg_idx: number; message_id: string; role: string; text: string;
  }>;

  // 快路径：内容完全一致时零 FTS5 写入（长会话流式工具调用或改标题时最常见）
  if (
    existing.length === desired.length
    && existing.every((row, idx) => {
      const d = desired[idx];
      return row.msg_idx === d.msgIdx && row.message_id === d.messageId && row.role === d.role && row.text === d.text;
    })
  ) {
    upsertSearchMetaStmt.run(sessionId, updatedAt);
    return;
  }

  // 仅增量更新发生变化的行（通常只是最新 1 条流式 assistant 消息）
  const existingByKey = new Map<string, typeof existing[number]>();
  const staleRowIds: number[] = [];
  for (const row of existing) {
    const key = `${row.msg_idx}:${row.message_id}:${row.role}`;
    if (existingByKey.has(key)) staleRowIds.push(row.rowid);
    else existingByKey.set(key, row);
  }

  const toInsert: typeof desired = [];
  for (const d of desired) {
    const key = `${d.msgIdx}:${d.messageId}:${d.role}`;
    const prev = existingByKey.get(key);
    if (prev && prev.text === d.text) {
      existingByKey.delete(key);
      continue;
    }
    if (prev) {
      staleRowIds.push(prev.rowid);
      existingByKey.delete(key);
    }
    toInsert.push(d);
  }
  for (const leftover of existingByKey.values()) staleRowIds.push(leftover.rowid);

  for (const rowid of staleRowIds) delSearchRowStmt.run(rowid);
  for (const d of toInsert) {
    insSearchIndexStmt.run(sessionId, d.msgIdx, d.messageId, d.role, d.text, d.text.toLowerCase());
  }
  upsertSearchMetaStmt.run(sessionId, updatedAt);
}

/** 增量补齐尚未建索引或已更新的历史会话（逐条按 id 读取，绝不把全库大 JSON 一次性读入内存） */
function syncMissingSearchIndex(maxBatch?: number): number {
  const limitSql = maxBatch ? ` LIMIT ${Math.max(1, Math.floor(maxBatch))}` : '';
  const stale = db.prepare(`
    SELECT s.id, s.updated_at, s.meta
    FROM sessions s
    LEFT JOIN session_search_meta m ON s.id = m.session_id
    WHERE m.session_id IS NULL OR m.updated_at != s.updated_at
    ORDER BY s.updated_at DESC${limitSql}
  `).all() as unknown as { id: string; updated_at: number; meta: string | null }[];
  if (!stale.length) return 0;

  const getMsgsStmt = db.prepare('SELECT messages FROM sessions WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of stale) {
      const meta = parseSessionMeta(row.meta);
      let msgs: ViewMessage[] = [];
      if (meta.source !== 'task' && meta.source !== 'subagent') {
        const raw = getMsgsStmt.get(row.id) as { messages?: string } | undefined;
        if (raw?.messages) {
          try {
            const parsed = JSON.parse(raw.messages);
            if (Array.isArray(parsed)) msgs = parsed as ViewMessage[];
          } catch { /* 忽略损坏 JSON */ }
        }
      }
      reindexSessionMessages(row.id, row.updated_at, meta.source, msgs);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return stale.length;
}

// 启动后空闲时分批预热旧会话搜索索引（unref 避免阻塞单测/CLI 进程退出）
function scheduleSearchIndexWarmup(): void {
  const tick = () => {
    try {
      const n = syncMissingSearchIndex(10);
      if (n >= 10) setTimeout(tick, 30).unref?.();
    } catch { /* 预热失败不影响主流程，查询时会兜底同步 */ }
  };
  setTimeout(tick, 500).unref?.();
}
scheduleSearchIndexWarmup();

interface SearchCandidateRow {
  session_id: string;
  title: string;
  updated_at: number;
  meta: string | null;
  message_id: string;
  role: 'user' | 'assistant';
  text: string;
  text_lower: string;
}

/** 历史消息正文检索：走轻量纯文本索引 + FTS5 trigram，毫秒级响应，不读大 JSON 与 base64 */
export function searchSessions(
  query: string,
  opts: { workspace?: string; limit?: number } = {},
): SessionSearchResult[] {
  const needle = query.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!needle) return [];
  const limit = Math.min(50, Math.max(1, Math.floor(opts.limit ?? 50)));
  // 确保任何尚未预热的新/旧会话都已入索引（日常 0 行待同步，耗时 <0.1ms）
  syncMissingSearchIndex();

  const fetchLimit = opts.workspace ? Math.min(400, limit * 8) : limit;
  let rows: SearchCandidateRow[] = [];
  let usedFts = false;

  // >=3 字符走 FTS5 trigram 倒排索引（毫秒级）；<3 字符或 FTS 异常时回退轻量表 instr 扫描
  if (needle.length >= 3) {
    try {
      const ftsQuery = `"${needle.replace(/"/g, '""')}"`;
      rows = db.prepare(`
        SELECT i.session_id, s.title, s.updated_at, s.meta, i.message_id, i.role, i.text, i.text_lower
        FROM session_search_fts f
        JOIN session_search_index i ON i.rowid = f.rowid
        JOIN sessions s ON s.id = i.session_id
        WHERE session_search_fts MATCH ?
        ORDER BY s.updated_at DESC, i.msg_idx DESC
        LIMIT ?
      `).all(ftsQuery, fetchLimit) as unknown as SearchCandidateRow[];
      usedFts = true;
    } catch {
      rows = [];
    }
  }
  if (!usedFts) {
    rows = db.prepare(`
      SELECT i.session_id, s.title, s.updated_at, s.meta, i.message_id, i.role, i.text, i.text_lower
      FROM session_search_index i
      JOIN sessions s ON s.id = i.session_id
      WHERE instr(i.text_lower, ?) > 0
      ORDER BY s.updated_at DESC, i.msg_idx DESC
      LIMIT ?
    `).all(needle, fetchLimit) as unknown as SearchCandidateRow[];
  }

  const results: SessionSearchResult[] = [];
  for (const r of rows) {
    const meta = parseSessionMeta(r.meta);
    if (meta.source === 'task' || meta.source === 'subagent') continue;
    if (opts.workspace && meta.workspace !== opts.workspace) continue;
    const idx = r.text_lower.indexOf(needle);
    if (idx < 0) continue;
    const start = Math.max(0, idx - 60);
    const end = Math.min(r.text.length, idx + needle.length + 60);
    const snippet = (start > 0 ? '…' : '') + r.text.slice(start, end) + (end < r.text.length ? '…' : '');
    results.push({
      sessionId: r.session_id,
      title: r.title,
      updatedAt: r.updated_at,
      ...(meta.workspace ? { workspace: meta.workspace } : {}),
      messageId: r.message_id,
      role: r.role,
      snippet,
    });
    if (results.length >= limit) break;
  }
  return results;
}

function serializeSessionMeta(s: SessionMeta): string {
  return JSON.stringify({
    workspace: s.workspace,
    source: s.source,
    taskId: s.taskId,
    runId: s.runId,
    parentId: s.parentId,
    handoffFrom: s.handoffFrom,
    handoffTo: s.handoffTo,
    spawnedFrom: s.spawnedFrom,
    forkFrom: s.forkFrom ? parseForkLink(s.forkFrom) : undefined,
    permission: s.permission ? parseSessionPermission(s.permission) : undefined,
    worktreeBranch: s.worktreeBranch,
    worktreeSource: s.worktreeSource,
    worktreeBaseBranch: s.worktreeBaseBranch,
    worktreeBaseCommit: s.worktreeBaseCommit,
    ...(s.archived ? { archived: true } : {}),
    ...(s.pinned ? { pinned: true } : {}),
    ...(typeof s.lastReadAt === 'number' && Number.isFinite(s.lastReadAt) ? { lastReadAt: s.lastReadAt } : {}),
    ...(s.lastFinishStatus ? { lastFinishStatus: s.lastFinishStatus } : {}),
  });
}

/** 仅更新单个会话的 permission 元数据，绝不碰 messages（避免侧栏未加载正文时误清空历史） */
export function updateSessionPermission(id: string, permission: SessionPermission): SessionPermission | null {
  const clean = parseSessionPermission(permission);
  if (!clean) return null;
  const row = db.prepare('SELECT meta FROM sessions WHERE id=?').get(id) as { meta: string | null } | undefined;
  if (!row) return null;
  const meta = parseSessionMeta(row.meta);
  meta.permission = clean;
  db.prepare('UPDATE sessions SET meta=? WHERE id=?').run(serializeSessionMeta(meta), id);
  return clean;
}

/** 仅更新单个会话的 workspace 归属：侧栏拖拽换工作区 / 拖出工作区降级为普通会话用。
 *  workspace=null 清掉归属。同样绝不碰 messages。返回 false = 会话不存在。 */
export function updateSessionWorkspace(id: string, workspace: string | null): boolean {
  const row = db.prepare('SELECT meta FROM sessions WHERE id=?').get(id) as { meta: string | null } | undefined;
  if (!row) return false;
  const meta = parseSessionMeta(row.meta);
  if (workspace) meta.workspace = workspace;
  else delete meta.workspace;
  db.prepare('UPDATE sessions SET meta=? WHERE id=?').run(serializeSessionMeta(meta), id);
  return true;
}

/** 仅更新单个会话的 archived 归档标记，绝不碰 messages。返回 false = 会话不存在。 */
export function updateSessionArchived(id: string, archived: boolean): boolean {
  const row = db.prepare('SELECT meta FROM sessions WHERE id=?').get(id) as { meta: string | null } | undefined;
  if (!row) return false;
  const meta = parseSessionMeta(row.meta);
  if (archived) meta.archived = true;
  else delete meta.archived;
  db.prepare('UPDATE sessions SET meta=? WHERE id=?').run(serializeSessionMeta(meta), id);
  return true;
}

/** 仅更新单个会话的 pinned 置顶标记，绝不碰 messages。返回 false = 会话不存在。 */
export function updateSessionPinned(id: string, pinned: boolean): boolean {
  const row = db.prepare('SELECT meta FROM sessions WHERE id=?').get(id) as { meta: string | null } | undefined;
  if (!row) return false;
  const meta = parseSessionMeta(row.meta);
  if (pinned) meta.pinned = true;
  else delete meta.pinned;
  db.prepare('UPDATE sessions SET meta=? WHERE id=?').run(serializeSessionMeta(meta), id);
  return true;
}

/** 仅更新单个会话的异步收件箱阅读水位 / 收尾状态，绝不碰 messages。 */
export function updateSessionReadState(
  id: string,
  patch: { lastReadAt?: number; lastFinishStatus?: 'done' | 'ask' | 'error' | null },
): boolean {
  const row = db.prepare('SELECT meta, updated_at FROM sessions WHERE id=?').get(id) as
    { meta: string | null; updated_at: number } | undefined;
  if (!row) return false;
  const meta = parseSessionMeta(row.meta);
  if (typeof patch.lastReadAt === 'number' && Number.isFinite(patch.lastReadAt)) {
    meta.lastReadAt = patch.lastReadAt;
  }
  if (patch.lastFinishStatus === null) {
    delete meta.lastFinishStatus;
  } else if (patch.lastFinishStatus) {
    meta.lastFinishStatus = patch.lastFinishStatus;
  }
  db.prepare('UPDATE sessions SET meta=? WHERE id=?').run(serializeSessionMeta(meta), id);
  return true;
}

/** 批量把指定会话（或所有含未读水位的会话）标为已读，绝不碰 messages。 */
export function markSessionsRead(ids: string[] | null, readAt: number): number {
  const rows = ids && ids.length > 0
    ? db.prepare(`SELECT id, meta, updated_at FROM sessions WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids)
    : db.prepare('SELECT id, meta, updated_at FROM sessions').all();
  const typed = rows as Array<{ id: string; meta: string | null; updated_at: number }>;
  const stmt = db.prepare('UPDATE sessions SET meta=? WHERE id=?');
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const r of typed) {
      const meta = parseSessionMeta(r.meta);
      const isUnread = typeof meta.lastReadAt === 'number' && r.updated_at > meta.lastReadAt;
      if (!ids && !isUnread) continue;
      meta.lastReadAt = Math.max(readAt, r.updated_at);
      stmt.run(serializeSessionMeta(meta), r.id);
      changed++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return changed;
}

export function upsertTurnTrace(sessionId: string, trace: TurnTrace): void {
  db.prepare(`INSERT INTO turn_traces(session_id, turn_id, at, data) VALUES(?, ?, ?, ?)
    ON CONFLICT(session_id, turn_id) DO UPDATE SET at=excluded.at, data=excluded.data`)
    .run(sessionId, trace.turnId, trace.at, JSON.stringify(trace));
}

export function listTurnTraces(sessionId: string): TurnTrace[] {
  const rows = db.prepare('SELECT data FROM turn_traces WHERE session_id=? ORDER BY at DESC').all(sessionId) as { data: string }[];
  const out: TurnTrace[] = [];
  for (const r of rows) {
    try { out.push(JSON.parse(r.data) as TurnTrace); } catch { /* 跳过损坏记录 */ }
  }
  return out;
}

/** 聚合每轮实测用量：只认 turn_traces.usage，缺字段的老记录跳过，不混读 context_samples */
export function getSessionUsage(sessionId: string): SessionUsage {
  const rows = db.prepare('SELECT data FROM turn_traces WHERE session_id=? ORDER BY at DESC').all(sessionId) as { data: string }[];
  const total = { prompt: 0, completion: 0, rounds: 0 };
  const turns: SessionUsage['turns'] = [];
  for (const r of rows) {
    let t: TurnTrace;
    try { t = JSON.parse(r.data) as TurnTrace; } catch { continue; }
    const prompt = typeof t.usage?.prompt === 'number' && Number.isFinite(t.usage.prompt) ? t.usage.prompt : 0;
    const completion = typeof t.usage?.completion === 'number' && Number.isFinite(t.usage.completion) ? t.usage.completion : 0;
    if (!prompt && !completion) continue;
    const rounds = typeof t.rounds === 'number' && Number.isFinite(t.rounds) ? t.rounds : 0;
    turns.push({
      turnId: t.turnId, at: t.at, prompt, completion, rounds,
      ...(typeof t.model === 'string' && t.model ? { model: t.model } : {}),
    });
    total.prompt += prompt;
    total.completion += completion;
    total.rounds += rounds;
  }
  return { turns: turns.reverse(), total };
}

export function upsertSession(s: Session): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO sessions(id,title,messages,updated_at,meta) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, messages=excluded.messages, updated_at=excluded.updated_at, meta=excluded.meta`)
      .run(s.id, s.title, JSON.stringify(s.messages), s.updatedAt, serializeSessionMeta(s));
    reindexSessionMessages(s.id, s.updatedAt, s.source, s.messages || []);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function upsertSessions(list: Session[]): void {
  if (!list.length) return;
  if (list.length === 1) { upsertSession(list[0]); return; }
  const stmt = db.prepare(`INSERT INTO sessions(id,title,messages,updated_at,meta) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, messages=excluded.messages, updated_at=excluded.updated_at, meta=excluded.meta`);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const s of list) {
      stmt.run(s.id, s.title, JSON.stringify(s.messages), s.updatedAt, serializeSessionMeta(s));
      reindexSessionMessages(s.id, s.updatedAt, s.source, s.messages || []);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export interface ContextCheckpoint {
  covered: number;
  digest: string;
  summary: string;
}

export function getContextCheckpoint(id: string): ContextCheckpoint | null {
  const row = db.prepare('SELECT covered, digest, summary FROM context_checkpoints WHERE session_id=?').get(id);
  return row ? { covered: Number(row.covered), digest: String(row.digest), summary: String(row.summary) } : null;
}

export function saveContextCheckpoint(id: string, previous: ContextCheckpoint | null, next: ContextCheckpoint): boolean {
  if (!previous) {
    return db.prepare(`INSERT INTO context_checkpoints(session_id, covered, digest, summary) VALUES(?, ?, ?, ?)
      ON CONFLICT(session_id) DO NOTHING`).run(id, next.covered, next.digest, next.summary).changes === 1;
  }
  return db.prepare(`UPDATE context_checkpoints SET covered=?, digest=?, summary=?
    WHERE session_id=? AND covered=? AND digest=? AND summary=?`)
    .run(next.covered, next.digest, next.summary, id, previous.covered, previous.digest, previous.summary).changes === 1;
}

export function addContextSample(id: string, sample: object): void {
  db.prepare('INSERT INTO context_samples(session_id, at, data) VALUES(?, ?, ?)').run(id, Date.now(), JSON.stringify(sample));
}

export function getContextSamples(id: string): object[] {
  const rows = db.prepare('SELECT at, data FROM context_samples WHERE session_id=? ORDER BY at, seq').all(id);
  return rows.map(row => ({ ...JSON.parse(String(row.data)), at: Number(row.at) }));
}

function parseContextCategory(raw: unknown): ContextCategory | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const keys = ['system', 'skills', 'dialog', 'toolResult', 'agentTools', 'mcp', 'images'] as const;
  if (keys.every((k) => Number.isFinite(r[k]))) {
    const out = {} as ContextCategory;
    for (const k of keys) out[k] = Number(r[k]);
    return out;
  }
  // 兼容旧版 6 字段历史样本（system/user/assistant/tool/tools/images），避免老会话打开丢失分项
  const legacyKeys = ['system', 'user', 'assistant', 'tool', 'tools', 'images'] as const;
  if (legacyKeys.every((k) => Number.isFinite(r[k]))) {
    return {
      system: Number(r.system),
      skills: 0,
      dialog: Number(r.user) + Number(r.assistant),
      toolResult: Number(r.tool),
      agentTools: Number(r.tools),
      mcp: 0,
      images: Number(r.images),
    };
  }
  return undefined;
}

export function getContextReading(id: string, turnId: string, since?: number): ContextReading | null {
  let row = db.prepare(`SELECT data FROM context_samples WHERE session_id=? AND json_extract(data,'$.turnId')=?
    ORDER BY at DESC, seq DESC LIMIT 1`).get(id, turnId);
  if (!row && since !== undefined) {
    // 旧记录没有 turnId。用保存的助手耗时封住右边界，避免回退后读到已撤销轮次。
    const messages = getSession(id)?.messages ?? [];
    const index = messages.findIndex(m => m.role === 'user' && m.id === turnId && m.ts === since);
    const reply = index >= 0 ? messages[index + 1] : undefined;
    if (reply?.role === 'assistant' && reply.durationMs !== undefined) {
      row = db.prepare(`SELECT data FROM context_samples WHERE session_id=? AND at BETWEEN ? AND ?
        AND json_extract(data,'$.turnId') IS NULL ORDER BY at DESC, seq DESC LIMIT 1`)
        .get(id, since, reply.ts + reply.durationMs);
    }
  }
  if (!row) return null;
  const { usage, estimatedTokens, thresholdTokens, byCategory: rawCat } = JSON.parse(String(row.data));
  const byCategory = parseContextCategory(rawCat);
  const budgetTokens = Number.isFinite(thresholdTokens) && thresholdTokens > 0 ? thresholdTokens : undefined;
  if (Number.isFinite(usage?.prompt) && Number.isFinite(usage?.completion)) {
    return {
      tokens: usage.prompt,
      estimated: false,
      ...(budgetTokens ? { budgetTokens } : {}),
      ...(byCategory ? { byCategory } : {}),
    };
  }
  return Number.isFinite(estimatedTokens)
    ? {
        tokens: estimatedTokens,
        estimated: true,
        ...(budgetTokens ? { budgetTokens } : {}),
        ...(byCategory ? { byCategory } : {}),
      }
    : null;
}

export function deleteSessionMessages(sessionId: string, messageIds: string[]): { session: Session; deletedCount: number } | null {
  const existing = getSession(sessionId);
  if (!existing) return null;
  const target = new Set(messageIds);
  const nextMessages = existing.messages.filter((m) => !target.has(m.id));
  const deletedCount = existing.messages.length - nextMessages.length;
  if (deletedCount === 0) return { session: existing, deletedCount: 0 };
  const updated: Session = {
    ...existing,
    messages: nextMessages,
    updatedAt: Date.now(),
  };
  upsertSession(updated);
  // 消息被删除后上下文覆盖位置与摘要不再匹配，清掉旧 checkpoint 避免下轮注入过时摘要
  db.prepare('DELETE FROM context_checkpoints WHERE session_id=?').run(sessionId);
  return { session: updated, deletedCount };
}

function removeSessionData(id?: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (id === undefined) {
      db.exec('DELETE FROM context_checkpoints; DELETE FROM context_samples; DELETE FROM turn_traces; DELETE FROM session_search_index; DELETE FROM session_search_meta; DELETE FROM sessions');
    } else {
      db.prepare('DELETE FROM context_checkpoints WHERE session_id=?').run(id);
      db.prepare('DELETE FROM context_samples WHERE session_id=?').run(id);
      db.prepare('DELETE FROM turn_traces WHERE session_id=?').run(id);
      db.prepare('DELETE FROM session_search_index WHERE session_id=?').run(id);
      db.prepare('DELETE FROM session_search_meta WHERE session_id=?').run(id);
      db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function deleteSession(id: string): void {
  removeSessionData(id);
}

export function clearSessions(): void {
  removeSessionData();
}

// ---------------- 定时任务 ----------------
function rowToTask(r: Record<string, unknown>): ScheduledTask {
  return JSON.parse(r.data as string) as ScheduledTask;
}

export function listTasks(): ScheduledTask[] {
  const rows = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all() as Record<string, unknown>[];
  return rows.map(rowToTask);
}

export function getTask(id: string): ScheduledTask | null {
  const r = db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Record<string, unknown> | undefined;
  return r ? rowToTask(r) : null;
}

export function upsertTask(t: ScheduledTask): void {
  db.prepare(`INSERT INTO tasks(id,data,enabled,created_at) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data, enabled=excluded.enabled`)
    .run(t.id, JSON.stringify(t), t.enabled ? 1 : 0, t.createdAt);
}

export function deleteTask(id: string): void {
  db.prepare('DELETE FROM tasks WHERE id=?').run(id);
  db.prepare('DELETE FROM task_runs WHERE task_id=?').run(id);
}

export function touchTask(id: string, at: number): void {
  const t = getTask(id);
  if (t) { t.lastRun = at; upsertTask(t); }
}

export function addRun(run: TaskRun): void {
  db.prepare('INSERT INTO task_runs(id,task_id,at,ok,output,seconds) VALUES(?,?,?,?,?,?)')
    .run(run.id, run.taskId, run.at, run.ok ? 1 : 0, run.output, run.seconds);
}

export function listRuns(taskId?: string, limit = 50): TaskRun[] {
  const rows = (taskId
    ? db.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY at DESC LIMIT ?').all(taskId, limit)
    : db.prepare('SELECT * FROM task_runs ORDER BY at DESC LIMIT ?').all(limit)) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: r.id as string, taskId: r.task_id as string, at: r.at as number,
    ok: !!r.ok, output: r.output as string, seconds: r.seconds as number,
  }));
}

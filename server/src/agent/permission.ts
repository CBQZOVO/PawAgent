// 按会话 + 工作区工具权限鉴权与审批挂起管理：
// 基于 @paw/kernel 的一阶谓词规则表（DEFAULT_PERMISSION_RULES）+ 模式规则匹配 + 全称谓词 Shell 只读验证器，
// 支持 default / strict / plan 三种模式、按工作区实时生效的细粒度规则（~/.paw/workspace-permissions.json）及冲突检查。
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { PermissionDecision, SessionPermission, WorkspacePermission } from '@paw/shared';
import { isReadOnlySql } from '../tools/sql.js';
import {
  analyzeShellReadOnly,
  DEFAULT_PERMISSION_RULES,
  detectPermissionConflicts,
  evaluatePermissionPolicy,
  EXPLICIT_DENY_REASON,
  isSafeReadOnlyShellCommand,
  matchesPermissionRules,
  parsePermissionRule,
  PLAN_MODE_DENY_REASON,
  recommendPermissionRule,
  verifyPolicyRuleTable,
  type PolicyVerdict,
  type ToolExecutionContext,
  type ToolRuntime,
} from '@paw/kernel';
import { pawPlugins } from '../plugins/index.js';
import { isMcpToolReadOnly } from '../mcp.js';
import { parseSessionPermission, updateSessionPermission } from '../db.js';
import { dataFile, LEGACY_DIRS } from '../paths.js';

export {
  analyzeShellReadOnly,
  DEFAULT_PERMISSION_RULES,
  detectPermissionConflicts,
  EXPLICIT_DENY_REASON,
  isSafeReadOnlyShellCommand,
  matchesPermissionRules,
  parsePermissionRule,
  PLAN_MODE_DENY_REASON,
  recommendPermissionRule,
  verifyPolicyRuleTable,
};

export const WORKSPACE_DENY_REASON = '该操作在当前工作区已被设为禁止';

/** 内部控制类/纯展示工具不弹确认卡（subagent 内部工具执行会继承父会话 authorize） */
const INTERNAL_SAFE_TOOLS = new Set(['todo_write', 'render_mermaid', 'render_table', 'ask_user', 'structured_output', 'subagent']);

export const APPROVAL_TIMEOUT_MS = 300_000;

/** 全局许可只存工具名，且只作为新会话 allow 的默认值；不追溯已有会话 */
const GLOBAL_PERMISSIONS_FILE = dataFile('permissions.json', LEGACY_DIRS);
/** 工作区许可统一存 ~/.paw/workspace-permissions.json，按工作区绝对路径作 key，不污染项目仓库且对工作区内会话实时生效 */
const WORKSPACE_PERMISSIONS_FILE = dataFile('workspace-permissions.json', LEGACY_DIRS);

/** 默认高风险操作：未命中工作区显式 allow 规则且无法静态证明只读时，无视会话白名单逐次授权（显式拒绝仍生效）。 */
const FORCE_ASK_TOOLS = new Set([
  'git_push', 'git_revert',
  'docker_container_manage', 'docker_image_manage', 'docker_network_manage',
  'docker_volume_manage', 'docker_system_prune', 'docker_compose_manage',
  'k8s_apply', 'k8s_delete', 'k8s_patch', 'k8s_exec', 'k8s_port_forward',
  'k8s_cp', 'k8s_context', 'k8s_scale', 'k8s_rollout', 'k8s_set_env',
]);
/** 无法静态判定副作用的工具与 Git 推送/回滚不能进跨工作区全局白名单；按工作区放行请写入 workspace-permissions.json */
const GLOBAL_FORBIDDEN_TOOLS = new Set(['run_command', 'run_python', 'run_powershell', 'sql_query', 'browser_act', 'call_api', 'http_request', 'git_push', 'git_revert']);
/** 这些工具不能通过 allow_session 整工具常驻放行，确认卡上提供按工作区细粒度规则放行或单次允许 */
const NO_SESSION_ALLOW_TOOLS = new Set(['run_command', 'call_api', 'http_request', 'browser_act', ...FORCE_ASK_TOOLS]);

export function sanitizeGlobalAllow(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || GLOBAL_FORBIDDEN_TOOLS.has(name) || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

export async function loadGlobalAllow(): Promise<string[]> {
  try {
    const d = JSON.parse(await readFile(GLOBAL_PERMISSIONS_FILE, 'utf-8')) as { allow?: unknown };
    return sanitizeGlobalAllow(d?.allow);
  } catch {
    return [];
  }
}

let globalPermWriteChain: Promise<void> = Promise.resolve();
let globalPermSeq = 0;

export async function saveGlobalAllow(raw: unknown): Promise<string[]> {
  const allow = sanitizeGlobalAllow(raw);
  const run = async () => {
    await mkdir(path.dirname(GLOBAL_PERMISSIONS_FILE), { recursive: true });
    const tmp = `${GLOBAL_PERMISSIONS_FILE}.${process.pid}.${++globalPermSeq}.tmp`;
    await writeFile(tmp, JSON.stringify({ allow }, null, 2) + '\n', 'utf-8');
    await rename(tmp, GLOBAL_PERMISSIONS_FILE);
  };
  const next = globalPermWriteChain.then(run, run);
  globalPermWriteChain = next.catch(() => {});
  await next;
  return allow;
}

export function defaultPermission(): SessionPermission {
  return { mode: 'default', allow: [], deny: [] };
}

export function normalizePermission(raw?: SessionPermission): SessionPermission {
  return parseSessionPermission(raw) ?? defaultPermission();
}

export function normalizeWorkspacePermKey(workspace?: string | null): string | null {
  const s = typeof workspace === 'string' ? workspace.trim() : '';
  return s ? path.resolve(s) : null;
}

export function sanitizeWorkspaceRules(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const parsed = parsePermissionRule(item);
    if (!parsed || out.includes(parsed.raw)) continue;
    out.push(parsed.raw);
  }
  return out;
}

export function normalizeWorkspacePermission(raw?: unknown): WorkspacePermission {
  if (!raw || typeof raw !== 'object') return { allow: [], deny: [] };
  const r = raw as { allow?: unknown; deny?: unknown };
  return {
    allow: sanitizeWorkspaceRules(r.allow),
    deny: sanitizeWorkspaceRules(r.deny),
  };
}

let wsPermCache: { mtimeMs: number; size: number; map: Record<string, WorkspacePermission> } | null = null;

export async function loadAllWorkspacePermissions(): Promise<Record<string, WorkspacePermission>> {
  try {
    const st = await stat(WORKSPACE_PERMISSIONS_FILE);
    if (wsPermCache && wsPermCache.mtimeMs === st.mtimeMs && wsPermCache.size === st.size) {
      return wsPermCache.map;
    }
    const raw = JSON.parse(await readFile(WORKSPACE_PERMISSIONS_FILE, 'utf-8')) as unknown;
    const map: Record<string, WorkspacePermission> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const key = normalizeWorkspacePermKey(k);
        if (!key) continue;
        const norm = normalizeWorkspacePermission(v);
        if (norm.allow.length || norm.deny.length) map[key] = norm;
      }
    }
    wsPermCache = { mtimeMs: st.mtimeMs, size: st.size, map };
    return map;
  } catch {
    wsPermCache = null;
    return {};
  }
}

export async function loadWorkspacePermission(workspace?: string | null): Promise<WorkspacePermission> {
  const key = normalizeWorkspacePermKey(workspace);
  if (!key) return { allow: [], deny: [] };
  const map = await loadAllWorkspacePermissions();
  const hit = map[key];
  return hit ? { allow: [...hit.allow], deny: [...hit.deny] } : { allow: [], deny: [] };
}

let wsPermWriteChain: Promise<void> = Promise.resolve();
let wsPermSeq = 0;

async function mutateWorkspacePermissions<T>(
  fn: (map: Record<string, WorkspacePermission>) => T,
): Promise<T> {
  let result!: T;
  const run = async () => {
    const current = { ...(await loadAllWorkspacePermissions()) };
    result = fn(current);
    const cleaned: Record<string, WorkspacePermission> = {};
    for (const [k, v] of Object.entries(current)) {
      const key = normalizeWorkspacePermKey(k);
      if (!key) continue;
      const norm = normalizeWorkspacePermission(v);
      if (norm.allow.length || norm.deny.length) cleaned[key] = norm;
    }
    if (Object.keys(cleaned).length === 0) {
      await unlink(WORKSPACE_PERMISSIONS_FILE).catch(() => {});
      wsPermCache = null;
      return;
    }
    await mkdir(path.dirname(WORKSPACE_PERMISSIONS_FILE), { recursive: true });
    const tmp = `${WORKSPACE_PERMISSIONS_FILE}.${process.pid}.${++wsPermSeq}.tmp`;
    await writeFile(tmp, JSON.stringify(cleaned, null, 2) + '\n', 'utf-8');
    await rename(tmp, WORKSPACE_PERMISSIONS_FILE);
    const st = await stat(WORKSPACE_PERMISSIONS_FILE).catch(() => null);
    wsPermCache = st ? { mtimeMs: st.mtimeMs, size: st.size, map: cleaned } : null;
  };
  const next = wsPermWriteChain.then(run, run);
  wsPermWriteChain = next.catch(() => {});
  await next;
  return result;
}

export async function saveWorkspacePermission(
  workspace: string,
  raw: { allow?: unknown; deny?: unknown },
): Promise<WorkspacePermission> {
  const key = normalizeWorkspacePermKey(workspace);
  if (!key) throw new Error('工作区路径不能为空');
  return mutateWorkspacePermissions((map) => {
    const next = normalizeWorkspacePermission(raw);
    if (next.allow.length || next.deny.length) map[key] = next;
    else delete map[key];
    return next;
  });
}

export async function addWorkspacePermissionRule(
  workspace: string,
  kind: 'allow' | 'deny',
  rawRule: string,
): Promise<{ ok: boolean; rule?: string; permission: WorkspacePermission }> {
  const key = normalizeWorkspacePermKey(workspace);
  const parsed = parsePermissionRule(rawRule);
  if (!key || !parsed) {
    return { ok: false, permission: await loadWorkspacePermission(workspace) };
  }
  const permission = await mutateWorkspacePermissions((map) => {
    const prev = map[key] ?? { allow: [], deny: [] };
    const rule = parsed.raw;
    const next: WorkspacePermission = kind === 'allow'
      ? { allow: [...new Set([...prev.allow, rule])], deny: prev.deny.filter((r) => r !== rule) }
      : { allow: prev.allow.filter((r) => r !== rule), deny: [...new Set([...prev.deny, rule])] };
    if (next.allow.length || next.deny.length) map[key] = next;
    else delete map[key];
    return next;
  });
  return { ok: true, rule: parsed.raw, permission };
}

/** 从工具参数中提取引用的凭证编码列表（用于强审批拦截与审批卡展示） */
function extractCredentialCodes(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof args.credential === 'string' && args.credential.trim()) out.push(args.credential.trim());
  if (Array.isArray(args.credentials)) {
    for (const item of args.credentials) {
      if (typeof item === 'string' && item.trim() && !out.includes(item.trim())) out.push(item.trim());
    }
  }
  return out;
}

/**
 * 返回某次工具调用的完整权限裁决（含命中的规则 ID 与拒绝提示文案）。
 * 优先级（Fail-Closed）：
 *   1. 工作区显式 deny（含 default 模式）
 *   2. 非 plan 模式下且未命中会话 deny 时，工作区显式 allow 规则可直接放行（含高危工具及参数模式规则）
 *   3. 未命中工作区放行的高风险写操作保持逐次确认（尊重会话显式 deny）
 *   4. 其余走 @paw/kernel 声明式规则表（plan 只读护栏 > 会话规则 > 模式兜底）
 */
/** 生成按工具+凭证 code 精细授权的规则名，避免把某次凭证放行扩大到所有凭证 */
export function credentialAllowRule(tool: string, credCode: string): string {
  return `${tool}(cred:${credCode})`;
}

function hasScopedCredAllow(allowList: string[], tool: string, creds: string[]): boolean {
  return creds.length > 0 && creds.every((c) => allowList.includes(credentialAllowRule(tool, c)));
}

export function evaluateToolPermissionVerdict(
  name: string,
  args: Record<string, unknown>,
  permission: SessionPermission,
  workspacePermission?: WorkspacePermission,
): PolicyVerdict {
  const wsAllow = workspacePermission?.allow ?? [];
  const wsDeny = workspacePermission?.deny ?? [];
  if (wsDeny.length > 0 && matchesPermissionRules(wsDeny, name, args, 'deny')) {
    return {
      effect: 'deny',
      matchedRuleId: 'workspace-explicit-deny',
      reason: WORKSPACE_DENY_REASON,
    };
  }

  const injectedCreds = extractCredentialCodes(args);
  const injectsCredIntoShell = (name === 'run_command' || name === 'run_python' || name === 'run_powershell') && injectedCreds.length > 0;
  const isInternalSafe = INTERNAL_SAFE_TOOLS.has(name);
  const isPluginReadOnly = pawPlugins.isReadOnly(name, args);
  const isMcpReadOnly = isMcpToolReadOnly(name);
  const isMutatingApi = name === 'call_api' ? pawPlugins.isMutating('call_api', args) : true;
  // 携带 credentials 的命令绝不能走只读自动放行（防止 `env`/`printenv` 套出密钥）
  const isReadOnlyShell = !injectsCredIntoShell
    && name === 'run_command'
    && typeof args.cmd === 'string'
    && isSafeReadOnlyShellCommand(args.cmd);

  const inSessionDeny = matchesPermissionRules(permission.deny, name, args, 'deny');
  if (injectsCredIntoShell) {
    if (inSessionDeny) {
      return {
        effect: 'deny',
        matchedRuleId: 'explicit-deny',
        reason: EXPLICIT_DENY_REASON,
      };
    }
    if (permission.mode !== 'plan' && hasScopedCredAllow(wsAllow, name, injectedCreds)) {
      return {
        effect: 'allow',
        matchedRuleId: 'workspace-credential-allow',
      };
    }
    if (permission.mode !== 'plan' && hasScopedCredAllow(permission.allow, name, injectedCreds)) {
      return {
        effect: 'allow',
        matchedRuleId: 'session-credential-allow',
      };
    }
    return {
      effect: 'ask',
      matchedRuleId: 'credential-injection-approval',
      reason: `向命令注入凭证（${injectedCreds.join(', ')}）需确认；可按本会话或工作区仅对该凭证放行`,
    };
  }
  if (permission.mode !== 'plan' && !inSessionDeny && wsAllow.length > 0
    && matchesPermissionRules(wsAllow, name, args, 'allow')) {
    return {
      effect: 'allow',
      matchedRuleId: 'workspace-rule-allow',
    };
  }

  if (FORCE_ASK_TOOLS.has(name) && !isPluginReadOnly) {
    if (inSessionDeny) {
      return {
        effect: 'deny',
        matchedRuleId: 'explicit-deny',
        reason: EXPLICIT_DENY_REASON,
      };
    }
    return {
      effect: 'ask',
      matchedRuleId: 'forced-interactive-approval',
      reason: '高风险操作默认需逐次授权；可按需加入当前工作区许可',
    };
  }

  return evaluatePermissionPolicy({
    tool: name,
    args,
    permission,
    isInternalSafe,
    isPluginReadOnly,
    isMcpReadOnly,
    isMutatingApi,
    isReadOnlyShell,
  });
}

/** 简化入口：只返回裁决动作（'allow' | 'deny' | 'ask'），兼容既有调用方 */
export function evaluateToolPermission(
  name: string,
  args: Record<string, unknown>,
  permission: SessionPermission,
  workspacePermission?: WorkspacePermission,
): 'allow' | 'deny' | 'ask' {
  return evaluateToolPermissionVerdict(name, args, permission, workspacePermission).effect;
}

export function formatApprovalPrompt(name: string, args: Record<string, unknown>): { title: string; detail: string } {
  const creds = extractCredentialCodes(args);
  const credTag = creds.length > 0 ? `（注入凭证：${creds.join(', ')}）` : '';
  if (name === 'run_command') {
    const cmd = String(args.cmd || '').trim();
    const flag = args.daemon ? '（常驻服务）' : args.background ? '（后台任务）' : '';
    return {
      title: `执行终端命令${flag}${credTag}`,
      detail: cmd || '(空命令)',
    };
  }
  if (name === 'run_python') {
    const code = String(args.code || '').trim();
    const preview = code.length > 500 ? code.slice(0, 500) + '\n…' : code;
    return {
      title: `执行 Python 脚本${credTag}`,
      detail: preview || '(空代码)',
    };
  }
  if (name === 'run_powershell') {
    const script = String(args.script || '').trim();
    const ver = args.version === '5.1' ? ' 5.1' : args.version === '7' ? ' 7' : '';
    const preview = script.length > 500 ? script.slice(0, 500) + '\n…' : script;
    return {
      title: `执行 PowerShell${ver} 脚本${credTag}`,
      detail: preview || '(空脚本)',
    };
  }
  if (name === 'sql_query') {
    const sql = String(args.sql || '').trim();
    const sqlFile = typeof args.sql_file === 'string' ? args.sql_file.trim() : '';
    const readOnly = !sqlFile && isReadOnlySql(sql);
    const db = typeof args.database === 'string' && args.database.trim() ? `（${args.database.trim()}）` : '';
    const preview = sql.length > 500 ? sql.slice(0, 500) + '\n…' : sql;
    return {
      title: `${readOnly ? '执行 SQL 查询' : '执行 SQL 变更'}${db}${credTag}`,
      detail: preview || (sqlFile ? `SQL 文件：${sqlFile}` : '(空 SQL)'),
    };
  }
  if (name === 'browser_act') {
    const action = String(args.action || '');
    const target = args.ref !== undefined ? `ref=${args.ref}` : (args.selector || args.url || '');
    const extraParts: string[] = [];
    if (args.text) {
      const label = action === 'select' ? '选项' : (action === 'wait' ? '等待文本' : '输入');
      extraParts.push(`${label}：${String(args.text).slice(0, 80)}`);
    }
    if (args.key && action === 'press') extraParts.push(`按键：${String(args.key)}`);
    if (args.script) extraParts.push(`\nJS：${String(args.script).slice(0, 200)}`);
    const extra = extraParts.length ? ` ${extraParts.join(' ')}` : '';
    return {
      title: `操作内置浏览器（${action}）`,
      detail: `${target ? `目标：${target}` : '当前页面'}${extra}`,
    };
  }
  if (name === 'git_push') {
    const remote = typeof args.remote === 'string' && args.remote.trim() ? args.remote.trim() : 'origin';
    const branch = typeof args.branch === 'string' && args.branch.trim() ? args.branch.trim() : '当前分支';
    return {
      title: '推送提交到远端',
      detail: `git push ${remote} ${branch}${args.set_upstream === true ? ' -u' : ''}`,
    };
  }
  if (name === 'git_revert') {
    const target = typeof args.commit === 'string' && args.commit.trim() ? args.commit.trim() : 'HEAD';
    return {
      title: '回滚一次提交',
      detail: `git revert --no-edit ${target}（只新增反向提交，不改写历史）`,
    };
  }
  if (name === 'write_file' || name === 'edit_file' || name === 'multi_edit' || name === 'delete_file') {
    const action = name === 'write_file'
      ? '写入文件'
      : name === 'multi_edit'
        ? '批量修改文件'
        : name === 'edit_file'
          ? '修改文件'
          : '删除文件';
    const targetPath = String(args.path || '(未指定路径)');
    const extra = name === 'write_file' && typeof args.content === 'string'
      ? `\n内容长度：${args.content.length} 字符`
      : name === 'edit_file' && typeof args.old_string === 'string'
        ? `\n替换片段：${args.old_string.slice(0, 160)}${args.old_string.length > 160 ? '…' : ''}`
        : name === 'multi_edit' && Array.isArray(args.edits)
          ? `\n修改处数：${args.edits.length} 处`
          : '';
    return {
      title: `${action}：${targetPath}`,
      detail: `路径：${targetPath}${extra}`,
    };
  }
  if (name === 'http_request') {
    const method = String(args.method || 'GET').toUpperCase();
    const url = String(args.url || '');
    const bodyPreview = args.body !== undefined
      ? `\nBody：${(typeof args.body === 'string' ? args.body : JSON.stringify(args.body)).slice(0, 400)}`
      : '';
    return {
      title: `发起 HTTP 请求：${method} ${url.slice(0, 80)}`,
      detail: `${method} ${url}${bodyPreview}`,
    };
  }
  if (name === 'call_api') {
    const conn = String(args.connection || '');
    const method = String(args.method || 'GET').toUpperCase();
    const apiPath = String(args.path || '');
    const bodyPreview = args.body !== undefined
      ? `\nBody：${JSON.stringify(args.body).slice(0, 400)}`
      : args.body_file ? `\nBody 文件：${String(args.body_file)}` : '';
    return {
      title: `调用外部接口：${conn} ${method} ${apiPath}`,
      detail: `${conn} · ${method} ${apiPath}${bodyPreview}`,
    };
  }
  let rawJson = '';
  try {
    rawJson = JSON.stringify(args, (k, v) => (/token|secret|password|authorization|cookie|key/i.test(k) ? '[REDACTED]' : v), 2);
  } catch {
    rawJson = String(args);
  }
  return {
    title: `执行工具：${name}`,
    detail: rawJson.length > 800 ? `${rawJson.slice(0, 800)}\n…（已截断）` : rawJson,
  };
}

interface PendingApproval {
  sessionId: string;
  turnId?: string;
  tool: string;
  workspace?: string;
  suggestedRule?: string;
  resolve: (decision: PermissionDecision, reason?: string) => void;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
  settled: boolean;
}

const pendingApprovals = new Map<string, PendingApproval>();

export function hasPendingApproval(sessionId: string, turnId?: string): boolean {
  for (const entry of pendingApprovals.values()) {
    if (entry.sessionId !== sessionId || entry.settled) continue;
    if (turnId !== undefined && entry.turnId !== turnId) continue;
    return true;
  }
  return false;
}

export function resolveApproval(
  sessionId: string,
  id: string,
  decision: PermissionDecision,
): { ok: boolean; tool?: string; effectiveDecision?: PermissionDecision } {
  const entry = pendingApprovals.get(id);
  if (!entry || entry.settled || entry.sessionId !== sessionId) {
    return { ok: false };
  }
  // 双重护栏：不可整工具会话放行或缺少工作区上下文时自动降级为 allow_once
  let effectiveDecision: PermissionDecision = decision;
  if (NO_SESSION_ALLOW_TOOLS.has(entry.tool) && decision === 'allow_session') {
    effectiveDecision = 'allow_once';
  } else if (decision === 'allow_workspace' && (!entry.workspace || !entry.suggestedRule)) {
    effectiveDecision = 'allow_once';
  }
  entry.settled = true;
  clearTimeout(entry.timer);
  pendingApprovals.delete(id);
  entry.resolve(effectiveDecision);
  return { ok: true, tool: entry.tool, effectiveDecision };
}

export function cancelPendingApprovals(sessionId?: string, reason = '已取消', turnId?: string): void {
  for (const [id, entry] of [...pendingApprovals.entries()]) {
    if (entry.settled) continue;
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    if (turnId !== undefined && entry.turnId !== turnId) continue;
    entry.settled = true;
    clearTimeout(entry.timer);
    pendingApprovals.delete(id);
    entry.resolve('deny', reason);
  }
}

export function createSessionAuthorizer(opts: {
  sessionId?: string;
  turnId?: string;
  workspace?: string | null;
  permission?: SessionPermission;
  timeoutMs?: number;
  onWaitMs?: (ms: number, toolCallId: string) => void;
  onPermissionUpdated?: (perm: SessionPermission) => void;
}): NonNullable<ToolRuntime['authorize']> {
  let current = normalizePermission(opts.permission);
  const timeoutMs = opts.timeoutMs ?? APPROVAL_TIMEOUT_MS;

  return async (
    name: string,
    args: Record<string, unknown>,
    toolCallId: string,
    ctx: ToolExecutionContext,
  ) => {
    const ws = normalizeWorkspacePermKey(opts.workspace ?? ctx.workspace);
    const wsPerm = ws ? await loadWorkspacePermission(ws) : undefined;
    const verdict = evaluateToolPermissionVerdict(name, args, current, wsPerm);
    if (verdict.effect === 'allow') return { decision: 'allow' as const };
    if (verdict.effect === 'deny') {
      return {
        decision: 'deny' as const,
        reason: verdict.reason || EXPLICIT_DENY_REASON,
        rejectedByUser: true,
      };
    }

    // 子代理或无人值守模式绝不弹确认卡，直接拒绝以防卡死或绕过确认护栏
    if ((ctx.depth ?? 0) >= 1 || ctx.unattended) {
      return {
        decision: 'deny' as const,
        reason: current.mode === 'strict'
          ? '当前会话已开启严格确认模式，子代理/后台任务不可自动执行未授权的写入操作'
          : '子代理/后台任务不可自动执行需人工确认的高风险操作（可先在工作区工具许可中显式放行）',
        rejectedByUser: true,
      };
    }

    const sid = opts.sessionId || ctx.sessionId || 'ephemeral';
    const approvalId = `${sid}:${opts.turnId || 'turn'}:${toolCallId}:${randomUUID().slice(0, 6)}`;
    const { title, detail } = formatApprovalPrompt(name, args);
    const injectedCreds = extractCredentialCodes(args);
    const injectsCredIntoShell = (name === 'run_command' || name === 'run_python' || name === 'run_powershell') && injectedCreds.length > 0;
    const suggestedRule = ws
      ? (injectsCredIntoShell && injectedCreds.length === 1
          ? credentialAllowRule(name, injectedCreds[0])
          : recommendPermissionRule(name, args))
      : undefined;
    const options: PermissionDecision[] = NO_SESSION_ALLOW_TOOLS.has(name)
      ? (suggestedRule ? ['allow_once', 'allow_workspace', 'deny', 'deny_session'] : ['allow_once', 'deny', 'deny_session'])
      : (suggestedRule
          ? ['allow_once', 'allow_session', 'allow_workspace', 'deny', 'deny_session']
          : ['allow_once', 'deny', 'allow_session', 'deny_session']);

    ctx.emit({
      type: 'permission_ask',
      id: approvalId,
      toolCallId,
      tool: name,
      title,
      detail,
      options,
      ...(ws ? { workspace: ws } : {}),
      ...(suggestedRule ? { suggestedRule } : {}),
    });

    const startedAt = Date.now();
    const { decision, reason } = await new Promise<{ decision: PermissionDecision; reason?: string }>((resolve) => {
      const finish = (d: PermissionDecision, r?: string) => {
        ctx.signal?.removeEventListener('abort', onAbort);
        opts.onWaitMs?.(Math.max(0, Date.now() - startedAt), toolCallId);
        resolve({ decision: d, reason: r });
      };
      const onAbort = () => {
        const cur = pendingApprovals.get(approvalId);
        if (!cur || cur.settled) return;
        cur.settled = true;
        clearTimeout(cur.timer);
        pendingApprovals.delete(approvalId);
        ctx.emit({ type: 'permission_resolved', id: approvalId, status: 'cancelled' });
        finish('deny', '已取消');
      };
      const timer = setTimeout(() => {
        const cur = pendingApprovals.get(approvalId);
        if (!cur || cur.settled) return;
        cur.settled = true;
        pendingApprovals.delete(approvalId);
        ctx.emit({ type: 'permission_resolved', id: approvalId, status: 'timeout' });
        finish('deny', '等待确认超时');
      }, timeoutMs);
      timer.unref?.();

      pendingApprovals.set(approvalId, {
        sessionId: sid,
        turnId: opts.turnId,
        tool: name,
        workspace: ws ?? undefined,
        suggestedRule,
        resolve: finish,
        timer,
        startedAt,
        settled: false,
      });
      if (ctx.signal?.aborted) {
        onAbort();
      } else {
        ctx.signal?.addEventListener('abort', onAbort, { once: true });
      }
    });

    if (decision === 'allow_workspace') {
      if (ws && suggestedRule) {
        await addWorkspacePermissionRule(ws, 'allow', suggestedRule);
      }
      return { decision: 'allow' as const };
    }

    if (decision === 'allow_session' && name !== 'run_command') {
      const additions = injectsCredIntoShell
        ? injectedCreds.map((c) => credentialAllowRule(name, c))
        : [name];
      const next: SessionPermission = {
        mode: current.mode,
        allow: [...new Set([...current.allow, ...additions])],
        deny: current.deny.filter((t) => t !== name),
      };
      current = next;
      if (opts.sessionId) updateSessionPermission(opts.sessionId, next);
      opts.onPermissionUpdated?.(next);
      ctx.emit({ type: 'permission_updated', permission: next });
      return { decision: 'allow' as const };
    }
    if (decision === 'deny_session') {
      const next: SessionPermission = {
        mode: current.mode,
        allow: current.allow.filter((t) => t !== name),
        deny: [...new Set([...current.deny, name])],
      };
      current = next;
      if (opts.sessionId) updateSessionPermission(opts.sessionId, next);
      opts.onPermissionUpdated?.(next);
      ctx.emit({ type: 'permission_updated', permission: next });
      return { decision: 'deny' as const, reason: '用户已在本会话禁止该工具', rejectedByUser: true };
    }
    if (decision === 'allow_once') {
      return { decision: 'allow' as const };
    }
    return { decision: 'deny' as const, reason: reason || '用户拒绝', rejectedByUser: true };
  };
}

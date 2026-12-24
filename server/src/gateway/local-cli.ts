// 本地 Agent CLI 适配器：自动探测本机安装的 Claude Code / Codex / CodeBuddy (cbc) / AntiGravity (agy)
// 及其真实可用模型列表，按各自 CLI 分组暴露到模型选择器（id 格式：cli:<cliId>:<model>）。
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentEvent, ChatMessage } from '@paw/shared';
import { buildShellEnv } from '../tools/background.js';
import type { StreamDelta } from './client.js';
import { buildMcpBridgeConfig } from './mcp-bridge.js';

const execFileAsync = promisify(execFile);

export const LOCAL_CLI_MODEL_PREFIX = 'cli:';
export const LOCAL_CLI_GROUP = '本地 Agent CLI';

export type LocalCliId = 'claude' | 'codex' | 'codebuddy' | 'agy' | 'qoder';

export interface LocalCliModelItem {
  id: string;
  label: string;
  /** CLI 内置支持的思考强度档位（网关模型不带） */
  efforts?: string[];
  defaultEffort?: string;
  /** agy 等把档位编进模型名的 CLI：档位 → 真实模型 ID */
  effortModelIds?: Record<string, string>;
}

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const CLAUDE_BUILTIN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX_RE = /-(none|minimal|low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_RE = /\s*\((none|minimal|low|medium|high|xhigh|max)\)\s*$/i;

function sortEfforts(levels: Iterable<string>): string[] {
  const uniq = [...new Set([...levels].map((s) => s.toLowerCase().trim()).filter(Boolean))];
  return uniq.sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a as (typeof EFFORT_ORDER)[number]);
    const ib = EFFORT_ORDER.indexOf(b as (typeof EFFORT_ORDER)[number]);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}

interface LocalCliSpec {
  id: LocalCliId;
  label: string;
  bins: string[];
  description: string;
}

export const LOCAL_CLI_SPECS: LocalCliSpec[] = [
  { id: 'claude', label: 'Claude Code', bins: ['claude'], description: 'Anthropic Claude Code CLI' },
  { id: 'codex', label: 'Codex', bins: ['codex'], description: 'OpenAI Codex CLI' },
  { id: 'codebuddy', label: 'CodeBuddy', bins: ['codebuddy', 'cbc'], description: '腾讯 CodeBuddy CLI（cbc）' },
  { id: 'agy', label: 'AntiGravity', bins: ['agy'], description: 'Google AntiGravity CLI（agy）' },
  { id: 'qoder', label: 'Qoder', bins: ['qodercli', 'qoder'], description: 'Qoder CLI（qodercli）' },
];

export interface LocalCliStatus {
  id: LocalCliId;
  label: string;
  modelId: string;
  description: string;
  available: boolean;
  enabled: boolean;
  /** 是否在无头模式下自动批准工具调用（默认开启，可按 CLI 单独关闭） */
  autoApprove: boolean;
  bin: string | null;
  path: string | null;
  version: string | null;
  models: LocalCliModelItem[];
  /** true 表示正在后台并行探测该 CLI 的版本/模型列表（不影响其它 CLI 先展示） */
  probing?: boolean;
  customPath?: string;
}

interface LocalCliConfigFile {
  disabled?: string[];
  autoApproveDisabled?: string[];
  paths?: Record<string, string>;
}

const CONFIG_PATH = path.join(os.homedir(), '.paw', 'local-cli.json');
const SESSION_MAP_PATH = path.join(os.homedir(), '.paw', 'local-cli-sessions.json');

/** 持久化 Paw sessionId → agy conversation_id 映射，避免每轮冷启动丢弃 Prompt Cache 狂烧额度 */
function readCliSessionMap(): Record<string, string> {
  try {
    if (!existsSync(SESSION_MAP_PATH)) return {};
    const parsed = JSON.parse(readFileSync(SESSION_MAP_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveCliSessionId(key: string, conversationId: string): void {
  if (!key || !conversationId) return;
  try {
    const map = readCliSessionMap();
    if (map[key] === conversationId) return;
    map[key] = conversationId;
    mkdirSync(path.dirname(SESSION_MAP_PATH), { recursive: true });
    writeFileSync(SESSION_MAP_PATH, JSON.stringify(map, null, 2), { mode: 0o600 });
  } catch { /* 落盘失败不影响当轮回复 */ }
}

function getCliSessionId(key?: string): string | undefined {
  if (!key) return undefined;
  const val = readCliSessionMap()[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function isLocalCliModel(model?: string | null): boolean {
  return typeof model === 'string' && model.startsWith(LOCAL_CLI_MODEL_PREFIX);
}

/** 解析 `cli:<cliId>` 或 `cli:<cliId>:<model>`，兼容历史无模型名 ID */
export function parseLocalCliTarget(model: string): { id: LocalCliId; model?: string } | null {
  if (!isLocalCliModel(model)) return null;
  const rest = model.slice(LOCAL_CLI_MODEL_PREFIX.length);
  const sep = rest.indexOf(':');
  const rawId = (sep >= 0 ? rest.slice(0, sep) : rest).trim();
  const hit = LOCAL_CLI_SPECS.find((s) => s.id === rawId);
  if (!hit) return null;
  const subModel = sep >= 0 ? rest.slice(sep + 1).trim() : '';
  return subModel ? { id: hit.id, model: subModel } : { id: hit.id };
}

export function parseLocalCliId(model: string): LocalCliId | null {
  return parseLocalCliTarget(model)?.id ?? null;
}

function dedupeModels(items: LocalCliModelItem[]): LocalCliModelItem[] {
  const seen = new Set<string>();
  const out: LocalCliModelItem[] = [];
  for (const item of items) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: item.label.trim() || id,
      ...(item.efforts?.length ? { efforts: sortEfforts(item.efforts) } : {}),
      ...(item.defaultEffort ? { defaultEffort: item.defaultEffort } : {}),
      ...(item.effortModelIds ? { effortModelIds: item.effortModelIds } : {}),
    });
  }
  return out;
}

/** 解析 `agy models` 输出：`<id>\t<displayName>`，并把 `-low/-medium/-high/-xhigh/-max` 折叠为单条模型 + 思考档位 */
export function parseAgyModelsOutput(stdout: string): LocalCliModelItem[] {
  const byBase = new Map<string, LocalCliModelItem>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const parts = line.split('\t');
    const id = parts[0]?.trim();
    if (!id || /\s/.test(id)) continue;
    const label = parts[1]?.trim() || id;
    const idMatch = EFFORT_SUFFIX_RE.exec(id);
    if (!idMatch) {
      if (!byBase.has(id)) byBase.set(id, { id, label });
      continue;
    }
    const effort = idMatch[1].toLowerCase();
    const baseId = id.slice(0, id.length - idMatch[0].length);
    const baseLabel = label.replace(EFFORT_LABEL_RE, '').trim() || baseId;
    const existing = byBase.get(baseId);
    if (existing) {
      existing.efforts = sortEfforts([...(existing.efforts ?? []), effort]);
      existing.effortModelIds = { ...(existing.effortModelIds ?? {}), [effort]: id };
    } else {
      byBase.set(baseId, {
        id: baseId,
        label: baseLabel,
        efforts: [effort],
        effortModelIds: { [effort]: id },
      });
    }
  }
  return [...byBase.values()].map((item) => {
    if (!item.efforts?.length) return item;
    const sorted = sortEfforts(item.efforts);
    const defaultEffort = sorted.includes('medium')
      ? 'medium'
      : (sorted.includes('high') ? 'high' : sorted[0]);
    return { ...item, efforts: sorted, defaultEffort };
  });
}

/** 解析 `codebuddy --help` 中 `Currently supported: (...)` 列表，并自动提取 `--effort <level>` 档位 */
export function parseCodeBuddyHelpModels(helpText: string): LocalCliModelItem[] {
  const m = /Currently supported:\s*\(([^)]+)\)/i.exec(helpText);
  if (!m) return [];
  const effM = /--effort\s+<[^>]+>[^\n]*\(([^)]+)\)/i.exec(helpText);
  const efforts = effM
    ? sortEfforts(effM[1].split(',').map((s) => s.trim()).filter(Boolean))
    : undefined;
  const defaultEffort = efforts?.length
    ? (efforts.includes('high') ? 'high' : efforts[0])
    : undefined;
  const items = m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((id) => ({
      id,
      label: id,
      ...(efforts?.length ? { efforts, defaultEffort } : {}),
    }));
  return dedupeModels(items);
}

/** 解析 `~/.claude/settings.json` 中的可用模型与默认别名（附带 Claude Code 内置 --effort 档位） */
export function parseClaudeSettingsModels(json: unknown): LocalCliModelItem[] {
  const items: LocalCliModelItem[] = [];
  let modelSettings: Record<string, { effortLevel?: unknown }> = {};
  if (json && typeof json === 'object') {
    const obj = json as {
      model?: unknown;
      env?: Record<string, unknown>;
      modelSettings?: Record<string, { effortLevel?: unknown }>;
    };
    if (obj.modelSettings && typeof obj.modelSettings === 'object') modelSettings = obj.modelSettings;
    const env = obj.env ?? {};
    const envKeys = [
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL',
    ];
    for (const k of envKeys) {
      const v = env[k];
      if (typeof v === 'string' && v.trim()) {
        const id = v.trim();
        const def = typeof modelSettings[id]?.effortLevel === 'string' ? String(modelSettings[id].effortLevel).toLowerCase() : 'high';
        items.push({ id, label: id, efforts: [...CLAUDE_BUILTIN_EFFORTS], defaultEffort: def });
      }
    }
    for (const id of Object.keys(modelSettings)) {
      if (!id.trim()) continue;
      const def = typeof modelSettings[id]?.effortLevel === 'string' ? String(modelSettings[id].effortLevel).toLowerCase() : 'high';
      items.push({ id: id.trim(), label: id.trim(), efforts: [...CLAUDE_BUILTIN_EFFORTS], defaultEffort: def });
    }
    if (typeof obj.model === 'string' && obj.model.trim()) {
      const id = obj.model.trim();
      const def = typeof modelSettings[id]?.effortLevel === 'string' ? String(modelSettings[id].effortLevel).toLowerCase() : 'high';
      items.push({ id, label: id, efforts: [...CLAUDE_BUILTIN_EFFORTS], defaultEffort: def });
    }
  }
  if (!items.length) {
    items.push(
      { id: 'opus', label: 'opus', efforts: [...CLAUDE_BUILTIN_EFFORTS], defaultEffort: 'high' },
      { id: 'sonnet', label: 'sonnet', efforts: [...CLAUDE_BUILTIN_EFFORTS], defaultEffort: 'high' },
      { id: 'haiku', label: 'haiku', efforts: [...CLAUDE_BUILTIN_EFFORTS], defaultEffort: 'medium' },
    );
  }
  return dedupeModels(items);
}

/** 解析 `~/.codex/config.toml` + `model_catalog_json` 中的可用模型及 reasoning levels */
export function parseCodexModelsFromConfig(tomlText: string, catalogJson?: unknown): LocalCliModelItem[] {
  const items: LocalCliModelItem[] = [];
  const defEffortM = /^model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(tomlText);
  const configEffort = defEffortM?.[1]?.trim().toLowerCase();
  const defM = /^model\s*=\s*"([^"]+)"/m.exec(tomlText);
  const catalogBySlug = new Map<string, { efforts?: string[]; defaultEffort?: string }>();
  if (catalogJson && typeof catalogJson === 'object') {
    const models = (catalogJson as { models?: unknown }).models;
    if (Array.isArray(models)) {
      for (const entry of models) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as {
          slug?: unknown; id?: unknown; display_name?: unknown;
          default_reasoning_level?: unknown;
          supported_reasoning_levels?: Array<{ effort?: unknown }>;
        };
        const id = (typeof e.slug === 'string' ? e.slug : typeof e.id === 'string' ? e.id : '').trim();
        if (!id) continue;
        const label = typeof e.display_name === 'string' && e.display_name.trim() ? e.display_name.trim() : id;
        const efforts = Array.isArray(e.supported_reasoning_levels)
          ? sortEfforts(e.supported_reasoning_levels.map((x) => (typeof x?.effort === 'string' ? x.effort : '')).filter(Boolean))
          : undefined;
        const defLevel = typeof e.default_reasoning_level === 'string' ? e.default_reasoning_level.trim().toLowerCase() : undefined;
        catalogBySlug.set(id, { efforts, defaultEffort: defLevel });
        items.push({
          id,
          label,
          ...(efforts?.length ? { efforts, defaultEffort: defLevel || efforts[0] } : {}),
        });
      }
    }
  }
  if (defM?.[1]) {
    const id = defM[1].trim();
    const meta = catalogBySlug.get(id);
    const defaultEffort = configEffort || meta?.defaultEffort;
    items.unshift({
      id,
      label: id,
      ...(meta?.efforts?.length ? { efforts: meta.efforts } : defaultEffort ? { efforts: ['low', 'medium', 'high'] } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return dedupeModels(items);
}

async function probeCliModels(id: LocalCliId, binPath: string, env: NodeJS.ProcessEnv): Promise<LocalCliModelItem[]> {
  try {
    if (id === 'agy') {
      const { stdout } = await execFileAsync(binPath, ['models'], { env, timeout: 12_000, maxBuffer: 1e6 });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length) return parsed;
    }
    if (id === 'codebuddy') {
      const { stdout, stderr } = await execFileAsync(binPath, ['--help'], { env, timeout: 5_000, maxBuffer: 1e6 });
      const parsed = parseCodeBuddyHelpModels(`${stdout}\n${stderr}`);
      if (parsed.length) return parsed;
    }
    if (id === 'claude') {
      const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
      const json = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null;
      return parseClaudeSettingsModels(json);
    }
    if (id === 'codex') {
      const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
      const toml = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '';
      const catM = /^model_catalog_json\s*=\s*"([^"]+)"/m.exec(toml);
      let catalog: unknown = null;
      if (catM?.[1] && existsSync(catM[1])) {
        catalog = JSON.parse(readFileSync(catM[1], 'utf8'));
      }
      return parseCodexModelsFromConfig(toml, catalog);
    }
    if (id === 'qoder') {
      const { stdout, stderr } = await execFileAsync(binPath, ['--help'], { env, timeout: 5_000, maxBuffer: 1e6 });
      const parsed = parseCodeBuddyHelpModels(`${stdout}\n${stderr}`);
      if (parsed.length) return parsed;
      const settingsPath = path.join(os.homedir(), '.qoder', 'settings.json');
      if (existsSync(settingsPath)) {
        const json = JSON.parse(readFileSync(settingsPath, 'utf8')) as { model?: unknown };
        if (typeof json?.model === 'string' && json.model.trim()) {
          return [{ id: json.model.trim(), label: json.model.trim() }];
        }
      }
      return [];
    }
  } catch { /* 单 CLI 探测失败不影响其它 CLI */ }
  return [];
}

export function readLocalCliConfig(): LocalCliConfigFile {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as LocalCliConfigFile;
    return {
      disabled: Array.isArray(parsed.disabled) ? parsed.disabled.filter((x) => typeof x === 'string') : [],
      autoApproveDisabled: Array.isArray(parsed.autoApproveDisabled)
        ? parsed.autoApproveDisabled.filter((x) => typeof x === 'string')
        : [],
      paths: parsed.paths && typeof parsed.paths === 'object' ? parsed.paths : {},
    };
  } catch {
    return {};
  }
}

export function saveLocalCliConfig(patch: {
  id: LocalCliId;
  enabled?: boolean;
  autoApprove?: boolean;
  customPath?: string;
}): void {
  const cur = readLocalCliConfig();
  const disabled = new Set(cur.disabled ?? []);
  const autoApproveDisabled = new Set(cur.autoApproveDisabled ?? []);
  const paths = { ...(cur.paths ?? {}) };
  if (patch.enabled === true) disabled.delete(patch.id);
  if (patch.enabled === false) disabled.add(patch.id);
  if (patch.autoApprove === true) autoApproveDisabled.delete(patch.id);
  if (patch.autoApprove === false) autoApproveDisabled.add(patch.id);
  if (patch.customPath !== undefined) {
    const trimmed = patch.customPath.trim();
    if (trimmed) paths[patch.id] = trimmed;
    else delete paths[patch.id];
  }
  mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(
    CONFIG_PATH,
    JSON.stringify({ disabled: [...disabled], autoApproveDisabled: [...autoApproveDisabled], paths }, null, 2),
    { mode: 0o600 },
  );
  cachedStatuses = null;
}

async function resolveBinary(bin: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (bin.includes('/') || bin.includes('\\')) {
    return existsSync(bin) ? bin : null;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const { stdout } = await execFileAsync(cmd, [bin], { env, timeout: 3000 });
    const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

async function readVersion(binPath: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['--version'], { env, timeout: 3000 });
    const line = (stdout || stderr).split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return line ? line.slice(0, 60) : null;
  } catch {
    return null;
  }
}

let cachedStatuses: { at: number; items: LocalCliStatus[] } | null = null;
const probingTasks = new Map<LocalCliId, Promise<void>>();
let probeInFlight: Promise<LocalCliStatus[]> | null = null;
const CACHE_TTL_MS = 60_000;

function applyEnabledFlags(items: readonly LocalCliStatus[]): LocalCliStatus[] {
  const cfg = readLocalCliConfig();
  const disabled = new Set(cfg.disabled ?? []);
  const autoApproveDisabled = new Set(cfg.autoApproveDisabled ?? []);
  return items.map((item) => ({
    ...item,
    enabled: item.available && !disabled.has(item.id),
    autoApprove: !autoApproveDisabled.has(item.id),
    probing: probingTasks.has(item.id),
  }));
}

export function isLocalCliProbing(): boolean {
  return probingTasks.size > 0 || probeInFlight !== null;
}

/** 单 CLI 并行探测：完成即刻写回缓存，绝不被其它慢速 CLI（如 agy models）拖住 */
function startProbeOne(spec: LocalCliSpec, foundPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  const existing = probingTasks.get(spec.id);
  if (existing) return existing;
  const task = Promise.all([readVersion(foundPath, env), probeCliModels(spec.id, foundPath, env)])
    .then(([version, models]) => {
      if (!cachedStatuses) return;
      cachedStatuses = {
        at: Date.now(),
        items: cachedStatuses.items.map((item) => (
          item.id === spec.id
            ? { ...item, version: version ?? item.version, models: models.length ? models : item.models, probing: false }
            : item
        )),
      };
    })
    .catch(() => { /* 单 CLI 失败不影响其它 CLI */ })
    .finally(() => {
      probingTasks.delete(spec.id);
      if (cachedStatuses) {
        cachedStatuses = {
          ...cachedStatuses,
          items: cachedStatuses.items.map((item) => (item.id === spec.id ? { ...item, probing: false } : item)),
        };
      }
    });
  probingTasks.set(spec.id, task);
  return task;
}

/**
 * 极速并行扫描（<150ms）：
 * - 先并行解析全部二进制路径并立即返回 5 项列表；
 * - 再为每个已安装的 CLI 独立发起后台版本/模型探测，谁先完成谁先刷新展示，不被最慢的 CLI 卡住。
 */
export async function scanLocalAgentClisProgressive(force = false): Promise<LocalCliStatus[]> {
  if (!force && cachedStatuses && Date.now() - cachedStatuses.at < CACHE_TTL_MS) {
    return applyEnabledFlags(cachedStatuses.items);
  }
  const env = buildShellEnv();
  const cfg = readLocalCliConfig();
  const disabled = new Set(cfg.disabled ?? []);
  const autoApproveDisabled = new Set(cfg.autoApproveDisabled ?? []);
  const customPaths = cfg.paths ?? {};
  const prevById = new Map((cachedStatuses?.items ?? []).map((x) => [x.id, x]));

  const items = await Promise.all(LOCAL_CLI_SPECS.map(async (spec): Promise<LocalCliStatus> => {
    const customPath = customPaths[spec.id]?.trim() || undefined;
    const candidates = customPath ? [customPath, ...spec.bins] : spec.bins;
    const resolvedList = await Promise.all(candidates.map((c) => resolveBinary(c, env)));
    const hitIdx = resolvedList.findIndex(Boolean);
    const foundPath = hitIdx >= 0 ? resolvedList[hitIdx] : null;
    const foundBin = hitIdx >= 0 ? candidates[hitIdx] : null;
    const prev = prevById.get(spec.id);
    const keepPrev = prev && prev.path === foundPath;
    return {
      id: spec.id,
      label: spec.label,
      modelId: `${LOCAL_CLI_MODEL_PREFIX}${spec.id}`,
      description: spec.description,
      available: !!foundPath,
      enabled: !!foundPath && !disabled.has(spec.id),
      autoApprove: !autoApproveDisabled.has(spec.id),
      bin: foundBin,
      path: foundPath,
      version: keepPrev ? prev.version : null,
      models: keepPrev ? prev.models : [],
      probing: !!foundPath,
      ...(customPath ? { customPath } : {}),
    };
  }));
  cachedStatuses = { at: Date.now(), items };
  for (const item of items) {
    if (!item.available || !item.path) continue;
    const spec = LOCAL_CLI_SPECS.find((s) => s.id === item.id)!;
    void startProbeOne(spec, item.path, env);
  }
  return applyEnabledFlags(cachedStatuses.items);
}

/**
 * 同步读取已缓存的本地 CLI 探测结果（0ms，绝不阻塞网关 /api/models）。
 * 若缓存为空或已过期，则在后台异步触发并行渐进扫描，下一轮刷新自动带上最新结果。
 */
export function getCachedLocalAgentClis(): LocalCliStatus[] {
  const stale = !cachedStatuses || Date.now() - cachedStatuses.at >= CACHE_TTL_MS;
  if (stale && probingTasks.size === 0 && !probeInFlight) {
    void scanLocalAgentClisProgressive(true).catch(() => { /* 后台探测失败不影响网关 */ });
  }
  return cachedStatuses ? applyEnabledFlags(cachedStatuses.items) : [];
}

export async function detectLocalAgentClis(force = false): Promise<LocalCliStatus[]> {
  if (!force && cachedStatuses && Date.now() - cachedStatuses.at < CACHE_TTL_MS && probingTasks.size === 0) {
    return applyEnabledFlags(cachedStatuses.items);
  }
  if (probeInFlight) {
    return applyEnabledFlags(await probeInFlight);
  }
  probeInFlight = (async () => {
    const env = buildShellEnv();
    const items = await scanLocalAgentClisProgressive(force);
    await Promise.all(items.map((item) => {
      if (!item.available || !item.path) return Promise.resolve();
      const spec = LOCAL_CLI_SPECS.find((s) => s.id === item.id)!;
      return startProbeOne(spec, item.path, env);
    }));
    return cachedStatuses?.items ?? items;
  })().finally(() => {
    probeInFlight = null;
  });
  return applyEnabledFlags(await probeInFlight);
}

/** 把探测到的 CLI 模型展开为模型选择器条目：按各 CLI 独立分组，不再只给一个笼统的 CLI 名 */
export function expandCliModelsForPicker(clis: readonly LocalCliStatus[]): Array<{
  id: string;
  group: string;
  label: string;
  rate: null;
  vision: false;
  source: 'local-cli';
  version: string | null;
  efforts?: string[];
  defaultEffort?: string;
}> {
  const out: Array<{
    id: string;
    group: string;
    label: string;
    rate: null;
    vision: false;
    source: 'local-cli';
    version: string | null;
    efforts?: string[];
    defaultEffort?: string;
  }> = [];
  for (const cli of clis) {
    if (!cli.available || !cli.enabled) continue;
    if (cli.models.length > 0) {
      for (const m of cli.models) {
        out.push({
          id: `${LOCAL_CLI_MODEL_PREFIX}${cli.id}:${m.id}`,
          group: cli.label,
          label: m.label,
          rate: null,
          vision: false,
          source: 'local-cli',
          version: cli.version,
          ...(m.efforts?.length ? { efforts: m.efforts } : {}),
          ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        });
      }
    } else {
      out.push({
        id: cli.modelId,
        group: LOCAL_CLI_GROUP,
        label: cli.label,
        rate: null,
        vision: false,
        source: 'local-cli',
        version: cli.version,
      });
    }
  }
  return out;
}

/** 把 Paw 对话消息转成给本地 Agent CLI 的提示词（单轮直传正文，多轮附带简短历史上下文） */
export function formatMessagesForLocalCli(messages: readonly ChatMessage[]): string {
  const nonSystem = messages.filter((m) => m.role !== 'system');
  if (!nonSystem.length) return '';
  if (nonSystem.length === 1) return typeof nonSystem[0].content === 'string' ? nonSystem[0].content : '';
  const lastIdx = nonSystem.length - 1;
  const latest = nonSystem[lastIdx];
  const history = nonSystem.slice(0, lastIdx)
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map((m) => `[${m.role === 'user' ? '用户' : '助手'}]\n${m.content.trim().slice(0, 4000)}`);
  const latestText = typeof latest.content === 'string' ? latest.content.trim() : '';
  if (!history.length) return latestText;
  return `<conversation_history>\n${history.join('\n\n')}\n</conversation_history>\n\n${latestText}`;
}

export interface ParsedCliToolEvent {
  phase: 'start' | 'done';
  id: string;
  name: string;
  summary?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  output?: string;
}

export interface ParsedCliLine {
  text?: string;
  reasoning?: string;
  toolEvents?: ParsedCliToolEvent[];
  conversationId?: string;
  isSnapshot?: boolean;
  isFinal?: boolean;
}

function toolSummary(name: string, input: unknown): string {
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const hint = ['file_path', 'path', 'Path', 'command', 'CommandLine', 'cmd', 'toolSummary', 'pattern', 'query', 'url', 'ToolName']
    .map((k) => args[k])
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return hint ? `${name} ${hint.trim().slice(0, 80)}` : name;
}

/** 归一化 agy 的 tool_info.parameters 字段名（Path → path、CommandLine → cmd），适配 Paw 原生卡片展示 */
function normalizeCliToolArgs(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  if (typeof src.Path === 'string' && !out.path) out.path = src.Path;
  if (typeof src.CommandLine === 'string' && !out.cmd) out.cmd = src.CommandLine;
  return out;
}

function stringifyToolResult(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

/**
 * 解析各本地 CLI `--output-format stream-json` / Codex `--json` 输出的单行 NDJSON：
 * - 正文（text）、纯思维链（reasoning）、结构化工具事件（toolEvents）严格分离，
 *   让 Paw 原生分别渲染「深度思考」与独立「工具卡片」，绝不混在一起；
 * - 非 JSON 行按纯文本流直接透传。
 */
export function parseCliStreamLine(line: string): ParsedCliLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) {
    return { text: `${line}\n` };
  }
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { text: `${line}\n` };
  }

  // AntiGravity (`agy --output-format stream-json`) 使用 `obj.event` 而非 `obj.type`
  if (obj.event === 'init') {
    const cid = typeof obj.conversation_id === 'string' && obj.conversation_id ? obj.conversation_id : undefined;
    return cid ? { conversationId: cid } : null;
  }

  if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const su = obj.step_update as Record<string, unknown>;
    const cid = typeof su.conversation_id === 'string' && su.conversation_id ? su.conversation_id : undefined;
    const stepType = typeof su.step_type === 'string' ? su.step_type : '';
    const state = typeof su.state === 'string' ? su.state : '';
    const stepId = `agy-step-${String(su.step_index ?? '0')}`;
    const textDelta = typeof su.text_delta === 'string' && su.text_delta
      ? su.text_delta
      : typeof su.text === 'string' && su.text && stepType === 'agent_response'
        ? su.text
        : undefined;
    const thinkingDelta = typeof su.thinking_delta === 'string' && su.thinking_delta
      ? su.thinking_delta
      : typeof su.reasoning_delta === 'string' && su.reasoning_delta
        ? su.reasoning_delta
        : typeof su.thinking === 'string' && su.thinking
          ? su.thinking
          : undefined;
    if (textDelta || thinkingDelta) {
      return {
        ...(textDelta ? { text: textDelta } : {}),
        ...(thinkingDelta ? { reasoning: thinkingDelta } : {}),
        ...(cid ? { conversationId: cid } : {}),
      };
    }
    // agy 工具调用步骤：真实参数在 tool_info.parameters，结果/报错在 tool_info.output / result / error.message
    if (stepType && stepType !== 'user_input' && stepType !== 'system_message' && stepType !== 'agent_response') {
      const toolInfo = su.tool_info && typeof su.tool_info === 'object'
        ? (su.tool_info as Record<string, unknown>)
        : undefined;
      const toolName = typeof su.tool_name === 'string' && su.tool_name
        ? su.tool_name
        : (typeof toolInfo?.name === 'string' && toolInfo.name ? toolInfo.name : stepType);
      const rawArgs = toolInfo?.parameters ?? su.tool_args ?? su.arguments;
      const args = normalizeCliToolArgs(rawArgs);
      if (state === 'DONE' || state === 'ERROR' || state === 'FAILED') {
        const infoErr = toolInfo?.error && typeof toolInfo.error === 'object'
          ? (toolInfo.error as { message?: unknown }).message
          : toolInfo?.error;
        const output = stringifyToolResult(
          toolInfo?.output ?? toolInfo?.result ?? infoErr ?? su.output ?? su.error ?? '',
        ).slice(0, 12_000);
        return {
          ...(cid ? { conversationId: cid } : {}),
          toolEvents: [{
            phase: 'done',
            id: stepId,
            name: toolName,
            ok: state === 'DONE',
            output,
          }],
        };
      }
      return {
        ...(cid ? { conversationId: cid } : {}),
        toolEvents: [{
          phase: 'start',
          id: stepId,
          name: toolName,
          summary: toolSummary(toolName, args),
          args,
        }],
      };
    }
    return cid ? { conversationId: cid } : null;
  }

  if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
    const res = obj.result as Record<string, unknown>;
    const cid = typeof res.conversation_id === 'string' && res.conversation_id ? res.conversation_id : undefined;
    if (typeof res.response === 'string' && res.response) {
      return { text: res.response, isFinal: true, ...(cid ? { conversationId: cid } : {}) };
    }
    return cid ? { conversationId: cid } : null;
  }

  if (obj.type === 'stream_event') {
    const ev = obj.event as Record<string, unknown> | undefined;
    const delta = ev?.delta as Record<string, unknown> | undefined;
    if (typeof delta?.thinking === 'string' && delta.thinking) {
      return { reasoning: delta.thinking };
    }
    if (typeof delta?.text === 'string' && delta.text) {
      return { text: delta.text };
    }
    return null;
  }

  if (obj.type === 'content_block_delta') {
    const delta = obj.delta as Record<string, unknown> | undefined;
    if (typeof delta?.thinking === 'string' && delta.thinking) {
      return { reasoning: delta.thinking };
    }
    if (typeof delta?.reasoning === 'string' && delta.reasoning) {
      return { reasoning: delta.reasoning };
    }
    if (typeof delta?.text === 'string' && delta.text) {
      return { text: delta.text };
    }
    return null;
  }

  if (obj.type === 'assistant') {
    const msg = obj.message as Record<string, unknown> | undefined;
    const content = msg?.content;
    if (Array.isArray(content)) {
      let text = '';
      let reasoning = '';
      const toolEvents: ParsedCliToolEvent[] = [];
      for (let i = 0; i < content.length; i++) {
        const b = content[i];
        if (!b || typeof b !== 'object') continue;
        const blk = b as { type?: string; id?: string; text?: string; thinking?: string; name?: string; input?: unknown };
        if (blk.type === 'text' && typeof blk.text === 'string') text += blk.text;
        else if (blk.type === 'thinking' && typeof blk.thinking === 'string') reasoning += blk.thinking;
        else if (blk.type === 'tool_use' && typeof blk.name === 'string') {
          const id = typeof blk.id === 'string' && blk.id ? blk.id : `cli-tool-${i}-${blk.name}`;
          const args = blk.input && typeof blk.input === 'object' ? (blk.input as Record<string, unknown>) : undefined;
          toolEvents.push({ phase: 'start', id, name: blk.name, summary: toolSummary(blk.name, blk.input), args });
        }
      }
      if (text || reasoning || toolEvents.length) {
        return {
          ...(text ? { text } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(toolEvents.length ? { toolEvents } : {}),
          isSnapshot: true,
        };
      }
    }
    return null;
  }

  // Claude / CodeBuddy 工具回执事件（user.message.content 里携带 tool_result）
  if (obj.type === 'user') {
    const msg = obj.message as Record<string, unknown> | undefined;
    const content = msg?.content;
    if (Array.isArray(content)) {
      const toolEvents: ParsedCliToolEvent[] = [];
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        const blk = b as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
        if (blk.type === 'tool_result' && typeof blk.tool_use_id === 'string' && blk.tool_use_id) {
          toolEvents.push({
            phase: 'done',
            id: blk.tool_use_id,
            name: '',
            ok: blk.is_error !== true,
            output: stringifyToolResult(blk.content).slice(0, 12_000),
          });
        }
      }
      if (toolEvents.length) return { toolEvents };
    }
    return null;
  }

  if (obj.type === 'result') {
    if (typeof obj.result === 'string' && obj.result) {
      return { text: obj.result, isFinal: true };
    }
    return null;
  }

  // Codex `exec --json` JSONL 事件：item.started / item.completed
  if ((obj.type === 'item.started' || obj.type === 'item.completed') && obj.item && typeof obj.item === 'object') {
    const item = obj.item as Record<string, unknown>;
    const itemId = typeof item.id === 'string' && item.id ? item.id : `codex-${String(item.type || 'item')}`;
    if (item.type === 'agent_message' && typeof item.text === 'string' && item.text && obj.type === 'item.completed') {
      return { text: item.text, isSnapshot: true };
    }
    if (item.type === 'reasoning' && typeof item.text === 'string' && item.text && obj.type === 'item.completed') {
      return { reasoning: item.text };
    }
    if (item.type === 'command_execution' && typeof item.command === 'string') {
      if (obj.type === 'item.started') {
        return {
          toolEvents: [{
            phase: 'start',
            id: itemId,
            name: 'shell',
            summary: toolSummary('shell', { command: item.command }),
            args: { command: item.command },
          }],
        };
      }
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
      const out = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      return {
        toolEvents: [{
          phase: 'done',
          id: itemId,
          name: 'shell',
          ok: exitCode === 0,
          output: out.slice(0, 12_000),
        }],
      };
    }
    if (item.type === 'mcp_tool_call' && typeof item.tool === 'string') {
      const args = item.arguments && typeof item.arguments === 'object' ? (item.arguments as Record<string, unknown>) : undefined;
      if (obj.type === 'item.started') {
        return {
          toolEvents: [{ phase: 'start', id: itemId, name: item.tool, summary: toolSummary(item.tool, args), args }],
        };
      }
      return {
        toolEvents: [{
          phase: 'done',
          id: itemId,
          name: item.tool,
          ok: item.error == null,
          output: stringifyToolResult(item.result ?? item.error).slice(0, 12_000),
        }],
      };
    }
    if (obj.type === 'item.completed' && item.type === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const firstPath = changes.find((c) => c && typeof c === 'object' && typeof (c as { path?: unknown }).path === 'string') as { path?: string } | undefined;
      const summary = toolSummary('file_change', { path: firstPath?.path });
      return {
        toolEvents: [
          { phase: 'start', id: itemId, name: 'file_change', summary, args: { changes } },
          { phase: 'done', id: itemId, name: 'file_change', ok: true, output: stringifyToolResult(changes).slice(0, 12_000) },
        ],
      };
    }
    return null;
  }

  if (obj.type === 'thinking' && typeof obj.thinking === 'string' && obj.thinking) {
    return { reasoning: obj.thinking };
  }
  if (typeof obj.reasoning_content === 'string' && obj.reasoning_content) {
    return { reasoning: obj.reasoning_content };
  }
  if (typeof obj.reasoning === 'string' && obj.reasoning) {
    return { reasoning: obj.reasoning };
  }
  if (typeof obj.delta === 'string' && obj.delta) return { text: obj.delta };
  if (typeof obj.text === 'string' && obj.text && obj.type !== 'system' && obj.type !== 'user') {
    return { text: obj.text };
  }
  return null;
}

export function buildCliArgs(
  id: LocalCliId,
  prompt: string,
  model?: string,
  effort?: string,
  autoApprove = true,
  mcpConfigJson?: string,
  conversationId?: string,
): string[] {
  const e = effort?.trim().toLowerCase();
  const mcpArgs = mcpConfigJson ? ['--mcp-config', mcpConfigJson] : [];
  switch (id) {
    case 'claude':
      return [
        '-p', '--output-format', 'stream-json', '--verbose',
        ...(autoApprove ? ['--dangerously-skip-permissions'] : []),
        ...mcpArgs,
        ...(model ? ['--model', model] : []),
        ...(e ? ['--effort', e] : []),
        prompt,
      ];
    case 'codex':
      return [
        'exec', '--json', '--skip-git-repo-check',
        ...(autoApprove ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
        ...(model ? ['-m', model] : []),
        ...(e ? ['-c', `model_reasoning_effort="${e}"`] : []),
        prompt,
      ];
    case 'codebuddy':
      return [
        '-p', '--output-format', 'stream-json',
        ...(autoApprove ? ['--permission-mode', 'bypassPermissions'] : []),
        ...mcpArgs,
        ...(model ? ['--model', model] : []),
        ...(e ? ['--effort', e] : []),
        prompt,
      ];
    case 'agy':
      // agy 的 -p 直接吃紧随其后的值作为 prompt，必须把 --output-format/--model/--effort/--conversation 放前面、-p + prompt 放最后
      return [
        '--output-format', 'stream-json',
        ...(autoApprove ? ['--dangerously-skip-permissions'] : []),
        ...(conversationId ? ['--conversation', conversationId] : []),
        ...(model ? ['--model', model] : []),
        ...(e ? ['--effort', e] : []),
        '-p', prompt,
      ];
    case 'qoder':
      return [
        '-p', '--output-format', 'stream-json',
        ...(autoApprove ? ['--dangerously-skip-permissions'] : []),
        ...(model ? ['--model', model] : []),
        prompt,
      ];
  }
}

export async function* streamLocalCliEvents(
  model: string,
  messages: ChatMessage[],
  signal?: AbortSignal,
  opts?: { cwd?: string | null; effort?: string; sessionId?: string },
): AsyncGenerator<AgentEvent> {
  const target = parseLocalCliTarget(model);
  if (!target) throw new Error(`未知的本地 Agent CLI 模型：${model}`);
  const statuses = await detectLocalAgentClis();
  const status = statuses.find((s) => s.id === target.id);
  if (!status?.available || !status.path) {
    throw new Error(`本机未检测到 ${status?.label ?? target.id} CLI，请先安装或在「打开配置 → 本地 CLI」检查路径`);
  }
  if (!status.enabled) {
    throw new Error(`${status.label} CLI 已停用，请在「打开配置 → 本地 CLI」重新启用`);
  }
  const sessionKey = opts?.sessionId && target.id === 'agy' ? `agy:${opts.sessionId}` : undefined;
  const savedConversationId = getCliSessionId(sessionKey);
  // 续用 agy conversation_id 时只发最新一条 user 消息，命中 Prompt Cache 避免每轮全量重算烧额度
  const prompt = savedConversationId
    ? (() => {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
        return lastUser ? String(lastUser.content).trim() : formatMessagesForLocalCli(messages);
      })()
    : formatMessagesForLocalCli(messages);
  if (!prompt.trim()) throw new Error('提示词为空，无法发送给本地 Agent CLI');

  const meta = target.model ? status.models.find((m) => m.id === target.model) : undefined;
  const chosenEffort = opts?.effort?.trim().toLowerCase() || meta?.defaultEffort;
  // agy 等将档位编进模型名的 CLI：优先映射到真实带后缀的 model ID
  const mappedModel = chosenEffort && meta?.effortModelIds?.[chosenEffort]
    ? meta.effortModelIds[chosenEffort]
    : target.model;
  const flagEffort = mappedModel !== target.model ? undefined : chosenEffort;
  // 给支持临时 --mcp-config 的 CLI（Claude Code / CodeBuddy）挂载 Paw 内置工具桥接
  const mcpConfigJson = target.id === 'claude' || target.id === 'codebuddy'
    ? JSON.stringify(buildMcpBridgeConfig(opts?.cwd))
    : undefined;
  const args = buildCliArgs(target.id, prompt, mappedModel, flagEffort, status.autoApprove, mcpConfigJson, savedConversationId);
  const cwd = opts?.cwd && existsSync(opts.cwd) ? opts.cwd : process.cwd();
  const child = spawn(status.path, args, {
    cwd,
    env: buildShellEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const killChild = () => {
    if (child.killed || child.exitCode !== null) return;
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 1500);
    timer.unref?.();
  };

  if (signal?.aborted) {
    killChild();
    return;
  }
  signal?.addEventListener('abort', killChild, { once: true });

  let stderrBuf = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-4000);
  });

  let stdoutCarry = '';
  let emittedText = '';
  let emittedReasoning = '';
  const openTools = new Map<string, string>();
  const startedTools = new Set<string>();
  const pending: string[] = [];
  let notify: (() => void) | null = null;
  let closed = false;
  let exitCode: number | null = null;
  let spawnError: Error | null = null;

  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutCarry += chunk;
    const lines = stdoutCarry.split(/\r?\n/);
    stdoutCarry = lines.pop() ?? '';
    for (const line of lines) pending.push(line);
    wake();
  });
  child.on('error', (err) => {
    spawnError = err;
    closed = true;
    wake();
  });
  child.on('close', (code) => {
    exitCode = code;
    if (stdoutCarry.trim()) {
      pending.push(stdoutCarry);
      stdoutCarry = '';
    }
    closed = true;
    wake();
  });

  try {
    while (!closed || pending.length > 0) {
      if (signal?.aborted) {
        killChild();
        return;
      }
      if (!pending.length) {
        await new Promise<void>((resolve) => { notify = resolve; });
        continue;
      }
      const line = pending.shift()!;
      const parsed = parseCliStreamLine(line);
      if (parsed?.conversationId && sessionKey) {
        saveCliSessionId(sessionKey, parsed.conversationId);
      }
      if (!parsed || (!parsed.text && !parsed.reasoning && !parsed.toolEvents?.length)) continue;
      if (parsed.reasoning) {
        if (parsed.isSnapshot) {
          if (!emittedReasoning) {
            emittedReasoning = parsed.reasoning;
            yield { type: 'reasoning', delta: parsed.reasoning };
          } else if (parsed.reasoning.startsWith(emittedReasoning) && parsed.reasoning.length > emittedReasoning.length) {
            const tail = parsed.reasoning.slice(emittedReasoning.length);
            emittedReasoning = parsed.reasoning;
            yield { type: 'reasoning', delta: tail };
          } else if (!emittedReasoning.endsWith(parsed.reasoning)) {
            emittedReasoning += parsed.reasoning;
            yield { type: 'reasoning', delta: parsed.reasoning };
          }
        } else {
          emittedReasoning += parsed.reasoning;
          yield { type: 'reasoning', delta: parsed.reasoning };
        }
      }
      if (parsed.toolEvents?.length) {
        for (const te of parsed.toolEvents) {
          if (te.phase === 'start') {
            if (startedTools.has(te.id)) continue;
            startedTools.add(te.id);
            openTools.set(te.id, te.name);
            yield { type: 'tool_start', id: te.id, name: te.name, summary: te.summary, args: te.args };
          } else {
            const name = openTools.get(te.id) ?? te.name ?? 'tool';
            openTools.delete(te.id);
            yield { type: 'tool_done', id: te.id, name, ok: te.ok !== false, output: te.output ?? '' };
          }
        }
      }
      if (!parsed.text) continue;
      if (parsed.isSnapshot) {
        if (!emittedText) {
          emittedText = parsed.text;
          yield { type: 'text', delta: parsed.text };
        } else if (parsed.text.startsWith(emittedText) && parsed.text.length > emittedText.length) {
          const tail = parsed.text.slice(emittedText.length);
          emittedText = parsed.text;
          yield { type: 'text', delta: tail };
        } else if (!emittedText.endsWith(parsed.text)) {
          const sep = emittedText.endsWith('\n') ? '' : '\n\n';
          emittedText += sep + parsed.text;
          yield { type: 'text', delta: sep + parsed.text };
        }
        continue;
      }
      if (parsed.isFinal) {
        if (!emittedText) {
          emittedText = parsed.text;
          yield { type: 'text', delta: parsed.text };
        }
        continue;
      }
      emittedText += parsed.text;
      yield { type: 'text', delta: parsed.text };
    }
    if (signal?.aborted) return;
    if (spawnError) throw spawnError;
    for (const [id, name] of openTools) {
      yield { type: 'tool_done', id, name, ok: !exitCode, output: '' };
    }
    openTools.clear();
    if (exitCode && exitCode !== 0 && !emittedText) {
      const msg = stderrBuf.trim().slice(0, 300) || `退出码 ${exitCode}`;
      throw new Error(`${status.label} 执行失败：${msg}`);
    }
    yield { type: 'done', rounds: 1 };
  } finally {
    signal?.removeEventListener('abort', killChild);
    killChild();
  }
}

export async function* streamLocalCliChat(
  model: string,
  messages: ChatMessage[],
  signal?: AbortSignal,
  opts?: { cwd?: string | null; effort?: string },
): AsyncGenerator<StreamDelta> {
  for await (const ev of streamLocalCliEvents(model, messages, signal, opts)) {
    if (ev.type === 'reasoning') yield { reasoning: ev.delta };
    else if (ev.type === 'text') yield { content: ev.delta };
    else if (ev.type === 'done') yield { finishReason: 'stop' };
  }
}

// 本地 Agent CLI 适配器：自动探测本机安装的 Claude Code / Codex / CodeBuddy (cbc) / AntiGravity (agy)，
// 暴露为「本地 Agent CLI」模型分组（id 格式：cli:<id>），直接复用现有对话流与前端界面。
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChatMessage } from '@paw/shared';
import { buildShellEnv } from '../tools/background.js';
import type { StreamDelta } from './client.js';

const execFileAsync = promisify(execFile);

export const LOCAL_CLI_MODEL_PREFIX = 'cli:';
export const LOCAL_CLI_GROUP = '本地 Agent CLI';

export type LocalCliId = 'claude' | 'codex' | 'codebuddy' | 'agy';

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
];

export interface LocalCliStatus {
  id: LocalCliId;
  label: string;
  modelId: string;
  description: string;
  available: boolean;
  enabled: boolean;
  bin: string | null;
  path: string | null;
  version: string | null;
  customPath?: string;
}

interface LocalCliConfigFile {
  disabled?: string[];
  paths?: Record<string, string>;
}

const CONFIG_PATH = path.join(os.homedir(), '.paw', 'local-cli.json');

export function isLocalCliModel(model?: string | null): boolean {
  return typeof model === 'string' && model.startsWith(LOCAL_CLI_MODEL_PREFIX);
}

export function parseLocalCliId(model: string): LocalCliId | null {
  if (!isLocalCliModel(model)) return null;
  const raw = model.slice(LOCAL_CLI_MODEL_PREFIX.length).trim();
  const hit = LOCAL_CLI_SPECS.find((s) => s.id === raw);
  return hit ? hit.id : null;
}

export function readLocalCliConfig(): LocalCliConfigFile {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as LocalCliConfigFile;
    return {
      disabled: Array.isArray(parsed.disabled) ? parsed.disabled.filter((x) => typeof x === 'string') : [],
      paths: parsed.paths && typeof parsed.paths === 'object' ? parsed.paths : {},
    };
  } catch {
    return {};
  }
}

export function saveLocalCliConfig(patch: { id: LocalCliId; enabled?: boolean; customPath?: string }): void {
  const cur = readLocalCliConfig();
  const disabled = new Set(cur.disabled ?? []);
  const paths = { ...(cur.paths ?? {}) };
  if (patch.enabled === true) disabled.delete(patch.id);
  if (patch.enabled === false) disabled.add(patch.id);
  if (patch.customPath !== undefined) {
    const trimmed = patch.customPath.trim();
    if (trimmed) paths[patch.id] = trimmed;
    else delete paths[patch.id];
  }
  mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify({ disabled: [...disabled], paths }, null, 2), { mode: 0o600 });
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
const CACHE_TTL_MS = 15_000;

export async function detectLocalAgentClis(force = false): Promise<LocalCliStatus[]> {
  if (!force && cachedStatuses && Date.now() - cachedStatuses.at < CACHE_TTL_MS) {
    const cfg = readLocalCliConfig();
    const disabled = new Set(cfg.disabled ?? []);
    return cachedStatuses.items.map((item) => ({
      ...item,
      enabled: item.available && !disabled.has(item.id),
    }));
  }
  const env = buildShellEnv();
  const cfg = readLocalCliConfig();
  const disabled = new Set(cfg.disabled ?? []);
  const customPaths = cfg.paths ?? {};

  const items = await Promise.all(LOCAL_CLI_SPECS.map(async (spec): Promise<LocalCliStatus> => {
    const customPath = customPaths[spec.id]?.trim() || undefined;
    const candidates = customPath ? [customPath, ...spec.bins] : spec.bins;
    let foundPath: string | null = null;
    let foundBin: string | null = null;
    for (const candidate of candidates) {
      const resolved = await resolveBinary(candidate, env);
      if (resolved) {
        foundPath = resolved;
        foundBin = candidate;
        break;
      }
    }
    const version = foundPath ? await readVersion(foundPath, env) : null;
    const available = !!foundPath;
    return {
      id: spec.id,
      label: spec.label,
      modelId: `${LOCAL_CLI_MODEL_PREFIX}${spec.id}`,
      description: spec.description,
      available,
      enabled: available && !disabled.has(spec.id),
      bin: foundBin,
      path: foundPath,
      version,
      ...(customPath ? { customPath } : {}),
    };
  }));
  cachedStatuses = { at: Date.now(), items };
  return items;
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

export interface ParsedCliLine {
  text?: string;
  isSnapshot?: boolean;
  isFinal?: boolean;
}

/**
 * 解析各本地 CLI `--output-format stream-json` 输出的单行 NDJSON；
 * 非 JSON 行按纯文本流直接透传（兼容 codex exec 与普通 stdout）。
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

  // Claude / CodeBuddy stream_event delta
  if (obj.type === 'stream_event') {
    const ev = obj.event as Record<string, unknown> | undefined;
    const delta = ev?.delta as Record<string, unknown> | undefined;
    if (typeof delta?.text === 'string' && delta.text) {
      return { text: delta.text };
    }
    return null;
  }

  // 直接的 content_block_delta 事件
  if (obj.type === 'content_block_delta') {
    const delta = obj.delta as Record<string, unknown> | undefined;
    if (typeof delta?.text === 'string' && delta.text) {
      return { text: delta.text };
    }
    return null;
  }

  // assistant 完整消息快照（Claude Code / CodeBuddy / agy 常见）
  if (obj.type === 'assistant') {
    const msg = obj.message as Record<string, unknown> | undefined;
    const content = msg?.content;
    if (Array.isArray(content)) {
      const text = content
        .filter((b): b is { type?: string; text?: string } => !!b && typeof b === 'object')
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!)
        .join('');
      if (text) return { text, isSnapshot: true };
    }
    return null;
  }

  // result 最终结果兜底
  if (obj.type === 'result') {
    if (typeof obj.result === 'string' && obj.result) {
      return { text: obj.result, isFinal: true };
    }
    return null;
  }

  // 通用 text/delta 字段（兼容不同版本 agy/codebuddy JSON 输出）
  if (typeof obj.delta === 'string' && obj.delta) return { text: obj.delta };
  if (typeof obj.text === 'string' && obj.text && obj.type !== 'system' && obj.type !== 'user') {
    return { text: obj.text };
  }
  return null;
}

export function buildCliArgs(id: LocalCliId, prompt: string): string[] {
  switch (id) {
    case 'claude':
      return ['-p', '--output-format', 'stream-json', '--verbose', prompt];
    case 'codex':
      return ['exec', '--skip-git-repo-check', prompt];
    case 'codebuddy':
      return ['-p', '--output-format', 'stream-json', prompt];
    case 'agy':
      return ['-p', '--output-format', 'stream-json', prompt];
  }
}

export async function* streamLocalCliChat(
  model: string,
  messages: ChatMessage[],
  signal?: AbortSignal,
  opts?: { cwd?: string | null },
): AsyncGenerator<StreamDelta> {
  const cliId = parseLocalCliId(model);
  if (!cliId) throw new Error(`未知的本地 Agent CLI 模型：${model}`);
  const statuses = await detectLocalAgentClis();
  const status = statuses.find((s) => s.id === cliId);
  if (!status?.available || !status.path) {
    throw new Error(`本机未检测到 ${status?.label ?? cliId} CLI，请先安装或在「打开配置 → 本地 CLI」检查路径`);
  }
  if (!status.enabled) {
    throw new Error(`${status.label} CLI 已停用，请在「打开配置 → 本地 CLI」重新启用`);
  }
  const prompt = formatMessagesForLocalCli(messages);
  if (!prompt.trim()) throw new Error('提示词为空，无法发送给本地 Agent CLI');

  const args = buildCliArgs(cliId, prompt);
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
      if (!parsed?.text) continue;
      if (parsed.isSnapshot) {
        if (!emittedText) {
          emittedText = parsed.text;
          yield { content: parsed.text };
        } else if (parsed.text.startsWith(emittedText) && parsed.text.length > emittedText.length) {
          const tail = parsed.text.slice(emittedText.length);
          emittedText = parsed.text;
          yield { content: tail };
        }
        continue;
      }
      if (parsed.isFinal) {
        if (!emittedText) {
          emittedText = parsed.text;
          yield { content: parsed.text };
        }
        continue;
      }
      emittedText += parsed.text;
      yield { content: parsed.text };
    }
    if (signal?.aborted) return;
    if (spawnError) throw spawnError;
    if (exitCode && exitCode !== 0 && !emittedText) {
      const msg = stderrBuf.trim().slice(0, 300) || `退出码 ${exitCode}`;
      throw new Error(`${status.label} 执行失败：${msg}`);
    }
    yield { finishReason: 'stop' };
  } finally {
    signal?.removeEventListener('abort', killChild);
    killChild();
  }
}

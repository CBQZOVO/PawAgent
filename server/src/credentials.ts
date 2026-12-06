// 凭证库（Credentials）：统一管理数据库、K8s kubeconfig、Docker 镜像仓库、TLS 证书、
// 云服务/环境变量 Token 以及任意自定义业务系统登录凭证。
//
// 安全边界：
//   - 元数据存 ~/.paw/credentials.json，密文分离存 ~/.paw/credential-secrets.json（0600）
//   - 密文永远不回传前端、永远不进入模型上下文；模型只能通过 list_credentials 看元数据
//   - kubeconfig / DOCKER_CONFIG / TLS pem 全部物化到 0700 临时目录的 0600 文件，finally 必删
//   - 所有带凭证执行的输出必须经过 redactSecrets 脱敏
import { X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './paths.js';

export type CredentialType =
  | 'database'
  | 'kubeconfig'
  | 'docker_registry'
  | 'tls'
  | 'env'
  | 'custom';

export type CredentialScope =
  | 'sql_query'
  | 'k8s'
  | 'docker'
  | 'shell'
  | 'python'
  | 'connection'
  | 'mcp';

export const CREDENTIAL_TYPES: readonly CredentialType[] = [
  'database',
  'kubeconfig',
  'docker_registry',
  'tls',
  'env',
  'custom',
] as const;

export const CREDENTIAL_SCOPES: readonly CredentialScope[] = [
  'sql_query',
  'k8s',
  'docker',
  'shell',
  'python',
  'connection',
  'mcp',
] as const;

export const DEFAULT_SCOPES_BY_TYPE: Record<CredentialType, CredentialScope[]> = {
  database: ['sql_query'],
  kubeconfig: ['k8s'],
  docker_registry: ['docker', 'shell', 'python'],
  tls: ['connection', 'shell', 'python'],
  env: ['shell', 'python', 'mcp', 'connection'],
  custom: ['connection', 'shell', 'python', 'mcp'],
};

export interface CredentialMeta {
  /** 唯一标识：小写字母开头，字母/数字/下划线/短横线，最长 41 字符 */
  code: string;
  type: CredentialType;
  name: string;
  description?: string;
  /** 允许使用该凭证的工具作用域；留空则使用类型默认作用域 */
  scopes?: CredentialScope[];
  /** 非敏感配置（不同类型字段不同，绝不含密文） */
  config: Record<string, unknown>;
  updatedAt: number;
}

/** 给前端与模型的安全视图：绝不含密文，仅告知已设置的密文字段名 */
export interface CredentialView extends CredentialMeta {
  hasSecret: boolean;
  secretFields: string[];
  effectiveScopes: CredentialScope[];
}

export interface ResolvedCredential {
  meta: CredentialMeta;
  secrets: Record<string, string>;
}

export interface UpsertCredentialInput {
  code: string;
  type: CredentialType;
  name?: string;
  description?: string;
  scopes?: CredentialScope[];
  config?: Record<string, unknown>;
  /**
   * 密文字段增量更新：
   * - 非空字符串：写入/覆盖该字段
   * - null 或空字符串：删除该字段
   * - 字段未出现在对象中（或 secrets 本身为 undefined）：保留原值
   */
  secrets?: Record<string, string | null | undefined>;
  /** 仅允许新建：若 code 已存在则抛 409 冲突，防止不同类型凭证误用同名 code 静默覆盖 */
  createOnly?: boolean;
}

const SECRET_FILE_MODE = 0o600;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function activeDataDir(): string {
  return process.env.PAW_DATA_DIR ? path.resolve(process.env.PAW_DATA_DIR) : DATA_DIR;
}

function metaFilePath(): string {
  return path.join(activeDataDir(), 'credentials.json');
}

function secretsFilePath(): string {
  return path.join(activeDataDir(), 'credential-secrets.json');
}

function ensureDataDir(): void {
  mkdirSync(activeDataDir(), { recursive: true });
}

export function normalizeCredentialCode(code: unknown): string {
  const s = String(code ?? '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,40}$/.test(s)) {
    throw new Error('凭证编码只能用小写字母开头 + 字母/数字/下划线/短横线（最长 41 字符）');
  }
  return s;
}

function normalizeScopes(raw: unknown): CredentialScope[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<CredentialScope>();
  for (const item of raw) {
    if (typeof item === 'string' && (CREDENTIAL_SCOPES as readonly string[]).includes(item)) {
      set.add(item as CredentialScope);
    }
  }
  return set.size > 0 ? [...set] : undefined;
}

export function effectiveScopes(meta: Pick<CredentialMeta, 'type' | 'scopes'>): CredentialScope[] {
  return meta.scopes && meta.scopes.length > 0 ? meta.scopes : DEFAULT_SCOPES_BY_TYPE[meta.type];
}

function optStr(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s || undefined;
}

function optNum(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

function normalizeStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k).trim();
    if (!key || v === undefined || v === null) continue;
    out[key] = String(v);
  }
  return out;
}

function normalizeConfig(type: CredentialType, raw: unknown, secretKeys: string[]): Record<string, unknown> {
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

  if (type === 'database') {
    const rawEngine = optStr(cfg.engine)?.toLowerCase() || 'postgres';
    const engine = rawEngine === 'mysql' || rawEngine === 'sqlite' ? rawEngine : 'postgres';
    const out: Record<string, unknown> = { engine };
    const host = optStr(cfg.host);
    const port = optNum(cfg.port);
    const database = optStr(cfg.database);
    const user = optStr(cfg.user);
    const dockerContainer = optStr(cfg.dockerContainer);
    const sslMode = optStr(cfg.sslMode);
    if (host) out.host = host;
    if (port && port > 0 && port <= 65535) out.port = port;
    if (database) out.database = database;
    if (user) out.user = user;
    if (dockerContainer) out.dockerContainer = dockerContainer;
    if (sslMode) out.sslMode = sslMode;
    return out;
  }

  if (type === 'kubeconfig') {
    const out: Record<string, unknown> = {};
    const context = optStr(cfg.context);
    const namespace = optStr(cfg.namespace);
    const clusterLabel = optStr(cfg.clusterLabel);
    if (context) out.context = context;
    if (namespace) out.namespace = namespace;
    if (clusterLabel) out.clusterLabel = clusterLabel;
    return out;
  }

  if (type === 'docker_registry') {
    const registry = optStr(cfg.registry);
    if (!registry) throw new Error('Docker 镜像仓库凭证必须填写 registry（如 registry.example.com 或 https://index.docker.io/v1/）');
    const out: Record<string, unknown> = { registry };
    const username = optStr(cfg.username);
    if (username) out.username = username;
    return out;
  }

  if (type === 'tls') {
    const out: Record<string, unknown> = {};
    const hosts = optStr(cfg.hosts);
    const subject = optStr(cfg.subject);
    const expiresAt = optStr(cfg.expiresAt);
    if (hosts) out.hosts = hosts;
    if (subject) out.subject = subject;
    if (expiresAt) out.expiresAt = expiresAt;
    return out;
  }

  if (type === 'env') {
    return { envKeys: [...secretKeys].sort() };
  }

  // custom：任意业务系统凭证
  const out: Record<string, unknown> = {};
  const category = optStr(cfg.category);
  const url = optStr(cfg.url);
  const fields = normalizeStringMap(cfg.fields);
  if (category) out.category = category;
  if (url) out.url = url;
  if (Object.keys(fields).length > 0) out.fields = fields;
  out.secretKeys = [...secretKeys].sort();
  return out;
}

function readAllSecrets(): Record<string, Record<string, string>> {
  const file = secretsFilePath();
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, Record<string, string>> = {};
    for (const [code, bucket] of Object.entries(parsed as Record<string, unknown>)) {
      if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(bucket as Record<string, unknown>)) {
        if (typeof v === 'string' && v.length > 0) clean[k] = v;
      }
      if (Object.keys(clean).length > 0) out[code] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAllSecrets(all: Record<string, Record<string, string>>): void {
  ensureDataDir();
  const file = secretsFilePath();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', { encoding: 'utf-8', mode: SECRET_FILE_MODE });
  renameSync(tmp, file);
  try { chmodSync(file, SECRET_FILE_MODE); } catch { /* Windows 下忽略 */ }
}

function writeAllMeta(list: CredentialMeta[]): void {
  ensureDataDir();
  const file = metaFilePath();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ credentials: list }, null, 2) + '\n', { encoding: 'utf-8', mode: SECRET_FILE_MODE });
  renameSync(tmp, file);
}

/** 防止任何工具把 credential-secrets.json 当普通文件读取或外发 */
export function isCredentialSecretsFile(absPath: string): boolean {
  const target = path.resolve(absPath);
  const secret = path.resolve(secretsFilePath());
  if (target === secret) return true;
  try {
    return existsSync(secret) && existsSync(target) && realpathSync(target) === realpathSync(secret);
  } catch {
    return false;
  }
}

export function loadCredentials(): CredentialMeta[] {
  const file = metaFilePath();
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { credentials?: unknown };
    const arr = Array.isArray(parsed.credentials) ? parsed.credentials : [];
    const secrets = readAllSecrets();
    const out: CredentialMeta[] = [];
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      try {
        const r = raw as Record<string, unknown>;
        const code = normalizeCredentialCode(r.code);
        const type = String(r.type ?? '').trim() as CredentialType;
        if (!(CREDENTIAL_TYPES as readonly string[]).includes(type)) continue;
        const secretKeys = Object.keys(secrets[code] ?? {});
        out.push({
          code,
          type,
          name: optStr(r.name) || code,
          description: optStr(r.description),
          scopes: normalizeScopes(r.scopes),
          config: normalizeConfig(type, r.config, secretKeys),
          updatedAt: Number(r.updatedAt) || Date.now(),
        });
      } catch (e) {
        console.warn(`[cred] 跳过无效凭证：${(e as Error).message}`);
      }
    }
    return out;
  } catch (e) {
    console.warn(`[cred] 读 ${file} 失败：${(e as Error).message}`);
    return [];
  }
}

export function getCredentialMeta(code: string): CredentialMeta | undefined {
  const norm = String(code || '').trim().toLowerCase();
  if (!norm) return undefined;
  return loadCredentials().find((c) => c.code === norm);
}

export function listCredentialViews(typeFilter?: CredentialType): CredentialView[] {
  const list = loadCredentials();
  const secrets = readAllSecrets();
  return list
    .filter((c) => !typeFilter || c.type === typeFilter)
    .map((meta) => {
      const fields = Object.keys(secrets[meta.code] ?? {}).sort();
      return {
        ...meta,
        hasSecret: fields.length > 0,
        secretFields: fields,
        effectiveScopes: effectiveScopes(meta),
      };
    });
}

function enrichTlsConfigFromCert(config: Record<string, unknown>, certPem?: string): void {
  if (!certPem) return;
  try {
    const x509 = new X509Certificate(certPem);
    if (x509.subject) config.subject = x509.subject.replace(/\n+/g, ', ');
    if (x509.validTo) config.expiresAt = new Date(x509.validTo).toISOString();
  } catch {
    // 非标准或尚未完整的 PEM 忽略自动解析，不阻断保存
  }
}

export function upsertCredential(input: UpsertCredentialInput): CredentialView {
  const code = normalizeCredentialCode(input.code);
  const type = String(input.type ?? '').trim() as CredentialType;
  if (!(CREDENTIAL_TYPES as readonly string[]).includes(type)) {
    throw new Error(`不支持的凭证类型：${input.type}`);
  }

  const list = loadCredentials();
  const idx = list.findIndex((c) => c.code === code);
  if (input.createOnly && idx >= 0) {
    const existing = list[idx];
    const err = new Error(
      `编码「${code}」已被已有凭证（${existing.name} · ${existing.type}）占用，请换一个编码（如 ${code}_db / ${code}_app）或直接编辑原凭证`,
    ) as Error & { status?: number };
    err.status = 409;
    throw err;
  }

  const allSecrets = readAllSecrets();
  const nextBucket: Record<string, string> = { ...(allSecrets[code] ?? {}) };

  if (input.secrets && typeof input.secrets === 'object') {
    for (const [rawKey, rawVal] of Object.entries(input.secrets)) {
      const key = String(rawKey).trim();
      if (!key) continue;
      if (type === 'env' && !ENV_KEY_RE.test(key)) {
        throw new Error(`环境变量名不合法：${key}（仅允许字母/数字/下划线且不能以数字开头）`);
      }
      if (rawVal === undefined) continue;
      if (rawVal === null || rawVal === '') {
        delete nextBucket[key];
      } else {
        nextBucket[key] = String(rawVal);
      }
    }
  }

  const secretKeys = Object.keys(nextBucket).sort();
  const config = normalizeConfig(type, input.config, secretKeys);
  if (type === 'tls' && nextBucket.cert) {
    enrichTlsConfigFromCert(config, nextBucket.cert);
  }

  const meta: CredentialMeta = {
    code,
    type,
    name: optStr(input.name) || code,
    description: optStr(input.description),
    scopes: normalizeScopes(input.scopes),
    config,
    updatedAt: Date.now(),
  };

  if (idx >= 0) list[idx] = meta;
  else list.push(meta);

  if (secretKeys.length > 0) allSecrets[code] = nextBucket;
  else delete allSecrets[code];

  writeAllSecrets(allSecrets);
  writeAllMeta(list);

  return {
    ...meta,
    hasSecret: secretKeys.length > 0,
    secretFields: secretKeys,
    effectiveScopes: effectiveScopes(meta),
  };
}

export function deleteCredential(code: string): boolean {
  const norm = normalizeCredentialCode(code);
  const list = loadCredentials();
  const next = list.filter((c) => c.code !== norm);
  const existed = next.length !== list.length;
  const allSecrets = readAllSecrets();
  const hadSecret = norm in allSecrets;
  if (existed) writeAllMeta(next);
  if (hadSecret) {
    delete allSecrets[norm];
    writeAllSecrets(allSecrets);
  }
  return existed || hadSecret;
}

export function resolveCredential(code: string, requiredScope?: CredentialScope): ResolvedCredential {
  const norm = normalizeCredentialCode(code);
  const meta = getCredentialMeta(norm);
  if (!meta) throw new Error(`找不到凭证 "${norm}"，请先在「凭证管理」中创建或调用 list_credentials 查看可用凭证`);
  if (requiredScope && !effectiveScopes(meta).includes(requiredScope)) {
    throw new Error(`凭证 "${norm}"（类型 ${meta.type}）未授权用于 ${requiredScope}`);
  }
  const secrets = { ...(readAllSecrets()[norm] ?? {}) };
  return { meta, secrets };
}

// ---------------------------------------------------------------- 输出脱敏

/**
 * 将工具输出中的敏感值替换成 [REDACTED]，覆盖原始值、Base64 与 URL 编码形式。
 * 长度 < 4 的极短值不替换，避免误伤正常输出（如 "1" / "ok"）。
 */
export function redactSecrets(text: string, secretValues: readonly string[]): string {
  if (!text || secretValues.length === 0) return text;
  const needles = new Set<string>();
  for (const raw of secretValues) {
    if (!raw || raw.length < 4) continue;
    needles.add(raw);
    const trimmed = raw.trim();
    if (trimmed.length >= 4) needles.add(trimmed);
    // 多行密文（如 kubeconfig / PEM 私钥）逐行脱敏关键内容，防止被 grep/cat 吐出单行片段
    if (raw.includes('\n')) {
      for (const line of raw.split('\n')) {
        const l = line.trim();
        if (l.length >= 16 && !l.startsWith('-----')) needles.add(l);
      }
    } else {
      const b64 = Buffer.from(raw, 'utf-8').toString('base64');
      if (b64.length >= 6) needles.add(b64);
      const urlEnc = encodeURIComponent(raw);
      if (urlEnc !== raw && urlEnc.length >= 6) needles.add(urlEnc);
    }
  }
  // 从长到短替换，避免子串先被替换导致残留
  const sorted = [...needles].sort((a, b) => b.length - a.length);
  let out = text;
  for (const needle of sorted) {
    if (out.includes(needle)) {
      out = out.split(needle).join('[REDACTED]');
    }
  }
  return out;
}

// ---------------------------------------------------------------- 临时文件物化与各工具消费适配

async function withTempCredDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `paw-cred-${prefix}-`));
  try { chmodSync(dir, 0o700); } catch { /* Windows 忽略 */ }
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface ResolvedDatabaseCredential {
  engine: 'postgres' | 'mysql' | 'sqlite';
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  dockerContainer?: string;
  secretsToRedact: string[];
}

export function resolveDatabaseCredential(code: string): ResolvedDatabaseCredential {
  const { meta, secrets } = resolveCredential(code, 'sql_query');
  if (meta.type !== 'database') {
    throw new Error(`凭证 "${meta.code}" 类型为 ${meta.type}，不是 database 凭证`);
  }
  const cfg = meta.config;
  const engine = cfg.engine === 'mysql' || cfg.engine === 'sqlite' ? cfg.engine : 'postgres';
  const password = secrets.password;
  return {
    engine,
    host: optStr(cfg.host),
    port: optNum(cfg.port),
    database: optStr(cfg.database),
    user: optStr(cfg.user),
    password,
    dockerContainer: optStr(cfg.dockerContainer),
    secretsToRedact: password ? [password] : [],
  };
}

export async function withKubeconfigCredential<T>(
  code: string,
  fn: (ctx: {
    env: Record<string, string>;
    context?: string;
    namespace?: string;
    secretsToRedact: string[];
  }) => Promise<T>,
): Promise<T> {
  const { meta, secrets } = resolveCredential(code, 'k8s');
  if (meta.type !== 'kubeconfig') {
    throw new Error(`凭证 "${meta.code}" 类型为 ${meta.type}，不是 kubeconfig 凭证`);
  }
  const yaml = secrets.kubeconfig;
  if (!yaml) throw new Error(`凭证 "${meta.code}" 尚未配置 kubeconfig 内容`);

  return withTempCredDir('k8s', async (dir) => {
    const kubePath = path.join(dir, 'kubeconfig');
    await writeFile(kubePath, yaml, { encoding: 'utf-8', mode: SECRET_FILE_MODE });
    return fn({
      env: { KUBECONFIG: kubePath },
      context: optStr(meta.config.context),
      namespace: optStr(meta.config.namespace),
      secretsToRedact: [yaml],
    });
  });
}

/**
 * 规范化 Docker config.json 的 auths 键名：
 * - Docker Hub 保留 https://index.docker.io/v1/
 * - 私有仓库（Harbor/ACR 等）去掉协议头与尾部路径，只留 host[:port]，避免填写 https://registry.example.com/ 时 Docker CLI 匹配不到
 */
function normalizeDockerRegistryKey(raw: string): string {
  const trimmed = raw.trim();
  if (/index\.docker\.io/i.test(trimmed)) return 'https://index.docker.io/v1/';
  const withoutScheme = trimmed.replace(/^https?:\/\//i, '');
  const hostPort = withoutScheme.split('/')[0]?.trim();
  return hostPort || trimmed;
}

export async function withDockerRegistryCredential<T>(
  code: string,
  fn: (ctx: {
    env: Record<string, string>;
    registry: string;
    secretsToRedact: string[];
  }) => Promise<T>,
): Promise<T> {
  const { meta, secrets } = resolveCredential(code, 'docker');
  if (meta.type !== 'docker_registry') {
    throw new Error(`凭证 "${meta.code}" 类型为 ${meta.type}，不是 docker_registry 凭证`);
  }
  const rawRegistry = optStr(meta.config.registry);
  if (!rawRegistry) throw new Error(`凭证 "${meta.code}" 缺少 registry 地址`);
  const registry = normalizeDockerRegistryKey(rawRegistry);
  const username = optStr(meta.config.username) || '';
  const password = secrets.password || secrets.token || '';
  if (!password) throw new Error(`凭证 "${meta.code}" 尚未配置镜像仓库密码或 Token`);

  const authEncoded = Buffer.from(`${username}:${password}`, 'utf-8').toString('base64');
  const auths: Record<string, { auth: string }> = { [registry]: { auth: authEncoded } };
  if (rawRegistry !== registry) auths[rawRegistry] = { auth: authEncoded };
  const dockerConfig = JSON.stringify({ auths }, null, 2);

  return withTempCredDir('docker', async (dir) => {
    const cfgPath = path.join(dir, 'config.json');
    await writeFile(cfgPath, dockerConfig, { encoding: 'utf-8', mode: SECRET_FILE_MODE });
    return fn({
      env: { DOCKER_CONFIG: dir },
      registry,
      secretsToRedact: [password, authEncoded],
    });
  });
}

function toEnvIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'VALUE';
}

/**
 * 为 run_command / run_python 注入一个或多个凭证（支持 env / tls / custom / docker_registry）。
 * 若包含 tls / docker_registry 凭证，会在临时目录写出 0600 文件并在执行结束后立即清理。
 */
export async function withShellCredentials<T>(
  codes: string[],
  scope: 'shell' | 'python',
  fn: (ctx: { env: Record<string, string>; secretsToRedact: string[] }) => Promise<T>,
): Promise<T> {
  const cleanCodes = [...new Set(codes.map((c) => normalizeCredentialCode(c)))];
  if (cleanCodes.length === 0) {
    return fn({ env: {}, secretsToRedact: [] });
  }

  const resolved = cleanCodes.map((c) => resolveCredential(c, scope));
  const needsTempDir = resolved.some((r) => r.meta.type === 'tls' || r.meta.type === 'docker_registry');

  const runWithDir = async (dir: string | null): Promise<T> => {
    const env: Record<string, string> = {};
    const secretsToRedact: string[] = [];
    const dockerAuths: Record<string, { auth: string }> = {};

    for (const { meta, secrets } of resolved) {
      const prefix = toEnvIdent(meta.code);
      if (meta.type === 'env') {
        for (const [k, v] of Object.entries(secrets)) {
          env[k] = v;
          secretsToRedact.push(v);
        }
      } else if (meta.type === 'custom') {
        const fields = normalizeStringMap(meta.config.fields);
        for (const [k, v] of Object.entries(fields)) {
          env[`PAW_CRED_${prefix}_${toEnvIdent(k)}`] = v;
        }
        for (const [k, v] of Object.entries(secrets)) {
          env[`PAW_CRED_${prefix}_${toEnvIdent(k)}`] = v;
          secretsToRedact.push(v);
        }
      } else if (meta.type === 'docker_registry' && dir) {
        const rawRegistry = optStr(meta.config.registry);
        if (!rawRegistry) throw new Error(`凭证 "${meta.code}" 缺少 registry 地址`);
        const registry = normalizeDockerRegistryKey(rawRegistry);
        const username = optStr(meta.config.username) || '';
        const password = secrets.password || secrets.token || '';
        if (!password) throw new Error(`凭证 "${meta.code}" 尚未配置镜像仓库密码或 Token`);
        const authEncoded = Buffer.from(`${username}:${password}`, 'utf-8').toString('base64');
        dockerAuths[registry] = { auth: authEncoded };
        if (rawRegistry !== registry) dockerAuths[rawRegistry] = { auth: authEncoded };
        env[`PAW_CRED_${prefix}_REGISTRY`] = registry;
        if (username) env[`PAW_CRED_${prefix}_USERNAME`] = username;
        env[`PAW_CRED_${prefix}_PASSWORD`] = password;
        if (!env.PAW_DOCKER_REGISTRY) env.PAW_DOCKER_REGISTRY = registry;
        if (!env.PAW_DOCKER_USERNAME && username) env.PAW_DOCKER_USERNAME = username;
        if (!env.PAW_DOCKER_PASSWORD) env.PAW_DOCKER_PASSWORD = password;
        secretsToRedact.push(password, authEncoded);
      } else if (meta.type === 'tls' && dir) {
        const subDir = path.join(dir, meta.code);
        mkdirSync(subDir, { recursive: true, mode: 0o700 });
        if (secrets.ca) {
          const p = path.join(subDir, 'ca.pem');
          await writeFile(p, secrets.ca, { encoding: 'utf-8', mode: SECRET_FILE_MODE });
          env[`PAW_TLS_${prefix}_CA`] = p;
          if (!env.PAW_TLS_CA) env.PAW_TLS_CA = p;
        }
        if (secrets.cert) {
          const p = path.join(subDir, 'cert.pem');
          await writeFile(p, secrets.cert, { encoding: 'utf-8', mode: SECRET_FILE_MODE });
          env[`PAW_TLS_${prefix}_CERT`] = p;
          if (!env.PAW_TLS_CERT) env.PAW_TLS_CERT = p;
        }
        if (secrets.key) {
          const p = path.join(subDir, 'key.pem');
          await writeFile(p, secrets.key, { encoding: 'utf-8', mode: SECRET_FILE_MODE });
          env[`PAW_TLS_${prefix}_KEY`] = p;
          if (!env.PAW_TLS_KEY) env.PAW_TLS_KEY = p;
          secretsToRedact.push(secrets.key);
        }
        if (secrets.passphrase) {
          env[`PAW_TLS_${prefix}_PASSPHRASE`] = secrets.passphrase;
          if (!env.PAW_TLS_PASSPHRASE) env.PAW_TLS_PASSPHRASE = secrets.passphrase;
          secretsToRedact.push(secrets.passphrase);
        }
      } else {
        throw new Error(`凭证 "${meta.code}"（类型 ${meta.type}）不支持直接注入到 ${scope}`);
      }
    }

    if (dir && Object.keys(dockerAuths).length > 0) {
      const dockerDir = path.join(dir, 'docker');
      mkdirSync(dockerDir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(dockerDir, 'config.json'),
        JSON.stringify({ auths: dockerAuths }, null, 2),
        { encoding: 'utf-8', mode: SECRET_FILE_MODE },
      );
      env.DOCKER_CONFIG = dockerDir;
    }

    return fn({ env, secretsToRedact });
  };

  if (needsTempDir) {
    return withTempCredDir('tls', (dir) => runWithDir(dir));
  }
  return runWithDir(null);
}

/**
 * 为「系统连接」解析绑定的凭证（支持 custom / env）。
 * - authType === 'basic' 时，若存在 username + password，自动拼装成 `username:password`
 * - 其它类型：若指定 secretField 则取该字段；若仅有 1 个密文字段则自动取唯一字段；否则优先 token / apiKey / secret / password
 */
export function resolveConnectionCredential(
  code: string,
  opts?: { authType?: string; secretField?: string },
): { secret: string | null; credential: ResolvedCredential; secretsToRedact: string[] } {
  const credential = resolveCredential(code, 'connection');
  const { meta, secrets } = credential;
  const fields = meta.type === 'custom' ? normalizeStringMap(meta.config.fields) : {};
  const secretValues = Object.values(secrets);

  if (opts?.secretField) {
    const val = secrets[opts.secretField] ?? null;
    return { secret: val, credential, secretsToRedact: secretValues };
  }

  if (opts?.authType === 'basic') {
    const user = fields.username || fields.user || secrets.username || secrets.user || '';
    const pass = secrets.password || secrets.pass || secrets.token || '';
    if (user && pass) {
      return { secret: `${user}:${pass}`, credential, secretsToRedact: [...secretValues, `${user}:${pass}`] };
    }
  }

  const keys = Object.keys(secrets);
  if (keys.length === 1) {
    return { secret: secrets[keys[0]], credential, secretsToRedact: secretValues };
  }
  for (const preferred of ['token', 'apiKey', 'api_key', 'secret', 'appSecret', 'password']) {
    if (secrets[preferred]) {
      return { secret: secrets[preferred], credential, secretsToRedact: secretValues };
    }
  }
  return { secret: keys.length > 0 ? secrets[keys[0]] : null, credential, secretsToRedact: secretValues };
}

/** 给 list_credentials 工具的精简目录文本（绝不含密文） */
export function formatCredentialCatalog(views: CredentialView[]): string {
  if (views.length === 0) {
    return '当前未配置任何凭证。用户可在左侧「工具 → 凭证管理」中新增数据库、K8s、Docker 仓库、TLS、云服务 Token 或自定义业务系统凭证。';
  }
  const lines = views.map((v) => {
    const parts: string[] = [`- \`${v.code}\` [${v.type}] ${v.name}`];
    if (v.description) parts.push(`— ${v.description}`);
    const metaSummary: string[] = [];
    if (v.type === 'database') {
      const c = v.config;
      metaSummary.push(`engine=${c.engine ?? 'postgres'}`);
      if (c.host) metaSummary.push(`host=${c.host}${c.port ? ':' + c.port : ''}`);
      if (c.database) metaSummary.push(`db=${c.database}`);
      if (c.user) metaSummary.push(`user=${c.user}`);
      if (c.dockerContainer) metaSummary.push(`docker=${c.dockerContainer}`);
    } else if (v.type === 'kubeconfig') {
      if (v.config.clusterLabel) metaSummary.push(`cluster=${v.config.clusterLabel}`);
      if (v.config.context) metaSummary.push(`context=${v.config.context}`);
      if (v.config.namespace) metaSummary.push(`ns=${v.config.namespace}`);
    } else if (v.type === 'docker_registry') {
      if (v.config.registry) metaSummary.push(`registry=${v.config.registry}`);
      if (v.config.username) metaSummary.push(`user=${v.config.username}`);
    } else if (v.type === 'tls') {
      if (v.config.hosts) metaSummary.push(`hosts=${v.config.hosts}`);
      if (v.config.expiresAt) metaSummary.push(`expires=${String(v.config.expiresAt).slice(0, 10)}`);
    } else if (v.type === 'env') {
      if (v.secretFields.length > 0) metaSummary.push(`envKeys=${v.secretFields.join(',')}`);
    } else if (v.type === 'custom') {
      if (v.config.category) metaSummary.push(`category=${v.config.category}`);
      if (v.config.url) metaSummary.push(`url=${v.config.url}`);
      const fields = normalizeStringMap(v.config.fields);
      const fk = Object.keys(fields);
      if (fk.length > 0) metaSummary.push(`fields=${fk.join(',')}`);
      if (v.secretFields.length > 0) metaSummary.push(`secretFields=${v.secretFields.join(',')}`);
    }
    metaSummary.push(`scopes=${v.effectiveScopes.join(',')}`);
    metaSummary.push(v.hasSecret ? 'secret=已配置' : 'secret=未配置');
    return `${parts.join(' ')} (${metaSummary.join(' | ')})`;
  });
  return `可用凭证（共 ${views.length} 条，仅展示元数据，密文由服务端按 code 注入）：\n${lines.join('\n')}`;
}

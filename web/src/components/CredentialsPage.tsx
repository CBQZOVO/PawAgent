import { useEffect, useState } from 'react';
import {
  Container, Database, FileKey2, KeyRound, Layers, Lock,
  Pencil, Plus, Server, ShieldCheck, Trash2, Upload, X,
} from 'lucide-react';
import ConfirmDialog from './ConfirmDialog';
import Select from './Select';
import { CREDENTIALS_CHANGED } from '../api/client';

export type CredentialType =
  | 'database'
  | 'kubeconfig'
  | 'docker_registry'
  | 'tls'
  | 'env'
  | 'custom';

export interface CredentialView {
  code: string;
  type: CredentialType;
  name: string;
  description?: string;
  scopes?: string[];
  effectiveScopes: string[];
  config: Record<string, unknown>;
  hasSecret: boolean;
  secretFields: string[];
  updatedAt: number;
}

interface KvRow {
  key: string;
  value: string;
  /** 该密文字段在服务端已保存，留空表示保留原值 */
  saved?: boolean;
  /** 标记删除已保存的密文字段 */
  cleared?: boolean;
}

interface Draft {
  code: string;
  type: CredentialType;
  name: string;
  description: string;
  config: Record<string, unknown>;
}

const TYPE_META: Record<CredentialType, { label: string; short: string; hint: string }> = {
  database: { label: '数据库', short: 'DB', hint: '供 sql_query 按 code 注入连接参数与密码' },
  kubeconfig: { label: 'K8s 集群', short: 'K8s', hint: '供 k8s_* 以临时 KUBECONFIG 隔离访问集群' },
  docker_registry: { label: 'Docker 镜像仓库', short: 'Registry', hint: '供 docker_* 以临时 DOCKER_CONFIG 拉取/推送镜像' },
  tls: { label: 'TLS 证书', short: 'TLS', hint: 'CA / 客户端证书与私钥，临时物化 0600 文件' },
  env: { label: '云服务 / 环境变量', short: 'ENV', hint: 'AWS / 阿里云 / GitHub 等 Token 组，按引用注入 env 并脱敏' },
  custom: { label: '自定义业务系统', short: '业务系统', hint: '任意业务系统登录账号、AppKey/AppSecret，可直接绑定到系统连接' },
};

const ALL_TYPES: CredentialType[] = ['database', 'kubeconfig', 'docker_registry', 'tls', 'env', 'custom'];

function TypeIcon({ type, size = 15 }: { type: CredentialType; size?: number }) {
  if (type === 'database') return <Database size={size} />;
  if (type === 'kubeconfig') return <Server size={size} />;
  if (type === 'docker_registry') return <Container size={size} />;
  if (type === 'tls') return <FileKey2 size={size} />;
  if (type === 'env') return <Layers size={size} />;
  return <KeyRound size={size} />;
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : (typeof v === 'number' ? String(v) : '');
}

function asStringMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val !== undefined && val !== null) out[k] = String(val);
  }
  return out;
}

function summaryLine(c: CredentialView): string {
  const cfg = c.config;
  if (c.type === 'database') {
    const engine = asStr(cfg.engine) || 'postgres';
    const target = cfg.dockerContainer
      ? `docker:${asStr(cfg.dockerContainer)}`
      : [asStr(cfg.host), asStr(cfg.port)].filter(Boolean).join(':') || 'localhost';
    const db = asStr(cfg.database);
    return `${engine} · ${target}${db ? '/' + db : ''}`;
  }
  if (c.type === 'kubeconfig') {
    return [asStr(cfg.clusterLabel), asStr(cfg.context), asStr(cfg.namespace) ? `ns:${asStr(cfg.namespace)}` : '']
      .filter(Boolean).join(' · ') || 'kubeconfig';
  }
  if (c.type === 'docker_registry') {
    return [asStr(cfg.registry), asStr(cfg.username)].filter(Boolean).join(' · ');
  }
  if (c.type === 'tls') {
    const exp = asStr(cfg.expiresAt) ? `到期 ${asStr(cfg.expiresAt).slice(0, 10)}` : '';
    return [asStr(cfg.hosts) || asStr(cfg.subject), exp].filter(Boolean).join(' · ') || 'TLS 证书';
  }
  if (c.type === 'env') {
    return c.secretFields.length ? c.secretFields.join(', ') : '未设置环境变量';
  }
  const fields = Object.keys(asStringMap(cfg.fields));
  return [asStr(cfg.category), asStr(cfg.url), fields.length ? fields.join(', ') : '']
    .filter(Boolean).join(' · ') || '自定义凭证';
}

function FileLoadButton({ label, onLoad }: { label: string; onLoad: (text: string) => void }) {
  return (
    <label className="mcp-refresh" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <Upload size={12} /> {label}
      <input
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === 'string') onLoad(reader.result);
          };
          reader.readAsText(file);
          e.target.value = '';
        }}
      />
    </label>
  );
}

export default function CredentialsPage() {
  const [list, setList] = useState<CredentialView[]>([]);
  const [filter, setFilter] = useState<CredentialType | 'all'>('all');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingExisting, setEditingExisting] = useState(false);
  const [existingSecretFields, setExistingSecretFields] = useState<string[]>([]);
  // 通用单字段密文（database.password / kubeconfig / docker_registry.password / tls.*）
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Record<string, boolean>>({});
  // env / custom 动态键值表
  const [plainRows, setPlainRows] = useState<KvRow[]>([]);
  const [secretRows, setSecretRows] = useState<KvRow[]>([]);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [askDelete, setAskDelete] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setLoadError('');
    try {
      const r = await fetch('/api/credentials');
      const d = await r.json() as { credentials?: CredentialView[] };
      setList(d.credentials || []);
    } catch {
      setLoadError('加载凭证列表失败，请检查服务后重试');
      setList([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const openNew = (defaultType: CredentialType = 'custom') => {
    setEditingExisting(false);
    setExistingSecretFields([]);
    setSecretInputs({});
    setClearedSecrets({});
    setPlainRows(defaultType === 'custom' ? [{ key: 'username', value: '' }] : []);
    setSecretRows(
      defaultType === 'env'
        ? [{ key: '', value: '' }]
        : defaultType === 'custom'
          ? [{ key: 'password', value: '' }]
          : [],
    );
    setDraft({
      code: '',
      type: defaultType,
      name: '',
      description: '',
      config: defaultType === 'database' ? { engine: 'postgres' } : {},
    });
    setError('');
  };

  const openEdit = (c: CredentialView) => {
    setEditingExisting(true);
    setExistingSecretFields(c.secretFields);
    setSecretInputs({});
    setClearedSecrets({});
    const fieldsMap = asStringMap(c.config.fields);
    setPlainRows(Object.entries(fieldsMap).map(([key, value]) => ({ key, value })));
    setSecretRows(
      c.type === 'env' || c.type === 'custom'
        ? (c.secretFields.length ? c.secretFields.map((key) => ({ key, value: '', saved: true })) : [{ key: '', value: '' }])
        : [],
    );
    setDraft({
      code: c.code,
      type: c.type,
      name: c.name,
      description: c.description || '',
      config: { ...c.config },
    });
    setError('');
  };

  const switchDraftType = (nextType: CredentialType) => {
    if (!draft || editingExisting) return;
    setSecretInputs({});
    setClearedSecrets({});
    setPlainRows(nextType === 'custom' ? [{ key: 'username', value: '' }] : []);
    setSecretRows(
      nextType === 'env'
        ? [{ key: '', value: '' }]
        : nextType === 'custom'
          ? [{ key: 'password', value: '' }]
          : [],
    );
    setDraft({
      ...draft,
      type: nextType,
      config: nextType === 'database' ? { engine: 'postgres' } : {},
    });
  };

  const applyCustomTemplate = (tpl: 'account' | 'appkey' | 'token') => {
    if (tpl === 'account') {
      setPlainRows([{ key: 'username', value: '' }]);
      setSecretRows([{ key: 'password', value: '' }]);
    } else if (tpl === 'appkey') {
      setPlainRows([{ key: 'appId', value: '' }]);
      setSecretRows([{ key: 'appSecret', value: '' }]);
    } else {
      setPlainRows([]);
      setSecretRows([{ key: 'token', value: '' }]);
    }
  };

  const save = async () => {
    if (!draft) return;
    setError('');
    const code = draft.code.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,40}$/.test(code)) {
      setError('编码只能以小写字母开头，包含字母/数字/下划线/短横线（最长 41 字符）');
      return;
    }
    if (!editingExisting) {
      const conflict = list.find((c) => c.code === code);
      if (conflict) {
        setError(`编码「${code}」已被「${conflict.name}（${TYPE_META[conflict.type].label}）」占用，请换一个编码（如 ${code}_db / ${code}_app）或直接编辑原凭证`);
        return;
      }
    }

    const config: Record<string, unknown> = { ...draft.config };
    const secrets: Record<string, string | null> = {};

    if (draft.type === 'database') {
      if (clearedSecrets.password) secrets.password = null;
      else if (secretInputs.password) secrets.password = secretInputs.password;
    } else if (draft.type === 'kubeconfig') {
      if (clearedSecrets.kubeconfig) secrets.kubeconfig = null;
      else if (secretInputs.kubeconfig?.trim()) secrets.kubeconfig = secretInputs.kubeconfig;
    } else if (draft.type === 'docker_registry') {
      if (!asStr(config.registry).trim()) {
        setError('请填写镜像仓库地址（如 registry.example.com）');
        return;
      }
      if (clearedSecrets.password) secrets.password = null;
      else if (secretInputs.password) secrets.password = secretInputs.password;
    } else if (draft.type === 'tls') {
      for (const k of ['ca', 'cert', 'key', 'passphrase'] as const) {
        if (clearedSecrets[k]) secrets[k] = null;
        else if (secretInputs[k]?.trim()) secrets[k] = secretInputs[k];
      }
    } else if (draft.type === 'env' || draft.type === 'custom') {
      if (draft.type === 'custom') {
        const fields: Record<string, string> = {};
        for (const row of plainRows) {
          const k = row.key.trim();
          if (k) fields[k] = row.value;
        }
        config.fields = fields;
      }
      for (const row of secretRows) {
        const k = row.key.trim();
        if (!k) continue;
        if (row.cleared) secrets[k] = null;
        else if (row.value) secrets[k] = row.value;
      }
    }

    setSaving(true);
    try {
      const r = await fetch(`/api/credentials/${encodeURIComponent(code)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: draft.type,
          name: draft.name.trim() || code,
          description: draft.description.trim() || undefined,
          config,
          secrets: Object.keys(secrets).length > 0 ? secrets : undefined,
          createOnly: !editingExisting,
        }),
      });
      const d = await r.json() as { error?: string; credentials?: CredentialView[] };
      if (!r.ok) {
        setError(d.error || '保存失败');
        return;
      }
      setDraft(null);
      if (d.credentials) setList(d.credentials);
      else await load();
      window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (code: string) => {
    const r = await fetch(`/api/credentials/${encodeURIComponent(code)}`, { method: 'DELETE' });
    if (!r.ok) {
      const d = await r.json().catch(() => ({})) as { error?: string };
      throw new Error(d.error || `HTTP ${r.status}`);
    }
    await load();
    window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED));
  };

  const visible = filter === 'all' ? list : list.filter((c) => c.type === filter);

  return (
    <div className="manage-page">
      <header className="topbar">
        <span className="top-title"><KeyRound size={16} /> 凭证管理</span>
        <span className="top-sub">
          {list.length
            ? `${list.length} 条凭证 · 密文仅存本机 ~/.paw/credential-secrets.json（0600），永不进模型上下文`
            : '统一管理数据库、K8s、Docker 仓库、TLS、云服务 Token 与业务系统登录凭证'}
        </span>
        <button className="conn-new" onClick={() => openNew(filter === 'all' ? 'custom' : filter)}>
          <Plus size={14} /> 新增凭证
        </button>
      </header>

      <div className="manage-body">
        <div className="cred-filter-bar">
          <button
            type="button"
            className={'cred-filter-btn' + (filter === 'all' ? ' active' : '')}
            onClick={() => setFilter('all')}
          >
            全部 ({list.length})
          </button>
          {ALL_TYPES.map((t) => {
            const count = list.filter((c) => c.type === t).length;
            return (
              <button
                key={t}
                type="button"
                className={'cred-filter-btn' + (filter === t ? ' active' : '')}
                onClick={() => setFilter(t)}
              >
                {TYPE_META[t].label}{count ? ` (${count})` : ''}
              </button>
            );
          })}
        </div>

        {loadError && (
          <div className="mcp-detail-error" style={{ marginBottom: 12 }}>
            {loadError} <button className="mcp-refresh" onClick={() => void load()}>重试</button>
          </div>
        )}

        {visible.length === 0 && !loading ? (
          <div className="conn-empty">
            <div className="conn-empty-mark"><Lock size={22} /></div>
            <h3>还没有{filter === 'all' ? '' : TYPE_META[filter].label}凭证</h3>
            <p>
              在这里统一保管数据库密码、K8s kubeconfig、Docker 仓库账号、TLS 证书、云服务 Token 或任意业务系统登录凭证。
              Agent 只看得到编码和描述，无法读取明文，工具执行时由服务端安全注入。
            </p>
            <button className="conn-new" onClick={() => openNew(filter === 'all' ? 'custom' : filter)}>
              <Plus size={14} /> 新增第一条凭证
            </button>
          </div>
        ) : (
          <div className="mcp-grid">
            {visible.map((c) => (
              <div
                className="mcp-card conn-card"
                key={c.code}
                role="button"
                tabIndex={0}
                onClick={() => openEdit(c)}
                onKeyDown={(e) => { if (e.key === 'Enter') openEdit(c); }}
              >
                <div className="mcp-card-top">
                  <span className="mcp-card-icon"><TypeIcon type={c.type} /></span>
                  <span className="mcp-card-title">{c.name}</span>
                  <span className="mcp-card-badge">{TYPE_META[c.type].short}</span>
                  {c.hasSecret && <span className="mcp-card-badge">已设密文</span>}
                </div>
                <div className="mcp-card-url"><code>{c.code}</code> · {summaryLine(c)}</div>
                {c.description && <div className="conn-desc">{c.description}</div>}
                <div className="mcp-card-foot">
                  <span className="conn-tag">{c.effectiveScopes.join(' / ')}</span>
                </div>
                <div className="conn-card-actions" onClick={(e) => e.stopPropagation()}>
                  <button onClick={() => openEdit(c)} title="编辑"><Pencil size={14} /></button>
                  <button className="danger" onClick={() => setAskDelete(c.code)} title="删除"><Trash2 size={14} /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {draft && (
        <div className="modal-backdrop" onClick={() => setDraft(null)}>
          <div className="modal conn-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>
                <TypeIcon type={draft.type} /> {editingExisting ? `编辑 ${draft.name || draft.code}` : '新增凭证'}
              </span>
              <button onClick={() => setDraft(null)}><X size={15} /></button>
            </div>

            <div className="modal-body conn-form">
              <section className="conn-section">
                <h4 className="conn-section-title">基本信息</h4>
                <div className="conn-row">
                  <label className="conn-field">
                    <span>编码 <em>Agent 与系统连接引用此 code</em></span>
                    <input
                      value={draft.code}
                      disabled={editingExisting}
                      placeholder="如 prod_pg_ro / k8s_staging / erp_admin"
                      onChange={(e) => setDraft({ ...draft, code: e.target.value })}
                    />
                  </label>
                  <label className="conn-field">
                    <span>类型</span>
                    <Select
                      value={draft.type}
                      disabled={editingExisting}
                      onChange={switchDraftType}
                      options={ALL_TYPES.map((t) => ({
                        value: t,
                        label: TYPE_META[t].label,
                        icon: <TypeIcon type={t} size={14} />,
                      }))}
                    />
                  </label>
                </div>
                <div className="conn-row">
                  <label className="conn-field">
                    <span>名称</span>
                    <input
                      value={draft.name}
                      placeholder="便于识别的名称"
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    />
                  </label>
                  <label className="conn-field">
                    <span>说明 <em>可选，帮助模型决定何时使用</em></span>
                    <input
                      value={draft.description}
                      placeholder={TYPE_META[draft.type].hint}
                      onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                    />
                  </label>
                </div>
              </section>

              {draft.type === 'database' && (
                <section className="conn-section">
                  <h4 className="conn-section-title">数据库连接 <span>供 sql_query 按引用使用</span></h4>
                  <div className="conn-row">
                    <label className="conn-field">
                      <span>引擎</span>
                      <Select
                        value={asStr(draft.config.engine) || 'postgres'}
                        onChange={(v) => setDraft({ ...draft, config: { ...draft.config, engine: v } })}
                        options={[
                          { value: 'postgres', label: 'PostgreSQL' },
                          { value: 'mysql', label: 'MySQL' },
                          { value: 'sqlite', label: 'SQLite' },
                        ]}
                      />
                    </label>
                    <label className="conn-field">
                      <span>数据库名 / SQLite 路径</span>
                      <input
                        value={asStr(draft.config.database)}
                        placeholder="app_prod"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, database: e.target.value } })}
                      />
                    </label>
                  </div>
                  {asStr(draft.config.engine) !== 'sqlite' && (
                    <>
                      <div className="conn-row">
                        <label className="conn-field">
                          <span>主机 Host</span>
                          <input
                            value={asStr(draft.config.host)}
                            placeholder="127.0.0.1"
                            onChange={(e) => setDraft({ ...draft, config: { ...draft.config, host: e.target.value } })}
                          />
                        </label>
                        <label className="conn-field">
                          <span>端口 Port</span>
                          <input
                            value={asStr(draft.config.port)}
                            placeholder={asStr(draft.config.engine) === 'mysql' ? '3306' : '5432'}
                            onChange={(e) => setDraft({ ...draft, config: { ...draft.config, port: e.target.value } })}
                          />
                        </label>
                      </div>
                      <div className="conn-row">
                        <label className="conn-field">
                          <span>用户名</span>
                          <input
                            value={asStr(draft.config.user)}
                            placeholder="readonly"
                            onChange={(e) => setDraft({ ...draft, config: { ...draft.config, user: e.target.value } })}
                          />
                        </label>
                        <label className="conn-field">
                          <span>Docker 容器名 <em>可选，走 docker exec</em></span>
                          <input
                            value={asStr(draft.config.dockerContainer)}
                            placeholder="留空则直连"
                            onChange={(e) => setDraft({ ...draft, config: { ...draft.config, dockerContainer: e.target.value } })}
                          />
                        </label>
                      </div>
                      <label className="conn-field">
                        <span>
                          <Lock size={12} /> 密码{' '}
                          <em>{existingSecretFields.includes('password') && !clearedSecrets.password ? '已保存，留空不改' : '仅存本机 0600 文件'}</em>
                        </span>
                        <div className="conn-secret">
                          <input
                            type="password"
                            value={secretInputs.password || ''}
                            placeholder="输入数据库密码"
                            onChange={(e) => {
                              setClearedSecrets((s) => ({ ...s, password: false }));
                              setSecretInputs((s) => ({ ...s, password: e.target.value }));
                            }}
                          />
                          {existingSecretFields.includes('password') && !clearedSecrets.password && (
                            <button type="button" className="conn-clear-secret" onClick={() => setClearedSecrets((s) => ({ ...s, password: true }))}>
                              <Trash2 size={13} /> 清除
                            </button>
                          )}
                        </div>
                      </label>
                    </>
                  )}
                </section>
              )}

              {draft.type === 'kubeconfig' && (
                <section className="conn-section">
                  <h4 className="conn-section-title">K8s 集群配置 <span>执行时临时挂载 KUBECONFIG，不改宿主机配置</span></h4>
                  <div className="conn-row-3">
                    <label className="conn-field">
                      <span>集群备注</span>
                      <input
                        value={asStr(draft.config.clusterLabel)}
                        placeholder="如 华东生产集群"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, clusterLabel: e.target.value } })}
                      />
                    </label>
                    <label className="conn-field">
                      <span>默认 Context <em>可选</em></span>
                      <input
                        value={asStr(draft.config.context)}
                        placeholder="留空使用 current-context"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, context: e.target.value } })}
                      />
                    </label>
                    <label className="conn-field">
                      <span>默认 Namespace <em>可选</em></span>
                      <input
                        value={asStr(draft.config.namespace)}
                        placeholder="default"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, namespace: e.target.value } })}
                      />
                    </label>
                  </div>
                  <label className="conn-field">
                    <span className="cred-label-bar">
                      <span className="cred-label-left">
                        <Lock size={12} /> kubeconfig YAML
                        <em>{existingSecretFields.includes('kubeconfig') && !clearedSecrets.kubeconfig ? '已保存，留空不改' : '必填'}</em>
                      </span>
                      <FileLoadButton
                        label="从文件导入"
                        onLoad={(text) => {
                          setClearedSecrets((s) => ({ ...s, kubeconfig: false }));
                          setSecretInputs((s) => ({ ...s, kubeconfig: text }));
                        }}
                      />
                    </span>
                    <textarea
                      rows={6}
                      value={secretInputs.kubeconfig || ''}
                      placeholder="粘贴 kubeconfig YAML 内容，或点击右上角从文件导入"
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                      onChange={(e) => {
                        setClearedSecrets((s) => ({ ...s, kubeconfig: false }));
                        setSecretInputs((s) => ({ ...s, kubeconfig: e.target.value }));
                      }}
                    />
                  </label>
                </section>
              )}

              {draft.type === 'docker_registry' && (
                <section className="conn-section">
                  <h4 className="conn-section-title">Docker 镜像仓库 <span>执行时生成临时 DOCKER_CONFIG</span></h4>
                  <div className="conn-row">
                    <label className="conn-field">
                      <span>仓库地址 Registry</span>
                      <input
                        value={asStr(draft.config.registry)}
                        placeholder="registry.cn-hangzhou.aliyuncs.com"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, registry: e.target.value } })}
                      />
                    </label>
                    <label className="conn-field">
                      <span>用户名</span>
                      <input
                        value={asStr(draft.config.username)}
                        placeholder="robot$ci"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, username: e.target.value } })}
                      />
                    </label>
                  </div>
                  <label className="conn-field">
                    <span>
                      <Lock size={12} /> 密码 / 访问令牌{' '}
                      <em>{existingSecretFields.includes('password') && !clearedSecrets.password ? '已保存，留空不改' : ''}</em>
                    </span>
                    <div className="conn-secret">
                      <input
                        type="password"
                        value={secretInputs.password || ''}
                        placeholder="输入仓库密码或 Access Token"
                        onChange={(e) => {
                          setClearedSecrets((s) => ({ ...s, password: false }));
                          setSecretInputs((s) => ({ ...s, password: e.target.value }));
                        }}
                      />
                      {existingSecretFields.includes('password') && !clearedSecrets.password && (
                        <button type="button" className="conn-clear-secret" onClick={() => setClearedSecrets((s) => ({ ...s, password: true }))}>
                          <Trash2 size={13} /> 清除
                        </button>
                      )}
                    </div>
                  </label>
                </section>
              )}

              {draft.type === 'tls' && (
                <section className="conn-section">
                  <h4 className="conn-section-title">TLS 证书 / 私钥 <span>上传证书后自动识别到期时间</span></h4>
                  <label className="conn-field">
                    <span>适用域名 / 备注 <em>可选</em></span>
                    <input
                      value={asStr(draft.config.hosts)}
                      placeholder="internal.example.com"
                      onChange={(e) => setDraft({ ...draft, config: { ...draft.config, hosts: e.target.value } })}
                    />
                  </label>
                  {(['ca', 'cert', 'key'] as const).map((field) => {
                    const labels = { ca: 'CA 根证书 PEM', cert: '客户端证书 Cert PEM', key: '私钥 Key PEM' };
                    return (
                      <label className="conn-field" key={field}>
                        <span className="cred-label-bar">
                          <span className="cred-label-left">
                            {labels[field]}
                            <em>{existingSecretFields.includes(field) && !clearedSecrets[field] ? '已保存，留空不改' : '可选'}</em>
                          </span>
                          <FileLoadButton
                            label="导入文件"
                            onLoad={(text) => {
                              setClearedSecrets((s) => ({ ...s, [field]: false }));
                              setSecretInputs((s) => ({ ...s, [field]: text }));
                            }}
                          />
                        </span>
                        <textarea
                          rows={3}
                          value={secretInputs[field] || ''}
                          placeholder={`-----BEGIN ...-----`}
                          style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}
                          onChange={(e) => {
                            setClearedSecrets((s) => ({ ...s, [field]: false }));
                            setSecretInputs((s) => ({ ...s, [field]: e.target.value }));
                          }}
                        />
                      </label>
                    );
                  })}
                  <label className="conn-field">
                    <span>私钥口令 Passphrase <em>可选</em></span>
                    <input
                      type="password"
                      value={secretInputs.passphrase || ''}
                      placeholder={existingSecretFields.includes('passphrase') ? '已保存，留空不改' : '若私钥无加密可留空'}
                      onChange={(e) => setSecretInputs((s) => ({ ...s, passphrase: e.target.value }))}
                    />
                  </label>
                </section>
              )}

              {draft.type === 'env' && (
                <section className="conn-section">
                  <h4 className="conn-section-title">环境变量 / 云服务 Token <span>按变量名注入到 run_command / run_python，输出自动脱敏</span></h4>
                  <div className="hdr-list">
                    {secretRows.map((row, idx) => (
                      <div className="hdr-row" key={idx}>
                        <input
                          value={row.key}
                          disabled={row.saved}
                          placeholder="变量名，如 AWS_SECRET_ACCESS_KEY"
                          onChange={(e) => {
                            const next = [...secretRows];
                            next[idx] = { ...row, key: e.target.value };
                            setSecretRows(next);
                          }}
                        />
                        <input
                          type="password"
                          value={row.value}
                          disabled={row.cleared}
                          placeholder={row.cleared ? '将在保存时删除' : (row.saved ? '已保存，留空不改' : '输入密文值')}
                          onChange={(e) => {
                            const next = [...secretRows];
                            next[idx] = { ...row, value: e.target.value };
                            setSecretRows(next);
                          }}
                        />
                        <button
                          type="button"
                          className={'hdr-del' + (row.cleared ? ' active' : '')}
                          title={row.saved ? (row.cleared ? '撤销删除' : '标记删除') : '移除行'}
                          onClick={() => {
                            if (row.saved) {
                              const next = [...secretRows];
                              next[idx] = { ...row, cleared: !row.cleared, value: '' };
                              setSecretRows(next);
                            } else {
                              setSecretRows(secretRows.filter((_, i) => i !== idx));
                            }
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      className="hdr-add"
                      onClick={() => setSecretRows([...secretRows, { key: '', value: '' }])}
                    >
                      <Plus size={12} /> 添加变量
                    </button>
                  </div>
                </section>
              )}

              {draft.type === 'custom' && (
                <section className="conn-section">
                  <h4 className="conn-section-title">
                    业务系统凭证
                    <span>可在「系统连接」中直接绑定复用</span>
                  </h4>
                  <div className="conn-row">
                    <label className="conn-field">
                      <span>所属系统 / 分类 <em>可选</em></span>
                      <input
                        value={asStr(draft.config.category)}
                        placeholder="如 ERP / OA / 金蝶 / 飞书"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, category: e.target.value } })}
                      />
                    </label>
                    <label className="conn-field">
                      <span>系统地址 <em>可选，仅展示</em></span>
                      <input
                        value={asStr(draft.config.url)}
                        placeholder="https://erp.example.com"
                        onChange={(e) => setDraft({ ...draft, config: { ...draft.config, url: e.target.value } })}
                      />
                    </label>
                  </div>

                  {!editingExisting && (
                    <div className="cred-tpl-bar">
                      <span className="cred-tpl-label">快捷模板</span>
                      <button type="button" className="cred-tpl-btn" onClick={() => applyCustomTemplate('account')}>账号 + 密码</button>
                      <button type="button" className="cred-tpl-btn" onClick={() => applyCustomTemplate('appkey')}>AppID + AppSecret</button>
                      <button type="button" className="cred-tpl-btn" onClick={() => applyCustomTemplate('token')}>单 Token</button>
                    </div>
                  )}

                  <div className="cred-kv-group">
                    <div className="cred-subhead">
                      普通字段 <em>非敏感，如 username / tenantId / appId</em>
                    </div>
                    <div className="hdr-list">
                      {plainRows.map((row, idx) => (
                        <div className="hdr-row" key={`p-${idx}`}>
                          <input
                            value={row.key}
                            placeholder="字段名，如 username"
                            onChange={(e) => {
                              const next = [...plainRows];
                              next[idx] = { ...row, key: e.target.value };
                              setPlainRows(next);
                            }}
                          />
                          <input
                            value={row.value}
                            placeholder="字段值"
                            onChange={(e) => {
                              const next = [...plainRows];
                              next[idx] = { ...row, value: e.target.value };
                              setPlainRows(next);
                            }}
                          />
                          <button
                            type="button"
                            className="hdr-del"
                            title="移除字段"
                            onClick={() => setPlainRows(plainRows.filter((_, i) => i !== idx))}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        className="hdr-add"
                        onClick={() => setPlainRows([...plainRows, { key: '', value: '' }])}
                      >
                        <Plus size={12} /> 添加普通字段
                      </button>
                    </div>
                  </div>

                  <div className="cred-kv-group">
                    <div className="cred-subhead">
                      <Lock size={12} /> 密文字段 <em>如 password / appSecret / token，仅存 0600 文件</em>
                    </div>
                    <div className="hdr-list">
                      {secretRows.map((row, idx) => (
                        <div className="hdr-row" key={`s-${idx}`}>
                          <input
                            value={row.key}
                            disabled={row.saved}
                            placeholder="密文字段名，如 password"
                            onChange={(e) => {
                              const next = [...secretRows];
                              next[idx] = { ...row, key: e.target.value };
                              setSecretRows(next);
                            }}
                          />
                          <input
                            type="password"
                            value={row.value}
                            disabled={row.cleared}
                            placeholder={row.cleared ? '将在保存时删除' : (row.saved ? '已保存，留空不改' : '输入密文')}
                            onChange={(e) => {
                              const next = [...secretRows];
                              next[idx] = { ...row, value: e.target.value };
                              setSecretRows(next);
                            }}
                          />
                          <button
                            type="button"
                            className={'hdr-del' + (row.cleared ? ' active' : '')}
                            title={row.saved ? (row.cleared ? '撤销删除' : '标记删除') : '移除字段'}
                            onClick={() => {
                              if (row.saved) {
                                const next = [...secretRows];
                                next[idx] = { ...row, cleared: !row.cleared, value: '' };
                                setSecretRows(next);
                              } else {
                                setSecretRows(secretRows.filter((_, i) => i !== idx));
                              }
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        className="hdr-add"
                        onClick={() => setSecretRows([...secretRows, { key: '', value: '' }])}
                      >
                        <Plus size={12} /> 添加密文字段
                      </button>
                    </div>
                  </div>
                </section>
              )}

              {error && <div className="conn-error"><ShieldCheck size={14} /> {error}</div>}
            </div>

            <div className="conn-actions">
              <span className="conn-actions-gap" />
              <button type="button" className="btn-ghost" onClick={() => setDraft(null)}>取消</button>
              <button type="button" className="btn-primary" disabled={saving} onClick={() => void save()}>
                {saving ? '保存中…' : '保存凭证'}
              </button>
            </div>
          </div>
        </div>
      )}

      {askDelete && (
        <ConfirmDialog
          title="删除凭证"
          body={`确定删除凭证「${askDelete}」吗？其对应的密文也会一并从本机移除。`}
          confirmText="删除"
          onCancel={() => setAskDelete(null)}
          onConfirm={async () => {
            const target = askDelete;
            setAskDelete(null);
            await remove(target);
          }}
        />
      )}
    </div>
  );
}

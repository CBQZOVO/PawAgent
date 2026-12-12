import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Braces,
  Check,
  Copy,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { Attachment } from '@paw/shared';

export type InterceptStage = 'request' | 'response' | 'both';
export type RuleAction = 'mock' | 'modify_response' | 'modify_request';
export type BodyMode = 'json_patch' | 'replace';

export interface InterceptRule {
  id: string;
  name: string;
  enabled: boolean;
  method: string;
  urlPattern: string;
  action: RuleAction;
  statusCode?: number;
  bodyMode?: BodyMode;
  body: string;
  headersText?: string;
}

export interface PausedPacket {
  requestId: string;
  stage: 'request' | 'response';
  method: string;
  url: string;
  statusCode: number;
  headersText: string;
  body: string;
  ts: number;
}

export interface InterceptState {
  tabId: number | null;
  enabled: boolean;
  stage: InterceptStage;
  urlFilter: string;
  rules: InterceptRule[];
  hitCounts: Record<string, number>;
  paused: PausedPacket[];
}

export interface RecentRequestItem {
  requestId: string;
  method: string;
  url: string;
  status?: number;
  mimeType?: string;
  durationMs?: number;
  sizeBytes?: number;
  failed?: boolean;
  errorText?: string;
  ts: number;
}

export interface ReplayResponse {
  ok: boolean;
  status?: number;
  statusText?: string;
  durationMs?: number;
  size?: number;
  mimeType?: string;
  headersText?: string;
  body?: string;
  truncated?: boolean;
  error?: string;
}

export type InterceptDesktopApi = {
  interceptState?: (tabId?: number) => Promise<InterceptState>;
  interceptConfig?: (tabId: number | undefined, cfg: Partial<Pick<InterceptState, 'enabled' | 'stage' | 'urlFilter'>>) => Promise<InterceptState>;
  interceptRules?: (tabId: number | undefined, rules: InterceptRule[]) => Promise<InterceptState>;
  interceptResolve?: (tabId: number | undefined, payload: {
    requestId: string;
    action: 'continue' | 'drop';
    method?: string;
    url?: string;
    statusCode?: number;
    headersText?: string;
    body?: string;
  }) => Promise<InterceptState>;
  interceptReleaseAll?: (tabId?: number) => Promise<InterceptState>;
  netList?: (tabId?: number, opts?: { limit?: number; filter?: string; clear?: boolean }) => Promise<{ tabId: number | null; items: RecentRequestItem[] }>;
  netDetail?: (tabId: number | undefined, reqId: string) => Promise<{
    requestId?: string;
    method?: string;
    url?: string;
    status?: number;
    headersText?: string;
    body?: string;
    responseBody?: string;
    error?: string;
  }>;
  netReplay?: (tabId: number | undefined, payload: { method: string; url: string; headersText: string; body: string }) => Promise<ReplayResponse>;
};

type DrawerTab = 'repeater' | 'rules' | 'intercept';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const uid = () => Math.random().toString(36).slice(2, 10);

function shortPathOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return (u.pathname || '/') + (u.search || '');
  } catch {
    return rawUrl;
  }
}

function prettyJson(raw: string): string {
  const t = raw.trim();
  if (!t) return raw;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return raw;
  }
}

function methodBadgeClass(method: string): string {
  const m = method.toUpperCase();
  if (m === 'GET') return 'get';
  if (m === 'POST') return 'post';
  if (m === 'PUT' || m === 'PATCH') return 'put';
  if (m === 'DELETE') return 'del';
  return 'other';
}

function statusClass(status?: number, failed?: boolean): string {
  if (failed || !status) return 'err';
  if (status >= 200 && status < 300) return 'ok';
  if (status >= 300 && status < 400) return 'warn';
  return 'err';
}

function actionLabel(action: RuleAction): string {
  if (action === 'mock') return 'Mock 响应';
  if (action === 'modify_response') return '改响应';
  return '改请求';
}

const EMPTY_RULE = (): InterceptRule => ({
  id: uid(),
  name: '',
  enabled: true,
  method: 'ALL',
  urlPattern: '',
  action: 'mock',
  statusCode: 200,
  bodyMode: 'json_patch',
  body: '{\n  "code": 0,\n  "data": {}\n}',
  headersText: '',
});

/**
 * 内置浏览器底部「抓包改包」抽屉：
 * 聚焦三个高频轻量化场景：重放改包（Repeater）、规则改包 / Mock、手动断点拦截（Intercept）。
 */
export default function BrowserInterceptDrawer({
  api,
  wcId,
  state,
  onStateChange,
  onClose,
  onAddRef,
}: {
  api: InterceptDesktopApi;
  wcId?: number;
  state: InterceptState;
  onStateChange: (next: InterceptState) => void;
  onClose: () => void;
  onAddRef?: (a: Attachment) => void;
}) {
  const [tab, setTab] = useState<DrawerTab>(() => (state.paused.length > 0 ? 'intercept' : 'repeater'));
  const [height, setHeight] = useState(340);

  // ── 断点拦截编辑态 ──
  const [selectedPausedId, setSelectedPausedId] = useState<string>('');
  const [pUrl, setPUrl] = useState('');
  const [pMethod, setPMethod] = useState('GET');
  const [pStatus, setPStatus] = useState(200);
  const [pHeaders, setPHeaders] = useState('');
  const [pBody, setPBody] = useState('');
  const [pSubTab, setPSubTab] = useState<'body' | 'headers'>('body');

  // ── 规则编辑态 ──
  const [editingRule, setEditingRule] = useState<InterceptRule | null>(null);
  const [showRuleHeaders, setShowRuleHeaders] = useState(false);

  // ── 重放改包态 ──
  const [recentList, setRecentList] = useState<RecentRequestItem[]>([]);
  const [netFilter, setNetFilter] = useState('');
  const [selectedReqId, setSelectedReqId] = useState('');
  const [rMethod, setRMethod] = useState('POST');
  const [rUrl, setRUrl] = useState('');
  const [rHeaders, setRHeaders] = useState('Content-Type: application/json');
  const [rBody, setRBody] = useState('');
  const [rSubTab, setRSubTab] = useState<'body' | 'headers'>('body');
  const [rSending, setRSending] = useState(false);
  const [rResp, setRResp] = useState<ReplayResponse | null>(null);
  const [copiedResp, setCopiedResp] = useState(false);

  // 断点命中新包时自动切到「断点拦截」页签
  const prevPausedCount = useRef(state.paused.length);
  useEffect(() => {
    if (state.paused.length > prevPausedCount.current && state.paused.length > 0) {
      setTab('intercept');
    }
    prevPausedCount.current = state.paused.length;
  }, [state.paused.length]);

  const activePaused = state.paused.find((p) => p.requestId === selectedPausedId) || state.paused[0] || null;
  useEffect(() => {
    if (!activePaused) {
      setSelectedPausedId('');
      return;
    }
    setSelectedPausedId(activePaused.requestId);
    setPUrl(activePaused.url);
    setPMethod(activePaused.method);
    setPStatus(activePaused.statusCode || 200);
    setPHeaders(activePaused.headersText || '');
    setPBody(prettyJson(activePaused.body || ''));
    setPSubTab('body');
  }, [activePaused?.requestId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 拉取最近 XHR/Fetch 请求列表（切到重放页签时自动拉取并轻轮询）
  const refreshNetList = useCallback(async () => {
    if (!api.netList) return;
    const res = await api.netList(wcId, { limit: 60, filter: netFilter });
    if (res?.items) setRecentList(res.items);
  }, [api, wcId, netFilter]);

  useEffect(() => {
    if (tab !== 'repeater') return;
    void refreshNetList();
    const timer = window.setInterval(() => void refreshNetList(), 2000);
    return () => window.clearInterval(timer);
  }, [tab, refreshNetList]);

  const loadRecentDetail = async (reqId: string) => {
    setSelectedReqId(reqId);
    if (!api.netDetail) return;
    const d = await api.netDetail(wcId, reqId);
    if (!d || d.error) return;
    setRMethod(d.method || 'GET');
    setRUrl(d.url || '');
    setRHeaders(d.headersText || '');
    setRBody(prettyJson(d.body || ''));
    setRResp(d.responseBody ? { ok: true, status: d.status, body: prettyJson(d.responseBody), size: d.responseBody.length } : null);
  };

  const sendReplay = async () => {
    if (!api.netReplay || !rUrl.trim() || rSending) return;
    setRSending(true);
    try {
      const res = await api.netReplay(wcId, {
        method: rMethod,
        url: rUrl.trim(),
        headersText: rHeaders,
        body: rBody,
      });
      setRResp(res.ok ? { ...res, body: prettyJson(res.body || '') } : res);
      void refreshNetList();
    } finally {
      setRSending(false);
    }
  };

  const updateConfig = async (patch: Partial<Pick<InterceptState, 'enabled' | 'stage' | 'urlFilter'>>) => {
    if (!api.interceptConfig) return;
    const next = await api.interceptConfig(wcId, patch);
    if (next && !('error' in next)) onStateChange(next);
  };

  const saveRules = async (nextRules: InterceptRule[]) => {
    if (!api.interceptRules) return;
    const next = await api.interceptRules(wcId, nextRules);
    if (next && !('error' in next)) onStateChange(next);
  };

  const resolvePaused = async (action: 'continue' | 'drop') => {
    if (!activePaused || !api.interceptResolve) return;
    const next = await api.interceptResolve(wcId, {
      requestId: activePaused.requestId,
      action,
      ...(action === 'continue'
        ? activePaused.stage === 'request'
          ? { method: pMethod, url: pUrl, headersText: pHeaders, body: pBody }
          : { statusCode: pStatus, headersText: pHeaders, body: pBody }
        : {}),
    });
    if (next && !('error' in next)) onStateChange(next);
  };

  const releaseAll = async () => {
    if (!api.interceptReleaseAll) return;
    const next = await api.interceptReleaseAll(wcId);
    if (next) onStateChange(next);
  };

  /** 从当前重放/断点一键转为 Mock 或改包规则 */
  const openRuleFromPacket = (opts: { method: string; url: string; action: RuleAction; statusCode?: number; body: string }) => {
    const pathPart = shortPathOf(opts.url).split('?')[0];
    setEditingRule({
      id: uid(),
      name: pathPart.split('/').filter(Boolean).pop() || pathPart,
      enabled: true,
      method: opts.method || 'ALL',
      urlPattern: pathPart || opts.url,
      action: opts.action,
      statusCode: opts.statusCode || 200,
      bodyMode: opts.action === 'mock' ? 'replace' : 'json_patch',
      body: prettyJson(opts.body || '{\n  \n}'),
      headersText: '',
    });
    setShowRuleHeaders(false);
    setTab('rules');
  };

  const commitRuleEdit = async () => {
    if (!editingRule || !editingRule.urlPattern.trim()) return;
    const normalized: InterceptRule = {
      ...editingRule,
      name: editingRule.name.trim() || editingRule.urlPattern.trim(),
      urlPattern: editingRule.urlPattern.trim(),
    };
    const exists = state.rules.some((r) => r.id === normalized.id);
    const nextRules = exists
      ? state.rules.map((r) => (r.id === normalized.id ? normalized : r))
      : [normalized, ...state.rules];
    await saveRules(nextRules);
    setEditingRule(null);
  };

  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const startResize = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startY = e.clientY;
    const startH = height;
    document.body.classList.add('paw-resizing-v');
    const stop = () => {
      document.body.classList.remove('paw-resizing-v');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
      resizeCleanupRef.current = null;
    };
    const onMove = (ev: MouseEvent) => {
      // 鼠标在窗口外或 webview 上松开时 mouseup 可能丢失，靠 buttons 位兜底自动退出拖拽态
      if ((ev.buttons & 1) === 0) { stop(); return; }
      const next = Math.max(220, Math.min(window.innerHeight * 0.65, startH + (startY - ev.clientY)));
      setHeight(next);
    };
    resizeCleanupRef.current = stop;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
  };

  const activeRuleCount = state.rules.filter((r) => r.enabled).length;

  return (
    <section className="bp-ic-drawer" style={{ height }}>
      <div className="bp-ic-resizer" onMouseDown={startResize} title="拖动调整抓包改包面板高度" />

      {/* 顶栏：三合一简洁分段切换 */}
      <div className="bp-ic-head">
        <div className="bp-ic-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'repeater'}
            className={'bp-ic-tab' + (tab === 'repeater' ? ' active' : '')}
            onClick={() => setTab('repeater')}>
            <Send size={12} />
            <span>重放改包</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'rules'}
            className={'bp-ic-tab' + (tab === 'rules' ? ' active' : '')}
            onClick={() => setTab('rules')}>
            <Sparkles size={12} />
            <span>规则 / Mock</span>
            {activeRuleCount > 0 && <span className="bp-ic-pill ok">{activeRuleCount}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'intercept'}
            className={'bp-ic-tab' + (tab === 'intercept' ? ' active' : '')}
            onClick={() => setTab('intercept')}>
            <ShieldAlert size={12} />
            <span>断点拦截</span>
            {state.paused.length > 0 && <span className="bp-ic-pill warn">{state.paused.length}</span>}
            {state.enabled && state.paused.length === 0 && <span className="bp-ic-live-dot" />}
          </button>
        </div>
        <button type="button" className="bp-nav" title="收起抓包改包面板" aria-label="收起抓包改包面板" onClick={onClose}>
          <X size={14} />
        </button>
      </div>

      {/* ────────── Tab 1: 重放改包（Repeater） ────────── */}
      {tab === 'repeater' && (
        <div className="bp-ic-repeater">
          <div className="bp-ic-req-list">
            <div className="bp-ic-subbar">
              <input className="bp-ic-filter" value={netFilter} onChange={(e) => setNetFilter(e.target.value)}
                placeholder="筛选接口 URL…" />
              <button type="button" className="bp-nav" title="刷新列表" onClick={() => void refreshNetList()}>
                <RefreshCw size={12} />
              </button>
              <button type="button" className="bp-nav" title="清空记录" onClick={() => {
                void api.netList?.(wcId, { clear: true }).then(() => setRecentList([]));
              }}>
                <Trash2 size={12} />
              </button>
            </div>
            <div className="bp-ic-scroll">
              {recentList.length === 0 ? (
                <div className="bp-ic-empty-sm">在上方页面操作接口后，请求会出现在这里</div>
              ) : (
                recentList.map((r) => (
                  <button key={r.requestId} type="button"
                    className={'bp-ic-req-row' + (selectedReqId === r.requestId ? ' active' : '')}
                    onClick={() => void loadRecentDetail(r.requestId)} title={r.url}>
                    <span className={'bp-ic-method ' + methodBadgeClass(r.method)}>{r.method}</span>
                    <span className="bp-ic-path">{shortPathOf(r.url)}</span>
                    <span className={'bp-ic-status ' + statusClass(r.status, r.failed)}>
                      {r.failed ? 'ERR' : (r.status ?? '…')}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="bp-ic-editor-pane">
            <div className="bp-ic-url-bar">
              <select className="bp-ic-select" value={rMethod} onChange={(e) => setRMethod(e.target.value)}>
                {METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
              <input className="bp-ic-url-input" value={rUrl} onChange={(e) => setRUrl(e.target.value)}
                placeholder="点击左侧接口加载，或输入完整 URL"
                onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void sendReplay(); } }} />
              <button type="button" className="bp-ic-btn-primary" disabled={!rUrl.trim() || rSending}
                onClick={() => void sendReplay()} title="使用当前页面登录态重发（⌘/Ctrl+Enter）">
                <Play size={11} fill="currentColor" />
                <span>{rSending ? '发送中' : '发送'}</span>
              </button>
              {rUrl.trim() && (
                <button type="button" className="bp-ic-btn-ghost" title="将此接口转为 Mock 规则"
                  onClick={() => openRuleFromPacket({ method: rMethod, url: rUrl, action: 'mock', statusCode: rResp?.status || 200, body: rResp?.body || '{}' })}>
                  Mock
                </button>
              )}
            </div>

            <div className="bp-ic-split">
              <div className="bp-ic-box">
                <div className="bp-ic-box-head">
                  <div className="bp-ic-mini-tabs">
                    <button type="button" className={rSubTab === 'body' ? 'active' : ''} onClick={() => setRSubTab('body')}>请求体</button>
                    <button type="button" className={rSubTab === 'headers' ? 'active' : ''} onClick={() => setRSubTab('headers')}>Headers</button>
                  </div>
                  {rSubTab === 'body' && (
                    <button type="button" className="bp-ic-link" onClick={() => setRBody(prettyJson(rBody))}>
                      <Braces size={11} /> 格式化
                    </button>
                  )}
                </div>
                {rSubTab === 'body' ? (
                  <textarea className="bp-ic-code" value={rBody} onChange={(e) => setRBody(e.target.value)}
                    placeholder="JSON / 表单请求体（修改后点「发送」直接看服务端返回）" spellCheck={false} />
                ) : (
                  <textarea className="bp-ic-code" value={rHeaders} onChange={(e) => setRHeaders(e.target.value)}
                    placeholder="每行一个 Header，例如：Content-Type: application/json" spellCheck={false} />
                )}
              </div>

              <div className="bp-ic-box">
                <div className="bp-ic-box-head">
                  <span className="bp-ic-box-title">
                    响应
                    {rResp && (
                      <span className={'bp-ic-status ' + statusClass(rResp.status, !rResp.ok)}>
                        {rResp.ok ? `${rResp.status}${rResp.durationMs !== undefined ? ` · ${rResp.durationMs}ms` : ''}` : '失败'}
                      </span>
                    )}
                  </span>
                  <div className="bp-ic-box-actions">
                    {rResp?.body && (
                      <button type="button" className="bp-ic-link" onClick={() => {
                        void navigator.clipboard?.writeText(rResp.body || '');
                        setCopiedResp(true);
                        window.setTimeout(() => setCopiedResp(false), 1500);
                      }}>
                        {copiedResp ? <Check size={11} /> : <Copy size={11} />}
                        <span>{copiedResp ? '已复制' : '复制'}</span>
                      </button>
                    )}
                    {rResp?.body && onAddRef && (
                      <button type="button" className="bp-ic-link" onClick={() => {
                        const name = `replay-${shortPathOf(rUrl).split('?')[0].split('/').filter(Boolean).pop() || 'response'}.json`;
                        const content = JSON.stringify({
                          request: { method: rMethod, url: rUrl, body: rBody },
                          response: { status: rResp.status, durationMs: rResp.durationMs, body: rResp.body },
                        }, null, 2);
                        onAddRef({ name, content, size: content.length, mime: 'application/json', kind: 'file' });
                      }}>
                        <Plus size={11} /> 发给 Paw
                      </button>
                    )}
                  </div>
                </div>
                <textarea className="bp-ic-code readonly" readOnly
                  value={rResp ? (rResp.error || rResp.body || '') : ''}
                  placeholder="点击「发送」后在这里查看服务端返回" spellCheck={false} />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ────────── Tab 2: 规则 / Mock ────────── */}
      {tab === 'rules' && (
        <div className="bp-ic-rules-wrap">
          {editingRule ? (
            <div className="bp-ic-rule-form">
              <div className="bp-ic-form-row">
                <select className="bp-ic-select" value={editingRule.method}
                  onChange={(e) => setEditingRule({ ...editingRule, method: e.target.value })}>
                  <option value="ALL">ALL</option>
                  {METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
                <input className="bp-ic-url-input" value={editingRule.urlPattern}
                  onChange={(e) => setEditingRule({ ...editingRule, urlPattern: e.target.value })}
                  placeholder="URL 包含（支持 * 通配符，例如 /api/orders/list）" autoFocus />
                <input className="bp-ic-name-input" value={editingRule.name}
                  onChange={(e) => setEditingRule({ ...editingRule, name: e.target.value })}
                  placeholder="规则备注（可选）" />
              </div>

              <div className="bp-ic-form-row wrap">
                <div className="bp-ic-seg">
                  {(['mock', 'modify_response', 'modify_request'] as RuleAction[]).map((act) => (
                    <button key={act} type="button" className={editingRule.action === act ? 'active' : ''}
                      onClick={() => setEditingRule({
                        ...editingRule,
                        action: act,
                        bodyMode: act === 'mock' ? 'replace' : (editingRule.bodyMode || 'json_patch'),
                      })}>
                      {actionLabel(act)}
                    </button>
                  ))}
                </div>

                {editingRule.action !== 'modify_request' && (
                  <label className="bp-ic-inline-field">
                    <span>状态码</span>
                    <input type="number" className="bp-ic-num" value={editingRule.statusCode ?? 200}
                      onChange={(e) => setEditingRule({ ...editingRule, statusCode: Number(e.target.value) || 200 })} />
                  </label>
                )}

                {editingRule.action !== 'mock' && (
                  <div className="bp-ic-seg">
                    <button type="button" className={(editingRule.bodyMode || 'json_patch') === 'json_patch' ? 'active' : ''}
                      onClick={() => setEditingRule({ ...editingRule, bodyMode: 'json_patch' })}
                      title="只写需要改动的 JSON 字段，自动合并进原 JSON">
                      局部覆盖 JSON
                    </button>
                    <button type="button" className={editingRule.bodyMode === 'replace' ? 'active' : ''}
                      onClick={() => setEditingRule({ ...editingRule, bodyMode: 'replace' })}>
                      整段替换
                    </button>
                  </div>
                )}

                <button type="button" className="bp-ic-link" onClick={() => setShowRuleHeaders((v) => !v)}>
                  {showRuleHeaders ? '隐藏 Headers' : '+ 自定义 Headers'}
                </button>
                <button type="button" className="bp-ic-link"
                  onClick={() => setEditingRule({ ...editingRule, body: prettyJson(editingRule.body) })}>
                  <Braces size={11} /> 格式化
                </button>
              </div>

              {showRuleHeaders && (
                <textarea className="bp-ic-code small" value={editingRule.headersText || ''}
                  onChange={(e) => setEditingRule({ ...editingRule, headersText: e.target.value })}
                  placeholder="可选自定义 Headers，每行一条，例如：X-Mock: true" spellCheck={false} />
              )}

              <textarea className="bp-ic-code flex1" value={editingRule.body}
                onChange={(e) => setEditingRule({ ...editingRule, body: e.target.value })}
                placeholder={
                  editingRule.action === 'mock'
                    ? '输入直接返回给页面的 Mock JSON…'
                    : (editingRule.bodyMode || 'json_patch') === 'json_patch'
                      ? '只需写要覆盖的 JSON 字段，例如：{"status": 1, "amount": 999}'
                      : '输入替换后的完整 Body…'
                }
                spellCheck={false} />

              <div className="bp-ic-foot">
                <button type="button" className="bp-ic-btn-ghost" onClick={() => setEditingRule(null)}>取消</button>
                <button type="button" className="bp-ic-btn-primary" disabled={!editingRule.urlPattern.trim()}
                  onClick={() => void commitRuleEdit()}>
                  保存并生效
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="bp-ic-rules-bar">
                <span className="bp-ic-hint">命中规则的 XHR/Fetch 会自动按配置改请求或返回 Mock 数据</span>
                <button type="button" className="bp-ic-btn-primary" onClick={() => { setEditingRule(EMPTY_RULE()); setShowRuleHeaders(false); }}>
                  <Plus size={12} /> 新建规则
                </button>
              </div>
              <div className="bp-ic-scroll bp-ic-rules-list">
                {state.rules.length === 0 ? (
                  <div className="bp-ic-empty">
                    <Sparkles size={20} strokeWidth={1.5} />
                    <div>还没有改包 / Mock 规则</div>
                    <small>点右上角「新建规则」，或在「重放改包」里选一条接口点 Mock 快速生成</small>
                  </div>
                ) : (
                  state.rules.map((r) => {
                    const hits = state.hitCounts[r.id] || 0;
                    return (
                      <div key={r.id} className={'bp-ic-rule-card' + (r.enabled ? '' : ' off')}>
                        <label className="bp-ic-switch" title={r.enabled ? '停用规则' : '启用规则'}>
                          <input type="checkbox" checked={r.enabled}
                            onChange={(e) => void saveRules(state.rules.map((x) => (x.id === r.id ? { ...x, enabled: e.target.checked } : x)))} />
                          <span className="bp-ic-slider" />
                        </label>
                        <span className={'bp-ic-action-tag ' + r.action}>{actionLabel(r.action)}</span>
                        <span className="bp-ic-rule-meta">
                          <span className="bp-ic-rule-name">{r.name || r.urlPattern}</span>
                          <span className="bp-ic-rule-pat">{r.method} · {r.urlPattern}</span>
                        </span>
                        {hits > 0 && <span className="bp-ic-hit">命中 {hits}</span>}
                        <button type="button" className="bp-nav" title="编辑"
                          onClick={() => { setEditingRule({ ...r }); setShowRuleHeaders(!!r.headersText); }}>
                          <Pencil size={12} />
                        </button>
                        <button type="button" className="bp-nav" title="删除"
                          onClick={() => void saveRules(state.rules.filter((x) => x.id !== r.id))}>
                          <Trash2 size={12} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ────────── Tab 3: 手动断点拦截（Intercept） ────────── */}
      {tab === 'intercept' && (
        <div className="bp-ic-intercept-wrap">
          <div className="bp-ic-ic-bar">
            <label className="bp-ic-toggle-label">
              <span className="bp-ic-switch">
                <input type="checkbox" checked={state.enabled}
                  onChange={(e) => void updateConfig({ enabled: e.target.checked })} />
                <span className="bp-ic-slider danger" />
              </span>
              <span>{state.enabled ? '断点已开启' : '开启断点'}</span>
            </label>

            <div className="bp-ic-seg">
              {([['request', '拦请求'], ['response', '拦响应'], ['both', '全部']] as const).map(([val, label]) => (
                <button key={val} type="button" className={state.stage === val ? 'active' : ''}
                  onClick={() => void updateConfig({ stage: val })}>{label}</button>
              ))}
            </div>

            <input className="bp-ic-filter flex1" value={state.urlFilter}
              onChange={(e) => void updateConfig({ urlFilter: e.target.value })}
              placeholder="URL 包含（留空拦全部 XHR/Fetch，如 /api/）" />

            {state.paused.length > 0 && (
              <button type="button" className="bp-ic-btn-ghost" onClick={() => void releaseAll()}>
                全部放行 ({state.paused.length})
              </button>
            )}
          </div>

          {!activePaused ? (
            <div className="bp-ic-empty">
              <ShieldAlert size={20} strokeWidth={1.5} />
              <div>{state.enabled ? '等待匹配请求…' : '手动断点未开启'}</div>
              <small>
                {state.enabled
                  ? '在上方页面触发接口请求，命中后会自动暂停在这里，修改参数或返回值后点「放行」'
                  : '建议填一个 URL 关键词再开启断点，避免无关请求打断操作'}
              </small>
            </div>
          ) : (
            <div className="bp-ic-paused-body">
              {state.paused.length > 1 && (
                <div className="bp-ic-queue">
                  {state.paused.map((p) => (
                    <button key={p.requestId} type="button"
                      className={'bp-ic-qchip' + (p.requestId === activePaused.requestId ? ' active' : '')}
                      onClick={() => setSelectedPausedId(p.requestId)}>
                      <span className={'bp-ic-stage-dot ' + p.stage}>{p.stage === 'request' ? 'REQ' : 'RES'}</span>
                      <span>{shortPathOf(p.url)}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="bp-ic-url-bar">
                <span className={'bp-ic-stage-tag ' + activePaused.stage}>
                  {activePaused.stage === 'request' ? '请求前' : '响应前'}
                </span>
                {activePaused.stage === 'request' ? (
                  <>
                    <select className="bp-ic-select" value={pMethod} onChange={(e) => setPMethod(e.target.value)}>
                      {METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                    <input className="bp-ic-url-input" value={pUrl} onChange={(e) => setPUrl(e.target.value)} />
                  </>
                ) : (
                  <>
                    <input type="number" className="bp-ic-num" value={pStatus}
                      onChange={(e) => setPStatus(Number(e.target.value) || 200)} title="HTTP 状态码" />
                    <input className="bp-ic-url-input" value={pUrl} readOnly />
                  </>
                )}
              </div>

              <div className="bp-ic-box flex1">
                <div className="bp-ic-box-head">
                  <div className="bp-ic-mini-tabs">
                    <button type="button" className={pSubTab === 'body' ? 'active' : ''} onClick={() => setPSubTab('body')}>
                      {activePaused.stage === 'request' ? '请求体' : '响应体'}
                    </button>
                    <button type="button" className={pSubTab === 'headers' ? 'active' : ''} onClick={() => setPSubTab('headers')}>Headers</button>
                  </div>
                  {pSubTab === 'body' && (
                    <button type="button" className="bp-ic-link" onClick={() => setPBody(prettyJson(pBody))}>
                      <Braces size={11} /> 格式化
                    </button>
                  )}
                </div>
                {pSubTab === 'body' ? (
                  <textarea className="bp-ic-code" value={pBody} onChange={(e) => setPBody(e.target.value)} spellCheck={false} />
                ) : (
                  <textarea className="bp-ic-code" value={pHeaders} onChange={(e) => setPHeaders(e.target.value)} spellCheck={false} />
                )}
              </div>

              <div className="bp-ic-foot">
                <button type="button" className="bp-ic-btn-ghost"
                  onClick={() => openRuleFromPacket({
                    method: pMethod,
                    url: pUrl,
                    action: activePaused.stage === 'request' ? 'modify_request' : 'modify_response',
                    statusCode: pStatus,
                    body: pBody,
                  })}>
                  存为规则
                </button>
                <div className="bp-ic-foot-right">
                  <button type="button" className="bp-ic-btn-danger" onClick={() => void resolvePaused('drop')}>丢弃</button>
                  <button type="button" className="bp-ic-btn-primary" onClick={() => void resolvePaused('continue')}>
                    <Play size={11} fill="currentColor" /> 放行
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

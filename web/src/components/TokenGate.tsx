// 首次启动未配置 GATEWAY_KEY 时显示：验证通过后保存到 ~/.paw/gateway-config.json，以后自动读取。
import { useState } from 'react';
import {
  AlertCircle, ArrowRight, Eye, EyeOff, Globe, KeyRound,
  Layers, Loader2, ShieldCheck, Terminal,
} from 'lucide-react';
import { saveToken, type TokenStatus } from '../api/client';
import { PRESET_GATEWAYS, CUSTOM_GATEWAY as CUSTOM, matchGateway } from '../lib/gateways';
import Select from './Select';

const SHOWCASE_LOGOS = [
  { name: 'OpenAI', src: '/logos/openai.svg' },
  { name: 'Claude', src: '/logos/claude.svg' },
  { name: 'DeepSeek', src: '/logos/deepseek.svg' },
  { name: 'Kimi', src: '/logos/kimi.svg' },
  { name: 'Qwen', src: '/logos/qwen.svg' },
  { name: 'GLM', src: '/logos/zhipu.svg' },
  { name: 'MiniMax', src: '/logos/minimax.svg' },
  { name: '海岳', src: '/logos/haiyue.svg' },
];

export default function TokenGate({ status, onDone, onSkip, skipLabel, submitLabel }: {
  status: TokenStatus;
  onDone: () => void;
  onSkip?: () => void;
  skipLabel?: string;
  submitLabel?: string;
}) {
  const savedUrl = status.baseUrl || '';
  const matched = matchGateway(savedUrl);
  const [platform, setPlatform] = useState(matched?.url ?? (savedUrl ? CUSTOM : PRESET_GATEWAYS[0].url));
  const [gatewayUrl, setGatewayUrl] = useState(matched ? '' : savedUrl);
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isCustom = platform === CUSTOM;
  const targetUrl = isCustom ? gatewayUrl.trim() : platform;

  const platformOptions = [
    ...PRESET_GATEWAYS.map((p) => ({
      value: p.url,
      label: p.label,
      desc: p.url.replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    })),
    {
      value: CUSTOM,
      label: '自定义网关…',
      desc: '任意 OpenAI 兼容接口地址',
    },
  ];

  const submit = async () => {
    const key = token.trim();
    if (!key) { setError('请输入 API Key'); return; }
    if (isCustom && !/^https?:\/\/[^/\s]+/i.test(targetUrl)) {
      setError('GATEWAY_URL 必须以 http:// 或 https:// 开头');
      return;
    }
    setBusy(true); setError('');
    try {
      const r = await saveToken(key, targetUrl);
      if (r.ok) onDone();
      else setError(r.error || '登录失败');
    } catch (e) {
      setError('网络错误：' + (e as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <div className="token-gate">
      <div className="token-gate-drag" />
      <div className="token-gate-shell">
        <aside className="token-gate-hero">
          <div className="token-gate-hero-top">
            <div className="token-gate-brand">
              <span className="token-gate-brand-mark">🐾</span>
              <div>
                <div className="token-gate-brand-name">Paw Agent</div>
                <div className="token-gate-brand-tag">LOCAL WORKSPACE</div>
              </div>
            </div>

            <div className="token-gate-headline">
              <h2>你的本地智能工作台</h2>
              <p>连接任意 OpenAI 兼容模型平台，在本地安全协同代码、文档、数据库与企业业务系统。</p>
            </div>

            <ul className="token-gate-features">
              <li>
                <span className="token-gate-feat-icon"><ShieldCheck size={16} /></span>
                <div>
                  <strong>本机密钥隔离</strong>
                  <span>API Key 与业务凭证仅存于本机 0600 文件，绝不上传第三方</span>
                </div>
              </li>
              <li>
                <span className="token-gate-feat-icon"><Layers size={16} /></span>
                <div>
                  <strong>多模型自由切换</strong>
                  <span>内置主流模型网关与自定义接入，按会话自动记忆偏好模型</span>
                </div>
              </li>
              <li>
                <span className="token-gate-feat-icon"><Terminal size={16} /></span>
                <div>
                  <strong>全链路本地工具</strong>
                  <span>工作区代码、终端、SQL、内置浏览器与插件生态无缝协作</span>
                </div>
              </li>
            </ul>
          </div>

          <div className="token-gate-hero-foot">
            <span className="token-gate-logos-label">兼容主流模型平台</span>
            <div className="token-gate-logos">
              {SHOWCASE_LOGOS.map((item) => (
                <span className="token-gate-logo-pill" key={item.name} title={item.name}>
                  <img src={item.src} alt={item.name} />
                </span>
              ))}
            </div>
          </div>
        </aside>

        <main className="token-gate-panel">
          <div className="token-gate-panel-head">
            <span className="token-gate-badge"><KeyRound size={13} /> 接入配置</span>
            <h1>连接模型平台</h1>
            <p className="token-gate-desc">选择模型平台并填写 API Key，验证通过后即可进入工作台。</p>
          </div>

          <div className="token-gate-form">
            <div className="token-gate-field">
              <label>模型平台</label>
              <Select
                value={platform}
                options={platformOptions}
                onChange={(v) => { setPlatform(v); setError(''); }}
                aria-label="模型平台"
              />
              {!isCustom && (
                <div className="token-gate-hint">
                  <Globe size={12} /> <span>{platform}</span>
                </div>
              )}
            </div>

            {isCustom && (
              <div className="token-gate-field">
                <label htmlFor="paw-gateway-url">接口地址 <em>GATEWAY_URL</em></label>
                <input
                  id="paw-gateway-url"
                  type="url"
                  value={gatewayUrl}
                  onChange={(e) => { setGatewayUrl(e.target.value); setError(''); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
                  placeholder="https://api.example.com"
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            )}

            <div className="token-gate-field">
              <label htmlFor="paw-token">API Key</label>
              <div className="token-gate-input-wrap">
                <input
                  id="paw-token"
                  type={showToken ? 'text' : 'password'}
                  value={token}
                  onChange={(e) => { setToken(e.target.value); setError(''); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
                  placeholder="sk-..."
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="token-gate-eye"
                  onClick={() => setShowToken((v) => !v)}
                  title={showToken ? '隐藏密钥' : '显示密钥'}
                  aria-label={showToken ? '隐藏密钥' : '显示密钥'}
                >
                  {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            {error && (
              <div className="token-gate-error" role="alert">
                <AlertCircle size={15} />
                <span>{error}</span>
              </div>
            )}

            <button
              type="button"
              className="token-gate-btn"
              onClick={() => void submit()}
              disabled={busy}
            >
              {busy
                ? <><Loader2 size={16} className="spin" /> 正在验证连接…</>
                : <><span>{submitLabel ?? '登录并进入工作台'}</span><ArrowRight size={16} /></>}
            </button>
            {onSkip && (
              <button
                type="button"
                className="token-gate-skip"
                onClick={onSkip}
                disabled={busy}
              >
                {skipLabel ?? '跳过，直接进入 ADE'}
              </button>
            )}
          </div>

          <div className="token-gate-security">
            <ShieldCheck size={14} />
            <span>验证通过后将自动保存至 <code>{status.file}</code>，下次启动免重复登录</span>
          </div>
        </main>
      </div>
    </div>
  );
}

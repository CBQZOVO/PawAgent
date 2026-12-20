// 图片转文字：用能读图的模型识别图片，把画面内容返回给主模型继续对话。
// 两个用途：
//   1. 主模型不支持读图时，上传的图片先转成文字再喂给主模型；
//   2. read_image 工具：非视觉主模型回看历史/本地图片时转成文字。
//
// 视觉模型**零硬编码**：
//   - 能力真源在网关 /v1/models 的 capabilities.vision（网关自动实测探测并持久化），
//     仅当第三方网关未返回该字段时才退回到 @paw/shared 的历史清单兜底；
//   - 兜底模型按网关 rate_multiplier（倍率升序）+ 轻量模型偏好动态挑选，不再维护模型名数组。
//
// 注意：部分渠道（qoder 系等）强制流式（非流式返回 heartbeat+SSE 无法解析），
// 所以统一用 stream:true 收集 delta。
import { canSeeImages } from '@paw/shared';
import { apiBase, channelHeaders, parseModelList, type GatewayConfig, type ModelInfoLite } from './gateway/client.js';
import { isImageModel } from './tools/image-gen.js';

type GatewayLike = Pick<GatewayConfig, 'baseUrl' | 'apiKey' | 'modelChannel'> & Partial<Pick<GatewayConfig, 'model'>>;

const LIST_CACHE_MS = 10 * 60 * 1000;
const LIGHTWEIGHT_MODEL_RE = /(?:^|[-_/])(flashx?|mini|lite|haiku|nano|fast)(?:$|[-_/\d])/i;

const DESCRIBE_PROMPT = '这张图里画的是什么？用简体中文详细描述画面内容（主体、动作、颜色、文字），控制在 150 字以内。';
/** read_image 工具用的提问词：截图类图片要的是完整转写，不是 150 字概括 */
export const READ_IMAGE_PROMPT = '请用简体中文详细描述这张图。先说明图的类型（截图/照片/图表/流程图等），再按从上到下、从左到右的顺序完整转写画面里的所有文字（保留原文，不要翻译、改写或省略），表格按行列还原，最后说明布局、颜色、标注、报错弹窗等关键视觉信息。看不清的内容明确说看不清，不要猜测。';

let listCache: { baseUrl: string; apiKey: string; grouped: boolean; at: number; models: ModelInfoLite[] } | null = null;

/** 网关当前可用的模型列表（含 capabilities.vision 与 rate_multiplier）；拿不到就当空 */
export async function listGatewayModels(gateway: GatewayLike, grouped = false): Promise<ModelInfoLite[]> {
  if (listCache && listCache.baseUrl === gateway.baseUrl && listCache.apiKey === gateway.apiKey
      && listCache.grouped === grouped && Date.now() - listCache.at < LIST_CACHE_MS) {
    return listCache.models;
  }
  let models: ModelInfoLite[] = [];
  try {
    const r = await fetch(apiBase(gateway.baseUrl) + '/models', {
      headers: { Authorization: `Bearer ${gateway.apiKey}`, 'User-Agent': 'Paw/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (r.ok) {
      models = parseModelList(await r.json(), grouped ? 'group-id' : 'id');
    }
  } catch { /* 列表拿不到不影响主流程 */ }
  // 仅缓存非空结果：拉取失败或暂时返回空列表时不缓存 10 分钟，下次立刻重试
  if (models.length > 0) {
    listCache = { baseUrl: gateway.baseUrl, apiKey: gateway.apiKey, grouped, at: Date.now(), models };
  }
  return models;
}

/**
 * 判定某个模型是否支持读图：
 *   1. 优先信网关 /v1/models 声明的 capabilities.vision（布尔值，自动覆盖任意新模型）；
 *   2. 网关未声明或尚未探测完成（null/undefined）时，退回本地历史清单 canSeeImages()。
 */
export function isVisionSupported(modelId: string, models?: ModelInfoLite[]): boolean {
  const key = modelId.toLowerCase();
  const found = models?.find((m) => m.id.toLowerCase() === key);
  if (typeof found?.capabilities?.vision === 'boolean') {
    return found.capabilities.vision;
  }
  return canSeeImages(modelId);
}

/** 异步判定模型是否支持读图（自动读取网关缓存的 capabilities.vision） */
export async function modelCanSeeImages(modelId: string, gateway: GatewayLike): Promise<boolean> {
  const channel = (!gateway.model || gateway.model === modelId) && typeof gateway.modelChannel === 'string'
    && gateway.modelChannel.trim() ? gateway.modelChannel : undefined;
  const models = await listGatewayModels(gateway, !!channel);
  return isVisionSupported(modelId, channel ? models.filter((m) => (m.owned_by || '其它') === channel) : models);
}

/**
 * 选一个能读图的模型。顺序：
 *   1. 环境变量 PAW_VISION_MODEL（用户显式指定，且未被排除）；
 *   2. 主模型自己能读图就用主模型（不跨模型，效果最好）；
 *   3. 网关现有模型里筛选支持读图的非生图模型，按 rate_multiplier 升序（无倍率放后）+ 轻量名优先动态挑选；
 *   4. 网关列表拿不到或完全没有视觉模型时，抛明确错误（不再盲目请求写死的旧模型名）。
 */
export async function resolveVisionModel(
  gateway: GatewayLike,
  mainModel?: string,
  exclude?: Set<string>,
): Promise<string> {
  const excluded = (id: string) => exclude?.has(id.toLowerCase()) ?? false;
  const override = process.env.PAW_VISION_MODEL?.trim();
  if (override && !excluded(override)) return override;

  if (mainModel && !excluded(mainModel) && await modelCanSeeImages(mainModel, gateway)) {
    return mainModel;
  }

  const models = await listGatewayModels(gateway);
  const candidates = models.filter((m) =>
    !excluded(m.id)
    && !isImageModel(m.id)
    && m.owned_by !== 'Image'
    && isVisionSupported(m.id, models),
  );

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      const ra = typeof a.rate_multiplier === 'number' ? a.rate_multiplier : Number.POSITIVE_INFINITY;
      const rb = typeof b.rate_multiplier === 'number' ? b.rate_multiplier : Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
      const la = LIGHTWEIGHT_MODEL_RE.test(a.id) ? 0 : 1;
      const lb = LIGHTWEIGHT_MODEL_RE.test(b.id) ? 0 : 1;
      return la - lb;
    });
    return candidates[0].id;
  }

  throw new Error('网关当前没有可用的视觉模型（请等待网关完成模型能力探测，或设置 PAW_VISION_MODEL）');
}

interface VisionCallResult {
  content: string;
  reasoning: string;
  finishReason: string;
}

/** 单次调用指定视觉模型，同时收集 content 与 reasoning_content（兼容思考型视觉模型） */
async function callVisionOnce(
  model: string,
  dataUrl: string,
  gateway: GatewayLike,
  prompt: string,
  maxTokens: number | undefined,
  signal?: AbortSignal,
): Promise<VisionCallResult> {
  const payload: Record<string, unknown> = {
    model,
    stream: true,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    }],
  };
  // 默认不传 max_tokens（与主对话一致），由上游模型按自身默认上限输出，避免思考型模型被人为截断
  if (typeof maxTokens === 'number') payload.max_tokens = maxTokens;
  const resp = await fetch(apiBase(gateway.baseUrl) + '/chat/completions', {
    method: 'POST',
    headers: { ...channelHeaders(model === gateway.model ? gateway.modelChannel : undefined),
      'Content-Type': 'application/json', Authorization: `Bearer ${gateway.apiKey}`, 'User-Agent': 'Paw/1.0' },
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
  });
  if (!resp.ok) throw new Error(`识别模型 ${model} HTTP ${resp.status}: ${(await resp.text()).slice(0, 100)}`);

  // 收集 SSE delta（部分渠道把思考过程放在 reasoning_content / reasoning）
  let content = '';
  let reasoning = '';
  let finishReason = '';
  const reader = resp.body?.getReader();
  if (!reader) throw new Error('识别响应无 body');
  const dec = new TextDecoder();
  let buf = '';
  const consumeLine = (line: string) => {
    const s = line.trim();
    if (!s.startsWith('data:')) return;
    const payload = s.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      const d = JSON.parse(payload);
      const choice = d.choices?.[0];
      const delta = choice?.delta;
      if (typeof delta?.content === 'string') content += delta.content;
      const r = delta?.reasoning_content ?? delta?.reasoning;
      if (typeof r === 'string') reasoning += r;
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
    } catch { /* 忽略非法 chunk */ }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) consumeLine(line);
  }
  if (buf.trim()) consumeLine(buf);
  return { content: content.trim(), reasoning: reasoning.trim(), finishReason };
}

/**
 * 识别一张图片，返回文字。
 * signal：用户停止时取消上游请求。opts.prompt 自定义提问（read_image 用），opts.maxTokens 可选输出上限（默认不传）。
 *
 * 思考型模型（如 hy4flash-free）的 max_tokens 同时包含 reasoning_content 和正文，不传 max_tokens 可避免
 * 人为卡死输出上限；若上游仍出现空正文，自动换一个兜底视觉模型重试，仍无正文时回退到已收集的
 * reasoning 文本，绝不静默返回空串。
 */
export async function describeImage(
  dataUrl: string,
  gateway: GatewayLike,
  signal?: AbortSignal,
  opts: { prompt?: string; maxTokens?: number; mainModel?: string } = {},
): Promise<string> {
  const prompt = opts.prompt ?? DESCRIBE_PROMPT;
  const maxTokens = opts.maxTokens;
  // 自动兜底不带渠道头，首轮和重试都要排除绑定的裸名，避免绕到同名的其它渠道。
  const tried = new Set<string>();
  const boundModel = gateway.modelChannel?.trim() && (gateway.model || opts.mainModel);
  if (boundModel) tried.add(boundModel.toLowerCase());
  const autoGateway = { baseUrl: gateway.baseUrl, apiKey: gateway.apiKey };
  const useMain = opts.mainModel && gateway.modelChannel && !process.env.PAW_VISION_MODEL?.trim()
    && await modelCanSeeImages(opts.mainModel, gateway);
  const primary = useMain ? opts.mainModel! : await resolveVisionModel(autoGateway, gateway.modelChannel ? undefined : opts.mainModel, tried);
  const first = await callVisionOnce(primary, dataUrl, useMain ? gateway : autoGateway, prompt, maxTokens, signal);
  if (first.content) return first.content;

  // 正文为空（常见原因：思考模型把 max_tokens 全花在 reasoning_content 上导致 finish_reason=length）
  // → 换一个其它视觉模型重试一次，避免 read_image 静默返回空串
  let fallback: VisionCallResult | null = null;
  tried.add(primary.toLowerCase());
  if (!signal?.aborted) {
    try {
      const alt = await resolveVisionModel(gateway, undefined, tried);
      if (alt && !tried.has(alt.toLowerCase())) {
        fallback = await callVisionOnce(alt, dataUrl, autoGateway, prompt, maxTokens, signal);
        if (fallback.content) return fallback.content;
      }
    } catch { /* 没有备选视觉模型或兜底模型失败时，继续走下方 reasoning 回退或报错 */ }
  }

  // 两个模型都没吐正文但有思考内容：比直接报错/空串有用得多，至少把已识别的画面细节带回主对话
  const recovered = fallback?.reasoning || first.reasoning;
  if (recovered) return recovered;

  throw new Error(`识别模型 ${primary} 未返回任何文本内容（finish_reason=${first.finishReason || 'unknown'}）`);
}

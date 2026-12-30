// 网关客户端：调 channelhub /v1/chat/completions，流式解析。
// 网关已修好 reasoning_content / tool_calls 归一，这里只管读 SSE。
import type { ChatMessage, ToolSchema } from '@paw/shared';
import { isLocalCliModel, streamLocalCliChat } from './local-cli.js';

/**
 * 把网关的原始错误（JSON 包 HTML、技术链路）翻译成人话。
 * 例：{"error":{"message":"所有候选条目都失败: Qoder-xxx -> HTTP 405 Method Not Allowed @api.qoder.sh <html>..."}}
 *   → "上游服务暂时不可用（405），换个模型或稍后重试就好 🐾"
 */
export function friendlyGatewayError(status: number, raw: string): string {
  // 1. 尝试从 JSON 里抠 message
  let msg = raw;
  try {
    const d = JSON.parse(raw);
    msg = String(d?.error?.message || d?.message || raw);
  } catch { /* 非 JSON 原样处理 */ }

  // 2. 剥 HTML 标签和 meta/content 噪音（qoder 405 会甩一整页 HTML）
  msg = msg.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  // 3. 识别常见上游错误，给人话
  if (/405|Method Not Allowed/i.test(msg)) return '上游服务暂时不可用（方法不被允许），换个模型或稍后再试就好 🐾';
  if (/429|rate.?limit|too many requests/i.test(msg)) return '请求太频繁啦，等一会儿再发就好 🐾';
  if (/timeout|超时|timed out/i.test(msg)) return '模型响应超时了，稍后重试或换个模型试试 🐾';
  if (/terminated|fetch failed|econnreset|etimedout|socket hang up|und_err_/i.test(msg)) return '与模型网关的连接中途断开了，稍后重试就好 🐾';
  if (/401|403|unauthorized|forbidden|invalid api key/i.test(msg)) return '网关密钥可能失效了，检查一下配置 🐾';
  if (/404|no upstream|not found/i.test(msg)) return '这个模型暂时没有可用线路，换个模型试试 🐾';
  if (/500|502|503|上游|upstream|所有候选|候选条目都失败/i.test(msg)) return '上游服务开小差了，换个模型或稍后重试就好 🐾';
  if (/内容风控|injection|outfile|sensitive|安全/i.test(msg)) return '内容触发了安全策略，改一下措辞再试 🐾';

  // 4. 兜底：截短 + 去掉技术链路前缀
  msg = msg.replace(/^网关?\s*\d+:\s*/i, '')
    .replace(/所有候选条目都失败[:：]?\s*/i, '')
    .replace(/\s*->\s*/g, ' · ');
  return `请求没成功：${msg.slice(0, 80) || '上游服务异常，稍后重试'} 🐾`;
}

/**
 * 把网关根地址转成完整 API base：
 * 普通平台（OpenAI / MiniMax 等）补 /v1；已带版本路径的（智谱 /api/paas/v4）原样保留。
 */
export function apiBase(baseUrl: string): string {
  const u = baseUrl.replace(/\/+$/, '');
  return /\/v\d+$/i.test(u) ? u : `${u}/v1`;
}

export interface ModelInfoLite {
  id: string;
  owned_by?: string;
  rate_multiplier?: number | null;
  capabilities?: { vision?: boolean | null };
  /** 渠道协议适配类型，PawHub 网关在 /v1/models 里下发 */
  adapter?: string;
}

function extractVisionCapability(item: Record<string, unknown>): boolean | null | undefined {
  const caps = item.capabilities as { vision?: unknown } | undefined;
  if (typeof caps?.vision === 'boolean') return caps.vision;
  if (caps && caps.vision === null) return null;
  const mods = Array.isArray(item.input_modalities)
    ? item.input_modalities
    : Array.isArray((item.architecture as { input_modalities?: unknown } | undefined)?.input_modalities)
      ? (item.architecture as { input_modalities: unknown[] }).input_modalities
      : null;
  if (mods) return mods.some((x) => String(x).toLowerCase() === 'image');
  const modality = (item.architecture as { modality?: unknown } | undefined)?.modality;
  if (typeof modality === 'string' && modality.includes('->')) {
    return modality.split('->')[0].toLowerCase().includes('image');
  }
  return undefined;
}

/**
 * 解析 /v1/models 返回：
 * - 标准 OpenAI：{ data: [{ id, ... }] }
 * - 嵌套多模型网关：{ data: { models: [{ name, info: { data: [{ id, ... }] } }] } }
 * 部分嵌套网关的模型 info 是鉴权错误对象（无 data），直接跳过。
 */
export function parseModelList(json: unknown, mode: 'id' | 'group-id' = 'id'): ModelInfoLite[] {
  const root = json as { data?: unknown } | null;
  let raw: unknown[] = [];
  if (Array.isArray(root?.data)) {
    raw = root.data;
  } else {
    const wrapper = root?.data as { models?: Array<{ info?: { data?: unknown } }> } | undefined;
    if (Array.isArray(wrapper?.models)) {
      raw = wrapper.models.flatMap((m) => (Array.isArray(m?.info?.data) ? m.info.data : []));
    }
  }
  const seen = new Set<string>();
  const out: ModelInfoLite[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawObj = item as Record<string, unknown>;
    const m = item as ModelInfoLite;
    if (typeof m.id !== 'string' || !m.id.trim()) continue;
    // 自动选模保留首条；展示和指定渠道时区分各组的倍率和能力。
    const key = mode === 'group-id' ? JSON.stringify([m.owned_by || '其它', m.id]) : m.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const vision = extractVisionCapability(rawObj);
    out.push(vision === undefined ? m : { ...m, capabilities: { ...m.capabilities, vision } });
  }
  return out;
}

export interface GatewayConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  modelChannel?: string;
  /** 本地 Agent CLI 的思考强度档位（网关模型忽略） */
  effort?: string;
  workspace?: string | null;
  /** 为 true 时旁路本地 web_search 函数工具，改传 DeepSeek 原厂服务端内置工具 { type: 'deepseek_web_search' } */
  serverWebSearch?: boolean;
}

export function channelHeaders(channel?: string): Record<string, string> {
  return typeof channel === 'string' && channel.trim()
    ? { 'X-Paw-Channel': encodeURIComponent(channel) } : {};
}

/** 一次流式 chunk 的增量 */
export interface StreamDelta {
  reasoning?: string;
  content?: string;
  toolCalls?: { index: number; id?: string; name?: string; arguments?: string }[];
  finishReason?: string;
  usage?: { prompt: number; completion: number }; // stream_options.include_usage 的末尾 chunk
}

/** 首包前值得重试的状态码：限流、网关瞬断（最多重试 2 次，退避 1s / 2s） */
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [1000, 2000];

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 只重试「响应头都还没拿到 / 没吐过任何内容」的瞬时失败（最多重试 2 次，退避 1s → 2s）。
 * 为什么需要：一轮多轮的工具上下文都在内存里，网关抖一下（502 / fetch failed / ECONNRESET）就直接报错，
 * 整轮白跑、用户只能重新发。已经拿到响应头之后的流式读取不重试（增量已经发给前端了）。
 * 不重试：超时（AbortError）、用户主动停止、4xx 这类确定性错误。
 */
async function fetchWithRetry(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const resp = await fetch(url, init);
      if (resp.ok || attempt >= RETRY_DELAYS_MS.length || !RETRY_STATUS.has(resp.status)) return resp;
      // 释放错误响应体，避免连接池里的底层 socket 被未消费流占住
      await resp.body?.cancel().catch(() => {});
    } catch (e) {
      if (attempt >= RETRY_DELAYS_MS.length || signal?.aborted || (e as Error).name === 'AbortError') throw e;
    }
    await sleepAbortable(RETRY_DELAYS_MS[attempt], signal);
  }
}

/**
 * 组装发送给 /chat/completions 的 tools 数组。
 * 开启 serverWebSearch 时移除本地 web_search，注入 { type: 'deepseek_web_search' } 以走网关服务端免费搜索。
 */
export function buildRequestTools(
  tools: ToolSchema[],
  serverWebSearch?: boolean,
): Array<Record<string, unknown>> | undefined {
  const out: Array<Record<string, unknown>> = tools
    .filter((t) => !(serverWebSearch && t.name === 'web_search'))
    .map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  if (serverWebSearch) {
    out.push({ type: 'deepseek_web_search' });
  }
  return out.length ? out : undefined;
}

export async function* streamChat(
  cfg: GatewayConfig,
  messages: ChatMessage[],
  tools: ToolSchema[],
  images?: string[],   // 本轮上传图片的 data URL（OpenAI 多模态 image_url part）
  signal?: AbortSignal, // 客户端停止时中断上游模型请求
  timeouts?: { connectMs?: number; idleMs?: number },
): AsyncGenerator<StreamDelta> {
  if (isLocalCliModel(cfg.model)) {
    yield* streamLocalCliChat(cfg.model, messages, signal, { cwd: cfg.workspace, effort: cfg.effort });
    return;
  }
  // 图片优先跟各自所属的 user 消息走（ChatMessage.images），彻底避免：
  // 1) read_image 往旧 user 消息回填破坏 Prompt Cache；
  // 2) 内核插入 todo/护栏/插话等合成 user 消息时把原图整体劫持漂移。
  // 仅当调用方仍使用旧的顶层 images[] 参数且消息上未绑定 images 时，回退挂到最后一条 user 消息。
  const hasMessageImages = messages.some((m) => m.images?.length);
  const lastUser = !hasMessageImages && images?.length
    ? messages.map((m) => m.role).lastIndexOf('user')
    : -1;
  // 回传历史里的 tool_calls 必须是 OpenAI 嵌套格式
  // {id,type:function,function:{name,arguments}}；shared 内部用平铺，发送前转换。
  const wireMessages = messages.map((m, i) => {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const { images: _ignored, ...rest } = m;
      return {
        ...rest,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
    }
    // content 转成多模态数组，照 WorkBuddy 实测格式：
    // {type:"image_url", image_url:{url:"data:image/...;base64,..."}}
    if (m.role === 'user' && m.images?.length) {
      const { images: msgImages, ...rest } = m;
      return {
        ...rest,
        content: [
          { type: 'text', text: m.content },
          // 每张图前带精确身份标注（如 [@image#1: a.png] 或 [read_image: foo.png]），
          // 既与正文里的 @image#N 一一对应，也让并发 read_image 的多张截图互不混淆。
          ...msgImages.flatMap((img, k) => [
            { type: 'text', text: `[${img.label || `图片${k + 1}`}]` },
            { type: 'image_url', image_url: { url: img.url } },
          ]),
        ],
      };
    }
    if (images?.length && m.role === 'user' && i === lastUser) {
      const { images: _ignored, ...rest } = m;
      return {
        ...rest,
        content: [
          { type: 'text', text: m.content },
          ...images.flatMap((url, k) => [
            { type: 'text', text: `[图片${k + 1}]` },
            { type: 'image_url', image_url: { url } },
          ]),
        ],
      };
    }
    if (m.images !== undefined) {
      const { images: _ignored, ...rest } = m;
      return rest;
    }
    return m;
  });
  const body = {
    model: cfg.model,
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true }, // 末尾 chunk 带 usage（token 统计用）
    tools: buildRequestTools(tools, cfg.serverWebSearch),
  };
  // 超时护栏：上游收了请求但不吐数据（代理挂起、半死连接、或只发 : keepalive 空心跳）会让整轮永久卡住。
  // 连接/首包 180s（历史大时 prefill 实测可达 86s），此后仅在收到有效内容增量时重置 180s 空闲计时，
  // 绝不被上游空行 / : keepalive 注释无限续命。
  const CONNECT_TIMEOUT_MS = timeouts?.connectMs ?? 180_000;
  const IDLE_TIMEOUT_MS = timeouts?.idleMs ?? 180_000;
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort();
  else signal?.addEventListener('abort', onOuterAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armTimer = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(), ms);
  };
  armTimer(CONNECT_TIMEOUT_MS);
  try {
    const resp = await fetchWithRetry(`${apiBase(cfg.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        ...channelHeaders(cfg.modelChannel),
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Paw/1.0',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    }, signal);
    if (!resp.ok || !resp.body) {
      const text = await resp.text().catch(() => '');
      throw new Error(friendlyGatewayError(resp.status, text));
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let sawFinishReason = false;
    const parseLine = function* (rawLine: string): Generator<StreamDelta, boolean> {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return false;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return true;
      let obj: any;
      try {
        obj = JSON.parse(data);
      } catch {
        return false;
      }
      // 网关有时 HTTP 200 但 SSE 里塞 error 对象（没有 choices）
      if (obj.error && !obj.choices) {
        throw new Error(friendlyGatewayError(502, JSON.stringify(obj.error)));
      }
      // usage chunk：stream_options.include_usage 时末尾发一条 choices=[] + usage
      if (obj.usage && typeof obj.usage.prompt_tokens === 'number') {
        yield { usage: { prompt: obj.usage.prompt_tokens, completion: obj.usage.completion_tokens || 0 } };
      }
      const choice = obj.choices?.[0];
      if (!choice) return false;
      const d = choice.delta || {};
      const out: StreamDelta = {};
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (typeof reasoning === 'string' && reasoning) out.reasoning = reasoning;
      if (d.content) out.content = d.content;
      if (d.tool_calls) {
        // 网关返回 OpenAI 标准嵌套格式：{index,id,function:{name,arguments}}
        out.toolCalls = d.tool_calls.map((tc: any) => ({
          index: tc.index ?? 0,
          id: tc.id,
          name: tc.function?.name ?? tc.name,
          arguments: tc.function?.arguments ?? tc.arguments,
        }));
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) {
        sawFinishReason = true;
        out.finishReason = choice.finish_reason;
      }
      if (Object.keys(out).length) {
        armTimer(IDLE_TIMEOUT_MS);
        yield out;
      }
      return false;
    };

    armTimer(IDLE_TIMEOUT_MS);
    while (true) {
      if (ctrl.signal.aborted) return;
      const { done, value } = await reader.read();
      if (done) {
        buf += decoder.decode();
        if (buf.trim() && (yield* parseLine(buf))) return;
        // 部分兼容网关只发 finish_reason；两个标记都没有时不能执行可能残缺的工具调用。
        if (!sawFinishReason && !signal?.aborted) throw new Error('网关响应不完整，连接提前结束，请重试');
        break;
      }
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const finished = yield* parseLine(line);
        if (finished) return;
      }
    }
  } catch (e) {
    if (signal?.aborted) throw e; // 用户主动停止：原样上抛，调用方按中止处理
    if ((e as Error).name === 'AbortError') {
      throw new Error('网关长时间没有返回数据，已中断本次请求（稍后重试或换个模型试试）');
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

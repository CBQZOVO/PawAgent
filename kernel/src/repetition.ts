// 流式复读机死循环检测：不依赖上游 logprobs，对 reasoning / text / tool_input 三路增量
// 各自维护滑动窗口，用 zlib.deflateSync 压缩比检测模型输出退化，并检测单响应内重复工具调用。
import { deflateSync } from 'node:zlib';

export const DEFAULT_REPETITION_WINDOW_CHARS = 4_000;
export const DEFAULT_REPETITION_CHECK_STEP_CHARS = 256;
export const DEFAULT_REPETITION_COMPRESSION_RATIO = 0.08;
export const DEFAULT_DUPLICATE_TOOL_CALLS_IN_ONE_RESPONSE = 5;

const DEFLATE_LEVEL = 6;
const UNIT_PREVIEW_CHARS = 80;

export const MODEL_REPETITION_LOOP_ERROR_CODE = 'model_repetition_loop';

export type RepetitionLoopStreamKind = 'reasoning' | 'text' | 'tool_input';

export interface RepetitionLoopDetection {
  kind: 'compressible_tail' | 'duplicate_tool_calls';
  stream: RepetitionLoopStreamKind;
  compressionRatio?: number;
  generatedChars: number;
  unitPreview: string;
  toolName?: string;
}

export interface RepetitionLoopDetectorOptions {
  windowChars?: number;
  checkStepChars?: number;
  compressionRatioThreshold?: number;
  duplicateToolCallsThreshold?: number;
}

interface StreamBuffer {
  text: string;
  nextCheckAt: number;
}

export interface RepetitionLoopDetector {
  observeDelta(
    stream: RepetitionLoopStreamKind,
    key: string,
    delta: string,
  ): RepetitionLoopDetection | undefined;
  observeToolCall(toolName: string, inputSignature: string): RepetitionLoopDetection | undefined;
}

function compressionRatio(window: string): number {
  const bytes = Buffer.from(window, 'utf8');
  if (bytes.byteLength === 0) return 1;
  return deflateSync(bytes, { level: DEFLATE_LEVEL }).byteLength / bytes.byteLength;
}

/**
 * 按「单次模型请求」创建。每路输出独立滑动窗口检测：
 * - 窗口默认 4,000 字符（避免把规整表格或长代码误判为重复）；
 * - 缓冲区超过 4 倍窗口时裁剪保留最近 2 倍窗口，防止 128k 输出无限占内存。
 */
export function createRepetitionLoopDetector(
  opts: RepetitionLoopDetectorOptions = {},
): RepetitionLoopDetector {
  const windowChars = opts.windowChars ?? DEFAULT_REPETITION_WINDOW_CHARS;
  const checkStepChars = opts.checkStepChars ?? DEFAULT_REPETITION_CHECK_STEP_CHARS;
  const ratioThreshold = opts.compressionRatioThreshold ?? DEFAULT_REPETITION_COMPRESSION_RATIO;
  const dupToolThreshold = opts.duplicateToolCallsThreshold ?? DEFAULT_DUPLICATE_TOOL_CALLS_IN_ONE_RESPONSE;
  const keepChars = windowChars * 2;
  const trimChars = windowChars * 4;

  const buffers = new Map<string, StreamBuffer>();
  const toolCallCounts = new Map<string, number>();
  let generatedChars = 0;

  return {
    observeDelta(stream, key, delta) {
      if (!delta) return undefined;
      generatedChars += delta.length;
      const bufferKey = `${stream}:${key}`;
      const buffer = buffers.get(bufferKey) ?? { text: '', nextCheckAt: windowChars };
      buffer.text += delta;
      if (buffer.text.length > trimChars) {
        const dropped = buffer.text.length - keepChars;
        buffer.text = buffer.text.slice(dropped);
        buffer.nextCheckAt = Math.max(windowChars, buffer.nextCheckAt - dropped);
      }
      buffers.set(bufferKey, buffer);

      while (buffer.text.length >= buffer.nextCheckAt) {
        const end = buffer.nextCheckAt;
        buffer.nextCheckAt += checkStepChars;
        const win = buffer.text.slice(end - windowChars, end);
        const ratio = compressionRatio(win);
        if (ratio < ratioThreshold) {
          return {
            kind: 'compressible_tail',
            stream,
            compressionRatio: Number(ratio.toFixed(4)),
            generatedChars,
            unitPreview: win.slice(-UNIT_PREVIEW_CHARS),
          };
        }
      }
      return undefined;
    },

    observeToolCall(toolName, inputSignature) {
      const signature = `${JSON.stringify(toolName)}:${inputSignature}`;
      const count = (toolCallCounts.get(signature) ?? 0) + 1;
      toolCallCounts.set(signature, count);
      if (count < dupToolThreshold) return undefined;
      return {
        kind: 'duplicate_tool_calls',
        stream: 'tool_input',
        generatedChars,
        toolName,
        unitPreview: inputSignature.slice(0, UNIT_PREVIEW_CHARS),
      };
    },
  };
}

export interface ModelRepetitionLoopError extends Error {
  code: typeof MODEL_REPETITION_LOOP_ERROR_CODE;
  detection: RepetitionLoopDetection;
  retryable: true;
}

export function createModelRepetitionLoopError(
  detection: RepetitionLoopDetection,
): ModelRepetitionLoopError {
  const error = new Error(
    `模型输出陷入重复循环（${detection.stream}，已生成 ${detection.generatedChars} 字符），已中断本次响应`,
  ) as ModelRepetitionLoopError;
  error.name = 'ModelRepetitionLoopError';
  error.code = MODEL_REPETITION_LOOP_ERROR_CODE;
  error.detection = detection;
  error.retryable = true;
  return error;
}

export function isModelRepetitionLoopError(error: unknown): error is ModelRepetitionLoopError {
  return (
    error instanceof Error
    && (error as Partial<ModelRepetitionLoopError>).code === MODEL_REPETITION_LOOP_ERROR_CODE
    && (error as Partial<ModelRepetitionLoopError>).detection !== undefined
  );
}

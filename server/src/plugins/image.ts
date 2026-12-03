// read_image 工具：按本机路径读一张图，返回详细文字描述。
//
// 为什么需要：图片只在它所属的那条 user 消息上作为 image part 发给模型。后续**轮次**的历史里
// 这条消息只剩 @"文件名" 文本占位，不再带图——用户说「刚才那张图」时模型其实看不到它。
// 用户发来的图片会先落盘，并把本会话的图片路径清单随消息给模型（见 attachments.ts +
// chat-input.ts），模型要回看就调这个工具。
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { canSeeImages } from '@paw/shared';
import { resolveToolPath } from '../workspace.js';
import { describeImage, READ_IMAGE_PROMPT } from '../vision.js';
import type { ServerToolExecCtx } from './types.js';

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
};
const MAX_BYTES = 8 * 1024 * 1024;

export const READ_IMAGE_SCHEMA: ToolSchema = {
  name: 'read_image',
  description: '查看本地图片。视觉模型会直接收到画面本身（不做 OCR 转写）；非视觉模型返回详细的中文文字描述。注意：本轮用户消息中带 @image#N 的图片画面已直接附在当前消息里，不要对其重复调用 read_image；仅用于查看历史轮次的 @"..." 图片路径或工作区内的本地图片文件。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path, or path relative to workspace root' },
      question: { type: 'string', description: '要重点关注什么，例如「报错文案」「分组结构」「表格里的数字」' },
      summary: { type: 'string', description: '用简体中文简述要看图的什么，20字以内' },
    },
    required: ['path'],
  },
};

/**
 * read_image 回执文案。模型首次读到这条 tool 结果时，kernel 已在同一请求里把图片作为紧随其后的
 * 多模态 user 桥接消息一并送达——必须如实告知模型画面就在下方、以明确标签呈现，避免误导模型以为还没看到图而反复重调。
 */
export function readImageReceipt(imageName: string, focus = '', label = `read_image: ${imageName}`): string {
  return `已读取图片 ${imageName}，画面紧随本条工具结果之后以 [${label}] 呈现，请直接查看画面并继续，无需重复调用 read_image。${focus}`;
}

export const imagePlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'image',
  tools: [
    {
      schema: READ_IMAGE_SCHEMA,
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const abs = await resolveToolPath(String(args.path), ctx.workspace);
        const st = await stat(abs).catch(() => null);
        if (!st?.isFile()) throw new Error(`图片不存在：${abs}`);
        if (st.size > MAX_BYTES) throw new Error(`图片超过 8MB（${(st.size / 1024 / 1024).toFixed(1)}MB），视觉模型处理不了，请压缩后再读`);
        const mime = MIME_BY_EXT[path.extname(abs).slice(1).toLowerCase()];
        if (!mime) throw new Error(`不支持的图片格式（${path.extname(abs) || '无扩展名'}），仅支持 png/jpg/gif/webp/bmp`);
        if (!ctx.gateway) throw new Error('缺少网关配置，无法调用视觉模型');

        const dataUrl = `data:${mime};base64,${(await readFile(abs)).toString('base64')}`;
        const focus = typeof args.question === 'string' && args.question.trim()
          ? `\n\n用户特别关注：${args.question.trim()}`
          : '';
        // 主模型本身就是视觉模型：图片作为带明确标签的多模态内容紧跟本轮 tool 结果送达，
        // 不再额外调一次视觉模型做 OCR 转写（省一次往返，画面细节也不丢）。
        if (canSeeImages(ctx.gateway.model)) {
          const baseName = path.basename(abs);
          const label = `read_image: ${baseName}`;
          return {
            tool_call_id: id,
            content: readImageReceipt(baseName, focus, label),
            images: [{ url: dataUrl, label }],
          };
        }
        // 主模型看不到图：才退化为视觉模型转文字
        const started = Date.now();
        const progressTimer = setInterval(() => {
          ctx.emit({
            type: 'tool_progress',
            id,
            name: 'read_image',
            progress: {
              current: Math.floor((Date.now() - started) / 1000),
              total: 180,
              label: '图片识别中',
            },
          });
        }, 5000);
        progressTimer.unref?.();
        try {
          return await describeImage(dataUrl, ctx.gateway, ctx.signal, {
            prompt: READ_IMAGE_PROMPT + focus, mainModel: ctx.gateway.model,
          });
        } finally {
          clearInterval(progressTimer);
        }
      },
    },
  ],
};

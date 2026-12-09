// read_image 工具：按本机路径读一张图，视觉模型直读原图，非视觉模型返回详细文字描述。
//
// 为什么需要：图片只在它所属的那条 user 消息上作为 image part 发给模型。后续**轮次**的历史里
// 这条消息只剩 @"文件名" 文本占位，不再带图——用户说「刚才那张图」时模型其实看不到它。
// 用户发来的图片会先落盘，并把本会话的图片路径清单随消息给模型（见 attachments.ts +
// chat-input.ts），模型要回看就调这个工具。
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { resolveToolPath } from '../workspace.js';
import { describeImage, modelCanSeeImages, READ_IMAGE_PROMPT } from '../vision.js';
import type { ServerToolExecCtx } from './types.js';

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
};
const MAX_BYTES = 8 * 1024 * 1024;

export interface ImageMeta {
  mime: string;
  format: string;
  width?: number;
  height?: number;
  sizeBytes: number;
}

/**
 * 纯 Node 解析常见位图魔数与像素尺寸（PNG / JPEG / GIF / WebP / BMP）。
 * 为什么不只信扩展名：浏览器/微信保存的图常把 JPEG/WebP 存成 .png，MIME 不匹配会被视觉网关拒收；
 * 同时能拦截损坏/假图片，并把真实分辨率提供给模型与前端卡片。
 */
export function inspectImageBuffer(buf: Buffer): Omit<ImageMeta, 'sizeBytes'> | null {
  if (buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A，IHDR 宽高在 offset 16..23
  if (
    buf.length >= 24
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return {
      mime: 'image/png',
      format: 'PNG',
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }

  // GIF: "GIF87a" / "GIF89a"，小端宽高在 offset 6..9
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return {
      mime: 'image/gif',
      format: 'GIF',
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
    };
  }

  // BMP: "BM"，DIB header 宽高在 offset 18..25
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return {
      mime: 'image/bmp',
      format: 'BMP',
      width: Math.abs(buf.readInt32LE(18)),
      height: Math.abs(buf.readInt32LE(22)),
    };
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    buf.length >= 30
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { mime: 'image/webp', format: 'WebP', width, height };
    }
    if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { mime: 'image/webp', format: 'WebP', width, height };
    }
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { mime: 'image/webp', format: 'WebP', width, height };
    }
    return { mime: 'image/webp', format: 'WebP' };
  }

  // JPEG: FF D8 FF，扫描 SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15 段获取宽高
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) { offset++; continue; }
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return { mime: 'image/jpeg', format: 'JPEG', width, height };
      }
      offset += segLen;
    }
    return { mime: 'image/jpeg', format: 'JPEG' };
  }

  return null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function formatImageMetaSummary(meta?: Partial<ImageMeta>): string {
  if (!meta) return '';
  const parts: string[] = [];
  if (meta.width && meta.height) parts.push(`${meta.width}×${meta.height}`);
  if (meta.format) parts.push(meta.format);
  if (typeof meta.sizeBytes === 'number' && meta.sizeBytes > 0) parts.push(formatBytes(meta.sizeBytes));
  return parts.length ? `（${parts.join(' · ')}）` : '';
}

export const READ_IMAGE_SCHEMA: ToolSchema = {
  name: 'read_image',
  description: '查看本地图片（支持 png/jpg/gif/webp/bmp，自动识别真实格式与分辨率）。视觉模型会直接收到画面本身（不做 OCR 转写）；非视觉模型返回详细的中文文字描述。注意：本轮用户消息中带 @image#N 的图片画面已直接附在当前消息里，不要对其重复调用 read_image；仅用于查看历史轮次的 @"..." 图片路径或工作区内的本地图片文件。',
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
export function readImageReceipt(
  imageName: string,
  focus = '',
  label = `read_image: ${imageName}`,
  meta?: Partial<ImageMeta>,
): string {
  const metaText = formatImageMetaSummary(meta);
  return `已读取图片 ${imageName}${metaText}，画面紧随本条工具结果之后以 [${label}] 呈现，请直接查看画面并继续，无需重复调用 read_image。${focus}`;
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
        if (st.size === 0) throw new Error(`图片文件为空（0 字节）：${abs}`);
        if (st.size > MAX_BYTES) throw new Error(`图片超过 8MB（${(st.size / 1024 / 1024).toFixed(1)}MB），视觉模型处理不了，请压缩后再读`);

        const ext = path.extname(abs).slice(1).toLowerCase();
        if (ext === 'svg') {
          throw new Error(`SVG 是矢量文本格式，请改用 read_file 直接查看源码：${abs}`);
        }
        const extMime = MIME_BY_EXT[ext];
        const buf = await readFile(abs);
        const inspected = inspectImageBuffer(buf);

        // 真实魔数优先：解决“JPEG/WebP 改后缀为 .png”导致视觉网关拒收的问题；
        // 若既无已知扩展名也无合法图片魔数，则直接报错不白发网关。
        if (!inspected) {
          if (!extMime) {
            throw new Error(`不支持的图片格式（${ext ? '.' + ext : '无扩展名'}），仅支持 png/jpg/gif/webp/bmp`);
          }
          throw new Error(`文件内容不是有效的图片（可能已损坏或并非 ${ext.toUpperCase()} 格式）：${abs}`);
        }
        const meta: ImageMeta = { ...inspected, sizeBytes: st.size };
        if (!ctx.gateway) throw new Error('缺少网关配置，无法调用视觉模型');

        const dataUrl = `data:${meta.mime};base64,${buf.toString('base64')}`;
        const focus = typeof args.question === 'string' && args.question.trim()
          ? `\n\n用户特别关注：${args.question.trim()}`
          : '';
        // 主模型本身就是视觉模型：图片作为带明确标签的多模态内容紧跟本轮 tool 结果送达，
        // 不再额外调一次视觉模型做 OCR 转写（省一次往返，画面细节也不丢）。
        if (await modelCanSeeImages(ctx.gateway.model, ctx.gateway)) {
          const baseName = path.basename(abs);
          const label = `read_image: ${baseName}`;
          return {
            tool_call_id: id,
            content: readImageReceipt(baseName, focus, label, meta),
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

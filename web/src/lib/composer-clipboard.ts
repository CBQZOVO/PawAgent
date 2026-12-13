/**
 * 跨会话 / 跨编辑框的剪贴板附件快照缓存：
 * - 复制/剪切含内联附件芯片（图片、HAR、文件、粘贴文本等）的选区时，系统剪贴板只写纯文本
 *   （含 @"文件名" 占位符）和一个轻量 ID（PAW_COMPOSER_CLIPBOARD_MIME），避免把几 MB base64 塞进系统剪贴板；
 * - 完整 Attachment 对象按选区出现顺序暂存在模块级缓存中，切到其他会话或从历史消息编辑框粘贴时，
 *   可无损还原为内联芯片并把附件注册进目标会话，不再退化成纯文本 @"image.png"。
 */
import type { Attachment } from '@paw/shared';
import { attachmentKey } from './attachments.js';

export const PAW_COMPOSER_CLIPBOARD_MIME = 'application/x-paw-composer-draft';

const MAX_SNAPSHOTS = 8;

export interface ComposerClipboardSnapshot {
  id: string;
  text: string;
  attachments: Attachment[];
}

export interface SelectedAttachmentRef {
  name: string;
  size: number;
}

const snapshots: ComposerClipboardSnapshot[] = [];
let seq = 0;

function normalizeNewlines(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

/**
 * 按选区中附件节点的出现顺序，从当前会话的 attachments 里精准取出对应的 Attachment。
 * 同名同大小的多个附件（如连续截图产生的多张 image.png）按出现顺序逐个消费，不串台。
 */
export function collectSelectedAttachments(
  refs: SelectedAttachmentRef[],
  available: Attachment[],
): Attachment[] {
  if (!refs.length || !available.length) return [];
  const buckets = new Map<string, Attachment[]>();
  for (const att of available) {
    const key = attachmentKey(att.name, att.size);
    const list = buckets.get(key) || [];
    list.push(att);
    buckets.set(key, list);
  }
  const out: Attachment[] = [];
  for (const ref of refs) {
    const key = attachmentKey(ref.name, ref.size);
    const list = buckets.get(key);
    if (list && list.length) {
      out.push(list.shift()!);
    } else {
      // 兜底：若 size 有偏差但名称匹配，仍尽量找回同名附件
      const fallback = available.find((a) => a.name === ref.name && !out.includes(a));
      if (fallback) out.push(fallback);
    }
  }
  return out;
}

/** 记录一次从 ComposerEditor 复制/剪切的带附件内容，返回写入自定义 MIME 的短 ID */
export function saveComposerClipboard(text: string, attachments: Attachment[]): string {
  const id = `paw-clip-${Date.now().toString(36)}-${++seq}`;
  snapshots.unshift({
    id,
    text: normalizeNewlines(text),
    attachments: [...attachments],
  });
  if (snapshots.length > MAX_SNAPSHOTS) snapshots.length = MAX_SNAPSHOTS;
  return id;
}

/**
 * 粘贴时还原剪贴板关联的附件：
 * 1. 优先按自定义 MIME ID 精确命中；
 * 2. 若浏览器/桌面环境剥离了自定义 MIME，则要求 text/plain 与最近快照文本完全一致才兜底命中，
 *    避免用户在外部应用复制其他文本时误带入旧附件。
 */
export function resolveComposerClipboard(clipId: string | null | undefined, plainText: string): Attachment[] {
  const id = (clipId ?? '').trim();
  if (id) {
    const hit = snapshots.find((s) => s.id === id);
    if (hit) return [...hit.attachments];
  }
  const norm = normalizeNewlines(plainText);
  if (!norm) return [];
  const byText = snapshots.find((s) => s.text === norm && s.attachments.length > 0);
  return byText ? [...byText.attachments] : [];
}

/**
 * 组装用户消息气泡「复制」的纯文本与对应附件清单：
 * - 正文里已存在的 @"文件名" 占位符按出现次数与 attachments 配对，缺失的（含图片）统一补为 @"文件名"
 *   （不再拼成输入框无法还原芯片的 @image:文件名）；
 * - 返回的 text 写入系统剪贴板、attachments 写入模块级剪贴板快照，粘贴到任意会话输入框均可还原为内联芯片。
 */
export function buildUserMessageCopyPayload(
  baseText: string,
  attachments: Attachment[] = [],
  skillIds: string[] = [],
): { text: string; attachments: Attachment[] } {
  const parts = [baseText];
  if (skillIds.length) parts.push(skillIds.map((id) => `@skill:${id}`).join(' '));
  if (attachments.length) {
    // 按名称统计正文中已有的 @"name" 次数，同名多图（如两张 image.png）只补缺失的占位符
    const existingCounts = new Map<string, number>();
    for (const m of baseText.matchAll(/@"([^"]+)"/g)) {
      existingCounts.set(m[1], (existingCounts.get(m[1]) || 0) + 1);
    }
    const extra: Attachment[] = [];
    for (const a of attachments) {
      const left = existingCounts.get(a.name) || 0;
      if (left > 0) existingCounts.set(a.name, left - 1);
      else extra.push(a);
    }
    if (extra.length) {
      parts.push(extra.map((a) => `@"${a.name}"`).join(' '));
    }
  }
  return {
    text: parts.filter(Boolean).join('\n'),
    attachments: [...attachments],
  };
}

/** 仅用于单测重置缓存 */
export function clearComposerClipboardForTest(): void {
  snapshots.length = 0;
}

import { ClipboardType, Database, Folder, Image, X } from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Schema, type Node } from 'prosemirror-model';
import { splitAttachmentPlaceholders, type Attachment } from '@paw/shared';
import { attachmentKey, chipLabel, DB_CONTEXT_MIME, PASTE_TEXT_MIME } from '../../lib/attachments';
import { extOf, fileBadgeStyle, fileIconSrc } from '../../lib/file-preview';

const icons = {
  folder: renderToStaticMarkup(<Folder size={14} aria-hidden />),
  image: renderToStaticMarkup(<Image size={14} aria-hidden />),
  pasted: renderToStaticMarkup(<ClipboardType size={14} aria-hidden />),
  database: renderToStaticMarkup(<Database size={14} aria-hidden />),
  remove: renderToStaticMarkup(<X size={12} aria-hidden />),
};

export const schema = new Schema({ nodes: {
  doc: { content: 'inline*', whitespace: 'pre' },
  text: { group: 'inline' },
  attachment: {
    group: 'inline', inline: true, atom: true, selectable: true, draggable: true,
    attrs: { name: {}, size: {}, kind: {}, mime: { default: '' } },
    leafText: (node) => `@"${node.attrs.name}"`,
    toDOM(node) {
      const isPasted = node.attrs.mime === PASTE_TEXT_MIME;
      const isDb = node.attrs.mime === DB_CONTEXT_MIME;
      const chip = document.createElement('span');
      chip.className = 'attachment-token' + (isDb ? ' is-db' : isPasted ? ' is-pasted' : '');
      chip.contentEditable = 'false';
      if (node.attrs.kind === 'image') chip.dataset.previewImage = attachmentKey(node.attrs.name, node.attrs.size);
      else chip.title = node.attrs.name;
      chip.innerHTML = node.attrs.kind === 'image' ? icons.image
        : node.attrs.mime === 'inode/directory' ? icons.folder
          : isDb ? icons.database
            : isPasted ? icons.pasted : '';
      if (node.attrs.kind !== 'image' && node.attrs.mime !== 'inode/directory' && !isPasted && !isDb) {
        // 文件：优先用 /icons/file-types/*.png 图标，未命中时回退彩色缩写徽章
        const iconSrc = fileIconSrc(node.attrs.name);
        if (iconSrc) {
          const img = document.createElement('img');
          img.className = 'file-type-icon';
          img.src = iconSrc;
          img.width = 15;
          img.height = 15;
          img.alt = '';
          img.setAttribute('aria-hidden', 'true');
          img.draggable = false;
          chip.append(img);
        } else {
          const b = fileBadgeStyle(extOf(node.attrs.name));
          const badge = document.createElement('span');
          badge.className = 'file-badge';
          badge.style.backgroundColor = b.color;
          badge.style.color = b.fg;
          badge.textContent = b.label;
          chip.append(badge);
        }
      }
      const label = document.createElement('span');
      // 只显示文件名，完整路径留在 title 里（name 仍是身份键，不能改）
      label.textContent = chipLabel(node.attrs.name);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.setAttribute('aria-label', `移除 ${node.attrs.name}`);
      remove.innerHTML = icons.remove;
      chip.append(label, remove);
      return chip;
    },
  },
} });

export function attachmentNode({ name, size, kind, mime }: Attachment) {
  return schema.nodes.attachment.create({ name, size, kind, mime });
}

/** 同名同大小的附件可能有多个，必须按出现次数统计，否则删一个会影响全部 */
export function documentKeys(doc: Node): Map<string, number> {
  const keys = new Map<string, number>();
  doc.forEach((n) => {
    if (n.type !== schema.nodes.attachment) return;
    const k = attachmentKey(n.attrs.name, n.attrs.size);
    keys.set(k, (keys.get(k) || 0) + 1);
  });
  return keys;
}

export function parseDraft(value: string, files: Attachment[]) {
  const segments = splitAttachmentPlaceholders(value, files) ?? (value ? [{ kind: 'text' as const, text: value }] : []);
  return schema.nodes.doc.create(null, segments.map((s) => s.kind === 'text' ? schema.text(s.text) : attachmentNode(s.att)));
}

export function draftText(doc: Node) {
  return doc.textBetween(0, doc.content.size, '');
}

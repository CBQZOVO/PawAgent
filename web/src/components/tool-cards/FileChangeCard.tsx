import { useState } from 'react';
import { ChevronDown, FileDiff } from 'lucide-react';
import { computeLineDiff, computeWriteDiff } from '../../lib/diff';
import type { CardProps, ToolCardMeta } from './types';
import { showDiffLines, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = { name: 'file-change', order: 90, toolNames: ['edit_file', 'multi_edit', 'write_file'] };

/** edit_file / multi_edit / write_file：文件名可点 + 红绿 diff + +N −N；members 为连续改同一文件的合并组 */
export default function FileChangeCard({ tool, members, busy, stopped, onPreviewFile }: CardProps) {
  const [open, setOpen] = useState(false);
  const parts = (members?.length ? members : [tool]).flatMap((t) => {
    if (t.name === 'multi_edit' && Array.isArray(t.args?.edits) && t.args.edits.length > 0) {
      return (t.args.edits as Array<{ old_string?: unknown; new_string?: unknown }>).map((e, i) => ({
        key: `${t.id}-${i}`,
        isEdit: true,
        diff: computeLineDiff(String(e?.old_string ?? ''), String(e?.new_string ?? '')),
      }));
    }
    const isEdit = t.name === 'edit_file' || t.name === 'multi_edit';
    const oldStr = isEdit ? String(t.args?.old_string ?? '') : '';
    const newStr = isEdit ? String(t.args?.new_string ?? '') : String(t.args?.content ?? '');
    return [{ key: t.id, isEdit, diff: isEdit ? computeLineDiff(oldStr, newStr) : computeWriteDiff(newStr) }];
  });
  const isGroup = parts.length > 1;
  const rawPath = String(tool.args?.path ?? '');
  const name = rawPath.split(/[\\/]/).pop() || rawPath || '文件';
  const isEdit = tool.name === 'edit_file' || tool.name === 'multi_edit';
  const added = parts.reduce((n, p) => n + p.diff.added, 0);
  const removed = parts.reduce((n, p) => n + p.diff.removed, 0);
  const hasChange = added > 0 || removed > 0;
  const title = isGroup ? `改动 ${name}` : `${isEdit ? '编辑' : '写入'} ${name}`;
  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  return (
    <div className={'tool-card file-change-card' + (open ? ' open' : '')}>
      <div className="tool-head file-change-head">
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <FileDiff size={13} className="search-globe" />
        {rawPath && onPreviewFile ? (
          <button className="file-change-name" onClick={() => onPreviewFile(rawPath)} title={`打开 ${rawPath}`}>
            {title}
            {isGroup && <span className="fc-count">×{parts.length}</span>}
          </button>
        ) : (
          <span className="tool-title">
            {title}
            {isGroup && <span className="fc-count">×{parts.length}</span>}
          </span>
        )}
        {hasChange && (
          <span className="file-change-stat">
            <span className="fc-add">+{added}</span>
            {removed > 0 && <span className="fc-del">−{removed}</span>}
          </span>
        )}
        <button className="file-change-toggle" onClick={() => setOpen((v) => !v)} title={open ? '收起' : '查看变更'}>
          {open ? '收起' : '查看变更'} <ChevronDown size={12} className={open ? 'rot' : ''} />
        </button>
      </div>
      {open && (
        <div className="file-change-diff">
          {parts.map((p, idx) => (
            <div className="diff-part" key={p.key}>
              {isGroup && (
                <div className="diff-part-head">
                  <span>第 {idx + 1} 次{p.isEdit ? '编辑' : '写入'}</span>
                  <span className="file-change-stat">
                    <span className="fc-add">+{p.diff.added}</span>
                    {p.diff.removed > 0 && <span className="fc-del">−{p.diff.removed}</span>}
                  </span>
                </div>
              )}
              {showDiffLines(p.diff.lines).map((l, i) => (
                <div key={i} className={'diff-line diff-' + l.type}>
                  <span className="diff-mark">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>
                  <span className="diff-text">{l.text || ' '}</span>
                </div>
              ))}
              {p.diff.added === 0 && p.diff.removed === 0 && <div className="diff-empty">（无实际改动）</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

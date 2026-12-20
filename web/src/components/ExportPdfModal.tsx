import { useState } from 'react';
import { FileDown, FolderOutput, Layers, X } from 'lucide-react';
import type { SessionPdfOptions } from '../lib/session-pdf';

export interface ExportPdfRequest {
  sessionIds: string[];
  titles: string[];
}

export interface ExportPdfConfirmOptions extends SessionPdfOptions {
  mode: 'merge' | 'separate';
}

/** 会话导出 PDF 选项弹窗（支持单会话与多会话合并/分别导出） */
export default function ExportPdfModal({
  request,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  request: ExportPdfRequest | null;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: (opts: ExportPdfConfirmOptions) => void;
}) {
  const [mode, setMode] = useState<'merge' | 'separate'>('merge');
  const [includeImages, setIncludeImages] = useState(true);
  const [includeTools, setIncludeTools] = useState(false);
  const [includeThinking, setIncludeThinking] = useState(false);

  if (!request) return null;
  const multi = request.sessionIds.length > 1;

  return (
    <div className="modal-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div className="modal wt-modal pdf-export-modal" onClick={(e) => e.stopPropagation()}>
        <div className="wt-modal-head">
          <span className="wt-modal-title">
            <FileDown size={15} />
            {multi ? `导出 ${request.sessionIds.length} 个会话为 PDF` : '导出会话为 PDF'}
          </span>
          <button type="button" className="row-icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="wt-modal-body">
          <div className="pdf-modal-targets">
            {request.titles.slice(0, 6).map((t, i) => (
              <span key={i} className="pdf-modal-chip" title={t}>{t || '新对话'}</span>
            ))}
            {request.titles.length > 6 && (
              <span className="pdf-modal-chip muted">等共 {request.titles.length} 个会话</span>
            )}
          </div>

          {multi && (
            <div className="wt-section">
              <span className="wt-section-label">导出方式</span>
              <div className="wt-mode-switch">
                <button
                  type="button"
                  className={mode === 'merge' ? 'active' : ''}
                  disabled={busy}
                  onClick={() => setMode('merge')}
                >
                  <Layers size={13} /> 合并为一个 PDF（带目录）
                </button>
                <button
                  type="button"
                  className={mode === 'separate' ? 'active' : ''}
                  disabled={busy}
                  onClick={() => setMode('separate')}
                >
                  <FolderOutput size={13} /> 分别导出到目录
                </button>
              </div>
            </div>
          )}

          <div className="wt-section">
            <span className="wt-section-label">包含内容</span>
            <div className="wt-checks">
              <label className="wt-check">
                <input
                  type="checkbox"
                  checked={includeImages}
                  disabled={busy}
                  onChange={(e) => setIncludeImages(e.target.checked)}
                />
                <span>嵌入图片原图（将用户发送的截图/题目图直接渲染到 PDF 中）</span>
              </label>
              <label className="wt-check">
                <input
                  type="checkbox"
                  checked={includeTools}
                  disabled={busy}
                  onChange={(e) => setIncludeTools(e.target.checked)}
                />
                <span>包含工具调用摘要（仅工具名与状态，不含冗长终端输出）</span>
              </label>
              <label className="wt-check">
                <input
                  type="checkbox"
                  checked={includeThinking}
                  disabled={busy}
                  onChange={(e) => setIncludeThinking(e.target.checked)}
                />
                <span>包含深度思考过程</span>
              </label>
            </div>
          </div>

          {error && <div className="wt-modal-alert error">{error}</div>}
        </div>
        <div className="wt-modal-foot">
          <button type="button" className="wt-btn-ghost" disabled={busy} onClick={onClose}>取消</button>
          <button
            type="button"
            className="wt-btn-primary"
            disabled={busy}
            onClick={() => onConfirm({
              mode: multi ? mode : 'merge',
              includeImages,
              includeTools,
              includeThinking,
            })}
          >
            <FileDown size={13} />
            {busy ? '正在生成 PDF…' : '导出 PDF'}
          </button>
        </div>
      </div>
    </div>
  );
}

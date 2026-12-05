import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, Package } from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import {
  parseJavaDecompileOutput,
  tokenizeJavaLine,
  type BytecodeBlock,
} from '../../lib/java-decompile';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'java-decompile',
  order: 66,
  toolNames: ['java_decompile'],
};

function JavaHighlightedLine({ text }: { text: string }) {
  if (!text) return <>&nbsp;</>;
  const tokens = tokenizeJavaLine(text);
  return (
    <>
      {tokens.map((tok, i) =>
        tok.type === 'plain'
          ? <span key={i}>{tok.text}</span>
          : <span key={i} className={'jtok-' + tok.type}>{tok.text}</span>,
      )}
    </>
  );
}

function BytecodeBlockView({
  block,
  expanded,
  onToggle,
}: {
  block: BytecodeBlock;
  expanded: boolean;
  onToggle: () => void;
}) {
  const count = block.instructions.length || block.rawLines.length;
  const unit = block.label === 'Code' && block.instructions.length > 0 ? '条指令' : '行';
  const title = block.label === 'Code' ? '字节码' : block.label;

  return (
    <div className={'jd-bc-block' + (expanded ? ' is-open' : '')}>
      <button type="button" className="jd-bc-toggle" onClick={onToggle}>
        {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        <span>{title}</span>
        <span className="jd-bc-count">{count} {unit}</span>
      </button>
      {expanded && (
        <div className="jd-bc-body">
          {block.instructions.length > 0 && block.instructions.length === block.rawLines.length ? (
            block.instructions.map((inst, i) => (
              <div className="jd-bc-inst" key={i}>
                <span className="jd-bc-off">{inst.offset}</span>
                <span className="jd-bc-op">{inst.opcode}</span>
                <span className="jd-bc-arg">{inst.operand}</span>
                {inst.comment && <span className="jd-bc-cmt">// {inst.comment}</span>}
              </div>
            ))
          ) : (
            block.rawLines.map((raw, i) => (
              <div className="jd-bc-raw" key={i}>{raw}</div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

/**
 * java_decompile 专用卡片：
 * - 源码模式：顶部元信息栏 + 行号 + 轻量 Java 语法着色 + 横向滚动不断行
 * - 字节码模式：默认只展示清晰的类/方法签名，Code 字节码指令块默认折叠、按需展开且分列对齐
 * - JAR 条目模式：包路径弱化 + 类名加粗
 */
export default function JavaDecompileCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const [showAllBytecode, setShowAllBytecode] = useState(false);
  const [expandedBlocks, setExpandedBlocks] = useState<Record<number, boolean>>({});

  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const parsed = useMemo(
    () => (tool.output ? parseJavaDecompileOutput(tool.output, tool.args) : null),
    [tool.output, tool.args],
  );

  const modeLabel = parsed?.kind === 'source'
    ? 'Java 源码'
    : parsed?.kind === 'bytecode'
      ? '字节码'
      : parsed?.kind === 'jar_list'
        ? 'JAR 条目'
        : null;

  const toggleAllBytecode = () => {
    const next = !showAllBytecode;
    setShowAllBytecode(next);
    setExpandedBlocks({});
  };

  const isBlockExpanded = (idx: number) =>
    expandedBlocks[idx] !== undefined ? expandedBlocks[idx] : showAllBytecode;

  const toggleBlock = (idx: number) => {
    setExpandedBlocks((prev) => ({ ...prev, [idx]: !isBlockExpanded(idx) }));
  };

  return (
    <div className={'tool-card jd-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <FileCode2 size={13} className="search-globe" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {modeLabel && (
          <span className={'jd-mode-pill jd-mode-' + parsed!.kind}>{modeLabel}</span>
        )}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        !parsed ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output java-decompile-output">
            <div className="jd-meta-bar">
              <div className="jd-meta-main" title={parsed.className ? `${parsed.filePath} ! ${parsed.className}` : parsed.filePath}>
                <Package size={12} className="jd-meta-icon" />
                {parsed.simpleName ? (
                  <>
                    <span className="jd-class-name">{parsed.simpleName}</span>
                    {parsed.packageName && <span className="jd-pkg-name">{parsed.packageName}</span>}
                    <span className="jd-jar-chip">{parsed.fileLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="jd-class-name">{parsed.fileLabel}</span>
                    {parsed.jarSummary && <span className="jd-pkg-name">{parsed.jarSummary}</span>}
                  </>
                )}
              </div>

              {parsed.kind === 'bytecode' && (parsed.bytecodeBlockCount ?? 0) > 0 && (
                <button
                  type="button"
                  className="jd-toggle-all"
                  onClick={toggleAllBytecode}
                >
                  {showAllBytecode ? '隐藏字节码' : `展开字节码 (${parsed.bytecodeBlockCount})`}
                </button>
              )}
              {parsed.kind === 'source' && parsed.cfrBanner && (
                <span className="jd-cfr-tag" title={parsed.cfrBanner}>CFR</span>
              )}
            </div>

            {parsed.kind === 'source' && parsed.sourceLines && (
              <div className="jd-code-scroll">
                <div className="jd-code-table">
                  {parsed.sourceLines.map((line, i) => (
                    <div className="jd-code-line" key={i}>
                      <span className="jd-ln">{parsed.startLine + i}</span>
                      <span className="jd-code-text"><JavaHighlightedLine text={line} /></span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {parsed.kind === 'bytecode' && parsed.bytecodeItems && (
              <div className="jd-code-scroll">
                <div className="jd-bc-view">
                  {parsed.bytecodeItems.map((item, i) =>
                    item.kind === 'sig_line' ? (
                      <div className={'jd-sig-line' + (item.muted ? ' is-muted' : '')} key={i}>
                        {item.muted ? item.text : <JavaHighlightedLine text={item.text} />}
                      </div>
                    ) : (
                      <BytecodeBlockView
                        key={i}
                        block={item}
                        expanded={isBlockExpanded(i)}
                        onToggle={() => toggleBlock(i)}
                      />
                    ),
                  )}
                </div>
              </div>
            )}

            {parsed.kind === 'jar_list' && parsed.jarEntries && (
              <div className="jd-jar-list">
                {parsed.jarEntries.map((entry, i) => (
                  <div className="jd-jar-row" key={i} title={entry.raw}>
                    {entry.pkg && <span className="jd-jar-pkg">{entry.pkg}.</span>}
                    <span className={'jd-jar-name' + (entry.isClass ? ' is-class' : '')}>{entry.name}</span>
                  </div>
                ))}
              </div>
            )}

            {parsed.notes.length > 0 && (
              <div className="jd-footer-notes">
                {parsed.notes.map((n, i) => <div key={i}>{n}</div>)}
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

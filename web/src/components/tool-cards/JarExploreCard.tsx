import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Boxes,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  FolderCode,
  GitFork,
  Quote,
  Search,
} from 'lucide-react';
import { toolStepSummary } from '@paw/shared';
import { tokenizeJavaLine } from '../../lib/java-decompile';
import { parseJarExploreOutput } from '../../lib/jar-explore';
import type { CardProps, ToolCardMeta } from './types';
import { ToolOutputText, ToolStatusDot } from './shared';

export const cardMeta: ToolCardMeta = {
  name: 'jar-explore',
  order: 65,
  toolNames: ['jar_explore'],
};

function JavaInlineCode({ text }: { text: string }) {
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

/**
 * jar_explore 专用卡片：
 * - 头部展示彩色动作徽章（包结构 / 符号搜索 / 类签名 / 方法源码 / 字节码 / 字面量 / 引用关系 / 继承树 / 资源）与命中计数
 * - 顶部元信息栏把冗长的首行指标拆成清爽的胶囊
 * - 正文按 action 结构化排版（包占比进度条、去掉重复 jar:// 前缀的类名高亮、Java 语法着色等）
 * - 底部「证据 JSON」默认折叠收起，需要核对元数据再展开
 */
export default function JarExploreCard({ tool, busy, stopped }: CardProps) {
  const [open, setOpen] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  const [showWarnings, setShowWarnings] = useState(false);
  const [methodOpenMap, setMethodOpenMap] = useState<Record<number, boolean>>({});
  const [allMethodsExpanded, setAllMethodsExpanded] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);

  const done = tool.ok !== undefined;
  const running = !done && !stopped && busy !== false;
  const interrupted = !done && !running;

  const parsed = useMemo(
    () => (tool.output ? parseJarExploreOutput(tool.output, tool.args) : null),
    [tool.output, tool.args],
  );

  const methodCount = parsed?.methodBlocks?.length ?? 0;
  const isMethodOpen = (idx: number) => {
    if (methodOpenMap[idx] !== undefined) return methodOpenMap[idx];
    if (allMethodsExpanded !== null) return allMethodsExpanded;
    // 方法不多时全展开；方法很多（如 28 个）时默认展开前 2 个，避免一屏炸出 600 行
    return methodCount <= 4 || idx < 2;
  };
  const toggleMethod = (idx: number) => {
    setMethodOpenMap((prev) => ({ ...prev, [idx]: !isMethodOpen(idx) }));
  };
  const toggleAllMethods = () => {
    const anyCollapsed = Array.from({ length: methodCount }, (_, i) => isMethodOpen(i)).some((v) => !v);
    setAllMethodsExpanded(anyCollapsed);
    setMethodOpenMap({});
  };

  const maxPkgClasses = useMemo(() => {
    if (!parsed?.outlinePackages?.length) return 1;
    return Math.max(1, ...parsed.outlinePackages.map((p) => p.classCount));
  }, [parsed?.outlinePackages]);

  const copyAll = () => {
    if (!tool.output) return;
    void navigator.clipboard.writeText(tool.output)
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); })
      .catch(() => {});
  };

  return (
    <div className={'tool-card je-card' + (open ? ' open' : '')}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <ToolStatusDot ok={tool.ok} done={done} running={running} interrupted={interrupted} />
        <Boxes size={13} className="je-head-icon" />
        <span className="tool-title">{toolStepSummary(tool.name, tool.args, tool.summary)}</span>
        {parsed && (
          <span className={'je-action-pill je-act-' + parsed.action}>{parsed.actionLabel}</span>
        )}
        {parsed?.countBadge && (
          <span className="tc-stat-pill">{parsed.countBadge}</span>
        )}
        <span className="tool-name">{tool.name}</span>
        <ChevronDown size={12} className={open ? 'rot' : ''} />
      </button>

      {open && tool.output && (
        !parsed ? (
          <ToolOutputText text={tool.output} className="tool-output" />
        ) : (
          <div className="tool-output je-output">
            <div className="je-meta-bar">
              <div className="je-chips">
                {parsed.chips.length > 0 ? (
                  parsed.chips.map((c, i) => (
                    <span key={i} className={'je-chip' + (c.tone ? ' is-' + c.tone : '')}>
                      <span className="je-chip-k">{c.label}</span>
                      <span className="je-chip-v">{c.value}</span>
                    </span>
                  ))
                ) : (
                  <span className="je-headline-fallback" title={parsed.headline}>{parsed.headline}</span>
                )}
              </div>
              <div className="je-meta-actions">
                {methodCount > 1 && (
                  <button type="button" className="tc-mini-btn" onClick={toggleAllMethods}>
                    {Array.from({ length: methodCount }, (_, i) => isMethodOpen(i)).every(Boolean) ? '收起全部' : '展开全部'}
                  </button>
                )}
                <button type="button" className="tc-mini-btn" onClick={copyAll}>
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
            </div>

            {/* 1. outline：包结构 + 类数占比条 */}
            {parsed.outlinePackages && (
              <div className="je-list">
                {parsed.outlinePackages.map((pkg, i) => {
                  const pct = Math.max(4, Math.round((pkg.classCount / maxPkgClasses) * 100));
                  return (
                    <div className="je-pkg-row" key={i} title={pkg.fullName}>
                      <FolderCode size={13} className="je-row-icon is-pkg" />
                      <div className="je-pkg-path">
                        {pkg.prefix && <span className="je-muted">{pkg.prefix}</span>}
                        <span className="je-pkg-leaf">{pkg.leaf}</span>
                      </div>
                      <div className="je-pkg-meter" aria-hidden="true">
                        <span className="je-pkg-bar" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="je-pkg-count">{pkg.classCount} <small>classes</small></span>
                    </div>
                  );
                })}
              </div>
            )}

            {/* 2. find：符号搜索命中（类名高亮 + 弱化包路径 + 右侧 jar 胶囊） */}
            {parsed.findHits && (
              <div className="je-list">
                {parsed.findHits.length === 0 ? (
                  <div className="je-empty">未命中匹配符号</div>
                ) : (
                  parsed.findHits.map((hit, i) => (
                    <div className="je-find-row" key={i} title={hit.raw}>
                      <Search size={12} className="je-row-icon is-find" />
                      <div className="je-find-main">
                        <div className="je-find-sym">
                          <span className="je-sym-cls">{hit.className}</span>
                          {hit.innerClass && <span className="je-sym-inner">${hit.innerClass}</span>}
                          {hit.member && <span className="je-sym-member">#{hit.member}</span>}
                        </div>
                        {hit.pkg && <span className="je-find-pkg">{hit.pkg}</span>}
                      </div>
                      {hit.jar && <span className="jd-jar-chip">{hit.jar}</span>}
                    </div>
                  ))
                )}
              </div>
            )}

            {/* 3. class：类声明 + 成员签名 */}
            {parsed.classHeader && (
              <div className="je-class-wrap">
                {parsed.classHeader.declaration && (
                  <div className="je-class-decl">
                    <FileCode2 size={13} className="je-row-icon is-cls" />
                    <code className="je-code-inline"><JavaInlineCode text={parsed.classHeader.declaration} /></code>
                  </div>
                )}
                {parsed.classMembers && parsed.classMembers.length > 0 && (
                  <div className="je-list">
                    {parsed.classMembers.map((m, i) => (
                      <div className="je-member-row" key={i} title={m.canonicalId || m.signature}>
                        <code className="je-member-sig"><JavaInlineCode text={m.signature} /></code>
                        {m.note && <span className="je-member-note">{m.note}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 4a. method：按方法分段卡片（人类可读签名 + 还原度徽章 + 独立折叠与行号） */}
            {parsed.methodBlocks && (
              <div className="je-method-list">
                {parsed.methodBlocks.map((mb, idx) => {
                  const expanded = isMethodOpen(idx);
                  return (
                    <div className={'je-method-block' + (expanded ? ' is-open' : '')} key={idx}>
                      <button
                        type="button"
                        className="je-method-head"
                        title={mb.rawHeader}
                        onClick={() => toggleMethod(idx)}
                      >
                        {expanded ? <ChevronDown size={12} className="je-method-chev" /> : <ChevronRight size={12} className="je-method-chev" />}
                        <code className="je-method-sig"><JavaInlineCode text={mb.displaySig} /></code>
                        <div className="je-method-tags">
                          {mb.fidelityLabel && (
                            <span className={'je-fid-pill' + (mb.fidelity === 'goto-fallback' ? ' is-warn' : ' is-ok')}>
                              {mb.fidelityLabel}
                            </span>
                          )}
                          <span className="je-method-lines">{mb.lines.length} 行</span>
                        </div>
                      </button>
                      {expanded && (
                        <div className="je-method-code">
                          <div className="jd-code-table">
                            {mb.lines.map((line, i) => (
                              <div className="jd-code-line" key={i}>
                                <span className="jd-ln">{i + 1}</span>
                                <span className="jd-code-text"><JavaInlineCode text={line} /></span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* 4b. bytecode 或兜底代码：带行号的横向滚动代码区 */}
            {parsed.codeLines && (
              <div className="jd-code-scroll">
                <div className="jd-code-table">
                  {parsed.codeLines.map((line, i) => (
                    <div className="jd-code-line" key={i}>
                      <span className="jd-ln">{i + 1}</span>
                      <span className="jd-code-text"><JavaInlineCode text={line} /></span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 5. strings：字面量检索 */}
            {parsed.stringHits && (
              <div className="je-list">
                {parsed.stringHits.map((s, i) => (
                  <div className="je-str-row" key={i} title={s.raw}>
                    <Quote size={12} className="je-row-icon is-str" />
                    <div className="je-str-body">
                      {s.className && (
                        <div className="je-str-loc">
                          <span className="je-sym-cls">{s.className}</span>
                          {s.pkg && <span className="je-muted">{s.pkg}</span>}
                        </div>
                      )}
                      <div className="je-str-lit">{s.literal}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* 6. refs：引用关系 */}
            {parsed.refEdges && (
              <div className="je-list">
                {parsed.refEdges.map((edge, i) => (
                  <div className="je-ref-row" key={i} title={edge.raw}>
                    <span className="je-ref-node">{edge.source}</span>
                    <span className="je-rel-pill">
                      {edge.relation}
                      <ArrowRight size={10} />
                    </span>
                    {edge.target && <span className="je-ref-node is-target">{edge.target}</span>}
                  </div>
                ))}
              </div>
            )}

            {/* 7. hierarchy：继承树 */}
            {parsed.hierarchyItems && (
              <div className="je-list">
                {parsed.hierarchyItems.map((h, i) => (
                  <div className="je-hier-row" key={i} title={h.raw}>
                    <GitFork size={12} className="je-row-icon is-hier" />
                    <span className={'je-hier-role is-' + h.role}>{h.role}</span>
                    <span className="je-hier-name">{h.name}</span>
                    {h.source && <span className="jd-jar-chip">{h.source}</span>}
                  </div>
                ))}
              </div>
            )}

            {/* 8. resource：非 class 资源 */}
            {parsed.resources && (
              <div className="je-list">
                {parsed.resources.map((res, i) => (
                  <div className="je-res-row" key={i} title={res.raw}>
                    <FileText size={12} className="je-row-icon is-res" />
                    <div className="je-pkg-path">
                      {res.dir && <span className="je-muted">{res.dir}</span>}
                      <span className="je-pkg-leaf">{res.name}</span>
                    </div>
                    {res.size && <span className="je-res-size">{res.size}</span>}
                    {res.jar && <span className="jd-jar-chip">{res.jar}</span>}
                  </div>
                ))}
              </div>
            )}

            {/* 9. annotations 等兜底行 */}
            {parsed.plainLines && (
              <div className="je-list">
                {parsed.plainLines.map((line, i) => (
                  <div className="je-plain-row" key={i}>{line}</div>
                ))}
              </div>
            )}

            {/* 页脚：分页提示 + 默认折叠的还原提示与证据 JSON */}
            {(parsed.pagination || parsed.evidencePretty || (parsed.warnings && parsed.warnings.length > 0)) && (
              <div className="je-footer">
                <div className="je-footer-bar">
                  {parsed.pagination ? <span className="je-page-info">{parsed.pagination}</span> : <span />}
                  <div className="je-footer-actions">
                    {parsed.warnings && parsed.warnings.length > 0 && (
                      <button
                        type="button"
                        className={'je-warn-toggle' + (showWarnings ? ' is-open' : '')}
                        onClick={() => setShowWarnings((v) => !v)}
                      >
                        <AlertTriangle size={11} />
                        <span>{parsed.warnings.length} 条还原提示</span>
                        {showWarnings ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      </button>
                    )}
                    {parsed.evidencePretty && (
                      <button
                        type="button"
                        className="je-evidence-toggle"
                        onClick={() => setShowEvidence((v) => !v)}
                      >
                        {showEvidence ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        <span>{showEvidence ? '收起元信息' : '查看元信息'}</span>
                      </button>
                    )}
                  </div>
                </div>
                {showWarnings && parsed.warnings && parsed.warnings.length > 0 && (
                  <div className="je-warn-list">
                    {parsed.warnings.map((w, i) => (
                      <div className="je-warn-item" key={i}>{w}</div>
                    ))}
                  </div>
                )}
                {showEvidence && parsed.evidencePretty && (
                  <pre className="je-evidence-json">{parsed.evidencePretty}</pre>
                )}
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

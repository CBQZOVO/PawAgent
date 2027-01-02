import { memo } from 'react';
import { ShieldAlert } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import { mdSchema, mdUrlTransform } from '../lib/markdown-schema';
import { normalizeLatexDelimiters, remarkMathGuard } from '../lib/markdown-math';
import { splitSystemNotices } from '../lib/markdown-notices';
import { MarkdownWorkspaceContext, mermaidComponents } from './MermaidBlock';
import 'katex/dist/katex.min.css';

const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkMathGuard];
// 顺序要紧：先 raw 解析 <details>/<summary>/<br> 等常见安全 HTML，再按 GitHub 白名单 sanitize 防 XSS，
// 最后由 KaTeX 渲染经白名单放行的 math-inline / math-display 节点（strict: false 允许公式内含中文）。
const REHYPE_PLUGINS: any[] = [rehypeRaw, [rehypeSanitize, mdSchema], [rehypeKatex, { strict: false }]];

/**
 * 聊天消息的 Markdown 渲染（GFM 表格/任务列表 + LaTeX 公式 + Mermaid 图）。
 *
 * 公式语法：行内 `$...$` / `\(...\)`，独立块 `$$...$$` / `\[...\]`。
 * 由 normalizeLatexDelimiters 归一化后交给 remark-math + rehype-katex 渲染。
 * remarkMathGuard 夹在中间：金额、shell 变量这类普通文本里的 $ 不当公式渲染（见 lib/markdown-math）。
 * KaTeX 的样式和字体随 katex.min.css 一起打包（Vite 自动处理字体文件）。
 * 三处消息渲染（正文 / 历史回放 / 交接摘要）共用这一份配置，别再各自写一遍。
 */
const Markdown = memo(function Markdown({ children, workspace }: { children: string; workspace?: string | null }) {
  const segments = splitSystemNotices(children);
  const content = segments.length === 1 && segments[0].kind === 'markdown' ? (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} urlTransform={mdUrlTransform} components={mermaidComponents}>
      {normalizeLatexDelimiters(children)}
    </ReactMarkdown>
  ) : (
    <>
      {segments.map((seg, i) => (
        seg.kind === 'system-correction' ? (
          <div className="sys-correction-notice" role="status" key={`sys-corr-${i}`}>
            <ShieldAlert size={15} className="sys-correction-icon" aria-hidden="true" />
            <div className="sys-correction-body">
              <span className="sys-correction-badge">{seg.title}</span>
              <span className="sys-correction-text">{seg.text}</span>
            </div>
          </div>
        ) : (
          <ReactMarkdown
            key={`md-${i}`}
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={REHYPE_PLUGINS}
            urlTransform={mdUrlTransform}
            components={mermaidComponents}
          >
            {normalizeLatexDelimiters(seg.text)}
          </ReactMarkdown>
        )
      ))}
    </>
  );
  if (workspace) {
    return <MarkdownWorkspaceContext.Provider value={workspace}>{content}</MarkdownWorkspaceContext.Provider>;
  }
  return content;
});

export default Markdown;

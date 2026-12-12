import { useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { MessageSquare } from 'lucide-react';
import type { Attachment, SessionRef } from '@paw/shared';
import { dropCursor } from 'prosemirror-dropcursor';
import { closeHistory, history, redo, undo } from 'prosemirror-history';
import { EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import 'prosemirror-view/style/prosemirror.css';
import { extractSkillRefs } from '../../lib/skill-refs';
import { CMD_PINYIN, fuzzyHas } from '../../lib/slash-search';
import {
  filterSessionCandidates,
  findAtSessionTrigger,
  formatSessionRelativeTime,
  fuzzyMatchIndices,
  workspaceBasename,
  type SessionOption,
} from '../../lib/session-mention';

function highlight(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const hits = fuzzyMatchIndices(text, q);
  if (!hits || !hits.length) return text;
  const hitSet = new Set(hits);
  const parts: ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    const matched = hitSet.has(i);
    let j = i + 1;
    while (j < text.length && hitSet.has(j) === matched) j++;
    const seg = text.slice(i, j);
    parts.push(matched ? <mark className="slash-hit" key={i}>{seg}</mark> : seg);
    i = j;
  }
  return <>{parts}</>;
}
import { attachmentKey, createPastedTextAttachment, shouldCollapsePastedText } from '../../lib/attachments';
import {
  collectSelectedAttachments,
  PAW_COMPOSER_CLIPBOARD_MIME,
  resolveComposerClipboard,
  saveComposerClipboard,
} from '../../lib/composer-clipboard';
import { filesFromDataTransfer, hasDroppedFiles } from '../../lib/dnd-files';
import AttachmentHoverArea from '../AttachmentHoverArea';
import { attachmentNode, documentKeys, draftText, parseDraft, schema } from './attachmentDocument';

export interface ComposerFocus { focus: () => void }

export interface SkillOption {
  id: string;
  name: string;
  description: string;
  source?: 'user' | 'workspace';
}

export interface ComposerEditorProps {
  value: string;
  attachments: Attachment[];
  onChange: (text: string) => void;
  onSend: (text: string) => void;
  onRemoveAttachment: (index: number) => void;
  onSkillPaste?: (ids: string[]) => void;
  onDropFiles: (files: File[]) => void;
  onRestoreAttachment: (att: Attachment) => void;
  submitWithModifier?: boolean;
  compactCompletion?: boolean;
  skills?: SkillOption[];
  onSelectSkill?: (id: string) => void;
  sessions?: SessionOption[];
  currentSessionId?: string;
  onSelectSession?: (ref: SessionRef) => void;
  placeholder: string;
  disabled: boolean;
  focusRef?: RefObject<ComposerFocus | null> | null;
}

function initialState(props: ComposerEditorProps) {
  const doc = parseDraft(props.value, props.attachments);
  return EditorState.create({
    doc,
    selection: TextSelection.create(doc, doc.content.size),
    plugins: [history(), dropCursor({ color: 'var(--brand)', width: 2 })],
  });
}

const SLASH_COMMANDS = [
  { cmd: '/compact', insert: '/compact', desc: '压缩当前会话上下文' },
  { cmd: '/handoff', insert: '/handoff ', desc: '提炼交接单并开启新会话（可附下一步目标）' },
  { cmd: '/btw', insert: '/btw ', desc: '只读旁路提问（不调工具、不入主会话）' },
  { cmd: '/plan', insert: '/plan ', desc: '只读计划模式：本次发送只出方案不执行，发送后可批准执行' },
] as const;


type SlashCandidate =
  | { kind: 'cmd'; key: string; cmd: string; insert: string; desc: string }
  | { kind: 'skill'; key: string; cmd: string; skillId: string; desc: string; source?: 'user' | 'workspace' }
  | {
      kind: 'session';
      key: string;
      sessionId: string;
      title: string;
      workspace?: string;
      updatedAt: number;
      archived?: boolean;
      atOffset: number;
      query: string;
    };

export default function ComposerEditor(props: ComposerEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const [candidates, setCandidates] = useState<SlashCandidate[]>([]);
  const [menuQuery, setMenuQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const activeIdxRef = useRef(0);
  activeIdxRef.current = activeIdx;
  const dismissed = useRef(false);
  const matchingCommands = (v: EditorView): { list: SlashCandidate[]; query: string } => {
    const { doc, selection } = v.state;
    if (!v.editable || v.composing || !v.hasFocus() || !selection.empty) return { list: [], query: '' };

    // 1. `@会话` 提及补全：光标在任意位置键入 `@`（避开邮箱与附件占位符）即可检索并引用其他会话
    if (latest.current.onSelectSession && latest.current.sessions?.length) {
      const beforeCursor = doc.textBetween(0, selection.from, undefined, '\0');
      const trigger = findAtSessionTrigger(beforeCursor);
      if (trigger) {
        const matchedSessions = filterSessionCandidates(
          latest.current.sessions,
          trigger.query,
          latest.current.currentSessionId,
        );
        return {
          query: trigger.query,
          list: matchedSessions.map((s) => ({
            kind: 'session',
            key: `session:${s.id}`,
            sessionId: s.id,
            title: s.title || '新对话',
            workspace: s.workspace,
            updatedAt: s.updatedAt,
            archived: s.archived,
            atOffset: trigger.atOffset,
            query: trigger.query,
          })),
        };
      }
    }

    // 2. `/` 快捷命令与技能补全（仅整段纯文本以 `/` 开头时触发）
    const text = doc.textContent;
    if (doc.childCount !== 1 || !doc.firstChild?.isText || selection.to !== doc.content.size
      || !text.startsWith('/') || text.includes(' ')) return { list: [], query: '' };
    const out: SlashCandidate[] = [];
    // 若用户已完整输入内置斜杠命令（如 /compact），除非存在同前缀技能 ID，否则直接放行回车执行内置命令
    const exactBuiltin = latest.current.compactCompletion && SLASH_COMMANDS.some((c) => c.cmd === text);
    if (latest.current.compactCompletion && !exactBuiltin) {
      const q = text.slice(1);
      for (const c of SLASH_COMMANDS) {
        const pin = CMD_PINYIN[c.cmd];
        const haystack = [c.cmd, c.desc, pin?.py || '', pin?.initials || ''].join(' ');
        // 中文描述、命令名、拼音和首字母都能命中；完全匹配优先排在前面
        if (fuzzyHas(haystack, q)) {
          out.push({ kind: 'cmd', key: `cmd:${c.cmd}`, cmd: c.cmd, insert: c.insert, desc: c.desc });
        }
      }
    }
    const skills = latest.current.skills;
    if (latest.current.onSelectSkill && skills?.length) {
      const q = text.slice(1).toLowerCase();
      const matched = skills
        .filter((s) => exactBuiltin
          ? s.id.toLowerCase().startsWith(q)
          : (!q || s.id.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)))
        .sort((a, b) => Number(b.source === 'workspace') - Number(a.source === 'workspace'));
      for (const s of matched) {
        out.push({
          kind: 'skill',
          key: `skill:${s.id}`,
          cmd: `/${s.id}`,
          skillId: s.id,
          desc: s.description || s.name,
          source: s.source,
        });
      }
    }
    return { list: out, query: text.slice(1) };
  };
  const syncCandidates = (v: EditorView) => {
    const res = dismissed.current ? { list: [], query: '' } : matchingCommands(v);
    setCandidates(res.list);
    setMenuQuery(res.query);
    setActiveIdx((prev) => (res.list.length ? Math.min(prev, res.list.length - 1) : 0));
  };
  const complete = (v: EditorView, pick?: SlashCandidate) => {
    const { list } = matchingCommands(v);
    const chosen = pick ?? list[activeIdxRef.current] ?? list[0];
    if (!chosen) return;
    if (chosen.kind === 'session') {
      const to = v.state.selection.from;
      const inserted = `@「${chosen.title}」 `;
      v.dispatch(closeHistory(v.state.tr).insertText(inserted, chosen.atOffset, to));
      latest.current.onSelectSession?.({ sessionId: chosen.sessionId, title: chosen.title });
      setCandidates([]);
      v.focus();
      return;
    }
    if (chosen.kind === 'skill') {
      v.dispatch(closeHistory(v.state.tr).insertText('', 0, v.state.doc.content.size));
      latest.current.onSelectSkill?.(chosen.skillId);
      setCandidates([]);
      v.focus();
      return;
    }
    v.dispatch(closeHistory(v.state.tr).insertText(chosen.insert, 0, v.state.doc.content.size));
    setCandidates([]);
  };
  const emitted = useRef(props.value);
  const prevSessionId = useRef(props.currentSessionId);
  const removed = useRef(new Map<string, Attachment[]>());
  useImperativeHandle(props.focusRef, () => ({ focus: () => editor.current?.focus() }), []);

  useLayoutEffect(() => {
    const view = new EditorView(host.current, {
      state: initialState(latest.current),
      editable: () => !latest.current.disabled,
      attributes: (state) => ({
        class: 'composer-input', role: 'textbox', 'aria-multiline': 'true',
        'aria-label': latest.current.submitWithModifier ? '编辑消息' : '消息输入',
        'aria-disabled': String(latest.current.disabled),
        'data-placeholder': state.doc.content.size ? '' : latest.current.placeholder,
      }),
      dispatchTransaction(tr) {
        const prev = view.state.doc;
        if (tr.getMeta('uiEvent') === 'drop') closeHistory(tr);
        view.updateState(view.state.apply(tr));
        if (tr.docChanged) dismissed.current = false;
        syncCandidates(view);
        if (!tr.docChanged) return;
        const p = latest.current;
        const before = documentKeys(prev);
        const after = documentKeys(view.state.doc);
        // 同名同大小的附件按出现次数处理，删一个只移除一个，不能连带删掉另一个。
        // 按倒序删除，多个附件被同一次选区删除时下标仍然有效。
        const live = new Map(before);
        for (let i = p.attachments.length - 1; i >= 0; i--) {
          const file = p.attachments[i];
          const key = attachmentKey(file.name, file.size);
          const liveCount = live.get(key) || 0;
          if (liveCount > (after.get(key) || 0)) {
            live.set(key, liveCount - 1);
            const bucket = removed.current.get(key) || [];
            bucket.push(file);
            removed.current.set(key, bucket);
            p.onRemoveAttachment(i);
          }
        }
        // 撤销删除时按 key 补回缺失的个数
        for (const [key, bucket] of removed.current) {
          const missing = (after.get(key) || 0) - (live.get(key) || 0);
          for (let i = 0; i < missing && bucket.length; i++) {
            p.onRestoreAttachment(bucket.shift()!);
            live.set(key, (live.get(key) || 0) + 1);
          }
          if (!bucket.length) removed.current.delete(key);
        }
        emitted.current = draftText(view.state.doc);
        p.onChange(emitted.current);
      },
      handleClickOn(v, _pos, node, nodePos) {
        if (!v.editable || node.type !== schema.nodes.attachment) return false;
        v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, nodePos)));
        v.focus();
        return true;
      },
      handleDOMEvents: {
        focus(v) { syncCandidates(v); return false; },
        blur() { setCandidates([]); return false; },
        compositionstart() { setCandidates([]); return false; },
        compositionend(v) {
          // 中文输入法上屏时 ProseMirror 的 composing 标记会在微任务/下一帧才复位，延后一步重算候选列表
          dismissed.current = false;
          setTimeout(() => { if (editor.current === v) syncCandidates(v); }, 0);
          return false;
        },
        mousedown(_v, e) {
          if (!(e.target instanceof Element) || !e.target.closest('.attachment-token button')) return false;
          e.preventDefault();
          return true;
        },
        click(v, e) {
          const chip = e.target instanceof Element && e.target.closest('.attachment-token button')?.parentElement;
          if (!chip || !v.editable) return false;
          const pos = v.posAtDOM(chip, 0);
          v.dispatch(closeHistory(v.state.tr).delete(pos, pos + 1));
          v.focus();
          return true;
        },
        drop(v, e) {
          if (!hasDroppedFiles(e.dataTransfer)) return false;
          const dt = e.dataTransfer!;
          e.preventDefault();
          e.stopPropagation();
          if (v.editable) {
            const at = v.posAtCoords({ left: e.clientX, top: e.clientY });
            if (at) v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, at.pos)));
            // webkitGetAsEntry 必须同步调用，filesFromDataTransfer 内部已保证；空结果也要回调以复位拖拽高亮态
            void filesFromDataTransfer(dt).then((files) => latest.current.onDropFiles(files));
          } else {
            latest.current.onDropFiles([]);
          }
          return true;
        },
        copy(v, e) {
          if (!e.clipboardData || v.state.selection.empty) return false;
          const { from, to } = v.state.selection;
          const refs: { name: string; size: number }[] = [];
          v.state.doc.nodesBetween(from, to, (node) => {
            if (node.type === schema.nodes.attachment) {
              refs.push({ name: String(node.attrs.name || ''), size: Number(node.attrs.size || 0) });
            }
          });
          if (!refs.length) return false;
          const selectedText = v.state.doc.textBetween(from, to, '');
          const selectedAtts = collectSelectedAttachments(refs, latest.current.attachments);
          e.clipboardData.setData('text/plain', selectedText);
          if (selectedAtts.length) {
            e.clipboardData.setData(PAW_COMPOSER_CLIPBOARD_MIME, saveComposerClipboard(selectedText, selectedAtts));
          }
          e.preventDefault();
          e.stopPropagation();
          return true;
        },
        cut(v, e) {
          if (!e.clipboardData || v.state.selection.empty) return false;
          const { from, to } = v.state.selection;
          const refs: { name: string; size: number }[] = [];
          v.state.doc.nodesBetween(from, to, (node) => {
            if (node.type === schema.nodes.attachment) {
              refs.push({ name: String(node.attrs.name || ''), size: Number(node.attrs.size || 0) });
            }
          });
          if (!refs.length) return false;
          const selectedText = v.state.doc.textBetween(from, to, '');
          const selectedAtts = collectSelectedAttachments(refs, latest.current.attachments);
          e.clipboardData.setData('text/plain', selectedText);
          if (selectedAtts.length) {
            e.clipboardData.setData(PAW_COMPOSER_CLIPBOARD_MIME, saveComposerClipboard(selectedText, selectedAtts));
          }
          e.preventDefault();
          e.stopPropagation();
          if (v.editable) v.dispatch(closeHistory(v.state.tr).deleteSelection().scrollIntoView());
          return true;
        },
        paste(v, e) {
          if (!e.clipboardData || !v.editable) return false;
          e.preventDefault();
          e.stopPropagation();
          if (e.clipboardData.files.length) latest.current.onDropFiles(Array.from(e.clipboardData.files));
          else {
            const rawText = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
            const clipId = e.clipboardData.getData(PAW_COMPOSER_CLIPBOARD_MIME);
            const clipAtts = resolveComposerClipboard(clipId, rawText);
            let text = rawText;
            if (latest.current.onSkillPaste) {
              const parsed = extractSkillRefs(text);
              if (parsed.skillIds.length) latest.current.onSkillPaste(parsed.skillIds);
              text = parsed.text;
            }
            if (text) {
              const { from, to } = v.state.selection;
              if (shouldCollapsePastedText(text, latest.current.attachments.length)) {
                const pasted = createPastedTextAttachment(text, latest.current.attachments);
                latest.current.onRestoreAttachment(pasted);
                v.dispatch(closeHistory(v.state.tr).replaceWith(from, to, attachmentNode(pasted)).scrollIntoView());
              } else {
                const pool = [...clipAtts, ...latest.current.attachments, ...[...removed.current.values()].flat()];
                const parsedDoc = parseDraft(text, pool);
                if (clipAtts.length) {
                  // 跨会话粘贴或复制后再粘贴时，目标会话的 removed.current 里没有来源附件；
                  // 预先按 key 补足到 removed.current，让随后的 dispatchTransaction 统一调用 onRestoreAttachment。
                  const needed = documentKeys(parsedDoc);
                  const clipBuckets = new Map<string, Attachment[]>();
                  for (const att of clipAtts) {
                    const key = attachmentKey(att.name, att.size);
                    const list = clipBuckets.get(key) || [];
                    list.push(att);
                    clipBuckets.set(key, list);
                  }
                  for (const [key, count] of needed) {
                    const source = clipBuckets.get(key);
                    if (!source?.length) continue;
                    const existingBucket = removed.current.get(key) || [];
                    while (existingBucket.length < count && source.length) {
                      existingBucket.push(source.shift()!);
                    }
                    if (existingBucket.length) removed.current.set(key, existingBucket);
                  }
                }
                v.dispatch(closeHistory(v.state.tr).replaceWith(from, to, parsedDoc.content).scrollIntoView());
              }
            }
          }
          return true;
        },
        beforeinput(v, e) {
          if (e.inputType !== 'insertParagraph' && e.inputType !== 'insertLineBreak') return false;
          e.preventDefault();
          if (v.editable) v.dispatch(v.state.tr.insertText('\n').scrollIntoView());
          return true;
        },
      },
      handleKeyDown(v, e) {
        if (!v.editable || v.composing || e.isComposing || e.keyCode === 229 || (e.target as Element).closest('button')) return false;
        const mod = e.metaKey || e.ctrlKey;
        const list = !mod && !e.shiftKey && !e.altKey && !dismissed.current ? matchingCommands(v).list : [];
        if (list.length) {
          if (e.key === 'Escape') {
            dismissed.current = true;
            setCandidates([]);
            return true;
          }
          if (e.key === 'ArrowDown') {
            setActiveIdx((i) => (i + 1) % list.length);
            return true;
          }
          if (e.key === 'ArrowUp') {
            setActiveIdx((i) => (i - 1 + list.length) % list.length);
            return true;
          }
          if (e.key === 'Tab' || e.key === 'Enter') {
            if (!e.repeat) complete(v);
            return true;
          }
        }
        if (mod && e.key.toLowerCase() === 'z') return (e.shiftKey ? redo : undo)(v.state, v.dispatch);
        if (e.ctrlKey && e.key.toLowerCase() === 'y') return redo(v.state, v.dispatch);
        if (e.key === 'Enter') {
          if (!e.shiftKey && (!latest.current.submitWithModifier || mod)) {
            if (!e.repeat) latest.current.onSend(draftText(v.state.doc));
          } else v.dispatch(v.state.tr.insertText('\n').scrollIntoView());
          return true;
        }
        const sel = v.state.selection;
        if ((e.key === 'Backspace' || e.key === 'Delete') && !sel.empty) {
          v.dispatch(closeHistory(v.state.tr).deleteSelection().scrollIntoView());
          return true;
        }
        if (!sel.empty || mod || e.altKey || e.shiftKey) return false;
        const back = e.key === 'Backspace' || e.key === 'ArrowLeft';
        if (!back && e.key !== 'ArrowRight' && e.key !== 'Delete') return false;
        const near = back ? sel.$from.nodeBefore : sel.$from.nodeAfter;
        if (near?.type !== schema.nodes.attachment) return false;
        v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, sel.from - (back ? 1 : 0))).scrollIntoView());
        return true;
      },
    });
    editor.current = view;
    return () => { view.destroy(); editor.current = null; };
  }, []);

  useLayoutEffect(() => {
    const v = editor.current!;
    const sessionSwitched = props.currentSessionId !== prevSessionId.current;
    if (sessionSwitched) prevSessionId.current = props.currentSessionId;
    if (sessionSwitched || props.value !== emitted.current) {
      // 切会话时强制用目标会话的附件与文本重建文档并清空撤销栈，避免同文本不同附件或跨会话撤销串台
      v.updateState(initialState(props));
      emitted.current = props.value;
      removed.current.clear();
    } else v.setProps({}); // 刷新 disabled 和 placeholder。
    const present = documentKeys(v.state.doc);
    const remaining = new Map(present);
    const added = props.attachments.filter((a) => {
      const key = attachmentKey(a.name, a.size);
      const left = remaining.get(key) || 0;
      if (left > 0) { remaining.set(key, left - 1); return false; }
      return true;
    });
    if (added.length) {
      // 文件读完才插入。工具栏、粘贴、拖放、IDE 引用都在这里得到同一种节点。
      const at = v.state.selection.to;
      const tr = closeHistory(v.state.tr).insert(at, added.map(attachmentNode));
      v.dispatch(tr.setSelection(TextSelection.create(tr.doc, at + added.length)));
    }
    syncCandidates(v);
  }, [props.value, props.attachments, props.disabled, props.placeholder, props.compactCompletion, props.skills, props.sessions, props.currentSessionId]);

  useLayoutEffect(() => {
    const activeEl = menuRef.current?.querySelector('.compact-candidate.active');
    if (activeEl instanceof HTMLElement) activeEl.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, candidates]);

  const isSessionMenu = candidates[0]?.kind === 'session';

  return <>
    {candidates.length > 0 && (
      <div ref={menuRef} className="slash-menu" role="listbox" aria-label={isSessionMenu ? '引用其他会话' : '快捷命令与技能'}>
        {isSessionMenu && <div className="slash-menu-head">引用其他会话（Agent 可阅读其内容）</div>}
        {candidates.map((c, idx) => (
          <button
            key={c.key}
            className={'compact-candidate' + (idx === activeIdx ? ' active' : '')}
            type="button"
            tabIndex={-1}
            onMouseEnter={() => setActiveIdx(idx)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { if (editor.current) complete(editor.current, c); }}
          >
            {c.kind === 'session' ? (
              <>
                <MessageSquare size={13} className="session-mention-icon" />
                <span className="session-mention-title">{highlight(c.title, menuQuery)}</span>
                {c.workspace && (
                  <span className="slash-tag workspace">{highlight(workspaceBasename(c.workspace), menuQuery)}</span>
                )}
                {c.archived && <span className="slash-tag">已归档</span>}
                <span className="session-mention-time">{formatSessionRelativeTime(c.updatedAt)}</span>
              </>
            ) : (
              <>
                <strong>{highlight(c.cmd, menuQuery)}</strong>
                {c.kind === 'skill' && (
                  <span className={'slash-tag' + (c.source === 'workspace' ? ' workspace' : '')}>
                    {c.source === 'workspace' ? '项目' : '技能'}
                  </span>
                )}
                <span className="slash-desc">{highlight(c.desc, menuQuery)}</span>
              </>
            )}
          </button>
        ))}
      </div>
    )}
    <AttachmentHoverArea className="composer-input-wrap" attachments={props.attachments}>
      <div ref={host} />
    </AttachmentHoverArea>
  </>;
}

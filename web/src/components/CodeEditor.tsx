import { useCallback, useEffect, useRef, useState } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import type { editor as MonacoEditor } from 'monaco-editor';
import { saveWorkspaceFile } from '../api/client';
import './../monaco-setup'; // 本地 worker + loader（必须在 Editor 前加载）

/**
 * Monaco 代码编辑器：VS Code / CodeBuddy 同款内核。
 * 光标、Cmd+A 只选代码、编辑态、Cmd+S 保存全是 Monaco 自带的，不再自己攒。
 * path 让 Monaco 按文件缓存 model —— 切 tab 保留光标位置和撤销栈。
 */
export default function CodeEditor({ root, path, ext, content, language, theme, onDirtyChange, onSaved, onAddToChat, readOnly = false, onValueChange, noSave = false, reveal }: {
  root: string;
  path: string;
  ext: string;
  content: string;
  language: string;
  theme: 'light' | 'dark';
  onValueChange?: (value: string) => void;
  /** 受控内容模式：不落盘，编辑内容通过 onValueChange 交还调用方 */
  noSave?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  /** 保存成功后回调：刷新标签脏点、更新状态栏 */
  onSaved?: (size: number) => void;
  /** Monaco 右键菜单里的「添加到 Paw 对话」：有选中就带行号范围，没有就整个文件 */
  onAddToChat?: (start: number | null, end: number | null) => void;
  /** true = 只读预览（文件预览面板用）：不保存、不抢焦点、保留语法高亮和选区 */
  readOnly?: boolean;
  /** 从搜索结果跳转：仅当 path 匹配时定位到指定行，tick 变化可重复定位同一行 */
  reveal?: { path: string; line: number; tick: number };
}) {
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  /** 当前编辑内容（初始来自服务端）；dirty 时与原文不同 */
  const [draft, setDraft] = useState(content);
  const dirtyRef = useRef(false);
  const pathRef = useRef(path);
  pathRef.current = path;
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  const jumpToReveal = useCallback(() => {
    const ed = editorRef.current;
    const r = revealRef.current;
    if (!ed || !r || r.path !== pathRef.current || r.line < 1) return;
    ed.revealLineInCenter(r.line);
    ed.setPosition({ lineNumber: r.line, column: 1 });
    ed.focus();
  }, []);

  // 切换文件：重置草稿和脏标记。Monaco 自己按 path 缓存 model。
  useEffect(() => {
    setDraft(content);
    dirtyRef.current = false;
    externalDirtyRef.current = false;
    onDirtyChange?.(false);
    setNotice('');
    // 切到这个文件就让编辑器拿焦点：打开文件即可打字/光标定位（VSCode 行为）
    editorRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // 外部重载（Agent 改了文件）：干净时以新内容为准；有未保存改动时标记冲突，禁止覆盖写
  const externalDirtyRef = useRef(false);
  useEffect(() => {
    if (!dirtyRef.current) { setDraft(content); externalDirtyRef.current = false; return; }
    externalDirtyRef.current = true;
    setNotice('文件已被外部修改，保存会覆盖外部改动；请先复制你的改动，再重新打开文件');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content]);

  // 搜索结果跳行：切文件后等 Monaco 换好 model 再定位
  useEffect(() => {
    if (!reveal || reveal.path !== path) return;
    const raf = requestAnimationFrame(jumpToReveal);
    return () => cancelAnimationFrame(raf);
  }, [reveal?.tick, reveal?.path, path, jumpToReveal]);

  const save = useCallback(async () => {
    const ed = editorRef.current;
    if (!ed || saving) return;
    if (externalDirtyRef.current) {
      setNotice('文件已被外部修改，请先复制你的改动并重新打开文件，再保存');
      return;
    }
    if (noSave) { onValueChange?.(ed.getValue()); return; }
    const text = ed.getValue();
    setSaving(true);
    setNotice('');
    try {
      const r = await saveWorkspaceFile(root, path, text);
      if ('error' in r) {
        setNotice(`保存失败：${r.error}`);
        setTimeout(() => setNotice(''), 4000);
        return;
      }
      dirtyRef.current = false;
      onDirtyChange?.(false);
      onSaved?.(r.size);
      setNotice('已保存');
      setTimeout(() => setNotice(''), 1500);
    } finally { setSaving(false); }
  }, [root, path, saving, onDirtyChange, onSaved, noSave, onValueChange]);
  // Monaco 的 addCommand/addAction 只在挂载时注册一次，必须经 ref 读最新回调，
  // 否则切文件后 Cmd+S 会把新内容写到旧 path（磁盘数据覆盖）。
  const saveRef = useRef(save);
  saveRef.current = save;
  const addToChatRef = useRef(onAddToChat);
  addToChatRef.current = onAddToChat;

  const onMount: OnMount = useCallback((ed, monaco) => {
    editorRef.current = ed;
    // Cmd/Ctrl+S 保存：只读预览不注册（没东西可存）
    if (!readOnly && !noSave) {
      ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => { void saveRef.current(); });
    }
    // 右键「添加到 Paw 对话」（选中代码）：读 Monaco 的选区行号（1-based）
    // Monaco 自带右键菜单里加中文项：添加到 Paw 对话。跟 CodeBuddy 同款位置。
    // 只读预览里也保留——选中片段加到对话本来就有用。
    if (onAddToChat) {
      ed.addAction({
        id: 'paw.addToChat',
        label: '添加到 Paw 对话',
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 0.5,
        run: (editor) => {
          const sel = editor.getSelection();
          const empty = !sel || sel.isEmpty();
          addToChatRef.current?.(empty ? null : sel!.getStartPosition().lineNumber, empty ? null : sel!.getEndPosition().lineNumber);
        },
      });
    }
    // 编辑模式让编辑器拿焦点（打开文件即可打字）；只读预览或嵌入弹窗（noSave）不抢焦点
    if (!readOnly && !noSave) ed.focus();
    if (revealRef.current) requestAnimationFrame(jumpToReveal);
  }, [save, onAddToChat, readOnly, noSave, jumpToReveal]);

  const onChange = useCallback((v: string | undefined) => {
    const next = v ?? '';
    setDraft(next);
    onValueChange?.(next);
    const dirty = next !== content;
    if (dirty !== dirtyRef.current) {
      dirtyRef.current = dirty;
      onDirtyChange?.(dirty);
    }
  }, [content, onDirtyChange, onValueChange]);

  return (
    <div className="ide-monaco">
      <Editor
        path={readOnly ? `preview:${path}` : path}
        language={language}
        value={draft}
        theme={theme === 'dark' ? 'vs-dark' : 'vs'}
        onMount={onMount}
        onChange={onChange}
        loading={<div className="ide-code-empty">编辑器加载中…</div>}
        options={{
          readOnly,
          domReadOnly: readOnly,
          fontFamily: 'SF Mono, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
          fontSize: 15,
          lineHeight: 26,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          automaticLayout: true,
          renderLineHighlight: 'all', // 光标所在行整行淡色（VSCode 同款）
          renderWhitespace: 'selection',
          smoothScrolling: true,
          cursorBlinking: 'smooth',
          cursorSmoothCaretAnimation: 'on',
          tabSize: 2,
          padding: { top: 6, bottom: 18 },
          wordWrap: 'off',
          overviewRulerBorder: false,
          scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12 },
        }}
      />
      {(notice || saving) && <div className="monaco-save-hint">{saving ? '保存中…' : notice}</div>}
    </div>
  );
}

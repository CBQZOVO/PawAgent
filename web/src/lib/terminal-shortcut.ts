// 终端快捷键与跨面板新建 Tab token 纯逻辑模块（零 DOM 依赖，供单测直接导入）。

let createTokenSeq = 0;

/** 生成全局单调递增的终端新建请求 token，ADE 与 IDE 共享也不会撞号 */
export function nextTerminalCreateToken(): number {
  return ++createTokenSeq;
}

/**
 * 判断是否为新建终端 Tab 的快捷键（Ctrl+Shift+` / Cmd+Shift+`）。
 * 与 VS Code / Agy 一致：即使焦点已在终端（.xterm）内也应触发新建 Tab。
 */
export function isNewTerminalShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'code'>,
): boolean {
  return (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'Backquote';
}

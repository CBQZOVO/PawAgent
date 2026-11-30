/** 桌面端原生能力：所有「在文件管理器中显示」入口共用同一套文案与调用 */

type PawDesktop = {
  reveal?: (path: string) => void;
};

function desktop(): PawDesktop | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { pawDesktop?: PawDesktop }).pawDesktop;
}

function platformName(): string {
  if (typeof navigator === 'undefined') return '文件夹';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const p = nav.userAgentData?.platform || nav.platform || nav.userAgent || '';
  if (/mac/i.test(p)) return 'Finder';
  if (/win/i.test(p)) return '资源管理器';
  return '文件夹';
}

/** 菜单/按钮文案：Mac 用 Finder，Windows 用资源管理器，其他平台用文件夹 */
export function revealItemLabel(): string {
  return `在${platformName()}中显示`;
}

export function canReveal(): boolean {
  return typeof desktop()?.reveal === 'function';
}

export function revealPath(path: string): void {
  if (!path) return;
  desktop()?.reveal?.(path);
}

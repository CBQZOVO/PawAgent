// 内置浏览器「设备视口预设」纯逻辑模块：
// 统一管理手机（iPhone / 华为 / 小米）、平板（iPad / MatePad / 小米平板）与 PC 桌面尺寸预设，
// 并提供横竖屏尺寸计算与自适应缩放比例计算。

export type DeviceCategory = 'iphone' | 'huawei' | 'xiaomi' | 'tablet' | 'desktop';
export type DeviceOrientation = 'portrait' | 'landscape';

export interface BrowserDevicePreset {
  id: string;
  name: string;
  category: DeviceCategory;
  width: number;
  height: number;
  dpr?: number;
  /** 是否支持竖屏/横屏切换（PC 预设默认仅横向） */
  rotatable?: boolean;
  /** 用于下拉菜单展示的简短说明（可选） */
  note?: string;
}

export interface DevicePresetGroup {
  category: DeviceCategory;
  label: string;
  items: BrowserDevicePreset[];
}

export interface ViewportSize {
  width: number;
  height: number;
}

export const RESPONSIVE_DEVICE_ID = 'responsive';

export const DEVICE_CATEGORY_LABELS: Record<DeviceCategory, string> = {
  iphone: 'iPhone',
  huawei: '华为',
  xiaomi: '小米',
  tablet: 'iPad / 平板',
  desktop: 'PC 桌面',
};

export const DEVICE_CATEGORY_ORDER: DeviceCategory[] = [
  'iphone',
  'huawei',
  'xiaomi',
  'tablet',
  'desktop',
];

export const BROWSER_DEVICE_PRESETS: BrowserDevicePreset[] = [
  // iPhone
  { id: 'iphone-se', name: 'iPhone SE', category: 'iphone', width: 375, height: 667, dpr: 2, rotatable: true },
  { id: 'iphone-15-16', name: 'iPhone 15 / 16', category: 'iphone', width: 393, height: 852, dpr: 3, rotatable: true },
  { id: 'iphone-16-pro', name: 'iPhone 16 Pro', category: 'iphone', width: 402, height: 874, dpr: 3, rotatable: true },
  { id: 'iphone-14-plus', name: 'iPhone 14 Plus', category: 'iphone', width: 428, height: 926, dpr: 3, rotatable: true },
  { id: 'iphone-16-pro-max', name: 'iPhone 16 Pro Max', category: 'iphone', width: 440, height: 956, dpr: 3, rotatable: true },

  // 华为
  { id: 'huawei-pura-70-pro', name: '华为 Pura 70 Pro', category: 'huawei', width: 408, height: 912, dpr: 3, rotatable: true },
  { id: 'huawei-mate-60-pro', name: '华为 Mate 60 Pro', category: 'huawei', width: 412, height: 915, dpr: 3, rotatable: true },
  { id: 'huawei-mate-x5', name: '华为 Mate X5（展开）', category: 'huawei', width: 714, height: 834, dpr: 3, rotatable: true, note: '折叠屏' },

  // 小米
  { id: 'xiaomi-redmi-k70', name: 'Redmi K70', category: 'xiaomi', width: 400, height: 890, dpr: 3, rotatable: true },
  { id: 'xiaomi-14', name: '小米 14', category: 'xiaomi', width: 412, height: 915, dpr: 3, rotatable: true },
  { id: 'xiaomi-14-pro', name: '小米 14 Pro', category: 'xiaomi', width: 420, height: 933, dpr: 3, rotatable: true },

  // iPad / 平板
  { id: 'ipad-mini', name: 'iPad mini', category: 'tablet', width: 744, height: 1133, dpr: 2, rotatable: true },
  { id: 'ipad-air', name: 'iPad Air', category: 'tablet', width: 820, height: 1180, dpr: 2, rotatable: true },
  { id: 'ipad-pro-11', name: 'iPad Pro 11"', category: 'tablet', width: 834, height: 1194, dpr: 2, rotatable: true },
  { id: 'ipad-pro-12-9', name: 'iPad Pro 12.9"', category: 'tablet', width: 1024, height: 1366, dpr: 2, rotatable: true },
  { id: 'huawei-matepad-pro-11', name: '华为 MatePad Pro 11"', category: 'tablet', width: 800, height: 1280, dpr: 2, rotatable: true },
  { id: 'xiaomi-pad-6', name: '小米平板 6', category: 'tablet', width: 750, height: 1200, dpr: 2, rotatable: true },

  // PC 桌面
  { id: 'pc-1280x720', name: '小屏笔记本 HD', category: 'desktop', width: 1280, height: 720, dpr: 1, rotatable: false },
  { id: 'pc-1280x800', name: 'MacBook Air 13"', category: 'desktop', width: 1280, height: 800, dpr: 2, rotatable: false },
  { id: 'pc-1366x768', name: '标准笔记本 WXGA', category: 'desktop', width: 1366, height: 768, dpr: 1, rotatable: false },
  { id: 'pc-1440x900', name: 'MacBook Pro 14"', category: 'desktop', width: 1440, height: 900, dpr: 2, rotatable: false },
  { id: 'pc-1536x864', name: '笔记本大屏', category: 'desktop', width: 1536, height: 864, dpr: 1.25, rotatable: false },
  { id: 'pc-1920x1080', name: '全高清 1080p', category: 'desktop', width: 1920, height: 1080, dpr: 1, rotatable: false },
  { id: 'pc-2560x1440', name: '2K 宽屏 QHD', category: 'desktop', width: 2560, height: 1440, dpr: 1, rotatable: false },
];

export function findDevicePreset(id: string | null | undefined): BrowserDevicePreset | null {
  if (!id || id === RESPONSIVE_DEVICE_ID) return null;
  return BROWSER_DEVICE_PRESETS.find((p) => p.id === id) ?? null;
}

export function groupDevicePresets(presets: BrowserDevicePreset[] = BROWSER_DEVICE_PRESETS): DevicePresetGroup[] {
  return DEVICE_CATEGORY_ORDER
    .map((category) => ({
      category,
      label: DEVICE_CATEGORY_LABELS[category],
      items: presets.filter((p) => p.category === category),
    }))
    .filter((g) => g.items.length > 0);
}

/** 计算给定方向下的目标视口逻辑尺寸 */
export function getDeviceDimensions(preset: BrowserDevicePreset, orientation: DeviceOrientation): ViewportSize {
  if (preset.rotatable && orientation === 'landscape') {
    return { width: preset.height, height: preset.width };
  }
  return { width: preset.width, height: preset.height };
}

/**
 * 计算设备框在当前可用区域内的缩放比（最高为 1，不放大；保证不超出面板）。
 * 返回值保留 4 位小数，避免 ResizeObserver 微小抖动引起频繁重排。
 */
export function computeViewportScale(target: ViewportSize, available: ViewportSize): number {
  if (target.width <= 0 || target.height <= 0) return 1;
  if (available.width <= 0 || available.height <= 0) return 1;
  const raw = Math.min(available.width / target.width, available.height / target.height, 1);
  return Math.max(0.1, Math.round(raw * 10000) / 10000);
}

export function isMobileLikePreset(preset: BrowserDevicePreset | null): boolean {
  if (!preset) return false;
  return preset.category === 'iphone' || preset.category === 'huawei' || preset.category === 'xiaomi';
}

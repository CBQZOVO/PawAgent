// 消息流"粘底"滚动：只有用户本来就在底部时才自动跟随新内容；
// 往上翻就立刻停止跟随，露出"回到底部"按钮，绝不把正在读的内容顶走。
// 流式 token 每秒几十次，用 rAF 合并成每帧一次 scrollTop 赋值（不用 smooth，会排队卡住）。
import { useCallback, useEffect, useRef, useState } from 'react';

/** 距底多少像素内算"在底部"（触摸板惯性/气泡高度误差的容差） */
const NEAR_BOTTOM = 80;
/** 切会话后保护粘底的窗口（ms）：屏蔽 DOM 替换 / scrollTop 钳位 / overflow-anchor 触发的伪 scroll，用户滚轮/触摸会提前结束 */
const RESET_GUARD_MS = 250;

/** 供单测复现：切会话 reset 保护窗口内忽略浏览器自动派发的 scroll，防止把 stick 误置为 false */
export function resolveStickOnScroll(
  metrics: { scrollHeight: number; scrollTop: number; clientHeight: number },
  guardActive: boolean,
  currentStick: boolean,
): { stick: boolean; away: boolean; ignored: boolean } {
  if (guardActive) return { stick: currentStick, away: !currentStick, ignored: true };
  const near = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < NEAR_BOTTOM;
  return { stick: near, away: !near, ignored: false };
}

export function useStickToBottom<T extends HTMLElement>(dep: unknown) {
  const ref = useRef<T>(null);
  /** 是否跟随底部。用户主动上翻 → false，点按钮/自己滚回来 → true */
  const stick = useRef(true);
  const raf = useRef(0);
  const [away, setAway] = useState(false);

  /** 滚到底（下一帧，等 DOM 把新内容铺好） */
  const pin = useCallback(() => {
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      const el = ref.current;
      if (!el || !stick.current) return;
      el.scrollTop = el.scrollHeight;
    });
  }, []);

  // 内容变化：跟随者在底部就贴底；不跟随的人一动不动
  useEffect(() => {
    if (!stick.current) return;
    pin();
  }, [dep, pin]);

  // 内容高度变化（图片加载、代码高亮、工具卡展开、切会话后正文异步渲染撑高）也要贴底：
  // 这些撑高晚于 dep 变化那一帧，只靠上面的 pin 会停在半路。rAF 已在 pin 里节流。
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const cancelGuards = () => {
      resettingRef.current = false;
      smoothingRef.current = false;
      if (resetTimerRef.current) { clearTimeout(resetTimerRef.current); resetTimerRef.current = null; }
      if (smoothTimerRef.current) { clearTimeout(smoothTimerRef.current); smoothTimerRef.current = null; }
    };
    el.addEventListener('wheel', cancelGuards, { passive: true });
    el.addEventListener('touchstart', cancelGuards, { passive: true });
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        el.removeEventListener('wheel', cancelGuards);
        el.removeEventListener('touchstart', cancelGuards);
      };
    }
    const ro = new ResizeObserver(() => { if (stick.current) pin(); });
    const observeAll = () => { for (const n of Array.from(el.children)) ro.observe(n); };
    observeAll();
    // 切会话时子节点整批换掉，重新观察
    const mo = new MutationObserver(observeAll);
    mo.observe(el, { childList: true });
    return () => {
      el.removeEventListener('wheel', cancelGuards);
      el.removeEventListener('touchstart', cancelGuards);
      ro.disconnect();
      mo.disconnect();
    };
  }, [pin]);

  // 卸载时取消挂起的帧
  useEffect(() => () => {
    if (raf.current) cancelAnimationFrame(raf.current);
    if (smoothTimerRef.current) clearTimeout(smoothTimerRef.current);
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
  }, []);

  /** 用户/程序滚动：按距底距离判定，切会话/平滑回底保护窗口内忽略浏览器自动触发的 scroll */
  const smoothingRef = useRef(false);
  const smoothTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resettingRef = useRef(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = resolveStickOnScroll(el, smoothingRef.current || resettingRef.current, stick.current);
    if (next.ignored) return;
    stick.current = next.stick;
    setAway(next.away);
  }, []);

  /** 点"回到底部"：恢复跟随并用平滑动画（用户主动动作，动画是加分不是干扰） */
  const toBottom = useCallback(() => {
    const el = ref.current;
    stick.current = true;
    setAway(false);
    smoothingRef.current = true;
    if (smoothTimerRef.current) clearTimeout(smoothTimerRef.current);
    smoothTimerRef.current = setTimeout(() => { smoothingRef.current = false; smoothTimerRef.current = null; }, 600);
    el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  /** 切会话/清空时强制回到跟随态（否则上个会话"翻到中间"或 DOM 替换钳位 scroll 会把 stick 误关） */
  const reset = useCallback(() => {
    stick.current = true;
    setAway(false);
    resettingRef.current = true;
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = setTimeout(() => { resettingRef.current = false; resetTimerRef.current = null; }, RESET_GUARD_MS);
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
    pin();
  }, [pin]);

  return { ref, away, onScroll, toBottom, reset };
}

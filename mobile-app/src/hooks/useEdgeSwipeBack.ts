import { useEffect, useState } from 'react';
import { backNavigation, type BackNavigationController } from '../lib/backNavigation.ts';

export const EDGE_SWIPE_ZONE_PX = 28;
export const EDGE_SWIPE_TOP_MARGIN_PX = 44;
export const EDGE_SWIPE_BOTTOM_MARGIN_PX = 24;
export const EDGE_SWIPE_SLOP_PX = 10;
export const EDGE_SWIPE_VERTICAL_RATIO = 1.35;
export const EDGE_SWIPE_VELOCITY_THRESHOLD_PX_MS = 0.55;
export const EDGE_SWIPE_VELOCITY_MIN_DX_PX = 44;

export interface EdgeSwipeBackState {
  active: boolean;
  progress: number;
  ready: boolean;
  offsetX: number;
  y: number;
}

const INACTIVE_STATE: EdgeSwipeBackState = {
  active: false,
  progress: 0,
  ready: false,
  offsetX: 0,
  y: 0,
};

export function computeEdgeSwipeThreshold(viewportWidth: number): number {
  const safeWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 390;
  return Math.min(96, Math.max(64, safeWidth * 0.24));
}

export function isEdgeSwipeStartPoint(
  clientX: number,
  clientY: number,
  viewportHeight: number,
): boolean {
  return (
    clientX >= 0 &&
    clientX <= EDGE_SWIPE_ZONE_PX &&
    clientY >= EDGE_SWIPE_TOP_MARGIN_PX &&
    clientY <= Math.max(EDGE_SWIPE_TOP_MARGIN_PX, viewportHeight - EDGE_SWIPE_BOTTOM_MARGIN_PX)
  );
}

export function shouldTriggerEdgeSwipe(
  dx: number,
  vxPxPerMs: number,
  viewportWidth: number,
): boolean {
  const threshold = computeEdgeSwipeThreshold(viewportWidth);
  return (
    dx >= threshold ||
    (vxPxPerMs >= EDGE_SWIPE_VELOCITY_THRESHOLD_PX_MS && dx >= EDGE_SWIPE_VELOCITY_MIN_DX_PX)
  );
}

function isEditableElement(el: Element): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  const ce = el.getAttribute('contenteditable');
  return ce === '' || ce === 'true';
}

export function shouldIgnoreEdgeSwipeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  let el: Element | null = target;
  while (el && el !== document.documentElement) {
    if (el.getAttribute('data-swipe-back-ignore') === 'true') return true;
    if (isEditableElement(el)) return true;
    if (el.scrollWidth > el.clientWidth + 2 && el.scrollLeft > 2) {
      const style = window.getComputedStyle(el);
      if (
        style.overflowX === 'auto' ||
        style.overflowX === 'scroll' ||
        style.overflowX === 'overlay'
      ) {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * Single-touch left-edge swipe-back gesture hook for iOS/PWA/WebView navigation.
 * Active only when the topmost registered back handler permits `swipeBack: true`,
 * avoiding editable elements and horizontally scrolled containers (such as desktop-width PTY).
 */
export function useEdgeSwipeBack(
  controller: BackNavigationController = backNavigation,
): EdgeSwipeBackState {
  const [state, setState] = useState<EdgeSwipeBackState>(INACTIVE_STATE);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    type Phase = 'idle' | 'pending' | 'active' | 'cancelled';
    let phase: Phase = 'idle';
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastTime = 0;
    let vx = 0;
    let currentDx = 0;

    const reset = () => {
      const wasActive = phase === 'active';
      phase = 'idle';
      touchId = null;
      vx = 0;
      currentDx = 0;
      if (wasActive) {
        setState(INACTIVE_STATE);
      }
    };

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        const t = list.item(i);
        if (t && t.identifier === id) return t;
      }
      return null;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        reset();
        return;
      }
      if (!controller.canEdgeSwipeBack()) return;
      const touch = e.touches.item(0);
      if (!touch) return;
      if (!isEdgeSwipeStartPoint(touch.clientX, touch.clientY, window.innerHeight)) return;
      if (shouldIgnoreEdgeSwipeTarget(e.target)) return;

      phase = 'pending';
      touchId = touch.identifier;
      startX = touch.clientX;
      startY = touch.clientY;
      lastX = touch.clientX;
      lastTime = e.timeStamp || performance.now();
      vx = 0;
      currentDx = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (phase === 'idle' || phase === 'cancelled' || touchId === null) return;
      if (e.touches.length !== 1) {
        reset();
        return;
      }
      const touch = findTouch(e.touches, touchId);
      if (!touch) {
        reset();
        return;
      }

      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      const now = e.timeStamp || performance.now();

      if (phase === 'pending') {
        if (Math.hypot(dx, dy) < EDGE_SWIPE_SLOP_PX) return;
        if (dx <= 0 || Math.abs(dy) * EDGE_SWIPE_VERTICAL_RATIO > dx) {
          phase = 'cancelled';
          return;
        }
        if (!controller.canEdgeSwipeBack()) {
          phase = 'cancelled';
          return;
        }
        phase = 'active';
      }

      if (phase === 'active') {
        if (e.cancelable) {
          e.preventDefault();
        }
        const dt = now - lastTime;
        if (dt > 0) {
          const instVx = (touch.clientX - lastX) / dt;
          vx = vx === 0 ? instVx : vx * 0.4 + instVx * 0.6;
          lastX = touch.clientX;
          lastTime = now;
        }
        currentDx = Math.max(0, dx);
        const threshold = computeEdgeSwipeThreshold(window.innerWidth);
        const progress = Math.min(1, currentDx / threshold);
        const ready = currentDx >= threshold;
        const offsetX = Math.min(54, currentDx * 0.5);
        setState({
          active: true,
          progress,
          ready,
          offsetX,
          y: Math.max(56, Math.min(window.innerHeight - 56, startY)),
        });
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (phase !== 'active' || touchId === null) {
        reset();
        return;
      }
      const changed = findTouch(e.changedTouches, touchId);
      const finalDx = changed ? Math.max(0, changed.clientX - startX) : currentDx;
      const now = e.timeStamp || performance.now();
      const staleMs = now - lastTime;
      const effectiveVx = staleMs > 90 ? 0 : vx;
      const shouldBack = shouldTriggerEdgeSwipe(finalDx, effectiveVx, window.innerWidth);

      phase = 'idle';
      touchId = null;
      vx = 0;
      currentDx = 0;
      setState(INACTIVE_STATE);

      if (shouldBack && controller.canEdgeSwipeBack()) {
        controller.dispatchBack('edge-swipe');
      }
    };

    const onTouchCancel = () => {
      reset();
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', onTouchCancel, { passive: true, capture: true });

    return () => {
      window.removeEventListener('touchstart', onTouchStart, true);
      window.removeEventListener('touchmove', onTouchMove, true);
      window.removeEventListener('touchend', onTouchEnd, true);
      window.removeEventListener('touchcancel', onTouchCancel, true);
    };
  }, [controller]);

  return state;
}

import { useEffect, useState } from 'react';
import {
  computeViewportLayoutState,
  type ViewportLayoutState,
} from '../models/companionModels';

function readCurrentViewportState(): ViewportLayoutState {
  if (typeof window === 'undefined') {
    return computeViewportLayoutState({ innerHeight: null });
  }
  const vp = window.visualViewport ?? null;
  return computeViewportLayoutState({
    innerHeight: window.innerHeight,
    visualViewportHeight: vp ? vp.height : null,
    visualViewportOffsetTop: vp ? vp.offsetTop : null,
  });
}

function applyViewportToRoot(state: ViewportLayoutState): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty('--vvh', state.cssHeight);
  root.style.setProperty('--vvt', state.cssOffsetTop);
  root.setAttribute('data-keyboard-open', state.keyboardOpen ? 'true' : 'false');
}

function isSameViewportState(a: ViewportLayoutState, b: ViewportLayoutState): boolean {
  return (
    a.hasVisualViewport === b.hasVisualViewport &&
    a.cssHeight === b.cssHeight &&
    a.cssOffsetTop === b.cssOffsetTop &&
    a.heightPx === b.heightPx &&
    a.offsetTopPx === b.offsetTopPx &&
    a.keyboardInsetPx === b.keyboardInsetPx &&
    a.keyboardOpen === b.keyboardOpen
  );
}

/**
 * Tracks `window.visualViewport` resize/scroll and orientation changes on mobile browsers
 * (iOS Safari, standalone PWA, mobile WebView), syncing `--vvh`, `--vvt`, and
 * `data-keyboard-open="true|false"` on `document.documentElement`.
 * Safely falls back to `100dvh` when `visualViewport` is unavailable.
 */
export function useMobileViewport(): ViewportLayoutState {
  const [state, setState] = useState<ViewportLayoutState>(readCurrentViewportState);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    let rafId: number | null = null;
    let disposed = false;

    const syncNow = () => {
      if (disposed) return;
      const next = readCurrentViewportState();
      applyViewportToRoot(next);
      setState((prev) => (isSameViewportState(prev, next) ? prev : next));
    };

    const scheduleSync = () => {
      if (disposed) return;
      if (rafId !== null) return;
      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          syncNow();
        });
      } else {
        syncNow();
      }
    };

    syncNow();

    const vp = window.visualViewport ?? null;
    vp?.addEventListener('resize', scheduleSync);
    vp?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('orientationchange', scheduleSync);

    return () => {
      disposed = true;
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      vp?.removeEventListener('resize', scheduleSync);
      vp?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('orientationchange', scheduleSync);
    };
  }, []);

  return state;
}

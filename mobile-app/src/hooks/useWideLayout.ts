import { useEffect, useState } from 'react';

export const WIDE_LAYOUT_BREAKPOINT_PX = 960;
export const WIDE_LAYOUT_MEDIA_QUERY = `(min-width: ${WIDE_LAYOUT_BREAKPOINT_PX}px)`;

function readWideLayout(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(WIDE_LAYOUT_MEDIA_QUERY).matches;
  }
  return window.innerWidth >= WIDE_LAYOUT_BREAKPOINT_PX;
}

/**
 * Tracks whether the viewport is in wide-screen Web workbench mode (`>= 960px`).
 * Portrait mobile viewports (`< 960px`, including 390x844) resolve to `false` so
 * the single-column immersive mobile layout remains unchanged.
 */
export function useWideLayout(): boolean {
  const [isWide, setIsWide] = useState<boolean>(readWideLayout);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const sync = () => {
      setIsWide(readWideLayout());
    };

    const mql =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(WIDE_LAYOUT_MEDIA_QUERY)
        : null;

    sync();

    const handleChange = (event: MediaQueryListEvent) => {
      setIsWide(event.matches);
    };

    if (mql) {
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handleChange);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(handleChange);
      }
    }
    window.addEventListener('resize', sync);

    return () => {
      if (mql) {
        if (typeof mql.removeEventListener === 'function') {
          mql.removeEventListener('change', handleChange);
        } else if (typeof mql.removeListener === 'function') {
          mql.removeListener(handleChange);
        }
      }
      window.removeEventListener('resize', sync);
    };
  }, []);

  return isWide;
}

import { useEffect, useRef, useState, type RefObject } from 'react';

const THRESHOLD = 56;
const MAX_PULL = 80;

/**
 * Pulling a list down at its top reads it again. `content` is a child of the scrolling element, so that a pull
 * may start anywhere on the page, also below a short list. Returns the height the pull has opened.
 */
export function usePullToRefresh(content: RefObject<HTMLElement | null>, onRefresh: () => Promise<unknown>) {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  useEffect(() => {
    const scroller = content.current?.parentElement;
    if (!scroller) return;
    let start: { x: number; y: number } | null = null;
    let distance = 0;
    let running = false;

    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      start = !running && event.touches.length === 1 && scroller.scrollTop <= 0
        ? { x: touch.clientX, y: touch.clientY }
        : null;
      distance = 0;
    };
    const onMove = (event: TouchEvent) => {
      if (!start) return;
      const dx = event.touches[0].clientX - start.x;
      const dy = event.touches[0].clientY - start.y;
      // Up, sideways or a second finger: this touch scrolls, swipes back or zooms.
      if (event.touches.length !== 1 || (distance === 0 && (dy < 0 || Math.abs(dx) > Math.abs(dy)))) {
        start = null;
        distance = 0;
        setPull(0);
        return;
      }
      if (dy < 8 && distance === 0) return;
      if (event.cancelable) event.preventDefault();
      distance = Math.max(1, Math.min(MAX_PULL, dy / 2));
      setPull(distance);
    };
    const onEnd = () => {
      const release = start !== null && distance >= THRESHOLD;
      start = null;
      distance = 0;
      setPull(0);
      if (!release) return;
      running = true;
      setRefreshing(true);
      void refresh.current().finally(() => {
        running = false;
        setRefreshing(false);
      });
    };
    const onCancel = () => {
      start = null;
      distance = 0;
      setPull(0);
    };

    scroller.addEventListener('touchstart', onStart, { passive: true });
    scroller.addEventListener('touchmove', onMove, { passive: false });
    scroller.addEventListener('touchend', onEnd);
    scroller.addEventListener('touchcancel', onCancel);
    return () => {
      scroller.removeEventListener('touchstart', onStart);
      scroller.removeEventListener('touchmove', onMove);
      scroller.removeEventListener('touchend', onEnd);
      scroller.removeEventListener('touchcancel', onCancel);
    };
  }, [content]);

  return { height: refreshing ? 44 : pull, ready: pull >= THRESHOLD, refreshing };
}

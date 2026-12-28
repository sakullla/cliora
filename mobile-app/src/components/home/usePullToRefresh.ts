import { useEffect, useRef, useState, type RefObject } from 'react';
import { triggerHaptic } from '../../lib/haptics';

const TRIGGER_PX = 64;
const MAX_PX = 88;

/** Pulling a list down at its top refreshes it. Returns how far it is pulled and whether letting go refreshes. */
export function usePullToRefresh(
  area: RefObject<HTMLElement | null>,
  enabled: boolean,
  onRefresh: () => void,
): { distance: number; ready: boolean } {
  const [distance, setDistance] = useState(0);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  useEffect(() => {
    const el = area.current;
    if (!el || !enabled) return;
    let start: { x: number; y: number } | null = null;
    let pulled = 0;
    let thresholdHapticFired = false;
    const move = (next: number) => {
      if (next >= TRIGGER_PX && !thresholdHapticFired) {
        thresholdHapticFired = true;
        triggerHaptic('light');
      } else if (next < TRIGGER_PX) {
        thresholdHapticFired = false;
      }
      pulled = next;
      setDistance(next);
    };
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      thresholdHapticFired = false;
      start = event.touches.length === 1 && el.scrollTop <= 0 ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const onMove = (event: TouchEvent) => {
      if (!start) return;
      const dy = event.touches[0].clientY - start.y;
      const dx = Math.abs(event.touches[0].clientX - start.x);
      if (pulled === 0 && (dy < 8 || dx > dy)) {
        if (dy < 0 || dx > 8) start = null;
        return;
      }
      if (event.cancelable) event.preventDefault();
      move(Math.max(1, Math.min(MAX_PX, dy * 0.5)));
    };
    const onEnd = () => {
      if (start && pulled >= TRIGGER_PX) refresh.current();
      start = null;
      if (pulled) move(0);
    };
    const onCancel = () => {
      start = null;
      if (pulled) move(0);
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onCancel);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onCancel);
      setDistance(0);
    };
  }, [area, enabled]);

  return { distance, ready: distance >= TRIGGER_PX };
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const PIN_THRESHOLD_PX = 40;

export type StickyScrollResult = {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  pinnedToBottom: boolean;
  showJumpPill: boolean;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  /** Call before prepending older history so the current viewport position is preserved. */
  capturePrependAnchor: () => void;
};

/**
 * Rock-solid sticky-bottom scroll engine for mobile chat timelines:
 * - Auto-follows new streaming content ONLY while `pinnedToBottom` is true.
 * - Any upward wheel, touch drag, or scroll away from bottom unlocks immediately.
 * - Expanding/collapsing folded process capsules or opening/closing the virtual keyboard
 *   (`visualViewport` resize) never jumps the reading position when unlocked, and stays
 *   smoothly anchored at the bottom when locked.
 */
export function useStickyScroll(
  sessionId: string,
  contentVersion: string | number,
  initialScrollTop?: number | null,
  onScrollPositionChange?: (scrollTop: number) => void,
): StickyScrollResult {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef<boolean>(initialScrollTop == null);
  const [pinnedToBottom, setPinnedToBottom] = useState<boolean>(initialScrollTop == null);
  const lastScrollTopRef = useRef<number>(0);
  const programScrollRef = useRef<boolean>(false);
  const touchStartYRef = useRef<number | null>(null);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const onPosRef = useRef(onScrollPositionChange);
  onPosRef.current = onScrollPositionChange;

  const setPinned = useCallback((next: boolean) => {
    if (pinnedRef.current !== next) {
      pinnedRef.current = next;
      setPinnedToBottom(next);
    }
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const el = scrollRef.current;
      if (!el) return;
      programScrollRef.current = true;
      setPinned(true);
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (behavior === 'smooth' && typeof el.scrollTo === 'function') {
        el.scrollTo({ top: targetTop, behavior: 'smooth' });
      } else {
        el.scrollTop = targetTop;
      }
      lastScrollTopRef.current = el.scrollTop;
      requestAnimationFrame(() => {
        programScrollRef.current = false;
      });
    },
    [setPinned],
  );

  const capturePrependAnchor = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    prependAnchorRef.current = {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };
  }, []);

  // Reset on session change
  useLayoutEffect(() => {
    const el = scrollRef.current;
    prependAnchorRef.current = null;
    if (!el) return;
    if (initialScrollTop != null && initialScrollTop >= 0) {
      programScrollRef.current = true;
      el.scrollTop = initialScrollTop;
      const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
      const nearBottom = dist <= PIN_THRESHOLD_PX;
      setPinned(nearBottom);
      lastScrollTopRef.current = el.scrollTop;
      requestAnimationFrame(() => {
        programScrollRef.current = false;
      });
    } else {
      scrollToBottom('auto');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Follow streaming updates or preserve prepend anchor
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (prependAnchorRef.current) {
      const { scrollHeight: prevHeight, scrollTop: prevTop } = prependAnchorRef.current;
      const delta = el.scrollHeight - prevHeight;
      prependAnchorRef.current = null;
      if (delta > 0) {
        programScrollRef.current = true;
        el.scrollTop = prevTop + delta;
        lastScrollTopRef.current = el.scrollTop;
        requestAnimationFrame(() => {
          programScrollRef.current = false;
        });
        return;
      }
    }
    if (pinnedRef.current) {
      programScrollRef.current = true;
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      lastScrollTopRef.current = el.scrollTop;
      requestAnimationFrame(() => {
        programScrollRef.current = false;
      });
    }
  }, [contentVersion]);

  // Attach user-intent listeners + ResizeObserver for keyboard/composer height changes
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleScroll = () => {
      const currentTop = el.scrollTop;
      const distFromBottom = el.scrollHeight - el.clientHeight - currentTop;
      onPosRef.current?.(currentTop);

      if (programScrollRef.current) {
        lastScrollTopRef.current = currentTop;
        return;
      }

      if (currentTop < lastScrollTopRef.current - 2 && distFromBottom > PIN_THRESHOLD_PX) {
        setPinned(false);
      } else if (distFromBottom <= PIN_THRESHOLD_PX) {
        setPinned(true);
      }
      lastScrollTopRef.current = currentTop;
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY < -2) {
        const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
        if (dist > 4 || el.scrollTop > 0) {
          setPinned(false);
        }
      }
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 1) {
        touchStartYRef.current = event.touches[0].clientY;
      }
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1 || touchStartYRef.current === null) return;
      const dy = event.touches[0].clientY - touchStartYRef.current;
      // Finger dragging downward means scrolling UP toward earlier messages
      if (dy > 8 && el.scrollTop > 0) {
        setPinned(false);
      }
    };

    const handleTouchEnd = () => {
      touchStartYRef.current = null;
    };

    el.addEventListener('scroll', handleScroll, { passive: true });
    el.addEventListener('wheel', handleWheel, { passive: true });
    el.addEventListener('touchstart', handleTouchStart, { passive: true });
    el.addEventListener('touchmove', handleTouchMove, { passive: true });
    el.addEventListener('touchend', handleTouchEnd, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (pinnedRef.current) {
          programScrollRef.current = true;
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
          lastScrollTopRef.current = el.scrollTop;
          requestAnimationFrame(() => {
            programScrollRef.current = false;
          });
        }
      });
      resizeObserver.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', handleScroll);
      el.removeEventListener('wheel', handleWheel);
      el.removeEventListener('touchstart', handleTouchStart);
      el.removeEventListener('touchmove', handleTouchMove);
      el.removeEventListener('touchend', handleTouchEnd);
      resizeObserver?.disconnect();
    };
  }, [setPinned]);

  return {
    scrollRef,
    pinnedToBottom,
    showJumpPill: !pinnedToBottom,
    scrollToBottom,
    capturePrependAnchor,
  };
}

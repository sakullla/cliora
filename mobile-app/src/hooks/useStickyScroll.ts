import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const PIN_THRESHOLD_PX = 40;
/** Rows are measured over a few frames after one of them is opened. */
const HOLD_MS = 250;

export type StickyScrollOptions = {
  sessionId: string;
  /** Changes with every update of the conversation. */
  contentVersion: string | number;
  /** The first row. A new one after `keepPlaceForOlder` means that older content arrived above. */
  headKey: string;
  /** While someone searches or selects text, new content does not move the view. */
  frozen?: boolean;
  initialScrollTop?: number | null;
  onScrollPositionChange?: (scrollTop: number) => void;
};

export type StickyScrollResult = {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  pinnedToBottom: boolean;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  /** Call before older content is requested: the text being read stays where it is. */
  keepPlaceForOlder: () => void;
  /** Call before a row opens or closes: the view stays, even at the end of the conversation. */
  holdPlace: () => void;
};

/**
 * Follows new content while the view is at the end, and never moves it otherwise. Scrolling up in any way
 * stops following at once. The first child of the scroller is the content whose growth is followed.
 */
export function useStickyScroll({
  sessionId,
  contentVersion,
  headKey,
  frozen = false,
  initialScrollTop,
  onScrollPositionChange,
}: StickyScrollOptions): StickyScrollResult {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(initialScrollTop == null);
  const [pinnedToBottom, setPinnedToBottom] = useState(initialScrollTop == null);
  const lastTopRef = useRef(0);
  const heightRef = useRef(0);
  const ownScrollRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const olderThanRef = useRef<string | null>(null);
  const holdRef = useRef(0);
  const headKeyRef = useRef(headKey);
  headKeyRef.current = headKey;
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const onPositionRef = useRef(onScrollPositionChange);
  onPositionRef.current = onScrollPositionChange;

  const setPinned = useCallback((next: boolean) => {
    if (pinnedRef.current === next) return;
    pinnedRef.current = next;
    setPinnedToBottom(next);
  }, []);

  const moveTo = useCallback((el: HTMLElement, top: number) => {
    ownScrollRef.current = true;
    el.scrollTop = top;
    lastTopRef.current = el.scrollTop;
    requestAnimationFrame(() => {
      ownScrollRef.current = false;
    });
  }, []);

  const follow = useCallback((el: HTMLElement) => {
    if (pinnedRef.current && !frozenRef.current && !holdRef.current) moveTo(el, el.scrollHeight);
  }, [moveTo]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    window.clearTimeout(holdRef.current);
    holdRef.current = 0;
    setPinned(true);
    if (behavior === 'smooth') el.scrollTo({ top: el.scrollHeight, behavior });
    else moveTo(el, el.scrollHeight);
  }, [moveTo, setPinned]);

  const keepPlaceForOlder = useCallback(() => {
    olderThanRef.current = headKeyRef.current;
  }, []);

  const holdPlace = useCallback(() => {
    window.clearTimeout(holdRef.current);
    holdRef.current = window.setTimeout(() => {
      holdRef.current = 0;
      const el = scrollRef.current;
      if (el && pinnedRef.current) setPinned(el.scrollHeight - el.clientHeight - el.scrollTop <= PIN_THRESHOLD_PX);
    }, HOLD_MS);
  }, [setPinned]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    olderThanRef.current = null;
    if (!el) return;
    heightRef.current = el.scrollHeight;
    if (initialScrollTop != null && initialScrollTop >= 0) {
      moveTo(el, initialScrollTop);
      setPinned(el.scrollHeight - el.clientHeight - el.scrollTop <= PIN_THRESHOLD_PX);
    } else {
      scrollToBottom('auto');
    }
    // Only a change of the session starts over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const added = el.scrollHeight - heightRef.current;
    heightRef.current = el.scrollHeight;
    if (olderThanRef.current !== null && olderThanRef.current !== headKey) {
      olderThanRef.current = null;
      if (added > 0) moveTo(el, el.scrollTop + added);
      return;
    }
    follow(el);
  }, [contentVersion, headKey, frozen, follow, moveTo]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onScroll = () => {
      const top = el.scrollTop;
      const fromEnd = el.scrollHeight - el.clientHeight - top;
      onPositionRef.current?.(top);
      if (!ownScrollRef.current) {
        if (fromEnd <= PIN_THRESHOLD_PX) setPinned(true);
        else if (top < lastTopRef.current - 2) setPinned(false);
      }
      lastTopRef.current = top;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < -2 && el.scrollTop > 0) setPinned(false);
    };
    const onTouchStart = (event: TouchEvent) => {
      touchStartYRef.current = event.touches.length === 1 ? event.touches[0].clientY : null;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1 || touchStartYRef.current === null) return;
      if (event.touches[0].clientY - touchStartYRef.current > 8 && el.scrollTop > 0) setPinned(false);
    };
    const onTouchEnd = () => {
      touchStartYRef.current = null;
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });

    // The scroller changes with the keyboard and the area below it, its content with images and measured rows.
    const observer = new ResizeObserver(() => {
      heightRef.current = el.scrollHeight;
      follow(el);
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);

    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      observer.disconnect();
      window.clearTimeout(holdRef.current);
    };
  }, [follow, setPinned]);

  return { scrollRef, pinnedToBottom, scrollToBottom, keepPlaceForOlder, holdPlace };
}

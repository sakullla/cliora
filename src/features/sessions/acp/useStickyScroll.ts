import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject, type TouchEvent, type UIEvent, type WheelEvent } from 'react';
import {
  armJumpInertia,
  createJumpInertiaState,
  isJumpInertiaActive,
  releaseJumpInertia,
  trackJumpInertia,
} from './acpView.ts';

/** Distance (px) from the bottom edge considered "at bottom". */
export const STICKY_BOTTOM_SLACK = 24;

/** How long a downward wheel/touch/key/scrollbar gesture stays eligible to re-pin at bottom. */
const DOWN_INTENT_WINDOW_MS = 350;

/** Maximum number of session scroll states kept in memory across pane switches. */
const SCROLL_MEMORY_LIMIT = 80;

/** The row at the top edge and the distance scrolled into it. It names the reader's place even
 *  when the timeline was unmounted meanwhile and the rows above it are not mounted yet. */
export type StickyScrollPlace = { row: string; offset: number };

export type StickyScrollSnapshot = {
  pinned: boolean;
  scrollTop: number;
  place?: StickyScrollPlace | null;
};

const scrollMemory = new Map<string, StickyScrollSnapshot>();

export function readStickyScrollMemory(sessionId: string): StickyScrollSnapshot | null {
  return scrollMemory.get(sessionId) ?? null;
}

export function writeStickyScrollMemory(sessionId: string, state: StickyScrollSnapshot): void {
  scrollMemory.delete(sessionId);
  scrollMemory.set(sessionId, state);
  if (scrollMemory.size > SCROLL_MEMORY_LIMIT) {
    const oldest = scrollMemory.keys().next().value;
    if (oldest !== undefined) scrollMemory.delete(oldest);
  }
}

/** Rows are in document order, so the first one crossing the top edge is a binary search. */
export function readScrollPlace(scroller: HTMLElement): StickyScrollPlace | null {
  const rows = scroller.querySelectorAll<HTMLElement>('[data-acp-row]');
  const top = scroller.getBoundingClientRect().top;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle].getBoundingClientRect().bottom <= top + 1) low = middle + 1;
    else high = middle;
  }
  const row = rows[low];
  return row?.dataset.acpRow ? { row: row.dataset.acpRow, offset: top - row.getBoundingClientRect().top } : null;
}

/** The scroll position that shows `place` again, or null when its row is gone. */
function placeTop(scroller: HTMLElement, place: StickyScrollPlace | null | undefined): number | null {
  if (!place) return null;
  const row = scroller.querySelector(`[data-acp-row="${CSS.escape(place.row)}"]`);
  if (!row) return null;
  return scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + place.offset;
}

export function clearStickyScrollMemory(sessionId?: string): void {
  if (sessionId) scrollMemory.delete(sessionId);
  else scrollMemory.clear();
}

export type StickyScrollInput = {
  pinned: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  prevScrollTop: number;
  prevScrollHeight: number;
  userUpIntent: boolean;
  userDownIntent: boolean;
  programmatic: boolean;
  slack?: number;
};

export type StickyScrollTransition = {
  pinned: boolean;
  distanceFromBottom: number;
};

/**
 * Pure state transition for the sticky-bottom scroll state machine.
 *
 * Rules:
 * 1. Explicit upward user intent (wheel up, touch pull down, PageUp/ArrowUp/Home,
 *    or scrollbar drag upward) ALWAYS unlocks immediately (`pinned = false`).
 * 2. While pinned, programmatic bottom-snaps and content growth keep `pinned = true`;
 *    however, any organic upward scroll (scrollTop moved up beyond any content shrinkage)
 *    unlocks immediately.
 * 3. While unpinned, ONLY an explicit downward user scroll reaching within `slack` px
 *    of the bottom re-pins. Content streaming or shrinking up to the reader NEVER steals
 *    or re-pins the scroll position.
 */
export function reduceStickyScroll(input: StickyScrollInput): StickyScrollTransition {
  const slack = input.slack ?? STICKY_BOTTOM_SLACK;
  const maxTop = Math.max(0, input.scrollHeight - input.clientHeight);
  const clampedTop = Math.max(0, Math.min(input.scrollTop, maxTop));
  const distanceFromBottom = Math.max(0, maxTop - clampedTop);

  // Content fits cleanly in viewport — nothing to scroll away from.
  if (maxTop <= 1) {
    return { pinned: true, distanceFromBottom: 0 };
  }

  // Upward user intent always wins immediately.
  if (input.userUpIntent) {
    return { pinned: false, distanceFromBottom };
  }

  if (input.pinned) {
    if (input.programmatic) {
      return { pinned: true, distanceFromBottom };
    }
    const contentShrink = Math.max(0, input.prevScrollHeight - input.scrollHeight);
    const movedUp = clampedTop < input.prevScrollTop - contentShrink - 2;
    if (movedUp && distanceFromBottom > slack) {
      return { pinned: false, distanceFromBottom };
    }
    return { pinned: true, distanceFromBottom };
  }

  // Currently unpinned: re-pin ONLY when the reader actively scrolls back down to bottom.
  if (distanceFromBottom <= slack && input.userDownIntent) {
    return { pinned: true, distanceFromBottom };
  }
  return { pinned: false, distanceFromBottom };
}

/**
 * Checks whether an inner scrollable element inside `boundary` can still consume a
 * vertical wheel gesture in `deltaY`'s direction (so scrolling inside a code block
 * or tool output box never prematurely unlocks the outer timeline).
 */
export function innerScrollableConsumesWheel(
  target: EventTarget | null,
  boundary: HTMLElement,
  deltaY: number,
): boolean {
  if (!deltaY) return false;
  let node: Element | null = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement && node.scrollHeight - node.clientHeight > 1) {
      const style = getComputedStyle(node);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
        if (deltaY < 0 && node.scrollTop > 0) return true;
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
        if (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') {
          return true;
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}

type ReadingAnchor = {
  el: HTMLElement;
  docTop: number;
  scrollTop: number;
  scrollHeight: number;
};

/**
 * Captures the first visible non-tail reading block inside the timeline so that when
 * content below the reading edge (such as the streaming tail) grows while unpinned,
 * any spurious browser scrollTop shift can be cancelled without disturbing genuine
 * scroll anchoring for rows growing above or across the top edge.
 */
function captureReadingAnchor(scroller: HTMLElement, content: HTMLElement | null): ReadingAnchor | null {
  if (scroller.clientHeight <= 0) return null;
  const scrollerRect = scroller.getBoundingClientRect();
  const rows = scroller.querySelectorAll<HTMLElement>('[data-acp-row]');
  const lastRow = content?.lastElementChild ?? null;
  for (const row of rows) {
    if (row === lastRow) continue;
    const rowRect = row.getBoundingClientRect();
    if (rowRect.bottom <= scrollerRect.top + 1) continue;
    if (rowRect.top >= scrollerRect.bottom) break;
    let target: HTMLElement = row;
    if (rowRect.top < scrollerRect.top) {
      const blocks = row.querySelectorAll<HTMLElement>('p, pre, li, blockquote, [data-acp-code]');
      for (const block of blocks) {
        const bRect = block.getBoundingClientRect();
        if (bRect.height > 0 && bRect.top >= scrollerRect.top - 1 && bRect.top < scrollerRect.bottom) {
          target = block;
          break;
        }
      }
    }
    const targetRect = target.getBoundingClientRect();
    return {
      el: target,
      docTop: targetRect.top - scrollerRect.top + scroller.scrollTop,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
    };
  }
  return null;
}

export type UseStickyScrollOptions = {
  sessionId: string;
  active: boolean;
  /** Dependency token that changes whenever new content appends/streams. */
  contentVersion: string | number;
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
};

export type UseStickyScrollResult = {
  pinned: boolean;
  /** Jumps straight to the bottom and re-pins auto-follow. */
  jumpToBottom: () => void;
  /** Explicitly unlocks auto-follow (e.g. when expanding earlier steps or jumping to a search hit). */
  unpin: () => void;
  handlers: {
    onWheel: (event: WheelEvent<HTMLDivElement>) => void;
    onTouchStart: (event: TouchEvent<HTMLDivElement>) => void;
    onTouchMove: (event: TouchEvent<HTMLDivElement>) => void;
    onTouchEnd: () => void;
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
    onScroll: (event: UIEvent<HTMLDivElement>) => void;
  };
};

/**
 * Rock-solid sticky-bottom scroll engine for Desktop Chat ACP.
 *
 * - Auto-follows ONLY while `pinned === true`.
 * - Any upward wheel / touch / keyboard / scrollbar / scrollTop move immediately unlocks.
 * - Filters out decaying residual trackpad/wheel inertia that was already running when
 *   "回到底部" was clicked, while any new gesture or keyboard press breaks out immediately.
 * - While unpinned, NEVER mutates `scrollTop` during streaming or process expand/collapse;
 *   content shrinking up to the reader keeps the viewport unpinned.
 */
export function useStickyScroll({
  sessionId,
  active,
  contentVersion,
  scrollRef,
  contentRef,
}: UseStickyScrollOptions): UseStickyScrollResult {
  const saved = readStickyScrollMemory(sessionId);
  const [pinned, setPinned] = useState<boolean>(saved?.pinned ?? true);
  const pinnedRef = useRef<boolean>(saved?.pinned ?? true);
  const prevTopRef = useRef<number>(saved?.scrollTop ?? 0);
  const prevHeightRef = useRef<number>(0);
  /** Exact scrollTop written by our own bottom-snap; only matching scroll events count as programmatic. */
  const programmaticTargetRef = useRef<number | null>(null);
  const upIntentRef = useRef<boolean>(false);
  const downIntentAtRef = useRef<number>(-Infinity);
  const lastUserInputAtRef = useRef<number>(-Infinity);
  const scrollbarDragRef = useRef<boolean>(false);
  const touchStartYRef = useRef<number | null>(null);
  const activeRestoredRef = useRef<boolean>(false);
  const jumpInertiaRef = useRef(createJumpInertiaState());
  const wheelTickRef = useRef<{ event: globalThis.WheelEvent; ignored: boolean } | null>(null);
  const readingAnchorRef = useRef<ReadingAnchor | null>(null);

  const commitPinned = useCallback((next: boolean) => {
    if (pinnedRef.current === next) return;
    pinnedRef.current = next;
    setPinned(next);
  }, []);

  const guardUnpinnedGrowth = useCallback((scroller: HTMLDivElement): boolean => {
    if (pinnedRef.current || scrollbarDragRef.current || upIntentRef.current) return false;
    if (performance.now() - lastUserInputAtRef.current <= DOWN_INTENT_WINDOW_MS) return false;
    const anchor = readingAnchorRef.current;
    if (!anchor || !anchor.el.isConnected || scroller.scrollHeight <= anchor.scrollHeight) return false;
    const scrollerRect = scroller.getBoundingClientRect();
    const newDocTop = anchor.el.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop;
    // Growth only ever pushes the view down. Standing higher with nothing changed above the place means the
    // reader scrolled up and that scroll event is yet to come: this is the place to hold now.
    if (Math.abs(newDocTop - anchor.docTop) <= 1 && scroller.scrollTop < anchor.scrollTop - 1) {
      readingAnchorRef.current = captureReadingAnchor(scroller, contentRef.current);
      return false;
    }
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const expectedTop = Math.max(0, Math.min(maxTop, anchor.scrollTop + (newDocTop - anchor.docTop)));
    if (Math.abs(scroller.scrollTop - expectedTop) > 1) {
      scroller.scrollTop = expectedTop;
      prevTopRef.current = scroller.scrollTop;
      prevHeightRef.current = scroller.scrollHeight;
      readingAnchorRef.current = {
        ...anchor,
        docTop: newDocTop,
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
      };
      writeStickyScrollMemory(sessionId, { pinned: false, scrollTop: scroller.scrollTop, place: readScrollPlace(scroller) });
      return true;
    }
    readingAnchorRef.current = {
      ...anchor,
      docTop: newDocTop,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
    };
    return false;
  }, [contentRef, sessionId]);

  const snapBottomNow = useCallback((node: HTMLDivElement) => {
    if (node.clientHeight <= 0) return;
    const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
    programmaticTargetRef.current = maxTop;
    readingAnchorRef.current = null;
    node.scrollTop = maxTop;
    prevTopRef.current = node.scrollTop;
    prevHeightRef.current = node.scrollHeight;
    writeStickyScrollMemory(sessionId, { pinned: true, scrollTop: node.scrollTop });
  }, [sessionId]);

  const unpin = useCallback(() => {
    programmaticTargetRef.current = null;
    downIntentAtRef.current = -Infinity;
    upIntentRef.current = false;
    jumpInertiaRef.current = releaseJumpInertia(jumpInertiaRef.current);
    commitPinned(false);
    const node = scrollRef.current;
    if (node && node.clientHeight > 0) {
      prevTopRef.current = node.scrollTop;
      prevHeightRef.current = node.scrollHeight;
      readingAnchorRef.current = captureReadingAnchor(node, contentRef.current);
      writeStickyScrollMemory(sessionId, { pinned: false, scrollTop: node.scrollTop, place: readScrollPlace(node) });
    }
  }, [commitPinned, contentRef, scrollRef, sessionId]);

  const jumpToBottom = useCallback(() => {
    upIntentRef.current = false;
    downIntentAtRef.current = -Infinity;
    scrollbarDragRef.current = false;
    readingAnchorRef.current = null;
    jumpInertiaRef.current = armJumpInertia(jumpInertiaRef.current, performance.now());
    commitPinned(true);
    const node = scrollRef.current;
    if (node && node.clientHeight > 0) {
      snapBottomNow(node);
    } else {
      writeStickyScrollMemory(sessionId, { pinned: true, scrollTop: prevTopRef.current });
    }
  }, [commitPinned, scrollRef, sessionId, snapBottomNow]);

  // Non-passive wheel guard solely to suppress residual momentum inertia that was already
  // decaying when the user clicked "回到底部" (any new gesture passes through immediately).
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return undefined;
    const onNativeWheel = (event: globalThis.WheelEvent) => {
      if (event.deltaY === 0) return;
      if (innerScrollableConsumesWheel(event.target, node, event.deltaY)) return;
      const step = trackJumpInertia(jumpInertiaRef.current, { at: performance.now(), deltaY: event.deltaY });
      jumpInertiaRef.current = step.state;
      wheelTickRef.current = { event, ignored: step.ignored };
      if (step.ignored) {
        event.preventDefault();
      }
    };
    node.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => node.removeEventListener('wheel', onNativeWheel);
  }, [scrollRef]);

  // Clear scrollbar drag on global pointer release.
  useEffect(() => {
    const clearDrag = () => {
      if (!scrollbarDragRef.current) return;
      scrollbarDragRef.current = false;
      const node = scrollRef.current;
      if (!node || node.clientHeight <= 0 || upIntentRef.current) return;
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      if (maxTop - node.scrollTop <= STICKY_BOTTOM_SLACK && performance.now() - downIntentAtRef.current <= DOWN_INTENT_WINDOW_MS) {
        commitPinned(true);
        snapBottomNow(node);
      }
    };
    window.addEventListener('pointerup', clearDrag);
    window.addEventListener('pointercancel', clearDrag);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('pointerup', clearDrag);
      window.removeEventListener('pointercancel', clearDrag);
      window.removeEventListener('blur', clearDrag);
    };
  }, [commitPinned, scrollRef, snapBottomNow]);

  // Restore scroll position on pane activation, and synchronously follow while pinned.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!active || !node) {
      activeRestoredRef.current = false;
      return;
    }
    if (node.clientHeight <= 0) return;

    if (!activeRestoredRef.current) {
      activeRestoredRef.current = true;
      const memory = readStickyScrollMemory(sessionId);
      if (!memory || memory.pinned) {
        commitPinned(true);
        snapBottomNow(node);
      } else {
        commitPinned(false);
        const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
        const restoredTop = Math.max(0, Math.min(placeTop(node, memory.place) ?? memory.scrollTop, maxTop));
        programmaticTargetRef.current = null;
        node.scrollTop = restoredTop;
        prevTopRef.current = node.scrollTop;
        prevHeightRef.current = node.scrollHeight;
        readingAnchorRef.current = captureReadingAnchor(node, contentRef.current);
      }
      return;
    }

    if (pinnedRef.current && !scrollbarDragRef.current && !upIntentRef.current) {
      snapBottomNow(node);
    } else {
      guardUnpinnedGrowth(node);
    }
  }, [active, contentVersion, sessionId, scrollRef, contentRef, commitPinned, snapBottomNow, guardUnpinnedGrowth]);

  // Rows also grow by their own state (a step opens, Markdown finishes loading), which no `contentVersion`
  // announces. Settle that growth in the same turn as the DOM change: a scroll event that comes later is
  // then the reader's own and is never mistaken for a jump the growth caused.
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!active || !scroller || !content || typeof MutationObserver === 'undefined') return undefined;
    const observer = new MutationObserver(() => {
      if (!pinnedRef.current && scroller.clientHeight > 0) guardUnpinnedGrowth(scroller);
    });
    observer.observe(content, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['open', 'hidden'] });
    return () => observer.disconnect();
  }, [active, contentRef, scrollRef, guardUnpinnedGrowth]);

  // Keep pinned to bottom when inner content height grows (streaming Markdown, images, async loads).
  // When unpinned, guard against spurious scrollTop jumps caused by tail growth below the reading edge.
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return undefined;

    const observer = new ResizeObserver(() => {
      if (!active || scroller.clientHeight <= 0) return;
      if (pinnedRef.current && !scrollbarDragRef.current && !upIntentRef.current) {
        snapBottomNow(scroller);
      } else {
        if (!guardUnpinnedGrowth(scroller)) {
          prevTopRef.current = scroller.scrollTop;
          prevHeightRef.current = scroller.scrollHeight;
          readingAnchorRef.current = captureReadingAnchor(scroller, content);
          // Rows that settle to another height (Markdown finishes loading) change what stands at the top
          // edge without a scroll event. Coming back from another view has to show this place, not the last one scrolled to.
          writeStickyScrollMemory(sessionId, { pinned: false, scrollTop: scroller.scrollTop, place: readScrollPlace(scroller) });
        }
      }
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [active, contentRef, scrollRef, sessionId, snapBottomNow, guardUnpinnedGrowth]);

  const onWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    if (event.deltaY === 0) return;
    const recorded = wheelTickRef.current;
    if (recorded && recorded.event === event.nativeEvent && recorded.ignored) return;
    if (innerScrollableConsumesWheel(event.target, event.currentTarget, event.deltaY)) return;

    lastUserInputAtRef.current = performance.now();
    if (event.deltaY < 0) {
      upIntentRef.current = true;
      downIntentAtRef.current = -Infinity;
      programmaticTargetRef.current = null;
      if (pinnedRef.current) {
        commitPinned(false);
        writeStickyScrollMemory(sessionId, { pinned: false, scrollTop: event.currentTarget.scrollTop, place: readScrollPlace(event.currentTarget) });
      }
    } else {
      upIntentRef.current = false;
      downIntentAtRef.current = lastUserInputAtRef.current;
      const node = event.currentTarget;
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      if (!pinnedRef.current && maxTop - node.scrollTop <= STICKY_BOTTOM_SLACK) {
        commitPinned(true);
        snapBottomNow(node);
      }
    }
  }, [commitPinned, sessionId, snapBottomNow]);

  const onTouchStart = useCallback((event: TouchEvent<HTMLDivElement>) => {
    jumpInertiaRef.current = releaseJumpInertia(jumpInertiaRef.current);
    touchStartYRef.current = event.touches[0]?.clientY ?? null;
  }, []);

  const onTouchMove = useCallback((event: TouchEvent<HTMLDivElement>) => {
    const startY = touchStartYRef.current;
    const currentY = event.touches[0]?.clientY;
    if (startY == null || currentY == null) return;
    if (currentY > startY + 2) {
      lastUserInputAtRef.current = performance.now();
      upIntentRef.current = true;
      downIntentAtRef.current = -Infinity;
      programmaticTargetRef.current = null;
      if (pinnedRef.current) commitPinned(false);
    } else if (currentY < startY - 2) {
      const now = performance.now();
      lastUserInputAtRef.current = now;
      upIntentRef.current = false;
      downIntentAtRef.current = now;
    }
  }, [commitPinned]);

  const onTouchEnd = useCallback(() => {
    touchStartYRef.current = null;
  }, []);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home' || (event.key === ' ' && event.shiftKey)) {
      lastUserInputAtRef.current = performance.now();
      jumpInertiaRef.current = releaseJumpInertia(jumpInertiaRef.current);
      upIntentRef.current = true;
      downIntentAtRef.current = -Infinity;
      programmaticTargetRef.current = null;
      if (pinnedRef.current) commitPinned(false);
    } else if (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === 'End' || (event.key === ' ' && !event.shiftKey)) {
      const now = performance.now();
      lastUserInputAtRef.current = now;
      jumpInertiaRef.current = releaseJumpInertia(jumpInertiaRef.current);
      upIntentRef.current = false;
      downIntentAtRef.current = now;
      const node = event.currentTarget;
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      if (!pinnedRef.current && (event.key === 'End' || maxTop - node.scrollTop <= STICKY_BOTTOM_SLACK)) {
        commitPinned(true);
        snapBottomNow(node);
      }
    }
  }, [commitPinned, snapBottomNow]);

  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const nearScrollbar = event.clientX >= rect.right - 22 || event.clientX <= rect.left + 22;
    if (nearScrollbar) {
      lastUserInputAtRef.current = performance.now();
      jumpInertiaRef.current = releaseJumpInertia(jumpInertiaRef.current);
      scrollbarDragRef.current = true;
      programmaticTargetRef.current = null;
    }
  }, []);

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    if (!active || node.clientHeight <= 0) return;

    const now = performance.now();
    const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
    const clampedTop = Math.max(0, Math.min(node.scrollTop, maxTop));

    if (scrollbarDragRef.current) {
      lastUserInputAtRef.current = now;
      const shrink = Math.max(0, prevHeightRef.current - node.scrollHeight);
      if (clampedTop < prevTopRef.current - shrink - 1) {
        upIntentRef.current = true;
        downIntentAtRef.current = -Infinity;
      } else if (clampedTop > prevTopRef.current + 1) {
        upIntentRef.current = false;
        downIntentAtRef.current = now;
      }
    }

    const expected = programmaticTargetRef.current;
    const inertiaProtected = pinnedRef.current && isJumpInertiaActive(jumpInertiaRef.current, now) && !upIntentRef.current;
    const programmatic = inertiaProtected || (expected !== null && Math.abs(clampedTop - expected) <= 4);
    if (expected !== null) programmaticTargetRef.current = null;

    const userDown = now - downIntentAtRef.current <= DOWN_INTENT_WINDOW_MS;
    const next = reduceStickyScroll({
      pinned: pinnedRef.current,
      scrollTop: clampedTop,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
      prevScrollTop: prevTopRef.current,
      prevScrollHeight: prevHeightRef.current,
      userUpIntent: upIntentRef.current,
      userDownIntent: userDown,
      programmatic,
    });

    prevTopRef.current = clampedTop;
    prevHeightRef.current = node.scrollHeight;
    upIntentRef.current = false;

    commitPinned(next.pinned);
    readingAnchorRef.current = next.pinned ? null : captureReadingAnchor(node, contentRef.current);
    writeStickyScrollMemory(sessionId, { pinned: next.pinned, scrollTop: clampedTop, place: next.pinned ? null : readScrollPlace(node) });
  }, [active, commitPinned, contentRef, sessionId]);

  return {
    pinned,
    jumpToBottom,
    unpin,
    handlers: {
      onWheel,
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onKeyDown,
      onPointerDown,
      onScroll,
    },
  };
}

import { useCallback, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';

/**
 * macOS WKWebView fires `compositionend` *before* the confirming `Enter` / `Escape`
 * `keydown` event, with `isComposing === false` and `keyCode === 13`. Tracking a short
 * grace window after `compositionend` prevents confirming an IME candidate from
 * prematurely submitting prompts, closing editors or opening a search result.
 */
const IME_END_GUARD_MS = 60;

export function useImeGuard() {
  const composingRef = useRef(false);
  const endedAtRef = useRef(0);

  const onCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(() => {
    composingRef.current = false;
    endedAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }, []);

  const reset = useCallback(() => {
    composingRef.current = false;
  }, []);

  const isImeEvent = useCallback((event: Pick<ReactKeyboardEvent, 'nativeEvent' | 'key' | 'keyCode'>): boolean => {
    if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229 || event.key === 'Process') {
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Escape') {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (endedAtRef.current > 0 && now - endedAtRef.current < IME_END_GUARD_MS) {
        return true;
      }
    }
    return false;
  }, []);

  return {
    composingRef,
    onCompositionStart,
    onCompositionEnd,
    reset,
    isImeEvent,
  };
}

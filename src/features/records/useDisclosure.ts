import { useEffect, useRef } from 'react';

const FOCUSABLE = 'button:not(:disabled), select:not(:disabled), input:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

/** Dismiss a disclosure panel without trapping focus or changing its native semantics.
 *  Supports Escape-to-close with focus return, ArrowDown from summary into panel controls,
 *  and dismissal by a pointer or the focus going elsewhere, so the panel never covers what is used next.
 *  Pressing text or empty space in the panel (in WKWebView also a button) hands the focus to the
 *  nearest focusable ancestor, such as <main>. That is not leaving the panel: closing there would
 *  take the panel away between the press and its click. */
export function useDisclosure() {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent | KeyboardEvent | FocusEvent) => {
      const panel = ref.current;
      if (!panel?.open) return;
      const inside = event.target instanceof Node && panel.contains(event.target);
      const around = event.target instanceof Node && !inside && event.target.contains(panel);
      if (event instanceof KeyboardEvent) {
        if (event.key === 'ArrowDown' && inside) {
          const summary = panel.querySelector('summary');
          if (document.activeElement === summary) {
            const first = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).find((el) => el !== summary);
            if (first) {
              event.preventDefault();
              first.focus();
            }
          }
          return;
        }
        if (event.key !== 'Escape' || !(inside || around) || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
      } else if (inside || (around && event.type === 'focusin')) return;
      if (event instanceof KeyboardEvent || panel.contains(document.activeElement)) panel.querySelector('summary')?.focus();
      panel.open = false;
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, []);
  return ref;
}

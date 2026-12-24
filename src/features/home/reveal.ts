import { useCallback, useEffect, useRef } from 'react';

/**
 * One request to bring something into view and put the focus on it: a palette choice, a tray repair,
 * a link, or the row an operation just changed. The same rule holds for all of them:
 *
 * - The request clears the search and filters left behind when it arrives, and never again.
 * - It may have to wait for a read. Whatever the user does meanwhile (typing, a key, a click, moving
 *   the focus, scrolling) ends it: nothing is cleared, scrolled or focused afterwards.
 * - It focuses at most once, and also ends when its target is gone, the host changes, a newer request
 *   replaces it or the page is left.
 */
export interface Reveal {
  live(): boolean;
  end(): void;
  /** Ends the request with its one action in the next frame, unless the user acts before that. */
  complete(action: () => void): void;
}

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);
const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const OVERLAY = 'dialog, [role="dialog"], [role="alertdialog"], [role="menu"]';

/** The request under way on this page, whichever component started it. */
let running: Reveal | null = null;

export function beginReveal(): Reveal {
  running?.end();
  const scroller = document.querySelector<HTMLElement>('main.content');
  const place = () => scroller && { top: scroller.scrollTop, height: scroller.scrollHeight, view: scroller.clientHeight };
  // The page may put its own position back while it opens; what counts starts with the first
  // measurement, and is measured again whenever content arrives.
  let last: ReturnType<typeof place> = null;
  const content = new ResizeObserver(() => { last = place(); });
  if (scroller) content.observe(scroller.querySelector(':scope > .content-inner') ?? scroller);
  const events = new AbortController();
  const live = () => !events.signal.aborted;
  const end = () => { events.abort(); content.disconnect(); };
  const on = <K extends keyof WindowEventMap>(type: K, listener: (event: WindowEventMap[K]) => void) => window.addEventListener(type, listener, { capture: true, passive: true, signal: events.signal });
  for (const type of ['pointerdown', 'click', 'wheel', 'touchmove', 'input'] as const) on(type, end);
  // A held key that chose the target keeps repeating; it is not a new decision.
  on('keydown', event => { if (!event.repeat && !MODIFIERS.has(event.key)) end(); });
  // Assistive technology moves the focus without a key or pointer event. The page's own moves are the
  // heading of a new page and what an overlay hands back when it closes.
  const before = document.activeElement;
  // An overlay that is already gone from the page hands back from nowhere, once.
  let handsBack = !!before?.closest(OVERLAY);
  on('focusin', event => {
    const [to, from] = [event.target, event.relatedTarget];
    if (!(to instanceof Element)) return;
    if (!(from instanceof Element)) {
      // From nowhere into a field is someone about to type. The field that had the focus all along only
      // gets it again with the window.
      if (!to.matches(FIELD) || to === before || to.closest(OVERLAY)) return;
      if (handsBack) { handsBack = false; return; }
      end();
      return;
    }
    if (to.matches('h1, main') || to.closest(OVERLAY) || from.closest(OVERLAY)) return;
    end();
  });
  // A dragged scrollbar may only show as a scroll. Content that arrives moves the position as well, but
  // then the height changes with it.
  on('scroll', event => {
    if (event.target !== scroller) return;
    const now = place();
    const moved = !!now && !!last && now.top !== last.top && now.height === last.height && now.view === last.view;
    last = now;
    if (moved) end();
  });
  running = {
    live,
    end,
    complete: action => { requestAnimationFrame(() => { if (live()) { end(); action(); } }); },
  };
  return running;
}

/** Starts requests for one component. A newer one replaces the last, and leaving the page ends it. */
export function useReveal(): () => Reveal {
  const current = useRef<Reveal | null>(null);
  useEffect(() => () => current.current?.end(), []);
  return useCallback(() => {
    current.current = beginReveal();
    return current.current;
  }, []);
}

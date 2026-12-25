import { useLayoutEffect, useRef, type RefObject } from 'react';

/** Without a press, a running apply or something new above the row for this long, the room may go. */
const QUIET_MS = 1500;
/** Pressed on their own these only prepare another key. */
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

/**
 * Holds the row that was pressed last where it is on screen. Something may still grow above it on its
 * own: a quota reading that arrives late, a refresh that reports an error. Without this the row below
 * or above would slide under a second click or tap. It follows no pointer, so touch, mouse and
 * keyboard behave alike; the next press picks another row, a press elsewhere lets go.
 *
 * The page is scrolled by what the row moved. Where it cannot scroll that far, room is added after
 * the list (or before it, when content above shrank at the top of the page). The part of the room that
 * is out of sight goes away at once.
 *
 * Closing the part in sight moves the rows, and a row that moves on its own can be pressed by mistake.
 * So that part never closes by itself: after the quiet time it waits for the next scroll, a press or key
 * outside the list, or the end of the visit. Blank space that stays a little longer is the lesser harm.
 * While `busy` (a configuration is being applied) nothing closes and the quiet time does not run.
 */
export function useRowAnchor(list: RefObject<HTMLElement | null>, row: string, visit: string, busy: boolean) {
  const working = useRef(busy);
  const rest = useRef(() => {});
  const anchor = useRef<{ row: HTMLElement; top: number } | null>(null);
  const hold = useRef(() => {});
  useLayoutEffect(() => {
    const board = list.current;
    const main = document.getElementById('main');
    if (!board || !main) return;
    const top = (node: HTMLElement) => node.getBoundingClientRect().top;
    const end = () => main.scrollHeight - main.clientHeight;
    const room = { above: 0, below: 0 };
    const setAbove = (value: number) => { room.above = Math.max(0, value); board.style.paddingTop = room.above ? `${room.above}px` : ''; };
    const setBelow = (value: number) => { room.below = Math.max(0, value); board.style.marginBottom = room.below ? `${room.below}px` : ''; };
    let quiet = 0;
    let due = false;
    let leaving = false;
    /** Starts the quiet time over. */
    const wait = () => {
      due = false;
      window.clearTimeout(quiet);
      if (!working.current) quiet = window.setTimeout(() => { trim(); due = room.above > 0 || room.below > 0; }, QUIET_MS);
    };
    rest.current = wait;
    // Where the page was when `anchor.top` was taken. A scroll event comes a frame late, so a render
    // right after a scroll finds the difference here first.
    let scroll = main.scrollTop;
    const measured = () => { scroll = main.scrollTop; if (anchor.current) anchor.current.top = top(anchor.current.row); };
    /** Gives back the room that is out of sight: nothing on screen moves. */
    const trim = () => {
      // At the top of the page the room after the list holds nothing.
      if (room.below) setBelow(main.scrollTop < 1 ? 0 : room.below - Math.max(0, Math.floor(end() - main.scrollTop)));
      const over = Math.min(room.above, Math.floor(main.scrollTop));
      if (over > 0) { const at = main.scrollTop; setAbove(room.above - over); main.scrollTop = at - over; }
    };
    hold.current = () => {
      const held = anchor.current;
      if (!held) return;
      if (!held.row.isConnected) { anchor.current = null; return; }
      // A hidden page measures nothing.
      if (!held.row.offsetHeight) return;
      if (Math.abs(top(held.row) - held.top) < 1) { scroll = main.scrollTop; return; }
      // Someone scrolled: the row belongs where that put it. Only a page that became too short to stay
      // where it was is not a scroll.
      const scrolled = main.scrollTop - scroll;
      if (scrolled > 0 || scrolled < 0 && main.scrollTop < end() - 1) held.top -= scrolled;
      let moved = top(held.row) - held.top;
      if (moved > 0 && room.above) { const used = Math.min(room.above, moved); setAbove(room.above - used); moved -= used; }
      if (Math.abs(moved) >= 1) {
        const target = main.scrollTop + moved;
        const missing = target - end();
        if (missing > 0) {
          setBelow(room.below + Math.ceil(missing));
          // A page shorter than the window fills its blank end first and still cannot scroll: that takes more room.
          if (end() < target) { setBelow(room.below + main.clientHeight); setBelow(room.below - Math.max(0, Math.floor(end() - target))); }
        }
        if (missing > 0) wait();
        main.scrollTop = target;
        const left = held.top - top(held.row);
        if (left >= 1) { setAbove(room.above + left); wait(); }
      }
      trim();
      scroll = main.scrollTop;
    };
    const close = () => {
      due = false;
      if (!room.above && !room.below) return;
      setAbove(0);
      setBelow(0);
      measured();
    };
    const press = (event: Event) => {
      const inside = event.target instanceof Element && board.contains(event.target);
      const pressed = inside ? (event.target as Element).closest<HTMLElement>(row) : null;
      anchor.current = pressed ? { row: pressed, top: top(pressed) } : null;
      scroll = main.scrollTop;
      const alone = event instanceof KeyboardEvent && MODIFIERS.has(event.key);
      if (inside || alone || !due) { wait(); return; }
      // What was pressed keeps its place until the press is over; then the room closes.
      window.clearTimeout(quiet);
      leaving = true;
      if (event instanceof KeyboardEvent) window.setTimeout(leave);
    };
    const leave = () => {
      if (!leaving) return;
      leaving = false;
      if (working.current) wait(); else close();
    };
    const released = () => { if (leaving) window.setTimeout(leave); };
    // The user moves the page; a new window size lays everything out again.
    const scrolled = () => {
      const by = main.scrollTop - scroll;
      // Neither what `hold` scrolled itself nor a page that became too short is the user's scroll.
      const user = by >= 1 || by <= -1 && main.scrollTop < end() - 1;
      trim();
      measured();
      if (user && due && !working.current) close();
    };
    // A page that cannot scroll says nothing about the attempt.
    const wheel = () => { if (due && !working.current && end() < 1) close(); };
    const release = () => { anchor.current = null; };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('keydown', press, true);
    document.addEventListener('pointerup', released, true);
    document.addEventListener('pointercancel', released, true);
    main.addEventListener('wheel', wheel, { passive: true });
    main.addEventListener('touchmove', wheel, { passive: true });
    main.addEventListener('scroll', scrolled, { passive: true });
    window.addEventListener('resize', release);
    const observer = new ResizeObserver(() => hold.current());
    observer.observe(board);
    for (const node of board.querySelectorAll('[role="list"]')) observer.observe(node);
    return () => {
      window.clearTimeout(quiet);
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('keydown', press, true);
      document.removeEventListener('pointerup', released, true);
      document.removeEventListener('pointercancel', released, true);
      main.removeEventListener('wheel', wheel);
      main.removeEventListener('touchmove', wheel);
      main.removeEventListener('scroll', scrolled);
      window.removeEventListener('resize', release);
      observer.disconnect();
      hold.current = () => {};
      rest.current = () => {};
      anchor.current = null;
      setAbove(0);
      setBelow(0);
    };
  }, [list, row, visit]);
  useLayoutEffect(() => {
    if (working.current === busy) return;
    working.current = busy;
    rest.current();
  }, [busy]);
  useLayoutEffect(() => { hold.current(); });
}

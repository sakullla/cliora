import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';

/** Movement before a touch is a scroll and not a tap. */
const SLOP_PX = 6;
/** Speed kept per millisecond after the finger is gone, and the speed that ends the glide. */
const GLIDE_DECAY = 0.997;
const GLIDE_STOP = 0.04;
/** A finger that rested this long before it left does not throw the page. */
const REST_MS = 80;
/** Wheel reports waiting for the desktop. More would go on scrolling long after the finger stopped. */
const MAX_WAITING_REPORTS = 12;

/**
 * Scrolls the terminal with a finger: xterm itself listens to the wheel only.
 *
 * A drag moves the page around the terminal first, because the grid of the desktop can be taller than
 * the phone, and then the lines that scrolled away. A tool that reads the mouse scrolls its own content,
 * so it gets wheel reports through `sendReports`, when this phone may write.
 * Dragging sideways stays with the browser (`touch-action: pan-x`).
 */
export function useTerminalTouchScroll(
  viewport: RefObject<HTMLElement | null>,
  terminal: RefObject<Terminal | null>,
  sendReports: ((data: string) => Promise<unknown>) | null,
) {
  const [away, setAway] = useState(false);
  const send = useRef(sendReports);
  send.current = sendReports;
  const stopGlide = useRef(() => {});

  useEffect(() => {
    const page = viewport.current;
    const term = terminal.current;
    if (!page || !term) return;

    const checkAway = () => {
      const { viewportY, baseY } = term.buffer.active;
      setAway(viewportY < baseY);
    };
    const parsed = term.onWriteParsed(checkAway);
    const scrolled = term.onScroll(checkAway);

    let last: { x: number; y: number; time: number } | null = null;
    let scrolling = false;
    let speed = 0;
    let glide = 0;
    /** Pixels that do not make a whole line yet. */
    let rest = 0;

    let waiting = 0;
    let sending = false;
    let point = { x: 0, y: 0 };

    const toolScrolls = () => {
      const mode = term.modes.mouseTrackingMode;
      return mode === 'vt200' || mode === 'drag' || mode === 'any';
    };

    /** xterm knows the mouse encoding of the tool: let it write the reports, and only then accept input. */
    const wheelReports = (steps: number): string => {
      const target = term.element?.querySelector('.xterm-screen');
      if (!target) return '';
      let data = '';
      const input = term.onData((part) => { data += part; });
      term.options.disableStdin = false;
      try {
        for (let n = 0; n < Math.abs(steps); n += 1) {
          target.dispatchEvent(new WheelEvent('wheel', {
            deltaY: Math.sign(steps), deltaMode: WheelEvent.DOM_DELTA_LINE,
            clientX: point.x, clientY: point.y, bubbles: true, cancelable: true,
          }));
        }
      } finally {
        term.options.disableStdin = true;
        input.dispose();
      }
      return data;
    };

    const flushReports = async () => {
      if (sending) return;
      sending = true;
      while (waiting !== 0 && send.current && toolScrolls()) {
        const data = wheelReports(waiting);
        waiting = 0;
        // A lost report costs a line of scrolling. The next drag sends new ones.
        if (data) await send.current(data).catch(() => undefined);
      }
      waiting = 0;
      sending = false;
    };

    const scrollLines = (pixels: number): number => {
      const screen = term.element?.querySelector('.xterm-screen');
      const height = (screen?.clientHeight ?? 0) / term.rows;
      if (!height) return 0;
      rest += pixels;
      const lines = Math.trunc(rest / height);
      rest -= lines * height;
      if (lines === 0) return 0;
      if (toolScrolls() && send.current) {
        waiting = Math.max(-MAX_WAITING_REPORTS, Math.min(MAX_WAITING_REPORTS, waiting + lines));
        void flushReports();
        return lines;
      }
      const before = term.buffer.active.viewportY;
      term.scrollLines(lines);
      checkAway();
      return term.buffer.active.viewportY - before;
    };

    const scrollPage = (pixels: number): number => {
      const before = page.scrollTop;
      page.scrollTop = before + pixels;
      return pixels - (page.scrollTop - before);
    };

    /** Positive pixels go towards the newest line. Returns whether there may be more to show. */
    const scrollBy = (pixels: number): boolean => {
      if (pixels < 0) {
        const left = scrollPage(pixels);
        if (Math.abs(left) < 1) return true;
        scrollLines(left);
        return toolScrolls() || term.buffer.active.viewportY > 0;
      }
      const { viewportY, baseY } = term.buffer.active;
      if (viewportY < baseY || (toolScrolls() && send.current)) {
        scrollLines(pixels);
        // The grid may be taller than the phone, and the tool cannot show what lies below the edge.
        if (toolScrolls()) scrollPage(pixels);
        return true;
      }
      return Math.abs(scrollPage(pixels)) < 1;
    };

    const stop = () => {
      cancelAnimationFrame(glide);
      glide = 0;
    };
    stopGlide.current = stop;

    const onStart = (event: TouchEvent) => {
      stop();
      scrolling = false;
      speed = 0;
      rest = 0;
      const touch = event.touches[0];
      last = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, time: event.timeStamp } : null;
    };

    const onMove = (event: TouchEvent) => {
      if (!last || event.touches.length !== 1) return;
      const { clientX: x, clientY: y } = event.touches[0];
      const down = y - last.y;
      if (!scrolling) {
        if (Math.abs(x - last.x) > SLOP_PX && Math.abs(x - last.x) > Math.abs(down)) {
          last = null;
          return;
        }
        if (Math.abs(down) < SLOP_PX) return;
        scrolling = true;
      }
      const time = Math.max(1, event.timeStamp - last.time);
      speed = 0.6 * (-down / time) + 0.4 * speed;
      point = { x, y };
      last = { x, y, time: event.timeStamp };
      scrollBy(-down);
    };

    const onEnd = (event: TouchEvent) => {
      const rested = !last || event.timeStamp - last.time > REST_MS;
      last = null;
      // Reports travel to the desktop: a glide would keep scrolling the tool after the finger left.
      if (!scrolling || rested || event.type === 'touchcancel' || toolScrolls()) return;
      let before = performance.now();
      const step = (now: number) => {
        const time = Math.max(0, now - before);
        before = now;
        const more = scrollBy(speed * time);
        speed *= GLIDE_DECAY ** time;
        glide = more && Math.abs(speed) > GLIDE_STOP ? requestAnimationFrame(step) : 0;
      };
      glide = requestAnimationFrame(step);
    };

    page.addEventListener('touchstart', onStart, { passive: true });
    page.addEventListener('touchmove', onMove, { passive: true });
    page.addEventListener('touchend', onEnd, { passive: true });
    page.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      stop();
      parsed.dispose();
      scrolled.dispose();
      page.removeEventListener('touchstart', onStart);
      page.removeEventListener('touchmove', onMove);
      page.removeEventListener('touchend', onEnd);
      page.removeEventListener('touchcancel', onEnd);
    };
  }, [viewport, terminal]);

  const toLatest = useCallback(() => {
    // The button lies outside the terminal, so its tap has not ended a glide.
    stopGlide.current();
    terminal.current?.scrollToBottom();
    const page = viewport.current;
    if (page) page.scrollTop = page.scrollHeight;
    setAway(false);
  }, [terminal, viewport]);

  return { away, toLatest };
}

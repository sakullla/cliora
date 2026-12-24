/**
 * Keeps scrolling inside a modal surface. `overscroll-behavior: contain` only covers a scroll
 * box that really overflows; the header, footer, backdrop and short lists need the wheel itself
 * to be refused, because it would otherwise look for something to scroll behind the dialog.
 */

type WheelIntent = Pick<WheelEvent, 'deltaX' | 'deltaY' | 'shiftKey'>;

/**
 * Whether a scroll box between `target` and `boundary` (inclusive) can still move the way the
 * wheel points. The dominant axis decides, so the sideways drift of a vertical trackpad swipe
 * does not count as a horizontal scroll.
 */
export function canScrollWithin(target: EventTarget | null, boundary: HTMLElement, intent: WheelIntent): boolean {
  const sideways = Math.abs(intent.deltaX) > Math.abs(intent.deltaY) || (intent.shiftKey && !intent.deltaX);
  const delta = sideways ? intent.deltaX || intent.deltaY : intent.deltaY;
  if (!delta) return false;
  let node = target as (Node & Partial<HTMLElement>) | null;
  while (node) {
    if (node.nodeType === 1) {
      const element = node as HTMLElement;
      const room = sideways ? element.scrollWidth - element.clientWidth : element.scrollHeight - element.clientHeight;
      if (room >= 1) {
        const style = getComputedStyle(element);
        const overflow = sideways ? style.overflowX : style.overflowY;
        if (overflow === 'auto' || overflow === 'scroll') {
          const offset = sideways ? element.scrollLeft : element.scrollTop;
          if (delta < 0 ? offset > 0 : offset < room - 1) return true;
          const overscroll = sideways ? style.overscrollBehaviorX : style.overscrollBehaviorY;
          if (overscroll === 'contain' || overscroll === 'none') return false;
        }
      }
    }
    if (node === boundary) return false;
    node = node.parentNode as typeof node;
  }
  return false;
}

/**
 * Guards one open modal surface and returns the release. Attach it to the `<dialog>` (whose
 * backdrop reports the dialog as its target) or to a full-window overlay.
 *
 * The event also stops here: a dialog can sit inside a conversation in the DOM, or in React
 * through a portal, and wheel listeners there would scroll or stop following the page behind it.
 * An observer that must see every wheel has to listen in the capture phase.
 */
export function containDialogScroll(surface: HTMLElement): () => void {
  const onWheel = (event: WheelEvent) => {
    event.stopPropagation();
    // Ctrl+wheel is how browsers report a pinch; zooming is not scrolling.
    if (event.ctrlKey || event.defaultPrevented || !event.cancelable) return;
    if (!canScrollWithin(event.target, surface, event)) event.preventDefault();
  };
  // Chromium only lets a wheel be refused where a blocking listener covers the point, and a
  // dialog's own listener does not cover its ::backdrop. One on the document covers the window.
  const page = surface.ownerDocument;
  const coverBackdrop = () => {};
  surface.addEventListener('wheel', onWheel, { passive: false });
  page.addEventListener('wheel', coverBackdrop, { passive: false });
  return () => {
    surface.removeEventListener('wheel', onWheel);
    page.removeEventListener('wheel', coverBackdrop);
  };
}

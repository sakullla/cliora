/** A plain mouse wheel can move a single horizontal strip. Hand scrolling
 * back at either edge, and leave trackpads, zoom and Shift+wheel alone. */
export function scrollStripWithWheel(strip: HTMLElement, event: WheelEvent) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey
    || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || strip.scrollWidth <= strip.clientWidth) return;
  const from = strip.scrollLeft;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
  strip.scrollLeft += event.deltaY * unit;
  if (strip.scrollLeft !== from) event.preventDefault();
}

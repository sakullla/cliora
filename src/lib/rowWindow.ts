/**
 * The rows of a fixed-height list worth rendering: those in view plus `overscan` on each side.
 * `offsets` holds the top of every row in ascending order; `end` is exclusive.
 */
export function rowWindow(offsets: readonly number[], scrollTop: number, viewport: number, overscan: number): { start: number; end: number } {
  /** Index of the first row whose top is at or past `y`. */
  const firstAt = (y: number) => {
    let low = 0;
    let high = offsets.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (offsets[middle] < y) low = middle + 1; else high = middle;
    }
    return low;
  };
  // The row that starts at or above the top edge is the first one visible.
  let first = firstAt(scrollTop);
  if (first > 0 && offsets[first] !== scrollTop) first -= 1;
  return { start: Math.max(0, first - overscan), end: Math.min(offsets.length, firstAt(scrollTop + viewport) + overscan) };
}

/**
 * Dynamic-height prefix-sum index for virtualized long conversations (thousands of turns).
 * Maintains estimated + measured block heights in Float64Arrays with O(log N) scroll-offset lookup.
 */

export type VirtualRange = {
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  totalHeight: number;
};

export class BlockHeightIndex {
  readonly count: number;
  private heights: Float64Array;
  private offsets: Float64Array;
  private dirtyFrom: number;

  constructor(initialHeights: readonly number[]) {
    this.count = initialHeights.length;
    this.heights = new Float64Array(this.count);
    this.offsets = new Float64Array(this.count + 1);
    let acc = 0;
    for (let i = 0; i < this.count; i++) {
      const h = Math.max(1, initialHeights[i] || 1);
      this.heights[i] = h;
      this.offsets[i] = acc;
      acc += h;
    }
    this.offsets[this.count] = acc;
    this.dirtyFrom = this.count;
  }

  private ensureOffsets() {
    if (this.dirtyFrom >= this.count) return;
    let acc = this.offsets[this.dirtyFrom];
    for (let i = this.dirtyFrom; i < this.count; i++) {
      this.offsets[i] = acc;
      acc += this.heights[i];
    }
    this.offsets[this.count] = acc;
    this.dirtyFrom = this.count;
  }

  get totalHeight(): number {
    this.ensureOffsets();
    return this.offsets[this.count];
  }

  heightOf(index: number): number {
    if (index < 0 || index >= this.count) return 0;
    return this.heights[index];
  }

  offsetOf(index: number): number {
    if (index <= 0) return 0;
    this.ensureOffsets();
    if (index >= this.count) return this.offsets[this.count];
    return this.offsets[index];
  }

  /** Updates a measured block height and returns the delta (0 when unchanged within tolerance). */
  setHeight(index: number, nextHeight: number): number {
    if (index < 0 || index >= this.count) return 0;
    const clamped = Math.max(1, Math.round(nextHeight * 2) / 2);
    const prev = this.heights[index];
    if (Math.abs(clamped - prev) < 0.5) return 0;
    this.heights[index] = clamped;
    if (index < this.dirtyFrom) this.dirtyFrom = index;
    return clamped - prev;
  }

  /** Binary search for the first block whose bottom edge is strictly greater than `offset`. */
  indexAtOffset(offset: number): number {
    if (this.count === 0) return 0;
    this.ensureOffsets();
    if (offset <= 0) return 0;
    const total = this.offsets[this.count];
    if (offset >= total) return this.count - 1;
    let lo = 0;
    let hi = this.count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.offsets[mid + 1] <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Computes the visible block index range plus overscan pixels above and below the viewport. */
  rangeForViewport(scrollTop: number, viewportHeight: number, overscanPx = 1000, pinnedIndex = -1): VirtualRange {
    if (this.count === 0) {
      return { start: 0, end: -1, topPad: 0, bottomPad: 0, totalHeight: 0 };
    }
    this.ensureOffsets();
    const totalHeight = this.offsets[this.count];
    const minOffset = Math.max(0, scrollTop - overscanPx);
    const maxOffset = Math.min(totalHeight, scrollTop + Math.max(200, viewportHeight) + overscanPx);
    let start = this.indexAtOffset(minOffset);
    let end = this.indexAtOffset(maxOffset);
    if (pinnedIndex >= 0 && pinnedIndex < this.count) {
      if (pinnedIndex < start) start = pinnedIndex;
      if (pinnedIndex > end) end = pinnedIndex;
    }
    const topPad = this.offsets[start];
    const bottomPad = Math.max(0, totalHeight - this.offsets[end + 1]);
    return { start, end, topPad, bottomPad, totalHeight };
  }
}

/**
 * Parses a user's outline filter query to detect direct `#123` / `123` turn jumps.
 * Returns the 1-based turn number if the query is a valid turn reference within `1..total`, else null.
 */
export function parseTurnJump(query: string, total: number): number | null {
  if (total <= 0) return null;
  const trimmed = query.trim();
  const match = /^#?\s*(\d+)$/.exec(trimmed);
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  if (!Number.isFinite(n) || n < 1 || n > total) return null;
  return n;
}

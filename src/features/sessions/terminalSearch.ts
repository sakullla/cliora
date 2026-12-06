export type TerminalMatchSpan = {
  /** Absolute 0-based row in the terminal buffer. */
  row: number;
  /** Starting 0-based cell column on `row`. */
  col: number;
  /** Width in terminal cells on `row`. */
  length: number;
};

export type TerminalMatch = {
  /** Starting 0-based row in the terminal buffer. */
  row: number;
  /** Starting 0-based cell column on `row`. */
  col: number;
  /** Linear cell span compatible with xterm's `Terminal.select(col, row, length)`. */
  length: number;
  /** Per-row physical spans for highlighting wrapped matches. */
  spans: TerminalMatchSpan[];
};

export type SearchableBufferCell = {
  getChars(): string;
  getWidth(): number;
};

export type SearchableBufferLine<TCell extends SearchableBufferCell = SearchableBufferCell> = {
  readonly isWrapped: boolean;
  readonly length?: number;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
  getCell?: (x: number, cell?: TCell) => TCell | undefined;
};

export type SearchableBuffer<TCell extends SearchableBufferCell = SearchableBufferCell> = {
  readonly length: number;
  getLine(y: number): SearchableBufferLine<TCell> | undefined;
  getNullCell?: () => TCell;
};

export type ScrollbarMatchMark = {
  /** 0..1 vertical position along the scrollbar track. */
  ratio: number;
  active: boolean;
};

const MAX_WRAPPED_ROWS = 256;
export const MIN_SCROLLBAR_THUMB_PX = 32;

type PhysicalRowText = {
  row: number;
  text: string;
  cols: number[];
  ends: number[];
};

function readPhysicalRow<TCell extends SearchableBufferCell>(
  line: SearchableBufferLine<TCell>,
  row: number,
  isLastRow: boolean,
  colsHint: number | undefined,
  nullCell: TCell | undefined,
): PhysicalRowText {
  if (typeof line.getCell === 'function') {
    const limit = colsHint ?? line.length ?? 0;
    let text = '';
    const cols: number[] = [];
    const ends: number[] = [];
    let contentLength = 0;
    for (let col = 0; col < limit;) {
      const value = line.getCell(col, nullCell);
      const chars = value?.getChars() ?? '';
      const rawWidth = value?.getWidth();
      if (rawWidth === 0) {
        col += 1;
        continue;
      }
      const width = rawWidth && rawWidth > 0 ? rawWidth : 1;
      const chunk = chars || ' ';
      for (const ch of chunk) {
        text += ch;
        for (let i = 0; i < ch.length; i += 1) {
          cols.push(col);
          ends.push(col + width);
        }
      }
      if (chars) contentLength = text.length;
      col += width;
    }
    let finalLength = contentLength;
    if (isLastRow) {
      while (finalLength > 0 && text[finalLength - 1] === ' ') finalLength -= 1;
    }
    if (finalLength !== text.length) {
      text = text.slice(0, finalLength);
      cols.length = finalLength;
      ends.length = finalLength;
    }
    return { row, text, cols, ends };
  }

  const text = line.translateToString(isLastRow);
  const cols: number[] = new Array(text.length);
  const ends: number[] = new Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    cols[i] = i;
    ends[i] = i + 1;
  }
  return { row, text, cols, ends };
}

/**
 * Search a terminal buffer across `isWrapped` soft-wrapped lines.
 * Returns matches with both compatibility fields (`row`, `col`, `length`) and
 * per-physical-row `spans` so wrapped matches can be accurately selected and decorated.
 */
export function findBufferMatches<TCell extends SearchableBufferCell = SearchableBufferCell>(
  buffer: SearchableBuffer<TCell>,
  query: string,
  options: { caseSensitive?: boolean; cols?: number } = {},
): TerminalMatch[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const caseSensitive = options.caseSensitive ?? false;
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  if (!needle) return [];

  const found: TerminalMatch[] = [];
  const nullCell = buffer.getNullCell?.();
  const colsHint = options.cols;

  for (let startRow = 0; startRow < buffer.length;) {
    const firstLine = buffer.getLine(startRow);
    if (!firstLine) {
      startRow += 1;
      continue;
    }
    const groupLines: Array<{ row: number; line: SearchableBufferLine<TCell> }> = [{ row: startRow, line: firstLine }];
    let endRow = startRow + 1;
    while (endRow < buffer.length && groupLines.length < MAX_WRAPPED_ROWS) {
      const next = buffer.getLine(endRow);
      if (!next?.isWrapped) break;
      groupLines.push({ row: endRow, line: next });
      endRow += 1;
    }
    startRow = endRow;

    let logicalText = '';
    const charRows: number[] = [];
    const charCols: number[] = [];
    const charEnds: number[] = [];

    for (let i = 0; i < groupLines.length; i += 1) {
      const entry = groupLines[i];
      const physical = readPhysicalRow(entry.line, entry.row, i === groupLines.length - 1, colsHint, nullCell);
      if (!physical.text) continue;
      logicalText += physical.text;
      for (let j = 0; j < physical.text.length; j += 1) {
        charRows.push(physical.row);
        charCols.push(physical.cols[j]);
        charEnds.push(physical.ends[j]);
      }
    }

    if (!logicalText) continue;
    const haystack = caseSensitive ? logicalText : logicalText.toLowerCase();
    // Map lowercase string positions back if Unicode case folding alters code-unit length.
    const sameLength = haystack.length === logicalText.length;
    let searchFrom = 0;
    while (searchFrom <= haystack.length - needle.length) {
      const hitStart = haystack.indexOf(needle, searchFrom);
      if (hitStart < 0) break;
      const hitEnd = hitStart + needle.length;
      const clampedStart = sameLength
        ? hitStart
        : Math.min(charRows.length - 1, Math.floor((hitStart / Math.max(1, haystack.length)) * charRows.length));
      const clampedEnd = sameLength
        ? Math.min(charRows.length, hitEnd)
        : Math.min(charRows.length, Math.max(clampedStart + 1, Math.ceil((hitEnd / Math.max(1, haystack.length)) * charRows.length)));

      const spans: TerminalMatchSpan[] = [];
      for (let pos = clampedStart; pos < clampedEnd; pos += 1) {
        const row = charRows[pos];
        const col = charCols[pos];
        const end = charEnds[pos];
        const prev = spans[spans.length - 1];
        if (prev && prev.row === row) {
          prev.length = Math.max(prev.length, end - prev.col);
        } else {
          spans.push({ row, col, length: Math.max(1, end - col) });
        }
      }
      if (spans.length) {
        const first = spans[0];
        const last = spans[spans.length - 1];
        const linearLength = spans.length === 1
          ? first.length
          : colsHint && colsHint > 0
            ? Math.max(1, (last.row - first.row) * colsHint + (last.col + last.length) - first.col)
            : spans.reduce((sum, span) => sum + span.length, 0);
        found.push({
          row: first.row,
          col: first.col,
          length: linearLength,
          spans,
        });
      }
      searchFrom = hitStart + Math.max(1, needle.length);
    }
  }

  return found;
}

/**
 * Project buffer matches onto normalized [0..1] scrollbar tick positions.
 * Coalesces dense non-active hits into at most `maxMarks` buckets while always
 * preserving the active match tick as a distinct mark.
 */
export function computeScrollbarMatchMarks(
  matches: readonly TerminalMatch[],
  activeIndex: number,
  totalRows: number,
  maxMarks = 160,
): ScrollbarMatchMark[] {
  if (!matches.length || totalRows <= 0) return [];
  const denominator = Math.max(1, totalRows - 1);
  const clampRatio = (row: number) => Math.max(0, Math.min(1, row / denominator));
  const buckets = new Map<number, number>();
  let activeRatio: number | null = null;
  const slots = Math.max(1, maxMarks);

  for (let i = 0; i < matches.length; i += 1) {
    const ratio = clampRatio(matches[i].row);
    if (i === activeIndex) {
      activeRatio = ratio;
      continue;
    }
    const bucket = Math.round(ratio * slots);
    if (!buckets.has(bucket)) buckets.set(bucket, ratio);
  }

  const marks: ScrollbarMatchMark[] = [...buckets.values()].map((ratio) => ({ ratio, active: false }));
  if (activeRatio !== null) marks.push({ ratio: activeRatio, active: true });
  return marks;
}

/** Compute custom terminal scrollbar thumb geometry aligned to track height and minimum thumb size. */
export function computeScrollbarThumb({
  trackHeight,
  rows,
  baseY,
  viewportY,
  minThumbHeight = MIN_SCROLLBAR_THUMB_PX,
}: {
  trackHeight: number;
  rows: number;
  baseY: number;
  viewportY: number;
  minThumbHeight?: number;
}): { ratio: number; thumbHeight: number; thumbTop: number; scrollableTrack: number } {
  const safeTrack = Math.max(0, trackHeight);
  const ratio = baseY > 0 ? Math.max(0, Math.min(1, viewportY / baseY)) : 0;
  const proportional = (rows / Math.max(1, baseY + rows)) * safeTrack;
  const thumbHeight = Math.min(safeTrack, Math.max(minThumbHeight, proportional));
  const scrollableTrack = Math.max(0, safeTrack - thumbHeight);
  const thumbTop = scrollableTrack * ratio;
  return { ratio, thumbHeight, thumbTop, scrollableTrack };
}

/**
 * Compute target buffer line from a pointer Y coordinate during scrollbar dragging,
 * preserving the pointer's grab offset inside the thumb so dragging never jumps.
 */
export function computeScrollbarScrollLine({
  clientY,
  trackTop,
  trackHeight,
  thumbHeight,
  grabOffsetY,
  total,
}: {
  clientY: number;
  trackTop: number;
  trackHeight: number;
  thumbHeight: number;
  grabOffsetY: number;
  total: number;
}): number {
  if (total <= 0) return 0;
  const scrollableTrack = Math.max(1, trackHeight - thumbHeight);
  const ratio = Math.max(0, Math.min(1, (clientY - trackTop - grabOffsetY) / scrollableTrack));
  return Math.round(ratio * total);
}

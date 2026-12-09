import type {
  NumberedDiffRow,
  NumberedDiffSkipRow,
  SplitDiffRow,
} from '../../../lib/textDiff';

/** Contiguous block of changed (`delete`/`insert`) rows in unified diff display order. */
export type DiffHunk = {
  /** 0-based hunk ordinal in document order. */
  index: number;
  /** 0-based inclusive start row index in `displayRows`. */
  startRowIndex: number;
  /** 0-based inclusive end row index in `displayRows`. */
  endRowIndex: number;
  /** First non-null line number in the hunk (prefers `newLine`, falls back to `oldLine`). */
  firstLine: number | null;
  /** Count of inserted lines inside this hunk. */
  added: number;
  /** Count of deleted lines inside this hunk. */
  removed: number;
};

export type SplitHunkRowMap = {
  /** Maps the first split row index of each rendered hunk to its 0-based hunk index. */
  startByRow: Map<number, number>;
  /** Maps the last split row index of each rendered hunk to its 0-based hunk index. */
  endByRow: Map<number, number>;
  /** Maps every split row index belonging to a rendered hunk to its 0-based hunk index. */
  hunkByRow: Map<number, number>;
};

function isChangedRow(row: NumberedDiffRow): boolean {
  return row.kind === 'delete' || row.kind === 'insert';
}

function isChangedSplitRow<S extends NumberedDiffSkipRow>(row: SplitDiffRow<S>): boolean {
  return row.kind === 'pair' && (row.left?.kind === 'delete' || row.right?.kind === 'insert');
}

/**
 * Extracts all contiguous change hunks (maximal runs of `delete`/`insert` rows)
 * from unified numbered diff display rows.
 */
export function extractDiffHunks(rows: readonly NumberedDiffRow[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let i = 0;

  while (i < rows.length) {
    if (!isChangedRow(rows[i])) {
      i += 1;
      continue;
    }

    const startRowIndex = i;
    let added = 0;
    let removed = 0;
    let firstLine: number | null = null;

    while (i < rows.length) {
      const row = rows[i];
      if (row.kind === 'insert') {
        added += 1;
        if (firstLine === null) firstLine = row.newLine ?? row.oldLine ?? null;
        i += 1;
      } else if (row.kind === 'delete') {
        removed += 1;
        if (firstLine === null) firstLine = row.newLine ?? row.oldLine ?? null;
        i += 1;
      } else {
        break;
      }
    }

    hunks.push({
      index: hunks.length,
      startRowIndex,
      endRowIndex: i - 1,
      firstLine,
      added,
      removed,
    });
  }

  return hunks;
}

/**
 * Maps a unified-view `DiffHunk` to its starting row index in `splitRows`
 * (built via `buildSplitDiffRows` from `displayRows` or a prefix slice of it).
 * Returns `-1` when the hunk lies outside `splitRows` or inputs are invalid.
 */
export function findSplitRowIndexForHunk<S extends NumberedDiffSkipRow = NumberedDiffSkipRow>(
  splitRows: readonly SplitDiffRow<S>[],
  displayRows: readonly NumberedDiffRow[],
  hunk: Pick<DiffHunk, 'startRowIndex'>,
): number {
  if (!splitRows.length || !displayRows.length) return -1;
  if (hunk.startRowIndex < 0 || hunk.startRowIndex >= displayRows.length) return -1;
  if (!isChangedRow(displayRows[hunk.startRowIndex])) return -1;

  let splitIndex = 0;
  let i = 0;

  while (i < hunk.startRowIndex) {
    const row = displayRows[i];
    if (row.kind === 'skip' || row.kind === 'equal') {
      splitIndex += 1;
      i += 1;
      continue;
    }

    let deletes = 0;
    let inserts = 0;
    while (i < hunk.startRowIndex && isChangedRow(displayRows[i])) {
      if (displayRows[i].kind === 'delete') deletes += 1;
      else inserts += 1;
      i += 1;
    }
    splitIndex += Math.max(deletes, inserts);
  }

  return splitIndex < splitRows.length ? splitIndex : -1;
}

/**
 * Builds O(N) lookup maps linking rendered `splitRows` indices to their 0-based hunk index,
 * start row, and end row so Split view can anchor scroll targets and highlight entire hunks.
 */
export function buildSplitHunkRowMap<S extends NumberedDiffSkipRow = NumberedDiffSkipRow>(
  splitRows: readonly SplitDiffRow<S>[],
): SplitHunkRowMap {
  const startByRow = new Map<number, number>();
  const endByRow = new Map<number, number>();
  const hunkByRow = new Map<number, number>();

  let hunkIndex = 0;
  let i = 0;

  while (i < splitRows.length) {
    if (!isChangedSplitRow(splitRows[i])) {
      i += 1;
      continue;
    }

    const start = i;
    while (i < splitRows.length && isChangedSplitRow(splitRows[i])) {
      hunkByRow.set(i, hunkIndex);
      i += 1;
    }
    startByRow.set(start, hunkIndex);
    endByRow.set(i - 1, hunkIndex);
    hunkIndex += 1;
  }

  return { startByRow, endByRow, hunkByRow };
}

/**
 * Computes the minimum expanded row limit (aligned to `rowStep` multiples, never shrinking
 * below `currentLimit`) needed so `hunk.startRowIndex` is rendered inside `displayRows.slice(0, limit)`.
 */
export function computeRowLimitForHunk(
  hunk: Pick<DiffHunk, 'startRowIndex'>,
  currentLimit: number,
  rowStep = 400,
): number {
  const step = Math.max(1, Math.floor(rowStep));
  const safeCurrent = Math.max(0, Math.floor(currentLimit));
  if (hunk.startRowIndex < safeCurrent) return safeCurrent;
  const needed = Math.ceil((hunk.startRowIndex + 1) / step) * step;
  return Math.max(safeCurrent, needed);
}

/**
 * Steps the active hunk index forward (`+1`) or backward (`-1`) with wrap-around.
 */
export function stepHunkIndex(currentIndex: number, total: number, delta: -1 | 1): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) {
    return delta > 0 ? 0 : total - 1;
  }
  return (currentIndex + delta + total) % total;
}

import {
  buildNumberedDiffRows,
  type NumberedDiffRow,
  type NumberedDiffSkipRow,
  type SplitDiffRow,
} from '../../../lib/textDiff.ts';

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

/** A hunk with the line ranges the host's `acp_revert_hunk` splices and a content key for review marks. */
export type DiffHunkRange = {
  /** 0-based hunk ordinal, the same as `DiffHunk.index`. */
  index: number;
  /** 1-based first base line; for a pure insertion, the base line it sits before. */
  oldStart: number;
  oldCount: number;
  /** 1-based first current line; for a pure deletion, the current line it sits before. */
  newStart: number;
  newCount: number;
  /** Stable key of the removed and added lines, independent of where the hunk sits. */
  hash: string;
};

/** FNV-1a over UTF-16 code units, seeded; two seeds make a 64-bit key. */
function fnv1a(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Content key of a hunk: its removed lines and its added lines. The same change
 * keeps its key when unrelated edits move it up or down the file, and a
 * different change never reuses a kept mark.
 */
export function hunkContentHash(oldLines: readonly string[], newLines: readonly string[]): string {
  const text = `${oldLines.length}:${oldLines.join('\n')}\u0000${newLines.length}:${newLines.join('\n')}`;
  return `${fnv1a(text, 0x811c9dc5).toString(16).padStart(8, '0')}${fnv1a(text, 0x01000193 ^ 0x5bd1e995).toString(16).padStart(8, '0')}`;
}

/**
 * Line ranges and content keys of `hunks` within `rows` (the full numbered
 * display rows, skip rows included). Numbering follows `splitLines`, which is
 * what the host splices with.
 */
export function diffHunkRanges(rows: readonly NumberedDiffRow[], hunks: readonly DiffHunk[]): DiffHunkRange[] {
  const ranges: DiffHunkRange[] = [];
  let nextOld = 1;
  let nextNew = 1;
  let hunkCursor = 0;
  for (let index = 0; index < rows.length && hunkCursor < hunks.length; index += 1) {
    const hunk = hunks[hunkCursor];
    if (index === hunk.startRowIndex) {
      const oldLines: string[] = [];
      const newLines: string[] = [];
      const oldStart = nextOld;
      const newStart = nextNew;
      for (let r = hunk.startRowIndex; r <= hunk.endRowIndex; r += 1) {
        const row = rows[r];
        if (row.kind === 'delete') {
          oldLines.push(row.text);
          nextOld = (row.oldLine ?? nextOld) + 1;
        } else if (row.kind === 'insert') {
          newLines.push(row.text);
          nextNew = (row.newLine ?? nextNew) + 1;
        }
      }
      ranges.push({
        index: hunk.index,
        oldStart,
        oldCount: oldLines.length,
        newStart,
        newCount: newLines.length,
        hash: hunkContentHash(oldLines, newLines),
      });
      index = hunk.endRowIndex;
      hunkCursor += 1;
      continue;
    }
    const row = rows[index];
    if (row.kind === 'skip') {
      nextOld = row.oldEnd + 1;
      nextNew = row.newEnd + 1;
    } else if (row.kind === 'equal') {
      nextOld = (row.oldLine ?? nextOld) + 1;
      nextNew = (row.newLine ?? nextNew) + 1;
    } else if (row.kind === 'delete') {
      nextOld = (row.oldLine ?? nextOld) + 1;
    } else {
      nextNew = (row.newLine ?? nextNew) + 1;
    }
  }
  return ranges;
}

/**
 * Every hunk range of a whole net diff, as the Diff view numbers it (the same
 * line budget as the view; beyond it there are no hunks to act on).
 */
export function netDiffHunkRanges(oldText: string | null, newText: string, lineLimit = 4000): DiffHunkRange[] {
  const diff = buildNumberedDiffRows(oldText, newText, { context: 2, lineLimit });
  if (diff.tooLarge) return [];
  return diffHunkRanges(diff.rows, extractDiffHunks(diff.rows));
}

export type AcpDiffViewMode = 'unified' | 'split';

export const ACP_DIFF_VIEW_MODE_STORAGE_KEY = 'cliora.acp.diffViewMode';
export const ACP_DIFF_SPLIT_MIN_WIDTH = 560;

const diffViewModeListeners = new Set<() => void>();

export function readDiffViewMode(storage?: Pick<Storage, 'getItem'> | null): AcpDiffViewMode {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    return store?.getItem(ACP_DIFF_VIEW_MODE_STORAGE_KEY) === 'split' ? 'split' : 'unified';
  } catch {
    return 'unified';
  }
}

export function writeDiffViewMode(mode: AcpDiffViewMode, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    store?.setItem(ACP_DIFF_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  for (const listener of diffViewModeListeners) listener();
}

export function subscribeDiffViewMode(listener: () => void): () => void {
  diffViewModeListeners.add(listener);
  return () => {
    diffViewModeListeners.delete(listener);
  };
}

export function resolveEffectiveDiffViewMode(
  preferred: AcpDiffViewMode,
  containerWidth: number | null | undefined,
  minSplitWidth = ACP_DIFF_SPLIT_MIN_WIDTH,
): { mode: AcpDiffViewMode; autoFallback: boolean } {
  if (preferred !== 'split') return { mode: 'unified', autoFallback: false };
  if (containerWidth != null && containerWidth > 0 && containerWidth < minSplitWidth) {
    return { mode: 'unified', autoFallback: true };
  }
  return { mode: 'split', autoFallback: false };
}

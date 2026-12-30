import type { AcpDiffChange, AcpTimelineItem, AcpToolContent, AcpWorktreeChange, AcpWorktreeFileDiff } from '../../../types/acp';
import { splitLines, trimCommonLines } from '../../../lib/textDiff.ts';
import { displayPath } from './acpView.ts';

/** Changed files shown as chips before the rest folds away. */
export const CHANGED_FILES_PREVIEW = 6;
/** Rows added at a time to a long list of changed files. */
export const CHANGED_FILES_PAGE = 40;
/** Both the overview and the diff keep the same search as the reader switches views. */
export const CHANGED_FILES_FILTER_THRESHOLD = 8;

/** Above this combined line count, estimate added/removed via O(N) multiset instead of Myers. */
export const DIFF_EXACT_LINE_LIMIT = 1600;

const FILE_TOOL_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

type DiffContent = Extract<AcpToolContent, { type: 'diff' }>;

/** Cache per immutable DiffContent object so streaming chunks never recompute the counts
 *  on diffs from earlier tool calls. */
const diffStatsCache = new WeakMap<DiffContent, { added: number; removed: number }>();

function cachedDiffStats(content: DiffContent, change: AcpDiffChange, isBinary: boolean): { added: number; removed: number } {
  const cached = diffStatsCache.get(content);
  if (cached) return cached;
  const stats = estimateDiffStats(content.oldText ?? null, content.newText ?? '', { isBinary, change });
  diffStatsCache.set(content, stats);
  return stats;
}

/** One structured diff recorded on a tool step for a changed file. */
export type ChangedFileDiff = {
  stepId: string;
  stepTitle: string;
  path: string;
  oldText: string | null;
  newText: string;
  truncated: boolean;
  change: AcpDiffChange;
  oldPath: string | null;
  isBinary: boolean;
  partial: boolean;
  added: number;
  removed: number;
};

/** Aggregated change record for one file path across a process or timeline slice (R5). */
export type ChangedFileEntry = {
  /** Raw path as reported by the tool call / diff. */
  path: string;
  /** Distinct step ids that touched this file, in arrival order. */
  stepIds: string[];
  /** First step carrying a diff (or the first touching step when no diff exists). */
  stepId: string;
  /** Most recent step id that touched this file. */
  lastStepId: string;
  /** Number of edits / step touches recorded for this file. */
  count: number;
  /** True when at least one structured diff piece was captured. */
  hasDiff: boolean;
  /** Net change category for badge display. */
  change: AcpDiffChange;
  /** Previous path when renamed or copied. */
  oldPath: string | null;
  /** True when any diff for this file is binary. */
  isBinary: boolean;
  /** True when any diff for this file was truncated. */
  truncated: boolean;
  /** True when any diff for this file is partial. */
  partial: boolean;
  /** Structured diff pieces in arrival order. */
  diffs: ChangedFileDiff[];
  /** Total estimated added lines across all diffs for this file. */
  added: number;
  /** Total estimated removed lines across all diffs for this file. */
  removed: number;
  /** Readable fallback summaries (deduplicated step titles) when no structured diff exists. */
  summaries: string[];
};

/** The distinct files of a list, as a count and as one comparable text. Tool calls and Git
 *  spell the same file differently, so paths are compared relative to the session. */
export function changedFileSet(directory: string | undefined, files: readonly { path: string }[]): { count: number; key: string } {
  const seen = new Set<string>();
  for (const file of files) {
    const key = displayPath(directory, file.path).replace(/\\/g, '/').toLowerCase();
    if (key) seen.add(key);
  }
  return { count: seen.size, key: [...seen].sort().join('\n') };
}

export type ChangedFilesSummary = {
  files: number;
  added: number;
  removed: number;
};

function inferDiffChange(piece: DiffContent): AcpDiffChange {
  if (piece.change) return piece.change;
  if (piece.isBinary) return 'binary';
  if (piece.oldText == null) return 'add';
  return 'modify';
}

function inferToolChange(toolKind: string | undefined): AcpDiffChange {
  if (toolKind === 'delete') return 'delete';
  if (toolKind === 'move') return 'rename';
  return 'modify';
}

function mergeChangeKind(current: AcpDiffChange, next: AcpDiffChange, hadDiff: boolean, nextHasDiff: boolean): AcpDiffChange {
  if (next === 'delete' || next === 'rename' || next === 'copy' || next === 'binary') return next;
  if (current === 'add' && (next === 'modify' || next === 'patch')) return 'add';
  if (!hadDiff && nextHasDiff) return next;
  return current;
}

/**
 * Estimates added and removed line counts for one diff piece. Uses exact line counts
 * up to `DIFF_EXACT_LINE_LIMIT` combined lines and falls back to an O(N) line-multiset
 * difference for huge files so 100+ file turns stay instantaneous.
 */
export function estimateDiffStats(
  oldText: string | null,
  newText: string,
  options: { isBinary?: boolean; change?: AcpDiffChange } = {},
): { added: number; removed: number } {
  if (options.isBinary || options.change === 'binary') return { added: 0, removed: 0 };
  if (options.change === 'delete' && !newText) {
    return { added: 0, removed: oldText ? splitLines(oldText).length : 0 };
  }
  if (oldText == null) {
    return { added: splitLines(newText).length, removed: 0 };
  }
  if (oldText === newText) return { added: 0, removed: 0 };

  const before = splitLines(oldText);
  const after = splitLines(newText);
  const trimmed = trimCommonLines(before, after, 0);
  if (trimmed.same) return { added: 0, removed: 0 };

  if (trimmed.beforeSlice.length + trimmed.afterSlice.length <= DIFF_EXACT_LINE_LIMIT) {
    // Only the length of the longest common subsequence is needed for the badge.
    // One row suffices, including for reordered and repeated lines.
    const left = trimmed.beforeSlice;
    const right = trimmed.afterSlice;
    const lengths = new Uint16Array(right.length + 1);
    for (const line of left) {
      let diagonal = 0;
      for (let j = 1; j <= right.length; j += 1) {
        const above = lengths[j];
        lengths[j] = line === right[j - 1] ? diagonal + 1 : Math.max(above, lengths[j - 1]);
        diagonal = above;
      }
    }
    const matched = lengths[right.length];
    return { added: right.length - matched, removed: left.length - matched };
  }

  const remaining = new Map<string, number>();
  for (const line of trimmed.beforeSlice) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of trimmed.afterSlice) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) {
      remaining.set(line, count - 1);
      matched += 1;
    }
  }
  return {
    added: Math.max(0, trimmed.afterSlice.length - matched),
    removed: Math.max(0, trimmed.beforeSlice.length - matched),
  };
}

function pushUnique(list: string[], value: string) {
  if (value && !list.includes(value)) list.push(value);
}

/**
 * Extracts and aggregates every changed file from a process's items (or any timeline slice),
 * keeping first-seen file order, every structured diff piece, line stats, and all step ids.
 */
export function extractChangedFiles(items: readonly AcpTimelineItem[]): ChangedFileEntry[] {
  const byPath = new Map<string, ChangedFileEntry>();

  for (const item of items) {
    if (
      item.kind === 'access'
      && item.accessKind === 'write'
      && item.diff
      && item.decision !== 'pending'
      && item.decision !== 'denied'
      && item.decision !== 'withdrawn'
    ) {
      const targetPath = item.diff.path || item.path;
      if (!targetPath) continue;
      const oldText = item.diff.oldText ?? null;
      const newText = item.diff.newText ?? '';
      const change: AcpDiffChange = oldText == null ? 'add' : 'modify';
      const stats = estimateDiffStats(oldText, newText, { isBinary: false, change });
      const diffRecord: ChangedFileDiff = {
        stepId: item.id,
        stepTitle: targetPath,
        path: targetPath,
        oldText,
        newText,
        truncated: !!item.diff.truncated,
        change,
        oldPath: null,
        isBinary: false,
        partial: false,
        added: stats.added,
        removed: stats.removed,
      };
      const existing = byPath.get(targetPath);
      if (existing) {
        const hadDiff = existing.hasDiff;
        existing.count += 1;
        pushUnique(existing.stepIds, item.id);
        existing.lastStepId = item.id;
        if (!hadDiff) {
          existing.stepId = item.id;
          existing.hasDiff = true;
        }
        existing.change = mergeChangeKind(existing.change, change, hadDiff, true);
        existing.truncated = existing.truncated || diffRecord.truncated;
        existing.diffs.push(diffRecord);
        existing.added += stats.added;
        existing.removed += stats.removed;
        pushUnique(existing.summaries, targetPath);
      } else {
        byPath.set(targetPath, {
          path: targetPath,
          stepIds: [item.id],
          stepId: item.id,
          lastStepId: item.id,
          count: 1,
          hasDiff: true,
          change,
          oldPath: null,
          isBinary: false,
          truncated: diffRecord.truncated,
          partial: false,
          diffs: [diffRecord],
          added: stats.added,
          removed: stats.removed,
          summaries: [targetPath],
        });
      }
      continue;
    }
    if (item.kind !== 'tool') continue;
    const stepTitle = item.title || item.callId;
    const seenInStep = new Set<string>();

    for (const content of item.content ?? []) {
      if (content.type !== 'diff' || !content.path) continue;
      seenInStep.add(content.path);
      const change = inferDiffChange(content);
      const isBinary = !!content.isBinary || change === 'binary';
      const oldText = content.oldText ?? null;
      const newText = content.newText ?? '';
      const stats = cachedDiffStats(content, change, isBinary);
      const diffRecord: ChangedFileDiff = {
        stepId: item.id,
        stepTitle,
        path: content.path,
        oldText,
        newText,
        truncated: !!content.truncated,
        change,
        oldPath: content.oldPath ?? null,
        isBinary,
        partial: !!content.partial,
        added: stats.added,
        removed: stats.removed,
      };

      const existing = byPath.get(content.path);
      if (existing) {
        const hadDiff = existing.hasDiff;
        existing.count += 1;
        pushUnique(existing.stepIds, item.id);
        existing.lastStepId = item.id;
        if (!hadDiff) {
          existing.stepId = item.id;
          existing.hasDiff = true;
        }
        existing.change = mergeChangeKind(existing.change, change, hadDiff, true);
        if (diffRecord.oldPath) existing.oldPath = diffRecord.oldPath;
        existing.isBinary = existing.isBinary || isBinary;
        existing.truncated = existing.truncated || diffRecord.truncated;
        existing.partial = existing.partial || diffRecord.partial;
        existing.diffs.push(diffRecord);
        existing.added += stats.added;
        existing.removed += stats.removed;
        pushUnique(existing.summaries, stepTitle);
      } else {
        byPath.set(content.path, {
          path: content.path,
          stepIds: [item.id],
          stepId: item.id,
          lastStepId: item.id,
          count: 1,
          hasDiff: true,
          change,
          oldPath: diffRecord.oldPath,
          isBinary,
          truncated: diffRecord.truncated,
          partial: diffRecord.partial,
          diffs: [diffRecord],
          added: stats.added,
          removed: stats.removed,
          summaries: stepTitle ? [stepTitle] : [],
        });
      }
    }

    if (FILE_TOOL_KINDS.has(item.toolKind ?? '')) {
      const toolChange = inferToolChange(item.toolKind);
      for (const location of item.locations ?? []) {
        if (!location.path || seenInStep.has(location.path)) continue;
        seenInStep.add(location.path);
        const existing = byPath.get(location.path);
        if (existing) {
          existing.count += 1;
          pushUnique(existing.stepIds, item.id);
          existing.lastStepId = item.id;
          existing.change = mergeChangeKind(existing.change, toolChange, existing.hasDiff, false);
          pushUnique(existing.summaries, stepTitle);
        } else {
          byPath.set(location.path, {
            path: location.path,
            stepIds: [item.id],
            stepId: item.id,
            lastStepId: item.id,
            count: 1,
            hasDiff: false,
            change: toolChange,
            oldPath: null,
            isBinary: false,
            truncated: false,
            partial: false,
            diffs: [],
            added: 0,
            removed: 0,
            summaries: stepTitle ? [stepTitle] : [],
          });
        }
      }
    }
  }

  return [...byPath.values()];
}

/** Keep a pasted path contiguous, and let separate words name folders and the file in any order. */
function fileSearchTerms(query: string) {
  return query.trim().toLowerCase().replaceAll('\\', '/').split(/\s+/).filter(Boolean);
}

/** A full path may run across separate name and folder elements on screen. */
export function fileHighlightQuery(query: string): string {
  return query.replace(/[\\/]+/g, ' ');
}

/** Case-insensitive path filter matching raw path, session-relative display path, and oldPath. */
export function filterChangedFiles(
  entries: readonly ChangedFileEntry[],
  query: string,
  directory?: string | null,
  /** The path as the list shows it, when it is not simply relative to `directory`. */
  shownPath?: (path: string) => string,
): ChangedFileEntry[] {
  const terms = fileSearchTerms(query);
  if (!terms.length) return [...entries];
  return entries.filter((entry) => {
    const paths = [entry.path, entry.oldPath ?? ''].join('\n').toLowerCase().replaceAll('\\', '/');
    if (terms.every(term => paths.includes(term))) return true;
    const shown = shownPath ? shownPath(entry.path) : displayPath(directory, entry.path);
    const label = shown.toLowerCase().replaceAll('\\', '/');
    return terms.every(term => paths.includes(term) || label.includes(term));
  });
}

/** Totals across a changed-file list for compact summary headers. */
export function summarizeChangedFiles(entries: readonly ChangedFileEntry[]): ChangedFilesSummary {
  let added = 0;
  let removed = 0;
  for (const entry of entries) {
    added += entry.added;
    removed += entry.removed;
  }
  return { files: entries.length, added, removed };
}

/** Whether a tool or host-write access item can contribute to changed files. */
function toolTouchesFiles(item: AcpTimelineItem): boolean {
  if (
    item.kind === 'access'
    && item.accessKind === 'write'
    && !!item.diff
    && item.decision !== 'pending'
    && item.decision !== 'denied'
    && item.decision !== 'withdrawn'
  ) {
    return Boolean(item.diff.path || item.path);
  }
  if (item.kind !== 'tool') return false;
  if (FILE_TOOL_KINDS.has(item.toolKind ?? '') && (item.locations?.length ?? 0) > 0) return true;
  for (const piece of item.content ?? []) {
    if (piece.type === 'diff' && piece.path) return true;
  }
  return false;
}

/**
 * Incremental changed-files extractor for a growing conversation timeline.
 * Streaming text chunks into a message item leave every file-touching tool item
 * identical by reference, returning the previous `ChangedFileEntry[]` without
 * re-aggregating or allocating on every frame.
 */
export function createChangedFilesExtractor(): (items: readonly AcpTimelineItem[]) => ChangedFileEntry[] {
  let lastItems: readonly AcpTimelineItem[] | null = null;
  let lastTools: AcpTimelineItem[] = [];
  let lastResult: ChangedFileEntry[] = [];

  return (items) => {
    if (items === lastItems) return lastResult;
    const tools: AcpTimelineItem[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (toolTouchesFiles(item)) tools.push(item);
    }
    let same = tools.length === lastTools.length;
    if (same) {
      for (let index = 0; index < tools.length; index += 1) {
        if (tools[index] !== lastTools[index]) {
          same = false;
          break;
        }
      }
    }
    lastItems = items;
    if (same) return lastResult;
    lastTools = tools;
    lastResult = extractChangedFiles(tools);
    return lastResult;
  };
}

export type AcpFilesScope = 'turn' | 'all' | 'worktree';

export function diffChangeLetter(change: AcpDiffChange, untracked = false): string {
  if (untracked) return '?';
  switch (change) {
    case 'add': return 'A';
    case 'delete': return 'D';
    case 'rename': return 'R';
    case 'copy': return 'C';
    case 'binary': return 'B';
    case 'patch': return 'P';
    default: return 'M';
  }
}

export function untrackedWorktreePaths(changes: readonly AcpWorktreeChange[] | null | undefined): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const item of changes ?? []) {
    if (item.status === 'untracked') paths.add(item.path);
  }
  return paths;
}

function mapWorktreeStatusToDiffChange(status: AcpWorktreeChange['status']): AcpDiffChange {
  if (status === 'untracked') return 'add';
  return status;
}

/**
 * Converts backend `AcpWorktreeChange[]` + lazily loaded `AcpWorktreeFileDiff` map
 * into `ChangedFileEntry[]` compatible with `AcpInspector` and `AcpDiffDrawer`.
 */
export function worktreeChangesToEntries(
  changes: readonly AcpWorktreeChange[] | null | undefined,
  loadedDiffs?: Readonly<Record<string, AcpWorktreeFileDiff>>,
): ChangedFileEntry[] {
  if (!changes?.length) return [];
  return changes.map((item) => {
    const loaded = loadedDiffs?.[item.path];
    const baseChange = mapWorktreeStatusToDiffChange(item.status);
    if (loaded) {
      const change: AcpDiffChange = loaded.isBinary ? 'binary' : loaded.change;
      const stats = estimateDiffStats(loaded.oldText, loaded.newText, {
        isBinary: loaded.isBinary,
        change,
      });
      const added = item.additions ?? stats.added;
      const removed = item.deletions ?? stats.removed;
      return {
        path: item.path,
        stepIds: [],
        stepId: 'worktree',
        lastStepId: 'worktree',
        count: 1,
        hasDiff: true,
        change,
        oldPath: loaded.oldPath ?? item.oldPath,
        isBinary: loaded.isBinary,
        truncated: loaded.truncated,
        partial: false,
        diffs: [
          {
            stepId: 'worktree',
            stepTitle: 'Git Worktree',
            path: loaded.path,
            oldText: loaded.oldText,
            newText: loaded.newText,
            truncated: loaded.truncated,
            change,
            oldPath: loaded.oldPath ?? item.oldPath,
            isBinary: loaded.isBinary,
            partial: false,
            added,
            removed,
          },
        ],
        added,
        removed,
        summaries: [],
      };
    }

    return {
      path: item.path,
      stepIds: [],
      stepId: 'worktree',
      lastStepId: 'worktree',
      count: 1,
      hasDiff: false,
      change: baseChange,
      oldPath: item.oldPath,
      isBinary: false,
      truncated: false,
      partial: false,
      diffs: [],
      added: item.additions ?? 0,
      removed: item.deletions ?? 0,
      summaries: [],
    };
  });
}

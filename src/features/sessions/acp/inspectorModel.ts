import type {
  AcpSessionSnapshot,
  AcpTimelineItem,
} from '../../../types/acp';
import {
  extractChangedFiles,
  summarizeChangedFiles,
  type ChangedFileEntry,
  type ChangedFilesSummary,
} from './changedFilesModel.ts';
import {
  buildSegments,
  collectSubagentSubtreeItems,
  findSubagentInTree,
  flattenSubagentSegments,
  processRichEntries,
  segmentOptions,
} from './timelineModel.ts';

export type InspectorScope = 'turn' | 'all' | 'worktree';

/**
 * Resolves whether the Changes & Diff review drawer is currently open.
 * Stays collapsed by default and opens when explicitly toggled or when viewing a Diff.
 */
export function resolveInspectorOpen(
  explicitPref: boolean | null | undefined,
  diffOpen: boolean,
): boolean {
  return diffOpen || explicitPref === true;
}

/**
 * Returns true when an active Diff review state has no remaining files to display and
 * is not waiting on an initial Git worktree fetch, so stale `diffState` is cleared.
 */
export function shouldClearStaleDiff(options: {
  hasDiff: boolean;
  scope: 'turn' | 'all' | 'worktree' | null | undefined;
  resolvedFilesCount: number;
  worktreeLoading: boolean;
  worktreeLoaded: boolean;
}): boolean {
  if (!options.hasDiff || options.resolvedFilesCount > 0) return false;
  if (options.scope === 'worktree' && options.worktreeLoading && !options.worktreeLoaded) return false;
  return true;
}

export type InspectorChangedFilesSection = {
  all: ChangedFileEntry[];
  currentTurn: ChangedFileEntry[];
  allSummary: ChangedFilesSummary;
  currentTurnSummary: ChangedFilesSummary;
  currentTurnId: string | null;
  /** True when the current turn subset differs from the full session file list. */
  hasDistinctTurnScope: boolean;
};

export const INSPECTOR_OVERVIEW_DEFAULT_WIDTH = 340;
export const INSPECTOR_OVERVIEW_MIN_WIDTH = 280;
export const INSPECTOR_OVERVIEW_MAX_WIDTH = 560;
/** A roomy conversation area gives the drawer more by default, up to this width. */
export const INSPECTOR_OVERVIEW_DEFAULT_MAX_WIDTH = 480;
export const INSPECTOR_OVERVIEW_TARGET_RATIO = 0.28;
/** Below this the drawer uses short tab and scope labels. */
export const INSPECTOR_COMPACT_LABELS_WIDTH = 420;
export const INSPECTOR_DIFF_DEFAULT_WIDTH = 560;
export const INSPECTOR_DIFF_MIN_WIDTH = 420;
export const INSPECTOR_DIFF_MAX_RATIO = 0.68;
export const INSPECTOR_DIFF_TARGET_RATIO = 0.54;

/**
 * Returns the timeline slice belonging to the most recent turn (from the last main user prompt
 * through the end of the timeline), or empty when no user prompt exists yet.
 */
export function latestTurnTimelineSlice(timeline: readonly AcpTimelineItem[]): {
  turnId: string | null;
  items: AcpTimelineItem[];
} {
  let lastUserIndex = -1;
  let lastTurnId: string | null = null;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (item.kind === 'message' && item.role === 'user' && (item.subagent ?? null) === null) {
      lastUserIndex = index;
      lastTurnId = item.turnId || item.id;
      break;
    }
  }
  if (lastUserIndex < 0) return { turnId: null, items: [] };
  return { turnId: lastTurnId, items: timeline.slice(lastUserIndex) };
}

/**
 * Builds the Changed Files section from already-aggregated file lists.
 */
export function buildInspectorChangedFiles(
  all: ChangedFileEntry[],
  currentTurn: ChangedFileEntry[],
  currentTurnId: string | null,
): InspectorChangedFilesSection {
  const allSummary = summarizeChangedFiles(all);
  const currentTurnSummary = summarizeChangedFiles(currentTurn);
  const hasDistinctTurnScope = currentTurn.length > 0 && (
    currentTurn.length !== all.length
    || currentTurnSummary.added !== allSummary.added
    || currentTurnSummary.removed !== allSummary.removed
  );
  return {
    all,
    currentTurn,
    allSummary,
    currentTurnSummary,
    currentTurnId,
    hasDistinctTurnScope,
  };
}

/**
 * Extracts session-wide and latest-turn changed files for the Changes & Diff drawer.
 */
export function extractInspectorChangedFiles(
  timeline: readonly AcpTimelineItem[],
  precomputedAll?: ChangedFileEntry[],
): InspectorChangedFilesSection {
  const all = precomputedAll ?? extractChangedFiles(timeline);
  const latestTurn = latestTurnTimelineSlice(timeline);
  const currentTurn = latestTurn.items.length > 0 ? extractChangedFiles(latestTurn.items) : [];
  return buildInspectorChangedFiles(all, currentTurn, latestTurn.turnId);
}

/**
 * Fast predicate: returns true when the conversation has recorded file edits/diffs.
 */
export function inspectorHasContent(
  snapshot: Pick<AcpSessionSnapshot, 'timeline'>,
): boolean {
  const timeline = snapshot.timeline ?? [];
  for (const item of timeline) {
    if (item.kind === 'tool') {
      if ((item.content ?? []).some((piece) => piece.type === 'diff' && Boolean(piece.path))) return true;
      if ((item.toolKind === 'edit' || item.toolKind === 'delete' || item.toolKind === 'move')
        && (item.locations ?? []).some((loc) => Boolean(loc.path))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Live-resolves the file list for the embedded Diff view so newly edited files
 * during an active turn appear immediately without stale snapshots.
 */
export function resolveInspectorDiffFiles(
  snapshot: Pick<AcpSessionSnapshot, 'timeline' | 'state' | 'pending'>,
  filesSection: InspectorChangedFilesSection,
  diffState: {
    scope: 'turn' | 'all';
    segmentId?: string | null;
    files?: readonly ChangedFileEntry[];
  } | null | undefined,
): readonly ChangedFileEntry[] {
  if (!diffState) return [];
  if (diffState.scope === 'all') return filesSection.all;
  if (diffState.segmentId) {
    const segments = buildSegments(snapshot.timeline ?? [], { ...segmentOptions(snapshot), unifiedProcess: true, foldCompletedSubagents: true });
    for (const segment of segments) {
      if (segment.kind === 'process' && segment.id === diffState.segmentId) {
        const allItems: AcpTimelineItem[] = [];
        for (const entry of processRichEntries(segment)) {
          if (entry.kind === 'subagent') allItems.push(...collectSubagentSubtreeItems(entry));
          else allItems.push(entry);
        }
        const liveFiles = extractChangedFiles(allItems);
        if (liveFiles.length > 0) return liveFiles;
      }
    }
    const foundSub = findSubagentInTree(flattenSubagentSegments(segments), diffState.segmentId);
    if (foundSub) {
      const liveFiles = extractChangedFiles(collectSubagentSubtreeItems(foundSub.segment));
      if (liveFiles.length > 0) return liveFiles;
    }
    if (diffState.files && diffState.files.length > 0) return diffState.files;
  }
  if (filesSection.currentTurn.length > 0) return filesSection.currentTurn;
  if (diffState.files && diffState.files.length > 0) return diffState.files;
  return filesSection.all;
}

/** Default width for the right-hand Changes & Diff drawer. */
export function defaultInspectorWidth(mode: 'overview' | 'diff', containerWidth: number): number {
  if (mode === 'overview') {
    if (containerWidth > 0 && containerWidth < 960) return INSPECTOR_OVERVIEW_MIN_WIDTH;
    return Math.max(
      INSPECTOR_OVERVIEW_DEFAULT_WIDTH,
      Math.min(INSPECTOR_OVERVIEW_DEFAULT_MAX_WIDTH, Math.round(containerWidth * INSPECTOR_OVERVIEW_TARGET_RATIO)),
    );
  }
  if (containerWidth <= 0) return INSPECTOR_DIFF_DEFAULT_WIDTH;
  const target = Math.round(containerWidth * INSPECTOR_DIFF_TARGET_RATIO);
  return clampInspectorWidth(Math.max(520, target), 'diff', containerWidth);
}

/** Clamps a user-dragged or mode-transition width to comfortable bounds for the container. */
export function clampInspectorWidth(
  width: number,
  mode: 'overview' | 'diff',
  containerWidth: number,
): number {
  const safeWidth = Number.isFinite(width) ? Math.round(width) : INSPECTOR_OVERVIEW_DEFAULT_WIDTH;
  if (mode === 'overview') {
    const maxFromContainer = containerWidth > 0
      ? Math.max(INSPECTOR_OVERVIEW_MIN_WIDTH, Math.round(containerWidth * 0.44))
      : INSPECTOR_OVERVIEW_MAX_WIDTH;
    const upper = Math.min(INSPECTOR_OVERVIEW_MAX_WIDTH, maxFromContainer);
    return Math.max(INSPECTOR_OVERVIEW_MIN_WIDTH, Math.min(upper, safeWidth));
  }
  const maxFromContainer = containerWidth > 0
    ? Math.max(INSPECTOR_DIFF_MIN_WIDTH, Math.round(containerWidth * INSPECTOR_DIFF_MAX_RATIO))
    : 860;
  return Math.max(INSPECTOR_DIFF_MIN_WIDTH, Math.min(maxFromContainer, safeWidth));
}

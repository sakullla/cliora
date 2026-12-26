/**
 * Pure 1–4 pane workbench grid layout model (R10).
 *
 * Replaces the hardcoded 2-pane `[string, string] | null` split with a flexible
 * topology supporting:
 *   - `1`  : single-pane focus
 *   - `2h` : 2-pane horizontal (left | right, resizable)
 *   - `2v` : 2-pane vertical (top / bottom, resizable)
 *   - `3c` : 3-pane 3 columns
 *   - `3m` : 3-pane 1 main + 2 stacked right
 *   - `4g` : 4-pane 2×2 grid
 *   - `4c` : 4-pane 4 columns
 *
 * Narrow viewports (< 860px stage / 720px desktop) collapse smoothly to 1-pane
 * focus while preserving the requested topology and pane order so widening the
 * window automatically restores the original grid.
 */

export type WorkbenchGridTopology = '1' | '2h' | '2v' | '3c' | '3m' | '4g' | '4c';

export type WorkbenchGridState = {
  /** Requested topology (preserved across narrow-width collapses). */
  topology: WorkbenchGridTopology;
  /** Ordered unique session IDs assigned to grid slots (0..maxPanes-1). */
  panes: string[];
  /** Split ratio for 2-pane (`2h` / `2v`) layouts, clamped to [0.2, 0.8]. */
  ratio: number;
};

export type PaneGridPlacement = {
  gridColumn: number | string;
  gridRow: number | string;
};

export type EffectiveWorkbenchGrid = {
  /** Topology actually rendered at the current viewport width. */
  effectiveTopology: WorkbenchGridTopology;
  /** Requested topology kept by the user. */
  requestedTopology: WorkbenchGridTopology;
  /** Ordered visible session IDs rendered on screen. */
  visiblePanes: string[];
  /** True when multi-pane layout is temporarily collapsed due to narrow width. */
  collapsedByWidth: boolean;
  /** True when a wider topology (e.g. `4c` or `3c`) stepped down to fit width without collapsing to 1. */
  adaptedByWidth: boolean;
  /** True when 2 or more panes are currently visible on screen. */
  multiPane: boolean;
};

export type GridDirection = 'next' | 'prev' | 'left' | 'right' | 'up' | 'down';

export const WORKBENCH_GRID_STORAGE_KEY = 'cliora:workbench-grid-layout-v1';

/** The frame breakpoint includes the room occupied by an expanded session list. */
export const GRID_MULTI_MIN_WIDTH = 860;
/** Minimum readable pane width in 2-pane horizontal split. */
export const GRID_MIN_PANE_WIDTH = 320;
/** Column layouts have to fit in the actual canvas beside the session list. */
export const GRID_THREE_COL_MIN_WIDTH = 1020;
export const GRID_FOUR_COL_MIN_WIDTH = 4 * GRID_MIN_PANE_WIDTH;
/** Minimum readable pane height in 2-pane vertical split. */
export const GRID_MIN_PANE_HEIGHT = 220;

export const ALL_GRID_TOPOLOGIES: readonly WorkbenchGridTopology[] = ['1', '2h', '2v', '3c', '3m', '4g', '4c'];

export const DEFAULT_GRID_STATE: WorkbenchGridState = Object.freeze({
  topology: '1',
  panes: [],
  ratio: 0.5,
}) as WorkbenchGridState;

export function isGridTopology(value: unknown): value is WorkbenchGridTopology {
  return typeof value === 'string' && (ALL_GRID_TOPOLOGIES as readonly string[]).includes(value);
}

export function maxPanesForTopology(topology: WorkbenchGridTopology): number {
  switch (topology) {
    case '1': return 1;
    case '2h':
    case '2v': return 2;
    case '3c':
    case '3m': return 3;
    case '4g':
    case '4c': return 4;
  }
}

export function defaultTopologyForCount(count: number): WorkbenchGridTopology {
  if (count <= 1) return '1';
  if (count === 2) return '2h';
  if (count === 3) return '3m';
  return '4g';
}

export function clampGridRatio(ratio: number, axisSize = 0, minPaneSize = GRID_MIN_PANE_WIDTH): number {
  const safe = Number.isFinite(ratio) ? ratio : 0.5;
  if (!Number.isFinite(axisSize) || axisSize <= 0) {
    return Math.max(0.25, Math.min(0.75, safe));
  }
  if (axisSize <= minPaneSize * 2) return 0.5;
  const min = Math.min(0.5, Math.max(0.2, minPaneSize / axisSize));
  const max = 1 - min;
  return Math.max(min, Math.min(max, safe));
}

export function splitRatioBounds(axisSize: number, minPaneSize = GRID_MIN_PANE_WIDTH): { min: number; max: number } {
  if (!Number.isFinite(axisSize) || axisSize <= 0) return { min: 0.25, max: 0.75 };
  if (axisSize <= minPaneSize * 2) return { min: 0.5, max: 0.5 };
  const min = Math.min(0.5, Math.max(0.2, minPaneSize / axisSize));
  return { min, max: 1 - min };
}

export function normalizeGridState(raw: Partial<WorkbenchGridState> | null | undefined): WorkbenchGridState {
  if (!raw || typeof raw !== 'object') return { topology: '1', panes: [], ratio: 0.5 };
  const topology: WorkbenchGridTopology = isGridTopology(raw.topology) ? raw.topology : '1';
  const maxPanes = maxPanesForTopology(topology);
  const panes: string[] = [];
  if (Array.isArray(raw.panes)) {
    for (const id of raw.panes) {
      if (typeof id === 'string' && id.trim() && !panes.includes(id)) {
        panes.push(id);
        if (panes.length >= (topology === '1' ? 4 : maxPanes)) break;
      }
    }
  }
  const ratio = Number.isFinite(raw.ratio) ? Math.max(0.2, Math.min(0.8, raw.ratio as number)) : 0.5;
  return { topology, panes: topology === '1' ? [] : panes.slice(0, maxPanes), ratio };
}

export function hasGridRoom(stageWidth: number, canvasWidth = stageWidth) {
  return (stageWidth <= 0 || stageWidth >= GRID_MULTI_MIN_WIDTH)
    && (canvasWidth <= 0 || canvasWidth >= GRID_MIN_PANE_WIDTH * 2);
}

/**
 * Resolves the effective on-screen grid for the current stage width without mutating
 * the user's saved topology or pane assignment.
 */
export function resolveEffectiveGrid(
  state: WorkbenchGridState,
  options: {
    stageWidth: number;
    canvasWidth?: number;
    focusedSessionId: string | null;
    availableSessionIds: readonly string[];
  },
): EffectiveWorkbenchGrid {
  const availableSet = new Set(options.availableSessionIds);
  const focused = options.focusedSessionId && availableSet.has(options.focusedSessionId)
    ? options.focusedSessionId
    : null;
  const maxPanes = maxPanesForTopology(state.topology);
  const livePanes = state.panes.filter((id) => availableSet.has(id)).slice(0, maxPanes);

  if (state.topology === '1' || livePanes.length <= 1) {
    const single = focused ?? livePanes[0] ?? null;
    return {
      effectiveTopology: '1',
      requestedTopology: state.topology,
      visiblePanes: single ? [single] : [],
      collapsedByWidth: false,
      adaptedByWidth: false,
      multiPane: false,
    };
  }

  // Gracefully collapse to 1-pane focus when desktop width is too narrow (e.g. 720px).
  const canvasWidth = options.canvasWidth || options.stageWidth;
  if (!hasGridRoom(options.stageWidth, canvasWidth)) {
    const activePane = focused ?? livePanes[0];
    return {
      effectiveTopology: '1',
      requestedTopology: state.topology,
      visiblePanes: activePane ? [activePane] : [],
      collapsedByWidth: true,
      adaptedByWidth: false,
      multiPane: false,
    };
  }

  // Fit wide column topologies gracefully on medium desktop widths while preserving requested topology.
  let effectiveTopology: WorkbenchGridTopology = state.topology;
  let adaptedByWidth = false;
  if (livePanes.length === 2 && (effectiveTopology === '3c' || effectiveTopology === '3m' || effectiveTopology === '4g' || effectiveTopology === '4c')) {
    effectiveTopology = '2h';
  } else if (livePanes.length === 3 && (effectiveTopology === '4g' || effectiveTopology === '4c')) {
    effectiveTopology = '3m';
  }

  if (canvasWidth > 0) {
    if (effectiveTopology === '4c' && canvasWidth < GRID_FOUR_COL_MIN_WIDTH) {
      effectiveTopology = '4g';
      adaptedByWidth = true;
    } else if (effectiveTopology === '3c' && canvasWidth < GRID_THREE_COL_MIN_WIDTH) {
      effectiveTopology = '3m';
      adaptedByWidth = true;
    }
  }

  return {
    effectiveTopology,
    requestedTopology: state.topology,
    visiblePanes: livePanes,
    collapsedByWidth: false,
    adaptedByWidth,
    multiPane: livePanes.length >= 2,
  };
}

/**
 * Switches to a target grid topology, preserving current panes and filling missing
 * slots from `candidateIds` (e.g. recent or running sessions).
 */
export function setGridTopology(
  state: WorkbenchGridState,
  topology: WorkbenchGridTopology,
  focusedId: string | null,
  candidateIds: readonly string[],
): WorkbenchGridState {
  if (topology === '1') {
    return { topology: '1', panes: [], ratio: 0.5 };
  }
  const targetCount = maxPanesForTopology(topology);
  const available = new Set(candidateIds);
  const nextPanes: string[] = [];
  const pushUnique = (id: string | null | undefined) => {
    if (!id || !available.has(id) || nextPanes.includes(id)) return;
    if (nextPanes.length < targetCount) nextPanes.push(id);
  };

  if (state.panes.length > 0) {
    for (const id of state.panes) pushUnique(id);
  }
  if (focusedId && !nextPanes.includes(focusedId)) {
    if (nextPanes.length < targetCount) {
      if (nextPanes.length === 0) pushUnique(focusedId);
      else nextPanes.push(focusedId);
    } else if (targetCount > 0) {
      nextPanes[0] = focusedId;
    }
  }
  for (const id of candidateIds) {
    if (nextPanes.length >= targetCount) break;
    pushUnique(id);
  }

  if (nextPanes.length <= 1) {
    return { topology: '1', panes: [], ratio: 0.5 };
  }

  return {
    topology,
    panes: nextPanes,
    ratio: topology === '2h' || topology === '2v' ? state.ratio : 0.5,
  };
}

/**
 * Opens an explicit list of 2–4 sessions in the grid (used by Compare Group launch
 * and "open beside" actions).
 */
export function openSessionsInGrid(
  sessionIds: readonly string[],
  preferredTopology?: WorkbenchGridTopology,
): WorkbenchGridState {
  const unique: string[] = [];
  for (const id of sessionIds) {
    if (id && !unique.includes(id)) {
      unique.push(id);
      if (unique.length >= 4) break;
    }
  }
  if (unique.length <= 1) {
    return { topology: '1', panes: [], ratio: 0.5 };
  }
  const topology = preferredTopology && maxPanesForTopology(preferredTopology) >= unique.length
    ? preferredTopology
    : defaultTopologyForCount(unique.length);
  return { topology, panes: unique, ratio: 0.5 };
}

/**
 * Adds a session into the grid (up to 4 panes), upgrading the topology smoothly.
 */
export function addPaneToGrid(
  state: WorkbenchGridState,
  sessionId: string,
  focusedId: string | null,
): WorkbenchGridState {
  if (!sessionId) return state;
  const currentPanes = state.topology === '1'
    ? (focusedId && focusedId !== sessionId ? [focusedId] : [])
    : state.panes.filter(Boolean);
  if (currentPanes.includes(sessionId)) return state;
  const nextPanes = [...currentPanes, sessionId].slice(0, 4);
  if (nextPanes.length <= 1) {
    return { topology: '1', panes: [], ratio: 0.5 };
  }
  let topology = state.topology;
  if (maxPanesForTopology(topology) < nextPanes.length) {
    topology = defaultTopologyForCount(nextPanes.length);
  }
  return { topology, panes: nextPanes, ratio: state.ratio };
}

/**
 * Removes one session from the grid, stepping down topology cleanly and returning
 * the next session to focus if the closed pane was focused.
 */
export function closePaneFromGrid(
  state: WorkbenchGridState,
  sessionId: string,
  focusedId: string | null,
): { state: WorkbenchGridState; nextFocusedId: string | null } {
  if (state.topology === '1') {
    return { state, nextFocusedId: focusedId };
  }
  const index = state.panes.indexOf(sessionId);
  if (index < 0) {
    return { state, nextFocusedId: focusedId };
  }
  const remaining = state.panes.filter((id) => id !== sessionId);
  const nextFocusedId = focusedId === sessionId
    ? (remaining[Math.min(index, remaining.length - 1)] ?? remaining[0] ?? null)
    : focusedId;

  if (remaining.length <= 1) {
    return { state: { topology: '1', panes: [], ratio: 0.5 }, nextFocusedId };
  }
  let nextTopology = state.topology;
  if (remaining.length === 2 && maxPanesForTopology(nextTopology) > 2) {
    nextTopology = '2h';
  } else if (remaining.length === 3 && maxPanesForTopology(nextTopology) > 3) {
    nextTopology = '3m';
  }
  return {
    state: { topology: nextTopology, panes: remaining, ratio: nextTopology === '2h' || nextTopology === '2v' ? state.ratio : 0.5 },
    nextFocusedId,
  };
}

/** Swaps two grid slots by index. */
export function swapGridPanes(state: WorkbenchGridState, indexA: number, indexB: number): WorkbenchGridState {
  if (indexA === indexB || indexA < 0 || indexB < 0 || indexA >= state.panes.length || indexB >= state.panes.length) {
    return state;
  }
  const panes = [...state.panes];
  const temp = panes[indexA];
  panes[indexA] = panes[indexB];
  panes[indexB] = temp;
  return { ...state, panes };
}

/** Swaps the given pane with the next pane in cyclic order (works cleanly for 2, 3, or 4 panes). */
export function cycleSwapGridPane(state: WorkbenchGridState, paneIndex: number): WorkbenchGridState {
  if (state.panes.length < 2 || paneIndex < 0 || paneIndex >= state.panes.length) return state;
  const target = (paneIndex + 1) % state.panes.length;
  return swapGridPanes(state, paneIndex, target);
}

/** Replaces a specific slot with `sessionId` (swapping if `sessionId` is already in another slot). */
export function assignSessionToPane(state: WorkbenchGridState, paneIndex: number, sessionId: string): WorkbenchGridState {
  if (!sessionId || paneIndex < 0 || paneIndex >= state.panes.length) return state;
  const existing = state.panes.indexOf(sessionId);
  if (existing === paneIndex) return state;
  if (existing >= 0) return swapGridPanes(state, paneIndex, existing);
  const panes = [...state.panes];
  panes[paneIndex] = sessionId;
  return { ...state, panes };
}

/** Removes closed/deleted sessions from the grid, collapsing to 1-pane if fewer than 2 remain. */
export function pruneGridSessions(state: WorkbenchGridState, validIds: ReadonlySet<string>): WorkbenchGridState {
  if (state.topology === '1' || state.panes.length === 0) return state;
  const remaining = state.panes.filter((id) => validIds.has(id));
  if (remaining.length === state.panes.length) return state;
  if (remaining.length <= 1) {
    return { topology: '1', panes: [], ratio: 0.5 };
  }
  let topology = state.topology;
  if (remaining.length === 2 && maxPanesForTopology(topology) > 2) topology = '2h';
  else if (remaining.length === 3 && maxPanesForTopology(topology) > 3) topology = '3m';
  return { ...state, topology, panes: remaining };
}

/** Remaps persisted session IDs after `workbench_restore` assigns new live session IDs. */
export function remapGridSessionIds(state: WorkbenchGridState, restored: Record<string, string>): WorkbenchGridState {
  if (!state.panes.length) return state;
  let changed = false;
  const seen = new Set<string>();
  const nextPanes: string[] = [];
  for (const id of state.panes) {
    const mapped = restored[id] ?? id;
    if (mapped !== id) changed = true;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      nextPanes.push(mapped);
    } else {
      changed = true;
    }
  }
  return changed ? { ...state, panes: nextPanes } : state;
}

/** CSS grid placement (`gridColumn` / `gridRow`) for one pane index within a topology. */
export function paneGridPlacement(topology: WorkbenchGridTopology, paneIndex: number): PaneGridPlacement | undefined {
  if (topology === '1' || paneIndex < 0) return undefined;
  switch (topology) {
    case '2h':
      return { gridColumn: paneIndex + 1, gridRow: 1 };
    case '2v':
      return { gridColumn: 1, gridRow: paneIndex + 1 };
    case '3c':
      return { gridColumn: paneIndex + 1, gridRow: 1 };
    case '3m':
      if (paneIndex === 0) return { gridColumn: 1, gridRow: '1 / span 2' };
      if (paneIndex === 1) return { gridColumn: 2, gridRow: 1 };
      return { gridColumn: 2, gridRow: 2 };
    case '4g':
      return { gridColumn: (paneIndex % 2) + 1, gridRow: Math.floor(paneIndex / 2) + 1 };
    case '4c':
      return { gridColumn: paneIndex + 1, gridRow: 1 };
  }
}

/** Directional & cyclic keyboard navigation between visible grid panes. */
export function focusAdjacentPane(
  visiblePanes: readonly string[],
  focusedId: string | null,
  direction: GridDirection,
  topology: WorkbenchGridTopology,
): string | null {
  if (visiblePanes.length < 2) return null;
  const index = focusedId ? visiblePanes.indexOf(focusedId) : -1;
  if (index < 0) return visiblePanes[0] ?? null;

  if (direction === 'next') return visiblePanes[(index + 1) % visiblePanes.length] ?? null;
  if (direction === 'prev') return visiblePanes[(index - 1 + visiblePanes.length) % visiblePanes.length] ?? null;

  switch (topology) {
    case '2h':
    case '3c':
    case '4c':
      if (direction === 'left') return visiblePanes[Math.max(0, index - 1)] ?? null;
      if (direction === 'right') return visiblePanes[Math.min(visiblePanes.length - 1, index + 1)] ?? null;
      return null;
    case '2v':
      if (direction === 'up') return visiblePanes[Math.max(0, index - 1)] ?? null;
      if (direction === 'down') return visiblePanes[Math.min(visiblePanes.length - 1, index + 1)] ?? null;
      return null;
    case '3m':
      if (direction === 'right' && index === 0) return visiblePanes[1] ?? null;
      if (direction === 'left' && (index === 1 || index === 2)) return visiblePanes[0] ?? null;
      if (direction === 'down' && index === 1) return visiblePanes[2] ?? null;
      if (direction === 'up' && index === 2) return visiblePanes[1] ?? null;
      return null;
    case '4g':
      if (direction === 'right' && index % 2 === 0 && index + 1 < visiblePanes.length) return visiblePanes[index + 1] ?? null;
      if (direction === 'left' && index % 2 === 1) return visiblePanes[index - 1] ?? null;
      if (direction === 'down' && index < 2 && index + 2 < visiblePanes.length) return visiblePanes[index + 2] ?? null;
      if (direction === 'up' && index >= 2) return visiblePanes[index - 2] ?? null;
      return null;
    default:
      return null;
  }
}

export function readStoredGridLayout(): WorkbenchGridState {
  try {
    const raw = localStorage.getItem(WORKBENCH_GRID_STORAGE_KEY);
    if (!raw) return DEFAULT_GRID_STATE;
    return normalizeGridState(JSON.parse(raw) as Partial<WorkbenchGridState>);
  } catch {
    return DEFAULT_GRID_STATE;
  }
}

export function writeStoredGridLayout(state: WorkbenchGridState): void {
  try {
    const clean = normalizeGridState(state);
    if (clean.topology === '1' && clean.panes.length === 0) {
      localStorage.removeItem(WORKBENCH_GRID_STORAGE_KEY);
    } else {
      localStorage.setItem(WORKBENCH_GRID_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    /* Storage is optional; degrade silently. */
  }
}

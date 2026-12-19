import type { AcpTimelineItem } from '../../../types/acp';

export type FollowModeState = {
  enabled: boolean;
  paused: boolean;
  lastFollowedKey: string | null;
  pendingLatestPath: string | null;
  pendingLatestKey: string | null;
};

export type LatestAgentEdit = {
  path: string;
  stepId: string;
  revisionKey: string;
};

const STORAGE_KEY = 'cliora:acp-inspector-follow:v1';

export function initialFollowModeState(enabled = false): FollowModeState {
  return {
    enabled,
    paused: false,
    lastFollowedKey: null,
    pendingLatestPath: null,
    pendingLatestKey: null,
  };
}

export function readSessionFollowPref(sessionId: string): boolean {
  if (typeof window === 'undefined' || !sessionId) return false;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const map = JSON.parse(raw) as Record<string, boolean>;
    return Boolean(map[sessionId]);
  } catch {
    return false;
  }
}

export function writeSessionFollowPref(sessionId: string, enabled: boolean): void {
  if (typeof window === 'undefined' || !sessionId) return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const map: Record<string, boolean> = raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    if (enabled) map[sessionId] = true;
    else delete map[sessionId];
    // Cap stored keys to prevent unbounded localStorage growth.
    const keys = Object.keys(map);
    if (keys.length > 100) {
      for (const old of keys.slice(0, keys.length - 100)) {
        delete map[old];
      }
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

/**
 * Finds the most recently edited/written file path in an ACP timeline.
 * Returns a stable `revisionKey` that changes whenever a new edit step lands
 * or its diff payload grows, so Follow Mode reacts accurately without thrashing.
 */
export function extractLatestAgentEditedPath(
  timeline: readonly AcpTimelineItem[],
): LatestAgentEdit | null {
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i];
    if (item.kind !== 'tool') continue;
    const content = item.content ?? [];
    for (let c = content.length - 1; c >= 0; c -= 1) {
      const piece = content[c];
      if (piece.type === 'diff' && piece.path) {
        const sizeSig = (piece.newText?.length ?? 0) + (piece.oldText?.length ?? 0);
        return {
          path: piece.path,
          stepId: item.id,
          revisionKey: `${item.id}:diff:${c}:${piece.path}:${sizeSig}`,
        };
      }
    }
    if (item.toolKind === 'edit' || item.toolKind === 'delete' || item.toolKind === 'move') {
      const locations = item.locations ?? [];
      for (let l = locations.length - 1; l >= 0; l -= 1) {
        const loc = locations[l];
        if (loc.path) {
          return {
            path: loc.path,
            stepId: item.id,
            revisionKey: `${item.id}:loc:${l}:${loc.path}`,
          };
        }
      }
    }
  }
  return null;
}

/**
 * Transitions Follow Mode when a new Agent file edit is observed.
 * - Disabled: no-op.
 * - Enabled & active: returns `autoSwitchTo` so Inspector focuses the new file.
 * - Enabled & paused (user took control): NEVER steals focus; records `pendingLatestPath`
 *   so the UI can display a calm 1-click "Resume follow" cue.
 */
export function reduceFollowOnAgentEdit(
  state: FollowModeState,
  latest: LatestAgentEdit | null,
): { state: FollowModeState; autoSwitchTo: string | null } {
  if (!state.enabled || !latest) {
    return { state, autoSwitchTo: null };
  }
  if (latest.revisionKey === state.lastFollowedKey || latest.revisionKey === state.pendingLatestKey) {
    return { state, autoSwitchTo: null };
  }
  if (state.paused) {
    return {
      state: {
        ...state,
        pendingLatestPath: latest.path,
        pendingLatestKey: latest.revisionKey,
      },
      autoSwitchTo: null,
    };
  }
  return {
    state: {
      ...state,
      lastFollowedKey: latest.revisionKey,
      pendingLatestPath: null,
      pendingLatestKey: null,
    },
    autoSwitchTo: latest.path,
  };
}

/** Pause Follow Mode when the user manually switches files or scrolls the Diff viewer. */
export function pauseFollowMode(state: FollowModeState): FollowModeState {
  if (!state.enabled || state.paused) return state;
  return { ...state, paused: true };
}

/** Resume Follow Mode and jump immediately to the latest edited file if available. */
export function resumeFollowMode(
  state: FollowModeState,
  latest: LatestAgentEdit | null,
): { state: FollowModeState; jumpTo: string | null } {
  const nextPath = state.pendingLatestPath ?? latest?.path ?? null;
  const nextKey = state.pendingLatestKey ?? latest?.revisionKey ?? state.lastFollowedKey;
  return {
    state: {
      ...state,
      enabled: true,
      paused: false,
      lastFollowedKey: nextKey,
      pendingLatestPath: null,
      pendingLatestKey: null,
    },
    jumpTo: nextPath,
  };
}

import { useSyncExternalStore } from 'react';

/**
 * Interface density: the size of controls, rows, text and gaps across the app. Unrelated to the
 * terminal's line spacing, which terminalPreferences.ts also calls density.
 */
export type InterfaceDensity = 'compact' | 'standard' | 'relaxed';
export type InterfaceDensityPreference = 'auto' | InterfaceDensity;

export const INTERFACE_DENSITY_PREFERENCES: readonly InterfaceDensityPreference[] = ['auto', 'compact', 'standard', 'relaxed'];

/** Below this many device pixels per CSS pixel, automatic picks compact. 1080p at 100% and 125% are below it. */
export const COMPACT_BELOW_PIXEL_RATIO = 1.5;

export interface DensityMetrics {
  /** --control-h */
  control: number;
  /** --control-h-sm */
  controlSmall: number;
  /** --row-h */
  row: number;
  /** --row-h-compact */
  rowCompact: number;
  /** Two-line option in a picker, at the top level and nested under a parent. */
  rowDetail: number;
  rowDetailNested: number;
  /** Heading-only option in a picker. */
  rowGroup: number;
}

/** Heights JavaScript lays out with. The first four mirror tokens.css; a native test compares them. */
export const DENSITY_METRICS: Record<InterfaceDensity, DensityMetrics> = {
  compact: { control: 28, controlSmall: 24, row: 32, rowCompact: 28, rowDetail: 44, rowDetailNested: 40, rowGroup: 28 },
  standard: { control: 32, controlSmall: 28, row: 36, rowCompact: 32, rowDetail: 48, rowDetailNested: 44, rowGroup: 30 },
  relaxed: { control: 36, controlSmall: 32, row: 40, rowCompact: 36, rowDetail: 52, rowDetailNested: 48, rowGroup: 32 },
};

export interface InterfaceDensityState {
  preference: InterfaceDensityPreference;
  /** What the interface uses now: the preference, or what automatic resolved to. */
  density: InterfaceDensity;
}

const STORAGE_KEY = 'cliora:interface-density';

export function densityForPixelRatio(ratio: unknown): InterfaceDensity {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return 'standard';
  return ratio < COMPACT_BELOW_PIXEL_RATIO ? 'compact' : 'standard';
}

export function parseDensityPreference(raw: unknown): InterfaceDensityPreference {
  return raw === 'compact' || raw === 'standard' || raw === 'relaxed' ? raw : 'auto';
}

function readPreference(): InterfaceDensityPreference {
  try { return parseDensityPreference(localStorage.getItem(STORAGE_KEY)); }
  catch { return 'auto'; }
}

function resolve(preference: InterfaceDensityPreference): InterfaceDensityState {
  const ratio = typeof window === 'undefined' ? undefined : window.devicePixelRatio;
  return { preference, density: preference === 'auto' ? densityForPixelRatio(ratio) : preference };
}

let snapshot = resolve(readPreference());
const listeners = new Set<() => void>();

function commit(next: InterfaceDensityState) {
  if (next.preference === snapshot.preference && next.density === snapshot.density) return;
  snapshot = next;
  // Only an attribute changes: no component remounts, so drafts, scroll and terminals stay as they
  // are. It is written before subscribers run, so their layout effects measure the new density.
  document.documentElement.dataset.density = next.density;
  for (const listener of listeners) listener();
}

export function getInterfaceDensity(): InterfaceDensityState {
  return snapshot;
}

export function subscribeInterfaceDensity(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useInterfaceDensity(): InterfaceDensityState {
  return useSyncExternalStore(subscribeInterfaceDensity, getInterfaceDensity, getInterfaceDensity);
}

export function setInterfaceDensity(preference: InterfaceDensityPreference) {
  try { localStorage.setItem(STORAGE_KEY, preference); } catch { /* Storage is optional. */ }
  commit(resolve(preference));
}

/**
 * Applies the saved density and follows the display. main.tsx calls it once before React renders, so
 * the first frame already has its final sizes.
 */
export function startInterfaceDensity(): () => void {
  snapshot = resolve(readPreference());
  document.documentElement.dataset.density = snapshot.density;

  // A resolution query matches one exact ratio, so each change needs a new query.
  let query: MediaQueryList | null = null;
  const watch = () => {
    query?.removeEventListener('change', recheck);
    query = typeof window.matchMedia === 'function' ? window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`) : null;
    query?.addEventListener('change', recheck);
  };
  let ratio = window.devicePixelRatio;
  function recheck() {
    if (window.devicePixelRatio !== ratio) {
      ratio = window.devicePixelRatio;
      watch();
    }
    commit(resolve(snapshot.preference));
  }
  // Another window changed the preference (a null key means storage was cleared).
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) commit(resolve(readPreference()));
  };
  watch();
  // Not every webview reports a move between displays through the query; these catch the rest.
  window.addEventListener('resize', recheck);
  window.addEventListener('focus', recheck);
  window.addEventListener('storage', onStorage);
  return () => {
    query?.removeEventListener('change', recheck);
    window.removeEventListener('resize', recheck);
    window.removeEventListener('focus', recheck);
    window.removeEventListener('storage', onStorage);
  };
}

import { useSyncExternalStore } from 'react';

/**
 * Interface density: the size of controls, rows, text and gaps across the app. Unrelated to the
 * terminal's line spacing, which terminalPreferences.ts also calls density.
 */
export type InterfaceDensity = 'compact' | 'standard' | 'relaxed';
export type InterfaceDensityPreference = 'auto' | InterfaceDensity;

export const INTERFACE_DENSITY_PREFERENCES: readonly InterfaceDensityPreference[] = ['auto', 'compact', 'standard', 'relaxed'];

/** From this available screen height (CSS pixels) on, automatic picks relaxed. Compact is only ever chosen by hand. */
export const RELAXED_FROM_SCREEN_HEIGHT = 1440;

export interface DensityMetrics {
  /** --control-h */
  control: number;
  /** --control-h-sm */
  controlSmall: number;
  /** --row-h */
  row: number;
  /** --row-h-compact */
  rowCompact: number;
  /** --row-h-detail, for a name above a second line of context. */
  rowTwoLine: number;
  /** Two-line option in a picker, at the top level and nested under a parent. */
  rowDetail: number;
  rowDetailNested: number;
  /** Heading-only option in a picker. */
  rowGroup: number;
}

/** Heights JavaScript lays out with. A native test checks shared heights against tokens.css. */
export const DENSITY_METRICS: Record<InterfaceDensity, DensityMetrics> = {
  compact: { control: 28, controlSmall: 24, row: 30, rowCompact: 26, rowTwoLine: 40, rowDetail: 40, rowDetailNested: 36, rowGroup: 26 },
  standard: { control: 36, controlSmall: 30, row: 44, rowCompact: 36, rowTwoLine: 60, rowDetail: 52, rowDetailNested: 48, rowGroup: 32 },
  relaxed: { control: 40, controlSmall: 34, row: 50, rowCompact: 40, rowTwoLine: 66, rowDetail: 58, rowDetailNested: 54, rowGroup: 36 },
};

export interface InterfaceDensityState {
  preference: InterfaceDensityPreference;
  /** What the interface uses now: the preference, or what automatic resolved to. */
  density: InterfaceDensity;
}

const STORAGE_KEY = 'cliora:interface-density';

export function densityForScreenHeight(height: unknown): InterfaceDensity {
  return typeof height === 'number' && Number.isFinite(height) && height >= RELAXED_FROM_SCREEN_HEIGHT ? 'relaxed' : 'standard';
}

export function parseDensityPreference(raw: unknown): InterfaceDensityPreference {
  return raw === 'compact' || raw === 'standard' || raw === 'relaxed' ? raw : 'auto';
}

function readPreference(): InterfaceDensityPreference {
  try { return parseDensityPreference(localStorage.getItem(STORAGE_KEY)); }
  catch { return 'auto'; }
}

function resolve(preference: InterfaceDensityPreference): InterfaceDensityState {
  const height = typeof window === 'undefined' ? undefined : window.screen?.availHeight;
  return { preference, density: preference === 'auto' ? densityForScreenHeight(height) : preference };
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

  // A resolution query matches one exact ratio, so each change needs a new query. Scaling a display
  // changes its height in CSS pixels too.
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
  // Displays with the same scale differ only in height, which the query does not see. Chromium reports
  // that on the screen object; the window events catch webviews that report nothing.
  const display = window.screen as (Screen & Partial<EventTarget>) | undefined;
  display?.addEventListener?.('change', recheck);
  window.addEventListener('resize', recheck);
  window.addEventListener('focus', recheck);
  window.addEventListener('storage', onStorage);
  return () => {
    query?.removeEventListener('change', recheck);
    display?.removeEventListener?.('change', recheck);
    window.removeEventListener('resize', recheck);
    window.removeEventListener('focus', recheck);
    window.removeEventListener('storage', onStorage);
  };
}

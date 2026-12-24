/** One stored width for the expanded sidebar: every page shares it, so its frame never moves between them. */
export const DEFAULT_SIDEBAR_WIDTH = 248;
export const MIN_SIDEBAR_WIDTH = 216;
export const MAX_SIDEBAR_WIDTH = 392;
/** The folded sidebar; `--rail-folded-w` in shell.css. */
export const FOLDED_SIDEBAR_WIDTH = 52;
const KEY = 'cliora:workbench-rail-width';

export function readSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(KEY));
    if (Number.isFinite(raw) && raw >= MIN_SIDEBAR_WIDTH && raw <= MAX_SIDEBAR_WIDTH) return Math.round(raw);
  } catch { /* Storage is optional. */ }
  return DEFAULT_SIDEBAR_WIDTH;
}

/** Stores the nearest allowed width and returns it. */
export function storeSidebarWidth(next: number): number {
  const width = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(next)));
  try { localStorage.setItem(KEY, String(width)); } catch { /* Storage is optional. */ }
  return width;
}

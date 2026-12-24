import { useSyncExternalStore } from 'react';
import { INSPECTOR_OVERVIEW_MAX_WIDTH, INSPECTOR_OVERVIEW_MIN_WIDTH } from './inspectorModel';

const KEY = 'cliora:acp-inspector-width';

/** The chosen drawer width, shared by every conversation; null follows the default. */
function read(): number | null {
  try {
    const width = Number(localStorage.getItem(KEY) ?? NaN);
    return Number.isFinite(width) && width >= INSPECTOR_OVERVIEW_MIN_WIDTH && width <= INSPECTOR_OVERVIEW_MAX_WIDTH ? width : null;
  } catch { return null; }
}

let current = read();
const listeners = new Set<() => void>();

function commit(next: number | null) {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** `persist: false` previews a width while the splitter is still being dragged. */
export function setInspectorWidth(next: number | null, persist = true) {
  commit(next);
  if (!persist) return;
  try {
    if (next === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(next));
  } catch { /* Storage is optional. */ }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === KEY || event.key === null) commit(read());
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useInspectorWidth(): number | null {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

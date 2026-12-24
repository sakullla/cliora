import { useEffect, useSyncExternalStore } from 'react';

/** A run on this computer that is replacing the files of one CLI. `headline` says what it does. */
export type CliUpdate = { tool: string; headline: string };

let running: CliUpdate | null = null;
const listeners = new Set<() => void>();
function publish(next: CliUpdate | null) {
  if (running?.tool === next?.tool && running?.headline === next?.headline) return;
  running = next;
  for (const listener of listeners) listener();
}

/** The 工具 page owns the run and stays mounted behind the other pages. */
export function usePublishCliUpdate(tool: string, headline: string) {
  useEffect(() => { publish(tool ? { tool, headline } : null); }, [tool, headline]);
  useEffect(() => () => publish(null), []);
}

/** For every other place that applies a configuration: applying runs the CLI, so its own has to wait. */
export function useCliUpdate(): CliUpdate | null {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => running);
}

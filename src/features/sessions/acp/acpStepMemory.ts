import type { AcpToolCall } from '../../../types/acp';

/**
 * When each step first showed as running, and how long settled ones took (R18). The
 * protocol carries no timestamps, so the view times what it sees.
 *
 * The maps live outside React, like the other view memory, so a folded or unrendered
 * step keeps its number. Both are bounded the same way: a conversation of any length
 * keeps at most STEP_MEMORY numbers, and the oldest one is dropped first, so a long run
 * never grows this memory without limit. A step that settles moves from one map to the
 * other: the running entry is deleted, so the two never both hold the same key.
 *
 * This module holds no React and none of the view's state, so a Node test can drive the
 * same memory the app uses.
 */
const stepStarts = new Map<string, number>();
const stepTakes = new Map<string, number>();

/** Numbers one conversation's step memory keeps per map. */
export const STEP_MEMORY = 800;

/** Remember a number, dropping the oldest one when the map is full. */
function keep(map: Map<string, number>, key: string, value: number) {
  if (!map.has(key) && map.size >= STEP_MEMORY) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function isRunningStatus(status: AcpToolCall['status']): boolean {
  return status === 'pending' || status === 'in_progress' || status === 'paused';
}

/** Is this call still running (so its time counts up instead of settling)? */
export function stepRunning(status: AcpToolCall['status']): boolean {
  return isRunningStatus(status);
}

/**
 * How long this step has been running (counted from when the view first saw it), or how
 * long it took once it settled; null when the view never saw it running.
 */
export function rememberStep(key: string, status: AcpToolCall['status'], now: number): number | null {
  if (isRunningStatus(status)) {
    let started = stepStarts.get(key);
    if (started === undefined) {
      keep(stepStarts, key, now);
      started = now;
    }
    return now - started;
  }
  const known = stepTakes.get(key);
  if (known !== undefined) return known;
  const started = stepStarts.get(key);
  if (started === undefined) return null;
  const took = Math.max(0, now - started);
  stepStarts.delete(key);
  keep(stepTakes, key, took);
  return took;
}

/** How many numbers the memory holds (tests and measurements). */
export function stepMemorySizes(): { starts: number; takes: number } {
  return { starts: stepStarts.size, takes: stepTakes.size };
}

/** Everything this memory holds is forgotten (tests and measurements). */
export function resetStepMemory(): void {
  stepStarts.clear();
  stepTakes.clear();
}

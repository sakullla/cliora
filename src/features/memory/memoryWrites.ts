import { native } from '../../lib/native';
import type { MemoryReadRequest, MemoryTarget } from '../../types/native';

export function isExternalChange(error: unknown): boolean {
  const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
  return message.includes('外部修改');
}

export type MemoryConflict = { currentContent: string; path?: string };

/** The file already at a destination, or null when a write would create it. A failed read rejects. */
export async function inspectMemory(target: MemoryTarget, id: string): Promise<MemoryConflict | null> {
  const existing = await native.inspectMemoryDestination(target, id);
  return existing === null ? null : { currentContent: existing.text, path: existing.path };
}

/** Used for both a local draft and a cross-CLI copy. Only a confirmed
 * diff can edit an existing destination. A race must show the new diff. */
export async function writeMemoryDraft(
  target: MemoryTarget, id: string, text: string,
  approved: MemoryConflict | null,
  current: () => boolean,
  copySource?: MemoryReadRequest,
) {
  if (!approved) {
    const conflict = await inspectMemory(target, id);
    if (conflict) return { conflict };
  }
  if (!current()) return null;
  try {
    const saved = await native.saveMemory({
      target, id, text, baseline: approved?.currentContent ?? '',
      expectedExists: Boolean(approved), confirmExternal: Boolean(approved), copySource,
    });
    return { conflict: null, saved };
  } catch (error) {
    if (!isExternalChange(error) || !current()) throw error;
    const conflict = await inspectMemory(target, id);
    if (!conflict) throw error;
    return { conflict };
  }
}

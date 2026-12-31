import { native } from '../../lib/native';
import type { MemoryReadRequest, MemoryTarget } from '../../types/native';

export function isExternalChange(error: unknown): boolean {
  const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
  return message.includes('外部修改');
}

export type MemoryConflict = { currentContent: string };

/** Used for both a local draft and a cross-CLI copy. Only a confirmed
 * diff can edit an existing destination. A race must show the new diff. */
export async function writeMemoryDraft(
  target: MemoryTarget, id: string, text: string,
  approved: MemoryConflict | null,
  current: () => boolean,
  copySource?: MemoryReadRequest,
) {
  const inspect = async () => {
    const existing = await native.inspectMemoryDestination(target, id);
    return existing === null ? null : { currentContent: existing.text };
  };
  if (!approved) {
    const conflict = await inspect();
    if (conflict) return { conflict };
  }
  if (!current()) return null;
  try {
    await native.saveMemory({
      target, id, text, baseline: approved?.currentContent ?? '',
      expectedExists: Boolean(approved), confirmExternal: Boolean(approved), copySource,
    });
    return { conflict: null };
  } catch (error) {
    if (!isExternalChange(error) || !current()) throw error;
    const conflict = await inspect();
    if (!conflict) throw error;
    return { conflict };
  }
}

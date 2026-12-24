import type { AcpAttachment, AcpQueue, AcpQueuedAttachment, AcpQueuedPrompt, AcpSessionSnapshot } from '../../../types/acp';
import type { ComposerAttachment } from './composerModel';

/**
 * The prompts waiting to be sent to one conversation while its turn runs (R11).
 *
 * The queue belongs to the session host, not to this view: a local conversation's
 * queue lives in the desktop host and is kept with the restore record, so a restart
 * brings it back; an SSH conversation's queue lives in the remote session kernel, which
 * sends the next prompt itself when a turn ends, also while this desktop is away. The
 * host decides when the head goes out (see src-tauri/src/acp/queue.rs); this module
 * only reads the queue from the snapshot and forwards the person's changes.
 */

export type QueuedPrompt = AcpQueuedPrompt;
export type AcpQueueState = AcpQueue;

export const EMPTY_QUEUE: AcpQueueState = Object.freeze({ items: Object.freeze([]) as unknown as AcpQueuedPrompt[], paused: false, error: '' });

/** The queue a snapshot carries; an older host or a test fixture without one has none. */
export function queueOf(snapshot: Pick<AcpSessionSnapshot, 'queue'> | null | undefined): AcpQueueState {
  const queue = snapshot?.queue;
  return queue && Array.isArray(queue.items) ? queue : EMPTY_QUEUE;
}

/** How a waiting prompt names its attachments. */
export function queuedLabels(items: readonly ComposerAttachment[]): AcpQueuedAttachment[] {
  return items.map((item) => ({ kind: item.type, name: item.name }));
}

let restoredSeq = 0;

/** A prompt taken out of the queue goes back into the input with its attachments. */
export function composerAttachments(attachments: readonly AcpAttachment[], labels: readonly AcpQueuedAttachment[]): ComposerAttachment[] {
  const usedIndices = new Set<number>();
  let nextImage = 1;
  let nextFile = 1;
  return attachments.flatMap((attachment, index): ComposerAttachment[] => {
    const id = `requeued-${Date.now().toString(36)}-${(restoredSeq += 1)}`;
    const name = labels[index]?.name;
    if (attachment.type === 'image') {
      const size = Math.floor((attachment.dataBase64.length * 3) / 4);
      const parsed = name?.match(/^(?:图片|Image)\s+(\d+)(?=\s*·|$)/i);
      let imageIndex = parsed ? Number(parsed[1]) : 0;
      if (!Number.isInteger(imageIndex) || imageIndex < 1 || usedIndices.has(imageIndex)) {
        while (usedIndices.has(nextImage)) nextImage += 1;
        imageIndex = nextImage;
      }
      usedIndices.add(imageIndex);
      nextImage = Math.max(nextImage, imageIndex + 1);
      return [{ id, type: 'image', name: name || attachment.mimeType, mimeType: attachment.mimeType, dataBase64: attachment.dataBase64, size, index: imageIndex }];
    }
    if (attachment.type === 'file') {
      const parts = attachment.path.split(/[\\/]+/).filter(Boolean);
      const fileIndex = nextFile;
      nextFile += 1;
      return [{ id, type: 'file', name: name || parts[parts.length - 1] || attachment.path, path: attachment.path, index: fileIndex }];
    }
    return [];
  });
}

/** A one-line preview of a queued prompt. */
export function queuePreview(text: string, max = 120): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Every queued prompt's text, separated by a blank line (the "copy all" action). */
export function queueCopyText(items: readonly Pick<QueuedPrompt, 'text'>[]): string {
  return items.map((item) => item.text).join('\n\n');
}

// A prompt typed while the session is idle goes straight to the host. Until the host
// answers, nothing else of the same session goes out, in whichever view it was typed.
const sending = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

function emit(sessionId: string) {
  const set = listeners.get(sessionId);
  if (set) for (const listener of [...set]) listener();
}

export function subscribeAcpSending(sessionId: string, listener: () => void): () => void {
  let set = listeners.get(sessionId);
  if (!set) listeners.set(sessionId, set = new Set());
  set.add(listener);
  return () => {
    const current = listeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (!current.size) listeners.delete(sessionId);
  };
}

/** Whether a send of this session waits for the host (the same in every view). */
export function acpQueueSending(sessionId: string): boolean {
  return sending.has(sessionId);
}

/** A prompt is handed to the host; false while another send of this session waits. */
export function beginAcpSend(sessionId: string): boolean {
  if (sending.has(sessionId)) return false;
  sending.add(sessionId);
  emit(sessionId);
  return true;
}

/** The host answered a send. */
export function endAcpSend(sessionId: string) {
  if (sending.delete(sessionId)) emit(sessionId);
}

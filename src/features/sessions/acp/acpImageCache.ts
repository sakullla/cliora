import { createContext } from 'react';
import type { AcpTimelineItem } from '../../../types/acp';

/**
 * The pictures a person sent, kept in front-end memory only (R12). The snapshot still
 * carries no image data: a sent image is bound, as a Blob URL, to the user message the
 * host published for its prompt, and the session's URLs are revoked when it is closed.
 * After a restart, a restore or a replay there is nothing here and the message shows a
 * named placeholder instead.
 */

export type CachedImage = {
  url: string;
  /** The file name, or null for a pasted picture without one. */
  name: string | null;
};

export type SentImage = { name: string; mimeType: string; dataBase64: string };

type Expectation = { before: Set<string>; images: SentImage[] };
type BoundImage = CachedImage & { bytes: number };

const EMPTY: readonly CachedImage[] = Object.freeze([]);
// A prompt can include eight 5 MiB images. Keep room for one such prompt and
// evict old previews even when short text keeps the timeline under its budget.
const PREVIEW_BYTES = 48 * 1024 * 1024;
const PREVIEW_COUNT = 24;
const bound = new Map<string, Map<string, readonly BoundImage[]>>();
const expected = new Map<string, Expectation>();
const listeners = new Set<() => void>();

/** The session id of the conversation rendering a message. */
export const AcpSessionContext = createContext<string>('');
/** The CLI the conversation runs: the agent's name in the timeline carries its icon. */
export const AcpToolContext = createContext<string>('');

function notify() {
  for (const listener of [...listeners]) listener();
}

export function subscribeAcpImages(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readAcpImages(sessionId: string, messageId: string): readonly CachedImage[] {
  return bound.get(sessionId)?.get(messageId) ?? EMPTY;
}

/** A pasted picture's name is its media type or nothing: only a real file name names it. */
export function imageFileName(name: string | null | undefined): string | null {
  const value = (name ?? '').trim();
  if (!value || value === 'image' || /^image\/[\w.+-]+$/i.test(value)) return null;
  return value;
}

/** The ids of the person's own messages, taken before a prompt is sent. */
export function userMessageIds(timeline: readonly AcpTimelineItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of timeline) if (item.kind === 'message' && item.role === 'user' && !item.subagent) ids.add(item.id);
  return ids;
}

/** A prompt with images was accepted: its pictures belong to the next new user message
 *  with image attachments. Only one prompt is in flight at a time, so the match is unique. */
export function expectAcpImages(sessionId: string, before: Set<string>, images: SentImage[]) {
  if (!sessionId || !images.length) return;
  expected.set(sessionId, { before, images });
}

function cachedImage(image: SentImage): BoundImage | null {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  try {
    const binary = atob(image.dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return {
      url: URL.createObjectURL(new Blob([bytes], { type: image.mimeType })),
      name: imageFileName(image.name),
      bytes: bytes.length,
    };
  } catch {
    return null;
  }
}

/** Binds waiting pictures to the user messages the host has published meanwhile. */
export function bindAcpImages(sessionId: string, timeline: readonly AcpTimelineItem[]) {
  const next = expected.get(sessionId);
  if (!next) return;
  const messages = bound.get(sessionId) ?? new Map<string, readonly BoundImage[]>();
  const target = timeline.find((item) => item.kind === 'message' && item.role === 'user' && !item.subagent
    && !next.before.has(item.id) && !messages.has(item.id) && hasImageAttachment(item));
  if (!target) return;
  expected.delete(sessionId);
  const images = next.images.map(cachedImage).filter((image): image is BoundImage => image !== null);
  if (!images.length) return;
  messages.set(target.id, images);
  let bytes = 0;
  let count = 0;
  for (const group of messages.values()) {
    count += group.length;
    for (const image of group) bytes += image.bytes;
  }
  for (const [id, group] of messages) {
    if (count <= PREVIEW_COUNT && bytes <= PREVIEW_BYTES) break;
    messages.delete(id);
    count -= group.length;
    for (const image of group) {
      bytes -= image.bytes;
      revokeUrl(image.url);
    }
  }
  if (messages.size) bound.set(sessionId, messages);
  else bound.delete(sessionId);
  notify();
}

function revokeUrl(url: string) {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

/**
 * Migrates cached sent-image previews from a provisional local message id (e.g. `turn-1-user`)
 * to the agent-confirmed message id when ACP v2 rekeys a user message (R9).
 */
export function rekeyAcpImages(sessionId: string, fromMessageId: string, toMessageId: string): boolean {
  if (!sessionId || !fromMessageId || !toMessageId || fromMessageId === toMessageId) return false;
  const messages = bound.get(sessionId);
  if (!messages) return false;
  const cached = messages.get(fromMessageId);
  if (!cached) return false;
  messages.delete(fromMessageId);
  const existing = messages.get(toMessageId);
  if (!existing) {
    messages.set(toMessageId, cached);
  } else if (existing !== cached) {
    for (const image of cached) revokeUrl(image.url);
  }
  notify();
  return true;
}

type UserMessage = Extract<AcpTimelineItem, { kind: 'message' }>;

function mainUserMessages(timeline: readonly AcpTimelineItem[] | undefined): UserMessage[] {
  if (!timeline?.length) return [];
  const result: UserMessage[] = [];
  for (const item of timeline) {
    if (item.kind === 'message' && item.role === 'user' && !item.subagent) result.push(item);
  }
  return result;
}

function hasImageAttachment(message: UserMessage): boolean {
  return !!message.attachments?.some((attachment) => attachment.type === 'image');
}

/** Rejects candidates whose non-empty `turnId` belongs to a different turn than `prev`. */
function turnCompatible(prev: UserMessage | undefined, next: UserMessage): boolean {
  if (!prev) return true;
  if (prev.turnId && next.turnId && prev.turnId !== next.turnId) return false;
  return true;
}

/**
 * Detects user messages rekeyed between two snapshots of the same session (ACP v2
 * `finish_insertion` renaming `turn-N-user` -> `messageId`) and migrates their cached
 * preview Blob URLs and releases previews belonging to trimmed messages.
 */
export function migrateAcpImagesOnTimelineChange(
  sessionId: string,
  previousTimeline: readonly AcpTimelineItem[] | undefined,
  nextTimeline: readonly AcpTimelineItem[],
  confirmedMessageId?: string | null,
): boolean {
  const messages = bound.get(sessionId);
  if (!messages?.size) return false;

  const nextIds = userMessageIds(nextTimeline);
  const missingIds = [...messages.keys()].filter((id) => !nextIds.has(id));
  if (!missingIds.length) return false;
  const nextUsers = mainUserMessages(nextTimeline);
  const hasPrevious = previousTimeline !== undefined;
  const prevUsers = mainUserMessages(previousTimeline);
  const prevIds = new Set(prevUsers.map((item) => item.id));
  const prevById = new Map<string, { item: UserMessage; index: number }>();
  prevUsers.forEach((item, index) => prevById.set(item.id, { item, index }));

  let migrated = false;
  for (const oldId of missingIds) {
    const prevEntry = prevById.get(oldId);
    // When previousTimeline is known, skip cached keys that were already absent from it
    // (e.g. trimmed earlier turns) so stale entries can never hijack a later turn's id.
    if (hasPrevious && !prevEntry) continue;

    const candidates = nextUsers.filter((item) => !messages.has(item.id) && !prevIds.has(item.id) && turnCompatible(prevEntry?.item, item));
    if (!candidates.length) continue;

    let match: UserMessage | undefined;
    if (confirmedMessageId) {
      match = candidates.find((item) => item.id === confirmedMessageId && (
        prevEntry
          ? ((prevEntry.item.turnId && item.turnId === prevEntry.item.turnId)
            || hasImageAttachment(item)
            || item.text === prevEntry.item.text)
          : missingIds.length === 1
      ));
    }
    if (!match && prevEntry?.item.turnId) {
      const sameTurn = candidates.filter((item) => item.turnId === prevEntry.item.turnId);
      match = sameTurn.find(hasImageAttachment) ?? sameTurn.find((item) => item.text === prevEntry.item.text) ?? sameTurn[0];
    }
    if (!match && prevEntry && prevUsers.length === nextUsers.length) {
      const atSamePos = nextUsers[prevEntry.index];
      if (atSamePos && !messages.has(atSamePos.id) && !prevIds.has(atSamePos.id) && turnCompatible(prevEntry.item, atSamePos)
        && (atSamePos.text === prevEntry.item.text || (hasImageAttachment(prevEntry.item) && hasImageAttachment(atSamePos)))) {
        match = atSamePos;
      }
    }

    if (match && rekeyAcpImages(sessionId, oldId, match.id)) {
      migrated = true;
    }
  }
  let removed = false;
  for (const id of missingIds) {
    const images = messages.get(id);
    if (!images) continue; // It was rekeyed above.
    messages.delete(id);
    for (const image of images) revokeUrl(image.url);
    removed = true;
  }
  if (!messages.size) bound.delete(sessionId);
  if (removed) notify();
  return migrated;
}

/** The session was closed: its URLs are revoked and its pictures forgotten. */
export function releaseAcpImages(sessionId: string) {
  expected.delete(sessionId);
  const messages = bound.get(sessionId);
  if (!messages) return;
  bound.delete(sessionId);
  for (const images of messages.values()) for (const image of images) revokeUrl(image.url);
  notify();
}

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

const EMPTY: readonly CachedImage[] = Object.freeze([]);
const bound = new Map<string, Map<string, readonly CachedImage[]>>();
const expected = new Map<string, Expectation[]>();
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
  const list = expected.get(sessionId) ?? [];
  list.push({ before, images });
  expected.set(sessionId, list);
}

function blobUrl(image: SentImage): string | null {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  try {
    const binary = atob(image.dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return URL.createObjectURL(new Blob([bytes], { type: image.mimeType }));
  } catch {
    return null;
  }
}

/** Binds waiting pictures to the user messages the host has published meanwhile. */
export function bindAcpImages(sessionId: string, timeline: readonly AcpTimelineItem[]) {
  const list = expected.get(sessionId);
  if (!list?.length) return;
  let changed = false;
  const messages = bound.get(sessionId) ?? new Map<string, readonly CachedImage[]>();
  while (list.length) {
    const next = list[0];
    const target = timeline.find((item) => item.kind === 'message' && item.role === 'user' && !item.subagent
      && !next.before.has(item.id) && !messages.has(item.id)
      && !!item.attachments?.some((attachment) => attachment.type === 'image'));
    if (!target) break;
    list.shift();
    const images: CachedImage[] = [];
    for (const image of next.images) {
      const url = blobUrl(image);
      if (url) images.push({ url, name: imageFileName(image.name) });
    }
    if (images.length) {
      messages.set(target.id, images);
      changed = true;
    }
  }
  if (!list.length) expected.delete(sessionId);
  if (changed) {
    bound.set(sessionId, messages);
    notify();
  }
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
 * preview Blob URLs so thumbnails stay visible instead of disappearing (R9).
 */
export function migrateAcpImagesOnTimelineChange(
  sessionId: string,
  previousTimeline: readonly AcpTimelineItem[] | undefined,
  nextTimeline: readonly AcpTimelineItem[],
  confirmedMessageId?: string | null,
): boolean {
  const messages = bound.get(sessionId);
  if (!messages?.size) return false;

  const nextUsers = mainUserMessages(nextTimeline);
  if (!nextUsers.length) return false;
  const nextIds = new Set(nextUsers.map((item) => item.id));
  const hasPrevious = previousTimeline !== undefined;
  const prevUsers = mainUserMessages(previousTimeline);
  const prevIds = new Set(prevUsers.map((item) => item.id));
  const prevById = new Map<string, { item: UserMessage; index: number }>();
  prevUsers.forEach((item, index) => prevById.set(item.id, { item, index }));
  const missingIds = [...messages.keys()].filter((id) => !nextIds.has(id));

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

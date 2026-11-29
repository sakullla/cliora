import type { AcpMediaRecord } from '../../../types/acp';

/**
 * The pictures a conversation holds, read from the host by id (R25).
 *
 * The snapshot carries a media record per picture — its type, size, the message or
 * tool call it belongs to and, when the bytes could not be kept, the reason — but
 * never the bytes. A view that shows a picture asks the store for it: the bytes are
 * read once per record, turned into a URL, and that URL stays alive while the session
 * does, so a snapshot, an increment or a session switch never pulls a picture out from
 * under a thumbnail that is still on screen. Closing the session revokes them all.
 *
 * A record with no bytes is not read at all: its reason is what the view shows, so a
 * missing picture is explained instead of drawn as an empty frame.
 *
 * This module holds the ownership rules with no browser and no React in them, so a
 * Node test can drive the same store the app uses. `acpMediaCache.ts` binds it to the
 * host command, Blob URLs and hooks.
 */

/** Why a picture cannot be shown: the host's closed set, or the read itself. */
export type MediaFailure = {
  code: 'oversize' | 'unsupported' | 'undecodable' | 'empty' | 'not-reported' | 'missing' | 'load';
  /** The host's own words for a failed read; never a secret, never a path. */
  detail?: string;
};

export type MediaView =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'failed'; failure: MediaFailure };

/** The bytes of one record, as the host hands them over. */
export type MediaBytes = { mimeType: string; dataBase64: string };

/** Where a decoded picture becomes a URL, and where it is given back. */
export type MediaUrlHost = {
  create: (mimeType: string, bytes: Uint8Array) => string | null;
  revoke: (url: string) => void;
};

/** Base64 to bytes; null when the payload is not base64 at all. */
export function decodeMedia(dataBase64: string): Uint8Array | null {
  try {
    const binary = atob(dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

/** Why a record cannot be shown, as the view says it. A record the host holds is
 *  read; one it does not is explained without a request. */
export function mediaFailure(record: AcpMediaRecord | null | undefined): MediaFailure | null {
  if (!record) return { code: 'missing' };
  if (record.available) return null;
  switch (record.reason) {
    case 'oversize':
    case 'unsupported':
    case 'undecodable':
    case 'empty':
      return { code: record.reason };
    default:
      return { code: 'not-reported' };
  }
}

/**
 * The media the agent sent back with one message (R12/R25). A record says which
 * message it arrived with, so a picture is bound to that message by id and never by
 * arrival order: a snapshot, an increment or a replay can never land it on another one.
 */
export function inboundMediaOf(media: readonly AcpMediaRecord[] | null | undefined, messageId: string): AcpMediaRecord[] {
  if (!media || !messageId) return [];
  return media.filter((record) => record.source === 'inbound' && record.messageId === messageId);
}

/** Does this message carry a picture the agent sent back? A row is handed the records
 *  only when it does, so a media update redraws the reply that holds the picture and
 *  not every other reply's Markdown. */
export function carriesInboundImage(media: readonly AcpMediaRecord[] | null | undefined, messageId: string): boolean {
  if (!media || !messageId) return false;
  return media.some((record) => record.source === 'inbound' && record.kind === 'image' && record.messageId === messageId);
}

/** The words a failure is said in: a translation key and its arguments, so the store
 *  needs no translator and every surface says the same thing (R25). */
export function mediaFailureMessage(failure: MediaFailure): { key: string; options?: Record<string, unknown> } {
  switch (failure.code) {
    case 'oversize': return { key: 'sessions.acpImageReasonOversize' };
    case 'unsupported': return { key: 'sessions.acpImageReasonUnsupported' };
    case 'undecodable': return { key: 'sessions.acpImageReasonUndecodable' };
    case 'empty': return { key: 'sessions.acpImageReasonEmpty' };
    case 'load': return failure.detail
      ? { key: 'sessions.acpImageReasonLoadDetail', options: { reason: failure.detail } }
      : { key: 'sessions.acpImageReasonLoad' };
    default: return { key: 'sessions.acpImageReasonNotProvided' };
  }
}

export type AcpMediaStore = {
  /** The picture as it stands: null until something asked for it. */
  read: (sessionId: string, mediaId: string) => MediaView | null;
  /** Read one record's bytes, at most once at a time and never again once it worked. */
  request: (sessionId: string, mediaId: string) => void;
  /** The URL on screen turned out not to decode: forget it and say so. */
  fail: (sessionId: string, mediaId: string, failure: MediaFailure) => void;
  /** The session was closed: every URL it bound is revoked and every record forgotten. */
  release: (sessionId: string) => void;
  subscribe: (listener: () => void) => () => void;
  /** How many records one session still holds (tests and measurements). */
  held: (sessionId: string) => number;
};

export function createAcpMediaStore(readBytes: (sessionId: string, mediaId: string) => Promise<MediaBytes>, urls: MediaUrlHost): AcpMediaStore {
  const views = new Map<string, MediaView>();
  const pending = new Set<string>();
  const listeners = new Set<() => void>();
  /** Bumped when a session is closed: bytes in flight for the closed session must not
   *  become a URL nothing owns, and must not be mistaken for a later open. */
  const generations = new Map<string, number>();
  const generationOf = (sessionId: string) => generations.get(sessionId) ?? 0;

  // sessionId + NUL + mediaId: two conversations never share a record id lookup.
  const keyOf = (sessionId: string, mediaId: string) => `${sessionId}\u0000${mediaId}`;
  const sessionPrefix = (sessionId: string) => `${sessionId}\u0000`;
  const notify = () => { for (const listener of [...listeners]) listener(); };
  function setView(sessionId: string, mediaId: string, view: MediaView) {
    views.set(keyOf(sessionId, mediaId), view);
    notify();
  }

  return {
    read: (sessionId, mediaId) => views.get(keyOf(sessionId, mediaId)) ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    request(sessionId, mediaId) {
      if (!sessionId || !mediaId) return;
      const key = keyOf(sessionId, mediaId);
      // Read once: a record already held, in flight, or already known to have failed is
      // not asked for again. A failure is a stated reason for this session, not a retry
      // loop whenever a thumbnail re-mounts.
      if (views.has(key)) return;
      pending.add(key);
      const generation = generationOf(sessionId);
      setView(sessionId, mediaId, { status: 'loading' });
      void (async () => {
        let view: MediaView;
        try {
          const blob = await readBytes(sessionId, mediaId);
          const bytes = decodeMedia(blob.dataBase64);
          const url = bytes ? urls.create(blob.mimeType, bytes) : null;
          view = url ? { status: 'ready', url } : { status: 'failed', failure: { code: 'undecodable' } };
        } catch (value) {
          const detail = String((value as { message?: string })?.message ?? value ?? '');
          view = { status: 'failed', failure: { code: 'load', ...(detail ? { detail } : {}) } };
        }
        pending.delete(key);
        // The session was closed while its bytes were being read: the URL is given back
        // at once instead of outliving the conversation that asked for it.
        if (generationOf(sessionId) !== generation) {
          if (view.status === 'ready') urls.revoke(view.url);
          return;
        }
        setView(sessionId, mediaId, view);
      })();
    },
    fail(sessionId, mediaId, failure) {
      const key = keyOf(sessionId, mediaId);
      const current = views.get(key);
      if (current?.status === 'ready') urls.revoke(current.url);
      views.delete(key);
      setView(sessionId, mediaId, { status: 'failed', failure });
    },
    release(sessionId) {
      generations.set(sessionId, generationOf(sessionId) + 1);
      const prefix = sessionPrefix(sessionId);
      let changed = false;
      for (const [key, view] of [...views]) {
        if (!key.startsWith(prefix)) continue;
        if (view.status === 'ready') urls.revoke(view.url);
        views.delete(key);
        changed = true;
      }
      for (const key of [...pending]) if (key.startsWith(prefix)) pending.delete(key);
      if (changed) notify();
    },
    held(sessionId) {
      const prefix = sessionPrefix(sessionId);
      return [...views.keys()].filter((key) => key.startsWith(prefix)).length;
    },
  };
}

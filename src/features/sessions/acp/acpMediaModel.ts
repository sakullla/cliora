import type { AcpMediaRecord } from '../../../types/acp';
import { isProgramError, reportProgramError } from '../../../lib/programError.ts';

/**
 * The pictures a conversation holds, read from the host by id (R25).
 *
 * The snapshot carries a media record per picture — its type, size, the message or
 * tool call it belongs to and, when the bytes could not be kept, the reason — but
 * never the bytes. A view that shows a picture asks the store for it: the bytes are
 * read once per record and turned into a URL while the host retains the record.
 * Evicting a record or closing the session revokes its URL.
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
  create: (mimeType: string, bytes: Uint8Array<ArrayBuffer>) => string | null;
  revoke: (url: string) => void;
};

/** Base64 to bytes; null when the payload is not base64 at all. */
export function decodeMedia(dataBase64: string): Uint8Array<ArrayBuffer> | null {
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
  /** Keep URLs and requests for records the host still advertises. */
  retain: (sessionId: string, records: readonly AcpMediaRecord[]) => void;
  /** The session was closed: every URL it bound is revoked and every record forgotten. */
  release: (sessionId: string) => void;
  subscribe: (listener: () => void) => () => void;
  /** How many records one session still holds (tests and measurements). */
  held: (sessionId: string) => number;
};

export function createAcpMediaStore(readBytes: (sessionId: string, mediaId: string) => Promise<MediaBytes>, urls: MediaUrlHost): AcpMediaStore {
  const views = new Map<string, MediaView>();
  const listeners = new Set<() => void>();

  // sessionId + NUL + mediaId: two conversations never share a record id lookup.
  const keyOf = (sessionId: string, mediaId: string) => `${sessionId}\u0000${mediaId}`;
  const sessionPrefix = (sessionId: string) => `${sessionId}\u0000`;
  const notify = () => { for (const listener of [...listeners]) listener(); };
  function setView(sessionId: string, mediaId: string, view: MediaView) {
    views.set(keyOf(sessionId, mediaId), view);
    notify();
  }

  function retain(sessionId: string, records: readonly AcpMediaRecord[]) {
    const prefix = sessionPrefix(sessionId);
    const keep = new Set(records.filter((record) => record.available).map((record) => record.id));
    let changed = false;
    for (const [key, view] of views) {
      if (!key.startsWith(prefix) || keep.has(key.slice(prefix.length))) continue;
      if (view.status === 'ready') urls.revoke(view.url);
      views.delete(key);
      changed = true;
    }
    if (changed) notify();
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
      const loading: MediaView = { status: 'loading' };
      setView(sessionId, mediaId, loading);
      void (async () => {
        let view: MediaView;
        try {
          const blob = await readBytes(sessionId, mediaId);
          if (views.get(key) !== loading) return;
          const bytes = decodeMedia(blob.dataBase64);
          const url = bytes ? urls.create(blob.mimeType, bytes) : null;
          view = url ? { status: 'ready', url } : { status: 'failed', failure: { code: 'undecodable' } };
        } catch (value) {
          // The words for a program exception belong to the view: without a detail it states the plain reason.
          const program = isProgramError(value);
          if (program) reportProgramError(value);
          const detail = program ? '' : String((value as { message?: string })?.message ?? value ?? '');
          view = { status: 'failed', failure: { code: 'load', ...(detail ? { detail } : {}) } };
        }
        if (views.get(key) !== loading) return;
        setView(sessionId, mediaId, view);
      })();
    },
    fail(sessionId, mediaId, failure) {
      const key = keyOf(sessionId, mediaId);
      const current = views.get(key);
      if (current?.status !== 'ready') return;
      urls.revoke(current.url);
      setView(sessionId, mediaId, { status: 'failed', failure });
    },
    retain,
    release: (sessionId) => retain(sessionId, []),
    held(sessionId) {
      const prefix = sessionPrefix(sessionId);
      return [...views.keys()].filter((key) => key.startsWith(prefix)).length;
    },
  };
}

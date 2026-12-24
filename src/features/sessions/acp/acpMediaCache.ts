import { useEffect, useSyncExternalStore } from 'react';
import { acp } from '../../../lib/native';
import { createAcpMediaStore, type MediaFailure, type MediaView } from './acpMediaModel';

export { mediaFailure, mediaFailureMessage } from './acpMediaModel';
export type { MediaFailure, MediaView } from './acpMediaModel';

/**
 * The conversation's pictures, bound to this app (R25): the host command that hands
 * over one record's bytes, Blob URLs that live as long as the session, and the hooks
 * a view uses. The ownership rules themselves live in `acpMediaModel.ts`, where a
 * Node test drives the same store without a browser.
 */
const store = createAcpMediaStore(
  (sessionId, mediaId) => acp.media(sessionId, mediaId),
  {
    create: (mimeType, bytes) => (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(new Blob([bytes], { type: mimeType }))
      : null),
    revoke: (url) => { if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url); },
  },
);

export const retainAcpMedia = store.retain;

/** The picture as it stands: null until something asked for it. */
export function readAcpMedia(sessionId: string, mediaId: string): MediaView | null {
  return store.read(sessionId, mediaId);
}

export function requestAcpMedia(sessionId: string, mediaId: string): void {
  store.request(sessionId, mediaId);
}

/** The bytes on screen turned out not to decode: the placeholder says so instead of
 *  leaving an empty frame, and the URL is revoked. */
export function failAcpMedia(sessionId: string, mediaId: string, failure: MediaFailure): void {
  store.fail(sessionId, mediaId, failure);
}

/** The session was closed: every URL it bound is revoked and every record forgotten. */
export function releaseAcpMedia(sessionId: string): void {
  store.release(sessionId);
}

/** How many records one session still holds (tests and measurements). */
export function heldAcpMedia(sessionId: string): number {
  return store.held(sessionId);
}

/**
 * One picture of a record the host says it holds. `enabled` is false when the record
 * cannot be read: the caller states the reason it already knows instead of asking the
 * host for bytes it does not have.
 */
export function useAcpMedia(sessionId: string, mediaId: string | null, enabled: boolean): MediaView | null {
  const id = enabled ? mediaId : null;
  const view = useSyncExternalStore(store.subscribe, () => (sessionId && id ? store.read(sessionId, id) : null));
  useEffect(() => {
    if (!sessionId || !id) return;
    store.request(sessionId, id);
  }, [sessionId, id]);
  return view;
}

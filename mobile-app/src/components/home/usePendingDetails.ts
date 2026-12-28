import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { mobileSessionStore } from '../../lib/mobileSessionStore';
import { remoteRpc } from '../../lib/mobileClient';
import { pendingDetail, type HomeRow } from '../../models/homeModel';

const MAX_PARALLEL = 2;
/** The waiting request is among the last items. */
const TAIL_LIMIT = 40;
const RETRY_AFTER_MS = 15_000;
const ROW_HEIGHT = 60;
/** After so many reads in a row with the same text, a session that goes on moving keeps it while it is read again. */
const STEADY_READS = 3;
/** How long it is kept without a new answer. */
const STEADY_MS = 1500;

/** `seq` is the event the text was read at, `same` counts the reads in a row that found this text. */
type Detail = { revision: number; seq: number; text: string | null; at: number; same: number };

const details = new Map<string, Detail>();
const loading = new Set<string>();
const queue: Array<() => Promise<void>> = [];
let active = 0;

/** Counts the reads that ended. A read outlives the page that asked for it, so every home page listens. */
let finished = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const readFinished = () => finished;
function notify() {
  finished += 1;
  listeners.forEach((listener) => listener());
}

function pump() {
  while (active < MAX_PARALLEL && queue.length > 0) {
    const job = queue.shift()!;
    active += 1;
    void job().finally(() => {
      active -= 1;
      pump();
    });
  }
}

/** Null when the desktop may ask for something else by now: an outdated command must never be shown. */
function currentDetail(key: string, row: HomeRow): Detail | null {
  const known = details.get(key);
  return known && known.revision === row.revision && known.seq >= row.seq ? known : null;
}

/** The text to show. Without the steady one, a session that moves all the time would show its command in flashes. */
function shownText(key: string, row: HomeRow): string | null {
  const known = details.get(key);
  const steady = known && known.revision === row.revision && known.same >= STEADY_READS && Date.now() - known.at < STEADY_MS;
  return (steady ? known : currentDetail(key, row))?.text ?? null;
}

/**
 * What the waiting sessions of the first screen ask for. The list of sessions carries no request text, so it
 * is read per session, two at a time, and again only when the session moved. A failure keeps the plain words.
 * Only the session open beside the list (`liveId`) receives its events, so only its own snapshot is current.
 * While `doubted`, the texts of this desktop wait for its next summary, which tells whether a session moved.
 */
export function usePendingDetails(
  hostId: string | null,
  rows: readonly HomeRow[],
  enabled: boolean,
  liveId: string | null,
  doubted: boolean,
) {
  const reads = useSyncExternalStore(subscribe, readFinished);
  const wanted = useMemo(
    () => rows
      .slice(0, Math.ceil(window.innerHeight / ROW_HEIGHT))
      .filter((row) => row.kind === 'acp' && (row.need === 'approval' || row.need === 'answer')),
    [rows],
  );

  const live = !liveId || !hostId || !mobileSessionStore.isSessionHydrated(hostId, liveId)
    ? null : mobileSessionStore.getAcpSession(hostId, liveId);
  const liveText = live && pendingDetail(live);

  useEffect(() => {
    if (!enabled || !hostId) return;
    const jobs: Array<() => Promise<void>> = [];
    for (const row of wanted) {
      const target = row.otherHost?.hostId ?? hostId;
      const key = `${target}|${row.sessionId}`;
      if (liveText && !row.otherHost && row.sessionId === liveId) continue;
      const known = currentDetail(key, row);
      const settled = known && (known.text || Date.now() - known.at < RETRY_AFTER_MS);
      if (settled || loading.has(key)) continue;
      jobs.push(async () => {
        if (loading.has(key)) return;
        loading.add(key);
        let next: string | null = null;
        let seq = row.seq;
        try {
          const { session } = await remoteRpc.acpGetSnapshotWindowed(row.sessionId, {
            tailLimit: TAIL_LIMIT,
            hostId: target,
          });
          if (session.id === row.sessionId) {
            next = pendingDetail(session);
            seq = Math.max(seq, session.seq);
          }
        } catch {
          // The row keeps saying that it waits.
        }
        loading.delete(key);
        const last = details.get(key);
        const at = Date.now();
        const again = next !== null && last?.text === next && last.revision === row.revision && at - last.at < STEADY_MS;
        const same = again ? last.same + 1 : 1;
        details.set(key, { revision: row.revision, seq, text: next, at, same });
        notify();
        // Without a new answer the steady text ends by itself.
        if (same >= STEADY_READS) {
          window.setTimeout(() => { if (details.get(key)?.at === at) notify(); }, STEADY_MS);
        }
      });
    }
    queue.push(...jobs);
    pump();
    return () => {
      for (const job of jobs) {
        const index = queue.indexOf(job);
        if (index >= 0) queue.splice(index, 1);
      }
    };
  }, [enabled, hostId, wanted, reads, liveId, liveText]);

  return useMemo(() => {
    const texts: Record<string, string> = {};
    for (const row of wanted) {
      const text = liveText && !row.otherHost && row.sessionId === liveId
        ? liveText : doubted && !row.otherHost ? null : shownText(`${row.otherHost?.hostId ?? hostId}|${row.sessionId}`, row);
      if (text) texts[row.key] = text;
    }
    return texts;
    // `reads` stands for the contents of `details`.
  }, [hostId, wanted, reads, liveId, liveText, doubted]);
}

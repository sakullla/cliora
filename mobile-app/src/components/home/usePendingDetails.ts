import { useEffect, useMemo, useRef, useState } from 'react';
import { mobileSessionStore } from '../../lib/mobileSessionStore';
import { remoteRpc } from '../../lib/mobileClient';
import { pendingDetail, type HomeRow } from '../../models/homeModel';

const MAX_PARALLEL = 2;
/** The waiting request is among the last items. */
const TAIL_LIMIT = 40;
const RETRY_AFTER_MS = 15_000;
const ROW_HEIGHT = 60;

type Detail = { version: string; text: string | null; at: number };

const details = new Map<string, Detail>();
const loading = new Set<string>();
const queue: Array<() => Promise<void>> = [];
let active = 0;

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

/**
 * What the waiting sessions of the first screen ask for. The list of sessions carries no request text, so it
 * is read per session, two at a time, and again only when the session moved. A failure keeps the plain words.
 */
export function usePendingDetails(hostId: string | null, rows: readonly HomeRow[], enabled: boolean) {
  const [revision, setRevision] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const wanted = useMemo(
    () => rows
      .slice(0, Math.ceil(window.innerHeight / ROW_HEIGHT))
      .filter((row) => row.kind === 'acp' && (row.need === 'approval' || row.need === 'answer')),
    [rows],
  );

  useEffect(() => {
    if (!enabled || !hostId) return;
    const jobs: Array<() => Promise<void>> = [];
    for (const row of wanted) {
      const target = row.otherHost?.hostId ?? hostId;
      const key = `${target}|${row.sessionId}`;
      const held = mobileSessionStore.isSessionHydrated(target, row.sessionId)
        ? mobileSessionStore.getAcpSession(target, row.sessionId) : null;
      const text = held && pendingDetail(held);
      if (text) {
        if (details.get(key)?.text !== text) {
          details.set(key, { version: row.version, text, at: Date.now() });
          setRevision((n) => n + 1);
        }
        continue;
      }
      const known = details.get(key);
      const settled = known?.version === row.version && (known.text || Date.now() - known.at < RETRY_AFTER_MS);
      if (settled || loading.has(key)) continue;
      jobs.push(async () => {
        if (loading.has(key)) return;
        loading.add(key);
        let next: string | null = null;
        try {
          const { session } = await remoteRpc.acpGetSnapshotWindowed(row.sessionId, {
            tailLimit: TAIL_LIMIT,
            hostId: target,
          });
          if (session.id === row.sessionId) next = pendingDetail(session);
        } catch {
          // The row keeps saying that it waits.
        }
        loading.delete(key);
        details.set(key, { version: row.version, text: next, at: Date.now() });
        if (mounted.current) setRevision((n) => n + 1);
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
  }, [enabled, hostId, wanted, revision]);

  return useMemo(() => {
    const texts: Record<string, string> = {};
    for (const row of wanted) {
      const text = details.get(`${row.otherHost?.hostId ?? hostId}|${row.sessionId}`)?.text;
      if (text) texts[row.key] = text;
    }
    return texts;
    // `revision` stands for the contents of `details`.
  }, [hostId, wanted, revision]);
}

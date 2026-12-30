import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** A computer is read again after this pause at the earliest, however often it speaks. */
const PAUSE_MS = 4000;
/** An older desktop only has the full snapshot, with every message of every session. */
const FULL_PAUSE_MS = 30_000;

type Reader = { last: number; pause: number; reading: boolean; again: boolean; timer?: number };

/**
 * Reads the session lists of the computers beside the one in use, one request per computer at a time. Without
 * `active` nothing is read. A computer that fails is named in `failed` and does not hold up the others.
 */
export function useHostSummaries(
  hostIds: readonly string[],
  active: boolean,
  read: (hostId: string) => Promise<{ full: boolean }>,
) {
  const readers = useRef(new Map<string, Reader>());
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const key = JSON.stringify(active ? [...hostIds].sort() : []);
  const wanted = useMemo(() => new Set(JSON.parse(key) as string[]), [key]);
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
  const readRef = useRef(read);
  readRef.current = read;

  const request = useCallback((hostId: string) => {
    if (!wantedRef.current.has(hostId)) return;
    const reader = readers.current.get(hostId) ?? { last: 0, pause: PAUSE_MS, reading: false, again: false };
    readers.current.set(hostId, reader);
    if (reader.reading) {
      reader.again = true;
      return;
    }
    if (reader.timer !== undefined) return;
    reader.timer = window.setTimeout(async () => {
      reader.timer = undefined;
      if (!wantedRef.current.has(hostId)) return;
      reader.reading = true;
      reader.again = false;
      reader.last = Date.now();
      const settle = (bad: boolean) => setFailed((prev) => {
        if (prev.has(hostId) === bad) return prev;
        const next = new Set(prev);
        if (bad) next.add(hostId);
        else next.delete(hostId);
        return next;
      });
      try {
        const { full } = await readRef.current(hostId);
        reader.pause = full ? FULL_PAUSE_MS : PAUSE_MS;
        settle(false);
      } catch {
        settle(true);
      }
      reader.reading = false;
      if (reader.again) request(hostId);
    }, Math.max(0, reader.last + reader.pause - Date.now()));
  }, []);

  useEffect(() => {
    for (const hostId of wanted) request(hostId);
    return () => {
      for (const reader of readers.current.values()) {
        window.clearTimeout(reader.timer);
        reader.timer = undefined;
      }
    };
  }, [wanted, request]);

  return { request, failed };
}

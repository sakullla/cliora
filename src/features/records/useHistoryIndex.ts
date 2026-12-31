import { useEffect, useRef, useState } from 'react';
import { native } from '../../lib/native';
import type { FtsBackfillProgress } from '../../types/history';

export function useHistoryIndex(
  enabled: boolean,
  scanVersion: number,
  onComplete: () => void,
  showError: (error: unknown) => void,
) {
  const [progress, setProgress] = useState<FtsBackfillProgress | null>(null);
  const [action, setAction] = useState({ busy: false });
  const changing = useRef(false);
  const incomplete = useRef(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  // Local only. Schedule the next read after the previous one settles. A
  // pending action supersedes any in-flight read, including an old pause.
  useEffect(() => {
    if (!enabled || action.busy) return;
    let live = true;
    let timer: number | undefined;
    const current = () => live && !changing.current;
    async function check(initial: boolean) {
      let next: FtsBackfillProgress | undefined;
      try {
        next = await native.getHistoryFtsBackfillProgress();
        if (!current() || !next) return;
        if (initial && !next.complete && !next.running && !next.cancelled && !next.error && next.sessionTotal > 0) {
          incomplete.current = true;
          next = await native.startHistoryFtsBackfill();
          if (!current() || !next) return;
        }
        setProgress(next);
        const finished = next.complete && incomplete.current;
        incomplete.current = !next.complete;
        if (finished) onCompleteRef.current();
        if (!next.running) return;
      } catch {
        if (!current()) return;
        // Don't block the transcript on a failed status query. A failed start
        // leaves an explicit retry action, without an automatic retry loop.
        if (next) {
          setProgress({ ...next, running: false, error: 'start' });
          return;
        }
        if (initial) return;
      }
      timer = window.setTimeout(() => void check(false), 1000);
    }
    void check(true);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [enabled, action, scanVersion]);

  async function toggle() {
    if (!enabled || !progress || changing.current) return;
    changing.current = true;
    setAction({ busy: true });
    try {
      if (progress.running) await native.cancelHistoryFtsBackfill();
      else await native.startHistoryFtsBackfill();
    } catch (error) {
      showError(error);
    } finally {
      changing.current = false;
      setAction({ busy: false });
    }
  }

  return { progress: enabled ? progress : null, busy: action.busy, toggle };
}

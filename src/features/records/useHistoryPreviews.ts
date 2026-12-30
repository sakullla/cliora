import { useEffect, useRef, useState, type RefObject } from 'react';
import { native } from '../../lib/native';
import type { HistorySearchPreview, HistorySession } from '../../types/history';

type Matches = ReadonlyMap<string, HistorySearchPreview>;
const empty: Matches = new Map();
const batchSize = 48;

/**
 * Only visible local results without a title / id match need excerpts. Scroll work is
 * batched, and clearing a search or changing host immediately hides all cached results.
 * A preview is optional. The normal detail read still owns errors and recovery.
 */
export function useHistoryPreviews(
  list: RefObject<HTMLElement | null>,
  query: string,
  sessions: readonly HistorySession[],
  limit: number,
): Matches {
  const [result, setResult] = useState<{ query: string; sessions: readonly HistorySession[]; matches: Matches } | null>(null);
  const observe = useRef<(() => void) | null>(null);

  useEffect(() => {
    const root = list.current;
    if (!root || !query || !sessions.length) {
      setResult(null);
      return;
    }
    const visible = new Set<string>();
    const asked = new Set<string>();
    const matches = new Map<string, HistorySearchPreview>();
    let frame = 0;
    let reading = false;
    let stopped = false;

    function schedule() {
      if (!reading && !frame && !stopped && visible.size) frame = requestAnimationFrame(read);
    }
    function read() {
      frame = 0;
      const ids = [...visible].filter(id => !asked.has(id)).slice(0, batchSize);
      if (!ids.length) return;
      ids.forEach(id => asked.add(id));
      reading = true;
      void native.historySearchPreviews(ids, query).then(previews => {
        if (stopped || !Array.isArray(previews)) return;
        for (const preview of previews) {
          if (ids.includes(preview.sessionId)) matches.set(preview.sessionId, preview);
        }
        if (previews.length) setResult({ query, sessions, matches: new Map(matches) });
      }).catch(() => {
        // A missing preview must never replace the results with a list-load error.
      }).finally(() => { reading = false; schedule(); });
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.sessionId;
        if (!id) continue;
        if (entry.isIntersecting) visible.add(id);
        else visible.delete(id);
      }
      schedule();
    }, { root, rootMargin: '120px 0px' });
    observe.current = () => {
      for (const row of root.querySelectorAll<HTMLElement>('[data-history-preview]')) observer.observe(row);
    };
    return () => {
      stopped = true;
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      observe.current = null;
    };
  }, [list, query, sessions]);

  // Re-observing the same node is a no-op. A new page adds only its newly rendered rows.
  useEffect(() => { observe.current?.(); }, [limit, query, sessions]);
  return result?.query === query && result.sessions === sessions ? result.matches : empty;
}

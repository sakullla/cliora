import { useCallback, useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { mobileApi, remoteRpc } from '../../lib/mobileClient';
import { filterHistoryItems } from '../../models/companionModels';
import type { HistorySession } from '../../types/companion';

const PAGE_SIZE = 50;
// The desktop caps offset + limit at 500. Its "total" is the number fetched so far.
const WINDOW_SIZE = 500;
const TYPING_PAUSE_MS = 200;

type SearchPage = {
  key: string;
  items: HistorySession[];
  offset: number;
  more: boolean;
  capped: boolean;
  loading: boolean;
  cached: boolean;
  failed: string | null;
};

function initialPage(key: string): SearchPage {
  return { key, items: [], offset: 0, more: false, capped: false, loading: true, cached: false, failed: null };
}

function mergeItems(previous: HistorySession[], items: HistorySession[]) {
  const key = (item: HistorySession) => JSON.stringify([item.toolId, item.id]);
  const map = new Map(previous.map(item => [key(item), item]));
  for (const item of items) map.set(key(item), item);
  return [...map.values()];
}

/** The first page is replaced on every query. A failed later page keeps what the reader already saw. */
export function useHistorySearch(hostId: string, online: boolean, query: string, toolId: string, paused: boolean) {
  const errorText = useErrorText();
  const term = query.trim();
  const key = JSON.stringify([hostId, online, term, toolId]);
  const [result, setResult] = useState(() => initialPage(key));
  const [tools, setTools] = useState<string[]>([]);
  const serial = useRef(0);
  const first = useRef(true);
  // Keep the input page so retrying a partial response cannot skip the failed window.
  const retryFrom = useRef<SearchPage | undefined>(undefined);
  const page = result.key === key ? result : initialPage(key);

  const read = useCallback(async (previous?: SearchPage) => {
    const ticket = ++serial.current;
    retryFrom.current = previous;
    const offset = previous?.offset ?? 0;
    const base = previous ?? initialPage(key);
    setResult({ ...base, failed: null, loading: true });
    const rememberTools = (items: HistorySession[]) => {
      setTools(known => [...new Set([...known, ...items.map(item => item.toolId)])]);
    };
    const readCache = async (problem: string | null) => {
      try {
        const cached = await mobileApi.getCachedOverview(hostId);
        if (ticket !== serial.current) return;
        const items = cached?.host_id === hostId ? cached.snapshot.recent_history ?? [] : [];
        rememberTools(items);
        setResult({ ...initialPage(key), items: filterHistoryItems(items, term, toolId), loading: false, cached: true, failed: problem });
      } catch (reason) {
        if (ticket === serial.current) setResult({ ...base, loading: false, failed: problem || errorText(reason) });
      }
    };
    if (!online) return readCache(null);
    try {
      const response = await remoteRpc.overviewHistoryList({
        query: term || null, toolId: toolId === 'all' ? null : toolId,
        limit: Math.min(PAGE_SIZE + 1, WINDOW_SIZE - offset), offset,
      }, hostId);
      if (ticket !== serial.current) return;
      const items = response.items ?? [];
      const slice = items.slice(0, PAGE_SIZE);
      rememberTools(items);
      const nextOffset = offset + slice.length;
      setResult({
        key, items: mergeItems(base.items, slice), offset: nextOffset,
        more: nextOffset < WINDOW_SIZE && items.length > PAGE_SIZE,
        capped: nextOffset >= WINDOW_SIZE, loading: false, cached: false,
        failed: response.failures?.length ? errorText(response.failures[0].error || response.failures[0]) : null,
      });
    } catch (reason) {
      if (ticket !== serial.current) return;
      if (offset > 0) setResult({ ...base, failed: errorText(reason), loading: false });
      else await readCache(errorText(reason));
    }
  }, [key, hostId, online, term, toolId, errorText]);

  useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(() => { void read(); }, first.current || !online ? 0 : TYPING_PAUSE_MS);
    first.current = false;
    return () => {
      serial.current += 1;
      window.clearTimeout(timer);
    };
  }, [paused, online, read]);

  return {
    ...page,
    tools,
    loadMore: () => { if (page.more && !page.loading && !paused) void read(page); },
    retry: () => { if (!page.loading && !paused) void read(retryFrom.current?.key === key ? retryFrom.current : undefined); },
  };
}

import { useEffect, useRef, useState } from 'react';
import { mapSettled } from '../../lib/mapSettled';
import { native, nativeAvailable, onQuotaAlert, onUsageUpdated } from '../../lib/native';
import type { QuotaAlert, UsageCache, UsageQuery, UsageSample } from '../../types/usage';

function mergeAlerts(newer: QuotaAlert[], older: QuotaAlert[]) {
  const keys = new Set(newer.map(item => item.key));
  return [...newer, ...older.filter(item => !keys.has(item.key))];
}

function currentBudget(item: QuotaAlert) {
  if (item.kind !== 'daily_budget' && item.kind !== 'monthly_budget') return false;
  const now = new Date();
  const created = new Date(item.createdAt * 1000);
  return created.getFullYear() === now.getFullYear() && created.getMonth() === now.getMonth()
    && (item.kind === 'monthly_budget' || created.getDate() === now.getDate());
}

type Readings = { queries: UsageQuery[]; cache: UsageCache[] };

/** The workbench and overview share one passive subscription per visible view.
 * Subscription events cannot change history spend. Only full reads scan budgets.
 * When the Tools page owns the readings, ask its existing loader to update. */
export function useQuotaFeed(active: boolean, reloadOwner?: (force?: boolean) => Promise<void>) {
  const [readings, setReadings] = useState<Readings>({ queries: [], cache: [] });
  const [alerts, setAlerts] = useState<QuotaAlert[]>([]);
  const reload = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: Promise<void> | null = null;
    let queued = false;
    let fullRead = false;
    let ownerNeedsUpdate = false;
    const received = new Map<string, QuotaAlert>();

    function load(full: boolean, updateOwner: boolean): Promise<void> {
      if (disposed) return Promise.resolve();
      clearTimeout(timer);
      timer = undefined;
      fullRead ||= full;
      ownerNeedsUpdate ||= updateOwner;
      if (inFlight) {
        queued = true;
        return inFlight;
      }
      inFlight = (async () => {
        do {
          queued = false;
          const includeBudgets = fullRead;
          const notifyOwner = ownerNeedsUpdate;
          fullRead = ownerNeedsUpdate = false;
          received.clear();
          const [data, list] = await Promise.all([
            reloadOwner
              ? (notifyOwner ? reloadOwner(false).catch(() => {}) : undefined)
              : Promise.all([native.listUsageQueries(), native.listUsageCache()]).catch(() => null),
            native.listQuotaAlerts(includeBudgets).catch(() => null),
          ]);
          if (disposed) return;
          if (data && Array.isArray(data[0]) && Array.isArray(data[1])) {
            setReadings({ queries: data[0], cache: data[1] });
          }
          if (Array.isArray(list)) {
            // A push received while reading takes precedence over the older snapshot.
            const latest = mergeAlerts([...received.values()].reverse(), list);
            setAlerts(previous => includeBudgets ? latest : mergeAlerts(latest, previous.filter(currentBudget)));
          }
        } while (queued && !disposed);
      })().finally(() => { inFlight = null; });
      return inFlight;
    }

    reload.current = () => load(true, true);
    const stop: Array<() => void> = [];
    const listen = (remove: () => void) => { if (disposed) remove(); else stop.push(remove); };
    void onUsageUpdated(() => {
      if (disposed) return;
      // A burst of completions should perform one read, even for many accounts.
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load(false, true);
      }, 50);
    }).then(listen).catch(() => {});
    void onQuotaAlert(alert => {
      if (disposed || !alert?.key) return;
      if (inFlight) received.set(alert.key, alert);
      setAlerts(previous => mergeAlerts([alert], previous));
    }).then(listen).catch(() => {});
    void load(true, false);
    return () => {
      disposed = true;
      clearTimeout(timer);
      reload.current = async () => {};
      for (const remove of stop) remove();
    };
  }, [active, reloadOwner]);

  return { ...readings, alerts, reload };
}

type QuerySamples = { version: string; samples: UsageSample[] };

/** The standalone overview only needs samples for visible reset forecasts.
 * Keep unchanged readings and never show an old account's curve on a failure. */
export function useOverviewSamples(active: boolean, queries: UsageQuery[], cache: UsageCache[]) {
  const [history, setHistory] = useState(new Map<string, QuerySamples>());
  const last = useRef(history);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const readings = new Map(cache.map(entry => [entry.queryId, entry]));
    const next = new Map<string, QuerySamples>();
    const changed: Array<{ id: string; version: string }> = [];
    for (const query of queries) {
      const entry = readings.get(query.id);
      if (!query.config.enabled || entry?.generation !== query.generation || entry.authPaused
        || entry.errors?.length || !entry.success?.result.metrics.some(metric => !metric.unlimited && metric.window?.resetsAt)) continue;
      const version = JSON.stringify([query.generation, entry.success.measuredAt, entry.success.attemptedAt]);
      const previous = last.current.get(query.id);
      if (previous?.version === version) next.set(query.id, previous);
      else changed.push({ id: query.id, version });
    }
    void mapSettled(changed, 3, async ({ id, version }) => {
      if (disposed) return;
      const samples = await native.listUsageSamples(id);
      if (Array.isArray(samples)) next.set(id, { version, samples });
    }).then(() => {
      if (disposed) return;
      last.current = next;
      setHistory(next);
    });
    return () => { disposed = true; };
  }, [active, queries, cache]);

  return (query: UsageQuery, entry?: UsageCache) => {
    const current = history.get(query.id);
    return current && current.version === JSON.stringify([query.generation, entry?.success?.measuredAt, entry?.success?.attemptedAt])
      ? current.samples : [];
  };
}

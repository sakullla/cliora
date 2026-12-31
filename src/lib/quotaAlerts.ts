import type { QuotaAlert } from '../types/usage';

/**
 * One list of quota and budget alerts for every place that shows them, and one memory of the closed
 * ones. The backend decides what is an alert; its key names the quota and the period.
 */

/**
 * Suppliers report the reset time of one and the same window with a few seconds of difference
 * between reads (Codex and Kimi pass on what the server computes), and the key holds that time.
 * The shortest window is hours long, so a real new period is always much further away.
 * The same value as `PERIOD_DRIFT_MS` in `src-tauri/src/attention.rs`, which spares the system notifications.
 */
export const PERIOD_DRIFT_MS = 120_000;
const STORAGE_KEY = 'cliora:quota-dismissed';
const KEPT = 200;
/** A key without a readable period is forgotten after this long. */
const UNDATED_MS = 31 * 86_400_000;
const LONGEST_TIMER = 2_147_483_647;

/** `id` is the key without its period: the same limit in every period. `end` is when the period ends. */
export type AlertPeriod = { id: string; end: number | null };
type Closed = AlertPeriod & { at: number };

export type QuotaPreferences = { enabled: boolean; lowPct: number; dailyBudget: number | null; monthlyBudget: number | null };
export const DEFAULT_QUOTA_PREFERENCES: QuotaPreferences = { enabled: true, lowPct: 20, dailyBudget: null, monthlyBudget: null };

/** What one notice explains: a quota that runs low and will not last is one matter, not two. */
export type QuotaMatter = {
  id: string;
  alerts: QuotaAlert[];
  kind: 'quota' | 'daily_budget' | 'monthly_budget' | 'other';
  low: boolean;
  depletion: boolean;
  critical: boolean;
  queryId: string | null;
  metricId: string | null;
  toolId: string | null;
  remainingPct: number | null;
  /** The reset time; null when the source gives none. */
  resetsAt: number | null;
};

const DATED = /^(.+):(\d{4})-(\d{2})(?:-(\d{2})(T\S+)?)?$/;

export function isBudgetAlert(alert: Pick<QuotaAlert, 'kind'>): boolean {
  return alert.kind === 'daily_budget' || alert.kind === 'monthly_budget';
}

export function alertPeriod(alert: Pick<QuotaAlert, 'key' | 'kind'>): AlertPeriod {
  const match = DATED.exec(alert.key);
  if (!match) return { id: alert.key, end: null };
  const [, id, year, month, day, time] = match;
  const [y, m, d] = [Number(year), Number(month), Number(day)];
  // Budgets follow the local calendar. A quota without a reset time is keyed by the UTC day.
  const end = time ? Date.parse(alert.key.slice(id.length + 1))
    : !day ? new Date(y, m, 1).getTime()
      : isBudgetAlert(alert) ? new Date(y, m - 1, d + 1).getTime()
        : Date.UTC(y, m - 1, d + 1);
  return Number.isFinite(end) ? { id, end } : { id: alert.key, end: null };
}

export function samePeriod(a: AlertPeriod, b: AlertPeriod): boolean {
  if (a.id !== b.id) return false;
  return a.end === null || b.end === null ? a.end === b.end : Math.abs(a.end - b.end) <= PERIOD_DRIFT_MS;
}

const ended = (period: AlertPeriod, now: number) => period.end !== null && period.end <= now;
const forgotten = (entry: Closed, now: number) => entry.end === null ? now > entry.at + UNDATED_MS : now > entry.end + PERIOD_DRIFT_MS;

export function readClosed(text: string | null, now: number): Closed[] {
  try {
    const value: unknown = JSON.parse(text ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.flatMap((item): Closed[] => {
      if (!item || typeof item !== 'object') return [];
      const { id, end, at } = item as Record<string, unknown>;
      if (typeof id !== 'string' || typeof at !== 'number' || !Number.isFinite(at)) return [];
      if (end !== null && (typeof end !== 'number' || !Number.isFinite(end))) return [];
      return forgotten({ id, end, at }, now) ? [] : [{ id, end, at }];
    }).slice(-KEPT);
  } catch { return []; }
}

/** The most urgent first. The order does not depend on the page, so every place shows the same one. */
export function quotaMatters(alerts: QuotaAlert[]): QuotaMatter[] {
  const matters = new Map<string, QuotaMatter>();
  for (const alert of alerts) {
    const { id, end } = alertPeriod(alert);
    const quota = /^quota:(?:low|depletion):(.+)$/.exec(id)?.[1];
    const key = quota ?? id;
    const dated = quota !== undefined && /T\S+$/.test(alert.key);
    const remaining = typeof alert.remainingPct === 'number' && Number.isFinite(alert.remainingPct) ? alert.remainingPct : null;
    const matter = matters.get(key) ?? {
      id: key,
      alerts: [],
      kind: alert.kind === 'daily_budget' || alert.kind === 'monthly_budget' ? alert.kind
        : alert.kind === 'low_remaining' || alert.kind === 'depletion_risk' ? 'quota' : 'other',
      low: false, depletion: false, critical: false,
      queryId: alert.queryId ?? null,
      metricId: quota && alert.queryId && quota.startsWith(`${alert.queryId}:`) ? quota.slice(alert.queryId.length + 1) : null,
      toolId: alert.toolId ?? null,
      remainingPct: null,
      resetsAt: dated ? end : null,
    };
    matter.alerts.push(alert);
    matter.low ||= alert.kind === 'low_remaining';
    matter.depletion ||= alert.kind === 'depletion_risk';
    matter.critical ||= alert.severity === 'critical';
    matter.remainingPct ??= remaining;
    matters.set(key, matter);
  }
  const rank = (matter: QuotaMatter) => matter.critical ? 0 : matter.low ? 1 : matter.depletion ? 2 : 3;
  return [...matters.values()].sort((a, b) => rank(a) - rank(b)
    || (a.remainingPct ?? 101) - (b.remainingPct ?? 101) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

export function createQuotaAlertStore(storage: () => Storage | undefined) {
  const listeners = new Set<() => void>();
  let alerts: QuotaAlert[] = [];
  let preferences = DEFAULT_QUOTA_PREFERENCES;
  let closed: Closed[] | null = null;
  let matters: QuotaMatter[] = [];
  let digest = '[]';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  const pushed = new Map<string, number>();
  const announced = new Map<string, AlertPeriod>();
  let places = 0;

  function closedNow(): Closed[] {
    const now = Date.now();
    if (!closed) {
      let text: string | null = null;
      try { text = storage()?.getItem(STORAGE_KEY) ?? null; } catch { /* Closing then lasts until the app ends. */ }
      closed = readClosed(text, now);
    } else if (closed.some(entry => forgotten(entry, now))) {
      closed = closed.filter(entry => !forgotten(entry, now));
      save();
    }
    return closed;
  }
  function save() {
    try { storage()?.setItem(STORAGE_KEY, JSON.stringify(closed)); } catch { /* As above. */ }
  }
  function wanted(alert: QuotaAlert, now: number) {
    if (!preferences.enabled) return false;
    // A changed setting counts at once, before the backend is asked again.
    if (alert.kind === 'daily_budget' && preferences.dailyBudget === null) return false;
    if (alert.kind === 'monthly_budget' && preferences.monthlyBudget === null) return false;
    if (alert.kind === 'low_remaining' && typeof alert.remainingPct === 'number' && alert.remainingPct > preferences.lowPct) return false;
    const period = alertPeriod(alert);
    // The reading behind an alert of a past period says nothing about the present one.
    return !ended(period, now) && !closedNow().some(entry => samePeriod(entry, period));
  }
  function update() {
    const now = Date.now();
    clearTimeout(timer);
    // One timer to the next end of a period, not a poll.
    const next = Math.min(...alerts.map(alert => alertPeriod(alert).end ?? Infinity).filter(end => end > now));
    if (Number.isFinite(next)) timer = setTimeout(update, Math.min(next - now + 1, LONGEST_TIMER));
    const current = quotaMatters(alerts.filter(alert => wanted(alert, now)));
    const text = JSON.stringify(current);
    if (text === digest) return;
    digest = text;
    matters = current;
    for (const listener of listeners) listener();
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    matters: () => matters,
    preferences: () => preferences,
    setPreferences(next: QuotaPreferences) {
      if (JSON.stringify(next) === JSON.stringify(preferences)) return;
      preferences = next;
      digest = '';
      update();
    },
    /** A push from the backend. It replaces what was known about the same limit. */
    push(alert: QuotaAlert) {
      const { id } = alertPeriod(alert);
      pushed.set(id, ++sequence);
      alerts = [alert, ...alerts.filter(item => alertPeriod(item).id !== id)];
      update();
    },
    /** Mark the start of a read, so that a push during it wins over the older list. */
    beginRead: () => sequence,
    finishRead(since: number, list: QuotaAlert[], budgets: boolean) {
      const newer = alerts.filter(alert => (pushed.get(alertPeriod(alert).id) ?? 0) > since);
      const known = new Set(newer.map(alert => alertPeriod(alert).id));
      const add = (items: QuotaAlert[]) => items.filter(item => {
        const { id } = alertPeriod(item);
        return !known.has(id) && known.add(id);
      });
      // A read without budgets does not say that they are fine.
      alerts = [...newer, ...add(list.filter(item => item?.key)), ...(budgets ? [] : add(alerts.filter(isBudgetAlert)))];
      pushed.clear();
      for (const alert of newer) pushed.set(alertPeriod(alert).id, sequence);
      update();
    },
    /** Close exactly these alerts for their period. */
    close(items: QuotaAlert[]) {
      const at = Date.now();
      const kept = closedNow();
      const added = items.map(alertPeriod).filter(period => !kept.some(entry => samePeriod(entry, period)));
      closed = [...kept, ...added.map(period => ({ ...period, at }))].slice(-KEPT);
      save();
      update();
    },
    /** Whether a passing message about this alert is due: once per period, and never for a closed one. */
    announce(alert: QuotaAlert): boolean {
      const period = alertPeriod(alert);
      const before = announced.get(period.id);
      if (!wanted(alert, Date.now()) || before && samePeriod(before, period)) return false;
      announced.set(period.id, period);
      return true;
    },
    /** Views that show the alerts themselves, so no passing message is needed. */
    addPlace() {
      places++;
      for (const listener of listeners) listener();
      let live = true;
      return () => { if (live) { live = false; places--; for (const listener of listeners) listener(); } };
    },
    hasPlace: () => places > 0,
  };
}

export const quotaAlerts = createQuotaAlertStore(() => globalThis.localStorage);

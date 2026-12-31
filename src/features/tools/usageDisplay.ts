import type { QuotaMatter, QuotaPreferences } from '../../lib/quotaAlerts';
import type { UsageCache, UsageMetric, UsageQuery } from '../../types/usage';
import i18n from '../../i18n';

function numberLocale(): string {
  return i18n.language === 'en' ? 'en-US' : 'zh-CN';
}

/** Keep the same expiry boundary as the native scheduler. */
export function quotaReadingStale(query: UsageQuery, cache: UsageCache | undefined, now: number) {
  if (!cache?.success) return false;
  const measured = Date.parse(cache.success.measuredAt ?? '');
  return !Number.isFinite(measured) || now - measured > Math.max(3600, (query.config.refreshIntervalSeconds ?? 0) * 3) * 1000;
}

export function usagePercent(metric: UsageMetric): number | null {
  if (metric.unlimited) return null;
  if (metric.sourcePercent != null && Number.isFinite(metric.sourcePercent)) return metric.sourcePercent;
  if (metric.total == null || !Number.isFinite(metric.total) || metric.total <= 0) return null;
  const used = metric.used ?? (metric.remaining == null ? null : metric.total - metric.remaining);
  return used === null || !Number.isFinite(used) ? null : used / metric.total * 100;
}
/** An entitlement can expire even when its last reading was unlimited or unused. */
export type UsageLevel = 'expired' | 'over' | 'spent' | 'near' | 'normal';
/** `lowPct` is the user's alert threshold, in percent remaining: every place calls the same reading low. */
export function usageLevel(metric: UsageMetric, now: number, lowPct: number): UsageLevel {
  if (!metric.neverExpires && metric.expiresAt && Date.parse(metric.expiresAt) <= now) return 'expired';
  if (metric.unlimited) return 'normal';
  const percent = usagePercent(metric);
  if (metric.remaining !== null && metric.remaining < 0 || percent !== null && percent > 100) return 'over';
  if (percent !== null && percent >= 100 || metric.remaining === 0 && metric.total !== null && metric.total > 0) return 'spent';
  return percent !== null && lowPct > 0 && 100 - percent <= lowPct ? 'near' : 'normal';
}

const priority = { expired: 3, over: 3, spent: 3, near: 2, normal: 0 };

/** A row has space for three readings. Reserve it for limits that need attention
 * before healthy ones, then show the selected readings in their usual order.
 * Details always use the complete original list. */
export function quotaPreview(metrics: UsageMetric[], now: number, lowPct: number) {
  const ordered = [...metrics.filter(m => m.subject !== 'extra'), ...metrics.filter(m => m.subject === 'extra')];
  if (ordered.length <= 3) return { primary: ordered, more: 0, alerts: 0 };
  const ranked = ordered.map(metric => ({ metric, rank: priority[usageLevel(metric, now, lowPct)] || (metric.missingReason ? 1 : 0) }));
  const sorted = ranked.slice().sort((a, b) => b.rank - a.rank);
  const selected = new Set(sorted.slice(0, 3));
  return {
    primary: ranked.filter(item => selected.has(item)).map(item => item.metric),
    more: ordered.length - 3,
    alerts: sorted.slice(3).filter(item => item.rank > 0).length,
  };
}

/** Keep the period visible when each label repeats the same plan prefix. */
export function quotaShortLabels(labels: string[]): string[] {
  if (labels.length < 2) return labels;
  const divider = labels[0].indexOf(' · ');
  if (divider <= 0) return labels;
  const prefix = labels[0].slice(0, divider + 3);
  if (!labels.every(label => label.startsWith(prefix))) return labels;
  const short = labels.map(label => label.slice(prefix.length).trim());
  return short.every(Boolean) && new Set(short).size === short.length ? short : labels;
}
export function usageUnit(metric: UsageMetric): string {
  const unit = metric.unit;
  return unit.kind === 'currency' ? unit.code : unit.kind === 'custom' ? unit.label : { tokens: 'Token', requests: i18n.t('tools.usage.unitRequests'), credits: i18n.t('tools.usage.unitCredits') }[unit.kind];
}
export function usageAmount(value: number): string { return new Intl.NumberFormat(numberLocale(), { maximumFractionDigits: 4 }).format(value); }
/**
 * What is left and what is used, said together wherever a quota is shown. `short` rounds for a list
 * row; the details keep the exact numbers. Without an amount the share itself says what is left.
 */
export function usageReading(metric: UsageMetric, short = false): { left: string; used: string } {
  const number = (value: number, digits: number, share = false) => {
    const decimals = short ? digits : 4;
    const format = new Intl.NumberFormat(numberLocale(), { maximumFractionDigits: decimals });
    const step = 10 ** -decimals;
    // A tiny positive balance must remain distinguishable from an exhausted limit.
    if (value > 0 && value < step) return '<' + format.format(step);
    if (value < 0 && value > -step) return '>' + format.format(-step);
    if (share && value < 100 && value > 100 - step / 2) return '>' + format.format(100 - step);
    if (share && value > 100 && value < 100 + step / 2) return '>100';
    return format.format(value);
  };
  if (metric.unlimited) return { left: i18n.t('tools.quota.unlimited'), used: i18n.t(metric.neverExpires ? 'tools.quota.neverExpires' : 'tools.quota.noLimit') };
  const percent = usagePercent(metric);
  const used = percent === null ? i18n.t('tools.quota.percentUnknown') : i18n.t('tools.quota.percentUsed', { percent: number(percent, 1, true) });
  const left = metric.remaining !== null ? i18n.t('tools.quota.remaining', { amount: number(metric.remaining, 2), unit: usageUnit(metric) })
    : percent !== null ? i18n.t('tools.quota.percentLeft', { percent: number(Math.max(0, 100 - percent), 1, true) })
      : metric.used !== null ? i18n.t('tools.quota.used', { amount: number(metric.used, 2), unit: usageUnit(metric) })
        : metric.missingReason ?? '';
  return { left, used };
}
/** The exact amounts the reading does not say already: a supplier may report only what is used and the total. */
export function usageAmounts(metric: UsageMetric): string[] {
  const { left } = usageReading(metric);
  const unit = usageUnit(metric);
  return [
    metric.used !== null ? i18n.t('tools.quota.used', { amount: usageAmount(metric.used), unit }) : '',
    metric.total !== null ? i18n.t('tools.quota.total', { amount: usageAmount(metric.total), unit }) : '',
  ].filter(text => text && text !== left);
}
/** How long the window of a limit is; several whole days are said as days. */
export function usageWindow(metric: Pick<UsageMetric, 'window'>): string {
  const hours = (metric.window?.durationSeconds ?? 0) / 3600;
  if (!hours) return '';
  return hours > 24 && hours % 24 === 0 ? i18n.t('tools.quota.windowDays', { days: usageAmount(hours / 24) }) : i18n.t('tools.quota.windowHours', { hours: usageAmount(hours) });
}
/** The same as short as a row needs it. An unknown recovery only ends its window; it never promises a reset. The tooltip has the whole sentence. */
export function usageResetShort(metric: Pick<UsageMetric, 'window'>, now: number): string {
  const resetsAt = metric.window?.resetsAt;
  const minutes = resetsAt ? Math.ceil((Date.parse(resetsAt) - now) / 60_000) : 0;
  if (minutes <= 0) return resetsAt ? i18n.t('tools.usage.shortDue') : '';
  const [days, hours, rest] = [Math.floor(minutes / 1440), Math.floor(minutes % 1440 / 60), minutes % 60];
  const duration = i18n.t(days ? hours ? 'tools.usage.shortDaysHours' : 'tools.usage.shortDays' : hours ? rest ? 'tools.usage.shortHoursMinutes' : 'tools.usage.shortHours' : 'tools.usage.shortMinutes', { days, hours, rest, minutes });
  const recovery = metric.window?.recovery;
  return i18n.t(recovery === 'fixed' ? 'tools.usage.shortReset' : recovery === 'rolling' ? 'tools.usage.shortRecovery' : 'tools.usage.shortEnd', { duration });
}
export function usageReset(metric: Pick<UsageMetric, 'window'>, now: number): string {
  const window = metric.window;
  // Without a time there is nothing to announce: a bare "reset" would read as a broken line.
  if (!window?.resetsAt) return '';
  const kind = window.recovery === 'rolling' ? i18n.t('tools.usage.recoveryRolling') : window.recovery === 'fixed' ? i18n.t('tools.usage.recoveryFixed') : i18n.t('tools.usage.windowEnd');
  const seconds = Math.ceil((Date.parse(window.resetsAt) - now) / 1000);
  if (seconds <= 0) return kind === i18n.t('tools.usage.windowEnd') ? i18n.t('tools.usage.windowEnded') : i18n.t('tools.usage.duePending', { kind });
  const minutes = Math.ceil(seconds / 60);
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  const duration = days
    ? i18n.t(hours ? 'tools.usage.durationDaysHours' : 'tools.usage.durationDays', { days, hours })
    : hours
      ? i18n.t(rest ? 'tools.usage.durationHoursMinutes' : 'tools.usage.durationHours', { hours, rest })
      : i18n.t('tools.usage.durationMinutes', { minutes });
  return i18n.t('tools.usage.resetIn', { kind, duration });
}

/** Below this much left the backend calls an alert critical. */
const CRITICAL_PCT = 5;
export type QuotaTone = 'ok' | 'warning' | 'danger';
export function quotaTone(metric: UsageMetric, now: number, lowPct: number): QuotaTone {
  const level = usageLevel(metric, now, lowPct);
  if (level === 'normal') return 'ok';
  return level !== 'near' || 100 - (usagePercent(metric) ?? 0) <= CRITICAL_PCT ? 'danger' : 'warning';
}

/** Rounded for a summary, but a small rest never reads as nothing. */
function quotaShare(remaining: number): string {
  if (remaining <= 0) return i18n.t('tools.quotaAlert.spent');
  return i18n.t('tools.quotaAlert.left', { pct: remaining < 1 ? '<1' : Math.min(100, Math.round(remaining)) });
}
/** What is left of one limit in a few words. Without a reading it says so and never shows a number. */
export function quotaLeft(metric: UsageMetric | null, now: number): string {
  if (!metric) return i18n.t('tools.quotaState.unknown');
  if (!metric.neverExpires && metric.expiresAt && Date.parse(metric.expiresAt) <= now) return i18n.t('tools.quota.level.expired');
  if (metric.unlimited) return i18n.t('tools.quota.unlimited');
  const percent = usagePercent(metric);
  return percent !== null ? quotaShare(100 - percent) : usageReading(metric, true).left || i18n.t('tools.quotaState.unknown');
}
/** The limit that ends the work first. */
export function quotaTightest(metrics: UsageMetric[], now: number, lowPct: number): UsageMetric | null {
  const rank = (metric: UsageMetric) => {
    const level = usageLevel(metric, now, lowPct);
    if (level === 'expired' || level === 'over' || level === 'spent') return 1000 + (usagePercent(metric) ?? 0);
    return usagePercent(metric) ?? (metric.unlimited ? -1 : metric.remaining !== null ? -2 : -3);
  };
  return metrics.reduce<UsageMetric | null>((best, metric) => !best || rank(metric) > rank(best) ? metric : best, null);
}

export type QuotaState = 'ok' | 'disabled' | 'auth' | 'failed' | 'partial' | 'expired' | 'reading' | 'none' | 'unknown';
export function quotaState(query: UsageQuery, cache: UsageCache | undefined, now: number): QuotaState {
  if (!query.config.enabled) return 'disabled';
  if (cache?.authPaused) return 'auth';
  if (cache?.errors?.length) return 'failed';
  const result = cache?.success?.result;
  if (!result) return cache?.refreshing ? 'reading' : 'none';
  if (quotaReadingStale(query, cache, now)) return 'expired';
  if (!result.metrics.length) return result.errors?.length ? 'failed' : 'unknown';
  if (result.errors?.length) return 'partial';
  return result.metrics.some(metric => metric.unlimited || usagePercent(metric) !== null || metric.remaining !== null) ? 'ok' : 'unknown';
}
/** Time only for today, otherwise with its day, so an old reading never looks recent. */
export function quotaTime(value: string, now: number): string {
  const time = new Date(value);
  return time.toLocaleString(numberLocale(), { ...(time.toDateString() === new Date(now).toDateString() ? {} : { month: 'numeric', day: 'numeric' }), hour: '2-digit', minute: '2-digit' });
}
/** Why a reading is missing or old, with the time of the last one that is still shown. Empty when all is well. */
export function quotaStateNote(state: QuotaState, cache: UsageCache | undefined, now: number): string {
  if (state === 'ok') return '';
  return [i18n.t(`tools.quotaState.${state}`), quotaLastReading(cache, now)].filter(Boolean).join(' · ');
}
/** When the reading that is still shown was made. */
function quotaLastReading(cache: UsageCache | undefined, now: number): string {
  const measured = cache?.success?.result.metrics.length ? cache.success.measuredAt : null;
  return measured && Number.isFinite(Date.parse(measured)) ? i18n.t('tools.quotaState.lastReading', { time: quotaTime(measured, now) }) : '';
}

/** `name` and `label` are the quota and its limit, when the reading behind the alert is known. */
export type QuotaMatterReading = { name: string; label: string; metric: UsageMetric };
/** The words of an alert, made from its data in the language of the interface. */
export function quotaMatterText(matter: QuotaMatter, reading: QuotaMatterReading | null, preferences: QuotaPreferences, now: number): { title: string; detail: string } {
  if (matter.kind === 'daily_budget' || matter.kind === 'monthly_budget') {
    const daily = matter.kind === 'daily_budget';
    const limit = daily ? preferences.dailyBudget : preferences.monthlyBudget;
    return {
      title: i18n.t(daily ? 'tools.quotaAlert.dailyBudget' : 'tools.quotaAlert.monthlyBudget'),
      detail: [limit === null ? '' : i18n.t('tools.quotaAlert.budgetLimit', { amount: new Intl.NumberFormat(numberLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(limit) }), i18n.t('tools.quotaAlert.budgetNote')].filter(Boolean).join(' · '),
    };
  }
  const name = reading ? [reading.name, reading.label].filter(Boolean).join(' · ') : i18n.t('tools.quotaAlert.unnamed');
  if (matter.kind === 'other') return { title: name, detail: i18n.t('tools.quotaAlert.check') };
  const percent = reading ? usagePercent(reading.metric) : null;
  const remaining = percent === null ? matter.remainingPct : 100 - percent;
  const resetsAt = reading?.metric.window?.resetsAt ?? (matter.resetsAt === null ? null : new Date(matter.resetsAt).toISOString());
  const window = resetsAt ? { recovery: 'unknown' as const, durationSeconds: null, ...reading?.metric.window, resetsAt } : null;
  return {
    title: [name, remaining === null ? '' : quotaShare(remaining)].filter(Boolean).join(' · '),
    detail: [matter.depletion ? i18n.t('tools.quotaAlert.depletion') : '', window ? usageReset({ window }, now) : i18n.t('tools.quotaAlert.noReset')].filter(Boolean).join(' · '),
  };
}

/** What is left of a configuration: the quota that ends its work first, and why a reading is missing or old. */
export function quotaSummary(queries: readonly UsageQuery[], cache: readonly UsageCache[], now: number, lowPct: number) {
  const readings = queries.map(query => {
    const entry = cache.find(item => item.queryId === query.id && item.generation === query.generation);
    const metrics = entry?.success?.result.metrics ?? [];
    return { query, entry, metrics, state: quotaState(query, entry, now), tightest: quotaTightest(metrics, now, lowPct) };
  });
  const tightest = quotaTightest(readings.flatMap(item => item.tightest ?? []), now, lowPct);
  const lead = readings.find(item => item.tightest && item.tightest === tightest) ?? readings.at(0);
  const note = lead ? quotaStateNote(lead.state, lead.entry, now) : '';
  const troubled = !!lead && !['ok', 'none', 'reading', 'unknown'].includes(lead.state);
  const tint: QuotaTone = lead?.tightest ? quotaTone(lead.tightest, now, lowPct) : 'ok';
  const tone: QuotaTone | 'none' = !lead?.tightest && !troubled ? 'none' : tint === 'ok' && troubled ? 'warning' : tint;
  // The value of a failed or old query is not what is left now, so it is shown with its time.
  const old = lead?.tightest && ['failed', 'expired', 'auth'].includes(lead.state) ? quotaLastReading(lead.entry, now) : '';
  return { readings, lead, note, value: lead?.tightest ? quotaLeft(lead.tightest, now) : note, lastReading: old, tone };
}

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
export function usageLevel(metric: UsageMetric, now = Date.now()): UsageLevel {
  if (!metric.neverExpires && metric.expiresAt && Date.parse(metric.expiresAt) <= now) return 'expired';
  if (metric.unlimited) return 'normal';
  const percent = usagePercent(metric);
  if (metric.remaining !== null && metric.remaining < 0 || percent !== null && percent > 100) return 'over';
  if (percent !== null && percent >= 100 || metric.remaining === 0 && metric.total !== null && metric.total > 0) return 'spent';
  return percent !== null && percent >= 90 ? 'near' : 'normal';
}

const priority = { expired: 3, over: 3, spent: 3, near: 2, normal: 0 };

/** A row has space for three readings. Reserve it for limits that need attention
 * before healthy ones, then show the selected readings in their usual order.
 * Details always use the complete original list. */
export function quotaPreview(metrics: UsageMetric[], now: number) {
  const ordered = [...metrics.filter(m => m.subject !== 'extra'), ...metrics.filter(m => m.subject === 'extra')];
  if (ordered.length <= 3) return { primary: ordered, more: 0, alerts: 0 };
  const ranked = ordered.map(metric => ({ metric, rank: priority[usageLevel(metric, now)] || (metric.missingReason ? 1 : 0) }));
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

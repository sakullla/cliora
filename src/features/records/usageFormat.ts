import type { UsageBucket, UsageTotals } from '../../types/history';
import i18n from '../../i18n';

export const DAY_MS = 86_400_000;

const compactFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
export const formatTokens = (value: number) => value < 1000 ? Math.round(value).toLocaleString() : compactFormat.format(value);
export const formatNativeValue = (value: number) => value.toLocaleString('en-US', { maximumSignificantDigits: 12 });
/** Short form for list rows: four significant digits, whole numbers from 1,000; tiny fractions stay nonzero. */
export const compactNativeValue = (value: number) => value.toLocaleString('en-US', Math.abs(value) >= 1000 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 4 });
export const nativeUnitLabel = (unit: string) => unit.charAt(0).toUpperCase() + unit.slice(1);
export const knownTokens = (totals: UsageTotals) => !totals.usageRecords || (totals.unknownTokenRecords ?? 0) < totals.usageRecords;
export const formatTotalTokens = (totals: UsageTotals) => !knownTokens(totals) ? i18n.t('records.native.unknown') : `${formatTokens(totals.total)}${totals.unknownTokenRecords ? '+' : ''}`;
export const nativeValue = (totals: UsageTotals, unit: string) => (totals.nativeUsage ?? []).filter((usage) => usage.unit === unit).reduce((value, usage) => value + usage.value, 0);
/** Ranking rows lead with tokens. Native units only stand in when a row has no tokens at all,
 *  compactly: one unit as a short value, several as a count (full values stay in `usageDetail`). */
export function usageSummary(totals: UsageTotals) {
  const units = [...new Set((totals.nativeUsage ?? []).map((usage) => usage.unit))];
  if (knownTokens(totals) || !units.length) return formatTotalTokens(totals);
  if (units.length > 1) return i18n.t('records.native.unitsCount', { count: units.length });
  return `${compactNativeValue(nativeValue(totals, units[0]))} ${nativeUnitLabel(units[0])}`;
}
export function usageDetail(totals: UsageTotals) {
  const units = [...new Set((totals.nativeUsage ?? []).map((usage) => usage.unit))];
  return [`${formatTotalTokens(totals)} token`, ...units.map((unit) => `${formatNativeValue(nativeValue(totals, unit))} ${nativeUnitLabel(unit)}`)].join(' · ');
}
const symbols: Record<string, string> = { USD: '$', CNY: '¥', EUR: '€', GBP: '£', JPY: '¥', HKD: 'HK$' };
export function formatMoney(value: number | null, currency: string) {
  if (value === null) return i18n.t('records.format.unpriced');
  const symbol = symbols[currency] ?? `${currency} `;
  if (value === 0) return `${symbol}0`;
  if (value < 0.01) return `<${symbol}0.01`;
  const digits = value >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return `${symbol}${value.toLocaleString('en-US', digits)}`;
}
export const exactMoney = (value: number | null, currency: string) => value === null ? i18n.t('records.format.noPrice') : `${currency} ${value.toFixed(4)}`;

export const ratio = (part: number, whole: number) => whole > 0 ? part / whole : 0;
export function formatPercent(value: number) {
  if (value <= 0) return '0%';
  if (value < 0.001) return '<0.1%';
  return `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}%`;
}

/** Token buckets in stacking order, bottom to top. */
export function tokenParts(): ReadonlyArray<{ key: 'input' | 'cacheRead' | 'cacheWrite' | 'output'; label: string; hint: string }> {
  return [
    { key: 'input', label: i18n.t('records.format.tokenInput'), hint: i18n.t('records.format.tokenInputHint') },
    { key: 'cacheRead', label: i18n.t('records.format.tokenCacheRead'), hint: i18n.t('records.format.tokenCacheReadHint') },
    { key: 'cacheWrite', label: i18n.t('records.format.tokenCacheWrite'), hint: i18n.t('records.format.tokenCacheWriteHint') },
    { key: 'output', label: i18n.t('records.format.tokenOutput'), hint: i18n.t('records.format.tokenOutputHint') },
  ];
}

/** Share of prompt tokens served from cache. */
export const cacheHitRate = (totals: UsageTotals) => ratio(totals.cacheRead, totals.input + totals.cacheRead + totals.cacheWrite);

const weekdayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const pad = (value: number) => String(value).padStart(2, '0');
export function bucketLabel(bucket: Pick<UsageBucket, 'start' | 'end'>, kind: 'hour' | 'day' | 'month', long: boolean, multiYear = false) {
  const date = new Date(bucket.start);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (kind === 'hour') {
    if (!long) return `${pad(date.getHours())}:00`;
    const end = new Date(bucket.end);
    return i18n.t('records.format.hourLong', { month, day, start: pad(date.getHours()), end: pad(end.getHours() === 0 && end.getTime() > date.getTime() ? 24 : end.getHours()) });
  }
  if (kind === 'day') return long
    ? i18n.t('records.format.dayLong', { month, day, weekday: i18n.t(`records.format.weekday.${weekdayKeys[date.getDay()]}`) })
    : i18n.t('records.format.dayShort', { month, day });
  return long || multiYear
    ? i18n.t('records.format.monthLong', { year: date.getFullYear(), month })
    : i18n.t('records.format.monthShort', { month });
}

/** Axis top and gridlines for a maximum, using 1/2/2.5/5 steps. */
export function niceScale(max: number, lines = 4) {
  if (!(max > 0)) return { top: 1, ticks: [0] };
  const rough = max / lines;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((item) => item * power).find((item) => item >= rough) ?? 10 * power;
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= top + step / 2; value += step) ticks.push(value);
  return { top, ticks };
}

const timeLocale = () => i18n.language === 'en' ? 'en-US' : 'zh-CN';
export const clockTime = (ms: number) => new Date(ms).toLocaleTimeString(timeLocale(), { hour: '2-digit', minute: '2-digit' });
export function shortDate(ms: number | null) {
  if (ms === null) return i18n.t('records.format.timeUnknown');
  const date = new Date(ms);
  const now = new Date();
  const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / DAY_MS);
  if (days <= 0) return i18n.t('records.format.today', { time: clockTime(ms) });
  if (days === 1) return i18n.t('records.format.yesterday', { time: clockTime(ms) });
  if (date.getFullYear() === now.getFullYear()) return i18n.t('records.format.dayOfYear', { month: date.getMonth() + 1, day: date.getDate() });
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}


export type TokenPart = ReturnType<typeof tokenParts>[number]['key'];
export type UsageMetric = 'tokens' | 'cost' | 'requests' | 'cacheRate' | `native:${string}`;

function promptTokens(totals: UsageTotals) {
  return totals.input + totals.cacheRead + totals.cacheWrite;
}

/** Empty periods count as zero usage. An unreported reading has no value, so it cannot
 * lower the average or turn an unpriced period into a zero-cost one. */
export function periodValue(totals: UsageTotals, metric: UsageMetric, part: TokenPart | null = null): number | null {
  if (metric === 'cacheRate') return promptTokens(totals) > 0 && knownTokens(totals) ? cacheHitRate(totals) : null;
  if (!totals.usageRecords) return 0;
  if (metric === 'tokens') return knownTokens(totals) ? totals[part ?? 'total'] : null;
  if (metric === 'cost') return totals.cost;
  if (metric === 'requests') return !totals.requests && totals.unknownRequestRecords > 0 ? null : totals.requests;
  const unit = metric.slice(7);
  return totals.nativeUsage?.some(item => item.unit === unit) ? nativeValue(totals, unit) : null;
}

export function trendSeries(buckets: readonly UsageBucket[], metric: UsageMetric, part: TokenPart | null, now: number) {
  let peak: number | null = null;
  let sum = 0;
  let weight = 0;
  let periods = 0;
  const values = buckets.map(({ totals, start }) => {
    const value = periodValue(totals, metric, part);
    if (value === null) return null;
    if (start <= now) {
      // Cache hit rates must be weighted by prompt tokens, not averaged across hours.
      sum += metric === 'cacheRate' ? totals.cacheRead : value;
      weight += metric === 'cacheRate' ? promptTokens(totals) : 1;
      periods++;
    }
    return value;
  });
  let high = 0;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (value !== null && value > high) { high = value; peak = index; }
  }
  const scale = metric === 'cacheRate'
    ? { top: 1, ticks: [0, .25, .5, .75, 1] }
    : niceScale(high);
  if (metric === 'requests' || metric === 'tokens') scale.ticks = scale.ticks.filter(Number.isInteger);
  return { values, peak, ...scale, average: weight ? sum / weight : null, periods };
}

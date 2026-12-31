import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usageMetricLabel } from '../../adapters/providers';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { quotaAlerts, type QuotaMatter, type QuotaPreferences } from '../../lib/quotaAlerts';
import type { UsageCache, UsageQuery } from '../../types/usage';
import { quotaMatterText } from './usageDisplay';
import { useMinute, useQuotaMatters, useQuotaPreferences } from './useQuotaAlerts';
import styles from './QuotaNotice.module.css';

export type QuotaPlace = 'quota' | 'usage';
export const quotaPlaceOf = (matter: QuotaMatter): QuotaPlace => matter.kind === 'daily_budget' || matter.kind === 'monthly_budget' ? 'usage' : 'quota';

/** The words of one alert; the passing message on other pages uses the same. */
export function describeQuotaMatter(matter: QuotaMatter, queries: UsageQuery[], cache: UsageCache[], preferences: QuotaPreferences, now: number) {
  const query = queries.find(item => item.id === matter.queryId);
  const reading = query && cache.find(item => item.queryId === query.id && item.generation === query.generation);
  const metric = reading?.success?.result.metrics.find(item => item.id === matter.metricId);
  return quotaMatterText(matter, query && metric ? { name: query.config.label.trim() || query.config.site, label: usageMetricLabel(query.config.program, metric), metric } : null, preferences, now);
}

/**
 * The one place of a screen for quota alerts: the most urgent one, and how many more there are.
 * Closing it closes what it explains and nothing else, so the next one then takes its place.
 */
export function QuotaNotice({ queries, cache, onOpen, here, local = false, className }: {
  queries: UsageQuery[];
  cache: UsageCache[];
  onOpen?: (place: QuotaPlace, matter: QuotaMatter | null) => void;
  /** The view this notice stands in: it needs no link to itself, and the quota view lists the others here. */
  here?: QuotaPlace;
  /** Say that the quota belongs to this computer, beside something that runs elsewhere. */
  local?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const matters = useQuotaMatters();
  const preferences = useQuotaPreferences();
  const now = useMinute(matters.length > 0);
  const [all, setAll] = useState(false);
  const section = useRef<HTMLElement>(null);
  if (!matters.length) return null;
  function close(matter: QuotaMatter) {
    const page = section.current?.closest<HTMLElement>('[tabindex="-1"]');
    quotaAlerts.close(matter.alerts);
    // The pressed button is gone: go on to the next alert, which may stand elsewhere on the page, or back to the page.
    requestAnimationFrame(() => ((section.current ?? page)?.querySelector<HTMLElement>('[data-quota-close]') ?? page)?.focus({ preventScroll: true }));
  }
  const others = matters.length - 1;
  const line = (matter: QuotaMatter) => {
    const { title, detail } = describeQuotaMatter(matter, queries, cache, preferences, now);
    const place = quotaPlaceOf(matter);
    return <div key={matter.id} className={styles.line} data-critical={matter.critical || undefined} data-quota-alert={matter.id}>
      <Icon name="alert" size={14} />
      <div className={styles.text}><strong>{local ? `${t('tools.quotaAlert.local')} · ${title}` : title}</strong><span>{detail}</span></div>
      <IconButton size="sm" className={styles.close} aria-label={t('tools.quotaAlert.close')} icon={<Icon name="close" size={13} />} data-quota-close="" onClick={() => close(matter)} />
      {onOpen && here !== place && <Button size="sm" variant="ghost" className={styles.open} onClick={() => onOpen(place, matter)}>{t(place === 'usage' ? 'tools.quotaAlert.openUsage' : 'tools.quotaAlert.openQuota')}</Button>}
    </div>;
  };
  return <section ref={section} className={[styles.notice, className].filter(Boolean).join(' ')} role="status" aria-label={t('tools.quotaAlert.label')} data-quota-notice="">
    {(here === 'quota' && all ? matters : matters.slice(0, 1)).map(line)}
    {others > 0 && (here === 'quota'
      ? <button type="button" className={styles.more} aria-expanded={all} onClick={() => setAll(value => !value)}>{all ? t('tools.quotaAlert.lessMore') : t('tools.quotaAlert.more', { count: others })}</button>
      : onOpen ? <button type="button" className={styles.more} onClick={() => onOpen('quota', null)}>{t('tools.quotaAlert.more', { count: others })}</button>
        : <span className={styles.more}>{t('tools.quotaAlert.more', { count: others })}</span>)}
  </section>;
}

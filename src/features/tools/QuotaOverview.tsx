import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usageMetricLabel } from '../../adapters/providers';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Badge, Button, IconButton, StatePanel } from '../../components/ui';
import { mapSettled } from '../../lib/mapSettled';
import { native, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor, ProfileChoice } from '../../types/native';
import type { UsageCache, UsageMetric, UsageQuery, UsageSample } from '../../types/usage';
import { QuotaNotice, type QuotaPlace } from './QuotaNotice';
import { depletionBeforeReset } from './UsageBurnDown';
import { quotaLeft, quotaPreview, quotaState, quotaStateNote, quotaTime, quotaTone, usagePercent, usageResetShort } from './usageDisplay';
import { useMinute, useQuotaPlace, useQuotaPreferences } from './useQuotaAlerts';
import { useOverviewSamples, useQuotaFeed } from './useQuotaFeed';
import styles from './QuotaOverview.module.css';

/** Which quota an entry elsewhere asked for; `token` tells two requests for the same one apart. */
export type QuotaFocus = { queryId?: string | null; toolId?: string | null; token: number };

/**
 * The full view of every quota on this computer: 记录 › 额度. Other places show one line and link here.
 * It reads what is saved and follows the events of the scheduler. Only the refresh buttons ask a supplier.
 * A missing, old or failed reading has words of its own and is never shown as 0%.
 */
export function QuotaOverview({ active = true, tools = [], focus = null, onOpenConfig, onOpenPlace }: {
  active?: boolean;
  tools?: AdapterDescriptor[];
  focus?: QuotaFocus | null;
  /** Where a quota is repaired: the configuration it belongs to, or its CLI. */
  onOpenConfig?: (toolId: string, profileId: string | null) => void;
  onOpenPlace?: (place: QuotaPlace) => void;
}) {
  const { t } = useTranslation();
  const { queries, cache, loaded, failed, reload } = useQuotaFeed(active);
  const { lowPct } = useQuotaPreferences();
  const now = useMinute(active);
  useQuotaPlace(active);
  const samplesOf = useOverviewSamples(active, queries, cache);
  const [profiles, setProfiles] = useState<Map<string, ProfileChoice>>(() => new Map());
  const [refreshing, setRefreshing] = useState<Set<string>>(() => new Set());
  const [failedCount, setFailedCount] = useState(0);
  const scope = useRef(0);
  const grid = useRef<HTMLDivElement>(null);
  const handledFocus = useRef(0);

  useEffect(() => {
    setRefreshing(new Set());
    setFailedCount(0);
    return () => { scope.current++; };
  }, [active]);
  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let live = true;
    void native.listProfileChoices().then(rows => {
      if (live && Array.isArray(rows)) setProfiles(new Map(rows.map(row => [row.profileId, row])));
    }).catch(() => { /* The cards then name the quota alone. */ });
    return () => { live = false; };
  }, [active]);

  const enabled = useMemo(() => queries.filter(item => item.config.enabled), [queries]);
  const readings = useMemo(() => new Map(cache.map(item => [`${item.queryId}:${item.generation}`, item])), [cache]);
  const toolOf = (query: UsageQuery) => query.config.program.kind === 'official'
    ? query.config.program.tool : profiles.get(query.config.identity?.profileId ?? '')?.toolId ?? null;
  const toolName = (id: string) => tools.find(item => item.id === id)?.name ?? id;
  const titleOf = (query: UsageQuery) => query.config.label.trim() || (query.config.program.kind === 'official' ? toolName(query.config.program.tool) : query.config.site || query.id);

  useEffect(() => {
    if (!active || !focus || handledFocus.current === focus.token || !enabled.length) return;
    const target = enabled.find(query => query.id === focus.queryId) ?? enabled.find(query => focus.toolId && toolOf(query) === focus.toolId);
    if (!target) return;
    handledFocus.current = focus.token;
    // After the page change has put the focus on its heading.
    requestAnimationFrame(() => {
      const card = grid.current?.querySelector<HTMLElement>(`[data-quota-card="${CSS.escape(target.id)}"]`);
      card?.scrollIntoView({ block: 'nearest' });
      card?.focus({ preventScroll: true });
    });
  }, [active, focus, enabled, profiles]);

  async function refresh(items: UsageQuery[]) {
    if (!active || !nativeAvailable || refreshing.size || !items.length) return;
    const generation = scope.current;
    setRefreshing(new Set(items.map(item => item.id)));
    setFailedCount(0);
    try {
      const result = await mapSettled(items, 3, async item => {
        if (scope.current === generation) await native.refreshUsageQuery(item.id, true);
      });
      if (scope.current !== generation) return;
      setFailedCount(result.filter(item => item.status === 'rejected').length);
      await reload.current();
    } finally {
      if (scope.current === generation) setRefreshing(new Set());
    }
  }

  function metricLine(query: UsageQuery, metric: UsageMetric, samples: UsageSample[]) {
    const percent = usagePercent(metric);
    const tone = quotaTone(metric, now, lowPct);
    const depletion = depletionBeforeReset(metric, samples, now);
    const reset = usageResetShort(metric, now);
    const label = usageMetricLabel(query.config.program, metric);
    const note = depletion ? t('tools.quotaOverview.depletionRisk', { duration: depletion }) : '';
    return <div key={metric.id} className={styles.metric}>
      <div className={styles.metricTop}>
        <span className={styles.metricLabel} title={label}>{label}</span>
        <span className={styles.metricValue} data-tone={tone}>{quotaLeft(metric, now)}</span>
      </div>
      {percent !== null && <div className={styles.barTrack} aria-hidden="true">
        <div className={styles.barFill} data-tone={tone} style={{ width: `${Math.max(0, Math.min(100, 100 - percent))}%` }} />
      </div>}
      {(note || reset || metric.missingReason) && <div className={styles.metricFoot}>
        {note && <span className={styles.warnNote}>{note}</span>}
        <span className={styles.mutedNote}>{reset || metric.missingReason}</span>
      </div>}
    </div>;
  }

  function card(query: UsageQuery) {
    const entry: UsageCache | undefined = readings.get(`${query.id}:${query.generation}`);
    const state = quotaState(query, entry, now);
    const title = titleOf(query);
    const toolId = toolOf(query);
    const profile = profiles.get(query.config.identity?.profileId ?? '');
    const metrics = quotaPreview(entry?.success?.result.metrics ?? [], now, lowPct);
    const samples = state === 'ok' ? samplesOf(query, entry) : [];
    const troubled = state === 'auth' || state === 'failed' || state === 'partial';
    const reasons = [...new Set([...entry?.errors ?? [], ...entry?.success?.result.errors ?? []].map(error => error.message))];
    const owner = [toolId && toolName(toolId), profile?.profileName].filter(Boolean).join(' · ');
    const measured = entry?.success?.measuredAt;
    const busy = refreshing.has(query.id) || !!entry?.refreshing;
    const waiting = (entry?.nextAllowedAt ?? 0) * 1000 > now;
    return <article key={query.id} className={styles.card} data-quota-card={query.id} data-quota-state={state} tabIndex={-1} aria-label={title}>
      <header className={styles.cardHead}>
        <span className={styles.cardTitle}>{toolId && <ToolIcon toolId={toolId} size={16} />}<strong title={title}>{title}</strong></span>
        <IconButton size="sm" loading={busy} disabled={busy || waiting || refreshing.size > 0} icon={<Icon name="refresh" size={13} />}
          aria-label={t(waiting ? 'tools.quotaOverview.waiting' : 'tools.quotaOverview.refreshOne', { name: title })} onClick={() => void refresh([query])} />
      </header>
      {owner && owner !== title && <p className={styles.owner} title={owner}>{owner}</p>}
      {state !== 'ok' && <p className={styles.state} data-tone={troubled ? 'danger' : state === 'expired' ? 'warning' : undefined}>
        {troubled && <Icon name="alert" size={13} />}<span>{quotaStateNote(state, entry, now)}</span>
      </p>}
      {troubled && reasons.map(reason => <p key={reason} className={styles.mutedNote}>{reason}</p>)}
      {metrics.primary.length > 0 && <div className={styles.metrics}>{metrics.primary.map(metric => metricLine(query, metric, samples))}</div>}
      {metrics.more > 0 && <p className={styles.mutedNote}>{t(metrics.alerts ? 'tools.quota.moreAlerts' : 'tools.quota.more', { count: metrics.more, alerts: metrics.alerts })}</p>}
      <footer className={styles.cardFoot}>
        <span className={styles.mutedNote}>{state === 'ok' && measured ? t('tools.quotaOverview.readAt', { time: quotaTime(measured, now) }) : ''}</span>
        {toolId && onOpenConfig && <Button size="sm" variant={troubled ? 'secondary' : 'ghost'} onClick={() => onOpenConfig(toolId, profile?.profileId ?? null)}>
          {t(troubled ? 'tools.quotaOverview.fixConfig' : 'tools.quotaOverview.openConfig')}
        </Button>}
      </footer>
    </article>;
  }

  if (!active) return null;
  const off = queries.length - enabled.length;
  return <section className={styles.overview} aria-label={t('tools.quotaOverview.title')} data-quota-overview="">
    <div className={styles.head}>
      <div className={styles.headCopy}>
        <h2>{t('tools.quotaOverview.title')}</h2>
        {enabled.length > 0 && <Badge>{t('tools.quotaOverview.itemCount', { count: enabled.length })}</Badge>}
        {off > 0 && <Badge>{t('tools.quotaOverview.disabledCount', { count: off })}</Badge>}
        {failedCount > 0 && <span role="status"><Badge tone="warning">{t('tools.quotaOverview.refreshFailed', { count: failedCount })}</Badge></span>}
      </div>
      {enabled.length > 0 && <Button size="sm" variant="ghost" loading={refreshing.size > 0} disabled={refreshing.size > 0} icon={<Icon name="refresh" size={13} />} onClick={() => void refresh(enabled)}>
        {t(refreshing.size ? 'tools.quotaOverview.refreshing' : 'tools.quotaOverview.refreshAll')}
      </Button>}
    </div>
    <QuotaNotice queries={queries} cache={cache} here="quota" onOpen={onOpenPlace} />
    {enabled.length ? <div ref={grid} className={styles.grid}>{enabled.map(card)}</div>
      : failed ? <StatePanel state="error" title={t('tools.quotaOverview.readFailed')} action={<Button size="sm" onClick={() => void reload.current()}>{t('tools.workspace.retryLoad')}</Button>} />
        : nativeAvailable && !loaded ? <StatePanel state="loading" title={t('tools.quotaOverview.loading')} />
          : <StatePanel state="empty" title={t('tools.quotaOverview.empty')} />}
  </section>;
}

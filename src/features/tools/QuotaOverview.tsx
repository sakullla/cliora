import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Badge, Button, IconButton } from '../../components/ui';
import { native, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor } from '../../types/native';
import type { UsageCache, UsageMetric, UsageQuery, UsageSample } from '../../types/usage';
import { depletionBeforeReset } from './UsageBurnDown';
import { mapSettled } from '../../lib/mapSettled';
import { useOverviewSamples, useQuotaFeed } from './useQuotaFeed';
import { quotaReadingStale, quotaPreview, usageLevel, usagePercent, usageReading, usageResetShort } from './usageDisplay';
import styles from './QuotaOverview.module.css';

export type QuotaOverviewState = {
  queries: UsageQuery[];
  cache: UsageCache[];
  samples: Record<string, UsageSample[]>;
  reload: (force?: boolean) => Promise<void>;
  refresh?: (query: UsageQuery) => Promise<void>;
};

function toolIdOfQuery(query: UsageQuery): string | null {
  if (query.config.program.kind === 'official') return query.config.program.tool;
  return null;
}

function queryTitle(query: UsageQuery, toolsById: Map<string, AdapterDescriptor>): string {
  if (query.config.label.trim()) return query.config.label.trim();
  const toolId = toolIdOfQuery(query);
  if (toolId) return toolsById.get(toolId)?.name ?? toolId;
  return query.config.site || query.id;
}

/**
 * Reusable cross-CLI quota overview (R8). Mounts cleanly on Tools page and UsageDashboard.
 * Missing or failed readings always render as "unknown" / error — never as 0%.
 */
export function QuotaOverview({
  quota,
  active = true,
  tools = [],
  collapsible = false,
  defaultExpanded = false,
  expandSignal = 0,
  onSelectTool,
}: {
  quota?: QuotaOverviewState;
  active?: boolean;
  tools?: AdapterDescriptor[];
  collapsible?: boolean;
  defaultExpanded?: boolean;
  expandSignal?: number;
  onSelectTool?: (toolId: string) => void;
}) {
  const { t } = useTranslation();
  const feed = useQuotaFeed(active, quota?.reload);
  const { alerts } = feed;
  const queries = quota?.queries ?? feed.queries;
  const cache = quota?.cache ?? feed.cache;
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState(!collapsible || defaultExpanded || expandSignal > 0);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (expandSignal > 0) setExpanded(true);
  }, [expandSignal]);

  const ownSamples = useOverviewSamples(active && expanded && !quota, queries, cache);
  const [failedCount, setFailedCount] = useState(0);
  const scope = useRef(0);
  useEffect(() => {
    setRefreshingAll(false);
    setFailedCount(0);
    return () => { scope.current++; };
  }, [active]);

  useEffect(() => {
    if (!active || !expanded || !queries.length) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [active, expanded, queries.length]);

  const enabledQueries = useMemo(() => queries.filter((item) => item.config.enabled), [queries]);
  const cacheById = useMemo(
    () => new Map(cache.map((item) => [`${item.queryId}:${item.generation}`, item])),
    [cache],
  );
  const toolsById = useMemo(() => new Map(tools.map((item) => [item.id, item])), [tools]);
  const visibleAlerts = useMemo(
    () => alerts.filter((alert) => !dismissedKeys.has(alert.key)),
    [alerts, dismissedKeys],
  );

  async function refreshAll() {
    if (!active || !nativeAvailable || refreshingAll || !enabledQueries.length) return;
    const generation = scope.current;
    setRefreshingAll(true);
    setFailedCount(0);
    try {
      const result = await mapSettled(enabledQueries, 3, async item => {
        if (scope.current !== generation) return;
        if (quota?.refresh) await quota.refresh(item);
        else await native.refreshUsageQuery(item.id, true);
      });
      if (scope.current !== generation) return;
      setFailedCount(result.filter(item => item.status === 'rejected').length);
      await feed.reload.current();
    } finally {
      if (scope.current === generation) setRefreshingAll(false);
    }
  }

  if (!enabledQueries.length && !visibleAlerts.length) {
    if (collapsible) return null;
    return <p className={styles.empty}>{t('tools.quotaOverview.empty')}</p>;
  }

  function renderMetricLine(metric: UsageMetric, querySamples: UsageSample[]) {
    const percentUsed = usagePercent(metric);
    const remainingPct = percentUsed === null ? null : Math.max(0, Math.min(100, Math.round((100 - percentUsed) * 10) / 10));
    const level = usageLevel(metric, now);
    const reading = usageReading(metric, true);
    const depletion = depletionBeforeReset(metric, querySamples, now);
    const resetShort = usageResetShort(metric, now);
    const tone = level === 'expired' || level === 'over' || level === 'spent'
      ? 'danger'
      : level === 'near' || depletion
        ? 'warning'
        : 'ok';

    return (
      <div key={metric.id} className={styles.metric}>
        <div className={styles.metricTop}>
          <span className={styles.metricLabel} title={metric.label}>{metric.label}</span>
          <span className={styles.metricValue} data-tone={tone}>
            {metric.unlimited
              ? t('tools.quotaOverview.unlimited')
              : remainingPct !== null
                ? t('tools.quotaOverview.remainingPct', { pct: remainingPct })
                : reading.left || t('tools.quotaOverview.unknown')}
          </span>
        </div>
        {remainingPct !== null && !metric.unlimited && (
          <div className={styles.barTrack} aria-hidden="true">
            <div className={styles.barFill} data-tone={tone} style={{ width: `${remainingPct}%` }} />
          </div>
        )}
        <div className={styles.metricFoot}>
          {depletion ? (
            <span className={styles.warnNote}>{t('tools.quotaOverview.depletionRisk', { duration: depletion })}</span>
          ) : resetShort ? (
            <span className={styles.mutedNote}>{t('tools.quotaOverview.resetsIn', { text: resetShort })}</span>
          ) : metric.missingReason ? (
            <span className={styles.mutedNote}>{metric.missingReason}</span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <section className={styles.overview} aria-label={t('tools.quotaOverview.title')} data-quota-overview="">
      <div className={styles.head}>
        <div className={styles.headCopy}>
          <strong>{t('tools.quotaOverview.title')}</strong>
          {failedCount > 0 && <Badge tone="warning">{t('tools.quotaOverview.refreshFailed', { count: failedCount })}</Badge>}
          <Badge>{t('tools.quotaOverview.itemCount', { count: enabledQueries.length })}</Badge>
          {visibleAlerts.length > 0 && (
            <Badge tone="warning" dot>{t('tools.quotaOverview.alertCount', { count: visibleAlerts.length })}</Badge>
          )}
        </div>
        <div className={styles.headActions}>
          {nativeAvailable && enabledQueries.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              loading={refreshingAll}
              disabled={refreshingAll}
              icon={<Icon name="refresh" size={13} />}
              onClick={() => void refreshAll()}
            >
              {refreshingAll ? t('tools.quotaOverview.refreshing') : t('tools.quotaOverview.refreshAll')}
            </Button>
          )}
          {collapsible && (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={expanded}
              icon={<Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={13} />}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? t('tools.quotaOverview.collapse') : t('tools.quotaOverview.expand')}
            </Button>
          )}
        </div>
      </div>

      {visibleAlerts.length > 0 && (
        <ul className={styles.alertList} role="status">
          {visibleAlerts.map((alert) => (
            <li key={alert.key} className={styles.alertRow} data-severity={alert.severity}>
              <Icon name="alert" size={14} />
              <div className={styles.alertCopy}>
                <strong>{alert.title}</strong>
                <span>{alert.detail}</span>
              </div>
              {alert.toolId && onSelectTool && (
                <Button size="sm" variant="ghost" onClick={() => onSelectTool(alert.toolId!)}>
                  {t('tools.quotaOverview.openTool')}
                </Button>
              )}
              <IconButton
                size="sm"
                aria-label={t('common.dialog.close')}
                icon={<Icon name="close" size={13} />}
                onClick={() => setDismissedKeys((current) => new Set([...current, alert.key]))}
              />
            </li>
          ))}
        </ul>
      )}

      {expanded && enabledQueries.length > 0 && (
        <div className={styles.grid}>
          {enabledQueries.map((query) => {
            const entry = cacheById.get(`${query.id}:${query.generation}`);
            const toolId = toolIdOfQuery(query);
            const title = queryTitle(query, toolsById);
            const metrics = entry?.success?.result.metrics ?? [];
            const preview = quotaPreview(metrics, now);
            const hasErrors = !!(quotaReadingStale(query, entry, now) || entry?.authPaused || (entry?.errors.length ?? 0) > 0 || (entry?.success?.result.errors.length ?? 0) > 0);
            const querySamples = hasErrors ? [] : quota?.samples[query.id] ?? ownSamples(query, entry);

            return (
              <article key={query.id} className={styles.card} data-quota-card={query.id}>
                <header className={styles.cardHead}>
                  <span className={styles.cardTitle}>
                    {toolId && <ToolIcon toolId={toolId} size={16} />}
                    <strong title={title}>{title}</strong>
                  </span>
                  <div className={styles.cardStatus}>
                    {entry?.authPaused && <Badge tone="danger">{t('tools.quotaOverview.authError')}</Badge>}
                    {!entry?.authPaused && hasErrors && (
                      <Badge tone="warning">
                        {entry?.success ? t('tools.quotaOverview.stale') : t('tools.quotaOverview.error')}
                      </Badge>
                    )}
                    {toolId && onSelectTool && (
                      <IconButton
                        size="sm"
                        aria-label={t('tools.quotaOverview.openTool')}
                        title={t('tools.quotaOverview.openTool')}
                        icon={<Icon name="arrowUpRight" size={13} />}
                        onClick={() => onSelectTool(toolId)}
                      />
                    )}
                  </div>
                </header>

                {preview.primary.length > 0 ? (
                  <div className={styles.metrics}>
                    {preview.primary.map((metric) => renderMetricLine(metric, querySamples))}
                  </div>
                ) : (
                  <p className={styles.unknownLine}>
                    {entry?.errors[0]?.message || entry?.success?.result.errors[0]?.message || t('tools.quotaOverview.unknown')}
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

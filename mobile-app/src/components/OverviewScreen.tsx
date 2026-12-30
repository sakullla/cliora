import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { mobileApi, remoteRpc } from '../lib/mobileClient';
import {
  classifyQuotaProgressTone,
  evaluateOfflineCacheFreshness,
  formatCompactTokens,
  formatCurrencyAmount,
} from '../models/companionModels';
import { buildQuotaList, formatListTime, metricUsedPercent, type QuotaRow } from '../models/homeModel';
import type { ConnectionStatus, OverviewSnapshotPayload, QuotaOverviewItem, UsageMetric } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { IconRefresh } from './Icons';
import { ToolIcon } from './ToolIcon';
import { Button, IconButton, ListGroup, ListRow, Page, PageHeader, Select } from './ui';
import { UsageBreakdown } from './UsageBreakdown';
import styles from './OverviewScreen.module.css';

type OverviewScreenProps = {
  hostId: string | null;
  connectionStatus: ConnectionStatus;
  onBack: () => void;
};

type Days = '7' | '30' | 'all';

/**
 * The usage a report covers is named with it: a failed switch keeps the old numbers and their period.
 * The report inside a snapshot, saved or not, has no limit in time.
 */
type State = { snapshot: OverviewSnapshotPayload; fromCache: boolean; syncedAt: number; days: Days };

const ALL = '*';

function formatAmount(value: number | null, metric: UsageMetric): string {
  if (metric.unit.kind === 'currency') return formatCurrencyAmount(value, metric.unit.code);
  const amount = formatCompactTokens(value);
  return metric.unit.kind === 'custom' ? `${amount} ${metric.unit.label}` : amount;
}

/** Quota and usage of one desktop, on one page. */
export function OverviewScreen({ hostId, connectionStatus, onBack }: OverviewScreenProps) {
  const { t, locale } = useMobileI18n();
  const errorText = useErrorText();
  const online = connectionStatus.state === 'connected';
  const [state, setState] = useState<State | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const requestRef = useRef(0);
  const usageRequestRef = useRef(0);
  const quotaRequestRef = useRef(0);
  const periodRef = useRef<Days>('7');
  const hostRef = useRef(hostId);
  hostRef.current = hostId;

  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: 'overview-screen' });


  const loadUsage = useCallback(async (days: Days) => {
    if (!hostId || !online) return;
    const request = ++usageRequestRef.current;
    const current = () => request === usageRequestRef.current && hostRef.current === hostId;
    periodRef.current = days;
    setUsageError(null);
    setUsageLoading(true);
    try {
      const result = await remoteRpc.overviewUsageReport(days === 'all' ? null : Number(days), hostId);
      if (!current()) return;
      setState((prev) => prev && { ...prev, days, snapshot: { ...prev.snapshot, usage_report: result.report } });
    } catch (err) {
      if (current()) setUsageError(errorText(err));
    } finally {
      if (current()) setUsageLoading(false);
    }
  }, [hostId, online, errorText]);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    ++usageRequestRef.current;
    ++quotaRequestRef.current;
    setUsageLoading(false);
    setRefreshing(null);
    setUsageError(null);
    setQuotaError(null);
    const current = () => request === requestRef.current && hostRef.current === hostId;
    setError(null);
    if (!hostId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    let failure: string | null = null;
    if (online) {
      try {
        const result = await mobileApi.getOverview(hostId, false);
        if (!current()) return;
        if (!result.hostId || result.hostId === hostId) {
          setState({
            snapshot: result.snapshot, fromCache: result.fromCache,
            syncedAt: result.cachedAt || result.snapshot.synced_at, days: 'all',
          });
          void loadUsage(periodRef.current);
        }
        setLoading(false);
        return;
      } catch (err) {
        failure = errorText(err);
      }
    }
    const cached = await mobileApi.getCachedOverview(hostId).catch(() => null);
    if (!current()) return;
    if (cached?.host_id === hostId) {
      setState({ snapshot: cached.snapshot, fromCache: true, syncedAt: cached.cached_at || cached.snapshot.synced_at, days: 'all' });
    }
    setError(failure);
    setLoading(false);
  }, [hostId, online, loadUsage, errorText]);

  useEffect(() => {
    void load();
    return () => {
      ++requestRef.current;
      ++usageRequestRef.current;
      ++quotaRequestRef.current;
    };
  }, [load]);

  const refreshQuota = async (toolId: string | null) => {
    if (!hostId || !online || refreshing) return;
    const request = ++quotaRequestRef.current;
    const current = () => request === quotaRequestRef.current && hostRef.current === hostId;
    setQuotaError(null);
    setRefreshing(toolId ?? ALL);
    try {
      const result = await remoteRpc.overviewRefreshQuota(toolId, hostId);
      if (!current()) return;
      setState((prev) => prev && {
        ...prev, fromCache: false, syncedAt: result.synced_at || prev.syncedAt,
        snapshot: { ...prev.snapshot, quota_items: result.items },
      });
    } catch (err) {
      if (current()) setQuotaError(errorText(err));
    } finally {
      if (current()) setRefreshing(null);
    }
  };

  const snapshot = state?.snapshot ?? null;
  const quota = useMemo(() => buildQuotaList<QuotaOverviewItem>(snapshot?.quota_items ?? []), [snapshot]);
  const opened = [...quota.attention, ...quota.rest].find((row) => row.key === openKey) ?? null;
  const usage = snapshot?.usage_report ?? null;

  const amountOf = (metric: UsageMetric) => {
    if (metric.unlimited) return t('overview.quota.unlimited');
    const percent = metricUsedPercent(metric);
    if (percent != null) return t('overview.quota.remaining', { value: `${Math.round(100 - percent)}%` });
    if (metric.remaining != null) return t('overview.quota.remaining', { value: formatAmount(metric.remaining, metric) });
    return metric.used != null ? t('overview.quota.used', { value: formatAmount(metric.used, metric) }) : '';
  };
  const resetOf = (metric: UsageMetric | null) => {
    const ms = metric?.window?.resetsAt ? Date.parse(metric.window.resetsAt) : NaN;
    if (!Number.isFinite(ms)) return '';
    return t('overview.quota.resets', {
      time: new Date(ms).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
      }),
    });
  };

  const quotaRow = (row: QuotaRow<QuotaOverviewItem>) => {
    const { item, tightest, usedPercent } = row;
    const failure = row.error ? errorText({ code: 'quota_error', message: row.error }) : null;
    const paused = item.enabled === false;
    const stale = Boolean(!failure && item.cache?.errors?.length);
    const canRefresh = !paused && online && row.status !== 'unconfigured';
    const retry = Boolean(failure || row.status === 'idle') && canRefresh && Boolean(item.toolId);
    const id = item.toolId || item.name;
    const busy = !paused && (refreshing === ALL || refreshing === (item.toolId ?? ALL));
    const idle = row.status === 'unconfigured' ? t('overview.quota.unconfigured')
      : t(row.status === 'ok' ? 'overview.quota.noDetails' : 'overview.quota.idle');
    const context = [paused ? t('overview.paused') : stale ? t('overview.previousReading') : null,
      tightest?.label, resetOf(tightest)].filter(Boolean).join(' · ');
    return (
      <div key={row.key} data-testid={`overview-quota-card-${id}`} data-quota-status={row.status}>
        <ListRow
          icon={<ToolIcon toolId={item.toolId ?? ''} size={32} />}
          title={item.name}
          note={failure
            ? <span className={styles.danger}>{paused ? t('overview.paused') : failure}</span>
            : context || idle}
          wrapNote={Boolean(failure || stale || tightest?.window?.resetsAt)}
          end={retry
            ? <span className={styles.action}>{busy ? t('common.refreshing') : t(failure ? 'common.retry' : 'common.refresh')}</span>
            : tightest && (
              <span className={styles.remaining}>
                <span className={styles[row.tone]}>{amountOf(tightest)}</span>
                {usedPercent != null && (
                  <span className={styles.track} aria-hidden="true">
                    <span className={styles[row.tone]} style={{ width: `${100 - usedPercent}%` }} />
                  </span>
                )}
              </span>
            )}
          disabled={retry && refreshing !== null}
          onClick={retry ? () => void refreshQuota(item.toolId ?? null)
            : row.metrics.length > 0 ? () => setOpenKey(row.key) : undefined}
          testId={retry ? `overview-quota-retry-${id}` : `overview-quota-row-${id}`}
        />
      </div>
    );
  };

  const syncedAt = state && formatListTime(
    state.syncedAt < 1e12 ? state.syncedAt * 1000 : state.syncedAt, Date.now(), locale, t('home.yesterday'));
  const cacheAge = state && evaluateOfflineCacheFreshness(state.syncedAt < 1e12 ? state.syncedAt : state.syncedAt / 1000, true, Math.floor(Date.now() / 1000)).freshness;

  return (
    <Page
      header={(
        <PageHeader
          title={t('overview.title')}
          onBack={onBack}
          backTestId="overview-back-btn"
          actions={(
            <IconButton
              label={t('common.refresh')}
              disabled={!online || loading || refreshing !== null}
              onClick={() => {
                if (state && !error) {
                  void refreshQuota(null);
                  void loadUsage(periodRef.current);
                }
                else void load();
              }}
              testId="overview-refresh-btn"
            >
              <IconRefresh size={20} />
            </IconButton>
          )}
        />
      )}
      testId="overview-screen"
    >
      {state && (state.fromCache || !online) && (
        <p className={styles.note} role="status" data-testid="overview-offline-banner">
          {t(cacheAge === 'fresh' ? 'overview.cached' : 'overview.cachedStale', { time: syncedAt ?? '' })}
        </p>
      )}
      {snapshot && (error || quotaError) && (
        <div className={styles.problem} role="alert" data-testid="overview-quota-error">
          <span>{error ?? quotaError}</span>
          <Button disabled={!online || loading || refreshing !== null} onClick={() => error ? void load() : void refreshQuota(null)}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {!snapshot ? (
        loading ? <p className={styles.empty} role="status">{t('common.loading')}</p>
          : error ? (
            <div className={styles.empty} role="alert" data-testid="overview-error">
              <p>{error}</p>
              <Button disabled={!online} onClick={() => void load()}>{t('common.retry')}</Button>
            </div>
          ) : <p className={styles.empty} data-testid="overview-offline-empty">{t('overview.noCacheOffline')}</p>
      ) : (
        <>
          {quota.attention.length > 0 && (
            <ListGroup title={t('overview.attention')} testId="overview-quota-attention">
              {quota.attention.map(quotaRow)}
            </ListGroup>
          )}
          <ListGroup
            title={t(quota.attention.length > 0 ? 'overview.quotaRest' : 'overview.quota')}
            note={quota.unsupported.length > 0
              && t('overview.quotaUnsupported', { tools: quota.unsupported.join(t('overview.listSeparator')) })}
            testId="overview-quota-panel"
          >
            {quota.rest.map(quotaRow)}
            {quota.rest.length + quota.attention.length + quota.unsupported.length === 0 && (
              <p className={styles.none}>{t('overview.quotaEmpty')}</p>
            )}
          </ListGroup>

          <section className={styles.usage} data-testid="overview-usage-panel" aria-busy={usageLoading}>
            <div className={styles.usageHead}>
              <h2>{t('overview.usage')}</h2>
              <Select<Days>
                label={t('overview.period')}
                value={state!.days}
                options={[
                  { value: '7', label: t('overview.usagePeriod7d') },
                  { value: '30', label: t('overview.usagePeriod30d') },
                  { value: 'all', label: t('overview.usagePeriodAll') },
                ]}
                onChange={(days) => void loadUsage(days)}
                disabled={!online || usageLoading}
                testId="overview-usage-period"
              />
            </div>
            {usageError && (
              <div className={styles.problem} role="alert" data-testid="overview-usage-error">
                <span>{usageError}</span>
                <Button disabled={!online || usageLoading} onClick={() => void loadUsage(periodRef.current)}>{t('common.retry')}</Button>
              </div>
            )}
            {/* The numbers of all time would only flash before those of the chosen period. */}
            {usageLoading && state!.days === 'all' ? (
              <p className={styles.none} role="status">{t('common.loading')}</p>
            ) : !usage ? <p className={styles.none}>{t('overview.usageEmpty')}</p>
              : <UsageBreakdown key={state!.days} report={usage} />}
          </section>
        </>
      )}

      <BottomSheet
        open={opened !== null}
        onClose={() => setOpenKey(null)}
        title={opened?.item.name}
        subtitle={opened?.item.site ?? undefined}
        testId="overview-quota-sheet"
        footer={online && opened?.item.toolId && opened.item.enabled !== false && (
          <Button block disabled={refreshing !== null} onClick={() => void refreshQuota(opened.item.toolId ?? null)} data-testid="overview-refresh-tool">
            {t(refreshing ? 'common.refreshing' : 'common.refresh')}
          </Button>
        )}
      >
        {quotaError && <p className={styles.problem} role="alert">{quotaError}</p>}
        {(opened?.item.enabled === false || Boolean(opened?.item.cache?.errors?.length)) && (
          <p className={styles.warning}>{t(opened?.item.enabled === false ? 'overview.paused' : 'overview.previousReading')}</p>
        )}
        <div className={styles.metrics}>
          {opened?.metrics.map((metric, index) => {
            const percent = metricUsedPercent(metric);
            return (
              <div key={metric.id ?? index} className={styles.metric}>
                <span>{metric.label}</span>
                <span>{amountOf(metric) || t('overview.quota.noDetails')}</span>
                {percent != null && (
                  <div className={styles.track} aria-hidden="true">
                    <div className={styles[classifyQuotaProgressTone(percent)]} style={{ width: `${100 - percent}%` }} />
                  </div>
                )}
                {metric.remaining != null && metric.total != null && metric.total > 0 && !metric.unlimited && (
                  <small>{t('overview.balance', { remaining: formatAmount(metric.remaining, metric), total: formatAmount(metric.total, metric) })}</small>
                )}
                {resetOf(metric) && <small>{resetOf(metric)}</small>}
              </div>
            );
          })}
        </div>
      </BottomSheet>
    </Page>
  );
}

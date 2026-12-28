import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { mobileApi, remoteRpc } from '../lib/mobileClient';
import {
  classifyQuotaProgressTone,
  evaluateOfflineCacheFreshness,
  formatCompactCount,
  formatCompactTokens,
  formatCurrencyAmount,
} from '../models/companionModels';
import { buildQuotaList, formatListTime, metricUsedPercent, type QuotaRow } from '../models/homeModel';
import type { ConnectionStatus, OverviewSnapshotPayload, QuotaOverviewItem, UsageMetric } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { IconRefresh } from './Icons';
import { ToolIcon } from './ToolIcon';
import { Button, IconButton, ListGroup, ListRow, Page, PageHeader, Select } from './ui';
import styles from './OverviewScreen.module.css';

type OverviewScreenProps = {
  hostId: string | null;
  connectionStatus: ConnectionStatus;
  onBack: () => void;
  onToast: (message: string) => void;
};

type Days = '7' | '30';

/**
 * The usage a report covers is named with it: a failed switch keeps the old numbers and their period.
 * The report inside a snapshot, saved or not, has no limit in time.
 */
type State = { snapshot: OverviewSnapshotPayload; fromCache: boolean; syncedAt: number; days: Days | 'all' };

const ALL = '*';

function formatAmount(value: number | null, metric: UsageMetric): string {
  if (metric.unit.kind === 'currency') return formatCurrencyAmount(value, metric.unit.code);
  const amount = formatCompactTokens(value);
  return metric.unit.kind === 'custom' ? `${amount} ${metric.unit.label}` : amount;
}

/** Quota and usage of one desktop, on one page. */
export function OverviewScreen({ hostId, connectionStatus, onBack, onToast }: OverviewScreenProps) {
  const { t, locale } = useMobileI18n();
  const errorText = useErrorText();
  const online = connectionStatus.state === 'connected';
  const [state, setState] = useState<State | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const requestRef = useRef(0);
  const usageRequestRef = useRef(0);
  const periodRef = useRef<Days>('7');
  const hostRef = useRef(hostId);
  hostRef.current = hostId;

  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: 'overview-screen' });

  // Nothing of one desktop may show under another.
  useEffect(() => {
    setState(null);
    setOpenKey(null);
    setRefreshing(null);
    setUsageLoading(false);
  }, [hostId]);

  const loadUsage = useCallback(async (days: Days) => {
    if (!hostId || !online) return;
    const request = ++usageRequestRef.current;
    const current = () => request === usageRequestRef.current && hostRef.current === hostId;
    periodRef.current = days;
    setUsageLoading(true);
    try {
      const result = await remoteRpc.overviewUsageReport(Number(days), hostId);
      if (!current()) return;
      setState((prev) => prev && { ...prev, days, snapshot: { ...prev.snapshot, usage_report: result.report } });
    } catch (err) {
      if (current()) onToast(errorText(err));
    } finally {
      if (current()) setUsageLoading(false);
    }
  }, [hostId, online, onToast]);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    ++usageRequestRef.current;
    setUsageLoading(false);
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
  }, [hostId, online, loadUsage]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshQuota = async (toolId: string | null) => {
    if (!hostId || !online || refreshing) return;
    setRefreshing(toolId ?? ALL);
    try {
      const result = await remoteRpc.overviewRefreshQuota(toolId, hostId);
      if (hostRef.current !== hostId) return;
      setState((prev) => prev && {
        ...prev, fromCache: false, syncedAt: result.synced_at || prev.syncedAt,
        snapshot: { ...prev.snapshot, quota_items: result.items },
      });
    } catch (err) {
      if (hostRef.current === hostId) onToast(errorText(err));
    } finally {
      if (hostRef.current === hostId) setRefreshing(null);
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
    const { item, tightest, error: failure } = row;
    const id = item.toolId || item.name;
    const busy = refreshing === ALL || refreshing === (item.toolId ?? ALL);
    const idle = row.status === 'unconfigured' ? t('overview.quota.unconfigured')
      : item.reason || t(row.status === 'ok' ? 'overview.quota.noDetails' : 'overview.quota.idle');
    return (
      <div key={row.key} data-testid={`overview-quota-card-${id}`} data-quota-status={row.status}>
        <ListRow
          icon={<ToolIcon toolId={item.toolId ?? ''} size={32} />}
          title={item.name}
          note={failure
            ? <span className={styles.danger}>{failure}</span>
            : tightest ? [tightest.label, resetOf(tightest)].filter(Boolean).join(' · ') : idle}
          wrapNote={Boolean(failure)}
          end={failure
            ? online && <span className={styles.action}>{busy ? t('common.refreshing') : t('common.retry')}</span>
            : tightest && <span className={styles[row.tone]}>{amountOf(tightest)}</span>}
          disabled={Boolean(failure) && (!online || refreshing !== null)}
          onClick={failure ? () => void refreshQuota(item.toolId ?? null)
            : row.metrics.length > 0 ? () => setOpenKey(row.key) : undefined}
          testId={failure ? `overview-quota-retry-${id}` : `overview-quota-row-${id}`}
        />
      </div>
    );
  };

  const syncedAt = state && formatListTime(
    state.syncedAt < 1e12 ? state.syncedAt * 1000 : state.syncedAt, Date.now(), locale, t('home.yesterday'));
  const cacheAge = state && evaluateOfflineCacheFreshness(state.syncedAt, true, Math.floor(Date.now() / 1000)).freshness;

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
                if (state) {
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
              <Select<Days | 'all'>
                label={t('overview.period')}
                value={state!.days}
                options={[
                  ...(state!.days === 'all' ? [{ value: 'all' as const, label: t('overview.usagePeriodAll') }] : []),
                  { value: '7', label: t('overview.usagePeriod7d') },
                  { value: '30', label: t('overview.usagePeriod30d') },
                ]}
                onChange={(days) => days !== 'all' && void loadUsage(days)}
                disabled={!online || usageLoading}
                testId="overview-usage-period"
              />
            </div>
            {/* The numbers of all time would only flash before those of the chosen period. */}
            {usageLoading && state!.days === 'all' ? (
              <p className={styles.none} role="status">{t('common.loading')}</p>
            ) : !usage ? <p className={styles.none}>{t('overview.usageEmpty')}</p> : (
              <>
                <div className={styles.total} data-testid="overview-usage-kpis">
                  <strong>{formatCompactTokens(usage.totals.total)} <small>{t('overview.usage.tokens')}</small></strong>
                  <span>
                    {[
                      t('overview.usage.requests', { count: formatCompactCount(usage.totals.requests) }),
                      t('overview.usage.sessions', { count: formatCompactCount(usage.totals.sessions) }),
                      usage.totals.cost != null
                        && t('overview.usage.cost', { value: formatCurrencyAmount(usage.totals.cost, usage.currency) }),
                    ].filter(Boolean).join(' · ')}
                  </span>
                </div>
                <ListGroup>
                  {usage.byTool.map((group) => (
                    <ListRow
                      key={group.key}
                      icon={<ToolIcon toolId={group.toolId ?? group.key} size={32} />}
                      title={group.label}
                      note={t('overview.usage.requests', { count: formatCompactCount(group.totals.requests) })}
                      end={formatCompactTokens(group.totals.total)}
                    />
                  ))}
                </ListGroup>
                {usage.byModel.length > 0 && (
                  <ListGroup title={t('overview.usage.byModel')}>
                    {usage.byModel.slice(0, 6).map((group) => (
                      <ListRow key={group.key} title={group.label} end={formatCompactTokens(group.totals.total)} />
                    ))}
                  </ListGroup>
                )}
              </>
            )}
          </section>
        </>
      )}

      <BottomSheet
        open={opened !== null}
        onClose={() => setOpenKey(null)}
        title={opened?.item.name}
        subtitle={opened?.item.site ?? undefined}
        testId="overview-quota-sheet"
      >
        <div className={styles.metrics}>
          {opened?.metrics.map((metric) => {
            const percent = metricUsedPercent(metric);
            return (
              <div key={metric.id} className={styles.metric}>
                <span>{metric.label}</span>
                <span>{amountOf(metric)}</span>
                {percent != null && (
                  <div className={styles.track} aria-hidden="true">
                    <div className={styles[classifyQuotaProgressTone(percent)]} style={{ width: `${percent}%` }} />
                  </div>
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

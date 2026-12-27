import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { mobileApi, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  classifyQuotaItem,
  classifyQuotaProgressTone,
  evaluateOfflineCacheFreshness,
  extractDirectoryBasename,
  filterHistoryItems,
  type CapabilitySet,
} from '../models/companionModels';
import type {
  ConnectionStatus,
  HistoryDetail,
  HistorySession,
  OverviewSnapshotPayload,
  QuotaOverviewItem,
  UsageMetric,
  UsageReport,
} from '../types/companion';
import { BottomSheet } from './BottomSheet';
import {
  IconAlertTriangle,
  IconChart,
  IconChevronLeft,
  IconChevronRight,
  IconRefresh,
  IconSearch,
} from './Icons';
import styles from './OverviewScreen.module.css';

export type OverviewScreenProps = {
  hostId: string | null;
  hostName: string;
  capabilities: CapabilitySet;
  connectionStatus: ConnectionStatus;
  adapterCatalog?: Record<string, unknown> | null;
  onBack: () => void;
  onResumeHistory?: (item: HistorySession) => void;
  onToast?: (message: string) => void;
};

type OverviewTab = 'quota' | 'usage' | 'history';
type UsageDays = 7 | 30;

function formatSyncTime(unixSecs: number | null | undefined, locale: string): string {
  if (!unixSecs || !Number.isFinite(unixSecs)) return '—';
  const ms = unixSecs > 1e12 ? unixSecs : unixSecs * 1000;
  try {
    return new Date(ms).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function formatResetTime(iso: string | null | undefined, locale: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return null;
  }
}

function formatCompactCount(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val)) return '—';
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
  return String(Math.round(val));
}

function formatCurrency(val: number | null | undefined, currency?: string | null): string {
  if (val == null || !Number.isFinite(val)) return '—';
  const code = (currency || 'USD').toUpperCase();
  const prefix = code === 'USD' ? '$' : code === 'CNY' ? '¥' : `${code} `;
  return `${prefix}${val.toFixed(2)}`;
}

function formatMetricValue(val: number | null | undefined, metric: UsageMetric): string {
  if (val == null || !Number.isFinite(val)) return '—';
  if (metric.unit.kind === 'currency') {
    return formatCurrency(val, metric.unit.code);
  }
  if (metric.unit.kind === 'custom') {
    return `${formatCompactCount(val)} ${metric.unit.label}`;
  }
  return formatCompactCount(val);
}

function computeMetricUsedPercent(metric: UsageMetric): number | null {
  if (metric.unlimited) return null;
  if (metric.sourcePercent != null && Number.isFinite(metric.sourcePercent)) {
    return Math.max(0, Math.min(100, metric.sourcePercent));
  }
  if (
    metric.total != null &&
    metric.total > 0 &&
    metric.used != null &&
    Number.isFinite(metric.used)
  ) {
    return Math.max(0, Math.min(100, (metric.used / metric.total) * 100));
  }
  if (
    metric.total != null &&
    metric.total > 0 &&
    metric.remaining != null &&
    Number.isFinite(metric.remaining)
  ) {
    return Math.max(0, Math.min(100, ((metric.total - metric.remaining) / metric.total) * 100));
  }
  return null;
}

/**
 * R6 Read-Only Overview Panel: CLI Quotas, 7d/30d Usage Stats, History Search & Detail,
 * with strict per-host offline cache isolation and one-click session resume.
 */
export function OverviewScreen({
  hostId,
  hostName,
  capabilities,
  connectionStatus,
  adapterCatalog = null,
  onBack,
  onResumeHistory,
  onToast,
}: OverviewScreenProps) {
  const { t, locale } = useMobileI18n();
  const isOnline = connectionStatus.state === 'connected';

  const [activeTab, setActiveTab] = useState<OverviewTab>('quota');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<OverviewSnapshotPayload | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);

  // Quota refresh state
  const [refreshingQuotaKey, setRefreshingQuotaKey] = useState<string | null>(null);

  // Usage period state
  const [usageDays, setUsageDays] = useState<UsageDays>(7);
  const [usageReport, setUsageReport] = useState<UsageReport | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);

  // History search & detail state
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyToolFilter, setHistoryToolFilter] = useState('all');
  const [historyItems, setHistoryItems] = useState<HistorySession[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [selectedHistory, setSelectedHistory] = useState<HistorySession | null>(null);
  const [historyDetail, setHistoryDetail] = useState<HistoryDetail | null>(null);
  const [historyDetailLoading, setHistoryDetailLoading] = useState(false);
  const [historyDetailError, setHistoryDetailError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const historyDetailSeqRef = useRef(0);
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    true,
    () => {
      if (selectedHistory) {
        ++historyDetailSeqRef.current;
        setSelectedHistory(null);
        return true;
      }
      onBack();
      return true;
    },
    { swipeBack: true, id: 'overview-screen' },
  );

  // Strictly reset all host-scoped state when switching hosts (R6 zero cross-host leakage)
  useEffect(() => {
    ++requestSeqRef.current;
    ++historyDetailSeqRef.current;
    setSnapshot(null);
    setFromCache(false);
    setCachedAt(null);
    setUsageReport(null);
    setHistoryItems([]);
    setSelectedHistory(null);
    setHistoryDetail(null);
    setHistoryDetailLoading(false);
    setHistoryDetailError(null);
    setHistoryQuery('');
    setHistoryToolFilter('all');
    setError(null);
  }, [hostId]);

  const loadOverview = useCallback(async () => {
    const targetHostId = hostId;
    if (!targetHostId) {
      setLoading(false);
      setSnapshot(null);
      return;
    }
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      if (isOnline) {
        const res = await mobileApi.getOverview(targetHostId, false);
        if (seq !== requestSeqRef.current || hostIdRef.current !== targetHostId) return;
        if (res.hostId && res.hostId !== targetHostId) return;
        setSnapshot(res.snapshot);
        setFromCache(res.fromCache);
        setCachedAt(res.cachedAt || res.snapshot.synced_at);
        setUsageReport(res.snapshot.usage_report ?? null);
        setHistoryItems(res.snapshot.recent_history ?? []);
      } else {
        const cached = await mobileApi.getCachedOverview(targetHostId);
        if (seq !== requestSeqRef.current || hostIdRef.current !== targetHostId) return;
        if (cached && cached.host_id === targetHostId) {
          setSnapshot(cached.snapshot);
          setFromCache(true);
          setCachedAt(cached.cached_at || cached.snapshot.synced_at);
          setUsageReport(cached.snapshot.usage_report ?? null);
          setHistoryItems(cached.snapshot.recent_history ?? []);
        } else {
          setSnapshot(null);
          setFromCache(true);
          setCachedAt(null);
          setUsageReport(null);
          setHistoryItems([]);
        }
      }
    } catch (err) {
      if (seq !== requestSeqRef.current || hostIdRef.current !== targetHostId) return;
      // Fallback to host-isolated cache on transient error
      const cached = await mobileApi.getCachedOverview(targetHostId).catch(() => null);
      if (seq !== requestSeqRef.current || hostIdRef.current !== targetHostId) return;
      if (cached && cached.host_id === targetHostId) {
        setSnapshot(cached.snapshot);
        setFromCache(true);
        setCachedAt(cached.cached_at || cached.snapshot.synced_at);
        setUsageReport(cached.snapshot.usage_report ?? null);
        setHistoryItems(cached.snapshot.recent_history ?? []);
      } else {
        setError(normalizeCommandError(err).message);
      }
    } finally {
      if (seq === requestSeqRef.current && hostIdRef.current === targetHostId) {
        setLoading(false);
      }
    }
  }, [hostId, isOnline]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleRefreshQuota = async (toolId?: string | null) => {
    if (!hostId || !isOnline || refreshingQuotaKey) return;
    const key = toolId || '__all__';
    setRefreshingQuotaKey(key);
    try {
      const res = await remoteRpc.overviewRefreshQuota(toolId ?? null, hostId);
      if (hostIdRef.current !== hostId) return;
      setSnapshot((prev) =>
        prev
          ? { ...prev, quota_items: res.items, synced_at: res.synced_at || prev.synced_at }
          : prev,
      );
      setFromCache(false);
      if (res.synced_at) setCachedAt(res.synced_at);
    } catch (err) {
      onToast?.(normalizeCommandError(err).message);
    } finally {
      setRefreshingQuotaKey(null);
    }
  };

  const handleSelectUsageDays = async (days: UsageDays) => {
    setUsageDays(days);
    if (!hostId || !isOnline) return;
    setUsageLoading(true);
    try {
      const res = await remoteRpc.overviewUsageReport(days, hostId);
      if (hostIdRef.current !== hostId) return;
      setUsageReport(res.report);
      setFromCache(false);
      if (res.synced_at) setCachedAt(res.synced_at);
    } catch (err) {
      onToast?.(normalizeCommandError(err).message);
    } finally {
      setUsageLoading(false);
    }
  };

  // Remote history search when online; cached filtering when offline
  useEffect(() => {
    if (activeTab !== 'history' || !hostId || !isOnline) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setHistoryLoading(true);
      void remoteRpc
        .overviewHistoryList(
          {
            query: historyQuery.trim() || null,
            toolId: historyToolFilter === 'all' ? null : historyToolFilter,
            limit: 50,
            offset: 0,
          },
          hostId,
        )
        .then((res) => {
          if (!active || hostIdRef.current !== hostId) return;
          setHistoryItems(res.items ?? []);
        })
        .catch(() => {
          // Retain cached list on transient error
        })
        .finally(() => {
          if (active && hostIdRef.current === hostId) setHistoryLoading(false);
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [activeTab, hostId, isOnline, historyQuery, historyToolFilter]);

  const openHistoryDetail = async (item: HistorySession) => {
    const targetHostId = hostId;
    const detailSeq = ++historyDetailSeqRef.current;
    setSelectedHistory(item);
    setHistoryDetail(null);
    setHistoryDetailError(null);
    if (!targetHostId || !isOnline) {
      setHistoryDetailLoading(false);
      return;
    }
    setHistoryDetailLoading(true);
    try {
      // Desktop handle_overview_history_detail treats non-empty source != "local" as SSH target_id;
      // overview history entries come from the desktop local history DB, so pass source = null.
      const detail = await remoteRpc.overviewHistoryDetail(item.id, null, targetHostId);
      if (detailSeq !== historyDetailSeqRef.current || hostIdRef.current !== targetHostId) return;
      setHistoryDetail(detail);
    } catch (err) {
      if (detailSeq !== historyDetailSeqRef.current || hostIdRef.current !== targetHostId) return;
      setHistoryDetailError(normalizeCommandError(err).message);
    } finally {
      if (detailSeq === historyDetailSeqRef.current && hostIdRef.current === targetHostId) {
        setHistoryDetailLoading(false);
      }
    }
  };

  const quotaItems: QuotaOverviewItem[] = snapshot?.quota_items ?? [];
  const effectiveUsageReport = usageReport ?? snapshot?.usage_report ?? null;

  const availableTools = useMemo(() => {
    const tools = new Set<string>();
    for (const item of snapshot?.recent_history ?? []) {
      if (item.toolId) tools.add(item.toolId);
    }
    for (const item of historyItems) {
      if (item.toolId) tools.add(item.toolId);
    }
    const cat = adapterCatalog ?? snapshot?.adapter_catalog;
    if (cat && typeof cat === 'object') {
      for (const key of Object.keys(cat)) {
        if (key) tools.add(key);
      }
    }
    return Array.from(tools).sort();
  }, [snapshot, historyItems, adapterCatalog]);

  const filteredHistory = useMemo(
    () => filterHistoryItems(historyItems, historyQuery, historyToolFilter),
    [historyItems, historyQuery, historyToolFilter],
  );

  const isOfflineView = !isOnline || fromCache;
  const freshness = useMemo(
    () =>
      evaluateOfflineCacheFreshness(
        cachedAt,
        isOfflineView,
        Math.floor(Date.now() / 1000),
      ),
    [cachedAt, isOfflineView],
  );

  const canRestoreSelected = Boolean(
    selectedHistory &&
      selectedHistory.nativeId &&
      isOnline &&
      capabilities.canControl &&
      onResumeHistory,
  );

  const maxToolTokens = useMemo(() => {
    const groups = effectiveUsageReport?.byTool ?? [];
    return Math.max(1, ...groups.map((g) => g.totals.total || 0));
  }, [effectiveUsageReport]);

  return (
    <div className={styles.page} data-testid="overview-screen">
      <header className={styles.header}>
        <button
          type="button"
          className={styles.backBtn}
          onClick={onBack}
          aria-label={t('common.back')}
          data-testid="overview-back-btn"
        >
          <IconChevronLeft size={22} />
        </button>
        <div className={styles.headerTitleWrap}>
          <div className={styles.headerTitle}>{t('overview.title')}</div>
          <div className={styles.headerSub}>
            {hostName}
            {!isOfflineView && cachedAt
              ? ` · ${t('overview.liveSynced', { time: formatSyncTime(cachedAt, locale) })}`
              : ''}
          </div>
        </div>
        <button
          type="button"
          className={styles.iconBtn}
          disabled={!isOnline || loading}
          onClick={() => void loadOverview()}
          aria-label={t('common.refresh')}
          data-testid="overview-refresh-btn"
        >
          <IconRefresh size={18} />
        </button>
      </header>

      {isOfflineView && snapshot && (
        <div className={styles.offlineBanner} role="status" data-testid="overview-offline-banner">
          <IconAlertTriangle size={15} />
          <span className={styles.offlineBannerText}>
            {t('overview.offlineCacheBanner', {
              time: formatSyncTime(cachedAt ?? snapshot.synced_at, locale),
            })}
          </span>
          {freshness.freshness !== 'live' && (
            <span className={styles.freshnessBadge}>
              {t(`overview.freshness.${freshness.freshness}`)}
            </span>
          )}
        </div>
      )}

      <div className={styles.tabBar} role="tablist">
        {(['quota', 'usage', 'history'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            className={`${styles.tabBtn} ${activeTab === tab ? styles.tabBtnActive : ''}`}
            onClick={() => setActiveTab(tab)}
            data-testid={`overview-tab-${tab}`}
          >
            {t(`overview.tab.${tab}`)}
          </button>
        ))}
      </div>

      <main className={styles.body}>
        {loading && !snapshot ? (
          <div className={styles.stateBox}>{t('common.loading')}</div>
        ) : !snapshot && !isOnline ? (
          <div className={styles.stateBox} data-testid="overview-offline-empty">
            <IconChart size={28} />
            <div className={styles.emptyTitle}>{t('overview.noCacheOffline')}</div>
          </div>
        ) : error && !snapshot ? (
          <div className={styles.stateBox} data-testid="overview-error">
            <div className={styles.errorTitle}>{t('common.refreshFailed')}</div>
            <div className={styles.errorDetail}>{error}</div>
            <button
              type="button"
              className={styles.retryBtn}
              disabled={!isOnline}
              onClick={() => void loadOverview()}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : activeTab === 'quota' ? (
          <section className={styles.sectionStack} data-testid="overview-quota-panel">
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>{t('overview.tab.quota')}</h2>
              <button
                type="button"
                className={styles.actionChip}
                disabled={!isOnline || Boolean(refreshingQuotaKey)}
                onClick={() => void handleRefreshQuota(null)}
                data-testid="overview-quota-refresh-btn"
              >
                <IconRefresh size={13} />
                <span>{t('overview.quotaRefresh')}</span>
              </button>
            </div>

            {quotaItems.length === 0 ? (
              <div className={styles.stateBox}>{t('overview.quotaEmpty')}</div>
            ) : (
              quotaItems.map((item, index) => {
                const classified = classifyQuotaItem(item);
                const metrics = item.cache?.success?.result?.metrics ?? [];
                const itemKey = item.queryId || item.toolId || `${item.name}-${index}`;

                return (
                  <article
                    key={itemKey}
                    className={styles.card}
                    data-testid={`overview-quota-card-${item.toolId || item.name}`}
                    data-quota-status={classified.status}
                  >
                    <div className={styles.cardTopRow}>
                      <div className={styles.cardTitleWrap}>
                        <span className={styles.cardTitle}>{item.name}</span>
                        {item.site && <span className={styles.cardSub}>{item.site}</span>}
                      </div>
                      <span
                        className={`${styles.statusPill} ${
                          classified.status === 'ok'
                            ? styles.pillOk
                            : classified.status === 'error'
                              ? styles.pillDanger
                              : styles.pillMuted
                        }`}
                      >
                        {t(`overview.quota.${classified.status}`)}
                      </span>
                    </div>

                    {classified.status === 'unsupported' || classified.status === 'unconfigured' ? (
                      <div className={styles.mutedLine}>
                        {item.reason || t('overview.quotaUnsupported')}
                      </div>
                    ) : classified.status === 'error' ? (
                      <div className={styles.errorBox}>
                        <div className={styles.errorText}>
                          {classified.errorMessages.join(' · ')}
                        </div>
                        <button
                          type="button"
                          className={styles.actionChip}
                          disabled={!isOnline || Boolean(refreshingQuotaKey)}
                          onClick={() => void handleRefreshQuota(item.toolId ?? null)}
                          data-testid={`overview-quota-retry-${item.toolId || item.name}`}
                        >
                          {t('overview.quotaFailedRetry')}
                        </button>
                      </div>
                    ) : metrics.length > 0 ? (
                      <div className={styles.metricsList}>
                        {metrics.map((metric) => {
                          const pct = computeMetricUsedPercent(metric);
                          const tone = classifyQuotaProgressTone(pct);
                          const resetStr = formatResetTime(metric.window?.resetsAt, locale);

                          return (
                            <div key={metric.id} className={styles.metricRow}>
                              <div className={styles.metricHead}>
                                <span className={styles.metricLabel}>{metric.label}</span>
                                <span className={styles.metricValue}>
                                  {metric.unlimited
                                    ? t('overview.quota.unlimited')
                                    : metric.remaining != null
                                      ? t('overview.quota.remaining', {
                                          value: formatMetricValue(metric.remaining, metric),
                                        })
                                      : t('overview.quota.used', {
                                          value: formatMetricValue(metric.used, metric),
                                        })}
                                </span>
                              </div>
                              {pct != null && (
                                <div className={styles.progressTrack} aria-hidden="true">
                                  <div
                                    className={`${styles.progressFill} ${
                                      tone === 'danger'
                                        ? styles.fillDanger
                                        : tone === 'warning'
                                          ? styles.fillWarning
                                          : styles.fillOk
                                    }`}
                                    style={{ width: `${Math.round(pct)}%` }}
                                  />
                                </div>
                              )}
                              {resetStr && (
                                <div className={styles.metricMeta}>
                                  {resetStr}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className={styles.mutedLine}>
                        {item.reason || t(`overview.quota.${classified.status}`)}
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </section>
        ) : activeTab === 'usage' ? (
          <section className={styles.sectionStack} data-testid="overview-usage-panel">
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>{t('overview.tab.usage')}</h2>
              <div className={styles.periodRow} role="group">
                {([7, 30] as const).map((days) => (
                  <button
                    key={days}
                    type="button"
                    aria-pressed={usageDays === days}
                    disabled={!isOnline && usageDays !== days}
                    className={`${styles.periodChip} ${
                      usageDays === days ? styles.periodChipActive : ''
                    }`}
                    onClick={() => void handleSelectUsageDays(days)}
                    data-testid={`overview-usage-${days}d`}
                  >
                    {t(days === 7 ? 'overview.usagePeriod7d' : 'overview.usagePeriod30d')}
                  </button>
                ))}
              </div>
            </div>

            {usageLoading ? (
              <div className={styles.stateBox}>{t('common.loading')}</div>
            ) : !effectiveUsageReport ? (
              <div className={styles.stateBox}>{t('overview.usageEmpty')}</div>
            ) : (
              <>
                <div className={styles.kpiGrid} data-testid="overview-usage-kpis">
                  <div className={styles.kpiCard}>
                    <span className={styles.kpiLabel}>{t('overview.usage.tokens')}</span>
                    <span className={styles.kpiValue}>
                      {formatCompactCount(effectiveUsageReport.totals.total)}
                    </span>
                  </div>
                  <div className={styles.kpiCard}>
                    <span className={styles.kpiLabel}>{t('overview.usage.requests')}</span>
                    <span className={styles.kpiValue}>
                      {formatCompactCount(effectiveUsageReport.totals.requests)}
                    </span>
                  </div>
                  <div className={styles.kpiCard}>
                    <span className={styles.kpiLabel}>{t('overview.usage.sessions')}</span>
                    <span className={styles.kpiValue}>
                      {formatCompactCount(effectiveUsageReport.totals.sessions)}
                    </span>
                  </div>
                  <div className={styles.kpiCard}>
                    <span className={styles.kpiLabel}>{t('overview.usage.cost')}</span>
                    <span className={styles.kpiValue}>
                      {formatCurrency(
                        effectiveUsageReport.totals.cost,
                        effectiveUsageReport.currency,
                      )}
                    </span>
                  </div>
                </div>

                {effectiveUsageReport.byTool.length > 0 && (
                  <div className={styles.card}>
                    <h3 className={styles.cardTitle}>{t('overview.usage.byTool')}</h3>
                    <div className={styles.breakdownList}>
                      {effectiveUsageReport.byTool.map((group) => {
                        const pct = Math.round(((group.totals.total || 0) / maxToolTokens) * 100);
                        return (
                          <div key={group.key} className={styles.breakdownRow}>
                            <div className={styles.metricHead}>
                              <span className={styles.metricLabel}>{group.label}</span>
                              <span className={styles.metricValue}>
                                {formatCompactCount(group.totals.total)} ·{' '}
                                {t('overview.usage.reqCount', { count: group.totals.requests })}
                              </span>
                            </div>
                            <div className={styles.progressTrack} aria-hidden="true">
                              <div
                                className={`${styles.progressFill} ${styles.fillOk}`}
                                style={{ width: `${Math.max(4, pct)}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {effectiveUsageReport.byModel.length > 0 && (
                  <div className={styles.card}>
                    <h3 className={styles.cardTitle}>{t('overview.usage.byModel')}</h3>
                    <div className={styles.breakdownList}>
                      {effectiveUsageReport.byModel.slice(0, 6).map((group) => (
                        <div key={group.key} className={styles.modelRow}>
                          <span className={styles.modelName}>{group.label}</span>
                          <span className={styles.metricValue}>
                            {formatCompactCount(group.totals.total)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        ) : (
          <section className={styles.sectionStack} data-testid="overview-history-panel">
            <div className={styles.searchWrap}>
              <IconSearch size={16} className={styles.searchIcon} />
              <input
                type="search"
                className={styles.searchInput}
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder={t('overview.historySearchPlaceholder')}
                data-testid="overview-history-search"
              />
            </div>

            {availableTools.length > 0 && (
              <div className={styles.filterRow}>
                <button
                  type="button"
                  aria-pressed={historyToolFilter === 'all'}
                  className={`${styles.periodChip} ${
                    historyToolFilter === 'all' ? styles.periodChipActive : ''
                  }`}
                  onClick={() => setHistoryToolFilter('all')}
                  data-testid="overview-history-tool-all"
                >
                  {t('common.all')}
                </button>
                {availableTools.map((toolId) => (
                  <button
                    key={toolId}
                    type="button"
                    aria-pressed={historyToolFilter === toolId}
                    className={`${styles.periodChip} ${
                      historyToolFilter === toolId ? styles.periodChipActive : ''
                    }`}
                    onClick={() => setHistoryToolFilter(toolId)}
                    data-testid={`overview-history-tool-${toolId}`}
                  >
                    {toolId}
                  </button>
                ))}
              </div>
            )}

            {historyLoading && filteredHistory.length === 0 ? (
              <div className={styles.stateBox}>{t('common.loading')}</div>
            ) : filteredHistory.length === 0 ? (
              <div className={styles.stateBox} data-testid="overview-history-empty">
                {t('overview.historyEmpty')}
              </div>
            ) : (
              <div className={styles.listCard}>
                {filteredHistory.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.historyRow}
                    onClick={() => void openHistoryDetail(item)}
                    data-testid={`overview-history-item-${item.id}`}
                  >
                    <div className={styles.historyMeta}>
                      <div className={styles.historyTitle}>
                        {item.title || item.nativeId || item.id}
                      </div>
                      <div className={styles.historySub}>
                        <span className={styles.toolTag}>{item.toolId}</span>
                        {item.cwd && <span>{extractDirectoryBasename(item.cwd)}</span>}
                        <span>
                          {t('overview.historyMessages', { count: item.messageCount })}
                        </span>
                        {item.updatedAt && (
                          <span>{formatSyncTime(item.updatedAt, locale)}</span>
                        )}
                      </div>
                    </div>
                    <IconChevronRight size={16} className={styles.chevron} />
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
      </main>

      <BottomSheet
        open={Boolean(selectedHistory)}
        onClose={() => {
          ++historyDetailSeqRef.current;
          setSelectedHistory(null);
        }}
        title={selectedHistory?.title || t('overview.historyDetailTitle')}
        subtitle={
          selectedHistory
            ? `${selectedHistory.toolId}${
                selectedHistory.cwd ? ` · ${selectedHistory.cwd}` : ''
              }`
            : undefined
        }
        tall
        testId="overview-history-detail-sheet"
      >
        {selectedHistory && (
          <div className={styles.detailStack}>
            <div className={styles.detailActionBar}>
              <button
                type="button"
                className={styles.restoreBtn}
                disabled={!canRestoreSelected}
                onClick={() => {
                  if (!canRestoreSelected || !onResumeHistory) return;
                  const target = selectedHistory;
                  setSelectedHistory(null);
                  onResumeHistory(target);
                }}
                data-testid="overview-history-restore-btn"
              >
                {t('overview.restoreSession')}
              </button>
              {!isOnline && (
                <div className={styles.mutedLine}>{t('launch.resumeOfflineHint')}</div>
              )}
              {isOnline && capabilities.isReadOnly && (
                <div className={styles.mutedLine}>{t('launch.readonlyDenied')}</div>
              )}
              {!selectedHistory.nativeId && (
                <div className={styles.mutedLine}>{t('launch.resumeNoNativeId')}</div>
              )}
            </div>

            {!isOnline ? (
              <div className={styles.mutedLine}>
                {t('overview.offlineCacheBanner', {
                  time: formatSyncTime(cachedAt ?? snapshot?.synced_at, locale),
                })}
              </div>
            ) : historyDetailLoading ? (
              <div className={styles.stateBox}>{t('common.loading')}</div>
            ) : historyDetailError ? (
              <div className={styles.errorBox}>
                <div className={styles.errorText}>{historyDetailError}</div>
              </div>
            ) : historyDetail && historyDetail.messages.length > 0 ? (
              <div className={styles.messagesList} data-testid="overview-history-messages">
                {historyDetail.messages.map((msg) => {
                  const roleKey =
                    msg.role === 'user'
                      ? 'overview.role.user'
                      : msg.role === 'assistant'
                        ? 'overview.role.assistant'
                        : msg.role === 'tool'
                          ? 'overview.role.tool'
                          : 'overview.role.system';
                  return (
                    <div key={msg.id} className={styles.messageBubble}>
                      <div className={styles.messageRole}>{t(roleKey)}</div>
                      <div className={styles.messageText}>{msg.text}</div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className={styles.mutedLine}>{t('overview.historyEmpty')}</div>
            )}
          </div>
        )}
      </BottomSheet>
    </div>
  );
}

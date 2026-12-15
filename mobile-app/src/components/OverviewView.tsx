import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { mobileApi, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  classifyQuotaItem,
  classifyQuotaProgressTone,
  evaluateOfflineCacheFreshness,
  filterHistoryItems,
  normalizeHistoryRole,
  type CapabilitySet,
} from '../models/companionModels';
import { MobileSheet } from './MobileSheet';
import type {
  HistoryDetail,
  HistorySession,
  HostProfileSummary,
  OverviewFetchResult,
  QuotaOverviewItem,
  UsageMetric,
  UsageReport,
} from '../types/companion';

type OverviewSubTab = 'quota' | 'history' | 'usage';

type OverviewViewProps = {
  activeHost: HostProfileSummary | null;
  capabilities: CapabilitySet;
  overview: OverviewFetchResult | null;
  onOverviewLoaded: (result: OverviewFetchResult) => void;
  onResumeHistory: (session: HistorySession) => void;
};

function formatMetricNumber(metric: UsageMetric, value: number | null): string {
  if (value == null) return '—';
  if (metric.unit.kind === 'currency') {
    return `${metric.unit.code} ${value.toFixed(2)}`;
  }
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function formatTokens(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count)) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

export function OverviewView({
  activeHost,
  capabilities,
  overview,
  onOverviewLoaded,
  onResumeHistory,
}: OverviewViewProps) {
  const { t, formatTimestamp } = useMobileI18n();
  const [subTab, setSubTab] = useState<OverviewSubTab>('quota');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshingQuota, setRefreshingQuota] = useState<string | null>(null);

  const [historyQuery, setHistoryQuery] = useState('');
  const [historyTool, setHistoryTool] = useState('all');
  const [historyItems, setHistoryItems] = useState<HistorySession[]>([]);
  const [historyDetail, setHistoryDetail] = useState<HistoryDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [usageDays, setUsageDays] = useState<number | null>(7);
  const [usageReport, setUsageReport] = useState<UsageReport | null>(null);

  const loadOverview = useCallback(
    async (preferCache = false) => {
      if (!activeHost) return;
      setLoading(true);
      setError(null);
      try {
        const res = await mobileApi.getOverview(activeHost.hostId, preferCache);
        onOverviewLoaded(res);
        setHistoryItems(res.snapshot.recent_history ?? []);
        setUsageReport(res.snapshot.usage_report ?? null);
      } catch (err) {
        const norm = normalizeCommandError(err);
        if (norm.code === 'no_cached_overview') {
          setError(t('overview.noCacheOffline'));
        } else {
          setError(norm.message);
        }
      } finally {
        setLoading(false);
      }
    },
    [activeHost, onOverviewLoaded, t],
  );

  useEffect(() => {
    if (!activeHost) return;
    if (!overview || overview.hostId !== activeHost.hostId) {
      void loadOverview(!capabilities.isConnected);
    } else {
      setHistoryItems(overview.snapshot.recent_history ?? []);
      setUsageReport(overview.snapshot.usage_report ?? null);
    }
  }, [activeHost?.hostId, capabilities.isConnected]);

  const isOfflineSnapshot = Boolean(overview?.fromCache) || !capabilities.isConnected;

  const freshness = useMemo(() => {
    const nowSecs = Math.floor(Date.now() / 1000);
    return evaluateOfflineCacheFreshness(
      overview?.cachedAt ?? overview?.snapshot.synced_at,
      isOfflineSnapshot,
      nowSecs,
    );
  }, [overview, isOfflineSnapshot]);

  const handleRefreshQuota = async (toolId?: string | null) => {
    if (!capabilities.isConnected || !overview) return;
    setRefreshingQuota(toolId ?? '__all__');
    setError(null);
    try {
      const res = await remoteRpc.overviewRefreshQuota(toolId);
      onOverviewLoaded({
        ...overview,
        fromCache: false,
        cachedAt: res.synced_at,
        snapshot: {
          ...overview.snapshot,
          synced_at: res.synced_at,
          quota_items: res.items,
        },
      });
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setRefreshingQuota(null);
    }
  };

  const handleSearchHistory = async (nextQuery: string, nextTool: string) => {
    setHistoryQuery(nextQuery);
    setHistoryTool(nextTool);
    if (!capabilities.isConnected) return;
    try {
      const res = await remoteRpc.overviewHistoryList({
        query: nextQuery.trim() || null,
        toolId: nextTool === 'all' ? null : nextTool,
        limit: 50,
        offset: 0,
      });
      setHistoryItems(res.items);
    } catch {
      // Keep client-side filtered snapshot when search RPC fails transiently
    }
  };

  const handleOpenHistoryDetail = async (session: HistorySession) => {
    if (!capabilities.isConnected) {
      setError(t('conn.host_offline.title'));
      return;
    }
    setDetailLoading(true);
    setError(null);
    try {
      const detail = await remoteRpc.overviewHistoryDetail(session.id, null);
      setHistoryDetail(detail);
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleSelectUsageRange = async (days: number | null) => {
    setUsageDays(days);
    if (!capabilities.isConnected) return;
    try {
      const res = await remoteRpc.overviewUsageReport(days);
      setUsageReport(res.report);
    } catch (err) {
      setError(normalizeCommandError(err).message);
    }
  };

  const historyToolOptions = useMemo(() => {
    const tools = new Set<string>();
    for (const item of overview?.snapshot.recent_history ?? []) {
      if (item.toolId) tools.add(item.toolId);
    }
    for (const item of historyItems) {
      if (item.toolId) tools.add(item.toolId);
    }
    return ['all', ...Array.from(tools)];
  }, [overview, historyItems]);

  const displayedHistory = useMemo(
    () => filterHistoryItems(historyItems, historyQuery, historyTool),
    [historyItems, historyQuery, historyTool],
  );

  if (!activeHost) {
    return <div className="card card--muted">{t('wb.noHostTitle')}</div>;
  }

  return (
    <div className="view-stack" data-testid="overview-view">
      {/* Offline Cache or Live Sync Banner (R9) */}
      {overview && freshness.isOfflineCache ? (
        <div
          className="notice-box notice-box--warning"
          data-testid="overview-offline-cache-banner"
          data-freshness={freshness.freshness}
        >
          <div>
            <strong>
              {t('overview.offlineBanner', {
                time: formatTimestamp(overview.cachedAt || overview.snapshot.synced_at),
              })}
            </strong>
          </div>
          <span className="pill pill--warning">
            {t(`overview.freshness.${freshness.freshness}` as Parameters<typeof t>[0])}
          </span>
        </div>
      ) : overview ? (
        <div className="overview-sync-bar">
          <span className="meta-text">
            {t('overview.liveSynced', { time: formatTimestamp(overview.snapshot.synced_at) })}
          </span>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            disabled={loading || !capabilities.isConnected}
            onClick={() => loadOverview(false)}
          >
            ↻ {t('common.refresh')}
          </button>
        </div>
      ) : null}

      <div className="segmented">
        <button
          type="button"
          className={`segmented__btn ${subTab === 'quota' ? 'is-active' : ''}`}
          onClick={() => setSubTab('quota')}
          data-testid="overview-tab-quota"
        >
          {t('overview.tab.quota')}
        </button>
        <button
          type="button"
          className={`segmented__btn ${subTab === 'history' ? 'is-active' : ''}`}
          onClick={() => setSubTab('history')}
          data-testid="overview-tab-history"
        >
          {t('overview.tab.history')}
        </button>
        <button
          type="button"
          className={`segmented__btn ${subTab === 'usage' ? 'is-active' : ''}`}
          onClick={() => setSubTab('usage')}
          data-testid="overview-tab-usage"
        >
          {t('overview.tab.usage')}
        </button>
      </div>

      {error && (
        <div className="notice-box notice-box--danger" role="alert" data-testid="overview-error">
          {error}
        </div>
      )}

      {loading && !overview ? (
        <div className="muted-center">{t('common.loading')}</div>
      ) : !overview ? (
        <div className="card card--muted">{t('overview.noCacheOffline')}</div>
      ) : subTab === 'quota' ? (
        <section className="section" data-testid="overview-quota-panel">
          <div className="section__header">
            <h2 className="section__title">{t('overview.tab.quota')}</h2>
            <button
              type="button"
              className="btn btn--sm btn--secondary"
              disabled={!capabilities.isConnected || refreshingQuota !== null}
              onClick={() => handleRefreshQuota(null)}
              data-testid="quota-refresh-all-btn"
            >
              ↻ {t('overview.quotaRefresh')}
            </button>
          </div>

          {overview.snapshot.quota_items.length === 0 ? (
            <div className="card card--muted">{t('overview.quotaEmpty')}</div>
          ) : (
            <div className="card-list">
              {overview.snapshot.quota_items.map((item: QuotaOverviewItem, idx) => {
                const classified = classifyQuotaItem(item);
                const metrics = item.cache?.success?.result?.metrics ?? [];
                const statusKey = `overview.quota.${classified.status}` as Parameters<typeof t>[0];
                const pillTone =
                  classified.status === 'ok'
                    ? 'pill--ok'
                    : classified.status === 'error'
                      ? 'pill--danger'
                      : 'pill--neutral';
                const cardId = item.queryId || item.toolId || String(idx);

                return (
                  <div
                    key={cardId}
                    className="card"
                    data-testid={`quota-card-${cardId}`}
                    data-quota-status={classified.status}
                  >
                    <div className="card__top">
                      <span className="card__title">{item.name}</span>
                      <span className={`pill ${pillTone}`}>{t(statusKey)}</span>
                    </div>
                    {item.toolId && <div className="meta-text">{item.toolId}</div>}

                    {classified.status === 'unsupported' || classified.status === 'unconfigured' ? (
                      <div className="meta-text" data-testid={`quota-reason-${cardId}`}>
                        {item.reason}
                      </div>
                    ) : null}

                    {classified.errorMessages.length > 0 && (
                      <div className="notice-box notice-box--danger" data-testid={`quota-error-${cardId}`}>
                        {classified.errorMessages.join(' · ')}
                      </div>
                    )}

                    {metrics.length > 0 && (
                      <div className="quota-metrics">
                        {metrics.map((m) => {
                          const pct =
                            m.sourcePercent != null
                              ? Math.min(100, Math.max(0, m.sourcePercent))
                              : m.used != null && m.total && m.total > 0
                                ? Math.min(100, Math.round((m.used / m.total) * 100))
                                : null;
                          return (
                            <div key={m.id} className="quota-metric-row">
                              <div className="quota-metric-row__top">
                                <span>{m.label}</span>
                                <span className="meta-text">
                                  {m.unlimited
                                    ? t('overview.quota.unlimited')
                                    : m.remaining != null
                                      ? t('overview.quota.remaining', {
                                          value: formatMetricNumber(m, m.remaining),
                                        })
                                      : t('overview.quota.used', {
                                          value: formatMetricNumber(m, m.used),
                                        })}
                                </span>
                              </div>
                               {pct != null && (
                                <div className="progress-track">
                                  <div
                                    className={`progress-fill progress-fill--${classifyQuotaProgressTone(pct)}`}
                                    data-tone={classifyQuotaProgressTone(pct)}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {classified.canRetry && capabilities.isConnected && (
                      <div className="card__footer">
                        <span className="meta-text">
                          {item.cache?.attemptedAt ? formatTimestamp(Date.parse(item.cache.attemptedAt)) : ''}
                        </span>
                        <button
                          type="button"
                          className="btn btn--xs btn--secondary"
                          disabled={refreshingQuota !== null}
                          onClick={() => handleRefreshQuota(item.toolId ?? null)}
                          data-testid={`quota-retry-${cardId}`}
                        >
                          ↻ {classified.status === 'ok' ? t('common.refresh') : t('common.retry')}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : subTab === 'history' ? (
        <section className="section" data-testid="overview-history-panel">
          <input
            type="search"
            className="field__input"
            value={historyQuery}
            onChange={(e) => void handleSearchHistory(e.target.value, historyTool)}
            placeholder={t('overview.historySearch')}
            data-testid="history-search-input"
          />

          <div className="chip-scroll">
            {historyToolOptions.map((tool) => (
              <button
                key={tool}
                type="button"
                className={`chip ${historyTool === tool ? 'is-active' : ''}`}
                onClick={() => void handleSearchHistory(historyQuery, tool)}
                data-testid={`history-tool-chip-${tool}`}
              >
                {tool === 'all' ? t('common.all') : tool}
              </button>
            ))}
          </div>

          {displayedHistory.length === 0 ? (
            <div className="card card--muted">{t('overview.historyEmpty')}</div>
          ) : (
            <div className="card-list">
              {displayedHistory.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="card session-card"
                  onClick={() => void handleOpenHistoryDetail(item)}
                  data-testid={`history-row-${item.id}`}
                >
                  <div className="card__top">
                    <span className="pill pill--accent">{item.toolId}</span>
                    <span className="meta-text">
                      {t('overview.historyMessages', { count: item.messageCount })}
                    </span>
                    <span className="meta-text">{formatTimestamp(item.updatedAt)}</span>
                  </div>
                  <div className="card__title">{item.title || item.id}</div>
                  {item.cwd && <div className="meta-text mono-wrap">{item.cwd}</div>}
                </button>
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="section" data-testid="overview-usage-panel">
          <div className="segmented segmented--compact">
            {[
              { days: 7, label: t('overview.usageRange.7') },
              { days: 30, label: t('overview.usageRange.30') },
              { days: null, label: t('overview.usageRange.all') },
            ].map((opt) => (
              <button
                key={String(opt.days)}
                type="button"
                className={`segmented__btn ${usageDays === opt.days ? 'is-active' : ''}`}
                onClick={() => void handleSelectUsageRange(opt.days)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {!usageReport ? (
            <div className="card card--muted">{t('overview.usageEmpty')}</div>
          ) : (
            <>
              <div className="stat-grid">
                <div className="card stat-card">
                  <div className="meta-text">{t('overview.usage.requests')}</div>
                  <div className="stat-card__value">{usageReport.totals.requests}</div>
                </div>
                <div className="card stat-card">
                  <div className="meta-text">{t('overview.usage.sessions')}</div>
                  <div className="stat-card__value">{usageReport.totals.sessions}</div>
                </div>
                <div className="card stat-card">
                  <div className="meta-text">{t('overview.usage.tokens')}</div>
                  <div className="stat-card__value">{formatTokens(usageReport.totals.total)}</div>
                </div>
                <div className="card stat-card">
                  <div className="meta-text">{t('overview.usage.cost')}</div>
                  <div className="stat-card__value">
                    {usageReport.totals.cost != null
                      ? `${usageReport.currency || 'USD'} ${usageReport.totals.cost.toFixed(2)}`
                      : '—'}
                  </div>
                </div>
              </div>

              {usageReport.byTool?.length > 0 && (
                <div className="card">
                  <div className="card__label">{t('overview.usage.byTool')}</div>
                  {usageReport.byTool.map((group) => (
                    <div key={group.key} className="kv-split">
                      <span>{group.label}</span>
                      <span className="meta-text">
                        {formatTokens(group.totals.total)} · {group.totals.requests} req
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {usageReport.byModel?.length > 0 && (
                <div className="card">
                  <div className="card__label">{t('overview.usage.byModel')}</div>
                  {usageReport.byModel.slice(0, 6).map((group) => (
                    <div key={group.key} className="kv-split">
                      <span className="mono-wrap">{group.label}</span>
                      <span className="meta-text">{formatTokens(group.totals.total)}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Read-only History Detail Reader Modal */}
      <MobileSheet
        open={Boolean(historyDetail || detailLoading)}
        onClose={() => setHistoryDetail(null)}
        tall
        testId="history-detail-modal"
      >
        <div className="sheet__header">
          <h3 className="sheet__title">
            {historyDetail?.session.title || t('overview.historyDetailTitle')}
          </h3>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => setHistoryDetail(null)}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          {detailLoading ? (
            <div className="muted-center">{t('common.loading')}</div>
          ) : historyDetail ? (
            <div className="timeline-stack">
              <div className="meta-text mono-wrap">
                {historyDetail.session.toolId} · {historyDetail.session.cwd || '—'} ·{' '}
                {formatTokens(historyDetail.totals?.total)} tokens
              </div>
              {historyDetail.messages.map((msg) => {
                const roleKey = normalizeHistoryRole(msg.role);
                return (
                  <div
                    key={msg.id}
                    className={`msg-bubble msg-bubble--${roleKey === 'user' ? 'user' : 'agent'}`}
                  >
                    <div className="msg-bubble__meta">
                      <span>{t(`overview.role.${roleKey}`)}</span>
                      <span>{formatTimestamp(msg.timestamp)}</span>
                    </div>
                    <div className="msg-bubble__text">{msg.text}</div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
        {historyDetail && capabilities.canLaunchNormal && historyDetail.session.nativeId && (
          <div className="sheet__footer">
            <button
              type="button"
              className="btn btn--primary btn--block"
              onClick={() => {
                const session = historyDetail.session;
                setHistoryDetail(null);
                onResumeHistory(session);
              }}
              data-testid="history-detail-resume-btn"
            >
              {t('overview.historyResume')}
            </button>
          </div>
        )}
      </MobileSheet>
    </div>
  );
}

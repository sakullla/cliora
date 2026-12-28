import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n, type MobileLocale } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import {
  isNativeTauriRuntime,
  isUnsupportedHostMethodError,
  localNotificationPermission,
  mobileApi,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import {
  notificationEnabled,
  setNotificationEnabled,
  type NotificationKind,
} from '../lib/notificationPreferences';
import {
  evaluateWebPushContextSupport,
  subscribeBrowserWebPush,
  unsubscribeBrowserWebPush,
} from '../lib/pwaServiceWorker';
import type {
  ConnectionStatus,
  DeviceIdentitySummary,
  DiscoveredLanHost,
  EndpointCandidate,
  HostProfileSummary,
  MobileStorageStatus,
  MobileThemePreference,
  NativeCapabilities,
  NotifyChannelsStatusPayload,
  ProfileBackupImportResult,
  TransportKind,
  WebPushStatusPayload,
} from '../types/companion';
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconDownload,
  IconPlus,
  IconRefresh,
  IconTrash,
} from './Icons';
import { copyTextToClipboard } from './ChatTimeline';
import { useMobileTheme } from './MobileThemeProvider';
import { InstallEntry } from './InstallEntry';
import type { PwaInstall } from '../hooks/usePwaInstall';
import type { SettingsPage } from '../models/companionModels';
import styles from './SettingsScreen.module.css';

type SettingsScreenProps = {
  /** The open subpage. `onBack` leads one level up from it. */
  at: SettingsPage;
  onOpenPage: (at: SettingsPage) => void;
  pwaInstall: PwaInstall;
  identity: DeviceIdentitySummary | null;
  nativeCaps?: NativeCapabilities | null;
  browserStoragePersisted?: boolean | null;
  hosts: HostProfileSummary[];
  activeHostId: string | null;
  connectionStatus: ConnectionStatus;
  connectionStatusByHost: Record<string, ConnectionStatus>;
  onBack: () => void;
  onSelectHost: (hostId: string) => void;
  onConnectHost: (hostId: string) => Promise<void> | void;
  onDisconnectHost: (hostId: string) => Promise<void> | void;
  onToggleHostEnabled: (hostId: string, enabled: boolean) => Promise<HostProfileSummary | void>;
  onUpdateHostEndpoints: (hostId: string, endpoints: EndpointCandidate[]) => Promise<HostProfileSummary | void>;
  onHostUpdated?: (host: HostProfileSummary) => Promise<void> | void;
  onRemoveHost: (hostId: string) => Promise<void> | void;
  onOpenPair: () => void;
  onUpdateDeviceName: (name: string) => Promise<void>;
  onNotificationChange: () => Promise<void>;
  onBackupImported?: (result: ProfileBackupImportResult) => Promise<void> | void;
  onToast: (message: string) => void;
};

const TRANSPORT_OPTIONS: TransportKind[] = ['lan', 'tailscale', 'tunnel', 'relay'];

const NOTIF_ITEMS: Array<{ kind: NotificationKind; labelKey: string }> = [
  { kind: 'approval', labelKey: 'settings.notifApproval' },
  { kind: 'answer', labelKey: 'settings.notifAnswer' },
  { kind: 'completed', labelKey: 'settings.notifCompleted' },
  { kind: 'failure', labelKey: 'settings.notifFailure' },
  { kind: 'disconnected', labelKey: 'settings.notifDisconnected' },
];

type EditableRoute = { key: string; kind: TransportKind; url: string };

function isValidWsUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'ws:' || u.protocol === 'wss:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function formatDiagTime(ts: number | null | undefined, locale: MobileLocale): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const ms = ts > 1e12 ? ts : ts * 1000;
  try {
    return new Date(ms).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '—';
  }
}

export function SettingsScreen({
  pwaInstall,
  identity,
  nativeCaps,
  browserStoragePersisted = null,
  hosts,
  activeHostId,
  connectionStatus,
  connectionStatusByHost,
  onBack,
  onSelectHost,
  onConnectHost,
  onDisconnectHost,
  onToggleHostEnabled,
  onUpdateHostEndpoints,
  onHostUpdated,
  onRemoveHost,
  onOpenPair,
  onUpdateDeviceName,
  onNotificationChange,
  onBackupImported,
  onToast,
}: SettingsScreenProps) {
  const { t, locale, setLocale } = useMobileI18n();
  const { themePreference, setThemePreference } = useMobileTheme();

  useBackHandler(BACK_PRIORITY.TAB, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: 'settings-screen' });

  const [expandedHostId, setExpandedHostId] = useState<string | null>(null);
  const [diagHostId, setDiagHostId] = useState<string | null>(null);
  const [advancedHostId, setAdvancedHostId] = useState<string | null>(null);
  const [routeDrafts, setRouteDrafts] = useState<EditableRoute[]>([]);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [savingRoutes, setSavingRoutes] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState(identity?.deviceName ?? '');
  const [savingDeviceName, setSavingDeviceName] = useState(false);
  const [, setNotifVersion] = useState(0);
  const [permission, setPermission] = useState<NotificationPermission | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);

  // LAN mDNS discovery state (R8)
  const [lanScanning, setLanScanning] = useState(false);
  const [lanHosts, setLanHosts] = useState<DiscoveredLanHost[] | null>(null);
  const [lanApplyingId, setLanApplyingId] = useState<string | null>(null);

  // External notify channels state (R8)
  const [notifyChannels, setNotifyChannels] = useState<NotifyChannelsStatusPayload | null>(null);
  const [notifyChannelsUnsupported, setNotifyChannelsUnsupported] = useState(false);
  const [notifyChannelsLoading, setNotifyChannelsLoading] = useState(false);
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);

  // Storage & encrypted profile backup state (R8)
  const [storageStatus, setStorageStatus] = useState<MobileStorageStatus | null>(null);
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [backupExportedPayload, setBackupExportedPayload] = useState('');
  const [backupImportPayload, setBackupImportPayload] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const refresh = () => {
      void localNotificationPermission().then(setPermission).catch(() => setPermission(null));
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  // Load storage persistence status
  const refreshStorageStatus = useCallback(async () => {
    try {
      const st = await mobileApi.getStorageStatus();
      if (st && typeof st === 'object') setStorageStatus(st);
    } catch {
      // Ignore if test bridge does not implement mobile_storage_status
    }
  }, []);

  useEffect(() => {
    void refreshStorageStatus();
  }, [refreshStorageStatus]);

  // Web Push state for active host (when in browser/PWA)
  const nativeTauri = useMemo(() => isNativeTauriRuntime(), []);
  const canScanLan = Boolean(nativeCaps?.lanDiscovery || nativeTauri);
  const webPushSupport = useMemo(
    () => evaluateWebPushContextSupport({ isNativeApp: nativeTauri }),
    [nativeTauri],
  );
  const [webPush, setWebPush] = useState<WebPushStatusPayload | null>(null);
  const [webPushQuery, setWebPushQuery] = useState<{
    hostId: string | null;
    status: 'idle' | 'loading' | 'loaded' | 'error';
  }>({ hostId: null, status: 'idle' });
  const [webPushBusy, setWebPushBusy] = useState(false);

  useEffect(() => {
    setDeviceName(identity?.deviceName ?? '');
  }, [identity?.deviceName]);

  const activeHost = useMemo(
    () => hosts.find((h) => h.hostId === activeHostId) ?? null,
    [hosts, activeHostId],
  );

  const getStatus = useCallback(
    (host: HostProfileSummary): ConnectionStatus | null =>
      connectionStatusByHost[host.hostId] ??
      (host.hostId === activeHostId ? connectionStatus : null),
    [connectionStatusByHost, activeHostId, connectionStatus],
  );

  const activeStatus = useMemo(
    () => (activeHost ? getStatus(activeHost) : null),
    [activeHost, getStatus],
  );

  const activeIsControl =
    (activeStatus?.permission ?? activeHost?.permission ?? 'readonly') === 'control';

  const canQueryWebPush = Boolean(
    activeHost && !nativeTauri && webPushSupport.supported && activeStatus?.state === 'connected',
  );
  const isWebPushLoading =
    canQueryWebPush &&
    (webPushQuery.hostId !== activeHost?.hostId ||
      webPushQuery.status === 'idle' ||
      webPushQuery.status === 'loading');

  useEffect(() => {
    if (!canQueryWebPush || !activeHost) {
      setWebPush(null);
      setWebPushQuery({ hostId: null, status: 'idle' });
      return;
    }
    const targetHostId = activeHost.hostId;
    let cancelled = false;
    setWebPush(null);
    setWebPushQuery({ hostId: targetHostId, status: 'loading' });
    remoteRpc
      .webPushStatus(targetHostId)
      .then((res) => {
        if (!cancelled) {
          setWebPush(res);
          setWebPushQuery({ hostId: targetHostId, status: 'loaded' });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setWebPush(null);
          setWebPushQuery({ hostId: targetHostId, status: 'error' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canQueryWebPush, activeHost]);

  const loadNotifyChannels = useCallback(async () => {
    if (!activeHost || activeStatus?.state !== 'connected') {
      setNotifyChannels(null);
      setNotifyChannelsUnsupported(false);
      return;
    }
    setNotifyChannelsLoading(true);
    setNotifyChannelsUnsupported(false);
    try {
      const res = await remoteRpc.notifyChannelsStatus(activeHost.hostId);
      setNotifyChannels(res);
    } catch (err) {
      if (isUnsupportedHostMethodError(err)) {
        setNotifyChannelsUnsupported(true);
      }
      setNotifyChannels(null);
    } finally {
      setNotifyChannelsLoading(false);
    }
  }, [activeHost, activeStatus?.state]);

  useEffect(() => {
    void loadNotifyChannels();
  }, [loadNotifyChannels]);

  const handleScanLan = async () => {
    if (lanScanning) return;
    setLanScanning(true);
    try {
      const found = await mobileApi.discoverLanHosts(2500);
      setLanHosts(Array.isArray(found) ? found : []);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
      setLanHosts([]);
    } finally {
      setLanScanning(false);
    }
  };

  const handleApplyLanRoute = async (item: DiscoveredLanHost) => {
    const targetId = item.matchedHostId || item.hostId;
    if (!targetId || lanApplyingId) return;
    setLanApplyingId(targetId);
    try {
      const updated = await mobileApi.applyDiscoveredHostRoute(targetId, item.wsUrl);
      await onHostUpdated?.(updated);
      onToast(t('settings.applyLanRouteDone'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setLanApplyingId(null);
    }
  };

  const handleTestNotifyChannel = async (channelId: string) => {
    if (!activeHost || !activeIsControl || testingChannelId) return;
    setTestingChannelId(channelId);
    try {
      const res = await remoteRpc.notifyChannelTest(channelId, activeHost.hostId);
      if (res.ok) {
        onToast(t('settings.notifyChannelTestOk'));
      } else {
        onToast(t('settings.notifyChannelTestFailed', { error: res.error || 'failed' }));
      }
      void loadNotifyChannels();
    } catch (err) {
      onToast(t('settings.notifyChannelTestFailed', { error: normalizeCommandError(err).message }));
    } finally {
      setTestingChannelId(null);
    }
  };

  const handleExportBackup = async () => {
    setBackupError(null);
    if (backupPassphrase.trim().length < 8) {
      setBackupError(t('settings.backupPassphraseTooShort'));
      return;
    }
    setBackupBusy(true);
    try {
      const res = await mobileApi.exportProfileBackup(backupPassphrase);
      setBackupExportedPayload(res.payload);
      onToast(t('settings.backupExported', { count: res.hostCount }));
    } catch (err) {
      setBackupError(normalizeCommandError(err).message);
    } finally {
      setBackupBusy(false);
    }
  };

  const handleDownloadBackup = () => {
    if (!backupExportedPayload) return;
    try {
      const blob = new Blob([backupExportedPayload], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cliora-mobile-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      onToast(t('common.copyFailed'));
    }
  };

  const handleImportBackup = async () => {
    setBackupError(null);
    if (backupPassphrase.trim().length < 8) {
      setBackupError(t('settings.backupPassphraseTooShort'));
      return;
    }
    const payload = backupImportPayload.trim();
    if (!payload) {
      setBackupError(t('settings.backupWrongPassphrase'));
      return;
    }
    setBackupBusy(true);
    try {
      const res = await mobileApi.importProfileBackup(payload, backupPassphrase);
      setBackupPassphrase('');
      setBackupImportPayload('');
      setBackupExportedPayload('');
      await onBackupImported?.(res);
      await refreshStorageStatus();
      onToast(t('settings.backupImported', { count: res.importedHostCount }));
    } catch (err) {
      const norm = normalizeCommandError(err);
      const lower = `${norm.code} ${norm.message}`.toLowerCase();
      if (
        lower.includes('passphrase') ||
        lower.includes('decrypt') ||
        lower.includes('corrupt') ||
        lower.includes('invalid') ||
        lower.includes('auth')
      ) {
        setBackupError(t('settings.backupWrongPassphrase'));
      } else {
        setBackupError(norm.message);
      }
    } finally {
      setBackupBusy(false);
    }
  };

  const openAdvancedRoutes = (host: HostProfileSummary) => {
    if (advancedHostId === host.hostId) {
      setAdvancedHostId(null);
      setRouteError(null);
      return;
    }
    setAdvancedHostId(host.hostId);
    setRouteError(null);
    setRouteDrafts(
      host.endpoints.map((ep, idx) => ({
        key: `${ep.kind}-${idx}-${ep.url}`,
        kind: ep.kind,
        url: ep.url,
      })),
    );
  };

  const handleSaveRoutes = async (host: HostProfileSummary) => {
    const cleaned = routeDrafts.map((r) => ({ kind: r.kind, url: r.url.trim() })).filter((r) => r.url);
    if (cleaned.length === 0 || cleaned.some((r) => !isValidWsUrl(r.url))) {
      setRouteError('ws:// or wss:// URL required');
      return;
    }
    setSavingRoutes(true);
    setRouteError(null);
    try {
      const endpoints: EndpointCandidate[] = cleaned.map((r, i) => ({
        kind: r.kind,
        url: r.url,
        priority: i,
      }));
      await onUpdateHostEndpoints(host.hostId, endpoints);
      setAdvancedHostId(null);
      onToast(t('common.save'));
    } catch (err) {
      setRouteError(normalizeCommandError(err).message);
    } finally {
      setSavingRoutes(false);
    }
  };

  const handleToggleWebPush = async () => {
    if (!activeHost || !webPush || webPushBusy) return;
    setWebPushBusy(true);
    try {
      if (webPush.subscribed) {
        const endpoint = await unsubscribeBrowserWebPush();
        const next = await remoteRpc.webPushUnsubscribe(endpoint, activeHost.hostId);
        setWebPush(next);
      } else if (webPush.vapid_public_key) {
        const sub = await subscribeBrowserWebPush(webPush.vapid_public_key);
        setPermission('granted');
        const next = await remoteRpc.webPushSubscribe(
          {
            endpoint: sub.endpoint,
            p256dh: sub.p256dh,
            auth: sub.auth,
            label: identity?.deviceName ?? null,
          },
          activeHost.hostId,
        );
        setWebPush(next);
      }
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setWebPushBusy(false);
    }
  };

  const handleSaveDeviceName = async () => {
    const trimmed = deviceName.trim();
    if (!trimmed || trimmed === identity?.deviceName) return;
    setSavingDeviceName(true);
    try {
      await onUpdateDeviceName(trimmed);
      onToast(t('common.save'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setSavingDeviceName(false);
    }
  };

  return (
    <div className={styles.page} data-testid="settings-screen">
      <header className={styles.header}>
        <button
          type="button"
          className={styles.backBtn}
          onClick={onBack}
          aria-label={t('common.back')}
          data-testid="settings-back-btn"
        >
          <IconChevronLeft size={22} />
        </button>
        <h1 className={styles.headerTitle}>{t('settings.title')}</h1>
        <span className={styles.headerSpacer} />
      </header>

      <main className={styles.body}>
        <InstallEntry state={pwaInstall} settings />
        {/* Group 1: Paired Hosts */}
        <section className={styles.group}>
          <div className={styles.groupTitle}>{t('settings.pairedHosts')}</div>
          <div className={styles.card}>
            {hosts.length === 0 ? (
              <div className={styles.emptyRow}>{t('settings.noHosts')}</div>
            ) : (
              hosts.map((host) => {
                const isActive = host.hostId === activeHostId;
                const status = getStatus(host);
                const state = host.enabled === false ? 'disabled' : status?.state ?? 'host_offline';
                const expanded = expandedHostId === host.hostId;
                const showAdv = advancedHostId === host.hostId;
                const confirmingRemove = confirmRemoveId === host.hostId;
                const transportLabel =
                  state === 'connected' && status?.activeTransport
                    ? t(`transport.${status.activeTransport}` as Parameters<typeof t>[0])
                    : state === 'reconnecting'
                      ? t('wb.hostStatus.reconnecting')
                      : state === 'disabled'
                        ? t('wb.hostStatus.disabled')
                        : t('wb.hostStatus.host_offline');

                return (
                  <div key={host.hostId} className={styles.hostBlock} data-testid={`settings-host-${host.hostId}`}>
                    <div className={styles.hostRow}>
                      <button
                        type="button"
                        className={styles.hostMainBtn}
                        onClick={() => {
                          if (!isActive) onSelectHost(host.hostId);
                          setExpandedHostId(expanded ? null : host.hostId);
                        }}
                      >
                        <span
                          className={`${styles.dot} ${
                            state === 'connected'
                              ? styles.dotOnline
                              : state === 'reconnecting'
                                ? styles.dotReconnecting
                                : styles.dotOffline
                          }`}
                        />
                        <span className={styles.hostInfo}>
                          <span className={styles.hostName}>{host.hostName}</span>
                          <span className={styles.hostMeta}>
                            {transportLabel} · {host.permission === 'control' ? t('perm.control') : t('perm.readonly')}
                          </span>
                        </span>
                        {isActive && <IconCheck size={16} className={styles.activeCheck} />}
                        {expanded ? (
                          <IconChevronDown size={16} className={styles.chevron} />
                        ) : (
                          <IconChevronRight size={16} className={styles.chevron} />
                        )}
                      </button>
                    </div>

                    {expanded && (
                      <div className={styles.hostDetails}>
                        <div className={styles.hostActions}>
                          {state === 'connected' ? (
                            <button
                              type="button"
                              className={styles.pillBtn}
                              onClick={() => void onDisconnectHost(host.hostId)}
                            >
                              {t('settings.disconnect')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={`${styles.pillBtn} ${styles.pillBtnPrimary}`}
                              disabled={host.enabled === false}
                              onClick={() => void onConnectHost(host.hostId)}
                            >
                              {t('settings.connect')}
                            </button>
                          )}

                          <button
                            type="button"
                            className={styles.pillBtn}
                            onClick={() => void onToggleHostEnabled(host.hostId, host.enabled === false)}
                          >
                            {t('settings.enabled')}: {host.enabled === false ? 'OFF' : 'ON'}
                          </button>

                          <button
                            type="button"
                            className={styles.pillBtn}
                            onClick={() => openAdvancedRoutes(host)}
                            data-testid={`settings-advanced-net-${host.hostId}`}
                          >
                            {t('settings.advancedNetwork')}
                          </button>

                          <button
                            type="button"
                            className={styles.pillBtn}
                            onClick={() => setDiagHostId(diagHostId === host.hostId ? null : host.hostId)}
                            data-testid={`settings-diag-btn-${host.hostId}`}
                          >
                            {t('settings.diagnostics')}
                          </button>
                        </div>

                        {/* Connection Diagnostics (R8: routeAttempts, lastResponseAt, retryAt) */}
                        {diagHostId === host.hostId && (
                          <div className={styles.diagBox} data-testid="host-diagnostics-panel">
                            <div className={styles.advLabel}>{t('settings.diagnostics')}</div>
                            <div className={styles.diagGrid}>
                              <div className={styles.diagLine}>
                                <span className={styles.diagKey}>{t('hosts.routesTitle')}</span>
                                <span className={styles.diagVal} data-testid="diag-active-endpoint">
                                  {status?.activeEndpoint || transportLabel}
                                </span>
                              </div>
                              <div className={styles.diagLine}>
                                <span className={styles.diagKey}>{t('settings.lastResponseAt')}</span>
                                <span className={styles.diagVal} data-testid="diag-last-response">
                                  {formatDiagTime(status?.lastResponseAt, locale)}
                                </span>
                              </div>
                              <div className={styles.diagLine}>
                                <span className={styles.diagKey}>{t('settings.retryAt')}</span>
                                <span className={styles.diagVal} data-testid="diag-retry-at">
                                  {formatDiagTime(status?.retryAt, locale)}
                                </span>
                              </div>
                              {status?.reason && (
                                <div className={styles.diagLine}>
                                  <span className={styles.diagKey}>Reason</span>
                                  <span className={styles.diagVal}>{status.reason}</span>
                                </div>
                              )}
                            </div>

                            {(status?.routeAttempts?.length ?? 0) > 0 && (
                              <div className={styles.attemptList} data-testid="diag-route-attempts">
                                <div className={styles.advLabel}>{t('settings.routeAttempts')}</div>
                                {status!.routeAttempts.map((attempt, idx) => {
                                  const outcomeKey = `hosts.routeOutcome.${attempt.outcome}` as Parameters<typeof t>[0];
                                  const badgeCls =
                                    attempt.outcome === 'connected'
                                      ? styles.attemptBadgeOk
                                      : attempt.outcome === 'failed' || attempt.outcome === 'host_offline'
                                        ? styles.attemptBadgeFail
                                        : '';
                                  return (
                                    <div
                                      key={`${attempt.kind}-${attempt.url}-${idx}`}
                                      className={styles.attemptRow}
                                      data-testid={`diag-attempt-${attempt.kind}`}
                                    >
                                      <div className={styles.attemptHead}>
                                        <span className={styles.attemptKind}>{attempt.kind}</span>
                                        <span className={`${styles.attemptBadge} ${badgeCls}`}>
                                          {t(outcomeKey)}
                                        </span>
                                      </div>
                                      <div className={styles.attemptUrl}>{attempt.url}</div>
                                      {attempt.detail && (
                                        <div className={styles.attemptDetail}>{attempt.detail}</div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}

                        {/* Tucked away Advanced Network route editor */}
                        {showAdv && (
                          <div className={styles.advancedBox} data-testid="advanced-network-editor">
                            <div className={styles.advLabel}>{t('settings.routes')}</div>
                            {routeDrafts.map((row, idx) => (
                              <div key={row.key} className={styles.routeRow}>
                                <select
                                  className={styles.routeSelect}
                                  value={row.kind}
                                  onChange={(e) => {
                                    const kind = e.target.value as TransportKind;
                                    setRouteDrafts((prev) =>
                                      prev.map((r, i) => (i === idx ? { ...r, kind } : r)),
                                    );
                                  }}
                                >
                                  {TRANSPORT_OPTIONS.map((opt) => (
                                    <option key={opt} value={opt}>
                                      {opt.toUpperCase()}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  type="text"
                                  className={styles.routeInput}
                                  value={row.url}
                                  onChange={(e) => {
                                    const url = e.target.value;
                                    setRouteDrafts((prev) =>
                                      prev.map((r, i) => (i === idx ? { ...r, url } : r)),
                                    );
                                  }}
                                  placeholder="ws://192.168.1.20:37219/ws"
                                />
                                <button
                                  type="button"
                                  className={styles.routeDelBtn}
                                  onClick={() =>
                                    setRouteDrafts((prev) => prev.filter((_, i) => i !== idx))
                                  }
                                  aria-label={t('common.delete')}
                                >
                                  <IconTrash size={14} />
                                </button>
                              </div>
                            ))}

                            {routeError && <div className={styles.routeError}>{routeError}</div>}

                            <div className={styles.routeFooter}>
                              <button
                                type="button"
                                className={styles.linkBtn}
                                onClick={() =>
                                  setRouteDrafts((prev) => [
                                    ...prev,
                                    { key: `new-${Date.now()}`, kind: 'lan', url: '' },
                                  ])
                                }
                              >
                                + {t('settings.addRoute')}
                              </button>
                              <button
                                type="button"
                                className={`${styles.pillBtn} ${styles.pillBtnPrimary}`}
                                disabled={savingRoutes}
                                onClick={() => void handleSaveRoutes(host)}
                              >
                                {t('settings.saveRoutes')}
                              </button>
                            </div>
                          </div>
                        )}

                        {/* Inline 2-step Remove Host (no nested alert sheet!) */}
                        {confirmingRemove ? (
                          <div className={styles.confirmRow}>
                            <span className={styles.confirmText}>
                              {t('settings.removeHostConfirm', { name: host.hostName })}
                            </span>
                            <div className={styles.confirmBtns}>
                              <button
                                type="button"
                                className={styles.pillBtn}
                                onClick={() => setConfirmRemoveId(null)}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className={`${styles.pillBtn} ${styles.pillBtnDanger}`}
                                onClick={() => {
                                  setConfirmRemoveId(null);
                                  void onRemoveHost(host.hostId);
                                }}
                                data-testid={`confirm-remove-host-${host.hostId}`}
                              >
                                {t('common.confirm')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className={styles.dangerLink}
                            onClick={() => setConfirmRemoveId(host.hostId)}
                            data-testid={`remove-host-btn-${host.hostId}`}
                          >
                            <IconTrash size={14} />
                            <span>{t('settings.removeHost')}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {canScanLan && (
              <div className={styles.lanBar} data-testid="settings-lan-discovery">
                <div className={styles.channelHead}>
                  <span className={styles.rowLabel}>{t('hosts.lanDiscoverTitle')}</span>
                  <button
                    type="button"
                    className={styles.pillBtn}
                    disabled={lanScanning}
                    onClick={() => void handleScanLan()}
                    data-testid="settings-scan-lan-btn"
                  >
                    {lanScanning ? t('settings.scanningLan') : t('settings.scanLan')}
                  </button>
                </div>
                {lanHosts !== null && (
                  lanHosts.length === 0 ? (
                    <div className={styles.hintText}>{t('settings.scanLanEmpty')}</div>
                  ) : (
                    <div className={styles.lanList} data-testid="lan-discovered-list">
                      {lanHosts.map((item) => {
                        const targetId = item.matchedHostId || item.hostId;
                        return (
                          <div key={`${item.hostId}-${item.wsUrl}`} className={styles.lanRow}>
                            <div className={styles.lanInfo}>
                              <span className={styles.lanName}>
                                {item.hostName}
                                {item.ipChanged ? ` · ${t('hosts.lanIpChanged')}` : ''}
                                {!item.isPaired ? ` · ${t('hosts.lanUnpairedBadge')}` : ''}
                              </span>
                              <span className={styles.lanMeta}>{item.wsUrl}</span>
                            </div>
                            {item.isPaired && targetId && (
                              <button
                                type="button"
                                className={`${styles.pillBtn} ${styles.pillBtnPrimary}`}
                                disabled={lanApplyingId === targetId}
                                onClick={() => void handleApplyLanRoute(item)}
                                data-testid={`apply-lan-route-${targetId}`}
                              >
                                {t('settings.applyLanRoute')}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )
                )}
              </div>
            )}

            <button
              type="button"
              className={styles.addHostRow}
              onClick={onOpenPair}
              data-testid="settings-add-host-btn"
            >
              <IconPlus size={16} />
              <span>{t('home.addHost')}</span>
            </button>
          </div>
        </section>

        {/* Group 2: Appearance & Language */}
        <section className={styles.group}>
          <div className={styles.groupTitle}>{t('settings.appearance')}</div>
          <div className={styles.card}>
            <div className={styles.settingRow}>
              <span className={styles.rowLabel}>{t('common.theme')}</span>
              <div className={styles.segmented} role="radiogroup" aria-label={t('common.theme')}>
                {(['system', 'light', 'dark'] as MobileThemePreference[]).map((pref) => (
                  <button
                    key={pref}
                    type="button"
                    role="radio"
                    aria-checked={themePreference === pref}
                    className={`${styles.segBtn} ${themePreference === pref ? styles.segActive : ''}`}
                    onClick={() => setThemePreference(pref)}
                    data-testid={`settings-theme-${pref}`}
                  >
                    {t(`theme.${pref}` as Parameters<typeof t>[0])}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.settingRow}>
              <span className={styles.rowLabel}>{t('common.language')}</span>
              <div className={styles.segmented} role="radiogroup" aria-label={t('common.language')}>
                {(['zh', 'en'] as MobileLocale[]).map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    role="radio"
                    aria-checked={locale === lang}
                    className={`${styles.segBtn} ${locale === lang ? styles.segActive : ''}`}
                    onClick={() => setLocale(lang)}
                    data-testid={`settings-lang-${lang}`}
                  >
                    {lang === 'zh' ? '中文' : 'English'}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Group 3: Notifications */}
        {activeHost && (
          <section className={styles.group}>
            <div className={styles.groupTitle}>{t('settings.notifications')}</div>
            <div className={styles.card}>
              {permission && permission !== 'granted' && (
                <div className={styles.settingRow}>
                  <span className={styles.rowLabel}>{t('settings.systemNotifications')}</span>
                  <button type="button" className={styles.pillBtn} disabled={permissionBusy}
                    data-testid="settings-notification-permission"
                    onClick={async () => {
                      setPermissionBusy(true);
                      try {
                        const next = await localNotificationPermission(true);
                        setPermission(next);
                        if (next === 'denied') onToast(t('settings.notificationDenied'));
                      } catch (err) {
                        onToast(normalizeCommandError(err).message);
                      } finally {
                        setPermissionBusy(false);
                      }
                    }}>
                    {t('settings.allowNotifications')}
                  </button>
                </div>
              )}
              {NOTIF_ITEMS.map(({ kind, labelKey }) => {
                const enabled = notificationEnabled(activeHost.hostId, kind);
                return (
                  <button
                    key={kind}
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    className={styles.toggleRow}
                    onClick={() => {
                      setNotificationEnabled(activeHost.hostId, kind, !enabled);
                      setNotifVersion((v) => v + 1);
                      void onNotificationChange().catch((err) => onToast(normalizeCommandError(err).message));
                    }}
                    data-testid={`settings-notif-${kind}`}
                  >
                    <span className={styles.rowLabel}>
                      {t(labelKey as Parameters<typeof t>[0])}
                    </span>
                    <span className={`${styles.switch} ${enabled ? styles.switchOn : ''}`}>
                      <span className={styles.switchThumb} />
                    </span>
                  </button>
                );
              })}

              {!nativeTauri && (
                <div className={styles.webPushBlock} data-testid="settings-webpush-section">
                  <div className={styles.webPushTop}>
                    <span className={styles.rowLabel}>{t('settings.webPush')}</span>
                    {webPushSupport.supported &&
                      activeStatus?.state === 'connected' &&
                      permission !== 'denied' &&
                      !isWebPushLoading &&
                      webPush &&
                      webPush.enabled &&
                      webPush.supported &&
                      webPush.vapid_public_key &&
                      (webPush.subscribed ||
                        !(activeStatus?.activeTransport === 'relay' && !webPush.relay_push_available)) && (
                        <button
                          type="button"
                          className={`${styles.pillBtn} ${webPush.subscribed ? styles.pillBtnPrimary : ''}`}
                          disabled={webPushBusy}
                          onClick={() => void handleToggleWebPush()}
                          data-testid="settings-webpush-toggle-btn"
                        >
                          {webPush.subscribed ? t('settings.webPushOn') : t('settings.webPushOff')}
                        </button>
                      )}
                  </div>

                  {!webPushSupport.supported ? (
                    <div
                      className={styles.infoBanner}
                      data-testid={
                        webPushSupport.reason === 'ios_requires_homescreen'
                          ? 'webpush-reason-ios'
                          : webPushSupport.reason === 'insecure_http'
                            ? 'webpush-reason-http'
                            : 'webpush-reason-unsupported'
                      }
                    >
                      {webPushSupport.reason === 'ios_requires_homescreen'
                        ? t('settings.webPushIosHomeScreen')
                        : webPushSupport.reason === 'insecure_http'
                          ? t('settings.webPushHttpHint')
                          : t('settings.webPushUnsupported')}
                    </div>
                  ) : activeStatus?.state !== 'connected' ? (
                    <div className={styles.hintText} data-testid="webpush-reason-offline">
                      {t('hosts.pushOfflineHint')}
                    </div>
                  ) : permission === 'denied' ? (
                    <div className={styles.warningBanner} data-testid="webpush-reason-denied">
                      {t('hosts.webPushPermissionDenied')}
                    </div>
                  ) : isWebPushLoading ? (
                    <div className={styles.hintText} data-testid="webpush-status-loading">
                      {t('common.loading')}
                    </div>
                  ) : !webPush || !webPush.supported || !webPush.enabled || !webPush.vapid_public_key ? (
                    <div className={styles.infoBanner} data-testid="webpush-reason-host-disabled">
                      {t('hosts.webPushHostDisabled')}
                    </div>
                  ) : activeStatus?.activeTransport === 'relay' && !webPush.relay_push_available ? (
                    <div className={styles.warningBanner} data-testid="webpush-reason-relay-disabled">
                      {t('settings.webPushRelayDisabled')}
                    </div>
                  ) : (
                    <>
                      <div className={styles.hintText}>{t('hosts.webPushPrivacyHint')}</div>
                      {!webPush.relay_push_available && activeHost.hasRelayToken && (
                        <div className={styles.infoBanner} data-testid="webpush-relay-hint">
                          {t('settings.webPushRelayDisabled')}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Desktop external notification channels (R8) */}
              <div className={styles.channelSection} data-testid="settings-notify-channels">
                <div className={styles.channelHead}>
                  <span className={styles.rowLabel}>{t('settings.notifyChannels')}</span>
                  {activeStatus?.state === 'connected' && (
                    <button
                      type="button"
                      className={styles.pillBtn}
                      disabled={notifyChannelsLoading}
                      onClick={() => void loadNotifyChannels()}
                      data-testid="notify-channels-refresh-btn"
                    >
                      <IconRefresh size={13} />
                    </button>
                  )}
                </div>

                {activeStatus?.state !== 'connected' ? (
                  <div className={styles.hintText}>{t('hosts.pushOfflineHint')}</div>
                ) : notifyChannelsUnsupported ? (
                  <div className={styles.hintText}>{t('hosts.pushUnsupportedHost')}</div>
                ) : !notifyChannels || notifyChannels.channels.length === 0 ? (
                  <div className={styles.hintText}>{t('settings.notifyChannelsEmpty')}</div>
                ) : (
                  <>
                    {!activeIsControl && (
                      <div className={styles.hintText}>{t('hosts.pushReadonlyHint')}</div>
                    )}
                    {notifyChannels.channels.map((ch) => (
                      <div
                        key={ch.id}
                        className={styles.channelRow}
                        data-testid={`notify-channel-${ch.id}`}
                      >
                        <div className={styles.channelMeta}>
                          <span className={styles.channelName}>
                            {ch.name} · {ch.kind}
                          </span>
                          <span className={styles.channelTarget}>{ch.redacted_target}</span>
                          {ch.last_error && (
                            <span className={styles.routeError}>{ch.last_error}</span>
                          )}
                        </div>
                        <button
                          type="button"
                          className={styles.pillBtn}
                          disabled={!activeIsControl || !ch.enabled || testingChannelId === ch.id}
                          onClick={() => void handleTestNotifyChannel(ch.id)}
                          data-testid={`notify-channel-test-${ch.id}`}
                        >
                          {testingChannelId === ch.id
                            ? t('hosts.pushTesting')
                            : t('settings.notifyChannelTest')}
                        </button>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </div>
          </section>
        )}

        {/* Group 4: This Device & Encrypted Backup */}
        <section className={styles.group}>
          <div className={styles.groupTitle}>{t('settings.device')}</div>
          <div className={styles.card}>
            {identity && (
              <>
                <div className={styles.deviceNameRow}>
                  <input
                    type="text"
                    className={styles.deviceInput}
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    aria-label={t('settings.deviceName')}
                    data-testid="settings-device-name-input"
                  />
                  <button
                    type="button"
                    className={styles.pillBtn}
                    disabled={savingDeviceName || !deviceName.trim() || deviceName.trim() === identity.deviceName}
                    onClick={() => void handleSaveDeviceName()}
                  >
                    {t('common.save')}
                  </button>
                </div>
                <div className={styles.settingRow}>
                  <span className={styles.rowLabel}>{t('settings.fingerprint')}</span>
                  <span className={styles.fpText}>{identity.fingerprint}</span>
                </div>
              </>
            )}

            {/* Storage persistence & encrypted profile backup (R8) */}
            <div className={styles.backupCard} data-testid="settings-backup-section">
              {storageStatus?.backend === 'memory_fallback' ? (
                <div className={styles.warningBanner} data-testid="storage-memory-warning">
                  {t('settings.storageMemoryWarning')}
                </div>
              ) : !nativeTauri && (storageStatus?.persistent === false || browserStoragePersisted === false) ? (
                <div className={styles.infoBanner} data-testid="storage-non-persistent-hint">
                  {t('settings.storageNonPersistentHint')}
                </div>
              ) : null}

              <div className={styles.advLabel}>{t('settings.backupTitle')}</div>
              <div className={styles.hintText}>{t('settings.backupDesc')}</div>

              <input
                type="password"
                className={styles.deviceInput}
                value={backupPassphrase}
                onChange={(e) => {
                  setBackupPassphrase(e.target.value);
                  setBackupError(null);
                }}
                placeholder={t('settings.backupPassphrasePlaceholder')}
                aria-label={t('settings.backupPassphrasePlaceholder')}
                autoComplete="new-password"
                data-testid="backup-passphrase-input"
              />

              <div className={styles.backupActions}>
                <button
                  type="button"
                  className={`${styles.pillBtn} ${styles.pillBtnPrimary}`}
                  disabled={backupBusy}
                  onClick={() => void handleExportBackup()}
                  data-testid="backup-export-btn"
                >
                  {t('settings.backupExport')}
                </button>
                <button
                  type="button"
                  className={styles.pillBtn}
                  disabled={backupBusy}
                  onClick={() => backupFileInputRef.current?.click()}
                  data-testid="backup-choose-file-btn"
                >
                  {t('settings.backupImport')} (.json)
                </button>
                <input
                  ref={backupFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className={styles.fileInputHidden}
                  data-testid="backup-file-input"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    void file.text().then((txt) => {
                      setBackupImportPayload(txt);
                      setBackupError(null);
                    });
                  }}
                />
              </div>

              {backupExportedPayload && (
                <>
                  <textarea
                    readOnly
                    className={styles.backupTextarea}
                    value={backupExportedPayload}
                    data-testid="backup-export-output"
                  />
                  <div className={styles.backupActions}>
                    <button
                      type="button"
                      className={styles.pillBtn}
                      onClick={handleDownloadBackup}
                      data-testid="backup-download-btn"
                    >
                      <IconDownload size={14} /> {t('settings.backupExport')}
                    </button>
                    <button
                      type="button"
                      className={styles.pillBtn}
                      onClick={() => {
                        void copyTextToClipboard(backupExportedPayload).then((ok) => {
                          onToast(ok ? t('common.copied') : t('common.copyFailed'));
                        });
                      }}
                      data-testid="backup-copy-btn"
                    >
                      <IconCopy size={14} /> {t('common.copy')}
                    </button>
                  </div>
                </>
              )}

              <textarea
                className={styles.backupTextarea}
                value={backupImportPayload}
                onChange={(e) => {
                  setBackupImportPayload(e.target.value);
                  setBackupError(null);
                }}
                placeholder={t('settings.backupPayloadPlaceholder')}
                aria-label={t('settings.backupPayloadPlaceholder')}
                data-testid="backup-import-input"
              />

              <div className={styles.backupActions}>
                <button
                  type="button"
                  className={styles.pillBtn}
                  disabled={backupBusy || !backupImportPayload.trim()}
                  onClick={() => void handleImportBackup()}
                  data-testid="backup-import-btn"
                >
                  {t('settings.backupImport')}
                </button>
              </div>

              {backupError && (
                <div className={styles.backupError} role="alert" data-testid="backup-error">
                  {backupError}
                </div>
              )}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}

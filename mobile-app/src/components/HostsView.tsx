import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  canRedeemSameOriginShortCode,
  isUnsupportedHostMethodError,
  mobileApi,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import {
  evaluateWebPushContextSupport,
  subscribeBrowserWebPush,
  unsubscribeBrowserWebPush,
} from '../lib/pwaServiceWorker';
import { notificationKinds, notificationEnabled, setNotificationEnabled } from '../lib/notificationPreferences';
import { normalizeRouteOutcome } from '../models/companionModels';
import type {
  ConnectionStatus,
  DeviceIdentitySummary,
  DiscoveredLanHost,
  EndpointCandidate,
  HostProfileSummary,
  NotifyChannelsStatusPayload,
  TransportKind,
  WebPushStatusPayload,
} from '../types/companion';
import {
  IconArrowDown,
  IconArrowUp,
  IconBell,
  IconEdit,
  IconLock,
  IconPlus,
  IconRefresh,
  IconSend,
  IconTrash,
} from './Icons';
import { MobileSheet } from './MobileSheet';
import { useMobileTheme } from './MobileThemeProvider';

type HostsViewProps = {
  identity: DeviceIdentitySummary | null;
  hosts: HostProfileSummary[];
  activeHostId: string | null;
  connectionStatus: ConnectionStatus;
  connectionStatusByHost?: Record<string, ConnectionStatus>;
  attentionCountByHost?: Record<string, number>;
  onSelectHost: (hostId: string) => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onConnectHost?: (hostId: string) => Promise<void> | void;
  onDisconnectHost?: (hostId: string) => Promise<void> | void;
  onUpdateHostEndpoints?: (
    hostId: string,
    endpoints: EndpointCandidate[],
  ) => Promise<HostProfileSummary | void>;
  onToggleHostEnabled?: (
    hostId: string,
    enabled: boolean,
  ) => Promise<HostProfileSummary | void>;
  onRemoveHost: (hostId: string) => void;
  onOpenPair: () => void;
  onUpdateDeviceName: (name: string) => Promise<void>;
  lanDiscoverySupported?: boolean;
  onApplyDiscoveredRoute?: (hostId: string, wsUrl: string) => Promise<HostProfileSummary | void>;
  onToast?: (message: string) => void;
};

type PushPanelState = {
  loading: boolean;
  unsupported: boolean;
  error: string | null;
  data: NotifyChannelsStatusPayload | null;
};

type WebPushPanelState = {
  loading: boolean;
  unsupported: boolean;
  error: string | null;
  data: WebPushStatusPayload | null;
};

function inferCurrentOriginWsEndpoint(): { kind: TransportKind; url: string } | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const { protocol, host, hostname } = window.location;
  if ((protocol !== 'http:' && protocol !== 'https:') || !host) return null;
  const lowerHost = hostname.toLowerCase();
  if (lowerHost === 'tauri.localhost' || lowerHost.endsWith('.tauri.localhost')) return null;
  const wsProto = protocol === 'https:' ? 'wss:' : 'ws:';
  const kind: TransportKind = lowerHost.endsWith('.ts.net')
    ? 'tailscale'
    : protocol === 'https:'
      ? 'tunnel'
      : 'lan';
  return { kind, url: `${wsProto}//${host}/ws` };
}

type EditableEndpointRow = {
  key: string;
  kind: TransportKind;
  url: string;
};

const TRANSPORT_KIND_OPTIONS: TransportKind[] = ['lan', 'tailscale', 'tunnel', 'relay'];

function isValidWebSocketEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function HostsView({
  identity,
  hosts,
  activeHostId,
  connectionStatus,
  connectionStatusByHost = {},
  attentionCountByHost = {},
  onSelectHost,
  onConnect,
  onDisconnect,
  onConnectHost,
  onDisconnectHost,
  onUpdateHostEndpoints,
  onToggleHostEnabled,
  onRemoveHost,
  onOpenPair,
  onUpdateDeviceName,
  lanDiscoverySupported = false,
  onApplyDiscoveredRoute,
  onToast,
}: HostsViewProps) {
  const { t, locale, setLocale, formatTimestamp } = useMobileI18n();
  const { themePreference, setThemePreference } = useMobileTheme();
  const [deviceNameDraft, setDeviceNameDraft] = useState(identity?.deviceName ?? '');
  const [savingName, setSavingName] = useState(false);
  const [confirmRemoveHost, setConfirmRemoveHost] = useState<HostProfileSummary | null>(null);
  const [expandedDiag, setExpandedDiag] = useState<Record<string, boolean>>({});
  const [togglingHostId, setTogglingHostId] = useState<string | null>(null);

  // Endpoint / Route Editor Sheet state (R6)
  const [editingRoutesHost, setEditingRoutesHost] = useState<HostProfileSummary | null>(null);
  const [routeDrafts, setRouteDrafts] = useState<EditableEndpointRow[]>([]);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [savingRoutes, setSavingRoutes] = useState(false);

  // Per-host Offline Push Coverage state (R6)
  const [pushByHost, setPushByHost] = useState<Record<string, PushPanelState>>({});
  const [webPushByHost, setWebPushByHost] = useState<Record<string, WebPushPanelState>>({});
  const [webPushBusyHostId, setWebPushBusyHostId] = useState<string | null>(null);
  const [testingChannelKey, setTestingChannelKey] = useState<string | null>(null);
  const [testFeedbackByHost, setTestFeedbackByHost] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});
  const loadedPushHostsRef = useRef<Set<string>>(new Set());

  // R8 Native LAN mDNS Discovery state
  const [lanScanning, setLanScanning] = useState(false);
  const [lanResults, setLanResults] = useState<DiscoveredLanHost[] | null>(null);
  const [lanApplyingHostId, setLanApplyingHostId] = useState<string | null>(null);

  const webPushSupport = useMemo(() => evaluateWebPushContextSupport(), []);
  const currentOriginSuggestion = useMemo(() => inferCurrentOriginWsEndpoint(), []);

  useEffect(() => {
    setDeviceNameDraft(identity?.deviceName ?? '');
  }, [identity?.deviceName]);

  const getHostStatus = useCallback(
    (host: HostProfileSummary): ConnectionStatus | null => {
      if (connectionStatusByHost[host.hostId]) return connectionStatusByHost[host.hostId];
      if (host.hostId === activeHostId) return connectionStatus;
      return null;
    },
    [connectionStatusByHost, activeHostId, connectionStatus],
  );

  const loadPushStatus = useCallback(async (hostId: string) => {
    setPushByHost((prev) => ({
      ...prev,
      [hostId]: {
        loading: true,
        unsupported: false,
        error: null,
        data: prev[hostId]?.data ?? null,
      },
    }));
    try {
      const data = await remoteRpc.notifyChannelsStatus(hostId);
      setPushByHost((prev) => ({
        ...prev,
        [hostId]: { loading: false, unsupported: false, error: null, data },
      }));
    } catch (err) {
      if (isUnsupportedHostMethodError(err)) {
        setPushByHost((prev) => ({
          ...prev,
          [hostId]: { loading: false, unsupported: true, error: null, data: null },
        }));
      } else {
        setPushByHost((prev) => ({
          ...prev,
          [hostId]: {
            loading: false,
            unsupported: false,
            error: normalizeCommandError(err).message,
            data: prev[hostId]?.data ?? null,
          },
        }));
      }
    }
  }, []);

  const loadWebPushStatus = useCallback(async (hostId: string) => {
    setWebPushByHost((prev) => ({
      ...prev,
      [hostId]: {
        loading: true,
        unsupported: false,
        error: null,
        data: prev[hostId]?.data ?? null,
      },
    }));
    try {
      const data = await remoteRpc.webPushStatus(hostId);
      setWebPushByHost((prev) => ({
        ...prev,
        [hostId]: { loading: false, unsupported: false, error: null, data },
      }));
    } catch (err) {
      if (isUnsupportedHostMethodError(err)) {
        setWebPushByHost((prev) => ({
          ...prev,
          [hostId]: { loading: false, unsupported: true, error: null, data: null },
        }));
      } else {
        setWebPushByHost((prev) => ({
          ...prev,
          [hostId]: {
            loading: false,
            unsupported: false,
            error: normalizeCommandError(err).message,
            data: prev[hostId]?.data ?? null,
          },
        }));
      }
    }
  }, []);

  // Automatically fetch offline push & Web Push VAPID status for connected hosts once online
  useEffect(() => {
    for (const host of hosts) {
      const status = getHostStatus(host);
      const isConnected = status?.state === 'connected';
      if (isConnected && !loadedPushHostsRef.current.has(host.hostId)) {
        loadedPushHostsRef.current.add(host.hostId);
        void loadPushStatus(host.hostId);
        void loadWebPushStatus(host.hostId);
      } else if (!isConnected && loadedPushHostsRef.current.has(host.hostId)) {
        loadedPushHostsRef.current.delete(host.hostId);
      }
    }
  }, [hosts, getHostStatus, loadPushStatus, loadWebPushStatus]);

  const handleToggleWebPush = async (host: HostProfileSummary) => {
    if (webPushBusyHostId) return;
    const state = webPushByHost[host.hostId]?.data;
    if (!state) return;
    setWebPushBusyHostId(host.hostId);
    setWebPushByHost((prev) => ({
      ...prev,
      [host.hostId]: {
        ...(prev[host.hostId] ?? { loading: false, unsupported: false, data: state }),
        error: null,
      },
    }));
    try {
      if (state.subscribed) {
        const endpoint = await unsubscribeBrowserWebPush();
        const next = await remoteRpc.webPushUnsubscribe(endpoint, host.hostId);
        setWebPushByHost((prev) => ({
          ...prev,
          [host.hostId]: { loading: false, unsupported: false, error: null, data: next },
        }));
        onToast?.(t('hosts.webPushDisabledToast'));
      } else {
        if (!state.vapid_public_key) {
          throw new Error(t('hosts.webPushHostDisabled'));
        }
        const sub = await subscribeBrowserWebPush(state.vapid_public_key);
        const next = await remoteRpc.webPushSubscribe(
          {
            endpoint: sub.endpoint,
            p256dh: sub.p256dh,
            auth: sub.auth,
            label: identity?.deviceName ?? null,
          },
          host.hostId,
        );
        setWebPushByHost((prev) => ({
          ...prev,
          [host.hostId]: { loading: false, unsupported: false, error: null, data: next },
        }));
        onToast?.(t('hosts.webPushEnabledToast'));
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : normalizeCommandError(err).message;
      const friendly =
        rawMsg === 'notification_permission_denied'
          ? t('hosts.webPushPermissionDenied')
          : rawMsg === 'insecure_http'
            ? t('hosts.webPushHttpsRequired')
            : rawMsg;
      setWebPushByHost((prev) => ({
        ...prev,
        [host.hostId]: {
          ...(prev[host.hostId] ?? { loading: false, unsupported: false, data: state }),
          error: friendly,
        },
      }));
      onToast?.(friendly);
    } finally {
      setWebPushBusyHostId(null);
    }
  };

  const handleScanLanHosts = async () => {
    if (lanScanning) return;
    setLanScanning(true);
    try {
      const found = await mobileApi.discoverLanHosts(2500);
      setLanResults(found ?? []);
    } catch (err) {
      onToast?.(normalizeCommandError(err).message);
      setLanResults([]);
    } finally {
      setLanScanning(false);
    }
  };

  const handleApplyDiscoveredLanHost = async (entry: DiscoveredLanHost) => {
    if (!entry.isPaired || lanApplyingHostId) return;
    const targetId = entry.matchedHostId || entry.hostId;
    setLanApplyingHostId(targetId);
    try {
      if (onApplyDiscoveredRoute) {
        await onApplyDiscoveredRoute(targetId, entry.wsUrl);
      } else {
        await mobileApi.applyDiscoveredHostRoute(targetId, entry.wsUrl);
      }
      onToast?.(t('hosts.lanRouteUpdated', { name: entry.hostName }));
      setLanResults((prev) =>
        prev
          ? prev.map((item) =>
              (item.matchedHostId || item.hostId) === targetId
                ? { ...item, ipChanged: false }
                : item,
            )
          : prev,
      );
    } catch (err) {
      onToast?.(normalizeCommandError(err).message);
    } finally {
      setLanApplyingHostId(null);
    }
  };

  const handleSaveName = async () => {
    const trimmed = deviceNameDraft.trim();
    if (!trimmed) return;
    setSavingName(true);
    try {
      await onUpdateDeviceName(trimmed);
    } finally {
      setSavingName(false);
    }
  };

  const toggleDiag = (hostId: string) => {
    setExpandedDiag((prev) => ({ ...prev, [hostId]: !prev[hostId] }));
  };

  const handleOpenRouteEditor = (host: HostProfileSummary) => {
    setEditingRoutesHost(host);
    setRouteError(null);
    const initial: EditableEndpointRow[] =
      host.endpoints.length > 0
        ? host.endpoints.map((ep, idx) => ({
            key: `ep-${idx}-${Date.now()}`,
            kind: ep.kind,
            url: ep.url,
          }))
        : [{ key: `ep-0-${Date.now()}`, kind: 'lan', url: '' }];
    setRouteDrafts(initial);
  };

  const handleAddRouteDraft = () => {
    setRouteDrafts((prev) => [
      ...prev,
      { key: `ep-${prev.length}-${Date.now()}`, kind: 'lan', url: '' },
    ]);
    setRouteError(null);
  };

  const handleMoveRouteDraft = (index: number, delta: -1 | 1) => {
    setRouteDrafts((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleSaveRoutes = async () => {
    if (!editingRoutesHost || !onUpdateHostEndpoints) return;
    const cleaned: EndpointCandidate[] = routeDrafts
      .map((row, idx) => ({ kind: row.kind, url: row.url.trim(), priority: idx }))
      .filter((row) => row.url.length > 0);

    if (cleaned.length === 0) {
      setRouteError(t('hosts.routeErrorEmpty'));
      return;
    }

    for (const ep of cleaned) {
      if (!isValidWebSocketEndpointUrl(ep.url)) {
        setRouteError(t('hosts.routeErrorScheme'));
        return;
      }
      if (ep.kind === 'relay' && !editingRoutesHost.relayRoomId) {
        setRouteError(t('hosts.routeErrorRelayRoom'));
        return;
      }
    }

    setSavingRoutes(true);
    setRouteError(null);
    try {
      await onUpdateHostEndpoints(editingRoutesHost.hostId, cleaned);
      setEditingRoutesHost(null);
      onToast?.(t('hosts.routeSavedToast'));
    } catch (err) {
      setRouteError(normalizeCommandError(err).message);
    } finally {
      setSavingRoutes(false);
    }
  };

  const handleToggleEnabled = async (host: HostProfileSummary) => {
    if (!onToggleHostEnabled || togglingHostId) return;
    setTogglingHostId(host.hostId);
    try {
      await onToggleHostEnabled(host.hostId, host.enabled === false);
    } finally {
      setTogglingHostId(null);
    }
  };

  const handleSendTestPush = async (hostId: string, channelId: string, channelName: string) => {
    const key = `${hostId}:${channelId}`;
    if (testingChannelKey) return;
    setTestingChannelKey(key);
    setTestFeedbackByHost((prev) => {
      const next = { ...prev };
      delete next[hostId];
      return next;
    });
    try {
      const res = await remoteRpc.notifyChannelTest(channelId, hostId);
      const message = res.ok
        ? t('hosts.pushTestSuccess', { name: channelName })
        : t('hosts.pushTestFailed', {
            error: res.error || (res.status_code ? `HTTP ${res.status_code}` : 'Failed'),
          });
      setTestFeedbackByHost((prev) => ({
        ...prev,
        [hostId]: { ok: res.ok, message },
      }));
      onToast?.(message);
      void loadPushStatus(hostId);
    } catch (err) {
      const msg = t('hosts.pushTestFailed', { error: normalizeCommandError(err).message });
      setTestFeedbackByHost((prev) => ({
        ...prev,
        [hostId]: { ok: false, message: msg },
      }));
      onToast?.(msg);
    } finally {
      setTestingChannelKey(null);
    }
  };

  const onlineHostCount = useMemo(
    () => hosts.filter((h) => h.enabled !== false && getHostStatus(h)?.state === 'connected').length,
    [hosts, getHostStatus],
  );

  return (
    <div className="view-stack" data-testid="hosts-view">
      <section className="section">
        <div className="section__header">
          <h2 className="section__title">
            {t('hosts.title')}
            {hosts.length > 0 && (
              <span className="section__count" data-testid="hosts-online-summary">
                {t('hosts.onlineCount', { online: onlineHostCount, total: hosts.length })}
              </span>
            )}
          </h2>
          <div className="action-row">
            {lanDiscoverySupported && (
              <button
                type="button"
                className="btn btn--sm btn--secondary"
                disabled={lanScanning}
                onClick={() => void handleScanLanHosts()}
                data-testid="hosts-lan-discover-btn"
              >
                <IconRefresh size={13} />
                <span>{lanScanning ? t('hosts.lanDiscovering') : t('hosts.lanDiscoverBtn')}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={onOpenPair}
              data-testid="hosts-pair-new-btn"
            >
              + {t('hosts.pairNew')}
            </button>
          </div>
        </div>

        {/* R8 Discovered LAN Hosts Panel */}
        {lanResults !== null && (
          <div className="card lan-discover-panel" data-testid="hosts-lan-discover-results">
            <div className="card__label">{t('hosts.lanDiscoverTitle')}</div>
            {lanResults.length === 0 ? (
              <div className="meta-text">{t('hosts.lanDiscoverEmpty')}</div>
            ) : (
              <div className="card-list">
                {lanResults.map((entry) => {
                  const targetId = entry.matchedHostId || entry.hostId;
                  return (
                    <div
                      key={`${entry.hostId}-${entry.wsUrl}`}
                      className="lan-discover-row"
                      data-testid={`lan-discovered-${targetId}`}
                    >
                      <div className="lan-discover-row__info">
                        <div className="lan-discover-row__top">
                          <span className="card__title">{entry.hostName}</span>
                          {entry.isPaired ? (
                            entry.ipChanged && (
                              <span className="pill pill--warning">{t('hosts.lanIpChanged')}</span>
                            )
                          ) : (
                            <span className="pill pill--neutral">
                              {t('hosts.lanUnpairedBadge')}
                            </span>
                          )}
                        </div>
                        <div className="meta-text mono-wrap">{entry.wsUrl}</div>
                      </div>
                      {entry.isPaired && entry.ipChanged && (
                        <button
                          type="button"
                          className="btn btn--xs btn--primary"
                          disabled={lanApplyingHostId === targetId}
                          onClick={() => void handleApplyDiscoveredLanHost(entry)}
                          data-testid={`lan-update-route-${targetId}`}
                        >
                          {t('hosts.lanUpdateRouteBtn')}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {hosts.length === 0 ? (
          <div className="card card--muted">
            {canRedeemSameOriginShortCode() ? t('wb.noHostDesc') : t('wb.noHostDescNative')}
          </div>
        ) : (
          <div className="card-list">
            {hosts.map((host) => {
              const isActive = host.hostId === activeHostId;
              const hostEnabled = host.enabled !== false;
              const hostStatus = getHostStatus(host);
              const isRevoked = Boolean(
                hostStatus?.reason && hostStatus.reason.toLowerCase().includes('revoked'),
              );
              const isConnected = hostEnabled && hostStatus?.state === 'connected';
              const isReconnecting = hostEnabled && hostStatus?.state === 'reconnecting';
              const diagOpen = Boolean(expandedDiag[host.hostId]);
              const pendingCount = attentionCountByHost[host.hostId] ?? 0;
              const effectivePermission = hostStatus?.permission ?? host.permission;
              const isReadOnlyHost = effectivePermission !== 'control';

              const dotTone = !hostEnabled
                ? 'muted'
                : isConnected
                  ? 'ok'
                  : isReconnecting
                    ? 'warn'
                    : 'off';

              const statusLabel = !hostEnabled
                ? t('hosts.status.disabled')
                : isRevoked
                  ? t('hosts.status.revoked')
                  : isConnected
                    ? t('hosts.status.connected')
                    : isReconnecting
                      ? t('hosts.status.reconnecting')
                      : t('hosts.status.host_offline');

              const activeTransportLabel =
                isConnected && hostStatus?.activeTransport
                  ? t(`transport.${hostStatus.activeTransport}` as Parameters<typeof t>[0])
                  : host.lastTransport
                    ? t(`transport.${host.lastTransport}` as Parameters<typeof t>[0])
                    : t('transport.offline');

              const pushState = pushByHost[host.hostId];
              const webPushState = webPushByHost[host.hostId];
              const pushChannels = pushState?.data?.channels ?? [];
              const enabledPushCount = pushChannels.filter((c) => c.enabled).length;
              const testFeedback = testFeedbackByHost[host.hostId];
              const routeAttempts = hostStatus?.routeAttempts ?? [];

              return (
                <div
                  key={host.hostId}
                  className={`card host-card ${isActive ? 'card--selected' : ''} ${
                    !hostEnabled ? 'host-card--disabled' : ''
                  }`}
                  data-testid={`host-card-${host.hostId}`}
                  data-host-enabled={hostEnabled ? 'true' : 'false'}
                  data-host-state={hostStatus?.state ?? 'host_offline'}
                >
                  <div className="session-card__meta-row">
                    <div className="host-card__identity">
                      <span className={`status-dot status-dot--${dotTone}`} />
                      <span className="card__title">{host.hostName}</span>
                    </div>
                    <div className="host-card__badges">
                      {pendingCount > 0 && (
                        <span
                          className="pill pill--danger"
                          data-testid={`host-pending-badge-${host.hostId}`}
                        >
                          {t('hosts.pendingBadge', { count: pendingCount })}
                        </span>
                      )}
                      {isActive && (
                        <span className="kind-tag kind-tag--acp">{t('hosts.activeBadge')}</span>
                      )}
                      {!hostEnabled && (
                        <span className="pill pill--neutral">{t('hosts.disabledBadge')}</span>
                      )}
                      <span className="meta-text">
                        {effectivePermission === 'control' ? t('perm.control') : t('perm.readonly')}
                      </span>
                    </div>
                  </div>

                  <div className="meta-text">
                    {statusLabel} · {activeTransportLabel} ·{' '}
                    {formatTimestamp(host.lastConnectedAt ?? host.pairedAt)}
                  </div>

                  {/* Per-Host Concurrent Connection Enable Toggle (R6) */}
                  {onToggleHostEnabled && (
                    <div className="host-enable-row">
                      <div className="host-enable-row__text">
                        <span className="host-enable-row__label">{t('hosts.enabledToggle')}</span>
                        <span className="meta-text">{t('hosts.enabledHint')}</span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={hostEnabled}
                        aria-label={t('hosts.enabledToggle')}
                        disabled={togglingHostId === host.hostId}
                        className={`toggle-switch ${hostEnabled ? 'is-on' : ''}`}
                        onClick={() => void handleToggleEnabled(host)}
                        data-testid={`host-enabled-toggle-${host.hostId}`}
                      >
                        <span className="toggle-switch__thumb" />
                      </button>
                    </div>
                  )}

                  <details className="local-alert-settings" data-testid={'notif-settings-' + host.hostId}>
                    <summary>{t('notif.settings')}</summary>
                    {notificationKinds.map((kind) => (
                      <label key={kind}>
                        <input type="checkbox" defaultChecked={notificationEnabled(host.hostId, kind)}
                          onChange={(event) => setNotificationEnabled(host.hostId, kind, event.currentTarget.checked)}
                          data-testid={'notif-setting-' + host.hostId + '-' + kind} />
                        {t(`notif.${kind}`)}
                      </label>
                    ))}
                  </details>

                  {/* Offline Push Coverage Panel (R6, R9) */}
                  <div
                    className="push-status-panel"
                    data-testid={`host-push-panel-${host.hostId}`}
                  >
                    <div className="push-status-panel__head">
                      <span className="push-status-panel__title">
                        <IconBell size={13} />
                        <span>{t('hosts.pushTitle')}</span>
                        {pushState?.data && (
                          <span
                            className={`pill ${
                              enabledPushCount > 0 ? 'pill--ok' : 'pill--neutral'
                            }`}
                          >
                            {enabledPushCount > 0
                              ? t('hosts.pushConfigured', { count: enabledPushCount })
                              : t('hosts.pushUnconfigured')}
                          </span>
                        )}
                      </span>
                      {isConnected && (
                        <button
                          type="button"
                          className="btn btn--xs btn--ghost"
                          disabled={pushState?.loading}
                          onClick={() => void loadPushStatus(host.hostId)}
                          data-testid={`host-push-refresh-${host.hostId}`}
                        >
                          <IconRefresh size={12} />
                          <span>{t('hosts.pushRefresh')}</span>
                        </button>
                      )}
                    </div>

                    {!isConnected ? (
                      <div className="meta-text">{t('hosts.pushOfflineHint')}</div>
                    ) : pushState?.loading && !pushState.data ? (
                      <div className="meta-text">{t('common.loading')}</div>
                    ) : pushState?.unsupported ? (
                      <div
                        className="meta-text"
                        data-testid={`host-push-unsupported-${host.hostId}`}
                      >
                        {t('hosts.pushUnsupportedHost')}
                      </div>
                    ) : pushState?.error ? (
                      <div className="notice-box notice-box--danger">{pushState.error}</div>
                    ) : pushState?.data ? (
                      <>
                        {pushChannels.length === 0 ? (
                          <div
                            className="push-status-panel__empty"
                            data-testid={`host-push-empty-${host.hostId}`}
                          >
                            <div className="meta-text">{t('hosts.pushUnconfiguredHint')}</div>
                          </div>
                        ) : (
                          <>
                            <div className="push-status-panel__mode meta-text">
                              {pushState.data.always_external
                                ? t('hosts.pushAlwaysExternal')
                                : t('hosts.pushOnlyWhenOffline')}
                            </div>

                            {isReadOnlyHost && (
                              <div
                                className="meta-text push-status-panel__readonly"
                                data-testid={`host-push-readonly-${host.hostId}`}
                              >
                                <IconLock size={11} />
                                <span>{t('hosts.pushReadonlyHint')}</span>
                              </div>
                            )}

                            <div className="push-channel-list">
                              {pushChannels.map((ch) => {
                                const testing =
                                  testingChannelKey === `${host.hostId}:${ch.id}`;
                                const statusOk = ch.last_status === 'ok';
                                const hasError = Boolean(ch.last_error);
                                return (
                                  <div
                                    key={ch.id}
                                    className="push-channel-row"
                                    data-testid={`host-push-channel-${host.hostId}-${ch.id}`}
                                  >
                                    <div className="push-channel-row__info">
                                      <div className="push-channel-row__top">
                                        <span className="push-channel-row__name">{ch.name}</span>
                                        <span className="pill pill--neutral">
                                          {ch.kind.toUpperCase()}
                                        </span>
                                        <span
                                          className={`pill ${
                                            ch.enabled ? 'pill--ok' : 'pill--neutral'
                                          }`}
                                        >
                                          {ch.enabled
                                            ? t('hosts.pushEnabled')
                                            : t('hosts.pushDisabled')}
                                        </span>
                                      </div>
                                      <div
                                        className="meta-text mono-wrap"
                                        data-testid={`host-push-target-${host.hostId}-${ch.id}`}
                                      >
                                        {ch.redacted_target}
                                      </div>
                                      <div className="meta-text">
                                        {ch.last_sent_at
                                          ? t('hosts.pushLastSent', {
                                              time: formatTimestamp(ch.last_sent_at),
                                            })
                                          : t('hosts.pushNeverSent')}
                                        {ch.last_status && (
                                          <>
                                            {' · '}
                                            <span
                                              className={
                                                statusOk ? 'push-status-ok' : 'push-status-err'
                                              }
                                            >
                                              {statusOk
                                                ? t('hosts.pushStatusOk')
                                                : t('hosts.pushStatusFailed')}
                                            </span>
                                          </>
                                        )}
                                      </div>
                                      {hasError && (
                                        <div className="meta-text push-status-err">
                                          {ch.last_error}
                                        </div>
                                      )}
                                    </div>
                                    <button
                                      type="button"
                                      className="btn btn--xs btn--secondary"
                                      disabled={
                                        isReadOnlyHost ||
                                        !ch.enabled ||
                                        Boolean(testingChannelKey)
                                      }
                                      onClick={() =>
                                        void handleSendTestPush(host.hostId, ch.id, ch.name)
                                      }
                                      data-testid={`host-push-test-${host.hostId}-${ch.id}`}
                                    >
                                      <IconSend size={11} />
                                      <span>
                                        {testing ? t('hosts.pushTesting') : t('hosts.pushTestBtn')}
                                      </span>
                                    </button>
                                  </div>
                                );
                              })}
                            </div>

                            {testFeedback && (
                              <div
                                className={`notice-box ${
                                  testFeedback.ok ? 'notice-box--accent' : 'notice-box--danger'
                                }`}
                                data-testid={`host-push-feedback-${host.hostId}`}
                              >
                                {testFeedback.message}
                              </div>
                            )}
                          </>
                        )}

                        <div className="push-status-panel__foot meta-text">
                          <IconLock size={11} />
                          <span>{t('hosts.pushSecurityNote')}</span>
                        </div>
                      </>
                    ) : null}
                  </div>

                  {/* R9 Self-Hosted Web Push (VAPID) Subscription Panel */}
                  <div
                    className="push-status-panel webpush-panel"
                    data-testid={`host-webpush-panel-${host.hostId}`}
                  >
                    <div className="push-status-panel__head">
                      <span className="push-status-panel__title">
                        <IconBell size={13} />
                        <span>{t('hosts.webPushTitle')}</span>
                        {webPushState?.data && (
                          <span
                            className={`pill ${
                              webPushState.data.subscribed ? 'pill--ok' : 'pill--neutral'
                            }`}
                            data-testid={`host-webpush-badge-${host.hostId}`}
                          >
                            {webPushState.data.subscribed
                              ? t('hosts.webPushSubscribed', {
                                  count: Math.max(1, webPushState.data.subscription_count),
                                })
                              : t('hosts.webPushNotSubscribed')}
                          </span>
                        )}
                      </span>
                    </div>

                    {!webPushSupport.supported ? (
                      <div
                        className="notice-box notice-box--info"
                        data-testid={`host-webpush-https-hint-${host.hostId}`}
                      >
                        {webPushSupport.reason === 'insecure_http'
                          ? t('hosts.webPushHttpsRequired')
                          : t('hosts.webPushUnsupportedBrowser')}
                      </div>
                    ) : !isConnected ? (
                      <div className="meta-text">{t('hosts.pushOfflineHint')}</div>
                    ) : webPushState?.unsupported ? (
                      <div
                        className="meta-text"
                        data-testid={`host-webpush-unsupported-${host.hostId}`}
                      >
                        {t('hosts.pushUnsupportedHost')}
                      </div>
                    ) : webPushState?.loading && !webPushState.data ? (
                      <div className="meta-text">{t('common.loading')}</div>
                    ) : webPushState?.data ? (
                      <>
                        {!webPushState.data.enabled || !webPushState.data.vapid_public_key ? (
                          <div className="meta-text">{t('hosts.webPushHostDisabled')}</div>
                        ) : (
                          <div className="action-row">
                            <button
                              type="button"
                              className={`btn btn--xs ${
                                webPushState.data.subscribed ? 'btn--secondary' : 'btn--primary'
                              }`}
                              disabled={
                                isReadOnlyHost ||
                                webPushBusyHostId === host.hostId
                              }
                              onClick={() => void handleToggleWebPush(host)}
                              data-testid={`host-webpush-toggle-${host.hostId}`}
                            >
                              {isReadOnlyHost && <IconLock size={11} />}
                              <span>
                                {webPushBusyHostId === host.hostId
                                  ? t('hosts.webPushWorking')
                                  : webPushState.data.subscribed
                                    ? t('hosts.webPushDisableBtn')
                                    : t('hosts.webPushEnableBtn')}
                              </span>
                            </button>
                          </div>
                        )}
                        {webPushState.error && (
                          <div className="notice-box notice-box--danger">{webPushState.error}</div>
                        )}
                        <div className="meta-text">{t('hosts.webPushPrivacyHint')}</div>
                      </>
                    ) : null}
                  </div>

                  {/* Collapsible Connection Details & Diagnostics (R5, ADR-5) */}
                  <div className="host-diag">
                    <button
                      type="button"
                      className="host-diag__toggle"
                      aria-expanded={diagOpen}
                      onClick={() => toggleDiag(host.hostId)}
                      data-testid={`host-diag-toggle-${host.hostId}`}
                    >
                      <span>{t('hosts.diagnosticsTitle')}</span>
                      <span>{diagOpen ? '▾' : '▸'}</span>
                    </button>

                    {diagOpen && (
                      <div
                        className="host-diag__body"
                        data-testid={`host-diag-body-${host.hostId}`}
                      >
                        <div className="kv-line mono-wrap">
                          {t('hosts.fingerprint')}: {host.hostFingerprint}
                        </div>

                        {host.endpoints.length > 0 && (
                          <div className="route-list">
                            <div className="card__label">{t('hosts.routesTitle')}</div>
                            {host.endpoints.map((ep, idx) => (
                              <div key={`${ep.kind}-${idx}`} className="route-row">
                                <span className="pill pill--neutral">{ep.kind.toUpperCase()}</span>
                                <span className="meta-text mono-wrap">{ep.url}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        {routeAttempts.length > 0 && (
                          <div className="route-list">
                            <div className="card__label">{t('hosts.attemptsTitle')}</div>
                            {routeAttempts.map((attempt, idx) => {
                              const outcomeKey = normalizeRouteOutcome(attempt.outcome);
                              return (
                                <div key={idx} className="route-row">
                                  <span
                                    className={`pill ${
                                      outcomeKey === 'connected'
                                        ? 'pill--ok'
                                        : outcomeKey === 'host_offline'
                                          ? 'pill--danger'
                                          : 'pill--warning'
                                    }`}
                                  >
                                    {attempt.kind.toUpperCase()} ·{' '}
                                    {t(`hosts.routeOutcome.${outcomeKey}`)}
                                  </span>
                                  {attempt.detail && (
                                    <span className="meta-text">{attempt.detail}</span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="action-row">
                    {!isActive ? (
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        onClick={() => onSelectHost(host.hostId)}
                        data-testid={`switch-host-btn-${host.hostId}`}
                      >
                        {t('hosts.switchBtn')}
                      </button>
                    ) : isConnected ? (
                      <button
                        type="button"
                        className="btn btn--sm btn--secondary"
                        onClick={() =>
                          onDisconnectHost ? void onDisconnectHost(host.hostId) : onDisconnect()
                        }
                      >
                        {t('hosts.disconnectBtn')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        disabled={!hostEnabled}
                        onClick={() =>
                          onConnectHost ? void onConnectHost(host.hostId) : onConnect()
                        }
                      >
                        {t('hosts.connectBtn')}
                      </button>
                    )}

                    {onUpdateHostEndpoints && (
                      <button
                        type="button"
                        className="btn btn--sm btn--secondary"
                        onClick={() => handleOpenRouteEditor(host)}
                        data-testid={`edit-host-routes-btn-${host.hostId}`}
                      >
                        <IconEdit size={13} />
                        <span>{t('hosts.editRoutesBtn')}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn--sm btn--danger-outline"
                      onClick={() => setConfirmRemoveHost(host)}
                      data-testid={`remove-host-btn-${host.hostId}`}
                    >
                      {t('hosts.removeBtn')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Device Identity, Theme & Language */}
      <section className="section">
        <div className="section__header">
          <h2 className="section__title">{t('hosts.deviceTitle')}</h2>
        </div>
        <div className="card settings-group">
          {identity && (
            <>
              <div className="settings-row settings-row--stacked">
                <span className="field__label">{t('hosts.deviceName')}</span>
                <div className="inline-input-row">
                  <input
                    type="text"
                    className="field__input"
                    value={deviceNameDraft}
                    onChange={(e) => setDeviceNameDraft(e.target.value)}
                    aria-label={t('hosts.deviceName')}
                    data-testid="hosts-device-name-input"
                  />
                  <button
                    type="button"
                    className="btn btn--sm btn--secondary"
                    disabled={savingName || !deviceNameDraft.trim()}
                    onClick={() => void handleSaveName()}
                    data-testid="hosts-device-name-save"
                  >
                    {t('common.save')}
                  </button>
                </div>
              </div>
              <div className="settings-row settings-row--stacked">
                <span className="field__label">{t('hosts.fingerprint')}</span>
                <div className="kv-line mono-wrap">{identity.fingerprint}</div>
              </div>
            </>
          )}

          <div className="settings-row">
            <span className="settings-row__label">{t('common.theme')}</span>
            <div className="segmented segmented--inline" data-testid="theme-selector">
              <button
                type="button"
                className={`segmented__btn ${themePreference === 'system' ? 'is-active' : ''}`}
                onClick={() => setThemePreference('system')}
                data-testid="theme-system-btn"
              >
                {t('theme.system')}
              </button>
              <button
                type="button"
                className={`segmented__btn ${themePreference === 'light' ? 'is-active' : ''}`}
                onClick={() => setThemePreference('light')}
                data-testid="theme-light-btn"
              >
                {t('theme.light')}
              </button>
              <button
                type="button"
                className={`segmented__btn ${themePreference === 'dark' ? 'is-active' : ''}`}
                onClick={() => setThemePreference('dark')}
                data-testid="theme-dark-btn"
              >
                {t('theme.dark')}
              </button>
            </div>
          </div>

          <div className="settings-row">
            <span className="settings-row__label">{t('common.language')}</span>
            <div className="segmented segmented--inline">
              <button
                type="button"
                className={`segmented__btn ${locale === 'zh' ? 'is-active' : ''}`}
                onClick={() => setLocale('zh')}
                data-testid="lang-zh-btn"
              >
                中文
              </button>
              <button
                type="button"
                className={`segmented__btn ${locale === 'en' ? 'is-active' : ''}`}
                onClick={() => setLocale('en')}
                data-testid="lang-en-btn"
              >
                English
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Security Boundary Summary */}
      <section className="section">
        <div className="card card--subtle">
          <div className="card__label card__label--icon">
            <IconLock size={13} /> {t('hosts.securityTitle')}
          </div>
          <p className="meta-text" style={{ margin: 0 }}>
            {t('hosts.securityBody')}
          </p>
        </div>
      </section>

      {/* Host Endpoint / Route Editor Sheet (R6) */}
      <MobileSheet
        open={Boolean(editingRoutesHost)}
        onClose={() => {
          if (!savingRoutes) setEditingRoutesHost(null);
        }}
        dismissible={!savingRoutes}
        tall
        testId="host-routes-sheet"
      >
        <div className="sheet__header">
          <div className="sheet__title-group">
            <h3 className="sheet__title">{t('hosts.editRoutesTitle')}</h3>
            {editingRoutesHost && (
              <span className="meta-text">{editingRoutesHost.hostName}</span>
            )}
          </div>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => setEditingRoutesHost(null)}
            disabled={savingRoutes}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          <p className="meta-text" style={{ margin: 0 }}>
            {t('hosts.editRoutesDesc')}
          </p>

          {/* R8 Origin Inference & Tailscale HTTPS Setup Guidance */}
          <div className="notice-box notice-box--info route-guidance-box" data-testid="host-routes-guidance">
            <div className="card__label">{t('hosts.routeGuidanceTitle')}</div>
            <div className="meta-text">{t('hosts.routeTailscaleTip')}</div>
            {currentOriginSuggestion && (
              <button
                type="button"
                className="btn btn--xs btn--secondary"
                disabled={savingRoutes}
                onClick={() => {
                  setRouteDrafts((prev) => {
                    if (prev.some((row) => row.url.trim() === currentOriginSuggestion.url)) {
                      return prev;
                    }
                    return [
                      {
                        key: `ep-origin-${Date.now()}`,
                        kind: currentOriginSuggestion.kind,
                        url: currentOriginSuggestion.url,
                      },
                      ...prev,
                    ];
                  });
                  setRouteError(null);
                }}
                data-testid="host-routes-use-origin-btn"
              >
                {t('hosts.routeUseOriginBtn', { url: currentOriginSuggestion.url })}
              </button>
            )}
          </div>

          <div className="route-editor-list" data-testid="host-routes-list">
            {routeDrafts.map((row, idx) => (
              <div
                key={row.key}
                className="route-editor-row"
                data-testid={`route-editor-row-${idx}`}
              >
                <div className="route-editor-row__top">
                  <div className="route-kind-pills" role="group" aria-label={t('hosts.routeKindLabel')}>
                    {TRANSPORT_KIND_OPTIONS.map((kind) => {
                      const relayUnavailable =
                        kind === 'relay' && !editingRoutesHost?.relayRoomId;
                      return (
                        <button
                          key={kind}
                          type="button"
                          disabled={relayUnavailable || savingRoutes}
                          className={`route-kind-pill ${row.kind === kind ? 'is-active' : ''}`}
                          onClick={() => {
                            setRouteDrafts((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, kind } : item)),
                            );
                            setRouteError(null);
                          }}
                          data-testid={`route-kind-${idx}-${kind}`}
                        >
                          {kind.toUpperCase()}
                        </button>
                      );
                    })}
                  </div>
                  <div className="route-editor-row__order">
                    <button
                      type="button"
                      className="icon-btn icon-btn--xs"
                      disabled={idx === 0 || savingRoutes}
                      aria-label={t('hosts.routeMoveUp')}
                      onClick={() => handleMoveRouteDraft(idx, -1)}
                      data-testid={`route-up-${idx}`}
                    >
                      <IconArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--xs"
                      disabled={idx === routeDrafts.length - 1 || savingRoutes}
                      aria-label={t('hosts.routeMoveDown')}
                      onClick={() => handleMoveRouteDraft(idx, 1)}
                      data-testid={`route-down-${idx}`}
                    >
                      <IconArrowDown size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--xs"
                      disabled={routeDrafts.length <= 1 || savingRoutes}
                      aria-label={t('hosts.routeRemove')}
                      onClick={() => {
                        setRouteDrafts((prev) => prev.filter((_, i) => i !== idx));
                        setRouteError(null);
                      }}
                      data-testid={`route-remove-${idx}`}
                    >
                      <IconTrash size={13} />
                    </button>
                  </div>
                </div>
                <input
                  type="url"
                  className="field__input mono-wrap"
                  value={row.url}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    setRouteDrafts((prev) =>
                      prev.map((item, i) => (i === idx ? { ...item, url: nextUrl } : item)),
                    );
                    setRouteError(null);
                  }}
                  placeholder={t('hosts.routeUrlPlaceholder')}
                  aria-label={t('hosts.routeUrlLabel')}
                  disabled={savingRoutes}
                  data-testid={`route-url-input-${idx}`}
                />
              </div>
            ))}
          </div>

          <button
            type="button"
            className="btn btn--sm btn--secondary"
            onClick={handleAddRouteDraft}
            disabled={savingRoutes}
            data-testid="host-routes-add-btn"
          >
            <IconPlus size={14} />
            <span>{t('hosts.addRouteBtn')}</span>
          </button>

          {routeError && (
            <div
              className="notice-box notice-box--danger"
              role="alert"
              data-testid="host-routes-error"
            >
              {routeError}
            </div>
          )}
        </div>
        <div className="sheet__footer">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => setEditingRoutesHost(null)}
            disabled={savingRoutes}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void handleSaveRoutes()}
            disabled={savingRoutes}
            data-testid="host-routes-save-btn"
          >
            {savingRoutes ? t('common.loading') : t('common.save')}
          </button>
        </div>
      </MobileSheet>

      <MobileSheet
        open={Boolean(confirmRemoveHost)}
        onClose={() => setConfirmRemoveHost(null)}
        role="alertdialog"
      >
        <div className="sheet__header">
          <h3 className="sheet__title">{t('hosts.removeBtn')}</h3>
        </div>
        <div className="sheet__body">
          <p className="body-text">
            {confirmRemoveHost
              ? t('hosts.removeConfirm', { name: confirmRemoveHost.hostName })
              : ''}
          </p>
        </div>
        <div className="sheet__footer">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => setConfirmRemoveHost(null)}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => {
              if (!confirmRemoveHost) return;
              const id = confirmRemoveHost.hostId;
              setConfirmRemoveHost(null);
              onRemoveHost(id);
            }}
          >
            {t('common.confirm')}
          </button>
        </div>
      </MobileSheet>
    </div>
  );
}

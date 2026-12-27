import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMobileI18n, type MobileLocale } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import {
  isNativeTauriRuntime,
  localNotificationPermission,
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
  EndpointCandidate,
  HostProfileSummary,
  MobileThemePreference,
  TransportKind,
  WebPushStatusPayload,
} from '../types/companion';
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconPlus,
  IconTrash,
} from './Icons';
import { useMobileTheme } from './MobileThemeProvider';
import { InstallEntry } from './InstallEntry';
import type { PwaInstall } from '../hooks/usePwaInstall';
import styles from './SettingsScreen.module.css';

type SettingsScreenProps = {
  pwaInstall: PwaInstall;
  identity: DeviceIdentitySummary | null;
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
  onRemoveHost: (hostId: string) => Promise<void> | void;
  onOpenPair: () => void;
  onUpdateDeviceName: (name: string) => Promise<void>;
  onNotificationChange: () => Promise<void>;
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

export function SettingsScreen({
  pwaInstall,
  identity,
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
  onRemoveHost,
  onOpenPair,
  onUpdateDeviceName,
  onNotificationChange,
  onToast,
}: SettingsScreenProps) {
  const { t, locale, setLocale } = useMobileI18n();
  const { themePreference, setThemePreference } = useMobileTheme();

  useBackHandler(BACK_PRIORITY.TAB, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: 'settings-screen' });

  const [expandedHostId, setExpandedHostId] = useState<string | null>(null);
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
  useEffect(() => {
    const refresh = () => {
      void localNotificationPermission().then(setPermission).catch(() => setPermission(null));
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  // Web Push state for active host (when connected in PWA browser)
  const nativeTauri = useMemo(() => isNativeTauriRuntime(), []);
  const webPushSupport = useMemo(
    () => evaluateWebPushContextSupport({ isNativeApp: nativeTauri }),
    [nativeTauri],
  );
  const [webPush, setWebPush] = useState<WebPushStatusPayload | null>(null);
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

  useEffect(() => {
    if (!activeHost || nativeTauri || !webPushSupport.supported) {
      setWebPush(null);
      return;
    }
    const st = getStatus(activeHost);
    if (st?.state !== 'connected') {
      setWebPush(null);
      return;
    }
    let cancelled = false;
    remoteRpc
      .webPushStatus(activeHost.hostId)
      .then((res) => {
        if (!cancelled) setWebPush(res);
      })
      .catch(() => {
        if (!cancelled) setWebPush(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeHost, nativeTauri, webPushSupport.supported, getStatus]);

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
                        </div>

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

              {webPush && webPush.supported && (
                <div className={styles.settingRow}>
                  <span className={styles.rowLabel}>{t('settings.webPush')}</span>
                  <button
                    type="button"
                    className={`${styles.pillBtn} ${webPush.subscribed ? styles.pillBtnPrimary : ''}`}
                    disabled={webPushBusy || (!webPush.subscribed && !webPush.vapid_public_key)}
                    onClick={() => void handleToggleWebPush()}
                  >
                    {webPush.subscribed ? t('settings.webPushOn') : t('settings.webPushOff')}
                  </button>
                </div>
              )}
            </div>
          </section>
        )}

        {/* Group 4: This Device */}
        {identity && (
          <section className={styles.group}>
            <div className={styles.groupTitle}>{t('settings.device')}</div>
            <div className={styles.card}>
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
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

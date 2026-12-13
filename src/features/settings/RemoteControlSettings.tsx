import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button, IconButton, Segmented, Switch } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { mobileRemote, nativeAvailable } from '../../lib/native';
import type { Tone } from '../../lib/statusTone';
import {
  CONFIGURABLE_NOTIFY_EVENTS,
  type AuditEventKind,
  type AuditOutcome,
  type DevicePermission,
  type DevicePlatform,
  type IssuedPairingTicket,
  type MobileRemoteConfigUpdate,
  type MobileRemoteStatus,
  type NotifyChannelDraft,
  type NotifyChannelKind,
  type NotifyChannelRecord,
  type NotifyEventType,
  type PairedDeviceRecord,
  type RelayBridgeState,
  type RemoteAuditEntry,
  type TransportKind,
} from '../../types/mobileRemote';
import { SettingsSubView } from './SettingsLayout';
import styles from './RemoteControlSettings.module.css';

type SubViewState =
  | { kind: 'main' }
  | { kind: 'pair' }
  | { kind: 'audit' }
  | { kind: 'channel'; editing: NotifyChannelRecord | null };

type BannerState = { tone: 'success' | 'error' | 'warning'; text: string } | null;

type ChannelFormState = {
  channelId: string | null;
  kind: NotifyChannelKind;
  name: string;
  endpointUrl: string;
  credential: string;
  clearCredential: boolean;
  hasCredential: boolean;
  enabled: boolean;
  events: Exclude<NotifyEventType, 'test'>[];
};

function readErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  return fallback;
}

function formatUnixSeconds(unixSecs: number | null | undefined, locale: string): string {
  if (!unixSecs || unixSecs <= 0) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(unixSecs * 1000));
  } catch {
    return new Date(unixSecs * 1000).toLocaleString();
  }
}

function formatCountdown(remainingSecs: number): string {
  const clamped = Math.max(0, Math.floor(remainingSecs));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function relayBadgeTone(state: RelayBridgeState): Tone {
  switch (state) {
    case 'connected': return 'success';
    case 'connecting': return 'info';
    case 'error': return 'danger';
    default: return 'neutral';
  }
}

function auditOutcomeTone(outcome: AuditOutcome): Tone {
  switch (outcome) {
    case 'allowed': return 'success';
    case 'denied': return 'danger';
    default: return 'warning';
  }
}

function initialChannelForm(existing: NotifyChannelRecord | null): ChannelFormState {
  if (!existing) {
    return {
      channelId: null,
      kind: 'webhook',
      name: '',
      endpointUrl: '',
      credential: '',
      clearCredential: false,
      hasCredential: false,
      enabled: true,
      events: [...CONFIGURABLE_NOTIFY_EVENTS],
    };
  }
  const filtered = existing.events.filter(
    (event): event is Exclude<NotifyEventType, 'test'> => event !== 'test',
  );
  return {
    channelId: existing.channelId,
    kind: existing.kind,
    name: existing.name,
    endpointUrl: existing.endpointUrl,
    credential: '',
    clearCredential: false,
    hasCredential: existing.hasCredential,
    enabled: existing.enabled,
    events: filtered.length > 0 ? filtered : [...CONFIGURABLE_NOTIFY_EVENTS],
  };
}

export function RemoteControlSettings() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language.startsWith('en') ? 'en-US' : 'zh-CN';
  const hostNameId = useId();
  const bindPortId = useId();
  const tunnelUrlId = useId();
  const relayUrlId = useId();
  const relayRoomId = useId();
  const relayTokenId = useId();

  const [status, setStatus] = useState<MobileRemoteStatus | null>(null);
  const [devices, setDevices] = useState<PairedDeviceRecord[]>([]);
  const [channels, setChannels] = useState<NotifyChannelRecord[]>([]);
  const [loading, setLoading] = useState(nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [banner, setBanner] = useState<BannerState>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [subView, setSubView] = useState<SubViewState>({ kind: 'main' });

  // Editable host / network form states synced from status.config
  const [hostNameDraft, setHostNameDraft] = useState('');
  const [bindPortDraft, setBindPortDraft] = useState('37219');
  const [bindPortError, setBindPortError] = useState('');
  const [tunnelUrlDraft, setTunnelUrlDraft] = useState('');
  const [relayUrlDraft, setRelayUrlDraft] = useState('');
  const [relayRoomDraft, setRelayRoomDraft] = useState('');
  const [relayTokenDraft, setRelayTokenDraft] = useState('');

  // Pairing sub-view state
  const [ticket, setTicket] = useState<IssuedPairingTicket | null>(null);
  const [pairLoading, setPairLoading] = useState(false);
  const [pairError, setPairError] = useState('');
  const [pairCopied, setPairCopied] = useState(false);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));

  // Channel editor sub-view state
  const [channelForm, setChannelForm] = useState<ChannelFormState>(() => initialChannelForm(null));
  const [channelFormError, setChannelFormError] = useState('');
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);

  // Audit sub-view state
  const [auditEntries, setAuditEntries] = useState<RemoteAuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const syncDraftsFromStatus = useCallback((next: MobileRemoteStatus) => {
    setHostNameDraft(next.config.hostName);
    setBindPortDraft(String(next.config.bindPort));
    setBindPortError('');
    setTunnelUrlDraft(next.config.tunnelUrl);
    setRelayUrlDraft(next.config.relayUrl);
    setRelayRoomDraft(next.config.relayRoomId);
    setRelayTokenDraft('');
  }, []);

  const reloadAll = useCallback(async () => {
    if (!nativeAvailable) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [nextStatus, nextDevices, nextChannels] = await Promise.all([
        mobileRemote.status(),
        mobileRemote.listDevices(false),
        mobileRemote.listNotifyChannels(),
      ]);
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      setDevices(Array.isArray(nextDevices) ? nextDevices : []);
      setChannels(Array.isArray(nextChannels) ? nextChannels : []);
      syncDraftsFromStatus(nextStatus);
      setLoadError('');
    } catch (error) {
      if (mountedRef.current) {
        setLoadError(readErrorMessage(error, t('settings.mobileRemote.loadFailed')));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [syncDraftsFromStatus, t]);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  // Countdown tick while pairing sub-view is open
  useEffect(() => {
    if (subView.kind !== 'pair' || !ticket) return;
    setNowSecs(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(() => {
      setNowSecs(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [subView.kind, ticket]);

  const activeDeviceMap = useMemo(() => {
    const map = new Map<string, TransportKind>();
    for (const conn of status?.activeConnections ?? []) {
      map.set(conn.deviceId, conn.transport);
    }
    return map;
  }, [status?.activeConnections]);

  const platformLabel = useCallback((platform: DevicePlatform): string => {
    switch (platform) {
      case 'ios': return t('settings.mobileRemote.platformIos');
      case 'android': return t('settings.mobileRemote.platformAndroid');
      case 'desktop': return t('settings.mobileRemote.platformDesktop');
      default: return t('settings.mobileRemote.platformUnknown');
    }
  }, [t]);

  const transportLabel = useCallback((transport: TransportKind): string => {
    switch (transport) {
      case 'lan': return t('settings.mobileRemote.transportLan');
      case 'tailscale': return t('settings.mobileRemote.transportTailscale');
      case 'tunnel': return t('settings.mobileRemote.transportTunnel');
      case 'relay': return t('settings.mobileRemote.transportRelay');
    }
  }, [t]);

  const relayStateLabel = useCallback((state: RelayBridgeState): string => {
    switch (state) {
      case 'connected': return t('settings.mobileRemote.relayStateConnected');
      case 'connecting': return t('settings.mobileRemote.relayStateConnecting');
      case 'error': return t('settings.mobileRemote.relayStateError');
      default: return t('settings.mobileRemote.relayStateDisabled');
    }
  }, [t]);

  const notifyKindLabel = useCallback((kind: NotifyChannelKind): string => {
    switch (kind) {
      case 'ntfy': return t('settings.mobileRemote.notifyKindNtfy');
      case 'bark': return t('settings.mobileRemote.notifyKindBark');
      default: return t('settings.mobileRemote.notifyKindWebhook');
    }
  }, [t]);

  const notifyEventLabel = useCallback((event: NotifyEventType): string => {
    switch (event) {
      case 'approval': return t('settings.mobileRemote.notifyEventApproval');
      case 'answer': return t('settings.mobileRemote.notifyEventAnswer');
      case 'secret_desktop_only': return t('settings.mobileRemote.notifyEventSecretDesktopOnly');
      case 'completed': return t('settings.mobileRemote.notifyEventCompleted');
      case 'failure': return t('settings.mobileRemote.notifyEventFailure');
      case 'test': return t('settings.mobileRemote.notifyEventTest');
    }
  }, [t]);

  const auditKindLabel = useCallback((kind: AuditEventKind): string => {
    switch (kind) {
      case 'paired': return t('settings.mobileRemote.auditKindPaired');
      case 'pair_rejected': return t('settings.mobileRemote.auditKindPairRejected');
      case 'connected': return t('settings.mobileRemote.auditKindConnected');
      case 'disconnected': return t('settings.mobileRemote.auditKindDisconnected');
      case 'permission_changed': return t('settings.mobileRemote.auditKindPermissionChanged');
      case 'revoked': return t('settings.mobileRemote.auditKindRevoked');
      case 'approval_submitted': return t('settings.mobileRemote.auditKindApprovalSubmitted');
      case 'checkpoint_reverted': return t('settings.mobileRemote.auditKindCheckpointReverted');
      case 'high_risk_action': return t('settings.mobileRemote.auditKindHighRiskAction');
      case 'forbidden_rejected': return t('settings.mobileRemote.auditKindForbiddenRejected');
    }
  }, [t]);

  const auditOutcomeLabel = useCallback((outcome: AuditOutcome): string => {
    switch (outcome) {
      case 'allowed': return t('settings.mobileRemote.auditOutcomeAllowed');
      case 'denied': return t('settings.mobileRemote.auditOutcomeDenied');
      default: return t('settings.mobileRemote.auditOutcomeFailed');
    }
  }, [t]);

  const applyConfigUpdate = useCallback(async (key: string, update: MobileRemoteConfigUpdate, successMessage: string) => {
    setSavingKey(key);
    setBanner(null);
    try {
      const next = await mobileRemote.updateConfig(update);
      if (!mountedRef.current) return;
      setStatus(next);
      syncDraftsFromStatus(next);
      setBanner({ tone: 'success', text: successMessage });
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readErrorMessage(error, t('settings.mobileRemote.saveFailed')) });
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  }, [syncDraftsFromStatus, t]);

  const handleSaveHost = (event: FormEvent) => {
    event.preventDefault();
    const parsedPort = Number(bindPortDraft);
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      setBindPortError(t('settings.mobileRemote.bindPortInvalid'));
      return;
    }
    setBindPortError('');
    void applyConfigUpdate(
      'host',
      {
        hostName: hostNameDraft.trim(),
        bindPort: parsedPort,
      },
      t('settings.mobileRemote.hostSaved'),
    );
  };

  const handleSaveNetwork = (event: FormEvent) => {
    event.preventDefault();
    const update: MobileRemoteConfigUpdate = {
      tunnelUrl: tunnelUrlDraft.trim(),
      relayUrl: relayUrlDraft.trim(),
      relayRoomId: relayRoomDraft.trim(),
    };
    if (relayTokenDraft.trim()) {
      update.relayToken = relayTokenDraft.trim();
    }
    void applyConfigUpdate('network', update, t('settings.mobileRemote.networkSaved'));
  };

  const handleClearRelayToken = () => {
    void applyConfigUpdate('relay-clear', { relayToken: '' }, t('settings.mobileRemote.networkSaved'));
  };

  const issueTicket = useCallback(async () => {
    setPairLoading(true);
    setPairError('');
    setPairCopied(false);
    try {
      const next = await mobileRemote.issuePairingTicket();
      if (!mountedRef.current) return;
      setTicket(next);
      setNowSecs(Math.floor(Date.now() / 1000));
    } catch (error) {
      if (mountedRef.current) {
        setPairError(readErrorMessage(error, t('settings.mobileRemote.pairError')));
      }
    } finally {
      if (mountedRef.current) setPairLoading(false);
    }
  }, [t]);

  const openPairSubView = () => {
    setTicket(null);
    setSubView({ kind: 'pair' });
    void issueTicket();
  };

  const copyPairingCode = async () => {
    if (!ticket) return;
    try {
      await navigator.clipboard.writeText(ticket.uri);
      if (mountedRef.current) setPairCopied(true);
    } catch {
      // Fallback for non-clipboard contexts; code remains user-selectable.
    }
  };

  const handleDevicePermissionChange = async (device: PairedDeviceRecord, permission: DevicePermission) => {
    if (device.permission === permission) return;
    setSavingKey(`perm:${device.deviceId}`);
    setBanner(null);
    try {
      const updated = await mobileRemote.setDevicePermission(device.deviceId, permission);
      if (!mountedRef.current) return;
      setDevices((current) => current.map((item) => (item.deviceId === updated.deviceId ? updated : item)));
      const permLabel = permission === 'control'
        ? t('settings.mobileRemote.permissionControl')
        : t('settings.mobileRemote.permissionReadonly');
      setBanner({
        tone: 'success',
        text: t('settings.mobileRemote.permissionSaved', { name: device.name, permission: permLabel }),
      });
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readErrorMessage(error, t('settings.mobileRemote.permissionSaveFailed')) });
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const handleRevokeDevice = async (device: PairedDeviceRecord) => {
    const confirmed = await confirmAction(
      t('settings.mobileRemote.revokeMessage'),
      () => true,
      {
        title: t('settings.mobileRemote.revokeTitle', { name: device.name }),
        confirmLabel: t('settings.mobileRemote.revokeConfirm'),
        destructive: true,
      },
    );
    if (!confirmed) return;
    setSavingKey(`revoke:${device.deviceId}`);
    setBanner(null);
    try {
      await mobileRemote.revokeDevice(device.deviceId);
      if (!mountedRef.current) return;
      setDevices((current) => current.filter((item) => item.deviceId !== device.deviceId));
      const nextStatus = await mobileRemote.status().catch(() => null);
      if (mountedRef.current && nextStatus) setStatus(nextStatus);
      setBanner({ tone: 'success', text: t('settings.mobileRemote.revokedNotice', { name: device.name }) });
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readErrorMessage(error, t('settings.mobileRemote.revokeFailed')) });
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const openChannelEditor = (existing: NotifyChannelRecord | null) => {
    setChannelForm(initialChannelForm(existing));
    setChannelFormError('');
    setSubView({ kind: 'channel', editing: existing });
  };

  const handleSaveChannel = async (event: FormEvent) => {
    event.preventDefault();
    const name = channelForm.name.trim();
    const endpointUrl = channelForm.endpointUrl.trim();
    if (!name) {
      setChannelFormError(t('settings.mobileRemote.channelValidationName'));
      return;
    }
    if (!/^https?:\/\/\S+/i.test(endpointUrl)) {
      setChannelFormError(t('settings.mobileRemote.channelValidationUrl'));
      return;
    }
    if (channelForm.events.length === 0) {
      setChannelFormError(t('settings.mobileRemote.channelValidationEvents'));
      return;
    }
    setChannelFormError('');
    setSavingKey('channel-save');
    try {
      const draft: NotifyChannelDraft = {
        channelId: channelForm.channelId,
        kind: channelForm.kind,
        name,
        endpointUrl,
        enabled: channelForm.enabled,
        events: channelForm.events,
        ...(channelForm.clearCredential
          ? { credential: '' }
          : channelForm.credential.trim()
            ? { credential: channelForm.credential.trim() }
            : {}),
      };
      const saved = await mobileRemote.saveNotifyChannel(draft);
      if (!mountedRef.current) return;
      setChannels((current) => {
        const exists = current.some((item) => item.channelId === saved.channelId);
        return exists
          ? current.map((item) => (item.channelId === saved.channelId ? saved : item))
          : [...current, saved];
      });
      setSubView({ kind: 'main' });
      setBanner({ tone: 'success', text: t('settings.mobileRemote.channelSaved', { name: saved.name }) });
    } catch (error) {
      if (mountedRef.current) {
        setChannelFormError(readErrorMessage(error, t('settings.mobileRemote.channelSaveFailed')));
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const handleToggleChannelEnabled = async (channel: NotifyChannelRecord, enabled: boolean) => {
    setSavingKey(`channel-toggle:${channel.channelId}`);
    setBanner(null);
    try {
      const saved = await mobileRemote.saveNotifyChannel({
        channelId: channel.channelId,
        kind: channel.kind,
        name: channel.name,
        endpointUrl: channel.endpointUrl,
        enabled,
        events: channel.events,
      });
      if (!mountedRef.current) return;
      setChannels((current) => current.map((item) => (item.channelId === saved.channelId ? saved : item)));
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readErrorMessage(error, t('settings.mobileRemote.channelSaveFailed')) });
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const handleDeleteChannel = async (channel: NotifyChannelRecord) => {
    const confirmed = await confirmAction(
      t('settings.mobileRemote.notifyDeleteMessage'),
      () => true,
      {
        title: t('settings.mobileRemote.notifyDeleteTitle', { name: channel.name }),
        confirmLabel: t('settings.mobileRemote.notifyDeleteConfirm'),
        destructive: true,
      },
    );
    if (!confirmed) return;
    setSavingKey(`channel-delete:${channel.channelId}`);
    setBanner(null);
    try {
      await mobileRemote.deleteNotifyChannel(channel.channelId);
      if (!mountedRef.current) return;
      setChannels((current) => current.filter((item) => item.channelId !== channel.channelId));
      setBanner({ tone: 'success', text: t('settings.mobileRemote.notifyDeleted', { name: channel.name }) });
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readErrorMessage(error, t('settings.mobileRemote.notifyDeleteFailed')) });
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const handleTestChannel = async (channel: NotifyChannelRecord) => {
    setTestingChannelId(channel.channelId);
    setBanner(null);
    try {
      const result = await mobileRemote.testNotifyChannel(channel.channelId);
      if (!mountedRef.current) return;
      const refreshed = await mobileRemote.listNotifyChannels().catch(() => null);
      if (mountedRef.current && Array.isArray(refreshed)) {
        setChannels(refreshed);
      } else if (mountedRef.current) {
        setChannels((current) => current.map((item) => (
          item.channelId === channel.channelId
            ? {
                ...item,
                lastStatus: result.ok ? 'ok' : 'failed',
                lastError: result.error ?? null,
                lastSentAt: result.sentAt,
              }
            : item
        )));
      }
      if (result.ok) {
        setBanner({ tone: 'success', text: t('settings.mobileRemote.notifyTestOk', { name: channel.name }) });
      } else {
        setBanner({
          tone: 'error',
          text: t('settings.mobileRemote.notifyTestFailed', {
            name: channel.name,
            error: result.error || t('settings.mobileRemote.saveFailed'),
          }),
        });
      }
    } catch (error) {
      if (mountedRef.current) {
        setBanner({
          tone: 'error',
          text: t('settings.mobileRemote.notifyTestFailed', {
            name: channel.name,
            error: readErrorMessage(error, t('settings.mobileRemote.saveFailed')),
          }),
        });
      }
    } finally {
      if (mountedRef.current) setTestingChannelId(null);
    }
  };

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    setAuditError('');
    try {
      const entries = await mobileRemote.listAudit(100);
      if (!mountedRef.current) return;
      setAuditEntries(Array.isArray(entries) ? entries : []);
    } catch (error) {
      if (mountedRef.current) {
        setAuditError(readErrorMessage(error, t('settings.mobileRemote.auditLoadFailed')));
      }
    } finally {
      if (mountedRef.current) setAuditLoading(false);
    }
  }, [t]);

  const openAuditSubView = () => {
    setSubView({ kind: 'audit' });
    void loadAudit();
  };

  if (!nativeAvailable) {
    return <EmptyState icon="connections" title={t('settings.categories.nativeOnly')} />;
  }

  // --- Sub-view 1: QR & Text-Code Pairing ---
  if (subView.kind === 'pair') {
    const remainingSecs = ticket ? ticket.expiresAt - nowSecs : 0;
    const expired = !!ticket && remainingSecs <= 0;
    const qrSrc = ticket?.qrSvg
      ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(ticket.qrSvg)}`
      : '';
    return (
      <SettingsSubView
        title={t('settings.mobileRemote.pairViewTitle')}
        hint={t('settings.mobileRemote.pairViewHint')}
        onBack={() => { setSubView({ kind: 'main' }); void reloadAll(); }}
        backDisabled={pairLoading}
      >
        <div className={styles.panel} data-mobile-pair-view="">
          {pairError && (
            <StatusBanner
              tone="error"
              action={<Button variant="secondary" size="sm" onClick={() => void issueTicket()}>{t('settings.mobileRemote.retry')}</Button>}
            >
              {pairError}
            </StatusBanner>
          )}
          {pairLoading && !ticket ? (
            <div className={styles.empty} role="status">
              <strong>{t('settings.mobileRemote.pairLoading')}</strong>
            </div>
          ) : ticket ? (
            <>
              <div className={styles.pairLayout}>
                <div className={styles.qrFrame}>
                  <img
                    className={styles.qrImage}
                    src={qrSrc}
                    alt={t('settings.mobileRemote.pairQrAlt')}
                    width={216}
                    height={216}
                    data-mobile-pair-qr=""
                  />
                </div>
                <div className={styles.pairDetails}>
                  <div className={styles.sectionTitleRow}>
                    <strong>{ticket.hostName}</strong>
                    <Badge tone={expired ? 'danger' : 'info'} dot>
                      {expired
                        ? t('settings.mobileRemote.pairExpired')
                        : t('settings.mobileRemote.pairExpiresIn', { time: formatCountdown(remainingSecs) })}
                    </Badge>
                  </div>
                  <div className={styles.metaBar}>
                    <span className={styles.metaItem}>
                      <span>{t('settings.mobileRemote.hostFingerprintLabel')}:</span>
                      <code>{ticket.hostFingerprint}</code>
                    </span>
                  </div>
                  <div className={styles.pairCodeBox}>
                    <span className={styles.fieldLabel}>{t('settings.mobileRemote.pairTextCodeLabel')}</span>
                    <code className={styles.pairCodeText} data-mobile-pair-uri="">{ticket.uri}</code>
                    <div className={styles.pairActions}>
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<Icon name={pairCopied ? 'check' : 'copy'} size={14} />}
                        onClick={() => void copyPairingCode()}
                      >
                        {pairCopied ? t('settings.mobileRemote.pairCopied') : t('settings.mobileRemote.pairCopyButton')}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={pairLoading}
                        icon={<Icon name="refresh" size={14} />}
                        onClick={() => void issueTicket()}
                      >
                        {t('settings.mobileRemote.pairRegenerateButton')}
                      </Button>
                    </div>
                  </div>
                  <p className={styles.fieldHint}>{t('settings.mobileRemote.pairOneTimeNotice')}</p>
                </div>
              </div>
              {ticket.endpoints.length > 0 && (
                <div className={styles.formCard}>
                  <span className={styles.fieldLabel}>{t('settings.mobileRemote.pairEndpointsTitle')}</span>
                  <ul className={styles.endpointList}>
                    {ticket.endpoints.map((ep, idx) => (
                      <li key={`${ep.kind}-${ep.url}-${idx}`} className={styles.endpointRow}>
                        <Badge tone={ep.kind === 'lan' || ep.kind === 'tailscale' ? 'success' : 'info'}>
                          {transportLabel(ep.kind)}
                        </Badge>
                        <code>{ep.url}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : null}
        </div>
      </SettingsSubView>
    );
  }

  // --- Sub-view 2: Notification Channel Create / Edit ---
  if (subView.kind === 'channel') {
    const isEdit = Boolean(channelForm.channelId);
    const urlPlaceholder = channelForm.kind === 'ntfy'
      ? t('settings.mobileRemote.channelUrlPlaceholderNtfy')
      : channelForm.kind === 'bark'
        ? t('settings.mobileRemote.channelUrlPlaceholderBark')
        : t('settings.mobileRemote.channelUrlPlaceholderWebhook');
    const toggleEvent = (eventType: Exclude<NotifyEventType, 'test'>, checked: boolean) => {
      setChannelForm((prev) => ({
        ...prev,
        events: checked
          ? Array.from(new Set([...prev.events, eventType]))
          : prev.events.filter((item) => item !== eventType),
      }));
    };
    return (
      <SettingsSubView
        title={isEdit ? t('settings.mobileRemote.channelViewEditTitle') : t('settings.mobileRemote.channelViewCreateTitle')}
        hint={t('settings.mobileRemote.channelViewHint')}
        onBack={() => setSubView({ kind: 'main' })}
        backDisabled={savingKey === 'channel-save'}
      >
        <form className={styles.panel} onSubmit={handleSaveChannel} data-mobile-channel-form="">
          {channelFormError && <StatusBanner tone="error">{channelFormError}</StatusBanner>}
          <div className={styles.formCard}>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>{t('settings.mobileRemote.channelKindLabel')}</span>
              <Segmented<NotifyChannelKind>
                label={t('settings.mobileRemote.channelKindLabel')}
                value={channelForm.kind}
                onChange={(kind) => setChannelForm((prev) => ({ ...prev, kind }))}
                options={[
                  { value: 'webhook', label: t('settings.mobileRemote.notifyKindWebhook') },
                  { value: 'ntfy', label: t('settings.mobileRemote.notifyKindNtfy') },
                  { value: 'bark', label: t('settings.mobileRemote.notifyKindBark') },
                ]}
              />
            </div>

            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('settings.mobileRemote.channelNameLabel')}</span>
                <input
                  type="text"
                  value={channelForm.name}
                  placeholder={t('settings.mobileRemote.channelNamePlaceholder')}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    setChannelForm((prev) => ({ ...prev, name: value }));
                  }}
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('settings.mobileRemote.channelUrlLabel')}</span>
                <input
                  type="url"
                  value={channelForm.endpointUrl}
                  placeholder={urlPlaceholder}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    setChannelForm((prev) => ({ ...prev, endpointUrl: value }));
                  }}
                />
              </label>

              <label className={`${styles.field} ${styles.fieldFull}`}>
                <span className={styles.fieldLabel}>{t('settings.mobileRemote.channelCredentialLabel')}</span>
                <input
                  type="password"
                  value={channelForm.credential}
                  disabled={channelForm.clearCredential}
                  placeholder={channelForm.hasCredential
                    ? t('settings.mobileRemote.channelCredentialPlaceholderKeep')
                    : t('settings.mobileRemote.channelCredentialPlaceholderNew')}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    setChannelForm((prev) => ({ ...prev, credential: value }));
                  }}
                />
              </label>
            </div>

            {channelForm.hasCredential && (
              <label className={styles.eventOption}>
                <input
                  type="checkbox"
                  checked={channelForm.clearCredential}
                  onChange={(e) => {
                    const checked = e.currentTarget.checked;
                    setChannelForm((prev) => ({
                      ...prev,
                      clearCredential: checked,
                      credential: checked ? '' : prev.credential,
                    }));
                  }}
                />
                <span>{t('settings.mobileRemote.channelClearCredentialLabel')}</span>
              </label>
            )}

            <div className={styles.field}>
              <span className={styles.fieldLabel}>{t('settings.mobileRemote.channelEventsLabel')}</span>
              <div className={styles.eventGrid}>
                {CONFIGURABLE_NOTIFY_EVENTS.map((eventType) => (
                  <label key={eventType} className={styles.eventOption}>
                    <input
                      type="checkbox"
                      checked={channelForm.events.includes(eventType)}
                      onChange={(e) => toggleEvent(eventType, e.currentTarget.checked)}
                    />
                    <span>{notifyEventLabel(eventType)}</span>
                  </label>
                ))}
              </div>
            </div>

            <Switch
              checked={channelForm.enabled}
              onChange={(enabled) => setChannelForm((prev) => ({ ...prev, enabled }))}
              label={t('settings.mobileRemote.channelEnabledLabel')}
            />
          </div>

          <div className={styles.subFooter}>
            <Button
              type="button"
              variant="secondary"
              disabled={savingKey === 'channel-save'}
              onClick={() => setSubView({ kind: 'main' })}
            >
              {t('settings.mobileRemote.channelCancelButton')}
            </Button>
            <Button type="submit" variant="primary" disabled={savingKey === 'channel-save'}>
              {t('settings.mobileRemote.channelSaveButton')}
            </Button>
          </div>
        </form>
      </SettingsSubView>
    );
  }

  // --- Sub-view 3: Remote Audit Log Viewer ---
  if (subView.kind === 'audit') {
    return (
      <SettingsSubView
        title={t('settings.mobileRemote.auditViewTitle')}
        hint={t('settings.mobileRemote.auditViewHint')}
        onBack={() => setSubView({ kind: 'main' })}
      >
        <div className={styles.panel} data-mobile-audit-view="">
          <div className={styles.sectionActions}>
            <Button
              variant="secondary"
              size="sm"
              disabled={auditLoading}
              icon={<Icon name="refresh" size={14} />}
              onClick={() => void loadAudit()}
            >
              {t('settings.mobileRemote.refresh')}
            </Button>
          </div>
          {auditError && <StatusBanner tone="error">{auditError}</StatusBanner>}
          {auditLoading && auditEntries.length === 0 ? (
            <div className={styles.empty} role="status">
              <strong>{t('settings.mobileRemote.auditLoading')}</strong>
            </div>
          ) : auditEntries.length === 0 ? (
            <div className={styles.empty}>
              <strong>{t('settings.mobileRemote.auditEmptyTitle')}</strong>
              <p>{t('settings.mobileRemote.auditEmptyDetail')}</p>
            </div>
          ) : (
            <ul className={styles.list}>
              {auditEntries.map((entry) => (
                <li key={entry.id} className={styles.listItem} data-audit-kind={entry.event_kind}>
                  <div className={styles.itemMain}>
                    <div className={styles.itemTitleRow}>
                      <strong>{auditKindLabel(entry.event_kind)}</strong>
                      <Badge tone={auditOutcomeTone(entry.outcome)}>{auditOutcomeLabel(entry.outcome)}</Badge>
                      {entry.transport && <Badge tone="neutral">{transportLabel(entry.transport)}</Badge>}
                    </div>
                    <div className={styles.auditMeta}>
                      <span>{formatUnixSeconds(entry.timestamp, locale)}</span>
                      {entry.device_name && <span>{entry.device_name}</span>}
                      {entry.action && <code>{entry.action}</code>}
                      {entry.reason_code && <code>{entry.reason_code}</code>}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingsSubView>
    );
  }

  // --- Main View ---
  if (loading && !status) {
    return (
      <div className={styles.empty} role="status">
        <strong>{t('settings.mobileRemote.loading')}</strong>
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <StatusBanner
        tone="error"
        action={<Button variant="secondary" size="sm" onClick={() => void reloadAll()}>{t('settings.mobileRemote.retry')}</Button>}
      >
        {loadError}
      </StatusBanner>
    );
  }

  if (!status) return null;

  const { config } = status;

  return (
    <div className={styles.panel} data-mobile-remote-settings="">
      {banner && (
        <StatusBanner tone={banner.tone} onDismiss={() => setBanner(null)}>
          {banner.text}
        </StatusBanner>
      )}
      {status.listenError && (
        <StatusBanner tone="error">
          {t('settings.mobileRemote.statusListenError', { error: status.listenError })}
        </StatusBanner>
      )}

      {/* 1. Service & Keep-awake */}
      <section className={styles.section} id="settings-mobile-service">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <div className={styles.sectionTitleRow}>
              <h2>{t('settings.mobileRemote.title')}</h2>
              <Badge tone={status.running ? 'success' : 'neutral'} dot>
                {status.running ? t('settings.mobileRemote.statusRunning') : t('settings.mobileRemote.statusStopped')}
              </Badge>
              <Badge tone="neutral">
                {t('settings.mobileRemote.activeDevicesCount', {
                  active: status.activeDeviceCount,
                  paired: status.pairedDeviceCount,
                })}
              </Badge>
            </div>
            <p>{t('settings.mobileRemote.description')}</p>
          </div>
          <div className={styles.sectionActions}>
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || savingKey !== null}
              icon={<Icon name="refresh" size={14} />}
              onClick={() => void reloadAll()}
            >
              {t('settings.mobileRemote.refresh')}
            </Button>
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.row}>
            <div className={styles.rowCopy}>
              <strong>{t('settings.mobileRemote.enableLabel')}</strong>
              <p>{t('settings.mobileRemote.enableHint')}</p>
            </div>
            <div className={styles.rowControl}>
              <Switch
                aria-label={t('settings.mobileRemote.enableLabel')}
                checked={config.enabled}
                disabled={savingKey !== null}
                onChange={(enabled) => void applyConfigUpdate(
                  'enabled',
                  { enabled },
                  enabled ? t('settings.mobileRemote.enabledSaved') : t('settings.mobileRemote.disabledSaved'),
                )}
              />
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowCopy}>
              <strong>{t('settings.mobileRemote.keepAwakeLabel')}</strong>
              <p>{t('settings.mobileRemote.keepAwakeHint')}</p>
            </div>
            <div className={styles.rowControl}>
              <Switch
                aria-label={t('settings.mobileRemote.keepAwakeLabel')}
                checked={config.keepAwake}
                disabled={savingKey !== null}
                onChange={(keepAwake) => void applyConfigUpdate(
                  'keepAwake',
                  { keepAwake },
                  t('settings.mobileRemote.keepAwakeSaved'),
                )}
              />
            </div>
          </div>
        </div>

        <form className={styles.formCard} onSubmit={handleSaveHost}>
          <div className={styles.formGrid}>
            <label className={styles.field} htmlFor={hostNameId}>
              <span className={styles.fieldLabel}>{t('settings.mobileRemote.hostNameLabel')}</span>
              <input
                id={hostNameId}
                type="text"
                value={hostNameDraft}
                placeholder={t('settings.mobileRemote.hostNamePlaceholder')}
                onChange={(e) => setHostNameDraft(e.currentTarget.value)}
              />
            </label>
            <label className={styles.field} htmlFor={bindPortId}>
              <span className={styles.fieldLabel}>{t('settings.mobileRemote.bindPortLabel')}</span>
              <input
                id={bindPortId}
                type="number"
                min={1024}
                max={65535}
                value={bindPortDraft}
                onChange={(e) => { setBindPortDraft(e.currentTarget.value); setBindPortError(''); }}
              />
              {bindPortError && <span className={styles.fieldError}>{bindPortError}</span>}
            </label>
          </div>
          <div className={styles.metaBar}>
            <span className={styles.metaItem}>
              <span>{t('settings.mobileRemote.hostFingerprintLabel')}:</span>
              <code>{status.hostFingerprint}</code>
            </span>
            {status.listenAddr && (
              <span className={styles.metaItem}>
                <span>{t('settings.mobileRemote.listenAddrLabel')}:</span>
                <code>{status.listenAddr}</code>
              </span>
            )}
          </div>
          <div className={styles.formActions}>
            <Button type="submit" variant="secondary" size="sm" disabled={savingKey !== null}>
              {t('settings.mobileRemote.saveHostButton')}
            </Button>
          </div>
        </form>
      </section>

      {/* 2. Paired Devices & Pairing */}
      <section className={styles.section} id="settings-mobile-devices">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <h3>{t('settings.mobileRemote.devicesTitle')}</h3>
            <p>{t('settings.mobileRemote.devicesDescription')}</p>
          </div>
          <div className={styles.sectionActions}>
            <Button
              variant="primary"
              size="sm"
              disabled={!config.enabled}
              title={!config.enabled ? t('settings.mobileRemote.pairDisabledHint') : undefined}
              icon={<Icon name="plus" size={14} />}
              onClick={openPairSubView}
            >
              {t('settings.mobileRemote.pairNewButton')}
            </Button>
          </div>
        </div>

        {!config.enabled && (
          <p className={styles.fieldHint}>{t('settings.mobileRemote.pairDisabledHint')}</p>
        )}

        {devices.length === 0 ? (
          <div className={styles.empty}>
            <strong>{t('settings.mobileRemote.devicesEmptyTitle')}</strong>
            <p>{t('settings.mobileRemote.devicesEmptyDetail')}</p>
          </div>
        ) : (
          <ul className={styles.list}>
            {devices.map((device) => {
              const liveTransport = activeDeviceMap.get(device.deviceId);
              const isOnline = liveTransport !== undefined;
              const shownTransport = liveTransport ?? device.lastTransport ?? null;
              const deviceBusy = savingKey === `perm:${device.deviceId}` || savingKey === `revoke:${device.deviceId}`;
              return (
                <li key={device.deviceId} className={styles.listItem} data-paired-device={device.deviceId}>
                  <div className={styles.itemMain}>
                    <div className={styles.itemTitleRow}>
                      <strong>{device.name}</strong>
                      <Badge tone={isOnline ? 'success' : 'neutral'} dot={isOnline}>
                        {isOnline ? t('settings.mobileRemote.deviceOnline') : t('settings.mobileRemote.deviceOffline')}
                      </Badge>
                      <Badge tone="neutral">{platformLabel(device.platform)}</Badge>
                      {shownTransport && <Badge tone="info">{transportLabel(shownTransport)}</Badge>}
                    </div>
                    <div className={styles.itemMeta}>
                      <span>
                        {device.lastSeenAt > 0
                          ? t('settings.mobileRemote.deviceLastSeen', { time: formatUnixSeconds(device.lastSeenAt, locale) })
                          : t('settings.mobileRemote.deviceNeverSeen')}
                      </span>
                    </div>
                  </div>
                  <div className={styles.itemActions}>
                    <Segmented<DevicePermission>
                      size="sm"
                      label={t('settings.mobileRemote.permissionGroupLabel', { name: device.name })}
                      value={device.permission}
                      onChange={(next) => void handleDevicePermissionChange(device, next)}
                      options={[
                        { value: 'readonly', label: t('settings.mobileRemote.permissionReadonly'), disabled: deviceBusy },
                        { value: 'control', label: t('settings.mobileRemote.permissionControl'), disabled: deviceBusy },
                      ]}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      className={styles.dangerBtn}
                      disabled={deviceBusy}
                      icon={<Icon name="ban" size={14} />}
                      onClick={() => void handleRevokeDevice(device)}
                    >
                      {t('settings.mobileRemote.revokeButton')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 3. Security Boundaries & Prompt Secrets Red Line */}
      <section className={styles.section} id="settings-mobile-security">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <h3>{t('settings.mobileRemote.securityTitle')}</h3>
            <p>{t('settings.mobileRemote.securityDescription')}</p>
          </div>
        </div>

        <div className={styles.redlineCard} role="note" data-secret-redline-notice="">
          <span className={styles.redlineIcon} aria-hidden="true">
            <Icon name="lock" size={18} />
          </span>
          <div className={styles.redlineCopy}>
            <div className={styles.sectionTitleRow}>
              <strong>{t('settings.mobileRemote.secretRedlineTitle')}</strong>
              {status.pendingSecretApprovals > 0 && (
                <Badge tone="warning" dot>
                  {t('settings.mobileRemote.pendingSecretsBadge', { count: status.pendingSecretApprovals })}
                </Badge>
              )}
            </div>
            <p>{t('settings.mobileRemote.secretRedlineBody')}</p>
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.row}>
            <div className={styles.rowCopy}>
              <strong>{t('settings.mobileRemote.persistentRulesLabel')}</strong>
              <p>{t('settings.mobileRemote.persistentRulesHint')}</p>
            </div>
            <div className={styles.rowControl}>
              <Switch
                aria-label={t('settings.mobileRemote.persistentRulesLabel')}
                checked={config.allowPersistentRules}
                disabled={savingKey !== null}
                onChange={(allowPersistentRules) => void applyConfigUpdate(
                  'allowPersistentRules',
                  { allowPersistentRules },
                  t('settings.mobileRemote.persistentRulesSaved'),
                )}
              />
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowCopy}>
              <strong>{t('settings.mobileRemote.auditRowLabel')}</strong>
              <p>{t('settings.mobileRemote.auditRowHint')}</p>
            </div>
            <div className={styles.rowControl}>
              <Button
                variant="secondary"
                size="sm"
                icon={<Icon name="shield" size={14} />}
                onClick={openAuditSubView}
              >
                {t('settings.mobileRemote.auditOpenButton')}
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Multi-Path Routing: LAN / Tailscale / Tunnel / Self-Hosted Relay */}
      <section className={styles.section} id="settings-mobile-network">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <div className={styles.sectionTitleRow}>
              <h3>{t('settings.mobileRemote.networkTitle')}</h3>
              <Badge tone={relayBadgeTone(status.relay.state)} dot={status.relay.state !== 'disabled'}>
                {`${t('settings.mobileRemote.relayStatusLabel')}: ${relayStateLabel(status.relay.state)}`}
              </Badge>
            </div>
            <p>{t('settings.mobileRemote.networkDescription')}</p>
          </div>
        </div>

        {status.relay.error && (
          <StatusBanner tone="warning">{status.relay.error}</StatusBanner>
        )}

        <div className={styles.formCard}>
          <span className={styles.fieldLabel}>{t('settings.mobileRemote.discoveredEndpointsLabel')}</span>
          {status.endpoints.length === 0 ? (
            <p className={styles.fieldHint}>{t('settings.mobileRemote.discoveredEndpointsEmpty')}</p>
          ) : (
            <ul className={styles.endpointList}>
              {status.endpoints.map((ep, idx) => (
                <li key={`${ep.kind}-${ep.url}-${idx}`} className={styles.endpointRow}>
                  <Badge tone={ep.kind === 'lan' || ep.kind === 'tailscale' ? 'success' : 'info'}>
                    {transportLabel(ep.kind)}
                  </Badge>
                  <code>{ep.url}</code>
                </li>
              ))}
            </ul>
          )}
        </div>

        <form className={styles.formCard} onSubmit={handleSaveNetwork}>
          <div className={styles.formGrid}>
            <label className={`${styles.field} ${styles.fieldFull}`} htmlFor={tunnelUrlId}>
              <span className={styles.fieldLabel}>{t('settings.mobileRemote.tunnelUrlLabel')}</span>
              <input
                id={tunnelUrlId}
                type="text"
                value={tunnelUrlDraft}
                placeholder={t('settings.mobileRemote.tunnelUrlPlaceholder')}
                onChange={(e) => setTunnelUrlDraft(e.currentTarget.value)}
              />
            </label>

            <label className={`${styles.field} ${styles.fieldFull}`} htmlFor={relayUrlId}>
              <span className={styles.fieldLabel}>{t('settings.mobileRemote.relayUrlLabel')}</span>
              <input
                id={relayUrlId}
                type="text"
                value={relayUrlDraft}
                placeholder={t('settings.mobileRemote.relayUrlPlaceholder')}
                onChange={(e) => setRelayUrlDraft(e.currentTarget.value)}
              />
            </label>

            <label className={styles.field} htmlFor={relayRoomId}>
              <span className={styles.fieldLabel}>{t('settings.mobileRemote.relayRoomIdLabel')}</span>
              <input
                id={relayRoomId}
                type="text"
                value={relayRoomDraft}
                placeholder={t('settings.mobileRemote.relayRoomIdPlaceholder')}
                onChange={(e) => setRelayRoomDraft(e.currentTarget.value)}
              />
            </label>

            <label className={styles.field} htmlFor={relayTokenId}>
              <span className={styles.fieldLabel}>
                <span>{t('settings.mobileRemote.relayTokenLabel')}</span>
                {config.hasRelayToken && (
                  <Badge tone="success">{t('settings.mobileRemote.relayTokenConfigured')}</Badge>
                )}
              </span>
              <input
                id={relayTokenId}
                type="password"
                value={relayTokenDraft}
                placeholder={config.hasRelayToken
                  ? t('settings.mobileRemote.relayTokenPlaceholderConfigured')
                  : t('settings.mobileRemote.relayTokenPlaceholderEmpty')}
                onChange={(e) => setRelayTokenDraft(e.currentTarget.value)}
              />
            </label>
          </div>

          <div className={styles.formActions}>
            {config.hasRelayToken && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={styles.dangerBtn}
                disabled={savingKey !== null}
                onClick={handleClearRelayToken}
              >
                {t('settings.mobileRemote.clearRelayTokenButton')}
              </Button>
            )}
            <Button type="submit" variant="primary" size="sm" disabled={savingKey !== null}>
              {t('settings.mobileRemote.saveNetworkButton')}
            </Button>
          </div>
        </form>
      </section>

      {/* 5. Desensitized Offline Notification Channels */}
      <section className={styles.section} id="settings-mobile-notify">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <h3>{t('settings.mobileRemote.notifyTitle')}</h3>
            <p>{t('settings.mobileRemote.notifyDescription')}</p>
          </div>
          <div className={styles.sectionActions}>
            <Button
              variant="primary"
              size="sm"
              icon={<Icon name="plus" size={14} />}
              onClick={() => openChannelEditor(null)}
            >
              {t('settings.mobileRemote.notifyAddButton')}
            </Button>
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.row}>
            <div className={styles.rowCopy}>
              <strong>{t('settings.mobileRemote.notifyAlwaysLabel')}</strong>
              <p>{t('settings.mobileRemote.notifyAlwaysHint')}</p>
            </div>
            <div className={styles.rowControl}>
              <Switch
                aria-label={t('settings.mobileRemote.notifyAlwaysLabel')}
                checked={config.notifyAlwaysExternal}
                disabled={savingKey !== null}
                onChange={(notifyAlwaysExternal) => void applyConfigUpdate(
                  'notifyAlwaysExternal',
                  { notifyAlwaysExternal },
                  t('settings.mobileRemote.notifyAlwaysSaved'),
                )}
              />
            </div>
          </div>
        </div>

        {channels.length === 0 ? (
          <div className={styles.empty}>
            <strong>{t('settings.mobileRemote.notifyEmptyTitle')}</strong>
            <p>{t('settings.mobileRemote.notifyEmptyDetail')}</p>
          </div>
        ) : (
          <ul className={styles.list}>
            {channels.map((channel) => {
              const testing = testingChannelId === channel.channelId;
              const busy = savingKey === `channel-toggle:${channel.channelId}`
                || savingKey === `channel-delete:${channel.channelId}`;
              return (
                <li key={channel.channelId} className={styles.listItem} data-notify-channel={channel.channelId}>
                  <div className={styles.itemMain}>
                    <div className={styles.itemTitleRow}>
                      <strong>{channel.name}</strong>
                      <Badge tone="info">{notifyKindLabel(channel.kind)}</Badge>
                      {channel.lastStatus === 'ok' && (
                        <Badge tone="success">{t('settings.mobileRemote.notifyLastStatusOk')}</Badge>
                      )}
                      {channel.lastStatus && channel.lastStatus !== 'ok' && (
                        <Badge tone="danger">
                          {t('settings.mobileRemote.notifyLastStatusError', { error: channel.lastError || '' })}
                        </Badge>
                      )}
                    </div>
                    <div className={styles.itemMeta}>
                      <code>{channel.endpointUrl}</code>
                      {channel.lastSentAt ? (
                        <span>
                          {t('settings.mobileRemote.notifyLastSent', {
                            time: formatUnixSeconds(channel.lastSentAt, locale),
                          })}
                        </span>
                      ) : null}
                    </div>
                    <div className={styles.eventChips}>
                      {channel.events.map((ev) => (
                        <Badge key={ev} tone="neutral">{notifyEventLabel(ev)}</Badge>
                      ))}
                    </div>
                  </div>
                  <div className={styles.itemActions}>
                    <Switch
                      aria-label={t('settings.mobileRemote.notifyEnabledLabel', { name: channel.name })}
                      checked={channel.enabled}
                      disabled={busy}
                      onChange={(enabled) => void handleToggleChannelEnabled(channel, enabled)}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={testing || busy}
                      icon={<Icon name="bell" size={14} />}
                      onClick={() => void handleTestChannel(channel)}
                    >
                      {testing ? t('settings.mobileRemote.notifyTesting') : t('settings.mobileRemote.notifyTestButton')}
                    </Button>
                    <IconButton
                      aria-label={`${t('settings.mobileRemote.notifyEditButton')} ${channel.name}`}
                      title={t('settings.mobileRemote.notifyEditButton')}
                      disabled={busy}
                      icon={<Icon name="pencil" size={14} />}
                      onClick={() => openChannelEditor(channel)}
                    />
                    <IconButton
                      aria-label={`${t('settings.mobileRemote.notifyDeleteButton')} ${channel.name}`}
                      title={t('settings.mobileRemote.notifyDeleteButton')}
                      className={styles.dangerBtn}
                      disabled={busy}
                      icon={<Icon name="trash" size={14} />}
                      onClick={() => void handleDeleteChannel(channel)}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

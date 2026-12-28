import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button, IconButton, Segmented, StatePanel, Switch } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { mobileRemote, nativeAvailable, onMobileRemoteChanged } from '../../lib/native';
import type { Tone } from '../../lib/statusTone';
import {
  CONFIGURABLE_NOTIFY_EVENTS,
  type AuditEventKind,
  type AuditOutcome,
  type DevicePermission,
  type DevicePlatform,
  type IssuedPairingTicket,
  type MobileRemoteConfigUpdate,
  type MobileRemoteDiagnosis,
  type MobileRemoteStatus,
  type NotifyChannelDraft,
  type NotifyChannelKind,
  type NotifyChannelRecord,
  type NotifyEventType,
  type PairedDeviceRecord,
  type QuickTunnelState,
  type RelayBridgeState,
  type RemoteAuditEntry,
  type TransportKind,
} from '../../types/mobileRemote';
import { RelayVerification } from '../remote/RelayVerification';
import { MobilePairingPanel, type PairedEventSummary } from '../remote/MobilePairingPanel';
import {
  buildNotifyPreset,
  buildRelayDockerCommand,
  copyTextSafe,
  DEFAULT_VAPID_SUBJECT,
  diagnosticStatusTone,
  formatUnixSeconds,
  generateRelayCredentials,
  mobileNetworkRoutes,
  quickTunnelBadgeTone,
  readMobileRemoteError,
  relayBadgeTone,
  resolveDiagnosticCodeKey,
  validateVapidSubject,
} from '../remote/mobileRemoteHelpers';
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

export function RemoteControlSettings({
  onStatusChange,
}: {
  onStatusChange?: (status: MobileRemoteStatus) => void;
} = {}) {
  const { t, i18n } = useTranslation();
  const isEnglish = i18n.language.startsWith('en');
  const locale = isEnglish ? 'en-US' : 'zh-CN';
  const hostNameId = useId();
  const bindPortId = useId();
  const tunnelUrlId = useId();
  const relayUrlId = useId();
  const relayRoomId = useId();
  const relayTokenId = useId();
  const companionEntryUrlId = useId();
  const vapidSubjectId = useId();

  const [status, setStatus] = useState<MobileRemoteStatus | null>(null);
  const [devices, setDevices] = useState<PairedDeviceRecord[]>([]);
  const [channels, setChannels] = useState<NotifyChannelRecord[]>([]);
  const [loading, setLoading] = useState(nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [banner, setBanner] = useState<BannerState>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [subView, setSubView] = useState<SubViewState>({ kind: 'main' });

  // Progressive disclosure states (single-level disclosure — no nested collapsibles, R10)
  const [networkOpen, setNetworkOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const autoExpandedRef = useRef(false);
  const networkCardRef = useRef<HTMLDivElement>(null);
  const notifyCardRef = useRef<HTMLDivElement>(null);
  const securityCardRef = useRef<HTMLDivElement>(null);

  // Settings search marks jumped sections with data-flash-anchor="true"; auto-expand collapsed disclosure cards.
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return;
    const targets: Array<[HTMLElement | null, () => void]> = [
      [networkCardRef.current, () => setNetworkOpen(true)],
      [notifyCardRef.current, () => setNotifyOpen(true)],
      [securityCardRef.current, () => setSecurityOpen(true)],
    ];
    const observers: MutationObserver[] = [];
    for (const [node, expand] of targets) {
      if (!node) continue;
      const sync = () => {
        if (node.getAttribute('data-flash-anchor') === 'true') expand();
      };
      sync();
      const observer = new MutationObserver(sync);
      observer.observe(node, { attributes: true, attributeFilter: ['data-flash-anchor'] });
      observers.push(observer);
    }
    return () => { observers.forEach((observer) => observer.disconnect()); };
  }, [status?.config.enabled, subView.kind]);

  // Editable host / network form states synced from status.config
  const [hostNameDraft, setHostNameDraft] = useState('');
  const [bindPortDraft, setBindPortDraft] = useState('37219');
  const [bindPortError, setBindPortError] = useState('');
  const [tunnelUrlDraft, setTunnelUrlDraft] = useState('');
  const [relayUrlDraft, setRelayUrlDraft] = useState('');
  const [relayRoomDraft, setRelayRoomDraft] = useState('');
  const [relayTokenDraft, setRelayTokenDraft] = useState('');
  const relayTokenInput = useRef<HTMLInputElement>(null);
  const [tokenCopy, setTokenCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [companionEntryUrlDraft, setCompanionEntryUrlDraft] = useState('');
  const [vapidSubjectDraft, setVapidSubjectDraft] = useState(DEFAULT_VAPID_SUBJECT);
  const [vapidSubjectError, setVapidSubjectError] = useState('');
  const [dockerCopied, setDockerCopied] = useState(false);
  const [quickTunnelUrlCopied, setQuickTunnelUrlCopied] = useState(false);

  // Connectivity diagnostics state
  const [diagnosis, setDiagnosis] = useState<MobileRemoteDiagnosis | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  // Official GHCR release image bundles Web/PWA by default (turnkey, R10).
  const [withWeb, setWithWeb] = useState(true);
  const diagnosisRequest = useRef(0);
  useEffect(() => {
    diagnosisRequest.current++;
    setDiagnosing(false);
    setDiagnosis(null);
  }, [status?.config.updatedAt, status?.config.relayUrl, status?.config.enabled]);

  // Pairing sub-view state
  const [ticket, setTicket] = useState<IssuedPairingTicket | null>(null);
  const [pairLoading, setPairLoading] = useState(false);
  const [pairError, setPairError] = useState('');
  const [pairedDeviceNotice, setPairedDeviceNotice] = useState<PairedEventSummary | null>(null);

  // Channel editor sub-view state
  const [channelForm, setChannelForm] = useState<ChannelFormState>(() => initialChannelForm(null));
  const [channelFormError, setChannelFormError] = useState('');
  const [channelPresetNotice, setChannelPresetNotice] = useState('');
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);

  // Audit sub-view state
  const [auditEntries, setAuditEntries] = useState<RemoteAuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');

  const mountedRef = useRef(true);
  const restartingRef = useRef(false);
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
    setTokenCopy('idle');
    setCompanionEntryUrlDraft(next.config.companionEntryUrl ?? '');
    setVapidSubjectDraft(next.config.vapidSubject?.trim() || DEFAULT_VAPID_SUBJECT);
    setVapidSubjectError('');
  }, []);

  const applyFreshStatus = useCallback((next: MobileRemoteStatus, syncDrafts: boolean) => {
    setStatus(next);
    onStatusChange?.(next);
    if (syncDrafts) syncDraftsFromStatus(next);
    if (!next.config.enabled) {
      setSubView((current) => (current.kind === 'main' ? current : { kind: 'main' }));
      setPairedDeviceNotice(null);
      setDiagnosis(null);
    }
    if (next.config.enabled && next.listenError) setSecurityOpen(true);
    if (next.config.enabled && !autoExpandedRef.current) {
      autoExpandedRef.current = true;
      const hasPublicPath = Boolean(
        next.config.tunnelUrl.trim()
        || next.config.relayUrl.trim()
        || next.quickTunnel?.state === 'running'
        || next.quickTunnel?.state === 'error',
      );
      if (hasPublicPath) {
        setNetworkOpen(true);
      }
    }
  }, [onStatusChange, syncDraftsFromStatus]);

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
      applyFreshStatus(nextStatus, true);
      setDevices(Array.isArray(nextDevices) ? nextDevices : []);
      setChannels(Array.isArray(nextChannels) ? nextChannels : []);
      setLoadError('');
    } catch (error) {
      if (mountedRef.current) {
        setLoadError(readMobileRemoteError(error, t('settings.mobileRemote.loadFailed')));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [applyFreshStatus, t]);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  // Real-time event subscription for live status, pairing completion, and tunnel/relay changes
  useEffect(() => {
    if (!nativeAvailable) return;
    let active = true;
    let dispose: (() => void) | null = null;
    void onMobileRemoteChanged((event) => {
      if (!active || !mountedRef.current || restartingRef.current) return;
      if (event.kind === 'device_paired') {
        setPairedDeviceNotice({
          deviceName: event.deviceName?.trim() || event.deviceId || t('settings.mobileRemote.platformUnknown'),
          platform: event.platform ?? null,
        });
      }
      void Promise.all([
        mobileRemote.status(),
        mobileRemote.listDevices(false),
      ]).then(([freshStatus, freshDevices]) => {
        if (!active || !mountedRef.current || restartingRef.current) return;
        applyFreshStatus(freshStatus, false);
        if (Array.isArray(freshDevices)) setDevices(freshDevices);
      }).catch(() => {});
    }).then((unlisten) => {
      if (!active) unlisten();
      else dispose = unlisten;
    }).catch(() => {});

    return () => {
      active = false;
      dispose?.();
    };
  }, [applyFreshStatus, t]);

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
      case 'web': return t('settings.mobileRemote.platformWeb');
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

  const quickTunnelStateLabel = useCallback((state: QuickTunnelState): string => {
    switch (state) {
      case 'running': return t('settings.mobileRemote.quickTunnelStateRunning');
      case 'starting': return t('settings.mobileRemote.quickTunnelStateStarting');
      case 'error': return t('settings.mobileRemote.quickTunnelStateError');
      default: return t('settings.mobileRemote.quickTunnelStateIdle');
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
      applyFreshStatus(next, true);
      if (!next.listenError) {
        setBanner({ tone: 'success', text: successMessage });
      }
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.saveFailed')) });
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  }, [applyFreshStatus, t]);

  /** Force a full listener restart when `config.enabled` is already true with a stale `listenError`. */
  const handleRetryListener = useCallback(async () => {
    setSavingKey('retry-listener');
    setBanner(null);
    restartingRef.current = true;
    try {
      if (status?.config.enabled) {
        await mobileRemote.updateConfig({ enabled: false });
        if (!mountedRef.current) return;
      }
      const next = await mobileRemote.updateConfig({ enabled: true });
      if (!mountedRef.current) return;
      applyFreshStatus(next, true);
      if (!next.listenError && next.running) {
        setBanner({ tone: 'success', text: t('settings.mobileRemote.enabledSaved') });
      }
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.saveFailed')) });
      }
    } finally {
      restartingRef.current = false;
      if (mountedRef.current) {
        setSavingKey((current) => (current === 'retry-listener' ? null : current));
      }
    }
  }, [applyFreshStatus, status?.config.enabled, t]);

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

  const handleReconnectRelay = async () => {
    setSavingKey('relay-reconnect');
    setBanner(null);
    try {
      const next = await mobileRemote.reconnectRelay();
      if (!mountedRef.current) return;
      applyFreshStatus(next, false);
      setBanner({ tone: 'success', text: t('settings.mobileRemote.reconnectRelayNotice') });
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.reconnectRelayFailed')) });
      }
    } finally {
      if (mountedRef.current) {
        setSavingKey((current) => (current === 'relay-reconnect' ? null : current));
      }
    }
  };

  const handleGenerateRelayCredentials = () => {
    const generated = generateRelayCredentials();
    setRelayRoomDraft(generated.roomId);
    setRelayTokenDraft(generated.token);
    setTokenCopy('idle');
    setDockerCopied(false);
    setBanner({ tone: 'success', text: t('settings.mobileRemote.relayGeneratedNotice') });
  };

  const handleCopyRelayToken = async () => {
    const token = relayTokenDraft.trim();
    if (!token) return;
    const ok = await copyTextSafe(token);
    if (relayTokenInput.current?.value.trim() === token) setTokenCopy(ok ? 'copied' : 'failed');
  };

  const handleSaveVapidSubject = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = vapidSubjectDraft.trim();
    const validation = validateVapidSubject(trimmed);
    if (validation !== 'ok') {
      const errorKey = validation === 'localhost_forbidden'
        ? 'settings.mobileRemote.vapidSubjectErrorLocalhost'
        : validation === 'invalid_scheme'
          ? 'settings.mobileRemote.vapidSubjectErrorScheme'
          : 'settings.mobileRemote.vapidSubjectErrorFormat';
      setVapidSubjectError(t(errorKey));
      return;
    }
    setVapidSubjectError('');
    const effectiveSubject = trimmed || DEFAULT_VAPID_SUBJECT;
    setVapidSubjectDraft(effectiveSubject);
    void applyConfigUpdate(
      'vapidSubject',
      { vapidSubject: effectiveSubject },
      t('settings.mobileRemote.vapidSubjectSaved'),
    );
  };

  const handleCopyDockerCommand = async () => {
    const ok = await copyTextSafe(
      buildRelayDockerCommand(withWeb, { enableWebPush: withWeb || Boolean(status?.config.webPushEnabled) }),
    );
    if (mountedRef.current && ok) setDockerCopied(true);
  };

  const handleStartQuickTunnel = async () => {
    setSavingKey('quick-tunnel-start');
    setBanner(null);
    try {
      const next = await mobileRemote.startQuickTunnel();
      if (!mountedRef.current) return;
      applyFreshStatus(next, false);
      setQuickTunnelUrlCopied(false);
      if (next.quickTunnel?.state === 'running') {
        setBanner({ tone: 'success', text: t('settings.mobileRemote.quickTunnelStartedNotice') });
      }
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.quickTunnelStartFailed')) });
      }
    } finally {
      if (mountedRef.current) {
        setSavingKey((current) => (current === 'quick-tunnel-start' ? null : current));
      }
    }
  };

  const handleStopQuickTunnel = async () => {
    setSavingKey('quick-tunnel-stop');
    setBanner(null);
    try {
      const next = await mobileRemote.stopQuickTunnel();
      if (!mountedRef.current) return;
      applyFreshStatus(next, false);
      setBanner({ tone: 'success', text: t('settings.mobileRemote.quickTunnelStoppedNotice') });
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.quickTunnelStopFailed')) });
      }
    } finally {
      if (mountedRef.current) {
        setSavingKey((current) => (current === 'quick-tunnel-stop' ? null : current));
      }
    }
  };

  const handleRunDiagnosis = async () => {
    const request = ++diagnosisRequest.current;
    setDiagnosing(true);
    setBanner(null);
    try {
      const result = await mobileRemote.diagnose();
      if (!mountedRef.current || request !== diagnosisRequest.current) return;
      setDiagnosis(result);
    } catch {
      if (mountedRef.current && request === diagnosisRequest.current) {
        setBanner({ tone: 'error', text: t('settings.mobileRemote.diagnoseFailed') });
      }
    } finally {
      if (mountedRef.current && request === diagnosisRequest.current) setDiagnosing(false);
    }
  };

  const issueTicket = useCallback(async () => {
    setPairLoading(true);
    setPairError('');
    try {
      const next = await mobileRemote.issuePairingTicket();
      if (!mountedRef.current) return;
      setTicket(next);
    } catch (error) {
      if (mountedRef.current) {
        setPairError(readMobileRemoteError(error, t('settings.mobileRemote.pairError')));
      }
    } finally {
      if (mountedRef.current) setPairLoading(false);
    }
  }, [t]);

  const openPairSubView = () => {
    setTicket(null);
    setPairedDeviceNotice(null);
    setSubView({ kind: 'pair' });
    void issueTicket();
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
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.permissionSaveFailed')) });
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
      if (mountedRef.current && nextStatus) applyFreshStatus(nextStatus, false);
      setBanner({ tone: 'success', text: t('settings.mobileRemote.revokedNotice', { name: device.name }) });
    } catch (error) {
      if (mountedRef.current) {
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.revokeFailed')) });
      }
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const openChannelEditor = (existing: NotifyChannelRecord | null) => {
    setChannelForm(initialChannelForm(existing));
    setChannelFormError('');
    setChannelPresetNotice('');
    setSubView({ kind: 'channel', editing: existing });
  };

  const applyNotifyPreset = (kind: NotifyChannelKind) => {
    const preset = buildNotifyPreset(kind, isEnglish);
    setChannelForm((prev) => ({
      ...prev,
      kind: preset.kind,
      name: preset.name,
      endpointUrl: preset.endpointUrl,
      events: preset.events,
    }));
    setChannelFormError('');
    setChannelPresetNotice(t('settings.mobileRemote.notifyPresetApplied', { name: notifyKindLabel(kind) }));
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
      setNotifyOpen(true);
      setSubView({ kind: 'main' });
      setBanner({ tone: 'success', text: t('settings.mobileRemote.channelSaved', { name: saved.name }) });
    } catch (error) {
      if (mountedRef.current) {
        setChannelFormError(readMobileRemoteError(error, t('settings.mobileRemote.channelSaveFailed')));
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
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.channelSaveFailed')) });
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
        setBanner({ tone: 'error', text: readMobileRemoteError(error, t('settings.mobileRemote.notifyDeleteFailed')) });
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
            error: readMobileRemoteError(error, t('settings.mobileRemote.saveFailed')),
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
        setAuditError(readMobileRemoteError(error, t('settings.mobileRemote.auditLoadFailed')));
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
    return <EmptyState icon="smartphone" title={t('settings.categories.nativeOnly')} />;
  }

  // --- Sub-view 1: Dual-Track QR & Text-Code Pairing ---
  if (status?.config.enabled && subView.kind === 'pair') {
    return (
      <SettingsSubView
        title={t('settings.mobileRemote.pairViewTitle')}
        hint={t('settings.mobileRemote.pairViewHint')}
        onBack={() => { setSubView({ kind: 'main' }); setPairedDeviceNotice(null); void reloadAll(); }}
        backDisabled={pairLoading}
      >
        <div className={styles.panel} data-mobile-pair-view="">
          <MobilePairingPanel
            ticket={ticket}
            quickUrl={status.quickTunnel?.publicUrl}
            loading={pairLoading}
            error={pairError}
            webBundleEmbedded={status?.webBundleEmbedded}
            pairedDevice={pairedDeviceNotice}
            showEndpoints
            onRegenerate={() => void issueTicket()}
            onClearPairedNotice={() => setPairedDeviceNotice(null)}
            onManageDevices={() => {
              setSubView({ kind: 'main' });
              setPairedDeviceNotice(null);
              void reloadAll();
            }}
          />
        </div>
      </SettingsSubView>
    );
  }

  // --- Sub-view 2: Notification Channel Create / Edit (with preset templates) ---
  if (status?.config.enabled && subView.kind === 'channel') {
    const isEdit = Boolean(channelForm.channelId);
    const urlPlaceholder = channelForm.kind === 'ntfy'
      ? t('settings.mobileRemote.channelUrlPlaceholderNtfy')
      : channelForm.kind === 'bark'
        ? t('settings.mobileRemote.channelUrlPlaceholderBark')
        : t('settings.mobileRemote.channelUrlPlaceholderWebhook');
    const kindGuide = channelForm.kind === 'ntfy'
      ? t('settings.mobileRemote.notifyGuideNtfy')
      : channelForm.kind === 'bark'
        ? t('settings.mobileRemote.notifyGuideBark')
        : t('settings.mobileRemote.notifyGuideWebhook');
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
          {channelPresetNotice && (
            <StatusBanner tone="success" onDismiss={() => setChannelPresetNotice('')}>
              {channelPresetNotice}
            </StatusBanner>
          )}
          <div className={styles.formCard}>
            {!isEdit && (
              <div className={styles.field}>
                <span className={styles.fieldLabel}>{t('settings.mobileRemote.notifyPresetsLabel')}</span>
                <div className={styles.presetBar}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-notify-preset="ntfy"
                    onClick={() => applyNotifyPreset('ntfy')}
                  >
                    {t('settings.mobileRemote.notifyPresetNtfy')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-notify-preset="bark"
                    onClick={() => applyNotifyPreset('bark')}
                  >
                    {t('settings.mobileRemote.notifyPresetBark')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-notify-preset="webhook"
                    onClick={() => applyNotifyPreset('webhook')}
                  >
                    {t('settings.mobileRemote.notifyPresetWebhook')}
                  </Button>
                </div>
              </div>
            )}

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
              <p className={styles.fieldHint}>{kindGuide}</p>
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
  if (status?.config.enabled && subView.kind === 'audit') {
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
            <StatePanel state="loading" title={t('settings.mobileRemote.auditLoading')} rows={4} twoLine />
          ) : auditEntries.length === 0 ? (
            <StatePanel layout="inline" state="empty" icon="smartphone" title={t('settings.mobileRemote.auditEmptyTitle')} detail={t('settings.mobileRemote.auditEmptyDetail')} />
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
      <StatePanel state="loading" title={t('settings.mobileRemote.loading')} rows={4} twoLine />
    );
  }

  if (loadError && !status) {
    return (
      <StatePanel state="error" title={loadError} action={<Button variant="secondary" size="sm" onClick={() => void reloadAll()}>{t('settings.mobileRemote.retry')}</Button>} />
    );
  }

  if (!status) return null;

  const { config } = status;
  const isEnabled = config.enabled;
  const { lanEndpoints, tailscaleEndpoints, hasQuickTunnel, hasCustomTunnel, hasRelayConnected } =
    mobileNetworkRoutes(status);
  const quickTunnel = status.quickTunnel ?? {
    available: false,
    binaryPath: null,
    state: 'idle' as const,
    publicUrl: null,
    error: null,
    startedAt: null,
  };
  const hasPublicConfigured = Boolean(
    config.tunnelUrl.trim()
    || config.relayUrl.trim()
    || quickTunnel.state === 'running'
    || quickTunnel.state === 'starting',
  );
  const dockerCommand = buildRelayDockerCommand(withWeb, {
    enableWebPush: withWeb || Boolean(config.webPushEnabled),
  });
  const elevateRedline = status.pendingSecretApprovals > 0;
  const hasAnyReachability = Boolean(
    lanEndpoints.length > 0
    || tailscaleEndpoints.length > 0
    || hasQuickTunnel || hasCustomTunnel || hasRelayConnected
    || status.relay.state === 'connecting' || status.relay.state === 'error',
  );
  const networkSummary = (() => {
    const parts: string[] = [];
    if (lanEndpoints.length > 0) parts.push(t('settings.mobileRemote.advancedNetworkPartLan'));
    if (tailscaleEndpoints.length > 0) parts.push(t('settings.mobileRemote.advancedNetworkPartTailscale'));
    if (hasQuickTunnel) parts.push(t('settings.mobileRemote.advancedNetworkPartQuickTunnel'));
    if (hasCustomTunnel) parts.push(t('settings.mobileRemote.advancedNetworkPartCustomTunnel'));
    if (hasRelayConnected) parts.push(t('settings.mobileRemote.advancedNetworkPartRelay'));
    else if (status.relay.state === 'error') parts.push(t('settings.mobileRemote.advancedNetworkPartRelayError'));
    if (parts.length === 0) return t('settings.mobileRemote.advancedNetworkSummaryNone');
    if (parts.length === 1 && lanEndpoints.length > 0) return t('settings.mobileRemote.advancedNetworkSummaryLanOnly');
    return parts.join(' · ');
  })();
  const notifySummary = (() => {
    const webPushOn = Boolean(config.webPushEnabled);
    if (channels.length > 0 && webPushOn) {
      return t('settings.mobileRemote.advancedNotifySummaryWithWebPush', { count: channels.length });
    }
    if (channels.length > 0) {
      return t('settings.mobileRemote.advancedNotifySummary', { count: channels.length });
    }
    if (webPushOn) {
      return t('settings.mobileRemote.advancedNotifySummaryWebPush');
    }
    return t('settings.mobileRemote.advancedNotifySummaryEmpty');
  })();

  const redlineNoticeCard = (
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
  );

  return (
    <div className={styles.panel} data-mobile-remote-settings="">
      {banner && (
        <StatusBanner tone={banner.tone} onDismiss={() => setBanner(null)}>
          {banner.text}
        </StatusBanner>
      )}
      {isEnabled && status.listenError && (
        <StatusBanner
          tone="error"
          action={
            <div className={styles.sectionActions}>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSecurityOpen(true);
                  requestAnimationFrame(() => {
                    document.getElementById(bindPortId)?.focus();
                  });
                }}
              >
                {t('settings.mobileRemote.fixPortButton')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={savingKey !== null}
                onClick={() => void handleRetryListener()}
              >
                {t('settings.mobileRemote.retry')}
              </Button>
            </div>
          }
        >
          {t('settings.mobileRemote.statusListenError', { error: status.listenError })}
        </StatusBanner>
      )}
      {isEnabled && elevateRedline && redlineNoticeCard}

      {/* 1. First-screen Core: Service Switch, Keep-Awake & Quick Pair */}
      <section className={styles.section} id="settings-mobile-service">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <div className={styles.sectionTitleRow}>
              <h2>{t('settings.mobileRemote.title')}</h2>
              <Badge tone={isEnabled ? (status.listenError ? 'danger' : status.running ? 'success' : 'neutral') : 'neutral'} dot>
                {!isEnabled
                  ? t('settings.mobileRemote.statusStopped')
                  : status.listenError
                    ? t('settings.mobileRemote.statusError')
                    : status.running
                      ? t('settings.mobileRemote.statusRunning')
                      : t('settings.mobileRemote.statusStopped')}
              </Badge>
              {isEnabled && (
                <Badge tone="neutral">
                  {t('settings.mobileRemote.activeDevicesCount', {
                    active: status.activeDeviceCount,
                    paired: status.pairedDeviceCount,
                  })}
                </Badge>
              )}
            </div>
            <p>{t('settings.mobileRemote.description')}</p>
          </div>
          {isEnabled && (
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
              <Button
                variant="primary"
                size="sm"
                disabled={!config.enabled || !status.running || Boolean(status.listenError)}
                title={status.listenError
                  ? t('settings.mobileRemote.statusListenError', { error: status.listenError })
                  : !config.enabled
                    ? t('settings.mobileRemote.pairDisabledHint')
                    : undefined}
                icon={<Icon name="plus" size={14} />}
                onClick={openPairSubView}
              >
                {t('settings.mobileRemote.pairNewButton')}
              </Button>
            </div>
          )}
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

          {isEnabled && !status.listenError && (
            <div className={styles.statusStrip} data-reachability-summary="">
              <span className={styles.statusStripLabel}>{t('settings.mobileRemote.reachabilityLabel')}</span>
              <div className={styles.statusPills}>
                {lanEndpoints.length > 0 && (
                  <Badge tone="success" dot>{t('settings.mobileRemote.reachabilityLan')}</Badge>
                )}
                {tailscaleEndpoints.length > 0 && (
                  <Badge tone="success" dot>{t('settings.mobileRemote.reachabilityTailscale')}</Badge>
                )}
                {hasQuickTunnel && (
                  <Badge tone="info" dot>{t('settings.mobileRemote.reachabilityQuickTunnel')}</Badge>
                )}
                {hasCustomTunnel && (
                  <Badge tone="info">{t('settings.mobileRemote.reachabilityCustomTunnel')}</Badge>
                )}
                {hasRelayConnected && (
                  <Badge tone="success" dot>{t('settings.mobileRemote.reachabilityRelayConnected')}</Badge>
                )}
                {status.relay.state === 'connecting' && (
                  <Badge tone="warning" dot>{t('settings.mobileRemote.reachabilityRelayConnecting')}</Badge>
                )}
                {status.relay.state === 'error' && (
                  <Badge tone="danger" dot>{t('settings.mobileRemote.reachabilityRelayError')}</Badge>
                )}
                {!hasAnyReachability && (
                  <Badge tone="neutral">{t('settings.mobileRemote.reachabilityNone')}</Badge>
                )}
              </div>
            </div>
          )}

          {isEnabled && (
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
          )}
        </div>
      </section>

      {isEnabled && (
        <>
      {/* 2. Paired Devices */}
      <section className={styles.section} id="settings-mobile-devices">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <h3>{t('settings.mobileRemote.devicesTitle')}</h3>
            <p>{t('settings.mobileRemote.devicesDescription')}</p>
          </div>
        </div>

        {!config.enabled && (
          <p className={styles.fieldHint}>{t('settings.mobileRemote.pairDisabledHint')}</p>
        )}

        {devices.length === 0 ? (
          <StatePanel layout="inline" state="empty" icon="smartphone" title={t('settings.mobileRemote.devicesEmptyTitle')} detail={t('settings.mobileRemote.devicesEmptyDetail')} />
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
                    </div>
                    <div className={styles.itemMeta}>
                      <span data-online={isOnline || undefined}>
                        {isOnline ? t('settings.mobileRemote.deviceOnline') : t('settings.mobileRemote.deviceOffline')}
                      </span>
                      <span>{platformLabel(device.platform)}</span>
                      {shownTransport && <span>{transportLabel(shownTransport)}</span>}
                      <span>
                        {device.lastSeenAt > 0
                          ? t('settings.mobileRemote.deviceLastSeen', { time: formatUnixSeconds(device.lastSeenAt, locale) })
                          : t('settings.mobileRemote.deviceNeverSeen')}
                      </span>
                    </div>
                  </div>
                  <div className={styles.itemActions}>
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
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 3. Progressive Disclosure Advanced Settings Group */}
      <section className={styles.section} data-advanced-settings="">
        <div className={styles.sectionHead}>
          <div className={styles.sectionCopy}>
            <h3>{t('settings.mobileRemote.advancedGroupTitle')}</h3>
            <p>{t('settings.mobileRemote.advancedGroupDescription')}</p>
          </div>
        </div>

        <div className={styles.advancedStack}>
          {/* 3A. Collapsible: Network, Tailscale, Quick Tunnel & Self-Hosted Relay */}
          <div ref={networkCardRef} className={styles.disclosureCard} id="settings-mobile-network" data-collapsible="network">
            <button
              type="button"
              className={styles.disclosureTrigger}
              aria-expanded={networkOpen}
              onClick={() => setNetworkOpen((open) => !open)}
            >
              <div className={styles.tierCopy}>
                <strong>{t('settings.mobileRemote.advancedNetworkTitle')}</strong>
                <p>{networkSummary}</p>
              </div>
              <span className={styles.disclosureMeta}>
                {status.relay.state === 'error' && (
                  <Badge tone="danger" dot>{relayStateLabel(status.relay.state)}</Badge>
                )}
                {status.relay.state === 'connecting' && (
                  <Badge tone="info" dot>{relayStateLabel(status.relay.state)}</Badge>
                )}
                {quickTunnel.state === 'running' && (
                  <Badge tone="success" dot>{quickTunnelStateLabel(quickTunnel.state)}</Badge>
                )}
                <Icon name={networkOpen ? 'chevronDown' : 'chevronRight'} size={15} />
              </span>
            </button>

            {networkOpen && (
              <div className={styles.disclosureBody}>
                <div className={styles.networkToolbar}>
                  <p>{t('settings.mobileRemote.networkScenariosDescription')}</p>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={diagnosing}
                    data-diagnose-button=""
                    icon={<Icon name="shield" size={14} />}
                    onClick={() => void handleRunDiagnosis()}
                  >
                    {diagnosing ? t('settings.mobileRemote.diagnosing') : t('settings.mobileRemote.diagnoseButton')}
                  </Button>
                </div>

                {(config.relayUrl || status.relay.state !== 'disabled') && (
                  <RelayVerification
                    status={status}
                    onPair={openPairSubView}
                    onStatusChange={(next) => applyFreshStatus(next, false)}
                  />
                )}

                {diagnosis && (
                  <div className={styles.diagCard} data-diagnose-panel="">
                    <div className={styles.sectionTitleRow}>
                      <strong>{t('settings.mobileRemote.diagnoseTitle')}</strong>
                      <Badge tone="neutral">{formatUnixSeconds(diagnosis.checkedAt, locale)}</Badge>
                    </div>
                    <ul className={styles.diagList}>
                      {diagnosis.checks.map((check) => (
                        <li key={check.path} className={styles.diagItem} data-diagnose-path={check.path} data-diagnose-status={check.status}>
                          <div className={styles.diagItemHead}>
                            <strong>{t(`settings.mobileRemote.diagPath.${check.path}`)}</strong>
                            <div className={styles.sectionActions}>
                              {typeof check.latencyMs === 'number' && (
                                <Badge tone="neutral">{t('settings.mobileRemote.diagnoseLatency', { ms: check.latencyMs })}</Badge>
                              )}
                              <Badge tone={diagnosticStatusTone(check.status)} dot={check.status === 'ok' || check.status === 'error'}>
                                {t(`settings.mobileRemote.diagStatus.${check.status}`)}
                              </Badge>
                            </div>
                          </div>
                          <p className={styles.diagDetail}>
                            {t(`settings.mobileRemote.diagCode.${resolveDiagnosticCodeKey(check.code)}`)}
                          </p>
                          {/* Remote error strings and endpoint queries do not belong in user diagnostics. */}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className={styles.tierGrid}>
                  {/* Tier 1: Same Wi-Fi / LAN */}
                  <div className={styles.tierCard} data-network-tier="lan" data-ready={lanEndpoints.length > 0 || undefined}>
                    <div className={styles.tierHeader}>
                      <div className={styles.tierCopy}>
                        <strong>{t('settings.mobileRemote.tierLanTitle')}</strong>
                        <p>{t('settings.mobileRemote.tierLanSubtitle')}</p>
                      </div>
                      <Badge
                        tone={lanEndpoints.length > 0 ? 'success' : config.enabled ? 'warning' : 'neutral'}
                        dot={lanEndpoints.length > 0}
                      >
                        {lanEndpoints.length > 0
                          ? t('settings.mobileRemote.tierLanReady')
                          : config.enabled
                            ? t('settings.mobileRemote.tierLanUnavailable')
                            : t('settings.mobileRemote.tierLanStandby')}
                      </Badge>
                    </div>
                    {lanEndpoints.length > 0 ? (
                      <ul className={styles.endpointList}>
                        {lanEndpoints.map((ep, idx) => (
                          <li key={`${ep.url}-${idx}`} className={styles.endpointRow}>
                            <Badge tone="success">{transportLabel('lan')}</Badge>
                            <code>{ep.url}</code>
                          </li>
                        ))}
                      </ul>
                    ) : config.enabled ? (
                      <p className={styles.fieldHint}>{t('settings.mobileRemote.tierLanUnavailableHint')}</p>
                    ) : null}
                    <div className={styles.tierSubRow} data-mdns-control="">
                      <div className={styles.rowCopy}>
                        <div className={styles.sectionTitleRow}>
                          <strong>{t('settings.mobileRemote.mdnsLabel')}</strong>
                          <Badge tone={status.mdns?.active ? 'success' : 'neutral'} dot={Boolean(status.mdns?.active)}>
                            {status.mdns?.active
                              ? t('settings.mobileRemote.mdnsActive')
                              : t('settings.mobileRemote.mdnsInactive')}
                          </Badge>
                        </div>
                        <p>{t('settings.mobileRemote.mdnsHint')}</p>
                      </div>
                      <div className={styles.rowControl}>
                        <Switch
                          aria-label={t('settings.mobileRemote.mdnsLabel')}
                          checked={config.mdnsEnabled ?? true}
                          disabled={savingKey !== null}
                          onChange={(mdnsEnabled) => void applyConfigUpdate(
                            'mdnsEnabled',
                            { mdnsEnabled },
                            t('settings.mobileRemote.mdnsSaved'),
                          )}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Tier 2: Tailscale Zero-Config */}
                  <div className={styles.tierCard} data-network-tier="tailscale" data-ready={tailscaleEndpoints.length > 0 || undefined}>
                    <div className={styles.tierHeader}>
                      <div className={styles.tierCopy}>
                        <div className={styles.sectionTitleRow}>
                          <strong>{t('settings.mobileRemote.tierTailscaleTitle')}</strong>
                          {status.tailscale?.serveHttpsActive && (
                            <Badge tone="success" dot>{t('settings.mobileRemote.tailscaleServeActive')}</Badge>
                          )}
                        </div>
                        <p>{t('settings.mobileRemote.tierTailscaleSubtitle')}</p>
                      </div>
                      <Badge tone={tailscaleEndpoints.length > 0 ? 'success' : 'neutral'} dot={tailscaleEndpoints.length > 0}>
                        {tailscaleEndpoints.length > 0
                          ? t('settings.mobileRemote.tierTailscaleReady')
                          : t('settings.mobileRemote.tierTailscaleNotDetected')}
                      </Badge>
                    </div>
                    {tailscaleEndpoints.length > 0 ? (
                      <>
                        <ul className={styles.endpointList}>
                          {tailscaleEndpoints.map((ep, idx) => (
                            <li key={`${ep.url}-${idx}`} className={styles.endpointRow}>
                              <Badge tone="success">{transportLabel('tailscale')}</Badge>
                              <code>{ep.url}</code>
                            </li>
                          ))}
                        </ul>
                        {(status.tailscale?.serveHttpsUrl || status.tailscale?.magicDnsHost) && (
                          <div className={styles.sectionActions} data-tailscale-quick-fill="">
                            {status.tailscale.serveHttpsUrl && (
                              <>
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  disabled={savingKey !== null}
                                  onClick={() => {
                                    const url = status.tailscale?.serveHttpsUrl ?? '';
                                    setCompanionEntryUrlDraft(url);
                                    void applyConfigUpdate(
                                      'companionEntryUrl',
                                      { companionEntryUrl: url },
                                      t('settings.mobileRemote.companionEntryUrlSaved'),
                                    );
                                  }}
                                >
                                  {t('settings.mobileRemote.tailscaleFillEntryButton')}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={savingKey !== null}
                                  onClick={() => {
                                    const url = status.tailscale?.serveHttpsUrl ?? '';
                                    setTunnelUrlDraft(url);
                                    setNetworkOpen(true);
                                    setBanner({ tone: 'success', text: t('settings.mobileRemote.tailscaleEndpointFilled') });
                                  }}
                                >
                                  {t('settings.mobileRemote.tailscaleFillTunnelButton')}
                                </Button>
                              </>
                            )}
                            {!status.tailscale.serveHttpsUrl && status.tailscale.magicDnsHost && (
                              <span className={styles.fieldHint}>
                                {`${t('settings.mobileRemote.tailscaleMagicDnsLabel')}: ${status.tailscale.magicDnsHost}`}
                              </span>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <div className={styles.stepsBox}>
                        <strong>{t('settings.mobileRemote.tierTailscaleGuideTitle')}</strong>
                        <ul className={styles.stepsList}>
                          <li>{t('settings.mobileRemote.tierTailscaleStep1')}</li>
                          <li>{t('settings.mobileRemote.tierTailscaleStep2')}</li>
                          <li>{t('settings.mobileRemote.tierTailscaleStep3')}</li>
                        </ul>
                      </div>
                    )}
                  </div>

                  {/* Tier 3: Public Internet (Flattened directly inside Network disclosure — zero nested collapse, R10) */}
                  <div className={styles.tierCard} data-network-tier="advanced" data-ready={hasPublicConfigured || undefined}>
                    <div className={styles.tierHeader}>
                      <div className={styles.tierCopy}>
                        <strong>{t('settings.mobileRemote.tierAdvancedTitle')}</strong>
                        <p>
                          {hasPublicConfigured
                            ? t('settings.mobileRemote.tierAdvancedSummaryActive')
                            : t('settings.mobileRemote.tierAdvancedSummaryIdle')}
                        </p>
                      </div>
                      {hasPublicConfigured && (
                        <Badge tone="info" dot>{t('settings.mobileRemote.tierAdvancedSummaryActive')}</Badge>
                      )}
                    </div>

                    {/* 3A. Optional cloudflared quick tunnel */}
                    <div className={styles.subCard} data-quick-tunnel-card="">
                          <div className={styles.tierHeader}>
                            <div className={styles.tierCopy}>
                              <div className={styles.sectionTitleRow}>
                                <strong>{t('settings.mobileRemote.quickTunnelTitle')}</strong>
                                <Badge tone={quickTunnelBadgeTone(quickTunnel.state)} dot={quickTunnel.state === 'running' || quickTunnel.state === 'error'}>
                                  {quickTunnelStateLabel(quickTunnel.state)}
                                </Badge>
                              </div>
                              <p>{t('settings.mobileRemote.quickTunnelHint')}</p>
                            </div>
                            {quickTunnel.available && (
                              <div className={styles.sectionActions}>
                                {quickTunnel.state === 'running' || quickTunnel.state === 'starting' ? (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    disabled={savingKey !== null && savingKey !== 'quick-tunnel-start'}
                                    onClick={() => void handleStopQuickTunnel()}
                                  >
                                    {savingKey === 'quick-tunnel-stop'
                                      ? t('settings.mobileRemote.quickTunnelStopping')
                                      : t('settings.mobileRemote.quickTunnelStop')}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    disabled={!config.enabled || !status.running || Boolean(status.listenError) || savingKey !== null}
                                    title={!config.enabled ? t('settings.mobileRemote.quickTunnelEnableFirst') : undefined}
                                    onClick={() => void handleStartQuickTunnel()}
                                  >
                                    {savingKey === 'quick-tunnel-start'
                                      ? t('settings.mobileRemote.quickTunnelStarting')
                                      : quickTunnel.state === 'error'
                                        ? t('settings.mobileRemote.quickTunnelRestart')
                                        : t('settings.mobileRemote.quickTunnelStart')}
                                  </Button>
                                )}
                              </div>
                            )}
                          </div>

                          {!quickTunnel.available ? (
                            <div className={styles.stepsBox}>
                              <span>{t('settings.mobileRemote.quickTunnelNotInstalled')}</span>
                              <code className={styles.installSnippet}>{t('settings.mobileRemote.quickTunnelInstallCmd')}</code>
                            </div>
                          ) : (
                            <>
                              {!config.enabled && (
                                <p className={styles.fieldHint}>{t('settings.mobileRemote.quickTunnelEnableFirst')}</p>
                              )}
                              {quickTunnel.error && (
                                <StatusBanner tone="error">{quickTunnel.error}</StatusBanner>
                              )}
                              {quickTunnel.publicUrl && (
                                <div className={styles.endpointRow}>
                                  <Badge tone="success">{t('settings.mobileRemote.diagPath.quick_tunnel')}</Badge>
                                  <code>{quickTunnel.publicUrl}</code>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    icon={<Icon name={quickTunnelUrlCopied ? 'check' : 'copy'} size={13} />}
                                    onClick={async () => {
                                      const ok = await copyTextSafe(quickTunnel.publicUrl ?? '');
                                      if (mountedRef.current && ok) setQuickTunnelUrlCopied(true);
                                    }}
                                  >
                                    {quickTunnelUrlCopied
                                      ? t('settings.mobileRemote.quickTunnelUrlCopied')
                                      : t('settings.mobileRemote.quickTunnelCopyUrl')}
                                  </Button>
                                </div>
                              )}
                            </>
                          )}
                    </div>

                    {/* 3B. Custom Tunnel & Self-Hosted Relay */}
                    <form className={styles.subCard} onSubmit={handleSaveNetwork}>
                          <div className={styles.tierHeader}>
                            <div className={styles.tierCopy}>
                              <div className={styles.sectionTitleRow}>
                                <strong>{t('settings.mobileRemote.customRelayTitle')}</strong>
                                <Badge tone={relayBadgeTone(status.relay.state)} dot={status.relay.state !== 'disabled'}>
                                  {`${t('settings.mobileRemote.relayStatusLabel')}: ${relayStateLabel(status.relay.state)}`}
                                </Badge>
                              </div>
                              <p>{t('settings.mobileRemote.customRelayHint')}</p>
                            </div>
                            <div className={styles.sectionActions}>
                              {config.enabled && config.relayUrl.trim() && config.relayRoomId.trim() && config.hasRelayToken && (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  data-reconnect-relay=""
                                  disabled={savingKey !== null}
                                  icon={<Icon name="refresh" size={14} />}
                                  onClick={() => void handleReconnectRelay()}
                                >
                                  {savingKey === 'relay-reconnect'
                                    ? t('settings.mobileRemote.reconnectingRelay')
                                    : t('settings.mobileRemote.reconnectRelayButton')}
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                data-generate-relay-config=""
                                icon={<Icon name="sparkle" size={14} />}
                                onClick={handleGenerateRelayCredentials}
                              >
                                {t('settings.mobileRemote.relayGenerateButton')}
                              </Button>
                            </div>
                          </div>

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

                            <div className={styles.field}>
                              <div className={styles.fieldLabel}>
                                <label htmlFor={relayTokenId}>{t('settings.mobileRemote.relayTokenLabel')}</label>
                                {relayTokenDraft.trim() ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    icon={<Icon name={tokenCopy === 'copied' ? 'check' : 'copy'} size={13} />}
                                    onClick={() => void handleCopyRelayToken()}
                                  >
                                    {tokenCopy === 'copied'
                                      ? t('settings.mobileRemote.relayTokenCopied')
                                      : t('settings.mobileRemote.relayCopyToken')}
                                  </Button>
                                ) : config.hasRelayToken && (
                                  <Badge tone="success">{t('settings.mobileRemote.relayTokenConfigured')}</Badge>
                                )}
                              </div>
                              <input
                                id={relayTokenId}
                                ref={relayTokenInput}
                                type="password"
                                value={relayTokenDraft}
                                placeholder={config.hasRelayToken
                                  ? t('settings.mobileRemote.relayTokenPlaceholderConfigured')
                                  : t('settings.mobileRemote.relayTokenPlaceholderEmpty')}
                                onChange={(e) => { setRelayTokenDraft(e.currentTarget.value); setTokenCopy('idle'); }}
                              />
                              {tokenCopy === 'failed' && (
                                <span className={styles.fieldError} role="alert">{t('settings.mobileRemote.relayTokenCopyFailed')}</span>
                              )}
                            </div>
                          </div>

                          <div className={styles.field}>
                            <span className={styles.fieldLabel}>
                              <span>{t('settings.mobileRemote.relayDockerTitle')}</span>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-copy-docker-cmd=""
                                icon={<Icon name={dockerCopied ? 'check' : 'copy'} size={13} />}
                                onClick={() => void handleCopyDockerCommand()}
                              >
                                {dockerCopied
                                  ? t('settings.mobileRemote.relayDockerCopied')
                                  : t('settings.mobileRemote.relayCopyDockerButton')}
                              </Button>
                            </span>
                            <Segmented<'web' | 'relay'> size="sm" label={t('settings.mobileRemote.relayDockerTitle')}
                              value={withWeb ? 'web' : 'relay'}
                              onChange={(mode) => { setWithWeb(mode === 'web'); setDockerCopied(false); }}
                              options={[
                                { value: 'web', label: t('settings.mobileRemote.relayWithWeb') },
                                { value: 'relay', label: t('settings.mobileRemote.relayOnly') },
                              ]}
                            />
                            <p className={styles.fieldHint}>{t('settings.mobileRemote.relayDeployHint')}</p>
                            <pre className={styles.codeBlock}>{dockerCommand}</pre>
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
                            <Button type="submit" variant="secondary" size="sm" disabled={savingKey !== null}>
                              {t('settings.mobileRemote.saveNetworkButton')}
                            </Button>
                          </div>
                    </form>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 3B. Collapsible: Offline Notifications & Browser Push */}
          <div ref={notifyCardRef} className={styles.disclosureCard} id="settings-mobile-notify" data-collapsible="notify">
            <button
              type="button"
              className={styles.disclosureTrigger}
              aria-expanded={notifyOpen}
              onClick={() => setNotifyOpen((open) => !open)}
            >
              <div className={styles.tierCopy}>
                <strong>{t('settings.mobileRemote.advancedNotifyTitle')}</strong>
                <p>{notifySummary}</p>
              </div>
              <span className={styles.disclosureMeta}>
                <Icon name={notifyOpen ? 'chevronDown' : 'chevronRight'} size={15} />
              </span>
            </button>

            {notifyOpen && (
              <div className={styles.disclosureBody}>
                <div className={styles.sectionHead}>
                  <div className={styles.sectionCopy}>
                    <p>{t('settings.mobileRemote.notifyDescription')}</p>
                  </div>
                  <div className={styles.sectionActions}>
                    <Button
                      variant="secondary"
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

                  <div className={styles.row} data-web-push-control="">
                    <div className={styles.rowCopy}>
                      <div className={styles.sectionTitleRow}>
                        <strong>{t('settings.mobileRemote.webPushTitle')}</strong>
                        {status.webPush?.vapidReady && (
                          <Badge tone="success" dot>{t('settings.mobileRemote.webPushReady')}</Badge>
                        )}
                        {(status.webPush?.subscriptionCount ?? 0) > 0 && (
                          <Badge tone="info">
                            {t('settings.mobileRemote.webPushSubsCount', { count: status.webPush?.subscriptionCount ?? 0 })}
                          </Badge>
                        )}
                      </div>
                      <p>{t('settings.mobileRemote.webPushHint')}</p>
                    </div>
                    <div className={styles.rowControl}>
                      <Switch
                        aria-label={t('settings.mobileRemote.webPushEnabledLabel')}
                        checked={Boolean(config.webPushEnabled)}
                        disabled={savingKey !== null}
                        onChange={(webPushEnabled) => void applyConfigUpdate(
                          'webPushEnabled',
                          { webPushEnabled },
                          t('settings.mobileRemote.webPushSaved'),
                        )}
                      />
                    </div>
                  </div>
                </div>

                <form
                  className={styles.formCard}
                  data-companion-entry-form=""
                  onSubmit={(e) => {
                    e.preventDefault();
                    void applyConfigUpdate(
                      'companionEntryUrl',
                      { companionEntryUrl: companionEntryUrlDraft.trim() },
                      t('settings.mobileRemote.companionEntryUrlSaved'),
                    );
                  }}
                >
                  <label className={`${styles.field} ${styles.fieldFull}`} htmlFor={companionEntryUrlId}>
                    <span className={styles.fieldLabel}>{t('settings.mobileRemote.companionEntryUrlLabel')}</span>
                    <input
                      id={companionEntryUrlId}
                      type="url"
                      value={companionEntryUrlDraft}
                      placeholder={t('settings.mobileRemote.companionEntryUrlPlaceholder')}
                      onChange={(e) => setCompanionEntryUrlDraft(e.currentTarget.value)}
                    />
                    <span className={styles.fieldHint}>{t('settings.mobileRemote.companionEntryUrlHint')}</span>
                  </label>
                  <div className={styles.formActions}>
                    {(status.tailscale?.serveHttpsUrl || quickTunnel.publicUrl) && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={savingKey !== null}
                        onClick={() => {
                          const detected = status.tailscale?.serveHttpsUrl || quickTunnel.publicUrl || '';
                          if (detected) setCompanionEntryUrlDraft(detected);
                        }}
                      >
                        {t('settings.mobileRemote.companionEntryUrlUseDetected')}
                      </Button>
                    )}
                    <Button type="submit" variant="secondary" size="sm" disabled={savingKey !== null}>
                      {t('settings.mobileRemote.companionEntryUrlSaveButton')}
                    </Button>
                  </div>
                </form>

                <form
                  className={styles.formCard}
                  data-vapid-subject-form=""
                  onSubmit={handleSaveVapidSubject}
                >
                  <label className={`${styles.field} ${styles.fieldFull}`} htmlFor={vapidSubjectId}>
                    <span className={styles.fieldLabel}>{t('settings.mobileRemote.vapidSubjectLabel')}</span>
                    <input
                      id={vapidSubjectId}
                      type="text"
                      value={vapidSubjectDraft}
                      placeholder={t('settings.mobileRemote.vapidSubjectPlaceholder')}
                      onChange={(e) => {
                        setVapidSubjectDraft(e.currentTarget.value);
                        if (vapidSubjectError) setVapidSubjectError('');
                      }}
                    />
                    <span className={styles.fieldHint}>{t('settings.mobileRemote.vapidSubjectHint')}</span>
                    {vapidSubjectError && (
                      <span className={styles.fieldError} role="alert" data-vapid-subject-error="">
                        {vapidSubjectError}
                      </span>
                    )}
                  </label>
                  <div className={styles.formActions}>
                    {vapidSubjectDraft.trim() !== DEFAULT_VAPID_SUBJECT && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={savingKey !== null}
                        onClick={() => {
                          setVapidSubjectDraft(DEFAULT_VAPID_SUBJECT);
                          setVapidSubjectError('');
                        }}
                      >
                        {t('settings.mobileRemote.vapidSubjectResetButton')}
                      </Button>
                    )}
                    <Button type="submit" variant="secondary" size="sm" disabled={savingKey !== null}>
                      {t('settings.mobileRemote.vapidSubjectSaveButton')}
                    </Button>
                  </div>
                </form>

                {channels.length === 0 ? (
                  <StatePanel layout="inline" state="empty" icon="smartphone" title={t('settings.mobileRemote.notifyEmptyTitle')} detail={t('settings.mobileRemote.notifyEmptyDetail')} />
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
                              <span>{notifyKindLabel(channel.kind)}</span>
                              <code>{channel.endpointUrl}</code>
                              {channel.lastSentAt ? (
                                <span>
                                  {t('settings.mobileRemote.notifyLastSent', {
                                    time: formatUnixSeconds(channel.lastSentAt, locale),
                                  })}
                                </span>
                              ) : null}
                            </div>
                            <div className={styles.itemMeta}>
                              {channel.events.map((ev) => (
                                <span key={ev}>{notifyEventLabel(ev)}</span>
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
              </div>
            )}
          </div>

          {/* 3C. Collapsible: Security Boundaries, Host/Port & Audit Log */}
          <div ref={securityCardRef} className={styles.disclosureCard} id="settings-mobile-security" data-collapsible="security">
            <button
              type="button"
              className={styles.disclosureTrigger}
              aria-expanded={securityOpen}
              onClick={() => setSecurityOpen((open) => !open)}
            >
              <div className={styles.tierCopy}>
                <strong>{t('settings.mobileRemote.advancedSecurityTitle')}</strong>
                <p>
                  {t('settings.mobileRemote.advancedSecuritySummary', {
                    port: config.bindPort,
                    rules: config.allowPersistentRules
                      ? t('settings.mobileRemote.advancedSecurityRulesUnlocked')
                      : t('settings.mobileRemote.advancedSecurityRulesLocked'),
                  })}
                </p>
              </div>
              <span className={styles.disclosureMeta}>
                <Icon name={securityOpen ? 'chevronDown' : 'chevronRight'} size={15} />
              </span>
            </button>

            {securityOpen && (
              <div className={styles.disclosureBody}>
                {!elevateRedline && redlineNoticeCard}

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
              </div>
            )}
          </div>
        </div>
      </section>
        </>
      )}
    </div>
  );
}

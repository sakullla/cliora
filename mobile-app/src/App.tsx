import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { applyAcpEvent, applyAcpEvents, acpIsLive } from '@cliora/features/sessions/acpSession';
import { MobileI18nProvider, useMobileI18n } from './i18n/mobileI18n';
import {
  consumePendingHashPairing,
  getWebCompanionEngine,
  isWebCompanionRuntime,
  mobileApi,
  normalizeCommandError,
  remoteRpc,
  subscribeCompanionEvents,
  subscribeLocalNotificationActions,
  subscribeLocalNotifications,
  type WebHashPairingLaunch,
} from './lib/mobileClient';
import {
  consumeWindowDeepLinkParams,
  registerPwaServiceWorker,
  type PwaSwHandle,
} from './lib/pwaServiceWorker';
import { activityKey, knownNotificationKind, notificationEnabled, recordActivity, type ActivityNotice } from './lib/notificationPreferences';
import { useMobileViewport } from './hooks/useMobileViewport';
import { useWideLayout } from './hooks/useWideLayout';
import {
  buildPinnedAttentionList,
  buildRemoteHostLookup,
  matchesAttentionTarget,
  groupAttention,
  preferRecentSnapshot,
  uniqueSecretNotices,
  classifyPairingError,
  DEFAULT_DOCUMENT_TITLE,
  deriveCapabilities,
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  formatUnreadDocumentTitle,
  isLanOnlyEndpoints,
  resolveEffectiveConnectionState,
  resolveNotificationNavigationTarget,
  shouldAutoConnectOnBootstrap,
  shouldSuppressSessionNotification,
} from './models/companionModels';
import {
  loadObservedAcpConfigCatalog,
  recordObservedAcpConfig,
} from './models/launcherModels';
import type {
  AcpSessionSnapshot,
  ActiveSessionRoute,
  AppTab,
  AttentionItem,
  CompanionEvent,
  ConnectionStatus,
  DeviceIdentitySummary,
  EndpointCandidate,
  HistorySession,
  HostProfileSummary,
  LaunchCatalogPayload,
  LaunchResult,
  LocalNotificationPayload,
  LocalNotificationRoute,
  NativeCapabilities,
  OverviewFetchResult,
  PairOutcome,
  PtyGridState,
  PtyReplayPayload,
  RemoteAcpConfigCatalogEntry,
  RemoteLaunchInteraction,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  SessionEndedInfo,
  WorkbenchSession,
  WorkbenchSnapshotPayload,
} from './types/companion';
import { ConnectionBanner } from './components/ConnectionBanner';
import { WorkbenchView, type CrossHostAttentionEntry } from './components/WorkbenchView';
import { AcpSessionView } from './components/AcpSessionView';
import { PtySessionView, type PtyReadingPosition } from './components/PtySessionView';
import { OverviewView } from './components/OverviewView';
import { HostsView } from './components/HostsView';
import { PairingSheet } from './components/PairingSheet';
import { QuickLaunchSheet } from './components/QuickLaunchSheet';
import { SessionLauncher } from './components/SessionLauncher';
import {
  IconAutoTheme,
  IconBolt,
  IconChevronRight,
  IconChart,
  IconDesktop,
  IconMoon,
  IconSearch,
  IconSun,
} from './components/Icons';
import { MobileThemeProvider, useMobileTheme } from './components/MobileThemeProvider';

const DEFAULT_CONNECTION_STATUS: ConnectionStatus = {
  hostId: null,
  hostName: null,
  state: 'host_offline',
  activeTransport: null,
  activeEndpoint: null,
  permission: null,
  allowPersistentRules: false,
  sessionBindingId: null,
  reason: null,
  attemptCount: 0,
  lastConnectedAt: null,
  routeAttempts: [],
};

function isImeEventComposing(
  event: KeyboardEvent | React.KeyboardEvent,
  composingFlag = false,
): boolean {
  if (composingFlag) return true;
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return Boolean(native.isComposing || (native as { keyCode?: number }).keyCode === 229);
}

function CompanionAppInner() {
  useMobileViewport();
  const isWide = useWideLayout();
  const [railCollapsed, setRailCollapsed] = useState(false);
  const { t, locale, toggleLocale } = useMobileI18n();
  const { themePreference, cycleTheme } = useMobileTheme();
  const [tab, setTab] = useState<AppTab>('workbench');
  const [activeSession, setActiveSession] = useState<ActiveSessionRoute | null>(null);
  const [bootstrapping, setBootstrapping] = useState(true);
  const [workbenchRefreshing, setWorkbenchRefreshing] = useState(false);
  const [autoPairingFromHash, setAutoPairingFromHash] = useState(false);
  const [pairSheetInitialUri, setPairSheetInitialUri] = useState<string | null>(null);
  const [pairSheetInitialError, setPairSheetInitialError] = useState<string | null>(null);

  const [identity, setIdentity] = useState<DeviceIdentitySummary | null>(null);
  const [nativeCaps, setNativeCaps] = useState<NativeCapabilities | null>(null);
  const [hosts, setHosts] = useState<HostProfileSummary[]>([]);
  const [activeHostId, setActiveHostId] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>(DEFAULT_CONNECTION_STATUS);
  const [connectionStatusByHost, setConnectionStatusByHost] = useState<
    Record<string, ConnectionStatus>
  >({});
  const [attentionByHost, setAttentionByHost] = useState<Record<string, AttentionItem[]>>({});
  const [secretNoticesByHost, setSecretNoticesByHost] = useState<
    Record<string, SecretApprovalReadonlyNotice[]>
  >({});

  const [attention, setAttention] = useState<AttentionItem[]>([]);
  const [secretNotices, setSecretNotices] = useState<SecretApprovalReadonlyNotice[]>([]);
  const [acpSessions, setAcpSessions] = useState<Record<string, AcpSessionSnapshot>>({});
  const [ptySessions, setPtySessions] = useState<Record<string, WorkbenchSession>>({});
  const [ptyGrids, setPtyGrids] = useState<Record<string, PtyGridState>>({});
  const [ptyOutputMap, setPtyOutputMap] = useState<
    Record<string, Array<{ seq: number; offset: number; dataBase64: string }>>
  >({});
  const [ptyReconnectReplays, setPtyReconnectReplays] = useState<
    Record<string, { seq: number; replay: PtyReplayPayload }>
  >({});
  const [unattachedRemote, setUnattachedRemote] = useState<RemoteSessionIndexEntry[]>([]);
  const [endedSessions, setEndedSessions] = useState<Record<string, SessionEndedInfo>>({});
  const [worktreeRefreshTokens, setWorktreeRefreshTokens] = useState<Record<string, number>>({});
  const [worktreeDiffCounts, setWorktreeDiffCounts] = useState<Record<string, number>>({});

  const [overview, setOverview] = useState<OverviewFetchResult | null>(null);
  const [launchCatalog, setLaunchCatalog] = useState<LaunchCatalogPayload | null>(null);
  const [observedConfigCatalog, setObservedConfigCatalog] = useState<
    RemoteAcpConfigCatalogEntry[]
  >([]);
  const [attachingId, setAttachingId] = useState<string | null>(null);

  const [pairSheetOpen, setPairSheetOpen] = useState(false);
  const [launchSheetOpen, setLaunchSheetOpen] = useState(false);
  const [wideLauncherOpen, setWideLauncherOpen] = useState(false);
  const [launcherInitialMode, setLauncherInitialMode] = useState<'new' | 'resume'>('new');
  const [resumeTarget, setResumeTarget] = useState<HistorySession | null>(null);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [quickSwitcherQuery, setQuickSwitcherQuery] = useState('');
  const [quickSwitcherIndex, setQuickSwitcherIndex] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityNotice[]>([]);
  const markRead = useCallback((key?: string) => {
    setActivity((prev) => prev.map((entry) => !entry.read && (!key || entry.key === key)
      ? { ...entry, read: true } : entry));
  }, []);
  const [inAppNotification, setInAppNotification] = useState<LocalNotificationPayload | null>(null);
  const [pwaUpdateAvailable, setPwaUpdateAvailable] = useState(false);
  const pwaSwRef = useRef<PwaSwHandle | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const acpPositions = useRef(new Map<string, number>());
  const ptyPositions = useRef(new Map<string, { current: PtyReadingPosition | null }>());
  const lastNotifications = useRef(new Map<string, number>());
  const notifTimerRef = useRef<number | null>(null);
  const quickSwitcherComposingRef = useRef(false);
  const quickSwitcherInputRef = useRef<HTMLInputElement | null>(null);
  const ptyChunkSeqRef = useRef(0);
  const ptyReplaySeqRef = useRef(0);
  const isWideRef = useRef(isWide);
  isWideRef.current = isWide;
  const activeSessionRef = useRef<ActiveSessionRoute | null>(null);
  activeSessionRef.current = activeSession;
  const tabRef = useRef<AppTab>('workbench');
  tabRef.current = tab;
  const activeHostIdRef = useRef<string | null>(null);
  activeHostIdRef.current = activeHostId;
  const hostsRef = useRef<HostProfileSummary[]>([]);
  hostsRef.current = hosts;
  const ptySessionsRef = useRef<Record<string, WorkbenchSession>>({});
  ptySessionsRef.current = ptySessions;
  const acpSessionsRef = useRef<Record<string, AcpSessionSnapshot>>({});
  acpSessionsRef.current = acpSessions;
  const connectionStatusRef = useRef<ConnectionStatus>(DEFAULT_CONNECTION_STATUS);
  connectionStatusRef.current = connectionStatus;
  const connectionStatusByHostRef = useRef<Record<string, ConnectionStatus>>({});
  connectionStatusByHostRef.current = connectionStatusByHost;
  const attentionByHostRef = useRef<Record<string, AttentionItem[]>>({});
  attentionByHostRef.current = attentionByHost;
  const secretNoticesByHostRef = useRef<Record<string, SecretApprovalReadonlyNotice[]>>({});
  secretNoticesByHostRef.current = secretNoticesByHost;
  const tRef = useRef(t);
  tRef.current = t;
  const identityRef = useRef<DeviceIdentitySummary | null>(null);
  identityRef.current = identity;

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const dismissInAppNotification = useCallback(() => {
    if (notifTimerRef.current) {
      window.clearTimeout(notifTimerRef.current);
      notifTimerRef.current = null;
    }
    setInAppNotification(null);
  }, []);

  const showInAppNotification = useCallback((payload: LocalNotificationPayload) => {
    const key = activityKey(payload);
    const recent = lastNotifications.current;
    if ((recent.get(key) ?? -1) >= payload.timestamp) return;
    recent.set(key, payload.timestamp);
    if (recent.size > 128) recent.delete(recent.keys().next().value!);
    const host = hostsRef.current.find((h) => h.hostId === payload.hostId);
    if (!host || host.enabled === false || !notificationEnabled(payload.hostId, payload.kind)) return;
    setActivity((prev) => recordActivity(prev, payload, host.hostName));
    setInAppNotification({ ...payload, hostName: host.hostName, title: '', body: '' });
    if (notifTimerRef.current) {
      window.clearTimeout(notifTimerRef.current);
    }
    notifTimerRef.current = window.setTimeout(() => {
      notifTimerRef.current = null;
      setInAppNotification(null);
    }, 10_000);
  }, []);

  useEffect(() => {
    if (!overview || overview.fromCache || overview.hostId !== activeHostId) return;
    const depleted = overview.snapshot.quota_items.some((item) =>
      item.supported && item.enabled !== false && item.status === 'ok'
      && item.cache?.success?.result.metrics.some((metric) => !metric.unlimited
        && (metric.remaining === 0 || (metric.sourcePercent ?? 0) >= 100)));
    if (depleted) {
      showInAppNotification({
        id: 'quota', kind: 'quota', hostId: overview.hostId, hostName: overview.hostName,
        title: '', body: '', timestamp: overview.cachedAt,
      });
    }
  }, [overview, activeHostId, showInAppNotification]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (notifTimerRef.current) window.clearTimeout(notifTimerRef.current);
    };
  }, []);

  const clearHostScopedState = useCallback(() => {
    setActiveSession(null);
    setAttention([]);
    setSecretNotices([]);
    setAcpSessions({});
    acpSessionsRef.current = {};
    setPtySessions({});
    ptySessionsRef.current = {};
    setPtyGrids({});
    setPtyOutputMap({});
    setPtyReconnectReplays({});
    setUnattachedRemote([]);
    setEndedSessions({});
    setWorktreeRefreshTokens({});
    setWorktreeDiffCounts({});
    setOverview(null);
    setLaunchCatalog(null);
    setWideLauncherOpen(false);
    setResumeTarget(null);
  }, []);

  // Load persisted per-host observed ACP config catalog on host switch (R6)
  useEffect(() => {
    setObservedConfigCatalog(loadObservedAcpConfigCatalog(activeHostId));
  }, [activeHostId]);

  // Continuously observe live ACP session configs into per-host local catalog (R6)
  useEffect(() => {
    if (!activeHostId) return;
    let latestEntries: RemoteAcpConfigCatalogEntry[] | null = null;
    for (const snap of Object.values(acpSessions)) {
      if (!snap.config) continue;
      const res = recordObservedAcpConfig(activeHostId, snap);
      if (res.changed) {
        latestEntries = res.entries;
      }
    }
    if (latestEntries) {
      setObservedConfigCatalog(latestEntries);
    }
  }, [activeHostId, acpSessions]);

  // Transfer narrow sheet launcher into wide canvas smoothly when resizing across 960px
  useEffect(() => {
    if (isWide && launchSheetOpen) {
      setLaunchSheetOpen(false);
      setTab('workbench');
      setWideLauncherOpen(true);
    }
  }, [isWide, launchSheetOpen]);

  const refreshLaunchCatalog = useCallback(async (): Promise<LaunchCatalogPayload | null> => {
    const requestedHostId = activeHostIdRef.current;
    try {
      const data = await remoteRpc.launchCatalog();
      if (activeHostIdRef.current === requestedHostId) {
        setLaunchCatalog(data);
      }
      return data;
    } catch {
      return null;
    }
  }, []);

  const openLauncher = useCallback(
    (mode: 'new' | 'resume' = 'new', resumeSession: HistorySession | null = null) => {
      setLauncherInitialMode(resumeSession ? 'resume' : mode);
      setResumeTarget(resumeSession);
      if (isWideRef.current) {
        setTab('workbench');
        setWideLauncherOpen(true);
        setLaunchSheetOpen(false);
      } else {
        setLaunchSheetOpen(true);
        setWideLauncherOpen(false);
      }
    },
    [],
  );

  const updateHostConnectionStatus = useCallback((status: ConnectionStatus) => {
    const hid = status.hostId;
    if (hid) {
      setConnectionStatusByHost((prev) => {
        const next = { ...prev, [hid]: status };
        connectionStatusByHostRef.current = next;
        return next;
      });
    }
    if (!hid || hid === activeHostIdRef.current) {
      setConnectionStatus(status);
      connectionStatusRef.current = status;
    }
  }, []);

  const clearHostAttention = useCallback((hostId: string) => {
    setAttentionByHost((prev) => {
      if (!(hostId in prev) || prev[hostId].length === 0) return prev;
      const next = { ...prev, [hostId]: [] };
      attentionByHostRef.current = next;
      return next;
    });
    setSecretNoticesByHost((prev) => {
      if (!(hostId in prev) || prev[hostId].length === 0) return prev;
      const next = { ...prev, [hostId]: [] };
      secretNoticesByHostRef.current = next;
      return next;
    });
    if (activeHostIdRef.current === hostId) {
      setAttention([]);
      setSecretNotices([]);
    }
  }, []);

  const syncHostAttentionFromRemote = useCallback(async (hostId: string) => {
    try {
      const res = await remoteRpc.attentionList(hostId);
      const nextItems = res.items ?? [];
      const nextSecrets = uniqueSecretNotices(res.secret_notices ?? []);
      setAttentionByHost((prev) => {
        const next = { ...prev, [hostId]: nextItems };
        attentionByHostRef.current = next;
        return next;
      });
      setSecretNoticesByHost((prev) => {
        const next = { ...prev, [hostId]: nextSecrets };
        secretNoticesByHostRef.current = next;
        return next;
      });
      if (activeHostIdRef.current === hostId) {
        setAttention(nextItems);
        setSecretNotices(nextSecrets);
      }
    } catch {
      // Ignore transient background attention refresh errors
    }
  }, []);

  const loadWorkbench = useCallback(async (): Promise<WorkbenchSnapshotPayload | null> => {
    try {
      const requestedHostId = activeHostIdRef.current;
      const snap = await remoteRpc.workbenchSnapshot();
      if (activeHostIdRef.current !== requestedHostId) return null;
      if (snap.host_id && requestedHostId && snap.host_id !== requestedHostId) return null;
      const nextAttention = snap.attention ?? [];
      const nextSecrets = uniqueSecretNotices(snap.secret_notices ?? []);
      setAttention(nextAttention);
      setSecretNotices(nextSecrets);
      if (requestedHostId) {
        setAttentionByHost((prev) => {
          const next = { ...prev, [requestedHostId]: nextAttention };
          attentionByHostRef.current = next;
          return next;
        });
        setSecretNoticesByHost((prev) => {
          const next = { ...prev, [requestedHostId]: nextSecrets };
          secretNoticesByHostRef.current = next;
          return next;
        });
      }
      const nextAcp: Record<string, AcpSessionSnapshot> = {};
      for (const s of snap.acp_sessions ?? []) {
        nextAcp[s.id] = preferRecentSnapshot(acpSessionsRef.current[s.id], s);
      }
      setAcpSessions(nextAcp);
      acpSessionsRef.current = nextAcp;
      const nextPty: Record<string, WorkbenchSession> = {};
      for (const p of snap.pty_sessions ?? []) {
        nextPty[p.id] = p;
      }
      setPtySessions(nextPty);
      ptySessionsRef.current = nextPty;
      const nextGrids: Record<string, PtyGridState> = {};
      for (const g of snap.pty_grids ?? []) {
        nextGrids[g.session_id] = g;
      }
      setPtyGrids(nextGrids);
      setUnattachedRemote(snap.unattached_remote_sessions ?? []);
      remoteRpc
        .launchCatalog()
        .then((catalog) => {
          if (activeHostIdRef.current === requestedHostId) {
            setLaunchCatalog(catalog);
          }
        })
        .catch(() => {});
      return snap;
    } catch {
      // Connection banner handles offline / reconnecting state cleanly
      return null;
    }
  }, []);

  const refreshAcpSnapshot = useCallback(
    async (sessionId: string, requireFresh = false): Promise<AcpSessionSnapshot | null> => {
      const requestedHostId = activeHostIdRef.current;
      try {
        const received = await remoteRpc.acpGetSnapshot(sessionId, requestedHostId);
        if (activeHostIdRef.current !== requestedHostId || received.id !== sessionId) return null;
        const snap = preferRecentSnapshot(acpSessionsRef.current[sessionId], received);
        if (requireFresh && snap !== received) return null;
        setAcpSessions((prev) => {
          const next = { ...prev, [snap.id]: preferRecentSnapshot(prev[snap.id], snap) };
          acpSessionsRef.current = next;
          return next;
        });
        if (!acpIsLive(snap)) {
          setEndedSessions((prev) => ({
            ...prev,
            [snap.id]: {
              sessionId: snap.id,
              reason: snap.endReason || snap.state,
              exitCode: null,
              endedAt: Math.floor(Date.now() / 1000),
            },
          }));
        } else {
          setEndedSessions((prev) => {
            if (!(snap.id in prev)) return prev;
            const next = { ...prev };
            delete next[snap.id];
            return next;
          });
        }
        return snap;
      } catch (err) {
        if (activeHostIdRef.current === requestedHostId) {
          showToast(normalizeCommandError(err).message);
        }
        return null;
      }
    },
    [showToast],
  );

  const openTargetSessionRoute = useCallback(
    async (
      route: ActiveSessionRoute | null | undefined,
      snapshot?: WorkbenchSnapshotPayload | null,
    ) => {
      if (!route?.sessionId) return;
      const targetId = route.sessionId;
      const ptyList = snapshot?.pty_sessions ?? Object.values(ptySessionsRef.current);
      const acpList = snapshot?.acp_sessions ?? Object.values(acpSessionsRef.current);

      if (route.kind === 'pty' || ptyList.some((p) => p.id === targetId)) {
        if (ptyList.some((p) => p.id === targetId)) {
          setActiveSession({ kind: 'pty', sessionId: targetId });
        }
        return;
      }

      if (acpList.some((a) => a.id === targetId)) {
        setActiveSession({ kind: 'acp', sessionId: targetId });
        return;
      }

      const snap = await refreshAcpSnapshot(targetId);
      if (snap && snap.id === targetId) {
        setActiveSession({ kind: 'acp', sessionId: targetId });
      }
    },
    [refreshAcpSnapshot],
  );

  const handleHashPairingLaunch = useCallback(
    async (launch: WebHashPairingLaunch, fallbackDeviceName?: string | null): Promise<boolean> => {
      setAutoPairingFromHash(true);
      try {
        const outcome = await mobileApi.pairHost(launch.uri, fallbackDeviceName ?? null);
        const list = await mobileApi.listHosts();
        setHosts(list.hosts);
        hostsRef.current = list.hosts;
        clearHostScopedState();
        setActiveHostId(outcome.host.hostId);
        activeHostIdRef.current = outcome.host.hostId;
        const status = await mobileApi.selectHost(outcome.host.hostId, true);
        if (activeHostIdRef.current !== outcome.host.hostId) return true;
        updateHostConnectionStatus(status);
        setTab('workbench');
        if (status.state === 'connected') {
          const snap = await loadWorkbench();
          if (launch.targetSessionId && activeHostIdRef.current === outcome.host.hostId) {
            await openTargetSessionRoute(
              {
                kind: launch.targetSessionKind ?? 'acp',
                sessionId: launch.targetSessionId,
              },
              snap,
            );
          }
        }
        return true;
      } catch (err) {
        const norm = normalizeCommandError(err);
        let lanOnly = false;
        if (norm.code === 'reconnecting' || norm.code === 'host_offline') {
          const inspected = await mobileApi.inspectPairingUri(launch.uri).catch(() => null);
          lanOnly = isLanOnlyEndpoints(inspected?.endpoints);
        }
        const errCode = classifyPairingError(norm, { lanOnly });
        const msg = tRef.current(`pair.error.${errCode}`);
        setPairSheetInitialUri(launch.uri);
        setPairSheetInitialError(msg);
        setPairSheetOpen(true);
        return false;
      } finally {
        setAutoPairingFromHash(false);
      }
    },
    [clearHostScopedState, loadWorkbench, openTargetSessionRoute],
  );

  const handleHashPairingLaunchRef = useRef(handleHashPairingLaunch);
  handleHashPairingLaunchRef.current = handleHashPairingLaunch;

  useEffect(() => {
    let cancelled = false;

    const runBootstrap = async () => {
      try {
        const [ident, hostList, conn, caps, allStatuses] = await Promise.all([
          mobileApi.getDeviceIdentity(),
          mobileApi.listHosts(),
          mobileApi.getConnectionStatus(),
          mobileApi.nativeCapabilities(),
          mobileApi.getAllConnectionStatuses().catch(() => null),
        ]);
        if (cancelled) return;
        setIdentity(ident);
        identityRef.current = ident;
        setHosts(hostList.hosts);
        hostsRef.current = hostList.hosts;
        setNativeCaps(caps);

        if (allStatuses && typeof allStatuses === 'object') {
          setConnectionStatusByHost(allStatuses);
          connectionStatusByHostRef.current = allStatuses;
        } else if (conn.hostId) {
          const seeded = { [conn.hostId]: conn };
          setConnectionStatusByHost(seeded);
          connectionStatusByHostRef.current = seeded;
        }

        // Consume `#pair=...&session=...&kind=...` immediately on launch (R2, ADR-2).
        // If hash pairing fails (e.g. expired/replayed/unreachable), fall through to restore
        // any existing paired workspace so closing PairingSheet never strands the user empty.
        const pendingHash = consumePendingHashPairing();
        if (pendingHash) {
          setBootstrapping(false);
          const paired = await handleHashPairingLaunchRef.current(pendingHash, ident.deviceName);
          if (paired || cancelled) return;
        }

        // Consume R9 desensitized deep-link params (`?hostId=...&sessionId=...`) from Web Push or external notifications.
        const pendingDeepLink = consumeWindowDeepLinkParams();
        if (pendingDeepLink && (pendingDeepLink.hostId || pendingDeepLink.sessionId)) {
          const targetHostId =
            pendingDeepLink.hostId && hostList.hosts.some((h) => h.hostId === pendingDeepLink.hostId)
              ? pendingDeepLink.hostId
              : hostList.activeHostId ?? hostList.hosts[0]?.hostId ?? null;
          if (targetHostId) {
            setBootstrapping(false);
            await navigateFromNotificationRouteRef.current({
              hostId: targetHostId,
              sessionId: pendingDeepLink.sessionId,
              sessionKind: pendingDeepLink.sessionKind,
              kind: pendingDeepLink.kind ?? 'approval',
            });
            if (cancelled) return;
            return;
          }
        }

        const initialHostId = hostList.activeHostId ?? null;
        setActiveHostId(initialHostId);
        activeHostIdRef.current = initialHostId;
        const initialHost = initialHostId
          ? hostList.hosts.find((h) => h.hostId === initialHostId) ?? null
          : null;
        const initialHostEnabled = initialHost?.enabled !== false;

        let effectiveConn = conn;
        if (initialHostEnabled && shouldAutoConnectOnBootstrap(initialHostId, conn)) {
          const connectingStatus: ConnectionStatus = {
            ...conn,
            hostId: initialHostId,
            state: 'reconnecting',
            attemptCount: Math.max(1, conn.attemptCount),
          };
          updateHostConnectionStatus(connectingStatus);
          try {
            effectiveConn = await mobileApi.connect(initialHostId);
          } catch {
            effectiveConn = await mobileApi.getConnectionStatus().catch(() => conn);
          }
          if (cancelled || activeHostIdRef.current !== initialHostId) return;
        }
        if (cancelled || activeHostIdRef.current !== initialHostId) return;
        updateHostConnectionStatus(effectiveConn);

        // Concurrently connect other enabled desktop hosts in the bounded pool (R6)
        const otherEnabledHosts = hostList.hosts.filter(
          (h) => h.enabled !== false && h.hostId !== initialHostId,
        );
        if (otherEnabledHosts.length > 0) {
          mobileApi
            .connectEnabledHosts()
            .then((statuses) => {
              if (cancelled || !statuses || typeof statuses !== 'object') return;
              setConnectionStatusByHost((prev) => {
                const next = { ...prev, ...statuses };
                connectionStatusByHostRef.current = next;
                return next;
              });
              for (const [hid, st] of Object.entries(statuses)) {
                const h = hostList.hosts.find((item) => item.hostId === hid);
                if (hid !== activeHostIdRef.current && h?.enabled !== false && st.state === 'connected') {
                  void syncHostAttentionFromRemote(hid);
                }
              }
            })
            .catch(() => {});
        } else if (allStatuses) {
          for (const [hid, st] of Object.entries(allStatuses)) {
            const h = hostList.hosts.find((item) => item.hostId === hid);
            if (hid !== initialHostId && h?.enabled !== false && st.state === 'connected') {
              void syncHostAttentionFromRemote(hid);
            }
          }
        }

        if (initialHostId && initialHostEnabled && effectiveConn.state === 'connected') {
          await loadWorkbench();
          if (cancelled || activeHostIdRef.current !== initialHostId) return;
          mobileApi
            .getOverview(initialHostId, false)
            .then((res) => {
              if (!cancelled && activeHostIdRef.current === initialHostId) {
                setOverview(res);
              }
            })
            .catch(() => {});
        } else if (initialHostId) {
          mobileApi
            .getOverview(initialHostId, true)
            .then((res) => {
              if (!cancelled && activeHostIdRef.current === initialHostId) {
                setOverview(res);
              }
            })
            .catch(() => {});
        }
      } finally {
        if (!cancelled) {
          setBootstrapping(false);
        }
      }
    };

    void runBootstrap();
    return () => {
      cancelled = true;
    };
  }, [loadWorkbench]);

  // Listen for runtime `#pair=...` hash launches (e.g. second QR scan in open PWA tab)
  useEffect(() => {
    const onHashChange = () => {
      const pending = consumePendingHashPairing();
      if (pending) {
        void handleHashPairingLaunchRef.current(pending, identityRef.current?.deviceName ?? null);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Close floating host popover on Escape (capture phase so lower overlays stay intact)
  useEffect(() => {
    if (!hostMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Escape' || isImeEventComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setHostMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [hostMenuOpen]);

  // Foreground resume hook for mobile OS wake-ups (R2, R6 multi-host pool)
  useEffect(() => {
    const onVisibility = () => {
      const requestedHostId = activeHostIdRef.current;
      if (document.visibilityState === 'visible' && requestedHostId) {
        mobileApi
          .notifyForeground()
          .then((status) => {
            if (activeHostIdRef.current !== requestedHostId) return;
            updateHostConnectionStatus(status);
            if (status.state === 'connected') {
              void loadWorkbench();
            }
            mobileApi
              .getAllConnectionStatuses()
              .then((all) => {
                if (all && typeof all === 'object') {
                  setConnectionStatusByHost((prev) => {
                    const next = { ...prev, ...all };
                    connectionStatusByHostRef.current = next;
                    return next;
                  });
                  for (const [hid, st] of Object.entries(all)) {
                    if (st.state === 'host_offline') {
                      clearHostAttention(hid);
                    }
                  }
                }
              })
              .catch(() => {});
          })
          .catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [clearHostAttention, loadWorkbench, updateHostConnectionStatus]);

  // Live event bridge subscription (multi-host concurrent pool aware)
  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let active = true;

    subscribeCompanionEvents((event: CompanionEvent) => {
      if (!active) return;

      switch (event.kind) {
        case 'connection_status_changed': {
          const next = event.payload;
          if (next.hostId) {
            const previous = connectionStatusByHostRef.current[next.hostId];
            setConnectionStatusByHost((prev) => {
              const updated = { ...prev, [next.hostId!]: next };
              connectionStatusByHostRef.current = updated;
              return updated;
            });
            if (next.state === 'host_offline') {
              if (previous && previous.state !== 'host_offline' && next.reason !== 'disconnected') {
                showInAppNotification({
                  id: 'disconnected', kind: 'disconnected', hostId: next.hostId,
                  hostName: next.hostName ?? '', title: '', body: '', timestamp: Date.now(),
                });
              }
              clearHostAttention(next.hostId);
            }
          }
          const matchedHost = next.hostId
            ? hostsRef.current.find((h) => h.hostId === next.hostId) ?? null
            : null;
          const matchedHostEnabled = matchedHost?.enabled !== false;
          if (next.hostId && activeHostIdRef.current && next.hostId !== activeHostIdRef.current) {
            if (next.state === 'connected' && matchedHostEnabled) {
              void syncHostAttentionFromRemote(next.hostId);
            }
            break;
          }
          setConnectionStatus(next);
          connectionStatusRef.current = next;
          if (
            next.hostId &&
            next.hostId === activeHostIdRef.current &&
            next.state === 'connected' &&
            matchedHostEnabled
          ) {
            void loadWorkbench();
          }
          break;
        }
        case 'host_switched': {
          if (event.payload.host_id !== activeHostIdRef.current) {
            setActiveHostId(event.payload.host_id);
            activeHostIdRef.current = event.payload.host_id;
            clearHostScopedState();
            const switchedHost = hostsRef.current.find((h) => h.hostId === event.payload.host_id);
            const switchedHostEnabled = switchedHost?.enabled !== false;
            const cachedConn = connectionStatusByHostRef.current[event.payload.host_id];
            if (cachedConn) {
              setConnectionStatus(cachedConn);
              connectionStatusRef.current = cachedConn;
            }
            const switchedHostOnline =
              switchedHostEnabled &&
              cachedConn?.state !== 'host_offline' &&
              !(cachedConn?.reason && cachedConn.reason.toLowerCase().includes('revoked'));
            setAttention(
              switchedHostOnline ? (attentionByHostRef.current[event.payload.host_id] ?? []) : [],
            );
            setSecretNotices(
              switchedHostOnline
                ? (secretNoticesByHostRef.current[event.payload.host_id] ?? [])
                : [],
            );
          }
          break;
        }
        case 'session_ended': {
          if (event.payload.host_id !== activeHostIdRef.current) return;
          const info = event.payload.info;
          setEndedSessions((prev) => ({ ...prev, [info.sessionId]: info }));
          break;
        }
        case 'subscribed': {
          const evHostId = event.payload.host_id;
          const subHost = hostsRef.current.find((h) => h.hostId === evHostId);
          if (subHost?.enabled === false) return;
          const nextAttn = event.payload.result.attention ?? [];
          const nextSecrets = uniqueSecretNotices(event.payload.result.secret_notices ?? []);
          setAttentionByHost((prev) => {
            const next = { ...prev, [evHostId]: nextAttn };
            attentionByHostRef.current = next;
            return next;
          });
          setSecretNoticesByHost((prev) => {
            const next = { ...prev, [evHostId]: nextSecrets };
            secretNoticesByHostRef.current = next;
            return next;
          });
          if (evHostId !== activeHostIdRef.current) return;
          setAttention(nextAttn);
          setSecretNotices(nextSecrets);
          for (const catchup of event.payload.result.acp_catchups ?? []) {
            if (catchup.mode === 'full_snapshot') {
              if (catchup.snapshot.id !== catchup.session_id) continue;
              setAcpSessions((prev) => {
                const snap = preferRecentSnapshot(prev[catchup.session_id], catchup.snapshot);
                if (prev[snap.id] === snap) return prev;
                const next = { ...prev, [snap.id]: snap };
                acpSessionsRef.current = next;
                return next;
              });
            } else if (catchup.mode === 'delta') {
              setAcpSessions((prev) => {
                const snapshot = prev[catchup.session_id];
                const current = applyAcpEvents(snapshot ? { snapshot } : undefined, catchup.events);
                if (!current || current.snapshot === snapshot) return prev;
                const next = { ...prev, [catchup.session_id]: current.snapshot };
                acpSessionsRef.current = next;
                return next;
              });
            }
          }
          const ptyReplays = event.payload.result.pty_replays ?? [];
          if (ptyReplays.length > 0) {
            setPtyGrids((prev) => {
              const next = { ...prev };
              for (const replay of ptyReplays) {
                next[replay.session_id] = {
                  session_id: replay.session_id,
                  cols: replay.cols,
                  rows: replay.rows,
                  owner: replay.owner,
                };
              }
              return next;
            });
            setPtyReconnectReplays((prev) => {
              const next = { ...prev };
              for (const replay of ptyReplays) {
                ptyReplaySeqRef.current += 1;
                next[replay.session_id] = { seq: ptyReplaySeqRef.current, replay };
              }
              return next;
            });
          }
          break;
        }
        case 'remote_event': {
          const evHostId = event.payload.host_id;
          const isActiveHostEvent = evHostId === activeHostIdRef.current;
          const ev = event.payload.event;

          // Cross-host events update per-host maps even when originating from a background host (R6)
          if (ev.event === 'attention_updated') {
            const evHost = hostsRef.current.find((h) => h.hostId === evHostId);
            if (evHost?.enabled === false) break;
            const nextItems = ev.data.items ?? [];
            const nextSecrets = uniqueSecretNotices(ev.data.secret_notices ?? []);
            setAttentionByHost((prev) => {
              const next = { ...prev, [evHostId]: nextItems };
              attentionByHostRef.current = next;
              return next;
            });
            setSecretNoticesByHost((prev) => {
              const next = { ...prev, [evHostId]: nextSecrets };
              secretNoticesByHostRef.current = next;
              return next;
            });
            if (isActiveHostEvent) {
              setAttention(nextItems);
              setSecretNotices(nextSecrets);
            }
            break;
          }
          if (ev.event === 'secret_pending_readonly') {
            const evHost = hostsRef.current.find((h) => h.hostId === evHostId);
            if (evHost?.enabled === false) break;
            setSecretNoticesByHost((prev) => {
              const next = { ...prev, [evHostId]: uniqueSecretNotices([...(prev[evHostId] ?? []), ev.data]) };
              secretNoticesByHostRef.current = next;
              return next;
            });
            if (isActiveHostEvent) {
              setSecretNotices((prev) => uniqueSecretNotices([...prev, ev.data]));
            }
            break;
          }
          if (ev.event === 'secret_pending_cleared') {
            if (ev.data.remaining === 0) {
              setSecretNoticesByHost((prev) => {
                const next = { ...prev, [evHostId]: [] };
                secretNoticesByHostRef.current = next;
                return next;
              });
              if (isActiveHostEvent) {
                setSecretNotices([]);
              }
            }
            break;
          }
          if (ev.event === 'session_meta_updated' && isActiveHostEvent) {
            setAcpSessions((prev) => {
              const cur = prev[ev.data.session_id];
              if (!cur) return prev;
              const next = {
                ...prev,
                [ev.data.session_id]: {
                  ...cur,
                  customTitle: ev.data.custom_title ?? null,
                  archived: Boolean(ev.data.archived),
                },
              };
              acpSessionsRef.current = next;
              return next;
            });
            break;
          }
          if (ev.event === 'acp_permission_profile_changed' && isActiveHostEvent) {
            setAcpSessions((prev) => {
              const cur = prev[ev.data.session_id];
              if (!cur) return prev;
              const next = {
                ...prev,
                [ev.data.session_id]: {
                  ...cur,
                  permissionProfile: ev.data.profile,
                  permissionProfileLocked: Boolean(ev.data.locked),
                  autoApprove: ev.data.profile === 'auto_yolo',
                },
              };
              acpSessionsRef.current = next;
              return next;
            });
            break;
          }
          if (ev.event === 'device_policy_changed') {
            setHosts((prev) =>
              prev.map((h) =>
                h.hostId === evHostId
                  ? {
                      ...h,
                      permission: ev.data.permission,
                      allowPersistentRules: ev.data.allow_persistent_rules,
                    }
                  : h,
              ),
            );
            setConnectionStatusByHost((prev) => {
              const cur = prev[evHostId];
              if (!cur) return prev;
              const next = {
                ...prev,
                [evHostId]: {
                  ...cur,
                  permission: ev.data.permission,
                  allowPersistentRules: ev.data.allow_persistent_rules,
                },
              };
              connectionStatusByHostRef.current = next;
              return next;
            });
            if (isActiveHostEvent) {
              setConnectionStatus((prev) => ({
                ...prev,
                permission: ev.data.permission,
                allowPersistentRules: ev.data.allow_persistent_rules,
              }));
            }
            break;
          }
          if (ev.event === 'host_shutting_down') {
            clearHostAttention(evHostId);
            setConnectionStatusByHost((prev) => {
              const cur = prev[evHostId] ?? {
                ...DEFAULT_CONNECTION_STATUS,
                hostId: evHostId,
                hostName: hostsRef.current.find((h) => h.hostId === evHostId)?.hostName ?? null,
              };
              const next = {
                ...prev,
                [evHostId]: {
                  ...cur,
                  state: 'host_offline' as const,
                  activeTransport: null,
                  reason: ev.data.reason,
                },
              };
              connectionStatusByHostRef.current = next;
              return next;
            });
            if (isActiveHostEvent) {
              setConnectionStatus((prev) => {
                const next: ConnectionStatus = {
                  ...prev,
                  state: 'host_offline',
                  activeTransport: null,
                  reason: ev.data.reason,
                };
                connectionStatusRef.current = next;
                return next;
              });
            }
            break;
          }

          if (!isActiveHostEvent) return;
          switch (ev.event) {
            case 'acp_event': {
              let liveRestoredId: string | null = null;
              setAcpSessions((prev) => {
                const existing = prev[ev.data.session_id];
                const folded = applyAcpEvent(
                  existing ? { snapshot: existing } : undefined,
                  ev.data.payload,
                );
                if (!folded || folded.snapshot === existing) return prev;
                if (acpIsLive(folded.snapshot)) {
                  liveRestoredId = ev.data.session_id;
                }
                const next = { ...prev, [ev.data.session_id]: folded.snapshot };
                acpSessionsRef.current = next;
                return next;
              });
              if (liveRestoredId) {
                const restoredId = liveRestoredId;
                setEndedSessions((prev) => {
                  if (!(restoredId in prev)) return prev;
                  const next = { ...prev };
                  delete next[restoredId];
                  return next;
                });
              }
              break;
            }
            case 'acp_worktree_changed':
              setWorktreeRefreshTokens((prev) => ({
                ...prev,
                [ev.data.session_id]: (prev[ev.data.session_id] ?? 0) + 1,
              }));
              break;
            case 'pty_created':
              setPtySessions((prev) => ({
                ...prev,
                [ev.data.session.id]: ev.data.session,
              }));
              break;
            case 'pty_state':
              setPtySessions((prev) => ({
                ...prev,
                [ev.data.session_id]: ev.data.session,
              }));
              break;
            case 'pty_output':
              ptyChunkSeqRef.current += 1;
              {
                const chunkSeq = ptyChunkSeqRef.current;
                setPtyOutputMap((prev) => {
                  const existing = prev[ev.data.session_id] ?? [];
                  const next = [
                    ...existing.slice(-200),
                    { seq: chunkSeq, offset: ev.data.offset, dataBase64: ev.data.data_base64 },
                  ];
                  return { ...prev, [ev.data.session_id]: next };
                });
              }
              break;
            case 'pty_exit':
              setPtySessions((prev) => {
                const existing = prev[ev.data.session_id];
                if (!existing) return prev;
                return {
                  ...prev,
                  [ev.data.session_id]: {
                    ...existing,
                    running: false,
                    exitCode: ev.data.exit_code ?? existing.exitCode,
                  },
                };
              });
              setEndedSessions((prev) => ({
                ...prev,
                [ev.data.session_id]: {
                  sessionId: ev.data.session_id,
                  reason: `pty_exited_${ev.data.exit_code ?? 'unknown'}`,
                  exitCode: ev.data.exit_code ?? null,
                  endedAt: Math.floor(Date.now() / 1000),
                },
              }));
              break;
            case 'pty_grid_changed':
              setPtyGrids((prev) => ({
                ...prev,
                [ev.data.session_id]: ev.data,
              }));
              break;
          }
          break;
        }
        case 'overview_cached':
          break;
      }
    }).then((unsub) => {
      if (active) cleanup = unsub;
      else unsub();
    });

    return () => {
      active = false;
      cleanup?.();
    };
  }, [clearHostAttention, clearHostScopedState, loadWorkbench, syncHostAttentionFromRemote, showInAppNotification]);

  const activeHost = useMemo(
    () => hosts.find((h) => h.hostId === activeHostId) ?? null,
    [hosts, activeHostId],
  );

  const activeSessionEnded = useMemo<SessionEndedInfo | null>(() => {
    if (!activeSession) return null;
    if (endedSessions[activeSession.sessionId]) return endedSessions[activeSession.sessionId];
    if (activeSession.kind === 'acp') {
      const snap = acpSessions[activeSession.sessionId];
      if (snap && !acpIsLive(snap)) {
        return {
          sessionId: snap.id,
          reason: snap.endReason || snap.state,
          exitCode: null,
          endedAt: Math.floor(Date.now() / 1000),
        };
      }
    } else {
      const pty = ptySessions[activeSession.sessionId];
      if (pty && !pty.running) {
        return {
          sessionId: pty.id,
          reason: pty.exitReason || 'pty_exited',
          exitCode: pty.exitCode,
          endedAt: Math.floor(Date.now() / 1000),
        };
      }
    }
    return null;
  }, [activeSession, endedSessions, acpSessions, ptySessions]);

  const effectiveConnectionState = useMemo(
    () => resolveEffectiveConnectionState(connectionStatus, activeSessionEnded),
    [connectionStatus, activeSessionEnded],
  );

  const effectivePermission = connectionStatus.permission ?? activeHost?.permission ?? 'readonly';
  const effectiveAllowPersistent = Boolean(
    connectionStatus.allowPersistentRules ?? activeHost?.allowPersistentRules ?? false,
  );

  const activeSessionLive = useMemo(() => {
    if (!activeSession) return true;
    if (activeSessionEnded) return false;
    if (activeSession.kind === 'acp') {
      const snap = acpSessions[activeSession.sessionId];
      return snap ? acpIsLive(snap) : true;
    }
    const pty = ptySessions[activeSession.sessionId];
    return pty ? pty.running : true;
  }, [activeSession, activeSessionEnded, acpSessions, ptySessions]);

  const activeHostDisabled = activeHost?.enabled === false;
  const effectiveConnectionStateForCaps = activeHostDisabled
    ? 'host_offline'
    : connectionStatus.state;

  const capabilities = useMemo(
    () =>
      deriveCapabilities({
        permission: effectivePermission,
        allowPersistentRules: effectiveAllowPersistent,
        connectionState: effectiveConnectionStateForCaps,
        sessionLive: activeSessionLive,
      }),
    [
      effectivePermission,
      effectiveAllowPersistent,
      effectiveConnectionStateForCaps,
      activeSessionLive,
    ],
  );

  const isHostConnectedForAttention = useCallback(
    (host: HostProfileSummary, allowReconnecting: boolean): boolean => {
      if (host.enabled === false) return false;
      const status =
        connectionStatusByHost[host.hostId] ??
        (host.hostId === activeHostId ? connectionStatus : null);
      if (!status) return false;
      if (status.state === 'host_offline') return false;
      if (status.reason && status.reason.toLowerCase().includes('revoked')) return false;
      return allowReconnecting
        ? status.state === 'connected' || status.state === 'reconnecting'
        : status.state === 'connected';
    },
    [connectionStatusByHost, activeHostId, connectionStatus],
  );

  const activeHostCanShowAttention = useMemo(() => {
    if (!activeHost) return false;
    return isHostConnectedForAttention(activeHost, true);
  }, [activeHost, isHostConnectedForAttention]);

  const activePinnedAttentionCount = useMemo(
    () =>
      activeHostCanShowAttention
        ? groupAttention(buildPinnedAttentionList(attention, secretNotices, 'local')).length
        : 0,
    [activeHostCanShowAttention, attention, secretNotices],
  );

  const attentionCountByHost = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const host of hosts) {
      if (host.hostId === activeHostId) {
        counts[host.hostId] = activePinnedAttentionCount;
      } else if (isHostConnectedForAttention(host, false)) {
        counts[host.hostId] = groupAttention(buildPinnedAttentionList(
          attentionByHost[host.hostId] ?? [],
          secretNoticesByHost[host.hostId] ?? [],
          'local',
        )).length;
      } else {
        counts[host.hostId] = 0;
      }
    }
    return counts;
  }, [
    hosts,
    activeHostId,
    activePinnedAttentionCount,
    attentionByHost,
    secretNoticesByHost,
    isHostConnectedForAttention,
  ]);

  const otherHostsAttention = useMemo<CrossHostAttentionEntry[]>(() => {
    const entries: CrossHostAttentionEntry[] = [];
    for (const host of hosts) {
      if (host.hostId === activeHostId || !isHostConnectedForAttention(host, false)) continue;
      const pinned = groupAttention(buildPinnedAttentionList(
        attentionByHost[host.hostId] ?? [],
        secretNoticesByHost[host.hostId] ?? [],
        'local',
      ));
      for (const item of pinned) {
        entries.push({
          hostId: host.hostId,
          hostName: host.hostName,
          item,
        });
      }
    }
    return entries;
  }, [hosts, activeHostId, attentionByHost, secretNoticesByHost, isHostConnectedForAttention]);

  const otherHostsAttentionCount = otherHostsAttention.length;
  const pinnedAttentionCount = activePinnedAttentionCount + otherHostsAttentionCount;

  const unreadCount = activity.filter((entry) => !entry.read).length;
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const title = formatUnreadDocumentTitle(pinnedAttentionCount, DEFAULT_DOCUMENT_TITLE);
    document.title = unreadCount ? title + ' · ' + t('notif.unread') + ' ' + unreadCount : title;
  }, [pinnedAttentionCount, unreadCount, t]);

  // Keep WebCompanionEngine aware of the currently visible active session for alert suppression (R5)
  useEffect(() => {
    if (!isWebCompanionRuntime()) return;
    getWebCompanionEngine().setActiveSessionContext({
      hostId: activeHostId,
      sessionId: tab === 'workbench' ? activeSession?.sessionId ?? null : null,
    });
  }, [activeHostId, activeSession, tab]);

  const handleSelectHost = useCallback(
    async (
      hostId: string,
    ): Promise<{ status: ConnectionStatus | null; snapshot: WorkbenchSnapshotPayload | null }> => {
      setHostMenuOpen(false);
      clearHostScopedState();
      setActiveHostId(hostId);
      activeHostIdRef.current = hostId;
      const targetHost = hostsRef.current.find((h) => h.hostId === hostId) ?? null;
      const targetHostEnabled = targetHost?.enabled !== false;
      const cachedStatus = connectionStatusByHostRef.current[hostId];
      if (cachedStatus) {
        setConnectionStatus(cachedStatus);
        connectionStatusRef.current = cachedStatus;
      }
      const targetHostOnline =
        targetHostEnabled &&
        cachedStatus?.state !== 'host_offline' &&
        !(cachedStatus?.reason && cachedStatus.reason.toLowerCase().includes('revoked'));
      setAttention(targetHostOnline ? (attentionByHostRef.current[hostId] ?? []) : []);
      setSecretNotices(targetHostOnline ? (secretNoticesByHostRef.current[hostId] ?? []) : []);
      try {
        const status = await mobileApi.selectHost(hostId, targetHostEnabled);
        if (activeHostIdRef.current !== hostId) {
          return { status: null, snapshot: null };
        }
        updateHostConnectionStatus(status);
        if (targetHostEnabled && status.state === 'connected') {
          const snapshot = await loadWorkbench();
          if (activeHostIdRef.current !== hostId) {
            return { status: null, snapshot: null };
          }
          mobileApi
            .getOverview(hostId, false)
            .then((res) => {
              if (activeHostIdRef.current === hostId) {
                setOverview(res);
              }
            })
            .catch(() => {});
          return { status, snapshot };
        } else {
          mobileApi
            .getOverview(hostId, true)
            .then((res) => {
              if (activeHostIdRef.current === hostId) {
                setOverview(res);
              }
            })
            .catch(() => {});
          return { status, snapshot: null };
        }
      } catch (err) {
        if (activeHostIdRef.current === hostId) {
          showToast(normalizeCommandError(err).message);
        }
        return { status: null, snapshot: null };
      }
    },
    [clearHostScopedState, loadWorkbench, showToast, updateHostConnectionStatus],
  );

  const navigateFromNotificationRoute = useCallback(
    async (route: LocalNotificationRoute, task?: AttentionItem) => {
      dismissInAppNotification();
      setHostMenuOpen(false);
      setPairSheetOpen(false);
      setLaunchSheetOpen(false);
      setWideLauncherOpen(false);

      const targetHostId = route.hostId?.trim() || '';
      const resolvedHostId = targetHostId || activeHostIdRef.current || '';
      let knownPtyIds = new Set(Object.keys(ptySessionsRef.current));
      let isConnected = connectionStatusRef.current.state === 'connected';

      if (targetHostId && targetHostId !== activeHostIdRef.current) {
        let knownHosts = hostsRef.current;
        if (!knownHosts.some((h) => h.hostId === targetHostId)) {
          try {
            const refreshed = await mobileApi.listHosts();
            knownHosts = refreshed.hosts;
            setHosts(refreshed.hosts);
            hostsRef.current = refreshed.hosts;
          } catch {
            // ignore refresh failure
          }
        }
        if (!knownHosts.some((h) => h.hostId === targetHostId)) {
          showToast(t('notif.hostNotFound'));
          return;
        }
        const { status, snapshot } = await handleSelectHost(targetHostId);
        if (activeHostIdRef.current !== targetHostId) {
          return;
        }
        isConnected = status?.state === 'connected';
        knownPtyIds = new Set((snapshot?.pty_sessions ?? []).map((p) => p.id));
      }

      const expectedHostId = resolvedHostId || activeHostIdRef.current;
      const target = resolveNotificationNavigationTarget(route, knownPtyIds);
      setTab(route.kind === 'quota' ? 'overview' : route.kind === 'disconnected' ? 'hosts' : 'workbench');

      if (target.screen === 'workbench' || !isConnected) {
        setActiveSession(null);
        return;
      }

      const verifyTarget = async (session: WorkbenchSession | AcpSessionSnapshot) => {
        if (!task) return true;
        const catalog = session.projectId?.startsWith('remote:')
          ? await remoteRpc.launchCatalog(expectedHostId).catch(() => null) : null;
        if (activeHostIdRef.current !== expectedHostId) return false;
        const lookup = buildRemoteHostLookup({
          remoteProjects: catalog?.projects, remoteTargets: catalog?.remote_targets,
        });
        if (matchesAttentionTarget(task, session, lookup)) return true;
        showToast(t('wb.targetMismatch'));
        return false;
      };
      if (target.screen === 'pty') {
        if (!knownPtyIds.has(target.sessionId) || task) {
          const refreshed = await loadWorkbench();
          if (expectedHostId && activeHostIdRef.current !== expectedHostId) {
            return;
          }
          knownPtyIds = new Set(
            (refreshed?.pty_sessions ?? Object.values(ptySessionsRef.current)).map((p) => p.id),
          );
        }
        const pty = ptySessionsRef.current[target.sessionId];
        if (knownPtyIds.has(target.sessionId) && pty && await verifyTarget(pty)) {
          setActiveSession({ kind: 'pty', sessionId: target.sessionId });
        } else {
          setActiveSession(null);
        }
        return;
      }

      const attention = route.kind === 'approval' || route.kind === 'answer'
        ? { kind: route.kind as 'approval' | 'answer' } : undefined;
      const snap = await refreshAcpSnapshot(target.sessionId);
      if (expectedHostId && activeHostIdRef.current !== expectedHostId) {
        return;
      }
      if (snap && snap.id === target.sessionId && await verifyTarget(snap)) {
        setActiveSession({ kind: 'acp', sessionId: target.sessionId, attention });
      } else {
        setActiveSession(null);
      }
    },
    [dismissInAppNotification, handleSelectHost, loadWorkbench, refreshAcpSnapshot, showToast, t],
  );

  const navigateFromNotificationRouteRef = useRef(navigateFromNotificationRoute);
  navigateFromNotificationRouteRef.current = navigateFromNotificationRoute;

  // Local notification display + click-to-navigate subscriptions (R8)
  useEffect(() => {
    let cleanupNotif: (() => void) | null = null;
    let cleanupAction: (() => void) | null = null;
    let active = true;

    subscribeLocalNotifications((payload) => {
      if (!active) return;
      const isPageVisible =
        typeof document !== 'undefined' ? document.visibilityState === 'visible' : true;
      const isWindowFocused =
        typeof document !== 'undefined' && typeof document.hasFocus === 'function'
          ? document.hasFocus()
          : true;
      if (
        shouldSuppressSessionNotification({
          notificationHostId: payload.hostId,
          notificationSessionId: payload.sessionId,
          notificationKind: payload.kind,
          activeHostId: activeHostIdRef.current,
          activeSessionId:
            tabRef.current === 'workbench' ? activeSessionRef.current?.sessionId ?? null : null,
          isPageVisible,
          isWindowFocused,
        })
      ) {
        return;
      }
      showInAppNotification(payload);
    }).then((unsub) => {
      if (active) cleanupNotif = unsub;
      else unsub();
    });

    subscribeLocalNotificationActions((route) => {
      if (!active) return;
      void navigateFromNotificationRouteRef.current(route);
    }).then((unsub) => {
      if (active) cleanupAction = unsub;
      else unsub();
    });

    // R7 & R9: Register PWA Service Worker in Web/PWA runtime for offline shell, safe updates, and Web Push clicks
    const swHandle = registerPwaServiceWorker({
      enabled: isWebCompanionRuntime(),
      onUpdateAvailable: () => {
        if (active) setPwaUpdateAvailable(true);
      },
      onNotificationClick: (route) => {
        if (!active) return;
        const resolvedHostId =
          route.hostId || activeHostIdRef.current || hostsRef.current[0]?.hostId || '';
        if (!resolvedHostId) return;
        void navigateFromNotificationRouteRef.current({
          hostId: resolvedHostId,
          sessionId: route.sessionId,
          sessionKind: route.sessionKind,
          kind: route.kind ?? 'approval',
        });
      },
    });
    pwaSwRef.current = swHandle;

    return () => {
      active = false;
      cleanupNotif?.();
      cleanupAction?.();
      swHandle.unsubscribe();
      pwaSwRef.current = null;
    };
  }, [showInAppNotification]);

  const handlePaired = async (
    outcome: PairOutcome,
    targetRoute?: ActiveSessionRoute | null,
  ) => {
    setPairSheetOpen(false);
    setPairSheetInitialUri(null);
    setPairSheetInitialError(null);
    const list = await mobileApi.listHosts();
    setHosts(list.hosts);
    hostsRef.current = list.hosts;
    const { status, snapshot } = await handleSelectHost(outcome.host.hostId);
    setTab('workbench');
    if (status?.state === 'connected' && targetRoute) {
      await openTargetSessionRoute(targetRoute, snapshot);
    }
  };

  const handleManualWorkbenchRefresh = useCallback(async () => {
    setWorkbenchRefreshing(true);
    try {
      const snap = await loadWorkbench();
      if (!snap) {
        showToast(t('common.refreshFailed'));
      }
    } finally {
      setWorkbenchRefreshing(false);
    }
  }, [loadWorkbench, showToast, t]);

  const handleConnectHost = useCallback(
    async (targetHostId?: string | null) => {
      const requestedHostId = targetHostId ?? activeHostIdRef.current;
      if (!requestedHostId) return;
      const targetHost = hostsRef.current.find((h) => h.hostId === requestedHostId);
      if (targetHost && targetHost.enabled === false) {
        return;
      }
      try {
        const status = await mobileApi.connect(requestedHostId);
        updateHostConnectionStatus(status);
        if (status.state === 'connected') {
          if (activeHostIdRef.current === requestedHostId) {
            await loadWorkbench();
          } else {
            await syncHostAttentionFromRemote(requestedHostId);
          }
        }
      } catch (err) {
        if (activeHostIdRef.current === requestedHostId) {
          showToast(normalizeCommandError(err).message);
        }
      }
    },
    [loadWorkbench, showToast, syncHostAttentionFromRemote, updateHostConnectionStatus],
  );

  const handleConnect = async () => {
    await handleConnectHost(activeHostIdRef.current);
  };

  const handleDisconnectHost = useCallback(
    async (targetHostId?: string | null) => {
      const requestedHostId = targetHostId ?? activeHostIdRef.current;
      const status = await mobileApi.disconnect(requestedHostId);
      updateHostConnectionStatus(status);
      if (requestedHostId && status.state === 'host_offline') {
        clearHostAttention(requestedHostId);
      }
    },
    [clearHostAttention, updateHostConnectionStatus],
  );

  const handleDisconnect = async () => {
    await handleDisconnectHost(activeHostIdRef.current);
  };

  const handleUpdateHostEndpoints = useCallback(
    async (hostId: string, endpoints: EndpointCandidate[]): Promise<HostProfileSummary> => {
      const updated = await mobileApi.updateHostEndpoints(hostId, endpoints);
      setHosts((prev) => {
        const next = prev.map((h) => (h.hostId === hostId ? updated : h));
        hostsRef.current = next;
        return next;
      });
      const status = await mobileApi.getConnectionStatus(hostId).catch(() => null);
      if (status) {
        updateHostConnectionStatus(status);
        if (status.state === 'connected' && activeHostIdRef.current === hostId) {
          void loadWorkbench();
        }
      }
      return updated;
    },
    [loadWorkbench, updateHostConnectionStatus],
  );

  const handleToggleHostEnabled = useCallback(
    async (hostId: string, enabled: boolean): Promise<HostProfileSummary> => {
      try {
        const updated = await mobileApi.setHostEnabled(hostId, enabled);
        setHosts((prev) => {
          const next = prev.map((h) => (h.hostId === hostId ? updated : h));
          hostsRef.current = next;
          return next;
        });
        if (!enabled) {
          clearHostAttention(hostId);
        }
        const status = await mobileApi.getConnectionStatus(hostId).catch(() => null);
        if (status) {
          updateHostConnectionStatus(status);
          if (enabled && status.state === 'connected') {
            if (activeHostIdRef.current === hostId) {
              void loadWorkbench().then(() => {
                if (activeHostIdRef.current === hostId) {
                  mobileApi
                    .getOverview(hostId, false)
                    .then((res) => {
                      if (activeHostIdRef.current === hostId) {
                        setOverview(res);
                      }
                    })
                    .catch(() => {});
                }
              });
            } else {
              void syncHostAttentionFromRemote(hostId);
            }
          }
        }
        return updated;
      } catch (err) {
        showToast(normalizeCommandError(err).message);
        throw err;
      }
    },
    [
      clearHostAttention,
      loadWorkbench,
      showToast,
      syncHostAttentionFromRemote,
      updateHostConnectionStatus,
    ],
  );

  const handleRemoveHost = async (hostId: string) => {
    const wasActiveHost = hostId === activeHostIdRef.current;
    try {
      const list = await mobileApi.removeHost(hostId);
      setActivity((prev) => prev.filter((entry) => entry.hostId !== hostId));
      const nextActiveHostId = list.activeHostId ?? null;
      setHosts(list.hosts);
      hostsRef.current = list.hosts;
      setActiveHostId(nextActiveHostId);
      activeHostIdRef.current = nextActiveHostId;
      setConnectionStatusByHost((prev) => {
        if (!(hostId in prev)) return prev;
        const next = { ...prev };
        delete next[hostId];
        connectionStatusByHostRef.current = next;
        return next;
      });
      setAttentionByHost((prev) => {
        if (!(hostId in prev)) return prev;
        const next = { ...prev };
        delete next[hostId];
        attentionByHostRef.current = next;
        return next;
      });
      setSecretNoticesByHost((prev) => {
        if (!(hostId in prev)) return prev;
        const next = { ...prev };
        delete next[hostId];
        secretNoticesByHostRef.current = next;
        return next;
      });
      if (wasActiveHost) {
        clearHostScopedState();
        const conn = await mobileApi.getConnectionStatus();
        if (activeHostIdRef.current !== nextActiveHostId) return;
        updateHostConnectionStatus(conn);
        if (nextActiveHostId) {
          const nextHost = list.hosts.find((h) => h.hostId === nextActiveHostId) ?? null;
          const nextHostEnabled = nextHost?.enabled !== false;
          const nextHostOnline =
            nextHostEnabled &&
            conn.state !== 'host_offline' &&
            !(conn.reason && conn.reason.toLowerCase().includes('revoked'));
          if (nextHostOnline) {
            setAttention(attentionByHostRef.current[nextActiveHostId] ?? []);
            setSecretNotices(secretNoticesByHostRef.current[nextActiveHostId] ?? []);
          }
          if (nextHostEnabled && conn.state === 'connected') {
            await loadWorkbench();
            if (activeHostIdRef.current !== nextActiveHostId) return;
            mobileApi
              .getOverview(nextActiveHostId, false)
              .then((res) => {
                if (activeHostIdRef.current === nextActiveHostId) {
                  setOverview(res);
                }
              })
              .catch(() => {});
          } else {
            mobileApi
              .getOverview(nextActiveHostId, true)
              .then((res) => {
                if (activeHostIdRef.current === nextActiveHostId) {
                  setOverview(res);
                }
              })
              .catch(() => {});
          }
        }
      }
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    }
  };

  const handleOpenAcp = useCallback(
    async (sessionId: string, kind?: 'approval' | 'answer') => {
      setWideLauncherOpen(false);
      setResumeTarget(null);
      setTab('workbench');
      setActiveSession({ kind: 'acp', sessionId, attention: kind ? { kind } : undefined });
      if (connectionStatusRef.current.state === 'connected') {
        await refreshAcpSnapshot(sessionId);
      }
    },
    [refreshAcpSnapshot],
  );

  const handleOpenPty = useCallback((sessionId: string) => {
    setWideLauncherOpen(false);
    setResumeTarget(null);
    setTab('workbench');
    setActiveSession({ kind: 'pty', sessionId });
  }, []);

  const handleSessionForked = useCallback((forked: AcpSessionSnapshot) => {
    setWideLauncherOpen(false);
    setResumeTarget(null);
    setAcpSessions((prev) => {
      const next = { ...prev, [forked.id]: forked };
      acpSessionsRef.current = next;
      return next;
    });
    setEndedSessions((prev) => {
      if (!(forked.id in prev)) return prev;
      const next = { ...prev };
      delete next[forked.id];
      return next;
    });
    setTab('workbench');
    setActiveSession({ kind: 'acp', sessionId: forked.id });
  }, []);

  const handleSessionClosed = useCallback(
    (sessionId: string) => {
      const nextAcp = { ...acpSessionsRef.current };
      delete nextAcp[sessionId];
      acpSessionsRef.current = nextAcp;
      setAcpSessions(nextAcp);
      setEndedSessions((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      setWorktreeDiffCounts((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      if (isWideRef.current) {
        const remainingAcp = Object.keys(nextAcp);
        const remainingPty = Object.keys(ptySessionsRef.current);
        if (remainingAcp.length > 0) {
          setActiveSession({ kind: 'acp', sessionId: remainingAcp[0] });
        } else if (remainingPty.length > 0) {
          setActiveSession({ kind: 'pty', sessionId: remainingPty[0] });
        } else {
          setActiveSession(null);
        }
      } else {
        setActiveSession(null);
      }
      void loadWorkbench();
    },
    [loadWorkbench],
  );

  const handleAttachRemote = async (entry: RemoteSessionIndexEntry) => {
    setAttachingId(entry.remoteSessionId);
    try {
      const res = await remoteRpc.attachRemoteSession(entry.targetId, entry.remoteSessionId);
      await loadWorkbench();
      if (res.sessionId) {
        if (res.interaction === 'acp') {
          await handleOpenAcp(res.sessionId);
        } else {
          handleOpenPty(res.sessionId);
        }
      }
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    } finally {
      setAttachingId(null);
    }
  };

  const handleLaunched = async (result: LaunchResult, interaction: RemoteLaunchInteraction) => {
    setLaunchSheetOpen(false);
    setWideLauncherOpen(false);
    setResumeTarget(null);
    await loadWorkbench();
    if (result.sessionId) {
      setTab('workbench');
      if (interaction === 'acp' || result.interaction === 'acp') {
        await handleOpenAcp(result.sessionId);
      } else {
        handleOpenPty(result.sessionId);
      }
    }
  };

  const activeAcpSnapshot =
    activeSession?.kind === 'acp' ? acpSessions[activeSession.sessionId] ?? null : null;
  const activePtySession =
    activeSession?.kind === 'pty' ? ptySessions[activeSession.sessionId] ?? null : null;
  const inSession = Boolean(activeAcpSnapshot || activePtySession);
  const activeAcpWorktreeToken = activeAcpSnapshot
    ? worktreeRefreshTokens[activeAcpSnapshot.id] ?? 0
    : 0;

  // Keep changed-file badge count fresh for the active ACP session (R5)
  useEffect(() => {
    const sessionId = activeAcpSnapshot?.id;
    const requestedHostId = activeHostId;
    if (!sessionId || !requestedHostId || connectionStatus.state !== 'connected') return;
    let cancelled = false;
    remoteRpc
      .acpGetWorktreeDiff(sessionId)
      .then((diff) => {
        if (cancelled || activeHostIdRef.current !== requestedHostId) return;
        const count = diff.available ? (diff.files?.length ?? 0) : 0;
        setWorktreeDiffCounts((prev) =>
          prev[sessionId] === count ? prev : { ...prev, [sessionId]: count },
        );
      })
      .catch(() => {
        // Ignore worktree diff errors on sessions without git worktree support
      });
    return () => {
      cancelled = true;
    };
  }, [activeHostId, activeAcpSnapshot?.id, connectionStatus.state, activeAcpWorktreeToken]);

  useEffect(() => {
    if (inSession && !isWide) {
      setHostMenuOpen(false);
    }
  }, [inSession, isWide]);

  const effectiveAdapterCatalog = launchCatalog?.adapters ?? overview?.snapshot.adapter_catalog ?? null;

  const sessionSwitchItems = useMemo(() => {
    const items: Array<{
      id: string;
      kind: 'acp' | 'pty';
      title: string;
      toolName: string;
      running: boolean;
      statusLabel: string;
      needsAttention?: boolean;
    }> = [];

    for (const snap of Object.values(acpSessions)) {
      const toolName = formatToolDisplayName(snap.toolId, effectiveAdapterCatalog) || snap.toolId;
      const stateKey = `wb.state.${snap.state}` as Parameters<typeof t>[0];
      items.push({
        id: snap.id,
        kind: 'acp',
        title:
          snap.info?.title ||
          extractDirectoryBasename(snap.directory, toolName || formatShortSessionId(snap.id) || snap.id),
        toolName,
        running: acpIsLive(snap),
        statusLabel: t(stateKey),
        needsAttention:
          snap.state === 'waiting_permission' ||
          snap.state === 'auth_required' ||
          (snap.pending?.length ?? 0) > 0,
      });
    }

    for (const pty of Object.values(ptySessions)) {
      const toolName = formatToolDisplayName(pty.toolId, effectiveAdapterCatalog) || pty.toolId;
      items.push({
        id: pty.id,
        kind: 'pty',
        title: extractDirectoryBasename(
          pty.directory,
          toolName || formatShortSessionId(pty.id) || pty.id,
        ),
        toolName,
        running: pty.running,
        statusLabel: pty.running ? t('wb.state.running') : t('wb.state.exited'),
        needsAttention: false,
      });
    }

    return items;
  }, [acpSessions, ptySessions, effectiveAdapterCatalog, t]);

  const handleSwitchSession = useCallback(
    (kind: 'acp' | 'pty', sessionId: string) => {
      if (kind === 'acp') {
        void handleOpenAcp(sessionId);
      } else {
        handleOpenPty(sessionId);
      }
    },
    [handleOpenAcp, handleOpenPty],
  );

  const filteredQuickSwitchItems = useMemo(() => {
    const needle = quickSwitcherQuery.trim().toLowerCase();
    if (!needle) return sessionSwitchItems;
    return sessionSwitchItems.filter((item) => {
      const hay = `${item.title} ${item.toolName} ${item.statusLabel} ${item.kind} ${item.id}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [sessionSwitchItems, quickSwitcherQuery]);

  useEffect(() => {
    setQuickSwitcherIndex(0);
  }, [quickSwitcherQuery, quickSwitcherOpen]);

  useEffect(() => {
    if (!quickSwitcherOpen) return;
    window.requestAnimationFrame(() => {
      quickSwitcherInputRef.current?.focus();
    });
  }, [quickSwitcherOpen]);

  // Global Web keyboard shortcuts: Cmd/Ctrl+K quick session switcher & capture-phase Esc close (R5)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeEventComposing(event, quickSwitcherComposingRef.current)) {
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        event.stopPropagation();
        setHostMenuOpen(false);
        setQuickSwitcherOpen((prev) => {
          if (!prev) {
            setQuickSwitcherQuery('');
            setQuickSwitcherIndex(0);
          }
          return !prev;
        });
        return;
      }
      if (event.key === 'Escape' && quickSwitcherOpen) {
        event.preventDefault();
        event.stopPropagation();
        setQuickSwitcherOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [quickSwitcherOpen]);

  const transportLabel = activeHostDisabled
    ? t('wb.hostStatus.disabled')
    : connectionStatus.state === 'connected' && connectionStatus.activeTransport
      ? t(`transport.${connectionStatus.activeTransport}` as Parameters<typeof t>[0])
      : t('transport.offline');

  const isMacPlatform =
    typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  const quickSwitchShortcutLabel = isMacPlatform ? '⌘K' : 'Ctrl+K';

  const handleOpenOtherHostAttention = useCallback(
    (hostId: string, item: AttentionItem) => {
      void navigateFromNotificationRoute({
        hostId,
        sessionId: item.session_id ?? null,
        sessionKind: item.session_kind ?? null,
        kind: item.kind,
      }, item);
    },
    [navigateFromNotificationRoute],
  );

  const renderWorkbench = (compactRail: boolean) => (
    <WorkbenchView
      activeHost={activeHost}
      capabilities={capabilities}
      loading={bootstrapping}
      refreshing={workbenchRefreshing}
      compactRail={compactRail}
      activeSessionId={activeSession?.sessionId ?? null}
      activeSessionKind={activeSession?.kind ?? null}
      attention={activeHostCanShowAttention ? attention : []}
      secretNotices={activeHostCanShowAttention ? secretNotices : []}
      activity={activity}
      onRead={markRead}
      onOpenActivity={(entry) => {
        markRead(entry.key);
        void navigateFromNotificationRoute(entry);
      }}
      otherHostsAttention={otherHostsAttention}
      acpSessions={Object.values(acpSessions)}
      ptySessions={Object.values(ptySessions)}
      unattachedRemoteSessions={unattachedRemote}
      launchCatalog={launchCatalog}
      attachingId={attachingId}
      onOpenAcp={(id, kind) => void handleOpenAcp(id, kind)}
      onOpenPty={handleOpenPty}
      onOpenAttention={handleOpenOtherHostAttention}
      onAttachRemote={(entry) => void handleAttachRemote(entry)}
      onOpenQuickLaunch={() => openLauncher('new', null)}
      onOpenPair={() => {
        setPairSheetInitialUri(null);
        setPairSheetInitialError(null);
        setPairSheetOpen(true);
      }}
      onRefresh={() => void handleManualWorkbenchRefresh()}
    />
  );

  const renderBanners = () => (
    <>
      {autoPairingFromHash && (
        <div
          className="auto-pair-banner"
          role="status"
          data-testid="hash-auto-pairing-banner"
        >
          {t('wb.autoPairing')}
        </div>
      )}

      {/* Actionable Desensitized In-App Local Notification Banner (R8) */}
      {inAppNotification && (
        <div
          className={`notif-banner ${
            inAppNotification.kind === 'secret_desktop_only' || inAppNotification.kind === 'failure'
              ? 'notif-banner--danger'
              : 'notif-banner--info'
          }`}
          role="status"
          data-testid="local-notification-banner"
          data-notification-kind={inAppNotification.kind}
        >
          <button
            type="button"
            className="notif-banner__main"
            onClick={() => {
              markRead(activityKey(inAppNotification));
              void navigateFromNotificationRoute(inAppNotification);
            }}
            data-testid="local-notification-open-btn"
          >
            <div className="notif-banner__header">
              <span className="notif-banner__host">
                {inAppNotification.hostName || inAppNotification.hostId}
              </span>
              <span className="notif-banner__cta">{t('notif.tapToOpen')}</span>
            </div>
            <div className="notif-banner__title">
              {t(`notif.${knownNotificationKind(inAppNotification.kind)}`)}
            </div>
          </button>
          <button
            type="button"
            className="notif-banner__dismiss"
            aria-label={t('notif.dismiss')}
            onClick={dismissInAppNotification}
            data-testid="local-notification-dismiss-btn"
          >
            ×
          </button>
        </div>
      )}

      {/* Explicit Three-State Connection Banner (R2) */}
      {activeHost && (
        <ConnectionBanner
          effectiveState={effectiveConnectionState}
          status={connectionStatus}
          hostDisabled={activeHostDisabled}
          hostEndpoints={activeHost.endpoints}
          endedInfo={activeSessionEnded}
          onRetry={() => void handleConnect()}
          onEnableHost={() => void handleToggleHostEnabled(activeHost.hostId, true)}
          onSwitchHost={() => {
            setActiveSession(null);
            setTab('hosts');
          }}
          onOpenPair={() => setPairSheetOpen(true)}
        />
      )}
    </>
  );

  const renderStageContent = () => {
    if (isWide && tab === 'overview') {
      return (
        <OverviewView
          activeHost={activeHost}
          capabilities={capabilities}
          overview={overview}
          onOverviewLoaded={(res) => {
            if (res.hostId === activeHostIdRef.current) {
              setOverview(res);
            }
          }}
          onResumeHistory={(historySession) => openLauncher('resume', historySession)}
        />
      );
    }

    if (isWide && tab === 'hosts') {
      return (
        <HostsView
          identity={identity}
          hosts={hosts}
          activeHostId={activeHostId}
          connectionStatus={connectionStatus}
          connectionStatusByHost={connectionStatusByHost}
          attentionCountByHost={attentionCountByHost}
          onSelectHost={(id) => void handleSelectHost(id)}
          onConnect={() => void handleConnect()}
          onDisconnect={() => void handleDisconnect()}
          onConnectHost={(id) => handleConnectHost(id)}
          onDisconnectHost={(id) => handleDisconnectHost(id)}
          onUpdateHostEndpoints={handleUpdateHostEndpoints}
          onToggleHostEnabled={handleToggleHostEnabled}
          onRemoveHost={(id) => void handleRemoveHost(id)}
          onOpenPair={() => setPairSheetOpen(true)}
          onUpdateDeviceName={async (name) => {
            const updated = await mobileApi.updateDeviceName(name);
            setIdentity(updated);
            showToast(t('common.save'));
          }}
          lanDiscoverySupported={Boolean(nativeCaps?.lanDiscovery)}
          onApplyDiscoveredRoute={async (targetHostId, wsUrl) => {
            const updated = await mobileApi.applyDiscoveredHostRoute(targetHostId, wsUrl);
            setHosts((prev) => prev.map((h) => (h.hostId === updated.hostId ? updated : h)));
            await handleConnectHost(targetHostId);
            return updated;
          }}
          onToast={showToast}
        />
      );
    }

    if (isWide && wideLauncherOpen && activeHost) {
      return (
        <SessionLauncher
          variant="canvas"
          hostId={activeHostId}
          hostName={activeHost.hostName}
          capabilities={capabilities}
          connectionState={connectionStatus.state}
          connectionReason={connectionStatus.reason}
          catalog={launchCatalog}
          onRefreshCatalog={refreshLaunchCatalog}
          observedConfigCatalog={observedConfigCatalog}
          recentHistory={overview?.snapshot.recent_history ?? []}
          unattachedRemoteSessions={unattachedRemote}
          attachingId={attachingId}
          initialMode={launcherInitialMode}
          initialResumeSession={resumeTarget}
          canReturnToSession={Boolean(activeAcpSnapshot || activePtySession)}
          onBackToSession={() => {
            setWideLauncherOpen(false);
            setLauncherInitialMode('new');
            setResumeTarget(null);
          }}
          onOpenQuickSwitcher={() => {
            setQuickSwitcherQuery('');
            setQuickSwitcherOpen(true);
          }}
          onAttachRemote={(entry) => void handleAttachRemote(entry)}
          onLaunched={(res, inter) => void handleLaunched(res, inter)}
        />
      );
    }

    if (activeAcpSnapshot) {
      return (
        <AcpSessionView
          key={JSON.stringify([activeHostId, activeAcpSnapshot.id])}
          readingPositions={acpPositions.current}
          attentionTarget={activeSession?.kind === 'acp' ? activeSession.attention : undefined}
          snapshot={activeAcpSnapshot}
          secretNotices={secretNotices}
          capabilities={capabilities}
          worktreeRefreshToken={worktreeRefreshTokens[activeAcpSnapshot.id] ?? 0}
          hostId={activeHostId}
          hostName={activeHost?.hostName ?? null}
          sessionSwitchItems={sessionSwitchItems}
          adapterCatalog={effectiveAdapterCatalog}
          diffBadgeCount={worktreeDiffCounts[activeAcpSnapshot.id]}
          isWide={isWide}
          onSwitchSession={handleSwitchSession}
          onSessionForked={handleSessionForked}
          onSessionClosed={handleSessionClosed}
          onBack={() => setActiveSession(null)}
          onRefreshSnapshot={async (id, requireFresh) => activeHostIdRef.current === activeHostId
            ? refreshAcpSnapshot(id, requireFresh) : null}
          onToast={showToast}
        />
      );
    }

    if (activePtySession) {
      const key = JSON.stringify([activeHostId, activePtySession.id]);
      const position = ptyPositions.current.get(key) ?? { current: null };
      ptyPositions.current.set(key, position);
      return (
        <PtySessionView
          key={key}
          readingPosition={position}
          session={activePtySession}
          grid={ptyGrids[activePtySession.id] ?? null}
          deviceId={identity?.deviceId ?? null}
          permission={effectivePermission}
          capabilities={capabilities}
          liveOutputChunks={ptyOutputMap[activePtySession.id] ?? []}
          reconnectReplay={ptyReconnectReplays[activePtySession.id] ?? null}
          hostName={activeHost?.hostName ?? null}
          sessionSwitchItems={sessionSwitchItems}
          adapterCatalog={effectiveAdapterCatalog}
          onGridUpdated={(grid) =>
            setPtyGrids((prev) => ({ ...prev, [grid.session_id]: grid }))
          }
          onSwitchSession={handleSwitchSession}
          onBack={() => setActiveSession(null)}
          onRelaunch={() => openLauncher('new', null)}
          onToast={showToast}
        />
      );
    }

    if (isWide) {
      if (!activeHost) {
        return renderWorkbench(false);
      }
      return (
        <SessionLauncher
          variant="canvas"
          hostId={activeHostId}
          hostName={activeHost.hostName}
          capabilities={capabilities}
          connectionState={connectionStatus.state}
          connectionReason={connectionStatus.reason}
          catalog={launchCatalog}
          onRefreshCatalog={refreshLaunchCatalog}
          observedConfigCatalog={observedConfigCatalog}
          recentHistory={overview?.snapshot.recent_history ?? []}
          unattachedRemoteSessions={unattachedRemote}
          attachingId={attachingId}
          initialMode={launcherInitialMode}
          initialResumeSession={resumeTarget}
          canReturnToSession={false}
          onOpenQuickSwitcher={() => {
            setQuickSwitcherQuery('');
            setQuickSwitcherOpen(true);
          }}
          onAttachRemote={(entry) => void handleAttachRemote(entry)}
          onLaunched={(res, inter) => void handleLaunched(res, inter)}
        />
      );
    }

    if (tab === 'workbench') {
      return renderWorkbench(false);
    }

    if (tab === 'overview') {
      return (
        <OverviewView
          activeHost={activeHost}
          capabilities={capabilities}
          overview={overview}
          onOverviewLoaded={(res) => {
            if (res.hostId === activeHostIdRef.current) {
              setOverview(res);
            }
          }}
          onResumeHistory={(historySession) => openLauncher('resume', historySession)}
        />
      );
    }

    return (
      <HostsView
        identity={identity}
        hosts={hosts}
        activeHostId={activeHostId}
        connectionStatus={connectionStatus}
        connectionStatusByHost={connectionStatusByHost}
        attentionCountByHost={attentionCountByHost}
        onSelectHost={(id) => void handleSelectHost(id)}
        onConnect={() => void handleConnect()}
        onDisconnect={() => void handleDisconnect()}
        onConnectHost={(id) => handleConnectHost(id)}
        onDisconnectHost={(id) => handleDisconnectHost(id)}
        onUpdateHostEndpoints={handleUpdateHostEndpoints}
        onToggleHostEnabled={handleToggleHostEnabled}
        onRemoveHost={(id) => void handleRemoveHost(id)}
        onOpenPair={() => setPairSheetOpen(true)}
        onUpdateDeviceName={async (name) => {
          const updated = await mobileApi.updateDeviceName(name);
          setIdentity(updated);
          showToast(t('common.save'));
        }}
        lanDiscoverySupported={Boolean(nativeCaps?.lanDiscovery)}
        onApplyDiscoveredRoute={async (targetHostId, wsUrl) => {
          const updated = await mobileApi.applyDiscoveredHostRoute(targetHostId, wsUrl);
          setHosts((prev) => prev.map((h) => (h.hostId === updated.hostId ? updated : h)));
          await handleConnectHost(targetHostId);
          return updated;
        }}
        onToast={showToast}
      />
    );
  };

  return (
    <div
      className={`app-shell ${inSession && !isWide ? 'app-shell--session' : ''} ${
        isWide ? 'app-shell--wide' : ''
      }`}
      data-testid="mobile-app-shell"
      data-in-session={inSession ? 'true' : 'false'}
      data-wide-layout={isWide ? 'true' : 'false'}
      data-active-host={activeHost?.hostName ?? ''}
    >
      {isWide ? (
        <div className="wide-shell" data-testid="wide-workbench-shell">
          {/* Persistent Left Workbench Rail (>=960px) */}
          <aside className="wide-rail" id="task-rail" hidden={railCollapsed} data-testid="wide-left-rail">
            <div className="wide-rail__header">
              <button
                type="button"
                className="host-switcher-btn"
                onClick={() =>
                  hosts.length > 0 ? setHostMenuOpen((o) => !o) : setPairSheetOpen(true)
                }
                data-testid="header-host-switcher"
              >
                <span
                  className={`status-dot status-dot--${
                    activeHostDisabled
                      ? 'muted'
                      : connectionStatus.state === 'connected'
                        ? 'ok'
                        : connectionStatus.state === 'reconnecting'
                          ? 'warn'
                          : 'off'
                  }`}
                />
                <span className="host-switcher-btn__text">
                  <span className="host-switcher-btn__name">
                    {activeHost?.hostName || t('app.title')}
                  </span>
                  <span className="host-switcher-btn__sub">
                    {transportLabel} ·{' '}
                    {effectivePermission === 'control' ? t('perm.control') : t('perm.readonly')}
                  </span>
                </span>
                {otherHostsAttentionCount > 0 && (
                  <span
                    className="pill pill--danger host-switcher-btn__badge"
                    data-testid="host-switcher-other-badge"
                  >
                    +{otherHostsAttentionCount}
                  </span>
                )}
                <span className="host-switcher-btn__caret">▾</span>
              </button>
              <div className="top-bar__actions">
                <button
                  type="button"
                  className="icon-btn icon-btn--compact"
                  onClick={cycleTheme}
                  aria-label={`${t('common.theme')}: ${t(`theme.${themePreference}`)}`}
                  title={`${t('common.theme')}: ${t(`theme.${themePreference}`)}`}
                  data-testid="header-theme-toggle"
                >
                  {themePreference === 'dark' ? (
                    <IconMoon size={15} />
                  ) : themePreference === 'light' ? (
                    <IconSun size={15} />
                  ) : (
                    <IconAutoTheme size={15} />
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={toggleLocale}
                  data-testid="header-lang-toggle"
                >
                  {t('common.switchLang')}
                </button>
              </div>
            </div>

            <div className="wide-rail__controls">
              <button
                type="button"
                className="wide-quick-switch-btn"
                onClick={() => {
                  setQuickSwitcherQuery('');
                  setQuickSwitcherOpen(true);
                }}
                data-testid="wide-quick-switch-btn"
              >
                <IconSearch size={13} />
                <span className="wide-quick-switch-btn__label">{t('session.switchTitle')}</span>
                <kbd className="kbd-hint">{quickSwitchShortcutLabel}</kbd>
              </button>

              <nav
                className="wide-rail__nav"
                aria-label="Main navigation"
                data-testid="wide-rail-nav"
              >
                <button
                  type="button"
                  className={`wide-rail__nav-btn ${tab === 'workbench' ? 'is-active' : ''}`}
                  onClick={() => setTab('workbench')}
                  data-testid="nav-workbench"
                >
                  <span className="wide-rail__nav-icon-row">
                    <IconBolt size={14} />
                    {pinnedAttentionCount > 0 && (
                      <span
                        className="wide-rail__nav-badge"
                        data-testid="nav-attention-badge"
                      >
                        {pinnedAttentionCount > 99 ? '99+' : pinnedAttentionCount}
                      </span>
                    )}
                  </span>
                  <span className="wide-rail__nav-label">{t('tab.workbench')}</span>
                </button>
                <button
                  type="button"
                  className={`wide-rail__nav-btn ${tab === 'overview' ? 'is-active' : ''}`}
                  onClick={() => setTab('overview')}
                  data-testid="nav-overview"
                >
                  <span className="wide-rail__nav-icon-row">
                    <IconChart size={14} />
                  </span>
                  <span className="wide-rail__nav-label">{t('tab.overview')}</span>
                </button>
                <button
                  type="button"
                  className={`wide-rail__nav-btn ${tab === 'hosts' ? 'is-active' : ''}`}
                  onClick={() => setTab('hosts')}
                  data-testid="nav-hosts"
                >
                  <span className="wide-rail__nav-icon-row">
                    <IconDesktop size={14} />
                  </span>
                  <span className="wide-rail__nav-label">{t('tab.hosts')}</span>
                </button>
              </nav>
            </div>

            <div className="wide-rail__body">
              {activeHost ? (
                renderWorkbench(true)
              ) : (
                <div className="card card--muted" data-testid="wide-rail-no-host">
                  <div className="card__title">{t('wb.noHostTitle')}</div>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary btn--block"
                    onClick={() => {
                      setPairSheetInitialUri(null);
                      setPairSheetInitialError(null);
                      setPairSheetOpen(true);
                    }}
                  >
                    {t('wb.pairDesktop')}
                  </button>
                </div>
              )}
            </div>
          </aside>

          {/* Center + Right Stage */}
          <button type="button" className="wide-rail-toggle" aria-expanded={!railCollapsed}
            aria-label={t('wb.toggleRail')} aria-controls="task-rail" title={t('wb.toggleRail')}
            data-testid="wide-rail-toggle" onClick={() => setRailCollapsed((value) => !value)}>
            <IconChevronRight size={16} />
          </button>
          <div className="wide-stage" data-testid="wide-main-stage">
            {renderBanners()}
            <main className="app-main app-main--wide">{renderStageContent()}</main>
          </div>
        </div>
      ) : (
        <>
          {/* Top App Header (hidden inside immersive full-screen session view) */}
          {!inSession && (
            <header className="top-bar" data-testid="top-bar">
              <button
                type="button"
                className="host-switcher-btn"
                onClick={() =>
                  hosts.length > 0 ? setHostMenuOpen((o) => !o) : setPairSheetOpen(true)
                }
                data-testid="header-host-switcher"
              >
                <span
                  className={`status-dot status-dot--${
                    activeHostDisabled
                      ? 'muted'
                      : connectionStatus.state === 'connected'
                        ? 'ok'
                        : connectionStatus.state === 'reconnecting'
                          ? 'warn'
                          : 'off'
                  }`}
                />
                <span className="host-switcher-btn__text">
                  <span className="host-switcher-btn__name">
                    {activeHost?.hostName || t('app.title')}
                  </span>
                  <span className="host-switcher-btn__sub">
                    {transportLabel} ·{' '}
                    {effectivePermission === 'control' ? t('perm.control') : t('perm.readonly')}
                  </span>
                </span>
                {otherHostsAttentionCount > 0 && (
                  <span
                    className="pill pill--danger host-switcher-btn__badge"
                    data-testid="host-switcher-other-badge"
                  >
                    +{otherHostsAttentionCount}
                  </span>
                )}
                <span className="host-switcher-btn__caret">▾</span>
              </button>

              <div className="top-bar__actions">
                <button
                  type="button"
                  className="icon-btn icon-btn--compact"
                  onClick={cycleTheme}
                  aria-label={`${t('common.theme')}: ${t(`theme.${themePreference}`)}`}
                  title={`${t('common.theme')}: ${t(`theme.${themePreference}`)}`}
                  data-testid="header-theme-toggle"
                >
                  {themePreference === 'dark' ? (
                    <IconMoon size={15} />
                  ) : themePreference === 'light' ? (
                    <IconSun size={15} />
                  ) : (
                    <IconAutoTheme size={15} />
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={toggleLocale}
                  data-testid="header-lang-toggle"
                >
                  {t('common.switchLang')}
                </button>
              </div>
            </header>
          )}

          {renderBanners()}

          {/* Main Content Area */}
          <main className="app-main">{renderStageContent()}</main>

          {/* Bottom 3-Tab Navigation Bar (hidden inside full-screen session view) */}
          {!activeAcpSnapshot && !activePtySession && (
            <nav className="bottom-nav" aria-label="Main navigation" data-testid="bottom-nav">
              <button
                type="button"
                className={`bottom-nav__item ${tab === 'workbench' ? 'is-active' : ''}`}
                onClick={() => setTab('workbench')}
                data-testid="nav-workbench"
              >
                <span className="bottom-nav__icon">
                  <IconBolt size={18} />
                  {pinnedAttentionCount > 0 && (
                    <span className="nav-badge" data-testid="nav-attention-badge">
                      {pinnedAttentionCount}
                    </span>
                  )}
                </span>
                <span className="bottom-nav__label">{t('tab.workbench')}</span>
              </button>

              <button
                type="button"
                className={`bottom-nav__item ${tab === 'overview' ? 'is-active' : ''}`}
                onClick={() => setTab('overview')}
                data-testid="nav-overview"
              >
                <span className="bottom-nav__icon">
                  <IconChart size={18} />
                </span>
                <span className="bottom-nav__label">{t('tab.overview')}</span>
              </button>

              <button
                type="button"
                className={`bottom-nav__item ${tab === 'hosts' ? 'is-active' : ''}`}
                onClick={() => setTab('hosts')}
                data-testid="nav-hosts"
              >
                <span className="bottom-nav__icon">
                  <IconDesktop size={18} />
                </span>
                <span className="bottom-nav__label">{t('tab.hosts')}</span>
              </button>
            </nav>
          )}
        </>
      )}

      {/* Floating Multi-Desktop Host Quick Switcher Popover (never shifts layout) */}
      {hostMenuOpen && (
        <div
          className="host-popover-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setHostMenuOpen(false);
          }}
        >
          <div className="host-popover" data-testid="host-switcher-popover">
            {hosts.map((host) => {
              const hostEnabled = host.enabled !== false;
              const hostStatus =
                connectionStatusByHost[host.hostId] ??
                (host.hostId === activeHostId ? connectionStatus : null);
              const dotTone = !hostEnabled
                ? 'muted'
                : hostStatus?.state === 'connected'
                  ? 'ok'
                  : hostStatus?.state === 'reconnecting'
                    ? 'warn'
                    : 'off';
              const statusText = !hostEnabled
                ? t('wb.hostStatus.disabled')
                : hostStatus?.state === 'connected'
                  ? hostStatus.activeTransport
                    ? t(`transport.${hostStatus.activeTransport}` as Parameters<typeof t>[0])
                    : t('wb.hostStatus.connected')
                  : hostStatus?.state === 'reconnecting'
                    ? t('wb.hostStatus.reconnecting')
                    : t('wb.hostStatus.host_offline');
              const hostPending = attentionCountByHost[host.hostId] ?? 0;
              return (
                <button
                  key={host.hostId}
                  type="button"
                  className={`host-popover__item ${host.hostId === activeHostId ? 'is-active' : ''}`}
                  onClick={() => void handleSelectHost(host.hostId)}
                  data-testid={`quick-switch-host-${host.hostId}`}
                >
                  <span className="host-popover__lead">
                    <span className={`status-dot status-dot--${dotTone}`} />
                    <span className="host-popover__text">
                      <span className="host-popover__name">{host.hostName}</span>
                      <span className="host-popover__sub">{statusText}</span>
                    </span>
                  </span>
                  <span className="host-popover__right">
                    {hostPending > 0 && (
                      <span
                        className="pill pill--danger"
                        data-testid={`quick-switch-host-badge-${host.hostId}`}
                      >
                        {hostPending}
                      </span>
                    )}
                    <span className="pill pill--neutral">
                      {!hostEnabled
                        ? t('hosts.disabledBadge')
                        : host.permission === 'control'
                          ? t('perm.control')
                          : t('perm.readonly')}
                    </span>
                  </span>
                </button>
              );
            })}
            <button
              type="button"
              className="host-popover__item host-popover__item--pair"
              onClick={() => {
                setHostMenuOpen(false);
                setPairSheetInitialUri(null);
                setPairSheetInitialError(null);
                setPairSheetOpen(true);
              }}
              data-testid="popover-pair-btn"
            >
              + {t('hosts.pairNew')}
            </button>
          </div>
        </div>
      )}

      {/* Global Cmd/Ctrl+K Quick Session Switcher Palette (R5) */}
      {quickSwitcherOpen && (
        <div
          className="quick-switcher-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('session.switchTitle')}
          data-testid="quick-session-switcher"
          onClick={(e) => {
            if (e.target === e.currentTarget) setQuickSwitcherOpen(false);
          }}
        >
          <div className="quick-switcher-modal">
            <div className="quick-switcher-modal__search">
              <IconSearch size={15} className="session-search-bar__icon" />
              <input
                ref={quickSwitcherInputRef}
                type="text"
                className="quick-switcher-modal__input"
                value={quickSwitcherQuery}
                onChange={(e) => setQuickSwitcherQuery(e.target.value)}
                onCompositionStart={() => {
                  quickSwitcherComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  quickSwitcherComposingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (e.defaultPrevented || isImeEventComposing(e, quickSwitcherComposingRef.current)) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setQuickSwitcherIndex((prev) =>
                      filteredQuickSwitchItems.length === 0
                        ? 0
                        : (prev + 1) % filteredQuickSwitchItems.length,
                    );
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setQuickSwitcherIndex((prev) =>
                      filteredQuickSwitchItems.length === 0
                        ? 0
                        : (prev - 1 + filteredQuickSwitchItems.length) %
                          filteredQuickSwitchItems.length,
                    );
                  } else if (e.key === 'Enter') {
                    const target = filteredQuickSwitchItems[quickSwitcherIndex];
                    if (target) {
                      e.preventDefault();
                      setQuickSwitcherOpen(false);
                      handleSwitchSession(target.kind, target.id);
                    }
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setQuickSwitcherOpen(false);
                  }
                }}
                placeholder={
                  locale === 'zh'
                    ? '按标题、工具或状态筛选会话…'
                    : 'Filter sessions by title, tool, or status…'
                }
                data-testid="quick-switcher-input"
              />
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => setQuickSwitcherOpen(false)}
                data-testid="quick-switcher-close-btn"
              >
                Esc
              </button>
            </div>
            <div className="quick-switcher-modal__list" role="listbox">
              {filteredQuickSwitchItems.length === 0 ? (
                <div className="quick-switcher-modal__empty" data-testid="quick-switcher-empty">
                  {t('wb.sessionsEmpty')}
                </div>
              ) : (
                filteredQuickSwitchItems.map((item, idx) => {
                  const isCurrent =
                    activeSession?.kind === item.kind && activeSession?.sessionId === item.id;
                  const isFocused = idx === quickSwitcherIndex;
                  return (
                    <button
                      key={`${item.kind}-${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={isFocused}
                      className={`switcher-item ${isCurrent ? 'is-current' : ''} ${
                        isFocused ? 'is-focused' : ''
                      }`}
                      onMouseEnter={() => setQuickSwitcherIndex(idx)}
                      onClick={() => {
                        setQuickSwitcherOpen(false);
                        handleSwitchSession(item.kind, item.id);
                      }}
                      data-testid={`quick-switcher-item-${item.kind}-${item.id}`}
                    >
                      <div className="switcher-item__main">
                        <div className="switcher-item__top">
                          <span
                            className={`kind-tag ${
                              item.kind === 'acp' ? 'kind-tag--acp' : 'kind-tag--pty'
                            }`}
                          >
                            {item.kind === 'acp' ? 'ACP' : 'PTY'}
                          </span>
                          <span className="switcher-item__title">{item.title}</span>
                        </div>
                        <div className="meta-text">
                          {item.toolName} · {item.statusLabel}
                        </div>
                      </div>
                      <div className="switcher-item__right">
                        {isCurrent ? (
                          <span className="pill pill--accent">{t('session.switchCurrent')}</span>
                        ) : (
                          <span
                            className={`status-dot status-dot--${
                              item.needsAttention ? 'warn' : item.running ? 'ok' : 'off'
                            }`}
                          />
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modals & Sheets */}
      <PairingSheet
        open={pairSheetOpen}
        defaultDeviceName={identity?.deviceName ?? 'Cliora Mobile'}
        capabilities={nativeCaps}
        initialUri={pairSheetInitialUri}
        initialError={pairSheetInitialError}
        onClose={() => {
          setPairSheetOpen(false);
          setPairSheetInitialUri(null);
          setPairSheetInitialError(null);
        }}
        onPaired={(outcome, targetRoute) => void handlePaired(outcome, targetRoute)}
      />

      <QuickLaunchSheet
        open={!isWide && launchSheetOpen}
        hostId={activeHostId}
        hostName={activeHost?.hostName ?? null}
        capabilities={capabilities}
        connectionState={connectionStatus.state}
        connectionReason={connectionStatus.reason}
        catalog={launchCatalog}
        onRefreshCatalog={refreshLaunchCatalog}
        observedConfigCatalog={observedConfigCatalog}
        recentHistory={overview?.snapshot.recent_history ?? []}
        unattachedRemoteSessions={unattachedRemote}
        attachingId={attachingId}
        initialMode={launcherInitialMode}
        initialResumeSession={resumeTarget}
        onClose={() => {
          setLaunchSheetOpen(false);
          setLauncherInitialMode('new');
          setResumeTarget(null);
        }}
        onAttachRemote={(entry) => void handleAttachRemote(entry)}
        onLaunched={(res, inter) => void handleLaunched(res, inter)}
      />

      {pwaUpdateAvailable && (
        <div
          className="pwa-update-banner"
          role="status"
          data-testid="pwa-update-banner"
        >
          <span>{t('pwa.updateAvailable')}</span>
          <div className="pwa-update-banner__actions">
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => setPwaUpdateAvailable(false)}
              data-testid="pwa-update-dismiss-btn"
            >
              {t('pwa.dismissBtn')}
            </button>
            <button
              type="button"
              className="btn btn--xs btn--primary"
              onClick={() => pwaSwRef.current?.applyUpdate()}
              data-testid="pwa-update-reload-btn"
            >
              {t('pwa.reloadBtn')}
            </button>
          </div>
        </div>
      )}

      {toast && (
        <div className="toast" role="status" data-testid="mobile-toast">
          {toast}
        </div>
      )}
    </div>
  );
}

export function App() {
  return (
    <MobileThemeProvider>
      <MobileI18nProvider>
        <CompanionAppInner />
      </MobileI18nProvider>
    </MobileThemeProvider>
  );
}

export default App;

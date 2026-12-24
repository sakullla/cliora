import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { acpIsLive } from '@cliora/features/sessions/acpSession';
import { useEdgeSwipeBack } from './hooks/useEdgeSwipeBack';
import { useMobileViewport } from './hooks/useMobileViewport';
import { MobileI18nProvider, useMobileI18n } from './i18n/mobileI18n';
import { useBackHistoryBridge } from './lib/backNavigation';
import {
  checkPairingOrigin,
  consumePendingHashPairing,
  getWebCompanionEngine,
  isUnsupportedHostMethodError,
  isWebCompanionRuntime,
  mobileApi,
  normalizeCommandError,
  remoteRpc,
  subscribeCompanionEvents,
  subscribeLocalNotificationActions,
  subscribeLocalNotifications,
  type PairingOrigin,
  type WebHashPairingLaunch,
} from './lib/mobileClient';
import {
  mobileSessionStore,
  useAcpHistoryPagination,
  useAcpSessionList,
  useAcpSessionSnapshot,
  type AcpHistoryPaginationInput,
} from './lib/mobileSessionStore';
import { notificationEnabled } from './lib/notificationPreferences';
import {
  consumeWindowDeepLinkParams,
  registerPwaServiceWorker,
  type PwaSwHandle,
} from './lib/pwaServiceWorker';
import {
  buildPinnedAttentionList,
  classifyPairingError,
  DEFAULT_DOCUMENT_TITLE,
  deriveCapabilities,
  formatUnreadDocumentTitle,
  groupAttention,
  isLanOnlyEndpoints,
  shouldAutoConnectOnBootstrap,
  uniqueSecretNotices,
  type ReadingAnchor,
} from './models/companionModels';
import type {
  AcpSessionSnapshot,
  ActiveSessionRoute,
  AttentionItem,
  CompanionEvent,
  ConnectionStatus,
  DeviceIdentitySummary,
  EndpointCandidate,
  HostProfileSummary,
  LaunchCatalogPayload,
  LaunchResult,
  LocalNotificationRoute,
  NativeCapabilities,
  PairOutcome,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  SessionEndedInfo,
  WorkbenchSnapshotPayload,
  WorkbenchSummaryPayload,
} from './types/companion';
import { ChatScreen } from './components/ChatScreen';
import { HomeScreen, type CrossHostAttention } from './components/HomeScreen';
import { HostSwitcherSheet } from './components/HostSwitcherSheet';
import { IconChevronLeft } from './components/Icons';
import { MobileThemeProvider } from './components/MobileThemeProvider';
import { NewChatSheet } from './components/NewChatSheet';
import { PairingSheet } from './components/PairingSheet';
import { SettingsScreen } from './components/SettingsScreen';
import styles from './App.module.css';

const ACP_SNAPSHOT_TAIL_LIMIT = 200;
const LAUNCH_CATALOG_TTL_MS = 60_000;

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

type ScreenRoute =
  | { screen: 'home' }
  | { screen: 'settings' }
  | { screen: 'chat'; sessionId: string };

function ConnectedChat({
  hostId,
  sessionId,
  loadingLabel,
  ...rest
}: {
  hostId: string | null;
  sessionId: string;
  loadingLabel: string;
} & Omit<React.ComponentProps<typeof ChatScreen>, 'hostId' | 'snapshot' | 'historyPagination'>) {
  const snapshot = useAcpSessionSnapshot(hostId, sessionId);
  const historyPagination = useAcpHistoryPagination(hostId, sessionId);
  if (!snapshot) {
    return <div className={styles.loadingScreen}>{loadingLabel}</div>;
  }
  return (
    <ChatScreen
      hostId={hostId}
      snapshot={snapshot}
      historyPagination={historyPagination}
      {...rest}
    />
  );
}

function CompanionAppInner() {
  useMobileViewport();
  useBackHistoryBridge();
  const swipeState = useEdgeSwipeBack();
  const { t } = useMobileI18n();

  const [route, setRoute] = useState<ScreenRoute>({ screen: 'home' });
  const [bootstrapping, setBootstrapping] = useState(true);
  const [autoPairing, setAutoPairing] = useState(false);
  const [syncState, setSyncState] = useState<'pending' | 'ready' | 'failed'>('pending');
  const [handoffUnavailable, setHandoffUnavailable] = useState(false);

  const [identity, setIdentity] = useState<DeviceIdentitySummary | null>(null);
  const [nativeCaps, setNativeCaps] = useState<NativeCapabilities | null>(null);
  const [hosts, setHosts] = useState<HostProfileSummary[]>([]);
  const [activeHostId, setActiveHostId] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>(DEFAULT_CONNECTION_STATUS);
  const [connectionStatusByHost, setConnectionStatusByHost] = useState<
    Record<string, ConnectionStatus>
  >({});
  const [attention, setAttention] = useState<AttentionItem[]>([]);
  const [secretNotices, setSecretNotices] = useState<SecretApprovalReadonlyNotice[]>([]);
  const [attentionByHost, setAttentionByHost] = useState<Record<string, AttentionItem[]>>({});
  const [secretNoticesByHost, setSecretNoticesByHost] = useState<
    Record<string, SecretApprovalReadonlyNotice[]>
  >({});
  const [unattachedRemote, setUnattachedRemote] = useState<RemoteSessionIndexEntry[]>([]);
  const [endedSessions, setEndedSessions] = useState<Record<string, SessionEndedInfo>>({});
  const [worktreeRefreshTokens, setWorktreeRefreshTokens] = useState<Record<string, number>>({});
  const [worktreeDiffCounts, setWorktreeDiffCounts] = useState<Record<string, number>>({});
  const [launchCatalog, setLaunchCatalog] = useState<LaunchCatalogPayload | null>(null);
  const [attachingId, setAttachingId] = useState<string | null>(null);

  // Sheets & overlays
  const [hostSwitcherOpen, setHostSwitcherOpen] = useState(false);
  const [pairSheetOpen, setPairSheetOpen] = useState(false);
  const [pairInitialUri, setPairInitialUri] = useState<string | null>(null);
  const [pairInitialError, setPairInitialError] = useState<string | null>(null);
  const [pairingOrigin, setPairingOrigin] = useState<PairingOrigin | null>(null);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [pwaUpdateAvailable, setPwaUpdateAvailable] = useState(false);

  const acpSessions = useAcpSessionList(activeHostId);

  const routeRef = useRef(route);
  routeRef.current = route;
  const activeHostIdRef = useRef(activeHostId);
  activeHostIdRef.current = activeHostId;
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const connRef = useRef(connectionStatus);
  connRef.current = connectionStatus;
  const connByHostRef = useRef(connectionStatusByHost);
  connByHostRef.current = connectionStatusByHost;
  const attnByHostRef = useRef(attentionByHost);
  attnByHostRef.current = attentionByHost;
  const secretsByHostRef = useRef(secretNoticesByHost);
  secretsByHostRef.current = secretNoticesByHost;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const tRef = useRef(t);
  tRef.current = t;

  const workbenchReqRef = useRef(0);
  const connectingHostsRef = useRef(new Set<string>());
  const catalogCacheRef = useRef(new Map<string, { data: LaunchCatalogPayload; fetchedAt: number }>());
  const toastTimerRef = useRef<number | null>(null);
  const pwaSwRef = useRef<PwaSwHandle | null>(null);
  const readingPositionsRef = useRef(new Map<string, number>());
  const readingAnchorsRef = useRef(new Map<string, ReadingAnchor>());

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (pairingOrigin || (!pairSheetOpen && (bootstrapping || activeHostId))) return;
    let alive = true;
    void checkPairingOrigin().then((origin) => {
      if (alive) setPairingOrigin(origin);
    });
    return () => {
      alive = false;
    };
  }, [activeHostId, bootstrapping, pairSheetOpen, pairingOrigin]);

  const switchHostScopedState = useCallback((nextHostId: string | null) => {
    ++workbenchReqRef.current;
    setHandoffUnavailable(false);
    setRoute((prev) => (prev.screen === 'chat' ? { screen: 'home' } : prev));
    setWorktreeRefreshTokens({});
    setWorktreeDiffCounts({});
    const cached = nextHostId ? mobileSessionStore.getHostCache(nextHostId) : null;
    if (cached && cached.synced) {
      setSyncState('ready');
      setUnattachedRemote(cached.unattachedRemote);
      setEndedSessions({ ...cached.endedSessions });
    } else {
      setSyncState('pending');
      setAttention([]);
      setSecretNotices([]);
      setUnattachedRemote([]);
      setEndedSessions({});
    }
    const cachedCat = nextHostId ? catalogCacheRef.current.get(nextHostId) : null;
    setLaunchCatalog(
      cachedCat && Date.now() - cachedCat.fetchedAt < LAUNCH_CATALOG_TTL_MS ? cachedCat.data : null,
    );
  }, []);

  const updateHostConnectionStatus = useCallback(
    (status: ConnectionStatus, options?: { silent?: boolean }) => {
      const hid = status.hostId;
      if (hid) {
        setConnectionStatusByHost((prev) => {
          const next = { ...prev, [hid]: status };
          connByHostRef.current = next;
          return next;
        });
      }
      if (!hid || hid === activeHostIdRef.current) {
        const prev = connRef.current;
        const bindingChanged = prev.sessionBindingId !== status.sessionBindingId;
        const hostChanged = prev.hostId !== hid;
        const wasOffline = prev.state !== 'connected';
        const isSilentResume =
          Boolean(options?.silent) &&
          status.state === 'connected' &&
          !hostChanged &&
          !wasOffline &&
          !bindingChanged &&
          mobileSessionStore.hasHostCache(hid);

        if (!isSilentResume && (status.state !== 'connected' || wasOffline || hostChanged || bindingChanged)) {
          const keepCached =
            status.state === 'connected' && hostChanged && mobileSessionStore.hasHostCache(hid);
          if (!keepCached) {
            ++workbenchReqRef.current;
            setSyncState('pending');
          }
        }
        setConnectionStatus(status);
        connRef.current = status;
      }
    },
    [],
  );

  const clearHostAttention = useCallback((hostId: string) => {
    setAttentionByHost((prev) => {
      if (!(hostId in prev) || prev[hostId].length === 0) return prev;
      const next = { ...prev, [hostId]: [] };
      attnByHostRef.current = next;
      return next;
    });
    setSecretNoticesByHost((prev) => {
      if (!(hostId in prev) || prev[hostId].length === 0) return prev;
      const next = { ...prev, [hostId]: [] };
      secretsByHostRef.current = next;
      return next;
    });
    if (activeHostIdRef.current === hostId) {
      setAttention([]);
      setSecretNotices([]);
    }
  }, []);

  const syncHostAttention = useCallback(async (hostId: string) => {
    try {
      const res = await remoteRpc.attentionList(hostId);
      const items = res.items ?? [];
      const secrets = uniqueSecretNotices(res.secret_notices ?? []);
      setAttentionByHost((prev) => {
        const next = { ...prev, [hostId]: items };
        attnByHostRef.current = next;
        return next;
      });
      setSecretNoticesByHost((prev) => {
        const next = { ...prev, [hostId]: secrets };
        secretsByHostRef.current = next;
        return next;
      });
      if (activeHostIdRef.current === hostId) {
        setAttention(items);
        setSecretNotices(secrets);
      }
    } catch {
      // ignore transient background poll failure
    }
  }, []);

  const ensureLaunchCatalog = useCallback(async (force = false): Promise<LaunchCatalogPayload | null> => {
    const hid = activeHostIdRef.current;
    if (!hid) return null;
    if (!force) {
      const cached = catalogCacheRef.current.get(hid);
      if (cached && Date.now() - cached.fetchedAt < LAUNCH_CATALOG_TTL_MS) {
        setLaunchCatalog(cached.data);
        return cached.data;
      }
    }
    try {
      const data = await remoteRpc.launchCatalog(hid);
      catalogCacheRef.current.set(hid, { data, fetchedAt: Date.now() });
      if (activeHostIdRef.current === hid) setLaunchCatalog(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  const refreshAcpSnapshot = useCallback(
    async (sessionId: string, requireFresh = false): Promise<AcpSessionSnapshot | null> => {
      const hid = activeHostIdRef.current;
      if (!hid) return null;
      try {
        let received: AcpSessionSnapshot;
        let pagination: AcpHistoryPaginationInput | null = null;
        try {
          const win = await remoteRpc.acpGetSnapshotWindowed(sessionId, {
            tailLimit: ACP_SNAPSHOT_TAIL_LIMIT,
            hostId: hid,
          });
          received = win.session;
          pagination = {
            hasMoreHistory: win.has_more_history,
            oldestSeq: win.oldest_seq,
            totalItems: win.total_items,
          };
        } catch (err) {
          if (isUnsupportedHostMethodError(err)) {
            received = await remoteRpc.acpGetSnapshot(sessionId, hid);
          } else {
            throw err;
          }
        }
        if (activeHostIdRef.current !== hid || received.id !== sessionId) return null;
        const previous = mobileSessionStore.getAcpSession(hid, sessionId);
        const snap = mobileSessionStore.setAcpSnapshot(hid, received, pagination);
        if (requireFresh && snap !== received && previous && received.seq < previous.seq) return null;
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
        if (!requireFresh && activeHostIdRef.current === hid) {
          showToast(normalizeCommandError(err).message);
        }
        return null;
      }
    },
    [showToast],
  );

  const loadEarlierHistory = useCallback(
    async (sessionId: string): Promise<boolean> => {
      const hid = activeHostIdRef.current;
      if (!hid) return false;
      const pag = mobileSessionStore.getAcpHistoryPagination(hid, sessionId);
      if (!pag.hasMoreHistory || pag.oldestSeq == null || pag.oldestSeq <= 0) return false;
      try {
        const win = await remoteRpc.acpGetSnapshotWindowed(sessionId, {
          tailLimit: ACP_SNAPSHOT_TAIL_LIMIT,
          beforeSeq: pag.oldestSeq,
          hostId: hid,
        });
        if (activeHostIdRef.current !== hid || win.session.id !== sessionId) return false;
        return Boolean(
          mobileSessionStore.prependAcpHistoryPage(hid, sessionId, win.session, {
            hasMoreHistory: win.has_more_history,
            oldestSeq: win.oldest_seq,
            totalItems: win.total_items,
          }),
        );
      } catch (err) {
        if (activeHostIdRef.current === hid) showToast(normalizeCommandError(err).message);
        return false;
      }
    },
    [showToast],
  );

  const loadWorkbench = useCallback(
    async (options?: { silent?: boolean }): Promise<WorkbenchSummaryPayload | WorkbenchSnapshotPayload | null> => {
      const hid = activeHostIdRef.current;
      if (!hid) return null;
      const req = ++workbenchReqRef.current;
      const isCurrent = () => req === workbenchReqRef.current && activeHostIdRef.current === hid;

      const applyMeta = (
        nextAttn: AttentionItem[],
        nextSecrets: SecretApprovalReadonlyNotice[],
        unattached: RemoteSessionIndexEntry[],
      ) => {
        setSyncState('ready');
        setAttention(nextAttn);
        setSecretNotices(nextSecrets);
        setAttentionByHost((prev) => {
          const next = { ...prev, [hid]: nextAttn };
          attnByHostRef.current = next;
          return next;
        });
        setSecretNoticesByHost((prev) => {
          const next = { ...prev, [hid]: nextSecrets };
          secretsByHostRef.current = next;
          return next;
        });
        setUnattachedRemote(unattached);
      };

      try {
        try {
          const summary = await remoteRpc.workbenchSummary(hid);
          if (!isCurrent()) return null;
          if (summary.host_id && summary.host_id !== hid) {
            if (!options?.silent) setSyncState('failed');
            return null;
          }
          const nextAttn = summary.attention ?? [];
          const nextSecrets = uniqueSecretNotices(summary.secret_notices ?? []);
          const { staleSessionIds } = mobileSessionStore.applyWorkbenchSummary(hid, {
            ...summary,
            attention: nextAttn,
            secret_notices: nextSecrets,
          });
          applyMeta(nextAttn, nextSecrets, summary.unattached_remote_sessions ?? []);
          const curRoute = routeRef.current;
          if (
            curRoute.screen === 'chat' &&
            (staleSessionIds.includes(curRoute.sessionId) ||
              !mobileSessionStore.isSessionHydrated(hid, curRoute.sessionId))
          ) {
            void refreshAcpSnapshot(curRoute.sessionId, false);
          }
          return summary;
        } catch (err) {
          if (!isUnsupportedHostMethodError(err)) throw err;
          const snap = await remoteRpc.workbenchSnapshot(hid);
          if (!isCurrent()) return null;
          if (snap.host_id && snap.host_id !== hid) {
            if (!options?.silent) setSyncState('failed');
            return null;
          }
          const nextAttn = snap.attention ?? [];
          const nextSecrets = uniqueSecretNotices(snap.secret_notices ?? []);
          mobileSessionStore.applyWorkbenchSnapshot(hid, {
            ...snap,
            attention: nextAttn,
            secret_notices: nextSecrets,
          });
          applyMeta(nextAttn, nextSecrets, snap.unattached_remote_sessions ?? []);
          return snap;
        }
      } catch {
        if (isCurrent() && !options?.silent) setSyncState('failed');
        return null;
      }
    },
    [refreshAcpSnapshot],
  );

  const openTargetSession = useCallback(
    async (
      target: ActiveSessionRoute | null | undefined,
      snap?: WorkbenchSummaryPayload | WorkbenchSnapshotPayload | null,
    ) => {
      if (!target?.sessionId || target.kind !== 'acp') return;
      const available = snap?.acp_sessions?.some((a) => {
        if (a.id !== target.sessionId) return false;
        return 'timeline' in a ? acpIsLive(a) : a.state !== 'closed' && a.state !== 'failed';
      });
      setHandoffUnavailable(!available);
      if (available) {
        setRoute({ screen: 'chat', sessionId: target.sessionId });
        await refreshAcpSnapshot(target.sessionId);
      }
    },
    [refreshAcpSnapshot],
  );

  const handleSelectHost = useCallback(
    async (hostId: string) => {
      setHostSwitcherOpen(false);
      switchHostScopedState(hostId);
      setActiveHostId(hostId);
      activeHostIdRef.current = hostId;
      const host = hostsRef.current.find((h) => h.hostId === hostId) ?? null;
      const enabled = host?.enabled !== false;
      const cached = connByHostRef.current[hostId];
      if (cached) {
        setConnectionStatus(cached);
        connRef.current = cached;
      }
      const online =
        enabled &&
        cached?.state !== 'host_offline' &&
        !(cached?.reason && cached.reason.toLowerCase().includes('revoked'));
      setAttention(online ? attnByHostRef.current[hostId] ?? [] : []);
      setSecretNotices(online ? secretsByHostRef.current[hostId] ?? [] : []);
      try {
        const status = await mobileApi.selectHost(hostId, enabled);
        if (activeHostIdRef.current !== hostId) return { status: null, snapshot: null };
        const hasCache = mobileSessionStore.hasHostCache(hostId);
        updateHostConnectionStatus(status, { silent: hasCache });
        if (enabled && status.state === 'connected') {
          const snapshot = await loadWorkbench({ silent: hasCache });
          return { status, snapshot };
        }
        return { status, snapshot: null };
      } catch (err) {
        if (activeHostIdRef.current === hostId) showToast(normalizeCommandError(err).message);
        return { status: null, snapshot: null };
      }
    },
    [loadWorkbench, showToast, switchHostScopedState, updateHostConnectionStatus],
  );

  const handleHashPairing = useCallback(
    async (launch: WebHashPairingLaunch, fallbackDeviceName?: string | null): Promise<boolean> => {
      setAutoPairing(true);
      try {
        const outcome = await mobileApi.pairHost(launch.uri, fallbackDeviceName ?? null);
        const list = await mobileApi.listHosts();
        setHosts(list.hosts);
        hostsRef.current = list.hosts;
        const { status, snapshot } = await handleSelectHost(outcome.host.hostId);
        if (status?.state === 'connected' && launch.targetSessionId) {
          await openTargetSession(
            { kind: launch.targetSessionKind ?? 'acp', sessionId: launch.targetSessionId },
            snapshot,
          );
        }
        return true;
      } catch (err) {
        const norm = normalizeCommandError(err);
        let lanOnly = false;
        if (norm.code === 'reconnecting' || norm.code === 'host_offline') {
          const inspected = await mobileApi.inspectPairingUri(launch.uri).catch(() => null);
          lanOnly = isLanOnlyEndpoints(inspected?.endpoints);
        }
        const code = classifyPairingError(norm, { lanOnly });
        setPairInitialUri(launch.uri);
        setPairInitialError(tRef.current(`pair.error.${code}` as Parameters<typeof t>[0]));
        setPairSheetOpen(true);
        return false;
      } finally {
        setAutoPairing(false);
      }
    },
    [handleSelectHost, openTargetSession],
  );

  const handleHashPairingRef = useRef(handleHashPairing);
  handleHashPairingRef.current = handleHashPairing;

  const navigateFromNotification = useCallback(
    async (notif: LocalNotificationRoute) => {
      const targetHostId = notif.hostId?.trim() || activeHostIdRef.current || '';
      if (!targetHostId) return;
      if (targetHostId !== activeHostIdRef.current) {
        if (!hostsRef.current.some((h) => h.hostId === targetHostId)) {
          showToast(t('notif.hostNotFound'));
          return;
        }
        await handleSelectHost(targetHostId);
      }
      if (notif.sessionId && notif.sessionKind !== 'pty' && notif.sessionKind !== 'secret_prompt') {
        setRoute({ screen: 'chat', sessionId: notif.sessionId });
        await refreshAcpSnapshot(notif.sessionId, true);
      } else {
        setRoute({ screen: 'home' });
      }
    },
    [handleSelectHost, refreshAcpSnapshot, showToast, t],
  );

  const navNotifRef = useRef(navigateFromNotification);
  navNotifRef.current = navigateFromNotification;

  // Initial bootstrap
  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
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
          connByHostRef.current = allStatuses;
        } else if (conn.hostId) {
          const seeded = { [conn.hostId]: conn };
          setConnectionStatusByHost(seeded);
          connByHostRef.current = seeded;
        }

        const pendingHash = consumePendingHashPairing();
        if (pendingHash) {
          setBootstrapping(false);
          const paired = await handleHashPairingRef.current(pendingHash, ident.deviceName);
          if (paired || cancelled) return;
        }

        const pendingDeepLink = consumeWindowDeepLinkParams();
        if (pendingDeepLink) {
          const targetHostId =
            pendingDeepLink.hostId ?? hostList.activeHostId ?? hostList.hosts[0]?.hostId ?? null;
          if (targetHostId && hostList.hosts.some((h) => h.hostId === targetHostId)) {
            setBootstrapping(false);
            await navNotifRef.current({
              hostId: targetHostId,
              sessionId: pendingDeepLink.sessionId,
              sessionKind: pendingDeepLink.sessionKind,
              kind: pendingDeepLink.kind ?? 'approval',
            });
            return;
          }
        }

        const initialHostId = hostList.activeHostId ?? hostList.hosts[0]?.hostId ?? null;
        setActiveHostId(initialHostId);
        activeHostIdRef.current = initialHostId;
        const initialHost = initialHostId
          ? hostList.hosts.find((h) => h.hostId === initialHostId) ?? null
          : null;
        const initialEnabled = initialHost?.enabled !== false;

        let effectiveConn = conn;
        if (initialEnabled && shouldAutoConnectOnBootstrap(initialHostId, conn)) {
          updateHostConnectionStatus({
            ...conn,
            hostId: initialHostId,
            state: 'reconnecting',
            attemptCount: Math.max(1, conn.attemptCount),
          });
          try {
            effectiveConn = await mobileApi.connect(initialHostId);
          } catch {
            effectiveConn = await mobileApi.getConnectionStatus().catch(() => conn);
          }
          if (cancelled || activeHostIdRef.current !== initialHostId) return;
        }
        updateHostConnectionStatus(effectiveConn);

        // Connect other enabled hosts silently in background
        const others = hostList.hosts.filter((h) => h.enabled !== false && h.hostId !== initialHostId);
        if (others.length > 0) {
          mobileApi
            .connectEnabledHosts()
            .then((statuses) => {
              if (cancelled || !statuses || typeof statuses !== 'object') return;
              setConnectionStatusByHost((prev) => {
                const next = { ...prev, ...statuses };
                connByHostRef.current = next;
                return next;
              });
              for (const [hid, st] of Object.entries(statuses)) {
                if (hid !== activeHostIdRef.current && st.state === 'connected') {
                  void syncHostAttention(hid);
                }
              }
            })
            .catch(() => {});
        }

        if (initialHostId && initialEnabled && effectiveConn.state === 'connected') {
          await loadWorkbench();
        }
      } finally {
        if (!cancelled) setBootstrapping(false);
      }
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [loadWorkbench, syncHostAttention, updateHostConnectionStatus]);

  // Hash pairing runtime listener
  useEffect(() => {
    const onHash = () => {
      const pending = consumePendingHashPairing();
      if (pending) void handleHashPairingRef.current(pending, identityRef.current?.deviceName ?? null);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Silent foreground reconnect & sync
  useEffect(() => {
    const onVisibility = () => {
      const hid = activeHostIdRef.current;
      if (document.visibilityState === 'visible' && hid) {
        mobileApi
          .notifyForeground()
          .then((status) => {
            if (activeHostIdRef.current !== hid) return;
            const silent =
              status.state === 'connected' &&
              connRef.current.state === 'connected' &&
              mobileSessionStore.hasHostCache(hid);
            updateHostConnectionStatus(status, { silent });
            if (status.state === 'connected') void loadWorkbench({ silent });
          })
          .catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [loadWorkbench, updateHostConnectionStatus]);

  // Companion live event subscription
  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let alive = true;

    subscribeCompanionEvents((event: CompanionEvent) => {
      if (!alive) return;
      switch (event.kind) {
        case 'connection_status_changed': {
          const next = event.payload;
          if (next.hostId) {
            setConnectionStatusByHost((prev) => {
              const updated = { ...prev, [next.hostId!]: next };
              connByHostRef.current = updated;
              return updated;
            });
            if (next.state === 'host_offline') clearHostAttention(next.hostId);
          }
          const matchedHost = next.hostId
            ? hostsRef.current.find((h) => h.hostId === next.hostId) ?? null
            : null;
          const enabled = matchedHost?.enabled !== false;
          if (next.hostId && activeHostIdRef.current && next.hostId !== activeHostIdRef.current) {
            if (next.state === 'connected' && enabled) void syncHostAttention(next.hostId);
            break;
          }
          updateHostConnectionStatus(next);
          if (next.hostId && next.hostId === activeHostIdRef.current && next.state === 'connected' && enabled) {
            void loadWorkbench();
          }
          break;
        }
        case 'host_switched': {
          if (event.payload.host_id !== activeHostIdRef.current) {
            setActiveHostId(event.payload.host_id);
            activeHostIdRef.current = event.payload.host_id;
            switchHostScopedState(event.payload.host_id);
          }
          break;
        }
        case 'session_ended': {
          mobileSessionStore.setSessionEnded(event.payload.host_id, event.payload.info);
          if (event.payload.host_id === activeHostIdRef.current) {
            setEndedSessions((prev) => ({
              ...prev,
              [event.payload.info.sessionId]: event.payload.info,
            }));
          }
          break;
        }
        case 'subscribed': {
          const hid = event.payload.host_id;
          const nextAttn = event.payload.result.attention ?? [];
          const nextSecrets = uniqueSecretNotices(event.payload.result.secret_notices ?? []);
          setAttentionByHost((prev) => {
            const next = { ...prev, [hid]: nextAttn };
            attnByHostRef.current = next;
            return next;
          });
          setSecretNoticesByHost((prev) => {
            const next = { ...prev, [hid]: nextSecrets };
            secretsByHostRef.current = next;
            return next;
          });
          for (const catchup of event.payload.result.acp_catchups ?? []) {
            if (catchup.mode === 'full_snapshot' && catchup.snapshot.id === catchup.session_id) {
              mobileSessionStore.setAcpSnapshot(hid, catchup.snapshot);
            } else if (catchup.mode === 'delta') {
              mobileSessionStore.applyAcpDeltaEvents(hid, catchup.session_id, catchup.events);
            }
          }
          if (hid === activeHostIdRef.current) {
            setAttention(nextAttn);
            setSecretNotices(nextSecrets);
          }
          break;
        }
        case 'remote_event': {
          const hid = event.payload.host_id;
          const isActive = hid === activeHostIdRef.current;
          const ev = event.payload.event;
          if (ev.event === 'attention_updated') {
            const items = ev.data.items ?? [];
            const secrets = uniqueSecretNotices(ev.data.secret_notices ?? []);
            setAttentionByHost((prev) => {
              const next = { ...prev, [hid]: items };
              attnByHostRef.current = next;
              return next;
            });
            setSecretNoticesByHost((prev) => {
              const next = { ...prev, [hid]: secrets };
              secretsByHostRef.current = next;
              return next;
            });
            if (isActive) {
              setAttention(items);
              setSecretNotices(secrets);
            }
            break;
          }
          if (ev.event === 'secret_pending_readonly') {
            setSecretNoticesByHost((prev) => {
              const next = { ...prev, [hid]: uniqueSecretNotices([...(prev[hid] ?? []), ev.data]) };
              secretsByHostRef.current = next;
              return next;
            });
            if (isActive) setSecretNotices((prev) => uniqueSecretNotices([...prev, ev.data]));
            break;
          }
          if (ev.event === 'secret_pending_cleared' && ev.data.remaining === 0) {
            setSecretNoticesByHost((prev) => {
              const next = { ...prev, [hid]: [] };
              secretsByHostRef.current = next;
              return next;
            });
            if (isActive) setSecretNotices([]);
            break;
          }
          if (ev.event === 'session_meta_updated') {
            mobileSessionStore.updateAcpSessionMeta(hid, ev.data.session_id, {
              customTitle: ev.data.custom_title ?? null,
              archived: Boolean(ev.data.archived),
            });
            break;
          }
          if (ev.event === 'acp_permission_profile_changed') {
            mobileSessionStore.updateAcpPermissionProfile(
              hid,
              ev.data.session_id,
              ev.data.profile,
              Boolean(ev.data.locked),
            );
            break;
          }
          if (ev.event === 'device_policy_changed') {
            setHosts((prev) =>
              prev.map((h) =>
                h.hostId === hid
                  ? {
                      ...h,
                      permission: ev.data.permission,
                      allowPersistentRules: ev.data.allow_persistent_rules,
                    }
                  : h,
              ),
            );
            if (isActive) {
              setConnectionStatus((prev) => ({
                ...prev,
                permission: ev.data.permission,
                allowPersistentRules: ev.data.allow_persistent_rules,
              }));
            }
            break;
          }
          if (ev.event === 'host_shutting_down') {
            clearHostAttention(hid);
            if (isActive) {
              updateHostConnectionStatus({
                ...connRef.current,
                state: 'host_offline',
                activeTransport: null,
                reason: ev.data.reason,
              });
            }
            break;
          }
          if (!isActive) return;
          if (ev.event === 'acp_event') {
            mobileSessionStore.queueAcpEvent(hid, ev.data.session_id, ev.data.payload);
          } else if (ev.event === 'stream_lagged') {
            if (ev.data.session_id) void refreshAcpSnapshot(ev.data.session_id, false);
            else void loadWorkbench({ silent: true });
          } else if (ev.event === 'acp_worktree_changed') {
            setWorktreeRefreshTokens((prev) => ({
              ...prev,
              [ev.data.session_id]: (prev[ev.data.session_id] ?? 0) + 1,
            }));
          }
          break;
        }
      }
    }).then((unsub) => {
      if (alive) cleanup = unsub;
      else unsub();
    });

    return () => {
      alive = false;
      cleanup?.();
    };
  }, [clearHostAttention, loadWorkbench, refreshAcpSnapshot, switchHostScopedState, syncHostAttention, updateHostConnectionStatus]);

  // Notifications & PWA Service Worker
  useEffect(() => {
    let cleanupNotif: (() => void) | null = null;
    let cleanupAction: (() => void) | null = null;
    let alive = true;

    subscribeLocalNotifications((payload) => {
      if (!alive) return;
      if (!notificationEnabled(payload.hostId, payload.kind)) return;
      if (payload.title) showToast(payload.title);
    }).then((unsub) => {
      if (alive) cleanupNotif = unsub;
      else unsub();
    });

    subscribeLocalNotificationActions((notifRoute) => {
      if (alive) void navNotifRef.current(notifRoute);
    }).then((unsub) => {
      if (alive) cleanupAction = unsub;
      else unsub();
    });

    const sw = registerPwaServiceWorker({
      enabled: isWebCompanionRuntime(),
      onUpdateAvailable: () => {
        if (alive) setPwaUpdateAvailable(true);
      },
      onNotificationClick: (notifRoute) => {
        if (!alive) return;
        const resolvedHost =
          notifRoute.hostId || activeHostIdRef.current || hostsRef.current[0]?.hostId || '';
        if (resolvedHost) {
          void navNotifRef.current({
            hostId: resolvedHost,
            sessionId: notifRoute.sessionId,
            sessionKind: notifRoute.sessionKind,
            kind: notifRoute.kind ?? 'approval',
          });
        }
      },
    });
    pwaSwRef.current = sw;

    return () => {
      alive = false;
      cleanupNotif?.();
      cleanupAction?.();
      sw.unsubscribe();
      pwaSwRef.current = null;
    };
  }, [showToast]);

  // Focus session reporting for stream filtering
  useEffect(() => {
    const focused = route.screen === 'chat' ? route.sessionId : null;
    if (isWebCompanionRuntime()) {
      getWebCompanionEngine().setActiveSessionContext({
        hostId: activeHostId,
        sessionId: focused,
      });
    }
    if (activeHostId && connectionStatus.state === 'connected') {
      void remoteRpc.setFocusSession(focused, activeHostId).catch(() => {});
    }
  }, [activeHostId, route, connectionStatus.state]);

  // Keep worktree diff badge count fresh for open chat session
  const openSessionId = route.screen === 'chat' ? route.sessionId : null;
  const openWorktreeToken = openSessionId ? worktreeRefreshTokens[openSessionId] ?? 0 : 0;
  useEffect(() => {
    if (!openSessionId || !activeHostId || connectionStatus.state !== 'connected') return;
    let cancelled = false;
    remoteRpc
      .acpGetWorktreeDiff(openSessionId, activeHostId)
      .then((diff) => {
        if (cancelled) return;
        const count = diff.available ? diff.files?.length ?? 0 : 0;
        setWorktreeDiffCounts((prev) =>
          prev[openSessionId] === count ? prev : { ...prev, [openSessionId]: count },
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [openSessionId, activeHostId, connectionStatus.state, openWorktreeToken]);

  const activeHost = useMemo(
    () => hosts.find((h) => h.hostId === activeHostId) ?? null,
    [hosts, activeHostId],
  );

  const openSessionMeta = useMemo(
    () => (openSessionId ? acpSessions.find((s) => s.id === openSessionId) ?? null : null),
    [openSessionId, acpSessions],
  );

  const activeSessionLive = useMemo(() => {
    if (!openSessionId) return true;
    if (endedSessions[openSessionId]) return false;
    return openSessionMeta ? acpIsLive(openSessionMeta) : true;
  }, [openSessionId, endedSessions, openSessionMeta]);

  const activeHostDisabled = activeHost?.enabled === false;
  const awaitingSync =
    !activeHostDisabled &&
    connectionStatus.state === 'connected' &&
    (connectionStatus.hostId !== activeHostId || syncState !== 'ready');

  const capabilities = useMemo(
    () =>
      deriveCapabilities({
        permission: connectionStatus.permission ?? activeHost?.permission ?? 'readonly',
        allowPersistentRules: Boolean(
          connectionStatus.allowPersistentRules ?? activeHost?.allowPersistentRules ?? false,
        ),
        connectionState: activeHostDisabled
          ? 'host_offline'
          : awaitingSync
            ? 'reconnecting'
            : connectionStatus.state,
        sessionLive: activeSessionLive,
      }),
    [connectionStatus, activeHost, activeHostDisabled, awaitingSync, activeSessionLive],
  );

  const attentionCountByHost = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const host of hosts) {
      if (host.enabled === false) {
        counts[host.hostId] = 0;
        continue;
      }
      const st = connectionStatusByHost[host.hostId] ?? (host.hostId === activeHostId ? connectionStatus : null);
      if (!st || st.state === 'host_offline') {
        counts[host.hostId] = 0;
        continue;
      }
      const items = host.hostId === activeHostId ? attention : attentionByHost[host.hostId] ?? [];
      const secrets = host.hostId === activeHostId ? secretNotices : secretNoticesByHost[host.hostId] ?? [];
      counts[host.hostId] = groupAttention(buildPinnedAttentionList(items, secrets, 'local')).length;
    }
    return counts;
  }, [hosts, activeHostId, connectionStatus, connectionStatusByHost, attention, secretNotices, attentionByHost, secretNoticesByHost]);

  const otherHostsAttention = useMemo<CrossHostAttention[]>(() => {
    const list: CrossHostAttention[] = [];
    for (const host of hosts) {
      if (host.hostId === activeHostId || host.enabled === false) continue;
      const st = connectionStatusByHost[host.hostId];
      if (!st || st.state !== 'connected') continue;
      const grouped = groupAttention(
        buildPinnedAttentionList(
          attentionByHost[host.hostId] ?? [],
          secretNoticesByHost[host.hostId] ?? [],
          'local',
        ),
      );
      for (const item of grouped) {
        list.push({ hostId: host.hostId, hostName: host.hostName, item });
      }
    }
    return list;
  }, [hosts, activeHostId, connectionStatusByHost, attentionByHost, secretNoticesByHost]);

  const totalPending = Object.values(attentionCountByHost).reduce((a, b) => a + b, 0);
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = formatUnreadDocumentTitle(totalPending, DEFAULT_DOCUMENT_TITLE);
    }
  }, [totalPending]);

  // Host actions
  const handleConnectHost = useCallback(
    async (hostId?: string | null) => {
      const hid = hostId ?? activeHostIdRef.current;
      if (!hid || connectingHostsRef.current.has(hid)) return;
      connectingHostsRef.current.add(hid);
      try {
        const status = await mobileApi.connect(hid);
        updateHostConnectionStatus(status);
        if (status.state === 'connected') {
          if (activeHostIdRef.current === hid) await loadWorkbench();
          else await syncHostAttention(hid);
        }
      } catch (err) {
        if (activeHostIdRef.current === hid) showToast(normalizeCommandError(err).message);
      } finally {
        connectingHostsRef.current.delete(hid);
      }
    },
    [loadWorkbench, showToast, syncHostAttention, updateHostConnectionStatus],
  );

  const handleDisconnectHost = useCallback(
    async (hostId?: string | null) => {
      const hid = hostId ?? activeHostIdRef.current;
      const status = await mobileApi.disconnect(hid);
      updateHostConnectionStatus(status);
      if (hid && status.state === 'host_offline') clearHostAttention(hid);
    },
    [clearHostAttention, updateHostConnectionStatus],
  );

  const handleToggleHostEnabled = useCallback(
    async (hostId: string, enabled: boolean) => {
      const updated = await mobileApi.setHostEnabled(hostId, enabled);
      setHosts((prev) => {
        const next = prev.map((h) => (h.hostId === hostId ? updated : h));
        hostsRef.current = next;
        return next;
      });
      if (!enabled) clearHostAttention(hostId);
      const st = await mobileApi.getConnectionStatus(hostId).catch(() => null);
      if (st) {
        updateHostConnectionStatus(st);
        if (enabled && st.state === 'connected' && activeHostIdRef.current === hostId) {
          void loadWorkbench();
        }
      }
      return updated;
    },
    [clearHostAttention, loadWorkbench, updateHostConnectionStatus],
  );

  const handleUpdateHostEndpoints = useCallback(
    async (hostId: string, endpoints: EndpointCandidate[]) => {
      const updated = await mobileApi.updateHostEndpoints(hostId, endpoints);
      setHosts((prev) => {
        const next = prev.map((h) => (h.hostId === hostId ? updated : h));
        hostsRef.current = next;
        return next;
      });
      const st = await mobileApi.getConnectionStatus(hostId).catch(() => null);
      if (st) {
        updateHostConnectionStatus(st);
        if (st.state === 'connected' && activeHostIdRef.current === hostId) void loadWorkbench();
      }
      return updated;
    },
    [loadWorkbench, updateHostConnectionStatus],
  );

  const handleRemoveHost = useCallback(
    async (hostId: string) => {
      const wasActive = hostId === activeHostIdRef.current;
      try {
        const list = await mobileApi.removeHost(hostId);
        mobileSessionStore.deleteHostCache(hostId);
        catalogCacheRef.current.delete(hostId);
        setHosts(list.hosts);
        hostsRef.current = list.hosts;
        const nextActive = list.activeHostId ?? list.hosts[0]?.hostId ?? null;
        setActiveHostId(nextActive);
        activeHostIdRef.current = nextActive;
        if (wasActive) {
          switchHostScopedState(nextActive);
          const conn = await mobileApi.getConnectionStatus();
          updateHostConnectionStatus(conn);
          if (nextActive && conn.state === 'connected') void loadWorkbench();
        }
      } catch (err) {
        showToast(normalizeCommandError(err).message);
      }
    },
    [loadWorkbench, showToast, switchHostScopedState, updateHostConnectionStatus],
  );

  const handlePaired = async (outcome: PairOutcome, targetRoute?: ActiveSessionRoute | null) => {
    setPairSheetOpen(false);
    setPairInitialUri(null);
    setPairInitialError(null);
    const list = await mobileApi.listHosts();
    setHosts(list.hosts);
    hostsRef.current = list.hosts;
    const { status, snapshot } = await handleSelectHost(outcome.host.hostId);
    setRoute({ screen: 'home' });
    if (status?.state === 'connected' && targetRoute) {
      await openTargetSession(targetRoute, snapshot);
    }
  };

  const handleOpenSession = useCallback(
    async (sessionId: string) => {
      setRoute({ screen: 'chat', sessionId });
      if (connRef.current.state === 'connected') {
        await refreshAcpSnapshot(sessionId);
      }
    },
    [refreshAcpSnapshot],
  );

  const handleOpenCrossHostAttention = useCallback(
    async (entry: CrossHostAttention) => {
      await handleSelectHost(entry.hostId);
      if (entry.item.session_id && entry.item.session_kind !== 'pty') {
        await handleOpenSession(entry.item.session_id);
      }
    },
    [handleSelectHost, handleOpenSession],
  );

  const handleAttachRemote = async (entry: RemoteSessionIndexEntry) => {
    setAttachingId(entry.remoteSessionId);
    try {
      const res = await remoteRpc.attachRemoteSession(entry.targetId, entry.remoteSessionId);
      await loadWorkbench();
      if (res.sessionId && res.interaction === 'acp') {
        await handleOpenSession(res.sessionId);
      }
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    } finally {
      setAttachingId(null);
    }
  };

  const handleLaunched = async (result: LaunchResult) => {
    setNewChatOpen(false);
    await loadWorkbench();
    if (result.sessionId) {
      await handleOpenSession(result.sessionId);
    }
  };

  const handleSessionClosed = useCallback(
    (sessionId: string) => {
      const hid = activeHostIdRef.current;
      if (hid) mobileSessionStore.removeAcpSession(hid, sessionId);
      setRoute({ screen: 'home' });
      void loadWorkbench({ silent: true });
    },
    [loadWorkbench],
  );

  return (
    <div className={styles.viewport}>
      <div className={styles.shell}>
        {route.screen === 'home' && (
          <HomeScreen
            bootstrapping={bootstrapping}
            autoPairing={autoPairing}
            hosts={hosts}
            activeHost={activeHost}
            connectionStatus={connectionStatus}
            syncState={syncState}
            attention={attention}
            secretNotices={secretNotices}
            otherHostsAttention={otherHostsAttention}
            sessions={acpSessions}
            unattachedRemote={unattachedRemote}
            attachingId={attachingId}
            adapterCatalog={launchCatalog?.adapters ?? null}
            capabilities={capabilities}
            handoffUnavailable={handoffUnavailable}
            onOpenHostSwitcher={() => {
              if (hosts.length === 0) setPairSheetOpen(true);
              else setHostSwitcherOpen(true);
            }}
            onOpenSettings={() => setRoute({ screen: 'settings' })}
            onOpenPair={() => {
              setPairInitialUri(null);
              setPairInitialError(null);
              setPairSheetOpen(true);
            }}
            onRetryConnect={() => void handleConnectHost(activeHostId)}
            onEnableActiveHost={() => {
              if (activeHostId) void handleToggleHostEnabled(activeHostId, true);
            }}
            onOpenSession={(sid) => void handleOpenSession(sid)}
            onOpenCrossHostAttention={(entry) => void handleOpenCrossHostAttention(entry)}
            onAttachRemote={(entry) => void handleAttachRemote(entry)}
            onOpenNewChat={() => setNewChatOpen(true)}
          />
        )}

        {route.screen === 'settings' && (
          <SettingsScreen
            identity={identity}
            hosts={hosts}
            activeHostId={activeHostId}
            connectionStatus={connectionStatus}
            connectionStatusByHost={connectionStatusByHost}
            onBack={() => setRoute({ screen: 'home' })}
            onSelectHost={(hid) => void handleSelectHost(hid)}
            onConnectHost={handleConnectHost}
            onDisconnectHost={handleDisconnectHost}
            onToggleHostEnabled={handleToggleHostEnabled}
            onUpdateHostEndpoints={handleUpdateHostEndpoints}
            onRemoveHost={handleRemoveHost}
            onOpenPair={() => {
              setPairInitialUri(null);
              setPairInitialError(null);
              setPairSheetOpen(true);
            }}
            onUpdateDeviceName={async (name) => {
              const updated = await mobileApi.updateDeviceName(name);
              setIdentity(updated);
              identityRef.current = updated;
            }}
            onToast={showToast}
          />
        )}

        {route.screen === 'chat' && (
          <ConnectedChat
            hostId={activeHostId}
            sessionId={route.sessionId}
            loadingLabel={t('common.loading')}
            connectionStatus={connectionStatus}
            secretNotices={secretNotices}
            capabilities={capabilities}
            adapterCatalog={launchCatalog?.adapters ?? null}
            diffBadgeCount={worktreeDiffCounts[route.sessionId] ?? 0}
            worktreeRefreshToken={worktreeRefreshTokens[route.sessionId] ?? 0}
            readingPositions={readingPositionsRef.current}
            readingAnchors={readingAnchorsRef.current}
            onLoadEarlierHistory={loadEarlierHistory}
            onRefreshSnapshot={refreshAcpSnapshot}
            onApplySnapshot={(updated) => {
              if (activeHostIdRef.current) {
                mobileSessionStore.setAcpSnapshot(activeHostIdRef.current, updated);
              }
            }}
            onSessionClosed={handleSessionClosed}
            onRetryConnect={() => void handleConnectHost(activeHostId)}
            onBack={() => setRoute({ screen: 'home' })}
            onToast={showToast}
          />
        )}

        {/* Non-nested top-level sheets */}
        <HostSwitcherSheet
          open={hostSwitcherOpen}
          hosts={hosts}
          activeHostId={activeHostId}
          connectionStatus={connectionStatus}
          connectionStatusByHost={connectionStatusByHost}
          attentionCountByHost={attentionCountByHost}
          onSelectHost={(hid) => void handleSelectHost(hid)}
          onAddHost={() => {
            setPairInitialUri(null);
            setPairInitialError(null);
            setPairSheetOpen(true);
          }}
          onClose={() => setHostSwitcherOpen(false)}
        />

        <PairingSheet
          pairingOrigin={pairingOrigin}
          open={pairSheetOpen}
          defaultDeviceName={identity?.deviceName ?? 'Mobile Browser'}
          capabilities={nativeCaps}
          initialUri={pairInitialUri}
          initialError={pairInitialError}
          onClose={() => setPairSheetOpen(false)}
          onPaired={(outcome, target) => void handlePaired(outcome, target)}
        />

        <NewChatSheet
          open={newChatOpen}
          hostId={activeHostId}
          catalog={launchCatalog}
          capabilities={capabilities}
          onEnsureCatalog={ensureLaunchCatalog}
          onLaunched={(res) => void handleLaunched(res)}
          onClose={() => setNewChatOpen(false)}
        />

        {/* Left-edge swipe-back tactile indicator */}
        {swipeState.active && (
          <div
            className={`${styles.swipeIndicator} ${swipeState.ready ? styles.swipeReady : ''}`}
            style={{
              top: swipeState.y - 20,
              transform: `translateX(${swipeState.offsetX - 28}px)`,
            }}
            aria-hidden="true"
          >
            <IconChevronLeft size={18} />
          </div>
        )}

        {/* PWA update pill */}
        {pwaUpdateAvailable && (
          <button
            type="button"
            className={styles.updatePill}
            onClick={() => pwaSwRef.current?.applyUpdate()}
          >
            {t('pwa.updateAvailable')}
          </button>
        )}

        {/* Subtle bottom toast */}
        {toast && (
          <div className={styles.toast} role="status" data-testid="mobile-toast">
            {toast}
          </div>
        )}
      </div>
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

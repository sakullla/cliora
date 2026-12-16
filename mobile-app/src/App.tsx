import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { applyAcpEvent, acpIsLive } from '@cliora/features/sessions/acpSession';
import { MobileI18nProvider, useMobileI18n } from './i18n/mobileI18n';
import {
  consumePendingHashPairing,
  mobileApi,
  normalizeCommandError,
  remoteRpc,
  subscribeCompanionEvents,
  subscribeLocalNotificationActions,
  subscribeLocalNotifications,
  type WebHashPairingLaunch,
} from './lib/mobileClient';
import { useMobileViewport } from './hooks/useMobileViewport';
import {
  buildPinnedAttentionList,
  classifyPairingError,
  deriveCapabilities,
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  isLanOnlyEndpoints,
  resolveEffectiveConnectionState,
  resolveNotificationNavigationTarget,
  shouldAutoConnectOnBootstrap,
} from './models/companionModels';
import type {
  AcpSessionSnapshot,
  ActiveSessionRoute,
  AppTab,
  AttentionItem,
  CompanionEvent,
  ConnectionStatus,
  DeviceIdentitySummary,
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
  RemoteLaunchInteraction,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  SessionEndedInfo,
  WorkbenchSession,
  WorkbenchSnapshotPayload,
} from './types/companion';
import { ConnectionBanner } from './components/ConnectionBanner';
import { WorkbenchView } from './components/WorkbenchView';
import { AcpSessionView } from './components/AcpSessionView';
import { PtySessionView } from './components/PtySessionView';
import { OverviewView } from './components/OverviewView';
import { HostsView } from './components/HostsView';
import { PairingSheet } from './components/PairingSheet';
import { QuickLaunchSheet } from './components/QuickLaunchSheet';
import {
  IconAutoTheme,
  IconBolt,
  IconChart,
  IconDesktop,
  IconMoon,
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

function CompanionAppInner() {
  useMobileViewport();
  const { t, toggleLocale } = useMobileI18n();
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

  const [overview, setOverview] = useState<OverviewFetchResult | null>(null);
  const [launchCatalog, setLaunchCatalog] = useState<LaunchCatalogPayload | null>(null);
  const [attachingId, setAttachingId] = useState<string | null>(null);

  const [pairSheetOpen, setPairSheetOpen] = useState(false);
  const [launchSheetOpen, setLaunchSheetOpen] = useState(false);
  const [resumeTarget, setResumeTarget] = useState<HistorySession | null>(null);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [inAppNotification, setInAppNotification] = useState<LocalNotificationPayload | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const notifTimerRef = useRef<number | null>(null);
  const ptyChunkSeqRef = useRef(0);
  const ptyReplaySeqRef = useRef(0);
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
    setInAppNotification(payload);
    if (notifTimerRef.current) {
      window.clearTimeout(notifTimerRef.current);
    }
    notifTimerRef.current = window.setTimeout(() => {
      notifTimerRef.current = null;
      setInAppNotification(null);
    }, 10_000);
  }, []);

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
    setOverview(null);
    setLaunchCatalog(null);
  }, []);

  const loadWorkbench = useCallback(async (): Promise<WorkbenchSnapshotPayload | null> => {
    try {
      const requestedHostId = activeHostIdRef.current;
      const snap = await remoteRpc.workbenchSnapshot();
      if (activeHostIdRef.current !== requestedHostId) return null;
      if (snap.host_id && requestedHostId && snap.host_id !== requestedHostId) return null;
      setAttention(snap.attention ?? []);
      setSecretNotices(snap.secret_notices ?? []);
      const nextAcp: Record<string, AcpSessionSnapshot> = {};
      for (const s of snap.acp_sessions ?? []) {
        nextAcp[s.id] = s;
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
    async (sessionId: string): Promise<AcpSessionSnapshot | null> => {
      const requestedHostId = activeHostIdRef.current;
      try {
        const snap = await remoteRpc.acpGetSnapshot(sessionId);
        if (activeHostIdRef.current !== requestedHostId) return null;
        setAcpSessions((prev) => {
          const next = { ...prev, [snap.id]: snap };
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
        setConnectionStatus(status);
        connectionStatusRef.current = status;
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
        const [ident, hostList, conn, caps] = await Promise.all([
          mobileApi.getDeviceIdentity(),
          mobileApi.listHosts(),
          mobileApi.getConnectionStatus(),
          mobileApi.nativeCapabilities(),
        ]);
        if (cancelled) return;
        setIdentity(ident);
        identityRef.current = ident;
        setHosts(hostList.hosts);
        hostsRef.current = hostList.hosts;
        setNativeCaps(caps);

        // Consume `#pair=...&session=...&kind=...` immediately on launch (R2, ADR-2).
        // If hash pairing fails (e.g. expired/replayed/unreachable), fall through to restore
        // any existing paired workspace so closing PairingSheet never strands the user empty.
        const pendingHash = consumePendingHashPairing();
        if (pendingHash) {
          setBootstrapping(false);
          const paired = await handleHashPairingLaunchRef.current(pendingHash, ident.deviceName);
          if (paired || cancelled) return;
        }

        const initialHostId = hostList.activeHostId ?? null;
        setActiveHostId(initialHostId);
        activeHostIdRef.current = initialHostId;

        let effectiveConn = conn;
        if (shouldAutoConnectOnBootstrap(initialHostId, conn)) {
          const connectingStatus: ConnectionStatus = {
            ...conn,
            state: 'reconnecting',
            attemptCount: Math.max(1, conn.attemptCount),
          };
          setConnectionStatus(connectingStatus);
          connectionStatusRef.current = connectingStatus;
          try {
            effectiveConn = await mobileApi.connect(initialHostId);
          } catch {
            effectiveConn = await mobileApi.getConnectionStatus().catch(() => conn);
          }
          if (cancelled || activeHostIdRef.current !== initialHostId) return;
        }
        if (cancelled || activeHostIdRef.current !== initialHostId) return;
        setConnectionStatus(effectiveConn);
        connectionStatusRef.current = effectiveConn;

        if (initialHostId && effectiveConn.state === 'connected') {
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

  // Close floating host popover on Escape
  useEffect(() => {
    if (!hostMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHostMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hostMenuOpen]);

  // Foreground resume hook for mobile OS wake-ups (R2)
  useEffect(() => {
    const onVisibility = () => {
      const requestedHostId = activeHostIdRef.current;
      if (document.visibilityState === 'visible' && requestedHostId) {
        mobileApi
          .notifyForeground()
          .then((status) => {
            if (activeHostIdRef.current !== requestedHostId) return;
            setConnectionStatus(status);
            connectionStatusRef.current = status;
            if (status.state === 'connected') {
              void loadWorkbench();
            }
          })
          .catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [loadWorkbench]);

  // Live event bridge subscription
  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let active = true;

    subscribeCompanionEvents((event: CompanionEvent) => {
      if (!active) return;

      switch (event.kind) {
        case 'connection_status_changed': {
          const next = event.payload;
          if (next.hostId && activeHostIdRef.current && next.hostId !== activeHostIdRef.current) {
            break;
          }
          setConnectionStatus(next);
          connectionStatusRef.current = next;
          if (next.hostId && next.hostId === activeHostIdRef.current && next.state === 'connected') {
            void loadWorkbench();
          }
          break;
        }
        case 'host_switched': {
          if (event.payload.host_id !== activeHostIdRef.current) {
            setActiveHostId(event.payload.host_id);
            clearHostScopedState();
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
          if (event.payload.host_id !== activeHostIdRef.current) return;
          setAttention(event.payload.result.attention ?? []);
          setSecretNotices(event.payload.result.secret_notices ?? []);
          for (const catchup of event.payload.result.acp_catchups ?? []) {
            if (catchup.mode === 'full_snapshot') {
              setAcpSessions((prev) => ({
                ...prev,
                [catchup.session_id]: catchup.snapshot,
              }));
            } else if (catchup.mode === 'delta') {
              setAcpSessions((prev) => {
                let current = prev[catchup.session_id]
                  ? { snapshot: prev[catchup.session_id] }
                  : undefined;
                for (const ev of catchup.events) {
                  const next = applyAcpEvent(current, ev);
                  if (next) current = next;
                }
                if (!current) return prev;
                return { ...prev, [catchup.session_id]: current.snapshot };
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
          if (event.payload.host_id !== activeHostIdRef.current) return;
          const ev = event.payload.event;
          switch (ev.event) {
            case 'attention_updated':
              setAttention(ev.data.items ?? []);
              setSecretNotices(ev.data.secret_notices ?? []);
              break;
            case 'acp_event':
              setAcpSessions((prev) => {
                const existing = prev[ev.data.session_id];
                const folded = applyAcpEvent(
                  existing ? { snapshot: existing } : undefined,
                  ev.data.payload,
                );
                if (!folded) return prev;
                return { ...prev, [ev.data.session_id]: folded.snapshot };
              });
              break;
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
            case 'secret_pending_readonly':
              setSecretNotices((prev) => [...prev, ev.data]);
              break;
            case 'secret_pending_cleared':
              if (ev.data.remaining === 0) setSecretNotices([]);
              break;
            case 'device_policy_changed':
              setConnectionStatus((prev) => ({
                ...prev,
                permission: ev.data.permission,
                allowPersistentRules: ev.data.allow_persistent_rules,
              }));
              setHosts((prev) =>
                prev.map((h) =>
                  h.hostId === activeHostIdRef.current
                    ? {
                        ...h,
                        permission: ev.data.permission,
                        allowPersistentRules: ev.data.allow_persistent_rules,
                      }
                    : h,
                ),
              );
              break;
            case 'host_shutting_down':
              setConnectionStatus((prev) => ({
                ...prev,
                state: 'host_offline',
                activeTransport: null,
                reason: ev.data.reason,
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
  }, [clearHostScopedState, loadWorkbench]);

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

  const capabilities = useMemo(
    () =>
      deriveCapabilities({
        permission: effectivePermission,
        allowPersistentRules: effectiveAllowPersistent,
        connectionState: connectionStatus.state,
        sessionLive: activeSessionLive,
      }),
    [effectivePermission, effectiveAllowPersistent, connectionStatus.state, activeSessionLive],
  );

  const pinnedAttentionCount = useMemo(
    () => buildPinnedAttentionList(attention, secretNotices, 'local').length,
    [attention, secretNotices],
  );

  const handleSelectHost = useCallback(
    async (
      hostId: string,
    ): Promise<{ status: ConnectionStatus | null; snapshot: WorkbenchSnapshotPayload | null }> => {
      setHostMenuOpen(false);
      clearHostScopedState();
      setActiveHostId(hostId);
      activeHostIdRef.current = hostId;
      try {
        const status = await mobileApi.selectHost(hostId, true);
        if (activeHostIdRef.current !== hostId) {
          return { status: null, snapshot: null };
        }
        setConnectionStatus(status);
        connectionStatusRef.current = status;
        if (status.state === 'connected') {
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
    [clearHostScopedState, loadWorkbench, showToast],
  );

  const navigateFromNotificationRoute = useCallback(
    async (route: LocalNotificationRoute) => {
      dismissInAppNotification();
      setHostMenuOpen(false);
      setPairSheetOpen(false);
      setLaunchSheetOpen(false);

      const targetHostId = route.hostId?.trim() || '';
      const resolvedHostId = targetHostId || activeHostIdRef.current || '';
      let knownPtyIds = new Set(Object.keys(ptySessionsRef.current));
      let knownAcpIds = new Set(Object.keys(acpSessionsRef.current));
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
        knownAcpIds = new Set((snapshot?.acp_sessions ?? []).map((s) => s.id));
      }

      const expectedHostId = resolvedHostId || activeHostIdRef.current;
      const target = resolveNotificationNavigationTarget(route, knownPtyIds);
      setTab('workbench');

      if (target.screen === 'workbench' || !isConnected) {
        setActiveSession(null);
        return;
      }

      if (target.screen === 'pty') {
        if (!knownPtyIds.has(target.sessionId)) {
          const refreshed = await loadWorkbench();
          if (expectedHostId && activeHostIdRef.current !== expectedHostId) {
            return;
          }
          knownPtyIds = new Set(
            (refreshed?.pty_sessions ?? Object.values(ptySessionsRef.current)).map((p) => p.id),
          );
        }
        if (knownPtyIds.has(target.sessionId)) {
          setActiveSession({ kind: 'pty', sessionId: target.sessionId });
        } else {
          setActiveSession(null);
        }
        return;
      }

      const snap = await refreshAcpSnapshot(target.sessionId);
      if (expectedHostId && activeHostIdRef.current !== expectedHostId) {
        return;
      }
      if (snap && snap.id === target.sessionId) {
        setActiveSession({ kind: 'acp', sessionId: target.sessionId });
      } else if (knownAcpIds.has(target.sessionId) && acpSessionsRef.current[target.sessionId]) {
        setActiveSession({ kind: 'acp', sessionId: target.sessionId });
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

    return () => {
      active = false;
      cleanupNotif?.();
      cleanupAction?.();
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

  const handleConnect = async () => {
    const requestedHostId = activeHostIdRef.current;
    try {
      const status = await mobileApi.connect(requestedHostId);
      if (activeHostIdRef.current !== requestedHostId) return;
      setConnectionStatus(status);
      connectionStatusRef.current = status;
      if (status.state === 'connected') {
        await loadWorkbench();
      }
    } catch (err) {
      if (activeHostIdRef.current === requestedHostId) {
        showToast(normalizeCommandError(err).message);
      }
    }
  };

  const handleDisconnect = async () => {
    const status = await mobileApi.disconnect();
    setConnectionStatus(status);
    connectionStatusRef.current = status;
  };

  const handleRemoveHost = async (hostId: string) => {
    try {
      const list = await mobileApi.removeHost(hostId);
      setHosts(list.hosts);
      hostsRef.current = list.hosts;
      setActiveHostId(list.activeHostId ?? null);
      activeHostIdRef.current = list.activeHostId ?? null;
      if (hostId === activeHostId) {
        clearHostScopedState();
        const conn = await mobileApi.getConnectionStatus();
        setConnectionStatus(conn);
        connectionStatusRef.current = conn;
      }
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    }
  };

  const handleOpenAcp = useCallback(
    async (sessionId: string) => {
      setActiveSession({ kind: 'acp', sessionId });
      if (connectionStatusRef.current.state === 'connected') {
        await refreshAcpSnapshot(sessionId);
      }
    },
    [refreshAcpSnapshot],
  );

  const handleOpenPty = useCallback((sessionId: string) => {
    setActiveSession({ kind: 'pty', sessionId });
  }, []);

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

  useEffect(() => {
    if (inSession) {
      setHostMenuOpen(false);
    }
  }, [inSession]);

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
    [handleOpenAcp],
  );

  const transportLabel =
    connectionStatus.state === 'connected' && connectionStatus.activeTransport
      ? t(`transport.${connectionStatus.activeTransport}` as Parameters<typeof t>[0])
      : t('transport.offline');

  return (
    <div
      className={`app-shell ${inSession ? 'app-shell--session' : ''}`}
      data-testid="mobile-app-shell"
      data-in-session={inSession ? 'true' : 'false'}
      data-active-host={activeHost?.hostName ?? ''}
    >
      {/* Top App Header (hidden inside immersive full-screen session view) */}
      {!inSession && (
        <header className="top-bar" data-testid="top-bar">
          <button
            type="button"
            className="host-switcher-btn"
            onClick={() => (hosts.length > 0 ? setHostMenuOpen((o) => !o) : setPairSheetOpen(true))}
            data-testid="header-host-switcher"
          >
            <span
              className={`status-dot status-dot--${
                connectionStatus.state === 'connected'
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

      {/* Floating Multi-Desktop Host Quick Switcher Popover (never shifts layout) */}
      {hostMenuOpen && (
        <div
          className="host-popover-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setHostMenuOpen(false);
          }}
        >
          <div className="host-popover" data-testid="host-switcher-popover">
            {hosts.map((host) => (
              <button
                key={host.hostId}
                type="button"
                className={`host-popover__item ${host.hostId === activeHostId ? 'is-active' : ''}`}
                onClick={() => void handleSelectHost(host.hostId)}
                data-testid={`quick-switch-host-${host.hostId}`}
              >
                <span>{host.hostName}</span>
                <span className="pill pill--neutral">
                  {host.permission === 'control' ? t('perm.control') : t('perm.readonly')}
                </span>
              </button>
            ))}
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
            onClick={() =>
              void navigateFromNotificationRoute({
                hostId: inAppNotification.hostId,
                sessionId: inAppNotification.sessionId ?? null,
                sessionKind: inAppNotification.sessionKind ?? null,
                kind: inAppNotification.kind,
              })
            }
            data-testid="local-notification-open-btn"
          >
            <div className="notif-banner__header">
              <span className="notif-banner__host">
                {inAppNotification.hostName || inAppNotification.hostId}
              </span>
              <span className="notif-banner__cta">{t('notif.tapToOpen')}</span>
            </div>
            <div className="notif-banner__title">{inAppNotification.title}</div>
            {inAppNotification.body && (
              <div className="notif-banner__body">{inAppNotification.body}</div>
            )}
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
          hostEndpoints={activeHost.endpoints}
          endedInfo={activeSessionEnded}
          onRetry={() => void handleConnect()}
          onSwitchHost={() => {
            setActiveSession(null);
            setTab('hosts');
          }}
          onOpenPair={() => setPairSheetOpen(true)}
        />
      )}

      {/* Main Content Area */}
      <main className="app-main">
        {activeAcpSnapshot ? (
          <AcpSessionView
            key={activeAcpSnapshot.id}
            snapshot={activeAcpSnapshot}
            secretNotices={secretNotices}
            capabilities={capabilities}
            worktreeRefreshToken={worktreeRefreshTokens[activeAcpSnapshot.id] ?? 0}
            hostName={activeHost?.hostName ?? null}
            sessionSwitchItems={sessionSwitchItems}
            adapterCatalog={effectiveAdapterCatalog}
            onSwitchSession={handleSwitchSession}
            onBack={() => setActiveSession(null)}
            onRefreshSnapshot={async (id) => {
              await refreshAcpSnapshot(id);
            }}
            onToast={showToast}
          />
        ) : activePtySession ? (
          <PtySessionView
            key={activePtySession.id}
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
            onRelaunch={() => {
              setResumeTarget(null);
              setLaunchSheetOpen(true);
            }}
            onToast={showToast}
          />
        ) : tab === 'workbench' ? (
          <WorkbenchView
            activeHost={activeHost}
            capabilities={capabilities}
            loading={bootstrapping}
            refreshing={workbenchRefreshing}
            attention={attention}
            secretNotices={secretNotices}
            acpSessions={Object.values(acpSessions)}
            ptySessions={Object.values(ptySessions)}
            unattachedRemoteSessions={unattachedRemote}
            launchCatalog={launchCatalog}
            attachingId={attachingId}
            onOpenAcp={(id) => void handleOpenAcp(id)}
            onOpenPty={handleOpenPty}
            onAttachRemote={(entry) => void handleAttachRemote(entry)}
            onOpenQuickLaunch={() => {
              setResumeTarget(null);
              setLaunchSheetOpen(true);
            }}
            onOpenPair={() => {
              setPairSheetInitialUri(null);
              setPairSheetInitialError(null);
              setPairSheetOpen(true);
            }}
            onRefresh={() => void handleManualWorkbenchRefresh()}
          />
        ) : tab === 'overview' ? (
          <OverviewView
            activeHost={activeHost}
            capabilities={capabilities}
            overview={overview}
            onOverviewLoaded={(res) => {
              if (res.hostId === activeHostIdRef.current) {
                setOverview(res);
              }
            }}
            onResumeHistory={(historySession) => {
              setResumeTarget(historySession);
              setLaunchSheetOpen(true);
            }}
          />
        ) : (
          <HostsView
            identity={identity}
            hosts={hosts}
            activeHostId={activeHostId}
            connectionStatus={connectionStatus}
            onSelectHost={(id) => void handleSelectHost(id)}
            onConnect={() => void handleConnect()}
            onDisconnect={() => void handleDisconnect()}
            onRemoveHost={(id) => void handleRemoveHost(id)}
            onOpenPair={() => setPairSheetOpen(true)}
            onUpdateDeviceName={async (name) => {
              const updated = await mobileApi.updateDeviceName(name);
              setIdentity(updated);
              showToast(t('common.save'));
            }}
          />
        )}
      </main>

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
        open={launchSheetOpen}
        capabilities={capabilities}
        recentHistory={overview?.snapshot.recent_history ?? []}
        initialResumeSession={resumeTarget}
        onClose={() => {
          setLaunchSheetOpen(false);
          setResumeTarget(null);
        }}
        onLaunched={(res, inter) => void handleLaunched(res, inter)}
      />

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

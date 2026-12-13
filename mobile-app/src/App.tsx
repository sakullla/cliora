import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { applyAcpEvent, acpIsLive } from '@cliora/features/sessions/acpSession';
import { MobileI18nProvider, useMobileI18n } from './i18n/mobileI18n';
import {
  mobileApi,
  normalizeCommandError,
  remoteRpc,
  subscribeCompanionEvents,
} from './lib/mobileClient';
import {
  buildPinnedAttentionList,
  deriveCapabilities,
  resolveEffectiveConnectionState,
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
  LaunchResult,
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
} from './types/companion';
import { ConnectionBanner } from './components/ConnectionBanner';
import { WorkbenchView } from './components/WorkbenchView';
import { AcpSessionView } from './components/AcpSessionView';
import { PtySessionView } from './components/PtySessionView';
import { OverviewView } from './components/OverviewView';
import { HostsView } from './components/HostsView';
import { PairingSheet } from './components/PairingSheet';
import { QuickLaunchSheet } from './components/QuickLaunchSheet';
import { IconBolt, IconChart, IconDesktop } from './components/Icons';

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
  const { t, toggleLocale } = useMobileI18n();
  const [tab, setTab] = useState<AppTab>('workbench');
  const [activeSession, setActiveSession] = useState<ActiveSessionRoute | null>(null);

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
  const [attachingId, setAttachingId] = useState<string | null>(null);

  const [pairSheetOpen, setPairSheetOpen] = useState(false);
  const [launchSheetOpen, setLaunchSheetOpen] = useState(false);
  const [resumeTarget, setResumeTarget] = useState<HistorySession | null>(null);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const ptyChunkSeqRef = useRef(0);
  const ptyReplaySeqRef = useRef(0);
  const activeHostIdRef = useRef<string | null>(null);
  activeHostIdRef.current = activeHostId;

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const clearHostScopedState = useCallback(() => {
    setActiveSession(null);
    setAttention([]);
    setSecretNotices([]);
    setAcpSessions({});
    setPtySessions({});
    setPtyGrids({});
    setPtyOutputMap({});
    setPtyReconnectReplays({});
    setUnattachedRemote([]);
    setEndedSessions({});
    setOverview(null);
  }, []);

  const loadWorkbench = useCallback(async () => {
    try {
      const snap = await remoteRpc.workbenchSnapshot();
      setAttention(snap.attention ?? []);
      setSecretNotices(snap.secret_notices ?? []);
      const nextAcp: Record<string, AcpSessionSnapshot> = {};
      for (const s of snap.acp_sessions ?? []) {
        nextAcp[s.id] = s;
      }
      setAcpSessions(nextAcp);
      const nextPty: Record<string, WorkbenchSession> = {};
      for (const p of snap.pty_sessions ?? []) {
        nextPty[p.id] = p;
      }
      setPtySessions(nextPty);
      const nextGrids: Record<string, PtyGridState> = {};
      for (const g of snap.pty_grids ?? []) {
        nextGrids[g.session_id] = g;
      }
      setPtyGrids(nextGrids);
      setUnattachedRemote(snap.unattached_remote_sessions ?? []);
    } catch {
      // Connection banner handles offline / reconnecting state cleanly
    }
  }, []);

  const refreshAcpSnapshot = useCallback(async (sessionId: string) => {
    try {
      const snap = await remoteRpc.acpGetSnapshot(sessionId);
      setAcpSessions((prev) => ({ ...prev, [snap.id]: snap }));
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
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    }
  }, [showToast]);

  const bootstrap = useCallback(async () => {
    const [ident, hostList, conn, caps] = await Promise.all([
      mobileApi.getDeviceIdentity(),
      mobileApi.listHosts(),
      mobileApi.getConnectionStatus(),
      mobileApi.nativeCapabilities(),
    ]);
    setIdentity(ident);
    setHosts(hostList.hosts);
    setActiveHostId(hostList.activeHostId ?? null);
    setConnectionStatus(conn);
    setNativeCaps(caps);

    if (hostList.activeHostId && conn.state === 'connected') {
      await loadWorkbench();
      mobileApi
        .getOverview(hostList.activeHostId, false)
        .then(setOverview)
        .catch(() => {});
    } else if (hostList.activeHostId) {
      mobileApi
        .getOverview(hostList.activeHostId, true)
        .then(setOverview)
        .catch(() => {});
    }
  }, [loadWorkbench]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Foreground resume hook for mobile OS wake-ups (R2)
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && activeHostIdRef.current) {
        mobileApi
          .notifyForeground()
          .then((status) => {
            setConnectionStatus(status);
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
          setConnectionStatus(next);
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

  const handleSelectHost = async (hostId: string) => {
    setHostMenuOpen(false);
    clearHostScopedState();
    setActiveHostId(hostId);
    try {
      const status = await mobileApi.selectHost(hostId, true);
      setConnectionStatus(status);
      if (status.state === 'connected') {
        await loadWorkbench();
        mobileApi
          .getOverview(hostId, false)
          .then(setOverview)
          .catch(() => {});
      } else {
        mobileApi
          .getOverview(hostId, true)
          .then(setOverview)
          .catch(() => {});
      }
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    }
  };

  const handlePaired = async (outcome: PairOutcome) => {
    setPairSheetOpen(false);
    const list = await mobileApi.listHosts();
    setHosts(list.hosts);
    await handleSelectHost(outcome.host.hostId);
    setTab('workbench');
  };

  const handleConnect = async () => {
    try {
      const status = await mobileApi.connect(activeHostId);
      setConnectionStatus(status);
      if (status.state === 'connected') {
        await loadWorkbench();
      }
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    }
  };

  const handleDisconnect = async () => {
    const status = await mobileApi.disconnect();
    setConnectionStatus(status);
  };

  const handleRemoveHost = async (hostId: string) => {
    try {
      const list = await mobileApi.removeHost(hostId);
      setHosts(list.hosts);
      setActiveHostId(list.activeHostId ?? null);
      if (hostId === activeHostId) {
        clearHostScopedState();
        const conn = await mobileApi.getConnectionStatus();
        setConnectionStatus(conn);
      }
    } catch (err) {
      showToast(normalizeCommandError(err).message);
    }
  };

  const handleOpenAcp = async (sessionId: string) => {
    setActiveSession({ kind: 'acp', sessionId });
    if (connectionStatus.state === 'connected') {
      await refreshAcpSnapshot(sessionId);
    }
  };

  const handleOpenPty = (sessionId: string) => {
    setActiveSession({ kind: 'pty', sessionId });
  };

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

  const transportLabel =
    connectionStatus.state === 'connected' && connectionStatus.activeTransport
      ? t(`transport.${connectionStatus.activeTransport}` as Parameters<typeof t>[0])
      : t('transport.offline');

  return (
    <div className="app-shell" data-testid="mobile-app-shell">
      {/* Top App Header */}
      <header className="top-bar">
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
            className="btn btn--xs btn--ghost"
            onClick={toggleLocale}
            data-testid="header-lang-toggle"
          >
            {t('common.switchLang')}
          </button>
        </div>
      </header>

      {/* Multi-Desktop Host Quick Switcher Popover */}
      {hostMenuOpen && (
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
              setPairSheetOpen(true);
            }}
            data-testid="popover-pair-btn"
          >
            + {t('hosts.pairNew')}
          </button>
        </div>
      )}

      {/* Explicit Three-State Connection Banner (R2) */}
      {activeHost && (
        <ConnectionBanner
          effectiveState={effectiveConnectionState}
          status={connectionStatus}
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
            snapshot={activeAcpSnapshot}
            secretNotices={secretNotices}
            capabilities={capabilities}
            worktreeRefreshToken={worktreeRefreshTokens[activeAcpSnapshot.id] ?? 0}
            onBack={() => setActiveSession(null)}
            onRefreshSnapshot={refreshAcpSnapshot}
            onToast={showToast}
          />
        ) : activePtySession ? (
          <PtySessionView
            session={activePtySession}
            grid={ptyGrids[activePtySession.id] ?? null}
            deviceId={identity?.deviceId ?? null}
            permission={effectivePermission}
            capabilities={capabilities}
            liveOutputChunks={ptyOutputMap[activePtySession.id] ?? []}
            reconnectReplay={ptyReconnectReplays[activePtySession.id] ?? null}
            onGridUpdated={(grid) =>
              setPtyGrids((prev) => ({ ...prev, [grid.session_id]: grid }))
            }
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
            attention={attention}
            secretNotices={secretNotices}
            acpSessions={Object.values(acpSessions)}
            ptySessions={Object.values(ptySessions)}
            unattachedRemoteSessions={unattachedRemote}
            attachingId={attachingId}
            onOpenAcp={(id) => void handleOpenAcp(id)}
            onOpenPty={handleOpenPty}
            onAttachRemote={(entry) => void handleAttachRemote(entry)}
            onOpenQuickLaunch={() => {
              setResumeTarget(null);
              setLaunchSheetOpen(true);
            }}
            onOpenPair={() => setPairSheetOpen(true)}
            onRefresh={() => void loadWorkbench()}
          />
        ) : tab === 'overview' ? (
          <OverviewView
            activeHost={activeHost}
            capabilities={capabilities}
            overview={overview}
            onOverviewLoaded={setOverview}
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
      {!activeSession && (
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
        onClose={() => setPairSheetOpen(false)}
        onPaired={(outcome) => void handlePaired(outcome)}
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
    <MobileI18nProvider>
      <CompanionAppInner />
    </MobileI18nProvider>
  );
}

export default App;

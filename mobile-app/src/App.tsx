import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { acpIsLive } from '@cliora/features/sessions/acpSession';
import { useEdgeSwipeBack } from './hooks/useEdgeSwipeBack';
import { useMobileViewport } from './hooks/useMobileViewport';
import { usePwaInstall } from './hooks/usePwaInstall';
import { useErrorText } from './i18n/errorText';
import { MobileI18nProvider, useMobileI18n, type MobileMessageKey } from './i18n/mobileI18n';
import { useBackHistoryBridge } from './lib/backNavigation';
import { purgeHostLocalData } from './lib/hostLocalCleanup';
import {
  checkPairingOrigin,
  hostSupports,
  consumePendingHashPairing,
  isUnsupportedHostMethodError,
  isWebCompanionRuntime,
  mobileApi,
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
  useHostOfflineCacheAt,
  usePtySessionList,
  useSessionListRevision,
  type AcpHistoryPaginationInput,
} from './lib/mobileSessionStore';
import { buildDesensitizedOsNotification } from './lib/webEngine/engine';
import {
  followMutedSessions,
  isNotificationPreferenceKey,
  mutedSessionIds,
  notificationEnabled,
  notificationKinds,
  notificationPreferencesChanged,
  notificationPreferencesRevision,
  sessionNamesShown,
  subscribeNotificationPreferences,
} from './lib/notificationPreferences';
import {
  loadOfflineHostCache,
  saveOfflineAcpSnapshot,
  saveOfflineWorkbenchSummary,
} from './lib/offlineSessionCache';
import {
  consumeWindowDeepLinkParams,
  consumeWindowLaunchParams,
  registerPwaServiceWorker,
  type PwaSwHandle,
} from './lib/pwaServiceWorker';
import { useScreenWakeLock } from './lib/wakeLock';
import {
  buildPinnedAttentionList,
  classifyConnectionReason,
  DEFAULT_DOCUMENT_TITLE,
  deriveCapabilities,
  formatUnreadDocumentTitle,
  groupAttention,
  isLanOnlyEndpoints,
  newChatRoute,
  parentRoute,
  routeAfterHostSwitch,
  SETTINGS_ROOT,
  shouldAutoConnectOnBootstrap,
  uniqueSecretNotices,
  type ReadingAnchor,
  type ScreenRoute as AppRoute,
} from './models/companionModels';
import {
  buildAllHostsList,
  buildHomeList,
  findNextPendingRow,
  homeSessionTitle,
  type HomeRow,
  type HostAttention,
  type OtherHostInput,
} from './models/homeModel';
import { loadHomeScope, loadLaunchHost, saveHomeScope, saveLaunchHost, type HomeScope } from './models/homeScope';
import { readState } from './models/readState';
import { loadLaunchDraft, saveLaunchDraft } from './models/launcherModels';
import type {
  AcpSessionSnapshot,
  AcpSessionSummary,
  ActiveSessionRoute,
  AttentionItem,
  CompanionEvent,
  ConnectionStatus,
  DeviceIdentitySummary,
  EndpointCandidate,
  HistorySession,
  HostProfileSummary,
  LaunchCatalogPayload,
  LaunchResult,
  LocalNotificationRoute,
  NativeCapabilities,
  PairOutcome,
  ProfileBackupImportResult,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  SessionEndedInfo,
  WorkbenchSnapshotPayload,
  WorkbenchSummaryPayload,
} from './types/companion';
import { ChatScreen } from './components/ChatScreen';
import { SearchScreen, type SearchState } from './components/home/SearchScreen';
import { useHostSummaries } from './components/home/useHostSummaries';
import { HomeScreen, type ComputerNotice, type HomePosition } from './components/HomeScreen';
import { HostSwitcherSheet } from './components/HostSwitcherSheet';
import {
  IconChevronLeft,
  IconPanelRight,
} from './components/Icons';
import { dropRequestMarks } from './models/approvalModel';
import { MobileThemeProvider } from './components/MobileThemeProvider';
import { NewChatSheet, type InitialResumeTarget } from './components/NewChatSheet';
import { OverviewScreen } from './components/OverviewScreen';
import { WideHome } from './components/home/WideHome';
import { PairingSheet } from './components/PairingSheet';
import { SettingsScreen } from './components/SettingsScreen';
import { syncPushPreferences, syncWebPushIfNeeded, tellWorkerSessionNames } from './components/settings/webPush';
import { Toast, type ToastMessage } from './components/Toast';
import styles from './App.module.css';

const TerminalScreen = lazy(() => import('./components/TerminalScreen'));
const ACP_SNAPSHOT_TAIL_LIMIT = 200;
const LAUNCH_CATALOG_TTL_MS = 60_000;
const TOAST_SHORT_MS = 3000;
const TOAST_ACTION_MS = 10_000;
/** Time to read: about 8 Chinese characters or 24 letters a second, after a second to notice it. */
const toastTime = (text: string) => {
  const wide = text.match(/[\u2e80-\uffef]/g)?.length ?? 0;
  return Math.min(15_000, Math.max(TOAST_SHORT_MS, 1000 + wide * 125 + (text.length - wide) * 42));
};

/** How long the home list waits after a change on the desktop: at once for other requests, else calmly. */
const HOME_REFRESH_MS = { request: 350, activity: 4000 };
/**
 * After so many summaries in a row the desktop is busy and will go on speaking. The commands stay on the screen
 * then, while the list is read again and again, `HOME_REFRESH_MS.request` apart.
 */
const BUSY_CHECKS = 3;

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

type ScreenRoute = AppRoute<InitialResumeTarget>;

const isRevoked = (status: ConnectionStatus | null | undefined) =>
  Boolean(status?.reason?.toLowerCase().includes('revoked'));

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const follow = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', follow);
    return () => document.removeEventListener('visibilitychange', follow);
  }, []);
  return visible;
}

const OFFLINE_SNAPSHOT_PERSIST_THROTTLE_MS = 1_000;

function ConnectedChat({
  hostId,
  sessionId,
  loadingLabel,
  onReading,
  ...rest
}: {
  hostId: string | null;
  sessionId: string;
  loadingLabel: string;
  /** The latest content was on the screen. From then on, whatever arrives while the page is open is read too. */
  onReading: (sessionId: string) => void;
} & Omit<React.ComponentProps<typeof ChatScreen>, 'hostId' | 'snapshot' | 'historyPagination' | 'onReachLatest'>) {
  const snapshot = useAcpSessionSnapshot(hostId, sessionId);
  const historyPagination = useAcpHistoryPagination(hostId, sessionId);
  const visible = usePageVisible();
  const [reached, setReached] = useState<string | null>(null);
  const reachLatest = useCallback(() => setReached(sessionId), [sessionId]);
  useEffect(() => {
    if (!hostId || !visible || reached !== sessionId || snapshot?.id !== sessionId
      || !mobileSessionStore.isLiveHydratedSession(hostId, sessionId)) return;
    readState.sessionSeen(hostId, snapshot);
    onReading(sessionId);
  }, [hostId, sessionId, snapshot, visible, reached, onReading]);
  const isRevoked = Boolean(rest.connectionStatus.reason?.toLowerCase().includes('revoked'));
  const offlineCacheAt = rest.offlineCacheAt ?? null;
  const connState = rest.connectionStatus.state;

  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<{ hostId: string; sessionId: string; snapshot: AcpSessionSnapshot } | null>(null);
  const lastSavedRef = useRef<{ hostId: string; sessionId: string; snapshot: AcpSessionSnapshot } | null>(null);
  const stateRef = useRef({ hostId, sessionId, offlineCacheAt, isRevoked });
  stateRef.current = { hostId, sessionId, offlineCacheAt, isRevoked };

  const clearPersistTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const persistIfLive = useCallback((hid: string, sid: string, snap: AcpSessionSnapshot) => {
    if (stateRef.current.hostId === hid && stateRef.current.isRevoked) return;
    if (!mobileSessionStore.isLiveHydratedSession(hid, sid)) return;
    if (
      lastSavedRef.current &&
      lastSavedRef.current.hostId === hid &&
      lastSavedRef.current.sessionId === sid &&
      lastSavedRef.current.snapshot === snap
    ) {
      return;
    }
    if (saveOfflineAcpSnapshot(hid, snap)) {
      lastSavedRef.current = { hostId: hid, sessionId: sid, snapshot: snap };
    }
  }, []);

  const flushPending = useCallback(() => {
    clearPersistTimer();
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (pending) {
      persistIfLive(pending.hostId, pending.sessionId, pending.snapshot);
    }
  }, [clearPersistTimer, persistIfLive]);

  const flushLatestFromStore = useCallback(() => {
    clearPersistTimer();
    const cur = stateRef.current;
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (cur.isRevoked || cur.offlineCacheAt !== null || !cur.hostId) return;
    mobileSessionStore.flushNow();
    const latest = mobileSessionStore.getAcpSession(cur.hostId, cur.sessionId);
    if (latest && latest.id === cur.sessionId) {
      persistIfLive(cur.hostId, cur.sessionId, latest);
    } else if (pending) {
      persistIfLive(pending.hostId, pending.sessionId, pending.snapshot);
    }
  }, [clearPersistTimer, persistIfLive]);

  // Throttle live streamed snapshot updates (e.g. from acp_event) into offline read-only cache.
  useEffect(() => {
    if (isRevoked || offlineCacheAt !== null) {
      clearPersistTimer();
      pendingRef.current = null;
      return;
    }
    if (!hostId || !snapshot || snapshot.id !== sessionId) return;
    if (!mobileSessionStore.isLiveHydratedSession(hostId, sessionId)) return;
    if (
      lastSavedRef.current &&
      lastSavedRef.current.hostId === hostId &&
      lastSavedRef.current.sessionId === sessionId &&
      lastSavedRef.current.snapshot === snapshot
    ) {
      return;
    }

    pendingRef.current = { hostId, sessionId, snapshot };
    if (connState !== 'connected') {
      flushPending();
      return;
    }
    if (timerRef.current === null) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        flushPending();
      }, OFFLINE_SNAPSHOT_PERSIST_THROTTLE_MS);
    }
  }, [hostId, sessionId, snapshot, offlineCacheAt, isRevoked, connState, clearPersistTimer, flushPending]);

  // Flush any pending streamed updates on page background/unload or session switch/unmount.
  useEffect(() => {
    const onHideOrUnload = () => {
      flushLatestFromStore();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushLatestFromStore();
    };
    window.addEventListener('pagehide', onHideOrUnload);
    window.addEventListener('beforeunload', onHideOrUnload);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', onHideOrUnload);
      window.removeEventListener('beforeunload', onHideOrUnload);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      flushPending();
    };
  }, [hostId, sessionId, flushLatestFromStore, flushPending]);

  if (!snapshot) {
    return <div className={styles.loadingScreen} data-toast-room>{loadingLabel}</div>;
  }
  return (
    <ChatScreen
      hostId={hostId}
      snapshot={snapshot}
      historyPagination={historyPagination}
      onReachLatest={reachLatest}
      {...rest}
    />
  );
}

function CompanionAppInner() {
  useMobileViewport();
  useBackHistoryBridge();
  const swipeState = useEdgeSwipeBack();
  const { t, locale } = useMobileI18n();
  const errorText = useErrorText();

  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 390,
  );
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [browserStoragePersisted, setBrowserStoragePersisted] = useState<boolean | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncWidth = () => {
      const next = window.innerWidth;
      setViewportWidth(next);
      if (next < 900) setRailCollapsed(false);
    };
    window.addEventListener('resize', syncWidth);
    window.visualViewport?.addEventListener('resize', syncWidth);
    return () => {
      window.removeEventListener('resize', syncWidth);
      window.visualViewport?.removeEventListener('resize', syncWidth);
    };
  }, []);

  // Request persistent storage silently on startup (R8)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.storage) return;
    let alive = true;
    const ensurePersist = async () => {
      try {
        if (typeof navigator.storage.persisted === 'function') {
          const already = await navigator.storage.persisted();
          if (already) {
            if (alive) setBrowserStoragePersisted(true);
            return;
          }
        }
        if (typeof navigator.storage.persist === 'function') {
          const granted = await navigator.storage.persist();
          if (alive) setBrowserStoragePersisted(Boolean(granted));
          return;
        }
        if (alive) setBrowserStoragePersisted(false);
      } catch {
        if (alive) setBrowserStoragePersisted(null);
      }
    };
    void ensurePersist();
    return () => {
      alive = false;
    };
  }, []);

  const [route, setRoute] = useState<ScreenRoute>({ screen: 'home' });
  /** The search lies over home, so whatever is opened from it leads back to it. */
  const [search, setSearch] = useState<SearchState | null>(null);
  const homePositions = useRef(new Map<string, HomePosition>());
  const pwaInstall = usePwaInstall();
  const [bootstrapping, setBootstrapping] = useState(true);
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
  /** Moves when the texts read for the waiting requests of a desktop may be outdated. See `markAttentionHeard`. */
  const [attentionRevisions, setAttentionRevisions] = useState<Record<string, number>>({});
  /** The desktop whose waiting requests may have been replaced since the last summary. See `doubtRequests`. */
  const [doubtedHost, setDoubtedHost] = useState<string | null>(null);
  /** One opening of the pairing sheet, with the link it was opened with. */
  const [pairLaunch, setPairLaunch] = useState<{ id: number; link: WebHashPairingLaunch | null }>({ id: 0, link: null });
  const [pairingOrigin, setPairingOrigin] = useState<PairingOrigin | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [pwaUpdateAvailable, setPwaUpdateAvailable] = useState(false);
  const [newChatNonce, setNewChatNonce] = useState(0);

  const acpSessions = useAcpSessionList(activeHostId);
  const terminals = usePtySessionList(activeHostId);
  const offlineCacheAt = useHostOfflineCacheAt(activeHostId);
  const [ptyRefresh, setPtyRefresh] = useState(0);

  const pageVisible = usePageVisible();
  const [scope, setScope] = useState<HomeScope>(() => loadHomeScope());
  /** Home lists the sessions of every computer. The one in use changes behind it with what is opened. */
  const allHosts = scope === 'all' && hosts.length > 1;
  const allHostsRef = useRef(allHosts);
  allHostsRef.current = allHosts;
  const changeScope = useCallback((next: HomeScope) => {
    saveHomeScope(next);
    setScope(next);
    setSearch(null);
    allHostsRef.current = next === 'all' && hostsRef.current.length > 1;
  }, []);
  const listRevision = useSessionListRevision();
  const readRevision = useSyncExternalStore(readState.subscribe, readState.getRevision, readState.getRevision);
  /** The conversation in which everything new is seen as it arrives. */
  const [readingId, setReadingId] = useState<string | null>(null);
  /** What each connected desktop says it can do. Missing until it answered. */
  const [featuresByHost, setFeaturesByHost] = useState<Record<string, string[]>>({});
  const askedFeaturesRef = useRef(new Map<string, string>());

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
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const workbenchReqRef = useRef(0);
  const loadingWorkbenchRef = useRef<number | null>(null);
  /** The desktop reported activity while the list was not on the screen. */
  const homeStaleRef = useRef(false);
  const connectingHostsRef = useRef(new Set<string>());
  const catalogCacheRef = useRef(new Map<string, { data: LaunchCatalogPayload; fetchedAt: number }>());
  const catalogRequestRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const pwaSwRef = useRef<PwaSwHandle | null>(null);
  const readingPositionsRef = useRef(new Map<string, number>());
  const readingAnchorsRef = useRef(new Map<string, ReadingAnchor>());
  const splitChangesHosts = useRef(new Set<string>());

  const closeToast = useCallback(() => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);
  const showToast = useCallback((text: string, action?: ToastMessage['action']) => {
    const ms = action ? TOAST_ACTION_MS : toastTime(text);
    setToast({ text, action, lasting: ms > TOAST_SHORT_MS });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), ms);
  }, []);
  /** For pages: a message without an action. */
  const notify = useCallback((text: string) => showToast(text), [showToast]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  /**
   * The desktop spoke about its waiting requests. A new request can look exactly like the one before it (same item,
   * same number). On the desktop in use the sequence of the session tells them apart, so there only a visible change
   * (`changed`) counts here, and `doubtRequests` has the rest. Of another desktop nothing else is known: its texts are
   * read again, and while it speaks all the time, which it does for any activity, once per interval, or they would
   * never be on the screen.
   */
  const heardRef = useRef(new Map<string, { at: number; timer?: number }>());
  const markAttentionHeard = useCallback((hostId: string, changed = true) => {
    const last = heardRef.current.get(hostId);
    const mark = () => {
      window.clearTimeout(heardRef.current.get(hostId)?.timer);
      heardRef.current.set(hostId, { at: Date.now() });
      setAttentionRevisions((prev) => ({ ...prev, [hostId]: (prev[hostId] ?? 0) + 1 }));
    };
    const rest = last ? last.at + HOME_REFRESH_MS.activity - Date.now() : 0;
    if (changed || !last || rest <= 0) mark();
    else last.timer ??= window.setTimeout(mark, rest);
  }, []);
  useEffect(() => () => {
    for (const { timer } of heardRef.current.values()) window.clearTimeout(timer);
  }, []);

  /**
   * The desktop in use spoke while a request waits, and nothing in the list looks different. Either a session was
   * active, or a request was replaced by one that looks the same. Only the summary tells, by the sequence of the
   * session, so until it is here no command is shown. True when the commands are hidden.
   */
  const doubtRef = useRef({ hostId: '', words: 0, since: 0, heardAt: 0, checks: 0, hidden: false });
  const doubtRequests = useCallback((hostId: string): boolean => {
    let doubt = doubtRef.current;
    if (doubt.hostId !== hostId || Date.now() - doubt.heardAt > HOME_REFRESH_MS.activity) {
      doubt = { ...doubt, checks: 0, hidden: doubt.hidden && doubt.hostId === hostId, hostId };
      doubtRef.current = doubt;
    }
    doubt.words += 1;
    doubt.heardAt = Date.now();
    if (doubt.hidden) return true;
    if (doubt.checks >= BUSY_CHECKS) return false;
    doubt.hidden = true;
    doubt.since = doubt.words;
    setDoubtedHost(hostId);
    return true;
  }, []);
  /** A summary that was asked for after `words` is on the screen. A session that moved has its text read again. */
  const settleDoubt = useCallback((hostId: string, words: number) => {
    const doubt = doubtRef.current;
    if (!doubt.hidden || doubt.hostId !== hostId || words < doubt.since) return;
    doubt.checks += 1;
    if (words < doubt.words && doubt.checks < BUSY_CHECKS) return;
    doubt.hidden = false;
    setDoubtedHost(null);
  }, []);
  /** Reads the home list after a delay; set while the events of the desktops are followed. */
  const refreshHomeRef = useRef<(delay: number) => void>(() => undefined);

  /** A link only fills the sheet. Pairing starts when the user has seen the desktop and connects. */
  const openPairing = useCallback((link: WebHashPairingLaunch | null = null) => {
    setPairLaunch((prev) => ({ id: prev.id + 1, link }));
    setPairSheetOpen(true);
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

  const hydrateOfflineCacheIfNeeded = useCallback((hostId: string | null | undefined): boolean => {
    if (!hostId) return false;
    const cached = loadOfflineHostCache(hostId);
    if (!cached) return false;
    return mobileSessionStore.hydrateFromOfflineCache(hostId, cached);
  }, []);

  const handleHostRevokedCleanup = useCallback((hostId: string | null | undefined) => {
    if (!hostId) return;
    // Purge host drafts, diff notes, and offline session snapshots without touching overview cache.
    purgeHostLocalData(hostId, {
      drafts: true,
      diffNotes: true,
      launcher: false,
      notifications: false,
      offlineCache: true,
    });
    mobileSessionStore.deleteHostCache(hostId);
  }, []);

  /** Brings the notification choices to the computer that pushes in the background. */
  const sendPushChoices = useCallback(() => {
    void syncPushPreferences(hostsRef.current, (hostId) =>
      connByHostRef.current[hostId] ?? (hostId === activeHostIdRef.current ? connRef.current : null));
  }, []);
  const runPendingPushResync = useCallback(() => {
    const statusOf = (hostId: string): ConnectionStatus | null =>
      connByHostRef.current[hostId] ?? (hostId === activeHostIdRef.current ? connRef.current : null);
    void syncWebPushIfNeeded(
      hostsRef.current,
      statusOf,
      identityRef.current?.deviceName ?? null,
    ).catch(() => {}).then(sendPushChoices);
  }, [sendPushChoices]);
  const notificationRevision = useSyncExternalStore(subscribeNotificationPreferences, notificationPreferencesRevision);

  const switchHostScopedState = useCallback((nextHostId: string | null) => {
    ++workbenchReqRef.current;
    ++catalogRequestRef.current;
    setHandoffUnavailable(false);
    if (!allHostsRef.current) setSearch(null);
    setRoute(routeAfterHostSwitch);
    setWorktreeRefreshTokens({});
    setWorktreeDiffCounts({});
    let cached = nextHostId ? mobileSessionStore.getHostCache(nextHostId) : null;
    if (nextHostId && (!cached || (!cached.synced && Object.keys(cached.acpSessions).length === 0))) {
      if (hydrateOfflineCacheIfNeeded(nextHostId)) {
        cached = mobileSessionStore.getHostCache(nextHostId);
      }
    }
    if (cached && (cached.synced || cached.offlineCacheAt !== null)) {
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
  }, [hydrateOfflineCacheIfNeeded]);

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

  /** A list of the computer was just stored, a summary or the whole snapshot of an older one. */
  const followMuted = useCallback((hostId: string, sessions: Array<{ id: string; nativeId?: string | null }>) =>
    followMutedSessions(hostId, sessions, mobileSessionStore.getPtySessionList(hostId)), []);
  /** Compares the summary that was just stored with what this phone has read. */
  const noteSummary = useCallback((hostId: string) => {
    const sessions = mobileSessionStore.getAcpSummaries(hostId);
    readState.observe(hostId, sessions, mobileSessionStore.getPtySessionList(hostId));
    followMuted(hostId, sessions.map((session) => ({ id: session.id, nativeId: session.native_id })));
  }, [followMuted]);
  /** A terminal is news only when it ends. */
  const noteTerminal = useCallback((hostId: string, sessionId: string) => {
    const session = mobileSessionStore.getPtySession(hostId, sessionId);
    if (session) readState.observe(hostId, [], [session]);
  }, []);
  useEffect(() => {
    const follow = (event: StorageEvent) => {
      readState.reload(event.key);
      if (isNotificationPreferenceKey(event.key)) notificationPreferencesChanged();
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, []);

  const syncHostAttention = useCallback(async (hostId: string) => {
    try {
      const res = await remoteRpc.attentionList(hostId);
      const items = res.items ?? [];
      const secrets = uniqueSecretNotices(res.secret_notices ?? []);
      markAttentionHeard(hostId);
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
  }, [markAttentionHeard]);

  const refreshLaunchCatalog = useCallback(async (): Promise<LaunchCatalogPayload | null> => {
    const hid = activeHostIdRef.current;
    if (!hid) return null;
    const request = ++catalogRequestRef.current;
    try {
      const data = await remoteRpc.launchCatalog(hid);
      if (request !== catalogRequestRef.current || activeHostIdRef.current !== hid) return null;
      catalogCacheRef.current.set(hid, { data, fetchedAt: Date.now() });
      setLaunchCatalog(data);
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
        saveOfflineAcpSnapshot(hid, snap);
        if ((snap.pending?.length ?? 0) === 0 && snap.state !== 'auth_required') {
          const curItems = attnByHostRef.current[hid] ?? [];
          const filtered = curItems.filter(
            (item) =>
              item.session_id !== snap.id
              || (item.kind !== 'approval' && item.kind !== 'answer'),
          );
          if (filtered.length !== curItems.length) {
            setAttentionByHost((prev) => {
              const next = { ...prev, [hid]: filtered };
              attnByHostRef.current = next;
              return next;
            });
            if (activeHostIdRef.current === hid) {
              setAttention(filtered);
            }
          }
        }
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
          showToast(errorText(err));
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
        if (activeHostIdRef.current === hid) showToast(errorText(err));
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
      loadingWorkbenchRef.current = req;
      const { words } = doubtRef.current;
      const isCurrent = () => req === workbenchReqRef.current && activeHostIdRef.current === hid;
      const failSync = () => {
        if (isCurrent()) {
          hydrateOfflineCacheIfNeeded(hid);
          const hasSessions = mobileSessionStore.getAcpSessionList(hid).length > 0;
          if (!options?.silent || !hasSessions) {
            setSyncState(hasSessions ? 'ready' : 'failed');
          }
        }
        // The desktop may stay silent from now on, and the commands wait for a summary.
        if (isCurrent() && doubtRef.current.hidden && doubtRef.current.hostId === hid) {
          refreshHomeRef.current(HOME_REFRESH_MS.activity);
        }
        return null;
      };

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
        settleDoubt(hid, words);
      };

      try {
        try {
          const summary = await remoteRpc.workbenchSummary(hid);
          if (!isCurrent()) return null;
          if (summary.host_id !== hid || !Array.isArray(summary.acp_sessions)) return failSync();
          const nextAttn = summary.attention ?? [];
          const nextSecrets = uniqueSecretNotices(summary.secret_notices ?? []);
          const { staleSessionIds } = mobileSessionStore.applyWorkbenchSummary(hid, {
            ...summary,
            attention: nextAttn,
            secret_notices: nextSecrets,
          });
          noteSummary(hid);
          saveOfflineWorkbenchSummary(hid, {
            acpSummaries: summary.acp_sessions ?? [],
            ptySessions: summary.pty_sessions ?? [],
            syncedAt: Date.now(),
          });
          dropRequestMarks(hid, new Set(summary.acp_sessions.map(({ id }) => id)));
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
          if (snap.host_id !== hid || !Array.isArray(snap.acp_sessions)) return failSync();
          const nextAttn = snap.attention ?? [];
          const nextSecrets = uniqueSecretNotices(snap.secret_notices ?? []);
          mobileSessionStore.applyWorkbenchSnapshot(hid, {
            ...snap,
            attention: nextAttn,
            secret_notices: nextSecrets,
          });
          followMuted(hid, snap.acp_sessions.map((session) => ({ id: session.id, nativeId: session.nativeSessionId })));
          const snapshotSummaries: AcpSessionSummary[] = (snap.acp_sessions ?? []).map((s) => ({
            id: s.id,
            tool_id: s.toolId,
            project_id: s.projectId ?? null,
            directory: s.directory,
            state: s.state,
            title: s.info?.title ?? null,
            custom_title: s.customTitle ?? null,
            archived: Boolean(s.archived),
            pending_count: s.pending?.length ?? 0,
            timeline_count: s.timeline?.length ?? 0,
            updated_at: s.info?.updatedAt ? Math.floor(Date.parse(s.info.updatedAt) / 1000) || 0 : 0,
            seq: s.seq,
            end_reason: s.endReason || '',
            permission_profile: s.permissionProfile ?? (s.autoApprove ? 'auto_yolo' : 'manual'),
            permission_profile_locked: Boolean(s.permissionProfileLocked),
            has_ssh_owner: s.services?.kind === 'remote',
          }));
          saveOfflineWorkbenchSummary(hid, {
            acpSummaries: snapshotSummaries,
            ptySessions: snap.pty_sessions ?? [],
            syncedAt: Date.now(),
          });
          dropRequestMarks(hid, new Set(snap.acp_sessions.map(({ id }) => id)));
          applyMeta(nextAttn, nextSecrets, snap.unattached_remote_sessions ?? []);
          return snap;
        }
      } catch {
        return failSync();
      } finally {
        if (loadingWorkbenchRef.current === req) loadingWorkbenchRef.current = null;
      }
    },
    [followMuted, hydrateOfflineCacheIfNeeded, noteSummary, refreshAcpSnapshot, settleDoubt],
  );

  /**
   * The list of a computer beside the one in use. Its waiting requests come with `attention_updated` alone: an
   * answer that was on its way meanwhile must not bring back an older state of them.
   */
  const readOtherHost = useCallback(async (hostId: string): Promise<{ full: boolean }> => {
    const wanted = () => hostsRef.current.some((host) => host.hostId === hostId && host.enabled !== false)
      && connByHostRef.current[hostId]?.state === 'connected' && activeHostIdRef.current !== hostId;
    try {
      const summary = await remoteRpc.workbenchSummary(hostId);
      if (!wanted()) return { full: false };
      if (summary.host_id !== hostId || !Array.isArray(summary.acp_sessions)) throw new Error('wrong_summary');
      mobileSessionStore.applyWorkbenchSummary(hostId, summary);
      noteSummary(hostId);
      saveOfflineWorkbenchSummary(hostId, {
        acpSummaries: summary.acp_sessions, ptySessions: summary.pty_sessions ?? [], syncedAt: Date.now(),
      });
      dropRequestMarks(hostId, new Set(summary.acp_sessions.map(({ id }) => id)));
      return { full: false };
    } catch (err) {
      if (!isUnsupportedHostMethodError(err)) throw err;
      const snap = await remoteRpc.workbenchSnapshot(hostId);
      if (!wanted()) return { full: true };
      if (snap.host_id !== hostId || !Array.isArray(snap.acp_sessions)) throw new Error('wrong_summary');
      mobileSessionStore.applyWorkbenchSnapshot(hostId, snap);
      followMuted(hostId, snap.acp_sessions.map((session) => ({ id: session.id, nativeId: session.nativeSessionId })));
      return { full: true };
    }
  }, [followMuted, noteSummary]);
  const homeVisible = pageVisible && !bootstrapping
    && (route.screen === 'home' || (viewportWidth >= 900 && !railCollapsed));
  const connectedOthers = useMemo(() => hosts.filter((host) => host.hostId !== activeHostId && host.enabled !== false
    && connectionStatusByHost[host.hostId]?.state === 'connected').map((host) => host.hostId),
  [hosts, activeHostId, connectionStatusByHost]);
  const { request: readOther, failed: failedOthers } = useHostSummaries(
    connectedOthers, allHosts && homeVisible, readOtherHost,
  );

  // What is known of the other computers from before, until they answer and while they are away.
  useEffect(() => {
    if (!allHosts) return;
    for (const { hostId, enabled } of hosts) {
      const cache = mobileSessionStore.getHostCache(hostId);
      if (hostId === activeHostId || enabled === false || isRevoked(connectionStatusByHost[hostId])
        || cache?.synced || cache?.offlineCacheAt) continue;
      hydrateOfflineCacheIfNeeded(hostId);
    }
  }, [allHosts, hosts, activeHostId, connectionStatusByHost, hydrateOfflineCacheIfNeeded]);

  // An older desktop names no features, and what it cannot do is not offered.
  useEffect(() => {
    for (const hostId of [
      ...(activeHostId && connectionStatus.hostId === activeHostId && connectionStatus.state === 'connected' ? [activeHostId] : []),
      ...(allHosts ? connectedOthers : []),
    ]) {
      const status = hostId === activeHostId ? connectionStatus : connectionStatusByHost[hostId];
      const binding = status?.sessionBindingId ?? 'connected';
      if (askedFeaturesRef.current.get(hostId) === binding) continue;
      askedFeaturesRef.current.set(hostId, binding);
      remoteRpc.hostStatus(hostId).then(
        (answer) => setFeaturesByHost((prev) => ({ ...prev, [hostId]: answer.features ?? [] })),
        () => {
          // Asked again with the next change of the connection.
          if (askedFeaturesRef.current.get(hostId) === binding) askedFeaturesRef.current.delete(hostId);
        },
      );
    }
  }, [activeHostId, allHosts, connectedOthers, connectionStatus, connectionStatusByHost]);

  // A desktop can accept connections before its workbench has restored conversations.
  // Recheck an empty list a bounded number of times, without polling idle hosts forever.
  useEffect(() => {
    if (!activeHostId || connectionStatus.hostId !== activeHostId || connectionStatus.state !== 'connected'
      || syncState !== 'ready' || acpSessions.length !== 0 || route.screen !== 'home') return;
    const timers = [1000, 4000].map((delay) => window.setTimeout(() => {
      if (activeHostIdRef.current === activeHostId && connRef.current.state === 'connected'
        && loadingWorkbenchRef.current !== workbenchReqRef.current
        && !mobileSessionStore.getAcpSessionList(activeHostId).length) {
        void loadWorkbench({ silent: true });
      }
    }, delay));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [activeHostId, connectionStatus.hostId, connectionStatus.sessionBindingId, connectionStatus.state,
    syncState, acpSessions.length, route.screen, loadWorkbench]);

  useEffect(() => {
    if (route.screen !== 'home' || !homeStaleRef.current || connRef.current.state !== 'connected') return;
    homeStaleRef.current = false;
    // Something moved while the list was away, and what exactly comes with the summary only.
    if (activeHostIdRef.current) markAttentionHeard(activeHostIdRef.current);
    void loadWorkbench({ silent: true });
  }, [route.screen, loadWorkbench, markAttentionHeard]);

  const refreshConversations = useCallback(() => {
    setSyncState('pending');
    void loadWorkbench();
  }, [loadWorkbench]);

  const openTargetSession = useCallback(
    async (
      target: ActiveSessionRoute | null | undefined,
      snap?: WorkbenchSummaryPayload | WorkbenchSnapshotPayload | null,
    ) => {
      if (!target?.sessionId) return;
      if (target.kind === 'pty') {
        const available = snap?.pty_sessions?.some((s) => s.id === target.sessionId);
        setHandoffUnavailable(!available);
        if (available) setRoute({ screen: 'pty', sessionId: target.sessionId });
        return;
      }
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
      const nextStatus = cached ?? {
        ...DEFAULT_CONNECTION_STATUS, hostId, hostName: host?.hostName, state: 'reconnecting' as const,
      };
      setConnectionStatus(nextStatus);
      connRef.current = nextStatus;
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
        if (status.reason?.toLowerCase().includes('revoked')) {
          handleHostRevokedCleanup(hostId);
        }
        if (enabled && status.state === 'connected') {
          const snapshot = await loadWorkbench({ silent: hasCache });
          return { status, snapshot };
        }
        return { status, snapshot: null };
      } catch (err) {
        if (activeHostIdRef.current === hostId) {
          setSyncState('failed');
          showToast(errorText(err));
        }
        return { status: null, snapshot: null };
      }
    },
    [handleHostRevokedCleanup, loadWorkbench, showToast, switchHostScopedState, updateHostConnectionStatus],
  );

  /** For the person who picks one computer: home shows that one, connected or not. */
  const chooseHost = useCallback((hostId: string) => {
    changeScope('current');
    if (hostId !== activeHostIdRef.current) void handleSelectHost(hostId);
  }, [changeScope, handleSelectHost]);

  /**
   * Makes a computer the one in use to open something on it. Only when it answers: otherwise everything stays as
   * it is and a message says why.
   */
  const openingRef = useRef(0);
  const reachHost = useCallback(async (hostId: string): Promise<boolean> => {
    const before = activeHostIdRef.current;
    if (hostId === before) return true;
    const host = hostsRef.current.find((item) => item.hostId === hostId);
    if (!host) {
      showToast(t('notif.hostNotFound'));
      return false;
    }
    const opening = ++openingRef.current;
    const from = routeRef.current;
    const refuse = (reason: string) => {
      showToast(t('home.openFailed', { name: host.hostName, reason }));
      return false;
    };
    const reasonOf = (status: ConnectionStatus | null) => {
      const { code } = classifyConnectionReason(status?.reason, {
        routeAttempts: status?.routeAttempts, lanOnly: isLanOnlyEndpoints(host.endpoints),
      });
      return t(code === 'revoked' ? 'home.revoked' : code === 'unknown' || code === 'host_offline'
        ? 'conn.host_offline.title' : `conn.reason.${code}` as MobileMessageKey);
    };
    if (host.enabled === false) return refuse(t('home.disabled'));
    if (connByHostRef.current[hostId]?.state !== 'connected') {
      showToast(t('home.connecting', { name: host.hostName }));
      let status: ConnectionStatus | null = null;
      let problem: string | null = null;
      try {
        status = await mobileApi.connect(hostId);
        updateHostConnectionStatus(status);
        if (isRevoked(status)) handleHostRevokedCleanup(hostId);
      } catch (err) {
        problem = errorText(err);
      }
      // Meanwhile the person went elsewhere.
      if (opening !== openingRef.current || activeHostIdRef.current !== before || routeRef.current !== from) return false;
      if (status?.state !== 'connected') return refuse(problem ?? reasonOf(status));
      closeToast();
    }
    const { status } = await handleSelectHost(hostId);
    if (activeHostIdRef.current !== hostId) return false;
    if (status?.state === 'connected') return true;
    if (before && hostsRef.current.some((item) => item.hostId === before)) void handleSelectHost(before);
    return refuse(reasonOf(status));
  }, [closeToast, errorText, handleHostRevokedCleanup, handleSelectHost, showToast, t, updateHostConnectionStatus]);

  const navigateFromNotification = useCallback(
    async (notif: LocalNotificationRoute) => {
      const targetHostId = notif.hostId?.trim() || activeHostIdRef.current || '';
      if (!targetHostId) return;
      if (targetHostId !== activeHostIdRef.current) {
        if (!hostsRef.current.some((h) => h.hostId === targetHostId)) {
          showToast(t('notif.hostNotFound'));
          return;
        }
        // At the start of the app no computer is in use yet, and there is nothing to stay with.
        if (activeHostIdRef.current === null) await handleSelectHost(targetHostId);
        else if (!(await reachHost(targetHostId))) return;
      }
      if (activeHostIdRef.current !== targetHostId) return;
      // An older desktop does not say what the session is.
      const isTerminal = notif.sessionKind === 'pty'
        || Boolean(mobileSessionStore.getPtySession(targetHostId, notif.sessionId));
      if (notif.sessionId && isTerminal) {
        setRoute({ screen: 'pty', sessionId: notif.sessionId });
      } else if (notif.sessionId && notif.sessionKind !== 'secret_prompt') {
        setRoute({ screen: 'chat', sessionId: notif.sessionId });
        await refreshAcpSnapshot(notif.sessionId, true);
      } else {
        setRoute({ screen: 'home' });
      }
    },
    [handleSelectHost, reachHost, refreshAcpSnapshot, showToast, t],
  );

  const navNotifRef = useRef(navigateFromNotification);
  navNotifRef.current = navigateFromNotification;

  const syncNotificationContext = useCallback(async () => {
    const current = routeRef.current;
    const focused = (current.screen === 'chat' || current.screen === 'pty')
      && document.visibilityState === 'visible' && document.hasFocus();
    await mobileApi.setNotificationContext({
      mutedByHost: Object.fromEntries(hostsRef.current.map(({ hostId }) => [
        hostId, notificationKinds.filter((kind) => !notificationEnabled(hostId, kind)),
      ])),
      mutedSessionsByHost: Object.fromEntries(hostsRef.current.map(({ hostId }) => [hostId, mutedSessionIds(hostId)])),
      showSessionNames: sessionNamesShown(),
      focusedHostId: focused ? activeHostIdRef.current : null,
      focusedSessionId: focused ? current.sessionId : null,
      locale: localeRef.current,
    });
  }, []);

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
        // Restore muted categories before any automatic connections can deliver events.
        await syncNotificationContext().catch(() => {});
        if (cancelled) return;

        if (allStatuses && typeof allStatuses === 'object') {
          setConnectionStatusByHost(allStatuses);
          connByHostRef.current = allStatuses;
        } else if (conn.hostId) {
          const seeded = { [conn.hostId]: conn };
          setConnectionStatusByHost(seeded);
          connByHostRef.current = seeded;
        }

        const pendingHash = consumePendingHashPairing();
        if (pendingHash) openPairing(pendingHash);

        const pendingLaunch = consumeWindowLaunchParams();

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
        if (initialHostId && pendingLaunch?.shareText) {
          const existingDraft = loadLaunchDraft(initialHostId);
          const mergedText = existingDraft.text.trim()
            ? `${existingDraft.text.trimEnd()}\n\n${pendingLaunch.shareText}`
            : pendingLaunch.shareText;
          saveLaunchDraft(initialHostId, { ...existingDraft, text: mergedText });
          setNewChatNonce((n) => n + 1);
        }
        setActiveHostId(initialHostId);
        activeHostIdRef.current = initialHostId;
        const initialHost = initialHostId
          ? hostList.hosts.find((h) => h.hostId === initialHostId) ?? null
          : null;
        const initialEnabled = initialHost?.enabled !== false;

        if (initialHostId && !conn.reason?.toLowerCase().includes('revoked')) {
          hydrateOfflineCacheIfNeeded(initialHostId);
        }

        if (initialHostId && pendingLaunch) {
          if (pendingLaunch.shareText) {
            setRoute({ screen: 'newChat', from: { screen: 'home' }, resume: null });
            showToast(t('home.shareFilled'));
          } else if (pendingLaunch.action === 'new') {
            setRoute({ screen: 'newChat', from: { screen: 'home' }, resume: null });
          } else if (pendingLaunch.action === 'search') {
            setSearch({ query: '', toolId: 'all' });
            setRoute({ screen: 'home' });
          }
        }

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
        if (initialHostId && effectiveConn.reason?.toLowerCase().includes('revoked')) {
          handleHostRevokedCleanup(initialHostId);
        }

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
                if (st.reason?.toLowerCase().includes('revoked')) {
                  handleHostRevokedCleanup(hid);
                } else if (hid !== activeHostIdRef.current && st.state === 'connected') {
                  void syncHostAttention(hid);
                }
              }
              runPendingPushResync();
            })
            .catch(() => {});
        }

        if (initialHostId && initialEnabled && effectiveConn.state === 'connected') {
          await loadWorkbench();
        } else if (initialHostId && !effectiveConn.reason?.toLowerCase().includes('revoked')) {
          if (hydrateOfflineCacheIfNeeded(initialHostId)) {
            setSyncState('ready');
          }
        }
        runPendingPushResync();
      } finally {
        if (!cancelled) setBootstrapping(false);
      }
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [
    handleHostRevokedCleanup,
    hydrateOfflineCacheIfNeeded,
    loadWorkbench,
    openPairing,
    runPendingPushResync,
    showToast,
    syncHostAttention,
    syncNotificationContext,
    t,
    updateHostConnectionStatus,
  ]);

  // Hash pairing runtime listener
  useEffect(() => {
    const onHash = () => {
      const pending = consumePendingHashPairing();
      if (pending) openPairing(pending);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [openPairing]);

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
            if (status.reason?.toLowerCase().includes('revoked')) {
              handleHostRevokedCleanup(hid);
            }
            if (status.state === 'connected') void loadWorkbench({ silent });
            runPendingPushResync();
          })
          .catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [handleHostRevokedCleanup, loadWorkbench, runPendingPushResync, updateHostConnectionStatus]);

  // Companion live event subscription
  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let alive = true;
    let missingSessionTimer: number | undefined;
    let missingSessionHost: string | undefined;
    // Deltas are buffered until a session has a snapshot. Ask for its list entry
    // as well, otherwise a conversation created on the desktop can stay invisible.
    const reconcileUnknownSession = (hostId: string, sessionId?: string) => {
      const missing = () => sessionId
        ? !mobileSessionStore.getAcpSession(hostId, sessionId)
        : mobileSessionStore.getAcpSessionList(hostId).length === 0;
      if (!missing()) return;
      if (missingSessionTimer !== undefined && missingSessionHost === hostId) return;
      window.clearTimeout(missingSessionTimer);
      missingSessionHost = hostId;
      missingSessionTimer = window.setTimeout(() => {
        missingSessionTimer = undefined;
        if (!alive || activeHostIdRef.current !== hostId || connRef.current.hostId !== hostId
          || connRef.current.state !== 'connected' || !missing()) return;
        if (loadingWorkbenchRef.current === workbenchReqRef.current) {
          reconcileUnknownSession(hostId, sessionId);
          return;
        }
        void loadWorkbench({ silent: mobileSessionStore.hasHostCache(hostId) });
      }, 350);
    };

    // The desktop says that something moved, not what: states, times and requests come with the summary.
    let homeTimer: number | undefined;
    let homeDue = Infinity;
    const refreshHome = (delay: number) => {
      const due = Date.now() + delay;
      if (due >= homeDue) return;
      homeDue = due;
      window.clearTimeout(homeTimer);
      homeTimer = window.setTimeout(() => {
        homeDue = Infinity;
        if (!alive || connRef.current.state !== 'connected' || document.visibilityState !== 'visible') return;
        if (routeRef.current.screen !== 'home' && window.innerWidth < 900) homeStaleRef.current = true;
        else if (loadingWorkbenchRef.current === workbenchReqRef.current) refreshHome(Math.max(delay, 50));
        else void loadWorkbench({ silent: true });
      }, delay);
    };
    refreshHomeRef.current = refreshHome;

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
            if (next.reason?.toLowerCase().includes('revoked')) {
              handleHostRevokedCleanup(next.hostId);
            }
          }
          const matchedHost = next.hostId
            ? hostsRef.current.find((h) => h.hostId === next.hostId) ?? null
            : null;
          const enabled = matchedHost?.enabled !== false;
          if (next.hostId && activeHostIdRef.current && next.hostId !== activeHostIdRef.current) {
            if (next.state === 'connected' && enabled) {
              void syncHostAttention(next.hostId);
              runPendingPushResync();
            }
            break;
          }
          updateHostConnectionStatus(next);
          if (next.hostId && next.hostId === activeHostIdRef.current && next.state === 'connected' && enabled) {
            void loadWorkbench();
            runPendingPushResync();
          } else if (next.hostId && next.hostId === activeHostIdRef.current && next.state === 'host_offline' && !next.reason?.toLowerCase().includes('revoked')) {
            if (hydrateOfflineCacheIfNeeded(next.hostId)) {
              setSyncState('ready');
            }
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
          markAttentionHeard(hid);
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
          mobileSessionStore.setPtyReconnectReplays(hid, event.payload.result.pty_replays ?? []);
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
          if (ev.event === 'pty_created' || ev.event === 'pty_state') {
            mobileSessionStore.upsertPtySession(hid, ev.data.session);
            noteTerminal(hid, ev.data.session.id);
            break;
          }
          if (ev.event === 'pty_output') {
            mobileSessionStore.queuePtyOutput(hid, ev.data.session_id, ev.data.offset, ev.data.data_base64);
            break;
          }
          if (ev.event === 'pty_exit') {
            mobileSessionStore.markPtyExited(hid, ev.data.session_id, ev.data.exit_code);
            noteTerminal(hid, ev.data.session_id);
            break;
          }
          if (ev.event === 'pty_grid_changed') {
            mobileSessionStore.setPtyGrid(hid, ev.data);
            const current = routeRef.current;
            if (isActive && current.screen === 'pty' && current.sessionId === ev.data.session_id) {
              setPtyRefresh((n) => n + 1);
            }
            break;
          }
          if (ev.event === 'attention_updated') {
            const items = ev.data.items ?? [];
            const listed = (list: AttentionItem[] = []) =>
              list.map((item) => `${item.item_id}:${item.pending_count}`).sort().join();
            const requests = (list: AttentionItem[] = []) =>
              listed(list.filter((item) => item.kind === 'approval' || item.kind === 'answer'));
            const before = attnByHostRef.current[hid];
            const changed = listed(items) !== listed(before);
            const asked = requests(items) !== requests(before);
            if (!isActive || asked) markAttentionHeard(hid, asked);
            if (!isActive) readOther(hid);
            // Home receives lightweight activity even when desktop focus filtering
            // omits all ACP events. An empty attention list may still signal a new chat.
            if (isActive) {
              const unknown = items.find((item) => item.session_kind === 'acp' && item.session_id
                && !mobileSessionStore.getAcpSession(hid, item.session_id));
              reconcileUnknownSession(hid, unknown?.session_id ?? undefined);
              refreshHome(changed ? HOME_REFRESH_MS.request
                : !requests(items) ? HOME_REFRESH_MS.activity
                  : doubtRequests(hid) ? 0 : HOME_REFRESH_MS.request);
            }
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
            if (isActive) reconcileUnknownSession(hid, ev.data.session_id);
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
            if (ev.data.reason?.toLowerCase().includes('revoked')) {
              handleHostRevokedCleanup(hid);
            }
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
            reconcileUnknownSession(hid, ev.data.session_id);
          } else if (ev.event === 'stream_lagged') {
            const current = routeRef.current;
            if (current.screen === 'pty' && (!ev.data.session_id || current.sessionId === ev.data.session_id)) {
              setPtyRefresh((n) => n + 1);
            } else if (ev.data.session_id && !mobileSessionStore.getPtySession(hid, ev.data.session_id)) {
              void refreshAcpSnapshot(ev.data.session_id, false);
            } else void loadWorkbench({ silent: true });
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
      window.clearTimeout(missingSessionTimer);
      window.clearTimeout(homeTimer);
      cleanup?.();
    };
  }, [
    clearHostAttention,
    doubtRequests,
    handleHostRevokedCleanup,
    hydrateOfflineCacheIfNeeded,
    loadWorkbench,
    markAttentionHeard,
    noteTerminal,
    readOther,
    refreshAcpSnapshot,
    runPendingPushResync,
    switchHostScopedState,
    syncHostAttention,
    updateHostConnectionStatus,
  ]);

  // Notifications & PWA Service Worker
  useEffect(() => {
    let cleanupNotif: (() => void) | null = null;
    let cleanupAction: (() => void) | null = null;
    let alive = true;

    subscribeLocalNotifications((payload) => {
      if (!alive) return;
      if (!notificationEnabled(payload.hostId, payload.kind)) return;
      const { body } = buildDesensitizedOsNotification(null, payload.kind, payload.locale ?? localeRef.current, payload.sessionName);
      showToast(payload.hostName ? `${payload.hostName} · ${body}` : body);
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
      onPushSubscriptionChanged: () => {
        if (alive) runPendingPushResync();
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
  }, [runPendingPushResync, showToast]);

  useEffect(() => {
    if (bootstrapping) return;
    const refresh = () => { void syncNotificationContext().catch(() => {}); };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('blur', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('blur', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [activeHostId, bootstrapping, hosts, locale, notificationRevision, route, syncNotificationContext]);

  // After a new connection `runPendingPushResync` does it.
  useEffect(() => {
    if (bootstrapping) return;
    void tellWorkerSessionNames();
    sendPushChoices();
  }, [bootstrapping, notificationRevision, sendPushChoices]);

  // Focus session reporting for stream filtering
  useEffect(() => {
    // TerminalScreen waits for focus acknowledgement before requesting replay.
    if (route.screen === 'pty') return;
    const focused = route.screen === 'chat' ? route.sessionId : null;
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

  const otherHostsAttention = useMemo<HostAttention[]>(() => {
    const list: HostAttention[] = [];
    for (const host of hosts) {
      if (host.hostId === activeHostId || host.enabled === false) continue;
      const st = connectionStatusByHost[host.hostId];
      if (!st || st.state !== 'connected') continue;
      const muted = new Set(mutedSessionIds(host.hostId));
      const grouped = groupAttention(
        buildPinnedAttentionList(
          attentionByHost[host.hostId] ?? [],
          secretNoticesByHost[host.hostId] ?? [],
          'local',
        ),
      );
      for (const item of grouped) {
        list.push({ hostId: host.hostId, hostName: host.hostName, item, revision: attentionRevisions[host.hostId] ?? 0, muted });
      }
    }
    return list;
    // `notificationRevision` stands for the muted sessions.
  }, [hosts, activeHostId, connectionStatusByHost, attentionByHost, secretNoticesByHost, attentionRevisions, notificationRevision]);

  const totalPending = Object.values(attentionCountByHost).reduce((a, b) => a + b, 0);
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = formatUnreadDocumentTitle(totalPending, DEFAULT_DOCUMENT_TITLE);
    }
    if (typeof navigator !== 'undefined') {
      const nav = navigator as Navigator & {
        setAppBadge?: (count?: number) => Promise<void>;
        clearAppBadge?: () => Promise<void>;
      };
      if (totalPending > 0 && typeof nav.setAppBadge === 'function') {
        void Promise.resolve(nav.setAppBadge(totalPending)).catch(() => {});
      } else if (totalPending === 0 && typeof nav.clearAppBadge === 'function') {
        void Promise.resolve(nav.clearAppBadge()).catch(() => {});
      }
    }
  }, [totalPending]);

  // Lifted home list for HomeScreen + cross-session/cross-host pending approval flow (R5)
  const activeHostLive = !activeHostDisabled
    && connectionStatus.state !== 'host_offline'
    && !(connectionStatus.reason && connectionStatus.reason.toLowerCase().includes('revoked'));
  const activeHostRevision = (activeHostId && attentionRevisions[activeHostId]) || 0;
  const openAcpId = route.screen === 'chat' && readingId === route.sessionId ? route.sessionId : null;
  const tellsNews = useCallback((hostId: string) => {
    const features = featuresByHost[hostId];
    return features ? hostSupports({ features }, 'reply_marker') : readState.knowsMarkers(hostId);
  }, [featuresByHost]);
  /** Undefined until the computer answered. */
  const takesFiles = (hostId: string | null) => {
    const features = hostId ? featuresByHost[hostId] : undefined;
    return features && hostSupports({ features }, 'attachment_upload');
  };
  const unreadOn = useCallback((hostId: string) => {
    if (!tellsNews(hostId)) return undefined;
    const unread = readState.unreadOf(hostId);
    const open = hostId === activeHostId && openAcpId && `acp|${openAcpId}`;
    return open && unread.has(open) ? new Set([...unread].filter((key) => key !== open)) : unread;
    // `readRevision` stands for the contents of `readState`.
  }, [tellsNews, activeHostId, openAcpId, readRevision]);
  const activeList = useMemo(
    () => ({
      sessions: acpSessions,
      terminals,
      adapterCatalog: launchCatalog?.adapters,
      hasBeginning: (id: string) => mobileSessionStore.isLiveHydratedSession(activeHostId, id)
        && !mobileSessionStore.getAcpHistoryPagination(activeHostId, id).hasMoreHistory,
      attention: activeHostLive ? groupAttention(buildPinnedAttentionList(attention, secretNotices, 'local')) : [],
      otherHosts: otherHostsAttention,
      live: activeHostLive,
      activity: mobileSessionStore.getAcpActivity(activeHostId),
      versions: mobileSessionStore.getAcpVersions(activeHostId),
      revision: activeHostRevision,
      unread: activeHostId ? unreadOn(activeHostId) : undefined,
      muted: new Set(activeHostId ? mutedSessionIds(activeHostId) : []),
    }),
    // `notificationRevision` stands for the muted sessions.
    [acpSessions, terminals, attention, secretNotices, otherHostsAttention, activeHostLive, activeHostId, activeHostRevision, launchCatalog?.adapters, unreadOn, notificationRevision],
  );
  const activeGone = activeHostDisabled || isRevoked(connectionStatus);
  const statusOf = useCallback((hostId: string) => (hostId === activeHostId
    ? connectionStatus : connectionStatusByHost[hostId] ?? null), [activeHostId, connectionStatus, connectionStatusByHost]);
  /** Two computers may have the same name. */
  const labelOf = useCallback((host: HostProfileSummary) => (
    hosts.filter((item) => item.hostName.trim().toLowerCase() === host.hostName.trim().toLowerCase()).length > 1
      ? `${host.hostName} ${host.hostFingerprint.slice(-4)}` : host.hostName), [hosts]);
  const homeList = useMemo(() => {
    if (!allHosts) return buildHomeList(activeList);
    const others = hosts.flatMap<OtherHostInput>((host) => {
      const { hostId } = host;
      const status = statusOf(hostId);
      const cache = mobileSessionStore.getHostCache(hostId);
      if (hostId === activeHostId || host.enabled === false || isRevoked(status)) return [];
      const live = status?.state === 'connected' || (status?.state === 'reconnecting' && Boolean(cache?.synced));
      return [{
        hostId,
        hostName: labelOf(host),
        sessions: mobileSessionStore.getAcpSessionList(hostId),
        terminals: mobileSessionStore.getPtySessionList(hostId),
        adapterCatalog: catalogCacheRef.current.get(hostId)?.data.adapters ?? launchCatalog?.adapters,
        attention: live ? groupAttention(buildPinnedAttentionList(
          attentionByHost[hostId] ?? [], secretNoticesByHost[hostId] ?? [], 'local',
        )) : [],
        live,
        activity: mobileSessionStore.getAcpActivity(hostId),
        revision: attentionRevisions[hostId] ?? 0,
        unread: unreadOn(hostId),
        muted: new Set(mutedSessionIds(hostId)),
      }];
    });
    return buildAllHostsList(
      activeHost && !activeGone ? { hostName: labelOf(activeHost), input: { ...activeList, otherHosts: [] } } : null,
      others,
    );
    // `listRevision` stands for the lists of the other computers.
  }, [allHosts, activeList, activeHost, activeHostId, activeGone, hosts, statusOf, labelOf, launchCatalog?.adapters,
    attentionByHost, secretNoticesByHost, attentionRevisions, unreadOn, listRevision, notificationRevision]);

  /** What the page says about the computers while it lists all of them. */
  const allComputers = useMemo(() => {
    if (!allHosts) return null;
    const enabled = hosts.filter((host) => host.enabled !== false);
    const connected = enabled.filter((host) => statusOf(host.hostId)?.state === 'connected');
    const readOnly = (host: HostProfileSummary) => (statusOf(host.hostId)?.permission ?? host.permission) === 'readonly';
    const notices = hosts.flatMap<ComputerNotice>((host) => {
      const { hostId } = host;
      const status = statusOf(hostId);
      const failed = hostId === activeHostId ? syncState === 'failed' : failedOthers.has(hostId);
      const state = host.enabled === false ? (enabled.length ? null : 'disabled')
        : isRevoked(status) ? 'revoked'
          : status?.state === 'reconnecting' ? 'reconnecting'
            : status?.state !== 'connected' ? 'offline' : failed ? 'failed' : null;
      if (!state) return [];
      const at = mobileSessionStore.getHostOfflineCacheAt(hostId) ?? mobileSessionStore.getLastSyncAt(hostId);
      return [{ hostId, name: labelOf(host), state, at }];
    });
    return {
      online: connected.length > 0,
      loading: connected.some((host) => !mobileSessionStore.hasHostCache(host.hostId)
        && !notices.some((notice) => notice.hostId === host.hostId)),
      notices,
      canStart: connected.some((host) => !readOnly(host)),
      readOnly: connected.length > 0 && connected.every(readOnly),
    };
  }, [allHosts, hosts, statusOf, labelOf, activeHostId, syncState, failedOthers, listRevision]);

  const listedHosts = allHosts ? hosts.map((host) => host.hostId) : activeHostId ? [activeHostId] : [];
  const markAllRead = listedHosts.some(tellsNews) ? () => listedHosts.forEach((id) => readState.markAllRead(id)) : null;

  // The end of a terminal that is on the screen has been seen.
  const openTerminal = route.screen === 'pty' ? terminals.find((item) => item.id === route.sessionId) : undefined;
  const terminalEnded = openTerminal && !openTerminal.running ? openTerminal.id : null;
  useEffect(() => {
    if (activeHostId && terminalEnded && pageVisible) readState.terminalSeen(activeHostId, terminalEnded);
  }, [activeHostId, terminalEnded, pageVisible, readRevision]);

  const nextPending = useMemo(
    () => (route.screen === 'chat'
      ? findNextPendingRow(homeList.needsYou, activeHostId, route.sessionId)
      : null),
    [route, homeList.needsYou, activeHostId],
  );

  // Optional Screen Wake Lock while a session is actively running or a terminal is open (R8)
  const wakeLockActive = useMemo(() => {
    if (connectionStatus.state !== 'connected' || activeHostDisabled) return false;
    if (route.screen === 'pty') return true;
    if (route.screen === 'chat' && openSessionMeta) {
      return openSessionMeta.state === 'running'
        || openSessionMeta.state === 'starting'
        || openSessionMeta.state === 'stopping';
    }
    return acpSessions.some((s) => s.state === 'running' || s.state === 'starting');
  }, [connectionStatus.state, activeHostDisabled, route.screen, openSessionMeta, acpSessions]);
  useScreenWakeLock(wakeLockActive);

  // Host actions
  const handleConnectHost = useCallback(
    async (hostId?: string | null) => {
      const hid = hostId ?? activeHostIdRef.current;
      if (!hid || connectingHostsRef.current.has(hid)) return;
      connectingHostsRef.current.add(hid);
      try {
        const status = await mobileApi.connect(hid);
        updateHostConnectionStatus(status);
        if (status.reason?.toLowerCase().includes('revoked')) {
          handleHostRevokedCleanup(hid);
        }
        if (status.state === 'connected') {
          if (activeHostIdRef.current === hid) await loadWorkbench();
          else await syncHostAttention(hid);
        }
      } catch (err) {
        if (activeHostIdRef.current === hid) showToast(errorText(err));
      } finally {
        connectingHostsRef.current.delete(hid);
      }
    },
    [handleHostRevokedCleanup, loadWorkbench, showToast, syncHostAttention, updateHostConnectionStatus],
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
      try {
        const list = await mobileApi.removeHost(hostId);
        mobileSessionStore.deleteHostCache(hostId);
        purgeHostLocalData(hostId);
        catalogCacheRef.current.delete(hostId);
        askedFeaturesRef.current.delete(hostId);
        dropRequestMarks(hostId);
        window.clearTimeout(heardRef.current.get(hostId)?.timer);
        heardRef.current.delete(hostId);
        setHosts(list.hosts);
        hostsRef.current = list.hosts;
        // What counts is the host in use now, not when the removal began: another one may have been opened
        // meanwhile, for example by a notification, and its screen stays.
        if (list.hosts.some((h) => h.hostId === activeHostIdRef.current)) return;
        const next = list.activeHostId ?? list.hosts[0]?.hostId ?? null;
        if (next) {
          void handleSelectHost(next);
          return;
        }
        setActiveHostId(null);
        activeHostIdRef.current = null;
        switchHostScopedState(null);
        updateHostConnectionStatus(DEFAULT_CONNECTION_STATUS);
      } catch (err) {
        showToast(errorText(err));
      }
    },
    [handleSelectHost, showToast, switchHostScopedState, updateHostConnectionStatus],
  );

  const handlePaired = async (outcome: PairOutcome, targetRoute?: ActiveSessionRoute | null) => {
    setPairSheetOpen(false);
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

  const handleOpenRow = useCallback(
    async (row: HomeRow) => {
      if (row.otherHost && !(await reachHost(row.otherHost.hostId))) return;
      if (row.kind === 'pty') setRoute({ screen: 'pty', sessionId: row.sessionId });
      else await handleOpenSession(row.sessionId);
    },
    [reachHost, handleOpenSession],
  );

  const goBack = useCallback(() => setRoute(parentRoute), []);
  const openNewChat = useCallback((resume: InitialResumeTarget | null = null) => {
    setRoute((current) => newChatRoute(current, resume));
  }, []);
  /** From the list of all computers a session starts where the last one did, and the page offers the others. */
  const openNewChatFromHome = () => {
    if (allHosts) {
      const usable = hosts.filter((host) => host.enabled !== false && !isRevoked(statusOf(host.hostId)));
      const connected = usable.filter((host) => statusOf(host.hostId)?.state === 'connected'
        && (statusOf(host.hostId)?.permission ?? host.permission) !== 'readonly');
      const last = loadLaunchHost();
      const target = usable.find((host) => host.hostId === last)
        ?? connected.find((host) => host.hostId === activeHostId) ?? connected[0];
      if (target && target.hostId !== activeHostId) void handleSelectHost(target.hostId);
    }
    openNewChat();
  };

  const handleAttachRemote = async (entry: RemoteSessionIndexEntry) => {
    setAttachingId(entry.remoteSessionId);
    try {
      const res = await remoteRpc.attachRemoteSession(entry.targetId, entry.remoteSessionId, activeHostId);
      await handleLaunched(res, 'home');
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setAttachingId(null);
    }
  };

  /** Opens what was started, unless the person has gone somewhere else meanwhile: then a message offers it. */
  const handleLaunched = async (result: LaunchResult, startedOn: 'newChat' | 'home') => {
    const hostId = activeHostId;
    if (!hostId) return;
    if (startedOn === 'newChat') saveLaunchHost(hostId);
    const { sessionId } = result;
    const here = () => activeHostIdRef.current === hostId;
    const open = () => (result.interaction === 'terminal'
      ? setRoute({ screen: 'pty', sessionId: sessionId! }) : void handleOpenSession(sessionId!));
    const offer = () => showToast(t(sessionId ? 'newChat.startedElsewhere' : 'newChat.external'), sessionId ? {
      label: t('newChat.openStarted'),
      run: async () => {
        if (!here()) {
          if (!(await reachHost(hostId))) return;
        }
        open();
      },
    } : undefined);

    let landing = routeRef.current;
    const stayed = here() && landing.screen === startedOn;
    if (stayed && startedOn === 'newChat') {
      landing = parentRoute(landing);
      routeRef.current = landing;
      setRoute(landing);
    }
    if (here()) await loadWorkbench({ silent: !stayed });
    if (!sessionId || !stayed || !here() || routeRef.current !== landing) return offer();
    open();
  };

  const handleHostUpdated = useCallback(
    async (updated: HostProfileSummary) => {
      setHosts((prev) => {
        const next = prev.map((h) => (h.hostId === updated.hostId ? updated : h));
        hostsRef.current = next;
        return next;
      });
      const st = await mobileApi.connect(updated.hostId).catch(() =>
        mobileApi.getConnectionStatus(updated.hostId).catch(() => null),
      );
      if (st) {
        updateHostConnectionStatus(st);
        if (st.state === 'connected' && activeHostIdRef.current === updated.hostId) {
          void loadWorkbench();
        }
      }
    },
    [loadWorkbench, updateHostConnectionStatus],
  );

  const handleBackupImported = useCallback(
    async (result: ProfileBackupImportResult) => {
      const prevHostIds = hostsRef.current.map((h) => h.hostId);
      setIdentity(result.identity);
      identityRef.current = result.identity;
      const nextHosts = result.hosts.hosts ?? [];
      for (const hid of new Set([...prevHostIds, ...nextHosts.map((h) => h.hostId)])) {
        purgeHostLocalData(hid);
        mobileSessionStore.deleteHostCache(hid);
      }
      setHosts(nextHosts);
      hostsRef.current = nextHosts;
      const nextActive = result.hosts.activeHostId ?? nextHosts[0]?.hostId ?? null;
      setActiveHostId(nextActive);
      activeHostIdRef.current = nextActive;
      switchHostScopedState(nextActive);
      await syncNotificationContext().catch(() => {});
      if (nextActive) {
        const st = await mobileApi.connect(nextActive).catch(() =>
          mobileApi.getConnectionStatus(nextActive).catch(() => DEFAULT_CONNECTION_STATUS),
        );
        updateHostConnectionStatus(st);
        if (st.state === 'connected') {
          void loadWorkbench();
        }
      } else {
        updateHostConnectionStatus(DEFAULT_CONNECTION_STATUS);
      }
    },
    [loadWorkbench, switchHostScopedState, syncNotificationContext, updateHostConnectionStatus],
  );

  const handleResumeHistory = useCallback((item: HistorySession) => {
    if (!item.nativeId) return;
    openNewChat({
      toolId: item.toolId,
      nativeSessionId: item.nativeId,
      directory: item.cwd ?? null,
      title: item.title ?? null,
      projectId: item.projectId ?? null,
    });
  }, [openNewChat]);

  const handleSessionClosed = useCallback(
    (sessionId: string) => {
      const hid = activeHostIdRef.current;
      if (hid) mobileSessionStore.removeAcpSession(hid, sessionId);
      setRoute({ screen: 'home' });
      void loadWorkbench({ silent: true });
    },
    [loadWorkbench],
  );

  const handleTerminalClosed = useCallback(
    (sessionId: string) => {
      const hid = activeHostIdRef.current;
      if (hid) {
        mobileSessionStore.markPtyExited(hid, sessionId, null);
        readState.terminalSeen(hid, sessionId);
      }
      setRoute({ screen: 'home' });
      void loadWorkbench({ silent: true });
    },
    [loadWorkbench],
  );

  const isWide = viewportWidth >= 900;
  const isWideSplit = viewportWidth >= 1200;
  const showWideRail = isWide && hosts.length > 0 && !bootstrapping;
  const activeSessionId =
    route.screen === 'chat' || route.screen === 'pty' ? route.sessionId : null;

  const searching = route.screen === 'home' && search !== null && activeHostId !== null;

  const renderHomeScreen = (railMode: boolean) => (
    <HomeScreen
      key={allHosts ? '*' : activeHostId}
      all={allComputers && {
        ...allComputers,
        onRetry: ({ hostId, state }) => {
          if (state === 'revoked') openPairing();
          else if (state === 'disabled') void handleToggleHostEnabled(hostId, true);
          else if (state !== 'failed') void handleConnectHost(hostId);
          else if (hostId === activeHostId) refreshConversations();
          else readOther(hostId);
        },
      }}
      onMarkAllRead={markAllRead}
      positions={homePositions.current}
      pwaInstall={bootstrapping || pairSheetOpen || route.screen !== 'home' ? null : pwaInstall}
      bootstrapping={bootstrapping}
      hosts={hosts}
      activeHost={activeHost}
      connectionStatus={connectionStatus}
      syncState={syncState}
      attentionDoubted={activeHostId !== null && doubtedHost === activeHostId}
      unattachedRemote={unattachedRemote}
      attachingId={attachingId}
      adapterCatalog={launchCatalog?.adapters ?? null}
      capabilities={capabilities}
      handoffUnavailable={handoffUnavailable}
      onApplyUpdate={pwaUpdateAvailable && route.screen === 'home'
        ? () => pwaSwRef.current?.applyUpdate() : undefined}
      onOpenHostSwitcher={() => {
        if (hosts.length === 0) openPairing();
        else setHostSwitcherOpen(true);
      }}
      onOpenOverview={() => setRoute({ screen: 'overview' })}
      onOpenSearch={() => {
        setSearch({ query: '', toolId: 'all' });
        setRoute({ screen: 'home' });
      }}
      onOpenSettings={() => setRoute({ screen: 'settings', at: SETTINGS_ROOT })}
      onOpenPair={() => openPairing()}
      onRetryConnect={() => void handleConnectHost(activeHostId)}
      onRefreshConversations={() => {
        connectedOthers.forEach(readOther);
        if (!allHosts || connectionStatus.state === 'connected') refreshConversations();
      }}
      onEnableActiveHost={() => {
        if (activeHostId) void handleToggleHostEnabled(activeHostId, true);
      }}
      onOpenRow={(row) => void handleOpenRow(row)}
      onAttachRemote={(entry) => void handleAttachRemote(entry)}
      onOpenNewChat={openNewChatFromHome}
      homeList={homeList}
      offlineCacheAt={offlineCacheAt}
      // A page beside the list may have a primary button of its own.
      quietNewChat={railMode && route.screen !== 'home'}
      currentSessionId={railMode ? activeSessionId : null}
      onCollapseRail={railMode ? () => setRailCollapsed(true) : undefined}
    />
  );

  return (
    <div className={styles.viewport}>
      <div
        className={`${styles.shell} ${showWideRail ? styles.shellWide : ''}`}
        data-layout-mode={showWideRail ? (isWideSplit ? 'wide-split' : 'wide') : 'narrow'}
        data-testid="app-shell"
      >
        <div className={styles.workspace}>
          {showWideRail && (
            <aside
              key="wide-rail"
              className={`${styles.rail} ${railCollapsed ? styles.railCollapsed : ''}`}
              aria-hidden={railCollapsed || undefined}
              data-testid="wide-left-rail"
            >
              {renderHomeScreen(true)}
            </aside>
          )}

          {showWideRail && railCollapsed && (
            <div
              key="wide-rail-strip"
              className={styles.railCollapsedStrip}
              data-testid="wide-rail-collapsed-strip"
            >
              <button
                type="button"
                className={styles.railExpandBtn}
                onClick={() => setRailCollapsed(false)}
                aria-label={t('wb.toggleRail')}
                title={t('wb.toggleRail')}
                data-testid="wide-rail-expand-btn"
              >
                <IconPanelRight size={18} />
              </button>
            </div>
          )}

          <div key="main-canvas" className={styles.mainCanvas} data-testid="main-canvas">

            {route.screen === 'home' && !searching && !showWideRail && renderHomeScreen(false)}

            {route.screen === 'home' && !searching && showWideRail && (
              <WideHome
                name={allHosts ? t('home.allComputers') : activeHost?.hostName}
                online={allComputers?.online ?? activeHostLive}
                list={homeList}
                onSearch={() => setSearch({ query: '', toolId: 'all' })}
              />
            )}

            {searching && (
              <SearchScreen
                key={`search-${activeHostId}`}
                hostId={activeHostId}
                historyOf={allHosts ? activeHost?.hostName ?? '' : null}
                online={connectionStatus.state === 'connected' && !activeHostDisabled}
                canResume={capabilities.canControl}
                sessions={acpSessions}
                homeList={homeList}
                adapterCatalog={launchCatalog?.adapters ?? null}
                search={search}
                onChange={setSearch}
                onOpenRow={(row) => void handleOpenRow(row)}
                onResume={handleResumeHistory}
                onBack={() => setSearch(null)}
              />
            )}

            {route.screen === 'overview' && (
              <OverviewScreen
                key={activeHostId}
                hostId={activeHostId}
                connectionStatus={connectionStatus}
                onBack={goBack}
              />
            )}

            {route.screen === 'settings' && (
              <SettingsScreen
                at={route.at}
                onOpenPage={(at) => setRoute({ screen: 'settings', at })}
                onNotificationChange={syncNotificationContext}
                pwaInstall={pwaInstall}
                identity={identity}
                nativeCaps={nativeCaps}
                browserStoragePersisted={browserStoragePersisted}
                hosts={hosts}
                activeHostId={activeHostId}
                connectionStatus={connectionStatus}
                connectionStatusByHost={connectionStatusByHost}
                onBack={goBack}
                onSelectHost={chooseHost}
                onConnectHost={handleConnectHost}
                onDisconnectHost={handleDisconnectHost}
                onToggleHostEnabled={handleToggleHostEnabled}
                onUpdateHostEndpoints={handleUpdateHostEndpoints}
                onHostUpdated={handleHostUpdated}
                onRemoveHost={handleRemoveHost}
                onOpenPair={() => openPairing()}
                onUpdateDeviceName={async (name) => {
                  const updated = await mobileApi.updateDeviceName(name);
                  setIdentity(updated);
                  identityRef.current = updated;
                }}
                onBackupImported={handleBackupImported}
                onOfflineCacheCleared={() => mobileSessionStore.clearOfflineOnlyHostCache()}
                onToast={notify}
              />
            )}

            {/* Stays mounted: what was typed survives leaving the page and coming back. */}
            <NewChatSheet
              key={`${activeHostId ?? ''}:${newChatNonce}`}
              open={route.screen === 'newChat'}
              hostId={activeHostId}
              computerName={activeHost?.hostName}
              computers={allHosts ? {
                options: hosts.filter((host) => host.enabled !== false || host.hostId === activeHostId).map((host) => ({
                  value: host.hostId,
                  label: labelOf(host),
                  note: statusOf(host.hostId)?.state === 'connected'
                    ? (statusOf(host.hostId)?.permission ?? host.permission) === 'readonly' ? t('home.readonlyShort') : undefined
                    : t('home.switchOffline'),
                })),
                onPick: (hostId) => void handleSelectHost(hostId),
                takesFiles,
              } : null}
              fileUpload={takesFiles(activeHostId)}
              catalog={launchCatalog}
              capabilities={capabilities}
              initialResume={route.screen === 'newChat' ? route.resume : null}
              onRefreshCatalog={refreshLaunchCatalog}
              onLaunched={(result) => void handleLaunched(result, 'newChat')}
              onLookForSession={() => {
                setRoute({ screen: 'home' });
                void loadWorkbench({ silent: true });
              }}
              onClose={goBack}
            />

            {route.screen === 'pty' && activeHostId && (
              <Suspense fallback={<div className={styles.loadingScreen} data-toast-room>{t('common.loading')}</div>}>
                <TerminalScreen
                  key={JSON.stringify([activeHostId, route.sessionId])}
                  hostId={activeHostId}
                  sessionId={route.sessionId}
                  session={terminals.find((s) => s.id === route.sessionId)}
                  sessionTitle={homeSessionTitle(homeList, 'pty', route.sessionId)}
                  capabilities={capabilities}
                  refresh={ptyRefresh}
                  onClosed={handleTerminalClosed}
                  onToast={notify}
                  onBack={goBack}
                />
              </Suspense>
            )}

            {route.screen === 'chat' && (
              <ConnectedChat
                key={activeHostId}
                hostId={activeHostId}
                sessionId={route.sessionId}
                sessionTitle={homeSessionTitle(homeList, 'acp', route.sessionId)}
                loadingLabel={t('common.loading')}
                onReading={setReadingId}
                connectionStatus={connectionStatus}
                secretNotices={secretNotices}
                capabilities={capabilities}
                adapterCatalog={launchCatalog?.adapters ?? null}
                diffBadgeCount={worktreeDiffCounts[route.sessionId] ?? 0}
                worktreeRefreshToken={worktreeRefreshTokens[route.sessionId] ?? 0}
                readingPositions={readingPositionsRef.current}
                readingAnchors={readingAnchorsRef.current}
                splitChangesHosts={splitChangesHosts.current}
                wideSplit={isWideSplit}
                nextPending={nextPending}
                onOpenNextPending={(row) => void handleOpenRow(row)}
                offlineCacheAt={offlineCacheAt}
                fileUpload={takesFiles(activeHostId) === true}
                onLoadEarlierHistory={loadEarlierHistory}
                onRefreshSnapshot={refreshAcpSnapshot}
                onApplySnapshot={(updated) => {
                  if (activeHostIdRef.current) {
                    mobileSessionStore.setAcpSnapshot(activeHostIdRef.current, updated);
                    saveOfflineAcpSnapshot(activeHostIdRef.current, updated);
                  }
                }}
                onSessionForked={(forked) => {
                  if (activeHostIdRef.current) {
                    mobileSessionStore.setAcpSnapshot(activeHostIdRef.current, forked);
                    saveOfflineAcpSnapshot(activeHostIdRef.current, forked);
                  }
                  setRoute({ screen: 'chat', sessionId: forked.id });
                  void loadWorkbench({ silent: true });
                }}
                onSessionClosed={handleSessionClosed}
                onRetryConnect={() => void handleConnectHost(activeHostId)}
                onBack={goBack}
                onToast={notify}
              />
            )}
          </div>
        </div>

        {/* Non-nested top-level sheets */}
        <HostSwitcherSheet
          open={hostSwitcherOpen}
          hosts={hosts}
          activeHostId={activeHostId}
          connectionStatus={connectionStatus}
          connectionStatusByHost={connectionStatusByHost}
          attentionCountByHost={attentionCountByHost}
          all={allHosts}
          onSelectAll={() => changeScope('all')}
          onSelectHost={chooseHost}
          onAddHost={() => openPairing()}
          onClose={() => setHostSwitcherOpen(false)}
        />

        <PairingSheet
          key={pairLaunch.id}
          pairingOrigin={pairingOrigin}
          open={pairSheetOpen}
          defaultDeviceName={identity?.deviceName ?? t('pair.defaultDeviceName')}
          capabilities={nativeCaps}
          initialUri={pairLaunch.link?.uri}
          initialTarget={pairLaunch.link?.targetSessionId
            ? { kind: pairLaunch.link.targetSessionKind ?? 'acp', sessionId: pairLaunch.link.targetSessionId } : null}
          onClose={() => setPairSheetOpen(false)}
          onPaired={(outcome, target) => void handlePaired(outcome, target)}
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

        {toast && <Toast message={toast} onClose={closeToast} />}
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

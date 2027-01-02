import type { WorkspaceManifestPreview } from './types/workspaces';
import { RemoteWriteRecovery } from './features/remote/RemoteWriteRecovery';
import { MobileHandoffDialog } from './features/remote/MobileHandoffDialog';
import { getMobileRemoteCapsuleState, type MobileHandoffTarget } from './features/remote/mobileRemoteHelpers';
import { requestWriteRecovery, useWriteRecoveryNeeded } from './features/remote/writeReceipts';
import { useRemoteIdentity } from './lib/remoteReads';
import { nameHostThenSwitch } from './lib/pendingHost';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Icon } from './components/Icon';
import type { IconName } from './components/Icon';
import brandIcon from '../src-tauri/icons/128x128@2x.png';
import { useUpdateOffer } from './lib/appUpdate';
import { ConfirmationHost } from './components/ConfirmationHost';
import { ToastScope } from './components/Toast';
import { EmptyState } from './components/EmptyState';
import { Button, IconButton } from './components/ui';
import { PageSkeleton } from './components/Skeleton';
import { PageHeader } from './components/PageHeader';
import { SettingsModal, type SettingsCategory } from './features/settings/SettingsLayout';
import { buildSettingsSearchEntries, type SettingsSearchEntry, type SettingsTab } from './features/settings/settingsSearch';
import { ShortcutHelp } from './components/ShortcutHelp';
import { CommandPalette, type CommandItem } from './components/CommandPalette';
import { ToolIconsContext } from './components/ToolIcon';
import { HostPickerOutlet, HostSwitcher, openHostPicker } from './components/HostSwitcher';
import { RowMenu } from './components/RowMenu';
import { SidebarTips } from './components/SidebarTips';
import { detectWindowChrome, useWindowDragHandler, useWindowMaximized, WindowControls, windowDragRegionProps } from './components/WindowControls';
import { createPortal } from 'react-dom';
const GeneralSettings = lazy(() => import('./features/settings/GeneralSettings').then(module => ({ default: module.GeneralSettings })));
const RemoteSshSettings = lazy(() => import('./features/settings/GeneralSettings').then(module => ({ default: module.RemoteSshSettings })));
const RemoteControlSettings = lazy(() => import('./features/settings/RemoteControlSettings').then(module => ({ default: module.RemoteControlSettings })));
const SessionWorkbench = lazy(() => import('./features/sessions/SessionWorkbench').then(module => ({ default: module.SessionWorkbench })));
import type { RemoteWorkbenchIntent } from './features/sessions/workbenchLaunch';
import type { WorkbenchHostIssue, WorkbenchRailLayout } from './features/sessions/SessionWorkbench';
import { TwiglaneReviewResult } from './features/sessions/TwiglaneReviewResult';
import type { ToolSetup } from './features/home/EnableTools';
import { HomePage } from './features/home/HomePage';
import type { TeamSeed } from './features/team/launch/launchDraft';
import type { LauncherPrefillRequest } from './features/home/ProjectLauncher';
import { completeOnboarding, onboardingStart, readOnboardingComplete, reopenOnboarding } from './lib/onboarding';
const LibraryPage = lazy(() => import('./features/library/LibraryPage').then((module) => ({ default: module.LibraryPage })));
const RecordsPage = lazy(() => import('./features/records/RecordsPage').then((module) => ({ default: module.RecordsPage })));
const MigrationSettings = lazy(() => import('./features/settings/MigrationSettings').then((module) => ({ default: module.MigrationSettings })));
const TerminalSettings = lazy(() => import('./features/settings/TerminalSettings').then((module) => ({ default: module.TerminalSettings })));
const AgentTeamSettings = lazy(() => import('./features/settings/AgentTeamSettings').then((module) => ({ default: module.AgentTeamSettings })));
const TerminalDisplaySettings = lazy(() => import('./features/settings/TerminalSettings').then((module) => ({ default: module.TerminalDisplaySettings })));
const WorktreeSettings = lazy(() => import('./features/settings/WorktreeSettings').then((module) => ({ default: module.WorktreeSettings })));
const DiagnosticsView = lazy(() => import('./features/tools/diagnostics/DiagnosticsView').then((module) => ({ default: module.DiagnosticsView })));
const ToolWorkspacePage = lazy(() => import('./features/tools/ToolWorkspace').then((module) => ({ default: module.ToolWorkspacePage })));
import type { ProfileTarget } from './features/sessions/effectiveProfile';
import type { WorkspaceOpenIntent } from './features/tools/ToolWorkspace';
import type { LibraryMcpSpotlight, LibrarySkillSpotlight } from './features/library/LibraryPage';
import { failedInWorkbench, recentResumePlan, withinSettingsLimit, workbenchSessionId, type WorkbenchFailure } from './features/sessions/workbenchLaunch';
import sessionStyles from './features/sessions/SessionWorkbench.module.css';
import { applyStoredLanguage, readStoredLanguage } from './i18n';
import { acp, mobileRemote, native, nativeAvailable, onMobileRemoteChanged, onQuotaAlert } from './lib/native';
import { errorMessage, formatFailure, launchFailureDetail } from './lib/feedback';
import { formatSkippedProtectedKeysNotice } from './lib/envVars';
import { confirmAction } from './lib/confirm';
import { altLabel, isEditableTarget, isMac, isSidebarShortcut, modAria, modLabel, terminalPaletteKeys, withMod } from './lib/shortcut';
import { shouldOpenWorkbenchPalette } from './features/sessions/acp/m1Models';
import { displayPath, shortPath } from './lib/paths';
import { PageVisibility } from './lib/pageVisibility';
import type { SavedAsset } from './lib/savedAsset';
import { focusPageHeading, returnFocus, usePageScroll } from './lib/uiNavigation';
import { readSidebarWidth } from './lib/sidebarWidth';
import { INTERFACE_DENSITY_PREFERENCES, setInterfaceDensity, useInterfaceDensity } from './lib/interfaceDensity';
import { useToasts } from './lib/toast';
import { browserBootstrap } from './types/domain';
import type { ApiError, Bootstrap, Theme } from './types/domain';
import { notificationPreferences, type NotificationPreferences } from './types/attention';
import type { HistorySession } from './types/history';
import type { Project, TrayRepairTarget, TwiglaneFeedbackPreview, TwiglaneReviewSignal, WorkbenchSession } from './types/launch';
import type { LaunchMode } from './types/launch';
import type { LibraryTitle, LibraryKind } from './types/library';
import type { AdapterCatalog, AdapterDescriptor, ApplyComparison, ProfileChoice } from './types/native';
import type { RemoteTarget } from './types/remote';
import type { MobileRemoteStatus } from './types/mobileRemote';
import type { UsageCache, UsageQuery } from './types/usage';
import { quotaAlerts } from './lib/quotaAlerts';
import { useQuotaPlaceShown } from './features/tools/useQuotaAlerts';
import { describeQuotaMatter, quotaPlaceOf } from './features/tools/QuotaNotice';
import type { RecordsTabIntent } from './features/records/RecordsPage';

type Page = 'home' | 'sessions' | 'connections' | 'library' | 'records';

/** Cross-page locate requests; `target` keeps one spotlight pipeline for every destination. */
type Spotlight =
  | { target: 'project'; id: string; token: number }
  | { target: 'library'; kind: LibraryKind; id: string; token: number }
  | ({ target: 'mcp' } & LibraryMcpSpotlight)
  | ({ target: 'skill' } & LibrarySkillSpotlight);

const pages: { id: Page; glyph: IconName }[] = [
  { id: 'sessions', glyph: 'terminal' },
  { id: 'home', glyph: 'home' },
  { id: 'connections', glyph: 'connections' },
  { id: 'library', glyph: 'library' },
  { id: 'records', glyph: 'records' },
];

/** Every entry of the navigation, the pages first. The optional host, phone and update entries are apart. */
type NavId = Page | 'search' | 'theme' | 'settings';
const NAV_COUNT = pages.length + 3;
/** The expanded workbench keeps the navigation as one row of icons. In a sidebar too narrow for all of
 *  them these go into the "more" menu, in this order; the workbench, home and search always stay. */
const NAV_YIELD: NavId[] = ['theme', 'library', 'settings', 'records', 'connections'];
/** The least width of one icon in that row. */
const NAV_SLOT = 26;

/**
 * 一批审阅意见在原生层是一次性消费（文件随即删除），所以这里持有的预览就是唯一副本。
 * 深链 effect 可能在"读取完成"与"切到工作台"之间被卸载重建（重挂载、语言变化），
 * 因此这份副本留在组件外：下一次挂载会把它重新放到可见面板上，而不是随卸载消失。
 */
let carriedFeedback: TwiglaneFeedbackPreview | null = null;

const themes: { id: Theme; glyph: IconName }[] = [
  { id: 'system', glyph: 'contrast' },
  { id: 'light', glyph: 'sun' },
  { id: 'dark', glyph: 'moon' },
];

// A host page keeps its draft when hidden. Changing identity disposes it, and the new
// host only mounts the page when the user visits it.
function HostPage({ active, className, children }: { active: boolean; className?: string; children: React.ReactNode }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  return active || visited ? <PageVisibility.Provider value={active}><div className={className} hidden={!active}>{children}</div></PageVisibility.Provider> : null;
}

/** A failure for the banner of the shell. A program exception shows the general explanation, which names the next step. */
function shellError(value: unknown): ApiError {
  const known = value && typeof value === 'object' ? value as Partial<ApiError> : {};
  return { ...known, code: known.code ?? 'native_error', message: errorMessage(value), action: known.action ?? '' };
}

export default function App() {
  const { t, i18n } = useTranslation();
  const toasts = useToasts();
  const [bootstrap, setBootstrap] = useState<Bootstrap>(() => browserBootstrap());
  const [catalog, setCatalog] = useState<AdapterCatalog | null>(null);
  const [loading, setLoading] = useState(nativeAvailable);
  const [loaded, setLoaded] = useState(!nativeAvailable);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [page, setPage] = useState<Page>('sessions');
  // One sidebar, folded separately for the workbench (session icons) and for the other pages (page icons).
  const [navFolded, setNavFolded] = useState(() => {
    const read = (key: string) => { try { return localStorage.getItem(key) === 'true'; } catch { return false; } };
    return { pages: read('cliora:sidebar-collapsed'), workbench: read('cliora:workbench-rail-slim') };
  });
  const [initialSidebarWidth] = useState(readSidebarWidth);
  // Wide windows have the sidebar; narrow ones use the single-row top bar.
  const [wideShell, setWideShell] = useState(() => matchMedia('(min-width: 761px)').matches);
  useEffect(() => {
    const media = matchMedia('(min-width: 761px)');
    const update = () => setWideShell(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  // The narrow top row holds every page and tool. When their names do not fit, only the open page keeps its own.
  const navRow = useRef<HTMLElement>(null);
  const fitNavRow = useCallback(() => {
    const nav = navRow.current;
    const row = nav?.querySelector<HTMLElement>('[data-group="pages"]');
    if (!nav || !row) return;
    delete nav.dataset.labels;
    if (matchMedia('(min-width: 761px)').matches) return;
    for (const labels of ['active', 'none']) {
      if (row.scrollWidth <= row.clientWidth) return;
      nav.dataset.labels = labels;
    }
  }, []);
  useLayoutEffect(fitNavRow);
  useEffect(() => {
    const nav = navRow.current;
    if (!nav) return;
    const sizes = new ResizeObserver(fitNavRow);
    sizes.observe(nav);
    for (const group of nav.children) sizes.observe(group);
    return () => sizes.disconnect();
  }, [fitNavRow]);
  const [railHost, setRailHost] = useState<HTMLDivElement | null>(null);
  // The window frame belongs to the app: macOS overlays its traffic lights, Windows and Linux are
  // undecorated and the app draws the caption buttons, in the session title bar when there is one.
  const [windowChrome] = useState(() => (nativeAvailable ? detectWindowChrome() : null));
  const windowMaximized = useWindowMaximized(windowChrome === 'windows' || windowChrome === 'linux');
  useWindowDragHandler(windowChrome);
  const [captionSlot, setCaptionSlot] = useState<HTMLElement | null>(null);
  // Until the workbench reports, assume it has sessions to list: the navigation then stays put during startup.
  const [workbenchRail, setWorkbenchRail] = useState<WorkbenchRailLayout>({ docked: nativeAvailable, focus: false });
  const onRailLayout = useCallback((next: WorkbenchRailLayout) => setWorkbenchRail((old) => old.docked === next.docked && old.focus === next.focus ? old : next), []);
  /** The workbench's connection to the host in use, when it is broken. */
  const [hostIssue, setHostIssue] = useState<WorkbenchHostIssue | null>(null);
  const workbenchRailToggle = useRef<(() => void) | null>(null);
  /** The workbench stays mounted behind other pages and knows what each session is called. */
  const workbenchSessionTitle = useRef<((id: string) => string) | null>(null);
  const loadFailed = !loading && !loaded;
  // The session list takes the sidebar; without one the workbench has the same sidebar as every page.
  const railDocked = page === 'sessions' && wideShell && workbenchRail.docked && !loadFailed;
  // Focus mode hides the sidebar; the terminal takes the whole window.
  const focusLayout = page === 'sessions' && wideShell && workbenchRail.focus;
  const foldScene = railDocked || focusLayout ? 'workbench' : 'pages';
  const foldSceneRef = useRef<'workbench' | 'pages'>(foldScene);
  foldSceneRef.current = foldScene;
  const sidebarFolded = wideShell && navFolded[foldScene];
  const toggleFold = useCallback(() => {
    const scene = foldSceneRef.current;
    setNavFolded((old) => {
      try { localStorage.setItem(scene === 'workbench' ? 'cliora:workbench-rail-slim' : 'cliora:sidebar-collapsed', String(!old[scene])); } catch { /* Layout remains usable without storage. */ }
      return { ...old, [scene]: !old[scene] };
    });
  }, []);
  const sidebarNode = useRef<HTMLElement>(null);
  // Folding takes the session search away. Its text stays, and the keyboard waits on the toggle until
  // the search is back.
  const searchHadFocus = useRef(false);
  useLayoutEffect(() => {
    const sidebar = sidebarNode.current;
    const toggle = sidebar?.querySelector<HTMLElement>('.sidebar-toggle');
    if (!searchHadFocus.current || !toggle) return;
    const held = document.activeElement === document.body || document.activeElement === toggle;
    if (sidebarFolded) { if (held) toggle.focus({ preventScroll: true }); return; }
    searchHadFocus.current = false;
    if (held) sidebar?.querySelector<HTMLElement>('[data-rail-search]')?.focus({ preventScroll: true });
  }, [sidebarFolded]);
  /** Leaves focus mode first, then folds the sidebar of the current scene. The narrow top bar does not fold. */
  function toggleSidebar() {
    if (!wideShell) return;
    if (document.activeElement?.matches('.sidebar [data-rail-search]')) searchHadFocus.current = true;
    if (foldScene === 'workbench' && workbenchRailToggle.current) workbenchRailToggle.current();
    else toggleFold();
  }
  const toggleSidebarRef = useRef(toggleSidebar);
  toggleSidebarRef.current = toggleSidebar;
  // The expanded workbench shows as many icons of the navigation as fit in one row.
  const [navRoom, setNavRoom] = useState(NAV_COUNT);
  const navInRow = railDocked && !sidebarFolded;
  useLayoutEffect(() => {
    const nav = navRow.current;
    if (!navInRow || !nav) return;
    const measure = () => setNavRoom(Math.floor(nav.clientWidth / NAV_SLOT));
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(nav);
    return () => sizes.disconnect();
  }, [navInRow]);
  const yieldedNav = navInRow && navRoom < NAV_COUNT ? NAV_YIELD.slice(0, NAV_COUNT + 1 - navRoom) : [];
  const navHidden = (id: NavId) => (railDocked && sidebarFolded) || yieldedNav.includes(id);
  // First-run checklist (R5): visibility is decided once per launch from the truly-empty
  // state; step completion then follows live data until the card is closed or finished.
  const [onboarding, setOnboarding] = useState<'setup' | 'ready' | null>(null);
  const onboardingReopened = useRef(false);
  const onboardingEvaluated = useRef(false);
  const [visited, setVisited] = useState<Set<string>>(() => new Set(['sessions']));
  const [tool, setTool] = useState<string>('');
  const [toolOpenSequence, setToolOpenSequence] = useState(0);
  const [diagnostics, setDiagnostics] = useState<{ from: Page; opener: HTMLElement | null; toolId: string | null; projectPath: string | null } | null>(null);
  const [toolIntent, setToolIntent] = useState<WorkspaceOpenIntent | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [writingBundle, setWritingBundle] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [settingsAnchor, setSettingsAnchor] = useState<{ anchor?: string; token: number } | null>(null);
  const [settingsToolQuery, setSettingsToolQuery] = useState<{ query: string; token: number } | null>(null);
  const openSettings = useCallback((intent?: { tab?: SettingsTab; anchor?: string; toolQuery?: string }) => {
    if (intent?.tab) setSettingsTab(intent.tab);
    if (intent?.anchor) setSettingsAnchor({ anchor: intent.anchor, token: Date.now() });
    else setSettingsAnchor(null);
    setSettingsToolQuery(intent?.toolQuery !== undefined ? { query: intent.toolQuery, token: Date.now() } : null);
    setSettingsOpen(true);
  }, []);
  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;
  const [mobileRemoteStatus, setMobileRemoteStatus] = useState<MobileRemoteStatus | null>(null);
  const [mobileRemoteAvailable, setMobileRemoteAvailable] = useState(false);
  const [mobileHandoffOpen, setMobileHandoffOpen] = useState(false);
  const [mobileHandoffTarget, setMobileHandoffTarget] = useState<MobileHandoffTarget | null>(null);
  const [mobileHandoffRestarting, setMobileHandoffRestarting] = useState(false);
  const mobileRemoteEnabled = nativeAvailable && mobileRemoteAvailable && Boolean(mobileRemoteStatus?.config.enabled);
  const openMobileHandoff = useCallback((target?: MobileHandoffTarget) => {
    if (!mobileRemoteEnabled) return;
    setMobileHandoffTarget(target ?? null);
    setMobileHandoffOpen(true);
  }, [mobileRemoteEnabled]);
  const closeMobileHandoff = useCallback(() => {
    setMobileHandoffOpen(false);
    setMobileHandoffTarget(null);
  }, []);
  useEffect(() => {
    if (!mobileRemoteEnabled && mobileHandoffOpen && !mobileHandoffRestarting) {
      setMobileHandoffOpen(false);
      setMobileHandoffTarget(null);
    }
  }, [mobileRemoteEnabled, mobileHandoffOpen, mobileHandoffRestarting]);
  useEffect(() => {
    if (!nativeAvailable) return;
    let active = true;
    let dispose: (() => void) | null = null;
    const loadStatus = () => {
      void mobileRemote.status().then((next) => {
        if (!active || !next || typeof next !== 'object' || !('config' in next)) return;
        setMobileRemoteAvailable(true);
        setMobileRemoteStatus(next);
      }).catch(() => {
        if (active) setMobileRemoteAvailable(true);
      });
    };
    loadStatus();
    void onMobileRemoteChanged(() => {
      if (active) loadStatus();
    }).then((unlisten) => {
      if (!active) unlisten();
      else dispose = unlisten;
    }).catch(() => {});
    return () => {
      active = false;
      dispose?.();
    };
  }, []);
  const [helpOpen, setHelpOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [workbenchPaletteCommands, setWorkbenchPaletteCommands] = useState<CommandItem[]>([]);
  const registerWorkbenchPaletteCommands = useCallback((items: CommandItem[]) => {
    setWorkbenchPaletteCommands((prev) => {
      if (prev === items) return prev;
      if (prev.length === 0 && items.length === 0) return prev;
      return items;
    });
  }, []);
  const togglePalette = useCallback(() => setPaletteOpen((open) => !open), []);
  const [liveSessionCount, setLiveSessionCount] = useState(0);
  const [waitingSessionCount, setWaitingSessionCount] = useState(0);
  const [paletteProjects, setPaletteProjects] = useState<Project[]>([]);
  const [paletteLiveSessions, setPaletteLiveSessions] = useState<WorkbenchSession[]>([]);
  const [paletteSessions, setPaletteSessions] = useState<HistorySession[]>([]);
  const [paletteLibrary, setPaletteLibrary] = useState<Array<{ item: LibraryTitle; searchOnly: boolean }>>([]);
  const [paletteProfiles, setPaletteProfiles] = useState<Array<ProfileChoice & { toolName: string }>>([]);
  const pendingProfileSwitches = useRef(new Set<string>());
  const [paletteSourceFailed, setPaletteSourceFailed] = useState(false);
  const [paletteReload, setPaletteReload] = useState(0);
  const [spotlight, setSpotlight] = useState<Spotlight | null>(null);
  const [librarySectionIntent, setLibrarySectionIntent] = useState<{ section: 'mcp' | 'skill'; token: number } | null>(null);
  const [recordsTabIntent, setRecordsTabIntent] = useState<RecordsTabIntent | null>(null);
  const [trayRepair, setTrayRepair] = useState<TrayRepairTarget | null>(null);
  const quotaToast = useRef('');
  const toastsRef = useRef(toasts);
  toastsRef.current = toasts;
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const hasVisibleToolsRef = useRef(false);
  const visibleToolIdsRef = useRef<Set<string>>(new Set());
  const selectedToolRef = useRef<string | undefined>(undefined);
  const [remoteWorkbenchIntent, setRemoteWorkbenchIntent] = useState<RemoteWorkbenchIntent | null>(null);
  const [workbenchFocus, setWorkbenchFocus] = useState<string | null>(null);
  const [workbenchFailure, setWorkbenchFailure] = useState<WorkbenchFailure | null>(null);
  const [workbenchToken, setWorkbenchToken] = useState(0);
  const [launcherPrefill, setLauncherPrefill] = useState<(LauncherPrefillRequest & { token: number }) | null>(null);
  const openLauncherPrefill = useCallback((prefill: LauncherPrefillRequest) => {
    void transitionRef.current('sessions', prefill.targetId ?? 'local').then((allowed) => {
      if (!allowed) return;
      setLauncherPrefill((prev) => ({ ...prefill, token: (prev?.token ?? 0) + 1 }));
    });
  }, []);
  const [teamPrefill, setTeamPrefill] = useState<(TeamSeed & { token: number }) | null>(null);
  const openTeamPrefill = useCallback((seed: TeamSeed) => {
    void transitionRef.current('sessions', 'local').then((allowed) => {
      if (allowed) setTeamPrefill((prev) => ({ ...seed, token: (prev?.token ?? 0) + 1 }));
    });
  }, []);
  const [incomingManifest, setIncomingManifest] = useState<WorkspaceManifestPreview | null>(null);
  /** The v2 link whose handoff is still pending: only an identical link that has not settled is a duplicate. */
  const pendingWorkspaceLink = useRef<string | null>(null);
  const consumeIncomingManifest = useCallback((preview: WorkspaceManifestPreview) => {
    // Once the project page owns the handoff, opening the same link again is a new request.
    pendingWorkspaceLink.current = null;
    setIncomingManifest(current => current === preview ? null : current);
  }, []);
  const [reviewSignal, setReviewSignal] = useState<TwiglaneReviewSignal | null>(null);
  const [savedReview, setSavedReview] = useState<{ sessionId: string; reviewId: string; targetId: string; intent: number } | null>(null);
  // 收到的一批审阅意见只用于预览；发送必须由用户在原任务里再次确认。
  const [feedbackPreview, setFeedbackPreview] = useState<TwiglaneFeedbackPreview | null>(null);
  const [remoteTargets, setRemoteTargets] = useState<RemoteTarget[]>([]);
  const [savedHosts, setSavedHosts] = useState<RemoteTarget[] | null>(null);
  const [remoteTargetId, setRemoteTargetId] = useState(() => { try { return localStorage.getItem('cliora:remote-target') ?? 'local'; } catch { return 'local'; } });
  const remoteIdentity = useRemoteIdentity(remoteTargetId);
  const [projectQueries, setProjectQueries] = useState<Record<string, string>>({});
  const activeHost = useRef(remoteTargetId);
  activeHost.current = remoteTargetId;
  const activeIdentity = useRef(remoteIdentity);
  activeIdentity.current = remoteIdentity;
  const availableHosts = useRef(remoteTargets);
  availableHosts.current = remoteTargets;
  const writeRecoveryNeeded = useWriteRecoveryNeeded(remoteTargetId);
  const writeRecoveryFallback = nativeAvailable && bootstrap.preferences.remote_ssh_enabled && page !== 'sessions' && writeRecoveryNeeded;
  const activePage = useRef<Page>(page);
  activePage.current = page;
  const workspaceDirty = useRef(false);
  const workspaceTool = useRef('');
  const rememberWorkspaceTool = useCallback((id: string) => { workspaceTool.current = id; }, []);
  const mcpIntentToken = useRef(0);
  const skillIntentToken = useRef(0);
  const pendingCatalog = useRef<AdapterCatalog | null>(null);
  const refreshSequence = useRef(0);
  const preferenceEdits = useRef({ theme: 0, remote_ssh_enabled: 0, agent_teams_enabled: 0, agent_teams_auto_resume: 0, tool_icons: 0, language: 0, notifications: 0, managed: 0 });
  const onWorkspaceDirtyChange = useCallback((dirty: boolean) => {
    workspaceDirty.current = dirty;
    if (!dirty && pendingCatalog.current) { setCatalog(pendingCatalog.current); pendingCatalog.current = null; }
  }, []);
  const [workspaceDiscard, setWorkspaceDiscard] = useState(0);
  const canLeave = useCallback(async (next: Page, valid: () => boolean = () => true, changingContext = false) => {
    if (!changingContext && next === activePage.current) return valid();
    if (!workspaceDirty.current) return true;
    const accepted = await confirmAction(t('common.app.leaveDirtyMessage'), valid, { title: t('common.app.leaveDirtyTitle'), confirmLabel: t('common.app.leaveDirtyConfirm') });
    if (!accepted || !valid()) return false;
    workspaceDirty.current = false;
    setWorkspaceDiscard((value) => value + 1);
    return true;
  }, [t]);
  const section = page;
  // Settings categories, in the order people reach for them: the app, the CLIs, how sessions
  // start, worktrees, remote hosts, then moving to another device.
  const settingsCategories: SettingsCategory<SettingsTab>[] = (['general', 'tools', 'launch', 'worktrees', 'hosts', 'mobile', 'migration'] as const).map((id) => ({
    id, icon: ({ general: 'sliders', tools: 'plug', launch: 'terminal', worktrees: 'gitWorktree', hosts: 'server', mobile: 'smartphone', migration: 'migration' } as const)[id],
    label: t(`settings.categories.${id}`), hint: t(`settings.categories.${id}Hint`),
  }));
  const [scrollIntent, setScrollIntent] = useState(0);
  const pageScroll = usePageScroll(`${section}:${remoteIdentity}${diagnostics ? ':diagnostics' : ''}`, scrollIntent);
  const transitionPending = useRef(false);
  const transitionRef = useRef<(next: Page, host?: string) => Promise<boolean>>(async () => false);
  useEffect(() => { setVisited((old) => old.has(section) ? old : new Set([...old, section])); }, [section]);
  useEffect(() => {
    if (!settingsOpen) return;
    const key = `settings:${settingsTab}`;
    setVisited((old) => old.has(key) ? old : new Set([...old, key]));
  }, [settingsOpen, settingsTab]);
  const hasVisited = (key: string) => section === key || (settingsOpen && `settings:${settingsTab}` === key) || visited.has(key);

  useEffect(() => {
    if (!nativeAvailable) return;
    void loadBootstrap();
  }, []);

  const [remoteTargetsRevision, setRemoteTargetsRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setRemoteTargetsRevision((value) => value + 1);
    window.addEventListener('cliora:remote-targets-changed', refresh);
    return () => window.removeEventListener('cliora:remote-targets-changed', refresh);
  }, []);
  useEffect(() => {
    if (!nativeAvailable) return;
    // browserBootstrap starts with SSH off. Clearing the saved host before the real
    // preferences arrive makes the sidebar and the workbench disagree after startup.
    if (!bootstrap.preferences.remote_ssh_enabled) {
      if (loaded) { setRemoteTargets([]); setRemoteTargetId('local'); }
      return;
    }
    let live = true;
    void native.listRemoteTargets().then((targets) => {
      if (!live) return;
      const enabled = (Array.isArray(targets) ? targets : []).filter((target) => target.enabled);
      setRemoteTargets(enabled);
      if (Array.isArray(targets)) setSavedHosts(targets);
      setRemoteTargetId((current) => current !== 'local' && enabled.some((target) => target.id === current) ? current : 'local');
    }).catch(() => setRemoteTargets([]));
    return () => { live = false; };
  }, [bootstrap.preferences.remote_ssh_enabled, loaded, remoteTargetsRevision]);

  const openHostManagement = useCallback(() => {
    openSettings({ tab: 'hosts', anchor: 'settings-remote' });
  }, [openSettings]);

  const changeRemoteTarget = useCallback(async (value: string) => {
    if (value === '__manage') {
      openHostManagement();
      return;
    }
    await transitionRef.current(activePage.current, value);
  }, [openHostManagement]);
  /** A pick in the shell. With unsaved edits the question comes first, so nothing may name the new host yet. */
  const pickHost = useCallback((value: string) => {
    if (workspaceDirty.current) void changeRemoteTarget(value);
    else nameHostThenSwitch(value, () => changeRemoteTarget(value));
  }, [changeRemoteTarget]);

  useEffect(() => {
    const onRemoteLaunch = (event: Event) => {
      const detail = (event as CustomEvent<Omit<RemoteWorkbenchIntent, 'token'>>).detail;
      if (!detail?.targetId) return;
      void transitionRef.current('sessions', detail.targetId).then(allowed => {
        if (allowed) setRemoteWorkbenchIntent(previous => ({ ...detail, token: (previous?.token ?? 0) + 1 }));
      });
    };
    window.addEventListener('cliora:open-remote-session-request', onRemoteLaunch);
    return () => window.removeEventListener('cliora:open-remote-session-request', onRemoteLaunch);
  }, []);

  useEffect(() => {
    if (!paletteOpen) {
      setPaletteProjects([]);
      setPaletteLiveSessions([]);
      setPaletteSessions([]);
      setPaletteLibrary([]);
      setPaletteProfiles([]);
      return;
    }
    if (!nativeAvailable) return;
    let live = true;
    setPaletteSourceFailed(false);
    const markFailed = () => { if (live) setPaletteSourceFailed(true); };
    void native.listProjects().then((result) => {
      if (live && Array.isArray(result)) {
        setPaletteProjects(result);
      }
    }).catch(markFailed);
    // Palette data is read-only: sessions come straight from the indexed DB snapshot
    // (list_history_sessions never scans) and library items from the library tables.
    void native.listWorkbenchSessions().then((result) => {
      if (!live || !Array.isArray(result)) return;
      setPaletteLiveSessions(result.filter((item) => !!item && item.running));
    }).catch(markFailed);
    // Favorites come first in the snapshot, so read past them before keeping the latest 20.
    void native.listHistorySessions({ limit: 200 }).then((result) => {
      if (!live || !Array.isArray(result)) return;
      setPaletteSessions([...result].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 20));
    }).catch(markFailed);
    // Library sections arrive independently. A slow or unavailable section must not
    // hide the titles the reader can already open in the other one.
    for (const kind of ['prompt', 'rule'] as const) {
      void native.listLibraryTitles(kind).then((entries) => {
        if (!live) return;
        if (!Array.isArray(entries)) { markFailed(); return; }
        const next = entries.map((item, index) => ({ item, searchOnly: index >= 5 }));
        setPaletteLibrary(current => {
          const other = current.filter(row => row.item.kind !== kind);
          return kind === 'prompt' ? [...next, ...other] : [...other, ...next];
        });
      }).catch(markFailed);
    }
    // Read only saved profile metadata. Opening the palette should never probe a CLI.
    setPaletteProfiles([]);
    if (remoteTargetId === 'local' && catalog?.managedIds.length) {
      const enabled = new Set(catalog.managedIds);
      const names = new Map(catalog.registered.filter(tool => enabled.has(tool.id)).map(tool => [tool.id, tool.name]));
      void native.listProfileChoices().then(rows => {
        if (!live || !Array.isArray(rows)) return;
        setPaletteProfiles(rows.flatMap(row => {
          const toolName = names.get(row.toolId);
          return toolName ? [{ ...row, toolName }] : [];
        }));
      }).catch(markFailed);
    }
    return () => { live = false; };
  }, [paletteOpen, paletteReload, remoteTargetId, catalog]);

  useEffect(() => {
    if (!nativeAvailable) return;
    let active = true;
    const stops: Array<() => void> = [];
    void listen<string>('cliora:tray-error', (event) => {
      if (active) setError({ code: 'tray_error', message: event.payload, action: t('common.app.trayErrorAction') });
    }).then((unlisten) => {
      if (active) stops.push(unlisten); else unlisten();
    }).catch(() => {});
    void listen('cliora:portable-changed', () => { if (active) void refreshAfterImport(); }).then((unlisten) => {
      if (active) stops.push(unlisten); else unlisten();
    }).catch(() => {});
    void listen<Omit<TrayRepairTarget, 'sequence'>>('cliora:tray-repair', (event) => {
      if (!active || !['home', 'connections', 'settings'].includes(event.payload.page)) return;
      if (event.payload.page === 'settings') {
        setTrayRepair((old) => ({ ...event.payload, sequence: (old?.sequence ?? 0) + 1 }));
        openSettingsRef.current({ tab: 'launch', anchor: 'settings-terminal' });
        return;
      }
      // Quotas and costs belong to this computer; what needs a repair links on to its configuration there.
      if (event.payload.resourceView === 'quota' || event.payload.resourceView === 'usage') {
        openRecordsView(event.payload.resourceView, { toolId: event.payload.toolId });
        return;
      }
      // A home project repair names a local project and goes through the guarded move to the local host.
      const host = event.payload.page === 'home' && event.payload.projectId
        ? 'local'
        : activeHost.current;
      void transitionRef.current(event.payload.page as Page, host).then((allowed) => {
        if (!active || !allowed) return;
        pageScroll.cancel();
        setScrollIntent(value => value + 1);
        setTrayRepair((old) => ({ ...event.payload, sequence: (old?.sequence ?? 0) + 1 }));
      });
    }).then((unlisten) => {
      if (active) stops.push(unlisten); else unlisten();
    }).catch(() => {});
    void listen<{ sessionId?: string; targetId?: string | null }>('cliora:attention-open', (event) => {
      if (!active) return;
      const sessionId = event.payload?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) return;
      openWorkbenchSession(sessionId, event.payload?.targetId ?? undefined);
    }).then((unlisten) => {
      if (active) stops.push(unlisten); else unlisten();
    }).catch(() => {});
    void listen('cliora:attention-show', () => {
      if (!active) return;
      void transitionRef.current('sessions', activeHost.current);
    }).then((unlisten) => {
      if (active) stops.push(unlisten); else unlisten();
    }).catch(() => {});
    void listen<{ sessionId?: string }>('cliora:attention-stale', () => {
      if (!active) return;
      setError({ code: 'attention_stale', message: i18n.t('sessions.attentionStale'), action: i18n.t('sessions.attentionStaleAction') });
    }).then((unlisten) => {
      if (active) stops.push(unlisten); else unlisten();
    }).catch(() => {});
    return () => { active = false; stops.forEach((stop) => stop()); };
  }, [canLeave]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void onQuotaAlert((alert) => {
      if (disposed || !alert?.key) return;
      quotaAlerts.push(alert);
      if (!quotaAlerts.announce(alert) || quotaAlerts.hasPlace()) return;
      // Saved readings only, for the names and the reset time. Without them the words stay general.
      void Promise.all([native.listUsageQueries(), native.listUsageCache()]).catch(() => [[], []] as [UsageQuery[], UsageCache[]]).then(([queries, cache]) => {
        const matter = quotaAlerts.matters().find((item) => item.alerts.some((entry) => entry.key === alert.key));
        if (disposed || !matter || quotaAlerts.hasPlace()) return;
        const place = quotaPlaceOf(matter);
        const { title, detail } = describeQuotaMatter(matter, queries ?? [], cache ?? [], quotaAlerts.preferences(), Date.now());
        const text = [activeHost.current === 'local' ? '' : i18n.t('tools.quotaAlert.local'), title, detail].filter(Boolean).join(' · ');
        quotaToast.current = text;
        toastsRef.current.showAction(text, {
          label: i18n.t(place === 'usage' ? 'tools.quotaAlert.openUsage' : 'tools.quotaAlert.openQuota'),
          run: () => openRecordsView(place, { queryId: matter.queryId, toolId: matter.toolId }),
          onClose: () => quotaAlerts.close(matter.alerts),
        }, 'warning');
      });
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
      unlisten = null;
    };
  }, []);
  // A view with its own place for alerts takes over from the passing message.
  const quotaPlaceShown = useQuotaPlaceShown();
  useEffect(() => {
    if (quotaPlaceShown && quotaToast.current && toasts.notice?.text === quotaToast.current) toasts.dismiss('status');
  }, [quotaPlaceShown, toasts.notice]);
  // Before the first read of any view, so that it already follows the saved threshold.
  const quotaSettings = notificationPreferences(bootstrap.preferences.notifications);
  useLayoutEffect(() => {
    quotaAlerts.setPreferences({
      enabled: quotaSettings.quotaAlertsEnabled !== false,
      lowPct: quotaSettings.quotaLowThresholdPct ?? 20,
      dailyBudget: quotaSettings.dailyCostBudgetUsd ?? null,
      monthlyBudget: quotaSettings.monthlyCostBudgetUsd ?? null,
    });
  }, [quotaSettings.quotaAlertsEnabled, quotaSettings.quotaLowThresholdPct, quotaSettings.dailyCostBudgetUsd, quotaSettings.monthlyCostBudgetUsd]);

  // 入站深链走同一条路径：cliora://workspace 先读取清单预览，cliora://review 的接收回执与返回
  // 事件则交给 native 校验并更新内存态注册表，再决定定位会话还是让工作台重读。冷启动链接与运行中
  // 链接行为一致。
  useEffect(() => {
    if (!nativeAvailable) return;
    // 上一次 effect 实例卸载时收到、还没来得及显示的批次在这里接上：原生已经消费过它，
    // 这是唯一副本。
    if (carriedFeedback) {
      const carried = carriedFeedback;
      carriedFeedback = null;
      setFeedbackPreview(carried);
      openWorkbenchSession(carried.sessionId, 'local');
    }
    let active = true;
    let stop: (() => void) | null = null;
    // 本地审查按完整 URL 去重。远端审查只合并同时到达的重复 URL，SSH 核验失败后原结果可重送。
    const handledReviews = new Set<string>();
    // 一批意见的深链只携带标识；同一串重复投递由这里和原生暂存共同拒绝。
    const handledFeedback = new Set<string>();
    // 原审查关联失效时明确说明无法返回：不创建替代会话，不改动任何会话或仓库。
    const showReviewExpired = () => {
      setError({
        code: 'review_link_expired',
        message: t('sessions.reviewReturnExpired'),
        action: t('sessions.reviewReturnExpiredAction'),
      });
    };
    // 只有该 session 仍在工作台里且位于预期主机（本机或远端）时才跳转；否则停在当前页并说明原因。
    const sessionAvailable = async (sessionId: string, remote: boolean) => native.listWorkbenchSessions()
      .then(async (list) => {
        if (!Array.isArray(list)) return !remote;
        if (list.some(item => item.id === sessionId && !!item.projectId?.startsWith('remote:') === remote)) return true;
        const conversation = await acp.session(sessionId).catch(() => null);
        return conversation?.id === sessionId && !!conversation.projectId?.startsWith('remote:') === remote;
      })
      // 读不到列表不是"会话已失效"的证据，保持原行为。
      .catch(() => !remote);
    let returnIntent = 0;
    const handle = (url: unknown) => {
      if (!active || typeof url !== 'string') return;
      if (url.startsWith('cliora://workspace')) {
        // 同一链接还在等待处理（读取中、预览未消费）时它是重复投递；消费、取消、跳转被拒或读取
        // 失败后同一链接再次被显式打开，是新的意图，必须重新出预览而不是被静默吞掉。
        if (pendingWorkspaceLink.current === url) return;
        pendingWorkspaceLink.current = url;
        const settle = () => { if (pendingWorkspaceLink.current === url) pendingWorkspaceLink.current = null; };
        void native.previewWorkspaceLink(url).then(async preview => {
          if (!active || !await transitionRef.current('home', 'local')) { settle(); return; }
          setIncomingManifest(preview);
        }).catch(value => {
          settle();
          if (active) setError({ code: 'workspace_link_failed', message: formatFailure(value, t('workspaces.failed'), t('workspaces.retry')), action: t('workspaces.openManifest') });
        });
        return;
      }
      if (url.startsWith('cliora://review-feedback')) {
        if (handledFeedback.has(url)) return;
        handledFeedback.add(url);
        // 读取只生成预览：不启动 CLI、不写 PTY、不写 Git。
        void native.twiglaneFeedbackLink(url).then((preview) => {
          // 文件已经删掉，这一批只剩内存里这份预览：先放到应用状态与工作台焦点上，再尝试
          // 切页。切页被拒（例如用户拒绝放弃草稿）或本组件卸载时批次都还在，用户下一次
          // 进入工作台仍能发送或取消；链接本身已按串去重，重投递不会重复读取。
          if (!active) { carriedFeedback = preview; return; }
          setFeedbackPreview(preview);
          // 批次属于发起审查的那台本机会话，所以切页明确回到 local。
          openWorkbenchSession(preview.sessionId, 'local');
        }).catch((value) => {
          handledFeedback.delete(url);
          if (!active) return;
          setError({
            code: 'feedback_link_failed',
            message: formatFailure(value, t('sessions.feedbackFailed'), t('sessions.feedbackRetry')),
            action: t('sessions.feedbackFailedAction'),
          });
        });
        return;
      }
      if (handledReviews.has(url)) return;
      handledReviews.add(url);
      const remoteReview = url.startsWith('cliora://remote-review?') || url.startsWith('cliora://remote-review/?');
      void native.twiglaneReviewLink(url).then(async (outcome) => {
        if (remoteReview) handledReviews.delete(url);
        if (!active) return;
        if (outcome.kind === 'ignored') {
          // unknown_review：没有这次审查来源；
          // superseded_review：同一会话已经发起了更新的审查，迟到事件不覆盖新结果。
          if (outcome.reason === 'unknown_review' || outcome.reason === 'superseded_review') showReviewExpired();
          return;
        }
        const sessionId = outcome.sessionId;
        if (!sessionId) return;
        if (outcome.kind === 'returned') {
          const intent = ++returnIntent;
          const available = await sessionAvailable(sessionId, !!outcome.remoteTargetId);
          if (intent !== returnIntent) return;
          if (!active) return;
          if (!available) {
            if (outcome.remoteTargetId && outcome.reviewId) {
              setSavedReview({ sessionId, reviewId: outcome.reviewId, targetId: outcome.remoteTargetId, intent });
            }
            else showReviewExpired();
            return;
          }
          if (!await transitionRef.current('sessions', outcome.remoteTargetId ?? 'local')) return;
          if (active && intent === returnIntent) {
            setSavedReview(null);
            openWorkbenchSession(sessionId);
          }
          return;
        }
        setReviewSignal((current) => ({ sessionId, token: (current?.token ?? 0) + 1 }));
      }).catch(() => { handledReviews.delete(url); });
    };
    // 浏览器 mock 或插件缺失时 unlisten 可能是拒绝的 promise；释放失败不打断任何事。
    const release = (fn: (() => void) | null) => {
      try {
        const pending = fn?.() as unknown;
        if (pending && typeof (pending as Promise<void>).catch === 'function') void (pending as Promise<void>).catch(() => {});
      } catch { /* the listener is gone either way */ }
    };
    void (async () => {
      try {
        const { getCurrent, onOpenUrl } = await import('@tauri-apps/plugin-deep-link');
        const current = await getCurrent().catch(() => null);
        for (const url of current ?? []) handle(url);
        const unlisten = await onOpenUrl((urls) => { for (const url of urls ?? []) handle(url); });
        if (active) stop = unlisten; else release(unlisten);
      } catch {
        // 没有 deep-link 运行环境时保持现有工作台行为。
      }
    })();
    return () => { active = false; release(stop); };
  }, []);

  async function loadBootstrap() {
    if (!nativeAvailable) return;
    setLoading(true);
    setError(null);
    try {
      const [loadedBootstrap, loadedCatalog] = await Promise.all([native.getBootstrap(), native.listCliAdapters()]);
      setBootstrap(loadedBootstrap);
      setCatalog(loadedCatalog);
      setLoaded(true);
    } catch (value) {
      setLoaded(false);
      setError(shellError(value));
    } finally {
      setLoading(false);
    }
  }

  async function refreshAfterImport() {
    if (!nativeAvailable) return;
    const sequence = ++refreshSequence.current;
    const edits = { ...preferenceEdits.current };
    try {
      const [nextBootstrap, nextCatalog] = await Promise.all([native.getBootstrap(), native.listCliAdapters()]);
      if (sequence !== refreshSequence.current) return;
      // Preserve choices made after this read began, while still accepting the
      // imported catalog and unrelated settings from the same refresh.
      setBootstrap((current) => ({ ...nextBootstrap, preferences: {
        ...nextBootstrap.preferences,
        theme: edits.theme === preferenceEdits.current.theme ? nextBootstrap.preferences.theme : current.preferences.theme,
        remote_ssh_enabled: edits.remote_ssh_enabled === preferenceEdits.current.remote_ssh_enabled ? nextBootstrap.preferences.remote_ssh_enabled : current.preferences.remote_ssh_enabled,
        agent_teams_enabled: edits.agent_teams_enabled === preferenceEdits.current.agent_teams_enabled ? nextBootstrap.preferences.agent_teams_enabled : current.preferences.agent_teams_enabled,
        agent_teams_auto_resume: edits.agent_teams_auto_resume === preferenceEdits.current.agent_teams_auto_resume ? nextBootstrap.preferences.agent_teams_auto_resume : current.preferences.agent_teams_auto_resume,
        tool_icons: edits.tool_icons === preferenceEdits.current.tool_icons ? nextBootstrap.preferences.tool_icons : current.preferences.tool_icons,
        language: edits.language === preferenceEdits.current.language ? nextBootstrap.preferences.language : current.preferences.language,
        notifications: edits.notifications === preferenceEdits.current.notifications ? nextBootstrap.preferences.notifications : current.preferences.notifications,
      } }));
      if (edits.managed !== preferenceEdits.current.managed) {
        setCatalog(current => current ? { ...nextCatalog, managedIds: current.managedIds } : nextCatalog);
      } else if (workspaceDirty.current) {
        pendingCatalog.current = nextCatalog;
        setCatalog((current) => current ? { ...nextCatalog, managedIds: current.managedIds } : nextCatalog);
      } else { pendingCatalog.current = null; setCatalog(nextCatalog); }
    } catch (value) { setError(shellError(value)); }
  }

  useLayoutEffect(() => {
    const internals = (window as Window & { __TAURI_INTERNALS__?: { metadata?: unknown } }).__TAURI_INTERNALS__;
    if (!nativeAvailable || !internals?.metadata) return;
    if (windowChrome) document.documentElement.dataset.native = windowChrome;
    // Release builds load from tauri://localhost or http://tauri.localhost; the dev server has a port and keeps Inspect.
    if (location.port !== '') return;
    // The WebView menu (Back / Reload / Print) is not part of a desktop app. Keep it where it helps:
    // text fields (cut, copy, paste) and an active text selection (copy).
    const onContextMenu = (event: MouseEvent) => {
      if (isEditableTarget(event.target) || (window.getSelection()?.toString() ?? '') !== '') return;
      event.preventDefault();
    };
    window.addEventListener('contextmenu', onContextMenu);
    return () => window.removeEventListener('contextmenu', onContextMenu);
  }, []);
  useLayoutEffect(() => {
    if (windowMaximized) document.documentElement.dataset.maximized = '';
    else delete document.documentElement.dataset.maximized;
  }, [windowMaximized]);
  useEffect(() => {
    const mode = bootstrap.preferences.theme;
    const apply = () => {
      const resolved = mode === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : mode;
      document.documentElement.dataset.theme = resolved;
      if (!nativeAvailable) return;
      try {
        const appWindow = getCurrentWindow();
        void appWindow.setTheme(mode === 'system' ? null : mode).catch(() => {});
        const background = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
        void appWindow.setBackgroundColor(background).catch(() => {});
      } catch { void 0; }
    };
    apply();
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [bootstrap.preferences.theme]);
  useEffect(() => {
    const saved = bootstrap.preferences.language;
    if (saved === 'zh' || saved === 'en') {
      applyStoredLanguage(saved);
      return;
    }
    if (!nativeAvailable) return;
    const local = readStoredLanguage();
    if (!local) return;
    let cancelled = false;
    ++preferenceEdits.current.language;
    void native.setLanguage(local).then((next) => {
      // Keep the local language if migration returns no usable preference.
      const language = next?.preferences?.language;
      if (!cancelled && (language === 'zh' || language === 'en')) {
        setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, language } }));
      }
    }).catch(() => {}).finally(() => { ++preferenceEdits.current.language; });
    return () => { cancelled = true; };
  }, [bootstrap.preferences.language]);

  const updateOffer = useUpdateOffer();
  const goRef = useRef<(next: Page) => void>(() => {});
  const newSessionRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let pendingSearch = 0;
    const onKey = (event: KeyboardEvent) => {
      cancelAnimationFrame(pendingSearch);
      const openDialogs = [...document.querySelectorAll('dialog[open]')];
      const anyDialogOpen = openDialogs.length > 0;
      const onlySettingsOpen = openDialogs.length === 1 && openDialogs[0].getAttribute('data-settings-modal') === 'true';

      const terminalFocused = event.target instanceof Element && Boolean(event.target.closest('.xterm'));
      const modalBlocked = anyDialogOpen && !onlySettingsOpen;
      const paletteTrigger = shouldOpenWorkbenchPalette(event, { mac: isMac, terminalFocused, modalOpen: modalBlocked })
        || (!terminalFocused && !modalBlocked && withMod(event) && !event.repeat && (event.key.toLowerCase() === 'k' || event.code === 'KeyK'));
      if (paletteTrigger) {
        event.preventDefault();
        if (onlySettingsOpen) setSettingsOpen(false);
        setPaletteOpen(true);
        return;
      }
      if (withMod(event) && !event.shiftKey && !event.altKey && (event.key === ',' || event.code === 'Comma' || (event.key === '6' && (activePage.current !== 'sessions' || onlySettingsOpen))) && !event.repeat) {
        if (anyDialogOpen && !onlySettingsOpen) return;
        event.preventDefault();
        openSettingsRef.current();
        return;
      }
      if (!event.defaultPrevented && isSidebarShortcut(event, { mac: isMac, terminalFocused, modalOpen: anyDialogOpen })) {
        event.preventDefault();
        toggleSidebarRef.current();
        return;
      }
      if (event.key === '?' && !withMod(event) && !event.altKey && !isEditableTarget(event.target)) {
        if (anyDialogOpen && !onlySettingsOpen) return;
        event.preventDefault();
        setHelpOpen(true);
        return;
      }
      const findShortcut = withMod(event) && event.key.toLowerCase() === 'f';
      const slashShortcut = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditableTarget(event.target);
      if (findShortcut || slashShortcut) {
        if (anyDialogOpen) return;
        const input = [...document.querySelectorAll<HTMLInputElement>('main input[data-page-search]')].find((item) => item.getClientRects().length);
        // A narrow record reader replaces the list. In split view, respect focus inside the
        // transcript and leave the page shortcut available from the list.
        if (activePage.current === 'records' && !event.isComposing && event.keyCode !== 229) {
          const reader = document.querySelector<HTMLElement>('main [data-reader-root]');
          const find = reader?.querySelector<HTMLButtonElement>('[data-reader-find]');
          if (find?.getClientRects().length && (!input || (findShortcut && !event.shiftKey && reader?.contains(event.target as Node)))) {
            event.preventDefault();
            const field = reader?.querySelector<HTMLInputElement>('[data-reader-query]');
            if (field) { field.focus(); field.select(); }
            else find.click();
            return;
          }
        }
        if (input) {
          event.preventDefault();
          input.focus();
          input.select();
        } else if (document.querySelector('main .skeleton-page') && ['library', 'records'].includes(activePage.current)) {
          event.preventDefault();
          const requestedPage = activePage.current;
          const deadline = performance.now() + 5000;
          const focusWhenLoaded = () => {
            if (activePage.current !== requestedPage || performance.now() > deadline || document.querySelector('dialog[open]') || isEditableTarget(document.activeElement)) return;
            const search = [...document.querySelectorAll<HTMLInputElement>('main input[data-page-search]')].find((item) => item.getClientRects().length);
            if (search) { search.focus(); search.select(); }
            else pendingSearch = requestAnimationFrame(focusWhenLoaded);
          };
          pendingSearch = requestAnimationFrame(focusWhenLoaded);
        }
        return;
      }
      // Alt+N starts a session from any page. The workbench keeps its own Alt+N handler while open,
      // so this one only covers the other pages and opens the same new-session dialog there.
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.repeat && (event.code === 'KeyN' || event.key.toLowerCase() === 'n')) {
        const start = newSessionRef.current;
        if (!start || activePage.current === 'sessions' || anyDialogOpen || isEditableTarget(event.target)) return;
        event.preventDefault();
        start();
        return;
      }
      if (!withMod(event)) return;
      // R3: When the Workbench is active with sessions open, Mod+1..9 switches panes/sessions instead of top-level pages.
      if (activePage.current === 'sessions' && !onlySettingsOpen && !document.querySelector('[data-workbench-launcher]')) return;
      const index = Number(event.key) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= pages.length || (anyDialogOpen && !onlySettingsOpen)) return;
      event.preventDefault();
      if (onlySettingsOpen) setSettingsOpen(false);
      goRef.current(pages[index].id);
    };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(pendingSearch); window.removeEventListener('keydown', onKey); };
  }, []);

  const managed: string[] = nativeAvailable ? catalog?.managedIds ?? [] : bootstrap.preferences.managed_tools;
  const visible = (nativeAvailable ? catalog?.registered ?? [] : bootstrap.tools).filter((item) => managed.includes(item.id));
  hasVisibleToolsRef.current = visible.length > 0;
  visibleToolIdsRef.current = new Set(visible.map((item) => item.id));
  const visibleDescriptors = useMemo(() => (catalog?.registered ?? []).filter((item) => catalog?.managedIds.includes(item.id)), [catalog]);
  const selectedTool = visible.some((item) => item.id === tool) ? tool : visible[0]?.id;
  selectedToolRef.current = selectedTool;
  const selectedToolName = visible.find((item) => item.id === selectedTool)?.name ?? selectedTool;
  const title: [string, string] = [t(`common.pages.${page}.title`), page === 'records' && remoteTargetId !== 'local' ? t('records.page.remoteSubtitle') : t(`common.pages.${page}.subtitle`)];
  // The tools workspace carries the page heading inside its own first row, beside the CLI switcher.
  const toolsOwnHeading = page === 'connections' && nativeAvailable && loaded && !loading && !!selectedTool;
  const brandLatin = t('common.shell.brandLatin');
  // The window title names the current page, so the taskbar and the WebView title match
  // what the sidebar marks as current, and it follows a language change immediately.
  useEffect(() => {
    document.title = title[0] === brandLatin ? brandLatin : `${title[0]} · ${brandLatin}`;
  }, [title[0], brandLatin]);

  async function go(next: Page) {
    return transition(next);
  }
  async function transition(next: Page, host = activeHost.current) {
    if (transitionPending.current) return false;
    setSettingsOpen(false);
    const previousPage = activePage.current;
    const previousHost = activeHost.current;
    if (next === previousPage && host === previousHost) return true;
    const changingHost = host !== previousHost;
    const sourceIdentity = activeIdentity.current;
    // Only a host change needs an enabled, loaded destination. A page-only move stays on the
    // current host even while its list is loading or failed to load.
    const destination = changingHost && host !== 'local' ? availableHosts.current.find(target => target.id === host && target.enabled) : null;
    if (changingHost && host !== 'local' && !destination) return false;
    const destinationIdentity = destination ? JSON.stringify(destination) : '';
    const valid = () => activePage.current === previousPage && activeHost.current === previousHost
      && activeIdentity.current === sourceIdentity
      && (!changingHost || host === 'local' || availableHosts.current.some(target => target.id === host && target.enabled && JSON.stringify(target) === destinationIdentity));
    transitionPending.current = true;
    try {
      if (!await canLeave(next, valid, changingHost) || !valid()) return false;
      pageScroll.save();
      activePage.current = next;
      setPage(next);
      if (next !== previousPage || changingHost) setSpotlight(null);
      if (changingHost) {
        activeHost.current = host;
        setRemoteTargetId(host);
        try { localStorage.setItem('cliora:remote-target', host); } catch { /* optional preference */ }
        window.dispatchEvent(new CustomEvent('cliora:remote-target-changed', { detail: host }));
      }
      if (loaded) setError(null);
      requestAnimationFrame(focusPageHeading);
      return true;
    } finally { transitionPending.current = false; }
  }
  transitionRef.current = transition;
  goRef.current = go;
  const canStartSession = nativeAvailable && visibleDescriptors.some((item) => item.launchForm !== 'desktop');
  function startNewSession() {
    window.dispatchEvent(new CustomEvent('cliora:open-remote-session-request', { detail: { targetId: remoteTargetId } }));
  }
  newSessionRef.current = canStartSession ? startNewSession : null;

  /** Every quota entry opens the same view: what it is about is found and focused there. */
  const openRecordsView = useCallback((tab: 'usage' | 'quota', focus?: { queryId?: string | null; toolId?: string | null }) => {
    void transitionRef.current('records', 'local').then((allowed) => {
      if (!allowed) return;
      pageScroll.cancel();
      setScrollIntent((value) => value + 1);
      setRecordsTabIntent((prev) => ({ tab, focus, token: Math.max(Date.now(), (prev?.token ?? 0) + 1) }));
    });
  }, [pageScroll.cancel]);
  const openRecordsUsage = useCallback(() => openRecordsView('usage'), [openRecordsView]);
  const openQuotaView = useCallback(() => openRecordsView('quota'), [openRecordsView]);

  // The header CLI switcher, Doctor cross-CLI actions, and palette tool/profile items share one
  // channel. On the tools page only the open sequence moves, so ToolWorkspace's own discard prompt
  // is the single confirmation.
  function openTool(id: string, intent: WorkspaceOpenIntent | null = null) {
    setTool(id);
    setToolIntent(intent);
    setToolOpenSequence((value) => value + 1);
    if (activePage.current !== 'connections') void go('connections');
  }

  async function revealProject(id: string) {
    if (await go('home')) { pageScroll.cancel(); setScrollIntent(value => value + 1); setSpotlight({ target: 'project', id, token: Date.now() }); }
  }

  async function revealLibraryItem(kind: LibraryKind, id: string) {
    if (await go('library')) { pageScroll.cancel(); setScrollIntent(value => value + 1); setSpotlight({ target: 'library', kind, id, token: Date.now() }); }
  }

  async function openMcpLibrary(definitionId: string) {
    if (await go('library')) { pageScroll.cancel(); setScrollIntent(value => value + 1); setSpotlight({ target: 'mcp', id: definitionId, token: ++mcpIntentToken.current, source: 'connections' }); }
  }

  async function openSkillLibrary(packageId?: string) {
    if (await go('library')) { pageScroll.cancel(); setScrollIntent(value => value + 1); setSpotlight({ target: 'skill', id: packageId ?? '', token: ++skillIntentToken.current, source: 'connections' }); }
  }

  /** Opens what a flow just stored. It is on this computer, whichever host the page showed. */
  async function openSavedAsset(asset: SavedAsset) {
    if (asset.kind === 'memory') {
      if (!visibleDescriptors.some((item) => item.id === asset.toolId)) { toasts.showError(t('common.flow.cliHidden')); return; }
      if (!await transition('connections', 'local')) return;
      openTool(asset.toolId, { resource: 'memory', memory: asset });
      return;
    }
    if (!await transition('library', 'local')) return;
    pageScroll.cancel();
    setScrollIntent(value => value + 1);
    setSpotlight(asset.kind === 'prompt'
      ? { target: 'library', kind: 'prompt', id: asset.id, token: Date.now() }
      : { target: 'skill', id: asset.id, token: ++skillIntentToken.current });
  }
  const openSavedRef = useRef(openSavedAsset); openSavedRef.current = openSavedAsset;
  const openSaved = useCallback((asset: SavedAsset) => { void openSavedRef.current(asset); }, []);

  async function openToolSkills() {
    if (!await go('connections')) return;
    const supportsSkills = (item: AdapterDescriptor) => remoteTargetId !== 'local'
      ? (item.remoteSkillDirectories ? item.remoteSkillDirectories.length > 0 : item.remoteResources ? !!item.remoteResources.skillRoot : item.management?.skills === true)
      : (item.management?.skills ?? true);
    const targetTool = visibleDescriptors.find((item) => item.id === selectedTool && supportsSkills(item))?.id
      ?? visibleDescriptors.find(supportsSkills)?.id
      ?? selectedTool;
    setSpotlight(null);
    if (targetTool) {
      setTool(targetTool);
      setToolIntent({ resource: 'skills' });
      setToolOpenSequence((value) => value + 1);
    }
  }

  // Same command and confirmation flow as the Records list, with Records' default mode.
  // `host` lets an inbound link name the host the session actually lives on: the focus it sets
  // survives a refused switch, so the batch is still found on the next visit.
  function openWorkbenchSession(sessionId: string, host?: string) {
    const focus = () => {
      setWorkbenchFailure(null);
      setWorkbenchFocus(sessionId);
      setWorkbenchToken((value) => value + 1);
    };
    if (host) void transitionRef.current('sessions', host).then(focus);
    else {
      focus();
      void go('sessions');
    }
  }

  function openWorkbenchFailure(failure: WorkbenchFailure) {
    setWorkbenchFailure(failure);
    setWorkbenchToken((value) => value + 1);
    void go('sessions');
  }

  /** Resume an indexed conversation; the palette and the home recents share this flow. */
  async function resumePaletteSession(id: string, known?: HistorySession, shown?: LaunchMode): Promise<'workbench' | 'terminal' | 'failed'> {
    // Like 恢复指定会话, a resume follows the CLI default mode when that CLI has one.
    const session = known ?? paletteSessions.find((item) => item.id === id);
    const knownToolId = session?.toolId;
    const descriptor = (catalog?.registered ?? []).find((item) => item.id === knownToolId);
    // A failed read is not replaced by older settings: normal mode, and it is said.
    let unread = false;
    const settings = await withinSettingsLimit(native.getLaunchSettings()).catch(() => { unread = true; return null; });
    if (unread) toasts.showWarning(t('home.launcher.settingsUnreadMode'));
    const { request, mode } = recentResumePlan(descriptor, settings, session, shown);
    try {
      const result = request ? await native.launchCli(request) : await native.resumeHistorySession(id, mode);
      const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
      if (skippedNotice) toasts.showWarning(skippedNotice);
      const opened = workbenchSessionId(result);
      if (opened) { openWorkbenchSession(opened); return 'workbench'; }
      return 'terminal';
    } catch (value) {
      if (request) {
        openWorkbenchFailure({ detail: formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')), retry: { kind: 'launch', request } });
        return 'failed';
      }
      const desktop = descriptor?.launchForm === 'desktop';
      if (await failedInWorkbench(desktop)) {
        openWorkbenchFailure({ detail: formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')), retry: { kind: 'resume', id, mode } });
        return 'failed';
      }
      const detail = launchFailureDetail(value);
      setError(detail ? { code: 'terminal_command_too_long', message: detail, action: '', data_directory: null } : shellError(value));
      return 'failed';
    }
  }

  function finishOnboarding(next: 'ready' | null) {
    completeOnboarding();
    onboardingReopened.current = false;
    setOnboarding(next);
    if (nativeAvailable) void native.setOnboardingCompleted(true).catch(() => {});
  }

  // Decided once per launch: only a fresh install has onboarding_completed=false in SQLite. An upgraded
  // database defaults to true, so nobody who finished or closed the guide sees it again.
  useEffect(() => {
    if (!nativeAvailable || !loaded || onboardingEvaluated.current) return;
    onboardingEvaluated.current = true;
    const start = onboardingStart({ saved: bootstrap.preferences.onboarding_completed, local: readOnboardingComplete(), managed: managed.length });
    if (start === 'show') setOnboarding('setup');
    else if (start === 'finish') finishOnboarding(null);
    if (start !== 'check') return;
    let active = true;
    void (async () => {
      try {
        const projects = await native.listProjects();
        if (!active || !Array.isArray(projects) || projects.length > 0) return;
        const items = await native.listPortableItems();
        if (!active || !Array.isArray(items)) return;
        if (!items.some((item) => item.kind === 'profile')) setOnboarding('setup');
      } catch { /* Keep the guide hidden when the fresh state cannot be confirmed. */ }
    })();
    return () => { active = false; };
  }, [loaded, managed.length, bootstrap.preferences.onboarding_completed]);

  // One enabled CLI is all the guide asks for, wherever it was enabled. Opened again by hand, it stays.
  useEffect(() => {
    if (onboarding === 'setup' && managed.length > 0 && !onboardingReopened.current) finishOnboarding(page === 'home' ? 'ready' : null);
    else if (onboarding === 'ready' && page !== 'home') setOnboarding(null);
  }, [onboarding, managed.length, page]);

  function reopenOnboardingGuide() {
    setSettingsOpen(false);
    reopenOnboarding();
    onboardingReopened.current = true;
    setOnboarding('setup');
    if (nativeAvailable) void native.setOnboardingCompleted(false).catch(() => {});
    void go('home');
  }

  async function batchEnableManagedTools(ids: string[]) {
    if (!nativeAvailable || busy || !ids.length) throw new Error(t('settings.managed.failed'));
    const next = [...new Set([...managed, ...ids])];
    ++preferenceEdits.current.managed;
    setBusy(true);
    setError(null);
    try {
      const saved = await native.setRegisteredManagedTools(next);
      if (!ids.every(id => saved.managedIds.includes(id))) throw new Error(t('settings.managed.failed'));
      pendingCatalog.current = null;
      setCatalog(saved);
    } finally {
      ++preferenceEdits.current.managed;
      setBusy(false);
    }
  }

  /** Enabling from the guide or from the empty workbench. */
  const toolSetup: ToolSetup = {
    managed, busy,
    onEnable: async ids => {
      await batchEnableManagedTools(ids);
      if (onboarding === 'setup') finishOnboarding(activePage.current === 'home' ? 'ready' : null);
    },
    onInstall: async id => {
      await batchEnableManagedTools([id]);
      openTool(id, { resource: 'config', openInstall: true });
    },
  };

  /** Opens the diagnostics in place of the tools page and remembers where they were opened from. */
  async function openDiagnostics(opener: HTMLElement | null, toolId: string | null = null, projectPath: string | null = null) {
    const from = activePage.current;
    if (diagnostics) return;
    if (!await go('connections')) return;
    setDiagnostics({ from, opener, toolId, projectPath });
  }
  async function closeDiagnostics() {
    if (!diagnostics) return;
    const { from, opener } = diagnostics;
    if (!await go(from)) return;
    setDiagnostics(null);
    returnFocus(opener);
  }
  // Going anywhere else ends them, also to a CLI on the tools page itself.
  useEffect(() => { if (page !== 'connections') setDiagnostics(null); }, [page]);
  useEffect(() => { setDiagnostics(null); }, [toolOpenSequence, trayRepair?.sequence]);

  function openAppUpdate() {
    openSettings({ tab: 'general', anchor: 'app-update' });
  }

  function openOnboardingToolSetup() {
    openSettings({ tab: 'tools', anchor: 'settings-managed' });
  }

  function openOnboardingConfigCreate() {
    // Without a managed CLI there is no configuration target yet; guide to step 1 instead
    // of landing on the empty tools page.
    if (!selectedTool) { openOnboardingToolSetup(); return; }
    setTool(selectedTool);
    setToolIntent({ create: true });
    setToolOpenSequence((value) => value + 1);
    void go('connections');
  }

  const { preference: densityPreference } = useInterfaceDensity();
  const libraryKindLabel = (kind: LibraryKind) => t(kind === 'prompt' ? 'library.page.promptShort' : 'library.page.ruleShort');
  const recentProjects = useMemo(() => [...paletteProjects].sort((a, b) => (b.lastOpened ?? 0) - (a.lastOpened ?? 0)), [paletteProjects]);
  const projectCommands: CommandItem[] = recentProjects.map((project, index) => ({
    id: `project-${project.id}`,
    group: t('common.palette.groupProjects'),
    label: project.name,
    subtitle: project.path ? shortPath(displayPath(project.path)) : undefined,
    hint: project.available ? t('common.palette.hintLocateProject') : t('common.palette.hintRebindProject'),
    keywords: project.path ?? '',
    icon: 'folder' as const,
    contextBoost: (page === 'home' ? 6 : 4) + (index < 5 ? 2 : 0),
    run: () => { void revealProject(project.id); },
  }));
  const liveSessionCommands: CommandItem[] = paletteLiveSessions.map((session) => {
    const toolLabel = (catalog?.registered ?? []).find((item) => item.id === session.toolId)?.name ?? session.toolId;
    const projectLabel = session.projectId ? paletteProjects.find((item) => item.id === session.projectId)?.name : '';
    const place = projectLabel || (session.directory ? shortPath(displayPath(session.directory)) : '');
    const origin = [toolLabel, place].filter(Boolean).join(' · ') || toolLabel;
    const sessionTitle = workbenchSessionTitle.current?.(session.id) ?? '';
    return {
      id: `live-session-${session.id}`,
      group: t('common.palette.groupActiveSessions'),
      label: sessionTitle || origin,
      subtitle: sessionTitle ? origin : undefined,
      hint: t('common.palette.hintSwitchSession'),
      keywords: `${toolLabel} ${session.toolId} ${projectLabel ?? ''} ${session.directory ?? ''}`,
      toolId: session.toolId,
      contextBoost: 7,
      run: () => openWorkbenchSession(session.id),
    };
  });
  const sessionCommands: CommandItem[] = paletteSessions.map((session, index) => {
    const sessionPlace = session.cwd ? shortPath(displayPath(session.cwd)) : '';
    return {
      id: `session-${session.id}`,
      group: t('common.palette.groupSessions'),
      label: session.title.trim() || t('common.palette.untitledSession'),
      subtitle: [sessionPlace, session.model].filter(Boolean).join(' · ') || undefined,
      hint: t('common.palette.hintResumeSession'),
      keywords: `${session.toolId} ${session.cwd ?? ''} ${session.model ?? ''}`,
      toolId: session.toolId,
      contextBoost: session.toolId === selectedTool ? 6 : 4,
      searchOnly: index >= 5,
      run: () => { void resumePaletteSession(session.id); },
      secondaryLabel: t('common.palette.hintOpenRecords'),
      onSecondary: () => { setRecordsTabIntent({ tab: 'sessions', sessionId: session.id, token: Date.now() }); void go('records'); },
    };
  });
  const pageCommands: CommandItem[] = [
    ...pages.map((item) => {
      const shortcut = pages.findIndex((pageItem) => pageItem.id === item.id);
      return {
        id: `page-${item.id}`,
        group: t('common.palette.groupPages'),
        label: t(`common.nav.${item.id}`),
        hint: shortcut >= 0 ? `${modLabel}+${shortcut + 1}` : undefined,
        keywords: item.id,
        icon: item.glyph,
        contextBoost: page === item.id ? 2 : 5,
        run: () => { void go(item.id); },
      };
    }),
    {
      id: 'page-settings',
      group: t('common.palette.groupPages'),
      label: t('common.nav.settings'),
      hint: `${modLabel}+,`,
      keywords: 'settings preferences 设置 偏好',
      icon: 'settings',
      contextBoost: 4,
      run: () => { openSettings(); },
    },
  ];
  const settingsKeywords: Record<SettingsTab, string> = {
    general: 'general theme language update tray 外观 主题 语言 更新 托盘 引导',
    tools: 'cli tools icons 工具 图标 管理',
    launch: 'launch terminal yolo font cursor sound agent team teams auto resume 启动 终端 模式 字号 光标 提示音 团队 协作 自动恢复',
    worktrees: 'worktree git branch 工作树 分支 仓库 清理',
    hosts: 'remote ssh host server 远程 主机 服务器 连接',
    mobile: mobileRemoteEnabled
      ? 'mobile phone remote control qr pair relay webhook ntfy bark audit 手机 远程控制 配对 二维码 中继 离线提醒 审计'
      : 'mobile phone remote control 手机 远程控制',
    migration: 'migration sync webdav backup bundle export import 迁移 同步 备份 导出 恢复 云端',
  };
  const settingsSectionCommands: CommandItem[] = settingsCategories.map((category) => ({
    id: `settings-${category.id}`,
    group: t('common.nav.settings'),
    label: category.label,
    hint: category.hint,
    keywords: settingsKeywords[category.id],
    icon: category.icon,
    searchOnly: true,
    run: () => { openSettings({ tab: category.id }); },
  }));
  const deepSectionCommands: CommandItem[] = [
    ...(nativeAvailable ? [{
      id: 'tools-diagnostics',
      group: t('common.palette.groupTools'),
      label: t('tools.doctor.open'),
      hint: t('tools.doctor.openHint'),
      keywords: 'doctor diagnose diagnostics check health environment 诊断 体检 检查 环境 修复 问题',
      icon: 'info' as const,
      contextBoost: 3,
      run: (opener?: HTMLElement | null) => void openDiagnostics(opener ?? null),
    }] : []),
    ...(nativeAvailable ? [{
      id: 'settings-agent-teams',
      group: t('common.nav.settings'),
      label: t('settings.agentTeams.title'),
      hint: t('settings.categories.launch'),
      keywords: 'agent team teams auto resume restart recover 团队 多会话 协作 自动恢复 设置',
      icon: 'user' as const,
      run: () => openSettings({ tab: 'launch', anchor: 'settings-agent-teams' }),
    }] : []),
    // One entry for any number of hosts: a host name, address or user finds it, and it opens the shared picker.
    ...(nativeAvailable && bootstrap.preferences.remote_ssh_enabled ? [{
      id: 'host-switch',
      group: t('common.host.label'),
      label: t('common.host.switch'),
      subtitle: remoteTargets.find((target) => target.id === remoteTargetId)?.name ?? t('common.host.local'),
      keywords: paletteOpen ? `remote ssh host 远程 主机 运行位置 ${remoteTargets.map((target) => `${target.name} ${target.user}@${target.host}`).join(' ')}` : '',
      icon: 'server' as const,
      searchOnly: true,
      run: () => openHostPicker(),
    }] : []),
    ...(remoteTargetId === 'local' ? [{
      id: 'records-usage',
      group: t('common.nav.records'),
      label: t('records.usage.title'),
      hint: t('records.page.usage'),
      keywords: 'usage token cost price billing 用量 统计 费用 价格 单价 趋势',
      icon: 'connections' as const,
      searchOnly: true,
      run: openRecordsUsage,
    }, {
      id: 'records-quota',
      group: t('common.nav.records'),
      label: t('tools.quotaOverview.title'),
      hint: t('records.page.quota'),
      keywords: 'quota limit remaining reset 额度 余量 限额 恢复',
      icon: 'connections' as const,
      searchOnly: true,
      run: openQuotaView,
    }] : []),
    {
      id: 'library-section-mcp',
      group: t('common.palette.groupLibrary'),
      label: 'MCP',
      hint: t('common.nav.library'),
      keywords: 'mcp server library 连接 服务器 分发 资料库',
      icon: 'connections' as const,
      searchOnly: true,
      run: () => { setLibrarySectionIntent({ section: 'mcp', token: Date.now() }); void go('library'); },
    },
    {
      id: 'library-section-skill',
      group: t('common.palette.groupLibrary'),
      label: 'Skill',
      hint: t('common.nav.library'),
      keywords: 'skill package zip 技能 资源包 导入 资料库',
      icon: 'package' as const,
      searchOnly: true,
      run: () => { setLibrarySectionIntent({ section: 'skill', token: Date.now() }); void go('library'); },
    },
  ];
  const libraryCommands: CommandItem[] = paletteLibrary.map(({ item, searchOnly }) => {
    const tags = (item.category ?? '').split(/[,，]/).map((tag) => tag.trim()).filter(Boolean).slice(0, 2).join(' · ');
    return {
      id: `library-${item.id}`,
      group: t('common.palette.groupLibrary'),
      label: item.title,
      subtitle: [libraryKindLabel(item.kind), tags].filter(Boolean).join(' · '),
      hint: t('common.palette.hintOpenItem'),
      keywords: `${libraryKindLabel(item.kind)} ${item.category ?? ''}`,
      icon: 'library' as const,
      contextBoost: page === 'library' ? 5 : 2,
      searchOnly,
      run: () => { void revealLibraryItem(item.kind, item.id); },
    };
  });
  const toolCommands: CommandItem[] = visible.map((item) => {
    const canWorkbench = nativeAvailable && (!('launchForm' in item) || item.launchForm !== 'desktop');
    return {
      id: `tool-${item.id}`,
      group: t('common.palette.groupTools'),
      label: item.name,
      hint: t('common.palette.hintOpenConfig'),
      keywords: item.id,
      toolId: item.id,
      contextBoost: item.id === selectedTool ? 8 : 3,
      run: () => openTool(item.id),
      secondaryLabel: canWorkbench ? t('common.palette.hintOpenWorkbench') : undefined,
      onSecondary: canWorkbench ? () => {
        window.dispatchEvent(new CustomEvent('cliora:open-remote-session-request', { detail: { targetId: remoteTargetId, toolId: item.id } }));
      } : undefined,
    };
  });
  async function switchPaletteProfile(item: { toolId: string; toolName: string; profileId: string; profileName: string }, target: ProfileTarget = { scope: 'global' }): Promise<boolean> {
    if (!nativeAvailable || activeHost.current !== 'local') return false;
    const { scope } = target;
    const projectPath = target.scope === 'project' ? target.path : '';
    // Without its folder a project switch is refused; it must never reach the global configuration.
    if (scope === 'project' && !projectPath.trim()) {
      toasts.showError(t('common.paletteSwitch.noFolder', { tool: item.toolName }));
      return false;
    }
    const pending = pendingProfileSwitches.current;
    if (pending.has(item.toolId)) {
      toasts.showWarning(t('common.paletteSwitch.pending', { tool: item.toolName }));
      return false;
    }
    pending.add(item.toolId);
    try {
      const outcome = await native.applyRegisteredNativeProfile(item.toolId, item.profileId, scope, projectPath || undefined, false);
      if (outcome.status === 'already_matching') {
        toasts.showNotice(t('common.paletteSwitch.alreadyMatching', { tool: item.toolName, profile: item.profileName }));
      } else {
        toasts.showNotice(`${t('common.paletteSwitch.switched', { tool: item.toolName, profile: item.profileName })} · ${t('common.paletteSwitch.nextSession')}`);
      }
      window.dispatchEvent(new CustomEvent('cliora:profile-switched', { detail: { toolId: item.toolId } }));
      return true;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? '';
      const message = err ? errorMessage(err, typeof err === 'string' ? err : '') : '';
      const isConflict = code === 'native_takeover_required'
        || /conflict|takeover|external|modified|changed|recovery|外部修改|请确认接管|不同的字段值|发生变化|冲突|恢复/i.test(`${code} ${message}`);
      if (isConflict) {
        let comparison: ApplyComparison | undefined;
        try {
          const compared = await native.compareRegisteredApplication(item.profileId, scope, projectPath);
          if (compared && compared.files.length > 0) comparison = compared;
        } catch { /* ToolWorkspace will retry compareRegisteredApplication on landing */ }
        toasts.showWarning(t('common.paletteSwitch.conflictWarning', { tool: item.toolName, profile: item.profileName }));
        if (activeHost.current === 'local') openTool(item.toolId, { resource: 'config', scope, projectPath, compareProfileId: item.profileId, comparison, preserveFeedback: true });
      } else {
        toasts.showError(t('common.paletteSwitch.failed', { tool: item.toolName, detail: message || t('common.operationFailed') }));
        if (activeHost.current === 'local') openTool(item.toolId, { resource: 'config', scope, projectPath, preserveFeedback: true });
      }
      return false;
    } finally {
      pending.delete(item.toolId);
    }
  }

  const profileSwitchCommands: CommandItem[] = remoteTargetId !== 'local' ? [] : paletteProfiles.map((item) => ({
    id: `profile-switch-${item.toolId}-${item.profileId}`,
    group: t('common.paletteSwitch.group'),
    label: t('common.paletteSwitch.label', { tool: item.toolName, profile: item.profileName }),
    subtitle: item.model || undefined,
    hint: item.active ? t('common.paletteSwitch.hintActive') : t('common.paletteSwitch.hintApply'),
    keywords: `${item.profileName} ${item.toolName} ${item.toolId} ${item.model} switch config profile 切换 配置`,
    toolId: item.toolId,
    contextBoost: 1,
    searchOnly: true,
    run: () => { void switchPaletteProfile(item); },
  }));

  // Starting a session is the most common action, so it leads the palette instead of trailing the actions.
  const startCommands: CommandItem[] = canStartSession ? [
    { id: 'new-session', group: t('common.palette.groupStart'), label: t('home.hero.newSession'), hint: `${altLabel}+N`, keywords: 'new session terminal 新建 会话 终端', icon: 'plus', contextBoost: 4, run: startNewSession },
  ] : [];
  const sidebarShut = sidebarFolded || focusLayout;
  const actionCommands: CommandItem[] = [
    ...(wideShell ? [{ id: 'sidebar', group: t('common.palette.groupActions'), label: sidebarShut ? t('common.shell.sidebarExpand') : t('common.shell.sidebarCollapse'), hint: `${modLabel}+\\`, icon: sidebarShut ? 'sidebarOpen' as const : 'sidebarClose' as const, run: toggleSidebar }] : []),
    ...themes.map((item) => ({ id: `theme-${item.id}`, group: t('common.palette.groupActions'), label: t(`common.theme.${item.id}`), hint: bootstrap.preferences.theme === item.id ? t('common.theme.current') : t('common.theme.switch'), icon: item.glyph, run: () => { if (bootstrap.preferences.theme !== item.id) void updateTheme(item.id); } })),
    ...INTERFACE_DENSITY_PREFERENCES.map((value) => ({ id: `density-${value}`, group: t('common.palette.groupActions'), label: t('common.palette.density', { density: t(`settings.density.${value}`) }), hint: densityPreference === value ? t('common.theme.current') : t('common.theme.switch'), keywords: `density compact standard relaxed size 密度 紧凑 标准 宽松 大小 ${value}`, icon: 'sliders' as const, searchOnly: true, run: () => setInterfaceDensity(value) })),
    { id: 'help', group: t('common.palette.groupActions'), label: t('common.shortcuts.title'), hint: '?', icon: 'info', run: () => setHelpOpen(true) },
  ];
  const activeWorkbenchCommands = page === 'sessions' ? workbenchPaletteCommands : [];
  const wbSessionCommands = activeWorkbenchCommands.filter((item) => item.category === 'sessions');
  const wbActionCommands = activeWorkbenchCommands.filter((item) => item.category === 'actions');
  const wbProjectCommands = activeWorkbenchCommands.filter((item) => item.category === 'pages');
  const hasWorkbenchContext = activeWorkbenchCommands.length > 0;
  const hasRecentWork = wbSessionCommands.length > 0 || liveSessionCommands.length > 0 || projectCommands.length > 0 || sessionCommands.some((item) => !item.searchOnly);
  const commands: CommandItem[] = hasWorkbenchContext
    ? [
      ...wbActionCommands,
      ...wbSessionCommands,
      ...pageCommands,
      ...toolCommands,
      ...profileSwitchCommands,
      ...wbProjectCommands,
      ...sessionCommands,
      ...libraryCommands,
      ...deepSectionCommands,
      ...settingsSectionCommands,
      ...actionCommands,
      ...projectCommands.map((item) => ({ ...item, searchOnly: true })),
    ]
    : hasRecentWork
      ? [
        ...startCommands,
        ...liveSessionCommands,
        ...projectCommands.slice(0, 5),
        ...sessionCommands,
        ...pageCommands,
        ...toolCommands,
        ...profileSwitchCommands,
        ...libraryCommands,
        ...deepSectionCommands,
        ...settingsSectionCommands,
        ...actionCommands,
        ...projectCommands.slice(5),
      ]
      : [
        ...startCommands,
        ...pageCommands,
        ...toolCommands,
        ...profileSwitchCommands,
        ...libraryCommands,
        ...deepSectionCommands,
        ...settingsSectionCommands,
        ...actionCommands,
      ];

  async function updateManaged(id: string, checked: boolean) {
    if (!nativeAvailable || busy || !catalog) return false;
    if (checked === managed.includes(id)) return true;
    const next = checked ? [...managed, id] : managed.filter((item) => item !== id);
    // A cancelled CLI switch can leave the shell's requested tool different
    // from the one whose draft the workspace is actually displaying.
    const discardsDraft = workspaceDirty.current && !checked && id === (workspaceTool.current || selectedTool);
    if (discardsDraft) {
      const accepted = await confirmAction(t('settings.managed.dirty'), () => workspaceDirty.current, {
        title: t('common.app.leaveDirtyTitle'), confirmLabel: t('common.app.leaveDirtyConfirm'), destructive: true,
      });
      if (!accepted) return false;
    }
    ++preferenceEdits.current.managed;
    setBusy(true); setError(null);
    try {
      const saved = await native.setRegisteredManagedTools(next);
      if (saved.managedIds.includes(id) !== checked) throw new Error(t('settings.managed.failed'));
      // Keep the editor intact when the write failed or the user cancelled.
      if (discardsDraft) {
        workspaceDirty.current = false;
        setWorkspaceDiscard(value => value + 1);
      }
      pendingCatalog.current = null;
      setCatalog(saved);
      return true;
    } finally { ++preferenceEdits.current.managed; setBusy(false); }
  }

  async function updateTheme(theme: Theme) {
    if (!nativeAvailable) { setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, theme } })); return; }
    if (busy) return;
    ++preferenceEdits.current.theme;
    setBusy(true); setError(null);
    try {
      const next = await native.setTheme(theme);
      setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, theme: next.preferences.theme } }));
    }
    catch (value) { setError(shellError(value)); }
    finally { ++preferenceEdits.current.theme; setBusy(false); }
  }
  const updateThemeRef = useRef(updateTheme);
  updateThemeRef.current = updateTheme;
  const handleThemeChange = useCallback((next: Theme) => {
    void updateThemeRef.current(next);
  }, []);
  const openHomePage = useCallback(() => { void goRef.current('home'); }, []);
  const openRecordsPage = useCallback(() => { void goRef.current('records'); }, []);
  const openLibraryPage = useCallback(() => { void goRef.current('library'); }, []);
  const openToolFromWorkbench = useCallback((id: string, resource?: 'config' | 'skills') => {
    setTool(id);
    setToolIntent(resource ? { resource } : null);
    setToolOpenSequence((value) => value + 1);
    if (activePage.current !== 'connections') void goRef.current('connections');
  }, []);

  async function updateRemoteSsh(enabled: boolean) {
    if (!nativeAvailable || busy) return;
    ++preferenceEdits.current.remote_ssh_enabled;
    setBusy(true); setError(null);
    try {
      const next = await native.setRemoteSshEnabled(enabled);
      setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, remote_ssh_enabled: next.preferences.remote_ssh_enabled } }));
    }
    catch (value) { setError(shellError(value)); }
    finally { ++preferenceEdits.current.remote_ssh_enabled; setBusy(false); }
  }

  /** The settings row shows a failure itself, next to the switch that keeps its value. */
  async function updateAgentTeams(enabled: boolean) {
    if (!nativeAvailable) return;
    ++preferenceEdits.current.agent_teams_enabled;
    setBusy(true);
    try {
      const next = await native.setAgentTeamsEnabled(enabled);
      setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, agent_teams_enabled: next.preferences.agent_teams_enabled } }));
    }
    finally { ++preferenceEdits.current.agent_teams_enabled; setBusy(false); }
  }

  async function updateAgentTeamsAutoResume(enabled: boolean) {
    if (!nativeAvailable) return;
    ++preferenceEdits.current.agent_teams_auto_resume;
    setBusy(true);
    try {
      const next = await native.setAgentTeamsAutoResume(enabled);
      setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, agent_teams_auto_resume: next.preferences.agent_teams_auto_resume } }));
    }
    finally { ++preferenceEdits.current.agent_teams_auto_resume; setBusy(false); }
  }

  async function updateNotifications(next: NotificationPreferences) {
    if (!nativeAvailable) { setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, notifications: next } })); return; }
    if (busy) return;
    ++preferenceEdits.current.notifications;
    setBusy(true); setError(null);
    try {
      const result = await native.setNotificationSettings(next);
      setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, notifications: result.preferences.notifications } }));
    }
    catch (value) { setError(shellError(value)); throw value; }
    finally { ++preferenceEdits.current.notifications; setBusy(false); }
  }

  async function updateIcon(toolId: string, dataUrl: string | null) {
    if (!nativeAvailable || busy) throw new Error(t('settings.icons.repick'));
    ++preferenceEdits.current.tool_icons;
    setBusy(true); setError(null);
    try {
      const next = await native.setToolIcon(toolId, dataUrl);
      setBootstrap((current) => ({ ...current, preferences: { ...current.preferences, tool_icons: next.preferences.tool_icons } }));
    }
    finally { ++preferenceEdits.current.tool_icons; setBusy(false); }
  }

  /** A folded entry shows its name beside the icon; an open one keeps the native tooltip. */
  const named = (text: string) => (sidebarFolded ? { 'data-tip': text } : { title: text });
  const navItem = (item: typeof pages[number], index: number) => {
    const label = t(`common.nav.${item.id}`);
    const itemTitle = t('common.nav.itemTitle', { label, shortcut: `${modLabel}+${index + 1}` });
    const live = item.id === 'sessions' ? liveSessionCount : 0;
    // On the workbench its own list says which sessions wait; elsewhere this entry is the only sign.
    const waiting = item.id === 'sessions' && page !== 'sessions' ? waitingSessionCount : 0;
    const count = (value: number) => value > 99 ? '99+' : value;
    const counts = [waiting > 0 && t('common.nav.waitingSessions', { count: waiting }), live > 0 && t('common.nav.liveSessions', { count: live })].filter(Boolean);
    return <button
      key={item.id}
      type="button"
      className={page === item.id ? 'active' : ''}
      hidden={navHidden(item.id)}
      aria-label={label}
      aria-current={page === item.id ? 'page' : undefined}
      aria-keyshortcuts={`${modAria}+${index + 1}`}
      aria-description={sidebarFolded && counts.length ? counts.join(' · ') : undefined}
      {...named(sidebarFolded ? [itemTitle, ...counts].join('\n') : [itemTitle, ...counts].join(' · '))}
      onClick={() => { if (item.id === 'connections' && diagnostics) setDiagnostics(null); void go(item.id); }}
    >
      <span className="nav-glyph" aria-hidden="true"><Icon name={item.glyph} size={18} /></span>
      <span className="nav-text">{label}</span>
      {waiting > 0 && <span className="nav-wait-pill" data-nav-waiting="" aria-hidden="true">{count(waiting)}</span>}
      {live > 0 && <span className="nav-live-pill" aria-hidden="true">{count(live)}</span>}
      {!counts.length && <kbd className="nav-key" aria-hidden="true">{modLabel} {index + 1}</kbd>}
    </button>;
  };
  const currentTheme = themes[Math.max(0, themes.findIndex((item) => item.id === bootstrap.preferences.theme))];
  const nextTheme = themes[(themes.indexOf(currentTheme) + 1) % themes.length];
  const themeLabel = `${t('common.theme.switch')} (${t(`common.theme.${currentTheme.id}`)} → ${t(`common.theme.${nextTheme.id}`)})`;
  const searchTitle = [
    t('common.shell.commandTitle', { shortcut: `${modLabel}+K` }),
    page === 'sessions' && !isMac && t('common.shell.terminalCommand', { shortcut: terminalPaletteKeys.join('+') }),
  ].filter(Boolean).join('\n');
  const mobileState = getMobileRemoteCapsuleState(mobileRemoteStatus);
  const mobileActive = mobileRemoteStatus?.activeDeviceCount ?? 0;
  const mobileText = mobileState === 'online' ? t('common.shell.mobileRemoteOnline', { count: mobileActive })
    : mobileState === 'error' ? t('common.shell.mobileRemoteError')
      : (mobileRemoteStatus?.pairedDeviceCount ?? 0) > 0 ? t('common.shell.mobileRemoteStandby') : t('common.shell.mobileRemoteReady');
  const mobileTitle = mobileState === 'online' ? t('common.shell.mobileRemoteTitleOnline', { count: mobileActive })
    : mobileState === 'error' ? t('common.shell.mobileRemoteTitleError') : t('common.shell.mobileRemoteTitleReady');
  const toggleLabel = sidebarShut ? t('common.shell.sidebarExpand') : t('common.shell.sidebarCollapse');
  const updateTitle = updateOffer ? t('common.shell.updateTitle', { version: updateOffer.version }) : '';
  const settingsTitle = t('common.nav.itemTitle', { label: t('common.nav.settings'), shortcut: `${modLabel}+,` });
  const themeValue = t(`common.nav.themeValue.${currentTheme.id}`);
  const themeItem = <button key="theme" type="button" role="menuitem" disabled={busy} onClick={() => void updateTheme(nextTheme.id)}><Icon name={currentTheme.glyph} size={16} /><span>{t('common.theme.switch')}</span><small>{themeValue}</small></button>;
  const settingsItem = <button key="settings" type="button" role="menuitem" aria-keyshortcuts={`${modAria}+,`} onClick={() => openSettings()}><Icon name="settings" size={16} /><span>{t('common.nav.settings')}</span><kbd>{modLabel}+,</kbd></button>;
  const pageMenuItem = (item: typeof pages[number], index: number) => <button key={item.id} type="button" role="menuitem" aria-current={page === item.id ? 'page' : undefined} aria-keyshortcuts={`${modAria}+${index + 1}`} onClick={() => void go(item.id)}><Icon name={item.glyph} size={16} /><span>{t(`common.nav.${item.id}`)}</span><kbd>{modLabel}+{index + 1}</kbd></button>;
  /** What did not fit in the expanded workbench's row. */
  const moreMenu = () => <>
    {pages.map((item, index) => yieldedNav.includes(item.id) ? pageMenuItem(item, index) : null)}
    {yieldedNav.includes('theme') && themeItem}
    {yieldedNav.includes('settings') && settingsItem}
  </>;
  /** Everything the folded workbench has no icon for. */
  const mobileFailed = mobileRemoteEnabled && mobileState === 'error';
  const issueHost = bootstrap.preferences.remote_ssh_enabled && hostIssue?.targetId === remoteTargetId ? remoteTargets.find((target) => target.id === remoteTargetId) : undefined;
  const currentHost = remoteTargets.find((target) => target.id === remoteTargetId);
  const hostLabel = `${t('common.host.label')}：${currentHost?.name ?? t('common.host.local')}`;
  const foldedMenu = () => <>
    {issueHost && hostIssue && <>
      <button type="button" role="menuitem" data-host-issue={issueHost.id} aria-description={hostIssue.detail} onClick={openHostManagement}><Icon name="server" size={16} /><span>{issueHost.name}</span><small data-tone="danger">{t('common.host.connectionError')}</small></button>
      <p className="menu-detail" aria-hidden="true">{hostIssue.detail}</p>
      <div role="separator" />
    </>}
    {updateOffer && <button type="button" role="menuitem" title={updateTitle} onClick={openAppUpdate}><Icon name="download" size={16} /><span>{t('common.shell.updateAvailable', { version: updateOffer.version })}</span><small data-tone="warning">{t('common.shell.updateAction')}</small></button>}
    {mobileRemoteEnabled && <button type="button" role="menuitem" title={mobileTitle} onClick={() => openMobileHandoff()}><Icon name="smartphone" size={16} /><span>{t('common.shell.mobileRemoteLabel')}</span><small data-tone={mobileFailed ? 'danger' : undefined}>{mobileText}</small></button>}
    {(updateOffer || mobileRemoteEnabled) && <div role="separator" />}
    {pages.map(pageMenuItem)}
    <button type="button" role="menuitem" aria-keyshortcuts={`${modAria}+K`} onClick={() => setPaletteOpen(true)}><Icon name="search" size={16} /><span>{t('common.nav.search')}</span><kbd>{modLabel}+K</kbd></button>
    {bootstrap.preferences.remote_ssh_enabled && <>
      <div role="separator" />
      <button type="button" role="menuitem" aria-haspopup="dialog" title={hostLabel} onClick={() => openHostPicker({ beside: true })}><Icon name={currentHost ? 'server' : 'laptop'} size={16} /><span style={{ maxWidth: 260 }}>{hostLabel}</span><Icon name="chevronRight" size={14} /></button>
    </>}
    <div role="separator" />
    {themeItem}
    {settingsItem}
  </>;
  const menuNotices = [issueHost && `${issueHost.name} · ${t('common.host.connectionError')}`, updateOffer && t('common.shell.updateAvailable', { version: updateOffer.version }), mobileFailed && `${t('common.shell.mobileRemoteLabel')} · ${mobileText}`].filter(Boolean);
  const menuLabel = [t('common.nav.menu'), ...menuNotices].join(' · ');
  /** The browser drops the click when the button moves away between press and release, as it can while
   *  startup settles the layout. A release where the button was pressed still counts. */
  function trackNavPress(event: React.PointerEvent<HTMLElement>) {
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (!button || event.button !== 0 || !event.isPrimary) return;
    const pressed = button.getBoundingClientRect();
    const { pointerId } = event;
    const finish = (end: PointerEvent) => {
      if (end.pointerId !== pointerId) return;
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      if (end.type !== 'pointerup') return;
      const { clientX: x, clientY: y } = end;
      const inside = x >= pressed.left && x <= pressed.right && y >= pressed.top && y <= pressed.bottom;
      // Still under the pointer: the ordinary click follows.
      if (inside && !button.contains(document.elementFromPoint(x, y))) button.click();
    };
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
  }
  // The session title bar doubles as the window title bar; every other view gets a band of its own.
  const windowBar = windowChrome && !(page === 'sessions' && wideShell && captionSlot);

  // One alert for a failed start: the cause, what to do about it and the retry stay together.
  const loadFailure = <EmptyState
    state="error"
    title={t('common.shell.loadFailedTitle')}
    detail={<>{error && <><strong>{error.message}</strong><br />{error.action}<br />{error.data_directory && <><code>{displayPath(error.data_directory)}</code><br /></>}</>}{t('common.shell.loadFailedDetail')}</>}
    action={<Button variant="primary" size="sm" className="empty-state-action" onClick={loadBootstrap}>{t('common.shell.loadFailedRetry')}</Button>}
  />;
  return <ToastScope toasts={toasts}><ToolIconsContext value={bootstrap.preferences.tool_icons ?? {}}><div className="shell" style={{ '--rail-w': `${initialSidebarWidth}px` } as React.CSSProperties} data-sidebar-collapsed={sidebarFolded || focusLayout} data-page={page} data-context={railDocked ? 'workbench' : undefined} data-focus={focusLayout || undefined} data-window-band={windowBar ? '' : undefined}>
    <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); const main = document.getElementById('main'); main?.focus(); main?.scrollTo({ top: 0 }); }}>{t('common.shell.skipToContent')}</a>
    <aside className="sidebar" ref={sidebarNode} aria-label={t('common.nav.mainLabel')}>
      {/* The top band is window title bar: it drags the window and, on macOS, holds the traffic lights. */}
      {windowChrome && <div className="titlebar-drag" {...windowDragRegionProps(windowChrome)} />}
      <div className="brand" title={sidebarFolded ? undefined : nativeAvailable ? t('common.shell.statusLocalTitle') : t('common.shell.statusPreviewTitle')} {...windowDragRegionProps(windowChrome)}>
        <img className="brandmark" src={brandIcon} alt="" />
        <strong className="brand-name" aria-hidden="true">{brandLatin}</strong>
        <span className="sidebar-status sr-only">{nativeAvailable ? t('common.shell.statusLocal') : t('common.shell.statusPreview')}</span>
      </div>
      {/* The workbench's session list. The navigation follows it: a column of names on the pages, one row
          of icons under the list, one menu button when folded. The buttons keep their nodes throughout,
          so a press or the keyboard focus on one survives a change of layout. */}
      <div className="sidebar-context" id="sidebar-context" ref={setRailHost} hidden={!railDocked} />
      <nav className="nav" id="main-navigation" ref={navRow} aria-label={t('common.nav.label')} style={{ '--nav-shown': NAV_COUNT - yieldedNav.length + (yieldedNav.length ? 1 : 0) } as React.CSSProperties} onPointerDown={trackNavPress} {...(!wideShell ? windowDragRegionProps(windowChrome, 'self') : {})}>
        <div className="nav-group" data-group="search">
          <button type="button" className="sidebar-command" hidden={navHidden('search')} aria-label={searchTitle} {...named(searchTitle)} aria-keyshortcuts={`${modAria}+K`} onClick={() => setPaletteOpen(true)}><span className="nav-glyph" aria-hidden="true"><Icon name="search" size={16} /></span><span className="nav-text">{t('common.nav.search')}</span><kbd className="nav-hint" aria-hidden="true">{modLabel} K</kbd></button>
        </div>
        <div className="nav-group" data-group="pages">{pages.map(navItem)}</div>
        <div className="nav-group" data-group="app">
          {updateOffer && <button type="button" className="sidebar-update" hidden={railDocked && sidebarFolded} {...named(updateTitle)} aria-label={updateTitle} onClick={openAppUpdate}><span className="nav-glyph" aria-hidden="true"><Icon name="download" size={16} /></span><span className="nav-text">{t('common.shell.updateAvailable', { version: updateOffer.version })}</span><span className="nav-hint" aria-hidden="true">{t('common.shell.updateAction')}</span></button>}
          {bootstrap.preferences.remote_ssh_enabled && !(railDocked && sidebarFolded) && <div className="sidebar-host"><HostSwitcher targets={remoteTargets} value={remoteTargetId} onChange={pickHost} onManage={openHostManagement} collapsed={sidebarFolded} /></div>}
          <div className="sidebar-utilities">
            <button type="button" className={settingsOpen ? 'active' : ''} hidden={navHidden('settings')} aria-label={t('common.nav.settings')} aria-haspopup="dialog" aria-expanded={settingsOpen} aria-keyshortcuts={`${modAria}+,`} {...named(settingsTitle)} onClick={() => openSettings()}><span className="nav-glyph" aria-hidden="true"><Icon name="settings" size={16} /></span><span className="nav-text">{t('common.nav.settings')}</span></button>
            {mobileRemoteEnabled && <button type="button" className="sidebar-remote" hidden={railDocked && sidebarFolded} data-mobile-remote-capsule="" data-state={mobileState} {...named(mobileTitle)} aria-label={`${t('common.shell.mobileRemoteLabel')} · ${mobileText}`} onClick={() => openMobileHandoff()}><span className="nav-glyph" aria-hidden="true"><Icon name="smartphone" size={16} />{mobileState !== 'ready' && <span className="sidebar-remote-dot" />}</span><span className="nav-text">{t('common.shell.mobileRemoteLabel')}</span><span className="nav-hint">{mobileText}</span></button>}
            <button type="button" className="theme-cycle" hidden={navHidden('theme')} aria-label={themeLabel} {...named(themeLabel)} disabled={busy} onClick={() => void updateTheme(nextTheme.id)}><span className="nav-glyph" aria-hidden="true"><Icon name={currentTheme.glyph} size={16} /></span><span className="nav-text">{t('common.nav.theme')}</span><span className="nav-hint" aria-hidden="true">{themeValue}</span></button>
          </div>
          {yieldedNav.length > 0 && <RowMenu label={t('common.nav.more')} title={t('common.nav.more')} className="nav-more" icon={<span className="nav-glyph" aria-hidden="true"><Icon name="more" size={16} /></span>}>{moreMenu}</RowMenu>}
          {railDocked && sidebarFolded && <RowMenu label={menuLabel} tip={[t('common.nav.menu'), ...menuNotices].join('\n')} className="nav-menu" side icon={<span className="nav-glyph" data-notice={mobileFailed || issueHost ? 'danger' : updateOffer ? 'warning' : undefined} aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h16" /></svg></span>}>{foldedMenu}</RowMenu>}
        </div>
      </nav>
      {/* Last in the tab order and first on screen: the pages stay the first stop after the skip link. */}
      <button type="button" className="sidebar-toggle" aria-label={toggleLabel} {...named(`${toggleLabel} (${modLabel}+\\)`)} aria-expanded={!sidebarShut} aria-controls={railDocked ? 'sidebar-context' : 'main-navigation'} onClick={toggleSidebar}><Icon name={sidebarShut ? 'sidebarOpen' : 'sidebarClose'} size={16} /></button>
    </aside>
    <SidebarTips host={sidebarNode} active={sidebarFolded} />
    <main className={`content${page === 'records' || page === 'library' || page === 'sessions' ? ' content-locked' : ''}${page === 'sessions' ? ' content-workbench' : ''}`} id="main" tabIndex={-1}>
      {windowBar && <div className="window-bar" {...windowDragRegionProps(windowChrome)}><WindowControls chrome={windowChrome} maximized={windowMaximized} /></div>}
      {windowChrome && page === 'sessions' && wideShell && captionSlot && createPortal(<WindowControls chrome={windowChrome} maximized={windowMaximized} />, captionSlot)}
      <div className="content-inner">
      {!nativeAvailable && <div className="environment-banner" role="status"><span className="banner-icon"><Icon name="info" size={16} /></span><span>{t('common.shell.previewBanner')}</span></div>}
      {loaded && (error || writeRecoveryFallback) && <div className="error-banner" role="alert"><span className="banner-icon"><Icon name="alert" size={16} /></span><div className="error-copy"><strong>{error?.message ?? t('common.remoteWrite.unknown')}</strong>{error && <span>{error.action}</span>}{writeRecoveryFallback && error && error.message !== t('common.remoteWrite.unknown') && <span>{t('common.remoteWrite.unknown')}</span>}{error?.data_directory && <code>{displayPath(error.data_directory)}</code>}</div>{writeRecoveryFallback && <IconButton size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => requestWriteRecovery(remoteTargetId)} aria-label={t('common.remoteWrite.open')} title={t('common.remoteWrite.open')} />}{error && <button type="button" onClick={() => setError(null)} aria-label={t('common.dismissError')}><Icon name="close" size={14} /></button>}</div>}
      {((page !== 'sessions' && (loading || !loaded)) || (page === 'connections' && !toolsOwnHeading && !diagnostics)) && <PageHeader compact title={title[0]} subtitle={page === 'connections' ? undefined : title[1]} />}
      {loading ? <PageSkeleton /> : !loaded ? loadFailure : <>
        {page === 'home' && <HomePage
          title={title[0]}
          tools={visibleDescriptors}
          previewTools={visible}
          remoteTargetId={remoteTargetId}
          remoteIdentity={remoteIdentity}
          remoteSshEnabled={bootstrap.preferences.remote_ssh_enabled}
          projectQuery={projectQueries[remoteIdentity] ?? ''}
          onProjectQueryChange={query => setProjectQueries(old => ({ ...old, [remoteIdentity]: query }))}
          incomingManifest={incomingManifest}
          onManifestConsumed={consumeIncomingManifest}
          repair={trayRepair?.page === 'home' ? trayRepair : null}
          spotlight={spotlight?.target === 'project' ? spotlight : null}
          onboarding={onboarding ? {
            stage: onboarding,
            setup: toolSetup,
            onManageTools: openOnboardingToolSetup,
            onCreateConfig: openOnboardingConfigCreate,
            onClose: () => finishOnboarding(null),
          } : null}
          onNewSession={canStartSession ? startNewSession : undefined}
          onManageTools={() => openSettings({ tab: 'tools', anchor: 'settings-managed' })}
          onOpenTool={(id, intent) => { setTool(id); setToolIntent(intent ?? null); setToolOpenSequence((value) => value + 1); void go('connections'); }}
          onResumeSession={(session, mode) => resumePaletteSession(session.id, session, mode)}
          onOpenSessionRecord={(session) => { setRecordsTabIntent({ tab: 'sessions', sessionId: session.id, token: Date.now() }); void go('records'); }}
          onOpenRecords={openRecordsPage}
          onOpenLauncherPrefill={openLauncherPrefill}
          onCreateTeam={bootstrap.preferences.agent_teams_enabled ? openTeamPrefill : undefined}
          onWorkbenchSession={openWorkbenchSession}
          onWorkbenchFailure={openWorkbenchFailure}
        />}
        {page === 'connections' && diagnostics && <Suspense fallback={<PageSkeleton />}><DiagnosticsView
          key={`diagnostics:${remoteIdentity}`}
          tools={visibleDescriptors}
          firstToolId={diagnostics.toolId ?? selectedTool}
          projectPath={diagnostics.projectPath}
          remoteTargetId={remoteTargetId}
          hostName={remoteTargets.find(target => target.id === remoteTargetId)?.name ?? remoteTargetId}
          onBack={() => void closeDiagnostics()}
          onOpenTool={(id, intent) => { openTool(id, intent); requestAnimationFrame(() => requestAnimationFrame(focusPageHeading)); }}
          onManageTools={openOnboardingToolSetup}
        /></Suspense>}
        <HostPage key={`connections:${remoteIdentity}`} active={page === 'connections' && !diagnostics}>
          {selectedTool ? nativeAvailable ? <Suspense fallback={<>{page === 'connections' && <PageHeader compact title={title[0]} />}<PageSkeleton /></>}><ToolWorkspacePage managedTools={visibleDescriptors} remoteTargetId={remoteTargetId} initialTool={selectedTool} openSequence={toolOpenSequence} openIntent={toolIntent} active={page === 'connections' && !diagnostics} onOpenDiagnostics={(opener, id, path) => void openDiagnostics(opener, id, path)} repair={trayRepair?.page === 'connections' ? trayRepair : null} onDirtyChange={onWorkspaceDirtyChange} discardSignal={workspaceDiscard} onWorkbenchSession={openWorkbenchSession} onWorkbenchFailure={openWorkbenchFailure} onOpenMcpLibrary={definitionId => void openMcpLibrary(definitionId)} onOpenSkillLibrary={packageId => void openSkillLibrary(packageId)} onToolChange={rememberWorkspaceTool} onPickTool={openTool} onOpenQuotaPlace={openRecordsView} onManageTools={() => openSettings({ tab: 'tools', anchor: 'settings-managed' })} /></Suspense> : <EmptyState title={t('tools.preview.configTitle', { name: selectedToolName })} detail={t('tools.preview.emptyDetail')} /> : <EmptyState title={t('tools.empty.title')} detail={t('tools.empty.detail')} action={<><Button variant="primary" size="sm" className="empty-state-action" onClick={() => openSettings({ tab: 'tools', anchor: 'settings-managed' })}>{t('common.goSettings')}</Button>{nativeAvailable && <Button variant="ghost" size="sm" className="empty-state-action" data-tool-diagnostics="" onClick={event => void openDiagnostics(event.currentTarget)}>{t('tools.doctor.open')}</Button>}</>} />}
        </HostPage>
        <HostPage key={`library:${remoteIdentity}`} className="records-shell" active={page === 'library'}><Suspense fallback={<>{page === 'library' && <PageHeader compact title={title[0]} />}<PageSkeleton /></>}><LibraryPage managedTools={visibleDescriptors} remoteTargetId={remoteTargetId} active={page === 'library'} spotlight={page === 'library' && spotlight?.target === 'library' ? spotlight : null} mcpSpotlight={page === 'library' && spotlight?.target === 'mcp' ? spotlight : null} skillSpotlight={page === 'library' && spotlight?.target === 'skill' ? spotlight : null} sectionIntent={page === 'library' ? librarySectionIntent : null} onOpenConnections={() => { setSpotlight(null); void go('connections'); }} onOpenToolSkills={() => { void openToolSkills(); }} onWorkbenchSession={openWorkbenchSession} onWorkbenchFailure={openWorkbenchFailure} /></Suspense></HostPage>
        <HostPage key={`records:${remoteIdentity}`} className="records-shell" active={page === 'records'}><Suspense fallback={<>{page === 'records' && <PageHeader compact title={title[0]} subtitle={title[1]} />}<PageSkeleton /></>}><RecordsPage active={page === 'records'} remoteTargetId={remoteTargetId} tools={visibleDescriptors} tabIntent={page === 'records' ? recordsTabIntent : null} onOpenSaved={openSaved} onOpenProjects={() => go('home')} onOpenConnections={(toolId, profileId) => { if (toolId && visible.some((item) => item.id === toolId)) openTool(toolId, profileId ? { resource: 'config', scope: 'global', focusProfileId: profileId } : { resource: 'config' }); else void go('connections'); }} onWorkbenchSession={openWorkbenchSession} onWorkbenchFailure={openWorkbenchFailure} /></Suspense></HostPage>
        <PageVisibility.Provider value={page === 'sessions'}><div className={sessionStyles.shell} hidden={page !== 'sessions'}>{(page === 'sessions' || hasVisited('sessions')) && <Suspense fallback={<PageSkeleton />}><SessionWorkbench onOpenSaved={openSaved} remoteIntent={remoteWorkbenchIntent} launcherPrefill={launcherPrefill} teamPrefill={teamPrefill} active={page === 'sessions'} tools={visibleDescriptors} remoteSshEnabled={bootstrap.preferences.remote_ssh_enabled} agentTeamsEnabled={nativeAvailable && !!bootstrap.preferences.agent_teams_enabled} agentTeamsAutoResume={nativeAvailable && !!bootstrap.preferences.agent_teams_enabled && !!bootstrap.preferences.agent_teams_auto_resume} remoteTargetId={remoteTargetId} syncedRemoteTargets={remoteTargets} onRemoteTargetChange={changeRemoteTarget} focusSessionId={workbenchFocus} focusToken={workbenchToken} reviewSignal={reviewSignal} feedback={feedbackPreview} onFeedbackChange={setFeedbackPreview} failure={workbenchFailure} onFailure={setWorkbenchFailure} onOpenHome={openHomePage} onManageTools={openOnboardingToolSetup} toolSetup={toolSetup} onOpenRecords={openRecordsPage} onOpenLibrary={openLibraryPage} onOpenTool={openToolFromWorkbench} onOpenMobileHandoff={mobileRemoteEnabled ? openMobileHandoff : undefined} theme={bootstrap.preferences.theme} onThemeChange={handleThemeChange} paletteOpen={paletteOpen} onTogglePalette={togglePalette} onRegisterPaletteCommands={registerWorkbenchPaletteCommands} railHost={page === 'sessions' && wideShell ? railHost : null} railSlim={navFolded.workbench} onToggleRailSlim={toggleFold} sessionTitleRef={workbenchSessionTitle} onRailLayout={onRailLayout} onHostIssue={setHostIssue} onLiveCountChange={setLiveSessionCount} onAttentionCountChange={setWaitingSessionCount} railToggleRef={workbenchRailToggle} windowChrome={windowChrome} captionSlotRef={windowChrome && wideShell ? setCaptionSlot : undefined} notifications={bootstrap.preferences.notifications} /></Suspense>}</div></PageVisibility.Provider>
      </>}
    </div></main>
  </div>
  <SettingsModal
    open={settingsOpen}
    closeDisabled={writingBundle}
    onClose={() => setSettingsOpen(false)}
    value={settingsTab}
    onChange={tab => {
      setSettingsAnchor(null);
      setSettingsToolQuery(null);
      setSettingsTab(tab);
    }}
    items={settingsCategories}
    searchEntries={settingsOpen ? buildSettingsSearchEntries(t, nativeAvailable ? catalog?.registered ?? [] : bootstrap.tools, nativeAvailable, mobileRemoteEnabled) : []}
    onSelectSearchResult={(entry: SettingsSearchEntry) => {
      openSettings({ tab: entry.category, anchor: entry.anchorId, toolQuery: entry.toolQuery ?? '' });
    }}
    anchorRequest={settingsAnchor}
    error={loaded ? error : null}
    onDismissError={() => setError(null)}
    previewBanner={!nativeAvailable ? t('common.shell.previewBanner') : null}
  >
    {loading ? <PageSkeleton /> : !loaded ? loadFailure : <>
      {(settingsTab === 'general' || settingsTab === 'tools') && <Suspense fallback={<PageSkeleton />}><GeneralSettings
        pane={settingsTab}
        tools={nativeAvailable ? catalog?.registered ?? [] : bootstrap.tools}
        managed={managed}
        preservedUnknown={catalog?.preservedUnknown ?? []}
        icons={bootstrap.preferences.tool_icons ?? {}}
        busy={busy}
        theme={bootstrap.preferences.theme}
        externalToolQuery={settingsTab === 'tools' ? settingsToolQuery : null}
        onThemeChange={handleThemeChange}
        onManagedChange={updateManaged}
        onIconChange={updateIcon}
        onOpenShortcutHelp={() => setHelpOpen(true)}
        onReopenOnboarding={reopenOnboardingGuide}
        notifications={bootstrap.preferences.notifications}
        onNotificationsChange={updateNotifications}
      /></Suspense>}
      {settingsTab === 'launch' && <Suspense fallback={<PageSkeleton />}>{nativeAvailable ? <><TerminalSettings /><AgentTeamSettings enabled={!!bootstrap.preferences.agent_teams_enabled} autoResume={!!bootstrap.preferences.agent_teams_auto_resume} busy={busy} onChange={updateAgentTeams} onChangeAutoResume={updateAgentTeamsAutoResume} /></> : <EmptyState icon="terminal" title={t('settings.categories.nativeOnly')} />}<TerminalDisplaySettings /></Suspense>}
      {settingsTab === 'worktrees' && <Suspense fallback={<PageSkeleton />}>{nativeAvailable ? <WorktreeSettings /> : <EmptyState icon="gitWorktree" title={t('settings.categories.nativeOnly')} />}</Suspense>}
      {settingsTab === 'hosts' && <Suspense fallback={<PageSkeleton />}><RemoteSshSettings enabled={bootstrap.preferences.remote_ssh_enabled} busy={busy} onChange={(enabled) => void updateRemoteSsh(enabled)} showHosts showToggle /></Suspense>}
      {settingsTab === 'mobile' && <Suspense fallback={<PageSkeleton />}><RemoteControlSettings onStatusChange={setMobileRemoteStatus} /></Suspense>}
      <div hidden={settingsTab !== 'migration'}>{hasVisited('settings:migration') && <Suspense fallback={<PageSkeleton />}><MigrationSettings active={settingsOpen && settingsTab === 'migration'} onWriting={setWritingBundle} onImported={() => void refreshAfterImport()} /></Suspense>}</div>
    </>}
  </SettingsModal>
  {savedReview && <TwiglaneReviewResult key={savedReview.intent} sessionId={savedReview.sessionId} reviewId={savedReview.reviewId}
    host={remoteTargets.find(target => target.id === savedReview.targetId)?.name ?? savedReview.targetId} onClose={() => setSavedReview(null)} />}
  {bootstrap.preferences.remote_ssh_enabled && <HostPickerOutlet targets={remoteTargets} savedHosts={savedHosts} value={remoteTargetId} onChange={pickHost} onManage={openHostManagement} />}
  {nativeAvailable && bootstrap.preferences.remote_ssh_enabled && <RemoteWriteRecovery target={remoteTargets.find(item => item.id === remoteTargetId) ?? null} />}<MobileHandoffDialog open={mobileHandoffOpen} target={mobileHandoffTarget} status={mobileRemoteStatus} onStatusChange={setMobileRemoteStatus} onRestartingChange={setMobileHandoffRestarting} onClose={closeMobileHandoff} onOpenSettings={(anchor) => openSettings({ tab: 'mobile', ...(anchor ? { anchor } : {}) })} /><CommandPalette open={paletteOpen} commands={commands} sourceFailed={paletteSourceFailed} onRetrySources={() => setPaletteReload((value) => value + 1)} onClose={() => setPaletteOpen(false)} /><ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} /><ConfirmationHost /></ToolIconsContext></ToastScope>;
}

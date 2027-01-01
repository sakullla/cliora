import { useProfileChecks } from './useProfileChecks';
import { useRemoteReads, RemoteReadStatus, RemoteReadVisibility } from '../../lib/remoteReads';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { ACP_DEPENDENCY_CHANGED_EVENT, nativeAvailable, onAcpDependencyChanged } from '../../lib/native';
import { BoundedCache } from '../../lib/boundedCache';
import { configurationApplicationState, configurationLiveState, configurationRowState, type ConfigurationLiveState, type ConfigurationNativeFileState } from '../../lib/configurationDraft';
import { confirmAction } from '../../lib/confirm';
import { searchShortcutHint } from '../../lib/shortcut';
import { preferredYoloAvailable, type AdapterDescriptor, type RegisteredProfile, type RegisteredToolWorkspace, type RegisteredToolContext, type Scope, type ApplyComparison, type MaintenanceProgress, type ToolProbe } from '../../types/native';
import type { ConfigurationDraft, ConfigurationSaveResult, ConfigurationSubject } from '../../types/configuration';
import type { AccountImpactScope } from '../../types/accounts';
import type { Project, TrayRepairTarget } from '../../types/launch';
import { useSessionEnvMenu } from '../../components/SessionEnvPicker';
import { extractSkippedProtectedKeys, formatSkippedProtectedKeysNotice, normalizeEnvironmentSelection } from '../../lib/envVars';
import type { RemoteCliProbe, RemoteToolStore } from '../../types/remote';
import type { BusinessWorkspace } from '../../types/workspaces';
import { FOCUS_REFRESH_INTERVAL, WORKSPACES_CHANGED } from '../../lib/workspaceEvents';
import { preferredLaunchMode, worktreeIntentForNewWorkbench } from '../../types/launch';
import { failedInWorkbench, workbenchSessionId, type WorkbenchFailure } from '../sessions/workbenchLaunch';
import { ensureRemoteProject, lastRemoteDir, rememberRemoteDir, useRemoteFolderPicker } from '../remote/remoteLaunch';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { errorMessage, extractRemoteAgentFailure } from '../../lib/feedback';
import type { UsageQuery } from '../../types/usage';
import { AccountsPanel, useAccounts } from './AccountsPanel';
import { ProfileQuota, profileQueries, queryLabel, QuotaEditor, QuotaRefreshAction, useUsageQuota } from './UsageQuota';
import { QuotaNotice, type QuotaPlace } from './QuotaNotice';
import { useQuotaMatters, useQuotaPlace, useQuotaPreferences } from './useQuotaAlerts';
import { useQuotaFeed } from './useQuotaFeed';
import { InstallPanel } from './InstallPanel';
import { placeProfiles, type ProfilePlacement } from './profilePlacement';
import { quotaSummary, usageLevel } from './usageDisplay';
import { boundAccount, currentUsability, toolNeedsAttention } from './currentUsability';
import { effectiveProfile, profileQueries as effectiveQueries } from '../sessions/effectiveProfile';
import { useRowAnchor } from './useRowAnchor';
import { usePublishCliUpdate } from './cliUpdate';
import { ToolList, toolPickerOptions } from './ToolList';
import { useToolStatuses } from './toolStatus';
import { MaintenanceDialog, MaintenanceInline, type MaintenanceAction, type MaintenanceState } from './MaintenanceDialog';
const loadConfigurationWorkspaceEditor = () => import('./configuration/ConfigurationWorkspaceEditor').then(module => ({ default: module.ConfigurationWorkspaceEditor }));
const ConfigurationWorkspaceEditor = lazy(loadConfigurationWorkspaceEditor);
const SkillsWorkspace = lazy(() => import('./ResourceWorkspace').then(module => ({ default: module.SkillsWorkspace })));
const MemoryWorkspace = lazy(() => import('../memory/MemoryWorkspace').then(module => ({ default: module.MemoryWorkspace })));
const McpWorkspace = lazy(() => import('./McpWorkspace').then(module => ({ default: module.McpWorkspace })));
const PluginsWorkspace = lazy(() => import('./PluginsWorkspace').then(module => ({ default: module.PluginsWorkspace })));
const AgentsWorkspace = lazy(() => import('./AgentsWorkspace').then(module => ({ default: module.AgentsWorkspace })));
import { ToolIcon } from '../../components/ToolIcon';
import { PageSkeleton, SkeletonRows } from '../../components/Skeleton';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { useFeedback } from '../../lib/toast';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { SearchField } from '../../components/SearchField';
import { GuideDialog } from '../../components/GuideDialog';
import { RowMenu } from '../../components/RowMenu';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { ConflictCompare } from '../../components/configuration/ConflictCompare';
import { displayPath, shortPath } from '../../lib/paths';
import { Badge, Button, FilterChip, IconButton, InlineMeta, StatePanel, StatusBadge, tabPanelProps, Tabs } from '../../components/ui';
import type { SavedMemory } from '../../lib/savedAsset';
import i18n from '../../i18n';
import styles from './ToolWorkspace.module.css';

const errorText = (value: unknown) => errorMessage(value, i18n.t('tools.workspace.operationFailed'));
function host(address?: string) { try { return address ? new URL(address).host : ''; } catch { return i18n.t('tools.workspace.hostUnknown'); } }
function cleanRemoteVersion(value?: string | null) {
  const text = value?.trim() ?? '';
  return text.match(/\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? text;
}

type ResourceView = 'config' | 'accounts' | 'mcp' | 'skills' | 'plugins' | 'agents' | 'memory';
type EditFrame = { key: string; subject: ConfigurationSubject; profile: RegisteredProfile | null; title: string };
export type WorkspaceOpenIntent = {
  resource?: ResourceView;
  create?: boolean;
  scope?: Scope;
  projectPath?: string;
  openInstall?: boolean;
  /** Show this configuration, where its credentials and quota query are changed. */
  focusProfileId?: string;
  compareProfileId?: string;
  comparison?: ApplyComparison;
  preserveFeedback?: boolean;
  /** Select this entry on the memory tab. */
  memory?: SavedMemory;
};

const resourceViews: ResourceView[] = ['config', 'accounts', 'mcp', 'skills', 'agents', 'plugins', 'memory'];
/** On a page narrower than this only a few tools are cards; more of them are a searchable dropdown. */
const CARDS_FROM = 700;
const FEW_TOOLS = 4;
/** Quotas and costs are views of 记录, so a repair that names one never arrives here. */
const repairView = ({ resourceView: view }: TrayRepairTarget) => view && view !== 'quota' && view !== 'usage' ? view : null;
const contextStoreKey = 'cliora:workspace-context';
// Presentation-only snapshots. Always re-read bindings and native files;
// editor opens and mutations still obtain their own current baselines.
const workspaceSnapshots = new BoundedCache<string, RegisteredToolWorkspace>(8, 60_000);
function rememberWorkspace(key: string, value: RegisteredToolWorkspace) {
  workspaceSnapshots.set(key, value);
}
type StoredContext = { resource?: ResourceView; scope?: Scope; projectPath?: string };
function readStoredContexts(): Record<string, StoredContext> {
  try { return JSON.parse(localStorage.getItem(contextStoreKey) ?? '{}') as Record<string, StoredContext>; } catch { return {}; }
}

/** Arrows move between the radios without choosing: a choice writes the CLI's files, so it takes Enter or Space. */
function navigateRadios(event: ReactKeyboardEvent<HTMLElement>) {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  if (!step && event.key !== 'Home' && event.key !== 'End') return;
  const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  event.preventDefault();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? radios.length - 1 : (radios.indexOf(event.target as HTMLButtonElement) + step! + radios.length) % radios.length;
  radios[next]?.focus();
}

export function ToolWorkspacePage({ managedTools, remoteTargetId = 'local', initialTool, openSequence = 0, openIntent = null, active = true, repair, onDirtyChange, discardSignal = 0, onWorkbenchSession, onWorkbenchFailure, onOpenMcpLibrary, onOpenSkillLibrary, onToolChange, onPickTool, onOpenQuotaPlace, onOpenDiagnostics, onManageTools }: { active?: boolean; managedTools: AdapterDescriptor[]; remoteTargetId?: string; initialTool?: string; openSequence?: number; openIntent?: WorkspaceOpenIntent | null; repair?: TrayRepairTarget | null; onDirtyChange?: (dirty: boolean) => void; discardSignal?: number; onWorkbenchSession?: (sessionId: string) => void; onWorkbenchFailure?: (failure: WorkbenchFailure) => void; onOpenMcpLibrary?: (definitionId: string) => void; onOpenSkillLibrary?: (packageId?: string) => void; onToolChange?: (toolId: string) => void; onPickTool?: (toolId: string, intent?: WorkspaceOpenIntent | null) => void; onOpenQuotaPlace?: (place: QuotaPlace, focus?: { queryId?: string | null; toolId?: string | null }) => void; onOpenDiagnostics?: (opener: HTMLElement, toolId: string, projectPath: string | null) => void; onManageTools?: () => void }) {
  const { t } = useTranslation();
  const [tool, setTool] = useState(repair?.toolId ?? initialTool ?? managedTools[0]?.id ?? '');
  const descriptor = managedTools.find(item => item.id === tool) ?? managedTools[0];
  const toolId = descriptor?.id ?? '';
  const [scope, setScope] = useState<Scope>(repair?.scope ?? readStoredContexts()[tool]?.scope ?? 'global');
  const [projectPath, setProjectPath] = useState(repair?.projectPath ?? readStoredContexts()[tool]?.projectPath ?? '');
  const remoteReads = useRemoteReads(remoteTargetId, JSON.stringify([toolId, scope, projectPath]), active);
  const native = remoteReads.native;
  const [projects, setProjects] = useState<Project[]>([]);
  const [businessWorkspaces, setBusinessWorkspaces] = useState<BusinessWorkspace[]>([]);
  const [workspace, setWorkspace] = useState<RegisteredToolWorkspace | null>(null);
  // Whether the applied profile's native file still holds what it wrote. Read with the board,
  // because a binding alone cannot tell an unchanged file from one edited outside Cliora.
  const [nativeFile, setNativeFile] = useState<{ key: string; state: ConfigurationNativeFileState } | null>(null);
  const [scopedContext, setScopedContext] = useState<{ key: string; value: RegisteredToolContext } | null>(null);
  const [loading, setLoading] = useState(true);
  const [remoteAgentError, setRemoteAgentError] = useState<unknown>(null);
  const remoteStoreRef = useRef<{ key: string; probe: RemoteCliProbe; store: RemoteToolStore } | null>(null);
  // Action results float as toasts; persistent problems stay inline below.
  const { setError, setNotice, setWarning } = useFeedback();
  const [busy, setBusy] = useState(false);
  const [maintenance, setMaintenance] = useState<MaintenanceState | null>(null);
  const pageTitle = useRef<HTMLHeadingElement>(null);
  const [searchSlot, setSearchSlot] = useState<HTMLElement | null>(null);
  const [acpRefreshToken, setAcpRefreshToken] = useState(0);
  const [applying, setApplying] = useState<string | null>(null);
  // The context whose apply is still in flight: a second click before the next render does nothing.
  const applyLock = useRef<string | null>(null);
  // Row places last for one visit (see placeProfiles); `touched` is set by the first pointer or focus in the list.
  const placement = useRef<ProfilePlacement | null>(null);
  const touched = useRef(false);
  const visible = useRef(active);
  // Counts the visits, so what is held for one of them is let go with it.
  const visits = useRef(0);
  const [nudge, setNudge] = useState(0);
  const [resource, setResource] = useState<ResourceView>(
    (repair && repairView(repair))
      ?? readStoredContexts()[tool]?.resource
      ?? 'config',
  );
  const [frame, setFrame] = useState<EditFrame | null>(null);
  const [dirty, setDirty] = useState(false);
  const [resourceDirty, setResourceDirty] = useState({ mcp: false, skills: false, agents: false, memory: false });
  const [resourceEpoch, setResourceEpoch] = useState(0);
  // A jump between tabs (a plugin's bundled agent or skill, an agent's owning plugin) opens the
  // target tab on that item once; `token` keeps a later revisit from re-applying it.
  const [memoryFocus, setMemoryFocus] = useState<{ memory: SavedMemory; token: number } | null>(null);
  const [resourceFocus, setResourceFocus] = useState<{ resource: ResourceView; key: string; token: number } | null>(null);
  const focusToken = useRef(0);
  const page = useRef<HTMLElement>(null);
  // Resource lists can bring their own panes into view on short screens. The next
  // configuration or account page should start with the tool identity visible again.
  useLayoutEffect(() => {
    if (resource !== 'config' && resource !== 'accounts') return;
    const scroller = page.current?.closest<HTMLElement>('.content');
    if (scroller && page.current?.clientWidth) scroller.scrollTop = 0;
  }, [resource, toolId]);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const node = page.current;
    if (!node) return;
    // A hidden page has no width; keep the layout it had.
    const measure = () => { if (node.clientWidth) setWide(node.clientWidth >= CARDS_FROM); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const listShown = (wide || managedTools.length <= FEW_TOOLS) && managedTools.length > 1 && !!onPickTool;
  // The page heading replaces the loading placeholder's; keep the focus navigation put there, also
  // when the heading moves between the list and the header line.
  useLayoutEffect(() => {
    if (active && (!document.activeElement || document.activeElement === document.body)) pageTitle.current?.focus({ preventScroll: true });
  }, [listShown]);
  const configBoard = useRef<HTMLDivElement>(null);
  // The list keeps its scroll offset when a configuration dialog closes.
  const listScroll = useRef(0);
  const frameWasOpen = useRef(false);
  const rememberListScroll = () => { listScroll.current = document.getElementById('main')?.scrollTop ?? 0; };
  const restoreListScroll = () => {
    const top = listScroll.current;
    requestAnimationFrame(() => { const main = document.getElementById('main'); if (main) main.scrollTop = top; });
  };
  const warmEditor = useCallback(() => { void loadConfigurationWorkspaceEditor(); }, []);
  useEffect(() => {
    if (frame) { frameWasOpen.current = true; return; }
    if (!frameWasOpen.current) return;
    frameWasOpen.current = false;
    restoreListScroll();
  }, [frame]);
  const mcpDirty = useCallback((value: boolean) => setResourceDirty(previous => previous.mcp === value ? previous : { ...previous, mcp: value }), []);
  const skillsDirty = useCallback((value: boolean) => setResourceDirty(previous => previous.skills === value ? previous : { ...previous, skills: value }), []);
  const agentsDirty = useCallback((value: boolean) => setResourceDirty(previous => previous.agents === value ? previous : { ...previous, agents: value }), []);
  const memoryDirty = useCallback((value: boolean) => setResourceDirty(previous => previous.memory === value ? previous : { ...previous, memory: value }), []);
  const [comparison, setComparison] = useState<ApplyComparison | null>(null);
  // A failed "use this content" must be visible in the dialog; page toasts sit behind it.
  const [compareError, setCompareError] = useState('');
  const [filter, setFilter] = useState('');
  const [category, setCategory] = useState<'quota' | 'review' | null>(null);
  const profileSearch = useRef<HTMLInputElement>(null);
  const [customPath, setCustomPath] = useState('');
  // Quota settings live in the row menu: which query of which configuration, or a new one.
  const [quotaEdit, setQuotaEdit] = useState<{ profileId: string; query: string } | null>(null);
  const [accountUsageQuery, setAccountUsageQuery] = useState<UsageQuery | null>(null);
  const [launching, setLaunching] = useState(false);
  const launchEnv = useSessionEnvMenu(JSON.stringify([remoteTargetId, remoteReads.identity, toolId, scope, projectPath]));
  const quota = useUsageQuota(active && remoteTargetId === 'local' && (resource === 'config' || resource === 'accounts'));
  // Alerts follow the scheduler's events; the readings stay with the loader above.
  useQuotaFeed(quota.active, quota.reload);
  const { lowPct } = useQuotaPreferences();
  const quotaMatters = useQuotaMatters();
  useQuotaPlace(quota.active && resource === 'config' && !!workspace);
  const accounts = useAccounts(toolId, active && (resource === 'config' || resource === 'accounts' || !!frame), remoteTargetId === 'local' ? null : remoteTargetId);
  const loadSequence = useRef(0);
  const alive = useRef(true);
  const epoch = useRef(0);
  const context = JSON.stringify([toolId, scope, projectPath]);
  const currentContext = useRef(context); currentContext.current = context;
  const currentFrame = useRef(frame); currentFrame.current = frame;
  const allDirty = dirty || Object.values(resourceDirty).some(Boolean);
  const currentDirty = useRef(allDirty); currentDirty.current = allDirty;
  const recheckTool = useRef<(toolId: string) => void>(() => {});
  const maintenanceRunning = useRef(false); maintenanceRunning.current = !!maintenance?.running;
  // One installation runs at a time, so installing and updating wait for it on every CLI.
  const installing = !!maintenance?.running;
  const updatingHere = installing && maintenance.tool === toolId && maintenance.host === remoteTargetId;
  const [profileFocus, setProfileFocus] = useState<{ context: string; id: string } | null>(null);
  const appliedRepair = useRef(0);
  const appliedOpen = useRef(0);
  const appliedDiscard = useRef(0);
  const pendingCreate = useRef(false);
  const pendingComparison = useRef<{ context: string; profileId: string; scope: Scope; projectPath: string; comparison: ApplyComparison | null } | null>(null);
  const pendingOpenInstall = useRef<string | null>(null);
  const preserveFeedback = useRef(Boolean(openIntent?.preserveFeedback));
  const installOpenToken = useRef(0);
  const [installOpenRequest, setInstallOpenRequest] = useState<{ tool: string; token: number } | null>(null);
  const management = descriptor?.management;
  const isRemote = remoteTargetId !== 'local';
  const remotePicker = useRemoteFolderPicker();
  // The descriptor describes the local adapter installation.  A remote target
  // has its own CLI/resources and is intentionally exposed through the same
  // workspace surface; do not hide tabs while the remote probe is still
  // loading (or because a local adapter omitted a management flag).
  const supported = isRemote
    ? { config: true,
      accounts: descriptor?.remote ? descriptor.remote.accounts.state === 'supported' : management?.accounts === true,
      mcp: descriptor?.remoteResources ? !!descriptor.remoteResources.mcp : management?.mcp === true,
      skills: descriptor?.remoteSkillDirectories ? descriptor.remoteSkillDirectories.length > 0 : descriptor?.remoteResources ? !!descriptor.remoteResources.skillRoot : management?.skills === true,
      agents: descriptor?.remoteResources ? !!descriptor.remoteResources.agentRoot : management?.agents === true,
      plugins: (management?.plugins ?? false) && (scope === 'global' || (management?.projectPlugins ?? false)),
      memory: !!management?.memory || !!management?.memoryReason }
    : { config: true, accounts: management?.accounts ?? true, mcp: management?.mcp ?? true, skills: management?.skills ?? true, agents: management?.agents ?? true, plugins: (management?.plugins ?? true) && (scope === 'global' || (management?.projectPlugins ?? true)), memory: !!management?.memory || !!management?.memoryReason };
  useEffect(() => { alive.current = true; return () => { alive.current = false; loadSequence.current++; }; }, []);
  const { speedChecks, batchSpeedId, runSpeedChecks, cancelSpeedChecks } = useProfileChecks(
    toolId, context, !isRemote && active ? workspace : null,
  );
  useEffect(() => {
    const onSwitched = (event: Event) => {
      const detail = (event as CustomEvent<{ toolId?: string }>).detail;
      if (!alive.current || !detail?.toolId || detail.toolId !== toolId || isRemote) return;
      void reload(toolId, scope, projectPath, true);
    };
    window.addEventListener('cliora:profile-switched', onSwitched);
    return () => window.removeEventListener('cliora:profile-switched', onSwitched);
  }, [toolId, scope, projectPath, isRemote]);

  useLayoutEffect(() => { onDirtyChange?.(allDirty); }, [allDirty, onDirtyChange]);
  // Report the CLI actually shown (first mount, open sequence, tray repair) so the sidebar follows it.
  useLayoutEffect(() => {
    if (!toolId) return;
    // Commit a fallback selection after disabling its predecessor. Enabling
    // that CLI again should not replace a draft started on the fallback.
    if (toolId !== tool) setTool(toolId);
    onToolChange?.(toolId);
  }, [tool, toolId, onToolChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => { if (!supported[resource]) setResource('config'); if (resource !== 'accounts') setAccountUsageQuery(null); }, [resource, supported.accounts, supported.mcp, supported.skills, supported.agents, supported.plugins, supported.memory]);
  function makeRemoteWorkspace(probe: RemoteCliProbe, store: RemoteToolStore, fileScope: Scope = scope): RegisteredToolWorkspace {
    const currentFiles = store.currentFiles ?? {};
    const declared = (descriptor?.remoteNativeFiles ?? []).filter(file => file.scope === fileScope);
    const nativeFormat = (format: string): 'toml' | 'json' | 'jsonc' | 'yaml' => format === 'toml' || format === 'json' || format === 'jsonc' || format === 'yaml' ? format : 'json';
    const nativeFiles = declared.length
      ? declared.map(file => ({ role: file.role, path: `remote:${file.relative}`, format: nativeFormat(file.format), writable: true, reason: null, sensitive: false }))
      : Object.keys(currentFiles).map((role) => ({ role, path: `remote:${role}`, format: 'toml' as const, writable: true, reason: null, sensitive: false }));
    const toolProbe: ToolProbe = {
      latestVersionSupported: true,
      tool: toolId as ToolProbe['tool'],
      installations: probe.installed ? [{ path: probe.executable, version: cleanRemoteVersion(probe.version) || null, source: 'native', status: 'available', detail: null }] : [],
      selectedPath: probe.installed ? probe.executable : null,
      nativeFiles,
      nativeWrites: declared.length ? { state: 'supported' as const, reason: '', evidence: 'adapter' } : { state: 'unsupported' as const, reason: i18n.t('tools.workspace.remoteWritesReason'), evidence: 'ssh' },
      interfaceFormats: descriptor?.interfaceFormats ?? [],
      installUrl: '',
      upgradeHint: '',
      installCommand: probe.installed ? null : 'remote',
      upgradeCommand: probe.installed ? 'remote' : null,
      majorUpgrade: null,
      nativeInstallCommand: null,
      npmInstallCommand: null,
      providerPresets: [],
      connectionPolicy: { apiKey: { state: 'writable', reason: '' }, providerAddress: { state: 'configurable', reason: '' }, projection: 'single_connection' },
      dependencies: [],
    };
    return { probe: toolProbe, customPath: null, profiles: store.profiles ?? [], profileModelSummaries: {}, common: store.common ?? null, binding: null, effectiveContextId: null, nativeContextError: null, snapshots: Object.keys(currentFiles).map((role) => ({ role, text: currentFiles[role], fingerprint: 'remote', error: null })), recoveryNeeded: [] };
  }
  const remoteLoad = useRef<AbortController | null>(null);
  useEffect(() => () => remoteLoad.current?.abort(), []);
  const reload = useCallback(async (nextTool: string, nextScope: Scope, nextProject: string, fresh = false) => {
    if (fresh) remoteReads.rebaseWriteAction();
    // A project scope with no project has no target to read. Retire every in-flight read first,
    // then publish the choose-project prompt instead of another context's configuration.
    if (nextScope === 'project' && !nextProject) {
      ++loadSequence.current;
      remoteLoad.current?.abort();
      setLoading(false);
      setWorkspace(null);
      setScopedContext({ key: JSON.stringify([nextTool, nextScope, nextProject]), value: { effectiveContextId: null, nativeContextError: null } });
      return null;
    }
    if (remoteTargetId !== 'local') {
      if (!nativeAvailable || !nextTool) { setLoading(false); setWorkspace(null); setRemoteAgentError(null); return null; }
      const previous = remoteLoad.current;
      const controller = new AbortController(); remoteLoad.current = controller;
      const request = ++loadSequence.current;
      const storeKey = JSON.stringify([remoteReads.identity, nextTool, nextScope, nextProject]);
      setLoading(true);
      if (preserveFeedback.current) preserveFeedback.current = false;
      else setError('');
      setRemoteAgentError(null);
      try {
        let latestProbe: RemoteCliProbe | null = null;
        let latestStore: RemoteToolStore | null = null;
        const publishRemote = () => {
          if (!alive.current || request !== loadSequence.current || !latestProbe || !latestStore) return;
          remoteStoreRef.current = { key: storeKey, probe: latestProbe, store: latestStore };
          const value = makeRemoteWorkspace(latestProbe, latestStore, nextScope);
          setWorkspace(value);
          setScopedContext({ key: JSON.stringify([nextTool, nextScope, nextProject]), value: { effectiveContextId: null, nativeContextError: null } });
          setCustomPath('');
          setRemoteAgentError(null);
        };
        const onRevalidateError = (failure: unknown) => {
          if (!alive.current || request !== loadSequence.current) return;
          if (extractRemoteAgentFailure(failure)) setRemoteAgentError(failure);
        };
        const pending = Promise.all([
          native.probeRemoteCli(remoteTargetId, nextTool, {
            fresh,
            swr: !fresh,
            signal: controller.signal,
            onRevalidated: value => { latestProbe = value; publishRemote(); },
            onRevalidateError,
          }),
          native.getRemoteToolStore(remoteTargetId, nextTool, nextScope, nextScope === 'project' ? nextProject : null, {
            fresh,
            swr: !fresh,
            signal: controller.signal,
            onRevalidated: value => { latestStore = value; publishRemote(); },
            onRevalidateError,
          }),
        ]);
        previous?.abort();
        const [probe, store] = await pending;
        if (!alive.current || request !== loadSequence.current) return null;
        latestProbe ??= probe;
        latestStore ??= store;
        remoteStoreRef.current = { key: storeKey, probe: latestProbe, store: latestStore };
        const value = makeRemoteWorkspace(latestProbe, latestStore, nextScope);
        setWorkspace(value);
        setScopedContext({ key: JSON.stringify([nextTool, nextScope, nextProject]), value: { effectiveContextId: null, nativeContextError: null } });
        setCustomPath('');
        setRemoteAgentError(null);
        return value;
      } catch (failure) {
        if (alive.current && request === loadSequence.current) {
          setRemoteAgentError(extractRemoteAgentFailure(failure) ? failure : null);
          setError(errorText(failure));
        }
        return null;
      } finally { if (alive.current && request === loadSequence.current) setLoading(false); }
    }
    if (!nativeAvailable || !nextTool) { setLoading(false); setWorkspace(null); return null; }
    const request = ++loadSequence.current; setLoading(true);
    if (preserveFeedback.current) preserveFeedback.current = false;
    else setError('');
    const key = JSON.stringify([nextTool, nextScope, nextProject]);
    let completed = false;
    // Resource pages need the binding, not CLI version processes. A full
    // workspace result remains authoritative if it finishes first.
    void native.getRegisteredToolContext(nextTool, nextScope, nextProject, fresh).then(value => {
      if (value && !completed && alive.current && request === loadSequence.current) {
        setScopedContext({ key, value });
        const cached = !fresh ? workspaceSnapshots.get(key) : undefined;
        if (cached && !value.nativeContextError && cached.effectiveContextId === value.effectiveContextId) {
          setWorkspace(cached);
          setNativeFile({ key, state: cached.appliedFileState ?? 'unchecked' });
          setCustomPath(cached.customPath ?? '');
        }
      }
    }).catch(() => { /* The workspace read supplies the final error/retry state. */ });
    try {
      const value = await native.getRegisteredToolWorkspace(nextTool, nextScope, nextProject, false, fresh);
      if (!alive.current || request !== loadSequence.current) return null;
      const file = value.appliedFileState ?? 'unchecked';
      rememberWorkspace(key, value);
      setWorkspace(value); setNativeFile({ key, state: file }); setScopedContext({ key, value: { effectiveContextId: value.effectiveContextId, nativeContextError: value.nativeContextError ?? null } }); setCustomPath(value.customPath ?? ''); return value;
    } catch (failure) { if (alive.current && request === loadSequence.current) setError(errorText(failure)); return null; }
    finally { completed = true; if (alive.current && request === loadSequence.current) setLoading(false); }
  }, [remoteTargetId, remoteReads.identity, descriptor, toolId, native]);
  // A new target owns every piece of page state: list, filter, drafts, dialog, and the spinners
  // an earlier target may still be holding. Nothing here may describe the previous CLI or scope.
  useEffect(() => {
    remoteStoreRef.current = null;
    setRemoteAgentError(null);
    // A quick read can replace the workspace before an empty one was ever rendered.
    placement.current = null; touched.current = false; visits.current++;
    setWorkspace(null);
    setFrame(null);
    setDirty(false);
    setComparison(null);
    setCompareError('');
    setInstallOpenRequest(null);
    setFilter('');
    setCategory(null);
    if (active && !preserveFeedback.current) setNotice('');
    setCustomPath('');
    setResourceDirty({ mcp: false, skills: false, agents: false, memory: false });
    setResourceEpoch(value => value + 1);
    setResourceFocus(null);
    setQuotaEdit(null);
    setAccountUsageQuery(null);
    // A read of the retired context cannot resolve this spinner; clear it so the new target's
    // row actions stay enabled. A running install/upgrade still owns `busy`.
    setApplying(null);
    setBusy(false);
    epoch.current++;
    if (active) void reload(toolId, scope, projectPath);
  }, [toolId, scope, projectPath, remoteTargetId, remoteReads.identity]);
  const wasActive = useRef(active);
  const activeRef = useRef(active);
  activeRef.current = active;
  const pendingAcpRefresh = useRef(false);
  useEffect(() => {
    pendingAcpRefresh.current = false;
  }, [toolId, remoteTargetId]);
  useEffect(() => {
    const resumed = active && !wasActive.current;
    wasActive.current = active;
    // The context effect owns the initial load; revisit triggers SWR revalidation for remote hosts.
    if (resumed && (!workspace || (isRemote && !currentDirty.current && !currentFrame.current))) void reload(toolId, scope, projectPath);
    if (resumed && pendingAcpRefresh.current) {
      pendingAcpRefresh.current = false;
      setAcpRefreshToken(value => value + 1);
    }
  }, [active]);
  useEffect(() => {
    if (!nativeAvailable || !active) return;
    if (isRemote) {
      setBusinessWorkspaces([]);
      void native.listRemoteProjects(remoteTargetId).then(items => {
        if (!alive.current) return;
        setProjects(items.map(item => ({
          id: `remote:${item.id}`,
          name: item.name,
          path: item.path,
          available: true,
          preferredTool: item.preferredTool ?? null,
          lastOpened: item.updatedAt,
          modelOverrides: {},
          selectedProfiles: {},
          appliedProfiles: {},
          reapplyProfiles: {},
        })));
      }).catch(value => { if (alive.current) setError(errorText(value)); });
      return;
    }
    void native.listProjects().then(value => { if (alive.current) setProjects(value); }).catch(value => { if (alive.current) setError(errorText(value)); });
    let liveWorkspaces = true;
    let generation = 0;
    let loadedAt = 0;
    const reloadWorkspaces = () => {
      const request = ++generation;
      loadedAt = Date.now();
      void native.listBusinessWorkspaces().then(rows => { if (liveWorkspaces && alive.current && request === generation) setBusinessWorkspaces(Array.isArray(rows) ? rows : []); }).catch(() => {});
    };
    const focused = () => { if (Date.now() - loadedAt >= FOCUS_REFRESH_INTERVAL) reloadWorkspaces(); };
    reloadWorkspaces();
    window.addEventListener(WORKSPACES_CHANGED, reloadWorkspaces);
    window.addEventListener('focus', focused);
    return () => { liveWorkspaces = false; generation++; window.removeEventListener(WORKSPACES_CHANGED, reloadWorkspaces); window.removeEventListener('focus', focused); };
  }, [active, isRemote, remoteTargetId]);
  useEffect(() => {
    if (!active || !nativeAvailable) return;
    const refresh = () => { if (!currentDirty.current && !currentFrame.current) void reload(toolId, scope, projectPath); };
    window.addEventListener('focus', refresh); let stop: (() => void) | undefined; let live = true;
    void listen('cliora:bindings-changed', refresh).then(value => { if (live) stop = value; else value(); }).catch(() => {});
    return () => { live = false; stop?.(); window.removeEventListener('focus', refresh); };
  }, [toolId, scope, projectPath, active, reload]);
  useEffect(() => {
    if (!nativeAvailable || !toolId) return;
    let live = true;
    let stop: (() => void) | undefined;
    void onAcpDependencyChanged(event => {
      if (!live) return;
      const eventHost = event.targetId ?? 'local';
      if (event.toolId === toolId && eventHost === remoteTargetId) {
        if (activeRef.current) setAcpRefreshToken(value => value + 1);
        else pendingAcpRefresh.current = true;
      }
    }).then(dispose => {
      if (live) stop = dispose;
      else dispose();
    }).catch(() => {});
    return () => { live = false; stop?.(); };
  }, [toolId, remoteTargetId]);
  async function mayLeave(message = t('tools.workspace.discardMessage')) {
    if (!currentDirty.current) return true;
    const identity = currentContext.current; const revision = epoch.current;
    return confirmAction(message, () => alive.current && currentContext.current === identity && epoch.current === revision, { title: t('common.app.leaveDirtyTitle'), confirmLabel: t('common.app.leaveDirtyConfirm') });
  }
  function discard() { setFrame(null); setDirty(false); setResourceDirty({ mcp: false, skills: false, agents: false, memory: false }); setResourceEpoch(value => value + 1); epoch.current++; }
  async function closeFrame() { if (await mayLeave()) { discard(); } }
  async function openFrame(subject: ConfigurationSubject, profile: RegisteredProfile | null = null, confirmed = false, title?: string) {
    if (!confirmed && !await mayLeave()) return;
    rememberListScroll();
    discard(); setError(''); setNotice('');
    setFrame({ key: crypto.randomUUID(), subject, profile, title: title ?? (subject === 'current' ? t('tools.workspace.frameCurrent') : subject === 'common' ? t('tools.workspace.frameCommon') : profile?.id ? t('tools.workspace.frameProfile', { name: profile.name }) : t('tools.workspace.frameNew')) });
  }
  async function launch() {
    if (!nativeAvailable || launching) return;
    const desktop = descriptor?.launchForm === 'desktop';
    let directory: string | null = null;
    let projectId: string | null = null;
    setLaunching(true);
    try {
      const settings = await native.getLaunchSettings();
      if (!desktop && isRemote) {
        // Same steps as on this computer; the host's folders come from the in-app picker.
        const path = await remotePicker.pick(remoteTargetId, { initialPath: lastRemoteDir(remoteTargetId) });
        if (!path) return;
        const project = await ensureRemoteProject(remoteTargetId, path, toolId);
        rememberRemoteDir(remoteTargetId, toolId, path);
        projectId = `remote:${project.id}`;
      } else if (!desktop) {
        const picked = await open({ directory: true, multiple: false, title: t('tools.workspace.launchPickTitle', { name: descriptor?.name ?? toolId }) });
        if (typeof picked !== 'string') return;
        directory = picked;
      }
      const environment = desktop ? undefined : normalizeEnvironmentSelection(launchEnv.value);
      const request = { toolId, projectId, sessionId: null, ...(projectId ? { remoteIntent: { kind: 'new' as const } } : {}), mode: preferredLaunchMode(settings, 'cli', preferredYoloAvailable(descriptor, settings, { remote: !!projectId })), directory, worktreeIntent: worktreeIntentForNewWorkbench(settings, { desktop, remote: !!projectId }), ...(environment ? { environment } : {}) };
      const result = await native.launchCli(request);
      const skippedKeys = extractSkippedProtectedKeys(result.envSummary);
      launchEnv.noteSkipped(skippedKeys);
      const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
      const opened = workbenchSessionId(result);
      if (opened) {
        if (skippedNotice) setWarning(skippedNotice);
        onWorkbenchSession?.(opened);
        return;
      }
      const launchedText = desktop ? t('tools.workspace.launchedDesktop', { name: descriptor?.name ?? toolId }) : t('tools.workspace.launched', { name: descriptor?.name ?? toolId });
      if (skippedNotice) setWarning(`${launchedText} ${skippedNotice}`);
      else setNotice(launchedText);
    } catch (failure) {
      if (await failedInWorkbench(desktop)) {
        const settings = await native.getLaunchSettings().catch(() => null);
        const environment = desktop ? undefined : normalizeEnvironmentSelection(launchEnv.value);
        onWorkbenchFailure?.({ detail: errorText(failure), retry: { kind: 'launch', request: { toolId, projectId, sessionId: null, ...(projectId ? { remoteIntent: { kind: 'new' as const } } : {}), mode: preferredLaunchMode(settings, 'cli', preferredYoloAvailable(descriptor, settings, { remote: !!projectId })), directory, worktreeIntent: worktreeIntentForNewWorkbench(settings, { desktop, remote: !!projectId }), ...(environment ? { environment } : {}) } } });
        return;
      }
      setError(errorText(failure));
    } finally {
      setLaunching(false);
    }
  }
  async function createProfile() {
    let name = t('tools.workspace.newProfileTool', { tool: descriptor?.name ?? toolId }); let suffix = 1;
    while (workspace?.profiles.some(profile => profile.name === name)) name = t('tools.workspace.newProfileToolN', { tool: descriptor?.name ?? toolId, suffix: ++suffix });
    await openFrame('profile', { id: '', tool: toolId, name, version: 0, inheritCommon: false, files: {}, suppressed: {}, connection: null, nativeCredentials: {} });
  }
  async function switchScope(next: Scope, path = '') { if (next === scope && (next === 'global' || path === projectPath)) return; if (!await mayLeave()) return; discard(); setScope(next); setProjectPath(path); }
  async function switchResource(next: ResourceView) { if (next === resource || !await mayLeave()) return; discard(); setResource(next); }
  async function openResourceItem(next: 'agents' | 'skills' | 'plugins', key: string) {
    if (!supported[next]) return;
    if (next !== resource) { if (!await mayLeave()) return; discard(); setResource(next); }
    setResourceFocus({ resource: next, key, token: ++focusToken.current });
  }
  const focusFor = (view: ResourceView) => resourceFocus?.resource === view ? { path: resourceFocus.key, token: resourceFocus.token } : null;
  const pluginTabs = (['agents', 'skills'] as const).filter(view => supported[view]);
  async function pickProject() { const started = currentContext.current; try { const value = await open({ directory: true, multiple: false, title: t('tools.workspace.pickProjectTitle') }); if (typeof value === 'string' && alive.current && started === currentContext.current) await switchScope('project', value); } catch (failure) { setError(errorText(failure)); } }
  const openTarget = async (profileId: string, target?: AccountImpactScope) => {
    if (!await mayLeave()) return;
    if (target && (target.toolId !== toolId || !target.scope || target.scope === 'project' && !target.projectPath)) { setError(t('tools.workspace.scopeChanged')); return; }
    const nextScope = target?.scope ?? scope; const nextPath = target?.projectPath ?? projectPath; const original = currentContext.current; const navigation = epoch.current;
    const value = isRemote
      ? await native.getRemoteToolStore(remoteTargetId, toolId, scope, scope === 'project' ? projectPath : null).then(store => makeRemoteWorkspace({ targetId: remoteTargetId, toolId, executable: '', installed: true, version: null, detail: null }, store, scope)).catch(failure => { if (extractRemoteAgentFailure(failure)) setRemoteAgentError(failure); setError(errorText(failure)); return null; })
      : await native.getRegisteredToolWorkspace(toolId, nextScope, nextPath, false, true).catch(failure => { setError(errorText(failure)); return null; });
    if (!alive.current || original !== currentContext.current || navigation !== epoch.current || !value) return;
    const profile = value.profiles.find(item => item.id === profileId);
    if (!profile) { setError(t('tools.workspace.profileGone')); return; }
    discard(); setScope(nextScope); setProjectPath(nextScope === 'global' ? '' : nextPath); setResource('config');
    // Scope effects load the target first; open after that identity settles.
    const targetContext = JSON.stringify([toolId, nextScope, nextScope === 'global' ? '' : nextPath]);
    setTimeout(() => { if (alive.current && currentContext.current === targetContext) void openFrame('profile', profile, true); }, 0);
  };
  useEffect(() => {
    if (!repair || repair.page !== 'connections' || appliedRepair.current === repair.sequence) return;
    if (!repair.toolId) return;
    appliedRepair.current = repair.sequence;
    void (async () => {
      if (!await mayLeave()) return;
      discard();
      setTool(repair.toolId!);
      setScope(repair.scope ?? 'global');
      setProjectPath(repair.projectPath ?? '');
      setResource(repairView(repair) ?? 'config');
      if (repair.profileId && !isRemote) {
        const value = await native.getRegisteredToolWorkspace(repair.toolId!, repair.scope ?? 'global', repair.projectPath ?? '', false, true).catch(() => null);
        const profile = value?.profiles.find(item => item.id === repair.profileId);
        if (alive.current && profile) setTimeout(() => void openFrame('profile', profile, true), 0);
      }
    })();
  }, [repair]);
  async function openPendingComparison() {
    const pending = pendingComparison.current;
    if (!pending || pending.context !== currentContext.current || isRemote) return;
    pendingComparison.current = null;
    const identity = currentContext.current;
    if (pending.comparison) {
      setCompareError('');
      setComparison(pending.comparison);
      return;
    }
    try {
      const value = await native.compareRegisteredApplication(pending.profileId, pending.scope, pending.projectPath);
      if (alive.current && identity === currentContext.current) {
        setCompareError('');
        setComparison(value);
      }
    } catch { /* Keep the tools page open on config tab when comparison cannot be constructed. */ }
  }
  useEffect(() => {
    if (!openSequence || appliedOpen.current === openSequence) return; appliedOpen.current = openSequence;
    void (async () => {
      if (!await mayLeave()) return;
      discard();
      const nextTool = initialTool ?? toolId;
      const stored = readStoredContexts()[nextTool];
      const rawScope = openIntent?.scope ?? (stored ? stored.scope ?? 'global' : scope);
      const rawPath = rawScope === 'global'
        ? ''
        : (openIntent?.projectPath ?? (stored ? stored.projectPath ?? '' : projectPath));
      const nextScope: Scope = rawScope;
      const nextPath = nextScope === 'global' ? '' : rawPath;
      const nextResource = openIntent?.resource ?? stored?.resource ?? 'config';
      const targetContext = JSON.stringify([nextTool, nextScope, nextPath]);
      if (openIntent?.preserveFeedback) preserveFeedback.current = true;
      setResource(nextResource);
      setScope(nextScope); setProjectPath(nextPath);
      if (initialTool) setTool(initialTool);
      setProfileFocus(openIntent?.focusProfileId ? { context: targetContext, id: openIntent.focusProfileId } : null);
      setMemoryFocus(openIntent?.memory ? { memory: openIntent.memory, token: openSequence } : null);
      if (openIntent?.openInstall) {
        if (nextTool === toolId && workspace?.probe.tool === nextTool && nextResource === 'config') {
          setInstallOpenRequest({ tool: nextTool, token: ++installOpenToken.current });
        } else {
          pendingOpenInstall.current = nextTool;
        }
      }
      if (openIntent?.compareProfileId && !isRemote) {
        pendingComparison.current = {
          context: targetContext,
          profileId: openIntent.compareProfileId,
          scope: nextScope,
          projectPath: nextPath,
          comparison: openIntent.comparison ?? null,
        };
        if (targetContext === context && workspace) {
          void openPendingComparison();
          void reload(nextTool, nextScope, nextPath, true);
        }
      }
      if (!openIntent?.create) return;
      if (targetContext === context) await createProfile();
      else pendingCreate.current = true;
    })();
  }, [openSequence]);
  useEffect(() => {
    if (!workspace) return;
    if (pendingCreate.current) {
      pendingCreate.current = false;
      void createProfile();
    }
    if (pendingComparison.current && pendingComparison.current.context === context) {
      void openPendingComparison();
    }
    if (pendingOpenInstall.current && workspace.probe.tool === pendingOpenInstall.current && resource === 'config') {
      const targetTool = pendingOpenInstall.current;
      pendingOpenInstall.current = null;
      setInstallOpenRequest({ tool: targetTool, token: ++installOpenToken.current });
    }
  }, [workspace, context, resource]);
  useEffect(() => {
    if (!active || resource !== 'config' || !workspace || workspace.probe.tool !== toolId || profileFocus?.context !== context) return;
    setProfileFocus(null);
    const name = configBoard.current?.querySelector<HTMLElement>(`[data-profile-id="${CSS.escape(profileFocus.id)}"] [data-profile-name]`);
    name?.scrollIntoView({ block: 'nearest' });
    name?.focus({ preventScroll: true });
  }, [profileFocus, workspace, context, resource, active]);

  useEffect(() => {
    if (!toolId) return;
    try {
      const all = readStoredContexts();
      all[toolId] = { resource, scope, projectPath };
      localStorage.setItem(contextStoreKey, JSON.stringify(all));
    } catch { /* 布局与功能不依赖本地存储。 */ }
  }, [toolId, resource, scope, projectPath]);
  const supportedRef = useRef(supported); supportedRef.current = supported;
  const switchResourceRef = useRef(switchResource); switchResourceRef.current = switchResource;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const index = Number(event.key) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= resourceViews.length) return;
      const next = resourceViews[index];
      if (!supportedRef.current[next] || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      void switchResourceRef.current(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
  useEffect(() => {
    if (!discardSignal || appliedDiscard.current === discardSignal) return;
    appliedDiscard.current = discardSignal;
    discard();
  }, [discardSignal]);
  async function apply(profile: RegisteredProfile) {
    if (applyLock.current === currentContext.current) return;
    remoteReads.beginWriteAction();
    // The button that was pressed goes away once the configuration is in use; its radio stays.
    configBoard.current?.querySelector<HTMLElement>(`[data-profile-id="${CSS.escape(profile.id)}"] [role="radio"]`)?.focus({ preventScroll: true });
    applyLock.current = currentContext.current;
    if (!await mayLeave()) { applyLock.current = null; return; }
    const identity = currentContext.current; applyLock.current = identity; setApplying(profile.id); setError(''); setNotice('');
    try {
      if (isRemote) {
        const storeKey = JSON.stringify([remoteReads.identity, toolId, scope, projectPath]);
        const store = remoteStoreRef.current?.key === storeKey
          ? remoteStoreRef.current.store
          : await native.getRemoteToolStore(remoteTargetId, toolId, scope, scope === 'project' ? projectPath : null);
        await native.saveRemoteToolStore(remoteTargetId, toolId, { ...store, currentFiles: profile.files, profiles: store.profiles.map(item => item.id === profile.id ? profile : item) }, scope, scope === 'project' ? projectPath : null);
      } else await native.applyRegisteredNativeProfile(toolId, profile.id, scope, projectPath || undefined, false);
      if (identity !== currentContext.current || !alive.current) return; await reload(toolId, scope, projectPath, true); setNotice(t('tools.workspace.applied')); }
    catch (failure) { if (identity !== currentContext.current || !alive.current) return; if (extractRemoteAgentFailure(failure)) setRemoteAgentError(failure); setError(errorText(failure)); try { const value = await native.compareRegisteredApplication(profile.id, scope, projectPath); if (identity === currentContext.current) { setCompareError(''); setComparison(value); } } catch {} }
    finally { if (applyLock.current === identity) applyLock.current = null; if (identity === currentContext.current) setApplying(null); }
  }
  function closeComparison() { setComparison(null); setCompareError(''); }
  async function compareUse() {
    if (!comparison || updateBlocks) return; const value = comparison; const identity = currentContext.current; setBusy(true); setError(''); setCompareError('');
    try {
      if (isRemote) { closeComparison(); return; }
      await native.applyComparedApplication(value, scope, projectPath); if (identity === currentContext.current && alive.current) { closeComparison(); await reload(toolId, scope, projectPath, true); setNotice(t('tools.workspace.appliedShort')); }
    }
    catch (failure) {
      if (identity !== currentContext.current || !alive.current) return;
      setCompareError(errorText(failure));
      // The comparison is usually stale (the file, profile or account changed after it was
      // taken). Refresh it so the dialog shows the current difference and a retry uses it.
      try { const fresh = await native.compareRegisteredApplication(value.profile.id, scope, projectPath); if (identity === currentContext.current && alive.current) setComparison(fresh); } catch { /* keep the error and the old view */ }
    }
    finally { if (identity === currentContext.current) setBusy(false); }
  }
  async function duplicate(profile: RegisteredProfile) { if (!await mayLeave()) return; const copy = structuredClone(profile); copy.id = ''; copy.version = 0; delete copy.revision; copy.name += t('tools.workspace.copySuffix'); await openFrame('profile', copy, true, t('tools.workspace.frameCopy', { name: profile.name })); }
  async function remove(profile: RegisteredProfile) {
    if (busy || !!applying) return;
    remoteReads.beginWriteAction();
    const identity = currentContext.current;
    const activeBinding = !isRemote && workspace?.binding?.profileId === profile.id;
    const message = activeBinding
      ? t('tools.workspace.confirmDeleteActive', { name: profile.name })
      : t('tools.workspace.confirmDelete', { name: profile.name });
    if (!await confirmAction(message, () => alive.current && identity === currentContext.current, { title: t('tools.workspace.deleteTitle'), confirmLabel: t('tools.agents.delete'), destructive: true })) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (isRemote) await native.deleteRemoteToolProfile(remoteTargetId, toolId, profile.id);
      else await native.deleteNativeProfile(profile.id, profile.version, profile.revision ?? '');
      workspaceSnapshots.clear();
      if (quotaEdit?.profileId === profile.id) setQuotaEdit(null);
      if (comparison?.profile.id === profile.id) closeComparison();
      if (identity === currentContext.current && alive.current) {
        await reload(toolId, scope, projectPath, true);
        if (identity === currentContext.current && alive.current) {
          setNotice(activeBinding ? t('tools.workspace.deletedActive') : t('tools.workspace.deleted'));
        }
      }
    } catch (failure) {
      if (identity === currentContext.current && alive.current && extractRemoteAgentFailure(failure)) setRemoteAgentError(failure);
      setError(errorText(failure));
    } finally {
      if (identity === currentContext.current) setBusy(false);
    }
  }
  function stored(result: ConfigurationSaveResult) { if (result.profile) setWorkspace(value => value ? { ...value, profiles: [...value.profiles.filter(profile => profile.id !== result.profile!.id), result.profile!] } : value); if (result.common) setWorkspace(value => value ? { ...value, common: result.common } : value); }
  function changed(_draft: ConfigurationDraft) { epoch.current++; }
  function cancelMaintenance() {
    if (!maintenance?.running || maintenance.cancelling) return;
    setMaintenance({ ...maintenance, cancelling: true });
    void native.cancelCliMaintenance(maintenance.tool).catch(failure => setMaintenance(previous => previous ? { ...previous, cancelling: false, error: errorText(failure) } : previous));
  }
  function isAcpMaintenanceAction(action: MaintenanceAction) {
    return action === 'install_acp' || action === 'upgrade_acp' || action === 'uninstall_acp' || action === 'migrate_acp';
  }
  function confirmMaintenance(action: MaintenanceAction) {
    const dep = descriptor?.acp?.entry?.dependency;
    const pkg = dep?.name ?? '';
    const obsolete = dep?.obsoletePackage ?? '';
    if (action === 'install_acp') {
      return confirmAction(t('tools.workspace.maintainAcpInstallConfirm', { pkg }), () => alive.current, {
        title: t('tools.workspace.maintainAcpInstallTitle'),
        confirmLabel: t('tools.plugins.action.install'),
      });
    }
    if (action === 'upgrade_acp') {
      return confirmAction(t('tools.workspace.maintainAcpUpgradeConfirm', { pkg }), () => alive.current, {
        title: t('tools.workspace.maintainAcpUpgradeTitle'),
        confirmLabel: t('tools.plugins.action.update'),
      });
    }
    if (action === 'migrate_acp') {
      return confirmAction(t('tools.workspace.maintainAcpMigrateConfirm', { pkg, obsolete }), () => alive.current, {
        title: t('tools.workspace.maintainAcpMigrateTitle'),
        confirmLabel: t('tools.workspace.maintainAcpMigrateAction'),
      });
    }
    if (action === 'uninstall_acp') {
      return confirmAction(t('tools.workspace.maintainAcpUninstallConfirm', { pkg }), () => alive.current, {
        title: t('tools.workspace.maintainAcpUninstallTitle'),
        confirmLabel: t('tools.plugins.action.uninstall'),
        destructive: true,
      });
    }
    return confirmAction(action === 'upgrade_major' ? t('tools.workspace.maintainMajorConfirm') : t('tools.workspace.maintainConfirm'), () => alive.current, {
      title: action === 'uninstall_npm' ? t('tools.workspace.maintainUninstallTitle') : action === 'install' || action === 'install_native' ? t('tools.workspace.maintainInstallTitle') : action === 'upgrade_major' ? t('tools.workspace.maintainMajorTitle') : t('tools.workspace.maintainUpgradeTitle'),
      confirmLabel: action === 'uninstall_npm' ? t('tools.plugins.action.uninstall') : action === 'install' || action === 'install_native' ? t('tools.plugins.action.install') : action === 'upgrade_major' ? t('tools.workspace.maintainMajorAction') : t('tools.plugins.action.update'),
    });
  }
  async function maintain(action: MaintenanceAction, source?: string, retry = false, lineVersion?: string, target?: string, fromOverride?: string | null) {
    if (busy || applying || maintenanceRunning.current) return;
    if (!retry && (!await mayLeave() || !await confirmMaintenance(action))) return;
    const acpAction = isAcpMaintenanceAction(action);
    const startedContext = currentContext.current;
    const startedTool = toolId;
    maintenanceRunning.current = true;
    const installed = workspace?.probe.installations.find(item => item.status === 'available' && item.path === workspace.probe.selectedPath) ?? workspace?.probe.installations.find(item => item.status === 'available');
    const from = acpAction
      ? (action === 'install_acp' ? null : (fromOverride ?? null))
      : (action.startsWith('install') ? null : installed?.version?.trim() || null);
    setMaintenance(previous => ({ expanded: retry && previous?.expanded, tool: toolId, host: remoteTargetId, name: descriptor.name, running: true, action, source, lineVersion, target, from, output: '', error: '', startedAt: Date.now() }));
    let stop: (() => void) | undefined;
    try {
      stop = await listen<MaintenanceProgress>('cliora:maintenance-progress', event => {
        if (alive.current && event.payload.toolId === toolId) setMaintenance(previous => previous ? { ...previous, output: event.payload.output } : previous);
      }).catch(() => undefined);
      const result = isRemote
        ? await native.maintainRemoteCli(remoteTargetId, toolId, action, source, lineVersion)
        : await native.maintainRegisteredCli(toolId, action, source, lineVersion);
      if (acpAction) {
        window.dispatchEvent(new CustomEvent(ACP_DEPENDENCY_CHANGED_EVENT, {
          detail: { toolId, targetId: isRemote ? remoteTargetId : null, action, version: result.version ?? null },
        }));
      }
      if (alive.current) setMaintenance(previous => previous ? { ...previous, running: false, cancelling: false, output: result.output, version: result.version, finishedAt: Date.now() } : previous);
    } catch (failure) {
      if (alive.current) {
        if (extractRemoteAgentFailure(failure)) setRemoteAgentError(failure);
        setMaintenance(previous => previous ? { ...previous, running: false, cancelling: false, error: errorText(failure), finishedAt: Date.now() } : previous);
      }
    } finally {
      stop?.();
      if (alive.current) {
        recheckTool.current(startedTool);
        if (currentContext.current === startedContext) {
          if (acpAction) {
            setAcpRefreshToken(value => value + 1);
          } else {
            await reload(toolId, scope, projectPath, true);
            setAcpRefreshToken(value => value + 1);
          }
        }
      }
    }
  }
  async function savePath() { if (isRemote) return; if (!await mayLeave()) return; setBusy(true); try { await native.setRegisteredCustomCliPath(toolId, customPath.trim() || null); await reload(toolId, scope, projectPath, true); } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); } }
  async function usePath(path: string) { if (isRemote) return; if (!await mayLeave()) return; setBusy(true); try { await native.setRegisteredCustomCliPath(toolId, path); await reload(toolId, scope, projectPath, true); } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); } }
  async function openAccountQuota(queryId: string) { if (!await mayLeave()) return; const query = quota.queries.find(item => item.id === queryId); if (!query) { void quota.reload(); setError(t('tools.workspace.quotaChanged')); return; } setAccountUsageQuery(query); }
  const quotaIds = new Set(quota.queries.map(query => query.config.identity.profileId));
  const currentFile = workspace?.snapshots.some(snapshot => snapshot.fingerprint && !workspace.probe.nativeFiles.find(file => file.role === snapshot.role)?.sensitive);
  const nativeFileLabel = shortPath(displayPath(workspace?.probe.nativeFiles.find(file => !file.sensitive && workspace.snapshots.some(snapshot => snapshot.role === file.role && snapshot.fingerprint))?.path ?? ''));
  // A remote target reads its own files through its own store; only this machine's read-only
  // comparison speaks for a local native file.
  const fileState: ConfigurationNativeFileState = isRemote || nativeFile?.key !== context ? 'unchecked' : nativeFile.state;
  // One statement about this exact scope, judged from the same binding the rows read.
  const live = configurationLiveState(workspace?.binding, workspace?.profiles ?? [], workspace?.common, scope, isRemote, fileState);
  // An application record that cannot be read is "unconfirmed" for the row, and the strip that
  // summarises it must not turn the same unknown into a definite "no longer in effect".
  const recordUnreadable = !!live.profile && !!workspace && !configurationApplicationState(live.profile, workspace.binding, workspace.common).trusted;
  const liveState: ConfigurationLiveState = live.state === 'invalid' && recordUnreadable ? 'unconfirmed' : live.state;
  const liveTone = liveState === 'unconfirmed' ? 'unknown' : live.tone;
  const liveCopy: Record<ConfigurationLiveState, { label: string; value: string; title: string; note?: string }> = {
    applied: { label: t('tools.workspace.liveNow'), value: live.profile?.name ?? '', title: t('tools.workspace.liveHint') },
    invalid: { label: t('tools.workspace.liveInvalid'), value: live.profile?.name ?? t('tools.workspace.liveInvalidMissing'), title: t('tools.workspace.liveInvalidHint'), note: t('tools.workspace.liveInvalidNote') },
    // The applied record is readable; the file it wrote is not what is there any more.
    external: { label: t('tools.workspace.liveExternal'), value: live.profile?.name ?? '', title: t('tools.workspace.liveExternalHint'), note: t('tools.workspace.liveExternalNote') },
    unconfirmed: isRemote ? { label: t('tools.workspace.liveUnconfirmed'), value: t('tools.workspace.liveUnconfirmedValue'), title: t('tools.workspace.liveUnconfirmedHint') } : { label: t('tools.workspace.liveUnconfirmed'), value: t('tools.workspace.liveUnconfirmedLocalValue'), title: t('tools.workspace.liveUnconfirmedLocalHint') },
    unapplied: { label: t('tools.workspace.liveUnapplied'), value: '', title: t('tools.workspace.liveUnappliedHint') },
    project_unbound: { label: t('tools.workspace.liveProjectUnbound'), value: '', title: t('tools.workspace.liveProjectUnboundHint') },
  };
  const liveText = liveCopy[liveState];
  const modelOf = (profile: RegisteredProfile) => workspace?.profileModelSummaries ? workspace.profileModelSummaries[profile.id]?.model : profile.connection?.model;
  const query = filter.trim().toLowerCase();
  const pinned = live.profile?.id;
  const writesBlocked = !!workspace && workspace.probe.nativeWrites.state !== 'supported';
  const subscribed = (profile: RegisteredProfile) => quotaIds.has(profile.id) || quota.expects(profile.id) || profile.authentication?.kind === 'oauth';
  if (!workspace || active && !visible.current) { placement.current = null; touched.current = false; visits.current++; }
  visible.current = active;
  const profilesById = new Map(workspace?.profiles.map(profile => [profile.id, profile]));
  if (workspace) placement.current = placeProfiles(placement.current, { ids: [...profilesById.keys()], pinned, subscribed: id => subscribed(profilesById.get(id)!), touched: touched.current, longFrom: 6, strip: liveState !== 'applied', locked: writesBlocked });
  const showProfileFilter = !!workspace?.profiles.length && !!(placement.current?.long || filter || category);
  const words = searchWords(query);
  const accountLabels = new Map(accounts.accounts.map(account => [account.id, account.label]));
  const readings = new Map(quota.cache.map(cache => [cache.queryId, cache]));
  const profiles = (workspace?.profiles ?? []).map(profile => {
    const model = modelOf(profile);
    const site = host(profile.connection?.baseUrl);
    const auth = profile.authentication;
    const account = auth?.kind === 'oauth' ? accountLabels.get(auth.accountId) : '';
    const credential = auth?.kind === 'oauth' ? account ? t('tools.workspace.credentialAccount', { label: account }) : t('tools.workspace.sourceManaged')
      : auth?.kind === 'api_key' ? t('tools.workspace.sourceApiKey') : auth?.kind === 'rebind_required' ? t('tools.workspace.credentialRebind') : t('tools.workspace.sourceCli');
    const source = site ? `${credential} · ${site}` : credential;
    const state = configurationRowState(profile, workspace?.binding, workspace?.common, fileState);
    const queries = isRemote ? [] : profileQueries(quota, profile.id, profile.version);
    const review = state !== 'active' && state !== 'saved' || auth?.kind === 'rebind_required' || queries.some(q => {
      const cache = readings.get(q.id);
      if (!q.config.enabled || cache?.generation !== q.generation) return false;
      return cache.authPaused || cache.errors.length || cache.success?.result.errors.length
        || cache.success?.result.metrics.some(metric => metric.missingReason || usageLevel(metric, Date.now(), lowPct) !== 'normal');
    });
    const matched = matchesWords(words, profile.name, model, source);
    return { profile, model, source, state, queries, review, matched };
  });
  const byProfile = new Map(profiles.map(item => [item.profile.id, item]));
  const withQuota = profiles.filter(item => item.queries.length).length;
  const forReview = profiles.filter(item => item.review).length;
  const filtering = !!query || !!category;
  const matches = (profile: RegisteredProfile) => {
    // A background refresh may resolve the warning behind the editor. Keep its
    // owning row mounted until the user has finished with the draft.
    if (quotaEdit?.profileId === profile.id) return true;
    const item = byProfile.get(profile.id)!;
    return item.matched && (category === 'quota' ? item.queries.length > 0 : category === 'review' ? item.review : true);
  };
  const clearProfileFilters = () => {
    setCategory(null);
    setFilter('');
    profileSearch.current?.focus({ preventScroll: true });
  };
  // The one in use (or meant to be, while its record needs attention) led when this visit began.
  const profileGroups = ([
    ['current', ''],
    ['subscription', t('tools.workspace.groupSubscription')],
    ['other', t('tools.workspace.groupOther')],
    ['added', t('tools.workspace.groupAdded')],
  ] as const).map(([id, label]) => ({ id, label, profiles: placement.current?.rows.flatMap(row => row.group === id ? profilesById.get(row.id) ?? [] : []) ?? [] }))
    .map(group => ({ ...group, visible: group.profiles.filter(matches) })).filter(group => group.visible.length);
  // A few rows are read at once; headings between them would only take their height.
  const labelled = (id: string) => showProfileFilter && (id === 'added' || !!placement.current?.labelled);
  // One Tab stop for the choice: the configuration in use, otherwise the first one shown.
  const visibleProfiles = profileGroups.flatMap(group => group.visible);
  const choiceStop = visibleProfiles.find(profile => profile.id === pinned)?.id ?? visibleProfiles[0]?.id;
  // Search leads to the editable names, never the radio buttons which write native files.
  const profileNames = () => Array.from(configBoard.current?.querySelectorAll<HTMLButtonElement>('[data-profile-name]') ?? []);
  const focusName = (name?: HTMLButtonElement) => {
    if (!name) return;
    name.focus({ preventScroll: true });
    name.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const searchProfiles = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key === 'Escape' && category && !filter) {
      event.preventDefault();
      event.stopPropagation();
      clearProfileFilters();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusName(profileNames().at(event.key === 'ArrowDown' ? 0 : -1));
    } else if (event.key === 'Enter' && filtering && visibleProfiles.length && !event.repeat) {
      event.preventDefault();
      profileNames()[0]?.click();
    }
  };
  const browseProfiles = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLButtonElement;
    if (target.getAttribute('role') === 'radio') { navigateRadios(event); return; }
    if (!target.matches('[data-profile-name]')) return;
    if (event.key === 'Escape' && showProfileFilter) {
      event.preventDefault();
      event.stopPropagation();
      profileSearch.current?.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const names = profileNames();
    const index = names.indexOf(target);
    if (event.key === 'ArrowUp' && index === 0 && showProfileFilter) profileSearch.current?.focus();
    else focusName(names[event.key === 'Home' ? 0 : event.key === 'End' ? names.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)]);
  };
  // Applying a local configuration first runs this CLI to confirm its version, and an update is replacing
  // exactly those files. A remote apply only writes files, and other CLIs share nothing with the run.
  // The ACP bridge is a separate package that neither an apply nor a launch from here runs.
  const headline = maintenance ? t(`tools.workspace.maintenanceHeadline.running.${maintenance.action}`, { name: maintenance.name }) : '';
  const replacingCli = updatingHere && !isAcpMaintenanceAction(maintenance.action);
  const updateBlocks = replacingCli && !isRemote ? t('tools.workspace.updateBlocks', { headline }) : '';
  const launchBlocks = replacingCli ? t('tools.workspace.updateBlocksLaunch', { headline }) : '';
  const writesReason = writesBlocked ? `${t('tools.workspace.applyBlocked')}${workspace.probe.nativeWrites.reason ? ` · ${workspace.probe.nativeWrites.reason}` : ''}` : '';
  const applyBlocks = updateBlocks || writesReason;
  const writesNote = writesBlocked && <p id={updateBlocks ? undefined : 'tools-apply-blocked'} className={styles.boardNote}><Icon name="lock" size={14} />{writesReason}</p>;
  const requestApply = (profile: RegisteredProfile) => {
    if (applyBlocks) { setWarning(applyBlocks); setNudge(value => value + 1); return; }
    if (!busy && !applying) void apply(profile);
  };
  usePublishCliUpdate(installing && maintenance.host === 'local' && !isAcpMaintenanceAction(maintenance.action) ? maintenance.tool : '', headline);
  useRowAnchor(configBoard, '[data-profile-id]', `${context}|${visits.current}|${!!workspace && resource === 'config'}`, !!applying);
  const requestLaunch = () => { if (launchBlocks) setWarning(launchBlocks); else void launch(); };
  const stateWording = { pending: 'tools.workspace.statePending', external: 'tools.workspace.stateExternal', unconfirmed: 'tools.workspace.stateUnconfirmed' } as const;
  // The one alert of this page stands with the configuration it is about, or below the list when that is not shown here.
  const notice = !isRemote && <QuotaNotice queries={quota.queries} cache={quota.cache} className={styles.rowNotice} onOpen={onOpenQuotaPlace && ((place, matter) => onOpenQuotaPlace(place, matter ? { queryId: matter.queryId, toolId: matter.toolId } : undefined))} />;
  const noticeProfile = quota.queries.find(item => item.id === quotaMatters[0]?.queryId)?.config.identity.profileId;
  const noticeInRow = !!noticeProfile && visibleProfiles.some(profile => profile.id === noticeProfile);
  function row(profile: RegisteredProfile) {
    const binding = workspace?.binding;
    const { same, commonPending, trusted } = configurationApplicationState(profile, binding, workspace?.common);
    const { model, source, state, queries } = byProfile.get(profile.id)!;
    // Five row states: in effect, saved and pending apply, saved only, an applied file that was
    // changed outside Cliora, and a record that can no longer be confirmed. The last two are never
    // shown as in effect and never read as a plain pending apply.
    // An external change or an unconfirmed record keeps its one fix: apply this configuration again.
    const reapply = state === 'external' || state === 'unconfirmed';
    const frozen = same && trusted ? binding?.appliedSummary : null;
    const frozenSource = frozen?.authentication.kind === 'oauth' ? t('tools.workspace.sourceManaged') : frozen?.authentication.kind === 'api_key' ? t('tools.workspace.sourceApiKey') : t('tools.workspace.sourceCli');
    const authentication = profile.authentication;
    const versionNote = same && (binding!.profileVersion !== profile.version || commonPending) ? `${t('tools.workspace.versions', { used: binding!.profileVersion, saved: profile.version })}${commonPending ? t('tools.workspace.commonPending') : ''}` : '';
    const usedSummary = frozen ? [frozenSource, frozen.providerId, host(frozen.baseUrl ?? undefined), frozen.model].filter(Boolean).join(' · ') : '';
    const usedNote = usedSummary ? t('tools.workspace.lastUsed', { summary: usedSummary }) : '';
    const blocked = busy || !!applying || !!applyBlocks;
    const note = state === 'external' ? t('tools.workspace.rowExternalChanged') : state === 'unconfirmed' ? t('tools.workspace.rowUnconfirmed') : '';
    const noteTitle = note && `${t(stateWording[state as 'external' | 'unconfirmed'])}\n${note}\n${t(state === 'external' ? 'tools.workspace.liveExternalHint' : trusted ? 'tools.workspace.liveUnconfirmedLocalHint' : 'tools.workspace.liveUnconfirmedRecordHint')}`;
    const open = () => void openFrame('profile', profile);
    return <div className={styles.profileRow} role="listitem" data-profile-id={profile.id} data-profile-state={state} data-active={state === 'active' || undefined} data-long-name={profile.name.length > 16 || undefined} key={profile.id}><div className={styles.rowGrid}>
      {/* A click anywhere on the line opens the configuration; its name is the same action for the keyboard. */}
      <div className={styles.profileHead} data-tools-row-head onPointerEnter={warmEditor} onClick={event => { if (!(event.target as Element).closest('button, summary, details, a, [data-tools-row-actions]')) open(); }}>
        <button type="button" role="radio" className={styles.choice} aria-checked={state === 'active'} aria-disabled={state !== 'active' && blocked || undefined} aria-label={t('tools.workspace.choose', { name: profile.name })} title={state !== 'active' && applyBlocks || t(state === 'active' ? 'tools.workspace.stateActive' : 'tools.workspace.choose', { name: profile.name })} aria-describedby={state !== 'active' && applyBlocks ? 'tools-apply-blocked' : undefined} tabIndex={profile.id === choiceStop ? 0 : -1} onClick={() => { if (state !== 'active') requestApply(profile); }}><span aria-hidden="true" /></button>
        <span className={styles.profileMain}>
          <span className={styles.profileTitle}><button className={styles.profileName} data-profile-name aria-label={profile.name} title={profile.name} onFocus={warmEditor} onClick={open}><MatchedText text={profile.name} query={query} /></button>{state === 'active' ? <StatusBadge className={styles.profileState} domain="profile" state={state} dot={false} /> : state !== 'saved' && /* The whole wording, or a short one where it does not fit. */ <span className={styles.profileWarning} title={noteTitle || t(stateWording[state])}>
            <span className={styles.warningShort} aria-hidden="true"><Badge tone="warning" dot={state === 'external'}><span data-label={t(`${stateWording[state]}Short`)} /></Badge></span>
            <span className={styles.warningFull}>{state === 'pending' ? <StatusBadge domain="profile" state={state} dot={false} /> : <Badge tone="warning" dot={state === 'external'}>{t(stateWording[state])}</Badge>}</span>
          </span>}</span>
          <span className={styles.profileFacts}>
            <InlineMeta className={styles.profileMeta} data-tools-row-facts items={[
              model ? { key: 'model', content: <MatchedText text={model} query={query} />, title: model } : null,
              { key: 'source', content: <span data-tone={authentication?.kind === 'rebind_required' ? 'warn' : undefined}><MatchedText text={source} query={query} /></span>, title: t('tools.workspace.savedAs', { credential: source }) },
              ...(() => {
                const speed = speedChecks[profile.id];
                if (!speed) return [];
                const latency = typeof speed.latencyMs === 'number' ? speed.latencyMs : null;
                const tone = speed.state === 'running'
                  ? 'neutral'
                  : speed.state === 'failed'
                    ? 'danger'
                    : speed.state === 'partial' || (latency !== null && latency >= 1500)
                      ? 'warning'
                      : speed.state === 'passed'
                        ? 'success'
                        : 'neutral';
                const text = (() => {
                  switch (speed.state) {
                    case 'running': return t('tools.speed.testing');
                    case 'cancelled': return t('tools.speed.cancelled');
                    case 'skipped': return t('tools.speed.skipped');
                    case 'missing': return t('tools.speed.missing');
                    case 'failed': return t('tools.speed.failed');
                    default: return latency !== null
                      ? t('tools.speed.ms', { ms: latency })
                      : speed.state === 'partial' ? t('tools.speed.partial') : t('tools.speed.ok');
                  }
                })();
                const checkedTime = speed.checkedAt
                  ? t('tools.speed.checkedAt', { time: new Date(speed.checkedAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) })
                  : '';
                const tip = [
                  speed.message,
                  typeof speed.httpStatus === 'number' ? t('tools.speed.httpStatus', { status: speed.httpStatus }) : '',
                  checkedTime,
                ].filter(Boolean).join(' · ');
                return [{
                  key: 'speed',
                  content: <Badge tone={tone} dot={speed.state === 'passed' || speed.state === 'partial'} className={styles.speedBadge}>{text}</Badge>,
                  title: tip || text,
                }];
              })(),
            ]} />
            {note && <span className={styles.profileNote} title={noteTitle}><span>{note}</span></span>}
          </span>
          {versionNote && <details className={styles.profileDetails}><summary title={t('tools.workspace.detailsSummary')}><span>{t('tools.workspace.detailsSummary')}</span></summary><span className={styles.profileHistory}><span title={versionNote}>{versionNote}</span>{usedNote && <span title={usedNote}>{usedNote}</span>}</span></details>}
        </span>
        <span className={styles.profileActions} data-tools-row-actions onMouseDown={event => { /* A press on what does nothing now must not take the focus from the chosen radio. */ if (!(event.target as Element).closest('button:not([aria-disabled="true"])')) event.preventDefault(); }}><Button variant="ghost" size="sm" className={styles.rowEdit} onFocus={warmEditor} onClick={open}>{t('tools.workspace.edit')}</Button><span className={styles.rowUseSlot}>
          {/* The room of every wording is kept, so neither the quota nor a second click in the same spot depends on the state. */}
          {[t('tools.workspace.use'), t('tools.workspace.useNew'), t('tools.workspace.liveReapply'), t('tools.workspace.applying')].map((label, index) => <span key={index} className={styles.rowUseSpace} data-label={label} aria-hidden="true" />)}
          {state !== 'active' && <Button size="sm" variant={reapply ? 'secondary' : 'ghost'} className={styles.rowUse} data-needed={reapply || applying === profile.id || undefined} aria-disabled={blocked || undefined} title={applyBlocks || undefined} aria-describedby={applyBlocks ? 'tools-apply-blocked' : undefined} onClick={() => requestApply(profile)}>{applying === profile.id ? t('tools.workspace.applying') : reapply ? t('tools.workspace.liveReapply') : same ? t('tools.workspace.useNew') : t('tools.workspace.use')}</Button>}
        </span><RowMenu label={t('tools.workspace.rowMenu', { name: profile.name })}>{state !== 'active' && <button role="menuitem" aria-disabled={blocked || undefined} title={applyBlocks || undefined} onClick={() => requestApply(profile)}><Icon name="check" size={14} /><span>{reapply ? t('tools.workspace.liveReapply') : same ? t('tools.workspace.useNew') : t('tools.workspace.use')}</span></button>}<button role="menuitem" onClick={open}><Icon name="pencil" size={14} /><span>{t('tools.workspace.editConfig')}</span></button>{!isRemote && <button role="menuitem" disabled={!!batchSpeedId} onClick={() => void runSpeedChecks([profile.id])}><Icon name="plug" size={14} /><span>{t('tools.speed.testSingle')}</span></button>}<button role="menuitem" onClick={() => void duplicate(profile)}><Icon name="copy" size={14} /><span>{t('tools.workspace.duplicateConfig')}</span></button>{!isRemote && <>
          {queries.filter(query => query.config.enabled).map(query => <QuotaRefreshAction key={`refresh:${query.id}`} state={quota} query={query} menu={queries.length > 1 ? 'named' : 'single'} />)}
          {queries.map(query => <button key={query.id} role="menuitem" onClick={() => setQuotaEdit({ profileId: profile.id, query: query.id })}><Icon name="settings" size={14} /><span>{queries.length > 1 ? t('tools.quota.settingsOf', { label: queryLabel(query) }) : t('tools.quota.settings')}</span></button>)}<button role="menuitem" onClick={() => setQuotaEdit({ profileId: profile.id, query: 'new' })}><Icon name="plus" size={14} /><span>{t('tools.workspace.addQuota')}</span></button></>}<button role="menuitem" data-danger="true" disabled={busy || !!applying} onClick={() => void remove(profile)}><Icon name="trash" size={14} /><span>{t('tools.workspace.deleteConfig')}</span></button></RowMenu></span>
      </div>
      {!isRemote && <ProfileQuota profileId={profile.id} profileVersion={profile.version} toolId={toolId} profileAccountId={profile.authentication?.kind === 'oauth' ? profile.authentication.accountId : undefined} state={quota} edit={quotaEdit?.profileId === profile.id ? quotaEdit.query : null} onEditClose={() => setQuotaEdit(null)} />}
    </div>{noticeInRow && profile.id === noticeProfile && notice}</div>;
  }
  // A strip that was needed when the visit began keeps its line above the rows and says when all is well
  // again. One that is needed only later goes below everything, so neither moves a row.
  const stripAbove = !!placement.current?.strip;
  const stripBelow = !stripAbove && liveState !== 'applied';
  // The first question of this page: which configuration is used, can it work, how much is left. The strip
  // above answers it when something is off; without one a quiet line does. It keeps its place for the visit.
  const own = workspace && { binding: workspace.binding, profiles: workspace.profiles };
  const effective = isRemote || !own ? null : effectiveProfile({ toolId, directory: scope === 'project' ? projectPath : null, projects, choices: null, own: scope === 'project' ? own : null, global: scope === 'global' ? own : null });
  const left = effective && quotaSummary(effectiveQueries(effective, toolId, quota.queries.filter(query => query.config.enabled)), quota.cache, Date.now(), lowPct);
  const leftText = left?.lead ? <span className={styles.currentLeft} data-tone={left.tone} data-current-left="" title={[left.value, left.note].filter(Boolean).join(' · ')}>{[left.value, left.lastReading].filter(Boolean).join(' · ')}</span> : null;
  const account = boundAccount(effective?.state === 'known' ? effective.accountId : null, accounts);
  const usability = !workspace || isRemote ? null : currentUsability({
    tool: workspace, account, rebind: live.profile?.authentication?.kind === 'rebind_required', quotaReading: !quota.ready,
    quotaAuth: !!left?.readings.some(item => item.state === 'auth'),
    quotaSpent: !!left?.lead?.tightest && ['over', 'spent', 'expired'].includes(usageLevel(left.lead.tightest, Date.now(), lowPct)),
  });
  const problem = usability?.state === 'problem' ? usability.problem : null;
  const diagnosticsPath = scope === 'project' && projectPath ? projectPath : null;
  // Where this one is settled: the page of the account, the configuration or the quota, otherwise the diagnostics.
  const settle = (): { label: string; run: (opener: HTMLElement) => void } | null => {
    if (problem === 'account' || usability?.state === 'unconfirmed' && ['failed', 'gone', 'pending', 'unknown'].includes(usability.reason)) return supported.accounts ? { label: t('tools.current.openAccount'), run: () => void switchResource('accounts') } : null;
    if (problem === 'rebind' && live.profile) { const profile = live.profile; return { label: t('tools.workspace.editConfig'), run: () => void openFrame('profile', profile) }; }
    if (problem === 'auth' || problem === 'spent') return onOpenQuotaPlace ? { label: t('tools.current.openQuota'), run: () => onOpenQuotaPlace('quota', { toolId }) } : null;
    return problem && onOpenDiagnostics ? { label: t('tools.current.openDoctor'), run: opener => onOpenDiagnostics(opener, toolId, diagnosticsPath) } : null;
  };
  const quotaChecked = !left?.lead ? 'none' : left.lead.tightest && ['ok', 'partial'].includes(left.lead.state) ? 'read' : 'unread';
  const current = problem ? { id: problem, tone: 'warning', text: usability?.state === 'problem' && usability.more ? t('tools.current.more', { problem: t(`tools.current.${problem}`), count: usability.more }) : t(`tools.current.${problem}`), hint: undefined }
    : liveState !== 'applied' ? { id: liveState, tone: 'warning', text: liveText.label, hint: liveText.title }
      : usability?.state === 'unconfirmed' ? { id: 'unconfirmed', tone: 'unknown', text: t('tools.current.unconfirmed'), hint: t(`tools.current.unconfirmedHint.${usability.reason}`) }
        : { id: 'usable', tone: 'ok', text: t('tools.current.usable'), hint: [t('tools.current.usableHint'), t(`tools.current.accountHint.${account === 'none' ? 'none' : 'signedIn'}`), t(`tools.current.quotaHint.${quotaChecked}`)].join('\n') };
  const fix = problem || liveState === 'applied' ? settle() : null;
  // The strip says what is wrong with the files; anything else that stops the use still gets its line.
  const currentLine = workspace && workspace.profiles.length > 0 && live.profile && (!stripAbove || problem) && <p className={styles.currentLine} data-tools-current={current.id}>
    <span>{t('tools.current.label')}</span>
    <strong title={live.profile.name}>{live.profile.name}</strong>
    <span className={styles.currentState} data-tone={current.tone} title={current.hint}>{current.text}</span>
    {fix && <Button size="sm" variant="ghost" className={styles.currentFix} data-current-fix="" onClick={event => fix.run(event.currentTarget)}>{fix.label}</Button>}
    {!stripAbove && (leftText ?? <span>{t('tools.current.noQuota')}</span>)}
  </p>;
  const liveStrip = <div className={styles.liveStrip} data-tools-live data-live-state={liveState} data-live-tone={liveTone} data-live-profile={live.profile?.id ?? ''} title={liveText.title}>
    <span className={styles.liveDot} aria-hidden="true" />
    <span className={styles.liveLabel}>{liveText.label}</span>
    {liveText.value && <strong title={liveText.value}>{liveText.value}</strong>}
    {leftText}
    {liveText.note && <span className={styles.liveNote} title={liveText.note}>{liveText.note}</span>}
    {/* The strip names the problem, so it also carries the one fix: apply the same configuration again. */}
    {(liveState === 'invalid' || liveState === 'external' || liveState === 'unconfirmed') && !isRemote && live.profile && workspace?.probe.nativeWrites.state === 'supported' && <Button size="sm" className={styles.liveAction} aria-disabled={busy || !!applying || !!applyBlocks || undefined} title={applyBlocks || undefined} aria-describedby={applyBlocks ? 'tools-apply-blocked' : undefined} onClick={() => requestApply(live.profile!)}>{applying === live.profile.id ? t('tools.workspace.applying') : t('tools.workspace.liveReapply')}</Button>}
  </div>;
  const linkedAuthentication = workspace?.profiles.find(profile => profile.id === accountUsageQuery?.config.identity.profileId)?.authentication;
  const queryAccount = linkedAuthentication?.kind === 'oauth' ? linkedAuthentication.accountId : accountUsageQuery?.config.identity.profileId ? undefined : accountUsageQuery?.config.identity.accountId ?? undefined;
  const resourceContext = scopedContext?.key === context ? scopedContext.value : null;
  const list = useToolStatuses({ tools: managedTools, host: remoteTargetId, identity: remoteReads.identity, active, ready: !loading, current: toolId });
  const memoryProjects = useMemo(() => projects.flatMap(project => project.available && project.path ? [{ name: project.name, path: project.path }] : []), [projects]);
  const resourcesReady = resourceContext !== null && !resourceContext.nativeContextError;
  const scopeRepositoryOptions = useMemo(() => {
    if (isRemote) return [];
    const items: Array<{ path: string; label: string; detail: string; workspaceId: string; workspaceName: string }> = [];
    const seen = new Set<string>();
    for (const ws of businessWorkspaces) {
      const repos = [...ws.repositories].sort((a, b) => Number(b.favorite) - Number(a.favorite));
      for (const repo of repos) {
        const loc = repo.locations.find(item => item.available && item.path);
        if (!loc?.path || seen.has(loc.path)) continue;
        seen.add(loc.path);
        items.push({ path: loc.path, label: repo.name, detail: shortPath(displayPath(loc.path)), workspaceId: ws.id, workspaceName: ws.name });
      }
    }
    return items;
  }, [businessWorkspaces, isRemote]);
  const scopeOptions = useMemo<FilterSelectOption[]>(() => {
    const seenPaths = new Set(scopeRepositoryOptions.map(item => item.path));
    return [
      { value: '__global__', label: t('tools.workspace.scopeGlobal'), detail: t('tools.workspace.scopeGlobalDetail') },
      ...scopeRepositoryOptions.flatMap(({ path, label, detail, workspaceId, workspaceName }, index, all) => [
        ...(index === 0 || all[index - 1].workspaceId !== workspaceId ? [{ value: `group:${workspaceId}`, label: workspaceName, group: true, icon: <Icon name="package" size={14} /> }] : []),
        { value: path, label, detail, parent: `group:${workspaceId}`, keywords: workspaceName, triggerLabel: label === workspaceName ? undefined : `${workspaceName} / ${label}`, icon: <Icon name="branch" size={14} /> },
      ]),
      ...projects.filter(project => !project.workspaceBacked || !seenPaths.has(project.path ?? '')).map(project => ({ value: project.path ?? project.id, label: project.name, detail: project.path ? shortPath(project.path) : undefined, disabled: !project.available || !project.path })),
      ...(projectPath && !seenPaths.has(projectPath) && !projects.some(project => project.path === projectPath) ? [{ value: projectPath, label: projectPath.split(/[\\/]/).at(-1) ?? projectPath }] : []),
    ];
  }, [scopeRepositoryOptions, projects, projectPath, t]);
  if (!descriptor) return <>{active && <h1 className={styles.pageTitle} tabIndex={-1}>{t('common.pages.connections.title')}</h1>}<p>{t('tools.workspace.noTools')}</p></>;
  // Accounts belong to the CLI and memory has its own places: the scope changes nothing there.
  const scoped = resource !== 'memory' && resource !== 'accounts';
  const contextProject = projects.find(project => project.path === projectPath);
  const contextRepo = scopeRepositoryOptions.find(item => item.path === projectPath);
  // A project scope without a project is a question, not a failed read: it gets its own state.
  const projectMissing = scope === 'project' && !projectPath;
  const contextScope = resource === 'memory' ? '' : scope === 'global' ? t('tools.workspace.scopeGlobal') : contextProject?.name ?? (contextRepo ? `${contextRepo.workspaceName} / ${contextRepo.label}` : projectPath);
  recheckTool.current = list.recheck;
  const retryMaintenance = () => { if (maintenance) void maintain(maintenance.action, maintenance.source, true, maintenance.lineVersion, maintenance.target, maintenance.from); };
  const openMaintenanceLog = () => setMaintenance(previous => previous ? { ...previous, expanded: true } : previous);
  const progress = maintenance && <MaintenanceInline state={maintenance} busy={busy || installing} canRetry={maintenance.tool === toolId && maintenance.host === remoteTargetId} onCancel={cancelMaintenance} onRetry={retryMaintenance} onClose={() => setMaintenance(null)} onOpenLog={openMaintenanceLog} />;
  const launchTitle = t(descriptor.launchForm === 'desktop' ? 'tools.workspace.launchTitleDesktop' : 'tools.workspace.launchTitle', { name: descriptor.name });
  const title = active && <h1 ref={pageTitle} className={styles.pageTitle} tabIndex={-1}>{t('common.pages.connections.title')}</h1>;
  const manage = onManageTools && <IconButton size="sm" icon={<Icon name="sliders" size={15} />} aria-label={t('tools.list.manage')} title={t('tools.list.manage')} onClick={onManageTools} />;
  // Picking routes through the app's open sequence, so the unsaved-changes prompt stays the single confirmation.
  const pick = (id: string) => { if (id !== toolId) onPickTool?.(id, null); };
  const attention = workspace?.probe.tool === toolId && (toolNeedsAttention(workspace) || problem === 'account' || problem === 'rebind');
  const diagnose = onOpenDiagnostics && nativeAvailable && <Button size="sm" variant="ghost" className={styles.diagnose} icon={<Icon name={attention ? 'alert' : 'info'} size={15} />} data-tool-diagnostics="" data-issue={attention || undefined}
    aria-label={t(attention ? 'tools.doctor.openAttention' : 'tools.doctor.open')} title={t(attention ? 'tools.doctor.openAttention' : 'tools.doctor.openHint')} onClick={event => onOpenDiagnostics(event.currentTarget, toolId, diagnosticsPath)}><span>{t('tools.doctor.open')}</span></Button>;
  const installRows = workspace && <InstallPanel openRequest={installOpenRequest} toolName={descriptor.name} collapsed={resource !== 'config'} progress={progress} running={!!maintenance?.running} broken={!!workspace.nativeContextError || workspace.recoveryNeeded.length > 0} onStatus={status => { if (!workspace.probe.tool || workspace.probe.tool === toolId) list.report(toolId, status); }} probe={workspace.probe} acp={descriptor.acp} remoteTargetId={isRemote ? remoteTargetId : null} acpRefreshToken={acpRefreshToken} customPath={customPath} busy={busy || !!applying || installing} busyReason={installing ? t(updatingHere ? 'tools.workspace.updateBlocksInstallSelf' : 'tools.workspace.updateBlocksInstall', { headline }) : ''} loading={loading} onCustomPath={setCustomPath} onSavePath={() => void savePath()} onMaintain={(action, source, lineVersion, target) => void maintain(action, source, false, lineVersion, target)} onMaintainAcp={(action, options) => void maintain(action, undefined, false, undefined, options?.target, options?.from)} onUsePath={path => void usePath(path)} />;
  return <RemoteReadVisibility.Provider value={active}><section ref={page} className={styles.workspace} aria-label={t('common.nav.connections')} data-host-target={remoteTargetId} data-tools-page data-list={listShown || undefined}>
    <RemoteReadStatus state={remoteReads} /><RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale} /><RemoteAgentRecovery error={remoteAgentError} onRetry={() => void reload(toolId, scope, projectPath, true)} />
    <div className={styles.chrome} data-workspace-chrome>
      <div className={styles.chromeHead} data-tools-chrome-head>
        {title}
        {listShown && <div ref={setSearchSlot} className={styles.searchSlot} />}
        {/* The open card names the CLI; here the name says whose version and updates these are. */}
        <h2 className={styles.chromeTitle} title={descriptor.name}>{!listShown && managedTools.length > 1 && onPickTool
          ? <FilterSelect className={styles.toolPicker} variant="title" label={t('tools.workspace.switchTool', { name: descriptor.name })} searchLabel={t('tools.workspace.searchTool')} value={toolId} triggerDetail={false} options={toolPickerOptions(managedTools, list.statuses, list.missing, t)} onChange={pick} />
          : <>{!listShown && <ToolIcon toolId={toolId} size={20} />}<strong>{descriptor.name}</strong></>}</h2>
        {installRows || (progress && <div className={styles.installProgress}>{progress}</div>)}
        {(diagnose || manage) && <span className={styles.manage}>{diagnose}{manage}</span>}
      </div>
      {listShown && <ToolList tools={managedTools} statuses={list.statuses} missing={list.missing} value={toolId} onPick={pick} searchSlot={searchSlot} />}
    </div>
    {/* The tabs of the open CLI, and on the same line what the open one works on and can do. */}
    <div className={styles.bar} lang={i18n.language} data-scoped={scoped || undefined} data-actions={resource === 'config' && !!workspace || undefined}>
    <div className={styles.taskBar} data-tools-taskbar>
      <Tabs label={t('tools.workspace.tasksAria')} idBase="tools" className={styles.views} value={resource} onChange={next => void switchResource(next)} options={resourceViews.flatMap((id, index) => { const label = t(`tools.workspace.view.${id}`); return supported[id] ? [{ value: id, label, title: t('tools.workspace.viewTitle', { label, index: index + 1 }) }] : []; })} />
    </div>
    <div className={styles.toolbar} data-tools-toolbar hidden={!scoped}>
      <div className={styles.scopeBar} data-tools-scope hidden={!scoped}><span className={styles.scopeLabel} aria-hidden="true">{t('tools.workspace.scopeApplies')}</span>
        {resource !== 'config' && <span className={styles.scopeTool} title={descriptor.name}><ToolIcon toolId={toolId} size={16} /><span>{descriptor.name}</span></span>}
        <FilterSelect className={styles.projectSelect} triggerDetail={false} label={t('tools.workspace.scopeLabel')} title={scope === 'global' ? t(isRemote ? 'tools.workspace.scopeGlobalRemoteHint' : 'tools.workspace.scopeGlobalHint') : t('tools.workspace.scopeProjectHint', { path: displayPath(projectPath) })} value={scope === 'global' ? '__global__' : projectPath} forceSearch searchLabel={t('home.launcher.searchLabel')} options={scopeOptions} onChange={value => void switchScope(value === '__global__' ? 'global' : 'project', value === '__global__' ? '' : value)} onPickFolder={() => void pickProject()} pickFolderLabel={t('common.filterSelect.pickFolder')} /></div>
      {resource === 'config' && workspace && <div className={styles.barActions} data-tools-actions>
        <span className={styles.barSecondary}>
          <Button variant="ghost" size="sm" icon={<Icon name="play" size={14} />} title={launchBlocks || launchTitle} disabled={launching} aria-disabled={!!launchBlocks || undefined} onClick={requestLaunch} onContextMenu={(event) => { event.preventDefault(); requestLaunch(); }}>{launching ? t('tools.workspace.launching') : t('home.tools.launch')}</Button>
          <Button variant="ghost" size="sm" icon={<Icon name="settings" size={14} />} title={t('tools.workspace.commonTitle')} onPointerEnter={warmEditor} onFocus={warmEditor} onClick={() => void openFrame('common')}>{t('tools.workspace.common')}</Button>
          {currentFile && <Button data-kind="native" variant="ghost" size="sm" icon={<Icon name="file" size={14} />} title={`${t('tools.workspace.currentFileHint')}${!isRemote && nativeFileLabel ? `\n${nativeFileLabel}` : ''}`} onPointerEnter={warmEditor} onFocus={warmEditor} onClick={() => void openFrame('current')}>{t('tools.workspace.currentFile')}</Button>}
        </span>
        <span className={styles.barMore} data-options={descriptor.launchForm !== 'desktop' || undefined}>
          <RowMenu label={t('tools.workspace.barMenu')}>
            {!isRemote && workspace.profiles.length > 0 && (
              batchSpeedId
                ? <button role="menuitem" onClick={cancelSpeedChecks}><Icon name="close" size={14} /><span>{t('tools.speed.cancelAll')}</span></button>
                : <button role="menuitem" onClick={() => void runSpeedChecks(null)}><Icon name="plug" size={14} /><span>{t('tools.speed.testAll')}</span></button>
            )}
            <button role="menuitem" title={launchBlocks || launchTitle} disabled={launching} aria-disabled={!!launchBlocks || undefined} onClick={requestLaunch}><Icon name="play" size={14} /><span>{launching ? t('tools.workspace.launching') : t('home.tools.launch')}</span></button>
            {descriptor.launchForm !== 'desktop' && launchEnv.menuItem(launching)}
            <button role="menuitem" title={t('tools.workspace.commonTitle')} onClick={() => void openFrame('common')}><Icon name="settings" size={14} /><span>{t('tools.workspace.common')}</span></button>
            {currentFile && <button role="menuitem" title={`${t('tools.workspace.currentFileHint')}${!isRemote && nativeFileLabel ? `\n${nativeFileLabel}` : ''}`} onPointerEnter={warmEditor} onFocus={warmEditor} onClick={() => void openFrame('current')}><Icon name="file" size={14} /><span>{t('tools.workspace.currentFile')}</span></button>}
          </RowMenu>
        </span>
        {descriptor.launchForm !== 'desktop' && launchEnv.editor}
        {workspace.profiles.length > 0 && <Button variant="primary" size="sm" aria-label={t('tools.workspace.frameNew')} title={t('tools.workspace.frameNew')} icon={<Icon name="plus" size={14} />} onPointerEnter={warmEditor} onFocus={warmEditor} onClick={() => void createProfile()}>{t('tools.workspace.frameNew')}</Button>}
      </div>}
    </div>
    </div>
    <div {...tabPanelProps('tools', 'config')} hidden={resource !== 'config'}>
      {workspace?.nativeContextError && <div className={styles.feedback}><StatusBanner tone="error">{workspace.nativeContextError}</StatusBanner></div>}
      {workspace?.recoveryNeeded.length ? <div className={styles.feedback}><StatusBanner tone="error" action={<Button size="sm" onClick={() => { void native.recoverNativeTransactions().then(() => reload(toolId, scope, projectPath, true)).catch(failure => setError(errorText(failure))); }}>{t('tools.workspace.retryRecovery')}</Button>}>{t('tools.workspace.recoveryNeeded', { count: workspace.recoveryNeeded.length })}</StatusBanner></div> : null}
      {!workspace ? (projectMissing
        ? <div data-tools-project-required><EmptyState icon="folder" title={t('tools.workspace.projectMissingTitle')} detail={t('tools.workspace.projectMissingDetail')} action={<Button variant="primary" onClick={() => void pickProject()}>{t('tools.workspace.projectMissingPick')}</Button>} /></div>
        : loading && nativeAvailable
        ? <StatePanel state="loading" twoLine rows={4} title={t(isRemote ? 'tools.workspace.loadingRemote' : 'tools.workspace.loading')} />
        : <EmptyState state={nativeAvailable ? 'error' : 'empty'} icon={nativeAvailable ? undefined : 'monitor'} title={nativeAvailable ? t('tools.workspace.loadFailed') : t('tools.workspace.needDesktop')} detail={nativeAvailable ? t('tools.workspace.loadFailedHint') : t('tools.workspace.previewHint')} action={nativeAvailable ? <Button variant="primary" onClick={() => void reload(toolId, scope, projectPath)}>{t('tools.workspace.retryLoad')}</Button> : undefined} />)
      : <>{currentLine}<div ref={configBoard} className={styles.profileList} data-tools-board aria-label={t('tools.workspace.listAria')} onPointerEnter={() => { touched.current = true; }} onFocusCapture={() => { touched.current = true; }}>
        <div className={styles.boardBody}>
        {/* A configuration in effect is already marked on its own row; the strip speaks only when something is off. */}
        {stripAbove && (workspace.profiles.length > 0 || liveState !== 'unapplied') && liveStrip}
        {placement.current?.locked && writesNote}
        {!isRemote && quota.error && <StatusBanner tone="error" action={<Button size="sm" onClick={() => void quota.reload()}>{t('tools.workspace.retryLoad')}</Button>}>{t('tools.quota.loadFailed', { error: quota.error })}</StatusBanner>}
        {showProfileFilter && <div className={styles.profileFilter} data-profile-filter>
          <SearchField inputRef={profileSearch} type="search" label={t('home.tools.searchProfile')} pageSearch title={searchShortcutHint()} placeholder={t('tools.workspace.searchPlaceholder')} value={filter} onChange={setFilter} onKeyDown={searchProfiles} />
          <div className={styles.filterChoices}>
            {!isRemote && (withQuota > 0 || category === 'quota') && <FilterChip size="sm" count={withQuota} active={category === 'quota'} onClick={() => setCategory(category === 'quota' ? null : 'quota')}>{t('tools.workspace.withQuota')}</FilterChip>}
            {(forReview > 0 || category === 'review') && <FilterChip size="sm" count={forReview} title={t('tools.workspace.reviewHint')} active={category === 'review'} onClick={() => setCategory(category === 'review' ? null : 'review')}>{t('tools.workspace.review')}</FilterChip>}
            {filtering && <span className={styles.profileCount} role="status">{visibleProfiles.length} / {workspace.profiles.length}</span>}
          </div>
        </div>}
        {!workspace.profiles.length && <div className={styles.profileEmpty}><strong>{t('tools.workspace.emptyTitle')}</strong><span>{t('tools.workspace.emptyDetail')}{currentFile ? t('tools.workspace.emptyCurrent') : ''}</span><Button variant="primary" aria-label={t('tools.workspace.frameNew')} icon={<Icon name="plus" size={14} />} onPointerEnter={warmEditor} onFocus={warmEditor} onClick={() => void createProfile()}>{t('tools.workspace.emptyCreate')}</Button></div>}
        {showProfileFilter && filtering && !profileGroups.length && <div className={styles.profileEmpty}>
          <span>{category ? t('tools.workspace.noFilteredProfiles') : t('tools.workspace.noMatch', { query: filter.trim() })}</span>
          <Button variant="ghost" size="sm" onClick={clearProfileFilters}>{t(category ? 'tools.workspace.clearFilters' : 'tools.workspace.clearSearch')}</Button>
        </div>}
        <div role="radiogroup" aria-label={t('tools.workspace.chooseLabel')} onKeyDown={browseProfiles}>
        <div role="list" aria-label={t('tools.workspace.itemsAria')} className={styles.profileCards} data-language={i18n.language}>{profileGroups.map(group => <div key={group.id} className={styles.profileGroup} data-group={group.id}>{(group.id === 'added' || !!placement.current?.labelled) && group.label && <div className={labelled(group.id) ? styles.groupLabel : 'sr-only'}><strong>{group.label}</strong><span>{filtering ? `${group.visible.length}/${group.profiles.length}` : group.profiles.length}</span></div>}{group.visible.map(row)}</div>)}</div>
        </div>
        {/* Below the rows and in view, so neither its start nor its end moves one of them. */}
        {updateBlocks && workspace.profiles.length > 0 && <p key={nudge} id="tools-apply-blocked" className={styles.updateNote} data-nudge={nudge > 0 || undefined}><Icon name="info" size={14} /><span>{updateBlocks}</span></p>}
        {stripBelow && liveStrip}
        {!placement.current?.locked && writesNote}
        </div>
      </div></>}
      {!isRemote && workspace && (
        <div className={styles.boardFoot}>
          {!noticeInRow && notice}
          <div className={styles.speedBar}>
            {onOpenQuotaPlace && <Button variant="ghost" size="sm" icon={<Icon name="connections" size={14} />} onClick={() => onOpenQuotaPlace('quota', { toolId })}>{t('tools.quotaOverview.openAll')}</Button>}
            {workspace.profiles.length > 0 && (batchSpeedId
                ? <Button variant="ghost" size="sm" icon={<Icon name="close" size={14} />} onClick={cancelSpeedChecks}>{t('tools.speed.cancelAll')}</Button>
                : <Button variant="ghost" size="sm" icon={<Icon name="plug" size={14} />} onClick={() => void runSpeedChecks(null)}>{t('tools.speed.testAll')}</Button>)}
          </div>
        </div>
      )}
      <GuideDialog wide suspended={!active} open={!!frame} title={frame?.title ?? t('tools.workspace.frameFallback')} hint={t(frame?.subject === 'current' ? 'tools.workspace.frameCurrentHint' : 'tools.workspace.frameHint', { tool: descriptor.name, scope: scope === 'global' ? t('tools.apply.global') : projectPath })} onClose={() => void closeFrame()}>{frame && updateBlocks && <div id="tools-editor-waits" className={styles.feedback}><StatusBanner tone="warning">{t(frame.subject === 'current' ? 'tools.workspace.updateBlocksCurrent' : 'tools.workspace.updateBlocksEditor', { headline })}</StatusBanner></div>}{frame && !workspace && <p role="status">{t('tools.workspace.frameLoading')}</p>}{frame && workspace && <Suspense fallback={<SkeletonRows count={3} />}><ConfigurationWorkspaceEditor key={frame.key} toolId={toolId} subject={frame.subject} profile={frame.profile} scope={scope} projectPath={projectPath} remoteTargetId={isRemote ? remoteTargetId : null} workspace={workspace} accounts={accounts} onClose={() => void closeFrame()} onDirtyChange={value => { if (value) epoch.current++; setDirty(value); }} onDraftChange={changed} onStored={stored} onDone={(result, used) => { setFrame(null); setDirty(false); setNotice(result.application ? t('tools.workspace.doneUpdated') : used ? t('tools.workspace.doneSavedUsed') : t('tools.workspace.doneSaved')); void reload(toolId, scope, projectPath, true).then(() => restoreListScroll()); }} /></Suspense>}</GuideDialog>
      <GuideDialog wide open={!!comparison} title={t('home.conflict.title')} onClose={closeComparison}>{comparison && <div>{comparison.files.map((file, index) => <ConflictCompare key={file.role} title={file.role} banner={index === 0 ? t('tools.workspace.compareBanner') : undefined} actions={false} currentContent={file.current} nextContent={file.proposedText} format={file.format} onUseNext={() => void compareUse()} onKeepCurrent={closeComparison} />)}{compareError && <div className={styles.feedback}><StatusBanner tone="error">{t('tools.workspace.compareFailed', { error: compareError })}</StatusBanner></div>}{updateBlocks && <div id="tools-compare-waits" className={styles.feedback}><StatusBanner tone="warning">{updateBlocks}</StatusBanner></div>}<div className="dialog-footer"><Button onClick={closeComparison}>{t('common.conflict.keepCurrent')}</Button><span className="dialog-footer-gap" /><Button variant="primary" className={styles.rowUse} disabled={busy} aria-disabled={!!updateBlocks || undefined} title={updateBlocks || undefined} aria-describedby={updateBlocks ? 'tools-compare-waits' : undefined} onClick={() => void compareUse()}>{busy ? t('tools.workspace.applying') : t('common.conflict.useNext')}</Button></div></div>}</GuideDialog>
    </div>
    <Suspense fallback={<PageSkeleton />}>
    {resource === 'accounts' && <div {...tabPanelProps('tools', 'accounts')}>{supported.accounts && <AccountsPanel key={`${remoteTargetId}:${toolId}`} toolId={toolId} state={accounts} onOpenProfile={(id, target) => void openTarget(id, target)} onOpenUsage={id => void openAccountQuota(id)} />}{accountUsageQuery && <QuotaEditor key={accountUsageQuery.id} query={accountUsageQuery} profileId={accountUsageQuery.config.identity.profileId ?? ''} profileAccountId={queryAccount} toolId={toolId} presets={quota.presets} onClose={() => setAccountUsageQuery(null)} onSaved={() => { setAccountUsageQuery(null); void quota.reload(); }} />}</div>}
    {/* Lazy panels: the wrapper exists whenever its tab is active, so the tab's aria-controls always
        resolves — the shared context-not-ready state renders inside the pending panel. */}
    {['mcp', 'skills', 'agents', 'plugins'].includes(resource) && <div {...tabPanelProps('tools', resource)}>{!resourcesReady ? loading || projectMissing
      ? <StatePanel state={projectMissing ? 'empty' : 'loading'} icon="folder" title={projectMissing ? t('tools.workspace.projectMissingTitle') : t('tools.workspace.contextLoading')} detail={projectMissing ? t('tools.workspace.projectMissingDetail') : undefined} action={projectMissing ? <Button variant="primary" onClick={() => void pickProject()}>{t('tools.workspace.projectMissingPick')}</Button> : undefined} />
      : <StatePanel state="error" title={t('tools.workspace.contextFailed')} detail={resourceContext?.nativeContextError ?? workspace?.nativeContextError ?? undefined} action={<Button onClick={() => void reload(toolId, scope, projectPath, true)}>{t('tools.workspace.contextRetry')}</Button>} /> : <>
    {resource === 'mcp' && supported.mcp && <McpWorkspace key={`${context}:${resourceEpoch}:${resourceContext?.effectiveContextId}`} toolId={toolId} toolName={descriptor.name} scopeLabel={contextScope} scope={scope} projectPath={projectPath} contextId={resourceContext?.effectiveContextId ?? null} remoteTargetId={isRemote ? remoteTargetId : null} onDirtyChange={mcpDirty} onOpenLibrary={onOpenMcpLibrary} />}
    {resource === 'skills' && supported.skills && <SkillsWorkspace key={`${context}:${resourceEpoch}:${resourceContext?.effectiveContextId}`} toolId={toolId} scope={scope} projectPath={projectPath} contextId={resourceContext?.effectiveContextId ?? null} remoteTargetId={isRemote ? remoteTargetId : null} remoteWritable={scope === 'global' && (!descriptor?.remoteResources || !!descriptor.remoteResources.skillRoot)} onDirtyChange={skillsDirty} focusPath={focusFor('skills')} onOpenLibrary={onOpenSkillLibrary} />}
    {resource === 'agents' && supported.agents && <AgentsWorkspace key={`${context}:${resourceEpoch}:${resourceContext?.effectiveContextId}`} toolId={toolId} scope={scope} projectPath={projectPath} contextId={resourceContext?.effectiveContextId ?? null} remoteTargetId={isRemote ? remoteTargetId : null} onDirtyChange={agentsDirty} focusPath={focusFor('agents')} onOpenPlugin={supported.plugins ? id => void openResourceItem('plugins', id) : undefined} />}
    {resource === 'plugins' && supported.plugins && <PluginsWorkspace key={`${context}:${resourceEpoch}:${resourceContext?.effectiveContextId}`} toolId={toolId} scope={scope} projectPath={projectPath} contextId={resourceContext?.effectiveContextId ?? null} remoteTargetId={isRemote ? remoteTargetId : null} focusPlugin={resourceFocus?.resource === 'plugins' ? { id: resourceFocus.key, token: resourceFocus.token } : null} onOpenItem={(tab, path) => void openResourceItem(tab, path)} openTabs={pluginTabs} />}
    </>}</div>}
    {resource === 'memory' && <div {...tabPanelProps('tools', 'memory')}>{supported.memory && (management?.memory
      ? <MemoryWorkspace key={toolId} toolId={toolId} toolName={descriptor.name} memory={management.memory} active={active} remoteTargetId={isRemote ? remoteTargetId : null} suggestedProjectPath={scope === 'project' && projectPath ? projectPath : readStoredContexts()[toolId]?.projectPath ?? null} projects={memoryProjects} onDirtyChange={memoryDirty}
        focus={memoryFocus?.memory.toolId === toolId ? memoryFocus : null} onOpenMemory={onPickTool && (memory => onPickTool(memory.toolId, { resource: 'memory', memory }))} />
      : management?.memoryReason && <StatePanel state="offline" title={t('tools.workspace.memoryUnavailable')} detail={management.memoryReason} />)}</div>}
    </Suspense>
    <MaintenanceDialog state={maintenance} away={!active} busy={busy || installing} canRetry={maintenance?.tool === toolId && maintenance.host === remoteTargetId} onCancel={cancelMaintenance} onRetry={retryMaintenance} onClose={() => setMaintenance(null)} onCollapse={() => setMaintenance(previous => previous ? { ...previous, expanded: false } : previous)} onOpenLog={openMaintenanceLog} />
  {remotePicker.element}</section></RemoteReadVisibility.Provider>;
}

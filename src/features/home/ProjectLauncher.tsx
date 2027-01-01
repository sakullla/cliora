import type { BusinessWorkspace, WorkspaceManifestPreview } from '../../types/workspaces';
import { storedWorkspace, WorkspaceBrowser, type WorkspaceBrowserActions } from '../workspaces/WorkspaceBrowser';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { native, nativeAvailable } from '../../lib/native';
import { confirmAction } from '../../lib/confirm';
import type { LaunchEnvironmentSelection, LaunchMode, LaunchRequest, Project, TrayRepairTarget } from '../../types/launch';
import { SessionEnvPicker } from '../../components/SessionEnvPicker';
import { emptyEnvironmentSelection, extractSkippedProtectedKeys, formatSkippedProtectedKeysNotice, normalizeEnvironmentSelection } from '../../lib/envVars';
import type { GitRootInfo } from '../../types/launch';
import { cappedLaunchMode, preferredLaunchMode, versionInRange, worktreeIntentForNewWorkbench } from '../../types/launch';
import { preferredYoloAvailable, type AdapterDescriptor } from '../../types/native';
import type { RemoteProject, RemoteTarget } from '../../types/remote';
import { displayPath, distinctPaths, shortPath } from '../../lib/paths';
import { writeClipboard } from '../../lib/clipboard';
import { FilterSelect } from '../../components/FilterSelect';
import { SearchField } from '../../components/SearchField';
import { Icon } from '../../components/Icon';
import { ToolIcon, toolOptions } from '../../components/ToolIcon';
import { GuideDialog } from '../../components/GuideDialog';
import { RowMenu } from '../../components/RowMenu';
import { SkeletonList } from '../../components/Skeleton';
import { Badge, Button, FilterChip, IconButton, Segmented, SplitButton, StatePanel } from '../../components/ui';
import { ensureRemoteProject, useRemoteFolderPicker } from '../remote/remoteLaunch';
import { formatFailure } from '../../lib/feedback';
import { useToastContext } from '../../lib/toast';
import { failedInWorkbench, workbenchSessionId, type WorkbenchFailure } from '../sessions/workbenchLaunch';
import { ProjectInfoDialog, type ProjectInfoRow } from './ProjectInfoDialog';
import { homeMemory } from './homeMemory';
import { PathLabel, sharedFolders } from './PathLabel';
import { beginReveal, type Reveal } from './reveal';
import type { LaunchPreferences } from './useLaunchSettings';
import { lastOpenedMs, relativeTime } from './relativeTime';
import { canCompose, directoryValue, remoteValue, type ComposeTarget, type LaunchTargets } from './launchTargets';
import { RepoSessions, useSessionsByDirectory } from './RepoSessions';
import { RepoName } from './RepoName';
import { RepoSources, type RepoSource } from './RepoSources';
import type { LauncherPrefillRequest } from '../sessions/projectLaunchChoice';
import { useCliUpdate } from '../tools/cliUpdate';
import rowStyles from './RepoRows.module.css';
import styles from './ProjectLauncher.module.css';

/** Both forms explain the mode Enter will use and offer normal approval whenever YOLO is the default. */
function ResumeById({ project, value, onChange, mode, onResume, onClose, busy, loading, picker, offerYolo, children }: {
  project?: { name: string; reason: string; available: boolean };
  value: string;
  onChange: (value: string) => void;
  mode: LaunchMode;
  onResume: (mode: LaunchMode | 'preferred') => void;
  onClose?: () => void;
  busy: boolean;
  loading: boolean;
  picker?: ReactNode;
  offerYolo?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const noteId = useId();
  const group = useRef<HTMLDivElement>(null);
  const available = project ? project.available : !!picker;
  const disabled = busy || !available || !value.trim();
  const yolo = mode === 'yolo';
  useLayoutEffect(() => {
    // Focusing just the input can leave the actual action below a short window.
    group.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  function close() {
    if (project) group.current?.closest('article')?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();
    onClose?.();
  }
  const hint = project
    ? t(!available ? 'home.launcher.dirUnavailable' : yolo ? 'home.launcher.projectResumeYolo' : 'home.launcher.projectSessionHint')
    : t(!available ? 'home.launcher.resumeNone' : yolo ? 'home.launcher.resumeDescYolo' : offerYolo ? 'home.launcher.resumeDescNormal' : 'home.launcher.resumeOriginal');
  return <div id={project ? undefined : 'home-resume-by-id'}
    className={project ? `${rowStyles.below} ${styles.quick} ${styles.projectResume}` : styles.quick}
    role="group" aria-label={t('home.launcher.resumeById')} ref={group}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || !onClose) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
    <div className={styles.quickHead}>
      <span id={noteId} data-yolo={yolo || undefined}>{hint}{project?.reason && ` ${project.reason}`}</span>
      {onClose && <IconButton size="sm" autoFocus={!available} aria-label={t('common.dialog.close')}
        onClick={close} icon={<Icon name="close" size={14} />} />}
    </div>
    {available && <div className={styles.quickContent}>
      <input autoFocus aria-label={project ? t('home.launcher.projectSessionAria', { name: project.name }) : t('home.launcher.resumeIdLabel')}
        aria-describedby={noteId} value={value} placeholder={t('home.launcher.resumeIdPlaceholder')} spellCheck={false}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.repeat || disabled) return;
          event.preventDefault();
          onResume('preferred');
        }} />
      {picker}
      <div className={styles.actions}>
        <Button size="sm" data-resume-default={mode} loading={loading} disabled={disabled} onClick={() => onResume('preferred')}>
          {t(yolo ? 'home.launcher.resumeYolo' : 'home.launcher.resume')}
        </Button>
        {yolo ? <Button size="sm" variant="ghost" disabled={disabled} onClick={() => onResume('normal')}>{t('home.launcher.resumeNormal')}</Button>
          : offerYolo && <Button size="sm" variant="ghost" disabled={disabled} title={t('home.tools.launchYolo')}
              onClick={() => onResume('yolo')}>{t('home.launcher.resumeYolo')}</Button>}
      </div>
    </div>}
    {children}
  </div>;
}

/** Remote reads keep their own outcome so a failed read never looks like an empty host. */
type RemoteRead = { state: 'idle' | 'loading' | 'ready' | 'failed'; error: string; loaded: boolean; failures: number };
const remoteIdle: RemoteRead = { state: 'idle', error: '', loaded: false, failures: 0 };

/** Same address form as the host switcher: the default SSH port is implied. */
function remoteAddress(target: RemoteTarget): string {
  return `${target.user}@${target.host}${target.port && target.port !== 22 ? `:${target.port}` : ''}`;
}

/** The home search's rule for local projects; an empty query keeps every project. Every word must
 *  match the name or the path, so `team api` narrows hundreds of directories in one step. */
function projectMatches(project: Pick<Project, 'name' | 'path'>, query: string, host = ''): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${project.name} ${project.path ?? ''} ${host}`.toLowerCase();
  return tokens.every((token) => text.includes(token));
}

/** Rows shown before 显示更多: enough for the recent working set, never hundreds of rows at once. */
const PAGE_SIZE = 24;
const PAGE_STEP = 48;
const pinnedKey = 'cliora:home-pinned-projects';
const sortKey = 'cliora:home-project-sort';
const sourceKey = 'cliora:home-repo-source';
type ProjectSort = 'recent' | 'name';
/** Pins and sort are a view preference of this device, like the folded tool list; nothing is written to projects. */
function readPinned(): string[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(pinnedKey) ?? '[]'); return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; } catch { return []; }
}
function readSort(): ProjectSort {
  try { return localStorage.getItem(sortKey) === 'name' ? 'name' : 'recent'; } catch { return 'recent'; }
}

export type { LauncherPrefillRequest };

export function ProjectLauncher({ tools, launchPreferences, repair, spotlight, projectQuery, onQueryChange: setProjectQuery, remoteSshEnabled = false, remoteTargetId = 'local', onWorkbenchSession, onWorkbenchFailure, onOpenLauncherPrefill, onTargets, onChooseTarget, taskPlace, resumeSlot = null, onCloseResume, incomingManifest, onManifestConsumed }: {
  launchPreferences: LaunchPreferences;
  /** Everything a session can start in, as last read. */
  onTargets?: (targets: LaunchTargets) => void;
  onChooseTarget?: (target: ComposeTarget) => void;
  taskPlace?: string;
  /** Where the form for one session ID opens, null while it is closed. */
  resumeSlot?: HTMLElement | null;
  onCloseResume?: () => void;
  onManifestConsumed?: (preview: WorkspaceManifestPreview) => void;
  incomingManifest?: WorkspaceManifestPreview | null;
  tools: AdapterDescriptor[];
  projectQuery: string;
  onQueryChange: (query: string) => void;
  repair?: TrayRepairTarget | null;
  spotlight?: { id: string; token: number } | null;
  remoteSshEnabled?: boolean;
  remoteTargetId?: string;
  onWorkbenchSession?: (sessionId: string) => void;
  onWorkbenchFailure?: (failure: WorkbenchFailure) => void;
  onOpenLauncherPrefill?: (prefill: LauncherPrefillRequest) => void;
}) {
  const { t, i18n } = useTranslation();
  const toasts = useToastContext();
  const projectNext = t('home.launcher.projectNext');
  // Recent work is identified with real project data: the backend returns projects by last_opened.
  function lastUsed(seconds: number, style: Intl.RelativeTimeFormatStyle = 'long'): string | null {
    const stamp = lastOpenedMs(seconds);
    return stamp ? relativeTime(stamp, i18n.language, style) : null;
  }
  const [projects, setProjects] = useState<Project[]>(() => homeMemory.projects ?? []);
  const [listLoading, setListLoading] = useState(nativeAvailable);
  const [listFailed, setListFailed] = useState(false);
  const listFailedRef = useRef(false);
  // Counts reload attempts that failed again, so a repeated native message still reads as new.
  const [reloadFailures, setReloadFailures] = useState(0);
  const [profileNames, setProfileNames] = useState<Record<string, Record<string, string> | null>>(() => homeMemory.profileNames ?? {});
  const [names, setNames] = useState<Record<string, string>>({});
  const [globalTool, setGlobalTool] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [projectSessions, setProjectSessions] = useState<Record<string, string>>({});
  const [resumeIdProject, setResumeIdProject] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [launching, setLaunching] = useState('');
  const [launchEnv, setLaunchEnv] = useState<LaunchEnvironmentSelection>(emptyEnvironmentSelection);
  const [skippedEnvKeys, setSkippedEnvKeys] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [dialogFeedback, setDialogFeedback] = useState('');
  const { settings: launchSettings, ready: launchSettingsReady } = launchPreferences;
  const [remoteTargets, setRemoteTargets] = useState<RemoteTarget[]>(() => homeMemory.remoteTargets ?? []);
  const [remoteProjects, setRemoteProjects] = useState<RemoteProject[]>(() => homeMemory.remoteProjects ?? []);
  const [remoteRead, setRemoteRead] = useState<RemoteRead>(() => ({ ...remoteIdle, loaded: !!homeMemory.remoteProjects }));
  const remoteGeneration = useRef(0);
  // Card-level failures (open directory) stay on the card that triggered them.
  const [cardError, setCardError] = useState<{ id: string; message: string } | null>(null);
  const [infoId, setInfoId] = useState<string | null>(null);
  const remotePicker = useRemoteFolderPicker();
  const [relink, setRelink] = useState<Record<string, string>>({});
  const [pasteOpen, setPasteOpen] = useState<Record<string, boolean>>({});
  const [modelEdits, setModelEdits] = useState<Record<string, string>>({});
  const [sessionOptionEdits, setSessionOptionEdits] = useState<Record<string, Record<string, string>>>({});
  const [toolVersions, setToolVersions] = useState<Record<string, string | null>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string[]>(readPinned);
  const [sortMode, setSortMode] = useState<ProjectSort>(readSort);
  const [attentionOnly, setAttentionOnly] = useState(() => homeMemory.attentionOnly ?? false);
  // A new query, order, filter or host starts again from the first page of rows.
  const rowsKey = [projectQuery, sortMode, attentionOnly, remoteTargetId].join('\n');
  const [rows, setRows] = useState(() => homeMemory.projectRows ?? { key: rowsKey, limit: PAGE_SIZE });
  const limit = rows.key === rowsKey ? rows.limit : PAGE_SIZE;
  const setLimit = (next: number) => setRows({ key: rowsKey, limit: next });
  // Leaving the page unmounts it; the next visit starts from what this one last showed.
  useEffect(() => {
    if (projects.length || (!listLoading && !listFailed)) homeMemory.projects = projects;
    if (remoteRead.loaded) { homeMemory.remoteTargets = remoteTargets; homeMemory.remoteProjects = remoteProjects; }
    Object.assign(homeMemory, { profileNames, attentionOnly, projectRows: { key: rowsKey, limit } });
  }, [projects, listLoading, listFailed, remoteRead.loaded, remoteTargets, remoteProjects, profileNames, attentionOnly, rowsKey, limit]);
  // Business projects and standalone directories share one place on the page. The last one chosen comes back.
  const [workspaces, setWorkspaces] = useState<BusinessWorkspace[]>(() => homeMemory.workspaces ?? []);
  const adoptWorkspaces = useCallback((next: BusinessWorkspace[], read: boolean) => { homeMemory.workspaces = next; setWorkspaces(next); setWorkspacesRead(read); }, []);
  const sessionsAt = useSessionsByDirectory(remoteTargetId);
  const [sourceChoice, setSourceChoice] = useState<RepoSource>(() => { try { return localStorage.getItem(sourceKey) === 'directories' ? 'directories' : 'business'; } catch { return 'business'; } });
  // Until the first read ends, a project chosen on an earlier visit keeps its place instead of the directories flashing there.
  const [workspacesRead, setWorkspacesRead] = useState(false);
  const expected = !workspacesRead && !!storedWorkspace();
  const bothSources = remoteTargetId === 'local' && (workspaces.length > 0 || expected);
  const source: RepoSource = bothSources ? sourceChoice : 'directories';
  const root = useRef<HTMLElement>(null);
  const workspaceActions = useRef<WorkspaceBrowserActions | null>(null);
  function chooseSource(next: RepoSource) {
    setSourceChoice(next);
    try { localStorage.setItem(sourceKey, next); } catch { /* The choice still holds for this visit. */ }
    // Each list draws the heading, so the pressed half of the switch is another button now.
    requestAnimationFrame(() => [...root.current?.querySelectorAll<HTMLElement>('[aria-pressed="true"][data-current]') ?? []].find((node) => node.getClientRects().length)?.focus({ preventScroll: true }));
  }
  useEffect(() => { onTargets?.({ projects, workspaces, remoteProjects }); }, [projects, workspaces, remoteProjects]);
  useEffect(() => { if (incomingManifest) setSourceChoice('business'); }, [incomingManifest]);
  function togglePin(id: string) {
    setPinned((current) => {
      const next = current.includes(id) ? current.filter((item) => item !== id) : [id, ...current];
      try { localStorage.setItem(pinnedKey, JSON.stringify(next)); } catch { /* Pins still apply for this session. */ }
      return next;
    });
  }
  function changeSort(next: ProjectSort) {
    setSortMode(next);
    try { localStorage.setItem(sortKey, next); } catch { /* Sorting works without storage. */ }
  }
  const [copiedPath, setCopiedPath] = useState('');
  const copiedTimer = useRef(0);
  const launchPending = useRef(false);
  const repairDirectoryInput = useRef<HTMLInputElement>(null);
  const repairToolSelect = useRef<HTMLButtonElement>(null);
  const editToolSelect = useRef<HTMLButtonElement>(null);
  const repairCard = useRef<HTMLElement>(null);
  const arrivedRepair = useRef(0);
  const latestProjects = useRef(projects); latestProjects.current = projects;
  const mounted = useRef(true);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (feedbackTimer.current) clearTimeout(feedbackTimer.current); }; }, []);
  function showPageError(value: unknown) { setFeedback(''); toasts?.dismiss('status'); setError(formatFailure(value, t('home.launcher.operationFailed'), projectNext)); }
  function showPageFeedback(text: string) {
    setError('');
    if (toasts) {
      toasts.showNotice(text);
      return;
    }
    setFeedback(text);
    if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(() => { feedbackTimer.current = null; setFeedback((current) => current === text ? '' : current); }, 5000);
  }
  function showDialogError(value: unknown) { setDialogFeedback(''); setDialogError(formatFailure(value, t('home.launcher.operationFailed'), projectNext)); }
  function showDialogFeedback(text: string) { setDialogError(''); setDialogFeedback(text); }
  function begin(id: string) { setBusy(id); setError(''); setFeedback(''); toasts?.dismiss('status'); setDialogError(''); setDialogFeedback(''); }

  // Both kinds of request follow the rule in reveal.ts: they clear the search that was left behind on
  // arrival, then wait for the list, because the one from the last visit may call a missing directory
  // available or still hold a removed project.
  const [repairReveal, setRepairReveal] = useState<{ projectId: string; reveal: Reveal } | null>(null);
  useLayoutEffect(() => {
    if (!repair?.projectId) return;
    // App keeps the request after this page is left; it is opened (or given up) only once.
    if (homeMemory.handledRepair === repair.sequence && arrivedRepair.current !== repair.sequence) return;
    arrivedRepair.current = homeMemory.handledRepair = repair.sequence;
    // Repairs target local projects only; switching the host gives the request up for good.
    if (remoteTargetId !== 'local') { arrivedRepair.current = 0; return; }
    const reveal = beginReveal();
    const known = projects.find((item) => item.id === repair.projectId);
    // A search that still shows the target is kept.
    if (!known || !projectMatches(known, projectQuery)) setProjectQuery('');
    setAttentionOnly(false);
    setSourceChoice('directories');
    setRepairReveal({ projectId: repair.projectId, reveal });
    return reveal.end;
  }, [repair?.sequence, remoteTargetId]);
  useLayoutEffect(() => {
    if (!repairReveal?.reveal.live() || listLoading) return;
    const { projectId, reveal } = repairReveal;
    // A failed read ends the wait too: the last known list is all there is.
    const project = projects.find((item) => item.id === projectId);
    if (!project || !projectMatches(project, projectQuery)) { reveal.end(); return; }
    if (editingId !== project.id) {
      // Repair lands in the project editor, where tool, directory and model share one context.
      setEditingId(project.id);
      return;
    }
    const target = project.available ? repairToolSelect.current : repairDirectoryInput.current;
    if (!target || target.disabled) return;
    reveal.end();
    repairCard.current?.scrollIntoView({ block: 'center' });
    target.focus();
  }, [repairReveal, projects, listLoading, projectQuery, editingId]);
  const arrivedSpotlight = useRef<{ token: number; host: string } | null>(null);
  const [located, setLocated] = useState<{ id: string; token: number; reveal: Reveal } | null>(null);
  useLayoutEffect(() => {
    if (!spotlight) return;
    // The request belongs to the host it arrived on; another host does not start it again.
    if (arrivedSpotlight.current?.token !== spotlight.token) arrivedSpotlight.current = { token: spotlight.token, host: remoteTargetId };
    if (arrivedSpotlight.current.host !== remoteTargetId) { arrivedSpotlight.current.host = ''; return; }
    const reveal = beginReveal();
    setProjectQuery('');
    setAttentionOnly(false);
    setLocated({ ...spotlight, reveal });
    return reveal.end;
  }, [spotlight?.id, spotlight?.token, remoteTargetId]);
  // A repository of a business project is found by the project browser below, with the same request.
  const inBrowser = (id: string) => id !== repair?.projectId && !!projects.find((project) => project.id === id)?.workspaceBacked;
  useLayoutEffect(() => {
    if (!located?.reveal.live() || listLoading) return;
    const { id, reveal } = located;
    const wanted = inBrowser(id) ? 'business' : 'directories';
    if (sourceChoice !== wanted) { setSourceChoice(wanted); return; }
    if (wanted === 'business') return;
    const find = () => document.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(id)}"]`);
    // Without a card the project is gone or belongs to another host.
    if (!find()) { reveal.end(); return; }
    reveal.complete(() => {
      const card = find();
      card?.scrollIntoView({ block: 'center', behavior: 'auto' });
      card?.focus({ preventScroll: true });
    });
  }, [located, projects, listLoading, projectQuery, attentionOnly, repair?.projectId, sourceChoice]);

  async function refresh() {
    if (!nativeAvailable) return;
    // A manual reload re-enters the loading state so the retry itself stays perceivable.
    const retry = listFailedRef.current;
    setListLoading(true);
    try {
      const result = await native.listProjects();
      if (!Array.isArray(result)) throw new Error(t('home.launcher.invalidData'));
      setProjects(result);
      // A successful reload retires the read failure it was offered for; other errors stay.
      if (listFailedRef.current) {
        listFailedRef.current = false;
        setListFailed(false);
        setReloadFailures(0);
        setError('');
      }
    }
    catch (value) {
      // The read failure keeps its own flag so the page offers a reload next to the message.
      listFailedRef.current = true;
      setListFailed(true);
      // A retry that fails again says so, even when the native message repeats word for word.
      if (retry) setReloadFailures((count) => count + 1);
      setError((current) => current || formatFailure(value, t('home.launcher.listFailed'), projectNext));
    }
    finally { setListLoading(false); }
  }

  /** Reads hosts and remote projects together; a failure keeps the last good list and says so. */
  async function loadRemote(retry = false, withTargets = true) {
    const generation = ++remoteGeneration.current;
    setRemoteRead((old) => ({ ...old, state: 'loading', error: retry ? old.error : '' }));
    try {
      // Hosts and projects settle separately so a failed project read still names its host.
      const [targetRead, itemRead] = await Promise.allSettled([withTargets ? native.listRemoteTargets() : Promise.resolve(null), native.listRemoteProjects()]);
      if (generation !== remoteGeneration.current || !mounted.current) return;
      const targets = targetRead.status === 'fulfilled' ? targetRead.value : null;
      if (Array.isArray(targets)) setRemoteTargets(targets.filter((target) => target.enabled));
      if (targetRead.status === 'rejected') throw targetRead.reason;
      if (itemRead.status === 'rejected') throw itemRead.reason;
      const items = itemRead.value;
      if ((targets !== null && !Array.isArray(targets)) || !Array.isArray(items)) throw new Error(t('home.launcher.invalidData'));
      setRemoteProjects(items);
      setRemoteRead({ state: 'ready', error: '', loaded: true, failures: 0 });
    } catch (value) {
      // A late failure from an older read must not replace the outcome of a newer one.
      if (generation !== remoteGeneration.current || !mounted.current) return;
      setRemoteRead((old) => ({ state: 'failed', error: formatFailure(value, t('home.remote.listFailed'), t('home.remote.listNext')), loaded: old.loaded, failures: retry ? old.failures + 1 : 0 }));
    }
  }

  useEffect(() => {
    if (!nativeAvailable || !remoteSshEnabled) { remoteGeneration.current += 1; setRemoteTargets([]); setRemoteProjects([]); setRemoteRead(remoteIdle); return; }
    void loadRemote();
    return () => { remoteGeneration.current += 1; };
  }, [remoteSshEnabled]);

  // Entering another host re-reads its projects; a failed re-read keeps the last good list marked stale.
  const remoteScopeSeen = useRef(remoteTargetId);
  useEffect(() => {
    if (remoteScopeSeen.current === remoteTargetId) return;
    remoteScopeSeen.current = remoteTargetId;
    if (!nativeAvailable || !remoteSshEnabled || remoteTargetId === 'local') return;
    void loadRemote(false, false);
  }, [remoteTargetId]);

  useEffect(() => {
    if (!nativeAvailable) return;
    void refresh();
    let active = true;
    const unsubscribe: Array<() => void> = [];
    for (const event of ['cliora:projects-changed', 'cliora:bindings-changed']) {
      void listen(event, () => { if (active) void refresh(); }).then((stop) => {
        if (active) unsubscribe.push(stop); else stop();
      }).catch(() => {});
    }
    return () => { active = false; unsubscribe.forEach((stop) => stop()); };
  }, []);

  const managed = tools.filter((tool) => !!tool.id);
  // Branches are a detail that arrives after the rows: read once per directory, for the rows shown.
  const [branches, setBranches] = useState<Record<string, GitRootInfo | null>>(() => homeMemory.branches ?? {});
  const askedBranches = useRef(new Set<string>());
  const wantBranches = useRef<string[]>([]);
  useEffect(() => {
    const paths = wantBranches.current.filter((path) => !askedBranches.current.has(path));
    if (!nativeAvailable || !paths.length) return;
    for (const path of paths) askedBranches.current.add(path);
    void native.resolveGitRoots(paths).then((found) => {
      if (!mounted.current || !found || typeof found !== 'object') return;
      setBranches((old) => (homeMemory.branches = { ...old, ...found }));
    }).catch(() => { /* The row shows its folder instead. */ });
  });
  // Profile names are tool-wide DB metadata; project IDs determine the actual binding.
  // The summary read is shared with the managed-tool list, rather than probing every card.
  const profileTools = remoteTargetId === 'local' ? [...new Set(projects.flatMap(project => {
    const id = project.preferredTool;
    return id && tools.some(tool => tool.id === id) && (project.selectedProfiles[id] || project.appliedProfiles[id]) ? [id] : [];
  }))].sort().join('\n') : '';
  useEffect(() => {
    let active = true;
    const ids = profileTools.split('\n').filter(Boolean);
    setProfileNames(old => Object.fromEntries(Object.entries(old).filter(([id]) => ids.includes(id))));
    let next = 0;
    const worker = async () => {
      while (active && next < ids.length) {
        const id = ids[next++];
        try {
          const workspace = await native.getRegisteredToolWorkspace(id, 'global', undefined, true);
          if (!Array.isArray(workspace?.profiles)) throw new Error('Profile metadata unavailable');
          if (active) setProfileNames(old => ({ ...old, [id]: Object.fromEntries(workspace.profiles.map(profile => [profile.id, profile.name])) }));
        } catch { if (active) setProfileNames(old => ({ ...old, [id]: null })); }
      }
    };
    // Summary reads can probe the CLI, just like the managed-tool list. Bound
    // fan-out and stop starting reads as soon as this page/context is left.
    for (let index = 0; index < Math.min(3, ids.length); index++) void worker();
    return () => { active = false; };
  }, [profileTools, projects]);
  // Version-shaped launch capabilities (project model, session parameters)
  // only publish on a resolved install line. Resolve that line from the same
  // workspace probe the profile summary uses; an unverified read keeps the
  // selectors hidden instead of offering a flag the CLI may not know.
  const versionTools = remoteTargetId === 'local' ? managed.filter(tool => tool.projectModelOverrideSince || tool.launchSessionOptionsSince).map(tool => tool.id).sort().join('\n') : '';
  useEffect(() => {
    let active = true;
    const ids = versionTools.split('\n').filter(Boolean);
    setToolVersions(old => Object.fromEntries(Object.entries(old).filter(([id]) => ids.includes(id))));
    let next = 0;
    const worker = async () => {
      while (active && next < ids.length) {
        const id = ids[next++];
        try {
          const workspace = await native.getRegisteredToolWorkspace(id, 'global', undefined, true);
          const probe = workspace?.probe;
          const selected = probe?.installations.find(item => item.path === probe.selectedPath)?.version
            ?? (probe?.installations.length === 1 ? probe.installations[0].version : null)
            ?? null;
          if (active) setToolVersions(old => ({ ...old, [id]: selected }));
        } catch { if (active) setToolVersions(old => ({ ...old, [id]: null })); }
      }
    };
    for (let index = 0; index < Math.min(2, ids.length); index++) void worker();
    return () => { active = false; };
  }, [versionTools]);
  const defaultTool = managed.some((tool) => tool.id === globalTool) ? globalTool : managed[0]?.id ?? '';
  const resumable = managed.filter((tool) => tool.resume?.state === 'available' && tool.history?.state !== 'unsupported');
  const unindexedResume = managed.filter((tool) => tool.resume?.state === 'available' && tool.history?.state === 'unsupported');
  const resumeTool = resumable.some((tool) => tool.id === globalTool) ? globalTool : resumable[0]?.id ?? '';
  const resumeDescriptor = resumable.find((tool) => tool.id === resumeTool);
  const resumeYolo = preferredYoloAvailable(resumeDescriptor, launchSettings, { resume: true });
  const directMode = preferredLaunchMode(launchSettings, 'cli', resumeYolo);
  async function remove(project: Project) {
    if (!await confirmAction(t('home.launcher.removeConfirm', { name: project.name }), () => mounted.current && latestProjects.current.some(item => item.id === project.id && JSON.stringify(item) === JSON.stringify(project)), { title: t('home.launcher.removeAction'), confirmLabel: t('home.launcher.removeAction'), destructive: true })) return;
    begin(project.id);
    try { await native.removeProject(project.id); await refresh(); }
    catch (value) { showDialogError(value); } finally { setBusy(''); }
  }
  async function rename(project: Project) {
    begin(project.id);
    try {
      await native.renameProject(project.id, names[project.id] ?? project.name);
      await refresh();
      setEditingId(null); setDialogError(''); setDialogFeedback('');
      showPageFeedback(t('home.launcher.renamed'));
    } catch (value) { showDialogError(value); } finally { setBusy(''); }
  }
  async function chooseDirectory(project?: Project) {
    // The project action follows the global host context. A remote host must
    // never fall through to the native file picker, which only knows local
    // filesystem paths.
    if (!project && remoteTargetId !== 'local') {
      const path = await remotePicker.pick(remoteTargetId);
      if (!path) return;
      begin('add');
      try {
        const saved = await ensureRemoteProject(remoteTargetId, path, defaultTool || null, remoteProjects);
        setRemoteProjects((items) => [...items.filter((item) => item.id !== saved.id), saved]);
        showPageFeedback(t('home.launcher.added'));
      } catch (value) { showPageError(value); }
      finally { setBusy(''); }
      return;
    }
    try {
      const picked = await open({ directory: true, multiple: false, title: project ? t('home.launcher.relinkTitle') : t('home.launcher.pickTitle') });
      if (typeof picked !== 'string') return;
      if (!project) { begin('add'); await native.addProject(picked, undefined, defaultTool || undefined); await refresh(); showPageFeedback(t('home.launcher.added')); return; }
      begin(project.id);
      const updated = await native.relinkProject(project.id, picked);
      setProjects((old) => old.map((item) => item.id === project.id ? updated : item));
    } catch (value) { if (project) showDialogError(value); else showPageError(value); }
    finally { setBusy(''); }
  }

  /** Saves in the editor or launch menu without moving its error outside the active context. */
  async function updateTool(project: Project, toolId: string): Promise<boolean> {
    const inEditor = editingId === project.id;
    begin(project.id);
    try {
      const updated = await native.setProjectTool(project.id, toolId || null);
      setProjects((old) => old.map((item) => item.id === project.id ? updated : item));
      return true;
    } catch (value) { if (inEditor) showDialogError(value); else showPageError(value); return false; }
    finally {
      setBusy('');
      if (inEditor) {
        requestAnimationFrame(() => {
          const trigger = (repair?.projectId === project.id ? repairToolSelect : editToolSelect).current;
          if (trigger && trigger.getAttribute('aria-expanded') !== 'true') trigger.focus();
        });
      }
    }
  }

  /** The launch menu: another tool is saved to the project first, then launched with its own mode. */
  async function launchWith(project: Project, currentToolId: string, toolId: string) {
    if (toolId !== currentToolId && !await updateTool(project, toolId)) return;
    await launch(toolId, project.id, 'preferred');
  }

  /** Remote projects keep the chosen tool in memory only, as the card's tool picker does. */
  async function launchRemoteWith(project: RemoteProject, toolId: string) {
    setRemoteProjects((items) => items.map((item) => item.id === project.id ? { ...item, preferredTool: toolId } : item));
    await launch(toolId, `remote:${project.id}`, 'preferred');
  }

  function launchMenu(currentToolId: string, choose: (toolId: string) => void) {
    return managed.map((tool) => <button key={tool.id} type="button" role="menuitem" aria-current={tool.id === currentToolId || undefined} onClick={() => choose(tool.id)}>
      <ToolIcon toolId={tool.id} size={16} /><span>{tool.name}</span>{tool.id === currentToolId && <small className={rowStyles.currentTool}>{t('home.launcher.currentTool')}</small>}
    </button>);
  }

  async function saveModel(project: Project, toolId: string) {
    const key = `${project.id}:${toolId}`;
    const model = (modelEdits[key] ?? project.modelOverrides[toolId] ?? '').trim();
    begin(project.id);
    try {
      const updated = await native.setProjectModelOverride(project.id, toolId, model || null);
      setProjects((old) => old.map((item) => item.id === project.id ? updated : item));
      setEditingId(null); setDialogError(''); setDialogFeedback('');
      showPageFeedback(model ? t('home.launcher.modelSaved') : t('home.launcher.modelCleared'));
    } catch (value) { showDialogError(value); }
    finally { setBusy(''); }
  }

  async function relinkProject(project: Project) {
    const next = relink[project.id]?.trim();
    if (!next) return;
    begin(project.id);
    try {
      const updated = await native.relinkProject(project.id, next);
      setProjects((old) => old.map((item) => item.id === project.id ? updated : item));
      setRelink((old) => ({ ...old, [project.id]: '' }));
    } catch (value) { showDialogError(value); }
    finally { setBusy(''); }
  }

  /** The editor shows its own error; a card menu shows the failure on that card, not in a closed dialog. */
  async function openProject(project: Project, surface: 'card' | 'dialog' = 'dialog') {
    setDialogError(''); setDialogFeedback('');
    setCardError((current) => current?.id === project.id ? null : current);
    try { await native.openProjectDirectory(project.id); }
    catch (value) {
      if (surface === 'dialog') showDialogError(value);
      else setCardError({ id: project.id, message: formatFailure(value, t('home.launcher.openDirFailed'), t('home.launcher.openDirNext')) });
    }
  }

  async function copyPath(project: Project) {
    if (!project.path) return;
    const value = displayPath(project.path);
    const copied = await writeClipboard(value);
    window.clearTimeout(copiedTimer.current);
    setCopiedPath(copied ? value : `fail:${value}`);
    copiedTimer.current = window.setTimeout(() => setCopiedPath(''), 1600);
  }

  // Applying runs the CLI, which an update on this computer is replacing.
  const update = useCliUpdate();
  const updateBlocks = (toolId: string) => update?.tool === toolId ? t('tools.workspace.updateBlocks', { headline: update.headline }) : '';
  async function applySelected(project: Project, toolId: string) {
    const profileId = project.selectedProfiles[toolId];
    if (!profileId || !project.path || updateBlocks(toolId)) return;
    begin(project.id);
    try {
      await native.applyRegisteredNativeProfile(toolId, profileId, 'project', project.path, false);
      await refresh();
      showPageFeedback(t('home.launcher.applied'));
    } catch (value) { showPageError(value); }
    finally { setBusy(''); }
  }

  async function launch(toolId: string, projectId: string | null, mode: LaunchMode | 'preferred', resumeId?: string, surface: 'page' | 'dialog' = 'page', resumeLatest = false) {
    if (launchPending.current) return;
    launchPending.current = true;
    begin(projectId ?? 'global');
    setLaunching(projectId ?? 'global');
    // The settings decide the mode and the worktree, so the launch waits for them. When they cannot be
    // read it stays without YOLO, the backend applies the stored worktree preference, and the page says so.
    const { settings, unread } = await launchSettingsReady();
    const descriptor = managed.find((item) => item.id === toolId);
    const desktop = descriptor?.launchForm === 'desktop';
    const remote = !!projectId?.startsWith('remote:');
    const resume = resumeLatest || !!resumeId?.trim();
    const modeOf = (from: typeof settings) => projectId
      ? preferredLaunchMode(from, 'project', preferredYoloAvailable(descriptor, from, { remote, resume }))
      : preferredLaunchMode(from, 'cli', preferredYoloAvailable(descriptor, from, { resume: true }));
    // `launchSettings` is what the page showed at the click.
    const chosenMode = mode !== 'preferred' ? mode : cappedLaunchMode(modeOf(launchSettings), modeOf(settings));
    const chosenOptions = Object.fromEntries(Object.entries(sessionOptionEdits[`${projectId}:${toolId}`] ?? {}).filter(([, value]) => value));
    const environment = normalizeEnvironmentSelection(launchEnv);
    const request: LaunchRequest = { toolId, projectId, sessionId: resumeLatest ? null : (resumeId?.trim() || null), mode: chosenMode, directory: null, ...(remote ? { remoteIntent: { kind: 'new' as const } } : {}), ...(resumeLatest ? { resumeLatest: true } : {}), ...(Object.keys(chosenOptions).length ? { sessionOptions: chosenOptions } : {}), ...(environment ? { environment } : {}), worktreeIntent: unread && !desktop && !remote && !resume ? 'preference' : worktreeIntentForNewWorkbench(settings, { desktop, remote, resume }) };
    // A mode the user chose is kept without the settings, and only a new session has a worktree to decide.
    const unreadNote = !unread ? '' : t(resume
      ? chosenMode === 'yolo' ? 'home.launcher.settingsUnreadModeYolo' : 'home.launcher.settingsUnreadMode'
      : chosenMode === 'yolo' ? 'home.launcher.settingsUnreadYolo' : 'home.launcher.settingsUnread');
    if (unreadNote) toasts?.showWarning(unreadNote);
    const text = (resultMode: string) => t('home.launcher.launched', { action: t(resumeLatest || resumeId?.trim() ? 'home.launcher.actionResume' : 'home.launcher.actionLaunch'), mode: resultMode === 'yolo' ? ' YOLO' : '' });
    try {
      const result = await native.launchCli(request);
      const skippedKeys = extractSkippedProtectedKeys(result.envSummary);
      setSkippedEnvKeys(skippedKeys);
      const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
      const opened = workbenchSessionId(result);
      if (opened) {
        if (skippedNotice) toasts?.showWarning(skippedNotice);
        onWorkbenchSession?.(opened);
        // Keep the project card state current without delaying workbench entry.
        void refresh();
        return;
      }
      const launchedTool = managed.find((item) => item.id === toolId);
      const message = launchedTool?.launchForm === 'desktop'
        ? t('home.tools.launchedDesktop', { name: launchedTool.name })
        : text(result.mode);
      const combined = [message, unreadNote, skippedNotice].filter(Boolean).join(' ');
      if (surface === 'dialog') showDialogFeedback(combined);
      if (skippedNotice && toasts) toasts.showWarning(combined);
      else showPageFeedback(combined);
      // Keep the project card state current without delaying the launch result.
      void refresh();
    } catch (value) {
      const desktop = managed.find((item) => item.id === toolId)?.launchForm === 'desktop';
      if (await failedInWorkbench(desktop)) {
        onWorkbenchFailure?.({ detail: formatFailure(value, t('home.launcher.operationFailed'), projectNext), retry: { kind: 'launch', request } });
        return;
      }
      if (surface === 'dialog') showDialogError(value); else showPageError(value);
    }
    finally { launchPending.current = false; setBusy(''); setLaunching(''); }
  }

  function localInfo(project: Project, toolName?: string): ProjectInfoRow[] {
    return [
      { id: 'name', label: t('home.launcher.infoName'), value: project.name },
      { id: 'host', label: t('home.launcher.infoHost'), value: t('home.launcher.infoLocal') },
      { id: 'path', label: t('home.launcher.infoPath'), value: project.path ? displayPath(project.path) : t('home.launcher.noDirectory'), mono: !!project.path },
      ...(toolName ? [{ id: 'tool', label: t('home.launcher.infoTool'), value: toolName }] : []),
    ];
  }
  function remoteInfo(project: RemoteProject, target?: RemoteTarget): ProjectInfoRow[] {
    return [
      { id: 'name', label: t('home.launcher.infoName'), value: project.name },
      ...(target?.name ? [{ id: 'host', label: t('home.launcher.infoHost'), value: target.name }] : []),
      { id: 'address', label: t('home.launcher.infoAddress'), value: target ? remoteAddress(target) : t('home.launcher.infoHostUnknown'), mono: !!target },
      { id: 'path', label: t('home.launcher.infoRemotePath'), value: project.path, mono: true },
    ];
  }

  async function removeRemote(project: RemoteProject) {
    if (!await confirmAction(t('home.remote.removeConfirm', { name: project.name }), () => mounted.current, { title: t('home.remote.remove'), confirmLabel: t('home.remote.remove'), destructive: true })) return;
    begin(`remote:${project.id}`);
    try {
      await native.deleteRemoteProject(project.id);
      setRemoteProjects((items) => items.filter((item) => item.id !== project.id));
      showPageFeedback(t('home.remote.removed'));
    } catch (value) { showPageError(value); }
    finally { setBusy(''); }
  }

  if (!nativeAvailable) return <p className={styles.note}>{t('home.launcher.nativeOnly')}</p>;
  const projectNeedle = projectQuery.trim().toLowerCase();
  // A directory that only backs a business-project repository is listed under that project below,
  // not here as a standalone directory without a tool. A repair request still reaches it.
  const scopedProjects = remoteTargetId === 'local' ? projects.filter((project) => !project.workspaceBacked || project.id === repair?.projectId) : [];
  const scopedRemoteProjects = remoteTargetId === 'local' ? [] : remoteProjects.filter((project) => project.targetId === remoteTargetId);
  const visibleProjects = projectNeedle ? scopedProjects.filter((project) => projectMatches(project, projectNeedle)) : scopedProjects;
  const visibleRemoteProjects = projectNeedle ? scopedRemoteProjects.filter((project) => projectMatches(project, projectNeedle, remoteTargets.find((target) => target.id === project.targetId)?.host)) : scopedRemoteProjects;
  const totalProjects = scopedProjects.length + scopedRemoteProjects.length;
  const remoteScope = remoteTargetId !== 'local';
  const scopeTarget = remoteScope ? remoteTargets.find((target) => target.id === remoteTargetId) : undefined;
  // A remote read failure is kept until a later read succeeds, including while the retry runs.
  const remoteFailed = remoteScope && !!remoteRead.error;
  const remoteLoading = remoteScope && remoteRead.state === 'loading';
  const remoteUnread = remoteScope && !remoteRead.loaded;
  const scopeReadFailed = remoteScope ? remoteUnread && remoteFailed : listFailed;
  const scopeLoading = (listLoading && !totalProjects) || (remoteUnread && remoteLoading && !scopedRemoteProjects.length) || (remoteUnread && remoteRead.state === 'idle' && remoteSshEnabled);
  const remoteHostLabel = scopeTarget?.name || t('home.remote.currentHost');
  const scopedPaths = remoteScope ? scopedRemoteProjects.map((project) => project.path) : scopedProjects.flatMap((project) => project.path ? [project.path] : []);
  const pathLabels = distinctPaths(scopedPaths);
  const shared = sharedFolders(scopedPaths);
  const toolOf = (project: Project) => managed.some((tool) => tool.id === project.preferredTool) ? project.preferredTool! : '';
  // A directory needs a look when it cannot launch as is: moved, no tool, or a chosen profile not yet applied.
  const needsAttention = (project: Project) => {
    const id = toolOf(project);
    return !project.available || !id || (!!project.selectedProfiles[id] && project.selectedProfiles[id] !== project.appliedProfiles[id]);
  };
  const attentionCount = remoteScope ? 0 : scopedProjects.filter(needsAttention).length;
  const attentionActive = attentionOnly && attentionCount > 0;
  const collator = new Intl.Collator(i18n.language || 'zh-CN', { numeric: true, sensitivity: 'base' });
  /** Pinned first, then the chosen order; equal rows keep the order the list was read in. */
  function arrange<T>(items: T[], key: (item: T) => string, name: (item: T) => string, recency: (item: T) => number): T[] {
    return items.map((item, index) => ({ item, index }))
      .sort((a, b) => Number(pinned.includes(key(b.item))) - Number(pinned.includes(key(a.item)))
        || (sortMode === 'name' ? collator.compare(name(a.item), name(b.item)) : recency(b.item) - recency(a.item))
        || a.index - b.index)
      .map(({ item }) => item);
  }
  const orderedProjects = arrange(attentionActive ? visibleProjects.filter(needsAttention) : visibleProjects, (project) => project.id, (project) => project.name, (project) => project.lastOpened || 0);
  // Remote hosts return their own recent order; only the name order and pins rearrange it.
  const orderedRemote = arrange(visibleRemoteProjects, (project) => `remote:${project.id}`, (project) => project.name, () => 0);
  // Only a page of rows is rendered; a repair or palette target is always among them.
  const forced = new Set([repair?.projectId, spotlight?.id].filter(Boolean));
  const pageProjects = orderedProjects.filter((project, index) => index < limit || forced.has(project.id));
  const pageRemote = orderedRemote.slice(0, limit);
  const hiddenCount = orderedProjects.length - pageProjects.length + orderedRemote.length - pageRemote.length;
  const listTools = totalProjects > 4 || !!projectQuery;
  const pinButton = (id: string, name: string) => {
    const on = pinned.includes(id);
    return <IconButton size="sm" className={rowStyles.favorite} aria-pressed={on} aria-label={t(on ? 'home.launcher.unpin' : 'home.launcher.pin', { name })} title={t(on ? 'home.repos.unpin' : 'home.repos.pin')} icon={<Icon name="pin" size={15} />} onClick={() => togglePin(id)} />;
  };
  // A row only carries a mode badge when it launches differently from the default YOLO setting (its CLI has no
  // confirmed YOLO flag), instead of floating YOLO text beside the section heading.
  const defaultYolo = launchSettings?.projectMode === 'yolo';
  const fallbackBadge = (toolId: string, mode: 'normal' | 'yolo') => defaultYolo && toolId && mode !== 'yolo'
    ? <Badge className={styles.modeBadge} data-launch-mode="normal" title={t('home.tools.launchYoloFallback')}>{t('home.launcher.normalFallback')}</Badge> : null;
  const businessCount = (workspaces.find((item) => item.id === storedWorkspace()) ?? workspaces[0])?.repositories.length ?? 0;
  const duplicates = new Set(scopedProjects.map((project) => project.name).filter((name, index, all) => all.indexOf(name) !== index));
  // Read after this render, for the rows it shows (see `branches`).
  wantBranches.current = source === 'directories' ? pageProjects.flatMap((project) => project.available && project.path ? [project.path] : []) : [];
  return <section ref={root} className={`${styles.workspace} home-launcher`} aria-label={t('home.launcher.label')}>
    {error && <div className={styles.error} role="alert" aria-busy={listLoading || undefined}><span className={styles.errorText}>{error}</span>{listFailed && reloadFailures > 0 && !listLoading && <span className={styles.errorHint}>{t('home.launcher.reloadFailed')}</span>}{listFailed && <Button size="sm" variant="ghost" className={styles.errorAction} loading={listLoading} disabled={listLoading || !!busy} onClick={() => void refresh()}>{t('home.launcher.reload')}</Button>}</div>}
    {feedback && <div className={styles.feedback} role="status">{feedback}</div>}
    {remoteFailed && <div className={styles.error} role="alert" aria-busy={remoteLoading || undefined} data-remote-read={remoteRead.loaded ? 'stale' : 'failed'}><span className={styles.errorText}><strong className={styles.errorTitle}>{remoteRead.loaded ? t('home.remote.refreshFailed', { host: remoteHostLabel }) : t('home.remote.readFailed', { host: remoteHostLabel })}</strong> {remoteRead.error}</span>{remoteRead.failures > 0 && !remoteLoading && <span className={styles.errorHint}>{t('home.launcher.reloadFailed')}</span>}<Button size="sm" variant="ghost" className={styles.errorAction} loading={remoteLoading} disabled={remoteLoading} onClick={() => void loadRemote(true)}>{t('home.remote.retry')}</Button></div>}
    {!managed.length && (totalProjects > 0 || businessCount > 0) && <p className={styles.note}>{t('home.launcher.enableFirst')}</p>}
    {resumeSlot && !remoteScope && managed.length > 0 && createPortal(
      <ResumeById value={sessionId} onChange={setSessionId} mode={directMode} offerYolo={resumeYolo}
        busy={!!busy} loading={launching === 'global'} onClose={onCloseResume}
        onResume={mode => void launch(resumeTool, null, mode, sessionId)}
        picker={resumable.length > 0 && <FilterSelect variant="quiet" className={styles.quickTool} label={t('home.launcher.resumeTool')}
          value={resumeTool} options={toolOptions(resumable)} placeholder={t('home.launcher.pickTool')}
          searchLabel={t('home.launcher.searchTool')} onChange={setGlobalTool} />}>
        {unindexedResume.map(item => <p key={item.id}>{item.name} · {item.history.reason} {t('home.launcher.resumeOnProject')}</p>)}
        {!resumable.length && managed.filter(item => item.resume != null && item.resume.state !== 'available')
          .map(item => <p key={item.id}>{item.name} · {item.resume.reason}</p>)}
      </ResumeById>, resumeSlot)}
    <div className={rowStyles.block} hidden={source !== 'directories'}>
    <div className={rowStyles.head}>
      <RepoSources source="directories" counts={{ business: businessCount, directories: totalProjects }} onChange={bothSources ? chooseSource : undefined} />
      {remoteScope && scopeTarget && <span className={styles.host} title={remoteAddress(scopeTarget)}><Icon name="globe" size={13} />{scopeTarget.name}</span>}
      <div className={rowStyles.headActions}>
        {listTools && <span className={styles.listTools} role="group" aria-label={t('home.launcher.listToolsAria')}>
          <SearchField size="sm" className={rowStyles.search} pageSearch={source === 'directories'} label={t('home.launcher.searchLabel')} value={projectQuery} placeholder={t('home.launcher.searchPlaceholder')} onChange={setProjectQuery} />
          {attentionCount > 0 && <FilterChip size="sm" active={attentionActive} title={t('home.launcher.attentionHint')} icon={<span className={rowStyles.dot} aria-hidden="true" />} onClick={() => setAttentionOnly(!attentionActive)}>{t('home.launcher.attention', { count: attentionCount })}</FilterChip>}
          <Segmented size="sm" label={t('home.launcher.sortLabel')} value={sortMode} onChange={changeSort} options={[{ value: 'recent', label: t('home.launcher.sortRecent') }, { value: 'name', label: t('home.launcher.sortName') }]} />
        </span>}
        {totalProjects > 0 && <SessionEnvPicker variant="quiet" className={rowStyles.env} value={launchEnv} onChange={(next) => { setLaunchEnv(next); setSkippedEnvKeys([]); }} skippedProtectedKeys={skippedEnvKeys} disabled={!!busy} />}
        {totalProjects > 0 && <Button size="sm" variant="ghost" icon={<Icon name="plus" size={14} />} disabled={!!busy} onClick={() => void chooseDirectory()}>{t(remoteScope ? 'home.launcher.add' : 'workspaces.directoryAdd')}</Button>}
        {!remoteScope && !bothSources && <RowMenu label={t('workspaces.projectActions')}>
          {totalProjects === 0 && <button type="button" role="menuitem" disabled={!!busy} onClick={() => void chooseDirectory()}><Icon name="plus" size={14} /><span>{t('workspaces.directoryAdd')}</span></button>}
          <button type="button" role="menuitem" disabled={!!busy} onClick={() => workspaceActions.current?.openCreate()}><Icon name="package" size={14} /><span>{t('workspaces.create')}</span></button>
          <button type="button" role="menuitem" disabled={!!busy} onClick={() => workspaceActions.current?.openManifest()}><Icon name="link" size={14} /><span>{t('workspaces.openManifest')}</span></button>
        </RowMenu>}
      </div>
    </div>
    <div className={styles.directorySurface} data-directory-surface>
    {scopeLoading ? <SkeletonList count={2} /> : (orderedProjects.length || orderedRemote.length) ? <>
    {pageProjects.length > 0 && <div className={rowStyles.list}>
    {pageProjects.map((project) => {
      const toolId = toolOf(project);
      const descriptor = managed.find((tool) => tool.id === toolId);
      const modelKey = `${project.id}:${toolId}`;
      const toolVersion = toolVersions[toolId];
      const modelAvailable = !!descriptor?.projectModelOverride && descriptor?.launchForm !== 'desktop'
        && versionInRange(toolVersion, descriptor?.projectModelOverrideSince, descriptor?.projectModelOverrideBefore);
      const sessionSpecs = descriptor?.launchForm !== 'desktop'
        && versionInRange(toolVersion, descriptor?.launchSessionOptionsSince, descriptor?.launchSessionOptionsBefore)
        ? descriptor?.launchSessionOptions ?? [] : [];
      const chosenSession = sessionOptionEdits[modelKey] ?? {};
      const pendingProfile = !!project.selectedProfiles[toolId] && project.selectedProfiles[toolId] !== project.appliedProfiles[toolId];
      const projectYolo = preferredYoloAvailable(descriptor, launchSettings);
      const projectMode = preferredLaunchMode(launchSettings, 'project', projectYolo);
      const resumeMode = preferredLaunchMode(launchSettings, 'project', preferredYoloAvailable(descriptor, launchSettings, { resume: true }));
      const resumeLatest = t(resumeMode === 'yolo' ? 'home.launcher.resumeLatestYolo' : 'home.launcher.resumeLatest');
      const marked = repair?.projectId === project.id || spotlight?.id === project.id;
      const pasteExpanded = project.id in pasteOpen ? !!pasteOpen[project.id] : repair?.projectId === project.id;
      const used = lastUsed(project.lastOpened);
      const profileId = project.selectedProfiles[toolId] ?? project.appliedProfiles[toolId];
      const profileName = profileId ? profileNames[toolId]?.[profileId] : undefined;
      const profileHint = profileName ? t('home.launcher.profileIdentity', { name: profileName, id: profileId })
        : t(profileNames[toolId] === undefined ? 'home.launcher.profileNameLoading' : 'home.launcher.profileNameUnavailable', { id: profileId });
      const current = taskPlace === directoryValue(project.id);
      const live = project.available ? sessionsAt(project.path) : undefined;
      const pinnedFolder = pinned.includes(project.id);
      const branch = project.path ? branches[project.path]?.branch : null;
      // A folder named like its project says nothing twice: the folder it is in does.
      const placeName = project.path ? pathLabels.get(project.path) ?? shortPath(project.path) : '';
      const pathLabel = project.path ? <PathLabel path={project.path} label={placeName === project.name ? shortPath(project.path) : placeName} shared={shared} /> : t('home.launcher.noDirectory');
      return <article ref={repair?.projectId === project.id ? repairCard : undefined} tabIndex={marked ? -1 : undefined} data-project-id={project.id} data-pinned={pinnedFolder || undefined} data-unavailable={!project.available || undefined} data-located={marked || undefined} className={rowStyles.item} key={project.id}>
        <div className={rowStyles.row}>
          <span className={rowStyles.lead} data-favorite={pinnedFolder || undefined} aria-hidden="true">
            <Icon name={pinnedFolder ? 'pin' : current ? 'folderOpen' : 'folder'} size={17} />
          </span>
          <span className={rowStyles.name}><RepoName name={project.name} path={project.path} current={current} query={projectNeedle} onChoose={onChooseTarget && project.available && project.path && !project.workspaceBacked && canCompose(descriptor) ? () => onChooseTarget({ place: directoryValue(project.id), tool: toolId }) : undefined} />{(duplicates.has(project.name) || !project.available) && !!branch && <span className={rowStyles.twin}>{pathLabel}</span>}{!project.available && <Badge tone="warning" title={t('home.launcher.dirUnavailable')}>{t('home.launcher.dirMissing')}</Badge>}{fallbackBadge(toolId, projectMode)}</span>
          <span className={rowStyles.place}>
            {descriptor && <span className={rowStyles.tool} title={descriptor.name}><ToolIcon toolId={descriptor.id} size={15} /><span className="sr-only">{descriptor.name}</span></span>}
            {!toolId && <span className={styles.missingTool} data-missing title={t(project.preferredTool ? 'home.launcher.toolUnmanaged' : 'home.launcher.toolMissing')}>{t('home.launcher.pickTool')}</span>}
            {branch ? <span className={rowStyles.branch} title={branch}><Icon name="branch" size={13} /><span>{branch}</span></span>
              : descriptor && !duplicates.has(project.name) && project.path?.split(/[\\/]/).filter(Boolean).at(-1) === project.name
                ? <span className={styles.cardPath} title={displayPath(project.path)}>{descriptor.name}</span>
                : <span className={styles.cardPath} title={project.path ? displayPath(project.path) : ''}>{pathLabel}</span>}
            {profileId && <span className={styles.contextProfile} title={profileHint} aria-label={profileHint} data-profile-name={profileName ? 'resolved' : 'unavailable'}>{profileName ? profileName : t('home.launcher.profileNameFallback', { id: profileId })}</span>}
          </span>
          {live && onWorkbenchSession ? <RepoSessions name={project.name} items={live} onOpen={onWorkbenchSession} />
            : used && <span className={rowStyles.used} title={t('home.continue.lastUsed', { when: used })}>{lastUsed(project.lastOpened, 'narrow')}</span>}
          <span className={rowStyles.overlay}>
          <span className={rowStyles.rowActions}>
            {pinButton(project.id, project.name)}
            {onOpenLauncherPrefill && project.available && project.path && (
              <IconButton
                size="sm"
                className={rowStyles.extra}
                data-home-worktree-launch={project.id}
                disabled={!!busy}
                aria-label={t('home.launcher.newWorktreeThread')}
                title={t('home.launcher.newWorktreeThreadHint', { name: project.name })}
                icon={<Icon name="gitWorktree" size={14} />}
                onClick={() => {
                  onOpenLauncherPrefill({ projectId: project.id, directory: project.path ?? undefined, toolId: toolId || undefined, place: 'worktree', environment: launchEnv });
                }}
              />
            )}
            {descriptor?.resumeLatestAvailable && <IconButton size="sm" className={rowStyles.extra} disabled={!!busy || !project.available || !toolId} aria-label={resumeLatest} title={resumeLatest} icon={<Icon name="clock" size={14} />} onClick={() => void launch(toolId, project.id, 'preferred', undefined, 'page', true)} />}
            <RowMenu label={t('home.launcher.moreActions', { name: project.name })}>
              {onOpenLauncherPrefill && project.available && project.path && <button type="button" role="menuitem" disabled={!!busy} onClick={() => onOpenLauncherPrefill({ projectId: project.id, directory: project.path ?? undefined, toolId: toolId || undefined, place: 'worktree', environment: launchEnv })}><Icon name="gitWorktree" size={14} /><span>{t('home.launcher.newWorktreeThread')}</span></button>}
              {descriptor?.resumeLatestAvailable && <button type="button" role="menuitem" disabled={!!busy || !project.available || !toolId} onClick={() => void launch(toolId, project.id, 'preferred', undefined, 'page', true)}><Icon name="clock" size={14} /><span>{resumeLatest}</span></button>}
              {descriptor?.resume?.state === 'available' && descriptor.history?.state === 'unsupported' && <button type="button" role="menuitem" disabled={!!busy || !project.available} onClick={() => setResumeIdProject((current) => current === project.id ? null : project.id)}><Icon name="terminal" size={14} /><span>{t('home.launcher.resumeById')}</span></button>}
              <button type="button" role="menuitem" onClick={() => setEditingId(project.id)}><Icon name="pencil" size={14} /><span>{t('home.launcher.edit')}</span></button>
              <button type="button" role="menuitem" onClick={() => setInfoId(project.id)}><Icon name="info" size={14} /><span>{t('home.launcher.info')}</span></button>
              <button type="button" role="menuitem" onClick={() => togglePin(project.id)}><Icon name="pin" size={14} /><span>{t(pinned.includes(project.id) ? 'home.repos.unpin' : 'home.repos.pin')}</span></button>
              <button type="button" role="menuitem" aria-label={t('home.launcher.openDirAria', { name: project.name })} title={t('home.launcher.openDirTitle')} disabled={!!busy || !project.available} onClick={() => void openProject(project, 'card')}><Icon name="folder" size={14} /><span>{t('home.launcher.openDir')}</span></button>
            </RowMenu>
          </span>
          <span className={rowStyles.primary}>
            {!project.available ? <Button size="sm" icon={<Icon name="link" size={13} />} disabled={!!busy} title={t('home.launcher.dirUnavailable')} onClick={() => setEditingId(project.id)}>{t('home.repos.relink')}</Button>
              : <SplitButton variant="secondary" size="sm" loading={launching === project.id} icon={<Icon name="play" size={14} />} disabled={!!busy || !toolId} title={projectMode === 'yolo' ? t('home.tools.launchYolo') : launchSettings?.projectMode === 'yolo' ? t('home.tools.launchYoloFallback') : undefined} menuLabel={t('home.launcher.launchMenu', { name: project.name })} menuDisabled={!!busy || !managed.length} menu={launchMenu(toolId, (next) => void launchWith(project, toolId, next))} onClick={() => void launch(toolId, project.id, 'preferred')}>{t('home.tools.launch')}</SplitButton>}
          </span>
          </span>
        </div>
        {cardError?.id === project.id && <div className={`${rowStyles.below} ${styles.cardError}`} role="alert"><span>{cardError.message}</span><button type="button" className={styles.cardErrorClose} aria-label={t('home.launcher.dismissError')} title={t('home.launcher.dismissError')} onClick={() => setCardError(null)}><Icon name="close" size={13} /></button></div>}
        {resumeIdProject === project.id && descriptor?.resume?.state === 'available' && descriptor.history?.state === 'unsupported' &&
          <ResumeById project={{ name: project.name, reason: descriptor.history.reason, available: project.available }}
            mode={resumeMode} busy={!!busy} loading={launching === project.id}
            value={projectSessions[project.id] ?? ''} onChange={value => setProjectSessions(old => ({ ...old, [project.id]: value }))}
            onResume={mode => void launch(toolId, project.id, mode, projectSessions[project.id])}
            onClose={() => setResumeIdProject(null)} />}
        {pendingProfile && <div className={`${rowStyles.below} ${styles.extra}`} data-tone="pending"><span>{project.reapplyProfiles?.[toolId] ? t('home.launcher.reapplyRelinked') : t('home.launcher.pendingProfile')}</span><Button size="sm" disabled={!!busy || !project.available || !!updateBlocks(toolId)} title={updateBlocks(toolId) || undefined} onClick={() => void applySelected(project, toolId)}>{t('home.launcher.apply')}</Button></div>}
        <GuideDialog open={editingId === project.id} title={t('home.launcher.editTitle', { name: project.name })} hint={t('home.launcher.editHint')} onClose={() => { setEditingId(null); setDialogError(''); setDialogFeedback(''); }}>
          {dialogError && <div className={styles.error} role="alert">{dialogError}</div>}
          {dialogFeedback && <div className={styles.feedback} role="status">{dialogFeedback}</div>}
          <div className={styles.editSections}>
          <section className={styles.editSection} aria-labelledby={`${project.id}-basics`}>
            <h3 id={`${project.id}-basics`}>{t('home.launcher.sectionBasics')}</h3>
            <div className={styles.editField}><span>{t('home.launcher.toolFor', { name: project.name })}</span><FilterSelect label={t('home.launcher.toolFor', { name: project.name })} value={toolId} options={[{ value: '', label: t('home.launcher.pickTool') }, ...toolOptions(managed)]} placeholder={t('home.launcher.pickTool')} disabled={busy === project.id || !managed.length} searchLabel={t('home.launcher.searchTool')} onChange={(value) => void updateTool(project, value)} triggerRef={repair?.projectId === project.id ? repairToolSelect : editToolSelect} /></div>
            <label className={styles.editField}><span>{t('home.launcher.nameLabel')}</span><span className={styles.editInline}><input aria-label={t('home.launcher.nameAria', { name: project.name })} value={names[project.id] ?? project.name} onChange={event => setNames({ ...names,[project.id]:event.target.value })} onKeyDown={event => { if (event.key === 'Enter' && names[project.id]?.trim() && !busy) { event.preventDefault(); void rename(project); } }} /><Button disabled={!!busy || !names[project.id]?.trim() || names[project.id]?.trim() === project.name} onClick={() => void rename(project)}>{t('home.launcher.saveName')}</Button></span></label>
            {modelAvailable && <label className={styles.editField}><span>{t('home.launcher.modelLabel')}</span><span className={styles.editInline}><input aria-label={t('home.launcher.modelAria', { name: project.name })} value={modelEdits[modelKey] ?? project.modelOverrides[toolId] ?? ''} placeholder={t('home.launcher.modelPlaceholder')} onChange={(event) => setModelEdits((old) => ({ ...old, [modelKey]: event.target.value }))} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && busy !== project.id) { event.preventDefault(); void saveModel(project, toolId); } }} /><Button disabled={busy === project.id} onClick={() => void saveModel(project, toolId)}>{t('home.launcher.save')}</Button></span></label>}
            {sessionSpecs.length > 0 && <>
              <p className={styles.note}>{t('home.launcher.sessionOptionsHint')}</p>
              {sessionSpecs.map(option => {
                const label = i18n.language.startsWith('en') ? option.labelEn ?? option.label : option.label;
                return <label className={styles.editField} key={option.id}><span>{label}</span><span className={styles.editInline}><select aria-label={t('home.launcher.sessionOptionAria', { name: project.name, option: label })} value={chosenSession[option.id] ?? ''} disabled={busy === project.id} onChange={event => { const value = event.target.value; setSessionOptionEdits(old => ({ ...old, [modelKey]: { ...(old[modelKey] ?? {}), [option.id]: value } })); }}><option value="">{t('home.launcher.sessionOptionUnset')}</option>{option.choices.map(choice => <option value={choice} key={choice}>{choice}</option>)}</select></span></label>;
              })}
            </>}
          </section>
          <section className={styles.editSection} aria-labelledby={`${project.id}-directory`}>
            <h3 id={`${project.id}-directory`}>{t('home.launcher.sectionDirectory')}</h3>
            {project.path && <div className={styles.projectPath}><Icon name="folder" size={15} /><small>{displayPath(project.path)}</small><span className={styles.pathActions}><Button size="sm" variant="ghost" icon={<Icon name="copy" size={13} />} data-copied={copiedPath === displayPath(project.path) || undefined} onClick={() => void copyPath(project)}>{copiedPath === displayPath(project.path) ? t('home.launcher.copied') : copiedPath === `fail:${displayPath(project.path)}` ? t('home.launcher.copyFailed') : t('home.launcher.copyPath')}</Button><Button size="sm" variant="ghost" icon={<Icon name="arrowUpRight" size={13} />} disabled={!!busy || !project.available} onClick={() => void openProject(project, 'dialog')}>{t('home.launcher.openDir')}</Button></span></div>}
            <div className={styles.editRow} data-tone={project.available ? undefined : 'warning'}><span>{project.available ? t('home.launcher.relink') : t('home.launcher.relinkMoved')}</span><span className={styles.editRowActions}><Button size="sm" disabled={busy === project.id} onClick={() => void chooseDirectory(project)}>{t('home.launcher.chooseDir')}</Button><Button size="sm" aria-expanded={pasteExpanded} onClick={() => setPasteOpen((old) => ({ ...old, [project.id]: !pasteExpanded }))}>{t('home.launcher.pastePath')}</Button></span></div>
            {pasteExpanded && <div className={styles.editInline}><input ref={repair?.projectId === project.id ? repairDirectoryInput : undefined} aria-label={t('home.launcher.newDirAria', { name: project.name })} value={relink[project.id] ?? ''} placeholder={t('home.launcher.newDirPlaceholder')} onChange={(event) => setRelink((old) => ({ ...old, [project.id]: event.target.value }))} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && busy !== project.id && relink[project.id]?.trim()) { event.preventDefault(); void relinkProject(project); } }} /><Button disabled={busy === project.id || !relink[project.id]?.trim()} onClick={() => void relinkProject(project)}>{t('home.launcher.link')}</Button></div>}
          </section>
          {(projectYolo || projectMode === 'yolo') && <section className={styles.editSection} aria-labelledby={`${project.id}-once`}>
            <h3 id={`${project.id}-once`}>{t('home.launcher.sectionOnce')}</h3>
            <div className={styles.editRow}><span>{t('home.launcher.onceNote')}</span><span className={styles.editRowActions}>{projectMode === 'yolo' ? <Button size="sm" icon={<Icon name="play" size={13} />} disabled={!!busy || !project.available || !toolId} onClick={() => void launch(toolId, project.id, 'normal', undefined, 'dialog')}>{t('home.launcher.onceNormal')}</Button> : <Button size="sm" icon={<Icon name="play" size={13} />} disabled={!!busy || !project.available || !toolId || !projectYolo} title={projectYolo ? t('home.tools.launchYolo') : t('home.launcher.yoloUnavailable')} onClick={() => void launch(toolId, project.id, 'yolo', undefined, 'dialog')}>{t('home.launcher.onceYolo')}</Button>}</span></div>
          </section>}
          <section className={styles.dangerZone} aria-labelledby={`${project.id}-danger`}>
            <div><h3 id={`${project.id}-danger`}>{t('home.launcher.removeAction')}</h3><p>{t('home.launcher.removeHint')}</p></div>
            <Button size="sm" className={styles.removeProject} icon={<Icon name="trash" size={13} />} disabled={!!busy} onClick={() => void remove(project)}>{t('home.launcher.removeAction')}</Button>
          </section>
          </div>
        </GuideDialog>
        <ProjectInfoDialog open={infoId === project.id} title={t('home.launcher.infoTitle', { name: project.name })} rows={localInfo(project, descriptor?.name)} onClose={() => setInfoId(null)} />
      </article>;
    })}
    </div>}
    {pageRemote.length > 0 && <div className={rowStyles.list}>
      {pageRemote.map((project) => {
        const target = remoteTargets.find((item) => item.id === project.targetId);
        const toolId = managed.some((tool) => tool.id === project.preferredTool) ? project.preferredTool! : defaultTool;
        const descriptor = managed.find((tool) => tool.id === toolId);
        const current = taskPlace === remoteValue(project.id);
        const live = sessionsAt(project.path);
        const pinnedFolder = pinned.includes(remoteValue(project.id));
        const remoteYolo = preferredYoloAvailable(descriptor, launchSettings, { remote: true });
        const projectMode = preferredLaunchMode(launchSettings, 'project', remoteYolo);
        return <article className={rowStyles.item} key={`remote:${project.id}`} data-project-id={`remote:${project.id}`} data-pinned={pinnedFolder || undefined}>
          <div className={rowStyles.row}>
            <span className={rowStyles.lead} data-favorite={pinnedFolder || undefined} aria-hidden="true">
              <Icon name={pinnedFolder ? 'pin' : 'globe'} size={16} />
            </span>
            <span className={rowStyles.name}><RepoName name={project.name} path={project.path} current={current} query={projectNeedle} onChoose={onChooseTarget && canCompose(descriptor) ? () => onChooseTarget({ place: remoteValue(project.id), tool: toolId }) : undefined} />{fallbackBadge(toolId, projectMode)}</span>
            <span className={`${rowStyles.place} ${styles.remotePlace}`}>{descriptor && <span className={rowStyles.tool} title={descriptor.name}><ToolIcon toolId={descriptor.id} size={15} /><span className="sr-only">{descriptor.name}</span></span>}<span className={styles.cardPath} title={[target && remoteAddress(target), displayPath(project.path)].filter(Boolean).join('\n')}><PathLabel path={project.path} label={pathLabels.get(project.path) ?? shortPath(project.path)} shared={shared} /></span></span>
            {live && onWorkbenchSession && <RepoSessions name={project.name} items={live} onOpen={onWorkbenchSession} />}
            <span className={rowStyles.overlay}>
            <span className={rowStyles.rowActions}>
            <FilterSelect variant="quiet" className={styles.toolSelect} label={t('home.launcher.toolFor', { name: project.name })} value={toolId} options={[{ value: '', label: t('home.launcher.pickTool') }, ...toolOptions(managed)]} placeholder={t('home.launcher.pickTool')} disabled={!!busy || !managed.length} searchLabel={t('home.launcher.searchTool')} onChange={(value) => setRemoteProjects((items) => items.map((item) => item.id === project.id ? { ...item, preferredTool: value || null } : item))} />
              {pinButton(`remote:${project.id}`, project.name)}
              <RowMenu label={t('home.launcher.moreActions', { name: project.name })}>
                <button type="button" role="menuitem" onClick={() => setInfoId(`remote:${project.id}`)}><Icon name="info" size={14} /><span>{t('home.launcher.info')}</span></button>
                <button type="button" role="menuitem" onClick={() => togglePin(`remote:${project.id}`)}><Icon name="pin" size={14} /><span>{t(pinned.includes(`remote:${project.id}`) ? 'home.repos.unpin' : 'home.repos.pin')}</span></button>
                <button type="button" role="menuitem" data-danger="true" onClick={() => void removeRemote(project)}><Icon name="trash" size={14} /><span>{t('home.remote.remove')}</span></button>
              </RowMenu>
            </span>
            <span className={rowStyles.primary}>
              <SplitButton variant="secondary" size="sm" loading={launching === `remote:${project.id}`} icon={<Icon name="play" size={14} />} disabled={!!busy || !toolId} title={projectMode === 'yolo' ? t('home.tools.launchYolo') : undefined} menuLabel={t('home.launcher.launchMenu', { name: project.name })} menuDisabled={!!busy || !managed.length} menu={launchMenu(toolId, (next) => void launchRemoteWith(project, next))} onClick={() => void launch(toolId, `remote:${project.id}`, 'preferred')}>{t('home.tools.launch')}</SplitButton>
            </span>
            </span>
          </div>
          <ProjectInfoDialog open={infoId === `remote:${project.id}`} title={t('home.launcher.infoTitle', { name: project.name })} rows={remoteInfo(project, target)} onClose={() => setInfoId(null)} />
        </article>;
      })}
    </div>}
    {hiddenCount > 0 && <div className={rowStyles.more}><Button size="sm" variant="ghost" className={styles.moreButton} icon={<Icon name="chevronDown" size={14} />} onClick={() => setLimit(limit + PAGE_STEP)}>{t('home.launcher.showMore', { count: hiddenCount })}</Button></div>}
    {limit > PAGE_SIZE && hiddenCount === 0 && (orderedProjects.length + orderedRemote.length) > PAGE_SIZE && <div className={rowStyles.more}><Button size="sm" variant="ghost" className={styles.moreButton} icon={<Icon name="arrowUp" size={14} />} onClick={() => setLimit(PAGE_SIZE)}>{t('home.launcher.showLess')}</Button></div>}
    {/* A failed read keeps its own error band above; only a successful empty read offers the empty state. */}
    </> : projectQuery.trim() || attentionActive ? <StatePanel state="no-results" layout="inline" className={styles.noMatch} title={t('home.launcher.noMatch', { query: projectQuery.trim() })} action={<Button size="sm" variant="ghost" onClick={() => { setProjectQuery(''); setAttentionOnly(false); }}>{t('common.search.clear')}</Button>} />
    : scopeReadFailed ? null
    : <div className={styles.emptyProjects}><span className={styles.emptyIcon} aria-hidden="true"><Icon name="folder" size={18} /></span><span className={styles.emptyCopy}><strong>{t(remoteScope ? 'home.launcher.emptyTitle' : 'workspaces.directoryEmpty')}</strong><span>{t(remoteScope ? 'home.launcher.emptyDetail' : 'workspaces.directoryEmptyDetail')}</span></span><Button size="sm" icon={<Icon name="plus" size={14} />} disabled={!!busy} onClick={() => void chooseDirectory()}>{t(remoteScope ? 'home.launcher.addProject' : 'workspaces.directoryAdd')}</Button></div>}
    </div>
    </div>
    {remoteTargetId === 'local' && <WorkspaceBrowser hidden={workspaces.length > 0 && source !== 'business'} heading={(count) => <RepoSources source="business" counts={{ business: count, directories: scopedProjects.length }} onChange={chooseSource} />} launchPreferences={launchPreferences} onChooseTarget={onChooseTarget} taskPlace={taskPlace} onAddDirectory={() => { chooseSource('directories'); void chooseDirectory(); }} onWorkspaces={adoptWorkspaces} onWorkspaceAdded={() => chooseSource('business')} actionsRef={workspaceActions} tools={tools} projects={projects} enablePageSearch={source === 'business'} spotlightProject={located && spotlight?.token === located.token && inBrowser(located.id) ? located : null} onSession={onWorkbenchSession} onOpenLauncherPrefill={onOpenLauncherPrefill} incomingManifest={incomingManifest} onManifestConsumed={onManifestConsumed} />}
    {remotePicker.element}
  </section>;
}

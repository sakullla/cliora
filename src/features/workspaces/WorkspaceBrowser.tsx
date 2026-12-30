import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { open, save } from '@tauri-apps/plugin-dialog';
import { native, nativeAvailable } from '../../lib/native';
import { formatFailure } from '../../lib/feedback';
import { confirmAction } from '../../lib/confirm';
import { Badge, Button, FilterChip, IconButton, Segmented, SplitButton, StatePanel } from '../../components/ui';
import { RowMenu } from '../../components/RowMenu';
import { ToolIcon } from '../../components/ToolIcon';
import { displayPath } from '../../lib/paths';
import { Icon } from '../../components/Icon';
import { FilterSelect } from '../../components/FilterSelect';
import { SearchField } from '../../components/SearchField';
import { SkeletonList } from '../../components/Skeleton';
import { GuideDialog } from '../../components/GuideDialog';
import { SessionEnvPicker } from '../../components/SessionEnvPicker';
import { emptyEnvironmentSelection, extractSkippedProtectedKeys, formatSkippedProtectedKeysNotice, normalizeEnvironmentSelection } from '../../lib/envVars';
import { preferredYoloAvailable, type AdapterDescriptor } from '../../types/native';
import { cappedLaunchMode, preferredLaunchMode, type LaunchEnvironmentSelection, type Project } from '../../types/launch';
import type { BusinessWorkspace, WorkspaceCandidate, WorkspaceManifestPreview, WorkspaceRepository } from '../../types/workspaces';
import i18n from '../../i18n';
import { useReveal, type Reveal } from '../home/reveal';
import { canCompose, repositoryValue, type ComposeTarget } from '../home/launchTargets';
import { RepoSessions, useSessionsByDirectory } from '../home/RepoSessions';
import { RepoName } from '../home/RepoName';
import type { LauncherPrefillRequest } from '../sessions/projectLaunchChoice';
import type { LaunchPreferences } from '../home/useLaunchSettings';
import { useToastContext } from '../../lib/toast';
import { lastOpenedMs, relativeTime } from '../home/relativeTime';
import rowStyles from '../home/RepoRows.module.css';
import styles from './WorkspaceBrowser.module.css';
import { WORKSPACES_CHANGED, notifyWorkspacesChanged, changedWorkspace, FOCUS_REFRESH_INTERVAL } from '../../lib/workspaceEvents';

export { WORKSPACES_CHANGED, notifyWorkspacesChanged, changedWorkspace, type WorkspacesChangedDetail } from '../../lib/workspaceEvents';
export const WORKSPACE_MANIFEST_OPEN = 'cliora:workspace-manifest-open';
export function isBusinessWorkspace(value: unknown): value is BusinessWorkspace {
  return !!value && typeof value === 'object' && typeof (value as BusinessWorkspace).id === 'string' && Array.isArray((value as BusinessWorkspace).repositories);
}
// Per-viewer conveniences: the project, CLI, view mode and checkouts last used come back on the next visit.
const selectedKey = 'cliora:workspace-selected';
const toolKey = 'cliora:workspace-tool';
const pathsKey = 'cliora:workspace-paths';
const viewKey = 'cliora:workspace-view-mode';
type WorkspaceViewMode = 'grid' | 'list';
const GROUP_BAR_THRESHOLD = 12;
/** Repositories render in steps as the page scrolls towards the end of the list. */
const PAGE_STEP = 60;

type RepositoryFilter = 'all' | 'favorites' | 'attention';
/**
 * What the list last showed, for as long as the app runs: the home page unmounts when another page
 * opens, and it returns with the same rows, search and height, so its scroll position still fits.
 * The projects are read again on every visit, and nothing that happens once (revealing, focusing,
 * refreshing a linked project) acts on them before that read has ended.
 */
const memory: { workspaces: BusinessWorkspace[]; query: string; filter: RepositoryFilter; prefixGroup: string; limits: Record<string, number> } = { workspaces: [], query: '', filter: 'all', prefixGroup: '', limits: {} };

/** Derive smart prefix groups (e.g. `demo-common`, `demo-app`, `jobs`) for large multi-repo projects. */
function repositoryPrefixGroups(repositories: WorkspaceRepository[]): { key: string; count: number; match: (name: string) => boolean }[] {
  if (repositories.length < GROUP_BAR_THRESHOLD) return [];
  const segmentsOf = (name: string) => name.toLowerCase().split(/[-_./]+/).filter(Boolean);
  const firstCounts = new Map<string, number>();
  for (const repo of repositories) {
    const first = segmentsOf(repo.name)[0];
    if (first) firstCounts.set(first, (firstCounts.get(first) ?? 0) + 1);
  }
  const bucketCounts = new Map<string, { count: number; prefix: string }>();
  for (const repo of repositories) {
    const segs = segmentsOf(repo.name);
    if (!segs.length) continue;
    const first = segs[0];
    // If one top-level prefix dominates (e.g. `demo-*` > 45%), refine into 2-segment module prefixes.
    const dominant = (firstCounts.get(first) ?? 0) > repositories.length * 0.45 && segs.length >= 2;
    const key = dominant ? `${first}-${segs[1]}` : first;
    const entry = bucketCounts.get(key);
    if (entry) entry.count += 1;
    else bucketCounts.set(key, { count: 1, prefix: key });
  }
  const groups = [...bucketCounts.entries()]
    .filter(([, entry]) => entry.count >= 2)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([key, entry]) => ({
      key,
      count: entry.count,
      match: (name: string) => {
        const segs = segmentsOf(name);
        if (!segs.length) return false;
        const first = segs[0];
        const dominant = (firstCounts.get(first) ?? 0) > repositories.length * 0.45 && segs.length >= 2;
        return (dominant ? `${first}-${segs[1]}` : first) === key;
      },
    }));
  return groups.length >= 2 ? groups : [];
}
const stored = (key: string) => { try { return localStorage.getItem(key) ?? ''; } catch { return ''; } };
const remember = (key: string, value: string) => { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch { /* optional preference */ } };
/** The project shown last, whether or not it still exists. */
export const storedWorkspace = () => stored(selectedKey);
/** Member checkouts read back raw: whether each one still exists is only known beside the project. */
const readPaths = (): Record<string, string> => {
  try {
    const value: unknown = JSON.parse(stored(pathsKey) || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const entries = Object.entries(value as Record<string, unknown>).filter(([key, path]) => key.includes('\u0000') && typeof path === 'string' && !!path);
    return Object.fromEntries(entries) as Record<string, string>;
  } catch { return {}; }
};
const writePaths = (value: Record<string, string>) => {
  remember(pathsKey, Object.keys(value).length ? JSON.stringify(value) : '');
};
const failure = (value: unknown) => formatFailure(value, i18n.t('workspaces.failed'), i18n.t('workspaces.retry'));
/** A worktree choice belongs to one project's member, so A → B → A returns to A's own checkout. */
const placeKey = (workspaceId: string, repositoryId: string) => `${workspaceId}\u0000${repositoryId}`;

/** Worktree choices of one repository: its main checkout first, then attached worktrees. */
export function repositoryPlaces(repository: WorkspaceRepository, mainLabel: string, worktreeLabel: string) {
  const places = new Map<string, { label: string; main: boolean }>();
  for (const location of repository.locations.filter(item => item.available && item.path)) {
    const main = location.worktrees.find(tree => tree.path === location.path);
    places.set(location.path!, { label: main?.branch || mainLabel, main: true });
    for (const tree of location.worktrees) if (tree.path !== location.path) places.set(tree.path, { label: `${tree.branch || tree.name} · ${worktreeLabel}`, main: false });
  }
  return places;
}

/**
 * The folder every repository of a project shares, so rows can drop the long common head. Only a
 * real parent (two or more segments) of two or more repositories qualifies.
 */
export function commonRoot(paths: string[]): string | null {
  if (paths.length < 2) return null;
  const split = (path: string) => path.split(/[\\/]/);
  let shared = split(paths[0]).slice(0, -1);
  for (const path of paths.slice(1)) {
    const parts = split(path);
    let index = 0;
    while (index < shared.length && index < parts.length - 1 && shared[index] === parts[index]) index++;
    shared = shared.slice(0, index);
    if (!shared.length) return null;
  }
  if (shared.filter(Boolean).length < 2) return null;
  const separator = paths[0].includes('\\') && !paths[0].includes('/') ? '\\' : '/';
  return shared.join(separator);
}

export function WorkspaceBrowser({ tools = [], projects = [], heading, launchPreferences, onChooseTarget, taskPlace, hidden = false, onAddDirectory, onWorkspaces, enablePageSearch = false, spotlightProject = null, onSession, onOpenLauncherPrefill, incomingManifest, onManifestConsumed }: {
  tools?: AdapterDescriptor[];
  /** Launch records of the repositories: where a last-used time comes from. */
  projects?: Project[];
  /** Names this list beside the other places to start in. */
  heading?: (count: number) => ReactNode;
  launchPreferences: LaunchPreferences;
  onChooseTarget?: (target: ComposeTarget) => void;
  taskPlace?: string;
  /** Keep the list's state while another list is shown. */
  hidden?: boolean;
  onAddDirectory?: () => void;
  /** The projects as last read, and whether that read has ended. */
  onWorkspaces?: (workspaces: BusinessWorkspace[], settled: boolean) => void;
  enablePageSearch?: boolean;
  spotlightProject?: { id: string; reveal: Reveal } | null;
  incomingManifest?: WorkspaceManifestPreview | null;
  onManifestConsumed?: (preview: WorkspaceManifestPreview) => void;
  onSession?: (id: string) => void;
  onOpenLauncherPrefill?: (prefill: LauncherPrefillRequest) => void;
}) {
  const { t, i18n: { language } } = useTranslation();
  const [workspaces, setWorkspaces] = useState<BusinessWorkspace[]>(() => memory.workspaces);
  const [selectedId, setSelectedId] = useState(() => {
    const saved = stored(selectedKey);
    return !workspaces.length || workspaces.some(item => item.id === saved) ? saved : workspaces[0].id;
  });
  const [query, setQuery] = useState(() => memory.query);
  const searchField = useRef<HTMLInputElement>(null);
  const sessionsAt = useSessionsByDirectory();
  // Typing stays responsive while hundreds of rows are filtered behind it.
  const deferredQuery = useDeferredValue(query);
  const instance = useId();
  const loadedAt = useRef(0);
  const [filter, setFilter] = useState<RepositoryFilter>(() => memory.filter);
  const [prefixGroup, setPrefixGroup] = useState(() => memory.prefixGroup);
  const [limits, setLimits] = useState(() => memory.limits);
  useEffect(() => { Object.assign(memory, { workspaces, query, filter, prefixGroup, limits }); }, [workspaces, query, filter, prefixGroup, limits]);
  /** The first read of this visit has ended; until then the projects are those of the last one. */
  const [settled, setSettled] = useState(!nativeAvailable);
  useEffect(() => { onWorkspaces?.(workspaces, settled); }, [workspaces, settled]);
  const [viewPref, setViewPref] = useState<WorkspaceViewMode | ''>(() => {
    const saved = stored(viewKey);
    return saved === 'grid' || saved === 'list' ? saved : '';
  });
  const listRef = useRef<HTMLDivElement>(null);
  const [toolId, setToolId] = useState(() => stored(toolKey));
  const [launching, setLaunching] = useState('');
  const [launchEnv, setLaunchEnv] = useState<LaunchEnvironmentSelection>(emptyEnvironmentSelection);
  const [skippedEnvKeys, setSkippedEnvKeys] = useState<string[]>([]);
  // Keyed per project and repository: switching projects leaves every member's own choice alone,
  // and the remembered map survives this page (validity is re-checked beside each project below).
  const [paths, setPaths] = useState<Record<string, string>>(readPaths);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [editName, setEditName] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [candidates, setCandidates] = useState<WorkspaceCandidate[] | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [partial, setPartial] = useState(false);
  const [scanQuery, setScanQuery] = useState('');
  const [preview, setPreview] = useState<WorkspaceManifestPreview | null>(null);
  /** The member a v2 handoff came from; cleared as soon as this page has continued (or dropped) it. */
  const [sourceIntent, setSourceIntent] = useState<{ workspaceId: string; repositoryId: string; reveal: Reveal } | null>(null);
  const startReveal = useReveal();
  const toasts = useToastContext();
  const clearSearch = () => { setQuery(''); setFilter('all'); setPrefixGroup(''); };
  const [scanBusy, setScanBusy] = useState(false);
  useEffect(() => {
    if (!incomingManifest) return;
    // Handoff is one-shot: the parent intent is consumed before anything can be replayed, so a
    // cancelled preview or a later visit never reopens the same (possibly stale) file.
    onManifestConsumed?.(incomingManifest);
    const source = incomingManifest.sourceRepositoryId;
    if (source && incomingManifest.attached && !incomingManifest.conflict) {
      // This project is already linked with exactly this content: continue the source member
      // instead of asking the user to confirm the same file again.
      setSelectedId(incomingManifest.manifest.workspaceId);
      clearSearch();
      setSourceIntent({ workspaceId: incomingManifest.manifest.workspaceId, repositoryId: source, reveal: startReveal() });
      return;
    }
    setPreview(incomingManifest);
  }, [incomingManifest, onManifestConsumed]);
  const scanId = useRef<string | null>(null);
  const mounted = useRef(true);
  const sequence = useRef(0);
  const current = workspaces.find(item => item.id === selectedId) ?? null;
  const currentId = current?.id;
  const manifestPath = current?.manifestPath;
  const linkedId = useRef<string | undefined>(undefined);
  linkedId.current = manifestPath ? currentId : undefined;
  const enabledTools = tools.filter(tool => tool.launch?.state !== 'unsupported' && tool.launch?.state !== 'planned');
  const launchTool = enabledTools.find(tool => tool.id === toolId)?.id ?? enabledTools[0]?.id ?? '';
  const launchDescriptor = enabledTools.find(tool => tool.id === launchTool);
  const { settings: launchSettings } = launchPreferences;
  const yolo = preferredLaunchMode(launchSettings, 'project', preferredYoloAvailable(launchDescriptor, launchSettings)) === 'yolo';
  const resumeMode = preferredLaunchMode(launchSettings, 'project', preferredYoloAvailable(launchDescriptor, launchSettings, { resume: true }));
  const resumeLabel = t(resumeMode === 'yolo' ? 'home.launcher.resumeLatestYolo' : 'workspaces.resumeLatest');
  const reload = useCallback(async (refreshSource = false) => {
    if (!nativeAvailable) return;
    const seq = ++sequence.current;
    setLoading(true);
    try {
      // A background source refresh that cannot run now (for example another window holds the
      // manifest) keeps the last list; the project shows its own source status when it matters.
      if (refreshSource && linkedId.current) await native.refreshWorkspaceManifest(linkedId.current).catch(() => undefined);
      const result = await native.listBusinessWorkspaces();
      if (!mounted.current || seq !== sequence.current) return;
      const rows = Array.isArray(result) ? result : [];
      setWorkspaces(rows);
      const savedId = stored(selectedKey);
      setSelectedId(previous => rows.some(item => item.id === previous) ? previous : rows.find(item => item.id === savedId)?.id ?? rows[0]?.id ?? '');
      setLoadError('');
      loadedAt.current = Date.now();
    } catch (value) { if (mounted.current && seq === sequence.current) setLoadError(failure(value)); }
    finally { if (mounted.current && seq === sequence.current) { setLoading(false); setSettled(true); } }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void reload();
    const changed = (event: Event) => {
      const detail = changedWorkspace(event);
      if (detail.source === instance) return;
      const workspace = detail.workspace;
      if (workspace) setWorkspaces(previous => previous.some(item => item.id === workspace.id) ? previous.map(item => item.id === workspace.id ? workspace : item) : previous);
      else void reload();
    };
    const focused = () => { if (Date.now() - loadedAt.current >= FOCUS_REFRESH_INTERVAL) void reload(true); };
    window.addEventListener(WORKSPACES_CHANGED, changed);
    window.addEventListener('focus', focused);
    return () => { mounted.current = false; sequence.current++; window.removeEventListener(WORKSPACES_CHANGED, changed); window.removeEventListener('focus', focused); if (scanId.current) void native.cancelWorkspaceScan(scanId.current); };
  }, [reload, instance]);
  useEffect(() => { if (workspaces.length) remember(selectedKey, selectedId); }, [selectedId, workspaces.length]);
  // The stored map follows every choice and every successful deletion, so a removed project never
  // leaves its keys behind; a checkout that vanished meanwhile is ignored by its own row instead.
  useEffect(() => { writePaths(paths); }, [paths]);
  const hasViewedProject = useRef(false);
  useEffect(() => {
    if (!currentId || !nativeAvailable || !settled) return;
    // The initial listing just probed every checkout. Only a linked project also needs its
    // source file read. Later project switches still recheck directories that may have moved.
    const initialLocal = !hasViewedProject.current && !manifestPath;
    hasViewedProject.current = true;
    if (initialLocal) return;
    let live = true;
    void native.refreshWorkspaceManifest(currentId).then(value => {
      if (live && value) setWorkspaces(previous => previous.map(item => item.id === value.id ? value : item));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [currentId, manifestPath, settled]);
  useEffect(() => {
    const receive = (event: Event) => {
      const path = (event as CustomEvent<string>).detail;
      if (typeof path !== 'string') return;
      void native.previewWorkspaceManifest(path).then(value => { if (mounted.current) setPreview(value); }).catch(value => { if (mounted.current) setError(failure(value)); });
    };
    window.addEventListener(WORKSPACE_MANIFEST_OPEN, receive);
    return () => window.removeEventListener(WORKSPACE_MANIFEST_OPEN, receive);
  }, []);

  async function operate(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const value = await action();
      if (!mounted.current) return;
      // An operation that returns its project updates only that project; listing would
      // re-probe every repository of every project.
      if (isBusinessWorkspace(value)) {
        setWorkspaces(previous => previous.map(item => item.id === value.id ? value : item));
        notifyWorkspacesChanged({ source: instance, workspace: value });
      } else { await reload(); notifyWorkspacesChanged({ source: instance }); }
    }
    catch (value) { if (mounted.current) { await reload(); setError(failure(value)); notifyWorkspacesChanged({ source: instance }); } }
    finally { if (mounted.current) setBusy(false); }
  }
  async function chooseManifest() {
    try {
      const path = await open({ multiple: false, filters: [{ name: 'Project workspace', extensions: ['json'] }] });
      if (typeof path === 'string') setPreview(await native.previewWorkspaceManifest(path));
    } catch (value) { setError(failure(value)); }
  }
  async function publish() {
    if (!current) return;
    try {
      const path = await save({ defaultPath: `${current.name}.dev-workspace.json`, filters: [{ name: 'Project workspace', extensions: ['json'] }] });
      if (path) await operate(async () => { await native.exportWorkspaceManifest(current.id, path, current.revision); setNotice(t('workspaces.publishHint')); });
    } catch (value) { setError(failure(value)); }
  }
  async function openInTwiglane(repository: WorkspaceRepository) {
    if (!current?.manifestPath || busy) return;
    setError(''); setNotice('');
    // v2 names the member this row stands for: Twiglane continues that repository, not a guess
    // made from the project name.
    const url = `twiglane://workspace?v=2&file=${encodeURIComponent(current.manifestPath)}&repository=${encodeURIComponent(repository.id)}`;
    try { await native.openExternalUrl(url); }
    catch (value) { if (mounted.current) setError(failure(value)); }
  }
  async function discover(recursive: boolean) {
    if (!current || busy || scanBusy) return;
    let operationId: string | null = null;
    try {
      const chosen = await open({ directory: true, multiple: !recursive, title: t(recursive ? 'workspaces.scanRoot' : 'workspaces.selectRepos') });
      if (!chosen || !mounted.current) return;
      const roots = Array.isArray(chosen) ? chosen : [chosen];
      operationId = crypto.randomUUID();
      scanId.current = operationId;
      setCandidates([]); setChecked(new Set()); setPartial(false); setScanQuery(''); setScanBusy(true); setError('');
      const result = await native.scanWorkspaceRepositories(roots, operationId, recursive);
      if (!mounted.current || scanId.current !== operationId) return;
      setCandidates(result.candidates); setPartial(result.partial || result.cancelled);
      setChecked(new Set(result.candidates.filter(item => item.kind === 'repository').map(item => item.path)));
    } catch (value) { if (mounted.current && (!operationId || scanId.current === operationId)) setError(failure(value)); }
    finally {
      if (operationId && scanId.current === operationId) {
        scanId.current = null;
        if (mounted.current) setScanBusy(false);
      }
    }
  }
  function closeScan() {
    if (scanId.current) void native.cancelWorkspaceScan(scanId.current);
    scanId.current = null;
    setCandidates(null);
    setChecked(new Set());
    setScanQuery('');
    setScanBusy(false);
  }
  async function relink(repository: WorkspaceRepository) {
    if (!current) return;
    try {
      const path = await open({ directory: true, multiple: false, title: t('workspaces.relink') });
      if (typeof path === 'string') {
        const reveal = startReveal();
        await operate(() => native.relinkWorkspaceRepository(current.id, repository.id, path, current.revision));
        if (mounted.current) returnFocus(reveal, repository.id);
      }
    } catch (value) { setError(failure(value)); }
  }
  /** Creating or renaming updates the project list in the same render that selects it, so the header
   *  (and the trigger the dialog returns focus to) is never rebuilt with a missing current project. */
  async function saveProject() {
    const name = (editName ?? '').trim();
    if (!name) return;
    const target = renaming ? current : null;
    let saved = false;
    const reveal = startReveal();
    await operate(async () => {
      const value = target ? await native.renameBusinessWorkspace(target.id, name, target.revision) : await native.createBusinessWorkspace(name);
      setWorkspaces(previous => previous.some(item => item.id === value.id) ? previous.map(item => item.id === value.id ? value : item) : [...previous, value]);
      setSelectedId(value.id);
      setEditName(null);
      saved = true;
      return value;
    });
    // A first project replaces the intro that held the dialog's trigger: the dialog has nothing to
    // return focus to. Only a focus really left on the page moves on, so the usual return stays.
    if (saved && mounted.current) requestAnimationFrame(() => { if (document.activeElement === document.body) returnFocus(reveal, ''); else reveal.end(); });
    else reveal.end();
  }
  async function deleteProject() {
    if (!current || !await confirmAction(t('workspaces.deleteConfirm', { name: current.name }), () => mounted.current, { title: t('workspaces.deleteProject'), confirmLabel: t('workspaces.deleteProject') })) return;
    const id = current.id;
    let deleted = false;
    const reveal = startReveal();
    await operate(async () => { await native.deleteBusinessWorkspace(id); setSelectedId(previous => previous === id ? '' : previous); if (reveal.live()) clearSearch(); deleted = true; });
    // A failed deletion leaves the project, and the choices its members still resolve, in place.
    if (!deleted || !mounted.current) { reveal.end(); return; }
    // The project's own choices leave with it; other projects keep theirs.
    setPaths(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => !key.startsWith(`${id}\u0000`))));
    returnFocus(reveal, '');
  }
  async function remove(repository: WorkspaceRepository) {
    if (!current || !await confirmAction(t('workspaces.removeConfirm', { name: repository.name }), () => mounted.current, { title: t('workspaces.remove'), confirmLabel: t('workspaces.remove') })) return;
    const neighbour = Math.max(0, shown.findIndex(repo => repo.id === repository.id));
    const reveal = startReveal();
    await operate(() => native.removeWorkspaceRepository(current.id, repository.id, current.revision));
    if (mounted.current) returnFocus(reveal, repository.id, neighbour);
  }
  /** A star flips at once; the whole list never waits on (or is disabled by) a favorite. */
  async function toggleFavorite(repository: WorkspaceRepository) {
    if (!current) return;
    const workspaceId = current.id;
    const favorite = !repository.favorite;
    const flip = (value: boolean) => setWorkspaces(previous => previous.map(item => item.id !== workspaceId ? item : { ...item, repositories: item.repositories.map(repo => repo.id === repository.id ? { ...repo, favorite: value } : repo) }));
    flip(favorite);
    try {
      const value = await native.favoriteWorkspaceRepository(workspaceId, repository.id, favorite);
      if (!mounted.current) return;
      if (isBusinessWorkspace(value)) {
        setWorkspaces(previous => previous.map(item => item.id === value.id ? value : item));
        notifyWorkspacesChanged({ source: instance, workspace: value });
      } else { await reload(); notifyWorkspacesChanged({ source: instance }); }
    } catch (value) { if (mounted.current) { flip(!favorite); setError(failure(value)); } }
  }
  async function pick(repository: WorkspaceRepository, options?: { toolOverride?: string; resumeLatest?: boolean }) {
    if (!current) return;
    const { available, path } = placeOf(current.id, repository);
    if (!available || !path) return;
    const chosenTool = options?.toolOverride || launchTool;
    if (!chosenTool) { setError(t('workspaces.chooseTool')); return; }
    if (options?.toolOverride && options.toolOverride !== launchTool) {
      setToolId(options.toolOverride);
      remember(toolKey, options.toolOverride);
    }
    const chosenDescriptor = enabledTools.find(tool => tool.id === chosenTool);
    const selection = { workspaceId: current.id, repositoryId: repository.id, directory: path, projectId: available.projectId, label: `${current.name} / ${repository.name}` };
    setLaunching(repository.id);
    await operate(async () => {
      // Mode follows the user's settings, so a click before they are read waits; unreadable means no YOLO.
      const { settings, unread } = await launchPreferences.ready();
      if (unread) toasts?.showWarning(t('home.launcher.settingsUnreadMode'));
      const preferred = preferredLaunchMode(settings, 'project', preferredYoloAvailable(chosenDescriptor, settings, { resume: options?.resumeLatest }));
      const environment = normalizeEnvironmentSelection(launchEnv);
      const result = await native.launchCli({
        ...selection,
        toolId: chosenTool,
        projectId: available.projectId,
        sessionId: null,
        mode: options?.resumeLatest ? cappedLaunchMode(resumeMode, preferred) : preferred,
        ...(options?.resumeLatest ? { resumeLatest: true } : {}),
        worktreeIntent: 'given',
        ...(environment ? { environment } : {}),
      });
      const skippedKeys = extractSkippedProtectedKeys(result.envSummary);
      setSkippedEnvKeys(skippedKeys);
      const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
      const warnings = [...(result.warnings ?? []), ...(skippedNotice ? [skippedNotice] : [])];
      if (skippedNotice) toasts?.showWarning(skippedNotice);
      if (result.sessionId) onSession?.(result.sessionId);
      else setNotice(t('workspaces.external'));
      if (warnings.length) setNotice(warnings.join('\n'));
    });
    if (mounted.current) setLaunching('');
  }
  const mainCheckoutLabel = t('workspaces.mainCheckout');
  const worktreeKindLabel = t('workspaces.worktreeKind');
  /** The checkout a row works in: the remembered choice only while it still exists locally. */
  function placeOf(workspaceId: string, repository: WorkspaceRepository) {
    const places = repositoryPlaces(repository, mainCheckoutLabel, worktreeKindLabel);
    const remembered = paths[placeKey(workspaceId, repository.id)];
    const chosen = remembered && places.has(remembered) ? remembered : '';
    const available = repository.locations.find(location => location.available && location.path
      && (!chosen || location.path === chosen || location.worktrees.some(tree => tree.path === chosen)));
    return { places, available, remembered, chosen, path: chosen || available?.path || '', fallback: !!remembered && !chosen };
  }
  /**
   * Ends a request on a repository's action. A removed or repaired row must not drop the keyboard onto
   * the page, so without the row its neighbour or the project's own action takes the focus.
   */
  function returnFocus(reveal: Reveal, repositoryId: string, neighbour = 0, block: ScrollLogicalPosition = 'nearest') {
    const attempt = (frames: number) => requestAnimationFrame(() => {
      if (!reveal.live()) return;
      // The row may only now be part of the list, or lie beyond the rows rendered so far.
      const position = latest.current.shown.findIndex(repo => repo.id === repositoryId);
      if (frames && position >= latest.current.limit) { showUpTo(position); attempt(frames - 1); return; }
      reveal.end();
      // Removing a project never pulls focus away from what the project still shows.
      if (!repositoryId && blockRef.current?.contains(document.activeElement) && document.activeElement !== document.body) return;
      const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-repository-id]') ?? []);
      const at = rows.findIndex(row => row.dataset.repositoryId === repositoryId);
      const row = at >= 0 ? rows[at] : rows[Math.min(neighbour, rows.length - 1)];
      const target = row?.querySelector<HTMLElement>('[data-row-primary]:not(:disabled)') ?? blockRef.current?.querySelector<HTMLElement>('[data-project-add]:not(:disabled)') ?? null;
      row?.scrollIntoView({ block, behavior: 'auto' });
      target?.focus({ preventScroll: true });
    });
    attempt(10);
  }
  const allRepositories = current?.repositories ?? [];
  const limit = limits[selectedId] ?? PAGE_STEP;
  /** Renders the list at least up to this row. */
  const showUpTo = (index: number) => setLimits(previous => ({ ...previous, [selectedId]: Math.max(previous[selectedId] ?? PAGE_STEP, Math.ceil((index + 1) / PAGE_STEP) * PAGE_STEP) }));
  const lastUsed = useMemo(() => new Map(projects.flatMap(project => { const stamp = lastOpenedMs(project.lastOpened); return stamp ? [[project.id, stamp] as const] : []; })), [projects]);
  /** The latest launch in any checkout of the repository, or nothing when there is no record. */
  const usedAt = (repo: WorkspaceRepository) => Math.max(0, ...repo.locations.map(location => (location.projectId && lastUsed.get(location.projectId)) || 0));
  const root = useMemo(() => commonRoot(allRepositories.flatMap(repo => repo.locations.filter(location => location.path && !location.targetId).map(location => location.path!))), [allRepositories]);
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const repo of allRepositories) counts.set(repo.name, (counts.get(repo.name) ?? 0) + 1);
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name));
  }, [allRepositories]);
  /** A row's path below the shared folder; nothing when that is just a unique repository's own name. */
  const relativePath = (path: string, name: string) => {
    if (!root || !path.startsWith(root) || !/[\\/]/.test(path.charAt(root.length))) return displayPath(path);
    const rest = path.slice(root.length + 1);
    if (rest !== name) return rest;
    if (!duplicateNames.has(name)) return '';
    const parent = displayPath(root).split(/[\\/]/).filter(Boolean).at(-1);
    return parent ? `${parent}/${rest}` : displayPath(path);
  };
  const isBroken = (repo: WorkspaceRepository) => !repo.locations.some(location => location.available);
  const favoriteCount = allRepositories.filter(repo => repo.favorite).length;
  const brokenCount = allRepositories.filter(isBroken).length;
  const activeFilter = filter === 'favorites' && !favoriteCount ? 'all' : filter === 'attention' && !brokenCount ? 'all' : filter;
  const prefixGroups = useMemo(() => repositoryPrefixGroups(allRepositories), [allRepositories]);
  const activePrefixGroup = prefixGroups.find(group => group.key === prefixGroup) ?? null;
  const viewMode: WorkspaceViewMode = viewPref || 'list';
  const needle = deferredQuery.trim().toLowerCase();
  // Favorites lead, then what was used last; the rest keeps the project's own order. Every word must match the
  // name or a path, so `team api` narrows hundreds of repositories in one step.
  const shown = useMemo(() => {
    const tokens = needle.split(/\s+/).filter(Boolean);
    const matching = allRepositories.filter(repo => {
      if ((activeFilter === 'favorites' && !repo.favorite) || (activeFilter === 'attention' && repo.locations.some(location => location.available))) return false;
      if (activePrefixGroup && !activePrefixGroup.match(repo.name)) return false;
      if (!tokens.length) return true;
      const text = `${repo.name} ${repo.locations.map(location => location.path).join(' ')}`.toLowerCase();
      return tokens.every(token => text.includes(token));
    });
    return matching.sort((a, b) => Number(b.favorite) - Number(a.favorite) || usedAt(b) - usedAt(a));
  }, [allRepositories, activeFilter, activePrefixGroup, needle, lastUsed]);
  const filtered = !!needle || activeFilter !== 'all' || !!activePrefixGroup;
  function clearFilters() {
    setQuery('');
    setFilter('all');
    setPrefixGroup('');
    searchField.current?.focus({ preventScroll: true });
  }
  const hiddenCount = Math.max(0, shown.length - limit);
  const latest = useRef({ shown, limit });
  latest.current = { shown, limit };
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const more = moreRef.current;
    if (!more || !hiddenCount) return;
    // The page scrolls, not the list, so its scroller is what the end of the list comes close to.
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) showUpTo(limit); }, { root: more.closest('main'), rootMargin: '0px 0px 600px' });
    observer.observe(more);
    return () => observer.disconnect();
  }, [selectedId, limit, hiddenCount, viewMode]);
  const visibleCandidates = (candidates ?? []).filter(item => `${item.name} ${item.path}`.toLowerCase().includes(scanQuery.trim().toLowerCase()));
  const addable = (candidates ?? []).filter(item => item.kind === 'repository');
  const kindTone = { repository: 'success', directory: 'neutral', duplicate: 'neutral', unavailable: 'danger' } as const;
  const kindLabel = { repository: 'workspaces.kindRepository', directory: 'workspaces.kindDirectory', duplicate: 'workspaces.kindDuplicate', unavailable: 'workspaces.kindUnavailable' } as const;
  const startCreate = () => { setRenaming(false); setEditName(''); };
  function moveFocus(event: KeyboardEvent<HTMLElement>, fromSearch = false) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    // Search narrowed to one ready repository: Enter starts it, so "type, Enter" is the whole trip.
    if (fromSearch && event.key === 'Enter' && !event.repeat && event.target === searchField.current && !event.shiftKey && needle && needle === query.trim().toLowerCase() && shown.length === 1 && !isBroken(shown[0]) && launchTool && !busy) {
      event.preventDefault();
      void pick(shown[0]);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-row-primary]:not(:disabled)') ?? []);
    if (!buttons.length) return;
    if (fromSearch) { if (event.key === 'ArrowDown') { event.preventDefault(); buttons[0].focus(); } return; }
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    if (at === 0 && event.key === 'ArrowUp') {
      searchField.current?.focus();
      return;
    }
    buttons[Math.max(0, Math.min(buttons.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))].focus();
  }
  const blockRef = useRef<HTMLElement>(null);
  /** The search is empty and the rows answer to that, not to one that was just cleared. */
  const unfiltered = !query && !deferredQuery && filter === 'all' && !prefixGroup;
  // Requests follow the rule in ../home/reveal.ts: the search left behind goes on arrival, the rest
  // waits for the read of this visit and for a running write, which disables the row's action.
  useLayoutEffect(() => { if (spotlightProject?.reveal.live()) clearSearch(); }, [spotlightProject]);
  useLayoutEffect(() => {
    if (!spotlightProject?.reveal.live() || busy || loading || !settled || !unfiltered) return;
    const { id, reveal } = spotlightProject;
    const launchedHere = (repo: WorkspaceRepository) => repo.locations.some(location => location.projectId === id);
    const workspace = workspaces.find(item => item.repositories.some(launchedHere));
    if (workspace && selectedId !== workspace.id) { setSelectedId(workspace.id); return; }
    const repository = workspace?.repositories.find(launchedHere);
    if (repository) returnFocus(reveal, repository.id, 0, 'center');
    // No project lists it any more: the projects are as close as it gets.
    else reveal.complete(() => blockRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' }));
  }, [spotlightProject, workspaces, selectedId, unfiltered, busy, loading, settled]);

  // A v2 handoff continues the sender's own member: this page selects that project and lands on the
  // member row. It never picks another repository and never launches or writes anything on its own.
  useEffect(() => {
    if (!sourceIntent?.reveal.live() || busy || loading || !settled || !unfiltered) return;
    const { workspaceId, repositoryId, reveal } = sourceIntent;
    if (selectedId !== workspaceId && workspaces.some(item => item.id === workspaceId)) { setSelectedId(workspaceId); return; }
    const repository = workspaces.find(item => item.id === workspaceId)?.repositories.find(item => item.id === repositoryId);
    setSourceIntent(null);
    if (!repository) {
      // The local copy no longer carries that member; nothing else is opened in its place.
      reveal.end();
      if (!loadError) setError(t('workspaces.sourceStale'));
      return;
    }
    // A member without a usable directory stays here as the repair context: its row explains why
    // and its primary action is the relink entry the user needs.
    if (!repository.locations.some(location => location.available)) setNotice(`${repository.name} · ${t('workspaces.unavailable')} · ${t('workspaces.relink')}`);
    returnFocus(reveal, repository.id);
  }, [sourceIntent, workspaces, selectedId, unfiltered, busy, loading, settled, loadError, t]);

  const launchLabel = t('workspaces.launch');
  const launchShort = t('workspaces.launchShort');
  const favoriteLabel = t('workspaces.favorite');
  const unfavoriteLabel = t('workspaces.unfavorite');
  const worktreeLabel = t('workspaces.worktree');
  const projectMenu = <RowMenu label={t('workspaces.projectActions')}>
    {current && <button type="button" role="menuitem" disabled={busy || scanBusy} onClick={() => void discover(true)}>{t('workspaces.discover')}</button>}
    <button type="button" role="menuitem" disabled={busy} onClick={startCreate}>{t('workspaces.create')}</button>
    {current && <button type="button" role="menuitem" disabled={busy} onClick={() => { setRenaming(true); setEditName(current.name); }}>{t('workspaces.rename')}</button>}
    <button type="button" role="menuitem" disabled={busy} onClick={() => void chooseManifest()}>{t('workspaces.openManifest')}</button>
    {onAddDirectory && <button type="button" role="menuitem" disabled={busy} onClick={onAddDirectory}>{t('home.repos.addDirectory')}</button>}
    {current && !current.manifestPath && <button type="button" role="menuitem" disabled={busy} onClick={() => void publish()}>{t('workspaces.publish')}</button>}
    <button type="button" role="menuitem" disabled={busy || loading} onClick={() => void reload(true)}>{t('workspaces.refresh')}</button>
    {current && <button type="button" role="menuitem" data-danger="true" disabled={busy} onClick={() => void deleteProject()}>{t('workspaces.deleteProject')}</button>}
  </RowMenu>;
  return <section ref={blockRef} aria-label={t('workspaces.title')} data-business-workspaces>
    {/* The dialogs below stay outside: a project link may open one while another list is shown. */}
    <div className={rowStyles.block} hidden={hidden}>
    {workspaces.length > 0 && current ? <>
      <div className={rowStyles.head}>
        {heading ? heading(allRepositories.length) : <h2 className={rowStyles.source} data-current>{t('workspaces.title')}</h2>}
        <FilterSelect variant="quiet" className={rowStyles.quiet} disabled={busy || scanBusy || candidates !== null} label={t('workspaces.select')} triggerDetail={false} title={[`${current.name} · ${t(current.manifestPath ? 'workspaces.linked' : 'workspaces.local')}`, root && t('workspaces.rootHint', { path: displayPath(root) })].filter(Boolean).join('\n')} value={selectedId} options={workspaces.map(item => ({ value: item.id, label: item.name, detail: t('workspaces.repositories', { count: item.repositories.length }) }))} onChange={id => { setSelectedId(id); setQuery(''); setFilter('all'); setPrefixGroup(''); }} />
        {current.manifestPath && <span className={styles.linked} title={`${current.manifestPath} · ${t('workspaces.version', { revision: current.manifestRevision })}`}><Icon name="link" size={13} /><span className="sr-only">{t('workspaces.linked')}</span></span>}
        {yolo && <span className={rowStyles.mode} data-launch-default="yolo" title={t('home.tools.launchYolo')}>{t('home.launcher.yoloDefault')}</span>}
        <div className={rowStyles.headActions}>
          {allRepositories.length > 0 && <>
            <div className={rowStyles.search} onKeyDown={event => moveFocus(event, true)}><SearchField size="sm" inputRef={searchField} label={t('workspaces.search')} pageSearch={enablePageSearch} value={query} onChange={setQuery} placeholder={t('home.repos.search')} /></div>
            <SessionEnvPicker variant="quiet" className={rowStyles.env} value={launchEnv} onChange={(next) => { setLaunchEnv(next); setSkippedEnvKeys([]); }} context={current ? { workspaceId: current.id } : null} skippedProtectedKeys={skippedEnvKeys} disabled={busy} />
            {enabledTools.length > 0 && <FilterSelect variant="quiet" className={rowStyles.quiet} label={t('workspaces.tool')} title={`${t('workspaces.tool')} · ${launchDescriptor?.name ?? ''}`} value={launchTool} options={enabledTools.map(tool => ({ value: tool.id, label: tool.name, icon: <ToolIcon toolId={tool.id} size={16} /> }))} onChange={id => { setToolId(id); remember(toolKey, id); }} />}
            {allRepositories.length >= 4 && <Segmented size="sm" label={t('workspaces.viewMode')} value={viewMode} onChange={mode => { setViewPref(mode); remember(viewKey, mode); }} options={[
              { value: 'list', label: <Icon name="list" size={14} />, ariaLabel: t('workspaces.viewList'), title: t('workspaces.viewList') },
              { value: 'grid', label: <Icon name="grid" size={14} />, ariaLabel: t('workspaces.viewGrid'), title: t('workspaces.viewGrid') },
            ]} />}
          </>}
          <Button size="sm" variant="ghost" data-project-add disabled={busy || scanBusy} icon={<Icon name="plus" size={14} />} onClick={() => void discover(false)}>{t('workspaces.add')}</Button>
          {projectMenu}
        </div>
      </div>
      {(error || loadError) && <div className={styles.error} role="alert"><Icon name="alert" size={14} /><span>{error || loadError}</span><Button size="sm" variant="ghost" onClick={() => void reload(true)}>{t('workspaces.retry')}</Button><button type="button" className={styles.dismiss} aria-label={t('workspaces.dismiss')} title={t('workspaces.dismiss')} onClick={() => { setError(''); setLoadError(''); }}><Icon name="close" size={13} /></button></div>}
      {current.error && <div className={styles.warning} role="alert"><Icon name="alert" size={14} /><span>{t('workspaces.sourceStale')} {current.error}</span></div>}
      {notice && <p className={styles.notice} role="status"><span>{notice}</span><button type="button" className={styles.dismiss} aria-label={t('workspaces.dismiss')} title={t('workspaces.dismiss')} onClick={() => setNotice('')}><Icon name="close" size={13} /></button></p>}
      {allRepositories.length > 0 ? <>
        {(prefixGroups.length > 0 || favoriteCount > 0 || brokenCount > 0 || filtered) && <div className={rowStyles.chips}>
          {prefixGroups.length > 0 && <div className={styles.groups} role="group" aria-label={t('workspaces.groupFilter')}>
            <FilterChip size="sm" className={rowStyles.chip} active={!activePrefixGroup} onClick={() => setPrefixGroup('')}>{t('workspaces.groupAll')}</FilterChip>
            {prefixGroups.map(group => <FilterChip size="sm" key={group.key} className={rowStyles.chip} active={activePrefixGroup?.key === group.key} title={t('workspaces.repositories', { count: group.count })} onClick={() => setPrefixGroup(activePrefixGroup?.key === group.key ? '' : group.key)}>{group.key}</FilterChip>)}
          </div>}
          {favoriteCount > 0 && <FilterChip size="sm" className={rowStyles.chip} active={activeFilter === 'favorites'} icon={<Icon name="star" size={12} />} onClick={() => setFilter(activeFilter === 'favorites' ? 'all' : 'favorites')}>{t('workspaces.filterFavorites', { count: favoriteCount })}</FilterChip>}
          {brokenCount > 0 && <FilterChip size="sm" className={rowStyles.chip} active={activeFilter === 'attention'} title={t('workspaces.attentionHint', { count: brokenCount })} icon={<span className={rowStyles.dot} aria-hidden="true" />} onClick={() => setFilter(activeFilter === 'attention' ? 'all' : 'attention')}>{t('workspaces.filterAttention', { count: brokenCount })}</FilterChip>}
          {filtered && <div className={rowStyles.chipNote}>
            <span role="status">{t('workspaces.matchCount', { shown: shown.length, total: allRepositories.length })}</span>
            {shown.length > 0 && <Button size="sm" variant="ghost" onClick={clearFilters}>{t('workspaces.clearFilters')}</Button>}
          </div>}
        </div>}
        {shown.length > 0 ? <><div className={rowStyles.list} data-view={viewMode} ref={listRef} aria-label={t('workspaces.previewRepositories')} onKeyDown={event => moveFocus(event)}>
          {shown.slice(0, limit).map(repo => {
            const { places, available, remembered, path: selectedPath, fallback } = placeOf(current.id, repo);
            const broken = !available;
            const missing = repo.locations[0];
            const shownPath = broken ? (missing?.path ? relativePath(missing.path, repo.name) : '') : relativePath(selectedPath, repo.name);
            const currentBranch = !broken ? available?.worktrees.find(tree => tree.path === selectedPath)?.branch : null;
            // The path tells same-named repositories apart; for any other row it is in the tooltip. A missing or
            // replaced checkout explains itself on a line of its own.
            const twin = !broken && !fallback && duplicateNames.has(repo.name);
            const used = usedAt(repo);
            const fullPath = broken ? missing?.path : selectedPath;
            const live = !broken && sessionsAt(selectedPath);
            const composing = taskPlace === repositoryValue(current.id, repo.id);
            const startWorktree = () => onOpenLauncherPrefill?.({
              directory: selectedPath,
              selection: {
                workspaceId: current.id, repositoryId: repo.id, directory: selectedPath,
                projectId: available?.projectId ?? null, label: `${current.name} / ${repo.name}`,
              },
              toolId: launchTool || undefined, place: 'worktree', environment: launchEnv,
            });
            return <article key={repo.id} className={rowStyles.item} data-repository-id={repo.id} data-unavailable={broken || undefined} data-favorite={repo.favorite || undefined}>
              <div className={rowStyles.row}>
                <span className={rowStyles.lead} data-favorite={repo.favorite || undefined} aria-hidden="true"><Icon name={repo.favorite ? 'star' : composing ? 'folderOpen' : 'folder'} size={17} /></span>
                <span className={rowStyles.name}><RepoName name={repo.name} path={fullPath} query={needle} current={composing} onChoose={onChooseTarget && !broken && selectedPath && canCompose(launchDescriptor) ? () => onChooseTarget({ place: repositoryValue(current.id, repo.id), tool: launchTool, checkout: selectedPath }) : undefined} />{twin && shownPath && <span className={rowStyles.twin} title={displayPath(selectedPath)}>{shownPath}</span>}{available?.kind === 'legacy' && <Badge>{t('workspaces.legacy')}</Badge>}</span>
                <span className={rowStyles.place}>
                  {places.size > 1
                    ? <span className={rowStyles.branch}><Icon name="branch" size={12} /><select className={rowStyles.picker} aria-label={`${repo.name} ${worktreeLabel}`} title={displayPath(selectedPath)} value={selectedPath} onChange={event => setPaths(previous => ({ ...previous, [placeKey(current.id, repo.id)]: event.target.value }))}>{[...places].map(([path, place]) => <option key={path} value={path}>{place.label}</option>)}</select></span>
                    : currentBranch && <span className={rowStyles.branch} title={currentBranch}><Icon name="branch" size={12} /><span>{currentBranch}</span></span>}
                </span>
                {live && onSession ? <RepoSessions name={repo.name} items={live} onOpen={onSession} />
                  : used > 0 && <time className={rowStyles.used} dateTime={new Date(used).toISOString()} title={t('workspaces.lastUsed', { when: new Date(used).toLocaleString(language) })}>{relativeTime(used, language, 'narrow')}</time>}
                {(broken || fallback) && <span className={rowStyles.reason} title={broken ? [missing?.path && displayPath(missing.path), t('workspaces.unavailable'), missing?.reason].filter(Boolean).join(' · ') : displayPath(selectedPath)}>
                  {broken ? <><em>{t('workspaces.unavailable')}{missing?.reason ? ` · ${missing.reason}` : ''}</em>{missing?.path ? <span>{shownPath || displayPath(missing.path)}</span> : <span>{t('workspaces.invalid')}</span>}</>
                    : <>{shownPath && <span>{shownPath}</span>}{places.size > 1
                      // Only a row that shows the picker may promise that choosing replaces the fallback.
                      ? <em className={rowStyles.fallback} title={t('workspaces.worktreeFallbackHint', { path: displayPath(remembered ?? '') })}>{t('workspaces.worktreeFallback')}</em>
                      : <em className={rowStyles.fallback} title={t('workspaces.worktreeFallbackHintSingle', { path: displayPath(remembered ?? '') })}>{t('workspaces.worktreeFallbackSingle', { path: displayPath(selectedPath) })}</em>}</>}
                </span>}
                <span className={rowStyles.overlay}>
                <span className={rowStyles.rowActions}>
                  <IconButton size="sm" className={rowStyles.favorite} aria-label={repo.favorite ? unfavoriteLabel : favoriteLabel} title={repo.favorite ? unfavoriteLabel : favoriteLabel} aria-pressed={repo.favorite} icon={<Icon name="star" size={14} />} onClick={() => void toggleFavorite(repo)} />
                {!broken && onOpenLauncherPrefill && selectedPath && (
                  <IconButton
                    size="sm"
                    className={rowStyles.extra}
                    data-workspace-worktree-launch={repo.id}
                    disabled={busy}
                    aria-label={t('workspaces.newWorktreeThread')}
                    title={t('workspaces.newWorktreeThreadHint', { name: repo.name })}
                    icon={<Icon name="gitWorktree" size={13} />}
                    onClick={startWorktree}
                  />
                )}
                {!broken && launchDescriptor?.resumeLatestAvailable && (
                  <IconButton
                    size="sm"
                    className={rowStyles.extra}
                    disabled={busy || !launchTool}
                    aria-label={resumeLabel}
                    title={resumeMode === 'yolo' ? resumeLabel : t('workspaces.resumeLatestHint', { name: repo.name })}
                    icon={<Icon name="clock" size={13} />}
                    onClick={() => void pick(repo, { resumeLatest: true })}
                  />
                )}
                <RowMenu label={t('workspaces.repoActions', { name: repo.name })}>{() => <>
                  <button type="button" role="menuitem" onClick={() => void toggleFavorite(repo)}>{repo.favorite ? unfavoriteLabel : favoriteLabel}</button>
                  {!broken && onOpenLauncherPrefill && selectedPath && <button type="button" role="menuitem" disabled={busy} onClick={startWorktree}>{t('workspaces.newWorktreeThread')}</button>}
                  {!broken && launchDescriptor?.resumeLatestAvailable && <button type="button" role="menuitem" disabled={busy || !launchTool} onClick={() => void pick(repo, { resumeLatest: true })}>{resumeLabel}</button>}
                  {!broken && <button type="button" role="menuitem" disabled={busy} onClick={() => void relink(repo)}>{t('workspaces.relink')}</button>}
                  {current.manifestPath && !broken && <button type="button" role="menuitem" disabled={busy} onClick={() => void openInTwiglane(repo)}>{t('workspaces.openInTwiglane')}</button>}
                  <button type="button" role="menuitem" data-danger="true" disabled={busy} onClick={() => void remove(repo)}>{t('workspaces.remove')}</button>
                </>}</RowMenu>
              </span>
              <span className={rowStyles.primary}>
                {broken
                  ? <Button size="sm" data-row-primary disabled={busy} icon={<Icon name="link" size={13} />} onClick={() => void relink(repo)}>{t('workspaces.relink')}</Button>
                  : enabledTools.length > 1
                    ? <SplitButton
                        size="sm"
                        variant="secondary"
                        data-row-primary
                        loading={launching === repo.id}
                        disabled={busy || !launchTool}
                        aria-label={launchLabel}
                        title={launchTool ? launchLabel : t('workspaces.chooseTool')}
                        icon={<Icon name="play" size={12} />}
                        menuLabel={t('workspaces.launchMenu', { name: repo.name })}
                        menuDisabled={busy}
                        menu={enabledTools.map(tool => <button key={tool.id} type="button" role="menuitem" aria-current={tool.id === launchTool || undefined} onClick={() => void pick(repo, { toolOverride: tool.id })}><ToolIcon toolId={tool.id} size={15} /><span>{tool.name}</span>{tool.id === launchTool && <small className={rowStyles.currentTool}>{t('home.launcher.currentTool')}</small>}</button>)}
                        onClick={() => void pick(repo)}
                      ><span className={rowStyles.launchLabel}>{launchShort}</span></SplitButton>
                    : <Button size="sm" data-row-primary loading={launching === repo.id} disabled={busy || !launchTool} aria-label={launchLabel} title={launchTool ? launchLabel : t('workspaces.chooseTool')} icon={<Icon name="play" size={12} />} onClick={() => void pick(repo)}><span className={rowStyles.launchLabel}>{launchShort}</span></Button>}
              </span>
                </span>
              </div>
            </article>;
          })}
        </div>
        {hiddenCount > 0 && <div ref={moreRef} className={rowStyles.more}><Button size="sm" variant="ghost" icon={<Icon name="chevronDown" size={14} />} onClick={() => showUpTo(limit)}>{t('home.launcher.showMore', { count: hiddenCount })}</Button></div>}
        </> : <StatePanel state="no-results" layout="inline" title={t('workspaces.noMatches')} action={<Button size="sm" variant="ghost" onClick={clearFilters}>{t('workspaces.clearFilters')}</Button>} />}
      </> : <StatePanel state="empty" layout="inline" icon="folder" title={t('workspaces.emptyRepos')} detail={t('workspaces.emptyReposAction')} action={<Button size="sm" variant="ghost" icon={<Icon name="search" size={13} />} disabled={busy || scanBusy} onClick={() => void discover(true)}>{t('workspaces.discover')}</Button>} />}
    </> : loadError
      ? <StatePanel state="error" layout="inline" title={t('workspaces.loadFailed')} detail={loadError} action={<Button size="sm" loading={loading} onClick={() => void reload(true)}>{t('workspaces.retry')}</Button>} />
      : !settled && storedWorkspace() ? <>
        <div className={rowStyles.head}>{heading?.(0)}</div>
        <SkeletonList count={6} />
      </>
      : <div className={styles.introBar} data-empty-workspace>
      <span className={styles.introIcon} aria-hidden="true"><Icon name="package" size={15} /></span>
      <div className={styles.introCopy}>
        <strong>{loading ? t('workspaces.loading') : t('workspaces.title')}</strong>
        <span>{t('workspaces.empty')}</span>
      </div>
      {!loading && <div className={styles.headerActions}>
        <Button size="sm" variant="ghost" data-project-add disabled={busy} icon={<Icon name="plus" size={14} />} onClick={startCreate}>{t('workspaces.create')}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void chooseManifest()}>{t('workspaces.openManifest')}</Button>
      </div>}
    </div>}
    </div>
    <GuideDialog open={editName !== null} title={t(renaming ? 'workspaces.rename' : 'workspaces.create')} hint={t(renaming ? 'workspaces.renameHint' : 'workspaces.createHint')} closeDisabled={busy} onClose={() => setEditName(null)}>
      <form className={styles.form} onSubmit={event => { event.preventDefault(); void saveProject(); }}>
        <label>{t('workspaces.name')}<input autoFocus value={editName ?? ''} onChange={event => setEditName(event.target.value)} maxLength={160} /></label>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className="dialog-footer"><Button variant="ghost" disabled={busy} onClick={() => setEditName(null)}>{t('workspaces.cancel')}</Button><Button type="submit" variant="primary" loading={busy} disabled={!editName?.trim()}>{t('workspaces.save')}</Button></div>
      </form>
    </GuideDialog>
    <GuideDialog open={candidates !== null} title={t('workspaces.scanTitle')} hint={t('workspaces.scanHint')} wide closeDisabled={busy} onClose={closeScan}>
      <div className={styles.form}>
        {scanBusy && <div className={styles.scanning} role="status"><span className={styles.spinner} aria-hidden="true" /><span>{t('workspaces.scanning')}</span><Button size="sm" onClick={() => scanId.current && void native.cancelWorkspaceScan(scanId.current)}>{t('workspaces.stop')}</Button></div>}
        {partial && <p className={styles.warning} role="status">{t('workspaces.partial')}</p>}
        {!scanBusy && candidates && candidates.length > 0 && <div className={styles.scanBar}>
          <label className={styles.checkLabel}><input type="checkbox" disabled={!addable.length || busy} checked={checked.size > 0 && checked.size === addable.length} ref={node => { if (node) node.indeterminate = checked.size > 0 && checked.size < addable.length; }} onChange={event => setChecked(event.target.checked ? new Set(addable.map(item => item.path)) : new Set())} />{t('workspaces.selectAll')}</label>
          <span className={styles.muted}>{t('workspaces.scanSummary', { count: candidates.length, available: addable.length })}</span>
          {candidates.length > 6 && <div className={styles.scanSearch}><SearchField label={t('workspaces.search')} value={scanQuery} onChange={setScanQuery} placeholder={t('workspaces.search')} /></div>}
        </div>}
        {!scanBusy && candidates?.length === 0 && <p className={styles.empty}>{t('workspaces.scanEmpty')}</p>}
        {/* A search that hides every candidate keeps the selection; say so and offer the way back. */}
        {!scanBusy && !!candidates?.length && !visibleCandidates.length && <div className={styles.empty} role="status"><span>{t('workspaces.noMatches')}</span><Button size="sm" variant="ghost" onClick={() => setScanQuery('')}>{t('workspaces.clearFilters')}</Button></div>}
        {visibleCandidates.length > 0 && <div className={styles.candidates}>{visibleCandidates.map((item, index) => <label key={`${item.path}:${index}`} className={styles.candidate} data-kind={item.kind}>
          <input type="checkbox" disabled={item.kind !== 'repository' || busy} checked={checked.has(item.path)} onChange={event => setChecked(previous => { const next = new Set(previous); if (event.target.checked) next.add(item.path); else next.delete(item.path); return next; })} />
          <span className={styles.candidateCopy}><span className={styles.candidateName}><strong>{item.name}</strong>{item.kind !== 'repository' && <Badge tone={kindTone[item.kind]}>{t(kindLabel[item.kind])}</Badge>}</span><span className={styles.mono} title={displayPath(item.path)}>{displayPath(item.path)}</span>{item.reason && <small>{item.reason}</small>}</span>
        </label>)}</div>}
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className="dialog-footer">
          <Button variant="ghost" disabled={busy} onClick={closeScan}>{t('workspaces.cancel')}</Button>
          <Button variant="primary" loading={busy} disabled={scanBusy || !checked.size || !current} onClick={() => current && void operate(async () => { const results = await native.addWorkspaceRepositories(current.id, [...checked], current.revision); const failed = results.filter(item => item.error); if (results.length > failed.length) setNotice(t('workspaces.added', { count: results.length - failed.length })); if (failed.length) { setChecked(new Set(failed.map(item => item.path))); throw new Error(failed.map(item => `${displayPath(item.path)}: ${item.error}`).join('\n')); } closeScan(); })}>{t('workspaces.selected', { count: checked.size })}</Button>
        </div>
      </div>
    </GuideDialog>
    <GuideDialog open={preview !== null} title={t('workspaces.previewTitle')} hint={t('workspaces.previewHint')} wide closeDisabled={busy} onClose={() => setPreview(null)}>
      {preview && <div className={styles.form}>
        <div className={styles.candidateName}><strong className={styles.manifestName}>{preview.manifest.name}</strong><Badge>{t('workspaces.manifestCount', { count: preview.manifest.repositories.length })}</Badge><Badge>{t('workspaces.version', { revision: preview.manifest.revision })}</Badge></div>
        <span className={styles.mono} title={displayPath(preview.path)}>{displayPath(preview.path)}</span>
        {preview.conflict && <p className={styles.warning} role="alert">{t('workspaces.conflict')}</p>}
        <div className={styles.candidates} aria-label={t('workspaces.previewRepositories')}>{preview.manifest.repositories.map(repo => <div className={styles.candidate} key={repo.id}><span className={styles.candidateCopy}><strong>{repo.name}</strong>{repo.locations.map(location => <span className={styles.mono} key={`${location.hostId}:${location.path}`}>{displayPath(location.path)}</span>)}</span></div>)}</div>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className="dialog-footer"><Button variant="ghost" disabled={busy} onClick={() => setPreview(null)}>{t('workspaces.cancel')}</Button><Button variant="primary" loading={busy} onClick={() => void operate(async () => {
          // Accepting the file also continues the sender's member: the intent belongs to this
          // acceptance, so cancelling the preview leaves nothing to replay later.
          const source = preview.sourceRepositoryId;
          const result = await native.attachWorkspaceManifest(preview.path, preview.digest, preview.conflict);
          setSelectedId(result.id);
          setPreview(null);
          if (source) { clearSearch(); setSourceIntent({ workspaceId: result.id, repositoryId: source, reveal: startReveal() }); }
        })}>{t(preview.conflict ? 'workspaces.adopt' : 'workspaces.attach')}</Button></div>
      </div>}
    </GuideDialog>
  </section>;
}

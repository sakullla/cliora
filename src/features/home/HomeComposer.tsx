import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { toolOptions } from '../../components/ToolIcon';
import { Badge, Button, IconButton } from '../../components/ui';
import { native } from '../../lib/native';
import { displayPath, shortPath } from '../../lib/paths';
import { preferredLaunchMode, type GitRootInfo, type WorktreeBasePreview } from '../../types/launch';
import { preferredYoloAvailable, type AdapterDescriptor } from '../../types/native';
import { readLastLaunchTool, readProjectChoice, type LauncherPrefillRequest } from '../sessions/projectLaunchChoice';
import { repositoryPlaces } from '../workspaces/WorkspaceBrowser';
import { homeMemory } from './homeMemory';
import { composerPlaces, recentPlace, type LaunchTargets } from './launchTargets';
import type { ToolInstalls } from './ManagedTools';
import { useLaunchSettings } from './useLaunchSettings';
import styles from './HomeComposer.module.css';

/** The checkout to work in is a folder of its own, a new worktree is made for the task. */
const NEW_WORKTREE = 'new:';
const LINES = 8;

/**
 * Type a task, see where and with what it runs, start. The workbench launcher does the launching: this only
 * says what it should start with, so checks, attachments, errors and retries exist once.
 */
export function HomeComposer({ tools, targets, remoteTargetId, installs, onInstall, onLaunch }: {
  tools: AdapterDescriptor[];
  targets: LaunchTargets;
  remoteTargetId: string;
  /** What the tool list of this page found. A CLI it says nothing about is not taken for missing. */
  installs: ToolInstalls;
  /** Opens the page where the CLI is installed. */
  onInstall: (toolId: string) => void;
  onLaunch: (request: LauncherPrefillRequest) => void;
}) {
  const { t } = useTranslation();
  const { settings } = useLaunchSettings();
  const kept = homeMemory.composer?.targetId === remoteTargetId ? homeMemory.composer : undefined;
  const [text, setText] = useState(homeMemory.composer?.text ?? '');
  const [pickedPlace, setPickedPlace] = useState(kept?.place ?? '');
  const [pickedTool, setPickedTool] = useState(kept?.tool ?? '');
  const [pickedBranch, setPickedBranch] = useState(kept?.branch ?? '');
  const field = useRef<HTMLTextAreaElement>(null);
  const started = useRef(false);
  const remote = remoteTargetId !== 'local';

  useEffect(() => { homeMemory.composer = { targetId: remoteTargetId, text, place: pickedPlace, tool: pickedTool, branch: pickedBranch }; }, [remoteTargetId, text, pickedPlace, pickedTool, pickedBranch]);
  // The launcher has the task once this page is left; a refused page change leaves it here.
  useEffect(() => () => { if (started.current) homeMemory.composer = undefined; }, []);
  useLayoutEffect(() => {
    const node = field.current;
    if (!node) return;
    node.style.height = 'auto';
    const line = parseFloat(getComputedStyle(node).lineHeight) || 22;
    node.style.height = `${Math.min(node.scrollHeight, line * LINES)}px`;
  }, [text]);

  const places = useMemo(() => composerPlaces(targets, remoteTargetId), [targets, remoteTargetId]);
  const placeValue = places.has(pickedPlace) ? pickedPlace : recentPlace(places, targets.projects);
  const place = places.get(placeValue) ?? { kind: 'home' as const };
  const directory = place.kind === 'repository' ? place.path : place.kind === 'project' ? place.project.path : null;

  const launchable = tools.filter((tool) => tool.launchForm !== 'desktop' && tool.launch?.state !== 'unsupported');
  // The same order as the launcher: a choice saved for the place, the project's own CLI, the last one used.
  const workspaceValue = place.kind === 'project' ? `project:${place.project.id}` : place.kind === 'repository' ? `custom:${place.path}` : place.kind === 'remote' ? `remote:${place.project.id}` : '';
  const saved = readProjectChoice(remoteTargetId, workspaceValue);
  const preferred = place.kind === 'project' || place.kind === 'remote' ? place.project.preferredTool : null;
  // One that is not installed is only taken when it was picked here, or when there is no other.
  const ready = launchable.filter((tool) => !installs[tool.id] || installs[tool.id] === 'installed');
  const toolId = (launchable.some((tool) => tool.id === pickedTool) ? pickedTool : '')
    || [saved?.tool, preferred, readLastLaunchTool()].find((id) => ready.some((tool) => tool.id === id))
    || (ready.find((tool) => installs[tool.id] === 'installed') ?? ready[0] ?? launchable[0])?.id || '';
  const missing = installs[toolId] === 'missing';
  const tool = launchable.find((item) => item.id === toolId);
  const yolo = preferredLaunchMode(settings, place.kind === 'home' ? 'cli' : 'project', preferredYoloAvailable(tool, settings, { remote })) === 'yolo';

  // A directory's branch is asked for once it is the chosen place; a repository brings its own.
  const [roots, setRoots] = useState<Record<string, GitRootInfo | null>>({});
  const askedPath = place.kind === 'project' ? place.project.path : null;
  useEffect(() => {
    if (!askedPath || askedPath in roots) return;
    let live = true;
    void native.resolveGitRoots([askedPath]).then((found) => { if (live) setRoots((old) => ({ ...old, [askedPath]: found?.[askedPath] ?? null })); }).catch(() => undefined);
    return () => { live = false; };
  }, [askedPath, roots]);
  const root = askedPath ? roots[askedPath] : null;
  const canBranch = place.kind === 'repository' || !!root;

  /** Branches a new worktree can start from, read when the menu is about to open. */
  const [bases, setBases] = useState<{ directory: string; preview: WorktreeBasePreview | null } | null>(null);
  const askedBases = useRef('');
  function readBases() {
    if (!directory || !canBranch || askedBases.current === directory) return;
    askedBases.current = directory;
    void native.worktreeBasePreview(directory).then((preview) => setBases({ directory, preview: preview && typeof preview === 'object' ? preview : null })).catch(() => { askedBases.current = ''; });
  }
  const branchOptions = useMemo<FilterSelectOption[]>(() => {
    if (!directory) return [];
    const list: FilterSelectOption[] = place.kind === 'repository'
      ? [...repositoryPlaces(place.repository, t('workspaces.mainCheckout'), t('workspaces.worktreeKind'))].map(([path, item]) => ({ value: path, label: item.label, detail: shortPath(displayPath(path)), icon: <Icon name={item.main ? 'branch' : 'gitWorktree'} size={14} /> }))
      : [{ value: directory, label: root?.branch || t('home.composer.checkout'), detail: shortPath(displayPath(directory)), icon: <Icon name="branch" size={14} /> }];
    if (!canBranch) return list;
    const preview = bases?.directory === directory ? bases.preview : null;
    const start = preview?.available ? preview.reference : null;
    list.push({ value: NEW_WORKTREE, label: t('home.composer.newWorktree'), detail: start ? t('home.composer.fromBase', { base: start }) : t('home.composer.fromDefault'), icon: <Icon name="gitWorktree" size={14} /> });
    for (const base of new Set(preview?.candidates ?? [])) if (base !== start) list.push({ value: `${NEW_WORKTREE}${base}`, label: t('home.composer.newWorktreeFrom', { base }), detail: t('home.composer.fromBase', { base }), icon: <Icon name="gitWorktree" size={14} /> });
    return list;
  }, [directory, place, root, canBranch, bases, t]);
  // A repository of a business project starts in its checkout; anywhere else the saved preference decides, as in the launcher.
  const followsPreference = place.kind === 'project' && canBranch && settings?.worktreeLaunch === 'worktree' && !settings.worktreeLaunchError;
  const branchValue = branchOptions.some((option) => option.value === pickedBranch) ? pickedBranch : followsPreference ? NEW_WORKTREE : directory ?? '';
  const branchTouched = branchValue === pickedBranch;

  const placeOptions = useMemo<FilterSelectOption[]>(() => {
    const list: FilterSelectOption[] = [];
    let group = '';
    const names = [...places.values()].map((item) => item.kind === 'home' ? '' : item.kind === 'repository' ? item.repository.name : item.project.name);
    const repeated = new Set(names.filter((name, index) => names.indexOf(name) !== index));
    // A folder named like its repository says nothing new, unless another one has that name too.
    const detail = (name: string, path: string) => repeated.has(name) || displayPath(path).split(/[\\/]/).filter(Boolean).at(-1) !== name ? shortPath(displayPath(path)) : undefined;
    for (const [value, item] of places) {
      if (item.kind === 'repository') {
        if (group !== item.workspace.id) { group = item.workspace.id; list.push({ value: `group:${group}`, label: item.workspace.name, group: true, icon: <Icon name="package" size={14} /> }); }
        list.push({ value, label: item.repository.name, detail: detail(item.repository.name, item.path), keywords: displayPath(item.path), parent: `group:${group}`, icon: <Icon name="folder" size={14} /> });
      } else if (item.kind === 'home') list.push({ value, label: t('home.composer.homeFolder'), icon: <Icon name="home" size={14} /> });
      else list.push({ value, label: item.project.name, detail: item.project.path ? detail(item.project.name, item.project.path) : undefined, keywords: item.project.path ? displayPath(item.project.path) : undefined, icon: <Icon name="folder" size={14} /> });
    }
    return list;
  }, [places, t]);

  function request(submit: boolean): LauncherPrefillRequest {
    const worktree = branchValue.startsWith(NEW_WORKTREE);
    const base = worktree ? branchValue.slice(NEW_WORKTREE.length) : '';
    const checkout = worktree || !branchValue ? directory : branchValue;
    return {
      targetId: remoteTargetId,
      ...(place.kind === 'project' ? { projectId: place.project.id, ...(directory ? { directory } : {}) }
        : place.kind === 'remote' ? { remoteProjectId: place.project.id }
        : place.kind === 'repository' && checkout ? { directory: checkout, selection: { workspaceId: place.workspace.id, repositoryId: place.repository.id, directory: checkout, projectId: place.projectId, label: `${place.workspace.name} / ${place.repository.name}` } }
        : { home: true }),
      toolId,
      ...(saved?.tool === toolId ? { interaction: saved.interaction } : {}),
      ...(place.kind === 'repository' || branchTouched ? { place: worktree ? 'worktree' as const : 'direct' as const } : {}),
      ...(base ? { base } : {}),
      ...(text.trim() ? { initialPrompt: text } : {}),
      ...(submit ? { submit, shownMode: yolo ? 'yolo' as const : 'normal' as const } : {}),
    };
  }
  function start(submit: boolean) {
    if (!toolId) return;
    // The task stays here for when the user comes back.
    if (submit && missing) { onInstall(toolId); return; }
    started.current = true;
    onLaunch(request(submit));
  }
  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    // An empty Enter is more likely a slip than a wish for a blank session; the button still starts one.
    if (!event.repeat && text.trim()) start(true);
  }

  return <section className={styles.composer} aria-label={t('home.composer.label')} data-home-composer>
    <textarea ref={field} rows={1} className={styles.input} value={text} aria-label={t('home.composer.task')} placeholder={t('home.composer.placeholder')} onChange={(event) => setText(event.target.value)} onKeyDown={onKey} />
    <div className={styles.bar}>
      <FilterSelect className={styles.chip} triggerDetail={false} label={t('home.composer.place')} searchLabel={t('sessions.searchWorkspace')} value={placeValue} options={placeOptions} onChange={(value) => { setPickedPlace(value); setPickedBranch(''); setPickedTool(''); }} />
      <FilterSelect className={styles.chip} triggerDetail={false} label={t('home.composer.tool')} searchLabel={t('home.launcher.searchTool')} value={toolId} options={toolOptions(launchable).map((option) => installs[option.value] === 'missing' ? { ...option, note: t('home.composer.notInstalled') } : option)} placeholder={t('home.launcher.pickTool')} onChange={setPickedTool} />
      {directory && (branchOptions.length > 1
        ? <span className={styles.branch} onPointerEnter={readBases} onFocus={readBases}><FilterSelect className={styles.chip} triggerDetail={false} label={t('home.composer.branch')} value={branchValue} options={branchOptions} onChange={setPickedBranch} /></span>
        : null)}
      <Button size="sm" variant="ghost" className={styles.more} icon={<Icon name="sliders" size={14} />} disabled={!toolId} title={t('home.composer.moreHint')} onClick={() => start(false)}>{t('home.composer.more')}</Button>
      <span className={styles.end}>
        {yolo && !missing && <Badge tone="warning" title={t('home.composer.yoloHint')} data-composer-mode="yolo">YOLO</Badge>}
        {missing ? <Button size="sm" variant="primary" onClick={() => start(true)}>{t('home.tools.goInstall')}</Button>
          : <IconButton variant="primary" className={styles.send} disabled={!toolId} aria-label={t('home.composer.start')} title={t('home.composer.startHint')} icon={<Icon name="arrowUp" size={16} />} onClick={() => start(true)} />}
      </span>
    </div>
    <p className={styles.missing} role="status">{missing && t('home.composer.missing', { name: tool?.name })}</p>
  </section>;
}

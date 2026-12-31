import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { SessionEnvPicker } from '../../components/SessionEnvPicker';
import { toolOptions } from '../../components/ToolIcon';
import { Button } from '../../components/ui';
import { emptyEnvironmentSelection, normalizeEnvironmentSelection } from '../../lib/envVars';
import { native } from '../../lib/native';
import { displayPath, distinctPaths, shortPath } from '../../lib/paths';
import { preferredLaunchMode, type GitRootInfo, type LaunchEnvironmentSelection, type LaunchSettings, type WorktreeBasePreview } from '../../types/launch';
import { launchInteraction, launchYoloSupport, type AdapterDescriptor } from '../../types/native';
import { InteractionPicker } from '../sessions/InteractionPicker';
import { TaskInput } from '../sessions/TaskInput';
import { readLastLaunchTool, readProjectChoice, type LauncherPrefillRequest } from '../sessions/projectLaunchChoice';
import { repositoryPlaces } from '../workspaces/WorkspaceBrowser';
import type { TeamSeed } from '../team/launch/launchDraft';
import { homeMemory } from './homeMemory';
import { canCompose, composerPlaces, recentPlace, type ComposeTarget, type LaunchTargets } from './launchTargets';
import type { ToolInstalls } from './ManagedTools';
import styles from './HomeComposer.module.css';

/** The checkout to work in is a folder of its own, a new worktree is made for the task. */
const NEW_WORKTREE = 'new:';

export type HomeComposerHandle = { focus: () => void; choose: (target: ComposeTarget) => void };

/**
 * Type a task, see where and with what it runs, start. The workbench launcher does the launching: this only
 * says what it should start with, so checks, attachments, errors and retries exist once.
 */
export function HomeComposer({ ref, tools, targets, settings, remoteTargetId, remoteIdentity, installs, onInstall, onLaunch, onCreateTeam, onPlaceChange }: {
  ref?: Ref<HomeComposerHandle>;
  tools: AdapterDescriptor[];
  targets: LaunchTargets;
  settings: LaunchSettings | null;
  remoteTargetId: string;
  remoteIdentity: string;
  /** What the tool list of this page found. A CLI it says nothing about is not taken for missing. */
  installs: ToolInstalls;
  /** Opens the page where the CLI is installed. */
  onInstall: (toolId: string) => void;
  onPlaceChange: (place: string) => void;
  onLaunch: (request: LauncherPrefillRequest) => void;
  /** Absent while teams are off. */
  onCreateTeam?: (seed: TeamSeed) => void;
}) {
  const { t } = useTranslation();
  const draft = homeMemory.drafts.get(remoteTargetId);
  const kept = draft?.identity === remoteIdentity ? draft : undefined;
  const [text, setText] = useState(kept?.text ?? '');
  const [readingPrompt, setReadingPrompt] = useState(false);
  const [pickedPlace, setPickedPlace] = useState(kept?.place ?? '');
  const [pickedTool, setPickedTool] = useState(kept?.tool ?? '');
  const [pickedBranch, setPickedBranch] = useState(kept?.branch ?? '');
  const [pickedInteraction, setPickedInteraction] = useState(kept?.interaction);
  const [pickedEnv, setPickedEnv] = useState<LaunchEnvironmentSelection>(() => kept?.environment ?? emptyEnvironmentSelection());
  const field = useRef<HTMLTextAreaElement>(null);
  const started = useRef(false);
  const remote = remoteTargetId !== 'local';

  function focusTask() {
    field.current?.focus({ preventScroll: true });
    field.current?.closest('section')?.scrollIntoView({ block: 'nearest' });
  }
  useImperativeHandle(ref, () => ({
    focus: focusTask,
    choose({ place, tool, checkout }) {
      setPickedPlace(place);
      setPickedTool(tool);
      setPickedBranch(checkout ?? '');
      setPickedInteraction(undefined);
      focusTask();
    },
  }), []);

  useEffect(() => {
    const normalizedEnv = normalizeEnvironmentSelection(pickedEnv);
    if (text || pickedPlace || pickedTool || pickedBranch || pickedInteraction || normalizedEnv) {
      homeMemory.drafts.set(remoteTargetId, { identity: remoteIdentity, text, place: pickedPlace, tool: pickedTool, branch: pickedBranch, interaction: pickedInteraction, ...(normalizedEnv ? { environment: pickedEnv } : {}) });
    } else homeMemory.drafts.delete(remoteTargetId);
  }, [remoteTargetId, remoteIdentity, text, pickedPlace, pickedTool, pickedBranch, pickedInteraction, pickedEnv]);
  // The launcher has the task once this page is left; a refused page change leaves it here.
  useEffect(() => () => { if (started.current) homeMemory.drafts.delete(remoteTargetId); }, [remoteTargetId]);
  useLayoutEffect(() => {
    const node = field.current;
    if (!node || CSS.supports('field-sizing', 'content')) return;
    // Older webviews need a measurement both on input and when the page narrows.
    const fit = () => {
      node.style.height = 'auto';
      node.style.height = `${node.scrollHeight}px`;
    };
    fit();
    let width = node.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === node.clientWidth) return;
      width = node.clientWidth;
      fit();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);

  const places = useMemo(() => composerPlaces(targets, remoteTargetId), [targets, remoteTargetId]);
  // A vanished selection must never send the draft to a different repository or CLI.
  const placeValue = pickedPlace || recentPlace(places, targets.projects);
  const placeMissing = !places.has(placeValue);
  // The list below marks what was picked by hand; the default is only named here.
  const chosenPlace = pickedPlace && !placeMissing ? placeValue : '';
  useLayoutEffect(() => { onPlaceChange(chosenPlace); }, [chosenPlace, onPlaceChange]);
  const place = places.get(placeValue) ?? { kind: 'home' as const };
  const directory = place.kind === 'repository' ? place.path : place.kind === 'project' ? place.project.path : null;

  const launchable = tools.filter(canCompose);
  // The same order as the launcher: a choice saved for the place, the project's own CLI, the last one used.
  const workspaceValue = place.kind === 'project' ? `project:${place.project.id}` : place.kind === 'repository' ? `custom:${place.path}` : place.kind === 'remote' ? `remote:${place.project.id}` : '';
  const saved = readProjectChoice(remoteTargetId, workspaceValue);
  const preferred = place.kind === 'project' || place.kind === 'remote' ? place.project.preferredTool : null;
  // One that is not installed is only taken when it was picked here, or when there is no other.
  const ready = launchable.filter((tool) => !installs[tool.id] || installs[tool.id] === 'installed');
  const toolId = pickedTool
    || [saved?.tool, preferred, readLastLaunchTool()].find((id) => ready.some((tool) => tool.id === id))
    || (ready.find((tool) => installs[tool.id] === 'installed') ?? ready[0] ?? launchable[0])?.id || '';
  const missing = installs[toolId] === 'missing';
  const tool = launchable.find((item) => item.id === toolId);
  const interaction = pickedInteraction ?? (saved?.tool === toolId ? saved.interaction : launchInteraction(tool, settings, { remote }));
  const supportsChat = (tool?.acp?.state ?? 'unsupported') !== 'unsupported' && !(remote && tool?.acp?.remoteRefusal);
  const chatUnavailable = interaction === 'acp' && !supportsChat;
  const yolo = preferredLaunchMode(settings, place.kind === 'home' ? 'cli' : 'project', launchYoloSupport(tool, interaction).available) === 'yolo';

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
    // An explicit base survives leaving the page. The launcher checks it before it creates a worktree.
    const candidates = new Set(preview?.candidates ?? []);
    if (start) candidates.delete(start);
    const selectedBase = pickedBranch.startsWith(NEW_WORKTREE) && pickedBranch.slice(NEW_WORKTREE.length);
    if (selectedBase) candidates.add(selectedBase);
    for (const base of candidates) list.push({ value: `${NEW_WORKTREE}${base}`, label: t('home.composer.newWorktreeFrom', { base }), detail: t('home.composer.fromBase', { base }), icon: <Icon name="gitWorktree" size={14} /> });
    return list;
  }, [directory, place, root, canBranch, bases, pickedBranch, t]);
  // A repository of a business project starts in its checkout; anywhere else the saved preference decides, as in the launcher.
  const followsPreference = place.kind === 'project' && canBranch && settings?.worktreeLaunch === 'worktree' && !settings.worktreeLaunchError;
  const branchValue = pickedBranch || (followsPreference ? NEW_WORKTREE : directory ?? '');
  const branchMissing = !!pickedBranch && !branchOptions.some((option) => option.value === pickedBranch);
  const problem = placeMissing ? t('home.composer.placeUnavailable')
    : branchMissing ? t('home.composer.branchUnavailable')
    : pickedTool && !tool ? t('home.composer.toolUnavailable') : '';
  const disabled = !tool || !!problem || readingPrompt;

  const placeOptions = useMemo<FilterSelectOption[]>(() => {
    const list: FilterSelectOption[] = [];
    let group = '';
    const seen = new Set<string>();
    const repeated = new Set<string>();
    const folders: { name: string; path: string }[] = [];
    for (const item of places.values()) {
      if (item.kind === 'home') continue;
      const { name, path } = item.kind === 'repository' ? { name: item.repository.name, path: item.path } : item.project;
      if (seen.has(name)) repeated.add(name);
      seen.add(name);
      if (path) folders.push({ name, path });
    }
    const paths = distinctPaths(folders.filter(item => repeated.has(item.name)).map(item => item.path));
    function folderLabel(name: string, path?: string | null) {
      if (!path) return { label: name };
      const full = displayPath(path);
      const same = full.split(/[\\/]/).filter(Boolean).at(-1) === name;
      const detail = paths.get(path) ?? (same ? undefined : shortPath(full));
      // Keep same-named folders distinct even after the menu closes.
      const triggerLabel = detail && repeated.has(name) ? (same ? detail : `${name} · ${detail}`) : undefined;
      return { label: name, triggerLabel, detail, keywords: full };
    }
    for (const [value, item] of places) {
      if (item.kind === 'repository') {
        if (group !== item.workspace.id) { group = item.workspace.id; list.push({ value: `group:${group}`, label: item.workspace.name, group: true, icon: <Icon name="package" size={14} /> }); }
        list.push({ value, ...folderLabel(item.repository.name, item.path), parent: `group:${group}`, icon: <Icon name="folder" size={14} /> });
      } else if (item.kind === 'home') list.push({ value, label: t('home.composer.homeFolder'), icon: <Icon name="home" size={14} /> });
      else list.push({ value, ...folderLabel(item.project.name, item.project.path), icon: <Icon name="folder" size={14} /> });
    }
    return list;
  }, [places, t]);

  function request(submit: boolean, compare = false): LauncherPrefillRequest {
    const worktree = branchValue.startsWith(NEW_WORKTREE);
    const base = worktree ? branchValue.slice(NEW_WORKTREE.length) : '';
    const checkout = worktree || !branchValue ? directory : branchValue;
    const environment = normalizeEnvironmentSelection(pickedEnv);
    return {
      targetId: remoteTargetId,
      ...(place.kind === 'project' ? { projectId: place.project.id, ...(directory ? { directory } : {}) }
        : place.kind === 'remote' ? { remoteProjectId: place.project.id }
        : place.kind === 'repository' && checkout ? { directory: checkout, selection: { workspaceId: place.workspace.id, repositoryId: place.repository.id, directory: checkout, projectId: place.projectId, label: `${place.workspace.name} / ${place.repository.name}` } }
        : { home: true }),
      toolId,
      // Preserve what the picker showed. An unread preference still waits for the launcher's read.
      ...(pickedInteraction || saved?.tool === toolId || settings ? { interaction } : {}),
      ...(compare
        ? { place: 'worktree' as const }
        : (place.kind === 'repository' || pickedBranch ? { place: worktree ? 'worktree' as const : 'direct' as const } : {})),
      ...(base ? { base } : {}),
      ...(text.trim() ? { initialPrompt: text } : {}),
      ...(environment ? { environment: pickedEnv } : {}),
      ...(compare ? { compare: true } : {}),
      ...(submit ? { submit, shownMode: yolo ? 'yolo' as const : 'normal' as const } : {}),
    };
  }
  function start(submit: boolean, compare = false) {
    if (disabled) return;
    // The task stays here for when the user comes back.
    if (submit && missing) { onInstall(toolId); return; }
    if (submit && chatUnavailable) return;
    started.current = true;
    onLaunch(request(submit, compare));
  }
  /** The form of a new team takes the task over. A team makes its own worktrees, so it only needs the folder. */
  function createTeam() {
    const checkout = branchValue && !branchValue.startsWith(NEW_WORKTREE) ? branchValue : directory;
    const projectId = place.kind === 'project' ? place.project.id : place.kind === 'repository' ? place.projectId : null;
    started.current = true;
    onCreateTeam?.({ goal: text, directory: checkout, projectId: checkout === directory ? projectId : null, toolId });
  }
  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    // An empty Enter is more likely a slip than a wish for a blank session; the button still starts one.
    if (!event.repeat && text.trim()) start(true);
  }

  return <section className={styles.composer} aria-label={t('home.composer.label')} data-home-composer>
    <TaskInput field={field} rows={1} className={styles.input} value={text}
      active={!placeMissing && !branchMissing}
      source={JSON.stringify([remoteIdentity, placeValue, branchValue, toolId])}
      directory={remote ? null : branchValue.startsWith(NEW_WORKTREE) ? directory : branchValue || null}
      context={{
        targetId: remote ? remoteTargetId : null,
        workspaceId: place.kind === 'repository' ? place.workspace.id : null,
        repositoryId: place.kind === 'repository' ? place.repository.id : null,
      }}
      aria-label={t('home.composer.task')} placeholder={t('home.composer.placeholder')}
      onChange={setText} onReading={setReadingPrompt} onKeyDown={onKey}
    />
    <div className={styles.bar}>
      <div className={styles.destination}>
        <FilterSelect variant="quiet" className={styles.choice} triggerDetail={false} label={t('home.composer.place')} searchLabel={t('sessions.searchWorkspace')} value={placeValue} options={placeOptions} onChange={(value) => { setPickedPlace(value); setPickedBranch(''); setPickedTool(''); setPickedInteraction(undefined); }} />
        {directory && (branchOptions.length > 1 || branchMissing) && (
          <span className={styles.branch} onPointerEnter={readBases} onFocus={readBases}>
            <FilterSelect variant="quiet" className={styles.choice} triggerDetail={false} label={t('home.composer.branch')} value={branchValue} options={branchOptions} onChange={(value) => { setPickedPlace(placeValue); setPickedBranch(value); }} />
          </span>
        )}
      </div>
      <FilterSelect variant="quiet" className={styles.choice} triggerDetail={false} label={t('home.composer.tool')} searchLabel={t('home.launcher.searchTool')} value={toolId} options={toolOptions(launchable).map((option) => installs[option.value] === 'missing' ? { ...option, note: t('home.composer.notInstalled') } : option)} placeholder={t('home.launcher.pickTool')} onChange={value => { setPickedTool(value); setPickedInteraction(undefined); }} />
      {tool && (supportsChat || chatUnavailable) && <InteractionPicker
        className={styles.interaction} value={interaction} acpUnavailable={chatUnavailable}
        onChange={value => {
          setPickedInteraction(value);
          if (chatUnavailable) focusTask();
        }}
      />}
      <SessionEnvPicker
        className={styles.environment}
        variant="quiet"
        value={pickedEnv}
        onChange={setPickedEnv}
        context={place.kind === 'repository' ? { workspaceId: place.workspace.id, repositoryId: place.repository.id } : null}
        disabled={disabled}
      />
      {!remote && canBranch && (
        <Button
          size="sm"
          variant="ghost"
          className={styles.more}
          data-home-compare=""
          icon={<Icon name="migration" size={14} />}
          disabled={disabled}
          aria-label={t('home.composer.compare')}
          title={t('home.composer.compareHint')}
          onClick={() => start(false, true)}
        >
          <span>{t('home.composer.compare')}</span>
        </Button>
      )}
      {!remote && onCreateTeam && (
        <Button size="sm" variant="ghost" className={styles.more} data-home-team="" icon={<Icon name="user" size={14} />} disabled={!!problem || readingPrompt}
          aria-label={t('sessions.teamEntry')} title={t('sessions.teamEntryHint')} onClick={createTeam}><span>{t('sessions.teamEntry')}</span></Button>
      )}
      <Button size="sm" variant="ghost" className={styles.more} icon={<Icon name="more" size={16} strokeWidth={3} />} disabled={disabled} aria-label={t('home.composer.more')} title={t('home.composer.moreHint')} onClick={() => start(false)}><span>{t('home.composer.more')}</span></Button>
      <span className={styles.end}>
        {!disabled && !chatUnavailable && yolo && !missing && <span className={styles.mode} title={t('home.composer.yoloHint')} data-composer-mode="yolo">YOLO</span>}
        {!disabled && missing ? <Button size="sm" variant="primary" onClick={() => start(true)}>{t('home.tools.goInstall')}</Button>
          : <Button variant="primary" className={styles.send} disabled={disabled || chatUnavailable} aria-label={t('home.composer.start')} title={t('home.composer.startHint')} onClick={() => start(true)}>
            <span>{t('home.composer.start')}</span><Icon name="arrowUp" size={17} strokeWidth={2.2} />
          </Button>}
      </span>
    </div>
    <p className={styles.missing} role="status">{problem || (missing ? t('home.composer.missing', { name: tool?.name }) : chatUnavailable && t('home.composer.noChat', { name: tool?.name }))}</p>
  </section>;
}

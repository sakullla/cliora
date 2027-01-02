import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { FilterSelect } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { Button, IconButton, Segmented } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { agentTeam, native, nativeAvailable } from '../../lib/native';
import { withMod } from '../../lib/shortcut';
import type { Project, WorktreeBasePreview } from '../../types/launch';
import { hasAcpChat, launchYoloSupport, type AdapterDescriptor } from '../../types/native';
import type { PromptContext, PromptDocument } from '../../types/prompts';
import type { CreateTeamMemberInput, OrchestrationMode, TeamDetail } from '../../types/team';
import type { BusinessWorkspace } from '../../types/workspaces';
import { attachmentPayload, baseName, composePromptWithContexts, withImageDataUrl } from '../sessions/acp/composerModel';
import { GitRefSelect, type GitRefOption } from '../sessions/GitRefSelect';
import { PromptPicker } from '../sessions/PromptPicker';
import type { StageFrame } from '../sessions/StageHeader';
import { StagePage } from '../sessions/StagePage';
import { TaskInput, type TaskInputActions } from '../sessions/TaskInput';
import { useLauncherAttachments, type LaunchAttachment } from '../sessions/useLauncherAttachments';
import {
  buildBusinessRepositoryOptions, buildLocalWorkspaceOptions, findLocalWorkspaceValue,
  resolveLocalWorkspaceSelection, type BusinessRepositoryOption, type WorkspaceOptionIcon,
} from '../sessions/workspaceOptions';
import {
  changeLaunch, draftMembers, dropOffer, finishLaunch, launchInput, looksSmall,
  newTeamDraft, takeOffer, teamNameOf, type TeamDraft, type TeamLaunchMemory,
} from './launch/launchDraft';
import { TeamMemberRow } from './launch/TeamMemberRow';
import { TeamPlan } from './launch/TeamPlan';
import { chooseReviewer, editTask, type EditableTask } from './taskDraft';
import {
  createDraftMemberId, installedTools, isTeamTool, memberStart, ORCHESTRATION_MODES,
  suggestedTools, TEAM_COMBOS, validateTeamDraft,
  type TeamComboId, type TeamDraftValidationIssue, type TeamRoleId,
} from './teamModel';
import { TeamLimitFields } from './TeamLimitFields';
import { TeamTaskFields } from './TeamTaskFields';
import styles from './TeamLaunchDialog.module.css';

export type TeamLaunchDialogProps = {
  /** The draft and a creation under way. They outlast this page. */
  memory: TeamLaunchMemory;
  shown: boolean;
  frame: StageFrame;
  onBack: () => void;
  tools: AdapterDescriptor[];
  projects?: readonly Project[];
  businessWorkspaces?: readonly BusinessWorkspace[];
  businessRepositoryOptions?: readonly BusinessRepositoryOption[];
  onCreated: (detail: TeamDetail, autoLaunchMembers: boolean) => void;
};

const EMPTY_PROJECTS: readonly Project[] = [];
const EMPTY_WORKSPACES: readonly BusinessWorkspace[] = [];
const CHECK_LIMIT = 4000;

function renderWorkspaceIcon(kind: WorkspaceOptionIcon) {
  return <Icon name={kind} size={14} />;
}

function uniqueRefs(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function attachmentsFromDraft(items: readonly import('../../types/acp').AcpAttachment[], scope: string): LaunchAttachment[] {
  let fileIndex = 0;
  let imageIndex = 0;
  return items.flatMap<LaunchAttachment>((item, idx) => {
    if (item.type === 'file') {
      fileIndex += 1;
      return [{ id: `seed-file-${idx}-${item.path}`, type: 'file', path: item.path, name: baseName(item.path), index: fileIndex, scope }];
    }
    if (item.type === 'image') {
      imageIndex += 1;
      return [{
        ...withImageDataUrl({
          id: `seed-image-${idx}`,
          type: 'image',
          name: `Image ${imageIndex}`,
          mimeType: item.mimeType,
          size: Math.ceil((item.dataBase64.length * 3) / 4),
          index: imageIndex,
          dataBase64: item.dataBase64,
        }),
        scope,
      }];
    }
    return [];
  });
}

type WorktreeProbe = {
  directory: string;
  worktrees: boolean;
  preview: WorktreeBasePreview | null;
  prepareCommand: string | null;
};

/** Probes Git worktree capability, base ref candidates, and prepare command for a directory. */
function probeWorktreeInfo(directory: string, baseRef: string | null, goalText: string): Promise<WorktreeProbe> {
  const baseChoice = baseRef?.trim() ? { kind: 'reference' as const, reference: baseRef.trim() } : null;
  const read = Promise.all([
    native.worktreeBasePreview(directory, baseChoice, teamNameOf(goalText) || null).catch(() => null),
    native.worktreePrepare(directory).catch(() => null),
  ]).then(([preview, prepareCommand]) => ({
    directory,
    worktrees: !(preview && typeof preview === 'object' && preview.available === false),
    preview: preview && typeof preview === 'object' ? preview : null,
    prepareCommand: typeof prepareCommand === 'string' && prepareCommand.trim() ? prepareCommand.trim() : null,
  }));
  const fallback: WorktreeProbe = { directory, worktrees: true, preview: null, prepareCommand: null };
  return Promise.race([
    read,
    new Promise<WorktreeProbe>((resolve) => { window.setTimeout(() => resolve(fallback), CHECK_LIMIT); }),
  ]);
}

const NONE_MISSING: ReadonlySet<string> = new Set();
/** The CLIs that are enabled but not on this computer. An unanswered scan says nothing about any. */
function readMissing(): Promise<ReadonlySet<string>> {
  const read = native.scanInstalledToolsFast(false).then(
    (rows) => new Set(Array.isArray(rows) ? rows.filter((row) => row.installed === false).map((row) => row.toolId) : []), () => NONE_MISSING);
  return Promise.race([read, new Promise<ReadonlySet<string>>((resolve) => { window.setTimeout(() => resolve(NONE_MISSING), CHECK_LIMIT); })]);
}

export function TeamLaunchDialog({
  memory,
  shown,
  frame,
  onBack,
  tools: enabled,
  projects = EMPTY_PROJECTS,
  businessWorkspaces = EMPTY_WORKSPACES,
  businessRepositoryOptions: providedRepoOptions,
  onCreated,
}: TeamLaunchDialogProps) {
  const { t, i18n } = useTranslation();
  const subscribe = useCallback((listener: () => void) => {
    memory.listeners.add(listener);
    return () => { memory.listeners.delete(listener); };
  }, [memory]);
  const draft = useSyncExternalStore(subscribe, () => memory.draft);
  const offers = useSyncExternalStore(subscribe, () => memory.offers);
  const { busy, error } = useSyncExternalStore(subscribe, () => memory.action);
  const [missing, setMissing] = useState(NONE_MISSING);
  const scan = useRef<Promise<ReadonlySet<string>> | null>(null);
  useEffect(() => {
    if (!shown || !nativeAvailable) return;
    let live = true;
    void (scan.current = readMissing()).then((next) => { if (live) setMissing(next); });
    return () => { live = false; };
  }, [shown]);

  // Suggestions only take what is installed; by hand every enabled CLI can be chosen, and says so when it is not.
  const tools = useMemo(() => installedTools(enabled, missing), [enabled, missing]);
  const launchable = useMemo(() => enabled.filter(isTeamTool), [enabled]);
  const roleText = useCallback((role: TeamRoleId) => ({ name: t(`sessions.teamRole_${role}`), prompt: t(`sessions.teamRolePrompt_${role}`) }), [t]);

  const goalField = useRef<HTMLTextAreaElement>(null);
  const taskSuggestions = useRef<TaskInputActions>(null);
  const addMemberButton = useRef<HTMLDivElement>(null);
  useEffect(() => { if (shown) goalField.current?.focus({ preventScroll: true }); }, [shown]);

  const directory = draft.workspaceDir.trim();
  const [probeSeq, setProbeSeq] = useState(0);
  const [probeBusy, setProbeBusy] = useState(false);
  const [checked, setChecked] = useState<WorktreeProbe | null>(null);
  useEffect(() => {
    if (!shown || !directory || !nativeAvailable) {
      setProbeBusy(false);
      return;
    }
    let live = true;
    setProbeBusy(true);
    const timer = window.setTimeout(() => {
      void probeWorktreeInfo(directory, draft.baseRef, draft.goal).then((result) => {
        if (live) {
          setChecked(result);
          setProbeBusy(false);
        }
      });
    }, 200);
    return () => { live = false; window.clearTimeout(timer); };
  }, [shown, directory, draft.baseRef, probeSeq]);

  const currentProbe = checked?.directory === directory ? checked : null;
  const worktrees = currentProbe ? currentProbe.worktrees : true;
  const basePreview = currentProbe?.preview ?? null;
  const prepareCommand = currentProbe?.prepareCommand ?? null;

  const businessRepositoryOptions = useMemo(
    () => providedRepoOptions ?? buildBusinessRepositoryOptions(businessWorkspaces, {
      mainCheckout: t('workspaces.mainCheckout'),
      worktreeKind: t('workspaces.worktreeKind'),
    }),
    [providedRepoOptions, businessWorkspaces, t],
  );

  const workspaceValue = useMemo(
    () => findLocalWorkspaceValue(directory, draft.project?.id, {
      businessRepositoryOptions,
      availableProjects: projects,
    }),
    [directory, draft.project?.id, businessRepositoryOptions, projects],
  );

  const workspaceOptions = useMemo(
    () => buildLocalWorkspaceOptions({
      businessRepositoryOptions,
      availableProjects: projects,
      workspaceValue,
      customFolderPath: directory,
      includeHome: false,
      renderIcon: renderWorkspaceIcon,
    }),
    [businessRepositoryOptions, projects, workspaceValue, directory],
  );

  const resolvedWorkspace = useMemo(
    () => resolveLocalWorkspaceSelection(workspaceValue, { businessRepositoryOptions, availableProjects: projects }),
    [workspaceValue, businessRepositoryOptions, projects],
  );

  const promptContext = useMemo<PromptContext>(() => ({
    targetId: null,
    workspaceId: resolvedWorkspace?.workspaceSelection?.workspaceId ?? null,
    repositoryId: resolvedWorkspace?.workspaceSelection?.repositoryId ?? null,
  }), [resolvedWorkspace]);

  const baseDefault = basePreview?.configuredDefault ?? (basePreview?.kind === 'default' && basePreview.available ? basePreview.reference : null);
  const committedBase = draft.baseRef?.trim() || (basePreview?.available && basePreview.reference ? basePreview.reference : '');
  const baseOptions = useMemo<GitRefOption[]>(() => uniqueRefs([
    baseDefault,
    basePreview?.reference,
    draft.baseRef,
    ...(basePreview?.candidates ?? []),
  ]).map((ref) => ({
    value: ref,
    note: ref === baseDefault ? t('sessions.launcherSettingsDefault') : undefined,
  })), [baseDefault, basePreview, draft.baseRef, t]);

  const change = useCallback((patch: Partial<TeamDraft>) => {
    changeLaunch(memory, { draft: { ...memory.draft, touched: true, ...patch } });
  }, [memory]);
  /** Folding something is no change of the draft. */
  const look = useCallback((patch: Partial<TeamDraft>) => {
    changeLaunch(memory, { draft: { ...memory.draft, ...patch } });
  }, [memory]);

  const attachmentScope = directory || '__team-launch';
  const [launchAttachments, setLaunchAttachments] = useState<LaunchAttachment[]>(() => attachmentsFromDraft(draft.attachments, attachmentScope));
  const [promptReading, setPromptReading] = useState(false);

  // Reconcile local attachment tray when the draft is cleared, seeded, switched across directories,
  // or replaced by an offer. Context attachments (e.g. @git) are strictly bound to their directory scope.
  useEffect(() => {
    setLaunchAttachments((current) => {
      const allContexts = current.filter((item) => item.type === 'context');
      const scopedContexts = allContexts.filter((item) => item.scope === attachmentScope);
      const droppedContext = scopedContexts.length !== allContexts.length;
      const currentPayload = attachmentPayload(current);
      const sameLength = currentPayload.length === draft.attachments.length;
      const sameItems = sameLength && currentPayload.every((item, idx) => {
        const target = draft.attachments[idx];
        if (!target || item.type !== target.type) return false;
        if (item.type === 'file' && target.type === 'file') return item.path === target.path;
        if (item.type === 'image' && target.type === 'image') return item.dataBase64 === target.dataBase64 && item.mimeType === target.mimeType;
        return true;
      });
      if (sameItems) {
        return droppedContext
          ? current.filter((item) => item.type !== 'context' || item.scope === attachmentScope)
          : current;
      }
      return [...scopedContexts, ...attachmentsFromDraft(draft.attachments, attachmentScope)];
    });
  }, [draft.attachments, attachmentScope]);

  const syncAttachments = useCallback((next: LaunchAttachment[]) => {
    setLaunchAttachments(next);
    change({ attachments: attachmentPayload(next) });
  }, [change]);

  const attachments = useLauncherAttachments({
    scope: attachmentScope,
    items: launchAttachments,
    onChange: syncAttachments,
    enabled: shown && nativeAvailable && !busy,
    draft: draft.goal,
    onEdit: (text) => change({ goal: text }),
  });

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    attachments.addImages(files);
  }

  function insertPromptDocument(document: PromptDocument) {
    const text = document.body.trim();
    if (!text) return;
    const current = memory.draft.goal;
    const nextGoal = current.trim() ? `${current.trimEnd()}\n\n${text}` : text;
    change({ goal: nextGoal });
    goalField.current?.focus({ preventScroll: true });
  }

  function selectWorkspace(nextValue: string) {
    if (!nextValue || nextValue.startsWith('group:')) return;
    const trimmed = nextValue.trim();
    if (!trimmed) return;
    const resolved =
      resolveLocalWorkspaceSelection(nextValue, {
        businessRepositoryOptions,
        availableProjects: projects,
      }) ??
      resolveLocalWorkspaceSelection(`custom:${trimmed}`, {
        businessRepositoryOptions,
        availableProjects: projects,
      });
    const nextDir = resolved ? resolved.directory : trimmed;
    if (!nextDir) return;
    const nextProject = resolved?.projectId ? { id: resolved.projectId, directory: nextDir } : null;
    change({
      workspaceDir: nextDir,
      project: nextProject,
      ...(nextDir !== directory ? { baseRef: null } : {}),
    });
  }

  function browseDirectory() {
    if (!nativeAvailable) return;
    void pickFolder({ directory: true, multiple: false }).then((picked) => {
      if (typeof picked === 'string' && picked.trim()) {
        const clean = picked.trim();
        const match = resolveLocalWorkspaceSelection(`custom:${clean}`, {
          businessRepositoryOptions,
          availableProjects: projects,
        });
        change({
          workspaceDir: clean,
          project: match?.projectId ? { id: match.projectId, directory: clean } : null,
          ...(clean !== directory ? { baseRef: null } : {}),
        });
      }
    }).catch(() => {});
  }

  const members = useMemo(() => draftMembers(draft, tools, roleText, worktrees), [draft, tools, roleText, worktrees]);
  const effectiveGoal = useMemo(
    () => composePromptWithContexts(draft.goal, launchAttachments, { zh: i18n.language.startsWith('zh') }),
    [draft.goal, launchAttachments, i18n.language],
  );
  const input = useMemo(
    () => launchInput({ ...draft, goal: effectiveGoal }, members, t('sessions.teamDefaultName'), launchable),
    [draft, effectiveGoal, members, t, launchable],
  );
  const issues = useMemo(() => validateTeamDraft(input), [input]);
  const unavailable = members.some((member) => !launchable.some((tool) =>
    tool.id === member.toolId && (member.launchMode !== 'acp' || hasAcpChat(tool))
      && (member.permissionProfile !== 'auto_yolo' || launchYoloSupport(tool, member.launchMode ?? 'terminal').available),
  ));
  const cycle = issues.find((issue) => issue.kind === 'task_cycle')?.cycle;
  const taskName = (key: string) => {
    const title = draft.tasks.find((task) => task.clientKey === key)?.title.trim();
    return title ? `${key} · ${title}` : key;
  };
  const cycleNames = cycle && (cycle.length > 13 ? [...cycle.slice(0, 12).map(taskName), '…', taskName(cycle[0])] : cycle.map(taskName));

  /** A task never keeps a member that is gone, nor one that would review its own work. */
  function setMembers(next: CreateTeamMemberInput[] | null, combo: TeamComboId = draft.combo) {
    const base = { ...memory.draft, combo, members: next };
    const shownMembers = draftMembers(base, tools, roleText, worktrees);
    const ids = new Set(shownMembers.map((member) => member.id));
    change({
      combo, members: next,
      openMembers: draft.openMembers.filter((id) => ids.has(id)),
      tasks: draft.tasks.map((task) => {
        const assignedMemberId = ids.has(task.assignedMemberId) ? task.assignedMemberId : '';
        return { ...task, assignedMemberId, gateReviewerMemberId: task.gateKind === 'reviewer' ? chooseReviewer(shownMembers, assignedMemberId, task.gateReviewerMemberId) : task.gateReviewerMemberId };
      }),
    });
  }
  async function chooseCombo(combo: TeamComboId) {
    if (draft.members && !await confirmAction(t('sessions.teamComboReplace'), () => !memory.action.busy, { title: t('sessions.teamComboReplaceTitle'), confirmLabel: t('sessions.teamComboReplaceAction') })) return;
    setMembers(null, combo);
  }
  function updateMember(index: number, patch: Partial<CreateTeamMemberInput>) {
    setMembers(members.map((member, at) => at === index ? { ...member, ...patch } : patch.isLead ? { ...member, isLead: false } : member));
  }
  function addMember() {
    const pool = suggestedTools(tools, draft.preferredToolId);
    const tool = pool[members.length % Math.max(1, pool.length)];
    if (!tool) return;
    const { name: role, prompt: rolePrompt } = roleText('worker');
    const taken = new Set(members.map((member) => member.name.trim()));
    let name = role;
    for (let n = 2; taken.has(name); n++) name = `${role} ${n}`;
    setMembers([...members, { id: createDraftMemberId(), name, role, rolePrompt, isLead: !members.length, toolId: tool.id, model: '', ...memberStart(tool), sharedDirectory: !worktrees }]);
  }
  function removeMember(index: number) {
    if (members.length < 2) return;
    const next = members.filter((_, at) => at !== index);
    if (!next.some((member) => member.isLead)) next[0] = { ...next[0], isLead: true };
    setMembers(next);
    addMemberButton.current?.querySelector('button')?.focus();
  }
  const updateTask = (index: number, patch: Partial<EditableTask>) => change({ tasks: draft.tasks.map((task, at) => at === index ? { ...task, ...patch } : task) });
  function removeTask(index: number) {
    const key = draft.tasks[index].clientKey;
    change({ tasks: draft.tasks.filter((_, at) => at !== index).map((task) => ({ ...task, dependsOn: task.dependsOn.filter((item) => item !== key) })) });
  }
  async function clear() {
    if (!await confirmAction(t('sessions.teamDraftClearConfirm'), () => !memory.action.busy, { title: t('sessions.teamDraftClear'), confirmLabel: t('sessions.teamDraftClear'), destructive: true })) return;
    const { workspaceDir, project, preferredToolId, baseRef } = memory.draft;
    setLaunchAttachments([]);
    changeLaunch(memory, { draft: { ...newTeamDraft({ directory: workspaceDir, projectId: project?.id, toolId: preferredToolId, baseRef }) }, action: { busy: false, error: '' } });
    goalField.current?.focus();
  }

  const ready = !issues.length && !unavailable && launchable.length > 0 && nativeAvailable && !attachments.busy && !promptReading;
  async function submit() {
    // The memory and not the state of this render: a second click, or a page opened anew, must see it.
    if (memory.action.busy || !ready) return;
    changeLaunch(memory, { action: { busy: true, error: '' } });
    let failure = '';
    try {
      const { draft: sent } = memory;
      const absent = await scan.current ?? missing;
      const found = installedTools(enabled, absent);
      const chosen = (from: readonly AdapterDescriptor[]) => draftMembers(sent, from, roleText, worktrees).map((member) => member.toolId).join('\n');
      if (chosen(found) !== chosen(tools)) {
        setMissing(absent);
        failure = t('sessions.teamToolsChanged');
        return;
      }
      const probe = checked?.directory === directory ? checked : await probeWorktreeInfo(directory, sent.baseRef, sent.goal);
      if (probe.worktrees !== worktrees && !sent.members) {
        // Not what the page said would happen, so it is not done without another look.
        setChecked(probe);
        failure = t('sessions.teamPlanChanged');
        return;
      }
      const submittedGoal = composePromptWithContexts(sent.goal, launchAttachments, { zh: i18n.language.startsWith('zh') });
      const detail = await agentTeam.create(
        launchInput(
          { ...sent, goal: submittedGoal },
          draftMembers(sent, tools, roleText, probe.worktrees),
          t('sessions.teamDefaultName'),
          launchable,
        ),
      );
      setLaunchAttachments([]);
      finishLaunch(memory);
      onCreated(detail, sent.autoLaunch);
    } catch (reason) {
      failure = formatFailure(reason, t('sessions.teamCreateFailed'), '');
    } finally {
      changeLaunch(memory, { action: { busy: false, error: failure } });
    }
  }

  function issueText(issue: TeamDraftValidationIssue): string {
    if (issue.kind === 'task_cycle') return t('sessions.teamCycleDetected', { cycle: cycleNames?.join(' → ') });
    if (issue.kind === 'invalid_guardrail') return t(`sessions.teamInvalidLimit_${issue.field}`);
    const text = t(`sessions.teamIssue_${issue.kind}`);
    if (!('index' in issue)) return text;
    const member = issue.kind === 'missing_member_name' || issue.kind === 'missing_member_tool' || issue.kind === 'member_size';
    return t('sessions.teamIssueAt', { place: member ? members[issue.index].name.trim() || t('sessions.teamMemberNumber', { number: issue.index + 1 }) : taskName(draft.tasks[issue.index].clientKey), text });
  }
  const blocked = issues[0] ? issueText(issues[0]) : !launchable.length || unavailable ? t('sessions.teamNoTools') : '';
  const hasTerminalMembers = members.some((member) => member.launchMode === 'terminal');
  const hasBinaryAttachments = draft.attachments.length > 0;

  return <StagePage
    frame={frame} view="team-new" narrow hidden={!shown} title={t('sessions.teamCreateTitle')} onBack={onBack}
    footer={<>
      <p className={styles.blocked} role="status" data-team-create-blocked="">{busy ? t('sessions.teamCreating') : blocked}</p>
      {draft.touched && <Button variant="ghost" disabled={busy} data-team-draft-clear="" onClick={() => void clear()}>{t('sessions.teamDraftClear')}</Button>}
      <Button variant="primary" loading={busy} disabled={busy || !ready} data-dialog-save="" data-team-create-submit="" onClick={() => void submit()}>
        {t(draft.autoLaunch ? 'sessions.teamStartSubmit' : 'sessions.teamCreateSubmit')}
      </Button>
    </>}
  >
    <div className={styles.form} data-team-launch-dialog="" inert={busy}>
      {offers.map((offer, index) => {
        const hasGoal = Boolean(offer.goal?.trim());
        const hasRoster = Boolean(offer.members?.length);
        const offerLabel = hasRoster && offer.sourceLabel
          ? t('sessions.teamOfferCloned', { name: offer.sourceLabel })
          : hasGoal
            ? t('sessions.teamOfferWaiting', { goal: teamNameOf(offer.goal!) })
            : t('sessions.teamDraftKept');
        const actionLabel = hasRoster
          ? t('sessions.teamOfferUseCloned')
          : hasGoal
            ? t('sessions.teamOfferGoal')
            : t('sessions.teamOfferDirectory');
        return <div key={index} className={styles.offer} role="status" data-team-offer="">
          <span title={offer.goal?.trim() || offer.sourceLabel || undefined}>{offerLabel}</span>
          <Button size="sm" data-team-offer-take="" onClick={() => {
            const nextScope = offer.directory?.trim() || attachmentScope;
            const replacesGoalOrRoster = Boolean(offer.goal?.trim() || offer.members?.length);
            setLaunchAttachments((current) =>
              current.filter((item) => item.type !== 'context' || (!replacesGoalOrRoster && item.scope === nextScope)),
            );
            takeOffer(memory, offer);
            goalField.current?.focus();
          }}>{actionLabel}</Button>
          <IconButton size="sm" aria-label={t('sessions.teamOfferDismiss')} icon={<Icon name="close" size={13} />} onClick={() => { dropOffer(memory, offer); goalField.current?.focus(); }} />
        </div>;
      })}

      <div className={styles.goal}>
        <label className={styles.goalLabel} htmlFor="team-goal-input">
          <span>{t('sessions.teamGoalQuestion')}</span>
        </label>
        <div className={styles.goalInputWrap}>
          <TaskInput
            id="team-goal-input"
            field={goalField}
            suggestions={taskSuggestions}
            active={shown && !busy}
            source="team-launch"
            directory={directory || null}
            context={promptContext}
            rows={3}
            data-team-goal-input=""
            value={draft.goal}
            placeholder={t('sessions.teamGoalPlaceholder')}
            onChange={(goal) => change({ goal })}
            onReading={setPromptReading}
            onAttachChanges={attachments.attachChanges}
            onPaste={handlePaste}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !withMod(event) || event.repeat || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void submit();
            }}
          />
        </div>

        {(launchAttachments.length > 0 || attachments.pending.length > 0) && (
          <div className={styles.attachmentRow} data-team-attachments="">
            {launchAttachments.map((item) => (
              <span key={item.id} className={styles.attachmentChip}>
                <Icon name={item.type === 'image' ? 'image' : item.type === 'context' ? 'gitCompare' : 'file'} size={12} />
                <span>{item.type === 'context' ? item.label : item.name}</span>
                <button
                  type="button"
                  className={styles.attachmentRemove}
                  aria-label={t('sessions.teamRemoveSelection', { title: item.type === 'context' ? item.label : item.name })}
                  onClick={() => attachments.remove([item])}
                >
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
            {attachments.pending.map((item) => (
              <span key={item.id} className={styles.attachmentChip}>
                <Icon name="image" size={12} />
                <span>{item.name}…</span>
              </span>
            ))}
          </div>
        )}

        {attachments.errors.length > 0 && (
          <p className={styles.error} role="alert">{attachments.errors[0]}</p>
        )}
        {hasBinaryAttachments && hasTerminalMembers && (
          <p className={styles.mutedHint}>{t('sessions.teamCommandAttachmentTerminalHint')}</p>
        )}

        <div className={styles.goalToolbar}>
          <div className={styles.goalTools}>
            <Button
              size="sm"
              variant="ghost"
              disabled={!shown || busy || !nativeAvailable}
              data-team-goal-mention=""
              onClick={() => taskSuggestions.current?.open('@')}
            >
              @
            </Button>
            {nativeAvailable && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || attachments.busy}
                icon={<Icon name="paperclip" size={13} />}
                data-team-goal-attach=""
                onClick={() => void attachments.pickFiles(directory || null)}
              >
                {t('sessions.teamCommandAttachFile')}
              </Button>
            )}
            {nativeAvailable && (
              <PromptPicker
                compact
                context={promptContext}
                sourceKey="team-launch"
                active={shown && !busy}
                workspaces={businessWorkspaces as BusinessWorkspace[]}
                disabled={busy}
                onPick={insertPromptDocument}
              />
            )}
          </div>
        </div>

        <div className={styles.workspaceRow}>
          <div className={styles.workspacePick}>
            <FilterSelect
              className={styles.workspaceSelect}
              variant="quiet"
              label={t('sessions.teamWorkspaceLabel')}
              value={workspaceValue}
              placeholder={t('sessions.teamWorkspacePlaceholder')}
              options={workspaceOptions}
              searchable
              creatable
              createLabel={(typed) => t('sessions.teamUseDirectory', { path: typed })}
              onPickFolder={nativeAvailable ? browseDirectory : undefined}
              pickFolderLabel={t('sessions.teamPickDirectory')}
              triggerData={{ 'data-team-workspace-input': '' }}
              onChange={selectWorkspace}
            />
          </div>
          {directory && worktrees && nativeAvailable && (
            <div className={styles.basePick}>
              <GitRefSelect
                kind="base"
                compact
                creatable
                label={t('sessions.teamBaseRefLabel')}
                value={committedBase}
                options={baseOptions}
                placeholder={probeBusy ? t('sessions.worktreeBaseLoading') : t('sessions.launcherSettingsDefault')}
                triggerData={{ 'data-team-base-ref': '' }}
                onChange={(ref) => change({ baseRef: ref.trim() || null })}
              />
              <IconButton
                size="sm"
                variant="ghost"
                disabled={probeBusy}
                aria-label={t('sessions.worktreeBaseRefresh')}
                title={t('sessions.worktreeBaseRefresh')}
                icon={<Icon name="refresh" size={12} />}
                onClick={() => setProbeSeq((seq) => seq + 1)}
              />
            </div>
          )}
        </div>
      </div>

      {looksSmall(draft.goal) && <p className={styles.mutedHint} data-team-small-goal="">{t('sessions.teamSmallGoal')}</p>}
      {error && <p className={styles.error} role="alert" data-team-create-error="">{error}</p>}

      <section className={styles.section} aria-label={t('sessions.teamView_members')}>
        <div className={styles.comboHead}>
          <strong>{t('sessions.teamView_members')}</strong>
          <Segmented<TeamComboId>
            size="sm"
            label={t('sessions.teamComboLabel')}
            value={draft.combo}
            onChange={(combo) => void chooseCombo(combo)}
            options={TEAM_COMBOS.map(({ id }) => ({ value: id, label: t(`sessions.teamCombo_${id}`) }))}
          />
        </div>
        <p className={styles.mutedHint}>
          {t(draft.members ? 'sessions.teamComboChanged' : `sessions.teamComboHint_${draft.combo}`)}
          {draft.members && (
            <>
              {' '}
              <button type="button" className={styles.link} data-team-combo-reset="" onClick={() => void chooseCombo(draft.combo)}>
                {t('sessions.teamComboReset')}
              </button>
            </>
          )}
        </p>
        {(!launchable.length || unavailable) && <p role="alert" className={styles.error}>{t('sessions.teamNoTools')}</p>}
        <ul className={styles.memberList}>
          {members.map((member, index) => {
            const id = member.id ?? String(index);
            return (
              <TeamMemberRow
                key={id}
                member={member}
                index={index}
                tools={launchable}
                missing={missing}
                open={draft.openMembers.includes(id)}
                removable={members.length > 1}
                roleText={roleText}
                tooLong={issues.some((issue) => issue.kind === 'member_size' && issue.index === index)}
                onToggle={() => look({ openMembers: memory.draft.openMembers.includes(id) ? memory.draft.openMembers.filter((item) => item !== id) : [...memory.draft.openMembers, id] })}
                onChange={(patch) => updateMember(index, patch)}
                onRemove={() => removeMember(index)}
              />
            );
          })}
        </ul>
        <div ref={addMemberButton}>
          <Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />} disabled={!launchable.length} data-team-add-member="" onClick={addMember}>
            {t('sessions.teamAddMember')}
          </Button>
        </div>
      </section>

      <section className={styles.section} aria-label={t('sessions.teamOrchestrationModeLabel')}>
        <div className={styles.comboHead}>
          <strong>{t('sessions.teamOrchestrationModeLabel')}</strong>
          <Segmented<OrchestrationMode>
            size="sm"
            label={t('sessions.teamOrchestrationModeLabel')}
            value={draft.orchestrationMode}
            onChange={(orchestrationMode) => change({ orchestrationMode })}
            options={ORCHESTRATION_MODES.map((mode) => ({ value: mode, label: t(`sessions.teamMode_${mode}`) }))}
          />
        </div>
        <p className={styles.mutedHint}>{t(`sessions.teamModeHint_${draft.orchestrationMode}`)}</p>
      </section>

      <TeamPlan
        members={members}
        tools={tools}
        autoLaunch={draft.autoLaunch}
        worktrees={worktrees}
        baseRef={committedBase || null}
        prepareCommand={prepareCommand}
      />

      <details className={styles.optional} open={draft.tasksOpen} data-team-optional="tasks" onToggle={(event) => { if (event.currentTarget.open !== memory.draft.tasksOpen) look({ tasksOpen: event.currentTarget.open }); }}>
        <summary>{t('sessions.teamInitialTasks')}<span>{draft.tasks.length ? t('sessions.teamInitialTasksCount', { count: draft.tasks.length }) : t('sessions.teamInitialTasksNone')}</span></summary>
        <div className={styles.section}>
          {draft.tasks.length === 0 && <p className={styles.mutedHint}>{t('sessions.teamInitialTasksEmpty')}</p>}
          {draft.tasks.map((task, index) => <div key={task.clientKey} className={styles.taskCard} data-team-task-draft={index} data-in-cycle={cycle?.includes(task.clientKey) || undefined}>
            <div className={styles.taskTop}>
              <span className={styles.taskKey}>{task.clientKey}</span>
              <input type="text" aria-label={t('sessions.teamTaskTitlePlaceholder')} className={styles.taskTitle} value={task.title} placeholder={t('sessions.teamTaskTitlePlaceholder')}
                onChange={(event) => updateTask(index, { title: event.currentTarget.value })} />
              <IconButton size="sm" aria-label={t('sessions.teamRemoveTask')} icon={<Icon name="close" size={13} />} onClick={() => removeTask(index)} />
            </div>
            <TeamTaskFields task={task} members={members} index={index} onChange={(patch) => updateTask(index, patch)} />
            {draft.tasks.length > 1 && <div className={styles.depRow}>
              <span>{t('sessions.teamTaskDependsOn')}</span>
              {draft.tasks.filter((other) => other.clientKey !== task.clientKey).map((other) => {
                const active = task.dependsOn.includes(other.clientKey);
                return <button key={other.clientKey} type="button" className={styles.depChip} aria-pressed={active} data-active={active || undefined}
                  onClick={() => updateTask(index, { dependsOn: active ? task.dependsOn.filter((key) => key !== other.clientKey) : [...task.dependsOn, other.clientKey] })}>
                  {taskName(other.clientKey)}
                </button>;
              })}
            </div>}
          </div>)}
          {cycleNames && <p className={styles.error} role="alert" data-team-cycle-error="">{t('sessions.teamCycleDetected', { cycle: cycleNames.join(' → ') })}</p>}
          <div><Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />} data-team-add-task=""
            onClick={() => change({ tasks: [...draft.tasks, editTask('t' + draft.nextTaskKey)], nextTaskKey: draft.nextTaskKey + 1 })}>{t('sessions.teamAddTask')}</Button></div>
        </div>
      </details>

      <details className={styles.optional} open={draft.settingsOpen} data-team-optional="settings" onToggle={(event) => { if (event.currentTarget.open !== memory.draft.settingsOpen) look({ settingsOpen: event.currentTarget.open }); }}>
        <summary>{t('sessions.teamNameAndLimits')}<span>{t('sessions.teamOptional')}</span></summary>
        <div className={styles.section}>
          <label className={styles.field}>
            <span>{t('sessions.teamNameLabel')}</span>
            <input type="text" data-team-name-input="" value={draft.name} placeholder={teamNameOf(draft.goal) || t('sessions.teamNamePlaceholder')} onChange={(event) => change({ name: event.currentTarget.value })} />
          </label>
          <TeamLimitFields value={draft.limits} onChange={(limits) => change({ limits })} />
          <label className={styles.inlineCheck}>
            <input type="checkbox" checked={draft.autoLaunch} disabled={busy} onChange={(event) => change({ autoLaunch: event.currentTarget.checked })} />
            <span>{t('sessions.teamAutoLaunchMembers')}</span>
          </label>
          <label className={styles.inlineCheck}>
            <input type="checkbox" data-team-lead-only="" checked={draft.leadOnlyPlanning} onChange={(event) => change({ leadOnlyPlanning: event.currentTarget.checked })} />
            <span>{t('sessions.teamLeadOnlyPlanning')}</span>
          </label>
        </div>
      </details>
    </div>
  </StagePage>;
}

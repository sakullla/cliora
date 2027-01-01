import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { Icon } from '../../components/Icon';
import { Button, IconButton, Segmented } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { agentTeam, native, nativeAvailable } from '../../lib/native';
import { withMod } from '../../lib/shortcut';
import { launchYoloSupport, type AdapterDescriptor } from '../../types/native';
import type { CreateTeamMemberInput, TeamDetail } from '../../types/team';
import type { StageFrame } from '../sessions/StageHeader';
import { StagePage } from '../sessions/StagePage';
import { changeLaunch, draftMembers, dropOffer, finishLaunch, launchInput, looksSmall, newTeamDraft, takeOffer, teamNameOf, type TeamDraft, type TeamLaunchMemory } from './launch/launchDraft';
import { TeamMemberRow } from './launch/TeamMemberRow';
import { TeamPlan } from './launch/TeamPlan';
import { chooseReviewer, editTask, type EditableTask } from './taskDraft';
import { createDraftMemberId, installedTools, isTeamTool, memberStart, suggestedTools, TEAM_COMBOS, validateTeamDraft, type TeamComboId, type TeamDraftValidationIssue, type TeamRoleId } from './teamModel';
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
  onCreated: (detail: TeamDetail, autoLaunchMembers: boolean) => void;
};

const CHECK_LIMIT = 4000;

/** Whether a member can get a worktree of its own there. Without a clear no, starting it will tell. */
function worktreesIn(directory: string): Promise<boolean> {
  const read = native.worktreeBasePreview(directory).then((preview) => !(preview && typeof preview === 'object' && preview.available === false), () => true);
  return Promise.race([read, new Promise<boolean>((resolve) => { window.setTimeout(() => resolve(true), CHECK_LIMIT); })]);
}

const NONE_MISSING: ReadonlySet<string> = new Set();
/** The CLIs that are enabled but not on this computer. An unanswered scan says nothing about any. */
function readMissing(): Promise<ReadonlySet<string>> {
  const read = native.scanInstalledToolsFast(false).then(
    (rows) => new Set(Array.isArray(rows) ? rows.filter((row) => row.installed === false).map((row) => row.toolId) : []), () => NONE_MISSING);
  return Promise.race([read, new Promise<ReadonlySet<string>>((resolve) => { window.setTimeout(() => resolve(NONE_MISSING), CHECK_LIMIT); })]);
}

export function TeamLaunchDialog({ memory, shown, frame, onBack, tools: enabled, onCreated }: TeamLaunchDialogProps) {
  const { t } = useTranslation();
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
  const addMemberButton = useRef<HTMLDivElement>(null);
  useEffect(() => { if (shown) goalField.current?.focus({ preventScroll: true }); }, [shown]);

  const directory = draft.workspaceDir.trim();
  const [checked, setChecked] = useState<{ directory: string; worktrees: boolean } | null>(null);
  useEffect(() => {
    if (!shown || !directory || !nativeAvailable) return;
    let live = true;
    // A path that is being typed is not read letter by letter.
    const timer = window.setTimeout(() => { void worktreesIn(directory).then((worktrees) => { if (live) setChecked({ directory, worktrees }); }); }, 200);
    return () => { live = false; window.clearTimeout(timer); };
  }, [shown, directory]);
  const worktrees = checked?.directory === directory ? checked.worktrees : true;

  const members = useMemo(() => draftMembers(draft, tools, roleText, worktrees), [draft, tools, roleText, worktrees]);
  const input = useMemo(() => launchInput(draft, members, t('sessions.teamDefaultName')), [draft, members, t]);
  const issues = useMemo(() => validateTeamDraft(input), [input]);
  const unavailable = members.some((member) => !launchable.some((tool) =>
    tool.id === member.toolId && (member.launchMode !== 'acp' || tool.acp?.state === 'supported')
      && (member.permissionProfile !== 'auto_yolo' || launchYoloSupport(tool, member.launchMode ?? 'terminal').available),
  ));
  const cycle = issues.find((issue) => issue.kind === 'task_cycle')?.cycle;
  const taskName = (key: string) => {
    const title = draft.tasks.find((task) => task.clientKey === key)?.title.trim();
    return title ? `${key} · ${title}` : key;
  };
  const cycleNames = cycle && (cycle.length > 13 ? [...cycle.slice(0, 12).map(taskName), '…', taskName(cycle[0])] : cycle.map(taskName));

  const change = (patch: Partial<TeamDraft>) => changeLaunch(memory, { draft: { ...memory.draft, touched: true, ...patch } });
  /** Folding something is no change of the draft. */
  const look = (patch: Partial<TeamDraft>) => changeLaunch(memory, { draft: { ...memory.draft, ...patch } });

  /** A task never keeps a member that is gone, nor one that would review its own work. */
  function setMembers(next: CreateTeamMemberInput[] | null, combo: TeamComboId = draft.combo) {
    const base = { ...memory.draft, combo, members: next };
    const ids = new Set(draftMembers(base, tools, roleText, worktrees).map((member) => member.id));
    const shownMembers = draftMembers(base, tools, roleText, worktrees);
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
    const { workspaceDir, project, preferredToolId } = memory.draft;
    changeLaunch(memory, { draft: { ...newTeamDraft({ directory: workspaceDir, projectId: project?.id, toolId: preferredToolId }) }, action: { busy: false, error: '' } });
    goalField.current?.focus();
  }

  const ready = !issues.length && !unavailable && launchable.length > 0 && nativeAvailable;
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
      const possible = checked?.directory === directory ? checked.worktrees : await worktreesIn(directory);
      if (possible !== worktrees && !sent.members) {
        // Not what the page said would happen, so it is not done without another look.
        setChecked({ directory, worktrees: possible });
        failure = t('sessions.teamPlanChanged');
        return;
      }
      const detail = await agentTeam.create(launchInput(sent, draftMembers(sent, tools, roleText, possible), t('sessions.teamDefaultName')));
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
  const goalMissing = issues.some((issue) => issue.kind === 'missing_goal');

  return <StagePage
    frame={frame} view="team-new" narrow hidden={!shown} title={t('sessions.teamCreateTitle')} onBack={onBack}
    footer={<>
      <label className={styles.inlineCheck}>
        <input type="checkbox" checked={draft.autoLaunch} disabled={busy} onChange={(event) => change({ autoLaunch: event.currentTarget.checked })} />
        <span>{t('sessions.teamAutoLaunchMembers')}</span>
      </label>
      <p className={styles.blocked} role="status" data-team-create-blocked="">{busy ? t('sessions.teamCreating') : blocked}</p>
      {draft.touched && <Button variant="ghost" disabled={busy} data-team-draft-clear="" onClick={() => void clear()}>{t('sessions.teamDraftClear')}</Button>}
      <Button variant="primary" loading={busy} disabled={busy || !ready} data-dialog-save="" data-team-create-submit="" onClick={() => void submit()}>
        {t(draft.autoLaunch ? 'sessions.teamStartSubmit' : 'sessions.teamCreateSubmit')}
      </Button>
    </>}
  >
    <div className={styles.form} data-team-launch-dialog="" inert={busy}>
      {offers.map((offer, index) => <div key={index} className={styles.offer} role="status" data-team-offer="">
        <span title={offer.goal?.trim() || undefined}>{offer.goal?.trim() ? t('sessions.teamOfferWaiting', { goal: teamNameOf(offer.goal) }) : t('sessions.teamDraftKept')}</span>
        <Button size="sm" data-team-offer-take="" onClick={() => { takeOffer(memory, offer); goalField.current?.focus(); }}>{t(offer.goal?.trim() ? 'sessions.teamOfferGoal' : 'sessions.teamOfferDirectory')}</Button>
        <IconButton size="sm" aria-label={t('sessions.teamOfferDismiss')} icon={<Icon name="close" size={13} />} onClick={() => { dropOffer(memory, offer); goalField.current?.focus(); }} />
      </div>)}
      <div className={styles.goal}>
        <label>
          <span>{t('sessions.teamGoalQuestion')}</span>
          <textarea ref={goalField} rows={3} data-team-goal-input="" value={draft.goal} placeholder={t('sessions.teamGoalPlaceholder')}
            onChange={(event) => change({ goal: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !withMod(event) || event.repeat || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void submit();
            }} />
        </label>
        <div className={styles.pathRow}>
          <Icon name="folder" size={15} />
          <input type="text" data-team-workspace-input="" aria-label={t('sessions.teamWorkspaceLabel')} value={draft.workspaceDir} title={draft.workspaceDir}
            placeholder={t('sessions.teamWorkspacePlaceholder')} onChange={(event) => change({ workspaceDir: event.currentTarget.value })} />
          {nativeAvailable && <Button size="sm" variant="ghost" onClick={() => {
            void pickFolder({ directory: true, multiple: false }).then((picked) => { if (typeof picked === 'string' && picked) change({ workspaceDir: picked }); }).catch(() => {});
          }}>{t('sessions.teamPickDirectory')}</Button>}
        </div>
      </div>
      {looksSmall(draft.goal) && <p className={styles.mutedHint} data-team-small-goal="">{t('sessions.teamSmallGoal')}</p>}
      {error && <p className={styles.error} role="alert" data-team-create-error="">{error}</p>}

      <section className={styles.section} aria-label={t('sessions.teamPanel_members')}>
        <div className={styles.comboHead}>
          <strong>{t('sessions.teamPanel_members')}</strong>
          <Segmented<TeamComboId> size="sm" label={t('sessions.teamComboLabel')} value={draft.combo} onChange={(combo) => void chooseCombo(combo)}
            options={TEAM_COMBOS.map(({ id }) => ({ value: id, label: t(`sessions.teamCombo_${id}`) }))} />
        </div>
        <p className={styles.mutedHint}>{t(draft.members ? 'sessions.teamComboChanged' : `sessions.teamComboHint_${draft.combo}`)}{draft.members && <>
          {' '}<button type="button" className={styles.link} data-team-combo-reset="" onClick={() => void chooseCombo(draft.combo)}>{t('sessions.teamComboReset')}</button>
        </>}</p>
        {(!launchable.length || unavailable) && <p role="alert" className={styles.error}>{t('sessions.teamNoTools')}</p>}
        <ul className={styles.memberList}>
          {members.map((member, index) => {
            const id = member.id ?? String(index);
            return <TeamMemberRow key={id} member={member} index={index} tools={launchable} missing={missing} open={draft.openMembers.includes(id)} removable={members.length > 1} roleText={roleText}
              tooLong={issues.some((issue) => issue.kind === 'member_size' && issue.index === index)}
              onToggle={() => look({ openMembers: memory.draft.openMembers.includes(id) ? memory.draft.openMembers.filter((item) => item !== id) : [...memory.draft.openMembers, id] })}
              onChange={(patch) => updateMember(index, patch)} onRemove={() => removeMember(index)} />;
          })}
        </ul>
        <div ref={addMemberButton}>
          <Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />} disabled={!launchable.length} data-team-add-member="" onClick={addMember}>{t('sessions.teamAddMember')}</Button>
        </div>
      </section>

      <TeamPlan members={members} tools={tools} autoLaunch={draft.autoLaunch} worktrees={worktrees} />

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
            <input type="checkbox" data-team-lead-only="" checked={draft.leadOnlyPlanning} onChange={(event) => change({ leadOnlyPlanning: event.currentTarget.checked })} />
            <span>{t('sessions.teamLeadOnlyPlanning')}</span>
          </label>
        </div>
      </details>
      <p className={styles.mutedHint}>{goalMissing && !draft.touched ? `${t('sessions.teamGoalIsEnough')} ` : ''}{t('sessions.teamZeroResidueNote')}</p>
    </div>
  </StagePage>;
}

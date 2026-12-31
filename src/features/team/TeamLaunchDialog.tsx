import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { FilterSelect } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton, Segmented } from '../../components/ui';
import { agentTeam, nativeAvailable } from '../../lib/native';
import { launchYoloSupport, type AdapterDescriptor } from '../../types/native';
import type {
  CreateTeamInput,
  CreateTeamMemberInput,
  MemberLaunchMode,
  TeamDetail,
} from '../../types/team';
import {
  buildDefaultTeamMembers,
  createDraftMemberId,
  inferRolePresetId,
  isTeamTool,
  TEAM_ROLE_PRESETS,
  validateTeamDraft,
  type TeamRolePresetId,
} from './teamModel';
import { chooseReviewer, editTask, taskInput, type EditableTask } from './taskDraft';
import { limitDraft, parseLimits, TeamLimitFields } from './TeamLimitFields';
import { TeamTaskFields } from './TeamTaskFields';
import type { StageFrame } from '../sessions/StageHeader';
import { StagePage } from '../sessions/StagePage';
import styles from './TeamLaunchDialog.module.css';
import { errorMessage } from '../../lib/feedback';

export type TeamLaunchDialogProps = {
  /** A draft exists. It stays while another view is in front. */
  open: boolean;
  shown: boolean;
  frame: StageFrame;
  onBack: () => void;
  tools: AdapterDescriptor[];
  defaultWorkspaceDir?: string | null;
  defaultProjectId?: string | null;
  preferredToolId?: string | null;
  onCreated: (detail: TeamDetail, autoLaunchMembers: boolean) => Promise<void> | void;
  /** The draft is done with: created or given up. */
  onClose: () => void;
};

export function TeamLaunchDialog(props: TeamLaunchDialogProps) {
  return props.open ? <TeamLaunchForm {...props} /> : null;
}

function TeamLaunchForm({
  shown,
  frame,
  onBack,
  tools,
  defaultWorkspaceDir,
  defaultProjectId: initialProjectId,
  preferredToolId,
  onCreated,
  onClose,
}: TeamLaunchDialogProps) {
  const { t } = useTranslation();
  const launchableTools = useMemo(
    () => tools.filter(isTeamTool),
    [tools],
  );

  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [initialDirectory] = useState(() => defaultWorkspaceDir?.trim() ?? '');
  const [workspaceDir, setWorkspaceDir] = useState(initialDirectory);
  const [defaultProjectId] = useState(initialProjectId);
  const [limits, setLimits] = useState(() => limitDraft());
  const [leadOnlyPlanning, setLeadOnlyPlanning] = useState(false);
  const [members, setMembers] = useState<CreateTeamMemberInput[]>([]);
  const [tasks, setTasks] = useState<EditableTask[]>([]);
  const nextTaskKey = useRef(1);
  const [autoLaunch, setAutoLaunch] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  // While a user is editing, adapter refreshes must not reset their form.
  useEffect(() => {
    if (members.length || !launchableTools.length) return;
    setMembers(buildDefaultTeamMembers(launchableTools, preferredToolId).map((member) => ({
      ...member, id: createDraftMemberId(),
    })));
  }, [members.length, launchableTools, preferredToolId]);

  const draftInput = useMemo<CreateTeamInput>(() => {
    const { maxTotalWakes, ...guardrails } = parseLimits(limits);
    const normalizedMembers: CreateTeamMemberInput[] = members.map((member) => ({
      ...member,
      model: member.launchMode === 'acp' && member.model?.trim() ? member.model.trim() : null,
      rolePrompt: member.rolePrompt?.trim() ?? '',
    }));
    return {
      name: name.trim(),
      goal: goal.trim(),
      projectId: initialDirectory === workspaceDir.trim() ? defaultProjectId ?? null : null,
      workspaceDir: workspaceDir.trim(),
      ...guardrails,
      maxGateRetries: Number(limits.maxGateRetries),
      config: { maxTotalWakes, leadOnlyPlanning },
      members: normalizedMembers,
      tasks: tasks.map((task) => ({ ...taskInput(task), clientKey: task.clientKey })),
    };
  }, [name, goal, defaultProjectId, initialDirectory, workspaceDir, limits, leadOnlyPlanning, members, tasks]);

  const issues = useMemo(() => validateTeamDraft(draftInput), [draftInput]);

  const unavailable = members.some((member) => !launchableTools.some((tool) =>
    tool.id === member.toolId && (member.launchMode !== 'acp' || tool.acp?.state === 'supported')
      && (member.permissionProfile !== 'auto_yolo' || launchYoloSupport(tool, member.launchMode ?? 'terminal').available),
  ));

  function addMember() {
    const nextTool = launchableTools[members.length % Math.max(1, launchableTools.length)];
    if (!nextTool) return;
    const workerPreset = TEAM_ROLE_PRESETS.find((p) => p.id === 'worker');
    setMembers((prev) => [
      ...prev,
      {
        id: createDraftMemberId(),
        name: `${nextTool.name} #${prev.length + 1}`,
        role: workerPreset?.role ?? 'Worker',
        rolePrompt: workerPreset?.rolePrompt ?? '',
        isLead: prev.length === 0,
        toolId: nextTool.id,
        launchMode: nextTool.acp?.state === 'supported' ? 'acp' : 'terminal',
        model: '',
        permissionProfile: nextTool.acp?.state === 'supported' ? 'workspace_safe' : 'manual',
        sharedDirectory: false,
      },
    ]);
  }

  function applyRolePreset(index: number, presetId: TeamRolePresetId) {
    if (presetId === 'custom') return;
    const preset = TEAM_ROLE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    updateMember(index, { role: preset.role, rolePrompt: preset.rolePrompt });
  }

  function updateMember(index: number, patch: Partial<CreateTeamMemberInput>) {
    setMembers((prev) =>
      prev.map((member, idx) => {
        if (patch.isLead) {
          return idx === index ? { ...member, ...patch, isLead: true } : { ...member, isLead: false };
        }
        return idx === index ? { ...member, ...patch } : member;
      }),
    );
  }

  function removeMember(index: number) {
    const removedId = members[index]?.id ?? null;
    const nextMembers = members.length <= 1 ? members : members.filter((_, idx) => idx !== index);
    if (nextMembers.length === members.length) return;
    if (!nextMembers.some((m) => m.isLead) && nextMembers[0]) {
      nextMembers[0] = { ...nextMembers[0], isLead: true };
    }
    setMembers(nextMembers);
    if (removedId) {
      setTasks((prev) => prev.map((task) => {
        const assignedMemberId = task.assignedMemberId === removedId ? '' : task.assignedMemberId;
        return {
          ...task, assignedMemberId,
          gateReviewerMemberId: chooseReviewer(nextMembers, assignedMemberId, task.gateReviewerMemberId),
        };
      }));
    }
  }

  function addTask() {
    const task = editTask('t' + nextTaskKey.current++);
    setTasks((prev) => [...prev, task]);
  }

  function updateTask(index: number, patch: Partial<EditableTask>) {
    setTasks((prev) => prev.map((task, idx) => (idx === index ? { ...task, ...patch } : task)));
  }

  function toggleTaskDep(taskIndex: number, depKey: string) {
    setTasks((prev) =>
      prev.map((task, idx) => {
        if (idx !== taskIndex) return task;
        const exists = task.dependsOn.includes(depKey);
        return {
          ...task,
          dependsOn: exists
            ? task.dependsOn.filter((item) => item !== depKey)
            : [...task.dependsOn, depKey],
        };
      }),
    );
  }

  function removeTask(index: number) {
    setTasks((prev) => {
      const removedKey = prev[index]?.clientKey;
      return prev
        .filter((_, idx) => idx !== index)
        .map((task) => ({
          ...task,
          dependsOn: removedKey ? task.dependsOn.filter((d) => d !== removedKey) : task.dependsOn,
        }));
    });
  }

  async function handleSubmit() {
    if (submitting || issues.length > 0 || unavailable || !nativeAvailable) return;
    setSubmitting(true);
    setError('');
    try {
      const detail = await agentTeam.create(draftInput);
      await onCreated(detail, autoLaunch);
      onClose();
    } catch (err) {
      const message = errorMessage(err);
      setError(message || t('sessions.teamCreateFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  const cycle = issues.find((i) => i.kind === 'task_cycle')?.cycle;
  const cyclePreview = cycle && cycle.length > 13 ? [...cycle.slice(0, 12), '…', cycle[0]] : cycle;

  return (
    <StagePage
      frame={frame}
      view="team-new"
      hidden={!shown}
      backDisabled={submitting}
      title={t('sessions.teamCreateTitle')}
      hint={t('sessions.teamCreateHint')}
      onBack={onBack}
      footer={
        <>
          <label className={styles.footerCheck}>
            <input
              type="checkbox"
              checked={autoLaunch}
              onChange={(event) => setAutoLaunch(event.currentTarget.checked)}
            />
            <span>{t('sessions.teamAutoLaunchMembers')}</span>
          </label>
          <span className="dialog-footer-gap" />
          <Button disabled={submitting} onClick={onClose}>{t('common.dialog.cancel')}</Button>
          <Button
            variant="primary"
            loading={submitting}
            disabled={submitting || issues.length > 0 || unavailable || !launchableTools.length || !nativeAvailable}
            data-dialog-save=""
            data-team-create-submit=""
            onClick={() => void handleSubmit()}
          >
            {t('sessions.teamCreateSubmit')}
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody} data-team-launch-dialog="" inert={submitting}>
        <div className={styles.grid}>
          <label className={styles.field}>
            <span>{t('sessions.teamNameLabel')}</span>
            <input
              type="text"
              data-team-name-input=""
              value={name}
              placeholder={t('sessions.teamNamePlaceholder')}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <label className={styles.field}>
            <span>{t('sessions.teamWorkspaceLabel')}</span>
            <div className={styles.pathRow}>
              <input
                type="text"
                data-team-workspace-input=""
                value={workspaceDir}
                placeholder={t('sessions.teamWorkspacePlaceholder')}
                onChange={(event) => setWorkspaceDir(event.currentTarget.value)}
              />
              {nativeAvailable && (
                <Button
                  size="sm"
                  onClick={() => {
                    void pickFolder({ directory: true, multiple: false }).then((picked) => {
                      if (typeof picked === 'string' && picked) setWorkspaceDir(picked);
                    }).catch(() => {});
                  }}
                >
                  {t('records.reader.distillMemoryPickProject')}
                </Button>
              )}
            </div>
          </label>
        </div>

        <label className={styles.field}>
          <span>{t('sessions.teamGoalLabel')}</span>
          <textarea
            className={styles.textarea}
            data-team-goal-input=""
            rows={2}
            value={goal}
            placeholder={t('sessions.teamGoalPlaceholder')}
            onChange={(event) => setGoal(event.currentTarget.value)}
          />
        </label>
        {issues.some((item) => item.kind === 'team_size') && (
          <p role="alert" className={styles.error}>{t('sessions.teamIssue_team_size')}</p>
        )}
        {name.trim() && !workspaceDir.trim() && <p className={styles.mutedHint}>{t('sessions.teamIssue_empty_workspace')}</p>}
        {name.trim() && !goal.trim() && !tasks.length && <p className={styles.mutedHint}>{t('sessions.teamIssue_missing_goal')}</p>}

        <section className={styles.section}>
          <header className={styles.sectionHead}>
            <strong>{t('sessions.teamMembersHeading', { count: members.length })}</strong>
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon name="plus" size={13} />}
              disabled={!launchableTools.length}
              data-team-add-member=""
              onClick={addMember}
            >
              {t('sessions.teamAddMember')}
            </Button>
          </header>
          {(!launchableTools.length || unavailable) && <p role="alert" className={styles.error}>{t('sessions.teamNoTools')}</p>}
          {members.some((member) => member.launchMode === 'terminal') && (
            <p className={styles.mutedHint}>{t('sessions.teamTerminalHint')}</p>
          )}
          {members.some((member) => member.permissionProfile === 'auto_yolo') && (
            <p role="alert" className={styles.error}>{t('sessions.teamYoloWarning')}</p>
          )}
          <div className={styles.memberList}>
            {members.map((member, index) => {
              const tool = launchableTools.find((item) => item.id === member.toolId) ?? null;
              const acpSupported = tool?.acp?.state === 'supported';
              const mode = member.launchMode ?? 'terminal';
              const yolo = launchYoloSupport(tool, mode).available;
              const presetValue = inferRolePresetId(member.role);
              return (
                <div key={member.id ?? index} className={styles.memberCard} data-team-member-draft={index}>
                  <div className={styles.memberRow}>
                    <input
                      type="text"
                      className={styles.memberName}
                      value={member.name}
                      aria-label={t('sessions.teamMemberName')}
                      placeholder={t('sessions.teamMemberName')}
                      onChange={(event) => updateMember(index, { name: event.currentTarget.value })}
                    />
                    <FilterSelect className={styles.select}
                      label={t('sessions.teamMemberRolePreset')}
                      value={presetValue}
                      options={[
                        { value: 'planner', label: t('sessions.teamRolePreset_planner') },
                        { value: 'worker', label: t('sessions.teamRolePreset_worker') },
                        { value: 'reviewer', label: t('sessions.teamRolePreset_reviewer') },
                        { value: 'custom', label: t('sessions.teamRolePreset_custom') },
                      ]}
                      onChange={(nextPreset) => applyRolePreset(index, nextPreset as TeamRolePresetId)}
                    />
                    <input
                      type="text"
                      className={styles.memberRole}
                      data-team-member-role={index}
                      value={member.role ?? ''}
                      aria-label={t('sessions.teamMemberRole')}
                      placeholder={t('sessions.teamMemberRole')}
                      onChange={(event) => updateMember(index, { role: event.currentTarget.value })}
                    />
                    <label className={styles.leadToggle}>
                      <input
                        type="radio"
                        name="team-lead-radio"
                        checked={Boolean(member.isLead)}
                        onChange={() => updateMember(index, { isLead: true })}
                      />
                      <span>{t('sessions.teamLeadBadge')}</span>
                    </label>
                    {members.length > 1 && (
                      <IconButton
                        size="sm"
                        aria-label={t('sessions.teamRemoveMember')}
                        icon={<Icon name="close" size={13} />}
                        onClick={() => removeMember(index)}
                      />
                    )}
                  </div>
                  <div className={styles.memberControls}>
                    <FilterSelect className={styles.select}
                      label={t('sessions.teamMemberCli')}
                      value={member.toolId}
                      options={launchableTools.map((item) => ({
                        value: item.id,
                        label: item.name,
                        icon: <ToolIcon toolId={item.id} size={14} />,
                      }))}
                      onChange={(nextToolId) => {
                        const next = launchableTools.find((item) => item.id === nextToolId);
                        if (nextToolId === member.toolId) return;
                        const mode = next?.acp?.state === 'supported' ? 'acp' : 'terminal';
                        updateMember(index, {
                          toolId: nextToolId,
                          model: '',
                          launchMode: mode,
                          permissionProfile: mode === 'acp' && member.permissionProfile === 'workspace_safe'
                            ? 'workspace_safe' : 'manual',
                        });
                      }}
                    />
                    <Segmented<MemberLaunchMode>
                      size="sm"
                      label={t('sessions.teamMemberMode')}
                      value={mode}
                      onChange={(nextMode) => {
                        if (nextMode === mode) return;
                        updateMember(index, { launchMode: nextMode, permissionProfile: 'manual', model: '' });
                      }}
                      options={[
                        { value: 'acp', label: t('sessions.acpModeChat'), disabled: !acpSupported },
                        { value: 'terminal', label: t('sessions.acpModeTerminal') },
                      ]}
                    />
                    <input
                      type="text"
                      className={styles.memberModel}
                      disabled={member.launchMode !== 'acp'}
                      data-team-member-model={index}
                      value={member.model ?? ''}
                      aria-label={t('sessions.teamMemberModel')}
                      placeholder={t('sessions.teamMemberModelPlaceholder')}
                      onChange={(event) => updateMember(index, { model: event.currentTarget.value })}
                    />
                    <FilterSelect className={styles.select}
                      label={t('sessions.acpPermissionProfileLabel')}
                      value={member.permissionProfile ?? 'workspace_safe'}
                      options={[
                        { value: 'manual', label: t('sessions.acpPermissionProfile_manual') },
                        ...(mode === 'acp' ? [{ value: 'workspace_safe', label: t('sessions.acpPermissionProfile_workspace_safe') }] : []),
                        ...(yolo ? [{ value: 'auto_yolo', label: t('sessions.acpPermissionProfile_auto_yolo') }] : []),
                      ]}
                      onChange={(profile) => updateMember(index, { permissionProfile: profile })}
                    />
                    <label className={styles.inlineCheck}>
                      <input
                        type="checkbox"
                        checked={Boolean(member.sharedDirectory)}
                        onChange={(event) => updateMember(index, { sharedDirectory: event.currentTarget.checked })}
                      />
                      <span>{t('sessions.teamSharedDirectory')}</span>
                    </label>
                  </div>
                  <textarea
                    rows={2}
                    className={styles.memberRolePrompt}
                    data-team-member-role-prompt={index}
                    value={member.rolePrompt ?? ''}
                    aria-label={t('sessions.teamMemberRolePromptPlaceholder')}
                    placeholder={t('sessions.teamMemberRolePromptPlaceholder')}
                    onChange={(event) => updateMember(index, { rolePrompt: event.currentTarget.value })}
                  />
                  {issues.some((item) => item.kind === 'member_size' && item.index === index) && (
                    <p role="alert" className={styles.error}>{t('sessions.teamIssue_member_size')}</p>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <section className={styles.section}>
          <header className={styles.sectionHead}>
            <strong>{t('sessions.teamInitialTasksHeading', { count: tasks.length })}</strong>
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon name="plus" size={13} />}
              data-team-add-task=""
              onClick={addTask}
            >
              {t('sessions.teamAddTask')}
            </Button>
          </header>
          {tasks.length === 0 ? (
            <p className={styles.mutedHint}>{t('sessions.teamInitialTasksEmpty')}</p>
          ) : (
            <div className={styles.taskList}>
              {tasks.map((task, idx) => (
                <div key={task.clientKey} className={styles.taskCard} data-team-task-draft={idx}>
                  <div className={styles.taskTop}>
                    <span className={styles.taskKey}>{task.clientKey}</span>
                    <input
                      type="text"
                      aria-label={t('sessions.teamTaskTitlePlaceholder')}
                      className={styles.taskTitle}
                      value={task.title}
                      placeholder={t('sessions.teamTaskTitlePlaceholder')}
                      onChange={(event) => updateTask(idx, { title: event.currentTarget.value })}
                    />
                    <IconButton
                      size="sm"
                      aria-label={t('sessions.teamRemoveTask')}
                      icon={<Icon name="close" size={13} />}
                      onClick={() => removeTask(idx)}
                    />
                  </div>
                  <TeamTaskFields task={task} members={members} index={idx} onChange={(patch) => updateTask(idx, patch)} />
                  {tasks.length > 1 && (
                    <div className={styles.depRow}>
                      <span>{t('sessions.teamTaskDependsOn')}</span>
                      {tasks
                        .filter((other) => other.clientKey !== task.clientKey)
                        .map((other) => {
                          const active = task.dependsOn.includes(other.clientKey);
                          return (
                            <button
                              key={other.clientKey}
                              type="button"
                              className={styles.depChip}
                              aria-pressed={active}
                              data-active={active || undefined}
                              onClick={() => toggleTaskDep(idx, other.clientKey)}
                            >
                              {other.clientKey}{other.title ? ` · ${other.title}` : ''}
                            </button>
                          );
                        })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {cyclePreview && (
            <p className={styles.error} role="alert" data-team-cycle-error="">
              {t('sessions.teamCycleDetected', { cycle: cyclePreview.join(' → ') })}
            </p>
          )}
        </section>

        <section className={styles.section}>
          <header className={styles.sectionHead}>
            <strong>{t('sessions.teamGuardrailsHeading')}</strong>
          </header>
          <TeamLimitFields value={limits} onChange={setLimits} />
          <label className={styles.inlineCheck}>
            <input type="checkbox" data-team-lead-only="" checked={leadOnlyPlanning}
              onChange={(event) => setLeadOnlyPlanning(event.target.checked)} />
            {t('sessions.teamLeadOnlyPlanning')}
          </label>
        </section>

        <p className={styles.zeroResidueNote}>
          <Icon name="lock" size={13} />
          <span>{t('sessions.teamZeroResidueNote')}</span>
        </p>

        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
    </StagePage>
  );
}

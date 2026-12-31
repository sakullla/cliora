import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton, Segmented } from '../../components/ui';
import { agentTeam, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor } from '../../types/native';
import type {
  CreateTeamInput,
  CreateTeamMemberInput,
  MemberLaunchMode,
  TeamDetail,
  VerificationGate,
} from '../../types/team';
import {
  buildDefaultTeamMembers,
  createDraftMemberId,
  DEFAULT_MAX_AUTO_ROUNDS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_GATE_RETRIES,
  inferRolePresetId,
  splitMultilineList,
  TEAM_ROLE_PRESETS,
  validateTeamDraft,
  type TeamRolePresetId,
  type TeamTaskDraft,
} from './teamModel';
import styles from './TeamLaunchDialog.module.css';

export type TeamLaunchDialogProps = {
  open: boolean;
  tools: AdapterDescriptor[];
  defaultWorkspaceDir?: string | null;
  defaultProjectId?: string | null;
  preferredToolId?: string | null;
  onCreated: (detail: TeamDetail, autoLaunchMembers: boolean) => Promise<void> | void;
  onClose: () => void;
};

type EditableTask = {
  clientKey: string;
  title: string;
  goal: string;
  ownedPathsRaw: string;
  acceptanceRaw: string;
  dependsOn: string[];
  gateKind: 'none' | 'command' | 'reviewer';
  gateCommand: string;
  gateReviewerMemberId: string;
  gateReviewerInstructions: string;
};

export function TeamLaunchDialog({
  open,
  tools,
  defaultWorkspaceDir,
  defaultProjectId,
  preferredToolId,
  onCreated,
  onClose,
}: TeamLaunchDialogProps) {
  const { t } = useTranslation();
  const launchableTools = useMemo(
    () => tools.filter((tool) => tool.launchForm !== 'desktop'),
    [tools],
  );

  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [maxConcurrency, setMaxConcurrency] = useState(DEFAULT_MAX_CONCURRENCY);
  const [maxAutoRounds, setMaxAutoRounds] = useState(DEFAULT_MAX_AUTO_ROUNDS);
  const [maxGateRetries, setMaxGateRetries] = useState(DEFAULT_MAX_GATE_RETRIES);
  const [costBudget, setCostBudget] = useState('');
  const [members, setMembers] = useState<CreateTeamMemberInput[]>([]);
  const [tasks, setTasks] = useState<EditableTask[]>([]);
  const [autoLaunch, setAutoLaunch] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setName('');
    setGoal('');
    setWorkspaceDir(defaultWorkspaceDir?.trim() ?? '');
    setMaxConcurrency(DEFAULT_MAX_CONCURRENCY);
    setMaxAutoRounds(DEFAULT_MAX_AUTO_ROUNDS);
    setMaxGateRetries(DEFAULT_MAX_GATE_RETRIES);
    setCostBudget('');
    setMembers(
      buildDefaultTeamMembers(launchableTools, preferredToolId).map((member) => ({
        ...member,
        id: member.id ?? createDraftMemberId(),
        model: member.model ?? '',
      })),
    );
    setTasks([]);
    setAutoLaunch(true);
    setSubmitting(false);
    setError('');
  }, [open, defaultWorkspaceDir, launchableTools, preferredToolId]);

  const parsedBudget = useMemo(() => {
    const trimmed = costBudget.trim();
    if (!trimmed) return null;
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : -1;
  }, [costBudget]);

  const draftInput = useMemo<CreateTeamInput>(() => {
    const normalizedMembers: CreateTeamMemberInput[] = members.map((member) => ({
      ...member,
      model: member.model?.trim() ? member.model.trim() : null,
      rolePrompt: member.rolePrompt?.trim() ?? '',
    }));
    const taskInputs: TeamTaskDraft[] = tasks.map((task) => {
      let verificationGate: VerificationGate | null = null;
      if (task.gateKind === 'command' && task.gateCommand.trim()) {
        const parts = task.gateCommand.trim().split(/\s+/);
        verificationGate = { kind: 'command', command: parts[0], args: parts.slice(1) };
      } else if (task.gateKind === 'reviewer' && task.gateReviewerMemberId.trim()) {
        const instructions = task.gateReviewerInstructions.trim();
        verificationGate = {
          kind: 'reviewer',
          reviewerMemberId: task.gateReviewerMemberId.trim(),
          ...(instructions ? { instructions } : {}),
        };
      }
      return {
        clientKey: task.clientKey,
        title: task.title,
        goal: task.goal,
        dependsOn: task.dependsOn,
        ownedPaths: splitMultilineList(task.ownedPathsRaw),
        acceptanceCriteria: splitMultilineList(task.acceptanceRaw),
        verificationGate,
      };
    });
    return {
      name: name.trim(),
      goal: goal.trim(),
      projectId: defaultProjectId ?? null,
      workspaceDir: workspaceDir.trim(),
      maxConcurrency,
      maxAutoRounds,
      maxGateRetries,
      costBudgetUsd: parsedBudget,
      members: normalizedMembers,
      tasks: taskInputs,
    };
  }, [name, goal, defaultProjectId, workspaceDir, maxConcurrency, maxAutoRounds, maxGateRetries, parsedBudget, members, tasks]);

  const issues = useMemo(() => validateTeamDraft(draftInput), [draftInput]);

  if (!open) return null;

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
        permissionProfile: 'workspace_safe',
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
      const fallbackReviewer = nextMembers.find((m) => inferRolePresetId(m.role) === 'reviewer')?.id
        ?? nextMembers[0]?.id
        ?? '';
      setTasks((prev) =>
        prev.map((task) =>
          task.gateReviewerMemberId === removedId
            ? { ...task, gateReviewerMemberId: fallbackReviewer }
            : task,
        ),
      );
    }
  }

  function addTask() {
    const key = `t${tasks.length + 1}`;
    const defaultReviewerId =
      members.find((m) => inferRolePresetId(m.role) === 'reviewer')?.id
      ?? members.find((m) => m.isLead)?.id
      ?? members[0]?.id
      ?? '';
    setTasks((prev) => [
      ...prev,
      {
        clientKey: key,
        title: '',
        goal: '',
        ownedPathsRaw: '',
        acceptanceRaw: '',
        dependsOn: [],
        gateKind: 'none',
        gateCommand: '',
        gateReviewerMemberId: defaultReviewerId,
        gateReviewerInstructions: '',
      },
    ]);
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
    if (submitting || issues.length > 0 || !nativeAvailable) return;
    setSubmitting(true);
    setError('');
    try {
      const detail = await agentTeam.create(draftInput);
      await onCreated(detail, autoLaunch);
      onClose();
    } catch (err) {
      const message = err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');
      setError(message || t('sessions.teamCreateFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  const cycleIssue = issues.find((i) => i.kind === 'task_cycle');

  return (
    <GuideDialog
      open={open}
      title={t('sessions.teamCreateTitle')}
      hint={t('sessions.teamCreateHint')}
      onClose={onClose}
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
          <Button onClick={onClose}>{t('common.dialog.cancel')}</Button>
          <Button
            variant="primary"
            loading={submitting}
            disabled={submitting || issues.length > 0 || !launchableTools.length}
            data-team-create-submit=""
            onClick={() => void handleSubmit()}
          >
            {t('sessions.teamCreateSubmit')}
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody} data-team-launch-dialog="">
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
          <div className={styles.memberList}>
            {members.map((member, index) => {
              const tool = launchableTools.find((item) => item.id === member.toolId) ?? null;
              const acpSupported = tool?.acp?.state === 'supported';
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
                    <FilterSelect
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
                    <FilterSelect
                      label={t('sessions.teamMemberCli')}
                      value={member.toolId}
                      options={launchableTools.map((item) => ({
                        value: item.id,
                        label: item.name,
                        icon: <ToolIcon toolId={item.id} size={14} />,
                      }))}
                      onChange={(nextToolId) => {
                        const next = launchableTools.find((item) => item.id === nextToolId);
                        updateMember(index, {
                          toolId: nextToolId,
                          launchMode: next?.acp?.state === 'supported' ? 'acp' : 'terminal',
                        });
                      }}
                    />
                    <Segmented<MemberLaunchMode>
                      size="sm"
                      label={t('sessions.teamMemberMode')}
                      value={acpSupported ? (member.launchMode ?? 'acp') : 'terminal'}
                      onChange={(mode) => updateMember(index, { launchMode: mode })}
                      options={[
                        { value: 'acp', label: t('sessions.acpModeChat'), disabled: !acpSupported },
                        { value: 'terminal', label: t('sessions.acpModeTerminal') },
                      ]}
                    />
                    <input
                      type="text"
                      className={styles.memberModel}
                      data-team-member-model={index}
                      value={member.model ?? ''}
                      aria-label={t('sessions.teamMemberModel')}
                      placeholder={t('sessions.teamMemberModelPlaceholder')}
                      onChange={(event) => updateMember(index, { model: event.currentTarget.value })}
                    />
                    <FilterSelect
                      label={t('sessions.acpPermissionProfileLabel')}
                      value={member.permissionProfile ?? 'workspace_safe'}
                      options={[
                        { value: 'manual', label: t('sessions.acpPermissionProfile_manual') },
                        { value: 'workspace_safe', label: t('sessions.acpPermissionProfile_workspace_safe') },
                        { value: 'auto_yolo', label: t('sessions.acpPermissionProfile_auto_yolo') },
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
                    rows={1}
                    className={styles.memberRolePrompt}
                    data-team-member-role-prompt={index}
                    value={member.rolePrompt ?? ''}
                    aria-label={t('sessions.teamMemberRolePromptPlaceholder')}
                    placeholder={t('sessions.teamMemberRolePromptPlaceholder')}
                    onChange={(event) => updateMember(index, { rolePrompt: event.currentTarget.value })}
                  />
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
                  <div className={styles.grid}>
                    <input
                      type="text"
                      value={task.ownedPathsRaw}
                      placeholder={t('sessions.teamTaskOwnedPathsPlaceholder')}
                      onChange={(event) => updateTask(idx, { ownedPathsRaw: event.currentTarget.value })}
                    />
                    <Segmented<'none' | 'command' | 'reviewer'>
                      size="sm"
                      label={t('sessions.teamTaskGateKind')}
                      value={task.gateKind}
                      onChange={(nextGate) => {
                        const fallbackReviewer =
                          task.gateReviewerMemberId
                          || members.find((m) => inferRolePresetId(m.role) === 'reviewer')?.id
                          || members.find((m) => m.isLead)?.id
                          || members[0]?.id
                          || '';
                        updateTask(idx, {
                          gateKind: nextGate,
                          ...(nextGate === 'reviewer' ? { gateReviewerMemberId: fallbackReviewer } : {}),
                        });
                      }}
                      options={[
                        { value: 'none', label: t('sessions.teamTaskGateNone') },
                        { value: 'command', label: t('sessions.teamTaskGateCommand') },
                        { value: 'reviewer', label: t('sessions.teamTaskGateReviewer') },
                      ]}
                    />
                  </div>
                  {task.gateKind === 'command' && (
                    <div className={styles.gateRow}>
                      <input
                        type="text"
                        data-team-task-gate-cmd={idx}
                        value={task.gateCommand}
                        placeholder={t('sessions.teamTaskGateCmdPlaceholder')}
                        onChange={(event) => updateTask(idx, { gateCommand: event.currentTarget.value })}
                      />
                    </div>
                  )}
                  {task.gateKind === 'reviewer' && (
                    <div className={styles.gateRow}>
                      <FilterSelect
                        label={t('sessions.teamTaskGateReviewerSelect')}
                        value={task.gateReviewerMemberId}
                        options={members
                          .filter((m) => Boolean(m.id))
                          .map((m) => ({
                            value: m.id!,
                            label: m.name.trim() || m.role || m.toolId,
                          }))}
                        onChange={(reviewerMemberId) => updateTask(idx, { gateReviewerMemberId: reviewerMemberId })}
                      />
                      <input
                        type="text"
                        data-team-task-gate-instructions={idx}
                        value={task.gateReviewerInstructions}
                        placeholder={t('sessions.teamTaskGateReviewerInstructionsPlaceholder')}
                        onChange={(event) => updateTask(idx, { gateReviewerInstructions: event.currentTarget.value })}
                      />
                    </div>
                  )}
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
          {cycleIssue && (
            <p className={styles.error} role="alert" data-team-cycle-error="">
              {t('sessions.teamCycleDetected', { cycle: cycleIssue.cycle.join(' → ') })}
            </p>
          )}
        </section>

        <section className={styles.section}>
          <header className={styles.sectionHead}>
            <strong>{t('sessions.teamGuardrailsHeading')}</strong>
          </header>
          <div className={styles.guardrailGrid}>
            <label className={styles.field}>
              <span>{t('sessions.teamMaxConcurrency')}</span>
              <input
                type="number"
                min={1}
                max={16}
                value={maxConcurrency}
                onChange={(event) => setMaxConcurrency(Number(event.currentTarget.value))}
              />
            </label>
            <label className={styles.field}>
              <span>{t('sessions.teamMaxAutoRounds')}</span>
              <input
                type="number"
                min={1}
                max={50}
                value={maxAutoRounds}
                onChange={(event) => setMaxAutoRounds(Number(event.currentTarget.value))}
              />
            </label>
            <label className={styles.field}>
              <span>{t('sessions.teamMaxGateRetries')}</span>
              <input
                type="number"
                min={0}
                max={10}
                value={maxGateRetries}
                onChange={(event) => setMaxGateRetries(Number(event.currentTarget.value))}
              />
            </label>
            <label className={styles.field}>
              <span>{t('sessions.teamCostBudgetUsd')}</span>
              <input
                type="number"
                min={0}
                step="0.5"
                value={costBudget}
                placeholder={t('sessions.teamCostBudgetOptional')}
                onChange={(event) => setCostBudget(event.currentTarget.value)}
              />
            </label>
          </div>
        </section>

        <p className={styles.zeroResidueNote}>
          <Icon name="lock" size={13} />
          <span>{t('sessions.teamZeroResidueNote')}</span>
        </p>

        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
    </GuideDialog>
  );
}

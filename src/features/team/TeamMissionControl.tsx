import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Badge, Button, Segmented } from '../../components/ui';
import { agentTeam, nativeAvailable, onTeamMailbox, onTeamUpdated } from '../../lib/native';
import type { AdapterDescriptor } from '../../types/native';
import type {
  MailboxKind,
  MemberStatus,
  TaskStatus,
  TeamDetail,
  TeamMemberRecord,
  TeamRecord,
  TeamStatus,
  TeamTaskRecord,
  VerificationGate,
} from '../../types/team';
import type { GlobalInboxItem } from '../sessions/GlobalInboxPopover';
import {
  computeCoordinationOverhead,
  filterAndSortTeamTasks,
  findTaskLeaseOverlaps,
  isTeamTerminal,
  MAX_MAILBOX_BYTES,
  splitMultilineList,
  utf8ByteLength,
} from './teamModel';
import styles from './TeamMissionControl.module.css';

export type TeamMissionControlProps = {
  open: boolean;
  teams: TeamRecord[];
  selectedTeamId: string | null;
  tools: AdapterDescriptor[];
  inboxItems: readonly GlobalInboxItem[];
  launchNotice?: string | null;
  onDismissLaunchNotice?: () => void;
  onSelectTeam: (teamId: string) => void;
  onOpenCreateTeam: () => void;
  onTeamsChanged: () => void;
  onLaunchMember?: (team: TeamRecord, member: TeamMemberRecord) => Promise<void>;
  onFocusSession: (sessionId: string) => void;
  onInspectDiff?: (sessionId: string) => void;
  onReviewTwiglane?: (sessionId: string) => void;
  onRespondInboxInline?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => Promise<void>;
  onSelectInboxItem?: (item: GlobalInboxItem) => void;
  onClose: () => void;
};

type MissionTab = 'tasks' | 'members' | 'mailbox' | 'approvals';

function teamStatusTone(status: TeamStatus): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'active' || status === 'completed') return 'success';
  if (status === 'paused' || status === 'waiting_human') return 'warning';
  if (status === 'failed') return 'danger';
  return 'neutral';
}

function memberStatusTone(status: MemberStatus): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'busy') return 'success';
  if (status === 'waiting_approval' || status === 'paused') return 'warning';
  if (status === 'failed') return 'danger';
  return 'neutral';
}

function taskStatusTone(status: TaskStatus): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'completed' || status === 'in_progress') return 'success';
  if (status === 'verifying' || status === 'waiting_human' || status === 'paused' || status === 'blocked') return 'warning';
  if (status === 'failed') return 'danger';
  return 'neutral';
}

/**
 * Autonomous Cross-CLI Agent Team Mission Control (R2).
 * Opens on demand; occupies zero main-workbench space when no team exists.
 * Follows R13 strictly: read-only Diff & Twiglane review links only (no inline Git commit/merge/PR).
 */
export function TeamMissionControl({
  open,
  teams,
  selectedTeamId,
  tools,
  inboxItems,
  launchNotice,
  onDismissLaunchNotice,
  onSelectTeam,
  onOpenCreateTeam,
  onTeamsChanged,
  onLaunchMember,
  onFocusSession,
  onInspectDiff,
  onReviewTwiglane,
  onRespondInboxInline,
  onSelectInboxItem,
  onClose,
}: TeamMissionControlProps) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<TeamDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<MissionTab>('tasks');
  const [taskStatusFilter, setTaskStatusFilter] = useState<TaskStatus | 'all'>('all');
  const [taskMemberFilter, setTaskMemberFilter] = useState<string>('all');
  const [busyAction, setBusyAction] = useState('');

  // Inline add-task form state
  const [addingTask, setAddingTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskGoal, setNewTaskGoal] = useState('');
  const [newTaskPaths, setNewTaskPaths] = useState('');
  const [newTaskDeps, setNewTaskDeps] = useState<string[]>([]);
  const [newTaskAssignee, setNewTaskAssignee] = useState('');
  const [newTaskGateKind, setNewTaskGateKind] = useState<'none' | 'command' | 'reviewer'>('none');
  const [newTaskGateCommand, setNewTaskGateCommand] = useState('');
  const [newTaskGateReviewerId, setNewTaskGateReviewerId] = useState('');

  // Mailbox compose state
  const [mailTo, setMailTo] = useState<string>('__broadcast__');
  const [mailSubject, setMailSubject] = useState('');
  const [mailBody, setMailBody] = useState('');

  const activeTeamId = selectedTeamId && teams.some((item) => item.id === selectedTeamId)
    ? selectedTeamId
    : teams[0]?.id ?? null;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadDetail = useCallback(async (teamId: string) => {
    if (!nativeAvailable) return;
    setLoading(true);
    setError('');
    try {
      const next = await agentTeam.getDetail(teamId);
      if (mountedRef.current) setDetail(next);
    } catch (err) {
      if (!mountedRef.current) return;
      const message = err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');
      setError(message || t('sessions.teamLoadFailed'));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!open || !activeTeamId) {
      setDetail(null);
      return;
    }
    void loadDetail(activeTeamId);
  }, [open, activeTeamId, loadDetail]);

  useEffect(() => {
    if (!open || !activeTeamId || !nativeAvailable) return;
    let disposed = false;
    const stops: Array<() => void> = [];
    void Promise.all([
      onTeamUpdated((payload) => {
        if (!disposed && payload.teamId === activeTeamId) {
          void loadDetail(activeTeamId);
          onTeamsChanged();
        }
      }),
      onTeamMailbox((record) => {
        if (!disposed && record.teamId === activeTeamId) {
          setDetail((prev) =>
            prev && prev.team.id === record.teamId && !prev.mailbox.some((m) => m.id === record.id)
              ? { ...prev, mailbox: [...prev.mailbox, record] }
              : prev,
          );
        }
      }),
    ]).then((fns) => {
      if (disposed) fns.forEach((fn) => fn());
      else stops.push(...fns);
    }).catch(() => {});
    return () => {
      disposed = true;
      stops.forEach((fn) => fn());
    };
  }, [open, activeTeamId, loadDetail, onTeamsChanged]);

  const memberById = useMemo(
    () => new Map((detail?.members ?? []).map((m) => [m.id, m])),
    [detail?.members],
  );
  const memberSessionIds = useMemo(
    () => new Set((detail?.members ?? []).map((m) => m.sessionId).filter((id): id is string => Boolean(id))),
    [detail?.members],
  );
  const teamApprovals = useMemo(
    () => inboxItems.filter((item) => item.section === 'blocking' && memberSessionIds.has(item.sessionId)),
    [inboxItems, memberSessionIds],
  );

  const overhead = useMemo(() => (detail ? computeCoordinationOverhead(detail) : null), [detail]);
  const visibleTasks = useMemo(
    () =>
      detail
        ? filterAndSortTeamTasks(detail.tasks, {
            status: taskStatusFilter,
            memberId: taskMemberFilter,
          })
        : [],
    [detail, taskStatusFilter, taskMemberFilter],
  );
  const leaseOverlaps = useMemo(
    () =>
      detail
        ? findTaskLeaseOverlaps(detail.tasks, detail.activeLeases, detail.members, detail.team.workspaceDir)
        : [],
    [detail],
  );
  const overlapByTaskId = useMemo(
    () => new Map(leaseOverlaps.map((item) => [item.taskId, item])),
    [leaseOverlaps],
  );

  if (!open) return null;

  const toolName = (toolId: string) => tools.find((item) => item.id === toolId)?.name ?? toolId;

  async function runAction(key: string, fn: () => Promise<void>) {
    if (!activeTeamId || busyAction) return;
    setBusyAction(key);
    setError('');
    try {
      await fn();
      await loadDetail(activeTeamId);
      onTeamsChanged();
    } catch (err) {
      const message = err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');
      setError(message || t('sessions.teamActionFailed'));
    } finally {
      setBusyAction('');
    }
  }

  async function handleAddTask() {
    if (!activeTeamId || !newTaskTitle.trim()) return;
    let verificationGate: VerificationGate | null = null;
    if (newTaskGateKind === 'command' && newTaskGateCommand.trim()) {
      const parts = newTaskGateCommand.trim().split(/\s+/);
      verificationGate = { kind: 'command', command: parts[0], args: parts.slice(1) };
    } else if (newTaskGateKind === 'reviewer' && newTaskGateReviewerId) {
      verificationGate = { kind: 'reviewer', reviewerMemberId: newTaskGateReviewerId };
    }
    await runAction('add-task', async () => {
      await agentTeam.createTasks(activeTeamId, [
        {
          title: newTaskTitle.trim(),
          goal: newTaskGoal.trim(),
          ownedPaths: splitMultilineList(newTaskPaths),
          dependsOn: newTaskDeps,
          assignedMemberId: newTaskAssignee || null,
          verificationGate,
        },
      ]);
      setNewTaskTitle('');
      setNewTaskGoal('');
      setNewTaskPaths('');
      setNewTaskDeps([]);
      setNewTaskAssignee('');
      setNewTaskGateKind('none');
      setNewTaskGateCommand('');
      setNewTaskGateReviewerId('');
      setAddingTask(false);
    });
  }

  async function handleSendMailbox() {
    if (!activeTeamId || !mailBody.trim()) return;
    if (utf8ByteLength(mailBody) > MAX_MAILBOX_BYTES) {
      setError(t('sessions.teamMailboxTooLarge'));
      return;
    }
    const isBroadcast = mailTo === '__broadcast__';
    const kind: MailboxKind = isBroadcast ? 'broadcast' : 'direct';
    await runAction('send-mail', async () => {
      await agentTeam.sendMessage(activeTeamId, mailSubject.trim() || t('sessions.teamMailboxDefaultSubject'), mailBody.trim(), {
        toMemberId: isBroadcast ? null : mailTo,
        kind,
      });
      setMailSubject('');
      setMailBody('');
    });
  }

  const team = detail?.team ?? null;
  const mailBytes = utf8ByteLength(mailBody);

  return (
    <GuideDialog
      open={open}
      title={t('sessions.teamMissionTitle')}
      hint={team?.goal || t('sessions.teamMissionHint')}
      onClose={onClose}
      footer={
        <>
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon name="plus" size={13} />}
            data-team-open-create=""
            onClick={() => {
              onClose();
              onOpenCreateTeam();
            }}
          >
            {t('sessions.teamNewButton')}
          </Button>
          <span className="dialog-footer-gap" />
          <Button onClick={onClose}>{t('common.dialog.close')}</Button>
        </>
      }
    >
      <div className={styles.root} data-team-mission-control="">
        {teams.length === 0 ? (
          <div className={styles.empty}>
            <strong>{t('sessions.teamEmptyTitle')}</strong>
            <p>{t('sessions.teamEmptyDetail')}</p>
            <Button
              variant="primary"
              size="sm"
              icon={<Icon name="plus" size={13} />}
              onClick={() => {
                onClose();
                onOpenCreateTeam();
              }}
            >
              {t('sessions.teamNewButton')}
            </Button>
          </div>
        ) : (
          <>
            <div className={styles.topBar}>
              {teams.length > 1 && activeTeamId && (
                <FilterSelect
                  label={t('sessions.teamSelectLabel')}
                  value={activeTeamId}
                  options={teams.map((item) => ({
                    value: item.id,
                    label: `${item.name} · ${t(`sessions.teamStatus_${item.status}`)}`,
                  }))}
                  onChange={onSelectTeam}
                />
              )}
              {team && (
                <div className={styles.teamHeadInfo}>
                  <strong>{team.name}</strong>
                  <Badge tone={teamStatusTone(team.status)} dot data-team-status={team.status}>
                    {t(`sessions.teamStatus_${team.status}`)}
                  </Badge>
                  {team.pauseReason && <span className={styles.pauseReason}>{team.pauseReason}</span>}
                </div>
              )}
              {team && !isTeamTerminal(team.status) && (
                <div className={styles.teamControls}>
                  {team.status === 'active' ? (
                    <Button
                      size="sm"
                      disabled={!!busyAction}
                      data-team-pause=""
                      onClick={() => void runAction('pause', async () => { await agentTeam.pause(team.id, t('sessions.teamPausedByUser')); })}
                    >
                      {t('sessions.teamPause')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!!busyAction}
                      data-team-resume=""
                      onClick={() => void runAction('resume', async () => { await agentTeam.resume(team.id); })}
                    >
                      {t('sessions.teamResume')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!busyAction}
                    data-team-disband=""
                    onClick={() => void runAction('disband', async () => { await agentTeam.disband(team.id); })}
                  >
                    {t('sessions.teamDisband')}
                  </Button>
                </div>
              )}
            </div>

            {overhead && (
              <div className={styles.metricsStrip} data-team-metrics="">
                <div className={styles.metricCell}>
                  <span>{t('sessions.teamMetricProgress')}</span>
                  <strong>{overhead.completedTasks}/{overhead.totalTasks} ({overhead.progressPct}%)</strong>
                </div>
                <div className={styles.metricCell}>
                  <span>{t('sessions.teamMetricWakes')}</span>
                  <strong>{overhead.autoWakeCount}</strong>
                </div>
                <div className={styles.metricCell}>
                  <span>{t('sessions.teamMetricMailbox')}</span>
                  <strong>{overhead.mailboxCount}</strong>
                </div>
                <div className={styles.metricCell}>
                  <span>{t('sessions.teamMetricRetries')}</span>
                  <strong>{overhead.retryCount}</strong>
                </div>
                <div className={styles.metricCell}>
                  <span>{t('sessions.teamMetricTokens')}</span>
                  <strong>{overhead.totalTokens.toLocaleString()}</strong>
                </div>
                <div className={styles.metricCell} data-warn={overhead.budgetExceeded || undefined}>
                  <span>{t('sessions.teamMetricCost')}</span>
                  <strong>
                    ${overhead.estimatedCostUsd.toFixed(3)}
                    {overhead.costBudgetUsd != null ? ` / $${overhead.costBudgetUsd.toFixed(2)}` : ''}
                  </strong>
                </div>
              </div>
            )}

            <div className={styles.tabRow}>
              <Segmented<MissionTab>
                size="sm"
                label={t('sessions.teamMissionTitle')}
                value={tab}
                onChange={setTab}
                options={[
                  { value: 'tasks', label: `${t('sessions.teamTabTasks')} (${detail?.tasks.length ?? 0})` },
                  { value: 'members', label: `${t('sessions.teamTabMembers')} (${detail?.members.length ?? 0})` },
                  { value: 'mailbox', label: `${t('sessions.teamTabMailbox')} (${detail?.mailbox.length ?? 0})` },
                  { value: 'approvals', label: `${t('sessions.teamTabApprovals')} (${teamApprovals.length})` },
                ]}
              />
              {loading && <span className={styles.loadingNote}>{t('sessions.loading')}</span>}
            </div>

            {launchNotice && (
              <p className={styles.error} role="alert" data-team-launch-notice="">
                {launchNotice}
              </p>
            )}
            {error && <p className={styles.error} role="alert" data-team-error="">{error}</p>}

            {detail && tab === 'tasks' && (
              <section className={styles.panel} data-team-tasks-panel="">
                <div className={styles.filterBar}>
                  <FilterSelect
                    label={t('sessions.teamFilterStatus')}
                    value={taskStatusFilter}
                    options={[
                      { value: 'all', label: t('sessions.teamFilterAll') },
                      { value: 'waiting_human', label: t('sessions.teamTaskStatus_waiting_human') },
                      { value: 'verifying', label: t('sessions.teamTaskStatus_verifying') },
                      { value: 'in_progress', label: t('sessions.teamTaskStatus_in_progress') },
                      { value: 'ready', label: t('sessions.teamTaskStatus_ready') },
                      { value: 'blocked', label: t('sessions.teamTaskStatus_blocked') },
                      { value: 'paused', label: t('sessions.teamTaskStatus_paused') },
                      { value: 'completed', label: t('sessions.teamTaskStatus_completed') },
                      { value: 'failed', label: t('sessions.teamTaskStatus_failed') },
                    ]}
                    onChange={(next) => setTaskStatusFilter(next as TaskStatus | 'all')}
                  />
                  <FilterSelect
                    label={t('sessions.teamFilterMember')}
                    value={taskMemberFilter}
                    options={[
                      { value: 'all', label: t('sessions.teamFilterAllMembers') },
                      ...detail.members.map((m) => ({ value: m.id, label: m.name })),
                    ]}
                    onChange={setTaskMemberFilter}
                  />
                  <span className="dialog-footer-gap" />
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Icon name="plus" size={13} />}
                    data-team-toggle-add-task=""
                    onClick={() => setAddingTask((v) => !v)}
                  >
                    {t('sessions.teamAddTask')}
                  </Button>
                </div>

                {addingTask && (
                  <div className={styles.inlineForm} data-team-inline-task-form="">
                    <input
                      type="text"
                      value={newTaskTitle}
                      placeholder={t('sessions.teamTaskTitlePlaceholder')}
                      onChange={(event) => setNewTaskTitle(event.currentTarget.value)}
                    />
                    <input
                      type="text"
                      value={newTaskGoal}
                      placeholder={t('sessions.teamTaskGoalPlaceholder')}
                      onChange={(event) => setNewTaskGoal(event.currentTarget.value)}
                    />
                    <div className={styles.inlineFormRow}>
                      <input
                        type="text"
                        value={newTaskPaths}
                        placeholder={t('sessions.teamTaskOwnedPathsPlaceholder')}
                        onChange={(event) => setNewTaskPaths(event.currentTarget.value)}
                      />
                      <FilterSelect
                        label={t('sessions.teamAssignMember')}
                        value={newTaskAssignee}
                        options={[
                          { value: '', label: t('sessions.teamUnassigned') },
                          ...detail.members.map((m) => ({ value: m.id, label: m.name })),
                        ]}
                        onChange={setNewTaskAssignee}
                      />
                    </div>
                    <div className={styles.inlineFormRow}>
                      <Segmented<'none' | 'command' | 'reviewer'>
                        size="sm"
                        label={t('sessions.teamTaskGateKind')}
                        value={newTaskGateKind}
                        onChange={(nextKind) => {
                          setNewTaskGateKind(nextKind);
                          if (nextKind === 'reviewer' && !newTaskGateReviewerId) {
                            setNewTaskGateReviewerId(detail.members[0]?.id ?? '');
                          }
                        }}
                        options={[
                          { value: 'none', label: t('sessions.teamTaskGateNone') },
                          { value: 'command', label: t('sessions.teamTaskGateCommand') },
                          { value: 'reviewer', label: t('sessions.teamTaskGateReviewer') },
                        ]}
                      />
                      {newTaskGateKind === 'command' && (
                        <input
                          type="text"
                          value={newTaskGateCommand}
                          placeholder={t('sessions.teamTaskGateCmdPlaceholder')}
                          onChange={(event) => setNewTaskGateCommand(event.currentTarget.value)}
                        />
                      )}
                      {newTaskGateKind === 'reviewer' && (
                        <FilterSelect
                          label={t('sessions.teamTaskGateReviewerSelect')}
                          value={newTaskGateReviewerId}
                          options={detail.members.map((m) => ({ value: m.id, label: m.name }))}
                          onChange={setNewTaskGateReviewerId}
                        />
                      )}
                    </div>
                    {detail.tasks.length > 0 && (
                      <div className={styles.depList}>
                        <span>{t('sessions.teamTaskDependsOn')}</span>
                        {detail.tasks.map((task) => {
                          const active = newTaskDeps.includes(task.id);
                          return (
                            <button
                              key={task.id}
                              type="button"
                              className={styles.depChip}
                              data-active={active || undefined}
                              onClick={() =>
                                setNewTaskDeps((prev) =>
                                  prev.includes(task.id) ? prev.filter((id) => id !== task.id) : [...prev, task.id],
                                )
                              }
                            >
                              {task.title}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className={styles.inlineFormActions}>
                      <Button size="sm" variant="ghost" onClick={() => setAddingTask(false)}>
                        {t('common.dialog.cancel')}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!newTaskTitle.trim() || !!busyAction}
                        data-team-submit-task=""
                        onClick={() => void handleAddTask()}
                      >
                        {t('sessions.teamAddTaskConfirm')}
                      </Button>
                    </div>
                  </div>
                )}

                {visibleTasks.length === 0 ? (
                  <p className={styles.emptyNote}>{t('sessions.teamNoTasks')}</p>
                ) : (
                  <ul className={styles.cardList}>
                    {visibleTasks.map((task: TeamTaskRecord) => {
                      const assignee = memberById.get(task.claimedByMemberId ?? task.assignedMemberId ?? '');
                      const overlap = overlapByTaskId.get(task.id);
                      const taskLeases = detail.activeLeases.filter((lease) => lease.taskId === task.id && lease.active);
                      return (
                        <li key={task.id} className={styles.card} data-team-task-card={task.id} data-status={task.status}>
                          <div className={styles.cardHead}>
                            <strong>{task.title}</strong>
                            <Badge tone={taskStatusTone(task.status)} dot>
                              {t(`sessions.teamTaskStatus_${task.status}`)}
                            </Badge>
                            {assignee && <span className={styles.metaChip}>{assignee.name}</span>}
                            {task.verificationGate && (
                              <span className={styles.metaChip}>
                                <Icon name="shield" size={11} />
                                {task.verificationGate.kind === 'command'
                                  ? task.verificationGate.command
                                  : t('sessions.teamGateReviewer')}
                              </span>
                            )}
                          </div>
                          {task.goal && <p className={styles.cardDesc}>{task.goal}</p>}
                          {(task.dependsOn.length > 0 || task.ownedPaths.length > 0 || taskLeases.length > 0) && (
                            <div className={styles.metaRow}>
                              {task.dependsOn.length > 0 && (
                                <span className={styles.metaText}>
                                  {t('sessions.teamTaskDepsCount', { count: task.dependsOn.length })}
                                </span>
                              )}
                              {task.ownedPaths.map((p) => (
                                <span key={p} className={styles.pathChip}>{p}</span>
                              ))}
                              {taskLeases.length > 0 && (
                                <span className={styles.leaseChip}>
                                  {t('sessions.teamLeaseActive', { count: taskLeases.length })}
                                </span>
                              )}
                            </div>
                          )}
                          {overlap && (
                            <p className={styles.warnBanner} data-team-lease-warning="">
                              <Icon name="alert" size={13} />
                              <span>
                                {t('sessions.teamLeaseConflictHint', {
                                  requested: overlap.requestedPattern,
                                  existing: overlap.existingPattern,
                                })}
                              </span>
                            </p>
                          )}
                          {task.lastGateDiagnostic && (
                            <pre className={styles.diagnostic}>{task.lastGateDiagnostic}</pre>
                          )}
                          {task.statusReason && (
                            <p className={styles.reasonNote}>{task.statusReason}</p>
                          )}
                          <div className={styles.cardActions}>
                            {(task.status === 'verifying' || task.status === 'waiting_human') && (
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={!!busyAction}
                                data-team-task-approve-gate={task.id}
                                onClick={() =>
                                  void runAction(`approve:${task.id}`, async () => {
                                    await agentTeam.approveTaskGate(detail.team.id, task.id, 'Approved by user');
                                  })
                                }
                              >
                                {t('sessions.teamApproveGate')}
                              </Button>
                            )}
                            {(task.status === 'failed' || task.status === 'paused' || task.status === 'waiting_human') && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!!busyAction}
                                data-team-task-retry={task.id}
                                onClick={() =>
                                  void runAction(`retry:${task.id}`, async () => {
                                    await agentTeam.retryTask(detail.team.id, task.id);
                                  })
                                }
                              >
                                {t('sessions.teamRetryTask')}
                              </Button>
                            )}
                            {task.status !== 'completed' && task.status !== 'cancelled' && (
                              <>
                                <FilterSelect
                                  label={t('sessions.teamReassignTask')}
                                  value={task.assignedMemberId ?? ''}
                                  options={[
                                    { value: '', label: t('sessions.teamUnassigned') },
                                    ...detail.members.map((m) => ({ value: m.id, label: m.name })),
                                  ]}
                                  onChange={(nextMemberId) =>
                                    void runAction(`reassign:${task.id}`, async () => {
                                      await agentTeam.reassignTask(detail.team.id, task.id, nextMemberId || null);
                                    })
                                  }
                                />
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={!!busyAction}
                                  data-team-task-skip={task.id}
                                  onClick={() =>
                                    void runAction(`skip:${task.id}`, async () => {
                                      await agentTeam.skipTask(detail.team.id, task.id, t('sessions.teamSkippedByUser'));
                                    })
                                  }
                                >
                                  {t('sessions.teamSkipTask')}
                                </Button>
                              </>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {detail && tab === 'members' && (
              <section className={styles.panel} data-team-members-panel="">
                <ul className={styles.cardList}>
                  {detail.members.map((member: TeamMemberRecord) => (
                    <li key={member.id} className={styles.card} data-team-member-card={member.id}>
                      <div className={styles.cardHead}>
                        <ToolIcon toolId={member.toolId} size={16} />
                        <strong>{member.name}</strong>
                        {member.isLead && <Badge>{t('sessions.teamLeadBadge')}</Badge>}
                        <Badge tone={memberStatusTone(member.status)} dot data-team-member-status={member.status}>
                          {t(`sessions.teamMemberStatus_${member.status}`)}
                        </Badge>
                        <span className={styles.metaChip}>{toolName(member.toolId)}</span>
                        <span className={styles.metaChip}>
                          {member.launchMode === 'acp' ? t('sessions.acpModeChat') : t('sessions.acpModeTerminal')}
                        </span>
                        {member.model && <span className={styles.metaChip} data-team-member-model-badge="">{member.model}</span>}
                        <span className={styles.metaChip}>
                          {t(`sessions.acpPermissionProfile_${member.permissionProfile}`, { defaultValue: member.permissionProfile })}
                        </span>
                        <span className={styles.metaChip}>
                          {member.transportMode === 'mcp' ? 'MCP' : 'CLI env'}
                        </span>
                      </div>
                      <div className={styles.metaRow}>
                        <span className={styles.metaText}>{member.role}</span>
                        <span className={styles.metaText}>
                          {member.worktreePath
                            ? member.worktreePath
                            : member.sharedDirectory
                              ? t('sessions.teamSharedDirectory')
                              : detail.team.workspaceDir}
                        </span>
                        <span className={styles.metaText}>
                          {t('sessions.teamMemberStats', {
                            wakes: member.autoWakeCount,
                            tokens: member.tokensUsed.toLocaleString(),
                          })}
                        </span>
                      </div>
                      <div className={styles.cardActions}>
                        {!member.sessionId && onLaunchMember && !isTeamTerminal(detail.team.status) && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!!busyAction}
                            data-team-launch-member={member.id}
                            onClick={() =>
                              void runAction(`launch:${member.id}`, async () => {
                                onDismissLaunchNotice?.();
                                await onLaunchMember(detail.team, member);
                              })
                            }
                          >
                            {t('sessions.teamLaunchMember')}
                          </Button>
                        )}
                        {member.sessionId && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              onFocusSession(member.sessionId!);
                              onClose();
                            }}
                          >
                            {t('sessions.teamFocusSession')}
                          </Button>
                        )}
                        {member.sessionId && member.launchMode === 'acp' && onInspectDiff && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Icon name="gitCompare" size={13} />}
                            data-team-inspect-diff={member.id}
                            onClick={() => {
                              onInspectDiff(member.sessionId!);
                              onClose();
                            }}
                          >
                            {t('sessions.teamInspectDiff')}
                          </Button>
                        )}
                        {member.sessionId && onReviewTwiglane && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Icon name="arrowUpRight" size={13} />}
                            data-team-review-twiglane={member.id}
                            onClick={() => {
                              onReviewTwiglane(member.sessionId!);
                              onClose();
                            }}
                          >
                            {t('sessions.teamReviewTwiglane')}
                          </Button>
                        )}
                        {member.status !== 'stopped' && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!busyAction}
                            data-team-stop-member={member.id}
                            onClick={() =>
                              void runAction(`stop:${member.id}`, async () => {
                                await agentTeam.stopMember(detail.team.id, member.id);
                              })
                            }
                          >
                            {t('sessions.teamStopMember')}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {detail && tab === 'mailbox' && (
              <section className={styles.panel} data-team-mailbox-panel="">
                <div className={styles.mailComposer}>
                  <div className={styles.inlineFormRow}>
                    <FilterSelect
                      label={t('sessions.teamMailboxRecipient')}
                      value={mailTo}
                      options={[
                        { value: '__broadcast__', label: t('sessions.teamMailboxBroadcast') },
                        ...detail.members.map((m) => ({ value: m.id, label: m.name })),
                      ]}
                      onChange={setMailTo}
                    />
                    <input
                      type="text"
                      value={mailSubject}
                      placeholder={t('sessions.teamMailboxSubjectPlaceholder')}
                      onChange={(event) => setMailSubject(event.currentTarget.value)}
                    />
                  </div>
                  <textarea
                    rows={3}
                    value={mailBody}
                    data-team-mailbox-input=""
                    placeholder={t('sessions.teamMailboxBodyPlaceholder')}
                    onChange={(event) => setMailBody(event.currentTarget.value)}
                  />
                  <div className={styles.inlineFormActions}>
                    <span className={styles.byteCount} data-over={mailBytes > MAX_MAILBOX_BYTES || undefined}>
                      {mailBytes} / {MAX_MAILBOX_BYTES} B
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!mailBody.trim() || mailBytes > MAX_MAILBOX_BYTES || !!busyAction}
                      data-team-mailbox-send=""
                      onClick={() => void handleSendMailbox()}
                    >
                      {t('sessions.teamMailboxSend')}
                    </Button>
                  </div>
                </div>

                {detail.mailbox.length === 0 ? (
                  <p className={styles.emptyNote}>{t('sessions.teamMailboxEmpty')}</p>
                ) : (
                  <ul className={styles.cardList}>
                    {[...detail.mailbox].reverse().map((msg) => {
                      const fromName = msg.fromMemberId ? memberById.get(msg.fromMemberId)?.name ?? msg.fromMemberId : t('sessions.teamMailboxSystem');
                      const toName = msg.toMemberId ? memberById.get(msg.toMemberId)?.name ?? msg.toMemberId : t('sessions.teamMailboxBroadcast');
                      return (
                        <li key={msg.id} className={styles.card} data-team-mail-item={msg.id}>
                          <div className={styles.cardHead}>
                            <strong>{msg.subject || msg.kind}</strong>
                            <span className={styles.metaChip}>{fromName} → {toName}</span>
                            <Badge>{msg.deliveryState}</Badge>
                          </div>
                          <p className={styles.mailBody}>{msg.body}</p>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {detail && tab === 'approvals' && (
              <section className={styles.panel} data-team-approvals-panel="">
                {teamApprovals.length === 0 ? (
                  <p className={styles.emptyNote}>{t('sessions.teamNoApprovals')}</p>
                ) : (
                  <ul className={styles.cardList}>
                    {teamApprovals.map((item) => {
                      const canInline = Boolean(
                        onRespondInboxInline
                        && item.request
                        && !item.request.redline
                        && (item.request.actionKind === 'access'
                          || (item.request.actionKind === 'permission' && (item.request.allowOptionId || item.request.rejectOptionId))),
                      );
                      return (
                        <li key={item.id} className={styles.card}>
                          <div className={styles.cardHead}>
                            <ToolIcon toolId={item.toolId} size={15} />
                            <strong>{item.title}</strong>
                            <Badge tone="warning" dot>{item.detail}</Badge>
                          </div>
                          {item.request?.summary && <pre className={styles.diagnostic}>{item.request.summary}</pre>}
                          <div className={styles.cardActions}>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                onSelectInboxItem?.(item);
                                onClose();
                              }}
                            >
                              {t('sessions.teamJumpToSession')}
                            </Button>
                            {canInline && (
                              <>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => void onRespondInboxInline?.(item, 'deny')}
                                >
                                  {t('sessions.inboxInlineDeny')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => void onRespondInboxInline?.(item, 'approve')}
                                >
                                  {t('sessions.inboxInlineApprove')}
                                </Button>
                              </>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </GuideDialog>
  );
}

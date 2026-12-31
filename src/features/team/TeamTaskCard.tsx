import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { Badge, Button } from '../../components/ui';
import { agentTeam } from '../../lib/native';
import type { TaskReference, TaskStatus, TeamBoard, TeamMemberRecord, TeamTaskRecord } from '../../types/team';
import { formatCommand } from './taskDraft';
import { isTeamTerminal } from './teamModel';
import styles from './TeamMissionControl.module.css';

type Props = {
  task: TeamTaskRecord;
  detail: TeamBoard;
  members: Map<string, TeamMemberRecord>;
  refs: Map<string, TaskReference>;
  busy: boolean;
  onEdit?: () => void;
  onFocusTask: (id: string) => void;
  runAction: (key: string, fn: () => Promise<unknown>, confirmation?: [string, string]) => Promise<void>;
};

function taskStatusTone(status: TaskStatus): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'in_progress') return 'success';
  if (status === 'verifying' || status === 'waiting_human' || status === 'paused' || status === 'blocked') return 'warning';
  if (status === 'failed') return 'danger';
  return 'neutral';
}

export const TeamTaskCard = memo(function TeamTaskCard({ task, detail, members, refs, busy, onEdit, onFocusTask, runAction }: Props) {
  const { t } = useTranslation();
  const { team } = detail;
  const gate = task.verificationGate;
  const overlap = detail.leaseWarnings[task.id];
  const assignee = members.get(task.claimedByMemberId ?? task.assignedMemberId ?? '');
  const reviewerId = gate?.kind === 'reviewer' ? gate.reviewerMemberId : null;
  const leases = detail.activeLeases.filter((lease) => lease.taskId === task.id && lease.active);
  const editable = ['pending', 'ready', 'blocked'].includes(task.status);
  const approval = !!gate && task.startedAt != null && !!task.claimedByMemberId
    && (task.status === 'verifying' || task.status === 'waiting_human');
  const live = !isTeamTerminal(team.status);
  const canAssign = task.status !== 'completed' && task.status !== 'cancelled';
  const canRetry = ['failed', 'paused', 'waiting_human', 'cancelled'].includes(task.status);
  const hasContext = task.acceptanceCriteria.length || task.upstreamSummary || task.resultSummary || task.executionRoot || gate;
  return (
    <li className={styles.card} data-team-task-card={task.id} data-status={task.status}>
      <div className={styles.cardHead}>
        <strong>{task.title}</strong>
        <Badge tone={taskStatusTone(task.status)} dot>{t(`sessions.teamTaskStatus_${task.status}`)}</Badge>
        {assignee && <span className={styles.metaChip}>{assignee.name}</span>}
        {gate && (
          <span className={styles.metaChip}>
            <Icon name="shield" size={11} />
            {gate.kind === 'command' ? gate.command
              : t('sessions.teamGateReviewer') + ' · ' + (members.get(gate.reviewerMemberId)?.name ?? gate.reviewerMemberId)}
          </span>
        )}
      </div>
      {task.goal && <p className={styles.cardDesc}>{task.goal}</p>}
      {(task.dependsOn.length > 0 || task.ownedPaths.length > 0 || leases.length > 0) && (
        <div className={styles.metaRow}>
          {task.dependsOn.length > 0 && <span className={styles.metaText}>
            {t('sessions.teamTaskDepsCount', { count: task.dependsOn.length })}
          </span>}
          {task.dependsOn.map((id) => {
            const ref = refs.get(id);
            return (
              <button type="button" key={id} className={styles.depChip} data-team-dep={id} onClick={() => onFocusTask(id)}>
                {ref ? ref.title + ' · ' + t(`sessions.teamTaskStatus_${ref.status}`) : id}
              </button>
            );
          })}
          {task.ownedPaths.map((path) => <span key={path} className={styles.pathChip}>{path}</span>)}
          {leases.length > 0 && <span className={styles.leaseChip}>
            {t('sessions.teamLeaseActive', { count: leases.length })}
          </span>}
        </div>
      )}
      {!!hasContext && (
        <details className={styles.context} data-team-task-context="" open={approval || undefined}>
          <summary>{t('sessions.teamTaskContext')}</summary>
          {task.executionRoot && <p>{t('sessions.teamExecutionRoot')} · <code>{task.executionRoot}</code></p>}
          {task.acceptanceCriteria.length > 0 && (
            <>
              <strong>{t('sessions.teamAcceptance')}</strong>
              <ul>{task.acceptanceCriteria.map((item, index) => <li key={index}>{item}</li>)}</ul>
            </>
          )}
          {gate?.kind === 'command' && (
            <p>{t('sessions.teamTaskGateCommand')} · <code>{formatCommand(gate)}</code>
              {gate.cwd && ' · ' + gate.cwd}{gate.timeoutSecs && ' · ' + gate.timeoutSecs + ' s'}</p>
          )}
          {gate?.kind === 'reviewer' && gate.instructions && <p>{gate.instructions}</p>}
          {task.upstreamSummary && <><strong>{t('sessions.teamUpstream')}</strong><p>{task.upstreamSummary}</p></>}
          {task.resultSummary && <><strong>{t('sessions.teamResult')}</strong><p>{task.resultSummary}</p></>}
          <span>{t('sessions.teamTaskRounds', { rounds: task.autoRounds, retries: task.gateRetries, max: task.maxRetries })}</span>
        </details>
      )}
      {overlap && (
        <p className={styles.warnBanner} data-team-lease-warning="">
          <Icon name="alert" size={13} />
          <span>{t('sessions.teamLeaseConflictHint', {
            requested: overlap.requestedPattern, existing: overlap.existingPattern,
          })}</span>
          <Button size="sm" variant="ghost" onClick={() => onFocusTask(overlap.conflictingTaskId)}>
            {t('sessions.teamViewConflictingTask')}
          </Button>
        </p>
      )}
      {task.lastGateDiagnostic && <pre className={styles.diagnostic}>{task.lastGateDiagnostic}</pre>}
      {task.statusReason && <p className={styles.reasonNote}>{task.statusReason}</p>}
      {live && (canAssign || canRetry) && (
        <div className={styles.cardActions}>
          {editable && <Button size="sm" variant="ghost" data-team-edit-task={task.id} disabled={!onEdit || busy} onClick={onEdit}>
            {t('sessions.teamEditTask')}
          </Button>}
          {approval && (
            <Button
              size="sm" variant="secondary" disabled={busy}
              data-team-task-approve-gate={task.id}
              onClick={() => void runAction('approve:' + task.id, () => agentTeam.approveTaskGate(team.id, task), [
                t('sessions.teamApproveGate'), t('sessions.teamConfirmApprove', { name: task.title }),
              ])}
            >{t('sessions.teamApproveGate')}</Button>
          )}
          {canRetry && (
            <Button
              size="sm" variant="ghost" disabled={busy} data-team-task-retry={task.id}
              onClick={() => void runAction('retry:' + task.id, () => agentTeam.retryTask(team.id, task.id))}
            >{t('sessions.teamRetryTask')}</Button>
          )}
          {canAssign && (
            <>
              <FilterSelect
                className={styles.assignment}
                label={t('sessions.teamReassignTask')}
                disabled={busy}
                value={task.assignedMemberId ?? ''}
                options={[
                  { value: '', label: t('sessions.teamUnassigned') },
                  ...detail.members.filter((m) => m.id !== reviewerId).map((m) => ({ value: m.id, label: m.name })),
                ]}
                onChange={(next) => {
                  if (next === (task.assignedMemberId ?? '')) return;
                  void runAction('reassign:' + task.id, () => agentTeam.reassignTask(team.id, task.id, next || null),
                    !editable ? [t('sessions.teamReassignTask'), t('sessions.teamConfirmReassign', { name: task.title })] : undefined);
                }}
              />
              <Button
                size="sm" variant="ghost" disabled={busy} data-team-task-skip={task.id}
                onClick={() => void runAction('skip:' + task.id,
                  () => agentTeam.skipTask(team.id, task.id, t('sessions.teamSkippedByUser')),
                  [t('sessions.teamSkipTask'), t('sessions.teamConfirmSkip', { name: task.title })])}
              >{t('sessions.teamSkipTask')}</Button>
            </>
          )}
        </div>
      )}
    </li>
  );
});

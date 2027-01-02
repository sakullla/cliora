import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { Button, Segmented } from '../../../components/ui';
import type { SkipTaskMode, TaskReference, TeamMemberRecord, TeamTaskRecord, TeamTaskView } from '../../../types/team';
import { formatCommand } from '../taskDraft';
import { Owner, taskTone } from './TeamTaskList';
import { canRelease, canRetry } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type Props = {
  view: TeamTaskView;
  members: ReadonlyMap<string, TeamMemberRecord>;
  readOnly: boolean;
  busy: string;
  onOpenTask: (id: string) => void;
  onFocusSession: (sessionId: string) => void;
  onInspectMember?: (memberId: string) => void;
  onEditMember?: (memberId: string) => void;
  onAddDownstream?: (task: TaskReference) => void;
  onEdit: () => void;
  onRelease: (task: TeamTaskRecord) => void;
  onRetry: (task: TeamTaskRecord) => void;
  onSkip: (task: TeamTaskRecord, mode: SkipTaskMode) => void;
  onReassign: (task: TeamTaskRecord, memberId: string | null) => void;
};

export function TeamTaskDetail({
  view,
  members,
  readOnly,
  busy,
  onOpenTask,
  onFocusSession,
  onInspectMember,
  onEditMember,
  onAddDownstream,
  onEdit,
  onRelease,
  onRetry,
  onSkip,
  onReassign,
}: Props) {
  const { t } = useTranslation();
  const [skipOpen, setSkipOpen] = useState(false);
  const [skipMode, setSkipMode] = useState<SkipTaskMode>('bypass');

  const { task, dependencies, dependents, dependentCount, activeLeases, conflict } = view;
  const gate = task.verificationGate;
  const owner = members.get(task.claimedByMemberId ?? task.assignedMemberId ?? '');
  const reviewer = gate?.kind === 'reviewer' ? gate.reviewerMemberId : null;
  const editable = task.status === 'pending' || task.status === 'ready' || task.status === 'blocked';
  const open = task.status !== 'completed' && task.status !== 'cancelled';
  const links = (tasks: TaskReference[], more = 0) => tasks.length ? <ul className={styles.taskLinks}>
    {tasks.map((item) => <li key={item.id}>
      <button type="button" className={styles.link} data-team-dep={item.id} onClick={() => onOpenTask(item.id)}>{item.title}</button>
      <span className={styles.quiet}> · {t(`sessions.teamTaskStatus_${item.status}`)}</span>
    </li>)}
    {more > 0 && <li className={styles.quiet}>{t('sessions.teamMoreTasks', { count: more })}</li>}
  </ul> : t('sessions.teamNone');
  const field = (label: string, value: ReactNode) => <><dt>{label}</dt><dd>{value}</dd></>;

  return <article className={styles.detail} data-team-task-detail={task.id} data-status={task.status}>
    <h3>{task.title}</h3>
    {task.goal && <p className={styles.prose}>{task.goal}</p>}
    {conflict && <div className={styles.warnBanner} data-team-lease-warning="">
      <span>{t(task.assignedMemberId ? 'sessions.teamConflictAssigned' : 'sessions.teamConflictAnyone', {
        requested: conflict.requestedPattern, existing: conflict.existingPattern, task: t('sessions.teamAnotherTask'),
      })} {t('sessions.teamConflictHint')}</span>
      {owner?.sharedDirectory && !readOnly && onEditMember && (
        <Button size="sm" variant="ghost" onClick={() => onEditMember(owner.id)}>{t('sessions.teamSwitchToOwnWorktree')}</Button>
      )}
      <Button size="sm" variant="ghost" onClick={() => onOpenTask(conflict.conflictingTaskId)}>{t('sessions.teamViewConflictingTask')}</Button>
    </div>}
    {task.lastGateDiagnostic && <section>
      <h4>{t('sessions.teamLastCheck')}</h4>
      <pre className={styles.diagnostic} data-team-diagnostic="">{task.lastGateDiagnostic}</pre>
    </section>}
    {!readOnly && (open || canRetry(task.status)) && <div className={styles.actions}>
      {canRelease(task, !!gate) && <Button size="sm" variant="primary" disabled={!!busy} loading={busy === 'approve:' + task.id} data-team-task-approve-gate={task.id} onClick={() => onRelease(task)}>{t('sessions.teamApproveGate')}</Button>}
      {canRetry(task.status) && <Button size="sm" variant="secondary" disabled={!!busy} loading={busy === 'retry:' + task.id} data-team-task-retry={task.id} onClick={() => onRetry(task)}>{t('sessions.teamRetryTask')}</Button>}
      {editable && <Button size="sm" disabled={!!busy} data-team-edit-task={task.id} onClick={onEdit}>{t('sessions.teamEditTask')}</Button>}
      {onAddDownstream && <Button size="sm" variant="ghost" icon={<Icon name="plus" size={12} />} disabled={!!busy} data-team-add-downstream={task.id} onClick={() => onAddDownstream({ id: task.id, title: task.title, status: task.status })}>{t('sessions.teamAddDownstreamTask')}</Button>}
      {open && <Button size="sm" variant="ghost" disabled={!!busy} data-team-task-skip={task.id} aria-expanded={skipOpen} onClick={() => setSkipOpen((value) => !value)}>{t('sessions.teamSkipTask')}</Button>}
    </div>}
    {skipOpen && !readOnly && open && (
      <div className={styles.skipBox} data-team-skip-panel={task.id}>
        <strong>{t('sessions.teamSkipChooseMode')}</strong>
        <Segmented<SkipTaskMode>
          size="sm"
          label={t('sessions.teamSkipChooseMode')}
          value={skipMode}
          onChange={setSkipMode}
          options={[
            { value: 'bypass', label: <span data-team-skip-mode="bypass">{t('sessions.teamSkipMode_bypass')}</span> },
            { value: 'cascade_cancel', label: <span data-team-skip-mode="cascade_cancel">{t('sessions.teamSkipMode_cascade_cancel')}</span> },
          ]}
        />
        <p className={styles.quiet}>{t(`sessions.teamSkipHint_${skipMode}`)}</p>
        <div className={styles.inlineFormActions}>
          <Button size="sm" variant="ghost" onClick={() => setSkipOpen(false)}>{t('common.dialog.cancel')}</Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={!!busy}
            loading={busy === 'skip:' + task.id}
            data-team-confirm-skip={task.id}
            onClick={() => {
              setSkipOpen(false);
              onSkip(task, skipMode);
            }}
          >
            {t('sessions.teamSkipConfirmAction')}
          </Button>
        </div>
      </div>
    )}
    <dl className={styles.fields}>
      {field(t('sessions.teamFieldState'), <span className={styles.taskState} data-tone={taskTone(task.status)}>
        {t(`sessions.teamTaskStatus_${task.status}`)}
        {task.status === 'cancelled' && task.skipUnblocksDownstream ? ` · ${t('sessions.teamSkipBypassedTag')}` : ''}
        {task.statusReason ? ` · ${task.statusReason}` : ''}
      </span>)}
      {field(t('sessions.teamFieldOwner'), readOnly || !open ? <Owner member={owner} /> : <FilterSelect
        className={styles.fieldSelect} label={t('sessions.teamReassignTask')} disabled={!!busy} value={task.assignedMemberId ?? ''}
        options={[
          { value: '', label: t('sessions.teamUnassigned') },
          ...[...members.values()].filter((member) => member.id !== reviewer).map((member) => ({ value: member.id, label: member.name })),
        ]}
        onChange={(next) => { if (next !== (task.assignedMemberId ?? '')) onReassign(task, next || null); }}
      />)}
      {owner && task.claimedByMemberId && field(t('sessions.teamFieldWorker'), <span className={styles.inlineMeta}>
        <Owner member={owner} />
        {onInspectMember && <button type="button" className={styles.link} onClick={() => onInspectMember(owner.id)}>{t('sessions.teamPreviewMember')}</button>}
        {owner.sessionId && <button type="button" className={styles.link} onClick={() => onFocusSession(owner.sessionId!)}>{t('sessions.teamFocusSession')}</button>}
      </span>)}
      {field(t('sessions.teamFieldBefore'), links(dependencies))}
      {field(t('sessions.teamFieldAfter'), links(dependents, dependentCount - dependents.length))}
      {field(t('sessions.teamFieldPaths'), task.ownedPaths.length ? <>
        <ul className={styles.paths}>{task.ownedPaths.map((path) => <li key={path}>{path}</li>)}</ul>
        {activeLeases.length > 0 && <span className={styles.quiet}>{t('sessions.teamPathsInUse')}</span>}
      </> : t('sessions.teamAnyPath'))}
      {field(t('sessions.teamFieldCheck'), !gate ? t('sessions.teamTaskGateNone') : gate.kind === 'command' ? <>
        <code>{formatCommand(gate)}</code>
        {(gate.cwd || gate.timeoutSecs) && <span className={styles.quiet}> {[gate.cwd, gate.timeoutSecs && gate.timeoutSecs + ' s'].filter(Boolean).join(' · ')}</span>}
      </> : <>
        {t('sessions.teamReviewedBy', { name: members.get(gate.reviewerMemberId)?.name ?? gate.reviewerMemberId })}
        {gate.instructions && <p className={styles.prose}>{gate.instructions}</p>}
      </>)}
      {task.executionRoot && field(t('sessions.teamExecutionRoot'), task.executionRoot)}
      {field(t('sessions.teamFieldRounds'), t('sessions.teamTaskRounds', { rounds: task.autoRounds, retries: task.gateRetries, max: task.maxRetries }))}
    </dl>
    {task.acceptanceCriteria.length > 0 && <section>
      <h4>{t('sessions.teamAcceptance')}</h4>
      <ul className={styles.criteria}>{task.acceptanceCriteria.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </section>}
    {task.resultSummary && <section><h4>{t('sessions.teamResult')}</h4><p className={styles.prose} data-team-result="">{task.resultSummary}</p></section>}
    {task.upstreamSummary && <section><h4>{t('sessions.teamUpstream')}</h4><p className={styles.prose}>{task.upstreamSummary}</p></section>}
  </article>;
}

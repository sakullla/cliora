import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
import type {
  OrchestrationMode, TeamMemberRecord, TeamRecord, TeamRecoveryReport, TeamTaskRow,
} from '../../../types/team';
import type { GlobalInboxItem } from '../../sessions/GlobalInboxPopover';
import { AcpRequestContent } from '../../sessions/acp/AcpRequestContent';
import { inlineActions, jumpReason, requestKindLabel } from '../../sessions/inboxDecision';
import { formatReportedUsd, isTeamTerminal, teamLimitUse } from '../teamModel';
import type { StateTone } from './TeamTaskList';
import { canRelease, canRetry } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

/** Keep the top action strip compact; overflow collapses behind an inline toggle. */
const MAX_COLLAPSED_ATTENTION = 3;

function firstLine(text: string, maxChars = 140): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? '';
  return line.length > maxChars ? line.slice(0, maxChars).trimEnd() + '…' : line;
}

function Item({ tone, title, note, body, onOpen, selected, children, ...data }: {
  tone: StateTone;
  title: string;
  note?: ReactNode;
  body?: ReactNode;
  onOpen?: () => void;
  selected?: boolean;
  children: ReactNode;
} & Record<`data-${string}`, string | undefined>) {
  return <li {...data} className={styles.needItem} data-selected={selected || undefined}>
    <span className={styles.dot} data-tone={tone} aria-hidden="true" />
    <div className={styles.needText}>
      <div className={styles.needHeadLine}>
        {onOpen ? <button type="button" className={styles.needTitle} aria-current={selected || undefined} onClick={onOpen}>{title}</button> : <strong className={styles.needTitle}>{title}</strong>}
        {note && <span className={styles.needNote}>{note}</span>}
      </div>
      {body}
    </div>
    <div className={styles.needActions}>{children}</div>
  </li>;
}

type Props = {
  team: TeamRecord;
  waits: 'interrupted' | 'limit' | 'stopped' | null;
  orchestrationMode?: OrchestrationMode;
  readyTasksCount?: number;
  interruptedMembersCount?: number;
  pausedTasksCount?: number;
  recoveryNotice?: TeamRecoveryReport | null;
  onDismissRecoveryNotice?: () => void;
  approvals: readonly GlobalInboxItem[];
  tasks: readonly TeamTaskRow[];
  stalledTasks?: readonly TeamTaskRow[];
  /** All unfinished tasks at hand, for the name of the one that holds the files. */
  known: readonly TeamTaskRow[];
  members: ReadonlyMap<string, TeamMemberRecord>;
  failedStarts: ReadonlyArray<{ member: TeamMemberRecord; reason: string; busy: boolean }>;
  busy: string;
  selectedId: string | null;
  readOnly?: boolean;
  onOpenTask: (id: string) => void;
  onOpenLimits: () => void;
  onResume: () => void;
  onRecover?: (memberIds?: string[]) => void;
  onDispatchAll?: () => void;
  onRelease: (task: TeamTaskRow) => void;
  onRetry: (task: TeamTaskRow) => void;
  onStart: (member: TeamMemberRecord) => void;
  onInspectMember?: (memberId: string) => void;
  onEditMember?: (memberId: string) => void;
  onDecide?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => void;
  onOpenRequest: (item: GlobalInboxItem) => void;
};

/** What cannot go on without the user, condensed into a compact top action strip. */
export function TeamAttention({
  team,
  waits,
  orchestrationMode = 'auto',
  readyTasksCount = 0,
  interruptedMembersCount = 0,
  pausedTasksCount = 0,
  recoveryNotice,
  onDismissRecoveryNotice,
  approvals,
  tasks,
  stalledTasks = [],
  known,
  members,
  failedStarts,
  busy,
  selectedId,
  readOnly = false,
  onOpenTask,
  onOpenLimits,
  onResume,
  onRecover,
  onDispatchAll,
  onRelease,
  onRetry,
  onStart,
  onInspectMember,
  onEditMember,
  onDecide,
  onOpenRequest,
}: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  const { wakes, cost } = teamLimitUse(team);
  const nearLimits = waits === 'limit' || isTeamTerminal(team.status) ? [] : [
    wakes?.state === 'near' && t('sessions.teamWakesLeft', { count: wakes.left, used: team.autoWakeCount, cap: team.config.maxTotalWakes }),
    cost?.state === 'near' && t('sessions.teamCostLeft', { left: formatReportedUsd(cost.left), used: formatReportedUsd(team.estimatedCostUsd), cap: formatReportedUsd(team.costBudgetUsd!) }),
  ].filter(Boolean);

  function reason(task: TeamTaskRow) {
    if (!task.conflict) return task.statusReason;
    const holder = known.find((item) => item.id === task.conflict!.conflictingTaskId)?.title;
    return t(task.assignedMemberId ? 'sessions.teamConflictAssigned' : 'sessions.teamConflictAnyone', {
      requested: task.conflict.requestedPattern, existing: task.conflict.existingPattern,
      task: holder ?? t('sessions.teamAnotherTask'),
    });
  }

  const entries: ReactNode[] = [];

  // 1. Restart-interrupted recovery banner (R1)
  if (waits === 'interrupted') {
    const summaryParts = [
      team.pauseReason || t('sessions.teamRestartInterruptedNote'),
      interruptedMembersCount > 0 ? t('sessions.teamRestartMembersCount', { count: interruptedMembersCount }) : '',
      pausedTasksCount > 0 ? t('sessions.teamRestartTasksCount', { count: pausedTasksCount }) : '',
    ].filter(Boolean);
    entries.push(<Item
      key="interrupted"
      tone="wait"
      data-team-waits="interrupted"
      title={t('sessions.teamRestartInterruptedTitle')}
      note={summaryParts.join(' · ')}
    >
      {onRecover && (
        <Button
          size="sm"
          variant="secondary"
          disabled={!!busy}
          loading={busy === 'recover'}
          data-team-attention-recover=""
          icon={<Icon name="refresh" size={13} />}
          onClick={() => onRecover()}
        >
          {t('sessions.teamRecoverAction')}
        </Button>
      )}
    </Item>);
  } else if (waits) {
    entries.push(<Item key="waits" tone="wait" data-team-waits={waits}
      title={t(waits === 'limit' ? 'sessions.teamLimitReached' : 'sessions.teamStopped')}
      note={waits === 'limit' ? t('sessions.teamLimitsExhausted') : team.pauseReason}
    >
      {waits === 'limit'
        ? <Button size="sm" onClick={onOpenLimits}>{t('sessions.teamEditLimits')}</Button>
        : <Button size="sm" disabled={!!busy} loading={busy === 'resume'} onClick={onResume}>{t('sessions.teamResume')}</Button>}
    </Item>);
  }

  // 2. Partial/degraded recovery report notice
  if (recoveryNotice && (recoveryNotice.failed.length > 0 || recoveryNotice.degradedToFresh.length > 0)) {
    const failedIds = recoveryNotice.failed.map((item) => item.memberId);
    const noteParts = [
      recoveryNotice.recovered.length > 0
        ? t('sessions.teamRecoveryRecovered', { count: recoveryNotice.recovered.length }) : '',
      recoveryNotice.degradedToFresh.length > 0
        ? t('sessions.teamRecoveryDegraded', { count: recoveryNotice.degradedToFresh.length }) : '',
      recoveryNotice.failed.length > 0
        ? recoveryNotice.failed.map((item) => `${item.memberName}: ${item.detail}`).join('；') : '',
    ].filter(Boolean);
    entries.push(<Item
      key="recovery-report"
      tone={recoveryNotice.failed.length > 0 ? 'bad' : 'wait'}
      data-team-recovery-report=""
      title={t(recoveryNotice.failed.length > 0 ? 'sessions.teamRecoveryPartialTitle' : 'sessions.teamRecoveryDegradedTitle')}
      note={noteParts.join(' · ')}
    >
      {failedIds.length > 0 && onRecover && (
        <Button size="sm" variant="secondary" disabled={!!busy} loading={busy === 'recover'} onClick={() => onRecover(failedIds)}>
          {t('sessions.teamRetryTask')}
        </Button>
      )}
      {onDismissRecoveryNotice && (
        <Button size="sm" variant="ghost" onClick={onDismissRecoveryNotice}>{t('common.dialog.close')}</Button>
      )}
    </Item>);
  }

  // 3. Blocking approvals (strictly preserving non-blind approval rules for secrets/forms/login)
  for (const item of approvals) {
    const actions = inlineActions(onDecide ? item.request : undefined);
    const hint = jumpReason(item.request);
    const member = [...members.values()].find((entry) => entry.sessionId === item.sessionId);
    const who = member?.name ?? item.title;
    entries.push(<Item key={`approval:${item.id}`} tone="wait" data-team-approval={item.request?.id ?? ''} title={item.request ? t(requestKindLabel(item.request)) : item.detail}
      note={hint ? <>{who} · <span data-team-jump-only="">{t(hint)}</span></> : who}
      body={<AcpRequestContent request={item.request} compact />}
    >
      {member && onInspectMember && (
        <Button size="sm" variant="ghost" data-team-preview-approval={member.id} onClick={() => onInspectMember(member.id)}>
          {t('sessions.teamPreviewMember')}
        </Button>
      )}
      <Button size="sm" variant="ghost" data-team-open-request="" onClick={() => onOpenRequest(item)}>{t('sessions.teamJumpToSession')}</Button>
      {(['deny', 'approve'] as const).map((decision) => actions[decision] && onDecide && <Button
        key={decision} size="sm" variant={decision === 'deny' ? 'ghost' : 'secondary'} data-team-decision={decision}
        disabled={!!busy} loading={busy === decision + item.id} onClick={() => onDecide(item, decision)}
      >{t(decision === 'deny' ? 'sessions.inboxInlineDeny' : 'sessions.inboxInlineApprove')}</Button>)}
    </Item>);
  }

  // 4. Semi-auto pending dispatch confirmation (R6)
  if (!readOnly && waits !== 'interrupted' && orchestrationMode === 'semi_auto' && readyTasksCount > 0 && onDispatchAll) {
    entries.push(<Item
      key="semi-auto"
      tone="wait"
      data-team-semi-auto-pending=""
      title={t('sessions.teamSemiAutoPendingTitle', { count: readyTasksCount })}
      note={t('sessions.teamSemiAutoPendingHint')}
    >
      <Button
        size="sm"
        variant="secondary"
        disabled={!!busy}
        loading={busy === 'dispatch-ready'}
        data-team-dispatch-all=""
        icon={<Icon name="play" size={12} />}
        onClick={onDispatchAll}
      >
        {t('sessions.teamDispatchReadyAll')}
      </Button>
    </Item>);
  }

  // 5. Failed member launches
  for (const { member, reason: why, busy: starting } of failedStarts) {
    entries.push(<Item key={`start:${member.id}`} tone="bad" data-team-failed-start={member.id}
      title={t('sessions.teamMemberLaunchFailed', { name: member.name })} note={why}
    >
      <Button size="sm" loading={starting} onClick={() => onStart(member)}>{t('sessions.teamRetryTask')}</Button>
    </Item>);
  }

  // 6. Attention tasks (waiting_human, failed, paused, path conflict)
  for (const task of tasks) {
    const ownerMember = members.get(task.claimedByMemberId ?? task.assignedMemberId ?? '');
    const owner = ownerMember?.name ?? t('sessions.teamAutoAssign');
    const state = task.conflict ? t('sessions.teamConflictTitle') : t(`sessions.teamTaskStatus_${task.status}`);
    const diagnosticLine = task.status === 'failed' && task.lastGateDiagnostic ? firstLine(task.lastGateDiagnostic) : '';
    const conflictSharedMember = task.conflict && ownerMember?.sharedDirectory ? ownerMember : null;

    entries.push(<Item key={`task:${task.id}`} tone={task.status === 'failed' ? 'bad' : 'wait'} data-team-task={task.id} data-status={task.status}
      data-team-conflict={task.conflict ? '' : undefined}
      title={task.title} selected={selectedId === task.id} onOpen={() => onOpenTask(task.id)}
      note={[`${owner} · ${state}`, reason(task)].filter(Boolean).join(' · ')}
      body={diagnosticLine ? <code className={styles.attentionDiag} data-team-attention-diagnostic="">{diagnosticLine}</code> : undefined}
    >
      {conflictSharedMember && !readOnly && onEditMember && (
        <Button size="sm" variant="ghost" data-team-conflict-edit-member={conflictSharedMember.id} onClick={() => onEditMember(conflictSharedMember.id)}>
          {t('sessions.teamSwitchToOwnWorktree')}
        </Button>
      )}
      {task.conflict && <Button size="sm" variant="ghost" onClick={() => onOpenTask(task.conflict!.conflictingTaskId)}>{t('sessions.teamViewConflictingTask')}</Button>}
      {canRetry(task.status) && <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === 'retry:' + task.id} onClick={() => onRetry(task)}>{t('sessions.teamRetryTask')}</Button>}
      {canRelease(task, !!task.gateKind) && <Button size="sm" disabled={!!busy} loading={busy === 'approve:' + task.id} onClick={() => onRelease(task)}>{t('sessions.teamApproveGate')}</Button>}
    </Item>);
  }

  // 7. Gentle stalled-task reminders (R6)
  for (const task of stalledTasks) {
    const ownerMember = members.get(task.claimedByMemberId ?? task.assignedMemberId ?? '');
    entries.push(<Item
      key={`stalled:${task.id}`}
      tone="wait"
      data-team-stalled-task={task.id}
      title={task.title}
      selected={selectedId === task.id}
      onOpen={() => onOpenTask(task.id)}
      note={t('sessions.teamStalledTaskHint', { member: ownerMember?.name ?? t('sessions.teamAutoAssign') })}
    >
      {ownerMember && onInspectMember && (
        <Button size="sm" variant="ghost" onClick={() => onInspectMember(ownerMember.id)}>
          {t('sessions.teamPreviewMember')}
        </Button>
      )}
      <Button size="sm" variant="ghost" onClick={() => onOpenTask(task.id)}>{t('sessions.teamTaskDetails')}</Button>
    </Item>);
  }

  // 8. Near limits
  if (nearLimits.length > 0) {
    entries.push(<Item key="near-limits" tone="wait" data-team-limit-near="" title={t('sessions.teamLimitNear')} note={nearLimits.join(' · ')}>
      <Button size="sm" onClick={onOpenLimits}>{t('sessions.teamEditLimits')}</Button>
    </Item>);
  }

  if (!entries.length) return null;
  const hiddenCount = Math.max(0, entries.length - MAX_COLLAPSED_ATTENTION);
  const visible = expanded || hiddenCount === 0 ? entries : entries.slice(0, MAX_COLLAPSED_ATTENTION);

  return <section className={styles.attentionStrip} data-team-group="attention" aria-label={t('sessions.teamGroupAttention')}>
    <div className={styles.attentionHead}>
      <h3 className={styles.groupHead} data-tone="wait">{t('sessions.teamGroupAttention')}<span>{entries.length}</span></h3>
      {hiddenCount > 0 && <button type="button" className={styles.attentionToggle} data-team-attention-toggle="" aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}>
        <span>{expanded ? t('sessions.teamAttentionLess') : t('sessions.teamAttentionMore', { count: hiddenCount })}</span>
        <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={12} />
      </button>}
    </div>
    <ul className={styles.needList}>{visible}</ul>
  </section>;
}

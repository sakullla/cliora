import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
import type { TeamMemberRecord, TeamRecord, TeamTaskRow } from '../../../types/team';
import type { GlobalInboxItem } from '../../sessions/GlobalInboxPopover';
import { AcpRequestContent } from '../../sessions/acp/AcpRequestContent';
import { inlineActions, jumpReason, requestKindLabel } from '../../sessions/inboxDecision';
import { formatReportedUsd, isTeamTerminal, teamLimitUse } from '../teamModel';
import type { StateTone } from './TeamTaskList';
import { canRelease, canRetry } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

/** Keep the top action strip compact; overflow collapses behind an inline toggle. */
const MAX_COLLAPSED_ATTENTION = 3;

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
  waits: 'limit' | 'stopped' | null;
  approvals: readonly GlobalInboxItem[];
  tasks: readonly TeamTaskRow[];
  /** All unfinished tasks at hand, for the name of the one that holds the files. */
  known: readonly TeamTaskRow[];
  members: ReadonlyMap<string, TeamMemberRecord>;
  failedStarts: ReadonlyArray<{ member: TeamMemberRecord; reason: string; busy: boolean }>;
  busy: string;
  selectedId: string | null;
  onOpenTask: (id: string) => void;
  onOpenLimits: () => void;
  onResume: () => void;
  onRelease: (task: TeamTaskRow) => void;
  onRetry: (task: TeamTaskRow) => void;
  onStart: (member: TeamMemberRecord) => void;
  onDecide?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => void;
  onOpenRequest: (item: GlobalInboxItem) => void;
};

/** What cannot go on without the user, condensed into a compact top action strip. */
export function TeamAttention({ team, waits, approvals, tasks, known, members, failedStarts, busy, selectedId, onOpenTask, onOpenLimits, onResume, onRelease, onRetry, onStart, onDecide, onOpenRequest }: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  // One place for both limits. A limit that is reached says more than one that is near.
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
  if (waits) {
    entries.push(<Item key="waits" tone="wait" data-team-waits={waits}
      title={t(waits === 'limit' ? 'sessions.teamLimitReached' : 'sessions.teamStopped')}
      note={waits === 'limit' ? t('sessions.teamLimitsExhausted') : team.pauseReason}
    >
      {waits === 'limit'
        ? <Button size="sm" onClick={onOpenLimits}>{t('sessions.teamEditLimits')}</Button>
        : <Button size="sm" disabled={!!busy} loading={busy === 'resume'} onClick={onResume}>{t('sessions.teamResume')}</Button>}
    </Item>);
  }
  for (const item of approvals) {
    const actions = inlineActions(onDecide ? item.request : undefined);
    const hint = jumpReason(item.request);
    const who = [...members.values()].find((member) => member.sessionId === item.sessionId)?.name ?? item.title;
    entries.push(<Item key={`approval:${item.id}`} tone="wait" data-team-approval={item.request?.id ?? ''} title={item.request ? t(requestKindLabel(item.request)) : item.detail}
      note={hint ? <>{who} · <span data-team-jump-only="">{t(hint)}</span></> : who}
      body={<AcpRequestContent request={item.request} compact />}
    >
      <Button size="sm" variant="ghost" data-team-open-request="" onClick={() => onOpenRequest(item)}>{t('sessions.teamJumpToSession')}</Button>
      {(['deny', 'approve'] as const).map((decision) => actions[decision] && onDecide && <Button
        key={decision} size="sm" variant={decision === 'deny' ? 'ghost' : 'secondary'} data-team-decision={decision}
        disabled={!!busy} loading={busy === decision + item.id} onClick={() => onDecide(item, decision)}
      >{t(decision === 'deny' ? 'sessions.inboxInlineDeny' : 'sessions.inboxInlineApprove')}</Button>)}
    </Item>);
  }
  for (const { member, reason: why, busy: starting } of failedStarts) {
    entries.push(<Item key={`start:${member.id}`} tone="bad" data-team-failed-start={member.id}
      title={t('sessions.teamMemberLaunchFailed', { name: member.name })} note={why}
    >
      <Button size="sm" loading={starting} onClick={() => onStart(member)}>{t('sessions.teamRetryTask')}</Button>
    </Item>);
  }
  for (const task of tasks) {
    const owner = members.get(task.claimedByMemberId ?? task.assignedMemberId ?? '')?.name ?? t('sessions.teamAutoAssign');
    const state = task.conflict ? t('sessions.teamConflictTitle') : t(`sessions.teamTaskStatus_${task.status}`);
    entries.push(<Item key={`task:${task.id}`} tone={task.status === 'failed' ? 'bad' : 'wait'} data-team-task={task.id} data-status={task.status}
      data-team-conflict={task.conflict ? '' : undefined}
      title={task.title} selected={selectedId === task.id} onOpen={() => onOpenTask(task.id)}
      note={[`${owner} · ${state}`, reason(task)].filter(Boolean).join(' · ')}
    >
      {task.conflict && <Button size="sm" variant="ghost" onClick={() => onOpenTask(task.conflict!.conflictingTaskId)}>{t('sessions.teamViewConflictingTask')}</Button>}
      {canRetry(task.status) && <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === 'retry:' + task.id} onClick={() => onRetry(task)}>{t('sessions.teamRetryTask')}</Button>}
      {canRelease(task, !!task.gateKind) && <Button size="sm" disabled={!!busy} loading={busy === 'approve:' + task.id} onClick={() => onRelease(task)}>{t('sessions.teamApproveGate')}</Button>}
    </Item>);
  }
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

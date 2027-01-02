import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, IconButton } from '../../../components/ui';
import type { TaskStatus, TeamBoard, TeamMemberRecord, TeamTaskRow } from '../../../types/team';
import { canRelease, canRetry, type FinishedStatus } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

export type StateTone = 'live' | 'wait' | 'bad' | 'quiet';

export function taskTone(status: TaskStatus): StateTone {
  if (status === 'in_progress' || status === 'verifying') return 'live';
  if (status === 'waiting_human' || status === 'paused') return 'wait';
  return status === 'failed' ? 'bad' : 'quiet';
}

export function Owner({ member }: { member: TeamMemberRecord | undefined }) {
  const { t } = useTranslation();
  if (!member) return <span className={styles.owner}><span>{t('sessions.teamAutoAssign')}</span></span>;
  return <span className={styles.owner} title={member.name}><ToolIcon toolId={member.toolId} size={15} /><span>{member.name}</span></span>;
}

export type RowTask = {
  id: string;
  title: string;
  status: TaskStatus;
  assignedMemberId: string | null;
  claimedByMemberId: string | null;
  openDependencies?: number;
  gateKind?: TeamTaskRow['gateKind'];
  startedAt?: number | null;
  gateRetries?: number;
  conflict?: TeamTaskRow['conflict'];
};

/** Name, owner, verification badge, state, and hover quick actions. */
export function TaskRow({
  task,
  members,
  selected,
  stalled = false,
  readOnly = false,
  busy = '',
  onOpen,
  onInspectMember,
  onRetry,
  onRelease,
}: {
  task: RowTask;
  members: ReadonlyMap<string, TeamMemberRecord>;
  selected: boolean;
  stalled?: boolean;
  readOnly?: boolean;
  busy?: string;
  onOpen: (id: string) => void;
  onInspectMember?: (memberId: string) => void;
  onRetry?: (task: RowTask) => void;
  onRelease?: (task: RowTask) => void;
}) {
  const { t } = useTranslation();
  const tone = task.conflict ? 'wait' : taskTone(task.status);
  const ownerId = task.claimedByMemberId ?? task.assignedMemberId ?? '';
  const owner = members.get(ownerId);
  const showRelease = !readOnly && !!onRelease && canRelease(
    { status: task.status, startedAt: task.startedAt ?? null, claimedByMemberId: task.claimedByMemberId },
    !!task.gateKind,
  );
  const showRetry = !readOnly && !!onRetry && canRetry(task.status);
  const showInspect = !!owner && !!onInspectMember && (task.status === 'in_progress' || task.status === 'verifying');
  const hasQuickActions = showRelease || showRetry || showInspect;

  return <li className={styles.taskItemWrap}>
    <button
      type="button"
      className={styles.taskRow}
      data-team-task={task.id}
      data-status={task.status}
      aria-current={selected || undefined}
      onClick={() => onOpen(task.id)}
    >
      <span className={styles.dot} data-tone={tone} data-pulse={task.status === 'in_progress' || undefined} aria-hidden="true" />
      <span className={styles.taskTitle} title={task.title}>{task.title}</span>
      {task.gateKind && (
        <span className={styles.taskBadge} title={t(task.gateKind === 'command' ? 'sessions.teamTaskGateCommand' : 'sessions.teamTaskGateReviewer')}>
          <Icon name={task.gateKind === 'command' ? 'terminal' : 'eye'} size={12} />
        </span>
      )}
      {task.conflict && (
        <span className={styles.taskBadge} data-tone="wait" title={t('sessions.teamConflictTitle')}>
          <Icon name="alert" size={12} />
        </span>
      )}
      {stalled && (
        <span className={styles.taskBadge} data-tone="wait" title={t('sessions.teamStalledBadge')}>
          <Icon name="clock" size={12} />
        </span>
      )}
      <Owner member={owner} />
      <span className={styles.taskState} data-tone={tone}>
        {task.status === 'blocked' && task.openDependencies
          ? t('sessions.teamWaitsForTasks', { count: task.openDependencies }) : t(`sessions.teamTaskStatus_${task.status}`)}
      </span>
    </button>
    {hasQuickActions && (
      <div className={styles.taskHoverActions}>
        {showInspect && owner && (
          <IconButton
            size="sm"
            aria-label={t('sessions.teamPreviewMember')}
            title={t('sessions.teamPreviewMember')}
            icon={<Icon name="chat" size={13} />}
            onClick={() => onInspectMember(owner.id)}
          />
        )}
        {showRetry && (
          <IconButton
            size="sm"
            disabled={!!busy}
            aria-label={t('sessions.teamRetryTask')}
            title={t('sessions.teamRetryTask')}
            icon={<Icon name="refresh" size={13} />}
            onClick={() => onRetry(task)}
          />
        )}
        {showRelease && (
          <Button
            size="sm"
            variant="secondary"
            disabled={!!busy}
            loading={busy === 'approve:' + task.id}
            onClick={() => onRelease(task)}
          >
            {t('sessions.teamApproveGate')}
          </Button>
        )}
      </div>
    )}
  </li>;
}

export function TaskGroup({ name, label, count, tone, children }: { name: string; label: string; count: number; tone?: StateTone; children: ReactNode }) {
  return <section className={styles.group} data-team-group={name} aria-label={label}>
    <h3 className={styles.groupHead} data-tone={tone}>{label}<span>{count}</span></h3>
    {children}
  </section>;
}

export function Pager({ board, busy, onPage }: { board: TeamBoard; busy: boolean; onPage: (page: number) => void }) {
  const { t } = useTranslation();
  const { page, pageSize, matching } = board;
  if (matching <= pageSize) return null;
  return <div className={styles.pagination} data-team-pagination="">
    <span>{t('sessions.teamPage', { first: page * pageSize + 1, last: Math.min((page + 1) * pageSize, matching), count: matching })}</span>
    <Button size="sm" variant="ghost" disabled={!page || busy} data-team-previous="" onClick={() => onPage(page - 1)}>{t('sessions.teamPrevious')}</Button>
    <Button size="sm" variant="ghost" disabled={(page + 1) * pageSize >= matching || busy} data-team-next="" onClick={() => onPage(page + 1)}>{t('sessions.teamNext')}</Button>
  </div>;
}

/** One line until it is opened: finished work must not push the open tasks away. */
export function FinishedTasks({ status, count, open, board, busy, onToggle, onPage, row }: {
  status: FinishedStatus;
  count: number;
  open: boolean;
  board: TeamBoard | null;
  busy: boolean;
  onToggle: () => void;
  onPage: (page: number) => void;
  row: (task: RowTask) => ReactNode;
}) {
  const { t } = useTranslation();
  if (!count) return null;
  return <section className={styles.group} data-team-group={status}>
    <button type="button" className={styles.finishedToggle} data-team-finished={status} aria-expanded={open} onClick={onToggle}>
      <Icon name={open ? 'chevronDown' : 'chevronRight'} size={14} />
      <span>{t(`sessions.teamTaskStatus_${status}`)}</span><span>{count}</span>
    </button>
    {open && (board
      ? <><ul className={styles.rows} aria-busy={busy}>{board.tasks.map(row)}</ul><Pager board={board} busy={busy} onPage={onPage} /></>
      : <p className={styles.note} role="status">{t('sessions.loading')}</p>)}
  </section>;
}

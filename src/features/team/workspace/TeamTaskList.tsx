import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button } from '../../../components/ui';
import type { TaskStatus, TeamBoard, TeamMemberRecord } from '../../../types/team';
import type { FinishedStatus } from './workspaceModel';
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

type RowTask = { id: string; title: string; status: TaskStatus; assignedMemberId: string | null; claimedByMemberId: string | null; openDependencies?: number };

/** Name, owner and state. Everything that can be done with the task is in its details. */
export function TaskRow({ task, members, selected, onOpen }: {
  task: RowTask;
  members: ReadonlyMap<string, TeamMemberRecord>;
  selected: boolean;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const tone = taskTone(task.status);
  return <li>
    <button type="button" className={styles.taskRow} data-team-task={task.id} data-status={task.status} aria-current={selected || undefined} onClick={() => onOpen(task.id)}>
      <span className={styles.dot} data-tone={tone} aria-hidden="true" />
      <span className={styles.taskTitle} title={task.title}>{task.title}</span>
      <Owner member={members.get(task.claimedByMemberId ?? task.assignedMemberId ?? '')} />
      <span className={styles.taskState} data-tone={tone}>
        {task.status === 'blocked' && task.openDependencies
          ? t('sessions.teamWaitsForTasks', { count: task.openDependencies }) : t(`sessions.teamTaskStatus_${task.status}`)}
      </span>
    </button>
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

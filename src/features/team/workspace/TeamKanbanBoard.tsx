import { useMemo, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { RowMenu } from '../../../components/RowMenu';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, IconButton, SearchField } from '../../../components/ui';
import type {
  OrchestrationMode, TeamMemberRecord, TeamTaskRecord, TeamTaskRow,
} from '../../../types/team';
import { taskTone } from './TeamTaskList';
import {
  evaluateKanbanTransition, groupTasksIntoKanban, KANBAN_COLUMNS, kanbanColumnForStatus,
  type KanbanColumnId,
} from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type KanbanTask = Pick<
  TeamTaskRow,
  | 'id'
  | 'title'
  | 'status'
  | 'assignedMemberId'
  | 'claimedByMemberId'
  | 'startedAt'
  | 'gateRetries'
  | 'gateKind'
  | 'openDependencies'
  | 'conflict'
>;

function recordToKanbanTask(task: TeamTaskRecord): KanbanTask {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    assignedMemberId: task.assignedMemberId,
    claimedByMemberId: task.claimedByMemberId,
    startedAt: task.startedAt,
    gateRetries: task.gateRetries,
    gateKind: task.verificationGate?.kind ?? null,
    openDependencies: 0,
    conflict: null,
  };
}

type Props = {
  openTasks: readonly TeamTaskRow[];
  finishedTasks: readonly TeamTaskRecord[];
  members: ReadonlyMap<string, TeamMemberRecord>;
  stalledIds: ReadonlySet<string>;
  orchestrationMode: OrchestrationMode;
  readOnly: boolean;
  busy: string;
  selectedTaskId: string | null;
  search: string;
  memberId: string | null;
  collapsedColumns: readonly KanbanColumnId[];
  onSearchChange: (value: string) => void;
  onMemberFilterChange: (memberId: string | null) => void;
  onToggleColumn: (col: KanbanColumnId) => void;
  onOpenTask: (taskId: string) => void;
  onAddTask: () => void;
  onDispatchTask: (taskId: string) => void;
  onRetryTask: (task: KanbanTask) => void;
  onReleaseTask: (task: KanbanTask) => void;
  onSkipTask: (task: KanbanTask) => void;
};

/**
 * Four-column Kanban board (`todo` / `in_progress` / `review` / `done`) supporting
 * drag-and-drop and keyboard-accessible legal state transitions (R3).
 */
export function TeamKanbanBoard({
  openTasks,
  finishedTasks,
  members,
  stalledIds,
  orchestrationMode,
  readOnly,
  busy,
  selectedTaskId,
  search,
  memberId,
  collapsedColumns,
  onSearchChange,
  onMemberFilterChange,
  onToggleColumn,
  onOpenTask,
  onAddTask,
  onDispatchTask,
  onRetryTask,
  onReleaseTask,
  onSkipTask,
}: Props) {
  const { t } = useTranslation();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<KanbanColumnId | null>(null);
  const [transitionNotice, setTransitionNotice] = useState('');

  const allTasks = useMemo(() => {
    const byId = new Map<string, KanbanTask>();
    for (const task of openTasks) byId.set(task.id, task);
    for (const task of finishedTasks) {
      if (!byId.has(task.id)) byId.set(task.id, recordToKanbanTask(task));
    }
    const needle = search.trim().toLowerCase();
    return [...byId.values()].filter((task) => {
      if (memberId && task.assignedMemberId !== memberId && task.claimedByMemberId !== memberId) return false;
      if (needle && !task.title.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [openTasks, finishedTasks, search, memberId]);

  const columns = useMemo(() => groupTasksIntoKanban(allTasks), [allTasks]);

  function attemptMove(task: KanbanTask, targetCol: KanbanColumnId) {
    const plan = evaluateKanbanTransition(task, targetCol, { readOnly, orchestrationMode });
    if (!plan.allowed) {
      if (plan.reason !== 'same_column') {
        setTransitionNotice(t(`sessions.teamKanbanBlocked_${plan.reason}`));
      }
      return;
    }
    setTransitionNotice('');
    if (plan.action === 'dispatch') onDispatchTask(task.id);
    else if (plan.action === 'retry') onRetryTask(task);
    else if (plan.action === 'release') onReleaseTask(task);
    else if (plan.action === 'skip') onSkipTask(task);
  }

  function handleDrop(event: DragEvent<HTMLElement>, targetCol: KanbanColumnId) {
    event.preventDefault();
    const id = event.dataTransfer.getData('text/plain') || draggingId;
    setDraggingId(null);
    setDragOverCol(null);
    if (!id) return;
    const task = allTasks.find((item) => item.id === id);
    if (task) attemptMove(task, targetCol);
  }

  return (
    <div className={styles.boardView} data-team-kanban="">
      <div className={styles.boardToolbar}>
        <SearchField
          size="sm"
          className={styles.search}
          label={t('sessions.teamSearch')}
          placeholder={t('sessions.teamSearch')}
          value={search}
          onChange={onSearchChange}
          inputData={{ 'data-team-search': '' }}
        />
        <FilterSelect
          className={styles.filterSelect}
          label={t('sessions.teamFilterMember')}
          value={memberId ?? 'all'}
          options={[
            { value: 'all', label: t('sessions.teamFilterAllMembers') },
            ...[...members.values()].map((member) => ({ value: member.id, label: member.name })),
          ]}
          onChange={(value) => onMemberFilterChange(value === 'all' ? null : value)}
        />
        {!readOnly && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon name="plus" size={14} />}
            data-team-toggle-add-task=""
            onClick={onAddTask}
          >
            {t('sessions.teamAddTask')}
          </Button>
        )}
      </div>

      {transitionNotice && (
        <div className={styles.boardNotice} role="status" data-team-kanban-notice="">
          <span>{transitionNotice}</span>
          <IconButton
            size="sm"
            aria-label={t('common.dialog.close')}
            icon={<Icon name="close" size={12} />}
            onClick={() => setTransitionNotice('')}
          />
        </div>
      )}

      <div className={styles.boardColumns}>
        {KANBAN_COLUMNS.map((colId) => {
          const items = columns[colId];
          const collapsed = collapsedColumns.includes(colId);
          const isDropTarget = dragOverCol === colId && draggingId !== null;
          return (
            <section
              key={colId}
              className={styles.boardCol}
              data-team-kanban-col={colId}
              data-collapsed={collapsed || undefined}
              data-drop-target={isDropTarget || undefined}
              aria-label={t(`sessions.teamKanbanCol_${colId}`)}
              onDragOver={(event) => {
                if (readOnly) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                if (dragOverCol !== colId) setDragOverCol(colId);
              }}
              onDragLeave={() => {
                if (dragOverCol === colId) setDragOverCol(null);
              }}
              onDrop={(event) => handleDrop(event, colId)}
            >
              <header className={styles.boardColHead}>
                <button
                  type="button"
                  className={styles.boardColToggle}
                  aria-expanded={!collapsed}
                  data-team-kanban-collapse={colId}
                  onClick={() => onToggleColumn(colId)}
                >
                  <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={13} />
                  <span>{t(`sessions.teamKanbanCol_${colId}`)}</span>
                  <span className={styles.boardColCount}>{items.length}</span>
                </button>
                {colId === 'todo' && !readOnly && (
                  <IconButton
                    size="sm"
                    aria-label={t('sessions.teamAddTask')}
                    title={t('sessions.teamAddTask')}
                    icon={<Icon name="plus" size={13} />}
                    onClick={onAddTask}
                  />
                )}
              </header>

              {!collapsed && (
                <div className={styles.boardCards}>
                  {items.length === 0 ? (
                    <p className={styles.boardEmpty}>{t('sessions.teamKanbanColEmpty')}</p>
                  ) : (
                    items.map((task) => {
                      const owner = members.get(task.claimedByMemberId ?? task.assignedMemberId ?? '');
                      const tone = task.conflict ? 'wait' : taskTone(task.status);
                      const currentCol = kanbanColumnForStatus(task.status);
                      const legalMoves = readOnly
                        ? []
                        : KANBAN_COLUMNS.filter((target) => target !== currentCol)
                            .map((target) => ({ target, plan: evaluateKanbanTransition(task, target, { readOnly, orchestrationMode }) }))
                            .filter((entry) => entry.plan.allowed);

                      return (
                        <article
                          key={task.id}
                          className={styles.boardCard}
                          draggable={!readOnly && !busy}
                          data-team-kanban-card={task.id}
                          data-team-task={task.id}
                          data-status={task.status}
                          data-selected={selectedTaskId === task.id || undefined}
                          onDragStart={(event) => {
                            setDraggingId(task.id);
                            event.dataTransfer.setData('text/plain', task.id);
                            event.dataTransfer.effectAllowed = 'move';
                          }}
                          onDragEnd={() => {
                            setDraggingId(null);
                            setDragOverCol(null);
                          }}
                        >
                          <div className={styles.boardCardTop}>
                            <button
                              type="button"
                              className={styles.boardCardTitle}
                              aria-current={selectedTaskId === task.id || undefined}
                              onClick={() => onOpenTask(task.id)}
                            >
                              {task.title}
                            </button>
                            <RowMenu label={t('sessions.teamKanbanCardActions')} title={t('sessions.teamKanbanCardActions')}>
                              <button type="button" role="menuitem" onClick={() => onOpenTask(task.id)}>
                                {t('sessions.teamTaskDetails')}
                              </button>
                              {legalMoves.length > 0 && <div role="separator" />}
                              {legalMoves.map(({ target, plan }) => (
                                <button
                                  key={target}
                                  type="button"
                                  role="menuitem"
                                  disabled={!!busy}
                                  data-team-kanban-move={`${task.id}:${target}`}
                                  onClick={() => attemptMove(task, target)}
                                >
                                  {t(`sessions.teamKanbanMove_${plan.allowed ? plan.action : 'retry'}`, {
                                    column: t(`sessions.teamKanbanCol_${target}`),
                                  })}
                                </button>
                              ))}
                            </RowMenu>
                          </div>

                          <div className={styles.boardCardMeta}>
                            <span className={styles.boardCardOwner}>
                              {owner ? (
                                <>
                                  <ToolIcon toolId={owner.toolId} size={13} />
                                  <span>{owner.name}</span>
                                </>
                              ) : (
                                <span>{t('sessions.teamAutoAssign')}</span>
                              )}
                            </span>
                            <span className={styles.boardCardBadges}>
                              {task.gateKind && (
                                <span className={styles.taskBadge} title={t(task.gateKind === 'command' ? 'sessions.teamTaskGateCommand' : 'sessions.teamTaskGateReviewer')}>
                                  <Icon name={task.gateKind === 'command' ? 'terminal' : 'eye'} size={11} />
                                </span>
                              )}
                              {task.openDependencies > 0 && (
                                <span className={styles.boardDepBadge} title={t('sessions.teamWaitsForTasks', { count: task.openDependencies })}>
                                  {t('sessions.teamWaitsForTasks', { count: task.openDependencies })}
                                </span>
                              )}
                              {task.conflict && (
                                <span className={styles.taskBadge} data-tone="wait" title={t('sessions.teamConflictTitle')}>
                                  <Icon name="alert" size={11} />
                                </span>
                              )}
                              {stalledIds.has(task.id) && (
                                <span className={styles.taskBadge} data-tone="wait" title={t('sessions.teamStalledBadge')}>
                                  <Icon name="clock" size={11} />
                                </span>
                              )}
                              <span className={styles.boardCardState} data-tone={tone}>
                                {t(`sessions.teamTaskStatus_${task.status}`)}
                              </span>
                            </span>
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

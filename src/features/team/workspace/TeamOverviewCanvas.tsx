import type { ReactNode, RefObject, UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { Button, SearchField } from '../../../components/ui';
import type { AcpSessionSnapshot } from '../../../types/acp';
import type { WorkbenchSession } from '../../../types/launch';
import type { AdapterDescriptor } from '../../../types/native';
import type {
  TaskStatus, TeamBoard, TeamMemberRecord, TeamOverview, TeamTaskRecord, TeamTaskRow,
} from '../../../types/team';
import type { SessionsRead } from '../../sessions/compare/compareWorkspaceModel';
import { TASK_STATUS_ORDER } from '../teamModel';
import { TeamTaskPicker } from '../TeamTaskPicker';
import { TeamDeliverySummary } from './TeamDeliverySummary';
import { TeamLiveRoster } from './TeamLiveRoster';
import type { TeamStarts } from './TeamMembers';
import { FinishedTasks, Pager, TaskGroup, TaskRow, type RowTask } from './TeamTaskList';
import type {
  FinishedStatus, TaskGroups, TeamAggregatedChanges, TeamViewState,
} from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type Props = {
  teamId: string;
  overview: TeamOverview;
  board: TeamBoard | null;
  completedTasks: readonly TeamTaskRecord[];
  tools: readonly AdapterDescriptor[];
  starts: TeamStarts;
  members: ReadonlyMap<string, TeamMemberRecord>;
  groups: TaskGroups;
  stalledIds: ReadonlySet<string>;
  sessionsById?: ReadonlyMap<string, WorkbenchSession>;
  sessionsRead: SessionsRead;
  snapshotOf: (sessionId: string | null | undefined) => AcpSessionSnapshot | undefined;
  aggregatedChanges: TeamAggregatedChanges;
  cleanupCount: number;
  view: TeamViewState;
  search: string;
  onSearchChange: (value: string) => void;
  filtering: boolean;
  filterCount: number;
  readOnly: boolean;
  busy: string;
  loading: boolean;
  listLoading: boolean;
  waits: 'interrupted' | 'limit' | 'stopped' | null;
  selectedMemberId: string | null;
  selectedTaskId: string | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  onFilter: (patch: Partial<Pick<TeamViewState, 'search' | 'status' | 'memberId' | 'dependsOn' | 'filterPage'>>) => void;
  onToggleFilters: () => void;
  onOpenTask: (taskId: string) => void;
  onAddTask: () => void;
  onMoreTasks: () => void;
  onToggleFinished: (status: FinishedStatus) => void;
  onFinishedPage: (status: FinishedStatus, page: number) => void;
  onPreviewMember: (memberId: string) => void;
  onViewMemberChanges: (memberId: string) => void;
  onFocusSession: (sessionId: string) => void;
  onStartMember: (member: TeamMemberRecord) => void;
  onRecoverMember?: (memberId: string) => void;
  onStopMember: (member: TeamMemberRecord) => void;
  onEditMember: (memberId: string) => void;
  onAddMember: () => void;
  onRetryTask: (task: RowTask) => void;
  onReleaseTask: (task: RowTask) => void;
  onCompleteTeam: () => void;
  onOpenChanges: () => void;
  onReviewTwiglane?: () => void;
  onOpenCleanup: () => void;
  onOpenActivity: () => void;
};

/**
 * Default Command Center view combining delivery summary, live member situational awareness,
 * and scannable task progress on a single unified canvas (R2, R4).
 */
export function TeamOverviewCanvas({
  teamId,
  overview,
  board,
  completedTasks,
  tools,
  starts,
  members,
  groups,
  stalledIds,
  sessionsById,
  sessionsRead,
  snapshotOf,
  aggregatedChanges,
  cleanupCount,
  view,
  search,
  onSearchChange,
  filtering,
  filterCount,
  readOnly,
  busy,
  loading,
  listLoading,
  waits,
  selectedMemberId,
  selectedTaskId,
  scrollRef,
  onScroll,
  onFilter,
  onToggleFilters,
  onOpenTask,
  onAddTask,
  onMoreTasks,
  onToggleFinished,
  onFinishedPage,
  onPreviewMember,
  onViewMemberChanges,
  onFocusSession,
  onStartMember,
  onRecoverMember,
  onStopMember,
  onEditMember,
  onAddMember,
  onRetryTask,
  onReleaseTask,
  onCompleteTeam,
  onOpenChanges,
  onReviewTwiglane,
  onOpenCleanup,
  onOpenActivity,
}: Props) {
  const { t } = useTranslation();
  const { team } = overview;
  const totalTasks = overview.metrics.totalTasks;

  const renderRow = (task: RowTask) => (
    <TaskRow
      key={task.id}
      task={task}
      members={members}
      selected={selectedTaskId === task.id}
      stalled={stalledIds.has(task.id)}
      readOnly={readOnly}
      busy={busy}
      onOpen={onOpenTask}
      onInspectMember={onPreviewMember}
      onRetry={onRetryTask}
      onRelease={onReleaseTask}
    />
  );

  const renderFinished = (status: FinishedStatus): ReactNode => (
    <FinishedTasks
      status={status}
      count={overview.statusCounts[status] ?? 0}
      open={view.finished?.status === status}
      board={view.finished?.status === status ? board : null}
      busy={listLoading}
      row={renderRow}
      onToggle={() => onToggleFinished(status)}
      onPage={(page) => onFinishedPage(status, page)}
    />
  );

  const mapRow = (task: TeamTaskRow): RowTask => task;

  return (
    <div ref={scrollRef} className={styles.list} data-team-overview="" data-team-tasks-panel="" onScroll={onScroll}>
      <div className={styles.overviewBody}>
        <TeamDeliverySummary
          overview={overview}
          completedTasks={completedTasks}
          aggregatedChanges={aggregatedChanges}
          cleanupCount={cleanupCount}
          busy={busy}
          onCompleteTeam={onCompleteTeam}
          onOpenChanges={onOpenChanges}
          onViewMemberChanges={onViewMemberChanges}
          onReviewTwiglane={onReviewTwiglane}
          onOpenCleanup={onOpenCleanup}
          onOpenTask={onOpenTask}
        />

        <TeamLiveRoster
          team={team}
          members={overview.members}
          tasks={overview.tasks}
          totalTasks={totalTasks}
          tools={tools}
          starts={starts}
          sessionsById={sessionsById}
          sessionsRead={sessionsRead}
          snapshotOf={snapshotOf}
          changesByMember={aggregatedChanges.byMember}
          readOnly={readOnly}
          busy={busy}
          selectedMemberId={selectedMemberId}
          onPreviewMember={onPreviewMember}
          onOpenTask={onOpenTask}
          onViewMemberChanges={onViewMemberChanges}
          onFocusSession={onFocusSession}
          onStartMember={onStartMember}
          onRecoverMember={onRecoverMember}
          onStopMember={onStopMember}
          onEditMember={onEditMember}
          onAddMember={onAddMember}
        />

        <section className={styles.tasksSection} aria-label={t('sessions.teamView_tasks')}>
          <div className={styles.sectionHeader}>
            <div className={styles.sectionTitleGroup}>
              <h3 className={styles.sectionTitle}>{t('sessions.teamView_tasks')}</h3>
              <span className={styles.sectionCount}>
                {overview.metrics.completedTasks}/{totalTasks}
              </span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon name="list" size={13} />}
              data-team-open-activity-inline=""
              onClick={onOpenActivity}
            >
              {t('sessions.teamView_activity')}
            </Button>
          </div>

          {team.pauseReason && !waits && <p className={styles.quiet}>{team.pauseReason}</p>}

          <div className={styles.toolbar}>
            <SearchField
              size="sm"
              className={styles.search}
              label={t('sessions.teamSearch')}
              placeholder={t('sessions.teamSearch')}
              value={search}
              onChange={onSearchChange}
              inputData={{ 'data-team-search': '' }}
            />
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon name="sliders" size={14} />}
              aria-expanded={view.filtersOpen}
              data-team-filters=""
              onClick={onToggleFilters}
            >
              {filterCount ? t('sessions.teamFiltersActive', { count: filterCount }) : t('sessions.teamFilters')}
            </Button>
            {!readOnly && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon name="plus" size={14} />}
                data-team-toggle-add-task=""
                onClick={onAddTask}
              >
                {t(view.drafts.new && view.editing !== 'new' ? 'sessions.teamContinueDraft' : 'sessions.teamAddTask')}
              </Button>
            )}
          </div>

          {view.filtersOpen && (
            <div className={styles.filters}>
              <FilterSelect
                className={styles.filterSelect}
                label={t('sessions.teamFilterStatus')}
                value={view.status ?? 'all'}
                options={[
                  { value: 'all', label: t('sessions.teamFilterAll') },
                  ...TASK_STATUS_ORDER.map((status) => ({ value: status, label: t(`sessions.teamTaskStatus_${status}`) })),
                ]}
                onChange={(value) => onFilter({ status: value === 'all' ? null : value as TaskStatus })}
              />
              <FilterSelect
                className={styles.filterSelect}
                label={t('sessions.teamFilterMember')}
                value={view.memberId ?? 'all'}
                options={[
                  { value: 'all', label: t('sessions.teamFilterAllMembers') },
                  ...overview.members.map((member) => ({ value: member.id, label: member.name })),
                ]}
                onChange={(value) => onFilter({ memberId: value === 'all' ? null : value })}
              />
              <TeamTaskPicker
                teamId={teamId}
                label={t('sessions.teamFilterDependency')}
                selected={view.dependsOn ? [view.dependsOn] : []}
                onChange={([task]) => onFilter({ dependsOn: task ?? null })}
              />
            </div>
          )}

          {filtering ? (
            <section className={styles.group} data-team-group="matches" aria-label={t('sessions.teamMatches')}>
              {!board ? (
                <p className={styles.note} role="status">{t('sessions.loading')}</p>
              ) : (
                <>
                  <h3 className={styles.groupHead}>{t('sessions.teamMatches')}<span>{board.matching}</span></h3>
                  {board.tasks.length ? (
                    <ul className={styles.rows} aria-busy={listLoading}>{board.tasks.map(renderRow)}</ul>
                  ) : (
                    <p className={styles.note}>{t('sessions.teamNoTasks')}</p>
                  )}
                  <Pager board={board} busy={listLoading} onPage={(filterPage) => onFilter({ filterPage })} />
                </>
              )}
            </section>
          ) : (
            <>
              {readOnly && groups.attention.length > 0 && (
                <TaskGroup name="open" label={t('sessions.teamGroupOpen')} count={groups.attention.length}>
                  <ul className={styles.rows}>{groups.attention.map(mapRow).map(renderRow)}</ul>
                </TaskGroup>
              )}
              {groups.running.length > 0 && (
                <TaskGroup name="running" label={t('sessions.teamGroupRunning')} count={groups.running.length} tone="live">
                  <ul className={styles.rows}>{groups.running.map(mapRow).map(renderRow)}</ul>
                </TaskGroup>
              )}
              {groups.next.length > 0 && (
                <TaskGroup name="next" label={t('sessions.teamGroupNext')} count={groups.next.length}>
                  <ul className={styles.rows}>{groups.next.map(mapRow).map(renderRow)}</ul>
                </TaskGroup>
              )}
              {overview.remaining > 0 && (
                <Button size="sm" variant="ghost" loading={loading} data-team-more-tasks="" onClick={onMoreTasks}>
                  {t('sessions.teamMoreTasks', { count: overview.remaining })}
                </Button>
              )}
              {renderFinished('completed')}
              {renderFinished('cancelled')}
              {!totalTasks && <p className={styles.note}>{t('sessions.teamNoTasksYet')}</p>}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

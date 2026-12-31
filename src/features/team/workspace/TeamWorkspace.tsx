import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { RowMenu } from '../../../components/RowMenu';
import { SidePanel } from '../../../components/SidePanel';
import { Button, IconButton, SearchField, Segmented } from '../../../components/ui';
import { confirmAction } from '../../../lib/confirm';
import { formatFailure } from '../../../lib/feedback';
import { agentTeam } from '../../../lib/native';
import type { AdapterDescriptor } from '../../../types/native';
import type { TaskStatus, TeamMemberRecord, TeamRecord, TeamTaskRecord, TeamTaskRow } from '../../../types/team';
import type { GlobalInboxItem } from '../../sessions/GlobalInboxPopover';
import type { StageFrame } from '../../sessions/StageHeader';
import { StagePage } from '../../sessions/StagePage';
import { TeamTaskGraph, type GraphSelectSource, type TeamTaskGraphHandle } from '../graph/TeamTaskGraph';
import { TeamCoordination, TeamLimitsEditor } from '../TeamCoordination';
import { startTaskEdit, TeamTaskEditor } from '../TeamTaskEditor';
import { TeamTaskPicker } from '../TeamTaskPicker';
import { isTeamTerminal, TASK_STATUS_ORDER, wakeLimitReached } from '../teamModel';
import { TeamFeed } from './TeamActivity';
import { TeamAttention } from './TeamAttention';
import { TeamComposer } from './TeamComposer';
import { TeamMembers, type TeamStarts } from './TeamMembers';
import { TeamTaskDetail } from './TeamTaskDetail';
import { FinishedTasks, Pager, TaskGroup, TaskRow } from './TeamTaskList';
import { useKeptScroll, useTeamMemory, useTeamWorkspace } from './useTeamWorkspace';
import { BROADCAST, changeTeamView, clearSentMail, groupTasks, listQuery, readTaskLayout, rememberTaskLayout, teamWaits, type FinishedStatus, type TaskLayout, type TeamPanel, type TeamViewMemory, type TeamViewState } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type Props = {
  frame: StageFrame;
  teams: TeamRecord[];
  selectedTeamId: string | null;
  tools: AdapterDescriptor[];
  /** The list of the one `useInboxDecisions` of the workbench, which the global inbox shows too. */
  inboxItems: readonly GlobalInboxItem[];
  starts: TeamStarts;
  /** Drafts, choices and scroll positions of a team, kept while a session is in front. */
  memoryOf: (teamId: string) => TeamViewMemory;
  onSelectTeam: (teamId: string) => void;
  onOpenCreateTeam: () => void;
  onTeamsChanged: () => void;
  /** Reports a failure through `starts` instead of rejecting. */
  onLaunchMember: (team: TeamRecord, member: TeamMemberRecord) => Promise<unknown>;
  onFocusSession: (sessionId: string) => void;
  onInspectDiff: (sessionId: string) => void;
  onReviewTwiglane: (sessionId: string) => void;
  onRespondInboxInline?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => Promise<void>;
  onSelectInboxItem: (item: GlobalInboxItem) => void;
  onClose: () => void;
};

/** Below this width of the page the right side lies over the list. */
const SPLIT_WIDTH = 860;

export function TeamWorkspace(props: Props) {
  const { t } = useTranslation();
  const { selectedTeamId, teams, onSelectTeam } = props;
  const team = teams.find((item) => item.id === selectedTeamId) ?? teams[0];
  const teamId = team?.id;
  useEffect(() => {
    if (teamId && teamId !== selectedTeamId) onSelectTeam(teamId);
  }, [teamId, selectedTeamId, onSelectTeam]);
  if (team) return <TeamPage key={team.id} {...props} listed={team} />;
  return <StagePage frame={props.frame} view="team" title={t('sessions.teamMissionTitle')} onBack={props.onClose}>
    <div className={styles.empty}>
      <strong>{t('sessions.teamEmptyTitle')}</strong>
      <p>{t('sessions.teamEmptyDetail')}</p>
      <Button size="sm" icon={<Icon name="plus" size={13} />} onClick={props.onOpenCreateTeam}>{t('sessions.teamNewButton')}</Button>
    </div>
  </StagePage>;
}

type Confirmation = { title: string; message: string };

function TeamPage({ frame, teams, listed, tools, inboxItems, starts, memoryOf, onSelectTeam, onOpenCreateTeam, onTeamsChanged, onLaunchMember, onFocusSession, onInspectDiff, onReviewTwiglane, onRespondInboxInline, onSelectInboxItem, onClose }: Props & { listed: TeamRecord }) {
  const { t } = useTranslation();
  const teamId = listed.id;
  const [memory] = useState(() => memoryOf(teamId));
  const { view, action: { busy, error, failed, settled } } = useTeamMemory(memory);
  const update = useCallback((patch: Partial<TeamViewState>) => changeTeamView(memory, patch), [memory]);
  const clearError = () => changeTeamView(memory, {}, { error: '', failed: '' });
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const root = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(true);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const measure = () => { if (node.clientWidth) setSplit(node.clientWidth >= SPLIT_WIDTH); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const draft = view.editing ? view.drafts[view.editing] : undefined;
  const side: 'edit' | 'task' | TeamPanel = draft ? 'edit' : view.taskId ? 'task' : view.panel;
  const sideShown = split || side === 'edit' || side === 'task' || view.panelOpen;
  const [search, setSearch] = useState(view.search);
  useEffect(() => {
    if (search.trim() === view.search) return;
    const timer = window.setTimeout(() => filter({ search: search.trim() }), 180);
    return () => window.clearTimeout(timer);
  }, [search, view.search]);

  const [layout, setLayout] = useState(readTaskLayout);
  const graphShown = layout === 'graph';
  const graph = useRef<TeamTaskGraphHandle>(null);
  function chooseLayout(next: TaskLayout) {
    rememberTaskLayout(next);
    setLayout(next);
  }
  const list = graphShown ? null : listQuery(view);
  const data = useTeamWorkspace(teamId, {
    taskPages: view.taskPages, taskId: view.taskId, list, graph: graphShown,
    feed: sideShown && side === 'activity' ? { memberId: view.feedMember, pages: view.feedPages } : null,
  });
  const { overview, board, refresh } = data;
  // A start can also come from the session list.
  const seenStarts = useRef(starts);
  useEffect(() => {
    if (seenStarts.current === starts) return;
    seenStarts.current = starts;
    refresh();
  }, [starts, refresh]);
  // Also after a refusal: it usually means that the page shows an older state.
  const seenSettled = useRef(settled);
  useEffect(() => {
    if (seenSettled.current === settled) return;
    seenSettled.current = settled;
    refresh();
  }, [settled, refresh]);
  const team = overview?.team ?? listed;
  const readOnly = isTeamTerminal(team.status);
  const members = useMemo(() => new Map((overview?.members ?? []).map((member) => [member.id, member])), [overview?.members]);
  const groups = useMemo(() => groupTasks(overview?.tasks ?? []), [overview?.tasks]);
  const approvals = useMemo(() => {
    const own = new Set([...members.values()].map((member) => member.sessionId).filter(Boolean));
    return inboxItems.filter((item) => item.section === 'blocking' && own.has(item.sessionId));
  }, [inboxItems, members]);
  const failedStarts = readOnly ? [] : [...members.values()]
    .filter((member) => !member.sessionId && starts.errors[member.id])
    .map((member) => ({ member, reason: starts.errors[member.id], busy: starts.busy.has(member.id) }));

  const listScroll = useKeptScroll(memory.scroll, graphShown ? 'graph' : 'list', !!overview && (!list || !!board));
  const sideKey = side === 'task' ? 'task:' + view.taskId : side === 'edit' ? 'edit:' + view.editing : side;
  const sideReady = side === 'task' ? !!data.task : side === 'activity' ? !!data.activity : !!overview;
  const sideScroll = useKeptScroll(memory.scroll, sideKey, sideReady);

  function filter(patch: Partial<Pick<TeamViewState, 'search' | 'status' | 'memberId' | 'dependsOn' | 'filterPage'>>) {
    update({ filterPage: 0, ...patch });
    toTop();
  }
  function toTop() {
    memory.scroll.list = 0;
    listScroll.ref.current?.scrollTo(0, 0);
  }
  const inSide = () => !!document.activeElement?.closest('[data-team-side]');
  /** The first control of the side: the way back. */
  function focusSide() {
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-team-side-back]')?.focus({ preventScroll: true }));
  }
  function openTask(taskId: string) {
    // The link that was followed is gone with the task it stood in.
    if (split && inSide()) focusSide();
    delete memory.scroll['task:' + taskId];
    update({ taskId, editing: null });
    clearError();
  }
  function selectInGraph(taskId: string | null, source: GraphSelectSource) {
    if (!taskId) {
      update({ taskId: null, editing: null });
      return;
    }
    openTask(taskId);
    if (split && source === 'keyboard') focusSide();
  }
  /** Where the focus belongs once the details of this task are closed. */
  function focusTask(from: string) {
    if (graph.current?.focusTask(from)) return;
    const rows = root.current?.querySelectorAll<HTMLElement>('[data-team-task]') ?? [];
    const row = [...rows].find((item) => item.dataset.teamTask === from);
    (row?.matches('button') ? row : row?.querySelector('button') ?? root.current?.querySelector<HTMLElement>('[aria-checked="true"]'))?.focus({ preventScroll: true });
  }
  function openPanel(panel: TeamPanel) {
    update({ panel, panelOpen: true, taskId: null, editing: null });
    clearError();
  }
  function openLimits() {
    openPanel('usage');
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-team-limits] [data-team-limit="maxTotalWakes"]')?.focus());
  }
  /** One step back: from a form to the task, from a task to the panel, and over the list back to it. */
  function closeSide() {
    const from = view.taskId;
    if (view.editing) update({ editing: null });
    else update({ taskId: null, panelOpen: false });
    if (!split || view.editing || !from) return;
    requestAnimationFrame(() => focusTask(from));
  }
  function edit(task: TeamTaskRecord | null) {
    const key = task?.id ?? 'new';
    const drafts = view.drafts[key] ? view.drafts : { ...view.drafts, [key]: startTaskEdit(task, data.task?.dependencies) };
    update({ drafts, editing: key });
    clearError();
  }
  /** After a save only the draft that was saved goes. */
  function dropDraft(key: string, saved = memory.state.drafts[key]) {
    if (memory.state.drafts[key] !== saved) return;
    const { [key]: _, ...drafts } = memory.state.drafts;
    update({ drafts, editing: memory.state.editing === key ? null : memory.state.editing });
  }

  async function run(key: string, action: () => Promise<unknown>, confirmation?: Confirmation, reread = true) {
    if (memory.action.busy) return;
    changeTeamView(memory, {}, { busy: key, error: '', failed: '' });
    let failure = '';
    try {
      if (confirmation && !await confirmAction(confirmation.message, () => mounted.current, {
        title: confirmation.title, confirmLabel: confirmation.title, destructive: true,
      })) return;
      await action();
      if (reread) onTeamsChanged();
    } catch (reason) {
      failure = formatFailure(reason, t('sessions.teamActionFailed'), '');
    } finally {
      changeTeamView(memory, {}, { busy: '', error: failure, failed: failure && key, settled: memory.action.settled + (reread ? 1 : 0) });
    }
  }
  const release = (task: Pick<TeamTaskRow, 'id' | 'title' | 'status' | 'startedAt' | 'gateRetries'>) => void run('approve:' + task.id, () => agentTeam.approveTaskGate(teamId, task),
    { title: t('sessions.teamApproveGate'), message: t('sessions.teamConfirmApprove', { name: task.title }) });
  const retry = (task: { id: string }) => void run('retry:' + task.id, () => agentTeam.retryTask(teamId, task.id));
  const resume = () => void run('resume', () => agentTeam.resume(teamId));
  const start = (member: TeamMemberRecord) => void onLaunchMember(team, member);
  const send = (to: string) => void run('send', async () => {
    const sent = memory.state.mail;
    const { subject, body, inboxOnly, task } = sent;
    const recipient = to === BROADCAST ? null : to;
    await agentTeam.sendMessage(teamId, subject.trim() || t('sessions.teamMailboxDefaultSubject'), body.trim(), {
      toMemberId: recipient, taskId: task?.id, inboxOnly, kind: recipient ? 'direct' : 'broadcast',
    });
    // The recipient chosen in the list stays for the next message; what applied to this one does not.
    update({ mail: clearSentMail(memory.state.mail, sent) });
    delete memory.scroll.activity;
    if (mounted.current && side === 'activity') sideScroll.ref.current?.scrollTo(0, 0);
  });

  const row = (task: Parameters<typeof TaskRow>[0]['task']) =>
    <TaskRow key={task.id} task={task} members={members} selected={view.taskId === task.id} onOpen={openTask} />;
  const finished = (status: FinishedStatus) => <FinishedTasks
    status={status} count={overview?.statusCounts[status] ?? 0} open={view.finished?.status === status}
    board={view.finished?.status === status ? board : null} busy={data.listLoading} row={row}
    onToggle={() => update({ finished: view.finished?.status === status ? null : { status, page: 0 } })}
    onPage={(page) => update({ finished: { status, page } })}
  />;
  const filtering = list?.kind === 'filter';
  const graphMembers = overview?.members;
  const filterCount = [view.status, view.memberId, view.dependsOn].filter(Boolean).length;
  const composerShown = side === 'activity' && sideShown && !!overview && !readOnly;
  const sendFailed = composerShown && failed === 'send';
  const errorNote = error && !sendFailed && <p className={styles.error} role="alert" data-team-error="">{error}</p>;
  const waits = teamWaits(team, wakeLimitReached(team));

  let content: ReactNode = null;
  if (overview) {
    if (draft && view.editing) {
      const key = view.editing;
      content = !readOnly && <TeamTaskEditor
        key={key} detail={overview} editor={draft} busy={!!busy} saving={busy === 'save-task:' + key}
        onChange={(next) => update({ drafts: { ...memory.state.drafts, [key]: next } })}
        onCancel={() => dropDraft(key)}
        onSave={(save) => void run('save-task:' + key, async () => { await save(); dropDraft(key, draft); })}
      />;
    } else if (view.taskId) {
      content = data.task
        ? <TeamTaskDetail view={data.task} members={members} readOnly={readOnly} busy={busy} onOpenTask={openTask} onFocusSession={onFocusSession}
          onEdit={() => edit(data.task!.task)} onRelease={release} onRetry={retry}
          onSkip={(task) => void run('skip:' + task.id, () => agentTeam.skipTask(teamId, task.id, t('sessions.teamSkippedByUser')),
            { title: t('sessions.teamSkipTask'), message: t('sessions.teamConfirmSkip', { name: task.title }) })}
          onReassign={(task, memberId) => void run('reassign:' + task.id, () => agentTeam.reassignTask(teamId, task.id, memberId),
            task.status === 'pending' || task.status === 'ready' || task.status === 'blocked' ? undefined
              : { title: t('sessions.teamReassignTask'), message: t('sessions.teamConfirmReassign', { name: task.title }) })}
        />
        : data.taskFailure
          ? <p className={styles.error} role="alert">{formatFailure(data.taskFailure, t('sessions.teamLoadFailed'), '')}</p>
          : <p className={styles.note} role="status">{t('sessions.loading')}</p>;
    } else if (view.panel === 'members') {
      content = <TeamMembers team={team} members={overview.members} tools={tools} starts={starts} readOnly={readOnly} busy={busy}
        onStart={start} onFocusSession={onFocusSession} onInspectDiff={onInspectDiff} onReview={onReviewTwiglane}
        onStop={(member) => void run('stop:' + member.id, () => agentTeam.stopMember(teamId, member.id),
          { title: t('sessions.teamStopMember'), message: t('sessions.teamConfirmStop', { name: member.name }) })}
      />;
    } else if (view.panel === 'usage') {
      const limits = [team.maxConcurrency, team.maxAutoRounds, team.config?.maxTotalWakes, team.costBudgetUsd].join();
      content = <>
        <TeamCoordination detail={overview} />
        {!readOnly && <TeamLimitsEditor key={limits} team={team} busy={!!busy} onCancel={() => openPanel('activity')}
          onSave={(next) => void run('limits', () => agentTeam.updateLimits(teamId, next))} />}
      </>;
    } else if (data.activity) {
      content = <TeamFeed items={data.activity.items} more={data.activity.more} busy={data.feedLoading} members={members} opened={view.openMessages}
        onToggle={(key) => update({ openMessages: view.openMessages.includes(key) ? view.openMessages.filter((item) => item !== key) : [...view.openMessages, key] })}
        onMore={() => update({ feedPages: view.feedPages + 1 })} onOpenTask={openTask} />;
    } else {
      content = data.feedFailure
        ? <div className={styles.error} role="alert">{formatFailure(data.feedFailure, t('sessions.teamLoadFailed'), '')}<Button size="sm" onClick={refresh}>{t('sessions.teamRetryTask')}</Button></div>
        : <p className={styles.note} role="status">{t('sessions.loading')}</p>;
    }
  }
  const back = side === 'edit' || side === 'task';
  const sideTitle = side === 'edit' ? t(view.editing === 'new' ? 'sessions.teamAddTask' : 'sessions.teamEditTask')
    : side === 'task' ? t('sessions.teamTaskDetails') : t(`sessions.teamPanel_${side}`);
  const sideContent = <div className={styles.side} data-team-side={side}>
    <div className={styles.sideHead}>
      {back ? split && <>
        <IconButton size="sm" data-team-side-back="" aria-label={t('common.dialog.back')} icon={<Icon name="arrowLeft" size={15} />} onClick={closeSide} />
        <strong>{sideTitle}</strong>
      </> : <Segmented<TeamPanel> size="sm" label={t('sessions.teamPanelLabel')} value={view.panel} onChange={openPanel}
        options={(['activity', 'members', 'usage'] as const).map((value) => ({ value, label: t(`sessions.teamPanel_${value}`) }))} />}
      {side === 'activity' && overview && <FilterSelect className={styles.feedFilter} label={t('sessions.teamFilterMember')} value={view.feedMember ?? 'all'}
        options={[{ value: 'all', label: t('sessions.teamFilterAllMembers') }, ...overview.members.map((member) => ({ value: member.id, label: member.name }))]}
        onChange={(value) => { delete memory.scroll.activity; sideScroll.ref.current?.scrollTo(0, 0); update({ feedMember: value === 'all' ? null : value, feedPages: 1 }); }} />}
    </div>
    <div ref={sideScroll.ref} className={styles.sideBody} data-team-side-body="" onScroll={sideScroll.onScroll}>
      {!split && errorNote}
      {content}
    </div>
    {composerShown && <TeamComposer teamId={teamId} members={overview.members} hasTasks={overview.metrics.totalTasks > 0}
      mail={view.mail} busy={!!busy} sending={busy === 'send'} error={sendFailed ? error : ''} onChange={(patch) => update({ mail: { ...memory.state.mail, ...patch } })} onSend={send} />}
  </div>;

  const { totalTasks = 0, completedTasks = 0 } = overview?.metrics ?? {};
  return <StagePage
    frame={frame} view="team" title={team.name} wide onBack={onClose}
    note={<>
      <span className={styles.taskState} data-tone={team.status === 'active' ? 'live' : team.status === 'failed' ? 'bad' : isTeamTerminal(team.status) ? 'quiet' : 'wait'} data-team-status={team.status}>{t(`sessions.teamStatus_${team.status}`)}</span>
      {overview && <span className={styles.progress} title={t('sessions.teamMetricProgress')} data-team-progress="">{completedTasks}/{totalTasks}</span>}
    </>}
    actions={<>
      {!split && <Button size="sm" variant="ghost" data-team-open-panel="" onClick={() => openPanel('activity')}>{t('sessions.teamPanel_activity')}</Button>}
      {!readOnly && (team.status === 'active'
        ? <Button size="sm" disabled={!!busy} loading={busy === 'pause'} data-team-pause="" onClick={() => void run('pause', () => agentTeam.pause(teamId, t('sessions.teamPausedByUser')))}>{t('sessions.teamPause')}</Button>
        : <Button size="sm" disabled={!!busy || wakeLimitReached(team)} loading={busy === 'resume'} data-team-resume="" onClick={resume}>{t('sessions.teamResume')}</Button>)}
      <RowMenu label={t('sessions.teamMenu')} title={t('sessions.teamMenu')}>
        {teams.length > 1 && <div role="group" aria-label={t('sessions.teamSelectLabel')}>
          <div data-menu-heading="">{t('sessions.teamSelectLabel')}</div>
          {teams.map((item) => <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === teamId} data-team-switch={item.id} onClick={() => onSelectTeam(item.id)}>
            <span>{item.name}</span><small>{t(`sessions.teamStatus_${item.status}`)}</small>
          </button>)}
        </div>}
        {teams.length > 1 && <div role="separator" />}
        <button type="button" role="menuitem" data-team-open-create="" onClick={onOpenCreateTeam}>{t('sessions.teamNewButton')}</button>
        {!readOnly && <button type="button" role="menuitem" data-team-edit-limits="" onClick={() => openPanel('usage')}>{t('sessions.teamEditLimits')}</button>}
        {!readOnly && <button type="button" role="menuitem" data-danger="true" data-team-disband="" disabled={!!busy} onClick={() => void run('disband', () => agentTeam.disband(teamId),
          { title: t('sessions.teamDisband'), message: t('sessions.teamConfirmDisband', { name: team.name }) })}>{t('sessions.teamDisband')}</button>}
      </RowMenu>
    </>}
  >
    <div ref={root} className={styles.root} data-split={split} data-team-workspace={teamId}>
      <div ref={listScroll.ref} className={styles.list} data-team-tasks-panel="" data-layout={layout} onScroll={listScroll.onScroll}>
        <div className={styles.listBody}>
          {team.goal && <details className={styles.goal}><summary>{t('sessions.teamGoalLabel')}<span> · {team.goal}</span></summary><p className={styles.prose}>{team.goal}</p></details>}
          {team.pauseReason && !waits && <p className={styles.quiet}>{team.pauseReason}</p>}
          <div className={styles.toolbar}>
            <Segmented<TaskLayout> size="sm" className={styles.layout} label={t('sessions.teamLayoutLabel')} value={layout} onChange={chooseLayout}
              options={[{ value: 'list', label: <span data-team-layout="list">{t('sessions.teamLayout_list')}</span> }, { value: 'graph', label: <span data-team-layout="graph">{t('sessions.teamLayout_graph')}</span> }]} />
            {!graphShown && <SearchField size="sm" className={styles.search} label={t('sessions.teamSearch')} placeholder={t('sessions.teamSearch')} value={search} onChange={setSearch} inputData={{ 'data-team-search': '' }} />}
            {!graphShown && <Button size="sm" variant="ghost" icon={<Icon name="sliders" size={14} />} aria-expanded={view.filtersOpen} data-team-filters="" onClick={() => update({ filtersOpen: !view.filtersOpen })}>
              {filterCount ? t('sessions.teamFiltersActive', { count: filterCount }) : t('sessions.teamFilters')}
            </Button>}
            {!readOnly && <Button size="sm" variant="ghost" icon={<Icon name="plus" size={14} />} disabled={!overview} data-team-toggle-add-task="" onClick={() => edit(null)}>{t(view.drafts.new && view.editing !== 'new' ? 'sessions.teamContinueDraft' : 'sessions.teamAddTask')}</Button>}
          </div>
          {view.filtersOpen && !graphShown && overview && <div className={styles.filters}>
            <FilterSelect className={styles.filterSelect} label={t('sessions.teamFilterStatus')} value={view.status ?? 'all'}
              options={[{ value: 'all', label: t('sessions.teamFilterAll') }, ...TASK_STATUS_ORDER.map((status) => ({ value: status, label: t(`sessions.teamTaskStatus_${status}`) }))]}
              onChange={(value) => filter({ status: value === 'all' ? null : value as TaskStatus })} />
            <FilterSelect className={styles.filterSelect} label={t('sessions.teamFilterMember')} value={view.memberId ?? 'all'}
              options={[{ value: 'all', label: t('sessions.teamFilterAllMembers') }, ...overview.members.map((member) => ({ value: member.id, label: member.name }))]}
              onChange={(value) => filter({ memberId: value === 'all' ? null : value })} />
            <TeamTaskPicker teamId={teamId} label={t('sessions.teamFilterDependency')} selected={view.dependsOn ? [view.dependsOn] : []} onChange={([task]) => filter({ dependsOn: task ?? null })} />
          </div>}
          {split && errorNote}
          {!split && !sideShown && errorNote}
          {!!data.failure && <div className={styles.error} role="alert">
            {formatFailure(data.failure, t('sessions.teamLoadFailed'), '')}
            <Button size="sm" onClick={refresh}>{t('sessions.teamRetryTask')}</Button>
          </div>}
          {!overview ? data.loading && <p className={styles.note} role="status">{t('sessions.loading')}</p> : <>
            <div className={styles.needs} data-team-needs=""><TeamAttention
              team={team} waits={waits} approvals={approvals} tasks={readOnly || filtering ? [] : groups.attention} known={overview.tasks} members={members}
              failedStarts={failedStarts} busy={busy} selectedId={view.taskId}
              onOpenTask={openTask} onOpenLimits={openLimits} onResume={resume} onRelease={release} onRetry={retry} onStart={start}
              onDecide={onRespondInboxInline && !readOnly ? (item, decision) => void run(decision + item.id, () => onRespondInboxInline(item, decision), undefined, false) : undefined}
              onOpenRequest={onSelectInboxItem}
            /></div>
            {graphShown ? <div className={styles.graph} data-team-graph-area="">
              {data.graph && graphMembers ? <TeamTaskGraph ref={graph} graph={data.graph} members={graphMembers} selectedId={view.taskId} onSelect={selectInGraph} kept={memory.graph} />
                : data.graphFailure ? <div className={styles.error} role="alert">{formatFailure(data.graphFailure, t('sessions.teamLoadFailed'), '')}<Button size="sm" onClick={refresh}>{t('sessions.teamRetryTask')}</Button></div>
                  : <p className={styles.note} role="status">{t('sessions.loading')}</p>}
            </div> : filtering ? <section className={styles.group} data-team-group="matches" aria-label={t('sessions.teamMatches')}>
              {!board ? <p className={styles.note} role="status">{t('sessions.loading')}</p> : <>
                <h3 className={styles.groupHead}>{t('sessions.teamMatches')}<span>{board.matching}</span></h3>
                {board.tasks.length ? <ul className={styles.rows} aria-busy={data.listLoading}>{board.tasks.map(row)}</ul> : <p className={styles.note}>{t('sessions.teamNoTasks')}</p>}
                <Pager board={board} busy={data.listLoading} onPage={(filterPage) => filter({ filterPage })} />
              </>}
            </section> : <>
              {readOnly && groups.attention.length > 0 && <TaskGroup name="open" label={t('sessions.teamGroupOpen')} count={groups.attention.length}><ul className={styles.rows}>{groups.attention.map(row)}</ul></TaskGroup>}
              {groups.running.length > 0 && <TaskGroup name="running" label={t('sessions.teamGroupRunning')} count={groups.running.length}><ul className={styles.rows}>{groups.running.map(row)}</ul></TaskGroup>}
              {groups.next.length > 0 && <TaskGroup name="next" label={t('sessions.teamGroupNext')} count={groups.next.length}><ul className={styles.rows}>{groups.next.map(row)}</ul></TaskGroup>}
              {overview.remaining > 0 && <Button size="sm" variant="ghost" loading={data.loading} data-team-more-tasks="" onClick={() => update({ taskPages: view.taskPages + 1 })}>{t('sessions.teamMoreTasks', { count: overview.remaining })}</Button>}
              {finished('completed')}
              {finished('cancelled')}
              {!totalTasks && <p className={styles.note}>{t('sessions.teamNoTasksYet')}</p>}
            </>}
          </>}
        </div>
      </div>
      {split ? <aside className={styles.sidePane} aria-label={sideTitle}>{sideContent}</aside>
        : <SidePanel open={sideShown} title={back ? sideTitle : t('sessions.teamPanelLabel')} onClose={() => {
          const from = view.taskId;
          update({ editing: null, taskId: null, panelOpen: false });
          // A task opened from another one's details is not where the focus came from.
          if (graphShown && from) requestAnimationFrame(() => requestAnimationFrame(() => focusTask(from)));
        }} onBack={side === 'edit' && view.taskId ? closeSide : undefined}
          fallbackFocus={() => root.current?.querySelector<HTMLElement>('[data-team-search], [aria-checked="true"]') ?? null}>{sideContent}</SidePanel>}
    </div>
  </StagePage>;
}

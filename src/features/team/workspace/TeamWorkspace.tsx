import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { RowMenu } from '../../../components/RowMenu';
import { SidePanel } from '../../../components/SidePanel';
import { StatusBanner } from '../../../components/StatusBanner';
import { Button, IconButton, Segmented } from '../../../components/ui';
import { confirmAction } from '../../../lib/confirm';
import { formatFailure } from '../../../lib/feedback';
import { agentTeam, native, nativeAvailable } from '../../../lib/native';
import type { AcpSessionSnapshot } from '../../../types/acp';
import type { WorkbenchSession } from '../../../types/launch';
import type { AdapterDescriptor } from '../../../types/native';
import type {
  CreateTeamMemberInput, OrchestrationMode, SkipTaskMode, TaskReference,
  TeamMemberRecord, TeamRecord, TeamRecoveryReport, TeamTaskRecord, TeamTaskRow,
  UpdateTeamMemberInput,
} from '../../../types/team';
import type { GlobalInboxItem } from '../../sessions/GlobalInboxPopover';
import type { SessionsRead } from '../../sessions/compare/compareWorkspaceModel';
import type { StageFrame } from '../../sessions/StageHeader';
import { StagePage } from '../../sessions/StagePage';
import { buildTeamCleanupCandidates, type WorktreeCleanupPort } from '../../sessions/worktreeCleanup';
import { TeamTaskGraph, type GraphSelectSource, type TeamTaskGraphHandle } from '../graph/TeamTaskGraph';
import { TeamCoordination, TeamLimitsEditor } from '../TeamCoordination';
import { TeamMemberEditor } from '../TeamMemberEditor';
import { startTaskEdit, TeamTaskEditor } from '../TeamTaskEditor';
import {
  computeCoordinationOverhead, isTeamRestartInterrupted, isTeamTerminal,
  ORCHESTRATION_MODES, partitionTeamsByLifecycle, teamOrchestrationMode, wakeLimitReached,
} from '../teamModel';
import { TeamFeed } from './TeamActivity';
import { TeamAttention } from './TeamAttention';
import { TeamChangesView } from './TeamChangesView';
import { TeamCleanupPanel } from './TeamCleanupPanel';
import { TeamCommandBar } from './TeamCommandBar';
import { TeamKanbanBoard } from './TeamKanbanBoard';
import { TeamMemberInspector } from './TeamMemberInspector';
import type { TeamStarts } from './TeamMembers';
import { TeamOverviewCanvas } from './TeamOverviewCanvas';
import { TeamTaskDetail } from './TeamTaskDetail';
import {
  useKeptScroll, useTeamDirectoryChanges, useTeamMemory, useTeamSnapshots, useTeamWorkspace,
} from './useTeamWorkspace';
import {
  BROADCAST, changeTeamView, clearSentMail, groupTasks, listQuery,
  readWorkspaceView, rememberWorkspaceView, selectPreferredChangeTarget, teamAttentionReason,
  writeTeamMailDraft,
  type FinishedStatus, type KanbanColumnId, type TeamInspectorState,
  type TeamViewMemory, type TeamViewState, type TeamWorkspaceView,
} from './workspaceModel';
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
  /** Live workbench sessions keyed by sessionId (optional for incremental integration). */
  sessionsById?: ReadonlyMap<string, WorkbenchSession>;
  /** Session list readiness guard to avoid mislabeling members while sessions load/fail. */
  sessionsRead?: SessionsRead;
  onReadSessions?: () => void;
  readSnapshot?: (sessionId: string) => AcpSessionSnapshot | undefined;
  subscribeSnapshot?: (sessionId: string, listener: () => void) => () => void;
  onFocusGrid?: (teamId: string, sessionIds: string[]) => void;
  onRecoverTeam?: (teamId: string, memberIds?: string[]) => Promise<TeamRecoveryReport | null | void>;
  onReviewDirectory?: (directory: string, title?: string) => Promise<unknown> | void;
  onCloneTeam?: (team: TeamRecord) => void;
  onDeleteTeam?: (teamId: string) => Promise<void> | void;
  cleanupPort?: WorktreeCleanupPort;
  onSendDirectPrompt?: (sessionId: string, text: string) => Promise<unknown>;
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

const INLINE_TABS_WIDTH = 740;
const INLINE_TABS_SWITCHER_EXTRA = 140;
const INLINE_TABS_CHROME_EXTRA = 140;

const WORKSPACE_VIEWS: readonly TeamWorkspaceView[] = ['overview', 'board', 'graph', 'changes'];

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

type Confirmation = { title: string; message: string; destructive?: boolean };

function TeamPage({
  frame,
  teams,
  listed,
  tools,
  inboxItems,
  starts,
  memoryOf,
  sessionsById,
  sessionsRead = 'known',
  onReadSessions,
  readSnapshot,
  subscribeSnapshot,
  onFocusGrid,
  onRecoverTeam,
  onReviewDirectory,
  onCloneTeam,
  onDeleteTeam,
  cleanupPort,
  onSelectTeam,
  onOpenCreateTeam,
  onTeamsChanged,
  onLaunchMember,
  onFocusSession,
  onRespondInboxInline,
  onSelectInboxItem,
  onClose,
}: Props & { listed: TeamRecord }) {
  const { t } = useTranslation();
  const teamId = listed.id;
  const [memory] = useState(() => {
    const mem = memoryOf(teamId);
    if (mem.state.panelOpen) {
      if (mem.state.panel === 'activity') {
        mem.state = { ...mem.state, inspector: { kind: 'activity' }, panelOpen: false };
      } else if (mem.state.panel === 'usage') {
        mem.state = { ...mem.state, inspector: { kind: 'usage' }, panelOpen: false };
      } else if (mem.state.panel === 'members') {
        mem.state = { ...mem.state, workspaceView: 'overview', panelOpen: false };
      }
    }
    return mem;
  });

  const { view, action: { busy, error, failed, settled } } = useTeamMemory(memory);
  const update = useCallback((patch: Partial<TeamViewState>) => changeTeamView(memory, patch), [memory]);
  const clearError = useCallback(() => changeTeamView(memory, {}, { error: '', failed: '' }), [memory]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const [recoveryNotice, setRecoveryNotice] = useState<TeamRecoveryReport | null>(null);
  const [cleanedIds, setCleanedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [mailResetSeq, setMailResetSeq] = useState(0);

  const root = useRef<HTMLDivElement>(null);
  const inlineThreshold = INLINE_TABS_WIDTH
    + (frame.switcher ? INLINE_TABS_SWITCHER_EXTRA : 0)
    + (frame.chrome === 'windows' || frame.chrome === 'linux' ? INLINE_TABS_CHROME_EXTRA : 0);
  const [inlineTabs, setInlineTabs] = useState(true);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const measure = () => { if (node.clientWidth) setInlineTabs(node.clientWidth >= inlineThreshold); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [inlineThreshold]);

  const activeView: TeamWorkspaceView = view.workspaceView ?? readWorkspaceView();
  const overviewShown = activeView === 'overview';
  const boardShown = activeView === 'board';
  const graphShown = activeView === 'graph';
  const changesShown = activeView === 'changes';

  const draft = view.editing ? view.drafts[view.editing] : undefined;
  const activeInspector: TeamInspectorState = draft && view.editing
    ? { kind: 'task-edit', key: view.editing }
    : view.inspector
      ? view.inspector
      : view.taskId
        ? { kind: 'task', taskId: view.taskId }
        : view.drawer
          ? { kind: view.drawer }
          : null;
  const drawerOpen = activeInspector !== null;
  const inspectedTaskId = activeInspector?.kind === 'task' ? activeInspector.taskId : null;
  const inspectedMemberId = activeInspector?.kind === 'member' || activeInspector?.kind === 'member-edit'
    ? activeInspector.memberId
    : null;
  const activityDrawerOpen = activeInspector?.kind === 'activity';

  const [search, setSearch] = useState(view.search);
  useEffect(() => {
    if (search.trim() === view.search) return;
    const timer = window.setTimeout(() => update({ search: search.trim(), filterPage: 0 }), 180);
    return () => window.clearTimeout(timer);
  }, [search, view.search, update]);

  const graphRef = useRef<TeamTaskGraphHandle>(null);

  const chooseView = useCallback((next: TeamWorkspaceView) => {
    rememberWorkspaceView(next);
    update({ workspaceView: next });
    clearError();
  }, [update, clearError]);

  const list = overviewShown ? listQuery(view) : null;
  const data = useTeamWorkspace(teamId, {
    taskPages: view.taskPages,
    taskId: inspectedTaskId,
    list,
    graph: graphShown,
    feed: activityDrawerOpen ? { memberId: view.feedMember, pages: view.feedPages } : null,
  });
  const { overview, board, refresh } = data;

  const seenStarts = useRef(starts);
  useEffect(() => {
    if (seenStarts.current === starts) return;
    seenStarts.current = starts;
    refresh();
  }, [starts, refresh]);

  const seenSettled = useRef(settled);
  useEffect(() => {
    if (seenSettled.current === settled) return;
    seenSettled.current = settled;
    refresh();
  }, [settled, refresh]);

  const team = overview?.team ?? listed;
  const readOnly = isTeamTerminal(team.status);
  const orchestrationMode = teamOrchestrationMode(team);
  const overhead = useMemo(
    () => (overview ? computeCoordinationOverhead(overview) : null),
    [overview],
  );

  // Fetch finished tasks for Kanban "done" column and DeliverySummary result highlights.
  const [finishedRecords, setFinishedRecords] = useState<TeamTaskRecord[]>([]);
  const completedCount = overview?.metrics.completedTasks ?? 0;
  const cancelledCount = overview?.metrics.cancelledTasks ?? 0;
  const needFinishedRecords = (boardShown || overhead?.allTasksCompleted || readOnly) && (completedCount > 0 || cancelledCount > 0);
  useEffect(() => {
    if (!needFinishedRecords) {
      setFinishedRecords([]);
      return;
    }
    let current = true;
    const reads: Promise<TeamTaskRecord[]>[] = [];
    if (completedCount > 0) {
      reads.push(agentTeam.getBoard(teamId, { view: 'tasks', page: 0, status: 'completed' }).then((res) => res.tasks, () => []));
    }
    if (boardShown && cancelledCount > 0) {
      reads.push(agentTeam.getBoard(teamId, { view: 'tasks', page: 0, status: 'cancelled' }).then((res) => res.tasks, () => []));
    }
    void Promise.all(reads).then((chunks) => {
      if (!current) return;
      const seen = new Map<string, TeamTaskRecord>();
      for (const listChunk of chunks) {
        for (const item of listChunk) seen.set(item.id, item);
      }
      setFinishedRecords([...seen.values()]);
    });
    return () => { current = false; };
  }, [teamId, needFinishedRecords, boardShown, completedCount, cancelledCount, settled]);

  const members = useMemo(() => new Map((overview?.members ?? []).map((member) => [member.id, member])), [overview?.members]);
  const groups = useMemo(() => groupTasks(overview?.tasks ?? []), [overview?.tasks]);
  const stalledIds = useMemo(() => new Set(overview?.stalledTaskIds ?? []), [overview?.stalledTaskIds]);
  const stalledTasks = useMemo(
    () => (overview?.tasks ?? []).filter((task) => stalledIds.has(task.id) && task.status === 'in_progress'),
    [overview?.tasks, stalledIds],
  );
  const readyTasksCount = overview?.metrics.readyTasks ?? 0;

  const snapshotOf = useTeamSnapshots(overview?.members ?? [], readSnapshot, subscribeSnapshot);

  // On-demand directory changes: refreshes when view enters, member status shifts, or completed count changes.
  const activitySignature = useMemo(() => {
    const memberStates = (overview?.members ?? []).map((m) => `${m.id}:${m.status}:${m.worktreePath ?? ''}`).join('|');
    return `${memberStates}#${completedCount}#${team.status}`;
  }, [overview?.members, completedCount, team.status]);

  const dirChanges = useTeamDirectoryChanges(overview?.team, overview?.members ?? [], {
    enabled: !!overview,
    memberId: null,
    activitySignature,
  });

  const approvals = useMemo(() => {
    const own = new Set([...members.values()].map((member) => member.sessionId).filter(Boolean));
    return inboxItems.filter((item) => item.section === 'blocking' && own.has(item.sessionId));
  }, [inboxItems, members]);

  const failedStarts = readOnly ? [] : [...members.values()]
    .filter((member) => !member.sessionId && starts.errors[member.id])
    .map((member) => ({ member, reason: starts.errors[member.id], busy: starts.busy.has(member.id) }));

  const cleanupCandidates = useMemo(
    () => (overview ? buildTeamCleanupCandidates(overview.team, overview.members, cleanedIds) : []),
    [overview, cleanedIds],
  );

  const liveSessionIds = useMemo(() => {
    if (!overview) return [];
    return overview.members
      .map((member) => member.sessionId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0 && (!sessionsById || sessionsById.has(id)));
  }, [overview, sessionsById]);

  const absentBoundSession = useMemo(() => {
    if (!sessionsById || !overview) return false;
    return overview.members.some((member) => !!member.sessionId && !sessionsById.has(member.sessionId));
  }, [sessionsById, overview]);

  const listScroll = useKeptScroll(memory.scroll, 'overview', overviewShown && !!overview && (!list || !!board));
  const drawerKey = activeInspector
    ? activeInspector.kind === 'task'
      ? 'task:' + activeInspector.taskId
      : activeInspector.kind === 'task-edit'
        ? 'edit:' + activeInspector.key
        : activeInspector.kind === 'member' || activeInspector.kind === 'member-edit'
          ? `${activeInspector.kind}:${activeInspector.memberId}`
          : activeInspector.kind
    : 'none';
  const drawerReady = activeInspector?.kind === 'task'
    ? !!data.task
    : activeInspector?.kind === 'activity'
      ? !!data.activity
      : !!overview;
  const drawerScroll = useKeptScroll(memory.scroll, drawerKey, drawerOpen && drawerReady);

  const openInspector = useCallback((next: TeamInspectorState) => {
    update({
      inspector: next,
      taskId: next?.kind === 'task' ? next.taskId : null,
      editing: next?.kind === 'task-edit' ? next.key : null,
      drawer: null,
    });
    clearError();
  }, [update, clearError]);

  const openTask = useCallback((taskId: string) => {
    delete memory.scroll['task:' + taskId];
    const savingThis = memory.action.busy === 'save-task:' + taskId && !!memory.state.drafts[taskId];
    update({
      taskId,
      editing: savingThis ? taskId : null,
      inspector: savingThis ? { kind: 'task-edit', key: taskId } : { kind: 'task', taskId },
      drawer: null,
    });
    if (failed !== 'save-task:' + taskId) clearError();
  }, [memory, update, failed, clearError]);

  function selectInGraph(taskId: string | null, _source: GraphSelectSource) {
    if (!taskId) {
      update({ taskId: null, editing: null, inspector: null });
      return;
    }
    openTask(taskId);
  }

  function focusTask(from: string): boolean {
    if (graphRef.current?.focusTask(from)) return true;
    const rows = root.current?.querySelectorAll<HTMLElement>('[data-team-task]') ?? [];
    const match = [...rows].find((item) => item.dataset.teamTask === from);
    const target = match?.matches('button') ? match : match?.querySelector('button');
    if (target) {
      target.focus({ preventScroll: true });
      return document.activeElement === target;
    }
    return false;
  }

  function fallbackDrawerFocus(): HTMLElement | null {
    const scope = root.current?.closest('[data-stage-page]') ?? root.current;
    if (!scope) return null;
    for (const selector of ['[data-team-search]:not(:disabled)', '[role="radio"][aria-checked="true"]:not(:disabled)', '[data-stage-back]:not(:disabled)']) {
      const target = scope.querySelector<HTMLElement>(selector);
      if (target) return target;
    }
    return null;
  }

  const restoreFromTaskRef = useRef(false);
  function closeDrawer() {
    const from = inspectedTaskId;
    const onTaskCanvas = overviewShown || boardShown || graphShown;
    restoreFromTaskRef.current = onTaskCanvas && !!from;
    update({ editing: null, taskId: null, drawer: null, inspector: null });
    if (onTaskCanvas && from) {
      requestAnimationFrame(() => {
        restoreFromTaskRef.current = false;
        if (!focusTask(from)) fallbackDrawerFocus()?.focus({ preventScroll: true });
      });
    }
  }

  function openLimits() {
    openInspector({ kind: 'usage' });
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-team-limits] [data-team-limit="maxTotalWakes"]')?.focus());
  }

  function editTask(task: TeamTaskRecord | null, initialDeps: readonly TaskReference[] = []) {
    const key = task?.id ?? 'new';
    const nextDraft = initialDeps.length > 0
      ? startTaskEdit(null, [], initialDeps)
      : view.drafts[key] ?? startTaskEdit(task, data.task?.dependencies);
    const drafts = { ...view.drafts, [key]: nextDraft };
    update({ drafts, editing: key, inspector: { kind: 'task-edit', key }, drawer: null });
    if (failed !== 'save-task:' + key) clearError();
  }

  function dropDraft(key: string, saved = memory.state.drafts[key]) {
    if (memory.state.drafts[key] !== saved) return;
    const { [key]: _, ...drafts } = memory.state.drafts;
    const backToTask = key !== 'new' && memory.state.taskId === key;
    update({
      drafts,
      editing: memory.state.editing === key ? null : memory.state.editing,
      inspector: backToTask ? { kind: 'task', taskId: key } : null,
    });
  }

  const run = useCallback(async (key: string, action: () => Promise<unknown>, confirmation?: Confirmation, reread = true) => {
    if (memory.action.busy) return;
    changeTeamView(memory, {}, { busy: key, error: '', failed: '' });
    let failure = '';
    try {
      if (confirmation && !await confirmAction(confirmation.message, () => mounted.current, {
        title: confirmation.title,
        confirmLabel: confirmation.title,
        destructive: confirmation.destructive ?? true,
      })) return;
      await action();
      if (reread) onTeamsChanged();
    } catch (reason) {
      failure = formatFailure(reason, t('sessions.teamActionFailed'), '');
    } finally {
      changeTeamView(memory, {}, {
        busy: '',
        error: failure,
        failed: failure && key,
        settled: memory.action.settled + (reread ? 1 : 0),
      });
    }
  }, [memory, onTeamsChanged, t]);

  const release = useCallback((task: Pick<TeamTaskRow, 'id' | 'title' | 'status' | 'startedAt' | 'gateRetries'>) => {
    void run(
      'approve:' + task.id,
      () => agentTeam.approveTaskGate(teamId, task),
      { title: t('sessions.teamApproveGate'), message: t('sessions.teamConfirmApprove', { name: task.title }) },
    );
  }, [run, teamId, t]);

  const retry = useCallback((task: { id: string }) => {
    void run('retry:' + task.id, () => agentTeam.retryTask(teamId, task.id));
  }, [run, teamId]);

  const resume = useCallback(() => {
    void run('resume', () => agentTeam.resume(teamId));
  }, [run, teamId]);

  const recoverTeam = useCallback((memberIds?: string[]) => {
    const key = memberIds?.length === 1 ? `recover:${memberIds[0]}` : 'recover';
    void run(key, async () => {
      const report = onRecoverTeam
        ? await onRecoverTeam(teamId, memberIds)
        : await agentTeam.recover(teamId, memberIds ?? null);
      if (mounted.current && report) setRecoveryNotice(report);
    });
  }, [run, onRecoverTeam, teamId]);

  const completeTeam = useCallback(() => {
    void run(
      'complete',
      () => agentTeam.complete(teamId),
      {
        title: t('sessions.teamAcceptComplete'),
        message: t('sessions.teamConfirmComplete', { name: team.name }),
        destructive: false,
      },
    );
  }, [run, teamId, team.name, t]);

  const deleteHistoryTeam = useCallback(() => {
    void run(
      'delete',
      async () => {
        if (onDeleteTeam) await onDeleteTeam(teamId);
        else await agentTeam.deleteTeam(teamId);
      },
      {
        title: t('sessions.teamDeleteHistory'),
        message: cleanupCandidates.length > 0
          ? t('sessions.teamConfirmDeleteWithWorktrees', { name: team.name, count: cleanupCandidates.length })
          : t('sessions.teamConfirmDelete', { name: team.name }),
        destructive: true,
      },
    );
  }, [run, onDeleteTeam, teamId, team.name, cleanupCandidates.length, t]);

  const setOrchestrationMode = useCallback((mode: OrchestrationMode) => {
    if (mode === orchestrationMode || readOnly) return;
    void run('mode:' + mode, () => agentTeam.setOrchestrationMode(teamId, mode));
  }, [orchestrationMode, readOnly, run, teamId]);

  const dispatchReady = useCallback((taskId?: string) => {
    void run(taskId ? 'dispatch:' + taskId : 'dispatch-ready', () => agentTeam.dispatchReady(teamId, taskId ?? null));
  }, [run, teamId]);

  const skipTask = useCallback((task: Pick<TeamTaskRow, 'id' | 'title'>, mode: SkipTaskMode = 'bypass') => {
    void run(
      'skip:' + task.id,
      () => agentTeam.skipTask(teamId, task.id, t('sessions.teamSkippedByUser'), mode),
      mode === 'cascade_cancel'
        ? { title: t('sessions.teamSkipTask'), message: t('sessions.teamConfirmSkipCascade', { name: task.title }) }
        : { title: t('sessions.teamSkipTask'), message: t('sessions.teamConfirmSkipBypass', { name: task.title }), destructive: false },
    );
  }, [run, teamId, t]);

  const reviewDirectory = useCallback(async (directory: string, title?: string) => {
    if (!directory) return;
    try {
      changeTeamView(memory, {}, { error: '', failed: '' });
      if (onReviewDirectory) {
        await onReviewDirectory(directory, title);
        return;
      }
      if (nativeAvailable) {
        await native.twiglaneStartDirectoryReview(directory, title ?? null);
      }
    } catch (reason) {
      const failure = formatFailure(reason, t('sessions.teamActionFailed'), '');
      changeTeamView(memory, {}, { error: failure, failed: 'review-directory' });
    }
  }, [memory, onReviewDirectory, t]);

  const startMember = useCallback((member: TeamMemberRecord) => {
    void onLaunchMember(team, member);
  }, [onLaunchMember, team]);

  const stopMember = useCallback((member: TeamMemberRecord) => {
    void run(
      'stop:' + member.id,
      () => agentTeam.stopMember(teamId, member.id),
      { title: t('sessions.teamStopMember'), message: t('sessions.teamConfirmStop', { name: member.name }) },
    );
  }, [run, teamId, t]);

  const handleAddMember = useCallback((input: CreateTeamMemberInput, startImmediately: boolean) => {
    void run('add-member', async () => {
      const created = await agentTeam.addMember(teamId, input);
      if (mounted.current) openInspector({ kind: 'member', memberId: created.id });
      if (startImmediately) {
        void onLaunchMember(team, created);
      }
    });
  }, [run, teamId, openInspector, onLaunchMember, team]);

  const handleUpdateMember = useCallback((memberId: string, patch: UpdateTeamMemberInput, restartMember: boolean) => {
    void run('update-member:' + memberId, async () => {
      if (restartMember) {
        await agentTeam.stopMember(teamId, memberId).catch(() => {});
      }
      const updated = await agentTeam.updateMember(teamId, memberId, patch);
      if (mounted.current) openInspector({ kind: 'member', memberId: updated.id });
      if (restartMember) {
        void onLaunchMember(team, updated);
      }
    });
  }, [run, teamId, openInspector, onLaunchMember, team]);

  const handleRemoveMember = useCallback((member: TeamMemberRecord) => {
    void run(
      'remove-member:' + member.id,
      async () => {
        await agentTeam.removeMember(teamId, member.id);
        if (mounted.current) closeDrawer();
      },
      { title: t('sessions.teamRemoveMember'), message: t('sessions.teamConfirmRemoveMember', { name: member.name }) },
    );
  }, [run, teamId, t]);

  const readMailDraft = useCallback(() => memory.state.mail, [memory]);

  const handleSyncMailDraft = useCallback((next: TeamViewState['mail']) => {
    writeTeamMailDraft(memory, next);
  }, [memory]);

  const handleCommandSend = useCallback((to: string, sent: TeamViewState['mail']) => {
    void run('send', async () => {
      const { body, inboxOnly, task, attachments } = sent;
      const recipient = to === BROADCAST ? null : to;
      await agentTeam.sendMessage(teamId, t('sessions.teamMailboxDefaultSubject'), body.trim(), {
        toMemberId: recipient,
        taskId: task?.id,
        inboxOnly,
        kind: recipient ? 'direct' : 'broadcast',
        attachments: attachments?.length ? [...attachments] : undefined,
      });
      writeTeamMailDraft(memory, clearSentMail(memory.state.mail, sent));
      delete memory.scroll.activity;
      if (mounted.current) setMailResetSeq((seq) => seq + 1);
    });
  }, [run, memory, teamId, t]);

  const handleSendDirectToMember = useCallback(async (memberId: string, body: string) => {
    await agentTeam.sendMessage(teamId, t('sessions.teamMailboxDefaultSubject'), body, {
      toMemberId: memberId,
      kind: 'direct',
    });
    refresh();
  }, [teamId, t, refresh]);

  const handleViewMemberChanges = useCallback((memberId: string) => {
    update({ workspaceView: 'changes', changesMemberId: memberId });
    rememberWorkspaceView('changes');
  }, [update]);

  const handlePreviewMember = useCallback((memberId: string) => {
    openInspector({ kind: 'member', memberId });
  }, [openInspector]);

  const handleRecoverMember = useCallback((memberId: string) => {
    recoverTeam([memberId]);
  }, [recoverTeam]);

  const handleEditMember = useCallback((memberId: string) => {
    openInspector({ kind: 'member-edit', memberId });
  }, [openInspector]);

  const handleAddMemberOpen = useCallback(() => {
    openInspector({ kind: 'member-add' });
  }, [openInspector]);

  const handleOpenChangesView = useCallback(() => {
    chooseView('changes');
  }, [chooseView]);

  const handleOpenCleanup = useCallback(() => {
    openInspector({ kind: 'cleanup' });
  }, [openInspector]);

  const handleOpenActivity = useCallback(() => {
    openInspector({ kind: 'activity' });
  }, [openInspector]);

  const handleFilterOverview = useCallback(
    (patch: Partial<Pick<TeamViewState, 'search' | 'status' | 'memberId' | 'dependsOn' | 'filterPage'>>) => {
      update({ filterPage: 0, ...patch });
    },
    [update],
  );

  const handleToggleFilters = useCallback(() => {
    update({ filtersOpen: !memory.state.filtersOpen });
  }, [memory, update]);

  const handleMoreTasks = useCallback(() => {
    update({ taskPages: memory.state.taskPages + 1 });
  }, [memory, update]);

  const handleToggleFinished = useCallback((status: FinishedStatus) => {
    update({
      finished: memory.state.finished?.status === status ? null : { status, page: 0 },
    });
  }, [memory, update]);

  const handleFinishedPage = useCallback((status: FinishedStatus, page: number) => {
    update({ finished: { status, page } });
  }, [update]);

  const handleAddTaskOpen = useCallback(() => {
    const key = 'new';
    const nextDraft = memory.state.drafts[key] ?? startTaskEdit(null, undefined);
    const drafts = { ...memory.state.drafts, [key]: nextDraft };
    update({ drafts, editing: key, inspector: { kind: 'task-edit', key }, drawer: null });
    if (memory.action.failed !== 'save-task:' + key) clearError();
  }, [memory, update, clearError]);

  const handleReleaseTaskRow = useCallback((task: {
    id: string;
    title: string;
    status: TeamTaskRow['status'];
    startedAt?: number | null;
    gateRetries?: number;
  }) => {
    release({
      id: task.id,
      title: task.title,
      status: task.status,
      startedAt: task.startedAt ?? null,
      gateRetries: task.gateRetries ?? 0,
    });
  }, [release]);

  const preferredReviewTarget = useMemo(
    () => selectPreferredChangeTarget(dirChanges.aggregated),
    [dirChanges.aggregated],
  );

  const handleReviewTwiglane = useMemo(() => {
    if (!preferredReviewTarget?.directory) return undefined;
    const directory = preferredReviewTarget.directory;
    const title = preferredReviewTarget.memberNames.length
      ? `${team.name} · ${preferredReviewTarget.memberNames.join(', ')}`
      : team.name;
    return () => { void reviewDirectory(directory, title); };
  }, [preferredReviewTarget, team.name, reviewDirectory]);

  const handleToggleKanbanCol = useCallback((col: KanbanColumnId) => {
    const prev = memory.state.boardCollapsedColumns;
    const next = prev.includes(col) ? prev.filter((item) => item !== col) : [...prev, col];
    update({ boardCollapsedColumns: next });
  }, [memory, update]);

  const handleCleaned = useCallback((ids: ReadonlySet<string>) => {
    setCleanedIds((prev) => new Set([...prev, ...ids]));
  }, []);

  const filtering = list?.kind === 'filter';
  const filterCount = [view.status, view.memberId, view.dependsOn].filter(Boolean).length;
  const commandBarShown = !!overview && !readOnly;
  const sendFailed = commandBarShown && failed === 'send';
  const errorNote = error && !sendFailed && <p className={styles.error} role="alert" data-team-error="">{error}</p>;
  const waits = teamAttentionReason(team, wakeLimitReached(team));
  const interrupted = isTeamRestartInterrupted(team);
  const { active: activeTeams, archived: archivedTeams } = useMemo(() => partitionTeamsByLifecycle(teams), [teams]);

  // Right-hand Inspector Drawer content
  let drawerContent: ReactNode = null;
  let drawerTitle = t('sessions.teamTaskDetails');
  let drawerSize: 'medium' | 'wide' = 'medium';

  if (overview && activeInspector) {
    switch (activeInspector.kind) {
      case 'task-edit': {
        const key = activeInspector.key;
        const currentDraft = view.drafts[key];
        drawerTitle = t(key === 'new' ? 'sessions.teamAddTask' : 'sessions.teamEditTask');
        drawerContent = !readOnly && currentDraft && (
          <TeamTaskEditor
            key={key}
            detail={overview}
            editor={currentDraft}
            busy={!!busy}
            saving={busy === 'save-task:' + key}
            onChange={(next) => update({ drafts: { ...memory.state.drafts, [key]: next } })}
            onCancel={() => dropDraft(key)}
            onSave={(save) => void run('save-task:' + key, async () => { await save(); dropDraft(key, currentDraft); })}
          />
        );
        break;
      }
      case 'task': {
        drawerTitle = t('sessions.teamTaskDetails');
        drawerContent = data.task
          ? (
            <TeamTaskDetail
              view={data.task}
              members={members}
              readOnly={readOnly}
              busy={busy}
              onOpenTask={openTask}
              onFocusSession={onFocusSession}
              onInspectMember={(memberId) => openInspector({ kind: 'member', memberId })}
              onEditMember={(memberId) => openInspector({ kind: 'member-edit', memberId })}
              onAddDownstream={(refTask) => editTask(null, [refTask])}
              onEdit={() => editTask(data.task!.task)}
              onRelease={release}
              onRetry={retry}
              onSkip={skipTask}
              onReassign={(task, memberId) => void run(
                'reassign:' + task.id,
                () => agentTeam.reassignTask(teamId, task.id, memberId),
                task.status === 'pending' || task.status === 'ready' || task.status === 'blocked'
                  ? undefined
                  : { title: t('sessions.teamReassignTask'), message: t('sessions.teamConfirmReassign', { name: task.title }) },
              )}
            />
          )
          : data.taskFailure
            ? <p className={styles.error} role="alert">{formatFailure(data.taskFailure, t('sessions.teamLoadFailed'), '')}</p>
            : <p className={styles.note} role="status">{t('sessions.loading')}</p>;
        break;
      }
      case 'member': {
        const targetMember = members.get(activeInspector.memberId);
        drawerTitle = targetMember ? targetMember.name : t('sessions.teamView_members');
        drawerContent = targetMember ? (
          <TeamMemberInspector
            key={targetMember.id}
            team={team}
            member={targetMember}
            tools={tools}
            tasks={overview.tasks}
            starts={starts}
            session={targetMember.sessionId && sessionsById ? sessionsById.get(targetMember.sessionId) ?? null : undefined}
            sessionsRead={sessionsRead}
            snapshot={snapshotOf(targetMember.sessionId)}
            approvals={approvals}
            readOnly={readOnly}
            busy={busy}
            onFocusSession={onFocusSession}
            onViewChanges={handleViewMemberChanges}
            onReviewDirectory={(dir, title) => void reviewDirectory(dir, title)}
            onEditMember={(memberId) => openInspector({ kind: 'member-edit', memberId })}
            onStartMember={startMember}
            onRecoverMember={(memberId) => recoverTeam([memberId])}
            onStopMember={stopMember}
            onOpenTask={openTask}
            onSendMessage={handleSendDirectToMember}
            onDecideApproval={onRespondInboxInline && !readOnly
              ? (item, decision) => void run(decision + item.id, () => onRespondInboxInline(item, decision), undefined, false)
              : undefined}
            onOpenApprovalRequest={onSelectInboxItem}
          />
        ) : <p className={styles.note}>{t('sessions.teamFormerMember')}</p>;
        break;
      }
      case 'member-add': {
        drawerTitle = t('sessions.teamAddMember');
        drawerContent = !readOnly && (
          <TeamMemberEditor
            member={null}
            members={overview.members}
            tasks={overview.tasks}
            tools={tools}
            busy={!!busy}
            saving={busy === 'add-member'}
            onCancel={closeDrawer}
            onAdd={handleAddMember}
            onUpdate={handleUpdateMember}
          />
        );
        break;
      }
      case 'member-edit': {
        const targetMember = members.get(activeInspector.memberId) ?? null;
        drawerTitle = targetMember ? t('sessions.teamEditMemberTitle', { name: targetMember.name }) : t('sessions.teamEditMember');
        drawerContent = !readOnly && targetMember && (
          <TeamMemberEditor
            key={targetMember.id}
            member={targetMember}
            members={overview.members}
            tasks={overview.tasks}
            tools={tools}
            busy={!!busy}
            saving={busy === 'update-member:' + targetMember.id}
            onCancel={closeDrawer}
            onAdd={handleAddMember}
            onUpdate={handleUpdateMember}
            onRemove={handleRemoveMember}
          />
        );
        break;
      }
      case 'activity': {
        drawerTitle = t('sessions.teamView_activity');
        drawerContent = data.activity ? (
          <TeamFeed
            items={data.activity.items}
            more={data.activity.more}
            busy={data.feedLoading}
            members={members}
            opened={view.openMessages}
            kind={view.activityKind}
            showSystem={view.activityShowSystem}
            memberFilter={view.feedMember}
            onKindChange={(activityKind) => update({ activityKind })}
            onShowSystemChange={(activityShowSystem) => update({ activityShowSystem })}
            onMemberFilterChange={(feedMember) => update({ feedMember, feedPages: 1 })}
            onToggle={(key) => update({
              openMessages: view.openMessages.includes(key)
                ? view.openMessages.filter((item) => item !== key)
                : [...view.openMessages, key],
            })}
            onMore={() => update({ feedPages: view.feedPages + 1 })}
            onOpenTask={openTask}
          />
        ) : data.feedFailure ? (
          <div className={styles.error} role="alert">
            {formatFailure(data.feedFailure, t('sessions.teamLoadFailed'), '')}
            <Button size="sm" onClick={refresh}>{t('sessions.teamRetryTask')}</Button>
          </div>
        ) : <p className={styles.note} role="status">{t('sessions.loading')}</p>;
        break;
      }
      case 'usage': {
        drawerTitle = t('sessions.teamPanel_usage');
        const limitsKey = [
          team.maxConcurrency,
          team.maxAutoRounds,
          team.config?.maxTotalWakes,
          team.costBudgetUsd,
          team.config?.stalledTaskMinutes,
          orchestrationMode,
        ].join();
        drawerContent = (
          <>
            <TeamCoordination detail={overview} />
            {!readOnly && (
              <TeamLimitsEditor
                key={limitsKey}
                team={team}
                busy={!!busy}
                onCancel={closeDrawer}
                onSave={(next) => void run('limits', () => agentTeam.updateLimits(teamId, next))}
              />
            )}
          </>
        );
        break;
      }
      case 'goal': {
        drawerTitle = t('sessions.teamGoalLabel');
        drawerContent = (
          <div className={styles.goalDrawer} data-team-goal-detail="">
            <p className={styles.prose}>{team.goal}</p>
            <dl className={styles.fields}>
              {team.workspaceDir && (
                <>
                  <dt>{t('sessions.teamWorkspaceLabel')}</dt>
                  <dd>{team.workspaceDir}</dd>
                </>
              )}
              {team.config?.baseRef && (
                <>
                  <dt>{t('sessions.teamBaseRefLabel')}</dt>
                  <dd><code>{team.config.baseRef}</code></dd>
                </>
              )}
              <dt>{t('sessions.teamOrchestrationModeLabel')}</dt>
              <dd>{t(`sessions.teamMode_${orchestrationMode}`)}</dd>
            </dl>
          </div>
        );
        break;
      }
      case 'cleanup': {
        drawerTitle = t('sessions.teamCleanupTitle');
        drawerSize = 'wide';
        drawerContent = (
          <TeamCleanupPanel
            team={team}
            members={overview.members}
            open={activeInspector.kind === 'cleanup'}
            port={cleanupPort}
            cleanedIds={cleanedIds}
            onCleaned={handleCleaned}
            onClose={closeDrawer}
          />
        );
        break;
      }
      default:
        break;
    }
  }

  const viewTabs = (
    <Segmented<TeamWorkspaceView>
      size="sm"
      className={styles.viewTabs}
      label={t('sessions.teamViewLabel')}
      value={activeView}
      onChange={chooseView}
      options={WORKSPACE_VIEWS.map((value) => ({
        value,
        label: (
          <span data-team-tab={value}>
            {t(`sessions.teamView_${value}`)}
            {value === 'changes' && dirChanges.aggregated.totalFiles > 0 && (
              <span className={styles.tabBadge}>{dirChanges.aggregated.totalFiles}</span>
            )}
          </span>
        ),
      }))}
    />
  );

  const { totalTasks = 0, completedTasks = 0 } = overview?.metrics ?? {};
  const progressPct = overhead?.progressPct ?? 0;
  const statusTone = interrupted
    ? 'wait'
    : team.status === 'active'
      ? 'live'
      : team.status === 'failed'
        ? 'bad'
        : isTeamTerminal(team.status)
          ? 'quiet'
          : 'wait';

  // Strictly at most 1 primary action button in the top bar (R2).
  let primaryAction: ReactNode = null;
  if (interrupted) {
    primaryAction = (
      <Button
        size="sm"
        variant="primary"
        disabled={!!busy}
        loading={busy === 'recover'}
        icon={<Icon name="refresh" size={13} />}
        data-team-recover=""
        onClick={() => recoverTeam()}
      >
        {t('sessions.teamRecoverAction')}
      </Button>
    );
  } else if (!readOnly && overhead?.allTasksCompleted) {
    primaryAction = (
      <Button
        size="sm"
        variant="primary"
        disabled={!!busy}
        loading={busy === 'complete'}
        icon={<Icon name="check" size={13} />}
        data-team-complete=""
        onClick={completeTeam}
      >
        {t('sessions.teamAcceptComplete')}
      </Button>
    );
  } else if (!readOnly && team.status === 'active') {
    primaryAction = (
      <Button
        size="sm"
        variant="secondary"
        disabled={!!busy}
        loading={busy === 'pause'}
        data-team-pause=""
        onClick={() => void run('pause', () => agentTeam.pause(teamId, t('sessions.teamPausedByUser')))}
      >
        {t('sessions.teamPause')}
      </Button>
    );
  } else if (!readOnly) {
    primaryAction = (
      <Button
        size="sm"
        variant="primary"
        disabled={!!busy || wakeLimitReached(team)}
        loading={busy === 'resume'}
        data-team-resume=""
        onClick={resume}
      >
        {t('sessions.teamResume')}
      </Button>
    );
  }

  return <StagePage
    frame={frame}
    view="team"
    title={team.name}
    wide
    onBack={onClose}
    note={
      <span className={styles.headerMeta}>
        <span
          className={styles.statusPill}
          data-tone={statusTone}
          data-team-status={interrupted ? 'interrupted' : team.status}
        >
          <span className={styles.dot} data-tone={statusTone} data-pulse={team.status === 'active' && !interrupted || undefined} aria-hidden="true" />
          <span>{t(interrupted ? 'sessions.teamStatus_interrupted' : `sessions.teamStatus_${team.status}`)}</span>
        </span>
        {overview && (
          <span className={styles.progressGroup} title={t('sessions.teamMetricProgress')}>
            <span className={styles.progressTrack} data-team-progress-bar="" aria-hidden="true">
              <span className={styles.progressFill} style={{ width: `${progressPct}%` }} />
            </span>
            <span className={styles.progress} data-team-progress="">{completedTasks}/{totalTasks}</span>
          </span>
        )}
        {!readOnly && inlineTabs && (
          <span className={styles.modePill} data-team-orchestration-mode={orchestrationMode}>
            {t(`sessions.teamMode_${orchestrationMode}`)}
          </span>
        )}
      </span>
    }
    actions={
      <>
        {inlineTabs && viewTabs}
        {onFocusGrid && liveSessionIds.length >= 2 && (
          <IconButton
            size="sm"
            aria-label={t('sessions.teamOpenInGrid')}
            title={t('sessions.teamOpenInGrid')}
            icon={<Icon name="columns" size={14} />}
            data-team-open-grid=""
            onClick={() => onFocusGrid(teamId, liveSessionIds)}
          />
        )}
        {primaryAction}
        <RowMenu label={t('sessions.teamMenu')} title={t('sessions.teamMenu')}>
          {team.goal && (
            <button type="button" role="menuitem" data-team-open-goal="" onClick={() => openInspector({ kind: 'goal' })}>
              {t('sessions.teamGoalLabel')}
            </button>
          )}
          <button type="button" role="menuitem" data-team-open-activity="" onClick={() => openInspector({ kind: 'activity' })}>
            {t('sessions.teamView_activity')}
          </button>
          <button type="button" role="menuitem" data-team-edit-limits="" onClick={() => openInspector({ kind: 'usage' })}>
            {t('sessions.teamPanel_usage')}
          </button>
          {!readOnly && (
            <>
              <div role="separator" />
              <div role="group" aria-label={t('sessions.teamOrchestrationModeLabel')}>
                <div data-menu-heading="">{t('sessions.teamOrchestrationModeLabel')}</div>
                {ORCHESTRATION_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="menuitemradio"
                    aria-checked={orchestrationMode === mode}
                    data-team-mode-option={mode}
                    disabled={!!busy}
                    onClick={() => setOrchestrationMode(mode)}
                  >
                    <span>{t(`sessions.teamMode_${mode}`)}</span>
                  </button>
                ))}
              </div>
              <div role="separator" />
              <button type="button" role="menuitem" data-team-menu-add-member="" onClick={() => openInspector({ kind: 'member-add' })}>
                {t('sessions.teamAddMember')}
              </button>
              {!overhead?.allTasksCompleted && (
                <button type="button" role="menuitem" data-team-menu-complete="" disabled={!!busy} onClick={completeTeam}>
                  {t('sessions.teamAcceptComplete')}
                </button>
              )}
            </>
          )}
          {cleanupCandidates.length > 0 && (
            <button type="button" role="menuitem" data-team-open-cleanup="" onClick={() => openInspector({ kind: 'cleanup' })}>
              {t('sessions.teamCleanupWorktreesCount', { count: cleanupCandidates.length })}
            </button>
          )}
          {teams.length > 1 && <div role="separator" />}
          {activeTeams.length > 0 && teams.length > 1 && (
            <div role="group" aria-label={t('sessions.teamSelectLabel')}>
              <div data-menu-heading="">{t('sessions.teamSelectLabel')}</div>
              {activeTeams.map((item) => (
                <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === teamId} data-team-switch={item.id} onClick={() => onSelectTeam(item.id)}>
                  <span>{item.name}</span><small>{t(isTeamRestartInterrupted(item) ? 'sessions.teamStatus_interrupted' : `sessions.teamStatus_${item.status}`)}</small>
                </button>
              ))}
            </div>
          )}
          {archivedTeams.length > 0 && teams.length > 1 && (
            <div role="group" aria-label={t('sessions.teamHistoryHeading')}>
              <div data-menu-heading="">{t('sessions.teamHistoryHeading')}</div>
              {archivedTeams.map((item) => (
                <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === teamId} data-team-switch={item.id} onClick={() => onSelectTeam(item.id)}>
                  <span>{item.name}</span><small>{t(`sessions.teamStatus_${item.status}`)}</small>
                </button>
              ))}
            </div>
          )}
          <div role="separator" />
          <button type="button" role="menuitem" data-team-open-create="" onClick={onOpenCreateTeam}>
            {t('sessions.teamNewButton')}
          </button>
          {onCloneTeam && (
            <button type="button" role="menuitem" data-team-clone="" onClick={() => onCloneTeam(team)}>
              {t('sessions.teamCloneTeam')}
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              role="menuitem"
              data-danger="true"
              data-team-disband=""
              disabled={!!busy}
              onClick={() => void run(
                'disband',
                () => agentTeam.disband(teamId),
                { title: t('sessions.teamDisband'), message: t('sessions.teamConfirmDisband', { name: team.name }) },
              )}
            >
              {t('sessions.teamDisband')}
            </button>
          )}
          {readOnly && (
            <button
              type="button"
              role="menuitem"
              data-danger="true"
              data-team-delete=""
              disabled={!!busy}
              onClick={deleteHistoryTeam}
            >
              {t('sessions.teamDeleteHistory')}
            </button>
          )}
        </RowMenu>
      </>
    }
  >
    <div ref={root} className={styles.root} data-team-workspace={teamId} data-team-active-tab={activeView}>
      {!inlineTabs && <div className={styles.subTabs}>{viewTabs}</div>}
      {!drawerOpen && errorNote && <div className={styles.topNotice}>{errorNote}</div>}

      {absentBoundSession && sessionsRead === 'failed' && (
        <div className={styles.topNotice} data-team-sessions-failed="">
          <StatusBanner
            tone="error"
            action={onReadSessions ? <Button size="sm" onClick={onReadSessions}>{t('sessions.retry')}</Button> : undefined}
          >
            {t('sessions.teamSessionsReadFailed')}
          </StatusBanner>
        </div>
      )}

      {!!data.failure && (
        <div className={styles.topNotice}>
          <div className={styles.error} role="alert">
            {formatFailure(data.failure, t('sessions.teamLoadFailed'), '')}
            <Button size="sm" onClick={refresh}>{t('sessions.teamRetryTask')}</Button>
          </div>
        </div>
      )}

      {overview && (
        <div className={styles.needs} data-team-needs="" data-canvas={graphShown || boardShown || changesShown ? 'full' : undefined}>
          <TeamAttention
            team={team}
            waits={waits}
            orchestrationMode={orchestrationMode}
            readyTasksCount={readyTasksCount}
            interruptedMembersCount={overview.metrics.interruptedMembers ?? 0}
            pausedTasksCount={overview.metrics.pausedTasks ?? 0}
            recoveryNotice={recoveryNotice}
            onDismissRecoveryNotice={() => setRecoveryNotice(null)}
            approvals={approvals}
            tasks={readOnly || filtering ? [] : groups.attention}
            stalledTasks={readOnly ? [] : stalledTasks}
            known={overview.tasks}
            members={members}
            failedStarts={failedStarts}
            busy={busy}
            selectedId={inspectedTaskId}
            readOnly={readOnly}
            onOpenTask={openTask}
            onOpenLimits={openLimits}
            onResume={resume}
            onRecover={recoverTeam}
            onDispatchAll={() => dispatchReady()}
            onRelease={release}
            onRetry={retry}
            onStart={startMember}
            onInspectMember={(memberId) => openInspector({ kind: 'member', memberId })}
            onEditMember={(memberId) => openInspector({ kind: 'member-edit', memberId })}
            onDecide={onRespondInboxInline && !readOnly
              ? (item, decision) => void run(decision + item.id, () => onRespondInboxInline(item, decision), undefined, false)
              : undefined}
            onOpenRequest={onSelectInboxItem}
          />
        </div>
      )}

      <div className={styles.mainStage}>
        {!overview ? (
          data.loading && <div className={styles.canvasColumn}><p className={styles.note} role="status">{t('sessions.loading')}</p></div>
        ) : graphShown ? (
          <div className={styles.graphArea} data-team-graph-area="">
            {data.graph ? (
              <TeamTaskGraph
                ref={graphRef}
                graph={data.graph}
                members={overview.members}
                selectedId={inspectedTaskId}
                statusFilter={view.graphStatusFilter}
                onStatusFilterChange={(graphStatusFilter) => update({ graphStatusFilter })}
                readOnly={readOnly}
                onAddDownstream={(refTask) => editTask(null, [refTask])}
                onSelect={selectInGraph}
                kept={memory.graph}
              />
            ) : data.graphFailure ? (
              <div className={styles.error} role="alert">
                {formatFailure(data.graphFailure, t('sessions.teamLoadFailed'), '')}
                <Button size="sm" onClick={refresh}>{t('sessions.teamRetryTask')}</Button>
              </div>
            ) : (
              <p className={styles.note} role="status">{t('sessions.loading')}</p>
            )}
          </div>
        ) : boardShown ? (
          <TeamKanbanBoard
            openTasks={overview.tasks}
            finishedTasks={finishedRecords}
            members={members}
            stalledIds={stalledIds}
            orchestrationMode={orchestrationMode}
            readOnly={readOnly}
            busy={busy}
            selectedTaskId={inspectedTaskId}
            search={search}
            memberId={view.memberId}
            collapsedColumns={view.boardCollapsedColumns}
            onSearchChange={setSearch}
            onMemberFilterChange={(memberId) => update({ memberId })}
            onToggleColumn={handleToggleKanbanCol}
            onOpenTask={openTask}
            onAddTask={() => editTask(null)}
            onDispatchTask={(taskId) => dispatchReady(taskId)}
            onRetryTask={retry}
            onReleaseTask={(task) => release({
              id: task.id,
              title: task.title,
              status: task.status,
              startedAt: task.startedAt ?? null,
              gateRetries: task.gateRetries ?? 0,
            })}
            onSkipTask={(task) => skipTask(task, 'bypass')}
          />
        ) : changesShown ? (
          <TeamChangesView
            team={team}
            members={overview.members}
            aggregated={dirChanges.aggregated}
            loading={dirChanges.loading}
            memberId={view.changesMemberId}
            selectedFile={view.changesSelectedFile}
            onSelectMember={(changesMemberId) => update({ changesMemberId, changesSelectedFile: null })}
            onSelectFile={(changesSelectedFile) => update({ changesSelectedFile })}
            onReload={dirChanges.reload}
            onReviewDirectory={reviewDirectory}
          />
        ) : (
          <TeamOverviewCanvas
            teamId={teamId}
            overview={overview}
            board={board}
            completedTasks={finishedRecords}
            tools={tools}
            starts={starts}
            members={members}
            groups={groups}
            stalledIds={stalledIds}
            sessionsById={sessionsById}
            sessionsRead={sessionsRead}
            snapshotOf={snapshotOf}
            aggregatedChanges={dirChanges.aggregated}
            cleanupCount={cleanupCandidates.length}
            view={view}
            search={search}
            onSearchChange={setSearch}
            filtering={filtering}
            filterCount={filterCount}
            readOnly={readOnly}
            busy={busy}
            loading={data.loading}
            listLoading={data.listLoading}
            waits={waits}
            selectedMemberId={inspectedMemberId}
            selectedTaskId={inspectedTaskId}
            scrollRef={listScroll.ref}
            onScroll={listScroll.onScroll}
            onFilter={handleFilterOverview}
            onToggleFilters={handleToggleFilters}
            onOpenTask={openTask}
            onAddTask={handleAddTaskOpen}
            onMoreTasks={handleMoreTasks}
            onToggleFinished={handleToggleFinished}
            onFinishedPage={handleFinishedPage}
            onPreviewMember={handlePreviewMember}
            onViewMemberChanges={handleViewMemberChanges}
            onFocusSession={onFocusSession}
            onStartMember={startMember}
            onRecoverMember={handleRecoverMember}
            onStopMember={stopMember}
            onEditMember={handleEditMember}
            onAddMember={handleAddMemberOpen}
            onRetryTask={retry}
            onReleaseTask={handleReleaseTaskRow}
            onCompleteTeam={completeTeam}
            onOpenChanges={handleOpenChangesView}
            onReviewTwiglane={handleReviewTwiglane}
            onOpenCleanup={handleOpenCleanup}
            onOpenActivity={handleOpenActivity}
          />
        )}
      </div>

      {commandBarShown && overview && (
        <TeamCommandBar
          teamId={teamId}
          workspaceDir={team.workspaceDir}
          members={overview.members}
          hasTasks={overview.metrics.totalTasks > 0}
          readDraft={readMailDraft}
          resetSeq={mailResetSeq}
          busy={!!busy}
          sending={busy === 'send'}
          error={sendFailed ? error : ''}
          onSyncDraft={handleSyncMailDraft}
          onSend={handleCommandSend}
        />
      )}

      <SidePanel
        open={drawerOpen}
        size={drawerSize}
        title={drawerTitle}
        restoreFocus={!restoreFromTaskRef.current}
        onBack={activeInspector?.kind === 'task-edit' && view.taskId
          ? () => {
              const id = view.taskId;
              if (id) update({ editing: null, inspector: { kind: 'task', taskId: id } });
            }
          : activeInspector?.kind === 'member-edit'
            ? () => openInspector({ kind: 'member', memberId: activeInspector.memberId })
            : undefined}
        onClose={closeDrawer}
        fallbackFocus={fallbackDrawerFocus}
      >
        <div className={styles.side} data-team-side={activeInspector?.kind ?? undefined}>
          <div ref={drawerScroll.ref} className={styles.sideBody} data-team-side-body="" onScroll={drawerScroll.onScroll}>
            {errorNote}
            {drawerContent}
          </div>
        </div>
      </SidePanel>
    </div>
  </StagePage>;
}

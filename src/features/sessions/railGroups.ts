import type { TFunction } from 'i18next';
import type { WorkbenchSession } from '../../types/launch';
import type { TeamListItem, TeamMemberSummary } from '../../types/team';
import type { CompareGroup } from './compare/compareGroupModel';
import { compareGroupListed, type SessionsRead } from './compare/compareWorkspaceModel.ts';
import type { TaskBucket, TaskState } from './sessionTaskState';
import { remoteSessionMayExist } from './sessionState.ts';

export type SessionTone = 'live' | 'idle' | 'bell' | 'error' | 'ended' | 'warning';

/** What a session row or badge shows: the task state, or the command fact that replaces it. */
export type SessionCommand = {
  /** The semantic slot of the command fact, for styling and tests. */
  tone: string;
  label: string;
  /** The activity icon and colour that belong to that fact; one mapping for rail and stage. */
  activityTone: SessionTone;
};

/** Progress moves like output, a warning is amber, a failure is the error tone. */
export function commandActivityTone(tone: string): SessionTone {
  if (tone === 'progress' || tone === 'indeterminate' || tone === 'running') return 'live';
  if (tone === 'warning') return 'warning';
  if (tone === 'error' || tone === 'failed') return 'error';
  return 'idle';
}

/**
 * A command fact may replace the task state only while the task is neutral. Waiting for a person,
 * a review, a failure and an ended session stay visible: a progress bar must never hide them.
 */
export function commandReplacesTask(task: TaskState): boolean {
  return task === 'working' || task === 'unknown';
}

export type RailGroupKind = 'project' | 'directory' | 'endpoint';

export type RailProjectPrefill = {
  projectId?: string;
  remoteProjectId?: string;
  directory?: string;
};

export type RailSession = {
  session: WorkbenchSession;
  name: string;
  title: string;
  place: string;
  directory: string;
  elapsed: string;
  tone: SessionTone;
  pinned: boolean;
  attention: boolean;
  requestKinds?: readonly ('approval' | 'question' | 'login')[];
  unread: boolean;
  /** The shared task state, computed once for the rail, the stage and the attention entry. */
  task: TaskState;
  bucket: TaskBucket;
  taskLabel: string;
  taskHint: string | null;
  /** The terminal's own command phase or program progress, worded; null when there is nothing to say. */
  command: SessionCommand | null;
  /** Zero-based position in the visible grid, null outside a split. */
  pane: number | null;
  /** Whether this row is an ACP conversation or a terminal session. */
  kind?: 'acp' | 'terminal';
  /** Whether this row is starred/favorited (persisted in cliora:workbench-task-stars:v1, R5). */
  starred?: boolean;
  /** Whether this row is archived into the bottom collapsible Archived section (R1). */
  archived?: boolean;
  /** Pure-frontend user-assigned custom display name, if set (R4). */
  customName?: string;
  /** Stable project / directory / endpoint thread grouping metadata (R2). */
  groupKey: string;
  groupLabel: string;
  groupKind: RailGroupKind;
  projectPrefill?: RailProjectPrefill;
  /** Resolved Git branch & Worktree flag for per-row badges inside repo-grouped threads (R2). */
  branch?: string | null;
  isWorktree?: boolean;
};

export type RailProjectGroup = {
  key: string;
  label: string;
  kind: RailGroupKind;
  prefill?: RailProjectPrefill;
  items: RailSession[];
  visibleItems: RailSession[];
  collapsed: boolean;
  count: number;
};

/** A member of a team as the list shows it: its session, or a place for the one that is not started. */
export type RailTeamEntry = { member: TeamMemberSummary; item: RailSession | null };
export type RailTeamGroup = {
  team: TeamListItem;
  entries: RailTeamEntry[];
  items: RailSession[];
  collapsed: boolean;
};

export type RailStatusFilter = 'all' | 'attention' | 'approval' | 'question' | 'login' | 'working' | 'error' | 'unread' | 'star';

export function matchesRailFilter(item: RailSession, filter: RailStatusFilter): boolean {
  if (filter === 'all') return true;
  // Requests are actionable even after archiving, just as they are in the global inbox.
  if (filter === 'attention') return railNeedsAttention(item);
  if (filter === 'approval' || filter === 'question' || filter === 'login') {
    return item.requestKinds?.includes(filter) ?? false;
  }
  if (item.archived) return false;
  switch (filter) {
    case 'working':
      return item.task === 'working';
    case 'error':
      return item.task === 'error';
    case 'unread':
      return item.unread;
    case 'star':
      return !!item.starred;
  }
}

/**
 * Someone has to act on this row: a request, a bell or a failure nobody has looked at. An
 * archived session can still wait, and counts here as it does in the inbox.
 */
export function railNeedsAttention(item: RailSession): boolean {
  return item.bucket === 'attention' || item.task === 'needsYou' || item.attention;
}

export function shortWaitLabel(item: RailSession, t: TFunction) {
  if (item.requestKinds?.includes('approval') || item.taskLabel === t('sessions.taskNeedsApproval')) return t('sessions.railWaitApproval');
  if (item.requestKinds?.includes('question') || item.taskLabel === t('sessions.taskNeedsAnswer')) return t('sessions.railWaitAnswer');
  return item.requestKinds?.includes('login') ? t('sessions.railWaitLogin') : t('sessions.railWaitAction');
}

/** One order for rendering, keyboard stepping, search and batch operations. */
export function groupRailSessions(
  sessions: RailSession[],
  options: {
    endedCollapsed: boolean;
    archivedCollapsed?: boolean;
    collapsedProjects?: ReadonlySet<string>;
    teams?: readonly TeamListItem[];
    collapsedTeams?: ReadonlySet<string>;
    archivedTeamsCollapsed?: boolean;
    /** Whether the workbench session lists have answered. Protects teams from false offline/archived state. */
    sessionsRead?: SessionsRead;
    compareGroups?: readonly CompareGroup[];
    collapsedCompareGroups?: ReadonlySet<string>;
    /**
     * Also lists unfinished comparisons without a session in the list, folded into one line by default.
     * Only when the sessions are known does that mean that they have none.
     */
    closedComparisons?: { collapsed: boolean; openId: string | null; read: SessionsRead };
    /** Every session of the host, when `sessions` is already searched. */
    sessionIds?: readonly string[];
    narrow: boolean;
    search: string;
    filter?: RailStatusFilter;
    selectedId: string | null;
  },
) {
  const activeFilter: RailStatusFilter = options.filter ?? 'all';
  const hasSearch = !!options.search.trim() || activeFilter !== 'all';
  const visibleSessions = activeFilter === 'all'
    ? sessions
    : sessions.filter((item) => matchesRailFilter(item, activeFilter));

  const staysVisible = (item: RailSession) => item.session.id === options.selectedId || railNeedsAttention(item);
  // Keep finished candidates with their comparison, never twice in the comparison and Ended.
  // Archiving takes precedence. Ignore stale or duplicate references from older saved groups.
  const candidates = new Map<string, string>();
  const comparisons = new Map<string, RailSession[]>();
  for (const group of options.compareGroups ?? []) {
    for (const { sessionId } of group.candidates) {
      if (sessionId && !candidates.has(sessionId)) candidates.set(sessionId, group.id);
    }
  }
  // A member's session stands under its team only, before every other group.
  const teamOf = new Map<string, string>();
  for (const team of options.teams ?? []) {
    for (const { sessionId } of team.members ?? []) if (sessionId) teamOf.set(sessionId, team.id);
  }
  const memberRows = new Map<string, RailSession>();
  const archivedSessions: RailSession[] = [];
  const activeSessions: RailSession[] = [];
  for (const row of visibleSessions) {
    const comparison = candidates.get(row.session.id);
    if (row.archived) archivedSessions.push(row);
    else if (teamOf.has(row.session.id)) memberRows.set(row.session.id, row);
    else if (comparison) {
      const rows = comparisons.get(comparison) ?? [];
      rows.push(row);
      comparisons.set(comparison, rows);
    } else activeSessions.push(row);
  }
  const renderedCompareGroups = (options.compareGroups ?? []).flatMap((group) => {
    const items = comparisons.get(group.id);
    if (!items) return [];
    comparisons.delete(group.id);
    const collapsed = !!options.collapsedCompareGroups?.has(group.id) && !options.narrow && !hasSearch;
    const visibleItems = collapsed ? items.filter(staysVisible) : items;
    return [{ group, items, visibleItems, collapsed }];
  });

  // Nothing is read for these: their worktrees are looked at when one is opened. Whether a session
  // is left is asked of the whole list, for a filter only hides it.
  const closed = options.closedComparisons;
  const heldComparisons = new Set((options.sessionIds ?? sessions.map((item) => item.session.id)).map((id) => candidates.get(id)));
  const closedGroups = closed ? (options.compareGroups ?? []).filter((group) => !heldComparisons.has(group.id) && compareGroupListed(group)) : [];
  const query = options.search.trim().toLowerCase();
  const closedFound = !hasSearch ? closedGroups : activeFilter === 'all' ? closedGroups.filter((group) => group.title.toLowerCase().includes(query)) : [];
  const closedFoldable = !hasSearch && closedGroups.length > 1;
  const closedCollapsed = closedFoldable && !!closed?.collapsed;
  const closedComparisons = {
    read: closed?.read ?? 'known' as SessionsRead,
    total: closedGroups.length,
    foldable: closedFoldable,
    collapsed: closedCollapsed,
    // The one in front always stands in the list.
    visible: closedGroups.filter((group) => group.id === closed?.openId || (!closedCollapsed && closedFound.includes(group))),
  };

  const sessionsRead: SessionsRead = options.sessionsRead ?? 'known';
  const sessionsKnown = sessionsRead === 'known';
  const teamGroups: RailTeamGroup[] = [];
  const archivedTeamsAll: TeamListItem[] = [];
  for (const team of options.teams ?? []) {
    const all: RailTeamEntry[] = (team.members ?? []).map((member) => ({
      member, item: (member.sessionId && teamOf.get(member.sessionId) === team.id && memberRows.get(member.sessionId)) || null,
    }));
    const items = all.flatMap((entry) => entry.item ?? []);
    // A finished team is listed as an active group as long as one of its sessions is live;
    // sessionless finished teams move into the collapsible archived teams section.
    // While live sessions have not finished loading (or failed to load), keep terminal teams with
    // bound member sessions out of archivedTeams so they are not prematurely folded away.
    const over = team.status === 'completed' || team.status === 'failed' || team.status === 'disbanded' || (team.status as string) === 'cancelled';
    const hasBoundSession = (team.members ?? []).some((member) => !!member.sessionId);
    if (!items.length && over && (sessionsKnown || !hasBoundSession)) {
      archivedTeamsAll.push(team);
      continue;
    }
    if (!items.length && hasSearch) continue;
    const collapsed = !!options.collapsedTeams?.has(team.id) && !options.narrow && !hasSearch;
    const entries = all.filter(({ member, item }) => {
      if (item) return !collapsed || staysVisible(item);
      if (collapsed || hasSearch) return false;
      if (!sessionsKnown && member.sessionId) return true;
      return !member.sessionId && !over;
    });
    teamGroups.push({ team, entries, items, collapsed });
  }
  archivedTeamsAll.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const archivedTeams = !hasSearch
    ? archivedTeamsAll
    : activeFilter === 'all'
      ? archivedTeamsAll.filter((team) =>
        team.name.toLowerCase().includes(query) || (team.goal ?? '').toLowerCase().includes(query),
      )
      : [];
  const effectiveArchivedTeamsCollapsed = (options.archivedTeamsCollapsed ?? true) && !options.narrow && !hasSearch;

  // Confirmed ended sessions (neither pinned nor unconfirmed remote) settle into the ended group.
  // A failed one goes there at once: reading it changes its bucket and must not move the row
  // out from under the pointer.
  const endedSessions = activeSessions.filter(
    (item) => !item.pinned && !remoteSessionMayExist(item.session)
      && (item.bucket === 'ended' || (item.task === 'error' && !item.session.running)),
  );
  const endedIds = new Set(endedSessions.map((item) => item.session.id));
  const liveSessions = activeSessions.filter((item) => !endedIds.has(item.session.id));

  // Group active threads by project / directory / endpoint; pinned threads float to the top of
  // their own group without jumping across groups when state changes.
  const groupOrder: string[] = [];
  const groupBuckets = new Map<string, { label: string; kind: RailGroupKind; prefill?: RailProjectPrefill; pinned: RailSession[]; normal: RailSession[] }>();
  for (const item of liveSessions) {
    const key = item.groupKey || 'dir:__other';
    let entry = groupBuckets.get(key);
    if (!entry) {
      entry = {
        label: item.groupLabel || item.place || item.name,
        kind: item.groupKind ?? 'directory',
        prefill: item.projectPrefill,
        pinned: [],
        normal: [],
      };
      groupBuckets.set(key, entry);
      groupOrder.push(key);
    } else if (!entry.prefill && item.projectPrefill) {
      entry.prefill = item.projectPrefill;
    }
    if (item.pinned) entry.pinned.push(item);
    else entry.normal.push(item);
  }

  const collapsedProjects = options.collapsedProjects ?? new Set<string>();
  const projectGroups: RailProjectGroup[] = groupOrder.map((key) => {
    const entry = groupBuckets.get(key)!;
    const items = [...entry.pinned, ...entry.normal];
    const collapsed = collapsedProjects.has(key) && !options.narrow && !hasSearch;
    const visibleItems = collapsed ? items.filter(staysVisible) : items;
    return {
      key,
      label: entry.label,
      kind: entry.kind,
      prefill: entry.prefill,
      items,
      visibleItems,
      collapsed,
      count: items.length,
    };
  });

  // Searching temporarily expands folded groups so matches inside them are immediately reachable.
  const effectiveEndedCollapsed = options.endedCollapsed && !options.narrow && !hasSearch;
  const endedVisible = effectiveEndedCollapsed ? endedSessions.filter(staysVisible) : endedSessions;
  const effectiveArchivedCollapsed = (options.archivedCollapsed ?? true) && !options.narrow && !hasSearch;
  const archivedVisible = effectiveArchivedCollapsed
    ? archivedSessions.filter((item) => item.session.id === options.selectedId)
    : archivedSessions;
  const renderedRows = [
    ...teamGroups.flatMap((group) => group.entries.flatMap((entry) => entry.item ?? [])),
    ...renderedCompareGroups.flatMap((group) => group.visibleItems),
    ...projectGroups.flatMap((group) => group.visibleItems),
    ...endedVisible,
    ...archivedVisible,
  ];
  const renderedIds = renderedRows.map((item) => item.session.id);

  return {
    hasSearch,
    sessionsRead,
    renderedRows,
    teamGroups,
    archivedTeams,
    effectiveArchivedTeamsCollapsed,
    renderedCompareGroups,
    closedComparisons,
    visibleSessions,
    projectGroups,
    endedSessions,
    endedVisible,
    effectiveEndedCollapsed,
    archivedSessions,
    archivedVisible,
    effectiveArchivedCollapsed,
    renderedIds,
  };
}

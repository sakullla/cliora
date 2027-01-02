import type { AcpAttachment, AcpWorktreeChange, AcpWorktreeChanges } from '../../../types/acp';
import type {
  MailboxKind, OrchestrationMode, TaskReference, TaskStatus, TeamActivityItem, TeamBoardQuery,
  TeamMemberRecord, TeamOverview, TeamRecord, TeamTaskRow,
} from '../../../types/team';
import type { GraphPlace } from '../graph/graphModel';
import { isTeamRestartInterrupted } from '../teamModel.ts';
import type { TaskEditorState } from '../TeamTaskEditor';

export type TeamPanel = 'activity' | 'members' | 'usage';
export type TeamMainTab = 'tasks' | 'graph' | 'activity' | 'members';
export type TeamWorkspaceView = 'overview' | 'board' | 'graph' | 'changes';
export type TeamDrawerKind = 'goal' | 'usage' | 'activity' | 'cleanup' | 'member-add';
export type FinishedStatus = Extract<TaskStatus, 'completed' | 'cancelled'>;
export type KanbanColumnId = 'todo' | 'in_progress' | 'review' | 'done';
export const KANBAN_COLUMNS: readonly KanbanColumnId[] = ['todo', 'in_progress', 'review', 'done'];
export type ActivityKindFilter = 'all' | 'user' | 'collaboration' | 'tasks';

export type TeamInspectorState =
  | { kind: 'member'; memberId: string }
  | { kind: 'member-edit'; memberId: string }
  | { kind: 'member-add' }
  | { kind: 'task'; taskId: string }
  | { kind: 'task-edit'; key: string }
  | { kind: 'diff'; directory: string; path: string; memberId?: string | null }
  | { kind: 'activity' }
  | { kind: 'usage' }
  | { kind: 'goal' }
  | { kind: 'cleanup' }
  | null;

/** Everything of one team's page that has to be there again after a look at a session. */
export type TeamViewState = {
  /** Active top-level workspace tab (legacy 4-tab view). Null falls back to the remembered task layout (`tasks` or `graph`). */
  tab: TeamMainTab | null;
  /** Active Command Center view (`overview` / `board` / `graph` / `changes`). Null falls back to remembered view (`overview`). */
  workspaceView: TeamWorkspaceView | null;
  /** Active right-hand inspector drawer in Command Center. */
  inspector: TeamInspectorState;
  /** Lightweight secondary drawer (`goal` or `usage`), separate from task detail / editor. */
  drawer: TeamDrawerKind | null;
  taskId: string | null;
  /** Legacy panel target honored when SessionWorkbench opens a specific member from the rail. */
  panel: TeamPanel;
  /** Only set by external callers (e.g., rail member click) to request opening `panel`. */
  panelOpen: boolean;
  search: string;
  status: TaskStatus | null;
  memberId: string | null;
  dependsOn: TaskReference | null;
  filterPage: number;
  filtersOpen: boolean;
  finished: { status: FinishedStatus; page: number } | null;
  taskPages: number;
  feedMember: string | null;
  feedPages: number;
  openMessages: readonly string[];
  /** Whether Cliora's mechanical dispatch/system messages are expanded in the activity stream. */
  activityShowSystem: boolean;
  activityKind: ActivityKindFilter;
  /** Selected member filter in the Changes view (`null` = all members). */
  changesMemberId: string | null;
  /** Currently inspected file in the Changes view. */
  changesSelectedFile: { directory: string; path: string; memberId: string | null } | null;
  /** Optional status filter in the interactive task relation graph. */
  graphStatusFilter: TaskStatus | 'all';
  /** Collapsed Kanban column IDs. */
  boardCollapsedColumns: readonly KanbanColumnId[];
  /** One draft per task, `new` for one that does not exist yet. */
  drafts: Readonly<Record<string, TaskEditorState>>;
  editing: string | null;
  mail: {
    /** The recipient of a message that names nobody. */
    to: string;
    /** Who was chosen for the names in the text; other names ask again. */
    mention: { to: string; key: string } | null;
    subject: string; body: string; inboxOnly: boolean; task: TaskReference | null; optionsOpen: boolean;
    attachments?: readonly AcpAttachment[];
  };
  /** Monotonic counter incremented when a sent message clears `mail`, so remounted command bars sync immediately. */
  mailResetSeq: number;
};

export const BROADCAST = '__broadcast__';
/** Empty `to` means unspecified (UI defaults to Team Lead); explicit Everyone stores `BROADCAST`. */
export const EMPTY_MAIL: TeamViewState['mail'] = { to: '', mention: null, subject: '', body: '', inboxOnly: false, task: null, optionsOpen: false };

/** The one write under way for a team, and how the last one ended. */
export type TeamAction = {
  busy: string;
  error: string;
  /** The action that `error` is about. */
  failed: string;
  /** Counts the ends after which the page has to read again. */
  settled: number;
};

/**
 * Lives in the workbench until the app closes. A write can outlast the page that started it, so the
 * page that is in front then has to hear of it: change `state` and `action` through `changeTeamView`.
 * `scroll` changes with every wheel turn and is not announced.
 */
export type TeamViewMemory = { state: TeamViewState; action: TeamAction; scroll: Record<string, number>; graph: { place: GraphPlace | null }; listeners: Set<() => void> };

export type TaskLayout = 'list' | 'graph';
const LAYOUT_KEY = 'cliora:team-task-layout';
let taskLayout: TaskLayout | null = null;

/** List or graph: one choice for every team, also after a restart. */
export function readTaskLayout(): TaskLayout {
  try { taskLayout ??= localStorage.getItem(LAYOUT_KEY) === 'graph' ? 'graph' : 'list'; } catch { /* Then it holds for this window. */ }
  return taskLayout ?? 'list';
}
export function rememberTaskLayout(layout: TaskLayout) {
  taskLayout = layout;
  try { localStorage.setItem(LAYOUT_KEY, layout); } catch { /* As above. */ }
}

const WORKSPACE_VIEW_KEY = 'cliora:team-workspace-view';
let rememberedWorkspaceView: TeamWorkspaceView | null = null;

export function readWorkspaceView(): TeamWorkspaceView {
  try {
    if (!rememberedWorkspaceView) {
      const stored = localStorage.getItem(WORKSPACE_VIEW_KEY);
      rememberedWorkspaceView =
        stored === 'board' || stored === 'graph' || stored === 'changes' || stored === 'overview'
          ? stored
          : 'overview';
    }
  } catch { /* Holds for this window. */ }
  return rememberedWorkspaceView ?? 'overview';
}

export function rememberWorkspaceView(view: TeamWorkspaceView) {
  rememberedWorkspaceView = view;
  try { localStorage.setItem(WORKSPACE_VIEW_KEY, view); } catch { /* As above. */ }
}

export function changeTeamView(memory: TeamViewMemory, state: Partial<TeamViewState>, action?: Partial<TeamAction>) {
  memory.state = { ...memory.state, ...state };
  if (action) memory.action = { ...memory.action, ...action };
  for (const listener of memory.listeners) listener();
}

/**
 * Persists command-bar mail draft edits into `memory.state.mail` without notifying
 * `memory.listeners`, keeping keystroke hot paths isolated from full-workspace re-renders (R11).
 */
export function writeTeamMailDraft(memory: TeamViewMemory, mail: TeamViewState['mail']) {
  memory.state = { ...memory.state, mail };
}

/** Clears what was sent, and only that: words typed meanwhile are the next message. */
export function clearSentMail(mail: TeamViewState['mail'], sent: TeamViewState['mail']): TeamViewState['mail'] {
  const next: TeamViewState['mail'] = {
    to: mail.to,
    mention: mail.mention === sent.mention ? null : mail.mention,
    subject: mail.subject === sent.subject ? '' : mail.subject,
    body: mail.body.startsWith(sent.body) ? mail.body.slice(sent.body.length).trimStart() : mail.body,
    inboxOnly: mail.inboxOnly === sent.inboxOnly ? false : mail.inboxOnly,
    task: mail.task === sent.task ? null : mail.task,
    optionsOpen: mail !== sent && mail.optionsOpen,
  };
  if (mail.attachments && mail.attachments !== sent.attachments) {
    next.attachments = mail.attachments;
  }
  return next;
}

export function newTeamViewMemory(): TeamViewMemory {
  return {
    state: {
      tab: null,
      workspaceView: null,
      inspector: null,
      drawer: null,
      taskId: null,
      panel: 'activity',
      panelOpen: false,
      search: '',
      status: null,
      memberId: null,
      dependsOn: null,
      filterPage: 0,
      filtersOpen: false,
      finished: null,
      taskPages: 1,
      feedMember: null,
      feedPages: 1,
      openMessages: [],
      activityShowSystem: false,
      activityKind: 'all',
      changesMemberId: null,
      changesSelectedFile: null,
      graphStatusFilter: 'all',
      boardCollapsedColumns: [],
      drafts: {},
      editing: null,
      mail: EMPTY_MAIL,
      mailResetSeq: 0,
    },
    action: { busy: '', error: '', failed: '', settled: 0 },
    scroll: {},
    graph: { place: null },
    listeners: new Set(),
  };
}

/** What the paged task list has to read: the matches of a filter, or the finished tasks someone unfolded. */
export function listQuery(view: TeamViewState): { kind: string; query: TeamBoardQuery } | null {
  const search = view.search.trim();
  if (search || view.status || view.memberId || view.dependsOn) {
    return {
      kind: 'filter',
      query: {
        view: 'tasks', page: view.filterPage, search: search || undefined, status: view.status ?? undefined,
        memberId: view.memberId ?? undefined, dependsOn: view.dependsOn?.id,
      },
    };
  }
  return view.finished && { kind: view.finished.status, query: { view: 'tasks', page: view.finished.page, status: view.finished.status } };
}

export type TaskGroups = { attention: TeamTaskRow[]; running: TeamTaskRow[]; next: TeamTaskRow[] };

/** The order inside a group is the one of the backend. */
export function groupTasks(rows: readonly TeamTaskRow[]): TaskGroups {
  const groups: TaskGroups = { attention: [], running: [], next: [] };
  for (const row of rows) {
    if (row.status === 'waiting_human' || row.status === 'failed' || row.status === 'paused' || row.conflict) groups.attention.push(row);
    else if (row.status === 'in_progress' || row.status === 'verifying') groups.running.push(row);
    else groups.next.push(row);
  }
  return groups;
}

export type KanbanColumns<T = TeamTaskRow> = Record<KanbanColumnId, T[]>;

/** Maps any task status to its Kanban board column (R3). */
export function kanbanColumnForStatus(status: TaskStatus): KanbanColumnId {
  switch (status) {
    case 'pending':
    case 'blocked':
    case 'ready':
      return 'todo';
    case 'in_progress':
      return 'in_progress';
    case 'verifying':
    case 'waiting_human':
    case 'failed':
    case 'paused':
      return 'review';
    case 'completed':
    case 'cancelled':
      return 'done';
  }
}

/** Groups tasks into the four Kanban columns while preserving backend ordering within each column. */
export function groupTasksIntoKanban<T extends Pick<TeamTaskRow, 'status'>>(tasks: readonly T[]): KanbanColumns<T> {
  const columns: KanbanColumns<T> = { todo: [], in_progress: [], review: [], done: [] };
  for (const task of tasks) {
    columns[kanbanColumnForStatus(task.status)].push(task);
  }
  return columns;
}

export type KanbanTransitionPlan =
  | { allowed: true; action: 'retry' | 'dispatch' | 'release' | 'skip' }
  | {
      allowed: false;
      reason:
        | 'same_column'
        | 'read_only'
        | 'blocked_dependencies'
        | 'no_gate_to_release'
        | 'cannot_move_in_progress'
        | 'invalid_transition';
    };

/**
 * Evaluates whether dragging or keyboard-moving a task into `targetColumn` is legal and
 * maps legal transitions to concrete coordinator actions.
 */
export function evaluateKanbanTransition(
  task: Pick<TeamTaskRow, 'status' | 'startedAt' | 'claimedByMemberId' | 'gateKind' | 'openDependencies'>,
  targetColumn: KanbanColumnId,
  options: { readOnly?: boolean; orchestrationMode?: OrchestrationMode } = {},
): KanbanTransitionPlan {
  if (options.readOnly) return { allowed: false, reason: 'read_only' };
  const from = kanbanColumnForStatus(task.status);
  if (from === targetColumn) return { allowed: false, reason: 'same_column' };

  if (targetColumn === 'todo') {
    if (canRetry(task.status)) return { allowed: true, action: 'retry' };
    return { allowed: false, reason: task.status === 'in_progress' ? 'cannot_move_in_progress' : 'invalid_transition' };
  }

  if (targetColumn === 'in_progress') {
    if (task.status === 'ready') return { allowed: true, action: 'dispatch' };
    if (task.status === 'blocked' || task.openDependencies > 0) return { allowed: false, reason: 'blocked_dependencies' };
    if (canRetry(task.status)) return { allowed: true, action: 'retry' };
    return { allowed: false, reason: 'invalid_transition' };
  }

  if (targetColumn === 'done') {
    if (canRelease(task, task.gateKind != null)) return { allowed: true, action: 'release' };
    if (task.status === 'verifying' || task.status === 'waiting_human') {
      return { allowed: false, reason: 'no_gate_to_release' };
    }
    if (
      task.status === 'ready' ||
      task.status === 'blocked' ||
      task.status === 'pending' ||
      task.status === 'paused' ||
      task.status === 'failed'
    ) {
      return { allowed: true, action: 'skip' };
    }
    return { allowed: false, reason: 'cannot_move_in_progress' };
  }

  return { allowed: false, reason: 'invalid_transition' };
}

/**
 * Reads the unfinished tasks from the start, never adding to an older page: a task that changed its
 * place between two pages would otherwise be missing or listed twice.
 */
export async function readOverviewPages(read: (offset: number) => Promise<TeamOverview>, pages: number): Promise<TeamOverview> {
  const tasks = new Map<string, TeamTaskRow>();
  let offset = 0;
  for (let page = 1; ; page++) {
    const next = await read(offset);
    // The later page is the newer reading.
    for (const task of next.tasks) tasks.set(task.id, task);
    offset += next.tasks.length;
    if (page >= pages || !next.remaining || !next.tasks.length) return { ...next, offset: 0, tasks: [...tasks.values()] };
  }
}

/** A task with a check can be released by the user once its result was handed in. */
export function canRelease(task: Pick<TeamTaskRow, 'status' | 'startedAt' | 'claimedByMemberId'>, gated: boolean): boolean {
  return gated && task.startedAt != null && !!task.claimedByMemberId && (task.status === 'verifying' || task.status === 'waiting_human');
}

export function canRetry(status: TaskStatus): boolean {
  return status === 'failed' || status === 'paused' || status === 'waiting_human' || status === 'cancelled';
}

export function activityKey(item: TeamActivityItem): string {
  return `${item.kind}:${item.kind === 'message' ? item.message.id : item.task.id}`;
}

export type MessageLabel = 'assign' | 'plan' | 'review' | 'checkFailed' | 'system' | null;

/**
 * What Cliora says about a message it wrote itself. The subject and body of such a message are
 * instructions for an agent, in words the interface does not use. Null: a person or an agent wrote it.
 */
export function messageLabel(message: { kind: MailboxKind; fromMemberId: string | null; taskId: string | null }): MessageLabel {
  if (message.kind === 'gate_feedback') return 'checkFailed';
  if (message.kind === 'system') return 'system';
  if (message.kind !== 'handoff') return null;
  if (message.fromMemberId) return 'review';
  return message.taskId ? 'assign' : 'plan';
}

/** True for low-signal mechanical system dispatch/kickoff prompts collapsed by default in Activity Stream (R3). */
export function isNoiseActivityItem(item: TeamActivityItem): boolean {
  if (item.kind !== 'message') return false;
  const label = messageLabel(item.message);
  return label === 'assign' || label === 'plan' || label === 'system';
}

/** Filters activity stream items by category and optional mechanical-system collapse (R3). */
export function filterActivityItems(
  items: readonly TeamActivityItem[],
  options: { showSystem?: boolean; kind?: ActivityKindFilter } = {},
): { visible: TeamActivityItem[]; hiddenSystemCount: number } {
  const kind = options.kind ?? 'all';
  const showSystem = options.showSystem ?? false;
  const visible: TeamActivityItem[] = [];
  let hiddenSystemCount = 0;

  for (const item of items) {
    if (kind === 'tasks') {
      if (item.kind === 'message' && messageLabel(item.message) !== 'checkFailed') continue;
    } else if (kind === 'user') {
      if (item.kind !== 'message' || item.message.fromMemberId !== null || messageLabel(item.message) !== null) continue;
    } else if (kind === 'collaboration') {
      if (item.kind !== 'message' || item.message.fromMemberId === null) continue;
    }

    if (!showSystem && isNoiseActivityItem(item)) {
      hiddenSystemCount += 1;
      continue;
    }
    visible.push(item);
  }

  return { visible, hiddenSystemCount };
}

/** Guards against missing, zero, negative, or NaN timestamps before computing relative time strings (R3). */
export function isValidActivityTimestamp(at: number | null | undefined): at is number {
  return typeof at === 'number' && Number.isFinite(at) && at > 0;
}

const LONG_MESSAGE = 320;
const LONG_MESSAGE_LINES = 6;

/** The start of a long message, or null when it is short enough to stand in the feed as it is. */
export function messageExcerpt(text: string): string | null {
  let end = Math.min(text.length, LONG_MESSAGE);
  for (let at = -1, line = 0; line < LONG_MESSAGE_LINES; line++) {
    at = text.indexOf('\n', at + 1);
    if (at < 0) break;
    if (line === LONG_MESSAGE_LINES - 1) end = Math.min(end, at);
  }
  if (end >= text.length) return null;
  // Not between the halves of a surrogate pair.
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end).trimEnd() + '…';
}

/** The team itself waits: a limit was reached, or delivery was interrupted. */
export function teamWaits(team: TeamRecord, limitReached: boolean): 'limit' | 'stopped' | null {
  if (team.status !== 'active' && team.status !== 'paused' && team.status !== 'waiting_human') return null;
  if (limitReached) return 'limit';
  return team.status === 'waiting_human' ? 'stopped' : null;
}

/** Priority attention reason for the Command Center banner, including restart interruption (R1/R2). */
export function teamAttentionReason(
  team: TeamRecord,
  limitReached: boolean,
): 'interrupted' | 'limit' | 'stopped' | null {
  if (isTeamRestartInterrupted(team)) return 'interrupted';
  return teamWaits(team, limitReached);
}

export type TeamMemberDirectoryTarget = {
  directory: string;
  normalizedDirectory: string;
  shared: boolean;
  memberIds: string[];
  memberNames: string[];
};

export type TeamAggregatedFileChange = {
  key: string;
  path: string;
  oldPath: string | null;
  status: AcpWorktreeChange['status'];
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  directory: string;
  branch: string | null;
  sharedDirectory: boolean;
  memberIds: string[];
  memberNames: string[];
  /** True when >= 2 distinct worktree directories modified the same relative file path. */
  crossWorktreeConflict: boolean;
  /** Other members in distinct directories who also modified this relative path. */
  conflictingMemberNames: string[];
};

export type TeamMemberChangeStats = {
  memberId: string;
  directory: string;
  branch: string | null;
  available: boolean;
  changedFiles: number;
  additions: number;
  deletions: number;
};

export type TeamAggregatedChanges = {
  targets: TeamMemberDirectoryTarget[];
  files: TeamAggregatedFileChange[];
  conflictPaths: string[];
  byMember: Record<string, TeamMemberChangeStats>;
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
};

function normalizeDirectoryKey(dir: string): string {
  const normalized = dir.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  if (/^[A-Za-z]:\/?$/.test(normalized)) return normalized.slice(0, 2).toLowerCase() + '/';
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '').toLowerCase();
}

function normalizeRelativeFilePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Resolves the on-disk directory for a member independent of live `sessionId`,
 * enabling offline diff review & Twiglane handoff after stop/restart/completion (R4).
 */
export function resolveTeamMemberDirectory(
  team: Pick<TeamRecord, 'workspaceDir'>,
  member: Pick<TeamMemberRecord, 'worktreePath' | 'sharedDirectory'>,
): string {
  const worktree = member.worktreePath?.trim();
  if (worktree) return worktree;
  return team.workspaceDir.trim();
}

/**
 * Deduplicates member directories into fetch targets so shared-directory members only query
 * Git changes once while independent worktrees each stay distinct.
 */
export function collectTeamChangeTargets(
  team: Pick<TeamRecord, 'workspaceDir'>,
  members: readonly Pick<TeamMemberRecord, 'id' | 'name' | 'worktreePath' | 'sharedDirectory'>[],
): TeamMemberDirectoryTarget[] {
  const rootKey = normalizeDirectoryKey(team.workspaceDir);
  const byDir = new Map<string, TeamMemberDirectoryTarget>();

  for (const member of members) {
    const directory = resolveTeamMemberDirectory(team, member);
    const key = normalizeDirectoryKey(directory);
    if (!key) continue;
    const shared = member.sharedDirectory || key === rootKey;
    const existing = byDir.get(key);
    if (existing) {
      existing.shared = existing.shared || shared;
      existing.memberIds.push(member.id);
      existing.memberNames.push(member.name);
    } else {
      byDir.set(key, {
        directory,
        normalizedDirectory: key,
        shared,
        memberIds: [member.id],
        memberNames: [member.name],
      });
    }
  }

  // Fallback to team root if the team has no members yet.
  if (!byDir.size && rootKey) {
    byDir.set(rootKey, {
      directory: team.workspaceDir.trim(),
      normalizedDirectory: rootKey,
      shared: true,
      memberIds: [],
      memberNames: [],
    });
  }

  return [...byDir.values()];
}

/**
 * Aggregates read-only Git changes across all member worktrees and shared directories,
 * computes per-member stats, and detects cross-worktree same-file conflicts (R4).
 */
export function aggregateTeamChanges(
  team: Pick<TeamRecord, 'workspaceDir'>,
  members: readonly Pick<TeamMemberRecord, 'id' | 'name' | 'worktreePath' | 'sharedDirectory'>[],
  changesByDirectory: Readonly<Record<string, AcpWorktreeChanges | null | undefined>>,
  options: { memberId?: string | null } = {},
): TeamAggregatedChanges {
  const targets = collectTeamChangeTargets(team, members);

  // Build normalized lookup so callers can key `changesByDirectory` by raw or normalized directory path.
  const lookup = new Map<string, AcpWorktreeChanges>();
  for (const [dir, changes] of Object.entries(changesByDirectory)) {
    if (!changes) continue;
    const key = normalizeDirectoryKey(dir);
    if (key) lookup.set(key, changes);
  }

  const byMember: Record<string, TeamMemberChangeStats> = {};
  // Track which distinct worktrees touched each relative file path across the ENTIRE team.
  const pathTouches = new Map<string, Array<{ normalizedDirectory: string; memberNames: string[] }>>();

  type TargetSnapshot = {
    target: TeamMemberDirectoryTarget;
    changes: AcpWorktreeChanges | null;
    files: AcpWorktreeChange[];
  };

  const snapshots: TargetSnapshot[] = targets.map((target) => {
    const changes = changesByDirectory[target.directory] ?? lookup.get(target.normalizedDirectory) ?? null;
    const files = changes?.available ? changes.files : [];
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      if (typeof file.additions === 'number' && Number.isFinite(file.additions)) additions += file.additions;
      if (typeof file.deletions === 'number' && Number.isFinite(file.deletions)) deletions += file.deletions;
      const rel = normalizeRelativeFilePath(file.path);
      if (!rel) continue;
      const list = pathTouches.get(rel) ?? [];
      if (!list.some((entry) => entry.normalizedDirectory === target.normalizedDirectory)) {
        list.push({ normalizedDirectory: target.normalizedDirectory, memberNames: target.memberNames });
        pathTouches.set(rel, list);
      }
    }
    for (const memberId of target.memberIds) {
      byMember[memberId] = {
        memberId,
        directory: target.directory,
        branch: changes?.branch ?? null,
        available: Boolean(changes?.available),
        changedFiles: files.length,
        additions,
        deletions,
      };
    }
    return { target, changes, files };
  });

  const conflictPaths = [...pathTouches.entries()]
    .filter(([, touches]) => touches.length >= 2)
    .map(([path]) => path)
    .sort((a, b) => a.localeCompare(b));
  const conflictSet = new Set(conflictPaths);

  const memberFilter = options.memberId?.trim() || null;
  const files: TeamAggregatedFileChange[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const { target, changes, files: dirFiles } of snapshots) {
    if (memberFilter && !target.memberIds.includes(memberFilter)) continue;
    for (const file of dirFiles) {
      const rel = normalizeRelativeFilePath(file.path);
      const additions = typeof file.additions === 'number' && Number.isFinite(file.additions) ? file.additions : 0;
      const deletions = typeof file.deletions === 'number' && Number.isFinite(file.deletions) ? file.deletions : 0;
      const touches = pathTouches.get(rel) ?? [];
      const crossWorktreeConflict = conflictSet.has(rel);
      const conflictingMemberNames = crossWorktreeConflict
        ? [...new Set(
            touches
              .filter((entry) => entry.normalizedDirectory !== target.normalizedDirectory)
              .flatMap((entry) => entry.memberNames),
          )]
        : [];

      files.push({
        key: `${target.normalizedDirectory}::${rel}`,
        path: rel,
        oldPath: file.oldPath,
        status: file.status,
        staged: file.staged,
        unstaged: file.unstaged,
        additions,
        deletions,
        directory: target.directory,
        branch: changes?.branch ?? null,
        sharedDirectory: target.shared,
        memberIds: target.memberIds,
        memberNames: target.memberNames,
        crossWorktreeConflict,
        conflictingMemberNames,
      });
      totalAdditions += additions;
      totalDeletions += deletions;
    }
  }

  files.sort((a, b) => {
    if (a.crossWorktreeConflict !== b.crossWorktreeConflict) return a.crossWorktreeConflict ? -1 : 1;
    const byPath = a.path.localeCompare(b.path);
    if (byPath !== 0) return byPath;
    return a.directory.localeCompare(b.directory);
  });

  return {
    targets,
    files,
    conflictPaths,
    byMember,
    totalFiles: files.length,
    totalAdditions,
    totalDeletions,
  };
}

/**
 * Picks the best directory target for external diff review (Twiglane): prefers a directory that
 * actually has changed files (choosing the one with the most changes on ties/multi-worktree),
 * falling back to the first known target only when no directory currently has edits (R4).
 */
export function selectPreferredChangeTarget(
  aggregated: Pick<TeamAggregatedChanges, 'targets' | 'files'>,
): TeamMemberDirectoryTarget | null {
  if (!aggregated.targets.length) return null;
  if (!aggregated.files.length) return aggregated.targets[0];
  const counts = new Map<string, number>();
  for (const file of aggregated.files) {
    counts.set(file.directory, (counts.get(file.directory) ?? 0) + 1);
  }
  let best: TeamMemberDirectoryTarget | null = null;
  let bestCount = 0;
  for (const target of aggregated.targets) {
    const count = counts.get(target.directory) ?? 0;
    if (count > bestCount) {
      best = target;
      bestCount = count;
    }
  }
  return best ?? aggregated.targets[0];
}

export type DirectoryChangesRuntime = {
  mounted: boolean;
  inFlight: number;
  seen: Map<string, string>;
};

export function createDirectoryChangesRuntime(): DirectoryChangesRuntime {
  return {
    mounted: true,
    inFlight: 0,
    seen: new Map(),
  };
}

/**
 * Synchronizes on-demand Git directory change fetches against a component-lived runtime.
 * Never cancels in-flight loading decrements on effect re-runs: only `runtime.mounted` gates
 * post-unmount state writes, while `runtime.seen.get(directory) === stamp` filters stale responses.
 */
export function syncDirectoryChangeEntries(
  runtime: DirectoryChangesRuntime,
  entries: ReadonlyArray<readonly [directory: string, sig: string, rev: number]>,
  reader: (directory: string) => Promise<AcpWorktreeChanges | null>,
  callbacks: {
    onLoadingChange: (inFlight: number) => void;
    onDirectoryResult: (directory: string, value: AcpWorktreeChanges | null) => void;
  },
): Promise<void>[] {
  const activeDirs = new Set(entries.map(([dir]) => dir));
  for (const key of [...runtime.seen.keys()]) {
    if (!activeDirs.has(key)) runtime.seen.delete(key);
  }
  const pending: Promise<void>[] = [];
  for (const [directory, sig, rev] of entries) {
    const stamp = `${sig}#${rev}`;
    if (runtime.seen.get(directory) === stamp) continue;
    runtime.seen.set(directory, stamp);
    runtime.inFlight += 1;
    callbacks.onLoadingChange(runtime.inFlight);
    let request: Promise<AcpWorktreeChanges | null>;
    try {
      request = Promise.resolve(reader(directory));
    } catch {
      request = Promise.resolve(null);
    }
    const settled = request
      .catch(() => null)
      .then((value) => {
        if (!runtime.mounted) return;
        if (runtime.seen.get(directory) === stamp) {
          callbacks.onDirectoryResult(directory, value);
        }
      })
      .finally(() => {
        runtime.inFlight = Math.max(0, runtime.inFlight - 1);
        if (runtime.mounted) callbacks.onLoadingChange(runtime.inFlight);
      });
    pending.push(settled);
  }
  return pending;
}

import type {
  MailboxKind, TaskReference, TaskStatus, TeamActivityItem, TeamBoardQuery, TeamOverview, TeamRecord, TeamTaskRow,
} from '../../../types/team';
import type { GraphPlace } from '../graph/graphModel';
import type { TaskEditorState } from '../TeamTaskEditor';

export type TeamPanel = 'activity' | 'members' | 'usage';
export type TeamMainTab = 'tasks' | 'graph' | 'activity' | 'members';
export type TeamDrawerKind = 'goal' | 'usage';
export type FinishedStatus = Extract<TaskStatus, 'completed' | 'cancelled'>;

/** Everything of one team's page that has to be there again after a look at a session. */
export type TeamViewState = {
  /** Active top-level workspace tab. Null falls back to the remembered task layout (`tasks` or `graph`). */
  tab: TeamMainTab | null;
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
  /** One draft per task, `new` for one that does not exist yet. */
  drafts: Readonly<Record<string, TaskEditorState>>;
  editing: string | null;
  mail: {
    /** The recipient of a message that names nobody. */
    to: string;
    /** Who was chosen for the names in the text; other names ask again. */
    mention: { to: string; key: string } | null;
    subject: string; body: string; inboxOnly: boolean; task: TaskReference | null; optionsOpen: boolean;
  };
};

export const BROADCAST = '__broadcast__';
export const EMPTY_MAIL: TeamViewState['mail'] = { to: BROADCAST, mention: null, subject: '', body: '', inboxOnly: false, task: null, optionsOpen: false };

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

export function changeTeamView(memory: TeamViewMemory, state: Partial<TeamViewState>, action?: Partial<TeamAction>) {
  memory.state = { ...memory.state, ...state };
  if (action) memory.action = { ...memory.action, ...action };
  for (const listener of memory.listeners) listener();
}

/** Clears what was sent, and only that: words typed meanwhile are the next message. */
export function clearSentMail(mail: TeamViewState['mail'], sent: TeamViewState['mail']): TeamViewState['mail'] {
  return {
    to: mail.to,
    mention: mail.mention === sent.mention ? null : mail.mention,
    subject: mail.subject === sent.subject ? '' : mail.subject,
    body: mail.body.startsWith(sent.body) ? mail.body.slice(sent.body.length).trimStart() : mail.body,
    inboxOnly: mail.inboxOnly === sent.inboxOnly ? false : mail.inboxOnly,
    task: mail.task === sent.task ? null : mail.task,
    optionsOpen: mail !== sent && mail.optionsOpen,
  };
}

export function newTeamViewMemory(): TeamViewMemory {
  return {
    state: {
      tab: null, drawer: null, taskId: null, panel: 'activity', panelOpen: false, search: '', status: null, memberId: null, dependsOn: null, filterPage: 0,
      filtersOpen: false, finished: null, taskPages: 1, feedMember: null, feedPages: 1, openMessages: [], drafts: {}, editing: null,
      mail: EMPTY_MAIL,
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

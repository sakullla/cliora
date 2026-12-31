import type {
  MailboxKind, TaskReference, TaskStatus, TeamActivityItem, TeamBoardQuery, TeamOverview, TeamRecord, TeamTaskRow,
} from '../../../types/team';
import type { TaskEditorState } from '../TeamTaskEditor';

export type TeamPanel = 'activity' | 'members' | 'usage';
export type FinishedStatus = Extract<TaskStatus, 'completed' | 'cancelled'>;

/** Everything of one team's page that has to be there again after a look at a session. */
export type TeamViewState = {
  taskId: string | null;
  panel: TeamPanel;
  /** Only read where the panel lies over the list instead of beside it. */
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
  mail: { to: string; subject: string; body: string; inboxOnly: boolean; task: TaskReference | null; optionsOpen: boolean };
};

export const BROADCAST = '__broadcast__';
export const EMPTY_MAIL: TeamViewState['mail'] = { to: BROADCAST, subject: '', body: '', inboxOnly: false, task: null, optionsOpen: false };

/** Lives in the workbench until the app closes. `scroll` changes with every wheel turn, so it is no React state. */
export type TeamViewMemory = { state: TeamViewState; scroll: Record<string, number> };

export function newTeamViewMemory(): TeamViewMemory {
  return {
    state: {
      taskId: null, panel: 'activity', panelOpen: false, search: '', status: null, memberId: null, dependsOn: null, filterPage: 0,
      filtersOpen: false, finished: null, taskPages: 1, feedMember: null, feedPages: 1, openMessages: [], drafts: {}, editing: null,
      mail: EMPTY_MAIL,
    },
    scroll: {},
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

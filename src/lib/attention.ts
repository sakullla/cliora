import type { TaskState } from '../features/sessions/sessionTaskState';
import type { AttentionReason, AttentionSession, AttentionSnapshot } from '../types/attention';

/**
 * One session as the attention projection sees it. Inputs are display facts
 * only: no prompt, transcript, path body or secret may enter this type.
 */
export type AttentionRow = {
  id: string;
  targetId?: string | null;
  toolId: string;
  toolName: string;
  title: string;
  place: string;
  running: boolean;
  task: TaskState;
  /** A person is asked to approve or to answer; null when the evidence cannot say. */
  attentionKind?: 'approval' | 'question' | null;
  /** A failure the user has not looked at yet. */
  unread: boolean;
};

export type AttentionProjection = {
  snapshot: AttentionSnapshot;
  /** When each currently attention-needing session entered that state. */
  since: Record<string, number>;
};

export const MAX_ATTENTION_SESSIONS = 64;

export function attentionReasonFor(row: AttentionRow): AttentionReason | null {
  if (row.task === 'needsYou') return row.attentionKind === 'question' ? 'answer' : 'approval';
  if (row.task === 'error' && row.unread) return 'failure';
  return null;
}

/** Number of sessions that should contribute to the desktop Dock badge. */
export function attentionBadgeCount(snapshot: AttentionSnapshot): number {
  let count = 0;
  for (const session of snapshot.sessions) {
    if (session.reason != null) count += 1;
  }
  return count;
}

/**
 * Runs and waiting sessions are sent; ended, idle and unknown rows are not.
 * `since` is stable while one attention event lasts, so the native dedup key
 * does not change when a title or a clock tick changes.
 */
export function buildAttentionSnapshot(
  rows: readonly AttentionRow[],
  previousSince: Readonly<Record<string, number>>,
  now: number,
): AttentionProjection {
  const since: Record<string, number> = {};
  const sessions: AttentionSession[] = [];
  for (const row of rows) {
    const reason = attentionReasonFor(row);
    if (!reason && !row.running) continue;
    if (reason) since[row.id] = previousSince[row.id] ?? now;
    sessions.push({
      sessionId: row.id,
      targetId: row.targetId ?? null,
      toolId: row.toolId,
      toolName: row.toolName,
      title: row.title,
      place: row.place,
      running: row.running,
      reason,
      sinceMs: reason ? since[row.id] : 0,
    });
    if (sessions.length >= MAX_ATTENTION_SESSIONS) break;
  }
  return { snapshot: { sessions }, since };
}

export type CompletionTransition = {
  id: string;
  targetId?: string | null;
  toolName: string;
  place: string;
  completedAtMs: number;
};

/**
 * A turn completed only when it was working in the previous sample and the
 * current interface is able to take input again. A waiting prompt, a broken
 * connection or a session still producing output is not a completion.
 */
export function completedTurns(
  rows: readonly Pick<AttentionRow, 'id' | 'targetId' | 'toolName' | 'place' | 'task' | 'running'>[],
  previousTasks: Readonly<Record<string, TaskState>>,
  inputReady: Readonly<Record<string, boolean>>,
  now: number,
): { events: CompletionTransition[]; tasks: Record<string, TaskState> } {
  const events: CompletionTransition[] = [];
  const tasks: Record<string, TaskState> = {};
  for (const row of rows) {
    tasks[row.id] = row.task;
    if (previousTasks[row.id] !== 'working') continue;
    if (!row.running || !inputReady[row.id]) continue;
    if (row.task !== 'unknown' && row.task !== 'readyReview') continue;
    events.push({
      id: row.id,
      targetId: row.targetId ?? null,
      toolName: row.toolName,
      place: row.place,
      completedAtMs: now,
    });
  }
  return { events, tasks };
}

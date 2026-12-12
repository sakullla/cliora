import type {
  AcpSessionSnapshot,
  AcpTimelineItem,
  AcpTurnReason,
} from '../../../types/acp';
import { pendingRequest, previewText, visibleMessageText } from './acpView.ts';
import { extractChangedFiles, summarizeChangedFiles } from './changedFilesModel.ts';

export type TurnOutlineStatus = 'running' | 'waiting' | 'failed' | 'cancelled' | 'done';

/** One conversation turn summarized for the Inspector outline (ADR-7). */
export type TurnOutlineItem = {
  /** 1-based ordinal index in the conversation. */
  index: number;
  /** Protocol turnId (or the prompt's item id when it has none yet). */
  turnId: string;
  /** Timeline item id of the user prompt: where a click scrolls to. */
  itemId: string;
  /** Single-line readable summary of the user prompt. */
  prompt: string;
  /** Number of attachments sent on the prompt. */
  attachmentCount: number;
  status: TurnOutlineStatus;
  /** Distinct files touched in this turn (including nested subagent tools). */
  changedFilesCount: number;
  addedLines: number;
  removedLines: number;
  /** Timeline item ids that belong to this turn, prompt first. */
  itemIds: string[];
};

/**
 * How a turn is brought into view: the prompt at the top of the log, without moving
 * focus. The outline, bookmark jumps and Alt+↑/↓ share it, so every way of stepping
 * between turns lands in the same place and pins the same active turn.
 */
export const TURN_SCROLL_OPTIONS = Object.freeze({ focus: false, align: 'start' as const });

const FAILED_TURN_REASONS: ReadonlySet<AcpTurnReason | ''> = new Set([
  'failed',
  'disconnected',
  'refusal',
  'limit',
]);

function isMainUserPrompt(item: AcpTimelineItem): item is Extract<AcpTimelineItem, { kind: 'message' }> {
  return item.kind === 'message' && item.role === 'user' && (item.subagent ?? null) === null;
}

function summarizePromptText(
  message: Extract<AcpTimelineItem, { kind: 'message' }>,
): { prompt: string; attachmentCount: number } {
  const attachments = message.attachments ?? [];
  const raw = visibleMessageText(message);
  const firstMeaningfulLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  const cleaned = previewText(firstMeaningfulLine || raw);
  if (cleaned) return { prompt: cleaned, attachmentCount: attachments.length };
  if (attachments.length > 0) {
    return {
      prompt: attachments.map((item) => item.name).filter(Boolean).slice(0, 2).join(', '),
      attachmentCount: attachments.length,
    };
  }
  return { prompt: '', attachmentCount: 0 };
}

type TurnBucket = {
  index: number;
  turnId: string;
  itemId: string;
  prompt: string;
  attachmentCount: number;
  items: AcpTimelineItem[];
  endReason: AcpTurnReason | '';
};

function resolveTurnStatus(
  bucket: TurnBucket,
  isLast: boolean,
  snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'lastTurnReason'>,
  pendingSet: ReadonlySet<string>,
): TurnOutlineStatus {
  if (bucket.endReason) {
    if (FAILED_TURN_REASONS.has(bucket.endReason)) return 'failed';
    if (bucket.endReason === 'cancelled') return 'cancelled';
    return 'done';
  }

  let hasPendingItem = false;
  let hasActiveTool = false;
  let hasFailedTool = false;
  let hasMainReply = false;

  for (const item of bucket.items) {
    const req = pendingRequest(item);
    if (req && pendingSet.has(req)) hasPendingItem = true;
    if (item.kind === 'tool') {
      if (item.status === 'pending' || item.status === 'in_progress') hasActiveTool = true;
      if (item.status === 'failed') hasFailedTool = true;
    } else if (item.kind === 'message' && item.role === 'agent' && (item.subagent ?? null) === null && item.text.trim()) {
      hasMainReply = true;
    }
  }

  if (isLast) {
    const live = snapshot.state !== 'closed' && snapshot.state !== 'failed';
    if (live && (hasPendingItem || snapshot.state === 'waiting_permission')) return 'waiting';
    if (snapshot.state === 'running' || snapshot.state === 'stopping' || (live && hasActiveTool)) return 'running';
    if (snapshot.state === 'failed') return 'failed';
    if (FAILED_TURN_REASONS.has(snapshot.lastTurnReason)) return 'failed';
    if (snapshot.lastTurnReason === 'cancelled') return 'cancelled';
    return 'done';
  }

  if (hasFailedTool && !hasMainReply) return 'failed';
  return 'done';
}

/**
 * The conversation's turns, one per main-conversation user prompt, each collecting
 * everything up to the next prompt. Activity before the first prompt belongs to no turn.
 */
export function extractTurnOutline(
  snapshot: Pick<AcpSessionSnapshot, 'timeline' | 'state' | 'pending' | 'lastTurnReason'>,
): TurnOutlineItem[] {
  const timeline = snapshot.timeline ?? [];
  const buckets: TurnBucket[] = [];
  let current: TurnBucket | null = null;

  for (const item of timeline) {
    if (isMainUserPrompt(item)) {
      const { prompt, attachmentCount } = summarizePromptText(item);
      current = {
        index: buckets.length + 1,
        turnId: item.turnId || item.id,
        itemId: item.id,
        prompt,
        attachmentCount,
        items: [item],
        endReason: '',
      };
      buckets.push(current);
      continue;
    }
    if (!current) continue;
    current.items.push(item);
    if (item.kind === 'turn') current.endReason = item.reason;
  }

  const pendingSet = new Set(snapshot.pending ?? []);
  return buckets.map((bucket, idx) => {
    const fileSummary = summarizeChangedFiles(extractChangedFiles(bucket.items));
    return {
      index: bucket.index,
      turnId: bucket.turnId,
      itemId: bucket.itemId,
      prompt: bucket.prompt,
      attachmentCount: bucket.attachmentCount,
      status: resolveTurnStatus(bucket, idx === buckets.length - 1, snapshot, pendingSet),
      changedFilesCount: fileSummary.files,
      addedLines: fileSummary.added,
      removedLines: fileSummary.removed,
      itemIds: bucket.items.map((item) => item.id),
    };
  });
}

/** A turn holding bookmarks, and the first bookmarked item in it (where a click goes). */
export type BookmarkedTurn = TurnOutlineItem & { bookmarkItemId: string; bookmarkCount: number };

/** The turns that hold at least one bookmarked message, in conversation order. */
export function bookmarkedTurns(
  turns: readonly TurnOutlineItem[],
  bookmarks: ReadonlySet<string>,
): BookmarkedTurn[] {
  if (!bookmarks.size) return [];
  const result: BookmarkedTurn[] = [];
  for (const turn of turns) {
    const marked = turn.itemIds.filter((id) => bookmarks.has(id));
    if (marked.length) result.push({ ...turn, bookmarkItemId: marked[0], bookmarkCount: marked.length });
  }
  return result;
}

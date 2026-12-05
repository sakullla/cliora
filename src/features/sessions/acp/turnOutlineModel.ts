import type {
  AcpSessionSnapshot,
  AcpTimelineItem,
  AcpTurnReason,
} from '../../../types/acp';
import { pendingRequest, previewText, visibleMessageText } from './acpView.ts';
import { extractChangedFiles, summarizeChangedFiles } from './changedFilesModel.ts';

export type TurnOutlineStatus = 'running' | 'waiting' | 'failed' | 'cancelled' | 'done';

/** One conversation turn summarized for the right-hand Inspector Turn Outline. */
export type TurnOutlineItem = {
  /** 1-based ordinal index in the conversation. */
  index: number;
  /** Protocol turnId (or fallback itemId when the prompt has no turnId yet). */
  turnId: string;
  /** Timeline item id of the user prompt message (target for onLocateItem). */
  itemId: string;
  /** Single-line readable summary of the user prompt. */
  prompt: string;
  /** Number of attachments sent on the prompt. */
  attachmentCount: number;
  /** Current or final status of the turn. */
  status: TurnOutlineStatus;
  /** Distinct files touched in this turn (including nested subagent tools). */
  changedFilesCount: number;
  /** Estimated added lines across this turn's changed files. */
  addedLines: number;
  /** Estimated removed lines across this turn's changed files. */
  removedLines: number;
  /** Tool calls plus thoughts recorded during this turn. */
  stepCount: number;
  /** Failed tool calls recorded during this turn. */
  failedSteps: number;
  /** Subagents announced during this turn. */
  subagentCount: number;
  /** Whether the main conversation produced a non-empty agent reply. */
  hasReply: boolean;
  /** Timeline item ids that belong to this turn, for viewport-to-turn highlighting. */
  itemIds: string[];
};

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
 * Extracts a structured per-turn outline from an ACP snapshot's timeline.
 * Each turn starts at a main-conversation user message (`role === 'user'` and `subagent == null`)
 * and collects all subsequent timeline activity until the next user prompt.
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
    if (item.kind === 'turn') {
      current.endReason = item.reason;
    }
  }

  const pendingSet = new Set(snapshot.pending ?? []);

  return buckets.map((bucket, idx) => {
    const isLast = idx === buckets.length - 1;
    const changedFiles = extractChangedFiles(bucket.items);
    const fileSummary = summarizeChangedFiles(changedFiles);
    let stepCount = 0;
    let failedSteps = 0;
    let subagentCount = 0;
    let hasReply = false;
    const itemIds: string[] = [];

    for (const item of bucket.items) {
      itemIds.push(item.id);
      if (item.kind === 'tool') {
        stepCount += 1;
        if (item.status === 'failed') failedSteps += 1;
      } else if (item.kind === 'message') {
        if (item.role === 'thought') stepCount += 1;
        else if (item.role === 'agent' && (item.subagent ?? null) === null && item.text.trim()) {
          hasReply = true;
        }
      } else if (item.kind === 'subagent') {
        subagentCount += 1;
      }
    }

    return {
      index: bucket.index,
      turnId: bucket.turnId,
      itemId: bucket.itemId,
      prompt: bucket.prompt,
      attachmentCount: bucket.attachmentCount,
      status: resolveTurnStatus(bucket, isLast, snapshot, pendingSet),
      changedFilesCount: fileSummary.files,
      addedLines: fileSummary.added,
      removedLines: fileSummary.removed,
      stepCount,
      failedSteps,
      subagentCount,
      hasReply,
      itemIds,
    };
  });
}

/**
 * Resolves which turn in the outline corresponds to the currently visible/active timeline item
 * or explicit turnId. Returns the matching turn's `itemId` (stable unique key) or null.
 */
export function resolveActiveTurnItemId(
  turns: readonly TurnOutlineItem[],
  activeItemId?: string | null,
  activeTurnId?: string | null,
): string | null {
  if (!turns.length) return null;
  if (activeItemId) {
    const direct = turns.find((turn) => turn.itemId === activeItemId || turn.itemIds.includes(activeItemId));
    if (direct) return direct.itemId;
  }
  if (activeTurnId) {
    const byTurn = turns.find((turn) => turn.turnId === activeTurnId);
    if (byTurn) return byTurn.itemId;
  }
  return null;
}

/**
 * Returns the timeline slice belonging to the most recent turn (from the last main user prompt
 * through the end of the timeline), or the full timeline when no user prompt exists yet.
 */
export function latestTurnTimelineSlice(timeline: readonly AcpTimelineItem[]): {
  turnId: string | null;
  items: AcpTimelineItem[];
} {
  let lastUserIndex = -1;
  let lastTurnId: string | null = null;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (isMainUserPrompt(item)) {
      lastUserIndex = index;
      lastTurnId = item.turnId || item.id;
      break;
    }
  }
  if (lastUserIndex < 0) return { turnId: null, items: [] };
  return { turnId: lastTurnId, items: timeline.slice(lastUserIndex) };
}

import { forwardRef, lazy, memo, startTransition, Suspense, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { defaultRangeExtractor, observeElementOffset, observeElementRect, useVirtualizer, type Range, type VirtualItem } from '@tanstack/react-virtual';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { writeClipboard } from '../../../lib/clipboard';
import { displayPath } from '../../../lib/paths';
import { isEditableTarget } from '../../../lib/shortcut';
import type { AcpCompaction, AcpMediaRecord, AcpMessage as AcpMessageItem, AcpSessionSnapshot, AcpSubagentHistory, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable, acpHasTopLevelTimelinePlan, acpIsLive, acpNeedsLogin, acpTurnKey, streamingMessageId } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpAutoApproval } from './AcpAutoApproval';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDiffDrawer } from './AcpDiffDrawer';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { unfinishedTurnEnd } from './AcpEndedBar';
import { AcpAgentMark, AcpMessage } from './AcpMessage';
import { AcpPlan } from './AcpPlan';
import { AcpProcess } from './AcpProcess';
import { AcpStartupGroup } from './AcpStartupGroup';
import { AcpSubagentCard } from './AcpSubagentCard';
import { AcpToolCard } from './AcpToolCard';
import { AcpToolGroup } from './AcpToolGroup';
import { AcpSessionContext, AcpToolContext } from './acpImageCache';
import { carriesInboundImage } from './acpMediaModel';
import { onBeforeAcpDetailChange } from './acpDetailContext';
import { readTimelineAnchor, readTimelineSizes, TIMELINE_SIZES_LIMIT, TimelineFollowContext, ViewMemoryEpochContext, writeTimelineAnchor, writeTimelineSizes, type AcpTimelineRowState, type TimelineAnchor } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import { acpRegenerateTarget, acpRetryTarget, type AcpRegenerateTarget, type AcpRetryTarget } from './acpSummary';
import type { AcpMessageEdit } from './AcpMessage';
import {
  beginFollowBurst,
  clearFollowBurst,
  createFollowBurstState,
  elicitationDecisionKey,
  elicitationResolvedSummary,
  elicitationResolvedTitleKey,
  evaluateConvergenceStep,
  evaluateScrollFollowTransition,
  isFollowBurstActive,
  pendingApprovalItems,
  previewText,
  recordFollowWrite,
  settleFollowBurst,
  shouldIgnoreJumpInertia,
  visibleControls,
  type FollowBurstState,
} from './acpView';
import { TURN_SCROLL_OPTIONS } from './turnOutlineModel';

export { acpRetryTarget, type AcpRetryTarget };
import type { ChangedFileEntry } from './changedFilesModel';
import { agentHeadIds, createSegmentBuilder, isAutoApprovalCode, groupIdByItem, locateTimelineAnchor, processRichEntries, segmentFirstItemId, segmentKey, segmentOptions, type ProcessActivity, type TimelineSegment } from './timelineModel';
import styles from './acp.module.css';

const MarkdownView = lazy(() => import('../../../components/MarkdownView').then((module) => ({ default: memo(module.default) })));

/** How close to the bottom a reader may be and still follow new output. */
const FOLLOW_SLACK = 24;
/** How long the transient locate outline stays visible on a jumped-to item. */
const LOCATE_HIGHLIGHT_MS = 1400;
/**
 * Up to this many segments every one of them is rendered (R13). A short conversation
 * costs little to render whole, and it keeps everything in the DOM and in the
 * accessibility tree; beyond it only the segments near the viewport (plus OVERSCAN on
 * each side) are rendered, so a conversation of thousands of entries keeps a constant
 * DOM. Below the limit the DOM grows with the conversation, above it it does not.
 */
export const FULL_RENDER_MAX_SEGMENTS = 80;
/**
 * A short conversation is rendered whole, but not in the frame that shows it: a switch
 * renders the segments near the viewport first and paints, then the rest joins this many
 * segments per idle slice. Mounting dozens of long Markdown replies at once is what made
 * switching to a conversation stall for hundreds of milliseconds.
 */
const FULL_RENDER_STEP = 8;
/** Nothing of a short conversation outside the viewport window is rendered yet. */
const FULL_RENDER_NONE = Number.MAX_SAFE_INTEGER;
/** Segments rendered beyond each edge of the viewport. */
const OVERSCAN = 6;
/** How many frames a locate or find waits for its target to be rendered. */
const REVEAL_FRAMES = 90;
/** Numbers each mounted timeline. A message remembers the reveal it applied for the
 *  session, and a timeline mounted again restarts its counters: the scope keeps a new
 *  reveal from matching one an earlier mount applied. */
let revealScopes = 0;
/** How many frames a jump or visibility restore re-checks virtualized row heights. */
const CONVERGE_FRAMES = 48;
/** How long an explicit jump-to-latest or tab-switch restore guards against stale scroll events. */
const JUMP_PIN_MS = 700;
/** Brief window after a programmatic follow-bottom write so async pre-write scroll events cannot break follow. */
const FOLLOW_WRITE_GRACE_MS = 120;
/** Window right after jumpToLatest during which residual trackpad inertia ticks are ignored. */
const JUMP_INERTIA_GRACE_MS = 300;
/** Maximum upward wheel delta (px) treated as residual trackpad inertia during JUMP_INERTIA_GRACE_MS. */
const JUMP_INERTIA_THRESHOLD = 12;
/** Frames a detail-view switch keeps the reading position while rows re-measure (ADR-4). */
const DETAIL_SETTLE_FRAMES = 40;
/** Frames a detail-view switch keeps the reading position while rows re-measure (ADR-5). */
/** How long a wheel, touch or key scroll upward counts as the reader leaving the bottom. */
const USER_SCROLL_WINDOW_MS = 400;

export type AcpTimelineHandle = {
  /** Bring one item into view, briefly highlight it, and optionally focus its first answer button. */
  scrollToItem: (id: string, options?: { focus?: boolean; groupId?: string; align?: 'center' | 'start' }) => void;
  /** Jump straight to the latest output and resume auto-follow. */
  jumpToLatest: () => void;
  /** Step to the previous (-1) or next (+1) user turn relative to the current viewport position. Returns true when a turn jump occurred. */
  jumpTurn: (delta: -1 | 1) => boolean;
};

/** How a compaction reports itself: a chunked summary says its state once. */
function compactionKey(status: AcpCompaction['status']): string {
  switch (status) {
    case 'completed': return 'sessions.acpCompactionDone';
    case 'failed': return 'sessions.acpCompactionFailed';
    case 'cancelled': return 'sessions.acpCompactionCancelled';
    case 'unknown': return 'sessions.acpCompactionUnknown';
    default: return 'sessions.acpCompactionRunning';
  }
}

function renderRuns(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

/**
 * Checks whether an inner scrollable container inside `boundary` can still consume a
 * vertical wheel gesture in `deltaY`'s direction (R3). Prevents scrolling up inside a
 * code block, diff, or terminal output from falsely dropping timeline auto-follow.
 */
function innerCanScrollInDirection(target: EventTarget | null, boundary: HTMLElement, deltaY: number): boolean {
  if (!deltaY) return false;
  let node: Element | null = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement && node.scrollHeight - node.clientHeight >= 1) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') {
        if (deltaY < 0 && node.scrollTop > 0) return true;
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function findItemNode(container: HTMLElement, id: string): HTMLElement | null {
  return [...container.querySelectorAll<HTMLElement>('[data-item-id]')].find((element) => element.dataset.itemId === id) ?? null;
}

/** What the reader is looking at: the first row reaching into the log's viewport and the
 *  first item of it that does, each with its distance from the log's top edge. */
type ReadingAnchor = { rowKey: string | null; rowTop: number; rowHeight: number; itemId: string | null; itemTop: number };

function readingAnchor(log: HTMLElement): ReadingAnchor | null {
  const top = log.getBoundingClientRect().top;
  for (const row of log.querySelectorAll<HTMLElement>('[data-acp-row]')) {
    const rowRect = row.getBoundingClientRect();
    if (rowRect.bottom <= top + 1) continue;
    let item: HTMLElement | null = null;
    for (const node of row.querySelectorAll<HTMLElement>('[data-item-id]:not([aria-hidden="true"])')) {
      const rect = node.getBoundingClientRect();
      // A screen-reader-only mark (a normal turn end) is no place on the page.
      if (rect.height > 1 && rect.bottom > top + 1) {
        item = node;
        break;
      }
    }
    return {
      rowKey: row.dataset.acpRow ?? null,
      rowTop: rowRect.top - top,
      rowHeight: rowRect.height,
      itemId: item?.dataset.itemId ?? null,
      itemTop: item ? item.getBoundingClientRect().top - top : 0,
    };
  }
  return null;
}

/** How far the anchor moved from where the reader saw it: the item if it is still drawn,
 *  else its row (an item folded away with its process). Null when neither is rendered. */
function readingAnchorDrift(log: HTMLElement, anchor: ReadingAnchor): number | null {
  const top = log.getBoundingClientRect().top;
  const item = anchor.itemId ? findItemNode(log, anchor.itemId) : null;
  const itemRect = item?.getBoundingClientRect();
  if (itemRect && itemRect.height > 1) return itemRect.top - top - anchor.itemTop;
  const row = anchor.rowKey ? log.querySelector<HTMLElement>(`[data-acp-row="${CSS.escape(anchor.rowKey)}"]`) : null;
  if (!row) return null;
  const rowRect = row.getBoundingClientRect();
  // A row that folded to less than what reached above the edge would leave the view
  // altogether: it comes to the top instead, so the fold the reader was in stays there.
  const wanted = rowRect.height < anchor.rowHeight - 1 && rowRect.height + anchor.rowTop < 24 ? 0 : anchor.rowTop;
  return rowRect.top - top - wanted;
}

// A sliver at an edge is easy to miss, so a waiting card counts as in sight only when its
// decision buttons are wholly shown or at least half of it (or half the log, when the card
// is taller than that) is within the log box (R3).
function pendingCardInSight(node: HTMLElement, box: DOMRect): boolean {
  const rect = node.getBoundingClientRect();
  if (rect.height <= 0) return false;
  const shown = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
  if (shown <= 0) return false;
  if (shown >= Math.min(rect.height, box.height) / 2) return true;
  const card = node.matches('[data-card]') ? node : node.querySelector<HTMLElement>('[data-card]');
  const action = (card ?? node).querySelector<HTMLElement>('button');
  if (!action) return false;
  const actionRect = action.getBoundingClientRect();
  return actionRect.height > 0 && actionRect.top >= box.top && actionRect.bottom <= box.bottom;
}

function focusItemAction(item: HTMLElement) {
  const card = item.matches('[data-card]') ? item : item.querySelector<HTMLElement>('[data-card]');
  (card ?? item).querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
}

const estimates = new WeakMap<TimelineSegment, number>();

/** The row gap and top margin the stylesheet gave the last timeline measured. A view
 *  that mounts again (an ended conversation selected again) places its rows and its
 *  saved reading position with them from the first commit, not with a default that its
 *  first layout pass corrects only after the position was restored (R4). */
let knownMetrics = { gap: 12, margin: 8 };

/** A first guess at a segment's height before it is measured; measuring corrects it.
 *  Kept per segment object, so an unchanged segment is never estimated twice. */
function estimateSegment(segment: TimelineSegment): number {
  let estimate = estimates.get(segment);
  if (estimate === undefined) estimates.set(segment, estimate = guessSegment(segment));
  return estimate;
}

function guessSegment(segment: TimelineSegment): number {
  switch (segment.kind) {
    case 'startup': return 32;
    case 'toolGroup': return 36;
    case 'subagent': return 44;
    case 'process': {
      if (!segment.interrupted) return 38;
      return 64 + 28 * Math.min(processRichEntries(segment).length, 9);
    }
    default: break;
  }
  const item = segment.item;
  switch (item.kind) {
    case 'message': {
      if (item.role === 'thought' || item.role === 'session') return 34;
      return Math.min(3000, (item.role === 'user' ? 40 : 34) + 22 * Math.ceil(item.text.length / 60));
    }
    case 'tool': return item.permission ? 160 : 38;
    case 'access':
    case 'elicitation': return 140;
    case 'turn': return item.reason === 'end_turn' ? 1 : 24;
    default: return 32;
  }
}

type AcpNoticeItem = Extract<AcpTimelineItem, { kind: 'notice' }>;

/** Strip redundant host prefix ("agent 未能完成本轮：") when shown inside the unified failed-turn card. */
function cleanFailedTurnDetail(text: string): string {
  return text.replace(/^(?:agent\s*未能完成本轮[：:]\s*|The agent could not finish this turn:\s*)/i, '').trim() || text;
}

/**
 * Pair each `turn { reason: 'failed' }` with its companion `prompt_failed` notice
 * (in either `[notice, turn]` v1 order or `[turn, notice]` v2 order) so a failed turn
 * renders as one cohesive error card instead of two stacked redundant red banners.
 */
function mergeFailedTurnNotices(rawSegments: readonly TimelineSegment[]): {
  segments: TimelineSegment[];
  noticeByTurnItemId: Map<string, AcpNoticeItem>;
  turnKeyByNoticeId: Map<string, string>;
} {
  const noticeByTurnItemId = new Map<string, AcpNoticeItem>();
  const turnKeyByNoticeId = new Map<string, string>();
  const absorbed = new Set<string>();
  const turnNoticeByTurnId = new Map<string, AcpNoticeItem>();

  for (const segment of rawSegments) {
    if (segment.kind === 'item' && segment.item.kind === 'notice' && segment.item.code === 'prompt_failed' && segment.item.turnId) {
      turnNoticeByTurnId.set(segment.item.turnId, segment.item);
    }
  }

  for (let index = 0; index < rawSegments.length; index += 1) {
    const segment = rawSegments[index];
    if (segment.kind !== 'item' || segment.item.kind !== 'turn') continue;
    if (segment.item.reason === 'disconnected') {
      // The host's own error line right before a lost connection ("the agent process
      // exited…") is the reason for it: one card says both instead of two red banners.
      const turnItem = segment.item;
      const previous = rawSegments[index - 1];
      if (
        previous?.kind === 'item'
        && previous.item.kind === 'notice'
        && previous.item.level === 'error'
        && previous.item.code !== 'trimmed'
        && (!previous.item.turnId || !turnItem.turnId || previous.item.turnId === turnItem.turnId)
        && !absorbed.has(previous.item.id)
      ) {
        absorbed.add(previous.item.id);
        noticeByTurnItemId.set(turnItem.id, previous.item);
        turnKeyByNoticeId.set(previous.item.id, turnItem.id);
      }
      continue;
    }
    if (segment.item.reason !== 'failed') continue;
    const turnItem = segment.item;
    let paired: AcpNoticeItem | undefined = turnItem.turnId ? turnNoticeByTurnId.get(turnItem.turnId) : undefined;
    if (paired && absorbed.has(paired.id)) paired = undefined;
    if (!paired) {
      // Fallback for ACP v2 snapshots where `prompt_failed` arrived after `self.turn` cleared (empty turnId).
      for (const offset of [-1, 1]) {
        const neighbor = rawSegments[index + offset];
        if (
          neighbor?.kind === 'item'
          && neighbor.item.kind === 'notice'
          && neighbor.item.code === 'prompt_failed'
          && !neighbor.item.turnId
          && !absorbed.has(neighbor.item.id)
        ) {
          paired = neighbor.item;
          break;
        }
      }
    }
    if (paired) {
      absorbed.add(paired.id);
      noticeByTurnItemId.set(turnItem.id, paired);
      turnKeyByNoticeId.set(paired.id, turnItem.id);
    }
  }

  if (absorbed.size === 0) {
    return { segments: rawSegments as TimelineSegment[], noticeByTurnItemId, turnKeyByNoticeId };
  }
  const segments = rawSegments.filter((segment) => !(segment.kind === 'item' && absorbed.has(segment.item.id)));
  return { segments, noticeByTurnItemId, turnKeyByNoticeId };
}

/** The callbacks the rows get. They keep one identity for the life of the view, so a
 *  row does not render again because its parent did. */
type RowHandlers = {
  onAnswer: (requestId: string, optionId: string | null) => void;
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  /** Stops one work item the object itself published `cancel` for (v2). */
  onCancelWorkItem: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal: (url: string) => Promise<void>;
  onOpenDiff: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  /** Answers one url request: accept (open the page), decline or cancel. */
  onRespondUrlElicitation: (requestId: string, action: ElicitationAction) => Promise<void>;
  /** Tries opening an accepted url request again after the browser refused it. */
  onOpenUrlElicitation: (elicitationId: string) => Promise<void>;
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  onReuseMessage: (text: string) => void;
  onBranchMessage: (message: AcpMessageItem) => void;
  onEditResend: (message: AcpMessageItem) => void;
  onEditSubmit: (message: AcpMessageItem, text: string) => void;
  onEditCancel: () => void;
  onQuoteMessage: (text: string) => void;
  onOpenSideChat?: (context: { messageId?: string | null; snippet?: string | null; snippetLabel?: string | null }) => void;
  /** Sends the prompt of the last turn again (R9). */
  onRetryTurn: (target: AcpRetryTarget) => void;
  /** Generates the last normally ended turn again on a fork at its prompt (ADR-4). */
  onRegenerateTurn: (target: AcpRegenerateTarget) => void;
  /** Brings one item into view and highlights it: a work-process summary jump (R18). */
  onLocateItem: (id: string) => void;
  /** Focuses and expands the bottom Action Dock on a specific pending requestId. */
  onFocusActionDock?: (requestId: string) => void;
};

type SegmentRowProps = {
  segment: TimelineSegment;
  /** Set on the segment of a retryable last turn while a prompt can be sent. */
  retry?: AcpRetryTarget | null;
  /** Set on the segment of the last normally ended turn while it can be generated again. */
  regenerate?: AcpRegenerateTarget | null;
  /** Set on the segment of the user message being edited in place. */
  editing?: AcpMessageEdit | null;
  /** Companion `prompt_failed` notice merged into a failed turn card, when present. */
  pairedNotice?: AcpNoticeItem;
  /** This is the unfinished last turn of a conversation that has ended: the ended bar
   *  says why (D14), so the row is only a quiet mark. */
  endedTurn?: boolean;
  /** The agent's name opens the round here. */
  head: boolean;
  toolName: string;
  /** The conversation as far as rows read it: state, pending requests, terminals, directory. */
  snapshot: AcpTimelineRowState;
  busyKey: string;
  handlers: RowHandlers;
  canOpenPath: boolean;
  canOpenExternal: boolean;
  resolveImage?: (src: string) => string | null;
  canReuse: boolean;
  canBranch: boolean;
  branchDisabled: boolean;
  branchTitle?: string;
  /** The conversation can fork, so a prompt the agent named offers edit and resend. */
  editResend: boolean;
  editResendTitle?: string;
  dockedAskUser: boolean;
  dockedApprovals: boolean;
  canFocusActionDock: boolean;
  renderMarkdown: boolean;
  /** The item streaming now, when this segment holds it. */
  streamingId: string | null;
  /** The find match and the located item, when this segment holds them. */
  activeFindItemId: string | null;
  locatedId: string | null;
  locateNonce: number;
  findRevealRevision: number;
  /** This timeline mount, so the reveal identity is unique within the session. */
  revealScope: number;
  /** Find or locate targets something folded inside this segment. */
  forced: boolean;
  searchQuery: string;
  searchCase: boolean;
};

/**
 * A message is handed the media records when it can show a picture: the person's own
 * when it carried attachments OR has bound media records from replay/restore (R9), and
 * an agent reply when the host bound an inbound picture to it (R12/R25).
 */
const showsImages = (item: AcpTimelineItem, media: readonly AcpMediaRecord[]) => item.kind === 'message'
  && (item.role === 'user'
    ? !!item.attachments?.some((attachment) => attachment.type === 'image')
      || media.some((record) => record.kind === 'image' && record.messageId === item.id)
    : carriesInboundImage(media, item.id)
      || (media.some((record) => record.kind === 'image')
        && (item.text.includes('cliora-media:') || item.text.includes('media:'))));

/**
 * One segment of the timeline, with the agent's name above it when it opens a round
 * (an agent reply carries the name itself). Memoized: it renders again only when its
 * segment object, its own find/locate/stream state or a shared setting changes.
 */
const SegmentRow = memo(function SegmentRow({
  segment,
  retry = null,
  regenerate = null,
  editing = null,
  pairedNotice,
  endedTurn = false,
  head,
  toolName,
  snapshot,
  busyKey,
  handlers,
  canOpenPath,
  canOpenExternal,
  resolveImage,
  canReuse,
  canBranch,
  branchDisabled,
  branchTitle,
  editResend,
  editResendTitle,
  dockedAskUser,
  dockedApprovals,
  canFocusActionDock,
  renderMarkdown,
  streamingId,
  activeFindItemId,
  locatedId,
  locateNonce,
  findRevealRevision,
  revealScope,
  forced,
  searchQuery,
  searchCase,
}: SegmentRowProps) {
  const { t } = useTranslation();
  const onOpenPath = canOpenPath ? handlers.onOpenPath : undefined;
  const onOpenExternal = canOpenExternal ? handlers.onOpenExternal : undefined;
  /** The find reveal this row shows, unique within the session; each view adds its locate. */
  const revealRevision = `${revealScope}:find:${findRevealRevision}`;

  function itemView(item: AcpTimelineItem) {
    const isFindActive = activeFindItemId === item.id;
    const isLocated = locatedId === item.id;
    switch (item.kind) {
      case 'message':
        return <AcpMessage
          message={item}
          renderMarkdown={renderMarkdown}
          toolName={toolName}
          head={item.role !== 'agent' || item.subagent != null || head}
          streaming={streamingId === item.id && item.role !== 'user'}
          canReuse={canReuse}
          onReuse={canReuse ? handlers.onReuseMessage : undefined}
          canBranch={canBranch}
          branchDisabled={branchDisabled}
          branchTitle={branchTitle}
          onBranch={canBranch ? handlers.onBranchMessage : undefined}
          editResend={editResend}
          editResendTitle={editResendTitle}
          onEditResend={editResend ? handlers.onEditResend : undefined}
          editing={editing}
          onEditSubmit={handlers.onEditSubmit}
          onEditCancel={handlers.onEditCancel}
          onQuote={canReuse ? handlers.onQuoteMessage : undefined}
          onSideChat={handlers.onOpenSideChat}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          resolveImage={resolveImage}
          forceOpen={isFindActive || isLocated}
          forceOpenRevision={`${revealRevision}:locate:${isLocated ? locateNonce : 0}`}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={isFindActive}
          located={isLocated}
          media={showsImages(item, snapshot.media) ? snapshot.media : undefined}
        />;
      case 'tool': {
        const request = item.permission;
        const answerable = !!request && acpCardAnswerable(snapshot, request.requestId);
        if (dockedAskUser && answerable && request.userQuestion) {
          // A quiet line that keeps the question's place: the dock below is where it is
          // answered, so this neither repeats the wait nor offers a second way in (R3).
          return <p
            className={`${styles.turn} ${styles.askAnchor}`}
            data-item-id={item.id}
            data-acp-ask-anchor={request.requestId}
            data-find-hit={isFindActive ? 'active' : undefined}
            data-located={isLocated || undefined}
          >
            <Icon name="user" size={12} className={styles.dockReceiptIcon} />
            <span className={styles.askAnchorText}>
              {t('sessions.acpAskAnchorWaiting', { summary: item.title || item.callId })}
            </span>
            {canFocusActionDock && <button
              type="button"
              className={styles.dockReceiptAction}
              data-acp-receipt-focus=""
              onClick={() => handlers.onFocusActionDock?.(request.requestId)}
            >
              {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
            </button>}
          </p>;
        }
        return <AcpToolCard
          call={item}
          snapshot={snapshot}
          busy={!!request && busyKey === request.requestId}
          onAnswer={handlers.onAnswer}
          onKillTerminal={handlers.onKillTerminal}
          onCancelWorkItem={handlers.onCancelWorkItem}
          onOpenPath={onOpenPath}
          onSideChat={handlers.onOpenSideChat}
          dockedApproval={dockedApprovals}
          onFocusDock={request && canFocusActionDock ? () => handlers.onFocusActionDock?.(request.requestId) : undefined}
          forceOpen={isFindActive || isLocated}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={isFindActive}
          located={isLocated}
        />;
      }
      case 'access':
        return <AcpAccessCard
          access={item}
          toolName={toolName}
          answerable={!!item.requestId && acpCardAnswerable(snapshot, item.requestId)}
          busy={!!item.requestId && busyKey === item.requestId}
          onAnswer={handlers.onAnswerAccess}
          directory={snapshot.directory}
          onOpenPath={onOpenPath}
          dockedReceipt={dockedApprovals}
          onFocusDock={item.requestId && canFocusActionDock ? () => handlers.onFocusActionDock?.(item.requestId!) : undefined}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={isFindActive}
          located={isLocated}
        />;
      case 'notice': {
        if (isAutoApprovalCode(item.code)) {
          return <AcpAutoApproval
            item={item}
            forceOpen={isFindActive || isLocated}
            locateNonce={isLocated ? locateNonce : 0}
            searchQuery={searchQuery}
            searchCase={searchCase}
            findActive={isFindActive}
            located={isLocated}
          />;
        }
        const icon = item.level === 'error' ? 'alert' : item.level === 'warning' ? 'alert' : 'info';
        return <p
          className={styles.notice}
          data-item-id={item.id}
          data-level={item.level}
          data-code={item.code || undefined}
          data-find-hit={isFindActive ? 'active' : undefined}
          data-located={isLocated || undefined}
        >
          <Icon name={icon} size={12} />
          <span>{item.code === 'trimmed' ? t('sessions.acpTrimmed') : renderRuns(item.text, searchQuery, searchCase)}</span>
        </p>;
      }
      case 'turn': {
        const retryActions = retry && retry.turnItemId === item.id
          ? <div className={styles.turnRetry} data-acp-turn-retry="">
            <button type="button" className={styles.action} data-variant="secondary" data-acp-retry="send" onClick={() => handlers.onRetryTurn(retry)}>
              <Icon name="refresh" size={12} />
              <span>{t('sessions.acpRetryTurn')}</span>
            </button>
            <button type="button" className={styles.action} data-variant="quiet" data-acp-retry="edit" onClick={() => handlers.onReuseMessage(retry.text)}>
              <Icon name="pencil" size={12} />
              <span>{t('sessions.acpRetryEdit')}</span>
            </button>
          </div>
          : null;
        // A normal end says nothing: the reply already ended the turn. The node keeps
        // the entry's place for locate and unread counts. The latest one offers to
        // generate the reply again, shown on hover or focus only (ADR-4, R11).
        if (item.reason === 'end_turn') {
          if (regenerate && regenerate.turnItemId === item.id) {
            return <div className={styles.turnRegenerate} data-item-id={item.id} data-reason={item.reason}>
              <button
                type="button"
                className={styles.turnRegenerateAction}
                data-acp-regenerate=""
                title={t('sessions.acpRegenerateHint')}
                onClick={() => handlers.onRegenerateTurn(regenerate)}
              >
                <Icon name="refresh" size={12} />
                <span>{t('sessions.acpRegenerate')}</span>
              </button>
            </div>;
          }
          return <span className={styles.srOnly} data-item-id={item.id} data-reason={item.reason} aria-hidden="true" />;
        }
        // A stop the person asked for: a quiet mark, no rule across the column.
        if (item.reason === 'cancelled') {
          return <p className={styles.turnStopped} data-item-id={item.id} data-reason={item.reason}>
            <Icon name="square" size={10} />
            <span>{t('sessions.acpTurnStopped')}</span>
          </p>;
        }
        if ((item.reason === 'failed' || item.reason === 'disconnected') && endedTurn) {
          return <p className={styles.turnStopped} data-item-id={item.id} data-reason={item.reason} data-acp-ended-turn=""
            data-find-hit={isFindActive ? 'active' : undefined} data-located={isLocated || undefined}>
            <Icon name="alert" size={10} />
            <span>{t('sessions.acpTurnEndedMark')}</span>
          </p>;
        }
        if ((item.reason === 'failed' || item.reason === 'disconnected') && pairedNotice) {
          const detail = item.reason === 'failed' ? cleanFailedTurnDetail(pairedNotice.text) : pairedNotice.text.trim();
          const noticeFindActive = activeFindItemId === pairedNotice.id;
          const noticeLocated = locatedId === pairedNotice.id;
          return <div
            className={styles.turnFailed}
            data-item-id={item.id}
            data-reason={item.reason}
            data-find-hit={isFindActive || noticeFindActive ? 'active' : undefined}
            data-located={isLocated || noticeLocated || undefined}
            role="alert"
          >
            <div className={styles.turnFailedHead}>
              <Icon name="alert" size={13} className={styles.turnFailedIcon} />
              <span className={styles.turnFailedTitle}>{t('sessions.acpTurnFailedTitle')}</span>
              <span className={styles.turnFailedHint}>{t(item.reason === 'failed' ? 'sessions.acpTurnFailedHint' : 'sessions.acpTurnDisconnectedHint')}</span>
              {detail && <AcpCopyButton text={detail} label={t('sessions.acpCopyError')} className={styles.turnFailedCopy} />}
            </div>
            {detail && <p className={styles.turnFailedDetail} data-item-id={pairedNotice.id} data-code={pairedNotice.code}>
              {renderRuns(detail, searchQuery, searchCase)}
            </p>}
            {retryActions}
          </div>;
        }
        const key = acpTurnKey(item.reason);
        const icon = item.reason === 'limit' || item.reason === 'refusal' ? 'alert' : item.reason === 'unknown' ? 'info' : 'alert';
        if (!key) return retryActions;
        const line = <p className={styles.turn} data-item-id={item.id} data-reason={item.reason}><Icon name={icon} size={12} /><span>{t(key)}</span></p>;
        return retryActions ? <div className={styles.turnWithRetry}>{line}{retryActions}</div> : line;
      }
      case 'subagent':
        return <AcpSubagentCard
          segment={{ kind: 'subagent', id: item.id, item, children: [] }}
          snapshot={snapshot}
          toolName={toolName}
          renderMarkdown={renderMarkdown}
          streamingId={streamingId}
          busyKey={busyKey}
          onAnswer={handlers.onAnswer}
          onAnswerAccess={handlers.onAnswerAccess}
          onKillTerminal={handlers.onKillTerminal}
          onCancelWorkItem={handlers.onCancelWorkItem}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          onRespondElicitation={handlers.onRespondElicitation}
          onRespondUrlElicitation={handlers.onRespondUrlElicitation}
          onOpenUrlElicitation={handlers.onOpenUrlElicitation}
          onOpenDiff={handlers.onOpenDiff}
          onLocateItem={handlers.onLocateItem}
          onLoadSubagentHistory={handlers.onLoadSubagentHistory}
          dockedAskUser={dockedAskUser}
          dockedApprovals={dockedApprovals}
          onFocusActionDock={canFocusActionDock ? handlers.onFocusActionDock : undefined}
          forceOpen={isFindActive || isLocated}
          locateNonce={isLocated ? locateNonce : 0}
          revealRevision={revealRevision}
          activeFindItemId={activeFindItemId}
          locatedId={locatedId}
          searchQuery={searchQuery}
          searchCase={searchCase}
        />;
      case 'plan':
        return <div
          className={styles.planItem}
          data-item-id={item.id}
          data-plan-id={item.planId || undefined}
          data-find-hit={isFindActive ? 'active' : undefined}
          data-located={isLocated || undefined}
        >
          <AcpPlan entries={item.entries} />
          {item.markdown && <div className={styles.planMarkdown}>
            {renderMarkdown
              ? <Suspense fallback={<pre className={styles.planMarkdownFallback}>{renderRuns(item.markdown, searchQuery, searchCase)}</pre>}>
                  <MarkdownView
                    text={item.markdown}
                    tone="chat"
                    onOpenExternal={onOpenExternal}
                    highlight={searchQuery.trim() ? { query: searchQuery, caseSensitive: searchCase } : undefined}
                  />
                </Suspense>
              : <pre className={styles.planMarkdownFallback}>{renderRuns(item.markdown, searchQuery, searchCase)}</pre>}
          </div>}
        </div>;
      case 'compaction': {
        if (item.status === 'running') return null;
        if (item.status === 'failed') {
          return <p
            className={styles.notice}
            role="alert"
            data-item-id={item.id}
            data-level="error"
            data-code="compaction_failed"
            data-find-hit={isFindActive ? 'active' : undefined}
            data-located={isLocated || undefined}
          >
            <Icon name="alert" size={12} />
            <span>{renderRuns(item.summary || t(compactionKey(item.status)), searchQuery, searchCase)}</span>
          </p>;
        }
        const summaryText = item.summary.trim();
        if (item.status === 'completed' && summaryText) {
          return <details
            className={styles.compactionDetails}
            data-item-id={item.id}
            data-code="compaction_completed"
            data-find-hit={isFindActive ? 'active' : undefined}
            data-located={isLocated || undefined}
            open={isFindActive || isLocated || undefined}
          >
            <summary className={styles.compactionSummary}>
              <span className={styles.compactionRule} aria-hidden="true" />
              <Icon name="check" size={11} />
              <span>{t('sessions.acpCompactionDone')}</span>
              <Icon name="chevronRight" size={11} className={styles.disclosure} />
              <span className={styles.compactionRule} aria-hidden="true" />
            </summary>
            <p className={styles.compactionBody}>{renderRuns(summaryText, searchQuery, searchCase)}</p>
          </details>;
        }
        return <p
          className={styles.compactionDivider}
          data-item-id={item.id}
          data-level={item.status === 'cancelled' ? 'warning' : 'info'}
          data-code={`compaction_${item.status}`}
          data-find-hit={isFindActive ? 'active' : undefined}
          data-located={isLocated || undefined}
        >
          <span className={styles.compactionRule} aria-hidden="true" />
          <Icon name={item.status === 'completed' ? 'check' : 'info'} size={11} />
          <span>{renderRuns(summaryText || t(compactionKey(item.status)), searchQuery, searchCase)}</span>
          <span className={styles.compactionRule} aria-hidden="true" />
        </p>;
      }
      case 'elicitation': {
        const live = item.decision === 'pending' && !!item.requestId && snapshot.pending.includes(item.requestId);
        // When the bottom AskUser dock owns live requests (R7), keep a lightweight context anchor in the timeline.
        if (dockedAskUser && live && item.requestId) {
          const summary = previewText(item.message) || t('sessions.acpCardElicitation');
          const reqId = item.requestId;
          return <p
            className={`${styles.turn} ${styles.askAnchor}`}
            data-item-id={item.id}
            data-acp-ask-anchor={reqId}
            data-decision={item.decision}
            data-find-hit={isFindActive ? 'active' : undefined}
            data-located={isLocated || undefined}
          >
            <Icon name={item.mode === 'url' ? 'link' : 'info'} size={12} className={styles.dockReceiptIcon} />
            <span className={styles.askAnchorText}>{t('sessions.acpAskAnchorWaiting', { summary })}</span>
            {canFocusActionDock && <button
              type="button"
              className={styles.dockReceiptAction}
              data-acp-receipt-focus=""
              onClick={() => handlers.onFocusActionDock?.(reqId)}
            >
              {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
            </button>}
          </p>;
        }
        if (live || item.mode === 'url') {
          return <div className={styles.elicitationWrap} data-find-hit={isFindActive ? 'active' : undefined} data-located={isLocated || undefined}>
            <AcpElicitationForm
              item={item}
              toolName={toolName}
              answerable={!!item.requestId && acpCardAnswerable(snapshot, item.requestId)}
              onRespond={handlers.onRespondElicitation}
              onRespondUrl={handlers.onRespondUrlElicitation}
              onOpenUrl={handlers.onOpenUrlElicitation}
            />
          </div>;
        }
        // An answered question is history: one quiet line with a past-tense resolved label
        // and meaningful question title (never repeating generic upstream placeholder text).
        if (item.decision !== 'pending') {
          const resolvedSummary = elicitationResolvedSummary(item);
          return <section
            className={`${styles.accessRecord} ${styles.elicitationRecord}`}
            data-item-id={item.id}
            data-decision={item.decision}
            data-request-id={item.requestId ?? undefined}
            data-find-hit={isFindActive ? 'active' : undefined}
            data-located={isLocated || undefined}
            aria-label={t(elicitationResolvedTitleKey(item.decision))}
          >
            <Icon name={item.decision === 'accepted' ? 'check' : 'info'} size={12} className={styles.elicitationRecordIcon} />
            <span className={styles.elicitationRecordTitle}>{t(elicitationResolvedTitleKey(item.decision))}</span>
            {resolvedSummary && <span className={styles.elicitationRecordMessage} title={resolvedSummary}>{renderRuns(resolvedSummary, searchQuery, searchCase)}</span>}
            {item.decision !== 'accepted' && <span className={styles.note}>{t(elicitationDecisionKey(item.decision))}</span>}
          </section>;
        }
        return <section
          className={styles.card}
          data-item-id={item.id}
          data-card={item.decision === 'pending' ? 'elicitation' : undefined}
          data-decision={item.decision}
          data-request-id={item.requestId ?? undefined}
          data-find-hit={isFindActive ? 'active' : undefined}
          data-located={isLocated || undefined}
          aria-label={t('sessions.acpElicitationTitle', { tool: toolName })}
        >
          <div className={styles.cardHead}>
            <strong className={styles.cardTitle}><Icon name="info" size={13} />{t('sessions.acpElicitationTitle', { tool: toolName })}</strong>
            {item.decision === 'pending' && <span className={styles.cardTag}>{t('sessions.acpCardElicitation')}</span>}
          </div>
          <p className={styles.plainText}>{renderRuns(item.message, searchQuery, searchCase)}</p>
          <span className={styles.note}>{t(elicitationDecisionKey(item.decision))}</span>
        </section>;
      }
      default:
        return null;
    }
  }

  function body(): ReactNode {
    switch (segment.kind) {
      case 'item':
        return itemView(segment.item);
      case 'toolGroup':
        return <AcpToolGroup
          id={segment.id}
          items={segment.items}
          kindCounts={segment.kindCounts}
          snapshot={snapshot}
          busyKey={busyKey}
          onAnswer={handlers.onAnswer}
          onKillTerminal={handlers.onKillTerminal}
          onCancelWorkItem={handlers.onCancelWorkItem}
          onOpenPath={onOpenPath}
          forceOpen={forced}
          activeFindItemId={activeFindItemId}
          locatedId={locatedId}
          searchQuery={searchQuery}
          searchCase={searchCase}
        />;
      case 'startup':
        return <AcpStartupGroup
          id={segment.id}
          items={segment.items}
          media={snapshot.media}
          toolName={toolName}
          renderMarkdown={renderMarkdown}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          forceOpen={forced}
          locateNonce={locateNonce}
          revealRevision={revealRevision}
          activeFindItemId={activeFindItemId}
          locatedId={locatedId}
          searchQuery={searchQuery}
          searchCase={searchCase}
        />;
      case 'process':
        return <AcpProcess
          segment={segment}
          snapshot={snapshot}
          toolName={toolName}
          renderMarkdown={renderMarkdown}
          streamingId={streamingId}
          busyKey={busyKey}
          onAnswer={handlers.onAnswer}
          onAnswerAccess={handlers.onAnswerAccess}
          onKillTerminal={handlers.onKillTerminal}
          onCancelWorkItem={handlers.onCancelWorkItem}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          onRespondElicitation={handlers.onRespondElicitation}
          onRespondUrlElicitation={handlers.onRespondUrlElicitation}
          onOpenUrlElicitation={handlers.onOpenUrlElicitation}
          onLoadSubagentHistory={handlers.onLoadSubagentHistory}
          dockedAskUser={dockedAskUser}
          dockedApprovals={dockedApprovals}
          onFocusActionDock={canFocusActionDock ? handlers.onFocusActionDock : undefined}
          onOpenDiff={handlers.onOpenDiff}
          onLocateItem={handlers.onLocateItem}
          forceOpen={forced}
          locateNonce={locateNonce}
          revealRevision={revealRevision}
          activeFindItemId={activeFindItemId}
          locatedId={locatedId}
          searchQuery={searchQuery}
          searchCase={searchCase}
        />;
      case 'subagent':
        return <AcpSubagentCard
          segment={segment}
          snapshot={snapshot}
          toolName={toolName}
          renderMarkdown={renderMarkdown}
          streamingId={streamingId}
          busyKey={busyKey}
          onAnswer={handlers.onAnswer}
          onAnswerAccess={handlers.onAnswerAccess}
          onKillTerminal={handlers.onKillTerminal}
          onCancelWorkItem={handlers.onCancelWorkItem}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          onRespondElicitation={handlers.onRespondElicitation}
          onRespondUrlElicitation={handlers.onRespondUrlElicitation}
          onOpenUrlElicitation={handlers.onOpenUrlElicitation}
          onOpenDiff={handlers.onOpenDiff}
          onLocateItem={handlers.onLocateItem}
          onLoadSubagentHistory={handlers.onLoadSubagentHistory}
          dockedAskUser={dockedAskUser}
          dockedApprovals={dockedApprovals}
          onFocusActionDock={canFocusActionDock ? handlers.onFocusActionDock : undefined}
          forceOpen={forced || activeFindItemId === segment.id || locatedId === segment.id}
          locateNonce={locatedId ? locateNonce : 0}
          revealRevision={revealRevision}
          activeFindItemId={activeFindItemId}
          locatedId={locatedId}
          searchQuery={searchQuery}
          searchCase={searchCase}
        />;
      default:
        return null;
    }
  }

  const ownHead = segment.kind === 'item' && segment.item.kind === 'message' && segment.item.role === 'agent';
  return <>
    {head && !ownHead && <div className={styles.agentHead} data-acp-agent-head=""><AcpAgentMark />{t('sessions.acpRoleAgent', { tool: toolName })}</div>}
    {body()}
  </>;
});

/**
 * The ordered timeline (R1, R3, R4, R5, R6, R7, R9).
 * Auto-follow is immune to height shrinkage (sliding-window eviction, collapse, virtualizer
 * re-estimation) and upward wheel gestures consumed by inner scroll boxes; "back to latest"
 * floats as an absolute overlay without shifting `.timeline`'s height; virtualizer measurements
 * round to integer pixels and preserve callback identity across appends.
 */
export const AcpTimeline = memo(forwardRef<AcpTimelineHandle, {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  active: boolean;
  busyKey: string;
  onAnswer: (requestId: string, optionId: string | null) => void;
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  /** Stops one work item the object itself published `cancel` for; absent where
   *  the surface cannot ask the agent. */
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  /** Opens an external http(s) URL clicked inside a reply. */
  onOpenExternal?: (url: string) => Promise<void>;
  /** Controlled Markdown image resolver for allowlisted session media / safe relative workspace images (R7). */
  resolveImage?: (src: string) => string | null;
  /** Opens the conversation-level Diff preview drawer (R5). Falls back to an overlay drawer when omitted. */
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  /** Answers one elicitation form; rejects with the host's reason. */
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  /** Answers one url elicitation; rejects with the host's reason. */
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  /** Tries an accepted url elicitation again. */
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  /** Lazily loads bounded read-only history for a reference-backed subagent. */
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  /** When true, live AskUser requests are docked above the composer and render as lightweight anchors here (R7). */
  dockedAskUser?: boolean;
  /** When true, live tool permissions and directory access requests are owned by AcpActionDock and render as lightweight receipts here. */
  dockedApprovals?: boolean;
  /** Expands and focuses the bottom Action Dock on a specific pending requestId when clicked from a timeline receipt. */
  onFocusActionDock?: (requestId: string) => void;
  /** Reuses a previous user message in the composer draft (live sessions only). */
  onReuseMessage?: (text: string) => void;
  /** Branches a new conversation from a historical main-conversation user message (R3). */
  onBranchMessage?: (message: AcpMessageItem) => void;
  /** Disables the historical-message branch button while keeping its reason tooltip visible. */
  branchDisabled?: boolean;
  /** Tooltip explaining the branch action or why it is currently unavailable. */
  branchTitle?: string;
  /** Opens the in-place editor of a prompt the agent named, to resend it on a fork
   *  (ADR-4); absent when the conversation cannot fork. */
  onEditResendMessage?: (message: AcpMessageItem) => void;
  /** Tooltip of the edit-and-resend action, or why it is unavailable now. */
  editResendTitle?: string;
  /** The prompt being edited in place, if any. */
  editingMessage?: AcpMessageEdit | null;
  onEditResendSubmit?: (message: AcpMessageItem, text: string) => void;
  onEditResendCancel?: () => void;
  /** Generates the last normally ended turn again on a fork; absent while nothing can
   *  be sent or the conversation cannot fork. */
  onRegenerateTurn?: (target: AcpRegenerateTarget) => void;
  /** Quotes an agent reply directly into the composer draft (live sessions only). */
  onQuoteMessage?: (text: string) => void;
  /** Opens ephemeral Side-chat (旁路提问) from a message or tool card (R12). */
  onOpenSideChat?: (context: { messageId?: string | null; snippet?: string | null; snippetLabel?: string | null }) => void;
  /** Sends the last turn's prompt again; absent while nothing can be sent (a turn runs,
   *  the session is starting, ended or needs a login), which hides the retry actions. */
  onRetryTurn?: (target: AcpRetryTarget) => void;
  /** Inserts a '/' or '@' trigger into the composer from the ready empty state. */
  onQuickTrigger?: (prefix: '/' | '@') => void;
  /** Opens the prompt library picker from the ready empty state. */
  onOpenPromptPicker?: () => void;
  /** Whether the floating Find bar is currently open over the top-right corner. */
  findOpen?: boolean;
  /** Active find-in-conversation query and match target (R6). */
  searchQuery?: string;
  searchCase?: boolean;
  activeFindItemId?: string | null;
  activeFindGroupId?: string | null;
  activeFindOccurrence?: number;
  findRevealRevision?: number;
  /** What the open turn is doing now, told once in the status line above the input. */
  onActivity?: (activity: ProcessActivity | null) => void;
  /** Which waiting cards (non-docked approvals) are inside the visible part of the log,
   *  so the pending bar only shows when one is out of sight (R3). */
  onPendingVisibility?: (visibleIds: ReadonlySet<string>) => void;
  /** Enables RAF-throttled reporting of the turn currently visible in the viewport (R6). */
  trackActiveTurn?: boolean;
  /** Called with the user-message itemId of the active turn in view while `trackActiveTurn` is true. */
  onActiveTurnChange?: (itemId: string | null) => void;
  /** The conversation's float dock between the timeline and the input (ADR-3): "back to
   *  latest" floats there, never over the input. Without one it stays in the frame. */
  jumpDock?: HTMLElement | null;
}>(function AcpTimeline({
  snapshot,
  toolName,
  active,
  busyKey,
  onAnswer,
  onAnswerAccess,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenExternal,
  resolveImage,
  onOpenDiff,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLoadSubagentHistory,
  dockedAskUser = false,
  dockedApprovals = false,
  onFocusActionDock,
  onReuseMessage,
  onBranchMessage,
  branchDisabled = false,
  branchTitle,
  onEditResendMessage,
  editResendTitle,
  editingMessage = null,
  onEditResendSubmit,
  onEditResendCancel,
  onRegenerateTurn,
  onQuoteMessage,
  onOpenSideChat,
  onRetryTurn,
  onQuickTrigger,
  onOpenPromptPicker,
  findOpen = false,
  searchQuery = '',
  searchCase = false,
  activeFindItemId = null,
  activeFindGroupId = null,
  activeFindOccurrence = 0,
  findRevealRevision = 0,
  onActivity,
  onPendingVisibility,
  trackActiveTurn = false,
  onActiveTurnChange,
  jumpDock = null,
}, ref) {
  const { t } = useTranslation();
  const sessionId = useContext(AcpSessionContext) || snapshot.id;
  const toolId = useContext(AcpToolContext) || snapshot.toolId;
  const [dirCopied, setDirCopied] = useState(false);
  const dirCopyTimerRef = useRef<number | undefined>(undefined);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [selectionBar, setSelectionBar] = useState<{ text: string; top: number; left: number; below: boolean } | null>(null);
  /** A context menu opened during this press: its release does not show the selection bar. */
  const contextMenuReleaseRef = useRef(false);
  const [selectionCopied, setSelectionCopied] = useState(false);
  const selectionCopyTimerRef = useRef<number | undefined>(undefined);
  const lastTurnJumpRef = useRef<number | null>(null);
  /** Defer clearing rows on hide by one short tick so switching from an ACP conversation
   *  to a terminal paints the new pane immediately without synchronous DOM teardown lag. */
  const [renderRows, setRenderRows] = useState(active);
  if (active && !renderRows) setRenderRows(true);
  /** The first segment index a short conversation renders beyond the viewport window;
   *  it walks down to 0 in idle slices once a hidden pane is shown again (FULL_RENDER_STEP).
   *  A pane that opens in sight renders whole at once, as it always did: only a switch,
   *  which happens again and again, is what the idle slices make cheap. */
  const [fullFrom, setFullFrom] = useState(active ? 0 : FULL_RENDER_NONE);
  const [wasActive, setWasActive] = useState(active);
  if (active !== wasActive) {
    setWasActive(active);
    if (active) setFullFrom(0);
  }
  useEffect(() => {
    if (active) return undefined;
    const timer = window.setTimeout(() => {
      setRenderRows(false);
      setFullFrom(FULL_RENDER_NONE);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [active]);
  /** Where this session's reader was, from an earlier mount of this view. */
  const [initialAnchor] = useState<TimelineAnchor | null>(() => readTimelineAnchor(sessionId));
  const followRef = useRef(initialAnchor?.following ?? true);
  const anchorRef = useRef<TimelineAnchor>(initialAnchor ?? { following: true, key: null, offset: 0, itemId: null });
  /** The segment heights measured by an earlier mount of this view (R4). */
  const [initialSizes] = useState(() => readTimelineSizes(sessionId));
  /** The saved position could not be found when the pane was shown: until the reader
   *  moves, scroll events do not replace it with wherever the view happens to be (R4). */
  const anchorHeldRef = useRef(false);
  /** A row left auto-follow on the reader's behalf (suspendFollow): being at the bottom
   *  does not resume it until the reader scrolls themselves (R4). */
  const followHoldRef = useRef(false);
  /** Short non-blocking convergence RAF loop after jumpToLatest or visibility restore. */
  const pinFrameRef = useRef(0);
  /** Single atomic Programmatic Follow Epoch tracking burst window, floorTop, settling, and jump gesture time (R7). */
  const followBurstRef = useRef<FollowBurstState>(createFollowBurstState());
  /** Timestamp of the most recent pointer-down jumpToLatest so the trailing click never double-fires. */
  const lastJumpPointerAtRef = useRef(-Infinity);
  /** Single RAF lock for programmatic bottom writes (R3). */
  const followRafRef = useRef(0);
  /** The scroll position & dimensions left behind by the last scroll event or follow write. */
  const lastTopRef = useRef(0);
  const lastHeightRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  /** When the reader last explicitly asked to scroll up or down (wheel, key, touch, scrollbar drag). */
  const upIntentRef = useRef(-Infinity);
  const downIntentRef = useRef(-Infinity);
  const scrollbarDragRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const locateTimerRef = useRef<number | undefined>(undefined);
  const revealRef = useRef<{ id: string; frame: number; run: (item: HTMLElement) => void } | null>(null);
  const [following, setFollowing] = useState(followRef.current);
  /** The last item (and its text length) the reader had when leaving the bottom. */
  const [anchor, setAnchor] = useState<{ id: string; textLength: number } | null>(null);
  const [locatedId, setLocatedId] = useState<string | null>(null);
  const [locatedGroupId, setLocatedGroupId] = useState<string | null>(null);
  const [locateNonce, setLocateNonce] = useState(0);
  const [revealScope] = useState(() => ++revealScopes);
  /** Fallback local diff drawer when parent does not provide `onOpenDiff`. */
  const [fallbackDiff, setFallbackDiff] = useState<{ files: readonly ChangedFileEntry[]; activePath: string } | null>(null);
  /** The row holding keyboard focus stays rendered while the reader scrolls away. */
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [metrics, setMetrics] = useState(knownMetrics);

  const timeline = snapshot.timeline;
  const userTurnsRef = useRef<Extract<AcpTimelineItem, { kind: 'message' }>[]>([]);
  const userTurns = useMemo(() => {
    const next = timeline.filter((item): item is Extract<AcpTimelineItem, { kind: 'message' }> =>
      item.kind === 'message' && item.role === 'user' && !item.subagent);
    const prev = userTurnsRef.current;
    if (prev.length === next.length && prev.every((item, index) => item === next[index])) return prev;
    userTurnsRef.current = next;
    return next;
  }, [timeline]);
  const last = timeline[timeline.length - 1];
  const running = snapshot.state === 'running';
  const runningRef = useRef(running);
  runningRef.current = running;
  const live = acpIsLive(snapshot);
  const endedTurnId = useMemo(() => (live ? null : unfinishedTurnEnd(snapshot.timeline)?.turnItemId ?? null), [live, snapshot.timeline]);
  const login = acpNeedsLogin(snapshot);
  const canReuse = live && !login && snapshot.state !== 'starting' && !!onReuseMessage;
  const canBranch = !!onBranchMessage;
  const attachmentImageLabel = t('sessions.acpAttachmentTypeImage');
  const attachmentAudioLabel = t('sessions.acpAttachmentTypeAudio');
  const attachmentFileLabel = t('sessions.acpAttachmentTypeFile');
  const retryTarget = useMemo(() => acpRetryTarget(timeline, {
    typeLabels: {
      image: attachmentImageLabel,
      audio: attachmentAudioLabel,
      file: attachmentFileLabel,
    },
  }), [timeline, attachmentImageLabel, attachmentAudioLabel, attachmentFileLabel]);
  const canRetry = canReuse && !!onRetryTurn && snapshot.state === 'ready';
  const editResend = !!onEditResendMessage;
  const regenerateTarget = useMemo(() => acpRegenerateTarget(timeline), [timeline]);
  const canRegenerate = canReuse && !!onRegenerateTurn && snapshot.state === 'ready' && !editingMessage;
  const pendingList = snapshot.pending;
  const [buildSegments] = useState(createSegmentBuilder);
  const rawSegments = useMemo(
    () => buildSegments(timeline, { ...segmentOptions({ state: snapshot.state, pending: pendingList }), unifiedProcess: true }),
    [buildSegments, timeline, snapshot.state, pendingList],
  );
  const { segments: mergedSegments, noticeByTurnItemId, turnKeyByNoticeId } = useMemo(
    () => mergeFailedTurnNotices(rawSegments),
    [rawSegments],
  );
  // Active root compaction is lifted into Layer-2 AcpRunStatus instead of occupying the message stream (R5).
  const segments = useMemo(() => {
    const hasRunningRootCompaction = mergedSegments.some((segment) => (
      segment.kind === 'item'
      && segment.item.kind === 'compaction'
      && segment.item.status === 'running'
      && !segment.item.subagent
    ));
    if (!hasRunningRootCompaction) return mergedSegments;
    return mergedSegments.filter((segment) => !(
      segment.kind === 'item'
      && segment.item.kind === 'compaction'
      && segment.item.status === 'running'
      && !segment.item.subagent
    ));
  }, [mergedSegments]);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const heads = useMemo(() => agentHeadIds(segments), [segments]);

  const tailActivity = useMemo(() => {
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const segment = segments[index];
      if (segment.kind === 'process' && segment.tail) return segment.ended ? null : segment.activity;
    }
    return null;
  }, [segments]);
  const activityKey = tailActivity ? (tailActivity.kind === 'running' ? `running:${tailActivity.title}` : tailActivity.kind) : '';
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;
  const tailActivityRef = useRef(tailActivity);
  tailActivityRef.current = tailActivity;
  useEffect(() => { onActivityRef.current?.(tailActivityRef.current); }, [activityKey]);
  useEffect(() => () => onActivityRef.current?.(null), []);

  const lookingUp = !!activeFindItemId || !!locatedId;
  const groupByItem = useMemo(() => (lookingUp ? groupIdByItem(segments) : null), [segments, lookingUp]);
  const resolvedFindGroupId = activeFindItemId ? groupByItem?.get(activeFindItemId) ?? activeFindGroupId ?? null : activeFindGroupId;
  // Only an open turn streams: once the host reports the turn settled (ready, a login
  // wait, ended) the last reply stops showing its typing indicator.
  const streamingId = running || snapshot.state === 'stopping'
    ? streamingMessageId(snapshot) ?? (running && last && !(last.kind === 'message' && last.role === 'user') ? last.id : null)
    : null;
  const activeRef = useRef(active);
  activeRef.current = active;
  const renderMarkdown = active || !following;

  const { id, state, pending, terminals, omittedTerminalIds, directory, media } = snapshot;
  const rowSnapshot = useMemo<AcpTimelineRowState>(() => ({ id, state, pending, terminals, omittedTerminalIds, directory, media }),
    [id, state, pending, terminals, omittedTerminalIds, directory, media]);
  const handlersRef = useRef({
    onAnswer,
    onAnswerAccess,
    onKillTerminal,
    onCancelWorkItem,
    onOpenPath,
    onOpenExternal,
    onOpenDiff,
    onRespondElicitation,
    onRespondUrlElicitation,
    onOpenUrlElicitation,
    onLoadSubagentHistory,
    onReuseMessage,
    onBranchMessage,
    onEditResendMessage,
    onEditResendSubmit,
    onEditResendCancel,
    onRegenerateTurn,
    onQuoteMessage,
    onOpenSideChat,
    onRetryTurn,
    onFocusActionDock,
  });
  handlersRef.current = {
    onAnswer,
    onAnswerAccess,
    onKillTerminal,
    onCancelWorkItem,
    onOpenPath,
    onOpenExternal,
    onOpenDiff,
    onRespondElicitation,
    onRespondUrlElicitation,
    onOpenUrlElicitation,
    onLoadSubagentHistory,
    onReuseMessage,
    onBranchMessage,
    onEditResendMessage,
    onEditResendSubmit,
    onEditResendCancel,
    onRegenerateTurn,
    onQuoteMessage,
    onOpenSideChat,
    onRetryTurn,
    onFocusActionDock,
  };
  const locateItemRef = useRef<(id: string) => void>(() => {});
  const [handlers] = useState<RowHandlers>(() => ({
    onAnswer: (requestId, optionId) => handlersRef.current.onAnswer(requestId, optionId),
    onAnswerAccess: (accessId, decision) => handlersRef.current.onAnswerAccess(accessId, decision),
    onKillTerminal: (terminalId) => handlersRef.current.onKillTerminal(terminalId),
    onCancelWorkItem: (kind, target, subagent) => handlersRef.current.onCancelWorkItem?.(kind, target, subagent) ?? Promise.reject(new Error('该视图不能取消工作项')),
    onOpenPath: (target, options) => handlersRef.current.onOpenPath?.(target, options) ?? Promise.resolve(),
    onOpenExternal: (url) => handlersRef.current.onOpenExternal?.(url) ?? Promise.resolve(),
    onOpenDiff: (files, activePath, segmentId) => {
      if (handlersRef.current.onOpenDiff) handlersRef.current.onOpenDiff(files, activePath, segmentId);
      else setFallbackDiff({ files, activePath });
    },
    onRespondElicitation: (requestId, action, content) => handlersRef.current.onRespondElicitation(requestId, action, content),
    onRespondUrlElicitation: (requestId, action) => handlersRef.current.onRespondUrlElicitation?.(requestId, action) ?? Promise.reject(new Error('该视图不能回答链接提问')),
    onOpenUrlElicitation: (elicitationId) => handlersRef.current.onOpenUrlElicitation?.(elicitationId) ?? Promise.reject(new Error('该视图不能打开链接')),
    onLoadSubagentHistory: (childSessionId, offset, limit) => handlersRef.current.onLoadSubagentHistory
      ? handlersRef.current.onLoadSubagentHistory(childSessionId, offset, limit)
      : Promise.reject(new Error('该视图不支持子会话回放')),
    onReuseMessage: (text) => handlersRef.current.onReuseMessage?.(text),
    onBranchMessage: (message) => handlersRef.current.onBranchMessage?.(message),
    onEditResend: (message) => handlersRef.current.onEditResendMessage?.(message),
    onEditSubmit: (message, text) => handlersRef.current.onEditResendSubmit?.(message, text),
    onEditCancel: () => handlersRef.current.onEditResendCancel?.(),
    onRegenerateTurn: (target) => handlersRef.current.onRegenerateTurn?.(target),
    onQuoteMessage: (text) => handlersRef.current.onQuoteMessage?.(text),
    onOpenSideChat: (context) => handlersRef.current.onOpenSideChat?.(context),
    onRetryTurn: (target) => handlersRef.current.onRetryTurn?.(target),
    onLocateItem: (id) => locateItemRef.current(id),
    onFocusActionDock: (requestId) => handlersRef.current.onFocusActionDock?.(requestId),
  }));

  const keyIndex = useCallback((key: string | null) => (key ? segmentsRef.current.findIndex((segment) => segmentKey(segment) === key) : -1), []);
  /** Where a saved reading position is now: by its key, else by its item (R4). */
  const locateAnchor = useCallback((saved: TimelineAnchor) => locateTimelineAnchor(segmentsRef.current, saved, timelineRef.current), []);
  const focusedIndex = focusedKey ? segments.findIndex((segment) => segmentKey(segment) === focusedKey) : -1;
  const rangeExtractor = useCallback((range: Range) => {
    const whole = range.count <= FULL_RENDER_MAX_SEGMENTS;
    if (whole && fullFrom <= 0) return Array.from({ length: range.count }, (_, index) => index);
    let indexes = defaultRangeExtractor(range);
    if (whole && fullFrom < range.count) {
      // The part of a short conversation already joined in idle slices stays rendered.
      const joined = new Set(indexes);
      for (let index = fullFrom; index < range.count; index += 1) joined.add(index);
      indexes = [...joined].sort((a, b) => a - b);
    }
    if (focusedIndex < 0 || indexes.includes(focusedIndex)) return indexes;
    return [...indexes, focusedIndex].sort((a, b) => a - b);
  }, [focusedIndex, fullFrom]);

  // Pure appends keep existing indices' keys identical, so callback identity stays stable
  // and incremental appends never trigger a full-table re-measurement (R3).
  const keysRef = useRef<{ keys: string[]; version: number }>({ keys: [], version: 0 });
  {
    const current = keysRef.current;
    const nextKeys = segments.map(segmentKey);
    const isPrefixSame = current.keys.length <= nextKeys.length
      && current.keys.every((key, index) => nextKeys[index] === key);
    if (isPrefixSame) {
      current.keys = nextKeys;
    } else {
      keysRef.current = { keys: nextKeys, version: current.version + 1 };
    }
  }
  const keyVersion = keysRef.current.version;
  const getItemKey = useCallback((index: number) => keysRef.current.keys[index],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [keyVersion]);
  const estimateSize = useCallback((index: number) => estimateSegment(segmentsRef.current[index]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [keyVersion]);

  /** The virtualizer's own viewport callback. A pane that was display:none reads a zero
   *  viewport until its ResizeObserver fires after the first paint, which would paint the
   *  conversation blank for a frame; the layout effect below hands it the real size first. */
  const viewportRectRef = useRef<((rect: { width: number; height: number }) => void) | null>(null);
  /** The virtualizer's own scroll-offset callback: a position this view writes itself while
   *  restoring is handed to it at once, before any row measured in the same frame adjusts
   *  the scroll from what it last knew (R4). */
  const viewportOffsetRef = useRef<((offset: number, isScrolling: boolean) => void) | null>(null);
  const [initialMeasurements] = useState<VirtualItem[]>(() => {
    if (!initialSizes) return [];
    const measured: VirtualItem[] = [];
    segments.forEach((segment, index) => {
      const key = segmentKey(segment);
      const size = initialSizes.get(key);
      if (size !== undefined) measured.push({ key, index, start: 0, end: size, size, lane: 0 });
    });
    return measured;
  });
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: segments.length,
    getScrollElement: () => logRef.current,
    observeElementRect: (instance, callback) => {
      viewportRectRef.current = callback;
      // Ignore zero-height / zero-width transitions while hidden (display:none) so
      // the virtualizer's scrollRect is never polluted with {0, 0} on tab/page switches (R7).
      return observeElementRect(instance, (rect) => {
        if (rect.height <= 0 || rect.width <= 0) return;
        const el = instance.scrollElement;
        if (el && (el.clientHeight <= 0 || el.clientWidth <= 0)) return;
        callback(rect);
      });
    },
    observeElementOffset: (instance, callback) => {
      viewportOffsetRef.current = callback;
      // The virtualizer re-reads scrollTop 150ms after the last scroll event. A pane hidden
      // in between (display:none) reads 0 there: that is not where the reader is, and taking
      // it would make the next row adjustment after the switch back land at the top (R4).
      return observeElementOffset(instance, (offset, isScrolling) => {
        const el = instance.scrollElement;
        if (el && (el.clientHeight <= 0 || el.clientWidth <= 0)) return;
        callback(offset, isScrolling);
      });
    },
    estimateSize,
    getItemKey,
    rangeExtractor,
    overscan: OVERSCAN,
    // Quantize to 0.25px to suppress fractional-DPI (125%/150%) ResizeObserver jitter
    // without accumulating multi-pixel rounding drift across dozens of unmounted rows (R3).
    measureElement: (element, entry, instance) => {
      const box = entry?.borderBoxSize?.[0];
      const fallback = () => {
        const index = instance.indexFromElement(element);
        const segment = segmentsRef.current[index];
        return segment ? instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? estimateSegment(segment) : 0;
      };
      // A display:none or zero-height pane reports every row as zero during hide/unmount.
      // Preserve its real measurements so virtualizer never applies a huge negative delta to scrollTop.
      if (!activeRef.current || !logRef.current || logRef.current.clientHeight <= 0 || logRef.current.clientWidth <= 0) {
        return fallback();
      }
      if (box) {
        const measured = Math.round(box.blockSize * 4) / 4;
        return measured > 0 ? measured : fallback();
      }
      // On initial mount (entry === undefined), measure real DOM height immediately so
      // jumpToLatest and tab-switch restore never under-estimate getTotalSize() with stale cache (R7).
      if (element.isConnected) {
        const rectHeight = Math.round(element.getBoundingClientRect().height * 4) / 4;
        if (rectHeight > 0) return rectHeight;
      }
      return fallback();
    },
    gap: metrics.gap,
    scrollMargin: metrics.margin,
    // Heights measured by an earlier mount (an ended conversation unmounted while away):
    // rows are placed at their real sizes, so the saved position lands exactly (R4).
    initialMeasurementsCache: initialMeasurements,
    initialOffset: () => {
      const saved = anchorRef.current;
      const list = segmentsRef.current;
      const size = (segment: TimelineSegment) => initialSizes?.get(segmentKey(segment)) ?? estimateSegment(segment);
      if (!saved.following && saved.key) {
        const found = locateTimelineAnchor(list, saved, timelineRef.current);
        if (found.index >= 0) {
          let start = metrics.margin;
          for (let index = 0; index < found.index; index += 1) start += size(list[index]) + metrics.gap;
          return Math.max(0, start + (found.exact ? saved.offset : 0));
        }
      }
      const total = list.reduce((sum, segment) => sum + size(segment) + metrics.gap, metrics.margin);
      return Math.max(0, total - 2000);
    },
  });
  const virtualRef = useRef(virtualizer);
  virtualRef.current = virtualizer;
  useLayoutEffect(() => {
    if (!active || !renderRows) return;
    const log = logRef.current;
    if (!log) return;
    const rect = log.getBoundingClientRect();
    if (rect.height > 0 && rect.width > 0) viewportRectRef.current?.({ width: Math.round(rect.width), height: Math.round(rect.height) });
  }, [active, renderRows]);
  // A shown short conversation grows from its viewport window to the whole conversation,
  // one FULL_RENDER_STEP per idle slice, so the switch itself paints at once.
  const segmentCount = segments.length;
  useEffect(() => {
    // Only while the reader follows the latest output: rows joining above a reader who
    // scrolled away would only move what they are reading.
    if (!active || !renderRows || !following || fullFrom <= 0 || segmentCount > FULL_RENDER_MAX_SEGMENTS) return undefined;
    // A transition: rendering the joined segments yields to typing and scrolling.
    const step = () => startTransition(() => {
      setFullFrom((from) => Math.max(0, Math.min(from, segmentCount) - FULL_RENDER_STEP));
    });
    if (typeof window.requestIdleCallback === 'function') {
      const idle = window.requestIdleCallback(step, { timeout: 160 });
      return () => window.cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(step, 24);
    return () => window.clearTimeout(timer);
  }, [active, renderRows, following, fullFrom, segmentCount]);
  /** Synchronously writes scrollTop to bottom and keeps tracking refs and virtualizer offset aligned (R4, R7). */
  const scrollToBottomNow = useCallback((node: HTMLDivElement) => {
    const beforeTop = node.scrollTop;
    followBurstRef.current = recordFollowWrite(followBurstRef.current, {
      now: performance.now(),
      beforeTop,
      graceMs: FOLLOW_WRITE_GRACE_MS,
    });
    node.scrollTo({ top: node.scrollHeight, behavior: 'instant' });
    const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
    if (node.scrollTop < maxTop - 1) node.scrollTop = node.scrollHeight;
    const actualTop = Math.max(0, Math.min(node.scrollTop, maxTop));
    lastTopRef.current = actualTop;
    lastHeightRef.current = node.scrollHeight;
    lastClientHeightRef.current = node.clientHeight;
    viewportOffsetRef.current?.(actualTop, false);
  }, []);

  /** Coalesces programmatic follow-bottom writes behind a single RAF lock (R3, R4). */
  const scheduleFollowBottom = useCallback(() => {
    if (followRafRef.current) return;
    followRafRef.current = window.requestAnimationFrame(() => {
      followRafRef.current = 0;
      const node = logRef.current;
      if (!node || !followRef.current || scrollbarDragRef.current || node.clientHeight === 0) return;
      if (performance.now() - upIntentRef.current < USER_SCROLL_WINDOW_MS) return;
      scrollToBottomNow(node);
    });
  }, [scrollToBottomNow]);

  useLayoutEffect(() => {
    const keys = new Set(keysRef.current.keys);
    for (const key of virtualizer.itemSizeCache.keys()) {
      if (typeof key === 'string' && !keys.has(key)) virtualizer.itemSizeCache.delete(key);
    }
    // Non-prefix key transitions (ACP v2 Rekey / turn cancel / segment regrouping) must not
    // reset a following viewport back to offset 0 (R4).
    const node = logRef.current;
    if (node && active && followRef.current && !scrollbarDragRef.current && node.clientHeight > 0
      && performance.now() - upIntentRef.current >= USER_SCROLL_WINDOW_MS) {
      scrollToBottomNow(node);
      scheduleFollowBottom();
    }
  }, [keyVersion, virtualizer, active, scrollToBottomNow, scheduleFollowBottom]);
  // An unmounting view (an ended conversation that is not on screen) leaves its measured
  // heights behind, in timeline order, for the next mount (R4).
  useLayoutEffect(() => () => {
    const sizes = virtualRef.current.itemSizeCache;
    if (!sizes.size) return;
    const measured: [string, number][] = [];
    const { keys } = keysRef.current;
    for (let index = keys.length - 1; index >= 0 && measured.length < TIMELINE_SIZES_LIMIT; index -= 1) {
      const key = keys[index];
      const size = sizes.get(key);
      if (size !== undefined) measured.push([key, size]);
    }
    writeTimelineSizes(sessionId, measured.reverse());
  }, [sessionId]);
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange ??= (item, _delta, instance) => {
    const offset = logRef.current?.scrollTop ?? 0;
    if (
      followRef.current
      || pinFrameRef.current !== 0
      || isFollowBurstActive(followBurstRef.current, { now: performance.now(), scrollTop: offset, userUp: false, scrollbarDrag: scrollbarDragRef.current })
    ) return false;
    // Never let virtualizer overwrite DOM scrollTop from a stale cached scrollOffset (e.g. 0
    // on initial mount or after a pane switch), which would teleport the timeline back to top.
    const virtualOffset = instance.scrollOffset;
    if (virtualOffset == null || Math.abs(virtualOffset - offset) > 4) return false;
    if (!instance.itemSizeCache.has(item.key)) return item.start < offset;
    return item.end <= offset && instance.scrollDirection !== 'backward';
  };

  useLayoutEffect(() => {
    const log = logRef.current;
    const inner = innerRef.current;
    if (!log || !inner) return;
    const gap = parseFloat(getComputedStyle(inner).rowGap) || 0;
    const margin = parseFloat(getComputedStyle(log).paddingTop) || 0;
    if (knownMetrics.gap !== gap || knownMetrics.margin !== margin) knownMetrics = { gap, margin };
    setMetrics((current) => (current.gap === gap && current.margin === margin ? current : knownMetrics));
  }, []);

  useEffect(() => () => {
    window.cancelAnimationFrame(pinFrameRef.current);
    window.cancelAnimationFrame(followRafRef.current);
    window.clearTimeout(locateTimerRef.current);
    window.clearTimeout(dirCopyTimerRef.current);
    window.clearTimeout(selectionCopyTimerRef.current);
    if (revealRef.current) window.cancelAnimationFrame(revealRef.current.frame);
  }, []);

  useEffect(() => {
    if (!active) {
      setSelectionBar(null);
    }
  }, [active]);

  const canQuoteSelection = live && !login && !!onQuoteMessage;
  const readSelectionBar = useCallback(() => {
    if (!active) {
      setSelectionBar(null);
      return;
    }
    const log = logRef.current;
    const frame = frameRef.current;
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!log || !frame || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionBar(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!log.contains(range.commonAncestorContainer)) {
      setSelectionBar(null);
      return;
    }
    const anchorEl = range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
    if (anchorEl?.closest('input, textarea, [data-acp-selection-bar]')) {
      setSelectionBar(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelectionBar(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelectionBar(null);
      return;
    }
    const frameRect = frame.getBoundingClientRect();
    const rawTop = rect.top - frameRect.top;
    const below = rawTop < 44;
    const top = below
      ? Math.min(frameRect.height - 42, rect.bottom - frameRect.top + 8)
      : Math.max(8, rawTop - 38);
    const center = rect.left - frameRect.left + rect.width / 2;
    const left = Math.max(88, Math.min(frameRect.width - 88, center));
    setSelectionCopied(false);
    setSelectionBar({ text, top, left, below });
  }, [active]);

  useEffect(() => {
    if (!selectionBar) return undefined;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      const log = logRef.current;
      if (!sel || sel.isCollapsed || !log || sel.rangeCount === 0 || !log.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        setSelectionBar(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectionBar(null);
    };
    // The context menu takes over from the bar (ADR-6): its first entries already act on
    // the selection, so both never show at once. The pane opens its menu from the keyboard
    // in its own capture phase, so the keys are read here before it stops them.
    const onMenuKey = (event: KeyboardEvent) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) setSelectionBar(null);
    };
    const onContextMenu = () => setSelectionBar(null);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keydown', onMenuKey, true);
    document.addEventListener('contextmenu', onContextMenu, true);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keydown', onMenuKey, true);
      document.removeEventListener('contextmenu', onContextMenu, true);
    };
  }, [selectionBar]);

  useEffect(() => {
    const clearDrag = () => {
      const wasDragging = scrollbarDragRef.current;
      scrollbarDragRef.current = false;
      if (!wasDragging) return;
      const node = logRef.current;
      if (!node || !activeRef.current || node.clientHeight === 0) return;
      if (!followRef.current && performance.now() - upIntentRef.current >= USER_SCROLL_WINDOW_MS) {
        const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
        const clampedTop = Math.max(0, Math.min(node.scrollTop, maxTop));
        if (maxTop <= FOLLOW_SLACK || maxTop - clampedTop <= FOLLOW_SLACK) {
          followHoldRef.current = false;
          anchorHeldRef.current = false;
          scrollToBottomNow(node);
          followRef.current = true;
          setFollowing(true);
          setAnchor(null);
        }
      }
    };
    window.addEventListener('pointerup', clearDrag);
    window.addEventListener('pointercancel', clearDrag);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('pointerup', clearDrag);
      window.removeEventListener('pointercancel', clearDrag);
      window.removeEventListener('blur', clearDrag);
    };
  }, [scrollToBottomNow]);

  /** Remembers where the reader is: following, or a segment and the distance into it. */
  const rememberPosition = useCallback((node: HTMLElement, atBottom: boolean) => {
    const item = virtualRef.current.getVirtualItemForOffset(node.scrollTop);
    const segment = item ? segmentsRef.current[item.index] : undefined;
    const next: TimelineAnchor = {
      following: atBottom,
      key: item ? String(item.key) : null,
      offset: item ? node.scrollTop - item.start : 0,
      itemId: segment ? segmentFirstItemId(segment) : null,
    };
    anchorRef.current = next;
    writeTimelineAnchor(sessionId, next);
  }, [sessionId]);

  /** Leaves auto-follow for a row that keeps what the reader looks at in place itself
   *  (opening the earlier steps): streaming output no longer pulls it away, and being at
   *  the bottom does not resume following until the reader scrolls (R4). */
  const suspendFollow = useCallback(() => {
    if (!followRef.current) return;
    stopPin();
    followHoldRef.current = true;
    followRef.current = false;
    setFollowing(false);
    const tail = timelineRef.current[timelineRef.current.length - 1];
    setAnchor(tail ? { id: tail.id, textLength: tail.kind === 'message' ? tail.text.length : 0 } : null);
    const log = logRef.current;
    if (log && log.clientHeight > 0) rememberPosition(log, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rememberPosition]);

  /** The reader moved the view themselves: what they do from here is the position. */
  const readerTookOver = useCallback(() => {
    anchorHeldRef.current = false;
    followHoldRef.current = false;
  }, []);

  /** Restores auto-follow once the reader is back at the bottom (or content fits). */
  const resumeFollowing = useCallback((node: HTMLDivElement, scroll = false) => {
    if (scroll) {
      scrollToBottomNow(node);
    } else {
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      lastTopRef.current = Math.max(0, Math.min(node.scrollTop, maxTop));
      lastHeightRef.current = node.scrollHeight;
      lastClientHeightRef.current = node.clientHeight;
    }
    rememberPosition(node, true);
    if (!followRef.current) {
      followRef.current = true;
      setFollowing(true);
      setAnchor(null);
    }
  }, [rememberPosition, scrollToBottomNow]);

  // ADR-4: switching the detailed process opens or folds many rows at once. A reader who
  // follows the latest output keeps following; anyone else keeps what they were reading
  // where it was, noted before the switch changes anything and held while rows re-measure.
  const detailEpoch = useContext(ViewMemoryEpochContext);
  const detailAnchorRef = useRef<ReadingAnchor | null>(null);
  const detailFrameRef = useRef(0);
  useEffect(() => onBeforeAcpDetailChange(sessionId, () => {
    const log = logRef.current;
    detailAnchorRef.current = log && activeRef.current && !followRef.current && log.clientHeight > 0 ? readingAnchor(log) : null;
  }), [sessionId]);
  useLayoutEffect(() => {
    const anchor = detailAnchorRef.current;
    detailAnchorRef.current = null;
    window.cancelAnimationFrame(detailFrameRef.current);
    detailFrameRef.current = 0;
    if (!anchor) return;
    const correct = (): number => {
      const log = logRef.current;
      if (!log || followRef.current) return 0;
      // The rows drawn have their new heights already; hand them to the virtualizer
      // first, or it would place the range by the old ones once the position moves and
      // drop the very row being read.
      for (const row of log.querySelectorAll<HTMLElement>('[data-acp-row]')) {
        const index = Number(row.dataset.index);
        const size = Math.round(row.getBoundingClientRect().height * 4) / 4;
        if (Number.isInteger(index) && size > 0) virtualRef.current.resizeItem(index, size);
      }
      const drift = readingAnchorDrift(log, anchor) ?? 0;
      if (Math.abs(drift) > 0.5) {
        log.scrollTop += drift;
        lastTopRef.current = log.scrollTop;
        lastHeightRef.current = log.scrollHeight;
        lastClientHeightRef.current = log.clientHeight;
      }
      return drift;
    };
    correct();
    let frames = 0;
    let stable = 0;
    const settle = () => {
      const drift = correct();
      stable = Math.abs(drift) <= 0.5 ? stable + 1 : 0;
      frames += 1;
      const log = logRef.current;
      if (!log || followRef.current || stable >= 3 || frames > DETAIL_SETTLE_FRAMES) {
        detailFrameRef.current = 0;
        if (log && !followRef.current) rememberPosition(log, false);
        return;
      }
      detailFrameRef.current = window.requestAnimationFrame(settle);
    };
    detailFrameRef.current = window.requestAnimationFrame(settle);
  }, [detailEpoch, rememberPosition]);
  useEffect(() => () => window.cancelAnimationFrame(detailFrameRef.current), []);

  /** The pane was shown before it had a size: the restore waits for the first real one. */
  const restorePendingRef = useRef(false);
  /** Tracks whether the last layout commit already restored an active pane, so content-growth
   *  writes never race with visibility restoration in the same frame (R7). */
  const activeRestoredRef = useRef(false);
  /** Restores the saved scroll position (the bottom with convergence when following) and syncs refs. */
  const restorePosition = useCallback((node: HTMLDivElement) => {
    // A pane not laid out yet (no height/width) would lose the write: retry once it has one (R4, R7).
    if (node.clientHeight <= 0 || node.clientWidth <= 0) {
      restorePendingRef.current = true;
      return;
    }
    restorePendingRef.current = false;
    const rect = node.getBoundingClientRect();
    if (rect.height > 0 && rect.width > 0) {
      viewportRectRef.current?.({ width: Math.round(rect.width), height: Math.round(rect.height) });
    }
    const saved = anchorRef.current;
    if (followRef.current || !saved.key) {
      const now = performance.now();
      followBurstRef.current = beginFollowBurst(followBurstRef.current, {
        now,
        currentTop: node.scrollTop,
        durationMs: JUMP_PIN_MS,
        settling: true,
      });
      scrollToBottomNow(node);
      rememberPosition(node, true);
      convergeBottom();
    } else {
      // A regroup may have renamed the segment read last: find it by its item (R4).
      const found = locateAnchor(saved);
      const item = found.index >= 0 ? virtualRef.current.measurementsCache[found.index] : undefined;
      lastTopRef.current = node.scrollTop;
      lastHeightRef.current = node.scrollHeight;
      lastClientHeightRef.current = node.clientHeight;
      if (!item) {
        // Nothing to restore to: the saved position stays as it is. No synthetic scroll
        // and, until the reader moves, no scroll event records wherever the view is now
        // (the top, say) as the place they were reading.
        anchorHeldRef.current = true;
        // The end-of-scroll read dropped while the pane was hidden leaves the virtualizer
        // scrolling: settle it here, or rows mounted from now on are not measured.
        viewportOffsetRef.current?.(node.scrollTop, false);
        return;
      }
      anchorHeldRef.current = false;
      node.scrollTop = item.start + (found.exact ? saved.offset : 0);
      lastTopRef.current = node.scrollTop;
    }
    // The virtualizer learns the written position now, not from the scroll event below:
    // rows measured before that event adjust the scroll from this position (R4).
    viewportOffsetRef.current?.(node.scrollTop, false);
    queueMicrotask(() => node.dispatchEvent(new Event('scroll')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateAnchor, rememberPosition, scrollToBottomNow]);

  // Keep following synchronously as timeline content grows (messages, tools, subagents, terminals, rekeys).
  const lastItemTail = (() => {
    if (!last) return '';
    switch (last.kind) {
      case 'message':
        return `${last.id}:m:${last.text.length}`;
      case 'tool': {
        const lastContent = last.content[last.content.length - 1];
        const contentLen = lastContent?.type === 'text' ? lastContent.text.length : last.content.length;
        return `${last.id}:t:${last.status}:${last.rawInput?.length ?? 0}:${last.output?.text.length ?? 0}:${last.content.length}:${contentLen}`;
      }
      case 'subagent':
        return `${last.id}:s:${last.state ?? ''}:${last.summary.length}`;
      default:
        return `${last.id}:${last.kind}`;
    }
  })();
  const terminalTail = terminals?.length
    ? terminals.reduce((sum, entry) => sum + entry.output.length, 0)
    : 0;
  // Unified visibility-restore & content-growth follow effect (R7):
  // - On false -> true (or initial mount), runs restorePosition once (entering followBurst +
  //   convergeBottom when following, or restoring the exact reading anchor when scrolled up)
  //   without a competing second write in the same frame.
  // - While already active and following, snaps synchronously as content grows.
  useLayoutEffect(() => {
    const node = logRef.current;
    if (!node || !active) {
      activeRestoredRef.current = false;
      restorePendingRef.current = false;
      return;
    }
    if (!activeRestoredRef.current) {
      activeRestoredRef.current = true;
      restorePosition(node);
      return;
    }
    if (!followRef.current || scrollbarDragRef.current || node.clientHeight <= 0 || node.clientWidth <= 0) return;
    if (performance.now() - upIntentRef.current < USER_SCROLL_WINDOW_MS) return;
    scrollToBottomNow(node);
    scheduleFollowBottom();
  }, [active, snapshot.seq, timeline.length, segments.length, keyVersion, lastItemTail, terminalTail, restorePosition, scrollToBottomNow, scheduleFollowBottom]);

  // A host trim drops the oldest entries: keep scrolled-up reading position anchored.
  const firstKey = segments.length ? segmentKey(segments[0]) : null;
  const firstKeyRef = useRef(firstKey);
  useLayoutEffect(() => {
    const previous = firstKeyRef.current;
    firstKeyRef.current = firstKey;
    const node = logRef.current;
    const saved = anchorRef.current;
    if (previous === firstKey || !node || !active || followRef.current || !saved.key) return;
    const found = locateAnchor(saved);
    const item = found.index >= 0 ? virtualRef.current.measurementsCache[found.index] : undefined;
    if (!item) return;
    const target = item.start + (found.exact ? saved.offset : 0);
    if (Math.abs(node.scrollTop - target) > 1) {
      node.scrollTop = target;
      lastTopRef.current = node.scrollTop;
      lastHeightRef.current = node.scrollHeight;
    }
  }, [firstKey, active, locateAnchor]);

  // Follow new output through a fixed two-target ResizeObserver without 1-frame lag (R3, R4).
  useEffect(() => {
    const logNode = logRef.current;
    const innerNode = innerRef.current;
    if (!logNode || !innerNode || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (logNode.clientHeight <= 0 || logNode.clientWidth <= 0) return;
      // The pane was shown before it had a size: restore the position (with convergence when following) now that it has one (R7).
      if (restorePendingRef.current && activeRef.current) {
        restorePosition(logNode);
        return;
      }
      const maxTop = Math.max(0, logNode.scrollHeight - logNode.clientHeight);
      const clampedTop = Math.max(0, Math.min(logNode.scrollTop, maxTop));
      const distance = maxTop - clampedTop;
      const userUp = performance.now() - upIntentRef.current < USER_SCROLL_WINDOW_MS;
      if (followRef.current) {
        if (!scrollbarDragRef.current && activeRef.current && !userUp) {
          scrollToBottomNow(logNode);
          scheduleFollowBottom();
        }
        return;
      }
      // Content shrank (e.g. a process folded) or the pane grew so the viewport is already
      // at the bottom without scrollTop changing: no browser scroll event fires, so recover
      // auto-follow here instead of leaving "back to latest" stuck over the bottom row.
      if (!scrollbarDragRef.current && distance <= FOLLOW_SLACK && (maxTop <= FOLLOW_SLACK
        || (!followHoldRef.current && !userUp))) {
        resumeFollowing(logNode, false);
      }
    });
    observer.observe(logNode);
    observer.observe(innerNode);
    return () => observer.disconnect();
  }, [scrollToBottomNow, scheduleFollowBottom, resumeFollowing, restorePosition]);

  // Which waiting cards are in sight (R3). The log is virtual, so nothing observes every
  // row: on a scroll, a resize or a change of rows, one frame reads the rectangles of the
  // waiting cards alone (rarely more than a few). A card that is not rendered is out of sight.
  const pendingWatch = useMemo(
    () => pendingApprovalItems({ state: snapshot.state, pending: pendingList, timeline }),
    [snapshot.state, pendingList, timeline],
  );
  const pendingWatchRef = useRef(pendingWatch);
  pendingWatchRef.current = pendingWatch;
  const onPendingVisibilityRef = useRef(onPendingVisibility);
  onPendingVisibilityRef.current = onPendingVisibility;
  const pendingVisibleKeyRef = useRef('');
  const pendingFrameRef = useRef(0);
  const checkPendingVisibility = useCallback(() => {
    if (pendingFrameRef.current || !onPendingVisibilityRef.current) return;
    pendingFrameRef.current = window.requestAnimationFrame(() => {
      pendingFrameRef.current = 0;
      const log = logRef.current;
      const visible = new Set<string>();
      if (log && log.clientHeight > 0) {
        const box = log.getBoundingClientRect();
        for (const id of pendingWatchRef.current) {
          const node = findItemNode(log, id);
          if (!node) continue;
          if (pendingCardInSight(node, box)) visible.add(id);
        }
      }
      const key = [...visible].join('\n');
      if (key === pendingVisibleKeyRef.current) return;
      pendingVisibleKeyRef.current = key;
      onPendingVisibilityRef.current?.(visible);
    });
  }, []);
  useEffect(() => {
    const logNode = logRef.current;
    if (!logNode) return undefined;
    logNode.addEventListener('scroll', checkPendingVisibility, { passive: true });
    window.addEventListener('resize', checkPendingVisibility);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(checkPendingVisibility);
    observer?.observe(logNode);
    if (innerRef.current) observer?.observe(innerRef.current);
    return () => {
      logNode.removeEventListener('scroll', checkPendingVisibility);
      window.removeEventListener('resize', checkPendingVisibility);
      observer?.disconnect();
      if (pendingFrameRef.current) window.cancelAnimationFrame(pendingFrameRef.current);
      pendingFrameRef.current = 0;
    };
  }, [checkPendingVisibility]);
  useEffect(() => {
    if (!active) return;
    checkPendingVisibility();
  }, [pendingWatch, segments, active, checkPendingVisibility]);

  const visibleTurnIndex = useCallback(() => {
    if (!userTurns.length) return -1;
    const log = logRef.current;
    if (!log) return userTurns.length - 1;
    const logRect = log.getBoundingClientRect();
    const maxTop = Math.max(0, log.scrollHeight - log.clientHeight);
    if (maxTop > 8 && log.scrollTop >= maxTop - 4) {
      const lastEl = log.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(userTurns[userTurns.length - 1].id)}"]`);
      if (lastEl && lastEl.getBoundingClientRect().top < logRect.bottom - 12) {
        return userTurns.length - 1;
      }
    }
    const probeY = logRect.top + Math.min(96, logRect.height * 0.25);
    let best = -1;
    for (let index = 0; index < userTurns.length; index += 1) {
      const el = log.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(userTurns[index].id)}"]`);
      if (!el) continue;
      if (el.getBoundingClientRect().top <= probeY) best = index;
      else break;
    }
    if (best >= 0) return best;
    const virtualItems = virtualRef.current.getVirtualItems();
    if (virtualItems.length > 0) {
      const firstIndex = virtualItems[0].index;
      for (let index = userTurns.length - 1; index >= 0; index -= 1) {
        const segIdx = segmentsRef.current.findIndex((seg) => segmentKey(seg) === userTurns[index].id);
        if (segIdx >= 0 && segIdx <= firstIndex) return index;
      }
      return 0;
    }
    return userTurns.length - 1;
  }, [userTurns]);

  // Throttled scrollspy for Turn Outline: runs only while the Inspector is open (R6).
  const onActiveTurnChangeRef = useRef(onActiveTurnChange);
  onActiveTurnChangeRef.current = onActiveTurnChange;
  const activeTurnFrameRef = useRef(0);
  const lastActiveTurnIdRef = useRef<string | null | undefined>(undefined);
  // Holds an explicitly clicked/jumped turn until the user scrolls away, so short turns near
  // the bottom or streaming growth never pull the outline highlight back to a neighbour turn.
  const pinnedActiveTurnRef = useRef<{ itemId: string; settledTop: number | null } | null>(null);
  const scheduleActiveTurnReport = useCallback(() => {
    if (!trackActiveTurn || !active || activeTurnFrameRef.current) return;
    activeTurnFrameRef.current = window.requestAnimationFrame(() => {
      activeTurnFrameRef.current = 0;
      const turns = userTurnsRef.current;
      const log = logRef.current;
      const pinned = pinnedActiveTurnRef.current;
      let nextId: string | null = null;
      if (pinned) {
        const stillExists = turns.some((turn) => turn.id === pinned.itemId);
        const movedAway = pinned.settledTop != null && log != null && Math.abs(log.scrollTop - pinned.settledTop) > 24;
        if (!stillExists || movedAway) {
          pinnedActiveTurnRef.current = null;
        } else {
          nextId = pinned.itemId;
        }
      }
      if (!nextId) {
        nextId = turns.length > 0
          ? (turns[visibleTurnIndex()]?.id ?? turns[turns.length - 1].id)
          : null;
      }
      if (nextId !== lastActiveTurnIdRef.current) {
        lastActiveTurnIdRef.current = nextId;
        onActiveTurnChangeRef.current?.(nextId);
      }
    });
  }, [trackActiveTurn, active, visibleTurnIndex]);

  /**
   * Brings one item into view and then runs `run` on it. A row outside the rendered
   * range is scrolled to first; the item (inside a group that opens on the next
   * render, possibly) is then looked for over the following frames.
   */
  const reveal = useCallback((id: string, segmentId: string | null, run: (item: HTMLElement) => void, align: 'center' | 'start' = 'center') => {
    const node = logRef.current;
    if (!node) return;
    readerTookOver();
    stopPin();
    if (revealRef.current) window.cancelAnimationFrame(revealRef.current.frame);
    // A locate takes over from auto-follow even when the target is already mounted.
    if (followRef.current) {
      followRef.current = false;
      setFollowing(false);
      const tail = timelineRef.current[timelineRef.current.length - 1];
      setAnchor(tail ? { id: tail.id, textLength: tail.kind === 'message' ? tail.text.length : 0 } : null);
    }
    // Scrolls the row into the rendered range once. Also used when a row that was still
    // mounted at the start (kept only while it held focus, say) unmounts before the next frame.
    let scrolled = false;
    const bringIntoRange = () => {
      const host = logRef.current;
      if (scrolled || !host) return;
      scrolled = true;
      const index = keyIndex(segmentId ?? id);
      const target = index >= 0 ? virtualRef.current.measurementsCache[index] : undefined;
      if (target) {
        host.scrollTop = align === 'start'
          ? Math.max(0, target.start - 16)
          : Math.max(0, target.start + target.size / 2 - host.clientHeight / 2);
        lastTopRef.current = host.scrollTop;
        lastHeightRef.current = host.scrollHeight;
      }
    };
    if (!findItemNode(node, id)) bringIntoRange();
    let frames = 0;
    const attempt = () => {
      const item = logRef.current && findItemNode(logRef.current, id);
      if (item) {
        revealRef.current = null;
        run(item);
        return;
      }
      bringIntoRange();
      frames += 1;
      if (frames > REVEAL_FRAMES) {
        revealRef.current = null;
        if (pinnedActiveTurnRef.current?.itemId === id) pinnedActiveTurnRef.current = null;
        return;
      }
      if (revealRef.current) revealRef.current.frame = window.requestAnimationFrame(attempt);
    };
    revealRef.current = { id, frame: window.requestAnimationFrame(attempt), run };
  }, [keyIndex]);

  const syncCurrentFindMark = useCallback((itemId: string | null, occurrence: number): HTMLElement | null => {
    const root = logRef.current;
    if (!root) return null;
    const prev = root.querySelectorAll<HTMLElement>('mark[data-find-current]');
    const item = itemId ? findItemNode(root, itemId) : null;
    const marks = item ? item.querySelectorAll<HTMLElement>('mark') : null;
    const target = marks && marks.length > 0 ? (marks[occurrence] ?? marks[0]) : null;
    for (const node of prev) {
      if (node !== target) node.removeAttribute('data-find-current');
    }
    if (target && target.getAttribute('data-find-current') !== 'true') {
      target.setAttribute('data-find-current', 'true');
    }
    return target;
  }, []);

  // When find navigation targets an item, scroll to the matching mark (or container) once expanded.
  useEffect(() => {
    if (!activeFindItemId || !active) {
      syncCurrentFindMark(null, 0);
      return;
    }
    reveal(activeFindItemId, resolvedFindGroupId, (item) => {
      const mark = syncCurrentFindMark(activeFindItemId, activeFindOccurrence);
      (mark ?? item).scrollIntoView({ block: 'center' });
    });
  }, [activeFindItemId, activeFindOccurrence, resolvedFindGroupId, searchQuery, searchCase, active, reveal, findRevealRevision, syncCurrentFindMark]);

  /** Brings one item into view and highlights it for a moment (find, locate, a summary jump). */
  const scrollToItem = useCallback((id: string, options?: { focus?: boolean; groupId?: string; align?: 'center' | 'start' }) => {
    if (!logRef.current) return;
    const shouldFocus = options?.focus !== false;
    const groupId = groupIdByItem(segmentsRef.current).get(id) ?? options?.groupId ?? null;
    const isUserTurn = userTurnsRef.current.some((turn) => turn.id === id);
    const align = options?.align ?? (isUserTurn ? 'start' : 'center');
    if (isUserTurn) {
      pinnedActiveTurnRef.current = { itemId: id, settledTop: null };
      if (trackActiveTurn && active && lastActiveTurnIdRef.current !== id) {
        lastActiveTurnIdRef.current = id;
        onActiveTurnChangeRef.current?.(id);
      }
    } else {
      pinnedActiveTurnRef.current = null;
    }
    setLocatedId(id);
    setLocatedGroupId(groupId);
    setLocateNonce((value) => value + 1);
    window.clearTimeout(locateTimerRef.current);
    locateTimerRef.current = window.setTimeout(() => {
      setLocatedId((current) => (current === id ? null : current));
      setLocatedGroupId((current) => (current === groupId ? null : current));
    }, LOCATE_HIGHLIGHT_MS);
    reveal(id, groupId, (item) => {
      const host = logRef.current;
      if (align === 'start' && host) {
        const delta = item.getBoundingClientRect().top - host.getBoundingClientRect().top - 16;
        const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
        const nextTop = Math.max(0, Math.min(maxTop, host.scrollTop + delta));
        host.scrollTop = nextTop;
        lastTopRef.current = nextTop;
        lastHeightRef.current = host.scrollHeight;
        rememberPosition(host, maxTop <= FOLLOW_SLACK || maxTop - nextTop <= FOLLOW_SLACK);
        if (pinnedActiveTurnRef.current?.itemId === id) {
          pinnedActiveTurnRef.current = { itemId: id, settledTop: host.scrollTop };
        }
      } else {
        item.scrollIntoView({ block: 'center' });
      }
      if (shouldFocus) focusItemAction(item);
      scheduleActiveTurnReport();
    }, align);
  }, [reveal, trackActiveTurn, active, rememberPosition, scheduleActiveTurnReport]);

  locateItemRef.current = (id) => scrollToItem(id);

  /** Stops a jump or scheduled follow write when the reader takes over. */
  function stopPin() {
    // The reader takes over from a detail-view switch keeping their place too.
    if (detailFrameRef.current) {
      window.cancelAnimationFrame(detailFrameRef.current);
      detailFrameRef.current = 0;
    }
    if (pinFrameRef.current) window.cancelAnimationFrame(pinFrameRef.current);
    pinFrameRef.current = 0;
    followBurstRef.current = clearFollowBurst(followBurstRef.current);
    if (followRafRef.current) {
      window.cancelAnimationFrame(followRafRef.current);
      followRafRef.current = 0;
    }
  }

  /** Idempotent jump to latest (R7): never self-cancels an active convergence pin,
   *  arms the atomic Programmatic Follow Epoch, and locks onto the newest bottom immediately. */
  const jumpToLatest = useCallback(() => {
    const node = logRef.current;
    if (!node) return;
    readerTookOver();
    pinnedActiveTurnRef.current = null;
    if (detailFrameRef.current) {
      window.cancelAnimationFrame(detailFrameRef.current);
      detailFrameRef.current = 0;
    }
    if (revealRef.current) {
      window.cancelAnimationFrame(revealRef.current.frame);
      revealRef.current = null;
    }
    scrollbarDragRef.current = false;
    upIntentRef.current = -Infinity;
    const now = performance.now();
    downIntentRef.current = now;
    followBurstRef.current = beginFollowBurst(followBurstRef.current, {
      now,
      currentTop: node.scrollTop,
      durationMs: JUMP_PIN_MS,
      settling: true,
      isJumpGesture: true,
    });
    setFocusedKey(null);
    if (innerRef.current?.contains(document.activeElement) && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    followRef.current = true;
    setFollowing(true);
    setAnchor(null);
    scrollToBottomNow(node);
    scheduleFollowBottom();
    rememberPosition(node, true);
    convergeBottom();
    scheduleActiveTurnReport();
  }, [readerTookOver, rememberPosition, scrollToBottomNow, scheduleFollowBottom, scheduleActiveTurnReport]);

  useEffect(() => {
    if (!trackActiveTurn || !active) {
      if (activeTurnFrameRef.current) {
        window.cancelAnimationFrame(activeTurnFrameRef.current);
        activeTurnFrameRef.current = 0;
      }
      lastActiveTurnIdRef.current = undefined;
      pinnedActiveTurnRef.current = null;
      return undefined;
    }
    const logNode = logRef.current;
    if (!logNode) return undefined;
    scheduleActiveTurnReport();
    logNode.addEventListener('scroll', scheduleActiveTurnReport, { passive: true });
    window.addEventListener('resize', scheduleActiveTurnReport);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleActiveTurnReport);
    observer?.observe(logNode);
    if (innerRef.current) observer?.observe(innerRef.current);
    return () => {
      logNode.removeEventListener('scroll', scheduleActiveTurnReport);
      window.removeEventListener('resize', scheduleActiveTurnReport);
      observer?.disconnect();
      if (activeTurnFrameRef.current) {
        window.cancelAnimationFrame(activeTurnFrameRef.current);
        activeTurnFrameRef.current = 0;
      }
    };
  }, [trackActiveTurn, active, userTurns.length, scheduleActiveTurnReport]);

  const jumpTurn = useCallback((delta: -1 | 1) => {
    if (userTurns.length < 2) return false;
    const pinnedId = pinnedActiveTurnRef.current?.itemId;
    const pinnedIndex = pinnedId ? userTurns.findIndex((turn) => turn.id === pinnedId) : -1;
    const currentVisible = pinnedIndex >= 0 ? pinnedIndex : visibleTurnIndex();
    const base = currentVisible >= 0
      ? currentVisible
      : (lastTurnJumpRef.current ?? (delta < 0 ? userTurns.length : -1));
    const next = Math.max(0, Math.min(userTurns.length - 1, base + delta));
    lastTurnJumpRef.current = next;
    scrollToItem(userTurns[next].id, TURN_SCROLL_OPTIONS);
    scheduleActiveTurnReport();
    return true;
  }, [userTurns, visibleTurnIndex, scrollToItem, scheduleActiveTurnReport]);

  useImperativeHandle(ref, () => ({ scrollToItem, jumpToLatest, jumpTurn }), [scrollToItem, jumpToLatest, jumpTurn]);

  /** Short non-blocking measurement convergence after jumpToLatest or visibility restore (R4, R7):
   *  keeps syncing to bottom while unmeasured virtual rows mount and measure, without timing out
   *  follow protection during continuous streaming or blocking genuine user upward scrolls. */
  function convergeBottom() {
    if (pinFrameRef.current) return;
    let lastHeight = -1;
    let stable = 0;
    let frames = 0;
    const settle = () => {
      pinFrameRef.current = 0;
      const target = logRef.current;
      if (!target || !followRef.current || scrollbarDragRef.current
        || performance.now() - upIntentRef.current < USER_SCROLL_WINDOW_MS) {
        return;
      }
      if (target.clientHeight <= 0 || target.clientWidth <= 0) {
        restorePendingRef.current = true;
        return;
      }
      scrollToBottomNow(target);
      const distance = target.scrollHeight - target.scrollTop - target.clientHeight;
      const lastIndex = segmentsRef.current.length - 1;
      const lastRowMounted = lastIndex < 0 || Boolean(innerRef.current?.querySelector(`[data-acp-row][data-index="${lastIndex}"]`));
      const heightDelta = lastHeight < 0 ? 0 : target.scrollHeight - lastHeight;
      lastHeight = target.scrollHeight;
      frames += 1;
      const step = evaluateConvergenceStep({
        distance,
        lastRowMounted,
        heightDelta,
        stableFrames: stable,
        totalFrames: frames,
        streaming: runningRef.current,
        maxFrames: CONVERGE_FRAMES,
      });
      stable = step.nextStable;
      if (step.done) {
        followBurstRef.current = settleFollowBurst(followBurstRef.current, {
          now: performance.now(),
          currentTop: target.scrollTop,
          tailGraceMs: FOLLOW_WRITE_GRACE_MS,
        });
        rememberPosition(target, true);
        return;
      }
      pinFrameRef.current = window.requestAnimationFrame(settle);
    };
    pinFrameRef.current = window.requestAnimationFrame(settle);
  }

  const anchorIndex = anchor ? timeline.findIndex((item) => item.id === anchor.id) : -1;
  const anchorItem = anchorIndex >= 0 ? timeline[anchorIndex] : null;
  const anchorGrowth = !following && anchor && anchorItem?.kind === 'message'
    ? Math.max(0, anchorItem.text.length - anchor.textLength)
    : 0;
  const unreadItems = following || anchor == null
    ? 0
    : (() => {
      const start = anchorIndex >= 0 ? anchorIndex + 1 : 0;
      let count = 0;
      for (let index = start; index < timeline.length; index += 1) {
        const item = timeline[index];
        // A normal end_turn marker renders nothing; never show "1" unread for an invisible turn close.
        if (item.kind === 'turn' && item.reason === 'end_turn') continue;
        count += 1;
      }
      return count;
    })();
  const unread = unreadItems > 0 ? unreadItems : (anchorGrowth > 0 ? 1 : 0);
  // A streamed reply is one item whose text keeps growing, so the item count alone
  // under-reports a long answer; include incremental growth on the anchor item itself (R7).
  const unreadChars = following || anchor == null
    ? 0
    : (() => {
      const start = anchorIndex >= 0 ? anchorIndex + 1 : 0;
      let total = anchorGrowth;
      for (let index = start; index < timeline.length; index += 1) {
        const item = timeline[index];
        if (item.kind === 'message') total += item.text.length;
      }
      return total;
    })();

  function renderDirectoryChip() {
    if (!snapshot.directory) return null;
    const directory = displayPath(snapshot.directory);
    return <button
      type="button"
      className={styles.emptyDir}
      data-copied={dirCopied || undefined}
      title={dirCopied ? t('sessions.acpCopied') : t('sessions.acpCopyDirHint', { path: directory })}
      onClick={() => {
        void writeClipboard(directory).then((ok) => {
          if (!ok) return;
          setDirCopied(true);
          window.clearTimeout(dirCopyTimerRef.current);
          dirCopyTimerRef.current = window.setTimeout(() => setDirCopied(false), 1600);
        });
      }}
    >
      <Icon name="folder" size={12} />
      <span>{directory}</span>
      <Icon name={dirCopied ? 'check' : 'copy'} size={11} className={styles.emptyDirCopy} />
    </button>;
  }

  function renderEmptyState() {
    if (snapshot.state === 'starting') {
      return <div className={styles.emptyCard} data-acp-empty="starting" role="status">
        <div className={styles.emptyHead}>
          <span className={styles.emptySpinner} aria-hidden="true"><Icon name="refresh" size={18} /></span>
          <strong className={styles.emptyTitle}>{t('sessions.acpStartingTitle', { tool: toolName })}</strong>
        </div>
        <p className={styles.emptyHint}>{t('sessions.acpStartingHint')}</p>
        {renderDirectoryChip()}
      </div>;
    }
    if (login) {
      return <div className={styles.emptyCard} data-acp-empty="auth_required" role="status">
        <div className={styles.emptyHead}>
          <span className={styles.emptyLockDot} aria-hidden="true"><Icon name="lock" size={18} /></span>
          <strong className={styles.emptyTitle}>{t('sessions.acpLoginTitle', { tool: toolName })}</strong>
        </div>
        <p className={styles.emptyHint}>{t('sessions.acpLoginHint')}</p>
        {renderDirectoryChip()}
      </div>;
    }
    if (live) {
      const hasCommands = (snapshot.commands?.length ?? 0) > 0;
      const canListFiles = snapshot.services?.files ?? !snapshot.projectId?.startsWith('remote:');
      const mentionAvailable = !!onQuickTrigger && canListFiles;
      const hasQuickActions = (hasCommands && onQuickTrigger) || mentionAvailable || onOpenPromptPicker;
      return <div className={styles.emptyCard} data-acp-empty="ready">
        <div className={styles.emptyHead}>
          <span className={styles.emptyReadyDot} data-has-tool={toolId ? 'true' : undefined} aria-hidden="true">
            {toolId ? <ToolIcon toolId={toolId} size={28} /> : <Icon name="sparkle" size={22} />}
            <span className={styles.emptyStatusBadge} />
          </span>
          <div className={styles.emptyCopy}>
            <strong className={styles.emptyTitle}>{t('sessions.acpReadyTitle', { tool: toolName })}</strong>
            <p className={styles.emptyHint}>{t('sessions.acpReadyHint')}</p>
          </div>
        </div>
        {renderDirectoryChip()}
        {hasQuickActions && <div className={styles.emptyActions}>
          {hasCommands && onQuickTrigger && <button type="button" className={styles.emptyAction} onClick={() => onQuickTrigger('/')}>
            <span className={styles.emptyActionIcon} aria-hidden="true"><Icon name="command" size={14} /></span>
            <span className={styles.emptyActionText}>
              <span className={styles.emptyActionLabel}>{t('sessions.acpQuickCommand')}</span>
              <span className={styles.emptyActionDesc}>{t('sessions.acpQuickCommandDesc', { defaultValue: '浏览内置指令' })}</span>
            </span>
            <kbd className={styles.emptyActionKey} aria-hidden="true">/</kbd>
          </button>}
          {mentionAvailable && <button type="button" className={styles.emptyAction} onClick={() => onQuickTrigger('@')}>
            <span className={styles.emptyActionIcon} aria-hidden="true"><Icon name="atSign" size={14} /></span>
            <span className={styles.emptyActionText}>
              <span className={styles.emptyActionLabel}>{t('sessions.acpQuickMention')}</span>
              <span className={styles.emptyActionDesc}>{t('sessions.acpQuickMentionDesc', { defaultValue: '引用工作区文件' })}</span>
            </span>
            <kbd className={styles.emptyActionKey} aria-hidden="true">@</kbd>
          </button>}
          {onOpenPromptPicker && <button type="button" className={styles.emptyAction} onClick={onOpenPromptPicker}>
            <span className={styles.emptyActionIcon} aria-hidden="true"><Icon name="library" size={14} /></span>
            <span className={styles.emptyActionText}>
              <span className={styles.emptyActionLabel}>{t('sessions.acpQuickPrompts')}</span>
              <span className={styles.emptyActionDesc}>{t('sessions.acpQuickPromptsDesc', { defaultValue: '插入常用模板' })}</span>
            </span>
          </button>}
        </div>}
        <div className={styles.emptyShortcuts} aria-hidden="true">
          <span><kbd>Enter</kbd> {t('sessions.acpKeySend')}</span>
          <span><kbd>Shift</kbd>+<kbd>Enter</kbd> {t('sessions.acpKeyNewline')}</span>
          <span><kbd>Esc</kbd> {t('sessions.acpStop')}</span>
        </div>
      </div>;
    }
    const failed = snapshot.state === 'failed';
    return <div className={styles.emptyCard} data-acp-empty={snapshot.state} role="status">
      <div className={styles.emptyHead}>
        <span className={failed ? styles.emptyFailedDot : styles.emptyEndedDot} aria-hidden="true">
          <Icon name={failed ? 'alert' : 'info'} size={18} />
        </span>
        <strong className={styles.emptyTitle}>{t(failed ? 'sessions.acpFailedTitle' : 'sessions.acpEndedTitle')}</strong>
      </div>
      <p className={styles.emptyHint}>{t('sessions.acpEndedHint')}</p>
      {renderDirectoryChip()}
    </div>;
  }

  // A hidden pane clears its rows shortly after hiding; its scroll container keeps its full height.
  const rows = renderRows ? virtualizer.getVirtualItems() : [];
  const renderedRowsKey = activeFindItemId ? rows.map((row) => String(row.key)).join('\u0000') : '';
  // Keep data-find-current synchronized even when virtualized rows unmount and remount (R7).
  useLayoutEffect(() => {
    if (!activeFindItemId || !active || !searchQuery.trim()) {
      syncCurrentFindMark(null, 0);
      return;
    }
    const found = syncCurrentFindMark(activeFindItemId, activeFindOccurrence);
    if (!found) {
      const frame = window.requestAnimationFrame(() => {
        syncCurrentFindMark(activeFindItemId, activeFindOccurrence);
      });
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [activeFindItemId, activeFindOccurrence, searchQuery, searchCase, active, findRevealRevision, renderedRowsKey, syncCurrentFindMark]);
  const total = virtualizer.getTotalSize();
  const padTop = rows.length ? Math.round(rows[0].start - metrics.margin) : 0;
  const padBottom = rows.length ? Math.max(0, Math.round(total - (rows[rows.length - 1].end - metrics.margin))) : Math.round(total);
  const contains = (key: string, id: string | null) => !!id && (key === id || groupByItem?.get(id) === key || turnKeyByNoticeId.get(id) === key);

  const showJumpLatest = !following && timeline.length > 0;
  const jumpButton = <button
    type="button"
    className={styles.jumpLatest}
    data-acp-jump=""
    data-acp-jump-latest=""
    data-has-unread={(unread > 0 || unreadChars > 0) || undefined}
    data-unread-chars={unreadChars > 0 ? unreadChars : undefined}
    // Jump on primary pointer press so streaming counter updates never swallow the release;
    // trailing click within 400ms is deduplicated while keyboard (detail === 0) and touch still fire (R7).
    onPointerDown={(event) => {
      if (event.button !== 0 || event.pointerType === 'touch') return;
      event.preventDefault();
      lastJumpPointerAtRef.current = performance.now();
      jumpToLatest();
    }}
    onClick={(event) => {
      const pointerType = (event.nativeEvent as PointerEvent).pointerType;
      if (event.detail !== 0 && pointerType !== 'touch' && performance.now() - lastJumpPointerAtRef.current < 400) {
        return;
      }
      jumpToLatest();
    }}
  >
    <Icon name="arrowDown" size={13} />
    <span>{t('sessions.acpJumpLatest')}</span>
    {unread > 0 && <span className={styles.unread} aria-label={t('sessions.acpUnread', { count: unread })}>{unread > 99 ? '99+' : unread}</span>}
    {unreadChars >= 400
      ? <span className={styles.unreadSize}>{t('sessions.acpUnreadSize', { size: Math.round(unreadChars / 10) * 10 })}</span>
      : anchorGrowth > 0 && unreadItems === 0 && unreadChars > 0
        ? <span className={styles.unreadSize}>{t('sessions.acpUnreadStreaming')}</span>
        : null}
  </button>;

  return <div
    ref={frameRef}
    className={styles.timelineFrame}
    data-acp-timeline-frame=""
    data-find-open={findOpen || undefined}
    data-has-jump={showJumpLatest || undefined}
  >
    <div
      ref={logRef}
      className={styles.timeline}
      role="log"
      aria-live={following ? 'polite' : 'off'}
      aria-label={t('sessions.acpLog', { tool: toolName })}
      tabIndex={0}
      // Only the primary button finishes a selection: the release of a right-click comes
      // after its menu opened, and must not bring the bar back over it.
      // (A Ctrl+click on macOS is a primary-button release after a context menu.)
      onMouseUp={(event) => {
        const afterMenu = contextMenuReleaseRef.current;
        contextMenuReleaseRef.current = false;
        if (event.button === 0 && !afterMenu) readSelectionBar();
      }}
      onContextMenu={() => {
        contextMenuReleaseRef.current = true;
        setSelectionBar(null);
      }}
      onKeyUp={(event) => {
        if (event.shiftKey && event.key.startsWith('Arrow')) readSelectionBar();
      }}
      onWheel={(event) => {
        if (event.deltaY !== 0) readerTookOver();
        if (event.deltaY < 0) {
          if (innerCanScrollInDirection(event.target, event.currentTarget, event.deltaY)) {
            return;
          }
          const now = performance.now();
          // Ignore residual macOS trackpad momentum ticks immediately after an explicit jumpToLatest click (R7).
          if (shouldIgnoreJumpInertia(followBurstRef.current, {
            now,
            deltaY: event.deltaY,
            graceMs: JUMP_INERTIA_GRACE_MS,
            threshold: JUMP_INERTIA_THRESHOLD,
          })) {
            return;
          }
          pinnedActiveTurnRef.current = null;
          stopPin();
          downIntentRef.current = -Infinity;
          upIntentRef.current = now;
          return;
        }
        if (event.deltaY > 0 && !innerCanScrollInDirection(event.target, event.currentTarget, event.deltaY)) {
          pinnedActiveTurnRef.current = null;
          upIntentRef.current = -Infinity;
          downIntentRef.current = performance.now();
          const node = event.currentTarget;
          if (!followRef.current && node.clientHeight > 0
            && node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_SLACK) {
            resumeFollowing(node, true);
          }
        }
      }}
      onPointerDown={(event) => {
        contextMenuReleaseRef.current = false;
        if (event.target === event.currentTarget) {
          const rect = event.currentTarget.getBoundingClientRect();
          const nearScrollbar = event.clientX >= rect.right - 22 || event.clientX <= rect.left + 22;
          if (nearScrollbar) {
            readerTookOver();
            pinnedActiveTurnRef.current = null;
            stopPin();
            scrollbarDragRef.current = true;
          }
        }
      }}
      onTouchStart={(event) => {
        readerTookOver();
        stopPin();
        touchStartYRef.current = event.touches[0]?.clientY ?? null;
      }}
      onTouchMove={(event) => {
        const startY = touchStartYRef.current;
        const currentY = event.touches[0]?.clientY;
        if (startY != null && currentY != null && Math.abs(currentY - startY) > 2) {
          pinnedActiveTurnRef.current = null;
        }
        if (startY != null && currentY != null && currentY > startY + 2) {
          downIntentRef.current = -Infinity;
          upIntentRef.current = performance.now();
        } else if (startY != null && currentY != null && currentY < startY - 2) {
          upIntentRef.current = -Infinity;
          downIntentRef.current = performance.now();
        }
      }}
      onTouchEnd={() => {
        touchStartYRef.current = null;
      }}
      onKeyDown={(event) => {
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          if (isEditableTarget(event.target)) return;
          if (userTurns.length >= 2) {
            event.preventDefault();
            jumpTurn(event.key === 'ArrowUp' ? -1 : 1);
            return;
          }
        }
        if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home' || (event.key === ' ' && event.shiftKey)) {
          readerTookOver();
          pinnedActiveTurnRef.current = null;
          stopPin();
          downIntentRef.current = -Infinity;
          upIntentRef.current = performance.now();
          return;
        }
        if (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === 'End' || (event.key === ' ' && !event.shiftKey)) {
          readerTookOver();
          pinnedActiveTurnRef.current = null;
          upIntentRef.current = -Infinity;
          downIntentRef.current = performance.now();
          const node = event.currentTarget;
          if (!followRef.current && node.clientHeight > 0
            && (event.key === 'End' || node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_SLACK)) {
            resumeFollowing(node, true);
          }
        }
      }}
      onScroll={(event) => {
        if (selectionBar) setSelectionBar(null);
        const node = event.currentTarget;
        if (!active || node.clientHeight === 0) return;
        const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
        // Clamp against macOS WebKit rubber-band overscroll so bounce-back from beyond
        // maxTop never registers as a user upward scroll.
        const clampedTop = Math.max(0, Math.min(node.scrollTop, maxTop));
        const prevTop = lastTopRef.current;
        const prevHeight = lastHeightRef.current;
        const prevClientHeight = lastClientHeightRef.current;
        const shrink = Math.max(0, prevHeight - node.scrollHeight);
        if (scrollbarDragRef.current) {
          if (clampedTop < prevTop - shrink - 1) {
            downIntentRef.current = -Infinity;
            upIntentRef.current = performance.now();
          } else if (clampedTop > prevTop + 1) {
            upIntentRef.current = -Infinity;
            downIntentRef.current = performance.now();
          }
        }
        const now = performance.now();
        const userUp = now - upIntentRef.current < USER_SCROLL_WINDOW_MS;
        const userDown = now - downIntentRef.current < USER_SCROLL_WINDOW_MS;
        const decision = evaluateScrollFollowTransition({
          following: followRef.current,
          followHold: followHoldRef.current,
          scrollTop: clampedTop,
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
          prevTop,
          prevHeight,
          prevClientHeight,
          userUp,
          userDown,
          scrollbarDrag: scrollbarDragRef.current,
          pinning: pinFrameRef.current !== 0
            || isFollowBurstActive(followBurstRef.current, {
              now,
              scrollTop: clampedTop,
              userUp,
              scrollbarDrag: scrollbarDragRef.current,
            }),
          slack: FOLLOW_SLACK,
        });
        if (decision.clearFollowHold) {
          followHoldRef.current = false;
          anchorHeldRef.current = false;
        }
        if (decision.snapToBottom) {
          scrollToBottomNow(node);
        } else {
          const nextMaxTop = Math.max(0, node.scrollHeight - node.clientHeight);
          lastTopRef.current = Math.max(0, Math.min(node.scrollTop, nextMaxTop));
          lastHeightRef.current = node.scrollHeight;
          lastClientHeightRef.current = node.clientHeight;
        }
        // A saved position that could not be restored stays until the reader moves.
        if (!anchorHeldRef.current) rememberPosition(node, decision.atBottom);
        if (decision.atBottom === followRef.current) return;
        followRef.current = decision.atBottom;
        setFollowing(decision.atBottom);
        const tail = timeline[timeline.length - 1];
        setAnchor(decision.atBottom || !tail ? null : { id: tail.id, textLength: tail.kind === 'message' ? tail.text.length : 0 });
      }}
    >
      <div
        ref={innerRef}
        className={styles.timelineInner}
        data-empty={!timeline.length || undefined}
        data-acp-rows={rows.length}
        data-acp-partial={renderRows && segmentCount <= FULL_RENDER_MAX_SEGMENTS && fullFrom > 0 ? '' : undefined}
        style={timeline.length ? { paddingTop: padTop, paddingBottom: padBottom } : undefined}
        onFocus={(event) => {
          const row = (event.target as HTMLElement).closest<HTMLElement>('[data-acp-row]');
          const key = row?.dataset.acpRow ?? null;
          if (key !== focusedKey) setFocusedKey(key);
        }}
        onBlur={(event) => {
          if (!innerRef.current?.contains(event.relatedTarget as Node | null)) setFocusedKey(null);
        }}
      >
        {!timeline.length && renderEmptyState()}
        <TimelineFollowContext.Provider value={suspendFollow}>
        {rows.map((row, position) => {
          const segment = segments[row.index];
          if (!segment) return null;
          const key = String(row.key);
          const forced = segment.kind !== 'item' && (resolvedFindGroupId === key || locatedGroupId === key);
          // A focused row or an idle-rendered tail can sit outside the viewport range.
          // Reserve the skipped rows between them as well as those above and below.
          const previous = rows[position - 1];
          const gap = previous && previous.index + 1 < row.index ? row.start - previous.end - metrics.gap : 0;
          return <div key={key} ref={virtualizer.measureElement} data-index={row.index} data-acp-row={key} className={styles.segmentRow}
            style={gap > 0 ? { marginTop: gap } : undefined}>
            <SegmentRow
              segment={segment}
              retry={canRetry && retryTarget && segment.kind === 'item' && segment.item.id === retryTarget.turnItemId ? retryTarget : null}
              regenerate={canRegenerate && regenerateTarget && segment.kind === 'item' && segment.item.id === regenerateTarget.turnItemId ? regenerateTarget : null}
              editing={editingMessage && segment.kind === 'item' && segment.item.id === editingMessage.messageId ? editingMessage : null}
              pairedNotice={segment.kind === 'item' && segment.item.kind === 'turn' ? noticeByTurnItemId.get(segment.item.id) : undefined}
              endedTurn={!!endedTurnId && segment.kind === 'item' && segment.item.id === endedTurnId}
              head={heads.has(key)}
              toolName={toolName}
              snapshot={rowSnapshot}
              busyKey={busyKey}
              handlers={handlers}
              canOpenPath={!!onOpenPath}
              canOpenExternal={!!onOpenExternal}
              resolveImage={resolveImage}
              canReuse={canReuse}
              canBranch={canBranch}
              branchDisabled={branchDisabled}
              branchTitle={branchTitle}
              editResend={editResend}
              editResendTitle={editResendTitle}
              dockedAskUser={dockedAskUser}
              dockedApprovals={dockedApprovals}
              canFocusActionDock={!!onFocusActionDock}
              renderMarkdown={renderMarkdown}
              streamingId={streamingId}
              activeFindItemId={contains(key, activeFindItemId) ? activeFindItemId : null}
              locatedId={contains(key, locatedId) ? locatedId : null}
              locateNonce={contains(key, locatedId) ? locateNonce : 0}
              findRevealRevision={contains(key, activeFindItemId) ? findRevealRevision : 0}
              revealScope={revealScope}
              forced={forced}
              searchQuery={searchQuery}
              searchCase={searchCase}
            />
          </div>;
        })}
        </TimelineFollowContext.Provider>
      </div>
      {!acpHasTopLevelTimelinePlan(snapshot) && snapshot.plan.length > 0 && <div className={styles.inlinePlanWrap}>
        <AcpPlan entries={snapshot.plan} />
      </div>}
    </div>
    {selectionBar && <div
      className={styles.selectionBar}
      data-acp-selection-bar=""
      data-placement={selectionBar.below ? 'below' : 'above'}
      style={{ top: selectionBar.top, left: selectionBar.left }}
      role="toolbar"
      aria-label={canQuoteSelection ? t('sessions.acpSelectionQuote') : t('sessions.acpSelectionCopy')}
      onMouseDown={(event) => event.preventDefault()}
    >
      {canQuoteSelection && <>
        <button
          type="button"
          className={styles.selectionAction}
          data-acp-selection-quote=""
          onClick={() => {
            const text = selectionBar.text;
            setSelectionBar(null);
            window.getSelection()?.removeAllRanges();
            onQuoteMessage(text);
          }}
        >
          <Icon name="quote" size={12} />
          <span>{t('sessions.acpSelectionQuote')}</span>
        </button>
        <span className={styles.selectionSep} aria-hidden="true" />
      </>}
      <button
        type="button"
        className={styles.selectionAction}
        data-acp-selection-copy=""
        data-copied={selectionCopied || undefined}
        onClick={() => {
          void writeClipboard(selectionBar.text).then((ok) => {
            if (!ok) return;
            setSelectionCopied(true);
            window.clearTimeout(selectionCopyTimerRef.current);
            selectionCopyTimerRef.current = window.setTimeout(() => {
              setSelectionCopied(false);
              setSelectionBar(null);
            }, 900);
          });
        }}
      >
        <Icon name={selectionCopied ? 'check' : 'copy'} size={12} />
        <span>{selectionCopied ? t('sessions.acpCopied') : t('sessions.acpSelectionCopy')}</span>
      </button>
    </div>}
    {showJumpLatest && (jumpDock ? createPortal(jumpButton, jumpDock) : jumpButton)}
    {!onOpenDiff && fallbackDiff && <AcpDiffDrawer
      open
      mode="overlay"
      files={fallbackDiff.files}
      activePath={fallbackDiff.activePath}
      directory={snapshot.directory}
      onSelectPath={(path) => setFallbackDiff((current) => (current ? { ...current, activePath: path } : null))}
      onClose={() => setFallbackDiff(null)}
      onLocateStep={(stepId) => {
        setFallbackDiff(null);
        scrollToItem(stepId);
      }}
      onOpenPath={onOpenPath}
    />}
  </div>;
}));

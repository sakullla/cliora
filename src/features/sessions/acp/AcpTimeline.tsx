import { forwardRef, memo, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { writeClipboard } from '../../../lib/clipboard';
import { displayPath } from '../../../lib/paths';
import { isEditableTarget } from '../../../lib/shortcut';
import type { AcpCompaction, AcpMediaRecord, AcpMessage as AcpMessageItem, AcpSessionSnapshot, AcpSubagentHistory, AcpTerminal, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable, acpFailureCause, acpIsLive, acpNeedsLogin, acpTurnKey, streamingMessageId } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpAutoApproval } from './AcpAutoApproval';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDiffDrawer } from './AcpDiffDrawer';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { unfinishedTurnEnd } from './AcpEndedBar';
import { AcpMessage } from './AcpMessage';
import { AcpPermissionCard } from './AcpPermissionCard';
import { AcpMoreMenu, useMenuCopy } from './AcpMoreMenu';
import { AcpProcess } from './AcpProcess';
import { AcpStartupGroup } from './AcpStartupGroup';
import { AcpStep } from './AcpStep';
import { AcpSubagentCard } from './AcpSubagentCard';
import { AcpSubagentGroup } from './AcpSubagentGroup';
import { AcpSessionContext } from './acpImageCache';
import { composerCapabilities } from './composerModel';
import { carriesInboundImage } from './acpMediaModel';
import { AcpTerminalLookupContext, createAcpTerminalRegistry, readViewSetting, TimelineFollowContext, writeViewSetting, type AcpTerminalRegistry, type AcpTimelineRowState } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import { acpRegenerateTarget, acpRetryTarget, type AcpRegenerateTarget, type AcpRetryTarget } from './acpSummary';
import {
  elicitationDecisionKey,
  elicitationResolvedSummary,
  elicitationResolvedTitleKey,
  pendingApprovalItems,
  previewText,
  visibleControls,
} from './acpView';
import type { ChangedFileEntry } from './changedFilesModel';
import { agentHeadIds, createSegmentBuilder, groupIdByItem, isAutoApprovalCode, segmentKey, segmentOptions, type ProcessActivity, type SubagentSegment, type TimelineSegment } from './timelineModel';
import { readScrollPlace, readStickyScrollMemory, useStickyScroll } from './useStickyScroll';
import styles from './acp.module.css';

export { acpRetryTarget, type AcpRetryTarget };

const EMPTY_TERMINALS: AcpTerminal[] = [];
const LOCATE_HIGHLIGHT_MS = 1400;
/** Number of recent segments rendered initially for very long conversations; older turns expand on demand. */
export const FULL_RENDER_MAX_SEGMENTS = 140;
const EARLIER_BATCH_SIZE = 60;
/** A timeline that mounts shows these rows around the reader at once and the rest over the next frames. */
const FIRST_ROWS = 12;
const FILL_ROWS = 12;
const LIMIT_SETTING = 'timeline:limit';
const UNREAD_SETTING = 'timeline:unread';

let revealScopes = 0;

export type AcpTimelineHandle = {
  /** Bring one item into view, briefly highlight it, and optionally focus its first action button. */
  scrollToItem: (id: string, options?: { focus?: boolean; groupId?: string; align?: 'center' | 'start' }) => void;
  /** Jump straight to the latest output and resume auto-follow. */
  jumpToLatest: () => void;
  /** Step to the previous (-1) or next (+1) user turn relative to the viewport. */
  jumpTurn: (delta: -1 | 1) => boolean;
};

type AcpNoticeItem = Extract<AcpTimelineItem, { kind: 'notice' }>;

function subagentContainsItem(sub: SubagentSegment, targetId: string): boolean {
  if (sub.item.id === targetId || sub.dispatch?.id === targetId) return true;
  if (sub.children.some((child) => child.id === targetId)) return true;
  return (sub.nestedSubagents ?? []).some((nested) => subagentContainsItem(nested, targetId));
}

function segmentContainsItem(segment: TimelineSegment, targetId: string | null): boolean {
  if (!targetId) return false;
  switch (segment.kind) {
    case 'item':
      return segment.item.id === targetId;
    case 'startup':
    case 'toolGroup':
      return segment.items.some((item) => item.id === targetId);
    case 'process': {
      const entries = segment.richEntries ?? segment.entries ?? segment.items;
      return entries.some((entry) => (
        entry.kind === 'subagent' && 'children' in entry
          ? subagentContainsItem(entry as SubagentSegment, targetId)
          : entry.id === targetId
      ));
    }
    case 'subagent':
      return subagentContainsItem(segment, targetId);
    case 'subagentGroup':
      return segment.subagents.some((sub) => subagentContainsItem(sub, targetId));
  }
}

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
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => (
    run.hit ? <mark key={index} className={styles.findMark}>{run.text}</mark> : run.text
  ));
}

function findItemNode(container: HTMLElement, id: string): HTMLElement | null {
  return [...container.querySelectorAll<HTMLElement>('[data-item-id]')].find((el) => el.dataset.itemId === id) ?? null;
}

/** A reply can be much taller than the viewport. Center the requested occurrence,
 *  including in a scrollable code block, in the lines left visible by Find. */
function revealOccurrence(log: HTMLElement, row: HTMLElement) {
  log.style.removeProperty('--find-offset');
  const viewport = log.getBoundingClientRect();
  const find = log.closest('[data-grid-topology]')?.querySelector('[data-find-mode]')?.getBoundingClientRect();
  const mark = row.querySelector<HTMLElement>('mark[data-find-current]');
  const target = mark ?? row;
  const spot = target.getBoundingClientRect();
  const inset = find && find.left < spot.right && find.right > spot.left && find.top < viewport.top + viewport.height / 2
    ? Math.max(0, Math.min(viewport.height - 32, find.bottom - viewport.top + 8))
    : 0;
  // Only the first lines can need extra headroom when the scroll is already at zero.
  const top = spot.top - viewport.top + log.scrollTop;
  if (top < inset) {
    const padding = parseFloat(getComputedStyle(log).paddingTop);
    log.style.setProperty('--find-offset', `${padding + inset - top}px`);
  }
  mark?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const rect = target.getBoundingClientRect();
  const room = viewport.height - inset;
  log.scrollTop += rect.top - viewport.top - inset - Math.max(0, (room - rect.height) / 2);
}

function focusItemAction(item: HTMLElement) {
  const card = item.matches('[data-card]') ? item : item.querySelector<HTMLElement>('[data-card]');
  (card ?? item).querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
}

function pendingCardInSight(node: HTMLElement, box: DOMRect): boolean {
  const rect = node.getBoundingClientRect();
  if (rect.height <= 0) return false;
  const shown = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
  if (shown <= 0) return false;
  return shown >= Math.min(rect.height, box.height) / 2;
}

function cleanFailedTurnDetail(text: string): string {
  return text.replace(/^(?:agent\s*未能完成本轮[：:]\s*|The agent could not finish this turn:\s*)/i, '').trim() || text;
}

function cleanTurnError(reason: string, text: string): string {
  return reason === 'failed' ? cleanFailedTurnDetail(text) : text.trim();
}

/** A turn that did not finish: send it again, with the rest in the menu beside it. */
function TurnRetryActions({ detail, onRetry, onEdit }: { detail: string; onRetry: () => void; onEdit: () => void }) {
  const { t } = useTranslation();
  const [copyResult, copy] = useMenuCopy();
  return <div className={styles.turnRetry} data-acp-turn-retry="">
    <button type="button" className={styles.action} data-variant="secondary" data-acp-retry="send" onClick={onRetry}>
      <Icon name="refresh" size={12} />
      <span>{t('sessions.acpRetryTurn')}</span>
    </button>
    <AcpMoreMenu
      label={t('sessions.acpCardMore')}
      result={copyResult}
      triggerAttrs={{ 'data-acp-retry-more': '' }}
      nodes={() => [
        { kind: 'action', id: 'retry-edit', label: t('sessions.acpRetryEdit'), icon: 'pencil', dataAttrs: { 'data-acp-retry': 'edit' }, onSelect: onEdit },
        ...(detail ? [{ kind: 'action', id: 'copy-error', label: t('sessions.acpCopyError'), icon: 'copy', onSelect: () => copy(detail) } as const] : []),
      ]}
    />
  </div>;
}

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
    const turnItem = segment.item;
    if (turnItem.reason === 'disconnected') {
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
    if (turnItem.reason !== 'failed') continue;
    let paired: AcpNoticeItem | undefined = turnItem.turnId ? turnNoticeByTurnId.get(turnItem.turnId) : undefined;
    if (paired && absorbed.has(paired.id)) paired = undefined;
    if (!paired) {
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

  if (!absorbed.size) {
    return { segments: rawSegments as TimelineSegment[], noticeByTurnItemId, turnKeyByNoticeId };
  }
  return {
    segments: rawSegments.filter((seg) => !(seg.kind === 'item' && seg.item.kind === 'notice' && absorbed.has(seg.item.id))),
    noticeByTurnItemId,
    turnKeyByNoticeId,
  };
}

function showsImages(item: AcpMessageItem, media?: readonly AcpMediaRecord[]): boolean {
  if (!media?.length) return false;
  if (item.role === 'user') return media.some((record) => record.kind === 'image' && record.messageId === item.id);
  if (item.role === 'agent' || item.role === 'session') return carriesInboundImage(media, item.id);
  return false;
}

type RowHandlers = {
  onAnswer: (requestId: string, optionId: string | null) => void;
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal: (url: string) => Promise<void>;
  onOpenDiff: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  onInspectProcess: (segmentId: string) => void;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation: (elicitationId: string) => Promise<void>;
  onLoadSubagentHistory: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  onInspectSubagent: (childSessionId: string) => void;
  onTailProcessOpenChange: (visible: boolean, open?: boolean) => void;
  onReuseMessage: (text: string) => void;
  onBranchMessage: (message: AcpMessageItem) => void;
  onRegenerateTurn: (target: AcpRegenerateTarget) => void;
  onQuoteMessage: (text: string) => void;
  onDistillMessage?: (kind: 'prompt' | 'memory' | 'skill', text: string) => void;
  onQuickHandoffMessage?: (text: string) => void;
  onRetryTurn: (target: AcpRetryTarget) => void;
  onLocateItem: (id: string) => void;
  onFocusActionDock: (requestId: string) => void;
};

const SegmentRow = memo(function SegmentRow({
  segment,
  commandInStatus,
  retry,
  regenerate,
  pairedNotice,
  endedTurn,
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
}: {
  segment: TimelineSegment;
  commandInStatus: boolean;
  retry: AcpRetryTarget | null;
  regenerate: AcpRegenerateTarget | null;
  pairedNotice?: AcpNoticeItem;
  endedTurn: boolean;
  head: boolean;
  toolName: string;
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
  dockedAskUser: boolean;
  dockedApprovals: boolean;
  canFocusActionDock: boolean;
  renderMarkdown: boolean;
  streamingId: string | null;
  activeFindItemId: string | null;
  locatedId: string | null;
  locateNonce: number;
  findRevealRevision: number;
  revealScope: number;
  forced: boolean;
  searchQuery: string;
  searchCase: boolean;
}) {
  const { t } = useTranslation();
  const onOpenPath = canOpenPath ? handlers.onOpenPath : undefined;
  const onOpenExternal = canOpenExternal ? handlers.onOpenExternal : undefined;
  const revealRevision = `${revealScope}:${findRevealRevision}`;

  function renderStandaloneItem(item: AcpTimelineItem): ReactNode {
    const isFindActive = activeFindItemId === item.id;
    const isLocated = locatedId === item.id;

    switch (item.kind) {
      case 'message':
        return <AcpMessage
          message={item}
          toolName={toolName}
          head={head}
          streaming={item.id === streamingId}
          renderMarkdown={renderMarkdown}
          canReuse={canReuse}
          onReuse={handlers.onReuseMessage}
          canBranch={canBranch}
          branchDisabled={branchDisabled}
          branchTitle={branchTitle}
          onBranch={handlers.onBranchMessage}
          onQuote={handlers.onQuoteMessage}
          onDistill={handlers.onDistillMessage}
          onQuickHandoff={handlers.onQuickHandoffMessage}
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
        if (answerable && request) {
          if ((dockedAskUser && request.userQuestion) || dockedApprovals) {
            return <p
              className={`${styles.turn} ${styles.askAnchor}`}
              data-item-id={item.id}
              data-acp-ask-anchor={request.userQuestion ? request.requestId : undefined}
              data-acp-approval-receipt={!request.userQuestion ? request.requestId : undefined}
              data-find-hit={isFindActive ? 'active' : undefined}
              data-located={isLocated || undefined}
            >
              <Icon name={request.userQuestion ? 'user' : 'shield'} size={12} className={styles.dockReceiptIcon} />
              <span className={styles.askAnchorText} title={item.title || item.callId}>
                {t(request.userQuestion ? 'sessions.taskNeedsAnswer' : 'sessions.taskNeedsApproval')}{' · '}
                {renderRuns(item.title || item.callId, searchQuery, searchCase)}
              </span>
              {canFocusActionDock && <button
                type="button"
                className={styles.dockReceiptAction}
                data-acp-receipt-focus=""
                onClick={() => handlers.onFocusActionDock(request.requestId)}
              >
                {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
              </button>}
            </p>;
          }
          return <AcpPermissionCard
            title={item.title || item.callId}
            itemId={item.id}
            request={request}
            toolKind={item.toolKind}
            locations={item.locations}
            rawInput={item.rawInput}
            content={item.content}
            directory={snapshot.directory}
            busy={busyKey === request.requestId}
            onAnswer={handlers.onAnswer}
          />;
        }
        return <AcpStep
          item={item}
          snapshot={snapshot}
          latest={item.status === 'in_progress'}
          ended={item.status === 'completed' || item.status === 'failed'}
          streaming={item.id === streamingId}
          onKillTerminal={handlers.onKillTerminal}
          onCancelWorkItem={handlers.onCancelWorkItem}
          onOpenPath={onOpenPath}
          forceOpen={isFindActive || isLocated}
          locateNonce={isLocated ? locateNonce : 0}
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
          onFocusDock={item.requestId && canFocusActionDock ? () => handlers.onFocusActionDock(item.requestId!) : undefined}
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
        const icon = item.level === 'error' || item.level === 'warning' ? 'alert' : 'info';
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
          ? <TurnRetryActions
            detail={pairedNotice ? cleanTurnError(item.reason, pairedNotice.text) : ''}
            onRetry={() => handlers.onRetryTurn(retry)}
            onEdit={() => handlers.onReuseMessage(retry.text)}
          />
          : null;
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
          const detail = cleanTurnError(item.reason, pairedNotice.text);
          const cause = item.reason === 'failed' ? acpFailureCause(detail) : null;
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
              <span className={styles.turnFailedTitle}>{t(cause ? `sessions.acpFailure_${cause}` : 'sessions.acpTurnFailedTitle')}</span>
              {!cause && <span className={styles.turnFailedHint}>{t(item.reason === 'failed' ? 'sessions.acpTurnFailedHint' : 'sessions.acpTurnDisconnectedHint')}</span>}
              {detail && !retryActions && <AcpCopyButton text={detail} label={t('sessions.acpCopyError')} className={styles.turnFailedCopy} />}
            </div>
            {cause && <p className={styles.turnFailedNext} data-acp-failure-cause={cause}>{t(`sessions.acpFailureNext_${cause}`)}</p>}
            {detail && <p className={styles.turnFailedDetail} data-item-id={pairedNotice.id} data-code={pairedNotice.code}>
              {renderRuns(detail, searchQuery, searchCase)}
            </p>}
            {retryActions}
          </div>;
        }
        const key = acpTurnKey(item.reason);
        const icon = item.reason === 'unknown' ? 'info' : 'alert';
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
          onInspectSubagent={handlers.onInspectSubagent}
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
        return <span className={styles.srOnly} data-item-id={item.id} data-plan-id={item.planId || undefined} aria-hidden="true" />;
      case 'compaction': {
        if (item.status === 'running') return null;
        if (item.status === 'failed') {
          return <p className={styles.notice} role="alert" data-item-id={item.id} data-level="error" data-code="compaction_failed"
            data-find-hit={isFindActive ? 'active' : undefined} data-located={isLocated || undefined}>
            <Icon name="alert" size={12} />
            <span>{renderRuns(item.summary || t(compactionKey(item.status)), searchQuery, searchCase)}</span>
          </p>;
        }
        const summaryText = item.summary.trim();
        if (item.status === 'completed' && summaryText) {
          return <details className={styles.compactionDetails} data-item-id={item.id} data-code="compaction_completed"
            data-find-hit={isFindActive ? 'active' : undefined} data-located={isLocated || undefined}
            open={isFindActive || isLocated || undefined}>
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
        return <p className={styles.compactionDivider} data-item-id={item.id}
          data-level={item.status === 'cancelled' ? 'warning' : 'info'} data-code={`compaction_${item.status}`}
          data-find-hit={isFindActive ? 'active' : undefined} data-located={isLocated || undefined}>
          <span className={styles.compactionRule} aria-hidden="true" />
          <Icon name={item.status === 'completed' ? 'check' : 'info'} size={11} />
          <span>{renderRuns(summaryText || t(compactionKey(item.status)), searchQuery, searchCase)}</span>
          <span className={styles.compactionRule} aria-hidden="true" />
        </p>;
      }
      case 'elicitation': {
        const live = item.decision === 'pending' && !!item.requestId && snapshot.pending.includes(item.requestId);
        if (dockedAskUser && live && item.requestId) {
          const summary = previewText(item.message) || t('sessions.acpCardElicitation');
          const reqId = item.requestId;
          return <p className={`${styles.turn} ${styles.askAnchor}`} data-item-id={item.id} data-acp-ask-anchor={reqId}
            data-decision={item.decision} data-find-hit={isFindActive ? 'active' : undefined} data-located={isLocated || undefined}>
            <Icon name={item.mode === 'url' ? 'link' : 'info'} size={12} className={styles.dockReceiptIcon} />
            <span className={styles.askAnchorText} title={summary}>
              {t('sessions.taskNeedsAnswer')}{' · '}{renderRuns(summary, searchQuery, searchCase)}
            </span>
            {canFocusActionDock && <button type="button" className={styles.dockReceiptAction} data-acp-receipt-focus=""
              onClick={() => handlers.onFocusActionDock(reqId)}>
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
        if (item.decision !== 'pending') {
          const resolvedSummary = elicitationResolvedSummary(item);
          return <section className={`${styles.accessRecord} ${styles.elicitationRecord}`} data-item-id={item.id}
            data-decision={item.decision} data-request-id={item.requestId ?? undefined}
            data-find-hit={isFindActive ? 'active' : undefined} data-located={isLocated || undefined}
            aria-label={t(elicitationResolvedTitleKey(item.decision))}>
            <Icon name={item.decision === 'accepted' ? 'check' : 'info'} size={12} className={styles.elicitationRecordIcon} />
            <span className={styles.elicitationRecordTitle}>{t(elicitationResolvedTitleKey(item.decision))}</span>
            {resolvedSummary && <span className={styles.elicitationRecordMessage} title={resolvedSummary}>{renderRuns(resolvedSummary, searchQuery, searchCase)}</span>}
            {item.decision !== 'accepted' && <span className={styles.note}>{t(elicitationDecisionKey(item.decision))}</span>}
          </section>;
        }
        return <section className={styles.card} data-item-id={item.id} data-decision={item.decision}
          data-request-id={item.requestId ?? undefined} data-find-hit={isFindActive ? 'active' : undefined}
          data-located={isLocated || undefined} aria-label={t('sessions.acpElicitationTitle', { tool: toolName })}>
          <div className={styles.cardHead}>
            <strong className={styles.cardTitle}><Icon name="info" size={13} />{t('sessions.acpElicitationTitle', { tool: toolName })}</strong>
          </div>
          <p className={styles.plainText}>{renderRuns(item.message, searchQuery, searchCase)}</p>
          <span className={styles.note}>{t(elicitationDecisionKey(item.decision))}</span>
        </section>;
      }
      default:
        return null;
    }
  }

  function renderBody(): ReactNode {
    switch (segment.kind) {
      case 'item':
        return renderStandaloneItem(segment.item);
      case 'toolGroup':
        // Unified step rendering: render any non-process tool group items via AcpStep directly.
        return <div className={styles.toolStepStack} data-acp-group={segment.id}>
          {segment.items.map((tool) => (
            <AcpStep
              key={tool.id}
              item={tool}
              snapshot={snapshot}
              latest={tool.status === 'in_progress'}
              ended={tool.status === 'completed' || tool.status === 'failed'}
              streaming={tool.id === streamingId}
              onKillTerminal={handlers.onKillTerminal}
              onCancelWorkItem={handlers.onCancelWorkItem}
              onOpenPath={onOpenPath}
              forceOpen={forced || activeFindItemId === tool.id || locatedId === tool.id}
              locateNonce={locatedId === tool.id ? locateNonce : 0}
              searchQuery={searchQuery}
              searchCase={searchCase}
              findActive={activeFindItemId === tool.id}
              located={locatedId === tool.id}
            />
          ))}
        </div>;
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
          commandInStatus={commandInStatus}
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
          onInspectSubagent={handlers.onInspectSubagent}
          dockedAskUser={dockedAskUser}
          dockedApprovals={dockedApprovals}
          onFocusActionDock={canFocusActionDock ? handlers.onFocusActionDock : undefined}
          onOpenDiff={handlers.onOpenDiff}
          onInspectProcess={handlers.onInspectProcess}
          onLocateItem={handlers.onLocateItem}
          onTailOpenChange={segment.tail ? handlers.onTailProcessOpenChange : undefined}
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
          onInspectSubagent={handlers.onInspectSubagent}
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
      case 'subagentGroup':
        return <AcpSubagentGroup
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
          onInspectSubagent={handlers.onInspectSubagent}
          dockedAskUser={dockedAskUser}
          dockedApprovals={dockedApprovals}
          onFocusActionDock={canFocusActionDock ? handlers.onFocusActionDock : undefined}
          forceOpen={forced}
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
    {head && !ownHead && <span className={styles.srOnly} data-acp-agent-head="">{t('sessions.acpRoleAgent', { tool: toolName })}</span>}
    {renderBody()}
  </>;
});

export type AcpTimelineProps = {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  active: boolean;
  busyKey: string;
  onAnswer: (requestId: string, optionId: string | null) => void;
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<void>;
  resolveImage?: (src: string) => string | null;
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  onInspectProcess?: (segmentId: string) => void;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  onInspectSubagent?: (childSessionId: string) => void;
  onLiveProcessVisible?: (visible: boolean, open?: boolean) => void;
  dockedAskUser?: boolean;
  dockedApprovals?: boolean;
  actionDockExpanded?: boolean;
  onFocusActionDock?: (requestId: string) => void;
  onReuseMessage?: (text: string) => void;
  onBranchMessage?: (message: AcpMessageItem) => void;
  branchDisabled?: boolean;
  branchTitle?: string;
  onRegenerateTurn?: (target: AcpRegenerateTarget) => void;
  onQuoteMessage?: (text: string) => void;
  onDistillMessage?: (kind: 'prompt' | 'memory' | 'skill', text: string) => void;
  onQuickHandoffMessage?: (text: string) => void;
  onRetryTurn?: (target: AcpRetryTarget) => void;
  onQuickTrigger?: (prefix: '/' | '@') => void;
  onOpenPromptPicker?: () => void;
  findOpen?: boolean;
  searchQuery?: string;
  searchCase?: boolean;
  activeFindItemId?: string | null;
  activeFindGroupId?: string | null;
  activeFindOccurrence?: number;
  findRevealRevision?: number;
  onActivity?: (activity: ProcessActivity | null) => void;
  commandInStatus?: boolean;
  onPendingVisibility?: (visibleIds: ReadonlySet<string>) => void;
  jumpDock?: HTMLElement | null;
};

/**
 * Clean, calm conversation timeline backed by `useStickyScroll`.
 *
 * - Normal CSS flex flow with native `overflow-anchor: auto` (zero virtualizer estimation jitter).
 * - Each turn's thinking/tools/subagents collapse into 1 quiet summary line by default.
 * - Auto-follows ONLY while pinned at bottom; any upward intent unlocks immediately and shows
 *   a subtle floating "回到底部" pill without ever jumping the reading position.
 */
export const AcpTimeline = memo(forwardRef<AcpTimelineHandle, AcpTimelineProps>(function AcpTimeline({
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
  onInspectProcess,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLoadSubagentHistory,
  onInspectSubagent,
  onLiveProcessVisible,
  dockedAskUser = false,
  dockedApprovals = false,
  actionDockExpanded = false,
  onFocusActionDock,
  onReuseMessage,
  onBranchMessage,
  branchDisabled = false,
  branchTitle,
  onRegenerateTurn,
  onQuoteMessage,
  onDistillMessage,
  onQuickHandoffMessage,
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
  commandInStatus = false,
  onPendingVisibility,
  jumpDock = null,
}, ref) {
  const { t } = useTranslation();
  const sessionId = useContext(AcpSessionContext) || snapshot.id;

  const frameRef = useRef<HTMLDivElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);

  const [dirCopy, setDirCopy] = useState<'copied' | 'failed' | null>(null);
  const dirCopyTimerRef = useRef<number | undefined>(undefined);
  const [selectionBar, setSelectionBar] = useState<{ text: string; top: number; left: number; below: boolean } | null>(null);
  const contextMenuReleaseRef = useRef(false);
  const [selectionCopied, setSelectionCopied] = useState(false);
  const selectionCopyTimerRef = useRef<number | undefined>(undefined);
  const [locatedId, setLocatedId] = useState<string | null>(null);
  const [locatedGroupId, setLocatedGroupId] = useState<string | null>(null);
  const [locateNonce, setLocateNonce] = useState(0);
  const locateTimerRef = useRef<number | undefined>(undefined);
  const [revealScope] = useState(() => ++revealScopes);
  const [fallbackDiff, setFallbackDiff] = useState<{ files: readonly ChangedFileEntry[]; activePath: string } | null>(null);
  // A hidden conversation gives up its rows (AcpConversation); these two come back with them.
  const [visibleLimit, setVisibleLimit] = useState<number>(() => readViewSetting<number>(sessionId, LIMIT_SETTING) ?? FULL_RENDER_MAX_SEGMENTS);
  const [unreadAnchor, setUnreadAnchor] = useState<{ id: string; textLength: number } | null>(() => readViewSetting<{ id: string; textLength: number }>(sessionId, UNREAD_SETTING) ?? null);
  useEffect(() => {
    if (readViewSetting(sessionId, LIMIT_SETTING) !== visibleLimit) writeViewSetting(sessionId, LIMIT_SETTING, visibleLimit);
  }, [sessionId, visibleLimit]);
  useEffect(() => {
    if ((readViewSetting(sessionId, UNREAD_SETTING) ?? null) !== unreadAnchor) writeViewSetting(sessionId, UNREAD_SETTING, unreadAnchor);
  }, [sessionId, unreadAnchor]);

  const timeline = snapshot.timeline;
  const last = timeline[timeline.length - 1];
  const running = snapshot.state === 'running';
  const live = acpIsLive(snapshot);
  const login = acpNeedsLogin(snapshot);
  const endedTurnId = useMemo(() => (live ? null : unfinishedTurnEnd(timeline)?.turnItemId ?? null), [live, timeline]);

  const userTurns = useMemo(
    () => timeline.filter((item): item is Extract<AcpTimelineItem, { kind: 'message' }> => (
      item.kind === 'message' && item.role === 'user' && !item.subagent
    )),
    [timeline],
  );

  const canReuse = live && !login && snapshot.state !== 'starting' && !!onReuseMessage;
  const canBranch = !!onBranchMessage;
  const attachmentImageLabel = t('sessions.acpAttachmentTypeImage');
  const attachmentAudioLabel = t('sessions.acpAttachmentTypeAudio');
  const attachmentFileLabel = t('sessions.acpAttachmentTypeFile');
  const retryTarget = useMemo(() => acpRetryTarget(timeline, {
    typeLabels: { image: attachmentImageLabel, audio: attachmentAudioLabel, file: attachmentFileLabel },
  }), [timeline, attachmentImageLabel, attachmentAudioLabel, attachmentFileLabel]);
  const canRetry = canReuse && !!onRetryTurn && snapshot.state === 'ready';
  const regenerateTarget = useMemo(() => acpRegenerateTarget(timeline), [timeline]);
  const canRegenerate = canReuse && !!onRegenerateTurn && snapshot.state === 'ready';

  const [buildSegments] = useState(createSegmentBuilder);
  const rawSegments = useMemo(
    () => buildSegments(timeline, { ...segmentOptions({ state: snapshot.state, pending: snapshot.pending }), unifiedProcess: true, foldCompletedSubagents: true }),
    [buildSegments, timeline, snapshot.state, snapshot.pending],
  );
  const { segments: mergedSegments, noticeByTurnItemId, turnKeyByNoticeId } = useMemo(
    () => mergeFailedTurnNotices(rawSegments),
    [rawSegments],
  );
  const segments = useMemo(() => (
    mergedSegments.filter((segment) => !(
      segment.kind === 'item'
      && segment.item.kind === 'compaction'
      && segment.item.status === 'running'
      && !segment.item.subagent
    ))
  ), [mergedSegments]);

  const heads = useMemo(() => agentHeadIds(segments), [segments]);
  const lookingUp = !!activeFindItemId || !!locatedId;
  const groupByItem = useMemo(() => (lookingUp ? groupIdByItem(segments) : null), [segments, lookingUp]);
  const resolvedFindGroupId = activeFindItemId ? groupByItem?.get(activeFindItemId) ?? activeFindGroupId ?? null : activeFindGroupId;

  // Report live tail activity to status bar.
  const tailActivity = useMemo(() => {
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const seg = segments[index];
      if (seg.kind === 'process' && seg.tail) return seg.ended ? null : seg.activity;
    }
    return null;
  }, [segments]);
  const activityKey = tailActivity ? (tailActivity.kind === 'running' ? `running:${tailActivity.title}` : tailActivity.kind) : '';
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;
  const onLiveProcessVisibleRef = useRef(onLiveProcessVisible);
  onLiveProcessVisibleRef.current = onLiveProcessVisible;
  const tailActivityRef = useRef(tailActivity);
  tailActivityRef.current = tailActivity;
  useEffect(() => {
    onActivityRef.current?.(tailActivityRef.current);
    if (!tailActivityRef.current) onLiveProcessVisibleRef.current?.(false);
  }, [activityKey]);
  useEffect(() => () => {
    onActivityRef.current?.(null);
    onLiveProcessVisibleRef.current?.(false);
    window.clearTimeout(locateTimerRef.current);
    window.clearTimeout(dirCopyTimerRef.current);
    window.clearTimeout(selectionCopyTimerRef.current);
  }, []);

  // Build compact content version token for sticky-bottom follow.
  const lastItemTail = !last ? '' : last.kind === 'message'
    ? `${last.id}:${last.text.length}`
    : last.kind === 'tool'
      ? `${last.id}:${last.status}:${last.content.length}:${last.output?.text.length ?? 0}`
      : `${last.id}:${last.kind}`;
  const contentVersion = `${snapshot.seq}:${segments.length}:${lastItemTail}`;

  const sticky = useStickyScroll({
    sessionId,
    active,
    contentVersion,
    scrollRef: logRef,
    contentRef: innerRef,
  });

  // Track unread count while unpinned so the floating "Back to latest" pill can show a subtle counter.
  useEffect(() => {
    if (sticky.pinned) {
      setUnreadAnchor(null);
    } else if (!unreadAnchor && last) {
      setUnreadAnchor({ id: last.id, textLength: last.kind === 'message' ? last.text.length : 0 });
    }
  }, [sticky.pinned, last, unreadAnchor]);

  const { unreadCount, unreadStreaming } = useMemo(() => {
    if (sticky.pinned || !unreadAnchor) return { unreadCount: 0, unreadStreaming: false };
    const idx = timeline.findIndex((item) => item.id === unreadAnchor.id);
    if (idx < 0) return { unreadCount: 0, unreadStreaming: false };
    const after = timeline.slice(idx + 1).filter((item) => item.kind !== 'plan' && !(item.kind === 'turn' && item.reason === 'end_turn'));
    const anchorItem = timeline[idx];
    const grew = anchorItem?.kind === 'message' && anchorItem.text.length > unreadAnchor.textLength;
    return { unreadCount: after.length, unreadStreaming: grew };
  }, [sticky.pinned, unreadAnchor, timeline]);

  // Terminal lookup registry (keeps terminal streaming localized to its tool step).
  const { id, state, pending, terminals, omittedTerminalIds, directory, media } = snapshot;
  const terminalRegistryRef = useRef<AcpTerminalRegistry | null>(null);
  if (!terminalRegistryRef.current) terminalRegistryRef.current = createAcpTerminalRegistry(terminals);
  terminalRegistryRef.current.sync(terminals);
  useEffect(() => { terminalRegistryRef.current?.flush(); });

  const rowSnapshot = useMemo<AcpTimelineRowState>(
    () => ({ id, state, pending, terminals: EMPTY_TERMINALS, omittedTerminalIds, directory, media }),
    [id, state, pending, omittedTerminalIds, directory, media],
  );

  const streamingId = running || snapshot.state === 'stopping'
    ? streamingMessageId(snapshot) ?? (running && last && !(last.kind === 'message' && last.role === 'user') ? last.id : null)
    : null;

  // Ensure any targeted Find item outside the initial window is rendered immediately.
  const activeFindIndex = useMemo(() => {
    if (!activeFindItemId) return -1;
    const mappedId = turnKeyByNoticeId.get(activeFindItemId) ?? activeFindItemId;
    return segments.findIndex((seg) => segmentContainsItem(seg, mappedId) || segmentKey(seg) === mappedId);
  }, [activeFindItemId, segments, turnKeyByNoticeId]);
  const effectiveVisibleLimit = activeFindIndex >= 0 && activeFindIndex < segments.length - visibleLimit
    ? segments.length - activeFindIndex + 10
    : visibleLimit;
  const hiddenSegmentCount = Math.max(0, segments.length - effectiveVisibleLimit);
  // Rows of the window not mounted yet, above and below the ones that are. Null once all are.
  const [unfilled, setUnfilled] = useState<{ above: number; below: number } | null>(() => {
    const total = segments.length - hiddenSegmentCount;
    if (total <= FIRST_ROWS * 2) return null;
    const memory = readStickyScrollMemory(sessionId);
    if (!memory || memory.pinned) return { above: total - FIRST_ROWS, below: 0 };
    const row = memory.place ? segments.findIndex((segment) => segmentKey(segment) === memory.place!.row) - hiddenSegmentCount : -1;
    return row < 0 ? null : { above: Math.max(0, row - 2), below: Math.max(0, total - row - FIRST_ROWS) };
  });
  const filling = lookingUp ? null : unfilled;
  const firstRow = Math.min(segments.length, hiddenSegmentCount + (filling?.above ?? 0));
  const visibleSegments = firstRow > 0 || filling?.below ? segments.slice(firstRow, Math.max(firstRow, segments.length - (filling?.below ?? 0))) : segments;
  /** Mounts more rows without moving what the reader sees: rows above it are measured and
   *  scrolled past in the same task, before anything is painted. */
  const mountRows = useCallback((next: { above: number; below: number } | null) => {
    const log = logRef.current;
    const place = log && log.clientHeight > 0 ? readScrollPlace(log) : null;
    flushSync(() => setUnfilled(next));
    const row = place && log?.querySelector(`[data-acp-row="${CSS.escape(place.row)}"]`);
    if (!log || !row) return;
    const moved = row.getBoundingClientRect().top - log.getBoundingClientRect().top + place.offset;
    if (Math.abs(moved) > 0.5) log.scrollTop += moved;
  }, []);
  useEffect(() => {
    if (!active || !unfilled) return undefined;
    let timer = 0;
    // One batch per painted frame. Below comes first: its end must not look like the latest output.
    const frame = window.requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        const next = unfilled.below > 0
          ? { above: unfilled.above, below: Math.max(0, unfilled.below - FILL_ROWS) }
          : { above: Math.max(0, unfilled.above - FILL_ROWS), below: 0 };
        mountRows(next.above || next.below ? next : null);
      }, 0);
    });
    return () => { window.cancelAnimationFrame(frame); window.clearTimeout(timer); };
  }, [active, unfilled, mountRows]);

  // Apply `[data-find-current]` to the exact active `<mark>` occurrence inside the active match row.
  useLayoutEffect(() => {
    const log = logRef.current;
    if (!log) return;
    for (const prev of log.querySelectorAll<HTMLElement>('mark[data-find-current]')) {
      prev.removeAttribute('data-find-current');
    }
    if (!active || !activeFindItemId || !searchQuery.trim()) return;
    const mappedId = turnKeyByNoticeId.get(activeFindItemId) ?? activeFindItemId;
    const markNow = (): boolean => {
      const node = findItemNode(log, mappedId);
      if (!node) return false;
      const marks = node.querySelectorAll<HTMLElement>('mark');
      const target = marks[activeFindOccurrence] ?? marks[0];
      if (!target) return false;
      target.setAttribute('data-find-current', 'true');
      return true;
    };
    if (markNow()) return;
    let tries = 0;
    let frame = 0;
    const retry = () => {
      if (markNow() || tries >= 12) return;
      tries += 1;
      frame = window.requestAnimationFrame(retry);
    };
    frame = window.requestAnimationFrame(retry);
    return () => window.cancelAnimationFrame(frame);
  }, [active, activeFindItemId, activeFindOccurrence, searchQuery, searchCase, findRevealRevision, visibleSegments.length, turnKeyByNoticeId]);

  const revealEarlierSegments = useCallback(() => {
    setUnfilled(null);
    const log = logRef.current;
    const prevScrollHeight = log?.scrollHeight ?? 0;
    const prevScrollTop = log?.scrollTop ?? 0;
    sticky.unpin();
    setVisibleLimit((current) => current + EARLIER_BATCH_SIZE);
    window.requestAnimationFrame(() => {
      if (!log) return;
      const delta = log.scrollHeight - prevScrollHeight;
      if (delta > 0) log.scrollTop = prevScrollTop + delta;
    });
  }, [sticky]);

  // Locate / scroll to a specific timeline item (used by search, approvals, turn jump, drawer).
  const scrollToItem = useCallback((targetId: string, options?: { focus?: boolean; groupId?: string; align?: 'center' | 'start' | 'match' }) => {
    const mappedId = turnKeyByNoticeId.get(targetId) ?? targetId;
    const targetIndex = segments.findIndex((seg) => segmentContainsItem(seg, mappedId) || segmentKey(seg) === mappedId);
    setUnfilled(null);
    if (targetIndex >= 0 && targetIndex < hiddenSegmentCount) {
      setVisibleLimit(segments.length - targetIndex + 10);
    }

    sticky.unpin();
    const resolvedGroup = options?.groupId ?? groupIdByItem(segments).get(mappedId) ?? null;
    window.clearTimeout(locateTimerRef.current);
    if (options?.align === 'match') {
      setLocatedId(null);
      setLocatedGroupId(null);
    } else {
      setLocatedId(mappedId);
      setLocatedGroupId(resolvedGroup);
      setLocateNonce((n) => n + 1);
      locateTimerRef.current = window.setTimeout(() => {
        setLocatedId(null);
        setLocatedGroupId(null);
      }, LOCATE_HIGHLIGHT_MS);
    }

    let attempts = 0;
    const locate = () => {
      const log = logRef.current;
      if (!log) return;
      const node = findItemNode(log, mappedId) ?? (resolvedGroup ? log.querySelector<HTMLElement>(`[data-acp-row="${CSS.escape(resolvedGroup)}"]`) : null);
      if (node) {
        const rect = node.getBoundingClientRect();
        if (rect.height > 0) {
          if (options?.align === 'match') {
            revealOccurrence(log, node);
            // Updating the headroom also resizes the scroller's content box.
            // Keep this deliberate position as the reader's anchor.
            sticky.unpin();
            return;
          }
          const logRect = log.getBoundingClientRect();
          const align = options?.align ?? 'center';
          const delta = align === 'start'
            ? rect.top - logRect.top - 12
            : rect.top - logRect.top - Math.max(0, (logRect.height - rect.height) / 2);
          log.scrollTop = Math.max(0, log.scrollTop + delta);
          if (options?.focus) focusItemAction(node);
          return;
        }
      }
      if (attempts < 18) {
        attempts += 1;
        window.requestAnimationFrame(locate);
      }
    };
    window.requestAnimationFrame(locate);
  }, [segments, hiddenSegmentCount, sticky, turnKeyByNoticeId]);

  // Reveal active find match ONLY on a deliberate revision bump (rise of 2),
  // never on initial restore (revision 1) or background streaming refresh.
  const lastRevealedRevRef = useRef<number>(findRevealRevision === 1 ? 1 : 0);
  useEffect(() => {
    if (!active || !activeFindItemId) return;
    if (findRevealRevision <= 1 || findRevealRevision === lastRevealedRevRef.current) return;
    lastRevealedRevRef.current = findRevealRevision;
    scrollToItem(activeFindItemId, { groupId: resolvedFindGroupId ?? undefined, align: 'match' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, activeFindItemId, findRevealRevision]);

  const jumpTurn = useCallback((delta: -1 | 1): boolean => {
    if (userTurns.length < 2) return false;
    if (unfilled) mountRows(null);
    const log = logRef.current;
    if (!log) return false;
    const logTop = log.getBoundingClientRect().top + 16;
    let currentIndex = userTurns.length - 1;
    for (let i = 0; i < userTurns.length; i += 1) {
      const node = findItemNode(log, userTurns[i].id);
      if (!node) continue;
      if (node.getBoundingClientRect().top >= logTop - 8) {
        currentIndex = i;
        break;
      }
      currentIndex = i;
    }
    const nextIndex = Math.max(0, Math.min(userTurns.length - 1, currentIndex + delta));
    if (nextIndex === currentIndex && delta < 0 && currentIndex === 0) return false;
    scrollToItem(userTurns[nextIndex].id, { align: 'start' });
    return true;
  }, [userTurns, scrollToItem, unfilled, mountRows]);

  useImperativeHandle(ref, () => ({
    scrollToItem,
    jumpToLatest: sticky.jumpToBottom,
    jumpTurn,
  }), [scrollToItem, sticky.jumpToBottom, jumpTurn]);

  // Report visible non-docked pending approvals so pending bar only shows for offscreen items.
  const pendingWatch = useMemo(
    () => pendingApprovalItems({ state: snapshot.state, pending: snapshot.pending, timeline }),
    [snapshot.state, snapshot.pending, timeline],
  );
  useEffect(() => {
    if (!onPendingVisibility || !active) return;
    const log = logRef.current;
    if (!log || !pendingWatch.length) {
      onPendingVisibility(new Set());
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const box = log.getBoundingClientRect();
      const visible = new Set<string>();
      for (const itemId of pendingWatch) {
        const node = findItemNode(log, itemId);
        if (node && pendingCardInSight(node, box)) visible.add(itemId);
      }
      onPendingVisibility(visible);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [onPendingVisibility, active, pendingWatch, sticky.pinned, visibleSegments.length]);

  // Selection quote/copy floating bar.
  useEffect(() => {
    if (!active) setSelectionBar(null);
  }, [active]);

  const canQuoteSelection = live && !login && !!onQuoteMessage;
  const readSelectionBar = useCallback(() => {
    if (!active) { setSelectionBar(null); return; }
    const log = logRef.current;
    const frame = frameRef.current;
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!log || !frame || !sel || sel.isCollapsed || sel.rangeCount === 0) { setSelectionBar(null); return; }
    const range = sel.getRangeAt(0);
    if (!log.contains(range.commonAncestorContainer)) { setSelectionBar(null); return; }
    const anchorEl = range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
    if (anchorEl?.closest('input, textarea, [data-acp-selection-bar]')) { setSelectionBar(null); return; }
    const text = sel.toString().trim();
    if (!text) { setSelectionBar(null); return; }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) { setSelectionBar(null); return; }
    const frameRect = frame.getBoundingClientRect();
    const rawTop = rect.top - frameRect.top;
    const below = rawTop < 44;
    const top = below ? Math.min(frameRect.height - 42, rect.bottom - frameRect.top + 8) : Math.max(8, rawTop - 38);
    const left = Math.max(88, Math.min(frameRect.width - 88, rect.left - frameRect.left + rect.width / 2));
    setSelectionCopied(false);
    setSelectionBar({ text, top, left, below });
  }, [active]);

  useEffect(() => {
    if (!selectionBar) return undefined;
    const dismiss = () => setSelectionBar(null);
    const onSelectionChange = () => {
      const sel = window.getSelection();
      const log = logRef.current;
      if (!sel || sel.isCollapsed || !log || sel.rangeCount === 0 || !log.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        setSelectionBar(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setSelectionBar(null); };
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('contextmenu', dismiss, true);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('contextmenu', dismiss, true);
    };
  }, [selectionBar]);

  // Stable callback ref bridge so memoized SegmentRow doesn't churn.
  const handlersRef = useRef({
    onAnswer, onAnswerAccess, onKillTerminal, onCancelWorkItem, onOpenPath, onOpenExternal,
    onOpenDiff, onInspectProcess, onRespondElicitation, onRespondUrlElicitation, onOpenUrlElicitation,
    onLoadSubagentHistory, onInspectSubagent, onReuseMessage, onBranchMessage, onRegenerateTurn,
    onQuoteMessage, onDistillMessage, onQuickHandoffMessage, onRetryTurn, onFocusActionDock, scrollToItem,
  });
  handlersRef.current = {
    onAnswer, onAnswerAccess, onKillTerminal, onCancelWorkItem, onOpenPath, onOpenExternal,
    onOpenDiff, onInspectProcess, onRespondElicitation, onRespondUrlElicitation, onOpenUrlElicitation,
    onLoadSubagentHistory, onInspectSubagent, onReuseMessage, onBranchMessage, onRegenerateTurn,
    onQuoteMessage, onDistillMessage, onQuickHandoffMessage, onRetryTurn, onFocusActionDock, scrollToItem,
  };

  const [handlers] = useState<RowHandlers>(() => ({
    onAnswer: (reqId, optId) => handlersRef.current.onAnswer(reqId, optId),
    onAnswerAccess: (accId, dec) => handlersRef.current.onAnswerAccess(accId, dec),
    onKillTerminal: (termId) => handlersRef.current.onKillTerminal(termId),
    onCancelWorkItem: (k, target, sub) => handlersRef.current.onCancelWorkItem?.(k, target, sub) ?? Promise.reject(new Error('Unsupported')),
    onOpenPath: (target, opts) => handlersRef.current.onOpenPath?.(target, opts) ?? Promise.resolve(),
    onOpenExternal: (url) => handlersRef.current.onOpenExternal?.(url) ?? Promise.resolve(),
    onOpenDiff: (files, activePath, segId) => {
      if (handlersRef.current.onOpenDiff) handlersRef.current.onOpenDiff(files, activePath, segId);
      else setFallbackDiff({ files, activePath });
    },
    onInspectProcess: (segId) => handlersRef.current.onInspectProcess?.(segId),
    onRespondElicitation: (reqId, act, content) => handlersRef.current.onRespondElicitation(reqId, act, content),
    onRespondUrlElicitation: (reqId, act) => handlersRef.current.onRespondUrlElicitation?.(reqId, act) ?? Promise.reject(new Error('Unsupported')),
    onOpenUrlElicitation: (elId) => handlersRef.current.onOpenUrlElicitation?.(elId) ?? Promise.reject(new Error('Unsupported')),
    onLoadSubagentHistory: (childId, offset, limit) => handlersRef.current.onLoadSubagentHistory
      ? handlersRef.current.onLoadSubagentHistory(childId, offset, limit)
      : Promise.reject(new Error('Unsupported')),
    onInspectSubagent: (childId) => handlersRef.current.onInspectSubagent?.(childId),
    onTailProcessOpenChange: (visible, open) => onLiveProcessVisibleRef.current?.(visible, open),
    onReuseMessage: (text) => handlersRef.current.onReuseMessage?.(text),
    onBranchMessage: (msg) => handlersRef.current.onBranchMessage?.(msg),
    onRegenerateTurn: (target) => handlersRef.current.onRegenerateTurn?.(target),
    onQuoteMessage: (text) => handlersRef.current.onQuoteMessage?.(text),
    onDistillMessage: (kind, text) => handlersRef.current.onDistillMessage?.(kind, text),
    onQuickHandoffMessage: (text) => handlersRef.current.onQuickHandoffMessage?.(text),
    onRetryTurn: (target) => handlersRef.current.onRetryTurn?.(target),
    onLocateItem: (itemId) => handlersRef.current.scrollToItem(itemId),
    onFocusActionDock: (reqId) => handlersRef.current.onFocusActionDock?.(reqId),
  }));

  const contains = useCallback((rowKey: string, targetId: string | null): boolean => {
    if (!targetId) return false;
    if (rowKey === targetId) return true;
    const mapped = turnKeyByNoticeId.get(targetId);
    if (mapped && rowKey === mapped) return true;
    return groupByItem?.get(targetId) === rowKey;
  }, [groupByItem, turnKeyByNoticeId]);

  function renderEmptyState() {
    const dirLabel = snapshot.directory ? displayPath(snapshot.directory) : '';
    const isStarting = snapshot.state === 'starting';
    const isEnded = !live;
    const { files, commands } = composerCapabilities(snapshot);
    const showTriggers = live && !login && !isStarting && (onOpenPromptPicker || (onQuickTrigger && (files || commands)));
    return <div className={styles.emptyState} data-acp-empty={snapshot.state}>
      {live && <span className={styles.emptyLogo} data-connecting={isStarting || undefined}>
        <ToolIcon toolId={snapshot.toolId} size={48} />
      </span>}
      <h3 className={styles.emptyTitle}>
        {isStarting ? t('sessions.acpEmptyStartingTitle', { tool: toolName })
          : login ? t('sessions.acpEmptyAuthTitle', { tool: toolName })
            : isEnded ? t('sessions.acpEmptyEndedTitle')
              : t('sessions.acpEmptyReadyTitle', { tool: toolName })}
      </h3>
      {dirLabel && <button
        type="button"
        className={styles.emptyDir}
        aria-label={`${t('sessions.copyPath')} · ${dirLabel}`}
        title={dirLabel}
        onClick={() => {
          void writeClipboard(dirLabel).then((ok) => {
            setDirCopy(ok ? 'copied' : 'failed');
            window.clearTimeout(dirCopyTimerRef.current);
            dirCopyTimerRef.current = window.setTimeout(() => setDirCopy(null), ok ? 1400 : 3200);
          });
        }}
      >
        <Icon name="folder" size={14} />
        <span dir="rtl"><bdi dir="ltr">{dirLabel}</bdi></span>
        {dirCopy ? <span className={styles.copyResult} data-result={dirCopy} role="status">
          <Icon name={dirCopy === 'copied' ? 'check' : 'alert'} size={13} />
          {t(dirCopy === 'copied' ? 'sessions.pathCopied' : 'common.document.copyFailed')}
        </span> : <Icon name="copy" size={13} />}
      </button>}
      {showTriggers && <div className={styles.emptyTriggers} data-acp-empty-triggers="">
        {onQuickTrigger && files && <button type="button" className={styles.emptyTrigger} data-acp-empty-trigger="mention" onClick={() => onQuickTrigger('@')}>
          <Icon name="atSign" size={16} />
          {t('sessions.acpEmptyTriggerFiles')}
        </button>}
        {onQuickTrigger && commands && <button type="button" className={styles.emptyTrigger} data-acp-empty-trigger="slash" onClick={() => onQuickTrigger('/')}>
          <Icon name="slash" size={16} />
          {t('sessions.acpEmptyTriggerSlash')}
        </button>}
        {onOpenPromptPicker && <button type="button" className={styles.emptyTrigger} data-acp-empty-trigger="prompt" onClick={onOpenPromptPicker}>
          <Icon name="library" size={16} />
          {t('sessions.acpEmptyTriggerPrompts')}
        </button>}
      </div>}
    </div>;
  }

  const showJumpLatest = !sticky.pinned && timeline.length > 0;
  const jumpButton = <div className={styles.jumpFloat} data-acp-jump-float="" data-finding={findOpen || undefined}>
    <button
      type="button"
      className={styles.jumpLatest}
      data-acp-jump-latest=""
      title={t('sessions.acpJumpLatest')}
      onPointerDown={(event) => {
        if (event.button === 0) sticky.jumpToBottom();
      }}
      onClick={() => sticky.jumpToBottom()}
    >
      <Icon name="arrowDown" size={13} />
      <span>{t('sessions.acpJumpLatest')}</span>
      {unreadCount > 0 && <span className={styles.unread} data-acp-jump-unread="" aria-label={t('sessions.acpUnread', { count: unreadCount })}>{unreadCount > 99 ? '99+' : unreadCount}</span>}
      {unreadCount === 0 && unreadStreaming && <span className={styles.unreadSize} data-acp-jump-unread="">{t('sessions.acpUnreadStreaming')}</span>}
    </button>
  </div>;

  return <div
    ref={frameRef}
    className={styles.timelineFrame}
    data-acp-timeline-frame=""
    data-find-open={findOpen || undefined}
    data-find-match={activeFindItemId ? '' : undefined}
    data-has-jump={showJumpLatest || undefined}
  >
    <div
      ref={logRef}
      className={styles.timeline}
      role="log"
      aria-live={sticky.pinned && !filling ? 'polite' : 'off'}
      aria-busy={!!filling || undefined}
      aria-label={t('sessions.acpLog', { tool: toolName })}
      tabIndex={0}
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
      onWheel={sticky.handlers.onWheel}
      onPointerDown={(event) => {
        contextMenuReleaseRef.current = false;
        sticky.handlers.onPointerDown(event);
      }}
      onTouchStart={sticky.handlers.onTouchStart}
      onTouchMove={sticky.handlers.onTouchMove}
      onTouchEnd={sticky.handlers.onTouchEnd}
      onKeyDown={(event) => {
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          if (!isEditableTarget(event.target) && userTurns.length >= 2) {
            event.preventDefault();
            jumpTurn(event.key === 'ArrowUp' ? -1 : 1);
            return;
          }
        }
        sticky.handlers.onKeyDown(event);
      }}
      onScroll={(event) => {
        if (selectionBar) setSelectionBar(null);
        sticky.handlers.onScroll(event);
      }}
    >
      <div
        ref={innerRef}
        className={styles.timelineInner}
        data-empty={!timeline.length || undefined}
        data-acp-rows={visibleSegments.length}
        data-action-dock-expanded={actionDockExpanded || undefined}
      >
        {!timeline.length && renderEmptyState()}
        {hiddenSegmentCount > 0 && !filling?.above && (
          <div className={styles.earlierTurnsBar}>
            <button
              type="button"
              className={styles.earlierTurnsBtn}
              data-acp-earlier-segments=""
              onClick={revealEarlierSegments}
            >
              <Icon name="clock" size={12} />
              <span>{t('sessions.acpProcessEarlier', { count: hiddenSegmentCount })}</span>
            </button>
          </div>
        )}
        <TimelineFollowContext.Provider value={sticky.unpin}>
          <AcpTerminalLookupContext.Provider value={terminalRegistryRef.current}>
            {visibleSegments.map((segment, localIndex) => {
              const globalIndex = firstRow + localIndex;
              const key = segmentKey(segment);
              const forced = segment.kind !== 'item' && (resolvedFindGroupId === key || locatedGroupId === key);
              const rowStreamingId = streamingId && segmentContainsItem(segment, streamingId) ? streamingId : null;
              const roundStart = globalIndex > 0 && segment.kind === 'item' && segment.item.kind === 'message' && segment.item.role === 'user';
              return <div
                key={key}
                data-index={globalIndex}
                data-acp-row={key}
                data-round-start={roundStart || undefined}
                className={styles.segmentRow}
              >
                <SegmentRow
                  segment={segment}
                  commandInStatus={commandInStatus && segment.kind === 'process' && !!segment.tail}
                  retry={canRetry && retryTarget && segment.kind === 'item' && segment.item.id === retryTarget.turnItemId ? retryTarget : null}
                  regenerate={canRegenerate && regenerateTarget && segment.kind === 'item' && segment.item.id === regenerateTarget.turnItemId ? regenerateTarget : null}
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
                  dockedAskUser={dockedAskUser}
                  dockedApprovals={dockedApprovals}
                  canFocusActionDock={!!onFocusActionDock}
                  renderMarkdown={active || !sticky.pinned}
                  streamingId={rowStreamingId}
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
          </AcpTerminalLookupContext.Provider>
        </TimelineFollowContext.Provider>
      </div>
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

import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import type { AcpSubagentHistory, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpDuration } from './AcpDuration';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { AcpMessage } from './AcpMessage';
import { AcpPermissionCard } from './AcpPermissionCard';
import { AcpStep } from './AcpStep';
import { AcpDetailContext } from './acpDetailContext';
import { useRevealOnce, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import {
  abnormalStopReasonKey,
  elicitationDecisionKey,
  elicitationResolvedSummary,
  elicitationResolvedTitleKey,
  formatTokens,
  previewText,
  resolveSubagentOutcome,
  subagentOutcomeLabelKey,
  visibleControls,
  type SubagentOutcome,
} from './acpView';
import type { ChangedFileEntry } from './changedFilesModel';
import { subagentAttention, subagentCurrentAction, subagentSummaryParts, subagentTitle, subagentTreeOutcome } from './subagentGroupModel';
import type { SubagentSegment } from './timelineModel';
import styles from './acp.module.css';

export { abnormalStopReasonKey };

const SUBAGENT_HISTORY_PAGE_SIZE = 30;

/** One shape per outcome, so a state never depends on color alone; running shows a pulse. */
const OUTCOME_ICON: Record<Exclude<SubagentOutcome, 'running'>, IconName> = {
  action: 'user', failed: 'alert', cancelled: 'ban', idle: 'square', done: 'check',
};

function renderRuns(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

function segmentContainsTarget(segment: SubagentSegment, targetId: string | null): boolean {
  if (!targetId) return false;
  if (segment.item.id === targetId || segment.dispatch?.id === targetId) return true;
  if (segment.children.some((child) => child.id === targetId)) return true;
  return (segment.nestedSubagents ?? []).some((nested) => segmentContainsTarget(nested, targetId));
}

function childrenHaveLiveBlockingCard(
  children: readonly AcpTimelineItem[],
  snapshot: AcpTimelineRowState,
  dockedAskUser: boolean,
  dockedApprovals: boolean,
): boolean {
  return children.some((child) => {
    if (child.kind === 'tool') {
      const request = child.permission;
      if (!request || !acpCardAnswerable(snapshot, request.requestId)) return false;
      if (dockedAskUser && request.userQuestion) return false;
      return !dockedApprovals;
    }
    if (child.kind === 'access') {
      return !!child.requestId && acpCardAnswerable(snapshot, child.requestId) && !dockedApprovals;
    }
    if (child.kind === 'elicitation') {
      return child.decision === 'pending' && !!child.requestId && acpCardAnswerable(snapshot, child.requestId) && !dockedAskUser;
    }
    return false;
  });
}

export function subagentTreeHasLiveBlockingCard(
  segment: SubagentSegment,
  snapshot: AcpTimelineRowState,
  dockedAskUser: boolean,
  dockedApprovals: boolean,
): boolean {
  if (childrenHaveLiveBlockingCard(segment.children, snapshot, dockedAskUser, dockedApprovals)) return true;
  return (segment.nestedSubagents ?? []).some((nested) =>
    subagentTreeHasLiveBlockingCard(nested, snapshot, dockedAskUser, dockedApprovals),
  );
}

/** The summary as it was reported, for one whose readable text leaves part of it out. */
export function SubagentRawSummary({ id, text, raw, searchQuery = '', searchCase = false }: {
  id: string;
  /** What is shown already. */
  text: string;
  raw: string;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const [choice, setChoice] = useViewMemory<boolean | null>(`subagent:raw:${id}`, null);
  const hit = (value: string) => !!searchQuery.trim() && splitMatchRuns(visibleControls(value), searchQuery, searchCase).some((run) => run.hit);
  // A match only the original contains is not left out of sight.
  const open = choice ?? (hit(raw) && !hit(text));
  return <div className={styles.subagentRaw} data-acp-subagent-raw="">
    <button type="button" className={styles.linkAction} aria-expanded={open} aria-controls={bodyId} onClick={() => setChoice(!open)}>
      <Icon name="chevronRight" size={11} className={styles.disclosure} />
      {t('records.reader.showRaw')}
    </button>
    {open && <pre id={bodyId} className={styles.subagentRawText} tabIndex={0}>{renderRuns(raw, searchQuery, searchCase)}</pre>}
  </div>;
}

/**
 * Streamlined Subagent row/card in the main timeline (R3, R6).
 * Collapsed: one line with a status icon, title, current action or result and duration;
 * an icon that opens full details in AcpInspector appears on hover or keyboard focus.
 * Expanded inline: lightweight summary, recent steps, live blocking cards, and nested
 * child links without inline AcpChangedFilesStrip, metadata wall, or full child Plan stack.
 */
export const AcpSubagentCard = memo(function AcpSubagentCard({
  segment,
  snapshot,
  toolName,
  renderMarkdown,
  streamingId = null,
  busyKey = '',
  onAnswer,
  onAnswerAccess,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenExternal,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onOpenDiff,
  onLocateItem,
  onLoadSubagentHistory,
  onInspectSubagent,
  dockedAskUser = false,
  dockedApprovals = false,
  onFocusActionDock,
  forceOpen = false,
  locateNonce = 0,
  revealRevision,
  activeFindItemId = null,
  locatedId = null,
  searchQuery = '',
  searchCase = false,
  embedded = false,
  grouped = false,
  displayTitle,
  folded = false,
  steady = false,
}: {
  segment: SubagentSegment;
  snapshot: AcpTimelineRowState;
  toolName: string;
  renderMarkdown: boolean;
  streamingId?: string | null;
  busyKey?: string;
  onAnswer: (requestId: string, optionId: string | null) => void;
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<void>;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  onLocateItem?: (id: string) => void;
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  /** Opens full details for `childSessionId` in the right-hand AcpInspector (R3). */
  onInspectSubagent?: (childSessionId: string) => void;
  dockedAskUser?: boolean;
  dockedApprovals?: boolean;
  onFocusActionDock?: (requestId: string) => void;
  forceOpen?: boolean;
  locateNonce?: number;
  revealRevision?: string;
  activeFindItemId?: string | null;
  locatedId?: string | null;
  searchQuery?: string;
  searchCase?: boolean;
  embedded?: boolean;
  grouped?: boolean;
  /** The title a surrounding list chose, where names must tell its rows apart. */
  displayTitle?: string;
  /** Shown under the group's line of completed members. */
  folded?: boolean;
  /** The reader is in the surrounding list: no control may slide under the pointer. */
  steady?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const titleId = useId();
  const headRef = useRef<HTMLButtonElement | null>(null);
  const { item, children, dispatch, nestedSubagents = [] } = segment;

  const [choice, setChoice] = useViewMemory<boolean | null>(`subagent:${item.id}`, null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  // Pages already read come back with the row when a hidden conversation mounts again.
  const historyKey = `subagent-history:${item.id}`;
  const [loadedItems, setLoadedItems] = useViewMemory<AcpTimelineItem[]>(`${historyKey}:items`, []);
  const [loadedTotal, setLoadedTotal] = useViewMemory(`${historyKey}:total`, 0);
  const [nextOffset, setNextOffset] = useViewMemory<number | null>(`${historyKey}:next`, null);
  const [historyTruncated, setHistoryTruncated] = useViewMemory(`${historyKey}:truncated`, false);
  const [historyState, setHistoryState] = useState<'idle' | 'loading' | 'loading_more' | 'loaded' | 'error'>(() => (loadedItems.length ? 'loaded' : 'idle'));
  const [historyError, setHistoryError] = useState('');
  const historySeqRef = useRef(0);
  const referenceSessionId = (item.referenceSessionId ?? '').trim() || null;

  const historyOwner = useRef(`${snapshot.id}:${referenceSessionId}`);
  useEffect(() => {
    historySeqRef.current += 1;
    const owner = `${snapshot.id}:${referenceSessionId}`;
    if (historyOwner.current === owner) return;
    historyOwner.current = owner;
    setLoadedItems([]);
    setLoadedTotal(0);
    setNextOffset(null);
    setHistoryTruncated(false);
    setHistoryState('idle');
    setHistoryError('');
  }, [referenceSessionId, snapshot.id, setLoadedItems, setLoadedTotal, setNextOffset, setHistoryTruncated]);

  const revisioned = revealRevision !== undefined;
  const forceKey = forceOpen ? (revisioned ? `${revealRevision}:locate:${locateNonce}` : `open:${locateNonce}`) : '';
  if (useRevealOnce(`subagent-force:${item.id}`, forceKey, revisioned)) setChoice(true);

  const usingLazyHistory = children.length === 0;
  const effectiveChildren = usingLazyHistory ? loadedItems : children;
  const visibleInlineChildren = useMemo(
    () => effectiveChildren.filter((child) => child.kind !== 'plan'),
    [effectiveChildren],
  );

  // Never hide a live blocking card anywhere inside this subagent or its nested descendants (R3).
  const hasLiveCard = useMemo(
    () => childrenHaveLiveBlockingCard(effectiveChildren, snapshot, dockedAskUser, dockedApprovals)
      || nestedSubagents.some((nested) => subagentTreeHasLiveBlockingCard(nested, snapshot, dockedAskUser, dockedApprovals)),
    [effectiveChildren, nestedSubagents, snapshot, dockedAskUser, dockedApprovals],
  );

  const detail = useContext(AcpDetailContext);
  const open = choice ?? (detail || hasLiveCard);

  const loadHistoryPage = useCallback(async (offset: number, append: boolean) => {
    if (!referenceSessionId || !onLoadSubagentHistory) return;
    const seq = (historySeqRef.current += 1);
    setHistoryError('');
    setHistoryState(append ? 'loading_more' : 'loading');
    try {
      const page = await onLoadSubagentHistory(referenceSessionId, offset, SUBAGENT_HISTORY_PAGE_SIZE);
      if (historySeqRef.current !== seq) return;
      if (page.error) {
        setHistoryError(page.error);
        setHistoryState('error');
        return;
      }
      setLoadedItems((current) => {
        if (!append) return page.items ?? [];
        const seen = new Set(current.map((entry) => entry.id));
        const merged = [...current];
        for (const entry of page.items ?? []) {
          if (!seen.has(entry.id)) {
            seen.add(entry.id);
            merged.push(entry);
          }
        }
        return merged;
      });
      setLoadedTotal(page.totalItems ?? (page.items?.length ?? 0));
      setNextOffset(page.nextOffset ?? null);
      setHistoryTruncated(Boolean(page.truncated));
      setHistoryState('loaded');
    } catch (error) {
      if (historySeqRef.current !== seq) return;
      setHistoryError(String((error as { message?: string })?.message ?? error ?? ''));
      setHistoryState('error');
    }
  }, [referenceSessionId, onLoadSubagentHistory]);

  useEffect(() => {
    if (!open || !referenceSessionId || !onLoadSubagentHistory || children.length > 0 || historyState !== 'idle') return;
    void loadHistoryPage(0, false);
  }, [open, referenceSessionId, onLoadSubagentHistory, children.length, historyState, loadHistoryPage]);

  const summary = useMemo(() => subagentSummaryParts(item.summary), [item.summary]);
  const turnOpen = snapshot.state === 'running' || snapshot.state === 'stopping' || snapshot.state === 'waiting_permission';
  const pending = useMemo(() => new Set(snapshot.pending), [snapshot.pending]);
  const outcome = subagentTreeOutcome(segment, { turnOpen, pending });
  // What the row says may come from a descendant; clock and stop go by its own session.
  const own = resolveSubagentOutcome(item, turnOpen);
  const running = own === 'running';
  const stopper = onCancelWorkItem && (running || own === 'action') && (item.capabilities ?? []).includes('cancel') ? onCancelWorkItem : null;
  // The stop button neither leaves nor turns up next to a control in use.
  const stopShownRef = useRef<boolean | null>(null);
  const stopShown = steady && stopShownRef.current !== null ? stopShownRef.current : !!stopper;
  useLayoutEffect(() => { stopShownRef.current = stopShown; });
  const stepCount = useMemo(
    () => effectiveChildren.filter((child) => child.kind === 'tool' || (child.kind === 'message' && child.role === 'thought')).length,
    [effectiveChildren],
  );

  const title = displayTitle || subagentTitle(segment) || t('sessions.acpSubagentFallback');
  const childToolName = item.title || item.role || toolName;
  const livePreview = useMemo(() => {
    const options = { turnOpen, pending };
    // A row that stands here because of a descendant says which one.
    const attention = subagentAttention(segment, options);
    if (attention) {
      const label = t(subagentOutcomeLabelKey(attention.outcome, attention.segment.item.state));
      return `${subagentTitle(attention.segment) || t('sessions.acpSubagentFallback')} · ${label}`;
    }
    return subagentCurrentAction(segment, { ...options, title, children: effectiveChildren });
  }, [segment, turnOpen, pending, title, effectiveChildren, t]);
  const abnormalStopKey = abnormalStopReasonKey(item.stopReason);
  const dispatchFindActive = !!dispatch && activeFindItemId === dispatch.id;
  const dispatchLocated = !!dispatch && locatedId === dispatch.id;
  const stateKey = subagentOutcomeLabelKey(outcome, item.state);
  const stateLabel = t(stateKey);
  // The usual states read from the icon; anything the reader should notice is spelled out.
  const quietState = outcome === 'running' || outcome === 'done' || stateKey === 'sessions.acpSubagentUnknown';
  const isFindActive = activeFindItemId === item.id;
  const isLocated = locatedId === item.id;
  const descMatchesSearch = Boolean(
    item.description
    && searchQuery.trim()
    && splitMatchRuns(visibleControls(item.description), searchQuery, searchCase).some((run) => run.hit),
  );
  const showDescription = Boolean(
    item.description
    && (!item.summary || isFindActive || isLocated || descMatchesSearch),
  );

  function renderChild(child: AcpTimelineItem, index: number) {
    const childFindActive = activeFindItemId === child.id;
    const childLocated = locatedId === child.id;
    const childForced = childFindActive || childLocated;
    switch (child.kind) {
      case 'tool': {
        const request = child.permission;
        const answerable = !!request && acpCardAnswerable(snapshot, request.requestId);
        if (answerable) {
          if (dockedAskUser && request.userQuestion) {
            return <p key={child.id} className={`${styles.turn} ${styles.askAnchor}`} data-item-id={child.id} data-acp-ask-anchor={request.requestId} data-located={childLocated || undefined}>
              <Icon name="user" size={12} className={styles.dockReceiptIcon} />
              <span className={styles.askAnchorText}>{t('sessions.acpAskAnchorWaiting', { summary: child.title || child.callId })}</span>
              {onFocusActionDock && <button
                type="button"
                className={styles.dockReceiptAction}
                data-acp-receipt-focus=""
                onClick={() => onFocusActionDock(request.requestId)}
              >
                {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
              </button>}
            </p>;
          }
          if (dockedApprovals) {
            return <p key={child.id} className={`${styles.turn} ${styles.askAnchor}`} data-item-id={child.id} data-acp-approval-receipt={request.requestId} data-located={childLocated || undefined}>
              <Icon name="shield" size={12} className={styles.dockReceiptIcon} />
              <span className={styles.askAnchorText}>{t('sessions.acpAskAnchorWaiting', { summary: child.title || child.callId })}</span>
              {onFocusActionDock && <button
                type="button"
                className={styles.dockReceiptAction}
                data-acp-receipt-focus=""
                onClick={() => onFocusActionDock(request.requestId)}
              >
                {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
              </button>}
            </p>;
          }
          return <AcpPermissionCard
            key={child.id}
            title={child.title || child.callId}
            itemId={child.id}
            request={request}
            toolKind={child.toolKind}
            locations={child.locations}
            rawInput={child.rawInput}
            content={child.content}
            directory={snapshot.directory}
            busy={busyKey === request.requestId}
            onAnswer={onAnswer}
          />;
        }
        return <AcpStep
          key={child.id}
          item={child}
          snapshot={snapshot}
          latest={running && index === visibleInlineChildren.length - 1}
          ended={!running}
          streaming={streamingId === child.id}
          onKillTerminal={onKillTerminal}
          onCancelWorkItem={onCancelWorkItem}
          onOpenPath={onOpenPath}
          forceOpen={childForced}
          locateNonce={childLocated ? locateNonce : 0}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={childFindActive}
          located={childLocated}
        />;
      }
      case 'message':
        if (child.role === 'thought') {
          return <AcpStep
            key={child.id}
            item={child}
            snapshot={snapshot}
            latest={running && index === visibleInlineChildren.length - 1}
            ended={!running}
            streaming={streamingId === child.id}
            onKillTerminal={onKillTerminal}
            onCancelWorkItem={onCancelWorkItem}
            onOpenPath={onOpenPath}
            forceOpen={childForced}
            locateNonce={childLocated ? locateNonce : 0}
            searchQuery={searchQuery}
            searchCase={searchCase}
            findActive={childFindActive}
            located={childLocated}
          />;
        }
        return <AcpMessage
          key={child.id}
          message={child}
          toolName={childToolName}
          head={false}
          streaming={streamingId === child.id && child.role !== 'user'}
          renderMarkdown={renderMarkdown}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          forceOpen={childForced}
          forceOpenRevision={revisioned ? `${revealRevision}:locate:${childLocated ? locateNonce : 0}` : undefined}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={childFindActive}
          located={childLocated}
          media={snapshot.media}
        />;
      case 'notice':
        return <AcpStep
          key={child.id}
          item={child}
          snapshot={snapshot}
          ended={!running}
          onKillTerminal={onKillTerminal}
          onCancelWorkItem={onCancelWorkItem}
          onOpenPath={onOpenPath}
          forceOpen={childForced}
          locateNonce={childLocated ? locateNonce : 0}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={childFindActive}
          located={childLocated}
        />;
      case 'access':
        return <AcpAccessCard
          key={child.id}
          access={child}
          toolName={childToolName}
          answerable={!!child.requestId && acpCardAnswerable(snapshot, child.requestId)}
          busy={!!busyKey}
          onAnswer={onAnswerAccess}
          directory={snapshot.directory}
          onOpenPath={onOpenPath}
          dockedReceipt={dockedApprovals}
          onFocusDock={child.requestId && onFocusActionDock ? () => onFocusActionDock(child.requestId!) : undefined}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={childFindActive}
          located={childLocated}
        />;
      case 'elicitation': {
        const live = child.decision === 'pending' && !!child.requestId && snapshot.pending.includes(child.requestId);
        if (dockedAskUser && live && child.requestId) {
          const reqId = child.requestId;
          return <p key={child.id} className={`${styles.turn} ${styles.askAnchor}`} data-item-id={child.id} data-acp-ask-anchor={reqId} data-located={childLocated || undefined}>
            <Icon name={child.mode === 'url' ? 'link' : 'info'} size={12} className={styles.dockReceiptIcon} />
            <span className={styles.askAnchorText}>{t('sessions.acpAskAnchorWaiting', { summary: previewText(child.message) || t('sessions.acpCardElicitation') })}</span>
            {onFocusActionDock && <button
              type="button"
              className={styles.dockReceiptAction}
              data-acp-receipt-focus=""
              onClick={() => onFocusActionDock(reqId)}
            >
              {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
            </button>}
          </p>;
        }
        if (live || child.mode === 'url') {
          return <div key={child.id} className={styles.elicitationWrap} data-find-hit={childFindActive ? 'active' : undefined} data-located={childLocated || undefined}>
            <AcpElicitationForm
              item={child}
              toolName={childToolName}
              answerable={!!child.requestId && acpCardAnswerable(snapshot, child.requestId)}
              onRespond={onRespondElicitation}
              onRespondUrl={onRespondUrlElicitation}
              onOpenUrl={onOpenUrlElicitation}
            />
          </div>;
        }
        const resolvedSummary = elicitationResolvedSummary(child);
        return <p
          key={child.id}
          className={styles.elicitationStepRow}
          data-item-id={child.id}
          data-decision={child.decision}
          data-request-id={child.requestId ?? undefined}
        >
          <Icon name={child.decision === 'accepted' ? 'check' : 'info'} size={12} />
          <span className={styles.elicitationStepLabel}>{t(elicitationResolvedTitleKey(child.decision))}</span>
          {resolvedSummary && <span className={styles.elicitationStepSummary} title={resolvedSummary}>{renderRuns(resolvedSummary, searchQuery, searchCase)}</span>}
          {child.decision !== 'accepted' && <span className={styles.note}>{t(elicitationDecisionKey(child.decision))}</span>}
        </p>;
      }
      default:
        return null;
    }
  }

  return <section
    className={styles.subagent}
    data-item-id={item.id}
    data-acp-subagent={item.sessionId}
    data-state={item.state ?? undefined}
    data-subagent-status={outcome}
    data-open={open || undefined}
    data-embedded={embedded || undefined}
    data-grouped={grouped || undefined}
    data-folded={folded || undefined}
    data-find-hit={isFindActive ? 'active' : undefined}
    data-located={isLocated || undefined}
    aria-label={title}
  >
    <div className={styles.subagentHead}>
      <button
        ref={headRef}
        type="button"
        className={styles.subagentToggle}
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setChoice(!open)}
      >
        <Icon name="chevronRight" size={12} className={styles.disclosure} />
        <span className={styles.subagentStateIcon} data-state={outcome} title={stateLabel} aria-hidden="true">
          {outcome === 'running' ? <span className={styles.subagentPulse} /> : <Icon name={OUTCOME_ICON[outcome]} size={12} />}
        </span>
        <strong id={titleId} className={styles.subagentTitle} title={title}>{renderRuns(title, searchQuery, searchCase)}</strong>
        <span className={quietState ? styles.srOnly : styles.subagentState} data-state={outcome}>{stateLabel}</span>
        {!open && livePreview && <span className={styles.subagentLivePreview} data-acp-subagent-action="" title={livePreview}>
          {renderRuns(livePreview, searchQuery, searchCase)}
        </span>}
        <span className={styles.subagentMeta}>
          {nestedSubagents.length > 0 && <span className={styles.subagentMetric} data-acp-subagent-nested-count={nestedSubagents.length}>
            {t('sessions.acpSubagentNestedCount', { count: nestedSubagents.length })}
          </span>}
          {open && stepCount > 0 && <span className={styles.subagentMetric}>{t('sessions.acpSubagentSteps', { count: stepCount })}</span>}
          <AcpDuration sessionId={snapshot.id} id={item.id} running={running} kind="card" />
          {open && item.usage && item.usage.used > 0 && <span className={styles.subagentMetric} title={t('sessions.acpSubagentTokens', { value: formatTokens(item.usage.used) })}>{formatTokens(item.usage.used)}</span>}
        </span>
      </button>
      <div className={styles.subagentHeadActions}>
        {onInspectSubagent && <button
          type="button"
          className={styles.subagentInspectBtn}
          data-acp-subagent-inspect={item.sessionId}
          aria-label={t('sessions.acpSubagentInspectTitle')}
          aria-describedby={titleId}
          title={t('sessions.acpSubagentInspectTitle')}
          onClick={() => onInspectSubagent(item.sessionId)}
        >
          <Icon name="arrowUpRight" size={12} />
        </button>}
        {stopShown && <button
          type="button"
          className={styles.workItemStop}
          aria-label={t('sessions.acpCancelItem')}
          aria-describedby={titleId}
          title={`${t('sessions.acpCancelItem')} · ${title}`}
          aria-disabled={busy || !stopper || undefined}
          data-work-cancel="session"
          onClick={() => {
            if (busy || !stopper) return;
            setBusy(true);
            setFailure('');
            void stopper('session', item.sessionId, null)
              .catch((value) => setFailure(String((value as { message?: string })?.message ?? value)))
              .finally(() => setBusy(false));
          }}
        >
          <Icon name="square" size={12} />
          <span>{t('sessions.acpCancelItem')}</span>
        </button>}
      </div>
    </div>

    {failure && stopper && <p className={styles.error} role="alert">{failure}</p>}
    {open && <div id={bodyId} className={styles.subagentBody}>
      {dispatch && dispatch.text.trim() && (dispatchFindActive || dispatchLocated) && (
        <div
          className={styles.subagentDispatch}
          data-item-id={dispatch.id}
          data-acp-subagent-dispatch={dispatch.id}
          data-find-hit={dispatchFindActive ? 'active' : undefined}
          data-located={dispatchLocated || undefined}
        >
          <span className={styles.subagentDispatchLabel}>{t('sessions.acpSubagentDispatchLabel')}</span>
          <p className={styles.subagentDispatchBody}>{renderRuns(dispatch.text, searchQuery, searchCase)}</p>
        </div>
      )}
      {showDescription && (
        <p className={styles.subagentDesc} data-acp-subagent-desc="">{renderRuns(item.description!, searchQuery, searchCase)}</p>
      )}
      {summary.text && (
        <p className={styles.subagentSummary} data-acp-subagent-summary="">{renderRuns(summary.text, searchQuery, searchCase)}</p>
      )}
      {summary.raw && <SubagentRawSummary id={item.id} text={summary.text} raw={summary.raw} searchQuery={searchQuery} searchCase={searchCase} />}
      {usingLazyHistory && historyState === 'loading' && !loadedItems.length && <p className={styles.subagentHistoryStatus} data-acp-subagent-history-loading="">
        <Icon name="refresh" size={11} />
        <span>{t('sessions.acpSubagentLoadingHistory')}</span>
      </p>}
      {usingLazyHistory && historyState === 'error' && <div className={styles.subagentHistoryError} role="alert" data-acp-subagent-history-error="">
        <Icon name="alert" size={12} />
        <span>{t('sessions.acpSubagentHistoryFailed', { reason: historyError })}</span>
        <button
          type="button"
          className={styles.action}
          data-variant="quiet"
          data-acp-subagent-history-retry=""
          onClick={() => void loadHistoryPage(nextOffset ?? loadedItems.length, loadedItems.length > 0)}
        >
          {t('sessions.acpSubagentHistoryRetry')}
        </button>
      </div>}
      {visibleInlineChildren.length > 0
        ? <div className={styles.subagentChildren} data-acp-subagent-children="">
            {visibleInlineChildren.map(renderChild)}
          </div>
        : historyState !== 'loading' && historyState !== 'error' && !item.summary && !item.description && !nestedSubagents.length && (
          <p className={styles.note}>{t('sessions.acpSubagentEmpty')}</p>
        )}
      {nestedSubagents.length > 0 && <div className={styles.subagentNestedList} data-acp-subagent-nested="">
        {nestedSubagents.map((nested, index) => {
          const nestedForced = segmentContainsTarget(nested, activeFindItemId) || segmentContainsTarget(nested, locatedId);
          return <AcpSubagentCard
            key={nested.id}
            segment={nested}
            snapshot={snapshot}
            toolName={toolName}
            renderMarkdown={renderMarkdown}
            streamingId={streamingId}
            busyKey={busyKey}
            onAnswer={onAnswer}
            onAnswerAccess={onAnswerAccess}
            onKillTerminal={onKillTerminal}
            onCancelWorkItem={onCancelWorkItem}
            onOpenPath={onOpenPath}
            onOpenExternal={onOpenExternal}
            onRespondElicitation={onRespondElicitation}
            onRespondUrlElicitation={onRespondUrlElicitation}
            onOpenUrlElicitation={onOpenUrlElicitation}
            onOpenDiff={onOpenDiff}
            onLocateItem={onLocateItem}
            onLoadSubagentHistory={onLoadSubagentHistory}
            onInspectSubagent={onInspectSubagent}
            dockedAskUser={dockedAskUser}
            dockedApprovals={dockedApprovals}
            onFocusActionDock={onFocusActionDock}
            forceOpen={nestedForced}
            locateNonce={segmentContainsTarget(nested, locatedId) ? locateNonce : 0}
            revealRevision={revealRevision}
            activeFindItemId={segmentContainsTarget(nested, activeFindItemId) ? activeFindItemId : null}
            locatedId={segmentContainsTarget(nested, locatedId) ? locatedId : null}
            searchQuery={searchQuery}
            searchCase={searchCase}
            embedded
            steady={steady}
            displayTitle={subagentTitle(nested) || `${t('sessions.acpSubagentFallback')} ${index + 1}`}
          />;
        })}
      </div>}
      {usingLazyHistory && historyTruncated && <p className={styles.subagentHistoryStatus} data-acp-subagent-history-truncated="">
        <Icon name="info" size={11} />
        <span>{t('sessions.acpSubagentHistoryTruncated')}</span>
      </p>}
      {usingLazyHistory && nextOffset != null && referenceSessionId && onLoadSubagentHistory && <div className={styles.subagentHistoryStatus}>
        <button
          type="button"
          className={styles.action}
          data-variant="quiet"
          data-acp-subagent-load-more=""
          disabled={historyState === 'loading_more'}
          onClick={() => void loadHistoryPage(nextOffset, true)}
        >
          {historyState === 'loading_more'
            ? t('sessions.acpSubagentLoadingHistory')
            : t('sessions.acpSubagentHistoryLoadMore', { loaded: loadedItems.length, total: Math.max(loadedTotal, loadedItems.length) })}
        </button>
      </div>}
      {abnormalStopKey && <p className={styles.subagentStopNote} data-acp-subagent-stop-reason="">{t(abnormalStopKey)}</p>}
    </div>}
  </section>;
});

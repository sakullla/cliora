import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSubagentHistory, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpChangedFilesStrip } from './AcpChangedFilesStrip';
import { AcpDuration } from './AcpDuration';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { AcpMessage } from './AcpMessage';
import { AcpPlan } from './AcpPlan';
import { AcpStep } from './AcpStep';
import { AcpToolCard } from './AcpToolCard';
import { AcpDetailContext } from './acpDetailContext';
import { useRevealOnce, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import {
  displayPath,
  elicitationDecisionKey,
  elicitationResolvedSummary,
  elicitationResolvedTitleKey,
  formatTokens,
  previewText,
  subagentStateKey,
  subagentSummaryView,
  visibleControls,
} from './acpView';
import { extractChangedFiles, type ChangedFileEntry } from './changedFilesModel';
import type { TimelineSegment } from './timelineModel';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

const SUBAGENT_HISTORY_PAGE_SIZE = 30;
const NORMAL_STOP_REASONS = new Set(['end_turn', 'completed', 'done', 'success', 'stop', 'natural', 'finished']);

function abnormalStopReasonKey(reason: string | null | undefined): string | null {
  const normalized = (reason ?? '').trim().toLowerCase();
  if (!normalized || NORMAL_STOP_REASONS.has(normalized)) return null;
  if (normalized === 'cancelled' || normalized === 'canceled' || normalized === 'aborted') return 'sessions.acpSubagentStopCancelled';
  if (normalized === 'failed' || normalized === 'error') return 'sessions.acpSubagentStopFailed';
  if (normalized === 'limit' || normalized === 'max_tokens' || normalized === 'max_turns' || normalized === 'timeout' || normalized === 'timed_out') return 'sessions.acpSubagentStopLimit';
  if (normalized === 'disconnected') return 'sessions.acpSubagentStopDisconnected';
  if (normalized === 'refusal') return 'sessions.acpSubagentStopRefusal';
  return 'sessions.acpSubagentStopAbnormal';
}

function sameWorkspaceDir(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return Boolean(a && b && norm(a) === norm(b));
}

type SubagentSegment = Extract<TimelineSegment, { kind: 'subagent' }>;

function renderRuns(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

/**
 * Real-time nested Subagent execution card (R6).
 * Collapsed: single quiet line showing title, live state, active tool or real-time summary,
 * step count, and token usage.
 * Expanded: nested compact timeline of the subagent's own plan, changed files, tool steps,
 * thoughts, messages, and read-only footer, with a clickable left collapse rail.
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
  dockedAskUser?: boolean;
  dockedApprovals?: boolean;
  onFocusActionDock?: (requestId: string) => void;
  forceOpen?: boolean;
  locateNonce?: number;
  /** Identifies the timeline's current find reveal. With it, a reveal already applied is
   *  remembered for the session, so a remount keeps what the reader folded since. */
  revealRevision?: string;
  activeFindItemId?: string | null;
  locatedId?: string | null;
  searchQuery?: string;
  searchCase?: boolean;
  /** True when rendered nested inside a turn's unified AcpProcess block (R5). */
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const headRef = useRef<HTMLButtonElement | null>(null);
  const { item, children, dispatch } = segment;

  const [choice, setChoice] = useViewMemory<boolean | null>(`subagent:${item.id}`, null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [loadedItems, setLoadedItems] = useState<AcpTimelineItem[]>([]);
  const [loadedTotal, setLoadedTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [historyTruncated, setHistoryTruncated] = useState(false);
  const [historyState, setHistoryState] = useState<'idle' | 'loading' | 'loading_more' | 'loaded' | 'error'>('idle');
  const [historyError, setHistoryError] = useState('');
  const historySeqRef = useRef(0);
  const referenceSessionId = (item.referenceSessionId ?? '').trim() || null;

  useEffect(() => {
    historySeqRef.current += 1;
    setLoadedItems([]);
    setLoadedTotal(0);
    setNextOffset(null);
    setHistoryTruncated(false);
    setHistoryState('idle');
    setHistoryError('');
  }, [referenceSessionId, snapshot.id]);

  const revisioned = revealRevision !== undefined;
  const forceKey = forceOpen ? (revisioned ? `${revealRevision}:locate:${locateNonce}` : `open:${locateNonce}`) : '';
  if (useRevealOnce(`subagent-force:${item.id}`, forceKey, revisioned)) setChoice(true);

  const usingLazyHistory = children.length === 0;
  const effectiveChildren = usingLazyHistory ? loadedItems : children;

  // Keep the subagent open by default whenever a nested child carries a live non-docked approval/question card (R4, R7).
  const hasLiveCard = useMemo(() => effectiveChildren.some((child) => {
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
  }), [effectiveChildren, snapshot, dockedAskUser, dockedApprovals]);

  // The detailed process (ADR-4) opens every subagent card too.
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

  const summaryView = useMemo(() => subagentSummaryView(item.summary), [item.summary]);
  // A stopped or unreported run may still say how it ended in its own result.
  const settled = item.state !== 'running' && item.state !== 'requires_action';
  const isFailed = item.state === 'failed' || item.stopReason === 'failed' || (settled && summaryView.status === 'failed');
  const isDone = !isFailed && (item.state === 'completed' || (item.state === 'idle' && item.stopReason === 'end_turn') || (settled && summaryView.status === 'completed'));
  const running = !isFailed && item.state === 'running';
  const needsAction = !isFailed && item.state === 'requires_action';
  const visualState = isFailed ? 'failed' : running ? 'running' : needsAction ? 'action' : isDone ? 'done' : 'idle';
  const stopper = onCancelWorkItem && (item.capabilities ?? []).includes('cancel') ? onCancelWorkItem : null;

  const changedFiles = useMemo(() => extractChangedFiles(effectiveChildren), [effectiveChildren]);

  const { stepCount, activeToolTitle, latestChildText } = useMemo(() => {
    let steps = 0;
    let activeTitle = '';
    let latestText = '';
    for (const child of effectiveChildren) {
      if (child.kind === 'tool') {
        steps += 1;
        if (child.status === 'in_progress' || child.status === 'pending') {
          activeTitle = child.title || child.callId;
        }
      } else if (child.kind === 'message') {
        if (child.role === 'thought') steps += 1;
        if (child.role === 'agent' && child.text.trim()) {
          latestText = previewText(child.text);
        }
      }
    }
    return { stepCount: steps, activeToolTitle: activeTitle, latestChildText: latestText };
  }, [effectiveChildren]);

  const title = item.title || item.role || dispatch?.summary || t('sessions.acpSubagentFallback');
  const childToolName = item.title || item.role || toolName;
  const workspaceText = (item.workspace || item.cwd || '').trim();
  const headerTag = (item.agentType || (item.role && item.role !== title ? item.role : '') || '').trim();
  const factEntries = useMemo(() => {
    const facts: Array<{ id: 'role' | 'type' | 'model' | 'workspace'; label: string; value: string; title?: string }> = [];
    if (item.role?.trim() && item.role.trim() !== title) facts.push({ id: 'role', label: t('sessions.acpSubagentRole'), value: item.role.trim() });
    if (item.agentType?.trim() && item.agentType.trim() !== headerTag) facts.push({ id: 'type', label: t('sessions.acpSubagentType'), value: item.agentType.trim() });
    if (item.model?.trim()) facts.push({ id: 'model', label: t('sessions.acpSubagentModel'), value: item.model.trim() });
    if (workspaceText && !sameWorkspaceDir(workspaceText, snapshot.directory)) {
      facts.push({
        id: 'workspace',
        label: t('sessions.acpSubagentWorkspace'),
        value: displayPath(snapshot.directory, workspaceText),
        title: workspaceText,
      });
    }
    return facts;
  }, [item.role, item.agentType, item.model, workspaceText, snapshot.directory, title, headerTag, t]);
  const dispatchPreview = dispatch?.summary && dispatch.summary !== title ? dispatch.summary : '';
  const livePreview = activeToolTitle
    || summaryView.text
    || latestChildText
    || (item.description ? previewText(item.description) : '')
    || dispatchPreview;
  const abnormalStopKey = abnormalStopReasonKey(item.stopReason);
  const dispatchFindActive = !!dispatch && activeFindItemId === dispatch.id;
  const dispatchLocated = !!dispatch && locatedId === dispatch.id;
  // No reported state is not worth a badge that says so on every row.
  const stateKey = subagentStateKey(item.state);
  const stateLabel = isFailed
    ? t('sessions.acpSubagentFailed')
    : isDone
      ? t('sessions.acpSubagentDone')
      : stateKey === 'sessions.acpSubagentUnknown' ? '' : t(stateKey);
  const isFindActive = activeFindItemId === item.id;
  const isLocated = locatedId === item.id;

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
          return <AcpToolCard
            key={child.id}
            call={child}
            snapshot={snapshot}
            busy={busyKey === request.requestId}
            onAnswer={onAnswer}
            onKillTerminal={onKillTerminal}
            onCancelWorkItem={onCancelWorkItem}
            onOpenPath={onOpenPath}
            dockedApproval={dockedApprovals}
            onFocusDock={onFocusActionDock ? () => onFocusActionDock(request.requestId) : undefined}
            forceOpen={childForced}
            locateNonce={childLocated ? locateNonce : 0}
            searchQuery={searchQuery}
            searchCase={searchCase}
            findActive={childFindActive}
            located={childLocated}
          />;
        }
        return <AcpStep
          key={child.id}
          item={child}
          snapshot={snapshot}
          latest={running && index === effectiveChildren.length - 1}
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
            latest={running && index === effectiveChildren.length - 1}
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
      case 'plan':
        return <div key={child.id} className={styles.subagentPlanWrap} data-item-id={child.id}>
          <AcpPlan entries={child.entries} />
        </div>;
      default:
        return null;
    }
  }

  return <section
    className={`${styles.subagent} ${inspectorStyles.inlineSubagentRefined}`}
    data-item-id={item.id}
    data-acp-subagent={item.sessionId}
    data-state={item.state ?? undefined}
    data-subagent-status={visualState}
    data-open={open || undefined}
    data-embedded={embedded || undefined}
    data-find-hit={isFindActive ? 'active' : undefined}
    data-located={isLocated || undefined}
    aria-label={title}
  >
    <button
      ref={headRef}
      type="button"
      className={`${styles.subagentToggle} ${inspectorStyles.inlineSubagentToggleRefined}`}
      aria-expanded={open}
      aria-controls={bodyId}
      onClick={() => setChoice(!open)}
    >
      <Icon name="chevronRight" size={12} className={styles.disclosure} />
      <Icon name="branch" size={12} className={styles.subagentBranchIcon} />
      {running && <span className={styles.subagentPulse} aria-hidden="true" />}
      <strong className={styles.subagentTitle}>{renderRuns(title, searchQuery, searchCase)}</strong>
      {headerTag && <span className={styles.subagentBadge} data-acp-subagent-badge="">{visibleControls(headerTag)}</span>}
      {stateLabel && <span
        className={styles.subagentState}
        data-state={visualState}
      >
        {stateLabel}
      </span>}
      {!open && livePreview && <span className={styles.subagentLivePreview} title={livePreview}>
        {renderRuns(livePreview, searchQuery, searchCase)}
      </span>}
      <span className={styles.subagentMeta}>
        <span className={inspectorStyles.inlineSubagentDuration}>
          <AcpDuration sessionId={snapshot.id} id={item.id} running={running} kind="card" />
        </span>
        {stepCount > 0 && <span className={styles.subagentMetric}>{t('sessions.acpSubagentSteps', { count: stepCount })}</span>}
        {item.usage && item.usage.used > 0 && <span className={styles.subagentMetric} title={t('sessions.acpSubagentTokens', { value: formatTokens(item.usage.used) })}>{formatTokens(item.usage.used)}</span>}
      </span>
    </button>

    {open && <div id={bodyId} className={styles.subagentBody}>
      {factEntries.length > 0 && <div className={styles.subagentFacts} data-acp-subagent-facts="">
        {factEntries.map((fact) => <span key={fact.id} className={styles.subagentFact} data-acp-subagent-fact={fact.id} title={fact.title ?? fact.value}>
          <span className={styles.subagentFactLabel}>{fact.label}</span>
          <span className={styles.subagentFactValue}>{visibleControls(fact.value)}</span>
        </span>)}
      </div>}
      {dispatch && dispatch.text.trim() && <div
        className={styles.subagentDispatch}
        data-item-id={dispatch.id}
        data-acp-subagent-dispatch={dispatch.id}
        data-find-hit={dispatchFindActive ? 'active' : undefined}
        data-located={dispatchLocated || undefined}
      >
        <span className={styles.subagentDispatchLabel}>{t('sessions.acpSubagentDispatchLabel')}</span>
        <p className={styles.subagentDispatchBody}>{renderRuns(dispatch.text, searchQuery, searchCase)}</p>
      </div>}
      {item.description && <p className={styles.subagentDesc}>{renderRuns(item.description, searchQuery, searchCase)}</p>}
      {item.summary && !children.length && <p className={styles.subagentSummary}>{renderRuns(summaryView.text || item.summary, searchQuery, searchCase)}</p>}
      {item.plan.length > 0 && <div className={styles.subagentPlanWrap} aria-label={t('sessions.acpSubagentPlan')}>
        <AcpPlan entries={item.plan} />
      </div>}
      {changedFiles.length > 0 && <AcpChangedFilesStrip
        segmentId={`subagent:${item.id}`}
        files={changedFiles}
        directory={snapshot.directory}
        onOpenDiff={onOpenDiff}
        onLocateStep={onLocateItem}
        onOpenPath={onOpenPath}
      />}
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
      {effectiveChildren.length > 0
        ? <div className={styles.subagentChildren} data-acp-subagent-children="">
            {effectiveChildren.map(renderChild)}
          </div>
        : historyState !== 'loading' && historyState !== 'error' && !item.plan.length && !item.summary && !item.description && <p className={styles.note}>{t('sessions.acpSubagentEmpty')}</p>}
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
      {stopper && <div className={styles.subagentFoot}>
        <button
          type="button"
          className={styles.action}
          data-variant="quiet"
          disabled={busy}
          data-work-cancel="session"
          onClick={() => {
            setBusy(true);
            setFailure('');
            void stopper('session', item.sessionId, null)
              .catch((value) => setFailure(String((value as { message?: string })?.message ?? value)))
              .finally(() => setBusy(false));
          }}
        >
          {t('sessions.acpCancelItem')}
        </button>
      </div>}
      {failure && <p className={styles.error} role="alert">{failure}</p>}
    </div>}
  </section>;
});

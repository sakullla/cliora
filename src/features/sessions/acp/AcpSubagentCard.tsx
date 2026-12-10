import { memo, useContext, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpChangedFilesStrip } from './AcpChangedFilesStrip';
import { AcpCollapseRail } from './AcpCollapseRail';
import { AcpDuration } from './AcpDuration';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { AcpMessage } from './AcpMessage';
import { AcpPlan } from './AcpPlan';
import { AcpStep } from './AcpStep';
import { AcpToolCard } from './AcpToolCard';
import { AcpDetailContext } from './acpDetailContext';
import { useRevealOnce, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import { formatTokens, previewText, subagentStateKey, subagentSummaryView, visibleControls } from './acpView';
import { extractChangedFiles, type ChangedFileEntry } from './changedFilesModel';
import type { TimelineSegment } from './timelineModel';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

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
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const headRef = useRef<HTMLButtonElement | null>(null);
  const { item, children } = segment;

  const [choice, setChoice] = useViewMemory<boolean | null>(`subagent:${item.id}`, null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const revisioned = revealRevision !== undefined;
  const forceKey = forceOpen ? (revisioned ? `${revealRevision}:locate:${locateNonce}` : `open:${locateNonce}`) : '';
  if (useRevealOnce(`subagent-force:${item.id}`, forceKey, revisioned)) setChoice(true);

  // Keep the subagent open by default whenever a nested child carries a live non-docked approval/question card (R4, R7).
  const hasLiveCard = useMemo(() => children.some((child) => {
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
  }), [children, snapshot, dockedAskUser, dockedApprovals]);

  const detail = useContext(AcpDetailContext);
  const open = choice ?? (detail || hasLiveCard);

  const summaryView = useMemo(() => subagentSummaryView(item.summary), [item.summary]);
  // A stopped or unreported run may still say how it ended in its own result.
  const settled = item.state !== 'running' && item.state !== 'requires_action';
  const isFailed = item.state === 'failed' || item.stopReason === 'failed' || (settled && summaryView.status === 'failed');
  const isDone = !isFailed && (item.state === 'completed' || (item.state === 'idle' && item.stopReason === 'end_turn') || (settled && summaryView.status === 'completed'));
  const running = !isFailed && item.state === 'running';
  const needsAction = !isFailed && item.state === 'requires_action';
  const visualState = isFailed ? 'failed' : running ? 'running' : needsAction ? 'action' : isDone ? 'done' : 'idle';
  const stopper = onCancelWorkItem && (item.capabilities ?? []).includes('cancel') ? onCancelWorkItem : null;

  const changedFiles = useMemo(() => extractChangedFiles(children), [children]);

  const { stepCount, activeToolTitle, latestChildText } = useMemo(() => {
    let steps = 0;
    let activeTitle = '';
    let latestText = '';
    for (const child of children) {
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
  }, [children]);

  const title = item.title || t('sessions.acpSubagentFallback');
  const childToolName = item.title || toolName;
  const livePreview = activeToolTitle
    || summaryView.text
    || latestChildText
    || (item.description ? previewText(item.description) : '');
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
              <span className={styles.dockReceiptDot} aria-hidden="true" />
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
          latest={running && index === children.length - 1}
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
            latest={running && index === children.length - 1}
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
            <span className={styles.dockReceiptDot} aria-hidden="true" />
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
        return <p key={child.id} className={styles.note} data-item-id={child.id}>
          {renderRuns(child.message, searchQuery, searchCase)}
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
      <AcpCollapseRail label={title} onCollapse={() => setChoice(false)} headerRef={headRef} />
      {item.description && <p className={styles.subagentDesc}>{renderRuns(item.description, searchQuery, searchCase)}</p>}
      {item.summary && !children.length && <p className={styles.subagentSummary}>{renderRuns(item.summary, searchQuery, searchCase)}</p>}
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
      {children.length > 0
        ? <div className={styles.subagentChildren} data-acp-subagent-children="">
            {children.map(renderChild)}
          </div>
        : !item.plan.length && !item.summary && !item.description && <p className={styles.note}>{t('sessions.acpSubagentEmpty')}</p>}
      {item.stopReason && <p className={styles.note}>{t('sessions.acpSubagentStopped', { reason: item.stopReason })}</p>}
      <div className={styles.subagentFoot}>
        <span className={styles.note}>{t('sessions.acpSubagentReadOnly')}</span>
        {stopper && <button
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
        </button>}
      </div>
      {failure && <p className={styles.error} role="alert">{failure}</p>}
    </div>}
  </section>;
});

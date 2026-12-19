import { memo, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpToolCall } from '../../../types/acp';
import { acpCardAnswerable, acpIsLive } from '../acpSession';
import { AcpPermissionCard } from './AcpPermissionCard';
import { AcpDuration } from './AcpDuration';
import { failedStatusLabel, failedStepHint, useTitleCut } from './AcpStep';
import { AcpDetailContext } from './acpDetailContext';
import { stepRunning } from './acpStepMemory';
import { AcpToolBody, renderRuns, toolOutputText, toolSummaryOf } from './AcpToolBody';
import { useAcpContextTarget } from './acpContextTarget';
import { TimelineFollowContext, toolBodyPropsEqual, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import { acpInputStreaming, computeFoldAnchorScrollTop, toolKindOf, toolKindView, toolStatusIcon, toolStatusKey } from './acpView';
import styles from './acp.module.css';

/** The longest title a hover tooltip repeats. */
const TITLE_HINT_MAX = 400;

/** The open body redraws only when what it shows changes, not on every snapshot. */
const ToolBody = memo(AcpToolBody, toolBodyPropsEqual);

/**
 * One standalone tool call, merged in place by its call id (R1, R4).
 * Completed and failed calls stay folded by default (unless carrying a live permission
 * request), with quiet low-saturation check icons for completed calls and clear semantic
 * emphasis reserved for running, failed, or waiting states. Expanded bodies carry a
 * clickable left border rail for one-click collapse.
 */
export const AcpToolCard = memo(function AcpToolCard({
  call,
  snapshot,
  busy,
  onAnswer,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onSideChat,
  dockedApproval = false,
  onFocusDock,
  forceOpen = false,
  locateNonce = 0,
  searchQuery = '',
  searchCase = false,
  findActive = false,
  located = false,
}: {
  call: AcpToolCall;
  snapshot: AcpTimelineRowState;
  busy: boolean;
  onAnswer: (requestId: string, optionId: string | null) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  /** Stops this one call; present only where the object published `cancel`. */
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onSideChat?: (context: { snippet: string; snippetLabel?: string }) => void;
  /** When true, a live permission request is handled by AcpActionDock and renders here as a lightweight status receipt. */
  dockedApproval?: boolean;
  /** Expands and focuses the bottom Action Dock on this permission request. */
  onFocusDock?: () => void;
  /** Automatically opens a folded card when targeted by find or locate. */
  forceOpen?: boolean;
  locateNonce?: number;
  searchQuery?: string;
  searchCase?: boolean;
  findActive?: boolean;
  located?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const headRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const pendingFoldAnchor = useRef(false);
  const [override, setOverride] = useViewMemory<boolean | null>(`card:${call.id}`, null);
  const detail = useContext(AcpDetailContext);
  const suspendFollow = useContext(TimelineFollowContext);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  // Starts unforced, so a card that mounts already targeted opens too, and repeated locateNonce re-opens.
  const forceKey = forceOpen ? `open:${locateNonce}` : '';
  const [prevForceKey, setPrevForceKey] = useState('');
  if (forceKey !== prevForceKey) {
    setPrevForceKey(forceKey);
    if (forceOpen) setOverride(true);
  }

  const kind = toolKindOf(call);
  const view = toolKindView(kind);
  const request = call.permission;
  const answerable = !!request && acpCardAnswerable(snapshot, request.requestId);
  const receiptDocked = answerable && dockedApproval && !request.userQuestion;
  // Failed calls and approvals docked to the bottom Action Dock stay compact and folded by default
  // (manual expand still works, and approved calls expand normally once running, R4).
  const defaultOpen = !receiptDocked && (answerable || call.status === 'in_progress' || call.status === 'pending');
  // The detailed process (ADR-4) opens every other card.
  const open = override ?? (defaultOpen || (detail && !receiptDocked));
  useLayoutEffect(() => {
    if (open || !pendingFoldAnchor.current) return;
    pendingFoldAnchor.current = false;
    const head = toggleRef.current ?? headRef.current;
    const scroller = head?.closest<HTMLElement>('[role="log"]');
    if (!head || !scroller) return;
    const nextTop = computeFoldAnchorScrollTop({
      headTop: head.getBoundingClientRect().top,
      scrollerTop: scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    });
    if (nextTop != null) {
      scroller.scrollTop = nextTop;
      scroller.dispatchEvent(new Event('scroll'));
    }
  }, [open]);
  const collapseFromRail = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const head = toggleRef.current ?? headRef.current;
    const scroller = head?.closest<HTMLElement>('[role="log"]');
    if (head && scroller) {
      const headOffset = head.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (headOffset < 16) {
        suspendFollow();
        pendingFoldAnchor.current = true;
      }
    }
    if (event.detail === 0 || document.activeElement === event.currentTarget) {
      toggleRef.current?.focus({ preventScroll: true });
    }
    setOverride(false);
  }, [suspendFollow, setOverride]);
  // Waiting for the user's answer is not running: no timer, no spinner (D5).
  const waitingApproval = answerable && stepRunning(call.status);
  const title = call.title || call.callId;
  const summary = toolSummaryOf(call, searchQuery.trim() ? null : snapshot.directory);
  const fullSummary = toolSummaryOf(call);
  const arriving = acpInputStreaming(call);
  // The capability list is the object's own: a report that no longer lists
  // `cancel` takes the action away, and a settled call offers nothing to stop.
  const stoppable = !!onCancelWorkItem && (call.capabilities ?? []).includes('cancel')
    && (call.status === 'pending' || call.status === 'in_progress' || call.status === 'paused');
  // A failed call names its exit on the status chip, always visible (ADR-4).
  const failedStatus = call.status === 'failed' && !answerable ? failedStatusLabel(call, snapshot, t) : null;
  const statusLabel = failedStatus ? failedStatus.label : t(request?.userQuestion && answerable ? 'sessions.taskNeedsAnswer' : waitingApproval ? 'sessions.taskNeedsApproval' : toolStatusKey(call.status));
  const quietCompleted = call.status === 'completed' && !answerable;
  const [titleRef, titleCut] = useTitleCut(open);
  const failedHint = !open && call.status === 'failed' ? failedStepHint(call, snapshot, t, !!failedStatus?.exit) : '';
  // A folded title cut to one line tells the whole of it on hover (bounded: a pasted script is not a tooltip).
  const titleHint = !open && title.length > 24 ? (title.length > TITLE_HINT_MAX ? `${title.slice(0, TITLE_HINT_MAX - 1)}…` : title) : undefined;
  const collapsedSummary = failedHint || summary;
  // A right-click on the card copies its command or output and folds it (ADR-6); a
  // terminal or a path inside answers for itself.
  const contextRef = useAcpContextTarget<HTMLDivElement>(() => {
    const terminal = call.content.find((content) => content.type === 'terminal');
    const terminalCommand = terminal && terminal.type === 'terminal' ? snapshot.terminals?.find((item) => item.terminalId === terminal.terminalId)?.command : undefined;
    return {
      kind: 'tool',
      command: kind === 'execute' ? (call.title || terminalCommand || undefined) : (terminalCommand || undefined),
      output: toolOutputText(call, snapshot) || undefined,
      open: { on: open, toggle: () => setOverride(!open) },
    };
  });

  return <div
    ref={contextRef}
    data-acp-ctx="tool"
    className={styles.tool}
    data-item-id={call.id}
    data-status={call.status}
    data-tool-kind={kind}
    data-subagent={call.subagent ?? undefined}
    data-open={open || undefined}
    data-waiting={(answerable && !receiptDocked) || undefined}
    data-dock-waiting={receiptDocked || undefined}
    data-find-hit={findActive ? 'active' : undefined}
    data-located={located || undefined}
  >
    <div ref={headRef} className={styles.toolHead}>
      <button ref={toggleRef} type="button" className={styles.toolToggle} aria-expanded={open} aria-controls={bodyId} onClick={() => setOverride(!open)}>
        <Icon name="chevronRight" size={12} className={styles.disclosure} />
        <span className={styles.toolKind} title={t(view.key)}><Icon name={view.icon} size={13} /><span className={styles.srOnly}>{t(view.key)}</span></span>
        <strong ref={titleRef} className={styles.toolTitle} data-mono={kind === 'execute' || undefined} title={titleHint}>{renderRuns(title, searchQuery, searchCase)}</strong>
        {!open && collapsedSummary && <span
          className={failedHint ? styles.stepFailedHint : styles.toolSummary}
          title={failedHint || (fullSummary !== summary ? fullSummary : undefined)}
        >{renderRuns(collapsedSummary, searchQuery, searchCase)}</span>}
        {/* The write parameter is still arriving: say how much has, instead of drawing
            the half-written JSON over and over (R24). */}
        {arriving && <span className={styles.toolInput} data-acp-raw-progress={call.rawInput?.length ?? 0}>{t('sessions.acpToolInputProgress', { count: call.rawInput?.length ?? 0 })}</span>}
      </button>
      {!waitingApproval && <AcpDuration sessionId={snapshot.id} id={call.id} running={acpIsLive(snapshot) && stepRunning(call.status)} kind="card" />}
      {call.autoAllowed && <span
        className={styles.autoApproveBadge}
        data-acp-tool-auto-allowed={call.autoAllowed.profile}
        data-profile-reason={call.autoAllowed.reasonCode}
        title={call.autoAllowed.summary}
      >
        <Icon name="shield" size={11} />
        <span>{t(call.autoAllowed.profile === 'workspace_safe' ? 'sessions.acpToolAutoAllowedBadge_workspace_safe' : 'sessions.acpToolAutoAllowedBadge_auto_yolo')}</span>
      </span>}
      {onSideChat && acpIsLive(snapshot) && <button
        type="button"
        className={styles.iconAction}
        data-acp-tool-side-chat=""
        aria-label={t('sessions.sideChatAskTool')}
        title={t('sessions.sideChatAskTool')}
        onClick={(event) => {
          event.stopPropagation();
          const excerpt = toolOutputText(call, snapshot) || call.rawInput || title;
          onSideChat({ snippet: excerpt, snippetLabel: title });
        }}
      >
        <Icon name="chat" size={11} />
      </button>}
      {receiptDocked
        ? null
        : quietCompleted
          ? <span className={styles.toolStatusQuiet} role="img" aria-label={statusLabel} title={statusLabel}>
              <Icon name="check" size={12} />
            </span>
          : <span className={styles.toolStatus} data-status={answerable ? 'waiting' : call.status} data-acp-tool-exit={failedStatus?.exit ?? undefined}>
              <Icon name={waitingApproval ? 'shield' : toolStatusIcon(call.status)} size={12} className={!waitingApproval && call.status === 'in_progress' && acpIsLive(snapshot) ? styles.toolSpinner : undefined} />
              {statusLabel}
            </span>}
    </div>
    {open && <div className={styles.toolBodyRail}>
      <button
        type="button"
        className={`${styles.collapseRail} ${styles.toolCollapseRail}`}
        data-acp-fold-rail="tool-card"
        aria-label={t('sessions.acpCollapseSection', { label: title })}
        title={t('sessions.acpCollapseRail')}
        onClick={collapseFromRail}
      />
      <ToolBody
        id={bodyId}
        call={call}
        snapshot={snapshot}
        titleShown={!titleCut}
        onKillTerminal={onKillTerminal}
        onCancelWorkItem={onCancelWorkItem}
        onOpenPath={onOpenPath}
        forceOpen={forceOpen}
        searchQuery={searchQuery}
        searchCase={searchCase}
      />
    </div>}
    {stoppable && <div className={styles.cardActions}>
      <button type="button" className={styles.action} data-variant="quiet" disabled={stopping} data-work-cancel="tool"
        onClick={() => {
          setStopping(true);
          setStopError('');
          void onCancelWorkItem('tool', call.callId, call.subagent)
            .catch((value) => setStopError(String((value as { message?: string })?.message ?? value)))
            .finally(() => setStopping(false));
        }}>{t('sessions.acpCancelItem')}</button>
    </div>}
    {stopError && <p className={styles.error} role="alert">{stopError}</p>}
    {request && answerable && (receiptDocked
      ? <div className={styles.dockReceiptInline} data-acp-dock-receipt={request.requestId} data-request-id={request.requestId}>
        <Icon name="shield" size={12} className={styles.dockReceiptIcon} />
        <span className={styles.dockReceiptTag}>
          {t('sessions.acpDockedWaitingPermission', { defaultValue: '等待审批 · 已停靠至底部行动区' })}
        </span>
        {onFocusDock && <button
          type="button"
          className={styles.dockReceiptAction}
          data-acp-receipt-focus=""
          onClick={onFocusDock}
        >
          {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
        </button>}
      </div>
      : <AcpPermissionCard title={title} request={request} busy={busy} onAnswer={onAnswer} />)}
  </div>;
});

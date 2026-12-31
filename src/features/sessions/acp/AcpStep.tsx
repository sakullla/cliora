import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import { FoldButton } from '../../../components/ui';
import type { AcpToolCall } from '../../../types/acp';
import { acpCardAnswerable, acpTerminal } from '../acpSession';
import { AcpAutoApproval } from './AcpAutoApproval';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDuration } from './AcpDuration';
import { AcpInboundImages } from './AcpImagePreview';
import { AcpDetailContext } from './acpDetailContext';
import { stepRunning } from './acpStepMemory';
import { AcpToolBody, renderRuns, toolOutputText, toolSummaryOf } from './AcpToolBody';
import { useAcpContextTarget } from './acpContextTarget';
import { isAutoApprovalCode, stepSummaryShown, type ProcessEntry } from './timelineModel';
import { toolDetail, toolHeadline, headlineText } from './toolTitle';
import { TimelineFollowContext, toolBodyPropsEqual, useAcpCallSnapshot, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import {
  acpInputStreaming,
  computeFoldAnchorScrollTop,
  elicitationDecisionKey,
  elicitationResolvedSummary,
  elicitationResolvedTitleKey,
  inlineRuns,
  parseCommandOutput,
  previewText,
  stripOuterCodeFence,
  terminalText,
  toolKindOf,
  toolKindView,
  toolStatusKey,
} from './acpView';
import styles from './acp.module.css';
import { errorMessage } from '../../../lib/feedback';

/** The open body redraws only when what it shows changes, not on every snapshot. */
const ToolBody = memo(AcpToolBody, toolBodyPropsEqual);

type StepStatus = AcpToolCall['status'] | 'interrupted';

function statusIcon(status: StepStatus): IconName {
  switch (status) {
    case 'in_progress': return 'refresh';
    case 'failed': return 'alert';
    case 'interrupted': return 'ban';
    default: return 'clock';
  }
}

function renderInline(text: string, query: string, caseSensitive: boolean) {
  if (/[`*_]/.test(query)) return renderRuns(text, query, caseSensitive);
  return inlineRuns(text).map((run, index) => run.kind === 'strong'
    ? <strong key={index}>{renderRuns(run.text, query, caseSensitive)}</strong>
    : run.kind === 'code'
      ? <code key={index} className={styles.inlineCode}>{renderRuns(run.text, query, caseSensitive)}</code>
      : <span key={index}>{renderRuns(run.text, query, caseSensitive)}</span>);
}

/** How a failed call's command ended, when it says so: a non-zero exit code or a signal
 *  from its terminal, or the exit code its text output reports. */
export function toolExitOf(call: AcpToolCall, snapshot: AcpTimelineRowState): { code: number } | { signal: string } | null {
  for (const content of call.content) {
    if (content.type === 'terminal') {
      const exit = acpTerminal(snapshot, content.terminalId)?.exitStatus;
      if (exit?.exitCode != null && exit.exitCode !== 0) return { code: exit.exitCode };
      if (exit?.signal) return { signal: exit.signal };
    }
  }
  if (call.toolKind !== 'execute') return null;
  for (const content of call.content) {
    if (content.type === 'text' && content.text.trim()) {
      const parsed = parseCommandOutput(content.text);
      if (parsed.exitCode !== null && parsed.exitCode !== 0) return { code: parsed.exitCode };
    }
  }
  return null;
}

/** The status chip of a failed call (ADR-4): "失败 · 退出码 N" when the exit is known. */
export function failedStatusLabel(call: AcpToolCall, snapshot: AcpTimelineRowState, t: { (key: string): string; (key: string, opts: Record<string, unknown>): string }): { label: string; exit: string | null } {
  const exit = toolExitOf(call, snapshot);
  if (!exit) return { label: t('sessions.acpToolFailed'), exit: null };
  return 'code' in exit
    ? { label: t('sessions.acpToolExitChip', { code: exit.code }), exit: String(exit.code) }
    : { label: t('sessions.acpToolSignalChip', { signal: exit.signal }), exit: exit.signal };
}

/** Short single-line reason shown on a folded failed step (exit code or first error line).
 *  With `omitExit` the exit is left to the status chip and only the error line remains:
 *  for a terminal, the last line it printed. */
export function failedStepHint(call: AcpToolCall, snapshot: AcpTimelineRowState, t: { (key: string): string; (key: string, opts: Record<string, unknown>): string }, omitExit = false): string {
  for (const content of call.content) {
    if (content.type === 'terminal') {
      const terminal = acpTerminal(snapshot, content.terminalId);
      const exit = terminal?.exitStatus;
      if (omitExit) {
        const lastLine = terminalText(terminal?.output ?? '').trimEnd().split('\n').pop();
        const line = exit && (exit.exitCode || exit.signal) && lastLine ? previewText(lastLine) : '';
        if (line) return line.length > 80 ? `${line.slice(0, 79)}…` : line;
        continue;
      }
      if (exit?.exitCode != null && exit.exitCode !== 0) return t('sessions.acpTerminalExit', { code: exit.exitCode });
      if (exit?.signal) return t('sessions.acpTerminalSignal', { signal: exit.signal });
    }
  }
  for (const content of call.content) {
    if (content.type === 'text' && content.text.trim()) {
      const parsed = call.toolKind === 'execute' ? parseCommandOutput(content.text) : null;
      if (parsed && parsed.exitCode !== null && parsed.exitCode !== 0 && !parsed.body.trim()) {
        return omitExit ? '' : t('sessions.acpTerminalExit', { code: parsed.exitCode });
      }
      const source = parsed ? (parsed.body || parsed.raw) : stripOuterCodeFence(content.text);
      const firstLine = /^\S[^\n]*/.exec(source.trimStart())?.[0];
      if (firstLine) {
        const compact = previewText(firstLine);
        const line = compact.length > 80 ? `${compact.slice(0, 79)}…` : compact;
        return !omitExit && parsed && parsed.exitCode !== null && parsed.exitCode !== 0
          ? `${t('sessions.acpTerminalExit', { code: parsed.exitCode })} · ${line}`
          : line;
      }
    }
  }
  // A result reported only in rawOutput (an MCP error) still names why the step failed.
  const reported = call.output?.error ? /^\S[^\n]*/.exec(call.output.text.trimStart())?.[0] : undefined;
  if (reported) {
    const compact = previewText(reported);
    return compact.length > 80 ? `${compact.slice(0, 79)}…` : compact;
  }
  return '';
}

/** Whether the title already names the file the call touched, so its place can give way in a narrow row. */
function titleNames(title: string, call: AcpToolCall): boolean {
  const path = call.locations[0]?.path ?? call.content.flatMap((content) => content.type === 'diff' ? [content.path] : [])[0];
  const name = path?.split(/[\\/]/).pop();
  return !!name && title.includes(name);
}

/** Characters of a title its hover text shows: a whole patch would cover the window. */
const TITLE_HINT = 400;

/** Interim text longer than this folds to a few lines, with "show all". */
const LONG_NOTE = 360;
const LONG_NOTE_LINES = 4;

/** Whether a one-line title is cut off with an ellipsis, re-read when its width changes:
 *  the full command block under an open step only repeats a title the line already shows whole.
 *  Only observes while open so hundreds of folded steps hold zero ResizeObservers. */
function useTitleCut(enabled: boolean, title: string): [(node: HTMLElement | null) => void, boolean] {
  const [cut, setCut] = useState(false);
  const nodeRef = useRef<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    nodeRef.current = node;
  }, []);
  useEffect(() => {
    const node = nodeRef.current;
    if (!enabled || !node) return;
    const measure = () => setCut(node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, title]);
  return [ref, enabled && cut];
}

/**
 * One step of a turn's work process, on one line (R1, R4): a tool call (kind glyph,
 * title, status), a thought (a quiet one-line preview) or the agent's interim text
 * (plain text, never signed). Completed and failed calls stay compact and folded by
 * default (unless carrying a live approval/question); expanded steps carry a clickable
 * left border rail for one-click collapse.
 */
export const AcpStep = memo(function AcpStep({
  item,
  snapshot: rawSnapshot,
  latest = false,
  ended = false,
  awaiting = false,
  streaming = false,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  forceOpen = false,
  locateNonce = 0,
  searchQuery = '',
  matchedPath,
  searchCase = false,
  findActive = false,
  located = false,
}: {
  item: ProcessEntry;
  snapshot: AcpTimelineRowState;
  /** The newest step of a running turn: the only one with an activity indicator. */
  latest?: boolean;
  /** The turn is over: a call still running was interrupted. */
  ended?: boolean;
  /** The call waits on an approval shown elsewhere (an access card in the dock): it
   *  reads "awaiting approval", without a running timer or spinner (D5). */
  awaiting?: boolean;
  streaming?: boolean;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  forceOpen?: boolean;
  /** Monotonic counter so repeated locate clicks on the same step re-open it. */
  locateNonce?: number;
  searchQuery?: string;
  /** A path found by the inspector can be a later file in a multi-file step. */
  matchedPath?: string;
  searchCase?: boolean;
  findActive?: boolean;
  located?: boolean;
}) {
  const { t } = useTranslation();
  const snapshot = useAcpCallSnapshot(item.kind === 'tool' ? item : null, rawSnapshot);
  const bodyId = useId();
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const pendingFoldAnchor = useRef(false);
  const [override, setOverride] = useViewMemory<boolean | null>(`step:${item.id}`, null);
  // The detailed process (ADR-4) opens thoughts, long interim text and tool steps.
  const detail = useContext(AcpDetailContext);
  const suspendFollow = useContext(TimelineFollowContext);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const stepOpen = item.kind === 'message' && item.role === 'thought'
    ? (override ?? detail)
    : item.kind === 'tool'
      ? (override ?? ((!!item.permission && acpCardAnswerable(snapshot, item.permission.requestId)) || detail))
      : false;
  useLayoutEffect(() => {
    if (stepOpen || !pendingFoldAnchor.current) return;
    pendingFoldAnchor.current = false;
    const head = toggleRef.current;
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
  }, [stepOpen]);
  const collapseFromRail = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const head = toggleRef.current;
    const scroller = head?.closest<HTMLElement>('[role="log"]');
    if (head && scroller) {
      const headOffset = head.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (headOffset < 16) {
        suspendFollow();
        pendingFoldAnchor.current = true;
      }
    }
    if (event.detail === 0 || document.activeElement === event.currentTarget) {
      head?.focus({ preventScroll: true });
    }
    setOverride(false);
  }, [suspendFollow, setOverride]);
  // Starts unforced, so a step that mounts already targeted opens too, and repeated locateNonce re-opens.
  const forceKey = forceOpen ? `open:${locateNonce}` : '';
  const [prevForceKey, setPrevForceKey] = useState('');
  if (forceKey !== prevForceKey) {
    setPrevForceKey(forceKey);
    if (forceOpen) setOverride(true);
  }
  const findState = findActive ? 'active' : undefined;
  // A host can label a single terminal with a sentence such as “Start server”.
  // Show the label in full on expansion and copy the command from the terminal.
  const terminal = item.kind === 'tool' ? item.content.find((entry) => entry.type === 'terminal') : undefined;
  const terminalCommand = terminal ? acpTerminal(snapshot, terminal.terminalId)?.command : undefined;
  const terminalLabel = !!terminalCommand && item.kind === 'tool' && item.toolKind === 'execute'
    && !terminalCommand.trim().startsWith(item.title.trim()) && toolHeadline(item).kind === 'text'
    && item.content.filter((entry) => entry.type === 'terminal').length === 1;
  // A tool step answers a right-click like a tool card, interim text and thoughts like a
  // message (ADR-6); a terminal or a path inside answers for itself. Read when a menu opens.
  const contextRef = useAcpContextTarget<HTMLDivElement>(() => {
    if (item.kind === 'message') {
      const long = item.text.length > LONG_NOTE || item.text.split('\n').length > LONG_NOTE_LINES;
      const shown = override ?? detail;
      const foldable = item.role === 'thought' || long;
      return { kind: 'message', text: item.text || undefined, open: foldable ? { on: shown, toggle: () => setOverride(!shown) } : undefined };
    }
    if (item.kind !== 'tool') return { kind: 'message' };
    const shown = override ?? ((!!item.permission && acpCardAnswerable(snapshot, item.permission.requestId)) || detail);
    return {
      kind: 'tool',
      command: !terminalLabel && (toolKindOf(item) === 'execute' || toolHeadline(item).kind === 'patch')
        ? toolDetail(item, terminalCommand).text || undefined : terminalCommand || undefined,
      output: toolOutputText(item, snapshot) || undefined,
      open: { on: shown, toggle: () => setOverride(!shown) },
    };
  });

  if (item.kind === 'elicitation') {
    const resolvedSummary = elicitationResolvedSummary(item);
    return <div
      ref={contextRef}
      className={styles.elicitationStepRow}
      data-item-id={item.id}
      data-acp-step="elicitation"
      data-decision={item.decision}
      data-request-id={item.requestId ?? undefined}
      data-find-hit={findState}
      data-located={located || undefined}
      aria-label={t(elicitationResolvedTitleKey(item.decision))}
    >
      <Icon name={item.decision === 'accepted' ? 'check' : 'info'} size={12} />
      <span className={styles.elicitationStepLabel}>{t(elicitationResolvedTitleKey(item.decision))}</span>
      {resolvedSummary && <span className={styles.elicitationStepSummary} title={resolvedSummary}>
        {renderRuns(resolvedSummary, searchQuery, searchCase)}
      </span>}
      {item.decision !== 'accepted' && <span className={styles.note}>{t(elicitationDecisionKey(item.decision))}</span>}
    </div>;
  }

  if (item.kind === 'notice') {
    if (isAutoApprovalCode(item.code)) {
      return <AcpAutoApproval
        item={item}
        embedded
        forceOpen={forceOpen}
        locateNonce={locateNonce}
        searchQuery={searchQuery}
        searchCase={searchCase}
        findActive={findActive}
        located={located}
      />;
    }
    const icon = item.level === 'warning' ? 'alert' : 'info';
    return <p
      className={styles.notice}
      data-item-id={item.id}
      data-step="notice"
      data-level={item.level}
      data-code={item.code || undefined}
      data-find-hit={findState}
      data-located={located || undefined}
    >
      <Icon name={icon} size={12} />
      <span>{item.code === 'trimmed' ? t('sessions.acpTrimmed') : renderRuns(item.text, searchQuery, searchCase)}</span>
    </p>;
  }

  if (item.kind === 'message' && item.role !== 'thought') {
    // Interim text reads whole as plain text; only a long one folds to a few lines.
    const long = item.text.length > LONG_NOTE || item.text.split('\n').length > LONG_NOTE_LINES;
    const all = override ?? detail;
    return <div
      ref={contextRef}
      data-acp-ctx="message"
      className={styles.stepNoteRow}
      data-item-id={item.id}
      data-step="text"
      data-role={item.role}
      data-streaming={streaming || undefined}
      data-find-hit={findState}
      data-located={located || undefined}
    >
      <p id={bodyId} className={styles.stepNote} data-folded={(long && !all) || undefined}>
        {renderInline(item.text, searchQuery, searchCase)}
        {item.truncated && <span className={styles.truncated}>{t('sessions.acpTruncated')}</span>}
      </p>
      {/* A picture the agent sent back inside its interim text shows here too instead
          of vanishing into the fold (R12/R25). */}
      <AcpInboundImages messageId={item.id} media={snapshot.media} />
      {long && <FoldButton expanded={all} className={styles.contentFold} aria-controls={bodyId} onClick={() => setOverride(!all)}>
        {all ? t('sessions.acpShowLess') : t('sessions.acpShowAll')}
      </FoldButton>}
    </div>;
  }

  if (item.kind === 'message') {
    const open = override ?? detail;
    const preview = previewText(item.text);
    return <div
      ref={contextRef}
      data-acp-ctx="message"
      className={styles.step}
      data-item-id={item.id}
      data-step="thought"
      data-role={item.role}
      data-open={open || undefined}
      data-streaming={streaming || undefined}
      data-find-hit={findState}
      data-located={located || undefined}
    >
      <button ref={toggleRef} type="button" className={styles.stepToggle} aria-expanded={open} aria-controls={bodyId} onClick={() => setOverride(!open)}>
        <Icon name="chevronRight" size={11} className={`${styles.disclosure} ${styles.stepChevron}`} />
        <span className={styles.stepIcon} role="img" aria-label={t('sessions.acpRoleThought')} title={t('sessions.acpRoleThought')}>
          <Icon name="sparkle" size={12} />
        </span>
        {latest && streaming && <span className={styles.stepPulse} aria-hidden="true" />}
        <span className={styles.stepPreview}>{open ? t('sessions.acpRoleThought') : preview ? renderRuns(preview, searchQuery, searchCase) : ' '}</span>
      </button>
      {open && <div id={bodyId} className={styles.stepBodyRail}>
        <button
          type="button"
          className={`${styles.collapseRail} ${styles.stepCollapseRail}`}
          data-acp-fold-rail="step-thought"
          aria-label={t('sessions.acpCollapseSection', { label: t('sessions.acpRoleThought') })}
          title={t('sessions.acpCollapseRail')}
          onClick={collapseFromRail}
        />
        <div className={styles.stepThoughtWrap}>
          <p className={styles.stepThought}>
            {renderInline(item.text, searchQuery, searchCase)}
            {item.truncated && <span className={styles.truncated}>{t('sessions.acpTruncated')}</span>}
          </p>
          {item.text && <AcpCopyButton text={item.text} label={t('sessions.acpCopyThought')} className={styles.stepThoughtCopy} />}
        </div>
        <AcpInboundImages messageId={item.id} media={snapshot.media} />
      </div>}
    </div>;
  }

  const call = item;
  const kind = toolKindOf(call);
  const headline = toolHeadline(call);
  // A patch run through the shell is an edit to the reader.
  const patch = headline.kind === 'patch';
  const view = toolKindView(patch ? 'edit' : kind);
  const status: StepStatus = ended && (call.status === 'pending' || call.status === 'in_progress') ? 'interrupted' : call.status;
  const answerable = !!call.permission && acpCardAnswerable(snapshot, call.permission.requestId);
  // Failed tool steps stay compact and folded by default unless carrying a live approval/question (R4).
  const open = override ?? (answerable || detail);
  // Waiting for the user's approval is not running: no timer, no spinner (D5).
  const waitingApproval = !ended && stepRunning(call.status) && (awaiting || answerable);
  const title = headlineText(headline, t);
  const fullTitle = call.title || call.callId;
  // A long directory can leave every command looking identical. Only shorten
  // the directory visually, and never while running, reviewing or searching.
  const command = kind === 'execute' && !patch && !terminalLabel;
  const splitCommand = command && !open && !searchQuery.trim() && (status === 'completed' || status === 'failed')
    ? /^(cd (?:[\w./~:@-]+|"[^"$`]+"|'[^']+')) && (.+)$/.exec(title)
    : null;
  // A relative place reads at a glance; while finding, the whole path stays so every hit shows.
  const summary = matchedPath && !title.includes(matchedPath)
    ? matchedPath : stepSummaryShown(call, toolSummaryOf(call, searchQuery.trim() ? null : snapshot.directory));
  // A failed call names its exit on the status chip, always visible (ADR-4).
  const failedStatus = status === 'failed' ? failedStatusLabel(call, snapshot, t) : null;
  const failHint = !open && status === 'failed' ? failedStepHint(call, snapshot, t, !!failedStatus?.exit) : '';
  const fullSummary = matchedPath ?? toolSummaryOf(call);
  const arriving = acpInputStreaming(call);
  // The object's own capability list decides: a report without `cancel` removes
  // the action, and a settled step offers nothing to stop.
  const stoppable = !ended && !!onCancelWorkItem && (call.capabilities ?? []).includes('cancel')
    && (call.status === 'pending' || call.status === 'in_progress' || call.status === 'paused');
  const statusWord = waitingApproval
    ? t(call.permission?.userQuestion && answerable ? 'sessions.taskNeedsAnswer' : 'sessions.taskNeedsApproval')
    : status === 'interrupted' ? t('sessions.acpStepInterrupted') : failedStatus ? failedStatus.label : t(toolStatusKey(call.status));
  const [titleRef, titleCut] = useTitleCut(open && !terminalLabel, title);
  // The word gives way to the title in a narrow drawer; its icon, and an exit code, stay.
  const failedWord = `${t('sessions.acpToolFailed')} · `;
  const statusText = failedStatus?.exit && statusWord.startsWith(failedWord)
    ? <span><span className={styles.stepStatusWord}>{failedWord}</span>{statusWord.slice(failedWord.length)}</span>
    : status === 'failed' ? statusWord : <span className={styles.stepStatusWord}>{statusWord}</span>;

  return <div
    ref={contextRef}
    data-acp-ctx="tool"
    className={styles.step}
    data-item-id={call.id}
    data-step="tool"
    data-status={call.status}
    data-step-status={waitingApproval ? 'waiting' : status}
    data-tool-kind={kind}
    data-open={open || undefined}
    data-find-hit={findState}
    data-located={located || undefined}
  >
    <button ref={toggleRef} type="button" className={styles.stepToggle} aria-expanded={open} aria-controls={bodyId}
      aria-description={status === 'completed' ? statusWord : undefined}
      title={fullTitle.length > TITLE_HINT ? `${fullTitle.slice(0, TITLE_HINT)}…` : fullTitle} onClick={() => setOverride(!open)}>
      <Icon name="chevronRight" size={11} className={`${styles.disclosure} ${styles.stepChevron}`} />
      <span className={styles.stepIcon} role="img" aria-label={t(view.key)}><Icon name={view.icon} size={12} /></span>
      <span ref={titleRef} className={styles.stepTitle} data-terminal-label={terminalLabel || undefined} data-mono={command || undefined}>
        {splitCommand
          ? <><span className={styles.stepDirectory}>{splitCommand[1]}</span>{' && '}<span>{splitCommand[2]}</span></>
          : renderRuns(title, searchQuery, searchCase)}
      </span>
      {/* Why it failed comes before where: the reason never gives way to a path. */}
      {failHint && <span className={styles.stepSummary} data-failed-hint="">{renderRuns(failHint, searchQuery, searchCase)}</span>}
      {!open && summary && <span className={styles.stepSummary} data-named={titleNames(title, call) || undefined} title={fullSummary !== summary ? fullSummary : undefined}>{renderRuns(summary, searchQuery, searchCase)}</span>}
      {/* The write parameter is still arriving: say how much has (R24). */}
      {arriving && <span className={styles.toolInput} data-acp-raw-progress={call.rawInput?.length ?? 0}>{t('sessions.acpToolInputProgress', { count: call.rawInput?.length ?? 0 })}</span>}
    </button>
    {status !== 'completed' && (waitingApproval
        ? <span className={styles.stepStatus} data-status="waiting" data-acp-step-awaiting="" title={statusWord}>
            <Icon name="shield" size={12} /><span className={styles.stepStatusWord}>{statusWord}</span>
          </span>
        : <span className={styles.stepStatus} data-status={status} title={statusWord} data-active={(latest && status === 'in_progress') || undefined} data-acp-tool-exit={failedStatus?.exit ?? undefined}>
            <Icon name={statusIcon(status)} size={12} />{statusText}
          </span>)}
    {!waitingApproval && <AcpDuration sessionId={snapshot.id} id={call.id} running={!ended && stepRunning(call.status)} kind="step" />}
    {stoppable && <button
      type="button"
      className={styles.workItemStop}
      aria-label={t('sessions.acpCancelItem')}
      aria-description={title}
      title={`${t('sessions.acpCancelItem')} · ${title}`}
      disabled={stopping}
      data-work-cancel="tool"
      onClick={() => {
        setStopping(true);
        setStopError('');
        void onCancelWorkItem('tool', call.callId, call.subagent)
          .catch((value) => setStopError(errorMessage(value)))
          .finally(() => setStopping(false));
      }}
    >
      <Icon name="square" size={12} />
      <span>{t('sessions.acpCancelItem')}</span>
    </button>}
    {stopError && <p className={styles.error} role="alert">{stopError}</p>}
    {open && <div className={styles.stepBodyRail}>
      <button
        type="button"
        className={`${styles.collapseRail} ${styles.stepCollapseRail}`}
        data-acp-fold-rail="step-tool"
        aria-label={t('sessions.acpCollapseSection', { label: title })}
        title={t('sessions.acpCollapseRail')}
        onClick={collapseFromRail}
      />
      <ToolBody
        id={bodyId}
        call={call}
        snapshot={snapshot}
        onKillTerminal={onKillTerminal}
        onCancelWorkItem={onCancelWorkItem}
        onOpenPath={onOpenPath}
        forceOpen={forceOpen}
        titleShown={!titleCut}
        searchQuery={searchQuery}
        searchCase={searchCase}
      />
    </div>}
  </div>;
});

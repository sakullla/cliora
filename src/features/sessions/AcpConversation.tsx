import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { getTerminalPreferences } from '../../lib/terminalPreferences';
import type { AcpAccessKind, AcpAttachment, AcpFileList, AcpImageFile, AcpNativeSessionPage, AcpSessionSnapshot } from '../../types/acp';
import type { PromptContext } from '../../types/prompts';
import type { LaunchPreview } from '../../types/launch';
import type { BusinessWorkspace } from '../../types/workspaces';
import type { AcpConversation as Conversation } from './acpSession';
import { acpIsLive, acpNeedsLogin, acpResumeKey, acpStateKey, acpTurnActive } from './acpSession';
import type { AcpStore } from './acpStore';
import { acpWheelOffset } from './acp/acpDisplay';
import type { AccessAnswer } from './acp/AcpAccessCard';
import { AcpAuthPanel } from './acp/AcpAuthPanel';
import { AcpComposer, type AcpComposerHandle } from './acp/AcpComposer';
import { AcpCopyButton } from './acp/AcpCopyButton';
import { AcpDiagnosticsDialog } from './acp/AcpDiagnosticsDialog';
import type { ElicitationAction } from './acp/AcpElicitationForm';
import { AcpEndedBar } from './acp/AcpEndedBar';
import { AcpHistoryDialog } from './acp/AcpHistoryDialog';
import { AcpPendingBar } from './acp/AcpPendingBar';
import { AcpPlan } from './acp/AcpPlan';
import { AcpUnsentQueue } from './acp/AcpQueue.tsx';
import { AcpRunStatus } from './acp/AcpRunStatus';
import { AcpSessionContext, AcpToolContext } from './acp/acpImageCache';
import { AcpTimeline, type AcpTimelineHandle } from './acp/AcpTimeline';
import { searchAcpTimeline, type AcpFindMatch } from './acp/acpSearch';
import { pendingItems, pendingRequest } from './acp/acpView';
import type { ProcessActivity } from './acp/timelineModel';
import acpStyles from './acp/acp.module.css';
import workbenchStyles from './SessionWorkbench.module.css';
import styles from './AcpConversation.module.css';

export type { AcpFindMatch } from './acp/acpSearch';

/** A card or form that belongs to a turn waits for an answer. The host never
 *  counts the user's own card (a dropped image) toward waiting_permission: a turn
 *  stays running, and stoppable, while that card waits. A subagent's card between
 *  turns may report waiting_permission, but it leaves no turn to stop. */
function turnWaiting(snapshot: AcpSessionSnapshot): boolean {
  if (snapshot.state !== 'waiting_permission') return false;
  const pending = new Set(snapshot.pending);
  return snapshot.timeline.some((item) => {
    const request = pendingRequest(item);
    if (!request || !pending.has(request)) return false;
    if (item.kind === 'access' && item.userPath != null) return false;
    return 'turnId' in item && !!item.turnId;
  });
}

/**
 * The wheel's own scroll surface: the nearest ancestor inside this pane that scrolls
 * vertically, so a long code block, diff or tool output scrolls itself while the
 * timeline scrolls the conversation. Null when nothing there can scroll.
 */
function acpWheelScroller(target: EventTarget | null, root: HTMLElement): HTMLElement | null {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== root) {
    if (node.scrollHeight - node.clientHeight >= 1) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') return node;
    }
    node = node.parentElement;
  }
  return null;
}

/** What the workbench may ask of a mounted conversation: native drops route paths
 *  here, Ctrl+Shift+F searches and reveals matches symmetrically to SessionTerminal,
 *  history and diagnostics open from the pane menu, and focus/fillDraft address the
 *  composer. */
export type AcpConversationHandle = AcpComposerHandle & {
  openHistory: () => void;
  openDiagnostics: () => void;
  findMatches: (query: string, caseSensitive?: boolean) => AcpFindMatch[];
  revealMatch: (match: AcpFindMatch | null) => void;
};

/**
 * One ACP conversation: a native chat view, not a terminal. The timeline starts at
 * the top of the pane: the stage bar (or, in a split, the pane head) already names
 * the session, its state and YOLO, and the input card carries context usage and the
 * session grants, so there is no metadata strip above it. The plan is pinned above the
 * ordered timeline (messages, grouped lightweight tool calls, tool cards with their
 * authorization cards, approval cards, forms and records, notices, turn ends,
 * subagents); "N items wait for you" sits above the unified composer card (and the
 * prompts queued while a turn runs), which gives way to the login panel during
 * auth_required or the recovery banner once the conversation has ended; prompts still
 * queued then stay readable and copyable above the banner, never sent. While it runs, diagnostics and history open from the
 * pane menu; an ended conversation keeps its diagnostics in view to help find out
 * why. The pane frame is the shared session card, so the rail, the title bar, the
 * split and the keyboard menu treat it like any other session.
 */
type AcpConversationProps = {
  toolName: string;
  active: boolean;
  focused?: boolean;
  pane?: number;
  header?: ReactNode;
  /** Scope context & workspace list for the integrated prompt library picker. */
  promptContext?: PromptContext | null;
  workspaces?: BusinessWorkspace[];
  /** Native desktop drag is currently hovering this session pane. */
  dropActive?: boolean;
  /** Submits one prompt with its attachments. The first prompt of a launch was already sent natively. */
  onSend: (text: string, attachments: AcpAttachment[]) => Promise<void>;
  onStop: () => Promise<void>;
  /** Answers exactly this request; the card disappears when the host confirms it. */
  onAnswer: (requestId: string, optionId: string | null) => Promise<void>;
  /** Answers one out-of-directory approval card. */
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => Promise<void>;
  /** Revokes session grants; the next access of each kind asks again. */
  onRevokeGrants: (kinds: AcpAccessKind[]) => Promise<void>;
  /** Ends one terminal's process tree. */
  onKillTerminal: (terminalId: string) => Promise<void>;
  /** Stops one work item the object itself published `cancel` for (v2). */
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  /** Opens a path inside the session directory; absent where nothing can be opened. */
  onOpenPath?: (target: string) => Promise<void>;
  onClose: () => Promise<void>;
  onSetMode: (modeId: string) => Promise<void>;
  onSetConfig: (configId: string, value: string | boolean) => Promise<void>;
  onAuthenticate: (methodId: string) => Promise<void>;
  /** Opens a terminal session in the same directory to log in there. */
  onLoginTerminal?: () => Promise<void>;
  /** Opens a terminal session in the same directory from the ended recovery banner. */
  onOpenTerminal?: () => Promise<void>;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  /** Answers one url request (accept opens the page); absent where nothing can open it. */
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  /** Tries an accepted url request again after the browser refused it. */
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  /** Signs out with the agent's declared method; absent where it published none. */
  onLogout?: (methodId: string | null) => Promise<void>;
  /** Withdraws the request a closed history dialog no longer needs; absent where
   *  the surface cannot ask the agent. */
  onCancelHistory?: () => Promise<void>;
  /** What the terminal login will run, for its confirmation. */
  onPreviewTerminalLogin?: () => Promise<LaunchPreview>;
  onListFiles: (query: string) => Promise<AcpFileList>;
  /** Reads a dropped image file for the composer's preview. */
  onReadImage: (path: string) => Promise<AcpImageFile>;
  onNativeSessions: (cursor: string | null) => Promise<AcpNativeSessionPage>;
  onDeleteNativeSession: (nativeId: string) => Promise<void>;
  /** Opens the chosen native session in a new pane. */
  onResumeNative: (nativeId: string) => Promise<void>;
  /** Starts a new conversation in the same directory (the pane menu / ended banner action). */
  onNewConversation?: () => Promise<void>;
  /** Opens a new connection generation for an endpoint conversation (HTTP/WS). */
  onReconnect?: () => Promise<void>;
  /** Continues the conversation on the new connection (agent replays history). */
  onResumeHistory?: () => Promise<void>;
  /** Notifies the workbench when the conversation snapshot updates so find counts stay live. */
  onSearchRevision?: (sessionId: string) => void;
};

/**
 * The one-shot note about a restored conversation (R21). It sits under the timeline
 * only until the conversation moves on: a new item arriving or a turn starting fades
 * it out, and the reader can dismiss it at once. It never keeps a finished restore
 * pinned above the input for the rest of the session.
 */
function AcpResumeHint({ resume, resumeKey, mark, busy }: { resume: string; resumeKey: string; mark: number; busy: boolean }) {
  const { t } = useTranslation();
  const anchor = useRef(mark);
  // A resumed conversation that mounts already busy (e.g. an initial turn in flight)
  // keeps the note readable until new content arrives or a later turn starts.
  const initialBusy = useRef(busy);
  if (!busy && initialBusy.current) initialBusy.current = false;
  const [gone, setGone] = useState(false);
  const [fading, setFading] = useState(false);
  const moved = (!initialBusy.current && busy) || mark > anchor.current;
  useEffect(() => {
    if (!moved) return undefined;
    setFading(true);
    // The fade is a transition, but the removal is timed so a reduced-motion reader
    // (whose transition is off) still loses the line.
    const timer = setTimeout(() => setGone(true), 320);
    return () => clearTimeout(timer);
  }, [moved]);
  if (gone) return null;
  return <p className={styles.acpResume} data-resume={resume} data-faded={fading || undefined} role="status">
    <span>{t(resumeKey)}</span>
    <button
      type="button"
      className={styles.acpResumeDismiss}
      data-acp-resume-dismiss=""
      aria-label={t('sessions.acpResumeDismiss')}
      title={t('sessions.acpResumeDismiss')}
      onClick={() => setGone(true)}
    >
      <Icon name="close" size={11} />
    </button>
  </p>;
}

/**
 * The mounted conversation of one session. It subscribes to that session alone in the
 * workbench's store, so a chunk streaming into another conversation never renders it.
 * A retired session renders nothing until the workbench unmounts it.
 */
export const AcpConversation = forwardRef<AcpConversationHandle, AcpConversationProps & {
  store: AcpStore;
  sessionId: string;
}>(function AcpConversation({ store, sessionId, ...props }, ref) {
  const subscribe = useCallback((listener: () => void) => store.subscribe(sessionId, listener), [store, sessionId]);
  const read = useCallback(() => store.get(sessionId), [store, sessionId]);
  const conversation = useSyncExternalStore(subscribe, read);
  if (!conversation) return null;
  return <AcpConversationView ref={ref} conversation={conversation} {...props} />;
});

const AcpConversationView = forwardRef<AcpConversationHandle, AcpConversationProps & {
  conversation: Conversation;
}>(function AcpConversationView({
  conversation,
  toolName,
  active,
  focused = active,
  pane,
  header,
  promptContext = null,
  workspaces = [],
  dropActive = false,
  onSend,
  onStop,
  onAnswer,
  onAnswerAccess,
  onRevokeGrants,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onClose,
  onSetMode,
  onSetConfig,
  onAuthenticate,
  onLoginTerminal,
  onOpenTerminal,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLogout,
  onCancelHistory,
  onPreviewTerminalLogin,
  onListFiles,
  onReadImage,
  onNativeSessions,
  onDeleteNativeSession,
  onResumeNative,
  onNewConversation,
  onReconnect,
  onResumeHistory,
  onSearchRevision,
}, ref) {
  const { t } = useTranslation();
  const snapshot = conversation.snapshot;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const onSearchRevisionRef = useRef(onSearchRevision);
  onSearchRevisionRef.current = onSearchRevision;
  const lastSnapshotRef = useRef({ id: snapshot.id, seq: snapshot.seq });

  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [searchState, setSearchState] = useState<{
    query: string;
    caseSensitive: boolean;
    active: AcpFindMatch | null;
  }>({ query: '', caseSensitive: false, active: null });

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<AcpTimelineHandle | null>(null);
  const composerRef = useRef<AcpComposerHandle | null>(null);
  const locateIndex = useRef(0);
  const [activity, setActivity] = useState<ProcessActivity | null>(null);
  const live = acpIsLive(snapshot);
  const resumableId = snapshot.transport?.target !== 'endpoint' &&
    (snapshot.agent.sessionCapabilities.resume || (snapshot.connection?.version !== 2 && snapshot.agent.loadSession))
    ? snapshot.nativeSessionId : null;
  const login = acpNeedsLogin(snapshot);
  // Waiting for an answer is still inside the turn: the main button stops it.
  const turnBusy = acpTurnActive(snapshot) || turnWaiting(snapshot);
  const resumeKey = acpResumeKey(snapshot.resume);
  const placement = pane != null && pane >= 0 ? { gridColumn: pane + 1, gridRow: 1 } : undefined;
  const waiting = pendingItems(snapshot);
  const canSend = live && !login && snapshot.state !== 'starting';
  const showDropOverlay = live && !login && (dragOver || dropActive);

  useEffect(() => {
    if (!live || login || !active) setDragOver(false);
  }, [live, login, active]);

  useEffect(() => {
    const previous = lastSnapshotRef.current;
    lastSnapshotRef.current = { id: snapshot.id, seq: snapshot.seq };
    if (previous.id !== snapshot.id || previous.seq === snapshot.seq) return;
    onSearchRevisionRef.current?.(snapshot.id);
  }, [snapshot.seq, snapshot.id]);

  // 滚动速度 (R16) reaches the conversation through the same preference the terminal
  // wheel uses. 标准 leaves the browser's own scrolling alone.
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return undefined;
    const onWheel = (event: WheelEvent) => {
      const scroller = acpWheelScroller(event.target, root);
      if (!scroller) return;
      const measured = Number.parseFloat(getComputedStyle(scroller).lineHeight);
      const offset = acpWheelOffset(event, {
        speed: getTerminalPreferences().scrollSpeed,
        lineHeight: Number.isFinite(measured) ? measured : 20,
        pageHeight: scroller.clientHeight,
      });
      if (offset == null) return;
      // Take over only when the configured speed differs, so the default stays native.
      event.preventDefault();
      scroller.scrollTop += offset;
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, []);

  useImperativeHandle(ref, () => ({
    addFiles: (files) => composerRef.current?.addFiles(files),
    addPaths: (paths) => composerRef.current?.addPaths(paths),
    submitText: (text) => composerRef.current ? composerRef.current.submitText(text) : onSend(text, []),
    fillDraft: (text) => composerRef.current?.fillDraft(text),
    quoteIntoDraft: (text) => composerRef.current?.quoteIntoDraft(text),
    triggerPrefix: (prefix) => composerRef.current?.triggerPrefix(prefix),
    openPromptPicker: () => composerRef.current?.openPromptPicker(),
    focus: () => {
      if (live && !login) composerRef.current?.focus();
      else if (login) bodyRef.current?.querySelector<HTMLButtonElement>('[data-acp-auth] button:not(:disabled)')?.focus();
      else bodyRef.current?.querySelector<HTMLElement>('[role="log"]')?.focus();
    },
    openHistory: () => setHistoryOpen(true),
    openDiagnostics: () => setDiagnosticsOpen(true),
    findMatches: (query, caseSensitive = false) => {
      const matches = searchAcpTimeline(snapshotRef.current, query, caseSensitive);
      setSearchState((current) => (current.query === query && current.caseSensitive === caseSensitive
        ? current
        : { ...current, query, caseSensitive }));
      return matches;
    },
    revealMatch: (match) => {
      if (!match) {
        setSearchState((current) => (current.query === '' && current.active === null
          ? current
          : { query: '', caseSensitive: false, active: null }));
        return;
      }
      setSearchState((current) => {
        if (current.active
          && current.active.itemId === match.itemId
          && current.active.occurrence === match.occurrence
          && current.active.groupId === match.groupId) {
          return current;
        }
        return { ...current, active: match };
      });
    },
  }));

  async function run(key: string, action: () => Promise<void>) {
    if (pending) return;
    setPending(key);
    setError('');
    try {
      await action();
    } catch (value) {
      setError(String((value as { message?: string })?.message ?? value));
    } finally { setPending(''); }
  }

  function locatePending() {
    if (!waiting.length) return;
    const index = locateIndex.current % waiting.length;
    locateIndex.current = index + 1;
    timelineRef.current?.scrollToItem(waiting[index]);
  }

  const diagnosticsText = snapshot.diagnostics.join('\n');
  // A running conversation keeps them in the pane menu; once it ends they help explain why.
  const showDiagnostics = !live && snapshot.diagnostics.length > 0;

  return <AcpSessionContext.Provider value={snapshot.id}><AcpToolContext.Provider value={snapshot.toolId}><div className={workbenchStyles.terminalInstance} hidden={!active} style={placement} data-pane-session={snapshot.id} data-acp="true" data-focused={(active && focused) || undefined} data-running={live || undefined}>
    {header}
    <div
      ref={bodyRef}
      className={styles.acpBody}
      data-acp-body={snapshot.id}
      data-drop-active={showDropOverlay || undefined}
      onDragOver={(event) => {
        if (!live || login || !event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (!bodyRef.current?.contains(event.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(event) => {
        setDragOver(false);
        if (!live || login) return;
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (!files.length) return;
        event.preventDefault();
        composerRef.current?.addFiles(files);
      }}
    >
      {/* The stage bar shows the session's state; this node keeps it for assistive
          tech only, so the pane never shows two differently worded states. */}
      <span className={acpStyles.srOnly} data-acp-state={snapshot.state} role="status">{t(acpStateKey(snapshot.state))}</span>
      {/* A plan with its own id shows where it happened, in the timeline. The
          pinned panel is only for the id-less v1 plan, so one plan is never drawn
          twice. */}
      {(snapshot.plans ?? []).length === 0 && <AcpPlan entries={snapshot.plan} />}
      <AcpTimeline
        ref={timelineRef}
        onActivity={setActivity}
        snapshot={snapshot}
        toolName={toolName}
        active={active}
        busyKey={pending}
        onAnswer={(requestId, optionId) => void run(requestId, () => onAnswer(requestId, optionId))}
        onAnswerAccess={(accessId, decision) => void run(accessId, () => onAnswerAccess(accessId, decision))}
        onKillTerminal={onKillTerminal}
        onCancelWorkItem={onCancelWorkItem}
        onOpenPath={onOpenPath}
        onRespondElicitation={onRespondElicitation}
        onRespondUrlElicitation={onRespondUrlElicitation}
        onOpenUrlElicitation={onOpenUrlElicitation}
        onReuseMessage={canSend ? (text) => composerRef.current?.fillDraft(text) : undefined}
        onQuoteMessage={canSend ? (text) => composerRef.current?.quoteIntoDraft(text) : undefined}
        onQuickTrigger={canSend ? (prefix) => composerRef.current?.triggerPrefix(prefix) : undefined}
        onOpenPromptPicker={canSend && promptContext ? () => composerRef.current?.openPromptPicker() : undefined}
        searchQuery={searchState.query}
        searchCase={searchState.caseSensitive}
        activeFindItemId={searchState.active?.itemId ?? null}
        activeFindGroupId={searchState.active?.groupId ?? null}
        activeFindOccurrence={searchState.active?.occurrence ?? 0}
      />
      {(resumeKey || showDiagnostics) && <div className={styles.acpFooter}>
        {resumeKey && <AcpResumeHint key={`${snapshot.resume}:${resumeKey}`} resume={snapshot.resume} resumeKey={resumeKey} mark={snapshot.timeline.length} busy={turnBusy} />}
        {showDiagnostics && <div className={styles.acpDiagnosticsWrap} data-acp-diagnostics="">
          <details className={styles.acpDiagnostics}>
            <summary className={styles.acpDiagnosticsSummary}>
              <Icon name="chevronRight" size={12} className={styles.acpDiagnosticsChevron} />
              <span>{t('sessions.acpDiagnostics', { count: snapshot.diagnostics.length })}</span>
            </summary>
            <pre className={styles.acpDiagnosticsPre}>{diagnosticsText}</pre>
          </details>
          <AcpCopyButton className={styles.acpDiagnosticsCopy} text={diagnosticsText} label={t('sessions.acpCopyDiagnostics')} />
        </div>}
      </div>}
      {/* What the turn is doing and what waits for the person share one row above the
          input, so the bottom of the pane never stacks two status bars. */}
      <div className={acpStyles.statusDock} data-acp-dock="">
        <AcpRunStatus snapshot={snapshot} toolName={toolName} activity={activity} />
        <AcpPendingBar count={waiting.length} onLocate={locatePending} />
      </div>
      {error && <p className={styles.acpError} role="alert">{error}</p>}
      {live ? <>
        {login && <AcpAuthPanel snapshot={snapshot} toolName={toolName} onAuthenticate={onAuthenticate} onLoginTerminal={onLoginTerminal}
          onPreviewTerminalLogin={onPreviewTerminalLogin} onLogout={onLogout} />}
        {/* Hidden rather than removed during a login, so the draft (and a prompt a
            failed turn gave back) is still there afterwards. */}
        <AcpComposer
          ref={composerRef}
          hidden={login}
          active={active}
          snapshot={snapshot}
          toolName={toolName}
          live={live}
          turnBusy={turnBusy}
          busy={!!pending}
          canSend={canSend}
          promptContext={promptContext}
          workspaces={workspaces}
          dragActive={showDropOverlay}
          onSend={onSend}
          onStop={() => void run('stop', onStop)}
          onClose={() => void run('close', onClose)}
          onListFiles={onListFiles}
          onReadImage={onReadImage}
          onWithdrawAccess={(requestId) => onAnswerAccess(requestId, 'deny')}
          onSetMode={onSetMode}
          onSetConfig={onSetConfig}
          onRevokeGrants={onRevokeGrants}
        />
      </> : <>
        <AcpUnsentQueue sessionId={snapshot.id} />
        <AcpEndedBar
          snapshot={snapshot}
          busy={!!pending}
          onResume={resumableId ? () => onResumeNative(resumableId) : undefined}
          onNewConversation={onNewConversation}
          onOpenTerminal={onOpenTerminal ?? onLoginTerminal}
          onClose={onClose}
        />
      </>}
      {showDropOverlay && <div className={styles.dropOverlay} data-acp-drop-overlay="" aria-hidden="true">
        <div className={styles.dropCard}>
          <span className={styles.dropGlyph}><Icon name="upload" size={22} /></span>
          <strong>{t('sessions.acpDropHint')}</strong>
          <span>{t('sessions.acpDropHintDetail')}</span>
        </div>
      </div>}
    </div>
    {diagnosticsOpen && createPortal(<AcpDiagnosticsDialog open={diagnosticsOpen} snapshot={snapshot} toolName={toolName} onClose={() => setDiagnosticsOpen(false)} onReconnect={onReconnect} onResumeHistory={onResumeHistory} />, document.body)}
    {historyOpen && createPortal(<AcpHistoryDialog open={historyOpen} snapshot={snapshot} toolName={toolName} onClose={() => { setHistoryOpen(false); void onCancelHistory?.(); }} onList={onNativeSessions} onDelete={onDeleteNativeSession} onResume={onResumeNative} onNewConversation={onNewConversation} />, document.body)}
  </div></AcpToolContext.Provider></AcpSessionContext.Provider>;
});

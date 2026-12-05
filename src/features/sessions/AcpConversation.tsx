import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { native, nativeAvailable } from '../../lib/native';
import { getTerminalPreferences, subscribeTerminalPreferences } from '../../lib/terminalPreferences';
import type { AcpAccessKind, AcpAttachment, AcpBackground, AcpFileList, AcpImageFile, AcpNativeSessionPage, AcpSessionSnapshot } from '../../types/acp';
import type { PromptContext } from '../../types/prompts';
import type { LaunchPreview } from '../../types/launch';
import type { BusinessWorkspace } from '../../types/workspaces';
import type { AcpConversation as Conversation } from './acpSession';
import { acpIsLive, acpNeedsLogin, acpResumeKey, acpStateKey, acpTurnActive } from './acpSession';
import type { AcpStore } from './acpStore';
import { acpWheelOffset } from './acp/acpDisplay';
import type { AccessAnswer } from './acp/AcpAccessCard';
import { AcpAskUserDock } from './acp/AcpAskUserDock';
import { AcpAuthPanel } from './acp/AcpAuthPanel';
import { AcpComposer, type AcpComposerHandle } from './acp/AcpComposer';
import { AcpCopyButton } from './acp/AcpCopyButton';
import { AcpDiagnosticsDialog } from './acp/AcpDiagnosticsDialog';
import { AcpDiffDrawer } from './acp/AcpDiffDrawer';
import type { ElicitationAction } from './acp/AcpElicitationForm';
import { AcpEndedBar } from './acp/AcpEndedBar';
import { AcpHistoryDialog } from './acp/AcpHistoryDialog';
import { AcpPendingBar } from './acp/AcpPendingBar';
import { AcpPlan } from './acp/AcpPlan';
import { AcpUnsentQueue } from './acp/AcpQueue.tsx';
import { queueOf } from './acp/acpQueue.ts';
import { AcpRunStatus } from './acp/AcpRunStatus';
import { AcpSessionContext, AcpToolContext } from './acp/acpImageCache';
import { AcpTimeline, type AcpTimelineHandle } from './acp/AcpTimeline';
import { AcpTerminalOutput } from './acp/AcpTerminalOutput';
import { searchAcpTimeline, type AcpFindMatch } from './acp/acpSearch';
import { pendingApprovalItems, pendingRequest, visibleControls } from './acp/acpView';
import { createChangedFilesExtractor, extractChangedFiles, summarizeChangedFiles, type ChangedFileEntry } from './acp/changedFilesModel';
import { buildSegments, segmentOptions, type ProcessActivity } from './acp/timelineModel';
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
 * Direction-aware chained scroll surface (R3): finds the nearest ancestor inside `root`
 * that can still scroll in `deltaY`'s direction. Once an inner code block, diff or tool
 * output hits its top/bottom boundary, the walk continues to the timeline instead of
 * trapping the wheel; isolated panels with `overscroll-behavior-y: contain/none` stop
 * chaining at their own boundary.
 */
function acpWheelScroller(target: EventTarget | null, root: HTMLElement, deltaY: number): HTMLElement | null {
  if (!deltaY) return null;
  let node: Element | null = target instanceof Element ? target : null;
  while (node && node !== root) {
    if (node instanceof HTMLElement && node.scrollHeight - node.clientHeight >= 1) {
      const style = getComputedStyle(node);
      const overflow = style.overflowY;
      if (overflow === 'auto' || overflow === 'scroll') {
        if (deltaY < 0 && node.scrollTop > 0) return node;
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) return node;
        const overscroll = style.overscrollBehaviorY;
        if (overscroll === 'contain' || overscroll === 'none') return null;
      }
    }
    node = node.parentElement;
  }
  return null;
}

const TERMINAL_BG_STATES = new Set([
  'completed', 'complete', 'done', 'exited', 'stopped', 'cancelled', 'canceled', 'failed', 'error', 'idle', 'released', 'finished', 'closed',
]);

function isTerminalBgState(state: string): boolean {
  return TERMINAL_BG_STATES.has(state.trim().toLowerCase());
}

function backgroundKindIcon(kind: AcpBackground['items'][number]['kind']) {
  switch (kind) {
    case 'terminal': return 'terminal' as const;
    case 'session': return 'branch' as const;
    case 'tool': return 'tool' as const;
    default: return 'info' as const;
  }
}

function backgroundStateLabel(state: string, t: (key: string) => string): string {
  const lower = state.trim().toLowerCase();
  if (!lower || lower === 'running' || lower === 'in_progress') return t('sessions.acpBackgroundRunning');
  if (lower === 'pending') return t('sessions.acpToolPending');
  if (lower === 'idle' || lower === 'completed' || lower === 'done' || lower === 'exited' || lower === 'released') {
    return t('sessions.acpBackgroundDone');
  }
  return visibleControls(state);
}

/** Expandable background work manager above the status dock (R6):
 *  cross-references terminals/timeline to resolve raw exec-* IDs into commands,
 *  automatically hides finished items, and offers live output preview, locate, stop & dismiss. */
function AcpBackgroundBar({
  snapshot,
  live,
  collapseOnAsk = false,
  onKillTerminal,
  onCancelWorkItem,
  onLocateItem,
}: {
  snapshot: AcpSessionSnapshot;
  live: boolean;
  collapseOnAsk?: boolean;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onLocateItem?: (itemId: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [expandedOutputId, setExpandedOutputId] = useState<string | null>(null);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stoppingId, setStoppingId] = useState<string>('');
  const [stopError, setStopError] = useState('');

  useEffect(() => {
    setDismissedIds(new Set());
    setExpandedOutputId(null);
    setStopError('');
  }, [snapshot.id]);

  useEffect(() => {
    if (collapseOnAsk) setOpen(false);
  }, [collapseOnAsk]);

  const background = snapshot.background;
  const rawItems = live && background?.known ? background.items : [];

  const resolvedItems = useMemo(() => {
    if (!rawItems.length) return [];
    return rawItems.flatMap((item) => {
      if (dismissedIds.has(item.id) || isTerminalBgState(item.state)) return [];
      const terminal = (snapshot.terminals ?? []).find((entry) => entry.terminalId === item.id) ?? null;
      if (terminal && (terminal.exitStatus || terminal.released)) return [];

      let tool: Extract<AcpSessionSnapshot['timeline'][number], { kind: 'tool' }> | null = null;
      let subagent: Extract<AcpSessionSnapshot['timeline'][number], { kind: 'subagent' }> | null = null;
      for (const entry of snapshot.timeline) {
        if (entry.kind === 'tool' && (
          entry.callId === item.id
          || entry.content.some((block) => block.type === 'terminal' && block.terminalId === item.id)
        )) {
          tool = entry;
        } else if (entry.kind === 'subagent' && (entry.sessionId === item.id || (item.session && entry.sessionId === item.session))) {
          subagent = entry;
        }
      }
      if (tool && (tool.status === 'completed' || tool.status === 'failed' || tool.status === 'cancelled')) return [];
      if (subagent && (subagent.state === 'idle' || subagent.state === 'cancelled' || subagent.state === 'failed')) return [];

      const inferredKind: AcpBackground['items'][number]['kind'] = item.kind !== 'other'
        ? item.kind
        : terminal || item.id.startsWith('exec-') || item.id.startsWith('term-')
          ? 'terminal'
          : subagent
            ? 'session'
            : tool
              ? (tool.toolKind === 'execute' ? 'terminal' : 'tool')
              : 'other';

      const title = item.title
        || terminal?.command
        || tool?.title
        || subagent?.title
        || item.id;
      const rawState = item.state || (terminal ? 'running' : tool?.status || subagent?.state || '');
      const timelineItemId = tool?.id ?? subagent?.id ?? null;

      let stopAction: (() => Promise<void>) | null = null;
      if (terminal && !terminal.agentOwned) {
        stopAction = () => onKillTerminal(terminal.terminalId);
      } else if (terminal && terminal.agentOwned && terminal.cancel && onCancelWorkItem) {
        stopAction = () => onCancelWorkItem('terminal', terminal.terminalId, null);
      } else if (tool && (tool.capabilities ?? []).includes('cancel') && onCancelWorkItem) {
        stopAction = () => onCancelWorkItem('tool', tool.callId, tool.subagent);
      } else if (subagent && (subagent.capabilities ?? []).includes('cancel') && onCancelWorkItem) {
        stopAction = () => onCancelWorkItem('session', subagent.sessionId, null);
      }

      return [{
        item,
        kind: inferredKind,
        title,
        rawState,
        terminal,
        timelineItemId,
        stopAction,
      }];
    });
  }, [rawItems, dismissedIds, snapshot.terminals, snapshot.timeline, onKillTerminal, onCancelWorkItem]);

  if (!resolvedItems.length) return null;
  const first = resolvedItems[0];
  const preview = visibleControls(first.title);
  const dismissOne = (id: string) => {
    setDismissedIds((current) => new Set(current).add(id));
    if (expandedOutputId === id) setExpandedOutputId(null);
  };
  const dismissAll = () => {
    setDismissedIds((current) => {
      const next = new Set(current);
      for (const entry of resolvedItems) next.add(entry.item.id);
      return next;
    });
    setExpandedOutputId(null);
  };

  return <div
    className={styles.acpBackground}
    data-acp-background=""
    data-open={open || undefined}
    role="region"
    aria-label={t('sessions.acpBackgroundTasks', { count: resolvedItems.length })}
  >
    <div className={styles.acpBackgroundHead}>
      <button
        type="button"
        className={styles.acpBackgroundToggle}
        data-acp-background-toggle=""
        aria-expanded={open}
        aria-label={t(open ? 'sessions.acpBackgroundCollapse' : 'sessions.acpBackgroundExpand')}
        onClick={() => setOpen((current) => !current)}
      >
        <Icon name="chevronRight" size={11} className={styles.acpBackgroundChevron} />
        <span className={styles.acpBackgroundDot} aria-hidden="true" />
        <span className={styles.acpBackgroundTitle}>{t('sessions.acpBackgroundTasks', { count: resolvedItems.length })}</span>
        {!open && preview && <span className={styles.acpBackgroundPreview} data-mono={first.kind === 'terminal' || undefined} title={preview}>{preview}</span>}
      </button>
      {open && resolvedItems.length > 1 && <button
        type="button"
        className={styles.acpBackgroundClear}
        data-acp-background-clear=""
        onClick={dismissAll}
      >
        {t('sessions.acpBackgroundDismissAll')}
      </button>}
    </div>
    {open && <ul className={styles.acpBackgroundList} data-acp-background-list="">
      {resolvedItems.map(({ item, kind, title, rawState, terminal, timelineItemId, stopAction }) => {
        const showOutput = !!terminal && expandedOutputId === item.id;
        const displayTitle = visibleControls(title);
        const stateText = rawState ? backgroundStateLabel(rawState, t) : '';
        return <li
          key={`${kind}:${item.id}`}
          className={styles.acpBackgroundItem}
          data-background-kind={kind}
          data-background-id={item.id}
        >
          <div className={styles.acpBackgroundRow}>
            <Icon name={backgroundKindIcon(kind)} size={12} className={styles.acpBackgroundGlyph} />
            <span className={styles.acpBackgroundName} data-mono={kind === 'terminal' || title === item.id || undefined} title={displayTitle}>
              {displayTitle}
            </span>
            {stateText && <span className={styles.acpBackgroundState} data-running={!rawState || rawState === 'running' || rawState === 'in_progress' || undefined}>
              {stateText}
            </span>}
            <div className={styles.acpBackgroundActions}>
              {terminal && <button
                type="button"
                className={styles.acpBackgroundAction}
                data-acp-background-output={item.id}
                aria-expanded={showOutput}
                title={t(showOutput ? 'sessions.acpBackgroundHideOutput' : 'sessions.acpBackgroundOutput')}
                onClick={() => setExpandedOutputId((current) => (current === item.id ? null : item.id))}
              >
                <Icon name="terminal" size={11} />
                <span>{t(showOutput ? 'sessions.acpBackgroundHideOutput' : 'sessions.acpBackgroundOutput')}</span>
              </button>}
              {timelineItemId && onLocateItem && <button
                type="button"
                className={styles.acpBackgroundIconBtn}
                data-acp-background-locate={item.id}
                aria-label={t('sessions.acpBackgroundLocate')}
                title={t('sessions.acpBackgroundLocate')}
                onClick={() => onLocateItem(timelineItemId)}
              >
                <Icon name="arrowUpRight" size={11} />
              </button>}
              <AcpCopyButton text={title} label={t('sessions.acpBackgroundCopy')} />
              {stopAction && <button
                type="button"
                className={styles.acpBackgroundStop}
                data-acp-background-stop={item.id}
                disabled={stoppingId === item.id}
                onClick={() => {
                  setStoppingId(item.id);
                  setStopError('');
                  void stopAction()
                    .catch((value) => setStopError(String((value as { message?: string })?.message ?? value)))
                    .finally(() => setStoppingId(''));
                }}
              >
                <Icon name="square" size={10} />
                <span>{t('sessions.acpTerminalKill')}</span>
              </button>}
              <button
                type="button"
                className={styles.acpBackgroundIconBtn}
                data-acp-background-dismiss={item.id}
                aria-label={t('sessions.acpBackgroundDismiss')}
                title={t('sessions.acpBackgroundDismiss')}
                onClick={() => dismissOne(item.id)}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          </div>
          {showOutput && terminal && <div className={styles.acpBackgroundConsole}>
            <AcpTerminalOutput
              terminalId={terminal.terminalId}
              terminal={terminal}
              live={live}
              active
              onKill={onKillTerminal}
              onCancel={onCancelWorkItem ? (terminalId) => onCancelWorkItem('terminal', terminalId, null) : undefined}
              shownCommand={title}
            />
          </div>}
        </li>;
      })}
    </ul>}
    {stopError && <p className={styles.acpBackgroundError} role="alert">{stopError}</p>}
  </div>;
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
  /** Jumps to the next pending approval or focuses/expands the live AskUser dock. */
  locatePendingOrAsk: () => boolean;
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
export type AcpConversationBridge = {
  send: (sessionId: string, text: string, attachments: AcpAttachment[]) => Promise<void>;
  stop: (sessionId: string) => Promise<void>;
  answer: (sessionId: string, requestId: string, optionId: string | null) => Promise<void>;
  answerAccess: (sessionId: string, accessId: string, decision: AccessAnswer) => Promise<void>;
  revokeGrants: (sessionId: string, kinds: AcpAccessKind[]) => Promise<void>;
  killTerminal: (sessionId: string, terminalId: string) => Promise<void>;
  cancelWorkItem: (sessionId: string, kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  openPath: (sessionId: string, target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  openTwiglane: (sessionId: string) => Promise<void>;
  setMode: (sessionId: string, modeId: string) => Promise<void>;
  setConfig: (sessionId: string, configId: string, value: string | boolean) => Promise<void>;
  authenticate: (sessionId: string, methodId: string) => Promise<void>;
  loginTerminal: (sessionId: string) => Promise<void>;
  openTerminal: (sessionId: string) => Promise<void>;
  previewTerminalLogin: (sessionId: string) => Promise<LaunchPreview>;
  logout: (sessionId: string, methodId: string | null) => Promise<void>;
  cancelHistory: (sessionId: string) => Promise<void>;
  respondElicitation: (sessionId: string, requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  respondUrlElicitation: (sessionId: string, requestId: string, action: ElicitationAction) => Promise<void>;
  openUrlElicitation: (sessionId: string, elicitationId: string) => Promise<void>;
  listFiles: (sessionId: string, query: string) => Promise<AcpFileList>;
  readImage: (sessionId: string, path: string) => Promise<AcpImageFile>;
  nativeSessions: (sessionId: string, cursor: string | null) => Promise<AcpNativeSessionPage>;
  deleteNativeSession: (sessionId: string, nativeId: string) => Promise<void>;
  resumeNative: (sessionId: string, nativeId: string) => Promise<void>;
  reattachRemote: (sessionId: string) => Promise<void>;
  newConversation: (sessionId: string) => Promise<void>;
  reconnect: (sessionId: string) => Promise<void>;
  resumeHistory: (sessionId: string) => Promise<void>;
  searchRevision: (sessionId: string) => void;
};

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
  /** Whether the workbench Find overlay is open over this pane. */
  findOpen?: boolean;
  reattaching?: boolean;
  /** Feature gates for optional bridge actions on this session. */
  canOpenPath?: boolean;
  canOpenTwiglane?: boolean;
  canReattachRemote?: boolean;
  /** Ref-backed action bridge so workbench re-renders never recreate per-pane closures. */
  bridge: MutableRefObject<AcpConversationBridge>;
  /** Shared handle registry populated on mount/unmount. */
  handles?: MutableRefObject<Map<string, AcpConversationHandle>>;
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

function samePromptContext(a: PromptContext | null | undefined, b: PromptContext | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.targetId === b.targetId && a.workspaceId === b.workspaceId && a.repositoryId === b.repositoryId;
}

/**
 * The mounted conversation of one session. It subscribes to that session alone in the
 * workbench's store, so a chunk streaming into another conversation never renders it,
 * and memoizes on scalar pane props so switching sessions or updating other panes never
 * re-renders background conversations.
 */
export const AcpConversation = memo(forwardRef<AcpConversationHandle, AcpConversationProps & {
  store: AcpStore;
  sessionId: string;
}>(function AcpConversation({ store, sessionId, ...props }, ref) {
  const { active } = props;
  const subscribe = useCallback((listener: () => void) => {
    if (active) return store.subscribe(sessionId, listener);
    // While hidden, wake only when this conversation's summary (turn end,
    // approval wait, auth, title) or queue state changes instead of re-rendering
    // on every streamed token or terminal chunk.
    let lastSummary = store.summaries().get(sessionId);
    let lastQueue = store.get(sessionId)?.snapshot.queue;
    return store.subscribe(sessionId, () => {
      const nextSummary = store.summaries().get(sessionId);
      const nextQueue = store.get(sessionId)?.snapshot.queue;
      if (nextSummary === lastSummary && nextQueue === lastQueue) return;
      lastSummary = nextSummary;
      lastQueue = nextQueue;
      listener();
    });
  }, [store, sessionId, active]);
  const read = useCallback(() => store.get(sessionId), [store, sessionId]);
  const conversation = useSyncExternalStore(subscribe, read);
  if (!conversation) return null;
  return <AcpConversationView ref={ref} conversation={conversation} sessionId={sessionId} {...props} />;
}), (prev, next) => (
  prev.store === next.store
  && prev.sessionId === next.sessionId
  && prev.toolName === next.toolName
  && prev.active === next.active
  && prev.focused === next.focused
  && prev.pane === next.pane
  && prev.header === next.header
  && samePromptContext(prev.promptContext, next.promptContext)
  && prev.workspaces === next.workspaces
  && prev.dropActive === next.dropActive
  && prev.findOpen === next.findOpen
  && prev.reattaching === next.reattaching
  && prev.canOpenPath === next.canOpenPath
  && prev.canOpenTwiglane === next.canOpenTwiglane
  && prev.canReattachRemote === next.canReattachRemote
  && prev.bridge === next.bridge
  && prev.handles === next.handles
));

const AcpConversationView = forwardRef<AcpConversationHandle, AcpConversationProps & {
  sessionId: string;
  conversation: Conversation;
}>(function AcpConversationView({
  sessionId,
  conversation,
  toolName,
  active,
  focused = active,
  pane,
  header,
  promptContext = null,
  workspaces = [],
  dropActive = false,
  findOpen = false,
  reattaching,
  canOpenPath = false,
  canOpenTwiglane = false,
  canReattachRemote = false,
  bridge,
  handles,
}, ref) {
  const { t } = useTranslation();
  const snapshot = conversation.snapshot;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const lastSnapshotRef = useRef({ id: snapshot.id, seq: snapshot.seq });

  const onSend = useCallback((text: string, attachments: AcpAttachment[]) => bridge.current.send(sessionId, text, attachments), [bridge, sessionId]);
  const onStop = useCallback(() => bridge.current.stop(sessionId), [bridge, sessionId]);
  const onAnswer = useCallback((requestId: string, optionId: string | null) => bridge.current.answer(sessionId, requestId, optionId), [bridge, sessionId]);
  const onAnswerAccess = useCallback((accessId: string, decision: AccessAnswer) => bridge.current.answerAccess(sessionId, accessId, decision), [bridge, sessionId]);
  const onRevokeGrants = useCallback((kinds: AcpAccessKind[]) => bridge.current.revokeGrants(sessionId, kinds), [bridge, sessionId]);
  const onKillTerminal = useCallback((terminalId: string) => bridge.current.killTerminal(sessionId, terminalId), [bridge, sessionId]);
  const onCancelWorkItem = useCallback((kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => bridge.current.cancelWorkItem(sessionId, kind, target, subagent), [bridge, sessionId]);
  const onOpenPath = useMemo(() => (canOpenPath ? (target: string, options?: { allowOutside?: boolean }) => bridge.current.openPath(sessionId, target, options) : undefined), [canOpenPath, bridge, sessionId]);
  const onOpenTwiglane = useMemo(() => (canOpenTwiglane ? () => bridge.current.openTwiglane(sessionId) : undefined), [canOpenTwiglane, bridge, sessionId]);
  const onSetMode = useCallback((modeId: string) => bridge.current.setMode(sessionId, modeId), [bridge, sessionId]);
  const onSetConfig = useCallback((configId: string, value: string | boolean) => bridge.current.setConfig(sessionId, configId, value), [bridge, sessionId]);
  const onAuthenticate = useCallback((methodId: string) => bridge.current.authenticate(sessionId, methodId), [bridge, sessionId]);
  const onLoginTerminal = useCallback(() => bridge.current.loginTerminal(sessionId), [bridge, sessionId]);
  const onOpenTerminal = useCallback(() => bridge.current.openTerminal(sessionId), [bridge, sessionId]);
  const onPreviewTerminalLogin = useCallback(() => bridge.current.previewTerminalLogin(sessionId), [bridge, sessionId]);
  const onLogout = useCallback((methodId: string | null) => bridge.current.logout(sessionId, methodId), [bridge, sessionId]);
  const onCancelHistory = useCallback(() => bridge.current.cancelHistory(sessionId), [bridge, sessionId]);
  const onRespondElicitation = useCallback((requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => bridge.current.respondElicitation(sessionId, requestId, action, content), [bridge, sessionId]);
  const onRespondUrlElicitation = useCallback((requestId: string, action: ElicitationAction) => bridge.current.respondUrlElicitation(sessionId, requestId, action), [bridge, sessionId]);
  const onOpenUrlElicitation = useCallback((elicitationId: string) => bridge.current.openUrlElicitation(sessionId, elicitationId), [bridge, sessionId]);
  const onListFiles = useCallback((query: string) => bridge.current.listFiles(sessionId, query), [bridge, sessionId]);
  const onReadImage = useCallback((path: string) => bridge.current.readImage(sessionId, path), [bridge, sessionId]);
  const onNativeSessions = useCallback((cursor: string | null) => bridge.current.nativeSessions(sessionId, cursor), [bridge, sessionId]);
  const onDeleteNativeSession = useCallback((nativeId: string) => bridge.current.deleteNativeSession(sessionId, nativeId), [bridge, sessionId]);
  const onResumeNative = useCallback((nativeId: string) => bridge.current.resumeNative(sessionId, nativeId), [bridge, sessionId]);
  const onReattachRemote = useMemo(() => (canReattachRemote ? () => bridge.current.reattachRemote(sessionId) : undefined), [canReattachRemote, bridge, sessionId]);
  const onNewConversation = useCallback(() => bridge.current.newConversation(sessionId), [bridge, sessionId]);
  const onReconnect = useCallback(() => bridge.current.reconnect(sessionId), [bridge, sessionId]);
  const onResumeHistory = useCallback(() => bridge.current.resumeHistory(sessionId), [bridge, sessionId]);

  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [diffDrawer, setDiffDrawer] = useState<{
    scope: 'turn' | 'all';
    segmentId: string | null;
    fallbackFiles: readonly ChangedFileEntry[];
    activePath: string;
  } | null>(null);
  const [searchState, setSearchState] = useState<{
    query: string;
    caseSensitive: boolean;
    active: AcpFindMatch | null;
  }>({ query: '', caseSensitive: false, active: null });

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const openExternal = useCallback(async (url: string) => {
    if (nativeAvailable) await native.openExternalUrl(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  }, []);

  const timelineRef = useRef<AcpTimelineHandle | null>(null);
  // Restoring a window can mount many live composers for their background queues.
  // Build each virtual timeline and attach its observers only when first shown.
  const [timelineVisited, setTimelineVisited] = useState(active);
  if (active && !timelineVisited) setTimelineVisited(true);
  const composerRef = useRef<AcpComposerHandle | null>(null);
  const lastLocated = useRef('');
  const [activity, setActivity] = useState<ProcessActivity | null>(null);
  const scrollSpeed = useSyncExternalStore(
    subscribeTerminalPreferences,
    () => getTerminalPreferences().scrollSpeed,
    () => getTerminalPreferences().scrollSpeed,
  );
  const live = acpIsLive(snapshot);
  const resumableId = snapshot.transport?.target !== 'endpoint' &&
    (snapshot.agent.sessionCapabilities.resume || (snapshot.connection?.version !== 2 && snapshot.agent.loadSession))
    ? snapshot.nativeSessionId : null;
  const login = acpNeedsLogin(snapshot);
  // Waiting for an answer is still inside the turn: the main button stops it.
  const turnBusy = acpTurnActive(snapshot) || turnWaiting(snapshot);
  const resumeKey = acpResumeKey(snapshot.resume);
  const placement = pane != null && pane >= 0 ? { gridColumn: pane + 1, gridRow: 1 } : undefined;
  // Non-docked approvals (normal permissions and out-of-directory access cards);
  // AskUser items dock in AcpAskUserDock and are never double-counted here (R7).
  const waitingApprovals = pendingApprovalItems(snapshot);
  // The bar is a way to find a card, so it shows only while one is out of sight (R3).
  const [visiblePending, setVisiblePending] = useState<ReadonlySet<string>>(() => new Set());
  const offscreenApprovals = waitingApprovals.filter((id) => !visiblePending.has(id));
  const canSend = live && !login && snapshot.state !== 'starting';
  const showDropOverlay = live && !login && (dragOver || dropActive);
  const [extractAllChangedFiles] = useState(createChangedFilesExtractor);
  const needFiles = active || !!diffDrawer;
  const allChangedFiles = useMemo(() => extractAllChangedFiles(needFiles ? snapshot.timeline : []), [extractAllChangedFiles, needFiles, snapshot.timeline]);
  const allChangedSummary = useMemo(() => summarizeChangedFiles(allChangedFiles), [allChangedFiles]);
  const hasLiveAsk = useMemo(() => {
    if (!live || login || !snapshot.pending.length) return false;
    const pendingSet = new Set(snapshot.pending);
    return snapshot.timeline.some((item) => {
      if (item.kind === 'elicitation' && item.decision === 'pending' && item.requestId && pendingSet.has(item.requestId)) return true;
      if (item.kind === 'tool' && item.permission?.userQuestion && pendingSet.has(item.permission.requestId)) return true;
      return false;
    });
  }, [live, login, snapshot.pending, snapshot.timeline]);
  const activeDiffFiles = useMemo(() => {
    if (!diffDrawer) return [];
    if (diffDrawer.scope === 'all') return allChangedFiles;
    if (diffDrawer.segmentId) {
      const segments = buildSegments(snapshot.timeline, segmentOptions(snapshot));
      for (const segment of segments) {
        if (segment.kind === 'process' && segment.id === diffDrawer.segmentId) {
          const liveFiles = extractChangedFiles(segment.items);
          if (liveFiles.length) return liveFiles;
        }
        if (segment.kind === 'subagent' && segment.id === diffDrawer.segmentId) {
          const liveFiles = extractChangedFiles(segment.children);
          if (liveFiles.length) return liveFiles;
        }
      }
    }
    return diffDrawer.fallbackFiles;
  }, [diffDrawer, allChangedFiles, snapshot]);

  useEffect(() => {
    setDiffDrawer(null);
  }, [snapshot.id]);

  useEffect(() => {
    if (!live || login || !active) setDragOver(false);
  }, [live, login, active]);

  useEffect(() => {
    const previous = lastSnapshotRef.current;
    lastSnapshotRef.current = { id: snapshot.id, seq: snapshot.seq };
    if (previous.id !== snapshot.id || previous.seq === snapshot.seq) return;
    bridge.current.searchRevision(snapshot.id);
  }, [snapshot.seq, snapshot.id, bridge]);

  // 滚动速度 (R3, R16): standard speed leaves the browser compositor's native chained
  // scrolling completely untouched (no non-passive wheel listener). Non-standard speeds
  // use direction-aware chaining so hitting an inner box's edge flows into the timeline.
  useEffect(() => {
    if (scrollSpeed === 'standard') return undefined;
    const root = bodyRef.current;
    if (!root) return undefined;
    const onWheel = (event: WheelEvent) => {
      const scroller = acpWheelScroller(event.target, root, event.deltaY);
      if (!scroller) return;
      const measured = Number.parseFloat(getComputedStyle(scroller).lineHeight);
      const offset = acpWheelOffset(event, {
        speed: scrollSpeed,
        lineHeight: Number.isFinite(measured) ? measured : 20,
        pageHeight: scroller.clientHeight,
      });
      if (offset == null) return;
      event.preventDefault();
      scroller.scrollTop += offset;
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, [scrollSpeed]);

  const handleRef = useRef<AcpConversationHandle | null>(null);
  const handle = useMemo<AcpConversationHandle>(() => ({
    addFiles: (files) => composerRef.current?.addFiles(files),
    addPaths: (paths) => composerRef.current?.addPaths(paths),
    submitText: (text) => composerRef.current ? composerRef.current.submitText(text) : onSend(text, []),
    fillDraft: (text) => composerRef.current?.fillDraft(text),
    retry: async (target) => { await composerRef.current?.retry(target); },
    quoteIntoDraft: (text) => composerRef.current?.quoteIntoDraft(text),
    triggerPrefix: (prefix) => composerRef.current?.triggerPrefix(prefix),
    openPromptPicker: () => composerRef.current?.openPromptPicker(),
    draftText: () => composerRef.current?.draftText() ?? '',
    focus: () => {
      const current = snapshotRef.current;
      const isLive = acpIsLive(current);
      const needsLogin = acpNeedsLogin(current);
      if (isLive && !needsLogin) composerRef.current?.focus();
      else if (needsLogin) bodyRef.current?.querySelector<HTMLButtonElement>('[data-acp-auth] button:not(:disabled)')?.focus();
      else bodyRef.current?.querySelector<HTMLElement>('[role="log"]')?.focus();
    },
    openHistory: () => setHistoryOpen(true),
    openDiagnostics: () => setDiagnosticsOpen(true),
    findMatches: (query, caseSensitive = false) => {
      const snap = snapshotRef.current;
      const matches = searchAcpTimeline(snap, query, caseSensitive, {
        dockedAskUser: acpIsLive(snap) && !acpNeedsLogin(snap),
      });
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
    locatePendingOrAsk: () => locatePendingOrAskRef.current(),
  }), [onSend]);
  handleRef.current = handle;
  useImperativeHandle(ref, () => handle, [handle]);
  useEffect(() => {
    const map = handles?.current;
    if (!map) return undefined;
    map.set(sessionId, handle);
    return () => {
      if (map.get(sessionId) === handle) map.delete(sessionId);
    };
  }, [handles, sessionId, handle]);
  const locatePendingOrAskRef = useRef<() => boolean>(() => false);
  locatePendingOrAskRef.current = () => {
    if (hasLiveAsk) {
      const dock = bodyRef.current?.querySelector<HTMLElement>('[data-acp-ask-dock]');
      if (dock) {
        if (dock.dataset.acpAskDock === 'minimized') {
          dock.querySelector<HTMLButtonElement>('[data-acp-ask-toggle]')?.click();
        }
        requestAnimationFrame(() => {
          const first = bodyRef.current?.querySelector<HTMLElement>(
            '[data-acp-ask-dock="expanded"] button:not(:disabled), [data-acp-ask-dock="expanded"] input:not(:disabled), [data-acp-ask-dock="expanded"] textarea:not(:disabled), [data-acp-ask-dock="expanded"] [role="radio"]',
          );
          first?.focus();
        });
        return true;
      }
    }
    if (waitingApprovals.length > 0) {
      locatePending();
      return true;
    }
    return false;
  };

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

  async function answerDockedPermission(requestId: string, optionId: string | null) {
    if (pending) throw new Error('busy');
    setPending(requestId);
    setError('');
    try {
      await onAnswer(requestId, optionId);
    } catch (value) {
      setError(String((value as { message?: string })?.message ?? value));
      throw value;
    } finally { setPending(''); }
  }

  function locatePending() {
    // Walks the waiting cards in timeline order from the one located last, skipping
    // those on screen. The out-of-sight subset changes after every jump, so indexing
    // into it would skip cards; the stable order reaches each one in turn (R3).
    const count = waitingApprovals.length;
    if (!count) return;
    const start = waitingApprovals.indexOf(lastLocated.current) + 1;
    let target = waitingApprovals[start % count];
    for (let step = 0; step < count; step += 1) {
      const id = waitingApprovals[(start + step) % count];
      if (!visiblePending.has(id)) { target = id; break; }
    }
    lastLocated.current = target;
    timelineRef.current?.scrollToItem(target);
  }

  const openDiff = useCallback((files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => {
    setDiffDrawer({
      scope: segmentId ? 'turn' : 'all',
      segmentId: segmentId ?? null,
      fallbackFiles: files,
      activePath,
    });
  }, []);

  const locateDiffStep = useCallback((stepId: string) => {
    if ((bodyRef.current?.clientWidth ?? 0) < 1040) setDiffDrawer(null);
    timelineRef.current?.scrollToItem(stepId);
  }, []);

  const diagnosticsText = useMemo(() => live ? '' : snapshot.diagnostics.join('\n'), [live, snapshot.diagnostics]);
  // A running conversation keeps them in the pane menu; once it ends they help explain why.
  const showDiagnostics = !live && snapshot.diagnostics.length > 0;

  return <AcpSessionContext.Provider value={snapshot.id}><AcpToolContext.Provider value={snapshot.toolId}><div className={workbenchStyles.terminalInstance} hidden={!active} style={placement} data-pane-session={snapshot.id} data-acp="true" data-focused={(active && focused) || undefined} data-running={live || undefined}>
    {header}
    <div
      ref={bodyRef}
      className={styles.acpBody}
      data-acp-body={snapshot.id}
      data-diff-open={diffDrawer ? '' : undefined}
      data-drop-active={showDropOverlay || undefined}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return;
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          const target = event.target as HTMLElement | null;
          if (target?.closest('[data-acp-diff-drawer], [role="menu"], [role="listbox"]')) return;
          if (timelineRef.current?.jumpTurn(event.key === 'ArrowUp' ? -1 : 1)) {
            event.preventDefault();
          }
        }
      }}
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
      <div className={styles.acpMain} data-acp-main="">
        {/* The stage bar shows the session's state; this node keeps it for assistive
            tech only, so the pane never shows two differently worded states. */}
        <span className={acpStyles.srOnly} data-acp-state={snapshot.state} role="status">{t(acpStateKey(snapshot.state))}</span>
        {/* A plan with its own id shows where it happened, in the timeline. The
            pinned panel is only for the id-less v1 plan, so one plan is never drawn
            twice. */}
        {(snapshot.plans ?? []).length === 0 && <AcpPlan entries={snapshot.plan} />}
        {timelineVisited && <AcpTimeline
          ref={timelineRef}
          onActivity={setActivity}
          onPendingVisibility={setVisiblePending}
          snapshot={snapshot}
          toolName={toolName}
          active={active}
          busyKey={pending}
          dockedAskUser={live && !login}
          onAnswer={(requestId, optionId) => void run(requestId, () => onAnswer(requestId, optionId))}
          onAnswerAccess={(accessId, decision) => void run(accessId, () => onAnswerAccess(accessId, decision))}
          onKillTerminal={onKillTerminal}
          onCancelWorkItem={onCancelWorkItem}
          onOpenPath={onOpenPath}
          onOpenExternal={openExternal}
          onOpenDiff={openDiff}
          onRespondElicitation={onRespondElicitation}
          onRespondUrlElicitation={onRespondUrlElicitation}
          onOpenUrlElicitation={onOpenUrlElicitation}
          onReuseMessage={canSend ? (text) => composerRef.current?.fillDraft(text) : undefined}
          onQuoteMessage={canSend ? (text) => composerRef.current?.quoteIntoDraft(text) : undefined}
          onRetryTurn={canSend && !turnBusy ? (target) => { void composerRef.current?.retry(target); } : undefined}
          onQuickTrigger={canSend ? (prefix) => composerRef.current?.triggerPrefix(prefix) : undefined}
          onOpenPromptPicker={canSend && promptContext ? () => composerRef.current?.openPromptPicker() : undefined}
          findOpen={findOpen || Boolean(searchState.query)}
          searchQuery={searchState.query}
          searchCase={searchState.caseSensitive}
          activeFindItemId={searchState.active?.itemId ?? null}
          activeFindGroupId={searchState.active?.groupId ?? null}
          activeFindOccurrence={searchState.active?.occurrence ?? 0}
        />}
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
        <AcpBackgroundBar
          snapshot={snapshot}
          live={live}
          collapseOnAsk={hasLiveAsk}
          onKillTerminal={onKillTerminal}
          onCancelWorkItem={onCancelWorkItem}
          onLocateItem={(itemId) => timelineRef.current?.scrollToItem(itemId, { focus: false })}
        />
        {/* What the turn is doing, session-wide changed files and what waits for the person
            share one row above the input, so the bottom of the pane never stacks status bars. */}
        <div className={acpStyles.statusDock} data-acp-dock="">
          <AcpRunStatus snapshot={snapshot} toolName={toolName} activity={activity} active={active} />
          {allChangedFiles.length > 0 && <button
            type="button"
            className={acpStyles.sessionFilesPill}
            data-acp-session-files=""
            data-active={(diffDrawer?.scope === 'all') || undefined}
            title={t('sessions.acpSessionChangedFilesHint')}
            onClick={() => setDiffDrawer((current) => (current?.scope === 'all'
              ? null
              : { scope: 'all', segmentId: null, fallbackFiles: allChangedFiles, activePath: allChangedFiles[0].path }))}
          >
            <Icon name="file" size={11} />
            <span>{t('sessions.acpSessionChangedFiles', { count: allChangedSummary.files })}</span>
            {(allChangedSummary.added > 0 || allChangedSummary.removed > 0) && <span className={acpStyles.changedFilesStats}>
              {allChangedSummary.added > 0 && <span className={acpStyles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: allChangedSummary.added })}</span>}
              {allChangedSummary.removed > 0 && <span className={acpStyles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: allChangedSummary.removed })}</span>}
            </span>}
            <Icon name="chevronRight" size={10} />
          </button>}
          <AcpPendingBar count={waitingApprovals.length} offscreen={offscreenApprovals.length} onLocate={locatePending} />
        </div>
        {error && <p className={styles.acpError} role="alert">{error}</p>}
        {live && login && <AcpAuthPanel snapshot={snapshot} toolName={toolName} onAuthenticate={onAuthenticate} onLoginTerminal={onLoginTerminal}
          onPreviewTerminalLogin={onPreviewTerminalLogin} onLogout={onLogout} />}
        {live && !login && <AcpAskUserDock
          snapshot={snapshot}
          toolName={toolName}
          busyKey={pending}
          onAnswerPermission={answerDockedPermission}
          onRespondElicitation={onRespondElicitation}
          onRespondUrlElicitation={onRespondUrlElicitation}
          onOpenUrlElicitation={onOpenUrlElicitation}
          onLocateContext={(itemId) => timelineRef.current?.scrollToItem(itemId, { focus: false })}
        />}
        {/* Hidden rather than removed while a login stands in for it or the conversation has
            ended, so the draft (and a prompt a failed turn gave back) is still there afterwards. */}
        <AcpComposer
          ref={composerRef}
          hidden={login || !live}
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
          onSend={async (text, attachments) => {
            timelineRef.current?.jumpToLatest();
            await onSend(text, attachments);
          }}
          onStop={() => void run('stop', onStop)}
          onListFiles={onListFiles}
          onReadImage={onReadImage}
          onWithdrawAccess={(requestId) => onAnswerAccess(requestId, 'deny')}
          onSetMode={onSetMode}
          onSetConfig={onSetConfig}
          onRevokeGrants={onRevokeGrants}
        />
        {!live && <>
          <AcpUnsentQueue queue={queueOf(snapshot)} />
          <AcpEndedBar
            snapshot={snapshot}
            reattaching={reattaching}
            busy={!!pending}
            draft={composerRef.current?.draftText() ?? ''}
            onResume={snapshot.hasSshOwner && snapshot.nativeSessionId
              ? onReattachRemote
              : resumableId ? () => onResumeNative(resumableId) : undefined}
            onNewConversation={onNewConversation}
            onOpenTerminal={onOpenTerminal ?? onLoginTerminal}
          />
        </>}
      </div>
      {diffDrawer && activeDiffFiles.length > 0 && <AcpDiffDrawer
        open
        files={activeDiffFiles}
        activePath={diffDrawer.activePath}
        directory={snapshot.directory}
        scope={diffDrawer.segmentId && allChangedFiles.length > activeDiffFiles.length ? diffDrawer.scope : (diffDrawer.segmentId && diffDrawer.scope === 'all' ? 'all' : undefined)}
        allFilesCount={allChangedFiles.length}
        onToggleScope={diffDrawer.segmentId && allChangedFiles.length > 0 ? () => setDiffDrawer((current) => {
          if (!current) return null;
          const nextScope = current.scope === 'all' ? 'turn' : 'all';
          return { ...current, scope: nextScope };
        }) : undefined}
        onSelectPath={(path) => setDiffDrawer((current) => (current ? { ...current, activePath: path } : null))}
        onClose={() => setDiffDrawer(null)}
        onLocateStep={locateDiffStep}
        onOpenPath={onOpenPath}
        onOpenTwiglane={onOpenTwiglane}
      />}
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

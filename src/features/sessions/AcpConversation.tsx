import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { isAllowedMarkdownImageSrc, isSafeResolvedImageUrl } from '../../lib/mathGuard';
import { acp, native, nativeAvailable, onAcpWorktreeChanged } from '../../lib/native';
import { useToastContext } from '../../lib/toast';
import { isEditableTarget } from '../../lib/shortcut';
import { getTerminalPreferences, subscribeTerminalPreferences } from '../../lib/terminalPreferences';
import type {
  AcpAccessKind,
  AcpAttachment,
  AcpCheckpointList,
  AcpFileList,
  AcpForkPrompt,
  AcpHunkRange,
  AcpHunkRevertResult,
  AcpImageFile,
  AcpMessage,
  AcpNativeSessionPage,
  AcpReviewFileDiff,
  AcpReviewScope,
  AcpRevertPreview,
  AcpRevertResult,
  AcpSessionSnapshot,
  AcpSubagentHistory,
  AcpUndoResult,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
} from '../../types/acp';
import type { PromptContext } from '../../types/prompts';
import type { LaunchPreview } from '../../types/launch';
import type { BusinessWorkspace } from '../../types/workspaces';
import type { AcpConversation as Conversation } from './acpSession';
import { acpIsLive, acpNeedsLogin, acpResumeKey, acpStateKey, acpTurnActive } from './acpSession';
import type { AcpStore } from './acpStore';
import { recordAcpConfigCatalog } from './acp/acpConfigCatalog';
import { ensureAcpConfigCatalogBridge } from './acp/acpConfigCatalogBridge';
import { acpWheelOffset } from './acp/acpDisplay';
import type { AccessAnswer } from './acp/AcpAccessCard';
import { AcpActionDock, pendingActionDockItems } from './acp/AcpAskUserDock';
import { AcpAuthPanel } from './acp/AcpAuthPanel';
import { AcpAutoApproveContext, type AcpAutoApproveControl } from './acp/AcpAutoApproval';
import { AcpComposer, type AcpComposerHandle } from './acp/AcpComposer';
import { AcpDetailContext, useAcpDetail } from './acp/acpDetailContext';
import type { GitDeliverySection } from './acp/AcpGitDeliveryPanel';
import { AcpDiagnosticsDialog } from './acp/AcpDiagnosticsDialog';
import type { ElicitationAction } from './acp/AcpElicitationForm';
import { AcpEndedBar } from './acp/AcpEndedBar';
import { AcpExportDialog } from './acp/AcpExportDialog';
import { AcpHistoryDialog } from './acp/AcpHistoryDialog';
import { AcpInspector, type AcpInspectorDiffState, type AcpInspectorView } from './acp/AcpInspector';
import { AcpRewindDialog, type AcpRewindOutcome } from './acp/AcpRewindDialog';
import {
  AcpRewindContext,
  rewindCodePart,
  rewindConversationPart,
  rewindOffered,
  rewindOptions,
  rewindPossible,
  rewindTouchesCode,
  rewindTouchesConversation,
  type AcpRewindContextValue,
  type AcpRewindMode,
} from './acp/rewindModel';
import { TURN_SCROLL_OPTIONS } from './acp/turnOutlineModel';
import { AcpPendingBar } from './acp/AcpPendingBar';
import { AcpUnsentQueue } from './acp/AcpQueue.tsx';
import { queueOf } from './acp/acpQueue.ts';
import { AcpRunStatus } from './acp/AcpRunStatus';
import { AcpSideChatDrawer } from './acp/AcpSideChatDrawer';
import type { SideChatContextRequest, SideChatLaunchPlan } from './acp/sideChatModel';
import { AcpSessionContext, AcpToolContext } from './acp/acpImageCache';
import { ViewMemoryEpochContext } from './acp/acpRenderCache';
import type { AcpMessageEdit } from './acp/AcpMessage';
import { readAcpDraft, writeAcpDraft } from './acp/acpDraftStorage';
import {
  AcpDiffCommentsContext,
  addDiffComment,
  clearDiffComments,
  reviewReceipt,
  reconcileReviewQueue,
  removeDiffComment,
  updateDiffComment,
  useSessionDiffComments,
  type AcpDiffCommentsContextValue,
} from './acp/diffCommentsModel';
import { acpCanForkAt, buildAcpConversationSummary, buildBranchDraftFromMessage, planResendAttachments, type AcpRegenerateTarget } from './acp/acpSummary';
import { AcpTimeline, type AcpTimelineHandle } from './acp/AcpTimeline';
import { searchAcpTimeline, type AcpFindMatch } from './acp/acpSearch';
import { acpRunPhase, displayPath, hasCompactCommand, pendingApprovalItems, pendingRequest, visibleControls, visibleMessageText } from './acp/acpView';
import { createChangedFilesExtractor, type ChangedFileEntry } from './acp/changedFilesModel';
import {
  inspectorHasContent,
  resolveInspectorOpen,
} from './acp/inspectorModel';
import type { ProcessActivity } from './acp/timelineModel';
import acpStyles from './acp/acp.module.css';
import workbenchStyles from './SessionWorkbench.module.css';
import { HistoryReference } from './TaskCenter';
import { ActivitySummary } from './ActivitySummary';
import styles from './AcpConversation.module.css';

export type { AcpFindMatch } from './acp/acpSearch';

/** The pictures and recordings the host still holds for one of the person's prompts,
 *  in the order they were sent: what a resend can carry again (ADR-4). */
function heldPromptMedia(snapshot: AcpSessionSnapshot, messageId: string) {
  return (snapshot.media ?? []).filter((record) => record.messageId === messageId && record.source === 'user'
    && record.available && (record.kind === 'image' || record.kind === 'audio'));
}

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

/** Lightweight right-hand Inspector summary reported to the workbench stage bar. */
export type AcpInspectorSummary = {
  open: boolean;
  hasContent: boolean;
  badgeCount: number;
  badgeWarning: boolean;
  dockedWidth: number;
  /** Combined distinct changed file count across Git worktree & conversation timeline (R5). */
  changesCount?: number;
  /** Active view of the right-hand Inspector ('changes' | 'outline'). */
  view?: AcpInspectorView;
  /** Whether the conversation has at least one main user prompt for the Outline view. */
  hasOutline?: boolean;
};

/** What the workbench may ask of a mounted conversation: native drops route paths
 *  here, Ctrl+Shift+F searches and reveals matches symmetrically to SessionTerminal,
 *  history and diagnostics open from the pane menu, and focus/fillDraft address the
 *  composer. */
export type AcpConversationHandle = AcpComposerHandle & {
  openHistory: () => void;
  openDiagnostics: () => void;
  openExport: () => void;
  openSideChat: (context?: SideChatContextRequest | null) => void;
  forkCurrent: (messageId?: string | null, options?: { prefillDraft?: string; notice?: string }) => Promise<void>;
  openNewWithSummary: (upToTurnId?: string | null) => void;
  openInspector: () => void;
  openChanges: (options?: { preferDiff?: boolean }) => void;
  openGitDelivery: (options?: { section?: GitDeliverySection }) => void;
  openFiles: () => void;
  openOutline: () => void;
  toggleInspector: () => void;
  toggleFollowMode: () => void;
  compactContext: () => void;
  revokeAllGrants: () => Promise<void>;
  findMatches: (query: string, caseSensitive?: boolean) => AcpFindMatch[];
  /** Shows a match. A background refresh that lands on the match already shown changes
   *  nothing; a new query or `repeat` (the person stepping with Enter/Shift+Enter) reveals
   *  it again, reopening a message they folded since. Clearing with `suspend` (the reader
   *  switched to another session while find stays open) remembers the match, so coming
   *  back to the same query and match shows it again without reopening a fold. */
  revealMatch: (match: AcpFindMatch | null, options?: { repeat?: boolean; suspend?: boolean }) => void;
  /** Jumps to the next pending approval or focuses/expands the live Action Dock. */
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
  forceStop: (sessionId: string, turnId?: string) => Promise<void>;
  answer: (sessionId: string, requestId: string, optionId: string | null) => Promise<void>;
  answerAccess: (sessionId: string, accessId: string, decision: AccessAnswer) => Promise<void>;
  revokeGrants: (sessionId: string, kinds: AcpAccessKind[]) => Promise<void>;
  killTerminal: (sessionId: string, terminalId: string) => Promise<void>;
  cancelWorkItem: (sessionId: string, kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  openPath: (sessionId: string, target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  openTwiglane: (sessionId: string) => Promise<void>;
  setMode: (sessionId: string, modeId: string) => Promise<void>;
  setConfig: (sessionId: string, configId: string, value: string | boolean) => Promise<void>;
  /** Switch auto-approval of a running conversation that offers `autoApproveToggle` (ADR-9). */
  setAutoApprove: (sessionId: string, enabled: boolean) => Promise<void>;
  /** Switch shared-service tiered permission profile (R14). */
  setPermissionProfile?: (sessionId: string, profile: import('../../types/acp').AcpPermissionProfile) => Promise<void>;
  /** Save the "always allow" rule a waiting request offered and allow it once (ADR-9). */
  addPermissionRule: (sessionId: string, requestId: string) => Promise<void>;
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
  readWorkspaceImage?: (sessionId: string, path: string) => Promise<AcpImageFile>;
  nativeSessions: (sessionId: string, cursor: string | null) => Promise<AcpNativeSessionPage>;
  deleteNativeSession: (sessionId: string, nativeId: string) => Promise<void>;
  resumeNative: (sessionId: string, nativeId: string) => Promise<void>;
  reattachRemote: (sessionId: string) => Promise<void>;
  newConversation: (sessionId: string) => Promise<void>;
  reconnect: (sessionId: string) => Promise<void>;
  resumeHistory: (sessionId: string) => Promise<void>;
  worktreeChanges: (sessionId: string) => Promise<AcpWorktreeChanges>;
  worktreeFileDiff: (sessionId: string, path: string) => Promise<AcpWorktreeFileDiff>;
  checkpoints: (sessionId: string) => Promise<AcpCheckpointList>;
  previewRevert: (sessionId: string, turnId: string, path: string | null) => Promise<AcpRevertPreview>;
  revertCheckpoint: (sessionId: string, turnId: string, path: string | null) => Promise<AcpRevertResult>;
  reviewFileDiff: (sessionId: string, scope: AcpReviewScope, path: string) => Promise<AcpReviewFileDiff>;
  revertHunk: (sessionId: string, scope: AcpReviewScope, path: string, baseRef: string, expectedHash: string, hunk: AcpHunkRange) => Promise<AcpHunkRevertResult>;
  undoRevert: (sessionId: string, undoId: string) => Promise<AcpUndoResult>;
  forkSession: (
    sessionId: string,
    sourceNativeId: string | null,
    messageId: string | null,
    options?: { prefillDraft?: string; notice?: string; initialPrompt?: AcpForkPrompt },
  ) => Promise<void>;
  newConversationWithSummary: (
    sessionId: string,
    summaryPrompt: string,
    options?: { openDialog?: boolean; prefillDraft?: boolean; notice?: string },
  ) => Promise<void>;
  exportMarkdown: (destination: string, content: string) => Promise<void>;
  searchRevision: (sessionId: string) => void;
  inspectorState?: (sessionId: string, state: AcpInspectorSummary) => void;
  setInspectorOpen?: (sessionId: string, open: boolean) => void;
  compact?: (sessionId: string) => Promise<void>;
  loadSubagentHistory?: (sessionId: string, childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  openCompanionTerminal?: (sessionId: string) => void | Promise<void>;
  openInIde?: (sessionId: string) => void | Promise<void>;
  openLibrary?: () => void;
  /** Launches an ephemeral Side-chat session (native fork or summary fallback) and returns its session id (R12). */
  launchSideChat?: (parentSessionId: string, plan: SideChatLaunchPlan, firstPrompt: string) => Promise<string>;
  /** Promotes an ephemeral Side-chat into a regular rail session (R12). */
  promoteSideChat?: (parentSessionId: string, sideSessionId: string) => void;
  /** Closes and cleans up an ephemeral Side-chat child process (R12). */
  closeSideChat?: (sideSessionId: string) => Promise<void>;
};

type AcpConversationProps = {
  toolName: string;
  active: boolean;
  focused?: boolean;
  pane?: number;
  panePlacement?: CSSProperties;
  header?: ReactNode;
  /** Controlled right-hand Changes & Diff drawer preference: null/undefined = closed, boolean = explicit user choice. */
  inspectorOpen?: boolean | null;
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
  /** Native session ids currently open in live ACP panes on the same host/tool (R8). */
  openNativeIds?: ReadonlySet<string>;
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
  const viewActive = props.active;
  const subscribe = useCallback((listener: () => void) => {
    if (viewActive) return store.subscribe(sessionId, listener);
    // While hidden, wake only when this conversation's summary (turn end,
    // approval wait, auth, title) or queue state changes instead of re-rendering
    // on every streamed token or terminal chunk.
    let lastSummary = store.summaries().get(sessionId);
    let lastQueue = store.get(sessionId)?.snapshot.queue;
    return store.subscribe(sessionId, () => {
      const current = store.get(sessionId);
      const nextSummary = store.summaries().get(sessionId);
      const nextQueue = current?.snapshot.queue;
      if (nextSummary === lastSummary && nextQueue === lastQueue) return;
      lastSummary = nextSummary;
      lastQueue = nextQueue;
      listener();
    });
  }, [store, sessionId, viewActive]);
  const read = useCallback(() => store.get(sessionId), [store, sessionId]);
  const conversation = useSyncExternalStore(subscribe, read);
  if (!conversation) return null;
  return <AcpConversationView ref={ref} store={store} conversation={conversation} sessionId={sessionId} {...props} />;
}), (prev, next) => (
  prev.store === next.store
  && prev.sessionId === next.sessionId
  && prev.toolName === next.toolName
  && prev.active === next.active
  && prev.focused === next.focused
  && prev.pane === next.pane
  && prev.panePlacement?.gridColumn === next.panePlacement?.gridColumn
  && prev.panePlacement?.gridRow === next.panePlacement?.gridRow
  && prev.header === next.header
  && prev.inspectorOpen === next.inspectorOpen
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
  && prev.openNativeIds === next.openNativeIds
));

const AcpConversationView = forwardRef<AcpConversationHandle, AcpConversationProps & {
  store: AcpStore;
  sessionId: string;
  conversation: Conversation;
}>(function AcpConversationView({
  store,
  sessionId,
  conversation,
  toolName,
  active,
  focused = active,
  pane,
  panePlacement,
  header,
  inspectorOpen,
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
  openNativeIds,
}, ref) {
  const { t, i18n } = useTranslation();
  const snapshot = conversation.snapshot;
  const [reference, setReference] = useState<{
    target: string;
    sources: AcpSessionSnapshot[];
    insert: (text: string) => void;
  } | null>(null);
  useEffect(() => {
    if (!active || !focused || reference?.target !== snapshot.id) setReference(null);
  }, [active, focused, snapshot.id, reference?.target]);
  // This conversation's "show detailed process" switch (ADR-4).
  const detailView = useAcpDetail(snapshot.id);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const lastSnapshotRef = useRef({ id: snapshot.id, seq: snapshot.seq });
  // Remember the mode, model and thought level this tool declared, so the next
  // launch of the same tool and protocol can offer them before a session exists
  // (ADR-3). An endpoint names an agent, not a tool, and keeps no catalog.
  const catalogPreference = snapshot.connection?.preference;
  const catalogTarget = snapshot.connection?.target ?? snapshot.transport?.target;
  useEffect(() => {
    if (!catalogPreference || catalogTarget === 'endpoint') return;
    void ensureAcpConfigCatalogBridge().then(() => {
      recordAcpConfigCatalog(snapshot.toolId, catalogPreference, snapshot.config);
    });
  }, [snapshot.toolId, snapshot.config, catalogPreference, catalogTarget]);

  const onSend = useCallback((text: string, attachments: AcpAttachment[]) => bridge.current.send(sessionId, text, attachments), [bridge, sessionId]);
  const onStop = useCallback(() => bridge.current.stop(sessionId), [bridge, sessionId]);
  const onForceStop = useCallback(() => bridge.current.forceStop(sessionId, snapshot.foreground?.actionTurnId), [bridge, sessionId, snapshot.foreground?.actionTurnId]);
  const onAnswer = useCallback((requestId: string, optionId: string | null) => bridge.current.answer(sessionId, requestId, optionId), [bridge, sessionId]);
  const onAnswerAccess = useCallback((accessId: string, decision: AccessAnswer) => bridge.current.answerAccess(sessionId, accessId, decision), [bridge, sessionId]);
  const onRevokeGrants = useCallback((kinds: AcpAccessKind[]) => bridge.current.revokeGrants(sessionId, kinds), [bridge, sessionId]);
  const onKillTerminal = useCallback((terminalId: string) => bridge.current.killTerminal(sessionId, terminalId), [bridge, sessionId]);
  const onCancelWorkItem = useCallback((kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => bridge.current.cancelWorkItem(sessionId, kind, target, subagent), [bridge, sessionId]);
  const onOpenPath = useMemo(() => (canOpenPath ? (target: string, options?: { allowOutside?: boolean }) => bridge.current.openPath(sessionId, target, options) : undefined), [canOpenPath, bridge, sessionId]);
  const onOpenTwiglane = useMemo(() => (canOpenTwiglane ? () => bridge.current.openTwiglane(sessionId) : undefined), [canOpenTwiglane, bridge, sessionId]);
  const sessionTarget = snapshot.transport?.target ?? snapshot.connection?.target;
  const isLocalSession = (sessionTarget ? sessionTarget === 'local' : true)
    && !snapshot.hasSshOwner
    && !snapshot.projectId?.startsWith('remote:');
  const hasCompanionTerminalFallback = isLocalSession && (Boolean(bridge.current.openCompanionTerminal) || nativeAvailable);
  const onOpenCompanionTerminal = useMemo(() => {
    if (!hasCompanionTerminalFallback) return undefined;
    return async () => {
      if (bridge.current.openCompanionTerminal) {
        await bridge.current.openCompanionTerminal(sessionId);
        return;
      }
      if (nativeAvailable) {
        await native.openCompanionTerminal(sessionId);
      }
    };
  }, [hasCompanionTerminalFallback, bridge, sessionId]);
  const hasOpenInIdeFallback = isLocalSession && (Boolean(bridge.current.openInIde) || nativeAvailable || Boolean(onOpenPath));
  const onOpenInIde = useMemo(() => {
    if (!hasOpenInIdeFallback) return undefined;
    return async () => {
      if (bridge.current.openInIde) {
        await bridge.current.openInIde(sessionId);
        return;
      }
      if (nativeAvailable) {
        const ides = await native.detectExternalIdes();
        const preferred = ides.find((entry) => entry.available && entry.kind === 'ide')
          ?? ides.find((entry) => entry.available);
        if (preferred) {
          await native.openSessionInIde(sessionId, preferred.id, snapshotRef.current.directory);
          return;
        }
      }
      if (onOpenPath) {
        await onOpenPath(snapshotRef.current.directory);
      }
    };
  }, [hasOpenInIdeFallback, bridge, sessionId, onOpenPath]);
  const onLoadSubagentHistory = useCallback(
    (childSessionId: string, offset: number | null, limit: number | null) => (
      bridge.current.loadSubagentHistory
        ? bridge.current.loadSubagentHistory(sessionId, childSessionId, offset, limit)
        : acp.loadSubagentHistory(sessionId, childSessionId, offset, limit)
    ),
    [bridge, sessionId],
  );
  const onSetMode = useCallback((modeId: string) => bridge.current.setMode(sessionId, modeId), [bridge, sessionId]);
  const onSetConfig = useCallback((configId: string, value: string | boolean) => bridge.current.setConfig(sessionId, configId, value), [bridge, sessionId]);
  const onSetAutoApprove = useCallback((enabled: boolean) => bridge.current.setAutoApprove(sessionId, enabled), [bridge, sessionId]);
  const onSetPermissionProfile = useCallback((profile: import('../../types/acp').AcpPermissionProfile) => (
    bridge.current.setPermissionProfile
      ? bridge.current.setPermissionProfile(sessionId, profile)
      : acp.setPermissionProfile(sessionId, profile)
  ), [bridge, sessionId]);
  const onAddPermissionRule = useCallback((requestId: string) => bridge.current.addPermissionRule(sessionId, requestId), [bridge, sessionId]);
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
  const onExportMarkdownFile = useCallback((destination: string, content: string) => bridge.current.exportMarkdown(destination, content), [bridge]);

  const [pending, setPending] = useState('');
  const pendingRef = useRef('');
  const [error, setError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [dismissedResumeGen, setDismissedResumeGen] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [localInspectorOpen, setLocalInspectorOpen] = useState<boolean | null>(null);
  const [diffState, setDiffState] = useState<AcpInspectorDiffState | null>(null);
  // ADR-7: the drawer's changes/outline switch, and the turn in view while the outline shows.
  const [inspectorView, setInspectorView] = useState<AcpInspectorView>('changes');
  const [followToggleNonce, setFollowToggleNonce] = useState(0);
  const [gitDeliveryRequest, setGitDeliveryRequest] = useState<{ nonce: number; section?: GitDeliverySection } | null>(null);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  // ADR-6: the prompt "回到此处" was opened on, and whether its checkpoints are being read.
  const [rewindMessage, setRewindMessage] = useState<AcpMessage | null>(null);
  const [rewindLoading, setRewindLoading] = useState(false);
  const [dockFocus, setDockFocus] = useState<{ requestId: string | null; nonce: number }>({ requestId: null, nonce: 0 });
  const [bodyWidth, setBodyWidth] = useState(0);
  const [inspectorDockedWidth, setInspectorDockedWidth] = useState(0);

  // R3: Real Git worktree changes & lazy per-file diffs (isolated per session).
  const [worktreeChanges, setWorktreeChanges] = useState<AcpWorktreeChanges | null>(null);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [worktreeFileDiffs, setWorktreeFileDiffs] = useState<Record<string, AcpWorktreeFileDiff>>({});
  const [worktreeDiffLoadingPath, setWorktreeDiffLoadingPath] = useState<string | null>(null);
  const [worktreeDiffError, setWorktreeDiffError] = useState<string | null>(null);
  const worktreeSeqRef = useRef(0);
  const worktreeDiffSeqRef = useRef(0);
  const worktreeLoadedForRef = useRef<string | null>(null);
  const worktreeBranchRef = useRef<string | null>(null);
  worktreeBranchRef.current = worktreeChanges?.branch ?? null;

  // R5: Local Git pre-turn checkpoints (isolated per session).
  const [checkpoints, setCheckpoints] = useState<AcpCheckpointList | null>(null);
  const checkpointsSeqRef = useRef(0);
  const checkpointsLoadedForRef = useRef<string | null>(null);

  // R7: Controlled local relative Markdown image cache (bounded to 24 entries per session).
  const LOCAL_IMAGE_CACHE_CAP = 24;
  const [localImageUrls, setLocalImageUrls] = useState<Record<string, string>>({});
  const localImageUrlsRef = useRef<Record<string, string>>({});
  const localImageRequestedRef = useRef<Set<string>>(new Set());
  const localImageSeenEpochRef = useRef<Map<string, number>>(new Map());
  const localImageEpochRef = useRef(0);
  const localImageCommittedEpochRef = useRef(0);
  const localImageSessionRef = useRef(snapshot.id);
  const [searchState, setSearchState] = useState<{
    query: string;
    caseSensitive: boolean;
    active: AcpFindMatch | null;
    /** Bumped only by a deliberate reveal (new query, Enter/Shift+Enter), never by a
     *  background refresh, so streaming output does not reopen or scroll to a match. */
    revision: number;
    /** The query the active match was last revealed for. */
    revealedFor: string;
    /** The reveal paused by a session switch, resumed without a new revision. */
    suspended: { revealedFor: string; match: AcpFindMatch } | null;
  }>({ query: '', caseSensitive: false, active: null, revision: 0, revealedFor: '', suspended: null });

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const openExternal = useCallback(async (url: string) => {
    if (nativeAvailable) await native.openExternalUrl(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  }, []);

  const viewActive = active;

  useEffect(() => {
    if (!viewActive) return undefined;
    const node = bodyRef.current;
    if (!node) return undefined;
    const measure = () => {
      setBodyWidth(node.clientWidth);
      // The dock under the timeline insets by the timeline's scrollbar gutter, so the
      // input lines up with the reading column at every width (D9). Overlay scrollbars
      // measure 0.
      const log = node.querySelector<HTMLElement>('[data-acp-timeline-frame] [role="log"]');
      if (log) node.style.setProperty('--acp-scroll-gutter', `${Math.max(0, (log.offsetWidth - log.clientWidth) / 2)}px`);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [viewActive]);

  const timelineRef = useRef<AcpTimelineHandle | null>(null);
  /** The zero-height layer between the timeline and the rows under it (ADR-3). */
  const [floatDock, setFloatDock] = useState<HTMLDivElement | null>(null);
  // Restoring a window can mount many live composers for their background queues.
  // Build each virtual timeline and attach its observers only when first shown.
  const [timelineVisited, setTimelineVisited] = useState(viewActive);
  if (viewActive && !timelineVisited) setTimelineVisited(true);
  const composerRef = useRef<AcpComposerHandle | null>(null);
  const lastLocated = useRef('');
  const [activity, setActivity] = useState<ProcessActivity | null>(null);
  const scrollSpeed = useSyncExternalStore(
    subscribeTerminalPreferences,
    () => getTerminalPreferences().scrollSpeed,
    () => getTerminalPreferences().scrollSpeed,
  );
  const live = acpIsLive(snapshot);
  // ADR-9 + R14: tiered permission profile & auto-approval control for live sessions.
  const [autoApproveBusy, setAutoApproveBusy] = useState(false);
  const autoApproveEnabled = !!snapshot.autoApprove;
  const canAutoYolo = !!snapshot.autoApproveToggle;
  const profileLocked = !!snapshot.permissionProfileLocked;
  const currentPermissionProfile: import('../../types/acp').AcpPermissionProfile =
    snapshot.permissionProfile ?? (autoApproveEnabled ? 'auto_yolo' : 'manual');
  const hasSessionConfig = (snapshot.config?.options?.length ?? 0) > 0
    || (snapshot.config?.modes?.availableModes?.length ?? 0) > 0
    || (snapshot.config?.models?.availableModels?.length ?? 0) > 0;
  const autoApproveAvailable = live && (canAutoYolo || profileLocked || currentPermissionProfile !== 'manual' || hasSessionConfig);
  const autoApproveControl = useMemo<AcpAutoApproveControl | null>(() => (autoApproveAvailable ? {
    enabled: autoApproveEnabled,
    busy: autoApproveBusy,
    profile: currentPermissionProfile,
    locked: profileLocked,
    canAutoYolo,
    toggle: async (enabled: boolean) => {
      setAutoApproveBusy(true);
      try { await onSetAutoApprove(enabled); } finally { setAutoApproveBusy(false); }
    },
    setProfile: async (profile) => {
      setAutoApproveBusy(true);
      try { await onSetPermissionProfile(profile); } finally { setAutoApproveBusy(false); }
    },
  } : null), [autoApproveAvailable, autoApproveEnabled, autoApproveBusy, currentPermissionProfile, profileLocked, canAutoYolo, onSetAutoApprove, onSetPermissionProfile]);
  const resumableId = snapshot.transport?.target !== 'endpoint' &&
    (snapshot.agent.sessionCapabilities.resume || (snapshot.connection?.version !== 2 && snapshot.agent.loadSession))
    ? snapshot.nativeSessionId : null;
  const login = acpNeedsLogin(snapshot);
  // Waiting for an answer is still inside the turn: the main button stops it.
  const turnBusy = acpTurnActive(snapshot) || turnWaiting(snapshot);
  const resumeKey = acpResumeKey(snapshot.resume);
  const placement = panePlacement ?? (pane != null && pane >= 0 ? { gridColumn: pane + 1, gridRow: 1 } : undefined);
  const [sideChatOpen, setSideChatOpen] = useState(false);
  const [sideChatSessionId, setSideChatSessionId] = useState<string | null>(null);
  const [sideChatContext, setSideChatContext] = useState<SideChatContextRequest | null>(null);
  const sideChatSessionRef = useRef<string | null>(null);
  sideChatSessionRef.current = sideChatSessionId;

  const openSideChat = useCallback((context?: SideChatContextRequest | null) => {
    setSideChatContext(context ?? null);
    setSideChatOpen(true);
  }, []);

  const handleCloseSideChat = useCallback(() => {
    const activeSide = sideChatSessionRef.current;
    setSideChatOpen(false);
    setSideChatSessionId(null);
    setSideChatContext(null);
    if (activeSide) {
      void bridge.current.closeSideChat?.(activeSide).catch(() => {});
    }
  }, [bridge]);

  const handlePromoteSideChat = useCallback((sideId: string) => {
    setSideChatOpen(false);
    setSideChatSessionId(null);
    setSideChatContext(null);
    bridge.current.promoteSideChat?.(sessionId, sideId);
  }, [bridge, sessionId]);

  const handleLaunchSideChat = useCallback(async (plan: SideChatLaunchPlan, firstPrompt: string) => {
    const launcher = bridge.current.launchSideChat;
    if (!launcher) throw new Error('Side-chat launcher unavailable');
    const createdId = await launcher(sessionId, plan, firstPrompt);
    setSideChatSessionId(createdId);
    return createdId;
  }, [bridge, sessionId]);

  useEffect(() => () => {
    const activeSide = sideChatSessionRef.current;
    if (activeSide) {
      void bridge.current.closeSideChat?.(activeSide).catch(() => {});
    }
  }, [bridge]);
  const dockedApprovals = live && !login;
  // Non-docked approvals (fallback when live Action Dock is inactive).
  const waitingApprovals = pendingApprovalItems(snapshot);
  // The bar is a way to find a card, so it shows only while one is out of sight (R3).
  const [visiblePending, setVisiblePending] = useState<ReadonlySet<string>>(() => new Set());
  const offscreenApprovals = waitingApprovals.filter((id) => !visiblePending.has(id));
  const canSend = live && !login && snapshot.state !== 'starting';
  const showDropOverlay = live && !login && (dragOver || dropActive);
  const [extractAllChangedFiles] = useState(createChangedFilesExtractor);
  const needFiles = viewActive || !!diffState;
  const allChangedFiles = useMemo(() => extractAllChangedFiles(needFiles ? snapshot.timeline : []), [extractAllChangedFiles, needFiles, snapshot.timeline]);
  const dockItems = useMemo(
    () => (dockedApprovals
      ? pendingActionDockItems(snapshot, { includeApprovals: true, includeAccess: true })
      : []),
    [snapshot, dockedApprovals],
  );
  const inSplit = pane != null;
  const narrowBody = bodyWidth > 0 && bodyWidth < 860;
  const inspectorLayout: 'docked' | 'overlay' = (inSplit || narrowBody) ? 'overlay' : 'docked';
  const combinedChangeCount = useMemo(() => {
    const seen = new Set<string>();
    for (const file of allChangedFiles) {
      const key = displayPath(snapshot.directory, file.path).replace(/\\/g, '/').toLowerCase();
      if (key) seen.add(key);
    }
    if (worktreeChanges?.available) {
      for (const file of worktreeChanges.files) {
        const key = displayPath(snapshot.directory, file.path).replace(/\\/g, '/').toLowerCase();
        if (key) seen.add(key);
      }
    }
    return seen.size;
  }, [allChangedFiles, worktreeChanges, snapshot.directory]);
  const hasOutline = useMemo(
    () => snapshot.timeline.some((item) => item.kind === 'message' && item.role === 'user' && !item.subagent),
    [snapshot.timeline],
  );
  const hasInspectorContent = useMemo(
    () => inspectorHasContent(snapshot) || combinedChangeCount > 0,
    [snapshot, combinedChangeCount],
  );
  const inspectorBadgeCount = combinedChangeCount;
  const inspectorBadgeWarning = false;
  const explicitInspectorPref = inspectorOpen !== undefined ? inspectorOpen : localInspectorOpen;
  const inspectorShowingDiff = Boolean(
    diffState && (
      diffState.scope === 'worktree'
        ? Boolean(worktreeChanges?.available && worktreeChanges.files.length > 0)
        : diffState.scope === 'all'
          ? allChangedFiles.length > 0
          : Boolean((diffState.files && diffState.files.length > 0) || allChangedFiles.length > 0)
    ),
  );
  const inspectorEffectiveOpen = resolveInspectorOpen(explicitInspectorPref, inspectorShowingDiff);
  const reportedDockedWidth = inspectorEffectiveOpen && !inspectorShowingDiff && inspectorLayout === 'docked'
    ? inspectorDockedWidth
    : 0;
  const runPhase = acpRunPhase(snapshot);
  const compacting = Boolean(
    runPhase.compaction
    && live
    && !login
    && snapshot.state !== 'starting'
    && runPhase.phase !== 'waiting_permission'
    && runPhase.phase !== 'waiting_answer',
  );
  // Hide the duplicate waiting status pill whenever an approval/question decision surface
  // (expanded or minimized Action Dock, or inline pending cards / AcpPendingBar) is already shown (R5).
  const hasVisiblePendingSurface = dockItems.length > 0 || waitingApprovals.length > 0;
  const hideDuplicateWaitingStatus = live && !login && hasVisiblePendingSurface
    && (runPhase.waitingFor === 'approval' || runPhase.waitingFor === 'answer');
  // While prompts wait in the queue tray, the tray sits on the input and the running step
  // already reads 执行中 in the timeline: the line above the tray would say it a second
  // time (D12). Active context compaction always surfaces in Layer-2 status (R5).
  const hideRunStatus = !compacting && (
    hideDuplicateWaitingStatus
    || (live && !login && runPhase.waitingFor === 'agent' && queueOf(snapshot).items.length > 0)
  );

  const setInspectorPreference = useCallback((next: boolean) => {
    if (inspectorOpen !== undefined) {
      bridge.current.setInspectorOpen?.(sessionId, next);
    } else {
      setLocalInspectorOpen(next);
    }
  }, [inspectorOpen, bridge, sessionId]);

  const inspectorStateRef = useRef({ open: inspectorEffectiveOpen });
  inspectorStateRef.current = { open: inspectorEffectiveOpen };

  useEffect(() => {
    bridge.current.inspectorState?.(sessionId, {
      open: inspectorEffectiveOpen,
      hasContent: hasInspectorContent,
      badgeCount: inspectorBadgeCount,
      badgeWarning: inspectorBadgeWarning,
      dockedWidth: reportedDockedWidth,
      changesCount: combinedChangeCount,
      view: inspectorView,
      hasOutline,
    });
  }, [bridge, sessionId, inspectorEffectiveOpen, hasInspectorContent, inspectorBadgeCount, inspectorBadgeWarning, reportedDockedWidth, combinedChangeCount, inspectorView, hasOutline]);

  const prevSnapshotIdRef = useRef(snapshot.id);
  useEffect(() => {
    if (prevSnapshotIdRef.current === snapshot.id) return;
    prevSnapshotIdRef.current = snapshot.id;
    setDiffState(null);
    setRewindMessage(null);
    setActiveTurnId(null);
    setExportOpen(false);
    setDismissedResumeGen(null);
    worktreeSeqRef.current += 1;
    worktreeDiffSeqRef.current += 1;
    worktreeLoadedForRef.current = null;
    setWorktreeChanges(null);
    setWorktreeLoading(false);
    setWorktreeError(null);
    setWorktreeFileDiffs({});
    setWorktreeDiffLoadingPath(null);
    setWorktreeDiffError(null);
    checkpointsSeqRef.current += 1;
    checkpointsLoadedForRef.current = null;
    setCheckpoints(null);
    localImageSessionRef.current = snapshot.id;
    localImageUrlsRef.current = {};
    localImageRequestedRef.current = new Set();
    localImageSeenEpochRef.current = new Map();
    localImageEpochRef.current += 1;
    localImageCommittedEpochRef.current = localImageEpochRef.current;
    setLocalImageUrls({});
  }, [snapshot.id]);

  // R3: Worktree changes and per-file diff loaders (shared by Inspector, DiffDrawer, and Composer @ Git mentions).
  const refreshWorktreeChanges = useCallback(async (): Promise<AcpWorktreeChanges | null> => {
    if (!nativeAvailable) return null;
    const seq = (worktreeSeqRef.current += 1);
    worktreeLoadedForRef.current = sessionId;
    setWorktreeLoading(true);
    setWorktreeError(null);
    try {
      const result = await bridge.current.worktreeChanges(sessionId);
      if (worktreeSeqRef.current !== seq) return null;
      setWorktreeChanges(result);
      setWorktreeFileDiffs({});
      setWorktreeDiffError(null);
      return result;
    } catch (value) {
      if (worktreeSeqRef.current !== seq) return null;
      setWorktreeError(String((value as { message?: string })?.message ?? value ?? ''));
      return null;
    } finally {
      if (worktreeSeqRef.current === seq) setWorktreeLoading(false);
    }
  }, [bridge, sessionId]);

  const handleInspectorRefreshWorktree = useCallback(() => {
    void refreshWorktreeChanges();
  }, [refreshWorktreeChanges]);

  const loadWorktreeFileDiff = useCallback(async (path: string): Promise<AcpWorktreeFileDiff> => {
    const seq = (worktreeDiffSeqRef.current += 1);
    setWorktreeDiffLoadingPath(path);
    setWorktreeDiffError(null);
    try {
      const diff = await bridge.current.worktreeFileDiff(sessionId, path);
      if (worktreeDiffSeqRef.current === seq) {
        setWorktreeFileDiffs((current) => ({ ...current, [path]: diff }));
      }
      return diff;
    } catch (value) {
      if (worktreeDiffSeqRef.current === seq) {
        setWorktreeDiffError(String((value as { message?: string })?.message ?? value ?? ''));
      }
      throw value;
    } finally {
      if (worktreeDiffSeqRef.current === seq) {
        setWorktreeDiffLoadingPath((current) => (current === path ? null : current));
      }
    }
  }, [bridge, sessionId]);

  // R5: Local Git pre-turn checkpoints loader & revert handlers.
  const refreshCheckpoints = useCallback(async (): Promise<AcpCheckpointList | null> => {
    if (!nativeAvailable) return null;
    const seq = (checkpointsSeqRef.current += 1);
    checkpointsLoadedForRef.current = sessionId;
    try {
      const result = await bridge.current.checkpoints(sessionId);
      if (checkpointsSeqRef.current !== seq) return null;
      setCheckpoints(result);
      return result;
    } catch {
      // A failed read is not "loaded": the next activation or inspector open retries it.
      if (checkpointsSeqRef.current === seq && checkpointsLoadedForRef.current === sessionId) checkpointsLoadedForRef.current = null;
      return null;
    }
  }, [bridge, sessionId]);

  const handlePreviewRevert = useCallback(
    (turnId: string, path: string | null) => bridge.current.previewRevert(sessionId, turnId, path),
    [bridge, sessionId],
  );

  // R1/R2: checkpoint-net hunk review, and an undo offered after every revert.
  const toasts = useToastContext();
  const [reviewRevision, setReviewRevision] = useState(0);
  const filesChanged = useCallback(() => {
    setReviewRevision((value) => value + 1);
    void refreshCheckpoints();
    void refreshWorktreeChanges();
  }, [refreshCheckpoints, refreshWorktreeChanges]);

  const undoRevert = useCallback(async (undoId: string) => {
    try {
      const result = await bridge.current.undoRevert(sessionId, undoId);
      if (result.status === 'restored') {
        toasts?.showNotice(t('sessions.acpRevertUndone', { paths: result.paths.join('、') }));
      } else if (result.status === 'changed_since_revert') {
        toasts?.showWarning(t('sessions.acpRevertUndoChanged', { paths: result.paths.join('、') }));
      } else if (result.status === 'turn_busy') {
        toasts?.showWarning(t('sessions.acpRevertUndoBusy'));
      } else if (result.status === 'expired') {
        toasts?.showWarning(t('sessions.acpRevertUndoExpired'));
      } else {
        toasts?.showWarning(t('sessions.acpRevertUndoUnavailable'));
      }
    } catch (value) {
      toasts?.showWarning(t('sessions.acpRevertUndoFailed', { reason: String((value as { message?: string })?.message ?? value ?? '') }));
    } finally {
      filesChanged();
    }
  }, [bridge, sessionId, toasts, t, filesChanged]);

  /** "已回退 · 撤销": a non-blocking toast whose action undoes this revert. */
  const offerUndo = useCallback((undoId: string | null, target: string) => {
    const text = t('sessions.acpRevertToast', { target });
    if (!undoId) {
      toasts?.showNotice(text);
      return;
    }
    toasts?.showAction(text, { label: t('sessions.acpRevertUndo'), run: () => { void undoRevert(undoId); } });
  }, [t, toasts, undoRevert]);

  const handleRevertCheckpoint = useCallback(async (turnId: string, path: string | null) => {
    const result = await bridge.current.revertCheckpoint(sessionId, turnId, path);
    filesChanged();
    const touched = [...result.restored, ...result.deleted];
    if (touched.length > 0) offerUndo(result.undoId ?? null, touched.join('、'));
    return result;
  }, [bridge, sessionId, filesChanged, offerUndo]);

  const handleReviewFileDiff = useCallback(
    (scope: AcpReviewScope, path: string) => bridge.current.reviewFileDiff(sessionId, scope, path),
    [bridge, sessionId],
  );

  const handleRevertHunk = useCallback(async (scope: AcpReviewScope, review: AcpReviewFileDiff, hunk: AcpHunkRange) => {
    const result = await bridge.current.revertHunk(sessionId, scope, review.path, review.baseRef, review.currentHash, hunk);
    if (result.status === 'reverted') {
      filesChanged();
      offerUndo(result.undoId, result.path);
    }
    return result;
  }, [bridge, sessionId, filesChanged, offerUndo]);

  // ADR-5: line-level diff review comments; "send all" only fills the composer draft.
  const diffComments = useSessionDiffComments(sessionId);
  useEffect(() => {
    reconcileReviewQueue(sessionId, snapshot);
  }, [sessionId, snapshot.queue, snapshot.timeline, snapshot.seq]);
  const insertedReview = useRef<{ id: string; block: string } | null>(null);
  const insertDiffComments = useCallback((markdown: string): boolean => {
    if (!markdown.trim()) return false;
    const composer = composerRef.current;
    const existing = composer ? composer.draftText() : readAcpDraft(sessionId);
    const prior = insertedReview.current;
    const block = markdown.trimEnd();
    let next: string;
    if (existing.includes(block)) next = existing;
    else if (prior?.id === sessionId && existing.includes(prior.block)) {
      next = existing.replace(prior.block, () => block);
    } else if (existing.includes('## Diff Review (')) {
      // A manually revised or restored block cannot safely be overwritten.
      return false;
    } else next = existing.trim() ? `${existing.trimEnd()}\n\n${markdown}` : markdown;
    if (composer) {
      if (!composer.fillDraft(next, { allowHidden: true })) return false;
      composer.focus();
    } else writeAcpDraft(sessionId, next);
    insertedReview.current = { id: sessionId, block };
    return true;
  }, [sessionId]);
  const diffCommentsValue = useMemo<AcpDiffCommentsContextValue>(() => ({
    sessionId,
    comments: diffComments,
    directory: snapshot.directory,
    addComment: (input) => addDiffComment(sessionId, input),
    updateComment: (commentId, body) => updateDiffComment(sessionId, commentId, body),
    removeComment: (commentId) => removeDiffComment(sessionId, commentId),
    clearComments: () => clearDiffComments(sessionId),
    onInsertDraft: (markdown) => {
      if (!insertDiffComments(markdown)) return false;
      reviewReceipt(sessionId, markdown, snapshot)('draft');
      return true;
    },
  }), [sessionId, diffComments, snapshot.directory, insertDiffComments]);

  // A finished turn may have rewritten the reviewed files.
  const wasTurnBusyForReviewRef = useRef(turnBusy);
  useEffect(() => {
    const wasBusy = wasTurnBusyForReviewRef.current;
    wasTurnBusyForReviewRef.current = turnBusy;
    if (wasBusy && !turnBusy) setReviewRevision((value) => value + 1);
  }, [turnBusy]);

  // Auto-load worktree changes when active (non-endpoint, for explicit Changes (N) count)
  // and always when Inspector opens (so endpoint/SSH unavailable states populate cleanly).
  useEffect(() => {
    if (!viewActive || !nativeAvailable) return;
    if ((inspectorEffectiveOpen || snapshot.transport?.target !== 'endpoint') && worktreeLoadedForRef.current !== sessionId) {
      void refreshWorktreeChanges();
    }
    if (inspectorEffectiveOpen && checkpointsLoadedForRef.current !== sessionId) {
      void refreshCheckpoints();
    }
  }, [viewActive, inspectorEffectiveOpen, sessionId, snapshot.transport?.target, refreshWorktreeChanges, refreshCheckpoints]);

  // Auto-refresh worktree changes & checkpoints whenever a turn settles so stage counts and snapshots stay current.
  const wasTurnBusyForCheckpointRef = useRef(turnBusy);
  useEffect(() => {
    const wasBusy = wasTurnBusyForCheckpointRef.current;
    wasTurnBusyForCheckpointRef.current = turnBusy;
    if (wasBusy && !turnBusy && live && nativeAvailable) {
      if (snapshot.transport?.target !== 'endpoint' && (viewActive || inspectorEffectiveOpen || worktreeLoadedForRef.current === sessionId)) {
        void refreshWorktreeChanges();
      }
      if (inspectorEffectiveOpen || checkpointsLoadedForRef.current === sessionId) {
        void refreshCheckpoints();
      }
    }
  }, [turnBusy, live, viewActive, inspectorEffectiveOpen, sessionId, snapshot.transport?.target, refreshWorktreeChanges, refreshCheckpoints]);

  // Live-sync externally triggered checkpoint/hunk reverts and undos (e.g. from mobile remote control).
  useEffect(() => {
    if (!nativeAvailable) return;
    let alive = true;
    let dispose: (() => void) | null = null;
    void onAcpWorktreeChanged((event) => {
      if (!alive || event.sessionId !== sessionId) return;
      setReviewRevision((value) => value + 1);
      if (viewActive || inspectorEffectiveOpen || worktreeLoadedForRef.current === sessionId) {
        void refreshWorktreeChanges();
      } else {
        worktreeLoadedForRef.current = null;
      }
      if (viewActive || inspectorEffectiveOpen || checkpointsLoadedForRef.current === sessionId) {
        void refreshCheckpoints();
      } else {
        checkpointsLoadedForRef.current = null;
      }
    }).then((unlisten) => {
      if (alive) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      alive = false;
      dispose?.();
    };
  }, [sessionId, viewActive, inspectorEffectiveOpen, refreshWorktreeChanges, refreshCheckpoints]);

  // R7: Controlled Markdown image preview resolver (safe local relative paths only; external URLs stay blocked).
  const canReadLocalImages = Boolean(
    nativeAvailable
    && snapshot.services?.files
    && snapshot.directory
    && snapshot.transport?.target === 'local',
  );
  const { resolveMarkdownImage, localImageRenderEpoch } = useMemo(() => {
    const epoch = localImageEpochRef.current + 1;
    localImageEpochRef.current = epoch;
    const resolve = (src: string): string | null => {
      const trimmed = src.trim();
      if (!isAllowedMarkdownImageSrc(trimmed)) return null;
      // `cliora-media:` / `media:` references are handled inside AcpMessage via AcpMarkdownMediaBridge.
      if (/^(?:cliora-media|media):/i.test(trimmed)) return null;
      if (!canReadLocalImages) return null;
      const cleanPath = (trimmed.split(/[?#]/, 1)[0] ?? '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
      if (!cleanPath) return null;
      localImageSeenEpochRef.current.set(cleanPath, epoch);
      if (Object.prototype.hasOwnProperty.call(localImageUrls, cleanPath)) {
        return localImageUrls[cleanPath] || null;
      }
      if (!localImageRequestedRef.current.has(cleanPath)) {
        const current = localImageUrlsRef.current;
        const cachedKeys = Object.keys(current);
        if (cachedKeys.length >= LOCAL_IMAGE_CACHE_CAP) {
          const hasUnmountedSlot = cachedKeys.some(
            (key) => (localImageSeenEpochRef.current.get(key) ?? -1) < localImageCommittedEpochRef.current,
          );
          if (!hasUnmountedSlot) return null;
        }
        localImageRequestedRef.current.add(cleanPath);
        const capturedSession = sessionId;
        const readWorkspaceImage = bridge.current.readWorkspaceImage ?? acp.readWorkspaceImage;
        void readWorkspaceImage(capturedSession, cleanPath)
          .then((file) => {
            if (localImageSessionRef.current !== capturedSession) return;
            const dataUrl = `data:${file.mimeType};base64,${file.dataBase64}`;
            if (!isSafeResolvedImageUrl(dataUrl)) return;
            const latest = localImageUrlsRef.current;
            if (latest[cleanPath] === dataUrl) return;
            const entries = Object.entries(latest);
            if (entries.length >= LOCAL_IMAGE_CACHE_CAP && !Object.prototype.hasOwnProperty.call(latest, cleanPath)) {
              const committedEpoch = localImageCommittedEpochRef.current;
              const evictIndex = entries.findIndex(
                ([key]) => key !== cleanPath && (localImageSeenEpochRef.current.get(key) ?? -1) < committedEpoch,
              );
              // Never evict a currently mounted image: prevents infinite eviction/re-fetch thrashing when >=25 images are mounted.
              if (evictIndex < 0) return;
              const [evictedKey] = entries.splice(evictIndex, 1)[0];
              localImageRequestedRef.current.delete(evictedKey);
              localImageSeenEpochRef.current.delete(evictedKey);
            }
            const next = { ...Object.fromEntries(entries), [cleanPath]: dataUrl };
            localImageUrlsRef.current = next;
            setLocalImageUrls(next);
          })
          .catch(() => {
            // Leave in localImageRequestedRef so missing/denied files are not re-fetched in a loop.
          });
      }
      return null;
    };
    return { resolveMarkdownImage: resolve, localImageRenderEpoch: epoch };
  }, [canReadLocalImages, localImageUrls, sessionId, bridge]);

  useEffect(() => {
    localImageCommittedEpochRef.current = localImageRenderEpoch;
  }, [localImageRenderEpoch]);

  // R2: Detect an Endpoint session that reconnected on a new generation but has not yet resumed history.
  const endpointGeneration = snapshot.connection?.generation ?? snapshot.transport?.generation ?? 1;
  const needsEndpointResume = useMemo(() => {
    if (
      !live
      || snapshot.transport?.target !== 'endpoint'
      || snapshot.transport.phase !== 'ready'
      || !snapshot.nativeSessionId
      || dismissedResumeGen === endpointGeneration
    ) {
      return false;
    }
    let lastReconnected = -1;
    let lastResumed = -1;
    for (let index = 0; index < snapshot.timeline.length; index += 1) {
      const item = snapshot.timeline[index];
      if (item.kind !== 'notice') continue;
      if (item.code === 'transportReconnected') lastReconnected = index;
      else if (item.code === 'transportResumed') lastResumed = index;
    }
    return lastReconnected > lastResumed;
  }, [
    live,
    snapshot.transport?.target,
    snapshot.transport?.phase,
    snapshot.nativeSessionId,
    snapshot.timeline,
    dismissedResumeGen,
    endpointGeneration,
  ]);

  // R3 / R6: Protocol-gated fork & editable-summary continuation handlers.
  const supportsFork = !!snapshot.agent?.sessionCapabilities?.fork;
  const handleForkSession = useCallback(
    (
      sourceNativeId: string | null = snapshotRef.current.nativeSessionId,
      messageId: string | null = null,
      options?: { prefillDraft?: string; notice?: string; initialPrompt?: AcpForkPrompt },
    ) => bridge.current.forkSession(sessionId, sourceNativeId, messageId, options),
    [bridge, sessionId],
  );
  const handleNewWithSummary = useCallback(
    (
      summaryPrompt: string,
      options?: { openDialog?: boolean; prefillDraft?: boolean; notice?: string },
    ) => bridge.current.newConversationWithSummary(sessionId, summaryPrompt, options),
    [bridge, sessionId],
  );
  const openSummaryNewForTurn = useCallback((upToTurnId: string | null = null) => {
    const summary = buildAcpConversationSummary(snapshotRef.current, {
      upToTurnId,
      toolName,
      branch: worktreeBranchRef.current,
      locale: i18n.language,
    });
    void handleNewWithSummary(summary, { openDialog: true });
  }, [toolName, i18n.language, handleNewWithSummary]);
  const canProtocolForkNow = supportsFork && Boolean(snapshot.nativeSessionId);
  const branchDisabled = !live || login || snapshot.state === 'starting' || turnBusy || Boolean(pending);
  const branchTitle = (!live || login || snapshot.state === 'starting')
    ? t('sessions.acpBranchDisabledNotReady')
    : (turnBusy || Boolean(pending))
      ? t('sessions.acpBranchDisabledBusy')
      : t('sessions.acpBranchSummaryHint');
  // ADR-4: a fork-capable conversation edits a prompt the agent named in place and
  // resends it on a fork; the same reasons keep it unavailable as branching.
  const editResendTitle = branchDisabled ? branchTitle : t('sessions.acpEditResendHint');
  const [editing, setEditing] = useState<AcpMessageEdit | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  useEffect(() => {
    if (!live || login) setEditing(null);
  }, [live, login]);
  const resendTypeLabels = useMemo(() => ({
    image: t('sessions.acpAttachmentTypeImage'),
    audio: t('sessions.acpAttachmentTypeAudio'),
    file: t('sessions.acpAttachmentTypeFile'),
  }), [t]);
  const resendPlanOf = useCallback((message: Pick<AcpMessage, 'id' | 'attachments'>) => {
    const held = heldPromptMedia(snapshotRef.current, message.id);
    return planResendAttachments(message.attachments, {
      image: held.filter((record) => record.kind === 'image').length,
      audio: held.filter((record) => record.kind === 'audio').length,
    }, resendTypeLabels);
  }, [resendTypeLabels]);
  const lostNotice = useCallback((lost: readonly string[]) => {
    if (!lost.length) return '';
    const names = new Intl.ListFormat(i18n.language, { style: 'narrow', type: 'unit' }).format(lost.filter(Boolean));
    return names ? t('sessions.acpEditResendAttachmentsLostWithNames', { names }) : t('sessions.acpEditResendAttachmentsLost');
  }, [i18n.language, t]);
  /** The attachments a resend carries again, in the order the prompt had them: the files
   *  by path, and the pictures and recordings read back from the host. */
  const resendAttachments = useCallback(async (message: Pick<AcpMessage, 'id' | 'attachments'>): Promise<AcpAttachment[]> => {
    const held = heldPromptMedia(snapshotRef.current, message.id);
    const queues = { image: held.filter((record) => record.kind === 'image'), audio: held.filter((record) => record.kind === 'audio') };
    const attachments: AcpAttachment[] = [];
    for (const label of message.attachments ?? []) {
      if (label.type === 'file') {
        if (label.name.trim()) attachments.push({ type: 'file', path: label.name });
        continue;
      }
      const record = queues[label.type].shift();
      if (!record) continue;
      const blob = await acp.media(sessionId, record.id);
      attachments.push({ type: label.type, mimeType: blob.mimeType, dataBase64: blob.dataBase64 });
    }
    return attachments;
  }, [sessionId]);
  /** Forks at `messageId` and sends `text` there. Resolves to whether the edit is done:
   *  a fork that failed before anything was forked keeps the editor; one whose new
   *  conversation did not start gives the text back to this composer (ADR-4). */
  const forkAndSend = useCallback(async (messageId: string, text: string, attachments: AcpAttachment[]) => {
    try {
      await handleForkSession(snapshotRef.current.nativeSessionId, messageId, { initialPrompt: { text, attachments } });
      return { ok: true as const };
    } catch (value) {
      const code = (value as { code?: string })?.code;
      // A refused prompt comes back as a stable code, worded here.
      const detail = code === 'acp_fork_prompt_empty' ? t('sessions.acpForkPromptEmpty')
        : code === 'acp_fork_prompt_too_long' ? t('sessions.acpForkPromptTooLong')
        : String((value as { message?: string })?.message ?? value ?? '').trim();
      const message = detail ? t('sessions.acpBranchFailed', { reason: detail }) : t('sessions.acpForkFailed');
      return { ok: false as const, message, started: code === 'acp_fork_start_failed' };
    }
  }, [handleForkSession, t]);
  const forkBlocked = () => {
    const snap = snapshotRef.current;
    return !acpIsLive(snap) || acpNeedsLogin(snap) || snap.state === 'starting'
      || acpTurnActive(snap) || turnWaiting(snap) || Boolean(pendingRef.current)
      || !snap.agent?.sessionCapabilities?.fork || !snap.nativeSessionId;
  };
  const handleEditResendStart = useCallback((message: AcpMessage) => {
    if (forkBlocked() || !acpCanForkAt(message)) return;
    setError('');
    setEditing({
      messageId: message.id,
      text: visibleMessageText(message),
      notice: lostNotice(resendPlanOf(message).lost),
      error: '',
      busy: false,
      draft: { current: '' },
    });
  }, [lostNotice, resendPlanOf]);
  const handleEditResendCancel = useCallback(() => {
    if (editingRef.current?.busy) return;
    setEditing(null);
  }, []);
  async function submitEditResend(message: AcpMessage, text: string) {
    const current = editingRef.current;
    if (!current || current.messageId !== message.id || current.busy || !text.trim()) return;
    if (forkBlocked()) return;
    pendingRef.current = `edit:${message.id}`;
    setPending(pendingRef.current);
    setError('');
    const busy = { ...current, busy: true, error: '' };
    busy.draft.current = text;
    setEditing(busy);
    try {
      let attachments: AcpAttachment[];
      try {
        attachments = await resendAttachments(message);
      } catch (value) {
        setEditing({ ...busy, busy: false, error: t('sessions.acpBranchFailed', { reason: String((value as { message?: string })?.message ?? value) }) });
        return;
      }
      const result = await forkAndSend(message.id, text, attachments);
      if (result.ok) {
        setEditing(null);
        return;
      }
      if (result.started) {
        // The fork exists but its conversation did not start: the edit goes back to
        // this composer, with the reason.
        setEditing(null);
        composerRef.current?.fillDraft(text);
        setError(result.message);
        return;
      }
      setEditing({ ...busy, busy: false, error: result.message });
    } finally {
      pendingRef.current = '';
      setPending('');
    }
  }
  const submitEditResendRef = useRef(submitEditResend);
  submitEditResendRef.current = submitEditResend;
  const handleEditResendSubmit = useCallback((message: AcpMessage, text: string) => {
    void submitEditResendRef.current(message, text);
  }, []);
  /** Generates the last normally ended turn again on a fork at its prompt. Attachments it
   *  can no longer carry open the editor with their names instead of sending text alone. */
  async function regenerateTurn(target: AcpRegenerateTarget) {
    if (forkBlocked()) return;
    const message = snapshotRef.current.timeline.find((item): item is AcpMessage & { kind: 'message' } => item.kind === 'message' && item.id === target.messageId);
    if (!message || !acpCanForkAt(message)) return;
    const plan = resendPlanOf(message);
    if (plan.lost.length) {
      setError('');
      setEditing({ messageId: message.id, text: visibleMessageText(message), notice: lostNotice(plan.lost), error: '', busy: false, draft: { current: '' } });
      timelineRef.current?.scrollToItem(message.id);
      return;
    }
    const text = visibleMessageText(message);
    await run(`regenerate:${message.id}`, async () => {
      const attachments = await resendAttachments(message);
      const result = await forkAndSend(message.id, text, attachments);
      if (result.ok) return;
      if (result.started) composerRef.current?.fillDraft(text);
      throw new Error(result.message);
    });
  }
  const regenerateTurnRef = useRef(regenerateTurn);
  regenerateTurnRef.current = regenerateTurn;
  const handleRegenerateTurn = useCallback((target: AcpRegenerateTarget) => {
    void regenerateTurnRef.current(target);
  }, []);
  const handleBranchFromMessage = useCallback((message: AcpMessage) => {
    const snap = snapshotRef.current;
    if (!acpIsLive(snap) || acpNeedsLogin(snap) || snap.state === 'starting') return;
    if (acpTurnActive(snap) || turnWaiting(snap) || pendingRef.current) return;

    const branchDraft = buildBranchDraftFromMessage(snap, message.id, {
      toolName,
      branch: worktreeBranchRef.current,
      locale: i18n.language,
    });
    const originalText = branchDraft.found
      ? branchDraft.messageText
      : visibleControls(visibleMessageText(message)).trim();
    // A protocol fork from a message needs an id the agent named (ADR-4); such a
    // message offers edit and resend instead, so this path forks only when asked for
    // a message the agent knows.
    const canProtocolFork = Boolean(
      snap.agent?.sessionCapabilities?.fork
      && snap.nativeSessionId
      && acpCanForkAt(message),
    );

    if (canProtocolFork) {
      void run(`branch:${message.id}`, async () => {
        try {
          await handleForkSession(snap.nativeSessionId, message.id, {
            prefillDraft: originalText,
          });
        } catch (value) {
          const detail = String((value as { message?: string })?.message ?? value ?? '').trim();
          throw new Error(detail ? t('sessions.acpBranchFailed', { reason: detail }) : t('sessions.acpForkFailed'));
        }
      });
      return;
    }

    const fallbackDraft = branchDraft.found ? branchDraft.draft : originalText;
    const degradeNotice = t('sessions.acpBranchDegradedNotice');
    void run(`branch:${message.id}`, async () => {
      try {
        await handleNewWithSummary(fallbackDraft, {
          openDialog: false,
          prefillDraft: true,
          notice: degradeNotice,
        });
      } catch (value) {
        const detail = String((value as { message?: string })?.message ?? value ?? '').trim();
        throw new Error(detail ? t('sessions.acpBranchFailed', { reason: detail }) : t('sessions.acpForkFailed'));
      }
    });
  }, [toolName, i18n.language, handleForkSession, handleNewWithSummary, t]);

  // ADR-6: "回到此处". The code goes back through the turn's checkpoint first (undoable),
  // then the conversation forks at the prompt with its text in the new draft, never sent.
  const rewindTarget = snapshot.transport?.target ?? snapshot.connection?.target ?? null;
  const rewindAvailable = live && !login && rewindPossible({ target: rewindTarget, fork: supportsFork, nativeSessionId: snapshot.nativeSessionId });
  // Each prompt shows the entry only when its code or its conversation can go back, so a
  // local conversation reads its checkpoints up front rather than when the drawer opens.
  useEffect(() => {
    if (!viewActive || !rewindAvailable || rewindTarget !== 'local' || !nativeAvailable) return;
    if (checkpointsLoadedForRef.current !== sessionId) void refreshCheckpoints();
  }, [viewActive, rewindAvailable, rewindTarget, sessionId, refreshCheckpoints]);
  const rewindOfferedAt = useCallback((message: AcpMessage) => rewindOffered(
    rewindCodePart({ turnId: message.turnId, target: rewindTarget, checkpoints }),
    rewindConversationPart({ fork: supportsFork, nativeSessionId: snapshot.nativeSessionId, message }),
  ), [rewindTarget, checkpoints, supportsFork, snapshot.nativeSessionId]);
  const openRewind = useCallback((message: AcpMessage) => {
    const snap = snapshotRef.current;
    if (!acpIsLive(snap) || acpNeedsLogin(snap) || snap.state === 'starting') return;
    if (acpTurnActive(snap) || turnWaiting(snap) || pendingRef.current) return;
    setRewindMessage(message);
    setRewindLoading(true);
    void refreshCheckpoints().finally(() => setRewindLoading(false));
  }, [refreshCheckpoints]);
  const rewindContext = useMemo<AcpRewindContextValue | null>(() => (rewindAvailable
    ? { offered: rewindOfferedAt, open: openRewind, disabledReason: branchDisabled ? branchTitle : null }
    : null), [rewindAvailable, rewindOfferedAt, openRewind, branchDisabled, branchTitle]);
  const rewindChoices = useMemo(() => (rewindMessage ? rewindOptions(
    rewindCodePart({
      turnId: rewindMessage.turnId,
      target: rewindTarget,
      checkpoints: rewindLoading ? null : checkpoints,
      loading: rewindLoading,
    }),
    rewindConversationPart({ fork: supportsFork, nativeSessionId: snapshot.nativeSessionId, message: rewindMessage }),
  ) : []), [rewindMessage, rewindTarget, rewindLoading, checkpoints, supportsFork, snapshot.nativeSessionId]);
  const rewindTurnId = rewindMessage?.turnId ?? '';
  const loadRewindPreview = useCallback(
    () => bridge.current.previewRevert(sessionId, rewindTurnId, null),
    [bridge, sessionId, rewindTurnId],
  );
  const closeRewind = useCallback(() => setRewindMessage(null), []);
  /** The dialog closes with a code revert not undone: the toast keeps the way back. */
  const leaveRewindUndo = useCallback((undoId: string, text: string | null) => {
    toasts?.showAction(text || t('sessions.acpRewindDone'), { label: t('sessions.acpRewindUndoCode'), run: () => { void undoRevert(undoId); } });
  }, [toasts, t, undoRevert]);
  async function executeRewind(message: AcpMessage, mode: AcpRewindMode, preview: AcpRevertPreview | null): Promise<AcpRewindOutcome> {
    const reasonOf = (value: unknown) => String((value as { message?: string })?.message ?? value ?? '').trim();
    if (pendingRef.current) return { ok: false, error: t('sessions.acpBranchDisabledBusy'), undoId: null, codeDone: false };
    pendingRef.current = `rewind:${message.id}`;
    setPending(pendingRef.current);
    setError('');
    let undoId: string | null = null;
    let codeDone = false;
    try {
      if (rewindTouchesCode(mode) && preview && preview.files.length > 0) {
        try {
          const result = await bridge.current.revertCheckpoint(sessionId, message.turnId, null);
          undoId = result.undoId ?? null;
          codeDone = result.restored.length + result.deleted.length > 0;
        } catch (value) {
          return { ok: false, error: t('sessions.acpRewindCodeFailed', { reason: reasonOf(value) }), undoId: null, codeDone: false };
        } finally {
          filesChanged();
        }
      }
      if (rewindTouchesConversation(mode)) {
        const snap = snapshotRef.current;
        // The prompt as it was sent, like "branch from here" puts it back.
        const original = visibleControls(visibleMessageText(message)).trim();
        try {
          await handleForkSession(snap.nativeSessionId, message.id, { prefillDraft: original });
        } catch (value) {
          const reason = reasonOf(value) || t('sessions.acpForkFailed');
          return {
            ok: false,
            error: codeDone ? t('sessions.acpRewindForkFailed', { reason }) : t('sessions.acpBranchFailed', { reason }),
            undoId,
            codeDone,
          };
        }
      }
      if (codeDone) {
        const done = t('sessions.acpRewindDone');
        const kept = undoId;
        if (kept) toasts?.showAction(done, { label: t('sessions.acpRewindUndoCode'), run: () => { void undoRevert(kept); } });
        else toasts?.showNotice(done);
      }
      return { ok: true };
    } finally {
      pendingRef.current = '';
      setPending('');
    }
  }
  const executeRewindRef = useRef(executeRewind);
  executeRewindRef.current = executeRewind;
  const confirmRewind = useCallback((mode: AcpRewindMode, preview: AcpRevertPreview | null): Promise<AcpRewindOutcome> => {
    const message = rewindMessage;
    if (!message) return Promise.resolve({ ok: true });
    return executeRewindRef.current(message, mode, preview);
  }, [rewindMessage]);

  // ADR-7: one way of bringing a turn to the top, shared by the outline and Alt+↑/↓
  // (the timeline's own jumpTurn uses the same options).
  const scrollToTurn = useCallback((itemId: string) => {
    timelineRef.current?.scrollToItem(itemId, TURN_SCROLL_OPTIONS);
  }, []);

  useEffect(() => {
    if (!live || login || !viewActive) setDragOver(false);
  }, [live, login, viewActive]);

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
  const changesFilesRef = useRef({ allChangedFiles, worktreeChanges });
  changesFilesRef.current = { allChangedFiles, worktreeChanges };

  const openChanges = useCallback((options?: { preferDiff?: boolean }) => {
    setInspectorView('changes');
    setInspectorPreference(true);
    if (nativeAvailable && snapshotRef.current.transport?.target !== 'endpoint' && worktreeLoadedForRef.current !== sessionId) {
      void refreshWorktreeChanges();
    }
    if (options?.preferDiff === false) {
      setDiffState(null);
      return;
    }
    const { allChangedFiles: sessionFiles, worktreeChanges: wt } = changesFilesRef.current;
    if (sessionFiles.length > 0) {
      setDiffState({
        scope: 'all',
        segmentId: null,
        files: sessionFiles,
        activePath: sessionFiles[0].path,
      });
      return;
    }
    if (wt?.available && wt.files.length > 0) {
      setDiffState({
        scope: 'worktree',
        segmentId: null,
        activePath: wt.files[0].path,
      });
      return;
    }
    setDiffState(null);
  }, [setInspectorPreference, sessionId, refreshWorktreeChanges]);

  const insertFileReference = useCallback((reference: string) => {
    const token = reference.trim();
    if (!token) return;
    const appendRef = (existing: string) => {
      if (!existing.trim()) return `${token} `;
      const sep = /\s$/.test(existing) ? '' : ' ';
      return `${existing}${sep}${token} `;
    };
    const composer = composerRef.current;
    if (composer) {
      composer.fillDraft(appendRef(composer.draftText()), { allowHidden: true });
      composer.focus();
      return;
    }
    writeAcpDraft(sessionId, appendRef(readAcpDraft(sessionId)));
  }, [sessionId]);

  const askAgentFromDelivery = useCallback(async (prompt: string) => {
    const text = prompt.trim();
    if (!text) return;
    const composer = composerRef.current;
    if (canSend && !turnBusy) {
      if (composer?.submitPlainText) {
        await composer.submitPlainText(text);
        return;
      }
      await onSend(text, []);
      return;
    }
    if (composer) {
      composer.fillDraft(text, { allowHidden: true });
      composer.focus();
    } else {
      writeAcpDraft(sessionId, text);
    }
  }, [canSend, turnBusy, onSend, sessionId]);

  const latestAgentReply = useMemo(() => {
    const items = snapshot.timeline ?? [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.kind === 'message' && item.role === 'agent' && !item.subagent && item.text.trim()) {
        return item.text;
      }
    }
    return null;
  }, [snapshot.timeline]);

  const openGitDelivery = useCallback((options?: { section?: GitDeliverySection }) => {
    setDiffState(null);
    setInspectorView('changes');
    setInspectorPreference(true);
    if (nativeAvailable && snapshotRef.current.transport?.target !== 'endpoint') {
      void refreshWorktreeChanges();
    }
    setGitDeliveryRequest((prev) => ({
      nonce: (prev?.nonce ?? 0) + 1,
      section: options?.section ?? 'commit',
    }));
  }, [setInspectorPreference, refreshWorktreeChanges]);

  const openFiles = useCallback(() => {
    setDiffState(null);
    setInspectorView('files');
    setInspectorPreference(true);
  }, [setInspectorPreference]);

  const openOutline = useCallback(() => {
    setDiffState(null);
    setInspectorView('outline');
    setInspectorPreference(true);
  }, [setInspectorPreference]);

  const handle = useMemo<AcpConversationHandle>(() => ({
    addFiles: (files) => composerRef.current?.addFiles(files),
    addPaths: (paths) => composerRef.current?.addPaths(paths),
    submitText: (text) => composerRef.current ? composerRef.current.submitText(text) : onSend(text, []),
    submitPlainText: (text) => composerRef.current?.submitPlainText ? composerRef.current.submitPlainText(text) : onSend(text, []),
    fillDraft: (text, options) => composerRef.current?.fillDraft(text, options) ?? false,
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
    openExport: () => setExportOpen(true),
    openSideChat,
    forkCurrent: (messageId = null, options) => handleForkSession(snapshotRef.current.nativeSessionId, messageId, options),
    openNewWithSummary: (upToTurnId = null) => openSummaryNewForTurn(upToTurnId),
    openInspector: () => {
      setDiffState(null);
      setInspectorPreference(true);
    },
    openChanges,
    openGitDelivery,
    openFiles,
    openOutline,
    toggleInspector: () => {
      const next = !inspectorStateRef.current.open;
      if (!next) setDiffState(null);
      setInspectorPreference(next);
    },
    toggleFollowMode: () => {
      setInspectorPreference(true);
      setFollowToggleNonce((n) => n + 1);
    },
    compactContext: () => compactContext(),
    revokeAllGrants: async () => {
      const kinds = snapshotRef.current.grants ?? [];
      if (!kinds.length) return;
      await onRevokeGrants(kinds);
    },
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
    revealMatch: (match, options) => {
      if (!match) {
        setSearchState((current) => {
          const suspended = options?.suspend
            ? (current.active ? { revealedFor: current.revealedFor, match: current.active } : current.suspended)
            : null;
          if (current.query === '' && current.active === null && current.suspended === suspended) return current;
          return { query: '', caseSensitive: false, active: null, revision: current.revision, revealedFor: '', suspended };
        });
        return;
      }
      setSearchState((current) => {
        const revealedFor = `${current.caseSensitive ? 'case' : 'any'}\n${current.query}`;
        const same = (shown: AcpFindMatch | null) => !!shown
          && shown.itemId === match.itemId
          && shown.occurrence === match.occurrence
          && shown.groupId === match.groupId;
        if (!options?.repeat) {
          if (same(current.active) && current.revealedFor === revealedFor) return current;
          // Back from another session on the same query and match: show it again, but
          // keep the revision so a message folded since stays folded.
          if (current.suspended && same(current.suspended.match) && current.suspended.revealedFor === revealedFor) {
            return { ...current, active: match, revealedFor, suspended: null };
          }
        }
        return { ...current, active: match, revision: current.revision + 1, revealedFor, suspended: null };
      });
    },
    locatePendingOrAsk: () => locatePendingOrAskRef.current(),
  }), [onSend, onRevokeGrants, setInspectorPreference, handleForkSession, openSummaryNewForTurn, openChanges, openGitDelivery, openFiles, openOutline, openSideChat]);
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
    if (dockItems.length > 0) {
      const firstId = pendingRequest(dockItems[0]) ?? dockItems[0].id;
      setDockFocus((current) => ({ requestId: firstId, nonce: current.nonce + 1 }));
      const dock = bodyRef.current?.querySelector<HTMLElement>('[data-acp-ask-dock]');
      if (dock && dock.dataset.acpAskDock === 'minimized') {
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
    if (waitingApprovals.length > 0) {
      locatePending();
      return true;
    }
    return false;
  };

  async function run(key: string, action: () => Promise<void>) {
    if (pendingRef.current && !(key === 'forceStop' && pendingRef.current === 'stop')) return;
    pendingRef.current = key;
    setPending(key);
    setError('');
    try {
      await action();
    } catch (value) {
      if (pendingRef.current === key) setError(String((value as { message?: string })?.message ?? value));
    } finally {
      if (pendingRef.current === key) {
        pendingRef.current = '';
        setPending('');
      }
    }
  }

  async function answerDockedPermission(requestId: string, optionId: string | null) {
    if (pendingRef.current) throw new Error('busy');
    pendingRef.current = requestId;
    setPending(requestId);
    setError('');
    try {
      await onAnswer(requestId, optionId);
    } catch (value) {
      setError(String((value as { message?: string })?.message ?? value));
      throw value;
    } finally {
      pendingRef.current = '';
      setPending('');
    }
  }

  /** "Always allow this kind of action": saves the request's rule and allows it once. */
  async function allowDockedAlways(requestId: string) {
    if (pendingRef.current) throw new Error('busy');
    pendingRef.current = requestId;
    setPending(requestId);
    setError('');
    try {
      await onAddPermissionRule(requestId);
    } catch (value) {
      setError(t('sessions.acpPermissionRuleFailed', { reason: String((value as { message?: string })?.message ?? value) }));
      throw value;
    } finally {
      pendingRef.current = '';
      setPending('');
    }
  }

  async function answerDockedAccess(accessId: string, decision: AccessAnswer) {
    if (pendingRef.current) throw new Error('busy');
    pendingRef.current = accessId;
    setPending(accessId);
    setError('');
    try {
      await onAnswerAccess(accessId, decision);
    } catch (value) {
      setError(String((value as { message?: string })?.message ?? value));
      throw value;
    } finally {
      pendingRef.current = '';
      setPending('');
    }
  }

  const focusActionDock = useCallback((requestId: string) => {
    setDockFocus((current) => ({ requestId, nonce: current.nonce + 1 }));
  }, []);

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
    setDiffState({
      scope: segmentId ? 'turn' : 'all',
      segmentId: segmentId ?? null,
      files,
      activePath,
    });
  }, []);

  const handleOpenOverviewFromDiff = useCallback(() => {
    setDiffState(null);
    setInspectorPreference(true);
  }, [setInspectorPreference]);

  const handleCloseInspector = useCallback(() => {
    setDiffState(null);
    setInspectorPreference(false);
  }, [setInspectorPreference]);

  const locateFromInspector = useCallback((itemId: string) => {
    if (inspectorLayout === 'overlay') {
      setDiffState(null);
      setInspectorPreference(false);
    }
    timelineRef.current?.scrollToItem(itemId);
  }, [inspectorLayout, setInspectorPreference]);

  const locateTurnFromInspector = useCallback((itemId: string) => {
    if (inspectorLayout === 'overlay') {
      setDiffState(null);
      setInspectorPreference(false);
    }
    scrollToTurn(itemId);
  }, [inspectorLayout, setInspectorPreference, scrollToTurn]);
  const outlineShowing = inspectorEffectiveOpen && !inspectorShowingDiff && inspectorView === 'outline';

  const endedDraft = !live ? (composerRef.current?.draftText() || readAcpDraft(snapshot.id)) : '';
  // Prefer native protocol `session/compact` when declared; fall back to `/compact` slash prompt.
  const supportsNativeCompact = Boolean(snapshot.agent.sessionCapabilities?.compact);
  const canCompact = supportsNativeCompact || hasCompactCommand(snapshot.commands);
  const compactContext = useCallback(() => {
    setError('');
    if (snapshotRef.current.agent.sessionCapabilities?.compact) {
      const invoke = bridge.current.compact
        ? () => bridge.current.compact!(sessionId)
        : () => acp.compact(sessionId);
      void run('compact', invoke);
      return;
    }
    void composerRef.current?.submitPlainText?.('/compact').catch((value: unknown) => {
      setError(String((value as { message?: string })?.message ?? value));
    });
  }, [bridge, sessionId]);
  const summaryFromNotice = useCallback(() => openSummaryNewForTurn(null), [openSummaryNewForTurn]);

  const showStatusBar = Boolean(
    (!hideRunStatus && live && (compacting || (snapshot.state !== 'ready' && snapshot.state !== 'starting' && snapshot.state !== 'auth_required')))
    || (!dockedApprovals && waitingApprovals.length > 0 && offscreenApprovals.length > 0)
    || error
    || resumeKey,
  );

  return <AcpSessionContext.Provider value={snapshot.id}><AcpToolContext.Provider value={snapshot.toolId}><ViewMemoryEpochContext.Provider value={detailView.epoch}><AcpDetailContext.Provider value={detailView.detail}><AcpRewindContext.Provider value={rewindContext}><div className={workbenchStyles.terminalInstance} hidden={!viewActive} style={placement} data-pane-session={snapshot.id} data-acp="true" data-focused={(active && focused) || undefined} data-running={live || undefined}>
    {header}
    <div
      ref={bodyRef}
      className={styles.acpBody}
      data-acp-body={snapshot.id}
      data-acp-detail={detailView.detail ? '' : undefined}
      data-inspector-open={inspectorEffectiveOpen ? '' : undefined}
      data-diff-open={inspectorShowingDiff ? '' : undefined}
      data-drop-active={showDropOverlay || undefined}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return;
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          if (isEditableTarget(event.target)) return;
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
        <span className={acpStyles.srOnly} data-acp-state={snapshot.state} role="status">{t(acpStateKey(snapshot.state))}</span>
        {active && focused && reference?.target === snapshot.id && <HistoryReference sources={reference.sources}
          onClose={() => { setReference(null); composerRef.current?.focus(); }}
          onInsert={text => {
            if (live && store.get(snapshot.id)) reference.insert(text);
            setReference(null);
          }} />}
        <ActivitySummary key={snapshot.id} active={viewActive} snapshot={snapshot}
          onReview={() => openChanges({ preferDiff: true })}
          onGit={snapshot.directory && !snapshot.hasSshOwner && snapshot.transport?.target !== 'endpoint'
            ? () => openGitDelivery() : undefined}
          onVerify={snapshot.state === 'ready' ? () => insertDiffComments(i18n.language.startsWith('zh')
            ? '请针对本轮修改执行相关测试，列出实际命令、结果与未验证项。不要提交或推送。'
            : 'Run relevant checks for this turn. Report commands, outcomes and gaps. Do not commit or push.') : undefined}
          onLocate={id => timelineRef.current?.scrollToItem(id, { focus: false })} />
        {timelineVisited && <AcpTimeline
          ref={timelineRef}
          onActivity={setActivity}
          onPendingVisibility={setVisiblePending}
          snapshot={snapshot}
          toolName={toolName}
          active={viewActive}
          busyKey={pending}
          dockedAskUser={dockedApprovals}
          dockedApprovals={dockedApprovals}
          onFocusActionDock={focusActionDock}
          onAnswer={(requestId, optionId) => void run(requestId, () => onAnswer(requestId, optionId))}
          onAnswerAccess={(accessId, decision) => void run(accessId, () => onAnswerAccess(accessId, decision))}
          onKillTerminal={onKillTerminal}
          onCancelWorkItem={onCancelWorkItem}
          onOpenPath={onOpenPath}
          onOpenExternal={openExternal}
          resolveImage={resolveMarkdownImage}
          onOpenDiff={openDiff}
          onRespondElicitation={onRespondElicitation}
          onRespondUrlElicitation={onRespondUrlElicitation}
          onOpenUrlElicitation={onOpenUrlElicitation}
          onLoadSubagentHistory={onLoadSubagentHistory}
          onReuseMessage={canSend ? (text) => composerRef.current?.fillDraft(text) : undefined}
          onOpenSideChat={live && !login ? openSideChat : undefined}
          onBranchMessage={handleBranchFromMessage}
          branchDisabled={branchDisabled}
          branchTitle={branchTitle}
          onEditResendMessage={canProtocolForkNow ? handleEditResendStart : undefined}
          editResendTitle={editResendTitle}
          editingMessage={editing}
          onEditResendSubmit={handleEditResendSubmit}
          onEditResendCancel={handleEditResendCancel}
          onRegenerateTurn={canSend && !turnBusy && canProtocolForkNow ? handleRegenerateTurn : undefined}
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
          findRevealRevision={searchState.revision}
          jumpDock={floatDock}
          trackActiveTurn={outlineShowing}
          onActiveTurnChange={setActiveTurnId}
        />}
        {timelineVisited && <div ref={setFloatDock} className={styles.floatDock} data-acp-float-dock="" />}

        {/* 3-Layer Zero-Collision Bottom Dock */}
        <div className={styles.bottomDock} data-acp-bottom-dock="">
          {/* Layer 1: High-focus blocking & recovery cards (permissions 1/2/3, access, elicitation, auth, reconnect, ended) */}
          {needsEndpointResume && <div className={styles.acpEndpointResumeBanner} data-acp-endpoint-resume-banner="" role="status">
            <span className={styles.acpEndpointResumeCopy}>
              <Icon name="clock" size={13} />
              <span>{t('sessions.acpEndpointReconnectedBanner')}</span>
            </span>
            <div className={styles.acpEndpointResumeActions}>
              <button
                type="button"
                className={styles.acpEndpointResumeBtn}
                data-acp-banner-resume-history=""
                disabled={!!pending || turnBusy}
                onClick={() => void run('resumeHistory', onResumeHistory)}
              >
                <Icon name="clock" size={12} />
                <span>{pending === 'resumeHistory' ? t('sessions.acpEndpointResuming') : t('sessions.acpResumeHistory')}</span>
              </button>
              <button
                type="button"
                className={styles.acpResumeDismiss}
                aria-label={t('sessions.acpResumeDismiss')}
                title={t('sessions.acpResumeDismiss')}
                onClick={() => setDismissedResumeGen(endpointGeneration)}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          </div>}
          {live && login && <AcpAuthPanel snapshot={snapshot} toolName={toolName} onAuthenticate={onAuthenticate} onLoginTerminal={onLoginTerminal}
            onPreviewTerminalLogin={onPreviewTerminalLogin} onLogout={onLogout} />}
          {live && !login && <AcpActionDock
            snapshot={snapshot}
            toolName={toolName}
            active={active && focused}
            busyKey={pending}
            dockApprovals={dockedApprovals}
            onAnswerPermission={answerDockedPermission}
            onAllowAlways={allowDockedAlways}
            onAnswerAccess={answerDockedAccess}
            onRespondElicitation={onRespondElicitation}
            onRespondUrlElicitation={onRespondUrlElicitation}
            onOpenUrlElicitation={onOpenUrlElicitation}
            onLocateContext={(itemId) => timelineRef.current?.scrollToItem(itemId, { focus: false })}
            focusRequestId={dockFocus.requestId}
            focusNonce={dockFocus.nonce}
          />}
          {!live && <>
            <AcpUnsentQueue queue={queueOf(snapshot)} />
            <AcpEndedBar
              snapshot={snapshot}
              reattaching={reattaching}
              busy={!!pending}
              draft={endedDraft}
              onResume={snapshot.hasSshOwner && snapshot.nativeSessionId
                ? onReattachRemote
                : resumableId ? () => onResumeNative(resumableId) : undefined}
              onNewConversation={onNewConversation}
              onOpenTerminal={onOpenTerminal ?? onLoginTerminal}
              onReconnect={snapshot.transport?.target === 'endpoint' ? onReconnect : undefined}
              onResumeHistory={snapshot.transport?.target === 'endpoint' ? onResumeHistory : undefined}
              onExportMarkdown={(snapshot.timeline?.length ?? 0) > 0 ? () => setExportOpen(true) : undefined}
              onOpenDiagnostics={() => setDiagnosticsOpen(true)}
            />
          </>}

          {/* Layer 2: Single calm conditional status / error / changed-files bar */}
          {showStatusBar && <div className={styles.statusLayer} data-acp-status-layer="">
            <div className={acpStyles.statusDock} data-acp-dock="">
              {!hideRunStatus && <AcpRunStatus snapshot={snapshot} toolName={toolName} activity={activity} active={viewActive} />}
              {resumeKey && <AcpResumeHint key={`${snapshot.resume}:${resumeKey}`} resume={snapshot.resume} resumeKey={resumeKey} mark={snapshot.timeline.length} busy={turnBusy} />}
              {error && <p className={styles.acpError} role="alert">
                <span>{error}</span>
                <button type="button" className={styles.acpResumeDismiss} aria-label={t('sessions.acpNoticeDismiss')} onClick={() => setError('')}>
                  <Icon name="close" size={11} />
                </button>
              </p>}
              <div className={styles.statusDockPills} data-acp-dock-pills="">
                {/* Changed files are said once, inline in the turn's process row (D13). */}
                <AcpPendingBar count={dockedApprovals ? 0 : waitingApprovals.length} offscreen={dockedApprovals ? 0 : offscreenApprovals.length} onLocate={locatePending} />
              </div>
            </div>
          </div>}

          {/* Layer 3: Sleek floating AcpComposer (stays mounted while hidden so drafts survive login/end) */}
          <AcpAutoApproveContext.Provider value={autoApproveControl}>
            <AcpComposer
              ref={composerRef}
              hidden={login || !live}
              active={active}
              snapshot={snapshot}
              toolName={toolName}
              live={live}
              turnBusy={turnBusy}
              busy={!!pending}
              stopPending={pending === 'stop'}
              canSend={canSend}
              promptContext={promptContext}
              workspaces={workspaces}
              dragActive={showDropOverlay}
              onSend={async (text, attachments) => {
                timelineRef.current?.jumpToLatest();
                await onSend(text, attachments);
              }}
              onImmediateSend={() => {
                timelineRef.current?.jumpToLatest();
              }}
              onStop={() => void run('stop', onStop)}
              onForceStop={() => void run('forceStop', onForceStop)}
              onHistoryReference={snapshot.transport?.target === 'endpoint' || snapshot.connection?.target === 'endpoint'
                ? undefined : insert => {
                  // Read only the already-loaded history of the same project or exact folder.
                  // Never load a native transcript or reach into another host for a mention.
                  const sources: AcpSessionSnapshot[] = [];
                  for (const id of store.summaries().keys()) {
                    const other = store.get(id)?.snapshot;
                    if (!other || id === snapshot.id || !other.timeline.length) continue;
                    if (other.transport?.target === 'endpoint' || other.connection?.target === 'endpoint') continue;
                    if (other.hasSshOwner !== snapshot.hasSshOwner || other.projectId !== snapshot.projectId) continue;
                    if (snapshot.hasSshOwner && !snapshot.projectId?.startsWith('remote:')) continue;
                    if (!snapshot.projectId && (!snapshot.directory || snapshot.directory !== other.directory)) continue;
                    sources.push(other);
                  }
                  setReference({ target: snapshot.id, sources, insert });
                }}
              onListFiles={onListFiles}
              onReadImage={onReadImage}
              onWithdrawAccess={(requestId) => onAnswerAccess(requestId, 'deny')}
              onSetMode={onSetMode}
              onSetConfig={onSetConfig}
              worktreeChanges={worktreeChanges}
              onLoadWorktreeDiff={loadWorktreeFileDiff}
              onRefreshWorktreeChanges={refreshWorktreeChanges}
              canCompact={canCompact}
              onCompact={compactContext}
              onSummary={summaryFromNotice}
              onOpenLibrary={bridge.current.openLibrary}
            />
          </AcpAutoApproveContext.Provider>
        </div>
      </div>
      <AcpDiffCommentsContext.Provider value={diffCommentsValue}><AcpInspector
        snapshot={snapshot}
        live={live}
        open={inspectorEffectiveOpen}
        layout={inspectorLayout}
        diffState={diffState}
        onDiffStateChange={setDiffState}
        onOpenOverview={handleOpenOverviewFromDiff}
        onClose={handleCloseInspector}
        onLocateItem={locateFromInspector}
        onOpenPath={onOpenPath}
        onOpenTwiglane={onOpenTwiglane}
        onOpenCompanionTerminal={onOpenCompanionTerminal}
        onOpenInIde={onOpenInIde}
        onDockedWidthChange={setInspectorDockedWidth}
        worktreeChanges={worktreeChanges}
        worktreeLoading={worktreeLoading}
        worktreeError={worktreeError}
        onRefreshWorktree={nativeAvailable ? handleInspectorRefreshWorktree : undefined}
        worktreeFileDiffs={worktreeFileDiffs}
        worktreeDiffLoadingPath={worktreeDiffLoadingPath}
        worktreeDiffError={worktreeDiffError}
        onLoadWorktreeFileDiff={nativeAvailable ? (path) => { void loadWorktreeFileDiff(path).catch(() => {}); } : undefined}
        checkpoints={checkpoints}
        onPreviewRevert={handlePreviewRevert}
        onRevertCheckpoint={handleRevertCheckpoint}
        onReviewFileDiff={nativeAvailable ? handleReviewFileDiff : undefined}
        onRevertHunk={nativeAvailable ? handleRevertHunk : undefined}
        reviewRevision={reviewRevision}
        view={inspectorView}
        onViewChange={setInspectorView}
        activeTurnId={activeTurnId}
        onLocateTurn={locateTurnFromInspector}
        onInsertFileReference={insertFileReference}
        onAskAgentPrompt={live ? askAgentFromDelivery : undefined}
        latestAgentReply={latestAgentReply}
        followToggleNonce={followToggleNonce}
        gitDeliveryRequest={gitDeliveryRequest}
      /></AcpDiffCommentsContext.Provider>
      {sideChatOpen && <AcpSideChatDrawer
        open={sideChatOpen}
        parentSnapshot={snapshot}
        store={store}
        sideSessionId={sideChatSessionId}
        context={sideChatContext}
        onLaunchSideChat={handleLaunchSideChat}
        onSendFollowUp={(sideId, text) => bridge.current.send(sideId, text, [])}
        onStopSideChat={(sideId) => bridge.current.stop(sideId)}
        onPromoteToSession={handlePromoteSideChat}
        onClose={handleCloseSideChat}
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
    {historyOpen && createPortal(<AcpHistoryDialog open={historyOpen} snapshot={snapshot} toolName={toolName} openNativeIds={openNativeIds} onClose={() => { setHistoryOpen(false); void onCancelHistory?.(); }} onList={onNativeSessions} onDelete={onDeleteNativeSession} onResume={onResumeNative} onNewConversation={onNewConversation} onFork={supportsFork ? (sourceNativeId) => handleForkSession(sourceNativeId, null) : undefined} onNewWithSummary={(summaryPrompt) => handleNewWithSummary(summaryPrompt)} />, document.body)}
    {rewindMessage && <AcpRewindDialog
      key={rewindMessage.id}
      prompt={visibleMessageText(rewindMessage)}
      directory={snapshot.directory}
      options={rewindChoices}
      loadPreview={loadRewindPreview}
      onConfirm={confirmRewind}
      onUndo={undoRevert}
      onLeaveUndo={leaveRewindUndo}
      onClose={closeRewind}
    />}
    {exportOpen && createPortal(<AcpExportDialog open={exportOpen} snapshot={snapshot} toolName={toolName} branch={worktreeChanges?.branch ?? null} onClose={() => setExportOpen(false)} onExportFile={onExportMarkdownFile} />, document.body)}
  </div></AcpRewindContext.Provider></AcpDetailContext.Provider></ViewMemoryEpochContext.Provider></AcpToolContext.Provider></AcpSessionContext.Provider>;
});

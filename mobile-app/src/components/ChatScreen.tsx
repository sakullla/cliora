import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { resolveRetryDegradation, type AcpRetryTarget } from '@cliora/features/sessions/acp/acpSummary';
import { visibleMessageText } from '@cliora/features/sessions/acp/acpView';
import { promptHistory, type AcpSetting } from '@cliora/features/sessions/acp/composerModel';
import { clearDiffComments } from '@cliora/features/sessions/acp/diffCommentsModel';
import { extractTurnOutline, type TurnOutlineItem } from '@cliora/features/sessions/acp/turnOutlineModel';
import { acpIsLive, acpTurnActive } from '@cliora/features/sessions/acpSession';
import { runningAlternative, turnAction, type TurnAction } from '@cliora/lib/acpSendPolicy';
import type { AcpMessage } from '@cliora/types/acp';
import { useStickyScroll } from '../hooks/useStickyScroll';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { triggerHaptic } from '../lib/haptics';
import { attachmentErrorCode, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  notificationPreferencesRevision,
  sessionMuted,
  setSessionMuted,
  subscribeNotificationPreferences,
} from '../lib/notificationPreferences';
import type { AcpHistoryPagination } from '../lib/mobileSessionStore';
import { collectPendingEntries, requestMarks } from '../models/approvalModel';
import {
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  latestReply,
  summarizeContextUsage,
  unreadReplies,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
  type ReadingAnchor,
} from '../models/companionModels';
import { checkSubmission, composerDraft, sendRejected } from '../models/composerDraft';
import { admitFiles, refusedFiles, removeFile, retryFile, startUploads, type DraftFileStore } from '../models/draftFiles';
import { holdRows, quoteText } from '../models/quoteText';
import { formatListTime, type HomeRow, type NextPendingTarget } from '../models/homeModel';
import { appendDraftReference } from '../models/workspaceFilesModel';
import type {
  AcpSessionSnapshot,
  ConnectionStatus,
  RemoteAcpAttachment,
  SecretApprovalReadonlyNotice,
} from '../types/companion';
import { ApprovalDock } from './ApprovalDock';
import { BottomSheet } from './BottomSheet';
import { ChangesScreen } from './ChangesScreen';
import { clearSessionNoteDrafts } from './changes/useNoteDraft';
import { ChatComposer, MAX_RECENT_MESSAGES } from './ChatComposer';
import { copyTextToClipboard } from './clipboard';
import { buildChatSegments, ChatTimeline } from './ChatTimeline';
import { WorkspaceFilesScreen } from './files/WorkspaceFilesScreen';
import { BackgroundLine } from './chat/BackgroundLine';
import { DeliveryCheck, type DeliveryResult } from './chat/DeliveryCheck';
import type { MediaPreviewPayload } from './chat/LazyMediaImage';
import { MediaLightbox } from './chat/MediaLightbox';
import { PlanLine, PlanSheet } from './chat/PlanLine';
import { QueueSheet, type QueueActions } from './chat/QueueSheet';
import { RunStatusLine } from './chat/RunStatusLine';
import { SearchBar } from './ui/SearchBar';
import { SessionMenu } from './chat/SessionMenu';
import { StepDetail, type InspectedStep } from './chat/StepDetail';
import { TurnOutlineSheet } from './chat/TurnOutlineSheet';
import { segmentKey, segmentSearchText } from './chat/timelineText';
import { SelectionBar } from './chat/SelectionBar';
import { useSelectionActions, useTextSelection, type TextSelection } from './chat/useTextSelection';
import { IconArrowDown, IconChevronDown, IconMoreHorizontal } from './Icons';
import { ToolIcon } from './ToolIcon';
import { Button, IconButton, PageHeader } from './ui';
import bars from './chat/Bars.module.css';
import styles from './ChatScreen.module.css';

export type ChatChangesSlotProps = {
  sessionId: string;
  hostId: string | null;
  refreshToken: number;
  directory: string;
  capabilities: CapabilitySet;
  embedded: boolean;
  expandedWide: boolean;
  /** Only beside the chat. */
  onToggleExpandWide?: () => void;
  onOpenFiles?: () => void;
  onInsertReviewDraft: (text: string) => void;
  onRewindComplete: () => Promise<void>;
  onBack: () => void;
  onToast: (msg: string) => void;
};

type ChatScreenProps = {
  sessionTitle: string | null;
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  connectionStatus: ConnectionStatus;
  secretNotices: readonly SecretApprovalReadonlyNotice[];
  capabilities: CapabilitySet;
  adapterCatalog?: AdapterCatalogLookupInput;
  diffBadgeCount: number;
  worktreeRefreshToken: number;
  historyPagination?: AcpHistoryPagination;
  readingPositions: Map<string, number>;
  readingAnchors: Map<string, ReadingAnchor>;
  /** The computers on which the reader left Changes beside the conversation in this app run. */
  splitChangesHosts: Set<string>;
  wideSplit?: boolean;
  /** Next actionable pending session across the active or other connected computers (R5). */
  nextPending?: NextPendingTarget | null;
  onOpenNextPending?: (row: HomeRow) => void;
  /** Timestamp (ms) of local offline read-only cache backing this view, or null when live. */
  offlineCacheAt?: number | null;
  /** The computer takes files from this phone. False for an older one and until it answered. */
  fileUpload?: boolean;
  /** The end of the conversation is in view. */
  onReachLatest?: () => void;
  renderChanges?: (props: ChatChangesSlotProps) => React.ReactNode;
  onLoadEarlierHistory: (sessionId: string) => Promise<boolean>;
  onRefreshSnapshot: (sessionId: string, requireFresh?: boolean) => Promise<AcpSessionSnapshot | null>;
  onApplySnapshot: (snapshot: AcpSessionSnapshot) => void;
  onSessionForked?: (snapshot: AcpSessionSnapshot) => void;
  onSessionClosed: (sessionId: string) => void;
  onRetryConnect: () => void;
  onBack: () => void;
  onToast: (message: string) => void;
};

/** The most that the actions for selected text can cover. */
const SELECTION_BAR_ROOM_PX = 72;

type ActiveSheet = null | 'menu' | 'queue' | 'plan' | 'outline';

type ChangesPane = { open: boolean; expanded: boolean };

/**
 * Every conversation of every host has a page of its own: nothing that is open, typed or on its way in one can
 * reach another. What has to survive (draft, pictures, answers, reading place) is kept by host and session.
 */
export function ChatScreen(props: ChatScreenProps) {
  const { hostId, snapshot } = props;
  const shownHost = useRef<string | null | undefined>(hostId);
  useLayoutEffect(() => {
    shownHost.current = hostId;
    return () => {
      shownHost.current = undefined;
    };
  }, [hostId]);
  // The changes beside a wide conversation are a part of the layout and stay for the next one.
  const changesPane = useRef<ChangesPane>({ open: props.splitChangesHosts.has(hostId || 'default'), expanded: false });
  return (
    <Conversation
      key={`${hostId || 'default'}\0${snapshot.id}`}
      {...props}
      shownHost={shownHost}
      changesPane={changesPane}
    />
  );
}

/** A conversation: title, what was said, and one place at the bottom to answer or to write. */
function Conversation({
  hostId,
  snapshot,
  sessionTitle,
  connectionStatus,
  secretNotices,
  capabilities,
  adapterCatalog,
  diffBadgeCount,
  worktreeRefreshToken,
  historyPagination,
  readingPositions,
  readingAnchors,
  splitChangesHosts,
  wideSplit = false,
  nextPending = null,
  onOpenNextPending,
  offlineCacheAt = null,
  fileUpload = false,
  onReachLatest,
  renderChanges,
  onLoadEarlierHistory,
  onRefreshSnapshot,
  onApplySnapshot,
  onSessionForked,
  onSessionClosed,
  onRetryConnect,
  onBack,
  onToast: showToast,
  shownHost,
  changesPane,
}: ChatScreenProps & {
  /** The host the app shows now, which can be another one when an answer arrives. */
  shownHost: React.RefObject<string | null | undefined>;
  changesPane: React.RefObject<ChangesPane>;
}) {
  const { t, locale } = useMobileI18n();
  const errorText = useErrorText();
  const hostKey = hostId || 'default';
  const readingKey = `${hostKey}\0${snapshot.id}`;
  const live = acpIsLive(snapshot);
  const turnActive = acpTurnActive(snapshot) || snapshot.state === 'waiting_permission';

  const toolName = formatToolDisplayName(snapshot.toolId, adapterCatalog) || snapshot.toolId;
  const project = extractDirectoryBasename(snapshot.directory, formatShortSessionId(snapshot.id) || snapshot.id);
  const title = sessionTitle || toolName;

  // A message that comes after this page was left names the conversation it belongs to.
  const shownRef = useRef(true);
  const titleRef = useRef(title);
  titleRef.current = title;
  useEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
    };
  }, []);
  const onToast = useCallback((message: string) => {
    showToast(shownRef.current ? message : `${titleRef.current} · ${message}`);
  }, [showToast]);

  const [changesOpen, setChangesOpen] = useState(wideSplit && changesPane.current.open);
  const [changesExpanded, setChangesExpanded] = useState(wideSplit && changesPane.current.expanded);
  const [filesOpen, setFilesOpen] = useState(false);
  useLayoutEffect(() => {
    changesPane.current = { open: changesOpen, expanded: changesExpanded };
    // Keep the reading width on return from Home. A narrow overlay or full-screen expansion is transient.
    if (!wideSplit) return;
    if (changesOpen) splitChangesHosts.add(hostKey);
    else splitChangesHosts.delete(hostKey);
  }, [changesPane, changesOpen, changesExpanded, hostKey, splitChangesHosts, wideSplit]);
  const changesBtnRef = useRef<HTMLButtonElement | null>(null);
  const changesTriggerRef = useRef<HTMLElement | null>(null);
  const splitChangesRef = useRef<HTMLElement | null>(null);
  const pendingChangesFocusRestoreRef = useRef(false);
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>(null);
  const [inspectedStep, setInspectedStep] = useState<InspectedStep | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [previewMedia, setPreviewMedia] = useState<MediaPreviewPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const mutable = { id: snapshot.id, nativeId: snapshot.nativeSessionId };
  useSyncExternalStore(subscribeNotificationPreferences, notificationPreferencesRevision);
  const overlayOpen = activeSheet !== null || inspectedStep !== null || previewMedia !== null;

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchAnchor, setSearchAnchor] = useState<string | null>(null);
  const [searchToken, setSearchToken] = useState(0);
  const [jumpTarget, setJumpTarget] = useState<{ index: number; token: number } | null>(null);
  const selection = useTextSelection();
  const selectionActions = useSelectionActions(selection);

  const draftStore = composerDraft(hostKey, snapshot.id);
  const draft = useSyncExternalStore(draftStore.subscribe, draftStore.read);
  const [sending, setSending] = useState(false);
  const [checkingDelivery, setCheckingDelivery] = useState(false);
  const [deliveryResult, setDeliveryResult] = useState<DeliveryResult>(null);
  const [stoppingSince, setStoppingSince] = useState<number | null>(null);
  const [contextHintDismissed, setContextHintDismissed] = useState(false);
  const contextUsage = useMemo(() => summarizeContextUsage(snapshot.info?.usage), [snapshot.info?.usage]);
  const contextVeryHigh = Boolean(contextUsage && contextUsage.percent >= 80);
  useEffect(() => {
    if (!contextVeryHigh) setContextHintDismissed(false);
  }, [contextVeryHigh]);

  /* ---------- Open requests take the place of the message box ---------- */

  const marks = requestMarks(hostKey, snapshot.id);
  const marked = useSyncExternalStore(marks.subscribe, marks.read);
  const { entries, missing } = useMemo(
    () => (live ? collectPendingEntries(snapshot, marked) : { entries: [], missing: 0 }),
    [live, snapshot, marked],
  );
  useLayoutEffect(() => marks.keepOpen(snapshot.pending ?? []), [marks, snapshot.pending]);
  const asked = entries.length > 0;
  const [wasAsked, setWasAsked] = useState(asked);
  const [writing, setWriting] = useState<'no' | 'typing' | 'asked'>('no');
  const dictatingRef = useRef(false);
  if (asked !== wasAsked) {
    setWasAsked(asked);
    // A request that arrives in the middle of a sentence waits as one line; it must not land under the thumbs.
    const typing = dictatingRef.current
      || (document.activeElement?.getAttribute('data-testid') === 'chat-composer-input' && draft.text.trim() !== '');
    setWriting(asked && typing ? 'typing' : 'no');
  }

  useEffect(() => {
    if (!draft.submission) setDeliveryResult(null);
  }, [draft.submission]);

  useEffect(() => {
    setStoppingSince((since) => (snapshot.state === 'stopping' ? since ?? Date.now() : null));
  }, [snapshot.state]);

  /* ---------- Back ---------- */

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchAnchor(null);
    setSearchQuery('');
  }, []);

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    searchOpen && !overlayOpen,
    () => {
      closeSearch();
      return true;
    },
    { id: `chat-search-${snapshot.id}` },
  );
  useBackHandler(
    BACK_PRIORITY.SESSION,
    (!changesOpen || wideSplit) && (!filesOpen || wideSplit) && !overlayOpen && !searchOpen,
    () => {
      onBack();
      return true;
    },
    { swipeBack: true, id: `chat-${snapshot.id}` },
  );

  /* ---------- Rows and search ---------- */

  const heldKeys = selection?.area === 'timeline' ? selection.keys : null;
  const built = useMemo(() => buildChatSegments(snapshot), [snapshot]);
  const shownSegments = useRef(built);
  // New content waits in the rows in which text is selected, and arrives there as soon as the selection ends.
  const segments = useMemo(
    () => (heldKeys ? holdRows(shownSegments.current, built, heldKeys, segmentKey) : built),
    [built, heldKeys],
  );
  useLayoutEffect(() => {
    shownSegments.current = segments;
  });
  const [readingTurn, setReadingTurn] = useState<string | null>(null);
  const hasTurns = snapshot.timeline.some(item => item.kind === 'message' && item.role === 'user' && !item.subagent);
  // Change stats scan the whole conversation, so compute them only while a menu needs them.
  const turns = useMemo(() => activeSheet === 'menu' || activeSheet === 'outline' ? extractTurnOutline(snapshot) : [],
    [activeSheet, snapshot]);
  const jumpToTurn = useCallback((turn: TurnOutlineItem) => {
    const index = segments.findIndex((seg) => seg.kind === 'item' && seg.item.id === turn.itemId);
    setActiveSheet(null);
    if (index >= 0) {
      setJumpTarget((prev) => ({ index, token: (prev?.token ?? 0) + 1 }));
    }
  }, [segments]);
  const searchMatches = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return [];
    return segments.flatMap((segment, index) =>
      segmentSearchText(segment, snapshot.directory, t).toLowerCase().includes(query) ? [index] : []);
  }, [segments, snapshot.directory, searchQuery, t]);
  // Match by stable message or process id. Streaming and older pages may add hits on either side.
  const searchCursor = searchAnchor
    ? Math.max(0, searchMatches.findIndex(i => segmentKey(segments[i]) === searchAnchor)) : 0;
  const activeMatch = searchOpen ? searchMatches[searchCursor] ?? null : null;
  const activeId = activeMatch == null ? null : segmentKey(segments[activeMatch]);
  useLayoutEffect(() => {
    if (activeId && activeId !== searchAnchor) setSearchAnchor(activeId);
  }, [activeId, searchAnchor]);

  const stepSearch = (delta: 1 | -1) => {
    if (searchMatches.length === 0) return;
    const next = (searchCursor + delta + searchMatches.length) % searchMatches.length;
    setSearchAnchor(segmentKey(segments[searchMatches[next]]));
    setSearchToken(count => count + 1);
  };

  /* ---------- Changes & project files beside or over the conversation ---------- */

  const narrowFilesOverlay = filesOpen && !wideSplit;
  const wideFilesVisible = wideSplit && filesOpen;
  const narrowChangesOverlay = changesOpen && !filesOpen && !wideSplit;
  const wideChangesVisible = wideSplit && changesOpen && !filesOpen;
  const chatPaneHidden = narrowFilesOverlay || narrowChangesOverlay || (wideChangesVisible && changesExpanded);
  const chatPaneHiddenRef = useRef(chatPaneHidden);
  chatPaneHiddenRef.current = chatPaneHidden;

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    wideChangesVisible && !overlayOpen && !searchOpen,
    () => {
      if (changesExpanded) {
        setChangesExpanded(false);
        return true;
      }
      pendingChangesFocusRestoreRef.current = true;
      setChangesOpen(false);
      setChangesExpanded(false);
      return true;
    },
    { swipeBack: false, id: `chat-split-changes-${snapshot.id}` },
  );

  useEffect(() => {
    if (!wideChangesVisible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented) return;
      if (event.isComposing || (event as { keyCode?: number }).keyCode === 229) return;
      if (overlayOpen || searchOpen) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      if (changesExpanded) {
        setChangesExpanded(false);
        requestAnimationFrame(() => {
          splitChangesRef.current?.querySelector('button')?.focus({ preventScroll: true });
        });
      } else {
        pendingChangesFocusRestoreRef.current = true;
        setChangesOpen(false);
        setChangesExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [wideChangesVisible, changesExpanded, overlayOpen, searchOpen]);

  useEffect(() => {
    if (!wideFilesVisible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented) return;
      if (event.isComposing || (event as { keyCode?: number }).keyCode === 229) return;
      if (overlayOpen || searchOpen) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setFilesOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [wideFilesVisible, overlayOpen, searchOpen]);

  useEffect(() => {
    if (changesOpen || !pendingChangesFocusRestoreRef.current) return;
    pendingChangesFocusRestoreRef.current = false;
    const focusTarget = () => {
      const target =
        changesTriggerRef.current && changesTriggerRef.current.isConnected
          ? changesTriggerRef.current
          : changesBtnRef.current;
      if (target && target.isConnected) {
        target.focus({ preventScroll: true });
        return document.activeElement === target;
      }
      return true;
    };
    if (focusTarget()) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      if (!focusTarget()) {
        raf2 = requestAnimationFrame(() => {
          focusTarget();
        });
      }
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [changesOpen]);

  /* ---------- Reading place ---------- */

  const lastItem = snapshot.timeline?.at(-1);
  const contentVersion = `${snapshot.seq}:${snapshot.timeline?.length ?? 0}:${lastItem?.kind === 'message' ? lastItem.text.length : 0}`;
  const [firstPlace] = useState(() => readingPositions.get(readingKey) ?? null);
  const { scrollRef, pinnedToBottom, scrollToBottom, keepPlaceForOlder, holdPlace } = useStickyScroll({
    sessionId: snapshot.id,
    contentVersion,
    headKey: segmentKey(segments[0]),
    frozen: searchOpen || selection !== null,
    initialScrollTop: firstPlace,
    onScrollPositionChange: (top) => {
      if (!chatPaneHiddenRef.current) readingPositions.set(readingKey, top);
    },
  });

  function openOutline() {
    const host = scrollRef.current;
    let last = segments.length - 1;
    if (host && !pinnedToBottom) {
      const top = host.getBoundingClientRect().top;
      const row = [...host.querySelectorAll<HTMLElement>('[data-segment-index]')]
        .find(node => node.getBoundingClientRect().bottom > top);
      if (row) last = Number(row.dataset.segmentIndex);
    }
    let currentId: string | null = null;
    for (let i = last; i >= 0; i -= 1) {
      const segment = segments[i];
      if (segment?.kind === 'item' && segment.item.kind === 'message' && segment.item.role === 'user' && !segment.item.subagent) {
        currentId = segment.item.id;
        break;
      }
    }
    setReadingTurn(currentId);
    setActiveSheet('outline');
  }

  // The conversation stays mounted below the changes and comes back at the same place.
  const wasHiddenRef = useRef(false);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (chatPaneHidden) {
      if (!wasHiddenRef.current && el) readingPositions.set(readingKey, el.scrollTop);
      wasHiddenRef.current = true;
      return;
    }
    if (!wasHiddenRef.current) return;
    wasHiddenRef.current = false;
    const saved = readingPositions.get(readingKey);
    if (pinnedToBottom) scrollToBottom('auto');
    else if (el && saved != null && Math.abs(el.scrollTop - saved) > 1) el.scrollTop = saved;
  }, [chatPaneHidden, pinnedToBottom, readingKey, readingPositions, scrollRef, scrollToBottom]);

  const anchorRef = useRef<ReadingAnchor | null>(readingAnchors.get(readingKey) ?? null);
  useEffect(() => {
    const latest = pinnedToBottom ? latestReply(snapshot.timeline ?? []) : null;
    if (!latest) return;
    anchorRef.current = latest;
    readingAnchors.set(readingKey, latest);
  }, [pinnedToBottom, snapshot.timeline, readingKey, readingAnchors]);
  useEffect(() => {
    if (pinnedToBottom && !chatPaneHidden) onReachLatest?.();
  }, [pinnedToBottom, chatPaneHidden, onReachLatest]);
  const unreadCount = useMemo(
    () => (pinnedToBottom ? 0 : unreadReplies(snapshot.timeline ?? [], anchorRef.current).length),
    [pinnedToBottom, snapshot.timeline],
  );

  const loadEarlier = useCallback(async () => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    keepPlaceForOlder();
    try {
      await onLoadEarlierHistory(snapshot.id);
    } finally {
      setLoadingEarlier(false);
    }
  }, [loadingEarlier, keepPlaceForOlder, onLoadEarlierHistory, snapshot.id]);

  /* ---------- Sending ---------- */

  const fileStore = useMemo<DraftFileStore>(() => ({
    read: () => draftStore.read().files,
    write: (change) => draftStore.setDraftFiles(change),
  }), [draftStore]);

  /** Tells why the message was refused. Files that the computer no longer has are marked, to be uploaded again. */
  const tellRefused = useCallback((err: unknown) => {
    const again = refusedFiles(err);
    if (again) draftStore.setDraftFiles((files) => files.map((file) => ({ ...file, state: 'failed', problem: again })));
    const code = attachmentErrorCode(err);
    onToast(code ? t(`chat.file.problem.${code}`) : errorText(err));
  }, [draftStore, errorText, onToast, t]);

  const handleSend = useCallback(
    // `resent` is the text of an earlier turn, which leaves the draft alone.
    async (text: string, attachments: RemoteAcpAttachment[], resent = false) => {
      if (sending || !capabilities.canWriteSession) return;
      const sub = draftStore.begin(snapshot, false, resent ? text : undefined);
      if (!sub) return;
      setSending(true);
      try {
        await remoteRpc.acpSendPrompt(snapshot.id, text, attachments, hostId);
        draftStore.finish(sub, 'consume');
        scrollToBottom('smooth');
      } catch (err) {
        const rejected = attachmentErrorCode(err) !== null || sendRejected(normalizeCommandError(err).code);
        draftStore.finish(sub, rejected ? 'release' : 'unknown');
        // An unknown result is asked about above the message box.
        if (rejected) tellRefused(err);
      } finally {
        setSending(false);
      }
    },
    [sending, capabilities.canWriteSession, draftStore, snapshot, hostId, scrollToBottom, tellRefused],
  );

  const handleQueueOrSteer = useCallback(
    async (text: string, attachments: RemoteAcpAttachment[], action?: TurnAction) => {
      if (sending || !capabilities.canWriteSession) return;
      const sub = draftStore.begin(snapshot, false);
      if (!sub) return;
      setSending(true);
      try {
        await remoteRpc.acpQueueAdd(snapshot.id, text, attachments, action, hostId);
        draftStore.finish(sub, 'consume');
      } catch (err) {
        const rejected = attachmentErrorCode(err) !== null || sendRejected(normalizeCommandError(err).code);
        draftStore.finish(sub, rejected ? 'release' : 'unknown');
        // An unknown result is asked about above the message box.
        if (rejected) tellRefused(err);
      } finally {
        setSending(false);
      }
    },
    [sending, capabilities.canWriteSession, draftStore, snapshot, hostId, tellRefused],
  );

  /** A message that was sent while a request waits brings the request back. */
  const backToRequests = () => {
    const { submission, text } = draftStore.read();
    if (!submission && !text.trim()) setWriting('no');
  };

  // The app reads and stores for the host it shows. A snapshot that belongs to another one stays out of it.
  const refreshSnapshot = useCallback(
    async (requireFresh: boolean) => (shownHost.current === hostId ? onRefreshSnapshot(snapshot.id, requireFresh) : null),
    [shownHost, hostId, onRefreshSnapshot, snapshot.id],
  );

  // Compares the last send with a fresh snapshot. It never sends again.
  const checkDelivery = async () => {
    const submission = draft.submission;
    if (!submission || checkingDelivery) return;
    setCheckingDelivery(true);
    try {
      const fresh = await refreshSnapshot(true).catch(() => null);
      if (draftStore.read().submission === submission) {
        setDeliveryResult(fresh ? checkSubmission(submission, fresh) : 'stale');
      }
    } finally {
      setCheckingDelivery(false);
    }
  };

  const addToDraft = useCallback((text: string) => {
    draftStore.setDraftText((before) => (before.trim() ? `${before.trimEnd()}\n\n${text}` : text));
  }, [draftStore]);

  const quoteMessage = useCallback((text: string) => {
    addToDraft(quoteText(text));
    onToast(t('chat.quoted'));
  }, [addToDraft, onToast, t]);

  const copySelection = async (selected: TextSelection) => {
    const copied = await copyTextToClipboard(selected.text);
    onToast(t(copied ? 'chat.copied' : 'common.copyFailed'));
    if (copied) selectionActions.done();
  };

  const handleRetryTurn = useCallback((target: AcpRetryTarget) => {
    if (!capabilities.canWriteSession || sending || Boolean(draftStore.read().submission)) return;
    const plan = resolveRetryDegradation({
      text: target.text,
      hasAttachments: target.hasAttachments,
      keptRecordItemCount: 0,
      sendItemCount: target.text.trim() ? 1 : 0,
      attachmentNames: target.attachmentNames,
    });
    if (plan.action === 'send') {
      void handleSend(target.text, [], true);
      return;
    }
    if (plan.action === 'refill_and_warn') {
      draftStore.setDraftText(plan.text);
      onToast(t('chat.retryAttachmentsLost', { names: plan.lostAttachmentNames.join(', ') }));
      return;
    }
    if (plan.action === 'warn_only') {
      onToast(t('chat.retryAttachmentsLost', { names: plan.lostAttachmentNames.join(', ') }));
    }
  }, [capabilities.canWriteSession, sending, draftStore, handleSend, onToast, t]);

  const handleEditRetryTurn = useCallback((target: AcpRetryTarget) => {
    if (!target.text.trim()) return;
    draftStore.setDraftText(target.text);
  }, [draftStore]);

  const insertReview = useCallback((review: string) => {
    if (!review.trim()) return;
    addToDraft(review.trim());
    if (!wideSplit) setChangesOpen(false);
  }, [addToDraft, wideSplit]);

  const insertFileRef = useCallback((reference: string) => {
    if (!reference.trim()) return;
    draftStore.setDraftText((before) => appendDraftReference(before, reference));
    onToast(t('files.insertedToDraft'));
    if (!wideSplit) {
      setFilesOpen(false);
      setChangesOpen(false);
      setChangesExpanded(false);
    }
  }, [draftStore, onToast, t, wideSplit]);

  /* ---------- Actions on the session ---------- */

  const refresh = useCallback(() => refreshSnapshot(false), [refreshSnapshot]);

  /** Runs one action and reads the state again; the reason of a failure is told. True when it worked. */
  const act = async (action: () => Promise<unknown>, done?: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    try {
      await action();
      await refresh();
      if (done) onToast(done);
      return true;
    } catch (failure) {
      onToast(errorText(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const actAndClose = async (action: () => Promise<unknown>, done?: string) => {
    if (await act(action, done)) setActiveSheet(null);
  };

  const stop = async () => {
    triggerHaptic('warning');
    try {
      await remoteRpc.acpStopTurn(snapshot.id, hostId);
      setStoppingSince((since) => since ?? Date.now());
    } catch (failure) {
      onToast(errorText(failure));
    }
  };
  const forceStop = async () => {
    triggerHaptic('warning');
    try {
      await remoteRpc.acpForceStop(snapshot.id, snapshot.foreground?.actionTurnId ?? undefined, hostId);
    } catch (failure) {
      onToast(errorText(failure));
    }
  };
  const recover = async (how: 'resume' | 'reconnect') => {
    if (busy) return;
    setBusy(true);
    try {
      const next = how === 'resume'
        ? await remoteRpc.acpResumeSession(snapshot.id, hostId)
        : await remoteRpc.acpReconnect(snapshot.id, hostId);
      if (shownHost.current === hostId) onApplySnapshot(next);
    } catch (failure) {
      onToast(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  const closeSession = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await remoteRpc.acpClose(snapshot.id, hostId);
      for (const file of draftStore.read().files) removeFile(fileStore, file.id, hostId);
      draftStore.clear();
      clearSessionNoteDrafts(`${hostKey}::${snapshot.id}`);
      clearDiffComments(`${hostKey}::${snapshot.id}`);
      setActiveSheet(null);
      // This leads back to the home page, which must not happen to somebody who reads another conversation.
      if (shownRef.current) onSessionClosed(snapshot.id);
    } catch (failure) {
      onToast(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  const forkSession = async (messageId?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await remoteRpc.acpForkSession(snapshot.id, messageId ? { messageId } : {}, hostId);
      setActiveSheet(null);
      if (shownHost.current === hostId) {
        onApplySnapshot(next);
        if (shownRef.current) onSessionForked?.(next);
      }
      onToast(t('chat.forkSuccess'));
    } catch (failure) {
      onToast(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  const handleForkMessage = useCallback((message: AcpMessage) => {
    void forkSession(message.id);
  }, [forkSession]);
  const changeSetting = (target: AcpSetting['target'], value: string | boolean) =>
    void act(() => (target.kind === 'mode'
      ? remoteRpc.acpSetMode(snapshot.id, String(value), hostId)
      : remoteRpc.acpSetConfig(snapshot.id, target.configId, value, hostId)));

  const steerable = runningAlternative(snapshot, capabilities.canWriteSession) === 'guide';
  const queueActions: QueueActions = {
    setPaused: async (paused) => void await act(() => remoteRpc.acpQueueSetPaused(snapshot.id, paused, hostId)),
    update: (id, text) => act(() => remoteRpc.acpQueueUpdate(snapshot.id, id, text, hostId)),
    move: async (id, delta) => void await act(() => remoteRpc.acpQueueReorder(snapshot.id, id, delta, hostId)),
    remove: id => act(() => remoteRpc.acpQueueRemove(snapshot.id, id, hostId)),
    sendNow: async (id, steer) => void await act(() => remoteRpc.acpQueueSendNow(
      snapshot.id,
      id,
      steer
        ? turnAction(snapshot, capabilities.canWriteSession, 'guide', snapshot.foreground?.actionTurnId, false) ?? undefined
        : undefined,
      hostId,
    )),
  };

  const openChanges = (trigger: HTMLElement | null) => {
    changesTriggerRef.current = trigger;
    setFilesOpen(false);
    setChangesExpanded(false);
    setChangesOpen(true);
  };

  const openFiles = () => {
    setChangesOpen(false);
    setChangesExpanded(false);
    setFilesOpen(true);
  };

  const changesNode = (embedded: boolean) => {
    const props: ChatChangesSlotProps = {
      sessionId: snapshot.id,
      hostId,
      refreshToken: worktreeRefreshToken,
      directory: snapshot.directory,
      capabilities,
      embedded,
      expandedWide: changesExpanded,
      onToggleExpandWide: embedded ? () => setChangesExpanded((expanded) => !expanded) : undefined,
      onOpenFiles: openFiles,
      onInsertReviewDraft: insertReview,
      onRewindComplete: async () => {
        await refreshSnapshot(true);
      },
      onBack: () => {
        pendingChangesFocusRestoreRef.current = true;
        setChangesOpen(false);
        setChangesExpanded(false);
      },
      onToast,
    };
    return renderChanges ? renderChanges(props) : <ChangesScreen {...props} />;
  };

  const filesNode = (embedded: boolean) => (
    <WorkspaceFilesScreen
      sessionId={snapshot.id}
      hostId={hostId}
      projectLabel={project}
      capabilities={capabilities}
      embedded={embedded}
      onInsertToDraft={capabilities.isReadOnly ? undefined : insertFileRef}
      onBack={() => setFilesOpen(false)}
      onToast={onToast}
    />
  );

  /* ---------- Page ---------- */

  const connection = connectionStatus.state;
  const readOnly = capabilities.isReadOnly && capabilities.isConnected;
  const resumable = Boolean(snapshot.agent?.sessionCapabilities?.resume);
  const canForkHere = live && capabilities.canManageSession && Boolean(snapshot.agent?.sessionCapabilities?.fork);
  const submission = draft.submission && !draft.sending ? draft.submission : null;
  const lastSegment = segments.at(-1);
  const tailActivity = lastSegment?.kind === 'process' && !lastSegment.ended ? lastSegment.activity : null;
  const liveProcessAtBottom = Boolean(pinnedToBottom && lastSegment?.kind === 'process' && !lastSegment.ended);
  // A step that is open follows the work.
  const latestStep: InspectedStep | null = inspectedStep?.kind === 'tool'
    ? {
        kind: 'tool',
        item: snapshot.timeline.find((item) => item.kind === 'tool' && item.id === inspectedStep.item.id) as typeof inspectedStep.item
          ?? inspectedStep.item,
      }
    : inspectedStep?.kind === 'subagent'
      ? (() => {
          const latest = snapshot.timeline.find(
            (item) => item.kind === 'subagent' && item.id === inspectedStep.segment.item.id,
          );
          return latest && latest.kind === 'subagent'
            ? { kind: 'subagent', segment: { ...inspectedStep.segment, item: latest } }
            : inspectedStep;
        })()
      : inspectedStep;
  // While text of the step is selected, its details stay as they were.
  const shownStep = useRef({ step: latestStep, snapshot });
  const inspected = selection?.area === 'step' && latestStep && shownStep.current.step
    ? shownStep.current : { step: latestStep, snapshot };
  useLayoutEffect(() => {
    shownStep.current = inspected;
  });
  const { step } = inspected;

  const recentMessages = useMemo(() => promptHistory(
    snapshot.timeline.flatMap((item) => (item.kind === 'message' && item.role === 'user' && !item.subagent
      ? [visibleMessageText(item)] : [])),
    [],
  ).slice(-MAX_RECENT_MESSAGES).reverse(), [snapshot.timeline]);
  const elsewhere = Boolean(snapshot.hasSshOwner) || (snapshot.transport?.target ?? snapshot.connection?.target ?? 'local') !== 'local';

  const selected = selectionActions.shown;
  const selectionBar = selected && (
    <SelectionBar
      onPress={() => selectionActions.press(selected)}
      onQuote={live && capabilities.canWriteSession ? () => {
        quoteMessage(selected.text);
        selectionActions.done();
      } : undefined}
      onCopy={() => void copySelection(selected)}
    />
  );
  const timelineSelected = selected?.area === 'timeline';
  // The actions take room below the conversation: a selection at its lower edge stays in view.
  useLayoutEffect(() => {
    const host = scrollRef.current;
    const range = timelineSelected && window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null;
    if (!host || !range) return;
    const box = range.getBoundingClientRect();
    const view = host.getBoundingClientRect();
    const hidden = box.bottom - view.bottom;
    if (hidden > 0 && hidden < SELECTION_BAR_ROOM_PX) host.scrollTop += hidden;
  }, [timelineSelected, scrollRef]);

  const chatPane = (
    <div
      className={`${styles.page} ${chatPaneHidden ? styles.paneHidden : ''}`}
      aria-hidden={chatPaneHidden || undefined}
      data-testid="chat-screen"
    >
      {searchOpen ? (
        <SearchBar
          query={searchQuery}
          current={Math.min(searchCursor + 1, searchMatches.length)}
          total={searchMatches.length}
          canLoadMore={Boolean(historyPagination?.hasMoreHistory)}
          loading={loadingEarlier}
          onQuery={value => {
            setSearchQuery(value);
            setSearchAnchor(null);
            setSearchToken(count => count + 1);
          }}
          onStep={stepSearch}
          onLoadMore={() => void loadEarlier()}
          onClose={closeSearch}
        />
      ) : (
        <PageHeader
          title={(
            <button type="button" className={styles.identity} aria-haspopup="dialog"
              aria-label={`${title} · ${project} · ${t(hasTurns ? 'chat.outline' : 'common.more')}`}
              onClick={hasTurns ? openOutline : () => setActiveSheet('menu')}
              data-testid="chat-title-details">
              <ToolIcon toolId={snapshot.toolId} size={24} />
              <span className={styles.identityText}>
                <span>{title}</span>
                <span>{[project, toolName].filter(name => name && name !== title).join(' · ') || toolName}</span>
              </span>
              <IconChevronDown size={15} />
            </button>
          )}
          onBack={onBack}
          backTestId="chat-back-btn"
          titleTestId="chat-title"
          actions={(
            <>
              {(diffBadgeCount > 0 || wideSplit) && (
                <button
                  ref={changesBtnRef}
                  type="button"
                  className={styles.changes}
                  aria-expanded={wideSplit ? wideChangesVisible : undefined}
                  onClick={() => {
                    if (wideChangesVisible) {
                      setChangesOpen(false);
                      setChangesExpanded(false);
                    } else openChanges(changesBtnRef.current);
                  }}
                  data-testid="chat-changes-btn"
                >
                  {diffBadgeCount > 0 ? t('chat.changesCount', { count: diffBadgeCount }) : t('chat.changes')}
                </button>
              )}
              <IconButton label={t('common.more')} onClick={() => setActiveSheet('menu')} testId="chat-menu-btn">
                <IconMoreHorizontal size={22} />
              </IconButton>
            </>
          )}
        />
      )}

      <div className={styles.activity}>
        <PlanLine snapshot={snapshot} />
        <BackgroundLine
          hostId={hostId}
          snapshot={snapshot}
          capabilities={capabilities}
          onInspect={setInspectedStep}
          onActionDone={refresh}
          onToast={onToast}
        />
      </div>

      <div className={styles.timelineHost} data-toast-room>
        <div ref={scrollRef} className={styles.timelineScroll} data-selection-area="timeline" data-testid="chat-scroll-container">
          <ChatTimeline
            hostId={hostId}
            snapshot={snapshot}
            segments={segments}
            heldKeys={heldKeys}
            scrollElementRef={scrollRef}
            initialOffset={firstPlace ?? 0}
            historyPagination={historyPagination}
            loadingEarlier={loadingEarlier}
            canQuote={live && capabilities.canWriteSession}
            canRetry={live && capabilities.canWriteSession && !turnActive && !sending && !submission}
            canFork={canForkHere}
            searchQuery={searchOpen ? searchQuery : ''}
            activeMatch={activeMatch}
            searchScrollToken={searchToken}
            jumpTarget={jumpTarget}
            onLoadEarlier={() => void loadEarlier()}
            onInspectStep={setInspectedStep}
            onQuoteMessage={quoteMessage}
            onForkMessage={canForkHere ? handleForkMessage : undefined}
            onRetryTurn={handleRetryTurn}
            onEditRetryTurn={handleEditRetryTurn}
            onPreviewMedia={setPreviewMedia}
            onHoldPlace={holdPlace}
            onToast={onToast}
          />
        </div>
        {!pinnedToBottom && (
          <button
            type="button"
            className={styles.jump}
            aria-label={unreadCount > 0 ? undefined : t('chat.jumpBottom')}
            onClick={() => scrollToBottom('smooth')}
            data-testid="chat-jump-bottom-btn"
          >
            <IconArrowDown size={18} />
            {unreadCount > 0 && <span>{t('chat.unreadJump', { count: unreadCount })}</span>}
          </button>
        )}
      </div>

      {connection !== 'connected' && (
        <div className={bars.bar} role="status" data-testid="chat-offline-strip">
          <span>
            {offlineCacheAt
              ? `${t(`conn.${connection}.title`)} · ${t('home.offlineCache', {
                  time: formatListTime(offlineCacheAt, Date.now(), locale, t('home.yesterday')),
                })}`
              : t(`conn.${connection}.title`)}
          </span>
          {(connection === 'host_offline' || connection === 'reconnecting') && (
            <button type="button" className={bars.action} onClick={onRetryConnect}>{t('common.retry')}</button>
          )}
        </div>
      )}
      {missing > 0 && historyPagination?.hasMoreHistory && (
        <div className={bars.bar} role="status" data-testid="approval-missing">
          <span>{t('approval.missing', { count: missing })}</span>
          <button type="button" className={bars.action} disabled={loadingEarlier} onClick={() => void loadEarlier()}>
            {t('chat.loadEarlier')}
          </button>
        </div>
      )}

      <RunStatusLine
        snapshot={snapshot}
        toolName={toolName}
        activity={tailActivity}
        liveProcessAtBottom={liveProcessAtBottom}
      />

      {live && !asked && !turnActive && !submission && !draft.text.trim() && capabilities.canManageSession
        && contextVeryHigh && !contextHintDismissed && contextUsage && (
        <div className={bars.bar} role="status" data-testid="chat-context-high-bar">
          <span>{t('chat.contextHighBar', { percent: contextUsage.percent })}</span>
          <div className={bars.barActions}>
            <button
              type="button"
              className={bars.action}
              disabled={busy}
              onClick={() => void act(() => remoteRpc.acpCompact(snapshot.id, hostId), t('chat.compacting'))}
              data-testid="chat-context-compact-btn"
            >
              {t('chat.compact')}
            </button>
            <button
              type="button"
              className={bars.actionQuiet}
              onClick={() => setContextHintDismissed(true)}
              data-testid="chat-context-dismiss-btn"
            >
              {t('chat.dismiss')}
            </button>
          </div>
        </div>
      )}

      <ApprovalDock
        hostId={hostId}
        snapshot={snapshot}
        entries={entries}
        secretNotices={secretNotices}
        capabilities={capabilities}
        writing={writing !== 'no'}
        onWritingChange={(next) => setWriting(next ? 'asked' : 'no')}
        onAnswering={marks.begin}
        onSettled={refresh}
        onInspect={setInspectedStep}
        onToast={onToast}
      />

      {submission && (
        <DeliveryCheck
          result={deliveryResult}
          checking={checkingDelivery}
          attachments={submission.attachmentIds.length}
          onCheck={() => void checkDelivery()}
          onSent={() => draftStore.finish(submission, 'consume')}
          onNotSent={() => draftStore.finish(submission, 'release')}
        />
      )}
      {!submission && draft.missing.length > 0 && (
        <div className={bars.bar} data-testid="draft-missing-bar">
          <span>{t('acp.delivery.missing', { count: draft.missing.length })}</span>
          <button type="button" className={bars.action} onClick={() => draftStore.discardMissing()} data-testid="draft-remove-missing-btn">
            {t('acp.delivery.removeMissing')}
          </button>
        </div>
      )}
      {!asked && !submission && !draft.text.trim() && nextPending && onOpenNextPending && (() => {
        const nextRow = nextPending.row;
        const nextTitle = nextRow.title
          || formatToolDisplayName(nextRow.toolId, adapterCatalog)
          || nextRow.project
          || formatShortSessionId(nextRow.sessionId);
        const targetLabel = nextRow.otherHost
          ? t('approval.nextPendingHost', { title: nextTitle, host: nextRow.otherHost.hostName })
          : nextTitle;
        return (
          <div
            className={styles.nextPendingBar}
            role="status"
            data-toast-floor={chatPaneHidden ? undefined : ''}
            data-testid="chat-next-pending-bar"
          >
            <div className={styles.nextPendingMeta}>
              <span className={styles.nextPendingDot} aria-hidden="true" />
              <div className={styles.nextPendingCopy}>
                <span className={styles.nextPendingCount}>
                  {t('approval.nextPending', { count: nextPending.remainingCount })}
                </span>
                <span className={styles.nextPendingTarget}>{targetLabel}</span>
              </div>
            </div>
            <button
              type="button"
              className={styles.nextPendingAction}
              onClick={() => onOpenNextPending(nextRow)}
              data-testid="chat-next-pending-btn"
            >
              {t('approval.nextPendingAction')}
            </button>
          </div>
        );
      })()}

      {timelineSelected && selectionBar}

      {!live ? (
        <div className={bars.ended} data-testid="chat-ended-bar">
          {capabilities.canControl ? (
            <Button
              variant="primary"
              block
              disabled={busy}
              onClick={() => void recover(resumable ? 'resume' : 'reconnect')}
              data-testid={resumable ? 'chat-ended-resume' : 'chat-ended-reconnect'}
            >
              {resumable ? t('chat.endedResume') : t('chat.endedReconnect')}
            </Button>
          ) : (
            <p className={bars.bar}>{t('chat.ended')}</p>
          )}
        </div>
      ) : asked && writing === 'no' ? null : readOnly ? (
        <p className={`${bars.bar} ${bars.last}`} data-testid="chat-readonly-strip">{t('chat.composerReadonly')}</p>
      ) : snapshot.state === 'auth_required' ? (
        <p className={`${bars.bar} ${bars.last}`} data-testid="chat-auth-strip">{t('chat.authRequired')}</p>
      ) : (
        <ChatComposer
          hostId={hostId}
          snapshot={snapshot}
          turnActive={turnActive}
          capabilities={capabilities}
          draftText={draft.text}
          draftImages={draft.images}
          draftFiles={draft.files}
          fileSupport={!fileUpload ? 'no' : elsewhere ? 'session' : 'yes'}
          recentMessages={recentMessages}
          canLoadEarlier={Boolean(historyPagination?.hasMoreHistory)}
          loadingEarlier={loadingEarlier}
          hideReplies={timelineSelected}
          sending={sending || Boolean(draft.sending)}
          submissionLocked={Boolean(draft.submission)}
          stoppingSince={stoppingSince}
          autoFocus={writing === 'asked'}
          dictatingRef={dictatingRef}
          onDraftTextChange={draftStore.setDraftText}
          onAddImages={(added) => draftStore.setDraftImages((images) => [...images, ...added])}
          onRemoveImage={(id) => draftStore.setDraftImages((images) => images.filter((image) => image.id !== id))}
          onAddFiles={(files, pictures) => {
            const { added, refused } = admitFiles(files, pictures + fileStore.read().length);
            fileStore.write((present) => [...present, ...added]);
            startUploads(fileStore, hostId);
            return { added: added.length, issues: refused.map((item) => ({ ...item, kind: 'file' as const })) };
          }}
          onRemoveFile={(id) => removeFile(fileStore, id, hostId)}
          onRetryFile={(id) => retryFile(fileStore, id, hostId)}
          onLoadEarlier={() => void loadEarlier()}
          onSend={(text, attachments) => handleSend(text, attachments).then(backToRequests)}
          onQueueOrSteer={(text, attachments, action) => handleQueueOrSteer(text, attachments, action).then(backToRequests)}
          onStop={stop}
          onForceStop={forceStop}
          onChangeSetting={changeSetting}
          onOpenQueue={() => setActiveSheet('queue')}
          onToast={onToast}
        />
      )}

      <SessionMenu
        open={activeSheet === 'menu'}
        snapshot={snapshot}
        title={title}
        subtitle={`${project} · ${toolName}`}
        live={live}
        changes={diffBadgeCount}
        turnCount={turns.length}
        capabilities={capabilities}
        busy={busy}
        onClose={() => setActiveSheet(null)}
        onOpenChanges={() => openChanges(null)}
        onOpenFiles={openFiles}
        onSearch={() => { setJumpTarget(null); setSearchOpen(true); }}
        onOpenOutline={openOutline}
        onShowPlan={() => setActiveSheet('plan')}
        onRename={(name) => void actAndClose(() => remoteRpc.acpRenameSession(snapshot.id, name, hostId))}
        onPermissionMode={(mode) => void act(() => remoteRpc.acpSetPermissionProfile(snapshot.id, mode, hostId))}
        onFork={() => void forkSession()}
        onCompact={() => void actAndClose(() => remoteRpc.acpCompact(snapshot.id, hostId), t('chat.compacting'))}
        onReconnect={!live && resumable ? () => void recover('reconnect') : undefined}
        onToggleArchive={() => void actAndClose(() => remoteRpc.acpSetArchived(snapshot.id, !snapshot.archived, hostId))}
        onCloseSession={() => void closeSession()}
        muted={sessionMuted(hostId ?? '', mutable)}
        onMute={(muted) => setSessionMuted(hostId ?? '', mutable, muted)}
      />
      <PlanSheet snapshot={snapshot} open={activeSheet === 'plan'} onClose={() => setActiveSheet(null)} />
      <TurnOutlineSheet
        open={activeSheet === 'outline'}
        turns={turns}
        currentId={readingTurn}
        timeline={snapshot.timeline}
        canLoadMore={Boolean(historyPagination?.hasMoreHistory)}
        loadingMore={loadingEarlier}
        onLoadMore={() => void loadEarlier()}
        onSelect={jumpToTurn}
        onClose={() => setActiveSheet(null)}
      />
      <QueueSheet
        open={activeSheet === 'queue'}
        snapshot={snapshot}
        writable={capabilities.canWriteSession}
        steer={steerable}
        busy={busy}
        actions={queueActions}
        onRecover={sending || draft.submission ? undefined : addToDraft}
        onClose={() => setActiveSheet(null)}
      />
      <BottomSheet
        open={step !== null}
        onClose={() => setInspectedStep(null)}
        title={t(step?.kind === 'subagent' ? 'chat.subagentDetailTitle' : step?.kind === 'thought' ? 'chat.step.thought' : 'chat.stepDetailTitle')}
        testId="step-detail-sheet"
        footer={selected?.area === 'step' ? selectionBar : undefined}
      >
        {step && (
          <StepDetail
            step={step}
            hostId={hostId}
            snapshot={inspected.snapshot}
            connected={capabilities.isConnected}
            capabilities={capabilities}
            onActionDone={refresh}
            onPreview={setPreviewMedia}
            onToast={onToast}
          />
        )}
      </BottomSheet>
      {previewMedia && <MediaLightbox media={previewMedia} onClose={() => setPreviewMedia(null)} />}
    </div>
  );

  // The conversation stays mounted in one place, so its scroll position and measured rows survive the changes
  // page and a turn of the device.
  return (
    <div className={styles.splitShell} data-testid={(wideChangesVisible || wideFilesVisible) ? 'chat-split-shell' : undefined}>
      {chatPane}
      {narrowChangesOverlay && (
        <div className={styles.fullChangesOverlay} data-testid="chat-changes-overlay">{changesNode(false)}</div>
      )}
      {narrowFilesOverlay && (
        <div className={styles.fullChangesOverlay} data-testid="chat-files-overlay">{filesNode(false)}</div>
      )}
      {wideChangesVisible && (
        <aside
          ref={splitChangesRef}
          className={`${styles.splitChangesPane} ${changesExpanded ? styles.splitChangesExpanded : ''}`}
          data-testid="chat-changes-pane"
        >
          {changesNode(true)}
        </aside>
      )}
      {wideFilesVisible && (
        <aside className={styles.splitChangesPane} data-testid="chat-files-pane">
          {filesNode(true)}
        </aside>
      )}
    </div>
  );
}

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { acpIsLive, acpTurnActive } from '@cliora/features/sessions/acpSession';
import { acpSettings } from '@cliora/features/sessions/acp/composerModel';
import { runningAlternative, turnAction, type TurnAction } from '@cliora/lib/acpSendPolicy';
import { buildNumberedDiffRows } from '@cliora/lib/textDiff';
import { ACP_LEGACY_MODEL_CONFIG, type AcpSubagentHistory, type AcpToolCall } from '@cliora/types/acp';
import { useStickyScroll } from '../hooks/useStickyScroll';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import type { AcpHistoryPagination } from '../lib/mobileSessionStore';
import {
  evaluatePermissionProfileSwitch,
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  latestReply,
  resolveSessionPermissionProfile,
  unreadReplies,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
  type PermissionProfileValue,
  type ReadingAnchor,
} from '../models/companionModels';
import { checkSubmission, composerDraft, sendRejected } from '../models/composerDraft';
import type {
  AcpSessionSnapshot,
  ConnectionStatus,
  RemoteAcpAttachment,
  SecretApprovalReadonlyNotice,
} from '../types/companion';
import { ApprovalDock } from './ApprovalDock';
import { BottomSheet } from './BottomSheet';
import { ChangesScreen } from './ChangesScreen';
import { ChatComposer, type DraftImageItem } from './ChatComposer';
import {
  buildChatSegments,
  ChatTimeline,
  getSegmentSearchableText,
  LazyMediaImage,
  type InspectedStep,
  type MediaPreviewPayload,
} from './ChatTimeline';
import {
  IconAlertTriangle,
  IconArchive,
  IconArrowDown,
  IconChevronDown,
  IconChevronLeft,
  IconChevronUp,
  IconEdit,
  IconFileDiff,
  IconLock,
  IconMinimize,
  IconMoreHorizontal,
  IconPanelRight,
  IconPause,
  IconPlay,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconTrash,
  IconX,
} from './Icons';
import styles from './ChatScreen.module.css';

export type ChatChangesSlotProps = {
  sessionId: string;
  hostId: string | null;
  refreshToken: number;
  directory: string;
  capabilities: CapabilitySet;
  embedded: boolean;
  onInsertReviewDraft: (text: string) => void;
  onRewindComplete: () => Promise<void>;
  onBack: () => void;
  onToast: (msg: string) => void;
};

type ChatScreenProps = {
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
  wideSplit?: boolean;
  renderChanges?: (props: ChatChangesSlotProps) => React.ReactNode;
  onLoadEarlierHistory: (sessionId: string) => Promise<boolean>;
  onRefreshSnapshot: (sessionId: string, requireFresh?: boolean) => Promise<AcpSessionSnapshot | null>;
  onApplySnapshot: (snapshot: AcpSessionSnapshot) => void;
  onSessionClosed: (sessionId: string) => void;
  onRetryConnect: () => void;
  onBack: () => void;
  onToast: (message: string) => void;
};

type ActiveSheet = null | 'menu' | 'config' | 'queue' | 'step';
type DeliveryCheckResult = null | 'stale' | 'queued' | 'message' | 'absent';

function ToolDetailDiffBlock({
  path,
  oldPath,
  change,
  oldText,
  newText,
  isBinary,
  truncated,
}: {
  path: string;
  oldPath: string | null;
  change: string;
  oldText: string | null;
  newText: string;
  isBinary: boolean;
  truncated: boolean;
}) {
  const { t } = useMobileI18n();
  const rows = useMemo(
    () => (isBinary ? [] : buildNumberedDiffRows(oldText ?? '', newText ?? '').rows),
    [isBinary, oldText, newText],
  );
  return (
    <div className={styles.diffBlock} data-testid="tool-detail-diff">
      <div className={styles.diffBlockHead}>
        <span className={styles.diffBlockPath}>
          {oldPath && oldPath !== path ? `${oldPath} → ${path}` : path}
        </span>
        <span className={styles.diffBlockTag}>{change}</span>
      </div>
      {isBinary ? (
        <div className={styles.detailProse}>{t('acp.tool.diffBinary')}</div>
      ) : (
        <div className={styles.diffLines}>
          {rows.slice(0, 200).map((row, idx) => {
            if (row.kind === 'skip') {
              return (
                <div key={idx} className={styles.diffSkip}>
                  ⋯ {row.count}
                </div>
              );
            }
            const prefix = row.kind === 'insert' ? '+' : row.kind === 'delete' ? '-' : ' ';
            const cls =
              row.kind === 'insert'
                ? styles.diffLineAdd
                : row.kind === 'delete'
                  ? styles.diffLineDel
                  : styles.diffLineEq;
            return (
              <div key={idx} className={`${styles.diffLine} ${cls}`}>
                <span className={styles.diffPrefix}>{prefix}</span>
                <span className={styles.diffCode}>{row.text || ' '}</span>
              </div>
            );
          })}
          {truncated && <div className={styles.diffSkip}>{t('changes.truncated')}</div>}
        </div>
      )}
    </div>
  );
}

export function ChatScreen({
  hostId,
  snapshot,
  connectionStatus,
  secretNotices,
  capabilities,
  adapterCatalog,
  diffBadgeCount,
  worktreeRefreshToken,
  historyPagination,
  readingPositions,
  readingAnchors,
  wideSplit = false,
  renderChanges,
  onLoadEarlierHistory,
  onRefreshSnapshot,
  onApplySnapshot,
  onSessionClosed,
  onRetryConnect,
  onBack,
  onToast,
}: ChatScreenProps) {
  const { t } = useMobileI18n();
  const hostKey = hostId || 'default';
  const readingKey = `${hostKey}\0${snapshot.id}`;

  const [changesOpen, setChangesOpen] = useState(false);
  const [changesExpanded, setChangesExpanded] = useState(false);
  const changesBtnRef = useRef<HTMLButtonElement | null>(null);
  const changesTriggerRef = useRef<HTMLElement | null>(null);
  const splitChangesExpandBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingChangesFocusRestoreRef = useRef(false);
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>(null);
  const [inspectedStep, setInspectedStep] = useState<InspectedStep | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [previewMedia, setPreviewMedia] = useState<MediaPreviewPayload | null>(null);

  // In-chat search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatchCursor, setSearchMatchCursor] = useState(0);
  const [searchScrollToken, setSearchScrollToken] = useState(0);

  // Track active text selection so streaming output never snaps viewport back to bottom
  const [hasSelection, setHasSelection] = useState(false);

  // Session menu inline states (zero nested sheets!)
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [menuBusy, setMenuBusy] = useState(false);

  // Queue inline editing states
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [queueBusy, setQueueBusy] = useState(false);

  // Subagent lazy history state
  const [subagentHistory, setSubagentHistory] = useState<AcpSubagentHistory | null>(null);
  const [subagentLoading, setSubagentLoading] = useState(false);
  const [subagentError, setSubagentError] = useState<string | null>(null);

  // Composer draft store & R1 pending receipt verification
  const draftStore = composerDraft(hostKey, snapshot.id);
  const draft = useSyncExternalStore(draftStore.subscribe, draftStore.read);
  const [sending, setSending] = useState(false);
  const [checkingDelivery, setCheckingDelivery] = useState(false);
  const [deliveryCheckResult, setDeliveryCheckResult] = useState<DeliveryCheckResult>(null);
  const [stoppingSince, setStoppingSince] = useState<number | null>(null);

  // Reset per-session transient state when switching sessions
  useEffect(() => {
    setDeliveryCheckResult(null);
    setEditingQueueId(null);
    setSearchOpen(false);
    setSearchQuery('');
    setPreviewMedia(null);
    pendingChangesFocusRestoreRef.current = false;
  }, [hostKey, snapshot.id]);

  // Clear delivery check hint once submission is resolved
  useEffect(() => {
    if (!draft.submission) {
      setDeliveryCheckResult(null);
    }
  }, [draft.submission]);

  // Monitor text selection to prevent streaming auto-scroll hijack (R2)
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onSelectionChange = () => {
      const sel = window.getSelection?.();
      setHasSelection(Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0));
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  // Back navigation & left-edge swipe-back
  useBackHandler(
    BACK_PRIORITY.LIGHTBOX,
    previewMedia !== null,
    () => {
      setPreviewMedia(null);
      return true;
    },
    { id: `media-lightbox-${snapshot.id}` },
  );

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    searchOpen && previewMedia === null && activeSheet === null,
    () => {
      setSearchOpen(false);
      setSearchQuery('');
      return true;
    },
    { id: `chat-search-${snapshot.id}` },
  );

  useBackHandler(
    BACK_PRIORITY.SESSION,
    (!changesOpen || wideSplit) && activeSheet === null && previewMedia === null && !searchOpen,
    () => {
      onBack();
      return true;
    },
    { swipeBack: true, id: `chat-${snapshot.id}` },
  );

  // Track stopping timestamp for 3s Force Stop unlock
  useEffect(() => {
    if (snapshot.state === 'stopping') {
      setStoppingSince((prev) => prev ?? Date.now());
    } else {
      setStoppingSince(null);
    }
  }, [snapshot.state]);

  // Precompute segments once so in-chat search & ChatTimeline share exact indices
  const segments = useMemo(() => buildChatSegments(snapshot), [snapshot]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [] as number[];
    const hits: number[] = [];
    for (let i = 0; i < segments.length; i += 1) {
      const hay = getSegmentSearchableText(segments[i], snapshot.directory).toLowerCase();
      if (hay.includes(q)) hits.push(i);
    }
    return hits;
  }, [segments, snapshot.directory, searchQuery]);

  const searchMatchSet = useMemo(() => new Set(searchMatches), [searchMatches]);

  useEffect(() => {
    setSearchMatchCursor(0);
    if (searchMatches.length > 0) {
      setSearchScrollToken((n) => n + 1);
    }
  }, [searchQuery, searchMatches.length]);

  const activeSearchSegmentIndex =
    searchOpen && searchMatches.length > 0
      ? searchMatches[Math.min(searchMatchCursor, searchMatches.length - 1)]
      : null;

  const stepSearchMatch = (delta: number) => {
    if (searchMatches.length === 0) return;
    setSearchMatchCursor((prev) => (prev + delta + searchMatches.length) % searchMatches.length);
    setSearchScrollToken((n) => n + 1);
  };

  // Content version string for sticky-bottom scroll tracking.
  // Frozen while user is searching or selecting text so streaming never yanks the viewport (R2).
  const lastItem = snapshot.timeline?.[snapshot.timeline.length - 1];
  const lastTextLen =
    lastItem && lastItem.kind === 'message' ? lastItem.text.length : 0;
  const rawContentVersion = `${snapshot.seq}:${snapshot.timeline?.length ?? 0}:${lastTextLen}`;
  const frozenVersionRef = useRef(rawContentVersion);
  if (!searchOpen && !hasSelection) {
    frozenVersionRef.current = rawContentVersion;
  }
  const effectiveContentVersion = frozenVersionRef.current;

  const narrowChangesOverlay = changesOpen && !wideSplit;
  const wideChangesVisible = wideSplit && changesOpen;
  const chatPaneHidden = narrowChangesOverlay || (wideChangesVisible && changesExpanded);
  const chatPaneHiddenRef = useRef(chatPaneHidden);
  chatPaneHiddenRef.current = chatPaneHidden;

  // Back navigation & Escape handling for wide-screen split Changes pane (R7)
  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    wideChangesVisible && activeSheet === null && previewMedia === null && !searchOpen,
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
      if (activeSheet !== null || previewMedia !== null || searchOpen) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      if (changesExpanded) {
        setChangesExpanded(false);
        requestAnimationFrame(() => {
          splitChangesExpandBtnRef.current?.focus({ preventScroll: true });
        });
      } else {
        pendingChangesFocusRestoreRef.current = true;
        setChangesOpen(false);
        setChangesExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [wideChangesVisible, changesExpanded, activeSheet, previewMedia, searchOpen]);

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

  // Escape key dismissal and focus restoration for media lightbox overlay
  useEffect(() => {
    if (!previewMedia) return;
    const prev = document.activeElement;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.isComposing || (event as { keyCode?: number }).keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setPreviewMedia(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (prev instanceof HTMLElement && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [previewMedia]);

  const initialPos = readingPositions.get(readingKey) ?? null;
  const {
    scrollRef,
    pinnedToBottom,
    showJumpPill,
    scrollToBottom,
    capturePrependAnchor,
  } = useStickyScroll(snapshot.id, effectiveContentVersion, initialPos, (top) => {
    if (!chatPaneHiddenRef.current) {
      readingPositions.set(readingKey, top);
    }
  });

  // Preserve reading position across full-screen Changes overlay / wide Diff expand-collapse
  const wasChatHiddenRef = useRef(false);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (chatPaneHidden) {
      if (!wasChatHiddenRef.current && el) {
        readingPositions.set(readingKey, el.scrollTop);
      }
      wasChatHiddenRef.current = true;
      return;
    }
    if (wasChatHiddenRef.current) {
      wasChatHiddenRef.current = false;
      if (pinnedToBottom) {
        scrollToBottom('auto');
      } else if (el) {
        const saved = readingPositions.get(readingKey);
        if (saved != null && Math.abs(el.scrollTop - saved) > 1) {
          el.scrollTop = saved;
        }
      }
    }
  }, [chatPaneHidden, pinnedToBottom, readingKey, readingPositions, scrollRef, scrollToBottom]);

  // Unread reply indicator when scrolled up reading history
  const anchorRef = useRef<ReadingAnchor | null>(readingAnchors.get(readingKey) ?? null);
  useEffect(() => {
    if (pinnedToBottom) {
      const latest = latestReply(snapshot.timeline ?? []);
      if (latest) {
        anchorRef.current = latest;
        readingAnchors.set(readingKey, latest);
      }
    }
  }, [pinnedToBottom, snapshot.timeline, readingKey, readingAnchors]);

  const unreadCount = useMemo(() => {
    if (pinnedToBottom) return 0;
    return unreadReplies(snapshot.timeline ?? [], anchorRef.current).length;
  }, [pinnedToBottom, snapshot.timeline]);

  const live = acpIsLive(snapshot);
  const turnActive = acpTurnActive(snapshot);
  const toolName = formatToolDisplayName(snapshot.toolId, adapterCatalog) || snapshot.toolId;
  const dirName = extractDirectoryBasename(
    snapshot.directory,
    formatShortSessionId(snapshot.id) || snapshot.id,
  );
  const title = snapshot.customTitle || snapshot.info?.title || dirName;

  const permProfile = resolveSessionPermissionProfile(snapshot);
  const configSettings = useMemo(
    () =>
      acpSettings(snapshot.config, ACP_LEGACY_MODEL_CONFIG, {
        mode: 'Mode',
        model: 'Model',
        thought: 'Thought',
      }),
    [snapshot.config],
  );

  const queueSupportsSteer = runningAlternative(snapshot, capabilities.canWriteSession) === 'guide';

  // Lazy load subagent history whenever a subagent step detail sheet opens
  const loadSubagentHistory = useCallback(
    async (childSessionId: string, offset = 0, append = false) => {
      if (!capabilities.isConnected) {
        setSubagentError(t('chat.subagentFailed'));
        return;
      }
      setSubagentLoading(true);
      setSubagentError(null);
      try {
        const res = await remoteRpc.acpSubagentHistory(
          snapshot.id,
          childSessionId,
          { offset, limit: 50, hostId },
          hostId,
        );
        if (res.error) {
          setSubagentError(res.error);
        }
        setSubagentHistory((prev) =>
          append && prev
            ? {
                ...res,
                items: [...prev.items, ...res.items],
              }
            : res,
        );
      } catch (err) {
        if (isUnsupportedHostMethodError(err)) {
          setSubagentError(t('acp.subagent.historyUnsupported'));
        } else {
          setSubagentError(normalizeCommandError(err).message || t('chat.subagentFailed'));
        }
      } finally {
        setSubagentLoading(false);
      }
    },
    [capabilities.isConnected, hostId, snapshot.id, t],
  );

  useEffect(() => {
    if (activeSheet !== 'step' || inspectedStep?.kind !== 'subagent') {
      setSubagentHistory(null);
      setSubagentError(null);
      setSubagentLoading(false);
      return;
    }
    const childId =
      inspectedStep.segment.item.referenceSessionId || inspectedStep.segment.item.sessionId;
    if (!childId) return;
    void loadSubagentHistory(childId, 0, false);
  }, [activeSheet, inspectedStep, loadSubagentHistory]);

  const handleLoadEarlier = useCallback(async () => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    capturePrependAnchor();
    try {
      await onLoadEarlierHistory(snapshot.id);
    } finally {
      setLoadingEarlier(false);
    }
  }, [loadingEarlier, capturePrependAnchor, onLoadEarlierHistory, snapshot.id]);

  const handleSend = useCallback(
    async (text: string, attachments: RemoteAcpAttachment[]) => {
      if (sending || !capabilities.canWriteSession) return;
      const sub = draftStore.begin(snapshot, false);
      if (!sub) return;
      setSending(true);
      try {
        await remoteRpc.acpSendPrompt(snapshot.id, text, attachments, hostId);
        draftStore.finish(sub, 'consume');
        scrollToBottom('smooth');
      } catch (err) {
        const norm = normalizeCommandError(err);
        draftStore.finish(sub, sendRejected(norm.code) ? 'release' : 'unknown');
        onToast(norm.message);
      } finally {
        setSending(false);
      }
    },
    [sending, capabilities.canWriteSession, draftStore, snapshot, hostId, scrollToBottom, onToast],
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
        const norm = normalizeCommandError(err);
        draftStore.finish(sub, sendRejected(norm.code) ? 'release' : 'unknown');
        onToast(norm.message);
      } finally {
        setSending(false);
      }
    },
    [sending, capabilities.canWriteSession, draftStore, snapshot, hostId, onToast],
  );

  // R1: Verify pending submission against fresh desktop snapshot (never silently resend!)
  const handleCheckPendingDelivery = async () => {
    const sub = draft.submission;
    if (!sub || checkingDelivery) return;
    setCheckingDelivery(true);
    try {
      const fresh = await onRefreshSnapshot(snapshot.id, true);
      if (!fresh || fresh.seq < sub.seq) {
        setDeliveryCheckResult('stale');
        onToast(t('chat.sendPendingCheckFailed'));
        return;
      }
      const outcome = checkSubmission(sub, fresh);
      setDeliveryCheckResult(outcome);
      if (outcome === 'stale') {
        onToast(t('chat.sendPendingCheckFailed'));
      }
    } catch {
      setDeliveryCheckResult('stale');
      onToast(t('chat.sendPendingCheckFailed'));
    } finally {
      setCheckingDelivery(false);
    }
  };

  const handleQuoteMessage = useCallback(
    (text: string) => {
      const quoted = text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      draftStore.setDraftText((prev) =>
        prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${quoted}\n` : `${quoted}\n`,
      );
      onToast(t('chat.quoteToDraft'));
    },
    [draftStore, onToast, t],
  );

  const handleInsertReviewDraft = useCallback(
    (reviewText: string) => {
      const trimmed = reviewText.trim();
      if (!trimmed) return;
      draftStore.setDraftText((prev) =>
        prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${trimmed}` : trimmed,
      );
      if (!wideSplit) {
        setChangesOpen(false);
      }
    },
    [draftStore, wideSplit],
  );

  const handleRewindComplete = useCallback(async () => {
    await onRefreshSnapshot(snapshot.id, true);
  }, [onRefreshSnapshot, snapshot.id]);

  const handleStop = useCallback(async () => {
    try {
      await remoteRpc.acpStopTurn(snapshot.id, hostId);
      setStoppingSince((prev) => prev ?? Date.now());
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  }, [snapshot.id, hostId, onToast]);

  const handleForceStop = useCallback(async () => {
    try {
      await remoteRpc.acpForceStop(
        snapshot.id,
        snapshot.foreground?.actionTurnId ?? undefined,
        hostId,
      );
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  }, [snapshot.id, snapshot.foreground?.actionTurnId, hostId, onToast]);

  const handleRenameSubmit = async () => {
    const trimmed = renameDraft.trim();
    if (!trimmed || menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpRenameSession(snapshot.id, trimmed, hostId);
      await onRefreshSnapshot(snapshot.id, false);
      setRenaming(false);
      setActiveSheet(null);
      onToast(t('common.save'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleCompact = async () => {
    if (menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpCompact(snapshot.id, hostId);
      setActiveSheet(null);
      onToast(t('chat.compacting'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleSetPermissionProfile = async (target: PermissionProfileValue) => {
    const check = evaluatePermissionProfileSwitch({
      current: permProfile,
      target,
      capabilities,
      locked: Boolean(snapshot.permissionProfileLocked),
      autoApproveToggle: snapshot.autoApproveToggle,
    });
    if (!check.allowed) {
      onToast(t('wb.readonlyHint'));
      return;
    }
    if (target === permProfile || menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpSetPermissionProfile(snapshot.id, target, hostId);
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleToggleArchive = async () => {
    if (menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpSetArchived(snapshot.id, !snapshot.archived, hostId);
      await onRefreshSnapshot(snapshot.id, false);
      setActiveSheet(null);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleCloseSession = async () => {
    if (menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpClose(snapshot.id, hostId);
      setConfirmClose(false);
      setActiveSheet(null);
      onSessionClosed(snapshot.id);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleChangeConfig = async (
    target: { kind: 'mode' } | { kind: 'config'; configId: string },
    value: string | boolean,
  ) => {
    try {
      if (target.kind === 'mode') {
        await remoteRpc.acpSetMode(snapshot.id, String(value), hostId);
      } else {
        await remoteRpc.acpSetConfig(snapshot.id, target.configId, value, hostId);
      }
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  };

  const handleEndedRecovery = async (action: 'resume' | 'reconnect') => {
    try {
      const updated =
        action === 'resume'
          ? await remoteRpc.acpResumeSession(snapshot.id, hostId)
          : await remoteRpc.acpReconnect(snapshot.id, hostId);
      onApplySnapshot(updated);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  };

  // Queue item handlers (all pass explicit hostId)
  const handleQueueSaveEdit = async (itemId: string) => {
    const trimmed = editingQueueText.trim();
    if (!trimmed || queueBusy) return;
    setQueueBusy(true);
    try {
      await remoteRpc.acpQueueUpdate(snapshot.id, itemId, trimmed, hostId);
      setEditingQueueId(null);
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setQueueBusy(false);
    }
  };

  const handleQueueReorder = async (itemId: string, delta: -1 | 1) => {
    if (queueBusy) return;
    setQueueBusy(true);
    try {
      await remoteRpc.acpQueueReorder(snapshot.id, itemId, delta, hostId);
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setQueueBusy(false);
    }
  };

  const handleQueueSendNow = async (itemId: string, steer: boolean) => {
    if (queueBusy) return;
    setQueueBusy(true);
    try {
      const action =
        steer && queueSupportsSteer
          ? turnAction(
              snapshot,
              capabilities.canWriteSession,
              'guide',
              snapshot.foreground?.actionTurnId,
              false,
            ) ?? undefined
          : undefined;
      await remoteRpc.acpQueueSendNow(snapshot.id, itemId, action, hostId);
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setQueueBusy(false);
    }
  };

  const handleQueueRemove = async (itemId: string) => {
    if (queueBusy) return;
    setQueueBusy(true);
    try {
      await remoteRpc.acpQueueRemove(snapshot.id, itemId, hostId);
      if (editingQueueId === itemId) setEditingQueueId(null);
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setQueueBusy(false);
    }
  };

  const renderChangesNode = (embedded: boolean) => {
    if (renderChanges) {
      return renderChanges({
        sessionId: snapshot.id,
        hostId,
        refreshToken: worktreeRefreshToken,
        directory: snapshot.directory,
        capabilities,
        embedded,
        onInsertReviewDraft: handleInsertReviewDraft,
        onRewindComplete: handleRewindComplete,
        onBack: () => {
          pendingChangesFocusRestoreRef.current = true;
          setChangesOpen(false);
          setChangesExpanded(false);
        },
        onToast,
      });
    }
    return (
      <ChangesScreen
        sessionId={snapshot.id}
        hostId={hostId}
        refreshToken={worktreeRefreshToken}
        directory={snapshot.directory}
        capabilities={capabilities}
        embedded={embedded}
        onInsertReviewDraft={handleInsertReviewDraft}
        onRewindComplete={handleRewindComplete}
        onBack={() => {
          pendingChangesFocusRestoreRef.current = true;
          setChangesOpen(false);
          setChangesExpanded(false);
        }}
        onToast={onToast}
      />
    );
  };

  const pendingSubmission = draft.submission && !draft.sending ? draft.submission : null;
  const deliveryStatusMessage =
    deliveryCheckResult === 'queued'
      ? t('acp.delivery.queued')
      : deliveryCheckResult === 'message'
        ? t('acp.delivery.message')
        : deliveryCheckResult === 'absent'
          ? t('acp.delivery.absent')
          : deliveryCheckResult === 'stale'
            ? t('chat.sendPendingCheckFailed')
            : t('chat.sendPendingBody');

  const renderToolDetail = (tool: AcpToolCall) => {
    const contentBlocks = tool.content ?? [];
    return (
      <div className={styles.detailStack}>
        <div className={styles.detailTitleRow}>
          <div className={styles.detailTitle}>{tool.title || tool.callId}</div>
          <span className={styles.detailStatusBadge}>{tool.status}</span>
        </div>

        {tool.locations && tool.locations.length > 0 && (
          <div className={styles.locationChips}>
            {tool.locations.map((loc, idx) => (
              <span key={`${loc.path}-${idx}`} className={styles.locationChip}>
                {loc.path}
                {loc.line != null ? `:${loc.line}` : ''}
              </span>
            ))}
          </div>
        )}

        {contentBlocks.map((part, idx) => {
          if (part.type === 'text') {
            return (
              <pre key={idx} className={styles.detailPre}>
                {part.text}
              </pre>
            );
          }
          if (part.type === 'diff') {
            return (
              <ToolDetailDiffBlock
                key={idx}
                path={part.path}
                oldPath={part.oldPath}
                change={part.change}
                oldText={part.oldText}
                newText={part.newText}
                isBinary={part.isBinary}
                truncated={part.truncated}
              />
            );
          }
          if (part.type === 'terminal') {
            const term = (snapshot.terminals ?? []).find((x) => x.terminalId === part.terminalId);
            return (
              <div key={idx} className={styles.termBlock} data-testid="tool-detail-terminal">
                <div className={styles.termBlockHead}>
                  <IconTerminal size={13} />
                  <span className={styles.termCmd}>{term?.command || part.terminalId}</span>
                  <span className={styles.detailStatusBadge}>
                    {term?.exitStatus
                      ? term.exitStatus.exitCode != null
                        ? t('acp.tool.terminalExit', { code: term.exitStatus.exitCode })
                        : term.exitStatus.signal
                          ? t('acp.tool.terminalSignal', { signal: term.exitStatus.signal })
                          : t('wb.state.exited')
                      : t('acp.tool.terminalLive')}
                  </span>
                </div>
                {term?.output && <pre className={styles.detailPre}>{term.output}</pre>}
              </div>
            );
          }
          if (part.type === 'image' && part.mediaId) {
            return (
              <LazyMediaImage
                key={idx}
                hostId={hostId}
                sessionId={snapshot.id}
                mediaId={part.mediaId}
                mimeType={part.mimeType}
                onPreview={setPreviewMedia}
              />
            );
          }
          if (part.type === 'session') {
            return (
              <div key={idx} className={styles.detailProse}>
                {t('acp.tool.sessionRef', { id: part.sessionId })}
              </div>
            );
          }
          return null;
        })}

        {tool.rawInput && <pre className={styles.detailPre}>{tool.rawInput}</pre>}
        {tool.output?.text && <pre className={styles.detailPre}>{tool.output.text}</pre>}
      </div>
    );
  };

  const chatPane = (
    <div
      className={`${styles.page} ${chatPaneHidden ? styles.paneHidden : ''}`}
      aria-hidden={chatPaneHidden || undefined}
      data-testid="chat-screen"
    >
      {/* Immersive Chat Top Bar */}
      <header className={styles.header}>
        <button
          type="button"
          className={styles.iconBtn}
          onClick={onBack}
          aria-label={t('common.back')}
          data-testid="chat-back-btn"
        >
          <IconChevronLeft size={22} />
        </button>

        <div className={styles.titleWrap}>
          <div className={styles.title} data-testid="chat-title">{title}</div>
          <div className={styles.subtitle}>
            {turnActive && <span className={styles.liveDot} aria-hidden="true" />}
            <span>{toolName}</span>
            <span className={styles.sep}>·</span>
            <span className={styles.subDir}>{dirName}</span>
          </div>
        </div>

        <button
          type="button"
          className={`${styles.iconBtn} ${searchOpen ? styles.iconBtnActive : ''}`}
          onClick={() => {
            setSearchOpen((prev) => {
              if (prev) setSearchQuery('');
              return !prev;
            });
          }}
          aria-label={t('acp.tools.search')}
          data-testid="chat-search-btn"
        >
          <IconSearch size={18} />
        </button>

        <button
          ref={changesBtnRef}
          type="button"
          className={`${styles.changesBtn} ${wideSplit && changesOpen ? styles.iconBtnActive : ''}`}
          onClick={() => {
            if (wideSplit) {
              if (!changesOpen) {
                changesTriggerRef.current = changesBtnRef.current;
              }
              setChangesOpen((v) => !v);
              setChangesExpanded(false);
            } else {
              changesTriggerRef.current = changesBtnRef.current;
              setChangesOpen(true);
            }
          }}
          aria-label={wideSplit ? t('layout.splitChanges') : t('chat.changes')}
          data-testid="chat-changes-btn"
        >
          {wideSplit ? <IconPanelRight size={19} /> : <IconFileDiff size={19} />}
          {diffBadgeCount > 0 && (
            <span className={styles.changesBadge} data-testid="chat-changes-badge">
              {diffBadgeCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          onClick={() => {
            setRenaming(false);
            setConfirmClose(false);
            setRenameDraft(title);
            setActiveSheet('menu');
          }}
          aria-label={t('chat.menu')}
          data-testid="chat-menu-btn"
        >
          <IconMoreHorizontal size={20} />
        </button>
      </header>

      {/* In-chat Search Bar (R2) */}
      {searchOpen && (
        <div className={styles.searchBar} data-testid="chat-search-bar">
          <input
            type="search"
            className={styles.searchInput}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                stepSearchMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setSearchOpen(false);
                setSearchQuery('');
              }
            }}
            placeholder={t('chat.searchPlaceholder')}
            autoFocus
            data-testid="chat-search-input"
          />
          {searchQuery.trim() && (
            <span className={styles.searchCount} data-testid="chat-search-count">
              {searchMatches.length > 0
                ? t('chat.searchCount', {
                    current: Math.min(searchMatchCursor + 1, searchMatches.length),
                    total: searchMatches.length,
                  })
                : t('chat.searchNoMatches')}
            </span>
          )}
          <button
            type="button"
            className={styles.searchNavBtn}
            disabled={searchMatches.length === 0}
            onClick={() => stepSearchMatch(-1)}
            aria-label={t('chat.searchPrev')}
            data-testid="chat-search-prev"
          >
            <IconChevronUp size={15} />
          </button>
          <button
            type="button"
            className={styles.searchNavBtn}
            disabled={searchMatches.length === 0}
            onClick={() => stepSearchMatch(1)}
            aria-label={t('chat.searchNext')}
            data-testid="chat-search-next"
          >
            <IconChevronDown size={15} />
          </button>
          {historyPagination?.hasMoreHistory && (
            <button
              type="button"
              className={styles.searchLoadBtn}
              disabled={loadingEarlier}
              onClick={() => void handleLoadEarlier()}
              data-testid="chat-search-load-more"
            >
              {t('chat.searchLoadMore')}
            </button>
          )}
          <button
            type="button"
            className={styles.searchNavBtn}
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery('');
            }}
            aria-label={t('common.close')}
            data-testid="chat-search-close"
          >
            <IconX size={15} />
          </button>
        </div>
      )}

      {/* Quiet inline status strips ONLY when needed */}
      {capabilities.isReadOnly && (
        <div className={styles.statusStrip} data-testid="chat-readonly-strip">
          <IconLock size={13} />
          <span>{t('chat.composerReadonly')}</span>
        </div>
      )}

      {!capabilities.isReadOnly && connectionStatus.state === 'host_offline' && (
        <div className={styles.statusStrip}>
          <span>{t('home.offlineRetry')}</span>
          <button
            type="button"
            className={styles.stripAction}
            onClick={onRetryConnect}
          >
            <IconRefresh size={12} />
            <span>{t('common.retry')}</span>
          </button>
        </div>
      )}

      {/* Scrollable Conversation Timeline */}
      <div className={styles.timelineHost}>
        <div ref={scrollRef} className={styles.timelineScroll} data-testid="chat-scroll-container">
          <ChatTimeline
            hostId={hostId}
            snapshot={snapshot}
            segments={segments}
            scrollElementRef={scrollRef}
            historyPagination={historyPagination}
            loadingEarlier={loadingEarlier}
            canQuote={live && capabilities.canWriteSession}
            searchQuery={searchOpen ? searchQuery : ''}
            searchMatchIndices={searchOpen ? searchMatchSet : undefined}
            activeSearchSegmentIndex={activeSearchSegmentIndex}
            searchScrollToken={searchScrollToken}
            onLoadEarlier={() => void handleLoadEarlier()}
            onInspectStep={(step) => {
              setInspectedStep(step);
              setActiveSheet('step');
            }}
            onQuoteMessage={handleQuoteMessage}
            onPreviewMedia={setPreviewMedia}
            onToast={onToast}
          />
        </div>

        {showJumpPill && (
          <button
            type="button"
            className={styles.jumpPill}
            onClick={() => scrollToBottom('smooth')}
            data-testid="chat-jump-bottom-btn"
          >
            <IconArrowDown size={14} />
            <span>
              {unreadCount > 0
                ? t('chat.unreadJump', { count: unreadCount })
                : t('chat.jumpBottom')}
            </span>
          </button>
        )}
      </div>

      {/* One-Tap Approval & Question Dock directly in Chat bottom dock */}
      <ApprovalDock
        hostId={hostId}
        snapshot={snapshot}
        secretNotices={secretNotices}
        capabilities={capabilities}
        onSettled={async () => {
          await onRefreshSnapshot(snapshot.id, false);
        }}
        onToast={onToast}
      />

      {/* R1: Persistent Send Receipt Verification Bar (survives reload, never silently resends) */}
      {pendingSubmission && (
        <div className={styles.pendingBar} data-testid="send-pending-bar" role="status">
          <div className={styles.pendingHead}>
            <IconAlertTriangle size={15} className={styles.pendingIcon} />
            <span className={styles.pendingTitle}>{t('chat.sendPendingTitle')}</span>
          </div>
          <div className={styles.pendingBody} data-testid="send-pending-status">
            {deliveryStatusMessage}
          </div>
          {pendingSubmission.text.trim() && (
            <div className={styles.pendingSnippet}>{pendingSubmission.text.trim()}</div>
          )}
          {pendingSubmission.attachmentIds.length > 0 && (
            <div className={styles.pendingMeta}>
              {t('acp.delivery.attachments', { count: pendingSubmission.attachmentIds.length })}
            </div>
          )}
          <div className={styles.pendingActions}>
            <button
              type="button"
              className={styles.pendingPrimaryBtn}
              disabled={checkingDelivery}
              onClick={() => void handleCheckPendingDelivery()}
              data-testid="send-pending-check-btn"
            >
              {checkingDelivery ? t('chat.sendPendingChecking') : t('chat.sendPendingCheck')}
            </button>
            <button
              type="button"
              className={styles.pendingSecBtn}
              disabled={checkingDelivery}
              onClick={() => {
                draftStore.finish(pendingSubmission, 'consume');
                setDeliveryCheckResult(null);
              }}
              data-testid="send-pending-confirm-sent-btn"
            >
              {t('chat.sendPendingConfirmSent')}
            </button>
            <button
              type="button"
              className={styles.pendingSecBtn}
              disabled={checkingDelivery}
              onClick={() => {
                draftStore.finish(pendingSubmission, 'release');
                setDeliveryCheckResult(null);
              }}
              data-testid="send-pending-unlock-btn"
            >
              {t('chat.sendPendingUnlock')}
            </button>
          </div>
        </div>
      )}

      {/* Missing attachments recovery strip (prevents permanent composer lock after reload) */}
      {!pendingSubmission && draft.missing.length > 0 && (
        <div className={styles.statusStrip} data-testid="draft-missing-bar">
          <span>{t('acp.delivery.missing', { count: draft.missing.length })}</span>
          <button
            type="button"
            className={styles.stripAction}
            onClick={() => draftStore.discardMissing()}
            data-testid="draft-remove-missing-btn"
          >
            {t('acp.delivery.removeMissing')}
          </button>
        </div>
      )}

      {/* Ended Session Recovery Strip or Clean Thumb-Friendly Composer */}
      {!live ? (
        <div className={styles.endedBar} data-testid="chat-ended-bar">
          <span className={styles.endedText}>{t('chat.composerEnded')}</span>
          {capabilities.canControl && (
            <div className={styles.endedActions}>
              {snapshot.agent?.sessionCapabilities?.resume && (
                <button
                  type="button"
                  className={styles.endedPrimaryBtn}
                  onClick={() => void handleEndedRecovery('resume')}
                >
                  {t('chat.endedResume')}
                </button>
              )}
              <button
                type="button"
                className={styles.endedSecondaryBtn}
                onClick={() => void handleEndedRecovery('reconnect')}
              >
                {t('chat.endedReconnect')}
              </button>
            </div>
          )}
        </div>
      ) : (
        <ChatComposer
          hostId={hostId}
          snapshot={snapshot}
          turnActive={turnActive}
          capabilities={capabilities}
          draftText={draft.text}
          draftImages={draft.images}
          sending={sending || Boolean(draft.sending)}
          submissionLocked={Boolean(draft.submission)}
          stoppingSince={stoppingSince}
          onDraftTextChange={(next) => draftStore.setDraftText(next)}
          onAddImages={(added: DraftImageItem[]) =>
            draftStore.setDraftImages((prev) => [...prev, ...added])
          }
          onRemoveImage={(id) =>
            draftStore.setDraftImages((prev) => prev.filter((img) => img.id !== id))
          }
          onSend={handleSend}
          onQueueOrSteer={handleQueueOrSteer}
          onStop={handleStop}
          onForceStop={handleForceStop}
          onOpenConfigSheet={() => setActiveSheet('config')}
          onOpenQueueSheet={() => setActiveSheet('queue')}
          onToast={onToast}
        />
      )}

      {/* Compact Session '···' Sheet (ONLY 4 essential actions — zero nested sheets!) */}
      <BottomSheet
        open={activeSheet === 'menu'}
        onClose={() => setActiveSheet(null)}
        title={t('chat.menu')}
        testId="session-menu-sheet"
      >
        <div className={styles.menuStack}>
          {/* 1. Rename (inline inside sheet) */}
          {renaming ? (
            <div className={styles.inlineBox} data-testid="session-rename-box">
              <input
                type="text"
                className={styles.renameInput}
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                placeholder={t('chat.renamePlaceholder')}
                autoFocus
                data-testid="session-rename-input"
              />
              <div className={styles.inlineBtns}>
                <button
                  type="button"
                  className={styles.sheetSecBtn}
                  onClick={() => setRenaming(false)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className={styles.sheetPriBtn}
                  disabled={menuBusy || !renameDraft.trim()}
                  onClick={() => void handleRenameSubmit()}
                  data-testid="session-rename-save-btn"
                >
                  {t('common.save')}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className={styles.menuRow}
              disabled={!capabilities.canManageSession}
              onClick={() => {
                setRenameDraft(title);
                setRenaming(true);
              }}
              data-testid="menu-action-rename"
            >
              <IconEdit size={18} />
              <span>{t('chat.rename')}</span>
            </button>
          )}

          {/* 2. Compact Context */}
          {live && (
            <button
              type="button"
              className={styles.menuRow}
              disabled={!capabilities.canManageSession || menuBusy}
              onClick={() => void handleCompact()}
              data-testid="menu-action-compact"
            >
              <IconMinimize size={18} />
              <span>{t('chat.compact')}</span>
            </button>
          )}

          {/* 3. Permission Mode (single unified 3-way selector) */}
          <div className={styles.permSection} data-testid="menu-permission-mode">
            <div className={styles.permLabel}>{t('chat.permissionMode')}</div>
            <div className={styles.permSegmented} role="radiogroup" aria-label={t('chat.permissionMode')}>
              {(['manual', 'workspace_safe', 'auto_yolo'] as PermissionProfileValue[]).map((mode) => {
                const check = evaluatePermissionProfileSwitch({
                  current: permProfile,
                  target: mode,
                  capabilities,
                  locked: Boolean(snapshot.permissionProfileLocked),
                  autoApproveToggle: snapshot.autoApproveToggle,
                });
                const label =
                  mode === 'manual'
                    ? t('chat.permManual')
                    : mode === 'workspace_safe'
                      ? t('chat.permWorkspace')
                      : t('chat.permAuto');
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={permProfile === mode}
                    disabled={menuBusy || (!check.allowed && permProfile !== mode)}
                    className={`${styles.permSegBtn} ${permProfile === mode ? styles.permSegActive : ''}`}
                    onClick={() => void handleSetPermissionProfile(mode)}
                    data-testid={`perm-mode-${mode}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. Archive / Close (inline 2-step confirmation) */}
          <button
            type="button"
            className={styles.menuRow}
            disabled={!capabilities.canManageSession || menuBusy}
            onClick={() => void handleToggleArchive()}
            data-testid="menu-action-archive"
          >
            <IconArchive size={18} />
            <span>{snapshot.archived ? t('chat.unarchive') : t('chat.archive')}</span>
          </button>

          {live && (
            confirmClose ? (
              <div className={styles.closeConfirmBox}>
                <div className={styles.closeConfirmText}>{t('chat.closeConfirm')}</div>
                <div className={styles.inlineBtns}>
                  <button
                    type="button"
                    className={styles.sheetSecBtn}
                    onClick={() => setConfirmClose(false)}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.sheetDangerBtn}
                    disabled={menuBusy}
                    onClick={() => void handleCloseSession()}
                    data-testid="menu-confirm-close-btn"
                  >
                    {t('chat.closeSession')}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className={`${styles.menuRow} ${styles.menuRowDanger}`}
                disabled={!capabilities.canManageSession || menuBusy}
                onClick={() => setConfirmClose(true)}
                data-testid="menu-action-close"
              >
                <IconTrash size={18} />
                <span>{t('chat.closeSession')}</span>
              </button>
            )
          )}
        </div>
      </BottomSheet>

      {/* Lightweight Model / Mode / Thought Bottom Sheet */}
      <BottomSheet
        open={activeSheet === 'config'}
        onClose={() => setActiveSheet(null)}
        title={t('chat.modelSettings')}
        testId="composer-config-sheet"
      >
        <div className={styles.configStack}>
          {configSettings.map((setting) => (
            <div key={setting.key} className={styles.configGroup}>
              <div className={styles.configGroupTitle}>{setting.name}</div>
              <div className={styles.configOptions}>
                {setting.type === 'boolean' ? (
                  <>
                    {[true, false].map((flag) => (
                      <button
                        key={String(flag)}
                        type="button"
                        className={`${styles.configOptBtn} ${setting.value === flag ? styles.configOptActive : ''}`}
                        disabled={!capabilities.canControl}
                        onClick={() => {
                          void handleChangeConfig(setting.target, flag);
                          setActiveSheet(null);
                        }}
                      >
                        {flag ? 'ON' : 'OFF'}
                      </button>
                    ))}
                  </>
                ) : (
                  setting.options.map((opt) => {
                    const active = opt.value === setting.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        className={`${styles.configOptBtn} ${active ? styles.configOptActive : ''}`}
                        disabled={!capabilities.canControl}
                        onClick={() => {
                          void handleChangeConfig(setting.target, opt.value);
                          setActiveSheet(null);
                        }}
                        data-testid={`config-opt-${setting.key}-${opt.value}`}
                      >
                        {opt.name}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ))}
        </div>
      </BottomSheet>

      {/* Queue Sheet (R5: edit, reorder, steer/send now, remove — all with explicit hostId) */}
      <BottomSheet
        open={activeSheet === 'queue'}
        onClose={() => {
          setActiveSheet(null);
          setEditingQueueId(null);
        }}
        title={t('chat.queueTitle')}
        testId="chat-queue-sheet"
      >
        <div className={styles.queueStack}>
          {(snapshot.queue?.items ?? []).length === 0 ? (
            <div className={styles.emptyQueue}>{t('chat.queueEmpty')}</div>
          ) : (
            <>
              {capabilities.canWriteSession && (
                <button
                  type="button"
                  className={styles.queueToggleBtn}
                  disabled={queueBusy}
                  onClick={() =>
                    void remoteRpc
                      .acpQueueSetPaused(snapshot.id, !snapshot.queue?.paused, hostId)
                      .then(() => onRefreshSnapshot(snapshot.id, false))
                      .catch((e) => onToast(normalizeCommandError(e).message))
                  }
                  data-testid="queue-pause-toggle-btn"
                >
                  {snapshot.queue?.paused ? <IconPlay size={14} /> : <IconPause size={14} />}
                  <span>
                    {snapshot.queue?.paused ? t('chat.queueResume') : t('chat.queuePause')}
                  </span>
                </button>
              )}
              {(snapshot.queue?.items ?? []).map((item, idx, list) => {
                const isEditing = editingQueueId === item.id;
                return (
                  <div key={item.id} className={styles.queueCard} data-testid={`queue-item-${item.id}`}>
                    {isEditing ? (
                      <div className={styles.queueEditBox}>
                        <textarea
                          className={styles.queueEditInput}
                          rows={3}
                          value={editingQueueText}
                          onChange={(e) => setEditingQueueText(e.target.value)}
                          data-testid={`queue-edit-input-${item.id}`}
                        />
                        <div className={styles.inlineBtns}>
                          <button
                            type="button"
                            className={styles.sheetSecBtn}
                            onClick={() => setEditingQueueId(null)}
                          >
                            {t('common.cancel')}
                          </button>
                          <button
                            type="button"
                            className={styles.sheetPriBtn}
                            disabled={queueBusy || !editingQueueText.trim()}
                            onClick={() => void handleQueueSaveEdit(item.id)}
                            data-testid={`queue-save-${item.id}`}
                          >
                            {t('chat.queueSave')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className={styles.queueCardText}>{item.text}</div>
                        {capabilities.canWriteSession && (
                          <div className={styles.queueCardBtns}>
                            <button
                              type="button"
                              className={styles.queueMiniBtn}
                              disabled={queueBusy || idx === 0}
                              onClick={() => void handleQueueReorder(item.id, -1)}
                              aria-label={t('chat.queueMoveUp')}
                              data-testid={`queue-up-${item.id}`}
                            >
                              <IconChevronUp size={14} />
                            </button>
                            <button
                              type="button"
                              className={styles.queueMiniBtn}
                              disabled={queueBusy || idx === list.length - 1}
                              onClick={() => void handleQueueReorder(item.id, 1)}
                              aria-label={t('chat.queueMoveDown')}
                              data-testid={`queue-down-${item.id}`}
                            >
                              <IconChevronDown size={14} />
                            </button>
                            <button
                              type="button"
                              className={styles.sheetSecBtn}
                              disabled={queueBusy}
                              onClick={() => {
                                setEditingQueueId(item.id);
                                setEditingQueueText(item.text);
                              }}
                              data-testid={`queue-edit-${item.id}`}
                            >
                              {t('chat.queueEdit')}
                            </button>
                            {turnActive && queueSupportsSteer ? (
                              <button
                                type="button"
                                className={styles.sheetPriBtn}
                                disabled={queueBusy}
                                onClick={() => void handleQueueSendNow(item.id, true)}
                                data-testid={`queue-steer-${item.id}`}
                              >
                                {t('chat.queueSteerNow')}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className={styles.sheetSecBtn}
                                disabled={queueBusy}
                                onClick={() => void handleQueueSendNow(item.id, false)}
                                data-testid={`queue-send-now-${item.id}`}
                              >
                                {t('chat.queueSendNow')}
                              </button>
                            )}
                            <button
                              type="button"
                              className={styles.sheetDangerGhost}
                              disabled={queueBusy}
                              onClick={() => void handleQueueRemove(item.id)}
                              data-testid={`queue-remove-${item.id}`}
                            >
                              {t('common.delete')}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>
      </BottomSheet>

      {/* Step / Subagent Detail Sheet (R2: structured tool.content + lazy acpSubagentHistory) */}
      <BottomSheet
        open={activeSheet === 'step' && inspectedStep !== null}
        onClose={() => {
          setActiveSheet(null);
          setInspectedStep(null);
        }}
        title={
          inspectedStep?.kind === 'subagent'
            ? t('chat.subagentDetailTitle')
            : t('chat.stepDetailTitle')
        }
        testId="step-detail-sheet"
      >
        {inspectedStep?.kind === 'tool' && renderToolDetail(inspectedStep.item)}
        {inspectedStep?.kind === 'thought' && (
          <div className={styles.detailProse}>{inspectedStep.text}</div>
        )}
        {inspectedStep?.kind === 'subagent' && (() => {
          const sub = inspectedStep.segment.item;
          const childId = sub.referenceSessionId || sub.sessionId;
          const historyItems = subagentHistory?.items ?? [];
          return (
            <div className={styles.detailStack}>
              <div className={styles.detailTitle}>{sub.title || sub.sessionId}</div>
              {(sub.role || sub.agentType || sub.model || sub.workspace) && (
                <div className={styles.locationChips}>
                  {sub.role && <span className={styles.locationChip}>{sub.role}</span>}
                  {sub.agentType && <span className={styles.locationChip}>{sub.agentType}</span>}
                  {sub.model && <span className={styles.locationChip}>{sub.model}</span>}
                  {sub.workspace && <span className={styles.locationChip}>{sub.workspace}</span>}
                </div>
              )}
              {sub.description && <div className={styles.detailProse}>{sub.description}</div>}
              {sub.summary && <pre className={styles.detailPre}>{sub.summary}</pre>}

              <div className={styles.subagentHistorySection} data-testid="subagent-history-list">
                <div className={styles.subagentHistoryHead}>
                  <span className={styles.permLabel}>{t('acp.subagent.transcriptHeading')}</span>
                  {childId && (
                    <button
                      type="button"
                      className={styles.stripAction}
                      disabled={subagentLoading}
                      onClick={() => void loadSubagentHistory(childId, 0, false)}
                      data-testid="subagent-history-reload-btn"
                    >
                      <IconRefresh size={12} />
                      <span>{t('common.refresh')}</span>
                    </button>
                  )}
                </div>

                {subagentLoading && historyItems.length === 0 ? (
                  <div className={styles.detailProse}>{t('chat.subagentLoading')}</div>
                ) : subagentError && historyItems.length === 0 ? (
                  <div className={styles.subagentErrRow}>
                    <span>{subagentError}</span>
                    {childId && (
                      <button
                        type="button"
                        className={styles.sheetSecBtn}
                        onClick={() => void loadSubagentHistory(childId, 0, false)}
                      >
                        {t('common.retry')}
                      </button>
                    )}
                  </div>
                ) : historyItems.length === 0 ? (
                  <div className={styles.detailProse}>{t('chat.subagentEmpty')}</div>
                ) : (
                  <div className={styles.subagentTimeline}>
                    {historyItems.map((entry, idx) => (
                      <Fragment key={entry.id || idx}>
                        {entry.kind === 'message' && entry.text.trim() && (
                          <div className={styles.subagentEntry}>
                            <span className={styles.subagentEntryRole}>{entry.role}</span>
                            <div className={styles.subagentEntryText}>{entry.text}</div>
                          </div>
                        )}
                        {entry.kind === 'tool' && (
                          <div className={styles.subagentEntry}>
                            <span className={styles.subagentEntryRole}>
                              {entry.toolKind} · {entry.status}
                            </span>
                            <div className={styles.subagentEntryText}>
                              {entry.title || entry.callId}
                            </div>
                            {entry.output?.text && (
                              <pre className={styles.detailPre}>{entry.output.text}</pre>
                            )}
                          </div>
                        )}
                        {entry.kind === 'notice' && entry.text.trim() && (
                          <div className={styles.subagentEntry}>
                            <div className={styles.subagentEntryText}>{entry.text}</div>
                          </div>
                        )}
                      </Fragment>
                    ))}
                    {subagentHistory?.truncated && (
                      <div className={styles.detailProse}>{t('acp.subagent.historyTruncated')}</div>
                    )}
                    {childId && subagentHistory?.nextOffset != null && (
                      <button
                        type="button"
                        className={styles.sheetSecBtn}
                        disabled={subagentLoading}
                        onClick={() =>
                          void loadSubagentHistory(childId, subagentHistory.nextOffset ?? 0, true)
                        }
                        data-testid="subagent-history-more-btn"
                      >
                        {t('acp.subagent.historyLoadMoreCount', {
                          loaded: historyItems.length,
                          total: subagentHistory.totalItems,
                        })}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })()}
      </BottomSheet>

      {/* Fullscreen Media Lightbox Overlay (R2) */}
      {previewMedia && (
        <div
          className={styles.lightboxOverlay}
          role="dialog"
          aria-modal="true"
          aria-label={t('chat.mediaPreviewTitle')}
          onClick={() => setPreviewMedia(null)}
          data-testid="media-lightbox"
        >
          <button
            type="button"
            className={styles.lightboxCloseBtn}
            onClick={(e) => {
              e.stopPropagation();
              setPreviewMedia(null);
            }}
            aria-label={t('common.close')}
            data-testid="media-lightbox-close"
          >
            <IconX size={20} />
          </button>
          <img
            src={`data:${previewMedia.mimeType};base64,${previewMedia.dataBase64}`}
            alt={previewMedia.alt}
            className={styles.lightboxImg}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );

  // Always keep chatPane mounted in a stable root shell so scrollRef, useStickyScroll listeners,
  // virtualizer measurements, and reading position survive narrow Changes overlays and orientation changes.
  return (
    <div
      className={styles.splitShell}
      data-testid={wideChangesVisible ? 'chat-split-shell' : undefined}
    >
      {chatPane}
      {narrowChangesOverlay && (
        <div className={styles.fullChangesOverlay} data-testid="chat-changes-overlay">
          {renderChangesNode(false)}
        </div>
      )}
      {wideChangesVisible && (
        <aside
          className={`${styles.splitChangesPane} ${changesExpanded ? styles.splitChangesExpanded : ''}`}
          data-testid="chat-changes-pane"
        >
          <div className={styles.splitChangesBar}>
            <button
              ref={splitChangesExpandBtnRef}
              type="button"
              className={styles.stripAction}
              onClick={() => setChangesExpanded((v) => !v)}
              data-testid="split-changes-expand-btn"
            >
              {changesExpanded ? t('layout.collapseDiff') : t('layout.expandDiff')}
            </button>
          </div>
          <div className={styles.splitChangesBody}>{renderChangesNode(true)}</div>
        </aside>
      )}
    </div>
  );
}

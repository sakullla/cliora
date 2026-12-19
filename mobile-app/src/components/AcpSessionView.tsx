import { reconcileReviewQueue, reviewReceipt } from '@cliora/features/sessions/acp/diffCommentsModel';
import { useRunningSend } from '@cliora/components/RunningSend';
import { forceStopAvailable, type TurnAction } from '@cliora/lib/acpSendPolicy';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { acpHasTopLevelTimelinePlan, acpIsLive, acpTurnActive } from '@cliora/features/sessions/acpSession';
import { collectBatchablePermissions } from '@cliora/features/sessions/acp/acpBatchApproval';
import { sanitizeExportToolInput } from '@cliora/features/sessions/acp/acpExport';
import { acpDisplayVars } from '@cliora/features/sessions/acp/acpDisplay';
import {
  createAcpRateTracker,
  EMPTY_ACP_RATE_READING,
  observeAcpRate,
  RATE_TICK_MS,
  tickAcpRate,
  type AcpRateReading,
} from '@cliora/features/sessions/acp/acpRate';
import { searchAcpTimeline, type AcpFindMatch } from '@cliora/features/sessions/acp/acpSearch';
import type { AcpRegenerateTarget } from '@cliora/features/sessions/acp/acpSummary';
import { hasCompactCommand, normalizePlanStatus } from '@cliora/features/sessions/acp/acpView';
import type { AskUserQuestionItem } from '@cliora/features/sessions/acp/askUserModel';
import {
  baseName,
  insertMention,
  mentionQuery,
  nextRateFits,
  slashQuery,
} from '@cliora/features/sessions/acp/composerModel';
import type { AcpAvailableCommand, AcpMessage } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import {
  buildEffectiveElicitationContent,
  evaluatePermissionProfileSwitch,
  extractDirectoryBasename,
  formatRemainingCountdown,
  formatShortSessionId,
  formatToolDisplayName,
  isPersistentPermissionOptionKind,
  resolveSessionPermissionProfile,
  validateImageAttachment,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
} from '../models/companionModels';
import { checkSubmission, composerDraft, sendRejected } from '../models/composerDraft';
import type {
  AcpAccess,
  AcpCancelWorkItemKind,
  AcpElicitation,
  AcpPermissionProfile,
  AcpSessionSnapshot,
  AcpTimelineItem,
  RemoteAcpAttachment,
  RemotePromptDocument,
  SecretApprovalReadonlyNotice,
} from '../types/companion';
import { AcpAskUserCard } from './AcpAskUserCard';
import {
  AcpConfigControls,
  AcpEndedRecoveryBar,
  AcpEndpointResumeBar,
  AcpLayer2Bar,
  AcpMentionMenu,
  AcpSlashMenu,
  AcpSuggestionsBar,
  needsEndpointPostReconnectResume,
} from './AcpComposerExtras';
import { AcpContextChip } from './AcpContextChip';
import { AcpDiffRewindPanel, type DiffFileJumpRequest } from './AcpDiffRewindPanel';
import { AcpFileBrowserPanel } from './AcpFileBrowserPanel';
import { AcpQueuePanel } from './AcpQueuePanel';
import {
  AcpExportSheet,
  AcpForkEditSheet,
  AcpNativeHistorySheet,
  AcpOutlineList,
  AcpOutlineSheet,
  AcpRenameSessionSheet,
  AcpSearchBar,
} from './AcpSessionTools';
import { AcpTimelineCards } from './AcpTimelineCards';
import {
  IconArchive,
  IconArrowDown,
  IconArrowUp,
  IconAutoTheme,
  IconBookOpen,
  IconCamera,
  IconChevronDown,
  IconChevronLeft,
  IconDownload,
  IconEdit,
  IconFile,
  IconFileDiff,
  IconFolder,
  IconLayers,
  IconList,
  IconLock,
  IconMinimize,
  IconMoon,
  IconMoreHorizontal,
  IconPanelRight,
  IconRefresh,
  IconSearch,
  IconShield,
  IconStopCircle,
  IconSun,
} from './Icons';
import { MobileSheet } from './MobileSheet';
import { useMobileTheme } from './MobileThemeProvider';
import { PromptPickerSheet } from './PromptPickerSheet';

type AcpSubTab = 'chat' | 'diff' | 'files' | 'queue';
type AcpInspectorTab = 'diff' | 'files' | 'queue' | 'outline';

export type AcpSessionSwitchItem = {
  id: string;
  kind: 'acp' | 'pty';
  title: string;
  toolName: string;
  running: boolean;
  statusLabel: string;
  needsAttention?: boolean;
};

export type AcpSessionViewProps = {
  readingPositions: Map<string, number>;
  snapshot: AcpSessionSnapshot;
  attentionTarget?: { kind: 'approval' | 'answer' };
  secretNotices: SecretApprovalReadonlyNotice[];
  capabilities: CapabilitySet;
  worktreeRefreshToken: number;
  hostId?: string | null;
  hostName?: string | null;
  sessionSwitchItems?: AcpSessionSwitchItem[];
  adapterCatalog?: AdapterCatalogLookupInput;
  diffBadgeCount?: number;
  isWide?: boolean;
  onSwitchSession?: (kind: 'acp' | 'pty', sessionId: string) => void;
  onSessionForked?: (snapshot: AcpSessionSnapshot) => void;
  onSessionClosed?: (sessionId: string) => void;
  onBack: () => void;
  onRefreshSnapshot: (sessionId: string, requireFresh?: boolean) => Promise<AcpSessionSnapshot | null>;
  onToast: (message: string) => void;
};

const FORCE_STOP_UNLOCK_MS = 3000;
const SEND_SHORTCUT_STORAGE_KEY = 'cliora.mobile.sendShortcut';
const ACP_FONT_SIZE_STORAGE_KEY = 'cliora.mobile.acpFontSize';
const ACP_FONT_SIZE_MIN = 12;
const ACP_FONT_SIZE_MAX = 18;
const ACP_FONT_SIZE_DEFAULT = 14;
type SendShortcutMode = 'enter' | 'mod_enter';

function loadAcpFontSize(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return ACP_FONT_SIZE_DEFAULT;
    const raw = Number(window.localStorage.getItem(ACP_FONT_SIZE_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= ACP_FONT_SIZE_MIN && raw <= ACP_FONT_SIZE_MAX) {
      return Math.round(raw);
    }
  } catch {
    // ignore storage errors
  }
  return ACP_FONT_SIZE_DEFAULT;
}

function saveAcpFontSize(size: number): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(ACP_FONT_SIZE_STORAGE_KEY, String(size));
    }
  } catch {
    // ignore storage errors
  }
}

function loadSendShortcutPreference(): SendShortcutMode | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY);
    if (raw === 'enter' || raw === 'mod_enter') return raw;
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveSendShortcutPreference(mode: SendShortcutMode): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SEND_SHORTCUT_STORAGE_KEY, mode);
    }
  } catch {
    // ignore storage errors
  }
}

function isImeEventComposing(
  event: KeyboardEvent | React.KeyboardEvent,
  composingFlag = false,
): boolean {
  if (composingFlag) return true;
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return Boolean(native.isComposing || (native as { keyCode?: number }).keyCode === 229);
}

/**
 * Measures the true rate-free horizontal slack (px) inside `.composer-capsule__toolbar`,
 * mirroring desktop `AcpComposer.tsx::actionsRowRateSlack`:
 * - Uses the inner left tools content width (never the `flex: 1` box width).
 * - Excludes `[data-testid="acp-context-rate-text"]` from the right container width so
 *   expanding/collapsing the inline `≈XX tok/s` figure never self-perturbs the slack.
 */
function utilityRowRateSlack(row: HTMLElement): number {
  const rowRect = row.getBoundingClientRect();
  if (!(rowRect.width > 0)) return Number.NaN;
  const left = row.children[0] as HTMLElement | undefined;
  const right = row.children[1] as HTMLElement | undefined;
  if (!left || !right) return Number.NaN;

  let leftContentWidth = 0;
  for (const child of Array.from(left.children)) {
    const el = child as HTMLElement;
    const width = el.classList.contains('config-pill-strip')
      ? Math.max(el.getBoundingClientRect().width, el.scrollWidth)
      : el.getBoundingClientRect().width;
    if (width > 0) {
      leftContentWidth += width + 4;
    }
  }

  const rightRect = right.getBoundingClientRect();
  const rateText = right.querySelector<HTMLElement>('[data-testid="acp-context-rate-text"]');
  const rateTextWidth = rateText ? rateText.getBoundingClientRect().width + 6 : 0;
  const rightBaseWidth = Math.max(
    0,
    Math.max(rightRect.width, right.scrollWidth) - rateTextWidth,
  );
  const rowGap =
    Number.parseFloat(getComputedStyle(row).columnGap || getComputedStyle(row).gap || '0') || 0;

  return rowRect.width - leftContentWidth - rightBaseWidth - rowGap;
}

export function AcpSessionView({
  snapshot,
  attentionTarget,
  secretNotices,
  capabilities,
  worktreeRefreshToken,
  readingPositions,
  hostId,
  hostName,
  sessionSwitchItems = [],
  adapterCatalog,
  diffBadgeCount,
  isWide = false,
  onSwitchSession,
  onSessionForked,
  onSessionClosed,
  onBack,
  onRefreshSnapshot,
  onToast,
}: AcpSessionViewProps) {
  const { t, locale } = useMobileI18n();
  const { themePreference, cycleTheme } = useMobileTheme();
  const draftHostKey = hostId || hostName || 'default';

  const [subTab, setSubTab] = useState<AcpSubTab>('chat');
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<AcpInspectorTab>('diff');
  const [selectedDiffRequest, setSelectedDiffRequest] = useState<DiffFileJumpRequest | null>(null);
  const [acpFontSize, setAcpFontSize] = useState<number>(() => loadAcpFontSize());
  const [sendShortcutOverride, setSendShortcutOverride] = useState<SendShortcutMode | null>(() =>
    loadSendShortcutPreference(),
  );
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuConfirmClose, setMenuConfirmClose] = useState(false);
  const [promptPickerOpen, setPromptPickerOpen] = useState(false);
  const [planExpanded, setPlanExpanded] = useState(false);

  // Composer & draft persistence (R2, R4, R5)
  const composer = composerDraft(draftHostKey, snapshot.id);
  const draft = useSyncExternalStore(composer.subscribe, composer.read);
  const { text: draftText, images: draftImages, files: draftFiles, submission } = draft;
  const { setDraftText, setDraftImages, setDraftFiles } = composer;
  const [checked, setChecked] = useState<AcpSessionSnapshot | null>(null);
  const [checking, setChecking] = useState(false);
  const imageUnsupported = draftImages.length > 0 && snapshot.agent?.promptCapabilities?.image === false;
  const draftBlocked = Boolean(submission || imageUnsupported || draft.missing.length || draftImages.some(i => !i.dataBase64));
  const [caretPos, setCaretPos] = useState<number>(0);
  const [menuDismissedAt, setMenuDismissedAt] = useState<string | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<Record<string, Record<string, unknown>>>({});

  // Timers & force stop (R3)
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [stoppingSince, setStoppingSince] = useState<number | null>(null);
  const lastActivityAtRef = useRef<number>(Date.now());

  // Dock & scroll
  const [reviewMode, setReviewMode] = useState<'approval' | 'answer' | 'all' | null>(null);
  const [answering, setAnswering] = useState(false);
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ mode: 'allow' | 'reject'; fingerprint: string } | null>(null);
  const closeReview = () => {
    setReviewMode(null);
    setPreview(null);
  };
  const [compact, setCompact] = useState(() => {
    try { return localStorage.getItem('cliora.mobile.density') === 'compact'; }
    catch { return false; }
  });
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  // Search, Outline, Export & Fork sheets (R4)
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [jumpItemId, setJumpItemId] = useState<string | null>(null);
  const [searchIndex, setSearchIndex] = useState(0);
  const [forceExpandedSegments, setForceExpandedSegments] = useState<Set<string>>(() => new Set());
  const [forceExpandedItems, setForceExpandedItems] = useState<Set<string>>(() => new Set());
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [nativeHistoryOpen, setNativeHistoryOpen] = useState(false);
  const [forkEditMessage, setForkEditMessage] = useState<AcpMessage | null>(null);
  const [forkError, setForkError] = useState<string | null>(null);

  // TPS telemetry + utility row slack hysteresis (R6)
  const rateTrackerRef = useRef(createAcpRateTracker(snapshot.id));
  const [rateReading, setRateReading] = useState<AcpRateReading>(EMPTY_ACP_RATE_READING);
  const [rateFits, setRateFits] = useState(true);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const utilityRowRef = useRef<HTMLDivElement | null>(null);
  const readingKey = JSON.stringify([draftHostKey, snapshot.id]);
  const nearBottomRef = useRef(!readingPositions.has(readingKey));
  const composingRef = useRef(false);

  const readingDisplayStyle = useMemo(
    () => acpDisplayVars(acpFontSize, compact ? 'compact' : 'relaxed') as unknown as CSSProperties,
    [acpFontSize, compact],
  );

  const adjustAcpFontSize = useCallback((delta: number | 'reset') => {
    setAcpFontSize((prev) => {
      const next =
        delta === 'reset'
          ? ACP_FONT_SIZE_DEFAULT
          : Math.min(ACP_FONT_SIZE_MAX, Math.max(ACP_FONT_SIZE_MIN, prev + delta));
      saveAcpFontSize(next);
      return next;
    });
  }, []);

  const nowSecs = Math.floor(nowMs / 1000);
  const sessionLive = acpIsLive(snapshot);
  const turnActive = acpTurnActive(snapshot);
  const authRequired = snapshot.state === 'auth_required';
  const canFork = Boolean(snapshot.agent?.sessionCapabilities?.fork);

  const formatRpcError = useCallback(
    (err: unknown) =>
      isUnsupportedHostMethodError(err)
        ? t('acp.unsupportedHostMethod')
        : normalizeCommandError(err).message,
    [t],
  );

  const needsClock = turnActive || snapshot.state === 'waiting_permission' || secretNotices.length > 0;
  useEffect(() => {
    if (!needsClock) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [needsClock]);

  // Track last activity timestamp when snapshot advances
  useEffect(() => {
    lastActivityAtRef.current = Date.now();
  }, [snapshot.seq, snapshot.timeline.length, snapshot.state]);

  // A queued successor may start without an intermediate idle snapshot.
  useEffect(() => {
    setStoppingSince(snapshot.state === 'stopping' ? snapshot.stoppingSince ?? Date.now() : null);
  }, [snapshot.id, snapshot.state, snapshot.foreground?.actionTurnId, snapshot.stoppingSince]);

  // Observe snapshot text deltas for live & turn-average TPS (R6)
  useEffect(() => {
    const observed = observeAcpRate(rateTrackerRef.current, snapshot, Date.now());
    rateTrackerRef.current = observed.tracker;
    setRateReading(observed.reading);
  }, [snapshot]);

  // Decay live TPS smoothly on stall / idle
  useEffect(() => {
    if (!turnActive && !rateReading.streaming) return undefined;
    const id = window.setInterval(() => {
      const ticked = tickAcpRate(rateTrackerRef.current, Date.now());
      rateTrackerRef.current = ticked.tracker;
      setRateReading(ticked.reading);
    }, RATE_TICK_MS);
    return () => window.clearInterval(id);
  }, [turnActive, rateReading.streaming]);

  // Width hysteresis for inline TPS vs pulse dot inside composer utility row (R6)
  useEffect(() => {
    const row = utilityRowRef.current;
    if (!row) return undefined;
    const measure = () => {
      const slack = utilityRowRateSlack(row);
      setRateFits((prev) => nextRateFits(slack, prev));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    const strip = row.querySelector<HTMLElement>('.config-pill-strip');
    if (strip) ro.observe(strip);
    return () => ro.disconnect();
  }, [subTab, isWide, inspectorOpen, snapshot.config, rateReading.streaming, snapshot.info?.usage]);

  // Auto-size full-width composer textarea smoothly up to CSS max-height
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(132, Math.max(36, el.scrollHeight))}px`;
  }, [draftText, subTab, isWide]);

  // Reset menu confirm-close whenever menu closes
  useEffect(() => {
    if (!menuOpen) setMenuConfirmClose(false);
  }, [menuOpen]);

  // Cmd/Ctrl+F opens in-session search bar cleanly
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    nearBottomRef.current = true;
    setShowScrollToBottom(false);
  };

  const handleTimelineScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNear = distanceFromBottom < 56;
    nearBottomRef.current = isNear;
    setShowScrollToBottom(!isNear && el.scrollHeight > el.clientHeight + 120);
  };

  const handleTimelineWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < -4) {
      nearBottomRef.current = false;
    }
  };

  const showChatPane = isWide || subTab === 'chat';

  useLayoutEffect(() => {
    if (!showChatPane) return;
    const el = scrollRef.current;
    if (!el) return;
    const saved = readingPositions.get(readingKey);
    if (saved !== undefined) {
      el.scrollTop = saved;
      setShowScrollToBottom(true);
    }
    return () => {
      if (nearBottomRef.current) readingPositions.delete(readingKey);
      else readingPositions.set(readingKey, el.scrollTop);
    };
  }, [readingKey, readingPositions, showChatPane]);

  useEffect(() => {
    if (!showChatPane) {
      setShowScrollToBottom(false);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowScrollToBottom(false);
    }
  }, [showChatPane, snapshot.timeline.length, snapshot.seq]);

  const scrollToTimelineItem = useCallback((itemId: string) => {
    nearBottomRef.current = false;
    setJumpItemId(itemId);
  }, []);

  useEffect(() => {
    if (!jumpItemId || !showChatPane) return;
    let cancelled = false;
    let attempts = 0;
    let frameId = 0;

    const tryFocusTarget = () => {
      if (cancelled) return;
      const container = scrollRef.current;
      if (!container) return;
      const target = container.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(jumpItemId)}"]`,
      );
      if (target) {
        target.scrollIntoView({ behavior: 'instant', block: 'center' });
        setJumpItemId(null);
        return;
      }
      attempts += 1;
      if (attempts < 10) {
        frameId = window.requestAnimationFrame(tryFocusTarget);
      } else {
        setJumpItemId(null);
      }
    };

    frameId = window.requestAnimationFrame(tryFocusTarget);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frameId);
    };
  }, [jumpItemId, showChatPane]);

  // Search matches (R4)
  const searchMatches = useMemo<AcpFindMatch[]>(
    () =>
      searchOpen && searchQuery.trim()
        ? searchAcpTimeline(snapshot, searchQuery, false, { dockedAskUser: true })
        : [],
    [searchOpen, searchQuery, snapshot],
  );

  const searchMatchedItemIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of searchMatches) ids.add(m.itemId);
    return ids;
  }, [searchMatches]);

  useEffect(() => {
    setSearchIndex(0);
  }, [searchQuery]);

  const activeSearchMatch =
    searchMatches.length > 0
      ? searchMatches[Math.min(searchIndex, searchMatches.length - 1)]
      : null;

  useEffect(() => {
    if (!activeSearchMatch) return;
    if (activeSearchMatch.groupId) {
      setForceExpandedSegments((prev) => {
        if (prev.has(activeSearchMatch.groupId!)) return prev;
        const next = new Set(prev);
        next.add(activeSearchMatch.groupId!);
        return next;
      });
    }
    setForceExpandedItems((prev) => {
      if (prev.has(activeSearchMatch.itemId)) return prev;
      const next = new Set(prev);
      next.add(activeSearchMatch.itemId);
      return next;
    });
    if (!isWide && subTab !== 'chat') setSubTab('chat');
    scrollToTimelineItem(activeSearchMatch.itemId);
  }, [activeSearchMatch, scrollToTimelineItem, subTab, isWide]);

  // Pending Action Dock Partitioning (R3): Prompt Secrets + AskUserQuestion + Standard Approvals/Access/Elicitations
  const pendingSet = useMemo(() => new Set(snapshot.pending ?? []), [snapshot.pending]);

  const { userQuestionItems, standardPendingItems } = useMemo(() => {
    const questions: AskUserQuestionItem[] = [];
    const standard: AcpTimelineItem[] = [];
    const seen = new Set<string>();
    for (const item of snapshot.timeline) {
      const request = item.kind === 'tool' ? item.permission?.requestId
        : item.kind === 'access' || item.kind === 'elicitation' ? item.requestId : null;
      if (!request || seen.has(request) || !pendingSet.has(request)) continue;
      if (item.kind === 'tool' && item.permission) {
        if (item.permission.userQuestion) {
          questions.push(item as AskUserQuestionItem);
        } else {
          standard.push(item);
        }
      } else if (
        item.kind === 'access' &&
        item.decision === 'pending' &&
        item.requestId &&
        pendingSet.has(item.requestId)
      ) {
        standard.push(item);
      } else if (
        item.kind === 'elicitation' &&
        item.decision === 'pending' &&
        item.requestId &&
        pendingSet.has(item.requestId)
      ) {
        standard.push(item);
      } else {
        continue;
      }
      seen.add(request);
    }
    return { userQuestionItems: questions, standardPendingItems: standard };
  }, [snapshot.timeline, pendingSet]);

  const relevantSecretNotices = useMemo(
    () => secretNotices.filter((n) => !n.session_id || n.session_id === snapshot.id),
    [secretNotices, snapshot.id],
  );

  const approvalDetails = useMemo(() => {
    const details = new Map<string, { subject: string; description: string; input: string; paths: string[] }>();
    for (const tool of standardPendingItems) {
      if (tool.kind !== 'tool' || !tool.permission) continue;
      details.set(tool.permission.requestId, {
        subject: sanitizeExportToolInput(tool.permission.subject),
        description: sanitizeExportToolInput(tool.permission.description),
        input: sanitizeExportToolInput(tool.rawInput),
        paths: (tool.locations ?? []).filter((location) => location.path).map((location) =>
          sanitizeExportToolInput(location.path) + (location.line != null ? ':' + location.line : '')),
      });
    }
    return details;
  }, [standardPendingItems]);

  const renderApprovalDetails = (requestId: string) => {
    const details = approvalDetails.get(requestId);
    if (!details) return null;
    return <>
      {details.description && <span className="meta-text">{details.description}</span>}
      {details.subject && <code className="mono-wrap">{details.subject}</code>}
      {details.input && details.input !== details.subject && <code className="mono-wrap">{details.input}</code>}
      {details.paths.length > 0 && <code className="mono-wrap">{details.paths.join('\n')}</code>}
    </>;
  };

  const batchPlan = useMemo(
    () => collectBatchablePermissions(standardPendingItems),
    [standardPendingItems],
  );

  const dockItemCount =
    userQuestionItems.length + standardPendingItems.length + relevantSecretNotices.length;

  useEffect(() => {
    if (attentionTarget && dockItemCount > 0) {
      setSubTab('chat');
      setMenuOpen(false);
      setPreview(null);
      setReviewMode(attentionTarget.kind);
    }
  }, [attentionTarget]);

  useEffect(() => {
    if (!dockItemCount) closeReview();
    else if (!capabilities.canApproveStandard) setPreview(null);
  }, [dockItemCount, capabilities.canApproveStandard]);

  const reviewRows = reviewMode === 'answer'
    ? [...standardPendingItems].sort((a, b) => Number(b.kind === 'elicitation') - Number(a.kind === 'elicitation'))
    : standardPendingItems;
  const batchEntries = (mode: 'allow' | 'reject') =>
    (mode === 'allow' ? batchPlan.allowOnce : batchPlan.rejectOnce).flatMap((entry) => {
      const details = approvalDetails.get(entry.requestId);
      if (!details) return [];
      const { subject, input, paths } = details;
      const incomplete = [input, subject, ...paths].some((value) => value.endsWith('…'));
      const hasInput = input && !['{}', '[]', 'null', '""'].includes(input)
        && (!input.includes('[REDACTED]') || /"(?:command|cmd|path)"\s*:\s*"(?!\[REDACTED\])[^"]+"/i.test(input));
      if (mode === 'allow' && (incomplete || (!subject && !paths.length && !hasInput))) return [];
      return [{ ...entry, ...details }];
    });
  const batchFingerprint = (rows: ReturnType<typeof batchEntries>) =>
    JSON.stringify([hostId, snapshot.id, snapshot.directory, snapshot.projectId, rows]);
  const previewEntries = preview ? batchEntries(preview.mode) : [];
  const batchCurrent = preview && preview.fingerprint === batchFingerprint(previewEntries)
    && previewEntries.length > 1 && capabilities.canApproveStandard;

  // Slash & @ Mention triggers (R2)
  const canCompose = capabilities.canWriteSession && !authRequired;
  const delivery = useRunningSend(snapshot, sessionLive && canCompose, locale === 'zh');
  const queueActionLabel = delivery.alternative
    ? delivery.labels[delivery.alternative]
    : snapshot.state === 'ready' && !snapshot.pending.length ? t('queue.sendNow') : undefined;
  const menuDismissed = menuDismissedAt === draftText;
  const activeSlash = useMemo(() => {
    if (!canCompose || menuDismissed || !(snapshot.commands?.length > 0)) return null;
    return slashQuery(draftText, caretPos);
  }, [canCompose, menuDismissed, snapshot.commands, draftText, caretPos]);

  const activeMention = useMemo(() => {
    if (!canCompose || menuDismissed || activeSlash !== null) return null;
    return mentionQuery(draftText, caretPos);
  }, [canCompose, menuDismissed, activeSlash, draftText, caretPos]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setForceExpandedSegments(new Set());
    setForceExpandedItems(new Set());
  }, []);

  // Esc closes open slash/mention menus or search bar cleanly without interfering with IME
  useEffect(() => {
    if (activeSlash === null && activeMention === null && !searchOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.key !== 'Escape' ||
        isImeEventComposing(event, composingRef.current)
      ) {
        return;
      }
      if (activeSlash !== null || activeMention !== null) {
        event.preventDefault();
        event.stopPropagation();
        setMenuDismissedAt(draftText);
        return;
      }
      if (searchOpen && !switcherOpen && !menuOpen && !outlineOpen && !exportOpen && !forkEditMessage) {
        event.preventDefault();
        event.stopPropagation();
        closeSearch();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeSlash,
    activeMention,
    searchOpen,
    draftText,
    switcherOpen,
    menuOpen,
    outlineOpen,
    exportOpen,
    forkEditMessage,
    closeSearch,
  ]);

  const handleSelectSlashCommand = (cmd: AcpAvailableCommand) => {
    const rest = draftText.slice(caretPos).replace(/^\S*/, '').trimStart();
    const nextText = `/${cmd.name}${rest ? ` ${rest}` : ' '}`;
    setDraftText(nextText);
    setCaretPos(cmd.name.length + 2);
    setMenuDismissedAt(nextText);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(cmd.name.length + 2, cmd.name.length + 2);
      }
    });
  };

  const handleSelectMentionFile = (path: string) => {
    if (!activeMention) return;
    const inserted = insertMention(draftText, activeMention.start, caretPos, path);
    setDraftText(inserted.text);
    setCaretPos(inserted.caret);
    setMenuDismissedAt(null);
    setDraftFiles((prev) =>
      prev.some((f) => f.path === path)
        ? prev
        : [
            ...prev,
            {
              id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: baseName(path),
              path,
            },
          ],
    );
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(inserted.caret, inserted.caret);
      }
    });
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!files.length) return;
    setComposerError(null);

    for (const file of files) {
      const check = validateImageAttachment(
        { mimeType: file.type, size: file.size },
        composer.read().images.length,
        snapshot.agent?.promptCapabilities,
      );
      if (!check.ok) {
        setComposerError(t(`acp.attachError.${check.code}`));
        return;
      }
      const reader = new FileReader();
      const id = `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setDraftImages(prev => [...prev, {
        id, name: file.name || 'photo.png', mimeType: file.type, dataBase64: '', size: file.size,
      }]);
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        if (base64) setDraftImages(prev => prev.map(i => i.id === id ? { ...i, dataBase64: base64 } : i));
        else composer.failRead(id);
      };
      reader.onerror = reader.onabort = () => composer.failRead(id);
      reader.readAsDataURL(file);
    }
  };

  const handleInsertPrompt = (body: string, _doc: RemotePromptDocument) => {
    const trimmedBody = body.trim();
    if (!trimmedBody) return;
    setDraftText((prev) => {
      if (!prev.trim()) return trimmedBody;
      const pos = Math.max(0, Math.min(caretPos, prev.length));
      const before = prev.slice(0, pos);
      const after = prev.slice(pos);
      const leadSep = before && !before.endsWith('\n') && !before.endsWith(' ') ? '\n' : '';
      const trailSep = after && !after.startsWith('\n') && !after.startsWith(' ') ? '\n' : '';
      return `${before}${leadSep}${trimmedBody}${trailSep}${after}`;
    });
    setComposerError(null);
    onToast(t('acp.composer.promptInserted'));
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const handleInsertLineRef = useCallback(
    (mentionText: string, relativePath: string) => {
      setDraftText((prev) => {
        const trimmed = prev.trim();
        if (!trimmed) return `${mentionText} `;
        const sep = prev.endsWith(' ') || prev.endsWith('\n') ? '' : ' ';
        return `${prev}${sep}${mentionText} `;
      });
      setDraftFiles((prev) =>
        prev.some((f) => f.path === relativePath)
          ? prev
          : [
              ...prev,
              {
                id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                name: baseName(relativePath),
                path: relativePath,
              },
            ],
      );
      if (!isWide) {
        setSubTab('chat');
      }
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    },
    [isWide],
  );

  const handleOpenDiffFile = useCallback(
    (path: string) => {
      setSelectedDiffRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
      if (isWide) {
        setInspectorTab('diff');
        setInspectorOpen(true);
      } else {
        setSubTab('diff');
      }
    },
    [isWide],
  );

  useEffect(() => {
    reconcileReviewQueue(readingKey, snapshot);
  }, [readingKey, snapshot.seq, snapshot.timeline, snapshot.queue]);
  const reviewBusy = useRef(false);
  const handleSubmitReviewComments = useCallback(
    async (markdown: string): Promise<'sent' | 'queued' | false> => {
      if (reviewBusy.current || busyAction || !canCompose || !sessionLive || authRequired) return false;
      reviewBusy.current = true;
      setBusyAction('review_comments');
      setComposerError(null);
      const receipt = reviewReceipt(readingKey, markdown, snapshot);
      try {
        if (turnActive) await remoteRpc.acpQueueAdd(snapshot.id, markdown, [], undefined, hostId);
        else await remoteRpc.acpSendPrompt(snapshot.id, markdown, [], hostId);
        const result = turnActive ? 'queued' : 'sent';
        receipt(result);
        // A failed refresh cannot undo an acknowledged submission.
        void onRefreshSnapshot(snapshot.id).catch((error) => setComposerError(formatRpcError(error)));
        if (!isWide) setSubTab('chat');
        return result;
      } catch (err) {
        const message = formatRpcError(err);
        receipt(sendRejected(normalizeCommandError(err).code) ? 'failed' : 'unknown');
        setComposerError(message);
        onToast(message);
        return false;
      } finally {
        reviewBusy.current = false;
        setBusyAction(null);
      }
    },
    [authRequired, busyAction, canCompose, formatRpcError, hostId, isWide, onRefreshSnapshot, onToast, readingKey, sessionLive, snapshot, turnActive],
  );

  const buildAttachments = (): RemoteAcpAttachment[] => [
    ...draftImages.map<RemoteAcpAttachment>((img) => ({
      type: 'image',
      mime_type: img.mimeType,
      data_base64: img.dataBase64,
    })),
    ...draftFiles.map<RemoteAcpAttachment>((file) => ({
      type: 'file',
      path: file.path,
    })),
  ];

  const submitDraft = () => {
    if (busyAction || !canCompose || !sessionLive || draftBlocked) return;
    if (turnActive) delivery.request(delivery.selected, (action) => void handleSend(true, action));
    else void handleSend(false);
  };

  const handleSend = async (asQueue: boolean, action?: TurnAction, fromQueuePanel = false) => {
    const trimmed = (fromQueuePanel ? draft.queueText : draftText).trim();
    if (!trimmed && (fromQueuePanel || (draftImages.length === 0 && draftFiles.length === 0))) return;
    if (composer.read() !== draft || !canCompose || !sessionLive || busyAction) return;
    const intent = composer.begin(snapshot, fromQueuePanel);
    if (!intent) return;
    setChecked(null);
    setBusyAction(asQueue ? 'queue' : 'send');
    setComposerError(null);
    try {
      const attachments = fromQueuePanel ? [] : buildAttachments();
      const ack = asQueue
        ? await remoteRpc.acpQueueAdd(snapshot.id, trimmed, attachments, action, hostId)
        : await remoteRpc.acpSendPrompt(snapshot.id, trimmed, attachments, hostId);
      composer.finish(intent, ack.settled ? 'consume' : 'unknown');
      if (ack.settled) void onRefreshSnapshot(snapshot.id);
    } catch (err) {
      const rejected = sendRejected(normalizeCommandError(err).code);
      composer.finish(intent, rejected ? 'release' : 'unknown');
      if (rejected) {
        if (fromQueuePanel) onToast(formatRpcError(err));
        else setComposerError(formatRpcError(err));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopTurn = async () => {
    setBusyAction('stop');
    setComposerError(null);
    try {
      await remoteRpc.acpStopTurn(snapshot.id);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(action => action === 'stop' ? null : action);
    }
  };

  const handleForceStop = async () => {
    setBusyAction('force_stop');
    setComposerError(null);
    try {
      await remoteRpc.acpForceStop(snapshot.id, snapshot.foreground?.actionTurnId);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectMode = async (modeId: string, label: string) => {
    setBusyAction('set_mode');
    setComposerError(null);
    try {
      await remoteRpc.acpSetMode(snapshot.id, modeId);
      onToast(t('acp.settings.updated', { name: label }));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectConfig = async (configId: string, value: unknown, label: string) => {
    setBusyAction(`set_config_${configId}`);
    setComposerError(null);
    try {
      await remoteRpc.acpSetConfig(snapshot.id, configId, value);
      onToast(t('acp.settings.updated', { name: label }));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelWorkItem = async (
    kind: AcpCancelWorkItemKind,
    target: string,
    subagent?: string | null,
  ) => {
    setBusyAction(`cancel-${target}`);
    setComposerError(null);
    try {
      await remoteRpc.acpCancelWorkItem(snapshot.id, kind, target, subagent ?? null);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleKillTerminal = async (terminalId: string) => {
    setBusyAction(`kill-term-${terminalId}`);
    setComposerError(null);
    try {
      await remoteRpc.acpKillTerminal(snapshot.id, terminalId);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReconnect = async () => {
    setBusyAction('reconnect');
    setComposerError(null);
    try {
      const updated = await remoteRpc.acpReconnect(snapshot.id);
      onToast(t('acp.ended.reconnected'));
      await onRefreshSnapshot(updated.id);
      if (updated.id !== snapshot.id) {
        onSwitchSession?.('acp', updated.id);
      }
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleResumeEndpoint = async () => {
    setBusyAction('resume');
    setComposerError(null);
    try {
      const updated = await remoteRpc.acpResumeSession(snapshot.id);
      onToast(t('acp.ended.resumed'));
      await onRefreshSnapshot(updated.id);
      if (updated.id !== snapshot.id) {
        onSwitchSession?.('acp', updated.id);
      }
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleResumeLocal = async () => {
    if (!snapshot.nativeSessionId || !snapshot.toolId || !snapshot.directory) return;
    setBusyAction('resume_local');
    setComposerError(null);
    try {
      const launched = await remoteRpc.launchSession({
        tool_id: snapshot.toolId,
        interaction: 'acp',
        project_id: snapshot.projectId ?? null,
        directory: snapshot.directory,
        mode: 'normal',
        resume_native_id: snapshot.nativeSessionId,
      });
      onToast(t('acp.ended.resumed'));
      if (launched.sessionId) {
        await onRefreshSnapshot(launched.sessionId);
        onSwitchSession?.('acp', launched.sessionId);
      }
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCloseSession = async () => {
    setBusyAction('close');
    setComposerError(null);
    try {
      await remoteRpc.acpClose(snapshot.id);
      composer.clear();
      onToast(t('acp.ended.closed'));
      if (onSessionClosed) {
        onSessionClosed(snapshot.id);
      } else {
        onBack();
      }
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const openForkedSession = async (forked: AcpSessionSnapshot) => {
    onToast(t('acp.fork.created'));
    if (onSessionForked) {
      onSessionForked(forked);
    } else {
      await onRefreshSnapshot(forked.id);
      onSwitchSession?.('acp', forked.id);
    }
  };

  const handleForkAtMessage = async (message: AcpMessage) => {
    setBusyAction(`fork-${message.id}`);
    setComposerError(null);
    try {
      const forked = await remoteRpc.acpForkSession(snapshot.id, {
        messageId: message.id,
      });
      await openForkedSession(forked);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleForkEditSubmit = async (messageId: string, editedText: string) => {
    setBusyAction(`fork-edit-${messageId}`);
    setForkError(null);
    setComposerError(null);
    try {
      const forked = await remoteRpc.acpForkSession(snapshot.id, {
        messageId,
        initialPrompt: { text: editedText, attachments: [] },
      });
      setForkEditMessage(null);
      setForkError(null);
      await openForkedSession(forked);
    } catch (err) {
      setForkError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRegenerate = async (target: AcpRegenerateTarget) => {
    setBusyAction('regenerate');
    setComposerError(null);
    try {
      const forked = await remoteRpc.acpForkSession(snapshot.id, {
        messageId: target.messageId,
        initialPrompt: { text: target.text, attachments: [] },
      });
      await openForkedSession(forked);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const requestQueueNow = (id: string) => {
    if (!queueActionLabel || busyAction || !canCompose) return;
    if (!delivery.alternative) void handleQueueSendNow(id);
    else delivery.request(delivery.alternative, (action) => void handleQueueSendNow(id, action));
  };

  const handleQueueSendNow = async (itemId: string, action?: TurnAction) => {
    setBusyAction(`q-send-${itemId}`);
    setComposerError(null);
    try {
      await remoteRpc.acpQueueSendNow(snapshot.id, itemId, action);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleQueueUpdate = async (itemId: string, text: string): Promise<boolean> => {
    setBusyAction(`q-edit-${itemId}`);
    setComposerError(null);
    try {
      await remoteRpc.acpQueueUpdate(snapshot.id, itemId, text);
      await onRefreshSnapshot(snapshot.id);
      return true;
    } catch (err) {
      setComposerError(formatRpcError(err));
      return false;
    } finally {
      setBusyAction(null);
    }
  };

  const handleQueueTogglePause = async () => {
    setBusyAction('q-pause');
    setComposerError(null);
    try {
      await remoteRpc.acpQueueSetPaused(snapshot.id, !snapshot.queue?.paused);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleQueueRemove = async (itemId: string) => {
    setBusyAction(`q-del-${itemId}`);
    setComposerError(null);
    try {
      await remoteRpc.acpQueueRemove(snapshot.id, itemId);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleAutoApprove = async () => {
    if (!capabilities.canSetAutoApprove) {
      onToast(t('acp.autoApproveLocked'));
      return;
    }
    setBusyAction('auto_approve');
    try {
      await remoteRpc.acpSetAutoApprove(snapshot.id, !snapshot.autoApprove);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCompactContext = async () => {
    if (!capabilities.canManageSession || !sessionLive || busyAction !== null) return;
    setBusyAction('compact');
    setComposerError(null);
    try {
      await remoteRpc.acpCompact(snapshot.id);
      onToast(t('acp.menu.compactDone'));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      if (isUnsupportedHostMethodError(err) && hasCompactCommand(snapshot.commands)) {
        try {
          await remoteRpc.acpSendPrompt(snapshot.id, '/compact', []);
          onToast(t('acp.menu.compactDone'));
          await onRefreshSnapshot(snapshot.id);
          return;
        } catch (fallbackErr) {
          setComposerError(formatRpcError(fallbackErr));
          return;
        }
      }
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRenameSession = async (nextTitle: string) => {
    if (!capabilities.canManageSession || busyAction !== null) return;
    setBusyAction('rename');
    setRenameError(null);
    try {
      await remoteRpc.acpRenameSession(snapshot.id, nextTitle);
      setRenameOpen(false);
      onToast(t('acp.menu.renameSaved'));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setRenameError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleArchive = async () => {
    if (!capabilities.canManageSession || busyAction !== null) return;
    const nextArchived = !Boolean(snapshot.archived);
    setBusyAction('archive');
    setComposerError(null);
    try {
      await remoteRpc.acpSetArchived(snapshot.id, nextArchived);
      onToast(nextArchived ? t('acp.menu.archivedToast') : t('acp.menu.unarchivedToast'));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const currentPermissionProfile: AcpPermissionProfile = resolveSessionPermissionProfile(snapshot);
  const permissionProfileLocked = Boolean(snapshot.permissionProfileLocked);

  const handleSetPermissionProfile = async (target: AcpPermissionProfile) => {
    if (busyAction !== null) return;
    const check = evaluatePermissionProfileSwitch({
      current: currentPermissionProfile,
      target,
      capabilities,
      locked: permissionProfileLocked,
      autoApproveToggle: snapshot.autoApproveToggle,
    });
    if (!check.allowed) {
      onToast(
        check.reason === 'locked'
          ? t('acp.profile.lockedHint')
          : t('acp.profile.upgradeLockedHint'),
      );
      return;
    }
    setBusyAction(`profile-${target}`);
    setComposerError(null);
    try {
      await remoteRpc.acpSetPermissionProfile(snapshot.id, target);
      onToast(t('acp.profile.updatedToast', { profile: t(`acp.profile.${target}`) }));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRespondPermission = async (
    requestId: string,
    optionId: string | null,
    cancelled = false,
  ) => {
    if (busyAction || !pendingSet.has(requestId) || !capabilities.canApproveStandard) return;
    setComposerError(null);
    setBusyAction(`perm-${requestId}`);
    try {
      const ack = await remoteRpc.acpRespondPermission(snapshot.id, requestId, optionId, cancelled, hostId);
      if (ack.already_settled) {
        onToast(t('acp.alreadySettled'));
      }
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddPersistentRule = async (requestId: string) => {
    if (!capabilities.canManagePersistentRules) {
      onToast(t('acp.ruleLocked'));
      return;
    }
    setBusyAction(`rule-${requestId}`);
    try {
      await remoteRpc.acpAddPermissionRule(snapshot.id, requestId);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleBatchRespond = async (mode: 'allow' | 'reject') => {
    if (!batchCurrent || preview?.mode !== mode || busyAction) return;
    const plan = previewEntries;
    setComposerError(null);
    setBusyAction(`batch-${mode}`);
    try {
      const ack = await remoteRpc.acpRespondBatchPermission(
        snapshot.id,
        plan.map((item) => ({
          request_id: item.requestId,
          option_id: item.optionId,
          cancelled: false,
        })),
        hostId,
      );
      if (ack.already_settled) {
        onToast(t('acp.alreadySettled'));
      }
      setPreview(null);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setPreview(null);
      setComposerError(formatRpcError(err));
      await onRefreshSnapshot(snapshot.id).catch(() => {});
    } finally {
      setBusyAction(null);
    }
  };

  const handleRespondAccess = async (
    requestId: string,
    decision: 'once' | 'session' | 'deny',
  ) => {
    setBusyAction(`acc-${requestId}`);
    try {
      const ack = await remoteRpc.acpRespondAccess(snapshot.id, requestId, decision);
      if (ack.already_settled) onToast(t('acp.alreadySettled'));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRespondElicitation = async (
    el: AcpElicitation,
    action: 'accept' | 'decline' | 'cancel',
  ) => {
    if (!el.requestId) return;
    let content: Record<string, unknown> | null = null;
    if (action === 'accept' && el.mode === 'form') {
      const effective = buildEffectiveElicitationContent(
        el.requestedSchema?.properties,
        formValues[el.requestId],
      );
      const required = el.requestedSchema?.required ?? [];
      for (const fieldName of required) {
        const val = effective[fieldName];
        if (val === undefined || val === '' || (Array.isArray(val) && val.length === 0)) {
          const title = el.requestedSchema?.properties?.[fieldName]?.title || fieldName;
          setComposerError(t('acp.elicitation.required', { field: title }));
          return;
        }
      }
      content = effective;
    }

    setBusyAction(`el-${el.requestId}`);
    setComposerError(null);
    try {
      const ack = await remoteRpc.acpRespondElicitation(snapshot.id, el.requestId, action, content);
      if (ack.already_settled) onToast(t('acp.alreadySettled'));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(formatRpcError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const setElicitationField = (requestId: string, field: string, value: unknown) => {
    setFormValues((prev) => ({
      ...prev,
      [requestId]: {
        ...(prev[requestId] ?? {}),
        [field]: value,
      },
    }));
  };

  const toolDisplayName =
    formatToolDisplayName(snapshot.toolId, adapterCatalog) || snapshot.toolId;
  const title =
    snapshot.customTitle?.trim() ||
    snapshot.info?.title ||
    extractDirectoryBasename(
      snapshot.directory,
      toolDisplayName || formatShortSessionId(snapshot.id) || snapshot.id,
    );
  const hasTopLevelTimelinePlan = useMemo(
    () => acpHasTopLevelTimelinePlan(snapshot),
    [snapshot],
  );
  const legacyPlanEntries = useMemo(
    () =>
      hasTopLevelTimelinePlan
        ? []
        : (snapshot.plan ?? []).map((entry) => ({
            ...entry,
            status: normalizePlanStatus(entry.status),
          })),
    [hasTopLevelTimelinePlan, snapshot.plan],
  );
  const completedPlanCount = legacyPlanEntries.filter((e) => e.status === 'completed').length;
  const stateKey = `wb.state.${snapshot.state}` as Parameters<typeof t>[0];
  const statusTone =
    snapshot.state === 'waiting_permission' || snapshot.state === 'auth_required'
      ? 'warn'
      : !sessionLive || snapshot.state === 'failed' || snapshot.state === 'closed'
        ? 'off'
        : 'ok';

  const switcherList: AcpSessionSwitchItem[] =
    sessionSwitchItems.length > 0
      ? sessionSwitchItems
      : [
          {
            id: snapshot.id,
            kind: 'acp',
            title,
            toolName: toolDisplayName,
            running: sessionLive,
            statusLabel: t(stateKey),
          },
        ];

  const showForceStop = snapshot.state === 'stopping' && sessionLive && capabilities.canWriteSession &&
    forceStopAvailable(stoppingSince, nowMs, FORCE_STOP_UNLOCK_MS);

  const hasDraftPayload = Boolean(
    draftText.trim() || draftImages.length > 0 || draftFiles.length > 0,
  );
  useEffect(() => {
    if (!submission || !canCompose) setChecked(null);
  }, [submission, canCompose]);
  const match = useMemo(() => submission && checked &&
    checkSubmission(submission, snapshot.seq > checked.seq ? snapshot : checked), [submission, snapshot, checked]);
  const checkDelivery = async () => {
    if (!submission || checking || !canCompose) return;
    setChecking(true);
    try {
      const fresh = await onRefreshSnapshot(snapshot.id, true);
      if (!fresh || checkSubmission(submission, fresh) === 'stale') {
        onToast(t('acp.delivery.stale'));
        return;
      }
      setChecked(fresh);
    } finally {
      setChecking(false);
    }
  };
  const deliveryCheck = submission && !draft.sending && (
    <>
      <button type="button" className="btn btn--sm btn--danger-outline" data-testid="acp-check-delivery"
        disabled={checking || !canCompose} onClick={() => void checkDelivery()}>
        {t('acp.delivery.unknown')}
      </button>
      <MobileSheet open={Boolean(checked)} onClose={() => setChecked(null)}
        testId="acp-delivery-sheet" label={t('acp.delivery.title')}>
        <div className="sheet__header">
          <h2 className="sheet__title">{t('acp.delivery.title')}</h2>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setChecked(null)}>
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body review-stack">
          <strong className="mono-wrap">{[hostName, snapshot.id].filter(Boolean).join(' · ')}</strong>
          <code className="mono-wrap">{submission.text}</code>
          <span>{t('acp.delivery.attachments', { count: submission.attachmentIds.length })}</span>
          {match && <div role="status">{t(`acp.delivery.${match}`)}</div>}
          <button type="button" className="btn btn--ghost" data-testid="acp-delivery-discard"
            onClick={() => composer.finish(submission, 'consume')}>{t('acp.delivery.discard')}</button>
          {match === 'absent' && (
            <button type="button" className="btn btn--danger-outline" data-testid="acp-delivery-release"
              disabled={!canCompose} onClick={() => composer.finish(submission, 'release')}>
              {t('acp.delivery.release')}
            </button>
          )}
        </div>
      </MobileSheet>
    </>
  );
  const queuePanel = (
    <AcpQueuePanel
      onSendNow={requestQueueNow}
      sendNowLabel={queueActionLabel}
      sending={busyAction !== null || Boolean(submission) || !canCompose || !sessionLive}
      newText={draft.queueText}
      setNewText={composer.setQueueText}
      onAdd={() => void handleSend(true, undefined, true)}
      sessionId={snapshot.id}
      queue={snapshot.queue ?? { items: [], paused: false, error: '' }}
      capabilities={capabilities}
      onMutated={() => void onRefreshSnapshot(snapshot.id)}
    />
  );
  const canCompact = canCompose && sessionLive;
  const showSuggestions =
    !turnActive && canCompose && (snapshot.suggestions?.length ?? 0) > 0;
  const waitedMs = Math.max(0, nowMs - lastActivityAtRef.current);
  const hasDiffChanges = typeof diffBadgeCount === 'number' && diffBadgeCount > 0;
  const queueCount = snapshot.queue?.items.length ?? 0;
  const isEndpointTransport = snapshot.transport?.target === 'endpoint';
  const canMenuReconnect =
    capabilities.canControl && isEndpointTransport && snapshot.transport?.phase !== 'ready';
  const canMenuResumeEndpoint =
    capabilities.canControl && isEndpointTransport && Boolean(snapshot.nativeSessionId);
  const effectiveSendShortcut: SendShortcutMode =
    sendShortcutOverride ?? (isWide ? 'enter' : 'mod_enter');

  const handleToggleSendShortcut = () => {
    const next: SendShortcutMode = effectiveSendShortcut === 'enter' ? 'mod_enter' : 'enter';
    setSendShortcutOverride(next);
    saveSendShortcutPreference(next);
  };

  return (
    <div
      className={`session-screen ${isWide ? 'session-screen--wide' : ''}`}
      data-testid="acp-session-view"
      data-host-name={hostName ?? ''}
      data-wide-layout={isWide ? 'true' : 'false'}
    >
      {delivery.prompt}
      {/* Single-Row Minimalist Quiet Studio Header (R4) */}
      <header className="session-header session-header--immersive" data-testid="acp-session-header">
        <div className="session-header__row">
          <button
            type="button"
            className="icon-btn icon-btn--compact session-header__back"
            onClick={onBack}
            aria-label={t('session.backToWorkbench')}
            data-testid="session-back-btn"
          >
            <IconChevronLeft size={18} />
          </button>

          <button
            type="button"
            className="session-switcher-trigger"
            onClick={() => setSwitcherOpen(true)}
            aria-expanded={switcherOpen}
            aria-label={t('session.switchAria')}
            data-testid="session-switcher-btn"
          >
            <span className={`status-dot status-dot--${statusTone}`} />
            <span className="session-switcher-trigger__text">
              <span className="session-switcher-trigger__title" data-testid="session-header-title">
                {title}
              </span>
              <span className="session-switcher-trigger__sub">
                {toolDisplayName} · {t(stateKey)}
              </span>
            </span>
            <IconChevronDown size={14} className="session-switcher-trigger__chev" />
          </button>

          <div className="session-header__actions">
            {hasDiffChanges && (
              <button
                type="button"
                className={`header-changes-btn ${
                  (!isWide && subTab === 'diff') || (isWide && inspectorOpen && inspectorTab === 'diff')
                    ? 'is-active'
                    : ''
                }`}
                onClick={() => {
                  if (isWide) {
                    if (inspectorOpen && inspectorTab === 'diff') {
                      setInspectorOpen(false);
                    } else {
                      setInspectorTab('diff');
                      setInspectorOpen(true);
                    }
                  } else {
                    setSubTab((prev) => (prev === 'diff' ? 'chat' : 'diff'));
                  }
                }}
                aria-label={t('acp.tab.diff')}
                data-testid="acp-header-diff-btn"
              >
                <IconFileDiff size={14} />
                <span className="header-changes-btn__count" data-testid="acp-diff-badge">
                  {diffBadgeCount}
                </span>
              </button>
            )}

            {isWide && (
              <button
                type="button"
                className={`icon-btn icon-btn--compact ${inspectorOpen ? 'is-accent' : ''}`}
                onClick={() => setInspectorOpen((prev) => !prev)}
                aria-expanded={inspectorOpen}
                aria-label={t('acp.menu.inspector')}
                data-testid="acp-inspector-toggle-btn"
              >
                <IconPanelRight size={15} />
              </button>
            )}

            <button
              type="button"
              className="icon-btn icon-btn--compact"
              onClick={() => setMenuOpen(true)}
              aria-label={t('session.moreMenu')}
              aria-expanded={menuOpen}
              data-testid="session-more-btn"
            >
              <IconMoreHorizontal size={16} />
            </button>
          </div>
        </div>

        {/* Slim Contextual Sub-View Return Strip on Narrow Mobile (replaces permanent 3-tab subbar) */}
        {!isWide && subTab !== 'chat' && (
          <div className="session-subview-bar" data-testid="acp-subview-bar">
            <button
              type="button"
              className="btn btn--xs btn--ghost session-subview-bar__back"
              onClick={() => setSubTab('chat')}
              data-testid="acp-back-to-chat-btn"
            >
              <IconChevronLeft size={13} />
              <span>{t('acp.menu.backToChat')}</span>
            </button>
            <span className="session-subview-bar__title">
              {subTab === 'diff'
                ? t('acp.tab.diff')
                : subTab === 'files'
                  ? t('files.tab')
                  : t('acp.tab.queue')}
            </span>
          </div>
        )}

        {searchOpen && (
          <AcpSearchBar
            query={searchQuery}
            matches={searchMatches}
            activeIndex={searchIndex}
            onQueryChange={setSearchQuery}
            onPrev={() =>
              setSearchIndex((prev) =>
                searchMatches.length === 0
                  ? 0
                  : (prev - 1 + searchMatches.length) % searchMatches.length,
              )
            }
            onNext={() =>
              setSearchIndex((prev) =>
                searchMatches.length === 0 ? 0 : (prev + 1) % searchMatches.length,
              )
            }
            onClose={closeSearch}
          />
        )}
      </header>

      {/* Main Content Area (single-column on mobile; Chat + collapsible Inspector Drawer on wide) */}
      <div className={`acp-workspace-body ${isWide ? 'acp-workspace-body--wide' : ''}`}>
        <div className="acp-chat-pane">
      {/* Main Scrollable Area */}
      <div className="session-scroll-wrap">
        <div
          ref={scrollRef}
          className="session-scroll"
          onScroll={showChatPane ? handleTimelineScroll : undefined}
          onWheel={showChatPane ? handleTimelineWheel : undefined}
        >
          {capabilities.isReadOnly && (
            <div className="notice-box notice-box--info" data-testid="acp-readonly-notice">
              {t('wb.readonlyHint')}
            </div>
          )}

          {authRequired && (
            <div className="notice-box notice-box--warning" data-testid="acp-auth-required">
              {t('acp.authRequired')}
              {snapshot.authError ? ` (${snapshot.authError})` : ''}
            </div>
          )}

          {!sessionLive && (
            <AcpEndedRecoveryBar
              snapshot={snapshot}
              capabilities={capabilities}
              busyAction={busyAction}
              onReconnect={() => void handleReconnect()}
              onResumeEndpoint={() => void handleResumeEndpoint()}
              onResumeLocal={() => void handleResumeLocal()}
              onCloseSession={() => void handleCloseSession()}
            />
          )}

          {sessionLive && needsEndpointPostReconnectResume(snapshot) && (
            <AcpEndpointResumeBar
              capabilities={capabilities}
              busyAction={busyAction}
              onResumeEndpoint={() => void handleResumeEndpoint()}
            />
          )}

          {!isWide && subTab === 'diff' ? (
            <AcpDiffRewindPanel commentKey={readingKey} commentHost={[hostName, draftHostKey].filter(Boolean).join(' · ')}
              sessionId={snapshot.id}
              directory={snapshot.directory}
              selectedFileRequest={selectedDiffRequest}
              capabilities={capabilities}
              canSubmitComments={canCompose && sessionLive}
              refreshToken={worktreeRefreshToken}
              onSubmitReviewComments={(md) => handleSubmitReviewComments(md)}
              onToast={onToast}
            />
          ) : !isWide && subTab === 'files' ? (
            <AcpFileBrowserPanel
              sessionId={snapshot.id}
              canInsertRef={canCompose}
              onInsertLineRef={handleInsertLineRef}
              onToast={onToast}
            />
          ) : !isWide && subTab === 'queue' ? (
            <>{deliveryCheck}{queuePanel}</>
          ) : (
            <div
              className="timeline-stack acp-reading-surface"
              style={readingDisplayStyle}
              data-acp-font-size={acpFontSize} data-density={compact ? 'compact' : 'comfortable'}
              data-testid="acp-timeline"
            >
              {/* Collapsible Top Plan Progress (legacy fallback only when timeline has no top-level plan) */}
              {!hasTopLevelTimelinePlan && legacyPlanEntries.length > 0 && (
                <div className="card card--subtle" data-testid="acp-plan-card">
                  <button
                    type="button"
                    className="collapse-header"
                    aria-expanded={planExpanded}
                    onClick={() => setPlanExpanded((p) => !p)}
                  >
                    <span>
                      {t('acp.planTitle', {
                        done: completedPlanCount,
                        total: legacyPlanEntries.length,
                      })}
                    </span>
                    <span>{planExpanded ? '▾' : '▸'}</span>
                  </button>
                  {planExpanded && (
                    <ul className="plan-list">
                      {legacyPlanEntries.map((entry, idx) => (
                        <li
                          key={idx}
                          className={`plan-item plan-item--${entry.status}`}
                          data-status={entry.status}
                        >
                          <span aria-hidden="true">
                            {entry.status === 'completed'
                              ? '✓'
                              : entry.status === 'in_progress'
                                ? '●'
                                : entry.status === 'failed'
                                  ? '✕'
                                  : entry.status === 'skipped'
                                    ? '⊘'
                                    : '○'}
                          </span>
                          <span>{entry.content}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Full Timeline & Unified Process Folding (R4, R5, R15) */}
              <AcpTimelineCards
                snapshot={snapshot}
                capabilities={capabilities}
                canFork={canFork}
                busyAction={busyAction}
                jumpItemId={jumpItemId}
                hostId={hostId}
                scrollContainerRef={scrollRef}
                followBottomRef={nearBottomRef}
                initialOffset={readingPositions.get(readingKey)}
                searchQuery={searchOpen ? searchQuery : ''}
                activeSearchItemId={activeSearchMatch?.itemId ?? null}
                searchMatchedItemIds={searchMatchedItemIds}
                forceExpandedSegments={forceExpandedSegments}
                forceExpandedItems={forceExpandedItems}
                onOpenDiffFile={handleOpenDiffFile}
                onCancelWorkItem={(kind, target, subagent) =>
                  void handleCancelWorkItem(kind, target, subagent)
                }
                onKillTerminal={(terminalId) => void handleKillTerminal(terminalId)}
                onQuote={(text) => {
                  const quote = text.trim().split('\n').map((line) => '> ' + line).join('\n');
                  setDraftText((draft) => (draft ? draft + '\n\n' : '') + quote + '\n\n');
                  window.requestAnimationFrame(() => textareaRef.current?.focus());
                }}
                onForkAtMessage={(msg) => void handleForkAtMessage(msg)}
                onEditResendMessage={(msg) => {
                  setForkError(null);
                  setForkEditMessage(msg);
                }}
                onRegenerate={(target) => void handleRegenerate(target)}
                onToast={onToast}
              />
            </div>
          )}
        </div>

        {showChatPane && showScrollToBottom && (
          <button
            type="button"
            className="scroll-bottom-fab"
            onClick={() => scrollToBottom('smooth')}
            data-testid="acp-scroll-bottom-btn"
          >
            <IconArrowDown size={14} />
            <span>{t('acp.scrollToBottom')}</span>
          </button>
        )}
      </div>

      {showChatPane && dockItemCount > 0 && (
        <div className="review-dock" data-testid="acp-action-dock">
          <button type="button" className="review-dock__button" data-testid="acp-dock-collapse-btn"
            aria-expanded={Boolean(reviewMode)} aria-haspopup="dialog" onClick={() => setReviewMode('all')}>
            <strong>{t('acp.dockTitle', { count: dockItemCount })}</strong>
            <span>{t(relevantSecretNotices.length === dockItemCount ? 'wb.attn.secret_desktop_only' : 'acp.review.open')} →</span>
          </button>
          <MobileSheet open={Boolean(reviewMode)} onClose={closeReview} testId="approval-sheet"
            label={t('acp.dockTitle', { count: dockItemCount })}>
            <div className="sheet__header">
              <h2 className="sheet__title">{t('acp.dockTitle', { count: dockItemCount })}</h2>
              <button className="btn btn--sm btn--ghost" type="button" onClick={closeReview}
                data-testid="acp-review-close">{t('acp.review.context')}</button>
            </div>
            <div className="review-target">
              <strong>{title}</strong>
              <span>{[hostName, snapshot.transport?.name, toolDisplayName, snapshot.directory].filter(Boolean).join(' · ')}</span>
            </div>
            {composerError && <div className="notice-box notice-box--danger" role="alert">{composerError}</div>}
            {preview ? (
              <>
                <div className="sheet__body review-stack" data-testid="approval-preview">
                  {batchCurrent ? previewEntries.map((entry) => (
                    <div key={entry.requestId} className="dock-card">
                      <strong>{entry.title}</strong>
                      {renderApprovalDetails(entry.requestId)}
                    </div>
                  )) : <div role="status">{t('acp.review.changed')}</div>}
                </div>
                <div className="sheet__footer">
                  <button className="btn btn--secondary" type="button" disabled={Boolean(busyAction)}
                    onClick={() => setPreview(null)}>{t('common.back')}</button>
                  <button className={`btn ${preview.mode === 'allow' ? 'btn--primary' : 'btn--danger-outline'}`}
                    type="button" disabled={!batchCurrent || Boolean(busyAction)}
                    data-testid="batch-confirm-btn" onClick={() => void handleBatchRespond(preview.mode)}>
                    {t(preview.mode === 'allow' ? 'acp.batchAllow' : 'acp.batchReject', { count: previewEntries.length })}
                  </button>
                </div>
              </>
            ) : (
            <div className="sheet__body review-stack" key={reviewMode}>
              {/* Dedicated Multi-Step AskUserQuestion Card (R3) */}
              {userQuestionItems.length > 0 && (
                <AcpAskUserCard
                  hostId={hostId ?? ''}
                  sessionId={snapshot.id}
                  submitting={answering}
                  setSubmitting={setAnswering}
                  items={userQuestionItems}
                  questionDrafts={questionDrafts}
                  setQuestionDrafts={setQuestionDrafts}
                  pendingSet={pendingSet}
                  capabilities={capabilities}
                  disabled={busyAction !== null}
                  onSettled={async () => { await onRefreshSnapshot(snapshot.id); }}
                  onToast={onToast}
                  onError={setComposerError}
                />
              )}

              {/* Standard Tool Permissions, Access Confirmations, Elicitations */}
              {reviewRows.map((item) => {
                if (item.kind === 'tool' && item.permission) {
                  const perm = item.permission;
                  return (
                    <div
                      key={perm.requestId}
                      className="dock-card"
                      data-testid={`dock-perm-${perm.requestId}`}
                    >
                      <div className="dock-card__title">{item.title || item.callId}</div>
                      {renderApprovalDetails(perm.requestId)}

                      {capabilities.canApproveStandard && (
                        <div className="action-row">
                          {perm.options.map((opt) => {
                            const isPersistentOption = isPersistentPermissionOptionKind(opt.kind);
                            const locked =
                              isPersistentOption && !capabilities.canManagePersistentRules;
                            return (
                              <button
                                key={opt.optionId}
                                type="button"
                                className={`btn btn--xs ${
                                  opt.kind.startsWith('allow')
                                    ? 'btn--primary'
                                    : opt.kind.startsWith('reject')
                                      ? 'btn--danger-outline'
                                      : 'btn--secondary'
                                }`}
                                data-persistent={isPersistentOption}
                                disabled={busyAction !== null || locked}
                                title={locked ? t('acp.ruleLocked') : undefined}
                                onClick={() =>
                                  handleRespondPermission(perm.requestId, opt.optionId, false)
                                }
                                data-testid={`perm-opt-${perm.requestId}-${opt.optionId}`}
                              >
                                {locked && <IconLock size={12} />}
                                {opt.name}
                              </button>
                            );
                          })}

                          {perm.ruleCandidate && (
                            <button
                              type="button"
                              className="btn btn--xs btn--secondary"
                              disabled={busyAction !== null || !capabilities.canManagePersistentRules}
                              title={
                                !capabilities.canManagePersistentRules
                                  ? t('acp.ruleLocked')
                                  : undefined
                              }
                              onClick={() => handleAddPersistentRule(perm.requestId)}
                              data-persistent="true"
                              data-testid={`perm-rule-${perm.requestId}`}
                            >
                              {!capabilities.canManagePersistentRules && <IconLock size={12} />}
                              {t('acp.ruleAlwaysAllow')} ({perm.ruleCandidate.label})
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                }

                if (item.kind === 'access' && item.requestId) {
                  const acc: AcpAccess = item;
                  return (
                    <div
                      key={acc.requestId}
                      className="dock-card"
                      data-testid={`dock-access-${acc.requestId}`}
                    >
                      <div className="dock-card__title">
                        {t('acp.access.title', { kind: acc.accessKind })}
                      </div>
                      <div className="meta-text mono-wrap">{acc.path}</div>
                      {acc.detail && <div className="meta-text mono-wrap">{acc.detail}</div>}
                      {capabilities.canApproveStandard && (
                        <div className="action-row">
                          <button
                            type="button"
                            className="btn btn--xs btn--primary"
                            disabled={busyAction !== null}
                            onClick={() => handleRespondAccess(acc.requestId!, 'once')}
                            data-testid={`access-once-${acc.requestId}`}
                          >
                            {t('acp.access.once')}
                          </button>
                          <button
                            type="button"
                            className="btn btn--xs btn--secondary"
                            disabled={busyAction !== null}
                            onClick={() => handleRespondAccess(acc.requestId!, 'session')}
                            data-testid={`access-session-${acc.requestId}`}
                          >
                            {t('acp.access.session')}
                          </button>
                          <button
                            type="button"
                            className="btn btn--xs btn--danger-outline"
                            disabled={busyAction !== null}
                            onClick={() => handleRespondAccess(acc.requestId!, 'deny')}
                            data-testid={`access-deny-${acc.requestId}`}
                          >
                            {t('acp.access.deny')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }

                if (item.kind === 'elicitation' && item.requestId) {
                  const el: AcpElicitation = item;
                  const reqId: string = item.requestId;
                  const currentVals = formValues[reqId] ?? {};
                  const props = Object.entries(el.requestedSchema?.properties ?? {});
                  return (
                    <div
                      key={reqId}
                      className="dock-card"
                      data-testid={`dock-elicitation-${reqId}`}
                    >
                      <div className="dock-card__title">
                        {el.mode === 'url'
                          ? t('acp.elicitation.urlTitle')
                          : t('acp.elicitation.formTitle')}
                      </div>
                      <div className="body-text">{el.message}</div>
                      {el.mode === 'url' && el.url && (
                        <div className="meta-text mono-wrap">
                          {el.site ? `${el.site} · ` : ''}
                          {el.url}
                        </div>
                      )}

                      {el.mode === 'form' && capabilities.canApproveStandard && (
                        <div className="elicitation-fields">
                          {props.map(([fieldKey, schema]) => {
                            const label = schema.title || fieldKey;
                            const choices =
                              schema.enum?.map((v) => ({ value: v, title: v })) ??
                              schema.oneOf?.map((o) => ({ value: o.const, title: o.title || o.const })) ??
                              schema.anyOf?.map((o) => ({ value: o.const, title: o.title || o.const }));

                            if (schema.type === 'boolean') {
                              return (
                                <label key={fieldKey} className="checkbox-row">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(
                                      currentVals[fieldKey] ?? schema.default ?? false,
                                    )}
                                    onChange={(e) =>
                                      setElicitationField(reqId, fieldKey, e.target.checked)
                                    }
                                    data-testid={`el-field-${fieldKey}`}
                                  />
                                  <span>{label}</span>
                                </label>
                              );
                            }

                            if (schema.type === 'array') {
                              const arrayChoices =
                                schema.items?.enum?.map((v) => ({ value: v, title: v })) ??
                                schema.items?.oneOf?.map((o) => ({
                                  value: o.const,
                                  title: o.title || o.const,
                                })) ??
                                schema.items?.anyOf?.map((o) => ({
                                  value: o.const,
                                  title: o.title || o.const,
                                })) ??
                                [];
                              const selectedArr = Array.isArray(currentVals[fieldKey])
                                ? (currentVals[fieldKey] as string[])
                                : Array.isArray(schema.default)
                                  ? (schema.default as string[])
                                  : [];
                              if (arrayChoices.length > 0) {
                                return (
                                  <div
                                    key={fieldKey}
                                    className="field"
                                    data-testid={`el-field-${fieldKey}`}
                                  >
                                    <span className="field__label">{label}</span>
                                    <div className="ask-user__options">
                                      {arrayChoices.map((c) => {
                                        const checked = selectedArr.includes(c.value);
                                        return (
                                          <label key={c.value} className="checkbox-row">
                                            <input
                                              type="checkbox"
                                              checked={checked}
                                              onChange={(e) => {
                                                const next = e.target.checked
                                                  ? [...selectedArr, c.value]
                                                  : selectedArr.filter((v) => v !== c.value);
                                                setElicitationField(reqId, fieldKey, next);
                                              }}
                                              data-testid={`el-field-${fieldKey}-${c.value}`}
                                            />
                                            <span>{c.title}</span>
                                          </label>
                                        );
                                      })}
                                    </div>
                                  </div>
                                );
                              }
                            }

                            if (choices && choices.length > 0) {
                              return (
                                <label key={fieldKey} className="field">
                                  <span className="field__label">{label}</span>
                                  <select
                                    className="field__select"
                                    value={String(currentVals[fieldKey] ?? schema.default ?? '')}
                                    onChange={(e) =>
                                      setElicitationField(reqId, fieldKey, e.target.value)
                                    }
                                    data-testid={`el-field-${fieldKey}`}
                                  >
                                    <option value="">--</option>
                                    {choices.map((c) => (
                                      <option key={c.value} value={c.value}>
                                        {c.title}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              );
                            }

                            const isNumeric =
                              schema.type === 'number' || schema.type === 'integer';
                            const rawValue =
                              fieldKey in currentVals ? currentVals[fieldKey] : schema.default;
                            const displayValue =
                              rawValue === undefined || rawValue === null ? '' : String(rawValue);

                            return (
                              <label key={fieldKey} className="field">
                                <span className="field__label">{label}</span>
                                <input
                                  type={isNumeric ? 'number' : 'text'}
                                  className="field__input"
                                  value={displayValue}
                                  onChange={(e) => {
                                    const nextStr = e.target.value;
                                    if (isNumeric) {
                                      if (nextStr === '') {
                                        setElicitationField(reqId, fieldKey, undefined);
                                      } else {
                                        const parsed = Number(nextStr);
                                        setElicitationField(
                                          reqId,
                                          fieldKey,
                                          Number.isNaN(parsed) ? undefined : parsed,
                                        );
                                      }
                                    } else {
                                      setElicitationField(reqId, fieldKey, nextStr);
                                    }
                                  }}
                                  data-testid={`el-field-${fieldKey}`}
                                />
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {capabilities.canApproveStandard && (
                        <div className="action-row">
                          <button
                            type="button"
                            className="btn btn--xs btn--primary"
                            disabled={busyAction !== null}
                            onClick={() => handleRespondElicitation(el, 'accept')}
                            data-testid={`el-accept-${reqId}`}
                          >
                            {t('acp.elicitation.accept')}
                          </button>
                          <button
                            type="button"
                            className="btn btn--xs btn--danger-outline"
                            disabled={busyAction !== null}
                            onClick={() => handleRespondElicitation(el, 'decline')}
                            data-testid={`el-decline-${reqId}`}
                          >
                            {t('acp.elicitation.decline')}
                          </button>
                          <button
                            type="button"
                            className="btn btn--xs btn--ghost"
                            disabled={busyAction !== null}
                            onClick={() => handleRespondElicitation(el, 'cancel')}
                          >
                            {t('acp.elicitation.cancel')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }
                return null;
              })}
              {/* Prompt Secrets Red-Line Readonly Cards (NO approve buttons!) */}
              {relevantSecretNotices.map((notice, idx) => (
                <div
                  key={`sec-${idx}-${notice.expires_at}`}
                  className="dock-card dock-card--secret"
                  data-testid="dock-secret-redline-card"
                >
                  <div className="card__top">
                    <span className="pill pill--danger">{t('wb.attn.secret_desktop_only')}</span>
                    <span className="meta-text">
                      {formatRemainingCountdown(notice.expires_at, nowSecs)
                        ? t('wb.secretExpires', {
                            time: formatRemainingCountdown(notice.expires_at, nowSecs)!,
                          })
                        : ''}
                    </span>
                  </div>
                  <div className="dock-card__title">
                    {t('wb.secretAliases', { aliases: notice.aliases.join(', ') })}
                  </div>
                  <div className="secret-redline-box__notice">{t('wb.secretCardNotice')}</div>
                </div>
              ))}

            </div>
            )}
            {!preview && batchPlan.hasBatchActions && capabilities.canApproveStandard && (
              <div className="sheet__footer review-batch">
                {(['allow', 'reject'] as const).map((mode) => {
                  const rows = batchEntries(mode);
                  return rows.length < 2 ? null : (
                    <button key={mode} type="button" className="btn btn--secondary btn--sm"
                      disabled={busyAction !== null}
                      onClick={() => setPreview({ mode, fingerprint: batchFingerprint(rows) })}
                      data-testid={`batch-${mode}-btn`}>
                      {t(mode === 'allow' ? 'acp.review.allow' : 'acp.review.reject', { count: rows.length })}
                    </button>
                  );
                })}
              </div>
            )}
          </MobileSheet>
        </div>
      )}

      {/* Mobile & Web Composer Bar (Chat sub-tab / wide always visible) */}
      {showChatPane && (
        <div className="composer-bar" data-testid="acp-composer">
          {/* Layer-2 Run Status & Queue Peek/Steer Bar (R3) */}
          <AcpLayer2Bar
            snapshot={snapshot}
            turnActive={turnActive}
            capabilities={capabilities}
            busyAction={busyAction}
            waitedMs={waitedMs}
            onQueueSendNow={requestQueueNow} sendNowLabel={queueActionLabel}
            onQueueUpdate={(id, text) => handleQueueUpdate(id, text)}
            onQueueTogglePause={() => void handleQueueTogglePause()}
            onQueueRemove={(id) => void handleQueueRemove(id)}
            onOpenQueueTab={() => {
              if (isWide) {
                setInspectorTab('queue');
                setInspectorOpen(true);
              } else {
                setSubTab('queue');
              }
            }}
          />

          {/* Slash Command or @ Mention Completion Overlay (R2) */}
          {activeSlash !== null && (
            <AcpSlashMenu
              commands={snapshot.commands ?? []}
              query={activeSlash}
              onSelect={handleSelectSlashCommand}
              onClose={() => setMenuDismissedAt(draftText)}
            />
          )}
          {activeMention !== null && (
            <AcpMentionMenu
              sessionId={snapshot.id}
              query={activeMention.query}
              servicesFiles={snapshot.services?.files ?? true}
              servicesReason={snapshot.services?.reason ?? null}
              onSelect={handleSelectMentionFile}
              onClose={() => setMenuDismissedAt(draftText)}
            />
          )}

          {/* Suggestions Chips (R2) */}
          {showSuggestions && (
            <AcpSuggestionsBar
              suggestions={snapshot.suggestions ?? []}
              disabled={busyAction !== null}
              onPick={(prompt) => {
                setDraftText(prompt);
                setCaretPos(prompt.length);
                textareaRef.current?.focus();
              }}
            />
          )}

          {deliveryCheck}
          {draft.missing.length > 0 && (
            <div role="alert" className="notice-box notice-box--warning" data-testid="acp-missing-attachments">
              {t('acp.delivery.missing', { count: draft.missing.length })}
              <button type="button" className="btn btn--sm btn--ghost" onClick={composer.discardMissing}>
                {t('acp.delivery.removeMissing')}
              </button>
            </div>
          )}
          {(composerError || imageUnsupported) && (
            <div className="notice-box notice-box--danger" role="alert" data-testid="composer-error">
              {composerError || t('acp.attachError.capability_unsupported')}
            </div>
          )}

          {/* Sculpted Full-Width Quiet Studio Composer Capsule (R1, R4, R5) */}
          <div className="composer-capsule" data-testid="acp-composer-capsule">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="sr-only"
              onChange={handleFileChange}
              data-testid="acp-photo-input"
            />

            {/* Draft Image & File Attachment Chips (only rendered when attachments exist) */}
            {(draftImages.length > 0 || draftFiles.length > 0) && (
              <div className="attach-thumb-row composer-capsule__attachments" data-testid="draft-attachments">
                {draftImages.map((img) => (
                  <div key={img.id} className="attach-thumb">
                    {img.dataBase64 && <img
                      className="attach-thumb__img"
                      src={`data:${img.mimeType};base64,${img.dataBase64}`}
                      alt={img.name}
                    />}
                    <span className="attach-thumb__name">{img.name}</span>
                    <button
                      type="button"
                      className="attach-thumb__remove"
                      onClick={() =>
                        setDraftImages((prev) => prev.filter((item) => item.id !== img.id))
                      }
                      aria-label={t('common.delete')}
                    >
                      ×
                    </button>
                  </div>
                ))}
                {draftFiles.map((file) => (
                  <div
                    key={file.id}
                    className="attach-thumb attach-thumb--file"
                    data-testid={`draft-file-${file.path}`}
                  >
                    <IconFile size={14} />
                    <span className="attach-thumb__name" title={file.path}>
                      {file.name}
                    </span>
                    <button
                      type="button"
                      className="attach-thumb__remove"
                      onClick={() =>
                        setDraftFiles((prev) => prev.filter((item) => item.id !== file.id))
                      }
                      aria-label={t('common.delete')}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Full-Width 16px Auto-Growing Textarea */}
            <textarea
              ref={textareaRef}
              className="composer-bar__input composer-capsule__input"
              rows={1}
              value={draftText}
              onChange={(e) => {
                setDraftText(e.target.value);
                setCaretPos(e.target.selectionStart ?? e.target.value.length);
                setMenuDismissedAt(null);
              }}
              onClick={(e) =>
                setCaretPos(e.currentTarget.selectionStart ?? draftText.length)
              }
              onKeyUp={(e) =>
                setCaretPos(e.currentTarget.selectionStart ?? draftText.length)
              }
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onKeyDown={(e) => {
                if (e.defaultPrevented || isImeEventComposing(e, composingRef.current)) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  if (activeSlash !== null || activeMention !== null) {
                    setMenuDismissedAt(draftText);
                  } else if (searchOpen) {
                    closeSearch();
                  } else {
                    e.currentTarget.blur();
                  }
                  return;
                }
                if (e.key === 'Enter') {
                  const isMod = e.metaKey || e.ctrlKey;
                  const shouldSend =
                    isMod ||
                    (effectiveSendShortcut === 'enter' &&
                      !e.shiftKey &&
                      !e.altKey &&
                      activeSlash === null &&
                      activeMention === null);
                  if (shouldSend) {
                    e.preventDefault();
                    if (canCompose && busyAction === null && hasDraftPayload) {
                      submitDraft();
                    }
                  }
                }
              }}
              disabled={!canCompose}
              placeholder={t('acp.composerPlaceholder')}
              data-testid="acp-composer-input"
            />

            {/* Compact Single-Row Bottom Toolbar: Photo / Prompt / Config / Context Ring / Primary CTA */}
            <div ref={utilityRowRef} className="composer-capsule__toolbar">
              <div className="composer-capsule__tools">
                <button
                  type="button"
                  className="capsule-tool-btn"
                  disabled={!canCompose}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label={t('acp.photo')}
                  data-testid="acp-photo-btn"
                >
                  <IconCamera size={16} />
                </button>
                <button
                  type="button"
                  className="capsule-tool-btn"
                  disabled={!canCompose}
                  onClick={() => setPromptPickerOpen(true)}
                  aria-label={t('acp.composer.insertPrompt')}
                  data-testid="acp-prompt-picker-btn"
                >
                  <IconBookOpen size={15} />
                </button>
                <AcpConfigControls
                  snapshot={snapshot}
                  disabled={!canCompose || busyAction !== null}
                  onSelectMode={(modeId, label) => void handleSelectMode(modeId, label)}
                  onSelectConfig={(configId, value, label) =>
                    void handleSelectConfig(configId, value, label)
                  }
                />
              </div>

              <div className="composer-capsule__actions">
                <AcpContextChip
                  usage={snapshot.info?.usage}
                  rate={rateReading}
                  rateFits={rateFits}
                  canCompact={canCompact}
                  busy={busyAction !== null}
                  onCompact={() => void handleCompactContext()}
                />

                {turnActive && capabilities.canWriteSession ? (
                  <>
                    {hasDraftPayload && delivery.control(submitDraft, busyAction !== null || !canCompose || draftBlocked, true)}
                    {showForceStop ? (
                      <button
                        type="button"
                        className="capsule-action-btn capsule-action-btn--danger-pill"
                        disabled={busyAction !== null && busyAction !== 'stop'}
                        onClick={() => delivery.confirmForce(() => void handleForceStop())}
                        data-testid="acp-force-stop-btn"
                      >
                        <IconStopCircle size={13} />
                        <span>
                          {t('acp.forceStop')}
                        </span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="capsule-action-btn capsule-action-btn--stop"
                        disabled={busyAction !== null || snapshot.state === 'stopping'}
                        onClick={() => void handleStopTurn()}
                        aria-label={t('acp.stop')}
                        data-testid="acp-stop-btn"
                      >
                        <IconStopCircle size={15} />
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    className={`capsule-action-btn ${
                      canCompose && hasDraftPayload
                        ? 'capsule-action-btn--send-active'
                        : 'capsule-action-btn--send-idle'
                    }`}
                    disabled={!canCompose || busyAction !== null || !hasDraftPayload || draftBlocked}
                    onClick={submitDraft}
                    aria-label={t('acp.send')}
                    data-testid="acp-send-btn"
                  >
                    <IconArrowUp size={16} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
        </div>

        {/* Collapsible Right Diff / Queue / Outline Inspector Drawer on Wide Web (>=960px) */}
        {isWide && inspectorOpen && (
          <aside
            className="acp-inspector-drawer"
            aria-label={
              inspectorTab === 'diff'
                ? t('acp.tab.diff')
                : inspectorTab === 'files'
                  ? t('files.tab')
                  : inspectorTab === 'queue'
                    ? t('acp.tab.queue')
                    : t('acp.tools.outline')
            }
            data-testid="acp-inspector-drawer"
          >
            <div className="acp-inspector-drawer__header">
              <div className="segmented segmented--compact">
                <button
                  type="button"
                  className={`segmented__btn ${inspectorTab === 'diff' ? 'is-active' : ''}`}
                  onClick={() => setInspectorTab('diff')}
                  data-testid="acp-inspector-tab-diff"
                >
                  {t('acp.menu.changes')}
                  {hasDiffChanges && (
                    <span className="pill pill--accent" data-testid="acp-inspector-diff-count">
                      {diffBadgeCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className={`segmented__btn ${inspectorTab === 'files' ? 'is-active' : ''}`}
                  onClick={() => setInspectorTab('files')}
                  data-testid="acp-inspector-tab-files"
                >
                  {t('files.tab')}
                </button>
                <button
                  type="button"
                  className={`segmented__btn ${inspectorTab === 'queue' ? 'is-active' : ''}`}
                  onClick={() => setInspectorTab('queue')}
                  data-testid="acp-inspector-tab-queue"
                >
                  {t('acp.tab.queue')}
                  {queueCount > 0 && <span className="pill pill--accent">{queueCount}</span>}
                </button>
                <button
                  type="button"
                  className={`segmented__btn ${inspectorTab === 'outline' ? 'is-active' : ''}`}
                  onClick={() => setInspectorTab('outline')}
                  data-testid="acp-inspector-tab-outline"
                >
                  {t('acp.tools.outline')}
                </button>
              </div>
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => setInspectorOpen(false)}
                aria-label={t('common.collapse')}
                data-testid="acp-inspector-close-btn"
              >
                ×
              </button>
            </div>
            <div className="acp-inspector-drawer__body">
              {inspectorTab === 'diff' ? (
                <AcpDiffRewindPanel commentKey={readingKey} commentHost={[hostName, draftHostKey].filter(Boolean).join(' · ')}
                  sessionId={snapshot.id}
                  directory={snapshot.directory}
                  selectedFileRequest={selectedDiffRequest}
                  capabilities={capabilities}
                  canSubmitComments={canCompose && sessionLive}
                  refreshToken={worktreeRefreshToken}
                  onSubmitReviewComments={(md) => handleSubmitReviewComments(md)}
                  onToast={onToast}
                />
              ) : inspectorTab === 'files' ? (
                <AcpFileBrowserPanel
                  sessionId={snapshot.id}
                  canInsertRef={canCompose}
                  onInsertLineRef={handleInsertLineRef}
                  onToast={onToast}
                />
              ) : inspectorTab === 'queue' ? (
                queuePanel
              ) : (
                <AcpOutlineList
                  snapshot={snapshot}
                  onJumpToItem={(itemId) => scrollToTimelineItem(itemId)}
                />
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Same-Host Active Session Quick Switcher Sheet */}
      <MobileSheet
        open={switcherOpen}
        onClose={() => setSwitcherOpen(false)}
        testId="session-switcher-sheet"
      >
        <div className="sheet__header">
          <div className="sheet__title-group">
            <h3 className="sheet__title">{t('session.switchTitle')}</h3>
            {hostName && (
              <span className="meta-text" data-testid="session-switcher-host">
                {hostName}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => setSwitcherOpen(false)}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          <div className="switcher-list">
            {switcherList.map((item) => {
              const isCurrent = item.kind === 'acp' && item.id === snapshot.id;
              return (
                <button
                  key={`${item.kind}-${item.id}`}
                  type="button"
                  className={`switcher-item ${isCurrent ? 'is-current' : ''}`}
                  onClick={() => {
                    setSwitcherOpen(false);
                    if (!isCurrent && onSwitchSession) {
                      onSwitchSession(item.kind, item.id);
                    }
                  }}
                  data-testid={`session-switch-item-${item.kind}-${item.id}`}
                >
                  <div className="switcher-item__main">
                    <div className="switcher-item__top">
                      <span
                        className={`kind-tag ${
                          item.kind === 'acp' ? 'kind-tag--acp' : 'kind-tag--pty'
                        }`}
                      >
                        {item.kind === 'acp' ? 'ACP' : 'PTY'}
                      </span>
                      <span className="switcher-item__title">{item.title}</span>
                    </div>
                    <div className="meta-text">
                      {item.toolName} · {item.statusLabel}
                    </div>
                  </div>
                  <div className="switcher-item__right">
                    {isCurrent ? (
                      <span className="pill pill--accent">{t('session.switchCurrent')}</span>
                    ) : (
                      <span
                        className={`status-dot status-dot--${
                          item.needsAttention ? 'warn' : item.running ? 'ok' : 'off'
                        }`}
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
          {switcherList.length <= 1 && (
            <div className="meta-text" style={{ textAlign: 'center', paddingTop: 4 }}>
              {t('session.switchEmpty')}
            </div>
          )}
        </div>
      </MobileSheet>

      {/* Unified `···` Session Menu Sheet (Views / Controls / Reading & Appearance, R4, R5) */}
      <MobileSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        testId="acp-settings-menu"
      >
        <div className="sheet__header">
          <div className="sheet__title-group">
            <h3 className="sheet__title">{t('acp.menu.title')}</h3>
            {hostName && (
              <span className="meta-text" data-testid="session-menu-host">
                {hostName}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => setMenuOpen(false)}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          {/* Group 1: Views & Tools */}
          <div className="menu-group">
            <div className="menu-group__label">{t('acp.menu.views')}</div>
            <div className="settings-group card">
              <button
                type="button"
                className="menu-action-row"
                onClick={() => {
                  setMenuOpen(false);
                  if (isWide) {
                    setInspectorTab('diff');
                    setInspectorOpen(true);
                  } else {
                    setSubTab('diff');
                  }
                }}
                data-testid="acp-menu-diff"
              >
                <span className="menu-action-row__lead">
                  <IconFileDiff size={15} />
                  <span>{t('acp.tab.diff')}</span>
                </span>
                {hasDiffChanges && <span className="pill pill--accent">{diffBadgeCount}</span>}
              </button>

              <button
                type="button"
                className="menu-action-row"
                onClick={() => {
                  setMenuOpen(false);
                  if (isWide) {
                    setInspectorTab('files');
                    setInspectorOpen(true);
                  } else {
                    setSubTab('files');
                  }
                }}
                data-testid="acp-menu-files"
              >
                <span className="menu-action-row__lead">
                  <IconFolder size={15} />
                  <span>{t('files.tab')}</span>
                </span>
              </button>

              <button
                type="button"
                className="menu-action-row"
                onClick={() => {
                  setMenuOpen(false);
                  if (isWide) {
                    setInspectorTab('queue');
                    setInspectorOpen(true);
                  } else {
                    setSubTab('queue');
                  }
                }}
                data-testid="acp-menu-queue"
              >
                <span className="menu-action-row__lead">
                  <IconLayers size={15} />
                  <span>{t('acp.tab.queue')}</span>
                </span>
                {queueCount > 0 && <span className="pill pill--accent">{queueCount}</span>}
              </button>

              <button
                type="button"
                className="menu-action-row"
                onClick={() => {
                  setMenuOpen(false);
                  if (!isWide && subTab !== 'chat') setSubTab('chat');
                  setSearchOpen(true);
                }}
                data-testid="acp-menu-search"
              >
                <span className="menu-action-row__lead">
                  <IconSearch size={15} />
                  <span>{t('acp.tools.search')}</span>
                </span>
              </button>

              <button
                type="button"
                className="menu-action-row"
                onClick={() => {
                  setMenuOpen(false);
                  if (isWide) {
                    setInspectorTab('outline');
                    setInspectorOpen(true);
                  } else {
                    setOutlineOpen(true);
                  }
                }}
                data-testid="acp-menu-outline"
              >
                <span className="menu-action-row__lead">
                  <IconList size={15} />
                  <span>{t('acp.tools.outline')}</span>
                </span>
              </button>

              <button
                type="button"
                className="menu-action-row"
                onClick={() => {
                  setMenuOpen(false);
                  setExportOpen(true);
                }}
                data-testid="acp-menu-export"
              >
                <span className="menu-action-row__lead">
                  <IconDownload size={15} />
                  <span>{t('acp.tools.export')}</span>
                </span>
              </button>
            </div>
          </div>

          {/* Group 2: Session Controls */}
          <div className="menu-group">
            <div className="menu-group__label">{t('acp.menu.controls')}</div>
            <div className="settings-group card">
              {/* R14 Shared-Service Tiered Permission Profile Selector */}
              <div
                className="settings-row settings-row--stacked"
                data-testid="acp-permission-profile-selector"
              >
                <span className="settings-row__label">
                  <IconShield size={13} /> {t('acp.profile.title')}
                </span>
                <div className="segmented segmented--compact">
                  {(['manual', 'workspace_safe', 'auto_yolo'] as const).map((prof) => {
                    const active = currentPermissionProfile === prof;
                    const gate = evaluatePermissionProfileSwitch({
                      current: currentPermissionProfile,
                      target: prof,
                      capabilities,
                      locked: permissionProfileLocked,
                      autoApproveToggle: snapshot.autoApproveToggle,
                    });
                    const isLockedUpgrade = !gate.allowed && gate.reason === 'high_risk_locked';
                    return (
                      <button
                        key={prof}
                        type="button"
                        className={`segmented__btn ${active ? 'is-active' : ''}`}
                        disabled={!gate.allowed || busyAction !== null}
                        title={
                          !gate.allowed
                            ? gate.reason === 'locked'
                              ? t('acp.profile.lockedHint')
                              : t('acp.profile.upgradeLockedHint')
                            : undefined
                        }
                        onClick={() => void handleSetPermissionProfile(prof)}
                        data-testid={`acp-profile-opt-${prof}`}
                      >
                        {isLockedUpgrade && <IconLock size={11} />}
                        <span>{t(`acp.profile.${prof}`)}</span>
                      </button>
                    );
                  })}
                </div>
                {permissionProfileLocked ? (
                  <span className="meta-text" data-testid="acp-profile-locked-hint">
                    {t('acp.profile.lockedHint')}
                  </span>
                ) : !capabilities.canUpgradePermissionProfile && !capabilities.isReadOnly ? (
                  <span className="meta-text" data-testid="acp-profile-upgrade-hint">
                    {t('acp.profile.upgradeLockedHint')}
                  </span>
                ) : null}
                {currentPermissionProfile !== 'manual' &&
                  capabilities.canDowngradePermissionProfile &&
                  !permissionProfileLocked && (
                    <button
                      type="button"
                      className="btn btn--xs btn--danger-outline"
                      disabled={busyAction !== null}
                      onClick={() => void handleSetPermissionProfile('manual')}
                      data-testid="acp-profile-emergency-brake"
                    >
                      {t('acp.profile.emergencyBrake')}
                    </button>
                  )}
              </div>

              <div className="settings-row">
                <span className="settings-row__label">
                  {t('acp.autoApprove')}
                  {!capabilities.canSetAutoApprove && (
                    <span className="meta-text" style={{ display: 'block', fontSize: '11px' }}>
                      {t('acp.autoApproveLocked')}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className={`pill-btn ${snapshot.autoApprove ? 'pill-btn--warn' : ''}`}
                  disabled={!capabilities.canSetAutoApprove || busyAction === 'auto_approve'}
                  title={!capabilities.canSetAutoApprove ? t('acp.autoApproveLocked') : undefined}
                  onClick={() => void handleToggleAutoApprove()}
                  data-testid="acp-auto-approve-btn"
                >
                  {!capabilities.canSetAutoApprove && <IconLock size={12} />}
                  <span>
                    {snapshot.autoApprove ? 'ON' : 'OFF'}
                  </span>
                </button>
              </div>

              {/* R6 Session Maintenance: Compact / Rename / Archive / Native History */}
              {capabilities.canManageSession && sessionLive && (
                <button
                  type="button"
                  className="menu-action-row"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setMenuOpen(false);
                    void handleCompactContext();
                  }}
                  data-testid="acp-menu-compact"
                >
                  <span className="menu-action-row__lead">
                    <IconMinimize size={15} />
                    <span>{t('acp.menu.compact')}</span>
                  </span>
                </button>
              )}

              {capabilities.canManageSession && (
                <button
                  type="button"
                  className="menu-action-row"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setMenuOpen(false);
                    setRenameError(null);
                    setRenameOpen(true);
                  }}
                  data-testid="acp-menu-rename"
                >
                  <span className="menu-action-row__lead">
                    <IconEdit size={15} />
                    <span>{t('acp.menu.rename')}</span>
                  </span>
                </button>
              )}

              {capabilities.canManageSession && (
                <button
                  type="button"
                  className="menu-action-row"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setMenuOpen(false);
                    void handleToggleArchive();
                  }}
                  data-testid="acp-menu-archive"
                >
                  <span className="menu-action-row__lead">
                    <IconArchive size={15} />
                    <span>
                      {snapshot.archived ? t('acp.menu.unarchive') : t('acp.menu.archive')}
                    </span>
                  </span>
                </button>
              )}

              <button
                type="button"
                className="menu-action-row"
                onClick={() => {
                  setMenuOpen(false);
                  setNativeHistoryOpen(true);
                }}
                data-testid="acp-menu-agent-history"
              >
                <span className="menu-action-row__lead">
                  <IconList size={15} />
                  <span>{t('acp.menu.agentHistory')}</span>
                </span>
              </button>

              {canMenuReconnect && (
                <button
                  type="button"
                  className="menu-action-row"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setMenuOpen(false);
                    void handleReconnect();
                  }}
                  data-testid="acp-menu-reconnect"
                >
                  <span className="menu-action-row__lead">
                    <IconRefresh size={15} />
                    <span>{t('acp.ended.reconnect')}</span>
                  </span>
                </button>
              )}

              {canMenuResumeEndpoint && (
                <button
                  type="button"
                  className="menu-action-row"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setMenuOpen(false);
                    void handleResumeEndpoint();
                  }}
                  data-testid="acp-menu-resume"
                >
                  <span className="menu-action-row__lead">
                    <IconRefresh size={15} />
                    <span>{t('acp.ended.resume')}</span>
                  </span>
                </button>
              )}

              {capabilities.canControl && (
                <div className="settings-row">
                  <span className="settings-row__label">{t('acp.ended.close')}</span>
                  <button
                    type="button"
                    className={`btn btn--xs ${menuConfirmClose ? 'btn--danger' : 'btn--danger-outline'}`}
                    disabled={busyAction !== null}
                    onClick={() => {
                      if (!menuConfirmClose) {
                        setMenuConfirmClose(true);
                      } else {
                        setMenuOpen(false);
                        setMenuConfirmClose(false);
                        void handleCloseSession();
                      }
                    }}
                    data-testid="acp-menu-close-session"
                  >
                    {menuConfirmClose ? t('acp.ended.closeConfirm') : t('acp.ended.close')}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Group 3: Reading & Appearance */}
          <div className="menu-group">
            <div className="menu-group__label">{t('acp.menu.reading')}</div>
            <div className="settings-group card">
              <div className="settings-row">
                <span className="settings-row__label">{t('acp.density')}</span>
                <button type="button" className="btn btn--sm btn--secondary" data-testid="acp-density"
                  onClick={() => {
                    setCompact(!compact);
                    try { localStorage.setItem('cliora.mobile.density', compact ? 'comfortable' : 'compact'); }
                    catch { /* Private browsing still allows an in-memory preference. */ }
                  }}>{t(compact ? 'acp.compactDensity' : 'acp.comfortableDensity')}</button>
              </div>
              <div className="settings-row">
                <span className="settings-row__label">{t('acp.menu.fontSize')}</span>
                <div className="font-stepper" data-testid="acp-font-stepper">
                  <button
                    type="button"
                    className="btn btn--xs btn--secondary"
                    disabled={acpFontSize <= ACP_FONT_SIZE_MIN}
                    onClick={() => adjustAcpFontSize(-1)}
                    aria-label="A-"
                    data-testid="acp-font-decrease"
                  >
                    A-
                  </button>
                  <button
                    type="button"
                    className="btn btn--xs btn--ghost font-stepper__val"
                    onClick={() => adjustAcpFontSize('reset')}
                    title={t('acp.menu.fontReset')}
                    data-testid="acp-font-size-value"
                  >
                    {acpFontSize}px
                  </button>
                  <button
                    type="button"
                    className="btn btn--xs btn--secondary"
                    disabled={acpFontSize >= ACP_FONT_SIZE_MAX}
                    onClick={() => adjustAcpFontSize(1)}
                    aria-label="A+"
                    data-testid="acp-font-increase"
                  >
                    A+
                  </button>
                </div>
              </div>

              <div className="settings-row">
                <span className="settings-row__label">{t('acp.menu.sendShortcut')}</span>
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  onClick={handleToggleSendShortcut}
                  data-send-shortcut={effectiveSendShortcut}
                  data-testid="session-send-shortcut-toggle"
                >
                  {effectiveSendShortcut === 'enter'
                    ? t('acp.menu.sendEnter')
                    : t('acp.menu.sendModEnter')}
                </button>
              </div>

              <div className="settings-row">
                <span className="settings-row__label">{t('common.theme')}</span>
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  onClick={cycleTheme}
                  data-testid="session-theme-toggle"
                >
                  {themePreference === 'dark' ? (
                    <IconMoon size={14} />
                  ) : themePreference === 'light' ? (
                    <IconSun size={14} />
                  ) : (
                    <IconAutoTheme size={14} />
                  )}
                  <span>{t(`theme.${themePreference}`)}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </MobileSheet>

      {/* Shared Read-Only Prompt Library Quick-Insert Sheet (R5, R9) */}
      <PromptPickerSheet
        open={promptPickerOpen}
        hostId={hostId}
        isConnected={true}
        onClose={() => setPromptPickerOpen(false)}
        onInsert={handleInsertPrompt}
      />

      {/* Turn Outline, Export Markdown & Fork Edit Sheets (R4) */}
      <AcpOutlineSheet
        open={outlineOpen}
        snapshot={snapshot}
        onClose={() => setOutlineOpen(false)}
        onJumpToItem={(itemId) => {
          if (!isWide && subTab !== 'chat') setSubTab('chat');
          scrollToTimelineItem(itemId);
        }}
      />

      <AcpExportSheet
        open={exportOpen}
        snapshot={snapshot}
        toolName={toolDisplayName}
        onClose={() => setExportOpen(false)}
        onToast={onToast}
      />

      <AcpForkEditSheet
        message={forkEditMessage}
        busy={busyAction !== null}
        error={forkError}
        onClearError={() => setForkError(null)}
        onClose={() => {
          setForkEditMessage(null);
          setForkError(null);
        }}
        onSubmit={(messageId, editedText) => void handleForkEditSubmit(messageId, editedText)}
      />

      <AcpRenameSessionSheet
        open={renameOpen}
        initialTitle={snapshot.customTitle?.trim() || snapshot.info?.title || ''}
        busy={busyAction === 'rename'}
        error={renameError}
        onClose={() => {
          setRenameOpen(false);
          setRenameError(null);
        }}
        onSubmit={(nextTitle) => void handleRenameSession(nextTitle)}
      />

      <AcpNativeHistorySheet
        open={nativeHistoryOpen}
        sessionId={snapshot.id}
        canDelete={capabilities.canManageSession}
        onClose={() => setNativeHistoryOpen(false)}
        onToast={onToast}
      />
    </div>
  );
}

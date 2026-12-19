import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { buildNumberedDiffRows, type NumberedDiffLineRow } from '@cliora/lib/textDiff';
import {
  activityCommandTitle,
  fileChipParts,
  shortSessionId,
  subagentSummaryView,
  terminalText,
  visibleMessageText,
} from '@cliora/features/sessions/acp/acpView';
import {
  acpCanForkAt,
  acpRegenerateTarget,
  type AcpRegenerateTarget,
} from '@cliora/features/sessions/acp/acpSummary';
import { rememberStep } from '@cliora/features/sessions/acp/acpStepMemory';
import {
  diffChangeLetter,
  extractChangedFiles,
} from '@cliora/features/sessions/acp/changedFilesModel';
import {
  buildSegments,
  isAutoApprovalCode,
  locateTimelineAnchor,
  parseAutoApprovalNotice,
  processRichEntries,
  segmentKey,
  segmentOptions,
  type MergedSubagentDispatch,
  type ProcessActivity,
  type ProcessRichEntry,
  type TimelineSegment,
} from '@cliora/features/sessions/acp/timelineModel';
import type {
  AcpAccess,
  AcpCompaction,
  AcpElicitation,
  AcpMediaRecord,
  AcpMessage,
  AcpPlanItem,
  AcpSessionSnapshot,
  AcpSubagent,
  AcpTerminal,
  AcpTimelineItem,
  AcpToolCall,
  AcpTurnEnd,
} from '@cliora/types/acp';
import { sanitizeExportToolInput } from '@cliora/features/sessions/acp/acpExport';
import { useMobileI18n, type MobileMessageKey } from '../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import { computeDiffLineNumberDigits, type CapabilitySet } from '../models/companionModels';
import type { AcpCancelWorkItemKind } from '../types/companion';
import { MobileSheet } from './MobileSheet';
import { copyTextToClipboard } from './clipboard';
import {
  IconAlertTriangle,
  IconBranch,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClip,
  IconCopy,
  IconEdit,
  IconFileDiff,
  IconImage,
  IconLayers,
  IconRefresh,
  IconSparkles,
  IconTerminal,
  IconVolume,
  IconX,
} from './Icons';
import { MarkdownContent, SyntaxCodeRuns, renderSearchMarkedText } from './MarkdownContent';

const LONG_MESSAGE_LINE_THRESHOLD = 14;
const PROCESS_RECENT_STEPS = 8;
const SUBAGENT_HISTORY_PAGE_SIZE = 50;
const VIRTUAL_OVERSCAN = 6;
const VIRTUAL_ROW_GAP = 10;

function estimateSegmentHeight(segment: TimelineSegment | undefined): number {
  if (!segment) return 72;
  switch (segment.kind) {
    case 'startup':
      return 44;
    case 'toolGroup':
      return 48;
    case 'subagent':
      return 64;
    case 'process':
      return segment.interrupted ? 180 : 56;
    case 'item': {
      const item = segment.item;
      switch (item.kind) {
        case 'message': {
          if (item.role === 'thought') return 46;
          const lines = Math.max(1, Math.ceil((item.text?.length ?? 0) / 48));
          return Math.min(640, 48 + lines * 22);
        }
        case 'tool':
          return item.status === 'failed' ? 140 : 48;
        case 'turn':
          return 28;
        case 'notice':
        case 'compaction':
          return 44;
        case 'plan':
          return 96;
        default:
          return 64;
      }
    }
  }
}

export type AcpTimelineCardsProps = {
  snapshot: AcpSessionSnapshot;
  capabilities: CapabilitySet;
  canFork: boolean;
  busyAction: string | null;
  jumpItemId: string | null;
  hostId?: string | null;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  followBottomRef?: MutableRefObject<boolean>;
  initialOffset?: number;
  searchQuery?: string;
  activeSearchItemId?: string | null;
  searchMatchedItemIds?: ReadonlySet<string>;
  forceExpandedSegments?: ReadonlySet<string>;
  forceExpandedItems?: ReadonlySet<string>;
  onOpenDiffFile?: (path: string) => void;
  onCancelWorkItem: (
    kind: AcpCancelWorkItemKind,
    target: string,
    subagent?: string | null,
  ) => void;
  onKillTerminal: (terminalId: string) => void;
  onQuote: (text: string) => void;
  onForkAtMessage: (message: AcpMessage) => void;
  onEditResendMessage: (message: AcpMessage) => void;
  onRegenerate: (target: AcpRegenerateTarget) => void;
  onToast: (message: string) => void;
};

type SubagentHistoryState = {
  status: 'idle' | 'loading' | 'loaded' | 'unsupported' | 'error';
  items: AcpTimelineItem[];
  nextOffset: number | null;
  totalItems: number;
  truncated: boolean;
  error: string | null;
};

function formatElapsedSeconds(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function renderDiffLineCode(row: NumberedDiffLineRow, searchQuery?: string) {
  if (row.pieces && row.pieces.length > 0) {
    return row.pieces.map((piece, pIdx) => {
      if (piece.op === 'insert') {
        return (
          <span key={pIdx} className="diff-word-ins">
            {renderSearchMarkedText(piece.text, searchQuery)}
          </span>
        );
      }
      if (piece.op === 'delete') {
        return (
          <span key={pIdx} className="diff-word-del">
            {renderSearchMarkedText(piece.text, searchQuery)}
          </span>
        );
      }
      return <Fragment key={pIdx}>{renderSearchMarkedText(piece.text, searchQuery)}</Fragment>;
    });
  }
  return renderSearchMarkedText(row.text || ' ', searchQuery);
}

function entryMatchesItemId(entry: ProcessRichEntry, targetId: string | null): boolean {
  if (!targetId) return false;
  if (entry.kind === 'subagent') {
    return (
      entry.item.id === targetId ||
      entry.dispatch?.id === targetId ||
      entry.children.some((c) => c.id === targetId)
    );
  }
  return entry.id === targetId;
}

function mergeTimelineItems(
  inlineItems: readonly AcpTimelineItem[],
  loadedItems: readonly AcpTimelineItem[],
): AcpTimelineItem[] {
  if (loadedItems.length === 0) return [...inlineItems];
  if (inlineItems.length === 0) return [...loadedItems];
  const merged: AcpTimelineItem[] = [];
  const seen = new Set<string>();
  for (const item of loadedItems) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  for (const item of inlineItems) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

function looksLikeJson(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  );
}

function textContainsQuery(text: string | null | undefined, query?: string): boolean {
  const trimmed = query?.trim() ?? '';
  if (!trimmed || !text) return false;
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

type InlineDiffBlockProps = {
  path: string;
  change: string;
  oldText: string | null;
  newText: string;
  isBinary?: boolean;
  truncated?: boolean;
  searchQuery?: string;
  forceOpen?: boolean;
  testId: string;
};

function InlineDiffBlock({
  path,
  change,
  oldText,
  newText,
  isBinary,
  truncated,
  searchQuery,
  forceOpen = false,
  testId,
}: InlineDiffBlockProps) {
  const { t } = useMobileI18n();
  const [expanded, setExpanded] = useState(false);
  const isExpanded = expanded || forceOpen;

  const rows = useMemo(() => {
    if (!isExpanded || isBinary) return [];
    return buildNumberedDiffRows(oldText ?? '', newText ?? '', { context: 3 }).rows;
  }, [isExpanded, isBinary, oldText, newText]);

  const lnDigits = useMemo(() => computeDiffLineNumberDigits(rows), [rows]);

  return (
    <div className="inline-diff-box" data-testid={testId}>
      <div className="inline-diff-box__head">
        <span className="pill pill--accent">{change}</span>
        <span className="mono-wrap inline-diff-box__path">
          {renderSearchMarkedText(path, searchQuery)}
        </span>
        {truncated && <span className="pill pill--warning">{t('acp.truncated')}</span>}
        {isBinary ? (
          <span className="meta-text">{t('acp.tool.diffBinary')}</span>
        ) : (
          <button
            type="button"
            className="btn btn--xs btn--ghost inline-diff-box__toggle"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={isExpanded}
            data-testid={`${testId}-toggle`}
          >
            {isExpanded ? t('acp.tool.diffCollapse') : t('acp.tool.diffExpand')}
          </button>
        )}
      </div>

      {isExpanded && !isBinary && rows.length > 0 && (
        <div
          className="diff-lines diff-lines--wrap inline-diff-box__lines"
          style={{ ['--diff-ln-width' as string]: `${lnDigits}.2ch` }}
          data-testid={`${testId}-lines`}
        >
          {rows.slice(0, 180).map((row, rIdx) => {
            if (row.kind === 'skip') {
              return (
                <div key={rIdx} className="diff-row diff-row--skip">
                  ⋯ {row.count}
                </div>
              );
            }
            const sign = row.kind === 'insert' ? '+' : row.kind === 'delete' ? '-' : ' ';
            const ln = row.kind === 'delete' ? row.oldLine : row.newLine;
            return (
              <div key={rIdx} className={`diff-row diff-row--${row.kind}`}>
                <span className="diff-row__ln">{ln ?? ''}</span>
                <span className="diff-row__sign">{sign}</span>
                <span className="diff-row__code">{renderDiffLineCode(row, searchQuery)}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

type ToolMediaBlockProps = {
  sessionId: string;
  kind: 'image' | 'audio';
  mimeType: string;
  mediaId: string | null;
  record?: AcpMediaRecord;
  testId: string;
  onOpenLightbox: (src: string, alt: string) => void;
};

function ToolMediaBlock({
  sessionId,
  kind,
  mimeType,
  mediaId,
  record,
  testId,
  onOpenLightbox,
}: ToolMediaBlockProps) {
  const { t } = useMobileI18n();
  const [status, setStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const unavailableReason = !mediaId
    ? 'not-reported'
    : record && !record.available
      ? record.reason || 'unavailable'
      : null;

  const loadMedia = useCallback(async () => {
    if (!mediaId || unavailableReason) return;
    setStatus('loading');
    setErrorMsg(null);
    try {
      const res = await remoteRpc.acpGetMedia(sessionId, mediaId);
      const resolvedMime =
        res.mime_type || mimeType || (kind === 'image' ? 'image/png' : 'audio/mpeg');
      setDataUrl(`data:${resolvedMime};base64,${res.data_base64}`);
      setStatus('loaded');
    } catch (err) {
      const msg = isUnsupportedHostMethodError(err)
        ? t('acp.unsupportedHostMethod')
        : normalizeCommandError(err).message;
      setErrorMsg(msg);
      setStatus('error');
    }
  }, [sessionId, mediaId, mimeType, kind, unavailableReason, t]);

  useEffect(() => {
    // Lazily fetch media once this tool card body is mounted and expanded.
    if (status === 'idle' && mediaId && !unavailableReason) {
      void loadMedia();
    }
  }, [status, mediaId, unavailableReason, loadMedia]);

  if (unavailableReason) {
    return (
      <div className="media-card media-card--degraded" data-testid={testId}>
        <span className="meta-text">
          {t('acp.media.unavailable', { reason: unavailableReason })}
        </span>
      </div>
    );
  }

  return (
    <div className="media-card" data-testid={testId}>
      {status === 'loading' && (
        <div className="media-card__status">
          <span className="meta-text">{t('acp.media.loading')}</span>
        </div>
      )}

      {status === 'error' && (
        <div className="media-card__error">
          <span className="meta-text">
            {t('acp.media.failed', { reason: errorMsg || 'error' })}
          </span>
          <button
            type="button"
            className="btn btn--xs btn--secondary"
            onClick={() => void loadMedia()}
            data-testid={`${testId}-retry`}
          >
            <IconRefresh size={12} />
            <span>{t('common.retry')}</span>
          </button>
        </div>
      )}

      {status === 'idle' && (
        <button
          type="button"
          className="btn btn--xs btn--secondary"
          onClick={() => void loadMedia()}
          data-testid={`${testId}-load`}
        >
          {kind === 'image' ? <IconImage size={13} /> : <IconVolume size={13} />}
          <span>{kind === 'image' ? t('acp.media.loadImage') : t('acp.media.loadAudio')}</span>
        </button>
      )}

      {status === 'loaded' && dataUrl && kind === 'image' && (
        <button
          type="button"
          className="media-card__img-btn"
          onClick={() => onOpenLightbox(dataUrl, mimeType)}
          aria-label={t('acp.media.viewFull')}
          data-testid={`${testId}-img-btn`}
        >
          <img className="media-card__img" src={dataUrl} alt={mimeType} />
        </button>
      )}

      {status === 'loaded' && dataUrl && kind === 'audio' && (
        <audio
          className="media-card__audio"
          controls
          src={dataUrl}
          data-testid={`${testId}-audio`}
        />
      )}
    </div>
  );
}

export function AcpTimelineCards({
  snapshot,
  capabilities,
  canFork,
  busyAction,
  jumpItemId,
  hostId,
  scrollContainerRef,
  followBottomRef,
  initialOffset = 0,
  searchQuery = '',
  activeSearchItemId = null,
  searchMatchedItemIds,
  forceExpandedSegments,
  forceExpandedItems,
  onOpenDiffFile,
  onCancelWorkItem,
  onKillTerminal,
  onQuote,
  onForkAtMessage,
  onEditResendMessage,
  onRegenerate,
  onToast,
}: AcpTimelineCardsProps) {
  const { t } = useMobileI18n();
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [expandedSegments, setExpandedSegments] = useState<Record<string, boolean>>({});
  const [expandedProcessAll, setExpandedProcessAll] = useState<Record<string, boolean>>({});
  const [subagentHistoryMap, setSubagentHistoryMap] = useState<
    Record<string, SubagentHistoryState>
  >({});
  const [messageActionsId, setMessageActionsId] = useState<string | null>(null);
  const selectedMessage = messageActionsId
    ? snapshot.timeline.find((item): item is AcpMessage & { kind: 'message' } => item.kind === 'message' && item.id === messageActionsId)
    : undefined;
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancelPress, []);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [tickNow, setTickNow] = useState<number>(() => Date.now());
  const listWrapRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  // Unified process folding aligned with desktop `AcpProcess` & `acpSearch.ts` (R4, R5, R15)
  const segments = useMemo(
    () =>
      buildSegments(snapshot.timeline ?? [], {
        ...segmentOptions(snapshot),
        unifiedProcess: true,
      }),
    [snapshot.timeline, snapshot.state, snapshot.pending],
  );

  const hasRunningProcess = useMemo(
    () => segments.some((seg) => seg.kind === 'process' && !seg.ended),
    [segments],
  );

  useEffect(() => {
    if (!hasRunningProcess) return undefined;
    setTickNow(Date.now());
    const id = window.setInterval(() => setTickNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasRunningProcess]);

  // Measure offset of the virtual list within the `.session-scroll` container so top
  // banners/notices never skew virtualizer viewport math.
  useLayoutEffect(() => {
    const scrollEl = scrollContainerRef?.current;
    const listEl = listWrapRef.current;
    if (!scrollEl || !listEl) return;
    const updateMargin = () => {
      const next = Math.max(
        0,
        Math.round(
          listEl.getBoundingClientRect().top -
            scrollEl.getBoundingClientRect().top +
            scrollEl.scrollTop,
        ),
      );
      setScrollMargin((prev) => (prev === next ? prev : next));
    };
    updateMargin();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateMargin);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [scrollContainerRef, snapshot.id, snapshot.state]);

  const virtualizer = useVirtualizer({
    count: segments.length,
    initialOffset,
    getScrollElement: () => scrollContainerRef?.current ?? null,
    estimateSize: (index) => estimateSegmentHeight(segments[index]),
    getItemKey: (index) => segmentKey(segments[index]),
    overscan: VIRTUAL_OVERSCAN,
    gap: VIRTUAL_ROW_GAP,
    scrollMargin,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalVirtualSize = virtualizer.getTotalSize();

  // Keep pinned to bottom when sticky auto-follow is active and virtualized height grows
  useLayoutEffect(() => {
    if (!followBottomRef?.current) return;
    const scrollEl = scrollContainerRef?.current;
    if (!scrollEl) return;
    scrollEl.scrollTop = scrollEl.scrollHeight;
  }, [totalVirtualSize, segments.length, snapshot.seq, followBottomRef, scrollContainerRef]);

  // Scroll virtualizer directly to any jumped or search-matched item (even off-screen in 200+ list)
  useLayoutEffect(() => {
    if (!jumpItemId || segments.length === 0) return;
    const { index } = locateTimelineAnchor(segments, { key: jumpItemId, itemId: jumpItemId });
    if (index >= 0) {
      virtualizer.scrollToIndex(index, { align: 'center', behavior: 'auto' });
    }
  }, [jumpItemId, segments, virtualizer]);

  const terminalsById = useMemo(() => {
    const map = new Map<string, AcpTerminal>();
    for (const term of snapshot.terminals ?? []) {
      map.set(term.terminalId, term);
    }
    return map;
  }, [snapshot.terminals]);

  const omittedTerminals = useMemo(
    () => new Set(snapshot.omittedTerminalIds ?? []),
    [snapshot.omittedTerminalIds],
  );

  const mediaById = useMemo(() => {
    const map = new Map<string, AcpMediaRecord>();
    for (const rec of snapshot.media ?? []) {
      map.set(rec.id, rec);
    }
    return map;
  }, [snapshot.media]);

  const pendingSet = useMemo(() => new Set(snapshot.pending ?? []), [snapshot.pending]);

  const regenerateTarget = useMemo(
    () => (canFork ? acpRegenerateTarget(snapshot.timeline ?? []) : null),
    [canFork, snapshot.timeline],
  );

  const toggleItem = (id: string, defaultOpen = false) => {
    setExpandedItems((prev) => {
      const current = id in prev ? prev[id] : defaultOpen;
      return { ...prev, [id]: !current };
    });
  };

  const toggleSegment = (id: string, defaultOpen = false) => {
    setExpandedSegments((prev) => {
      const current = id in prev ? prev[id] : defaultOpen;
      return { ...prev, [id]: !current };
    });
  };

  const loadSubagentHistory = useCallback(
    async (childSessionId: string, offset = 0) => {
      const key = `${snapshot.id}:${childSessionId}`;
      setSubagentHistoryMap((prev) => {
        const existing = prev[key];
        if (existing?.status === 'loading') return prev;
        return {
          ...prev,
          [key]: {
            status: 'loading',
            items: existing?.items ?? [],
            nextOffset: existing?.nextOffset ?? null,
            totalItems: existing?.totalItems ?? 0,
            truncated: existing?.truncated ?? false,
            error: null,
          },
        };
      });

      try {
        const res = await remoteRpc.acpSubagentHistory(snapshot.id, childSessionId, {
          offset,
          limit: SUBAGENT_HISTORY_PAGE_SIZE,
          hostId,
        });
        setSubagentHistoryMap((prev) => {
          const existing = prev[key];
          const prevItems = offset > 0 ? (existing?.items ?? []) : [];
          const nextItems = mergeTimelineItems(res.items ?? [], prevItems);
          if (res.error && nextItems.length === 0) {
            return {
              ...prev,
              [key]: {
                status: 'error',
                items: nextItems,
                nextOffset: res.nextOffset ?? null,
                totalItems: res.totalItems ?? nextItems.length,
                truncated: Boolean(res.truncated),
                error: res.error,
              },
            };
          }
          return {
            ...prev,
            [key]: {
              status: 'loaded',
              items: nextItems,
              nextOffset: res.nextOffset ?? null,
              totalItems: res.totalItems ?? nextItems.length,
              truncated: Boolean(res.truncated),
              error: res.error ?? null,
            },
          };
        });
      } catch (err) {
        const unsupported = isUnsupportedHostMethodError(err);
        setSubagentHistoryMap((prev) => {
          const existing = prev[key];
          return {
            ...prev,
            [key]: {
              status: unsupported ? 'unsupported' : 'error',
              items: existing?.items ?? [],
              nextOffset: existing?.nextOffset ?? null,
              totalItems: existing?.totalItems ?? 0,
              truncated: existing?.truncated ?? false,
              error: unsupported
                ? t('acp.subagent.historyUnsupported')
                : normalizeCommandError(err).message,
            },
          };
        });
      }
    },
    [snapshot.id, hostId, t],
  );

  const handleCopyMessage = async (id: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedId(id);
      onToast(t('common.copied'));
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } else {
      onToast(t('common.copyFailed'));
    }
  };

  const itemSearchClass = (itemId: string) => {
    if (activeSearchItemId === itemId) return ' is-search-active';
    if (searchMatchedItemIds?.has(itemId)) return ' is-search-hit';
    return '';
  };

  const renderActivityLabel = (activity: ProcessActivity | null) => {
    if (!activity) return t('acp.process.running');
    switch (activity.kind) {
      case 'thinking':
        return t('acp.process.thinking');
      case 'replying':
        return t('acp.process.replying');
      case 'waiting':
        return t('acp.process.waiting');
      case 'running':
        return t('acp.process.runningTool', { title: activityCommandTitle(activity.title) });
      default:
        return t('acp.process.running');
    }
  };

  const toolKindLabel = (kind: string) => {
    const key = `acp.toolKind.${kind}` as MobileMessageKey;
    const translated = t(key);
    return translated === key ? kind : translated;
  };

  const renderToolCard = (item: AcpToolCall, frameless = false) => {
    const defaultOpen = item.status === 'failed';
    const forcedOpen = Boolean(forceExpandedItems?.has(item.id));
    const isOpen = forcedOpen || (item.id in expandedItems ? expandedItems[item.id] : defaultOpen);
    const shownInput = isOpen ? sanitizeExportToolInput(item.rawInput) : '';
    const isActive = item.status === 'pending' || item.status === 'in_progress';
    const canCancelTool =
      capabilities.canWriteSession && isActive && (item.capabilities ?? []).includes('cancel');

    const statusTone =
      item.status === 'failed'
        ? 'danger'
        : item.status === 'completed'
          ? 'ok'
          : item.status === 'cancelled' || item.status === 'paused'
            ? 'neutral'
            : 'warning';

    return (
      <div
        key={item.id}
        className={`${frameless ? 'acp-step' : 'tool-capsule'} ${
          item.status === 'failed'
            ? frameless
              ? 'acp-step--failed'
              : 'tool-capsule--failed'
            : ''
        }${itemSearchClass(item.id)}`}
        data-testid={`tool-step-${item.id}`}
        data-item-id={item.id}
      >
        <div className={frameless ? 'acp-step__head-wrap' : 'tool-capsule__header-wrap'}>
          <button
            type="button"
            className={frameless ? 'acp-step__head' : 'tool-capsule__header'}
            onClick={() => toggleItem(item.id, defaultOpen)}
            aria-expanded={isOpen}
            data-testid={`tool-toggle-${item.id}`}
          >
            <span className={`acp-step__dot acp-step__dot--${statusTone}`} aria-hidden="true" />
            <span className="acp-step__kind">{toolKindLabel(item.toolKind)}</span>
            <span className={frameless ? 'acp-step__title' : 'tool-capsule__title'}>
              {renderSearchMarkedText(item.title || item.callId, searchQuery)}
            </span>
            {item.status !== 'completed' && (
              <span className={`pill pill--${statusTone}`}>{t('acp.tool.' + item.status as MobileMessageKey)}</span>
            )}
            <span className="tool-capsule__chev">
              {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            </span>
          </button>

          {canCancelTool && (
            <button
              type="button"
              className="btn btn--xs btn--danger-outline tool-capsule__cancel"
              disabled={busyAction !== null}
              onClick={() => onCancelWorkItem('tool', item.callId, item.subagent)}
              data-testid={`tool-cancel-${item.id}`}
            >
              <IconX size={11} />
              <span>{t('acp.tool.cancelWork')}</span>
            </button>
          )}
        </div>

        {isOpen && (
          <div
            className={frameless ? 'acp-step__body' : 'tool-capsule__body'}
            data-testid={`tool-body-${item.id}`}
          >
            {shownInput && (
              <pre className="code-box">
                {looksLikeJson(shownInput) ? (
                  <SyntaxCodeRuns
                    code={shownInput}
                    language="json"
                    searchQuery={searchQuery}
                  />
                ) : (
                  renderSearchMarkedText(shownInput, searchQuery)
                )}
              </pre>
            )}
            {item.output?.text && (
              <pre className={`code-box ${item.output.error ? 'code-box--error' : ''}`}>
                {renderSearchMarkedText(item.output.text, searchQuery)}
              </pre>
            )}
            {(item.content ?? []).map((block, i) => {
              if (block.type === 'text') {
                return (
                  <pre key={i} className="code-box">
                    {renderSearchMarkedText(block.text, searchQuery)}
                  </pre>
                );
              }
              if (block.type === 'diff') {
                const diffForceOpen =
                  forcedOpen &&
                  Boolean(searchQuery?.trim()) &&
                  (textContainsQuery(block.oldText, searchQuery) ||
                    textContainsQuery(block.newText, searchQuery));
                return (
                  <InlineDiffBlock
                    key={i}
                    path={block.path}
                    change={block.change}
                    oldText={block.oldText}
                    newText={block.newText}
                    isBinary={block.isBinary}
                    truncated={block.truncated}
                    searchQuery={searchQuery}
                    forceOpen={diffForceOpen}
                    testId={`tool-diff-${item.id}-${i}`}
                  />
                );
              }
              if (block.type === 'terminal') {
                const term = terminalsById.get(block.terminalId);
                if (!term) {
                  return (
                    <div
                      key={i}
                      className="terminal-inline-card terminal-inline-card--empty"
                      data-testid={`tool-terminal-${block.terminalId}`}
                    >
                      <IconTerminal size={13} />
                      <span className="meta-text">
                        {omittedTerminals.has(block.terminalId)
                          ? t('acp.tool.terminalOmitted')
                          : block.terminalId}
                      </span>
                    </div>
                  );
                }
                const termRunning = term.exitStatus == null && !term.released;
                const canStopTerm =
                  capabilities.canWriteSession && termRunning && (!term.agentOwned || term.cancel);
                const cleanOut = terminalText(term.output || '');
                return (
                  <div
                    key={i}
                    className="terminal-inline-card"
                    data-testid={`tool-terminal-${term.terminalId}`}
                  >
                    <div className="terminal-inline-card__head">
                      <span className="terminal-inline-card__cmd mono-wrap">
                        <IconTerminal size={12} /> ${' '}
                        {renderSearchMarkedText(term.command || term.terminalId, searchQuery)}
                      </span>
                      <div className="terminal-inline-card__meta">
                        {termRunning ? (
                          <span className="pill pill--warning">{t('acp.tool.terminalLive')}</span>
                        ) : term.exitStatus?.exitCode != null ? (
                          <span
                            className={`pill ${term.exitStatus.exitCode === 0 ? 'pill--ok' : 'pill--danger'}`}
                          >
                            {t('acp.tool.terminalExit', { code: term.exitStatus.exitCode })}
                          </span>
                        ) : term.exitStatus?.signal ? (
                          <span className="pill pill--danger">
                            {t('acp.tool.terminalSignal', { signal: term.exitStatus.signal })}
                          </span>
                        ) : null}
                        {canStopTerm && (
                          <button
                            type="button"
                            className="btn btn--xs btn--danger-outline"
                            disabled={busyAction !== null}
                            onClick={() => {
                              if (!term.agentOwned) {
                                onKillTerminal(term.terminalId);
                              } else {
                                onCancelWorkItem('terminal', term.terminalId, term.subagent);
                              }
                            }}
                            data-testid={`tool-terminal-kill-${term.terminalId}`}
                          >
                            {t('acp.tool.killTerminal')}
                          </button>
                        )}
                      </div>
                    </div>
                    {cleanOut && (
                      <pre className="code-box terminal-inline-card__out">
                        {renderSearchMarkedText(cleanOut, searchQuery)}
                      </pre>
                    )}
                    {term.truncated && <span className="meta-text">{t('acp.truncated')}</span>}
                  </div>
                );
              }
              if (block.type === 'image' || block.type === 'audio') {
                const mediaRec = block.mediaId ? mediaById.get(block.mediaId) : undefined;
                return (
                  <ToolMediaBlock
                    key={i}
                    sessionId={snapshot.id}
                    kind={block.type}
                    mimeType={block.mimeType}
                    mediaId={block.mediaId}
                    record={mediaRec}
                    testId={`tool-media-${block.mediaId ?? `${item.id}-${i}`}`}
                    onOpenLightbox={(src, alt) => setLightbox({ src, alt })}
                  />
                );
              }
              if (block.type === 'session') {
                const short = shortSessionId(block.sessionId);
                return (
                  <div
                    key={i}
                    className="inline-diff-chip"
                    data-testid={`tool-session-ref-${block.sessionId}`}
                  >
                    <span className="pill pill--info">
                      <IconLayers size={11} />{' '}
                      {t('acp.tool.sessionRef', { id: short?.short ?? block.sessionId })}
                    </span>
                  </div>
                );
              }
              return null;
            })}
          </div>
        )}
      </div>
    );
  };

  const renderMessageCard = (item: AcpMessage, compact = false) => {
    const isThought = item.role === 'thought';
    const isUser = item.role === 'user';
    const isAgent = item.role === 'agent';
    const rawText = visibleMessageText(item);
    const lines = rawText.split('\n');
    const isLong =
      !isAgent && (lines.length > LONG_MESSAGE_LINE_THRESHOLD || rawText.length > 900);
    const forcedOpen = Boolean(forceExpandedItems?.has(item.id));
    const isExpanded = forcedOpen || Boolean(expandedItems[item.id]);
    const shouldCollapse = (isThought || isLong) && !isExpanded;
    const visibleText = shouldCollapse
      ? isThought
        ? lines.slice(0, 2).join('\n')
        : `${lines.slice(0, 6).join('\n')}…`
      : rawText;

    const showForkActions =
      !compact && canFork && capabilities.canWriteSession && acpCanForkAt(item);
    const showCopy = !isThought && rawText.trim().length > 0;
    const isCopied = copiedId === item.id;

    // Quiet Studio frameless thought inside process trajectory
    if (compact && isThought) {
      return (
        <div
          key={item.id}
          className={`acp-rail-thought${itemSearchClass(item.id)}`}
          data-testid={`acp-msg-${item.id}`}
          data-item-id={item.id}
        >
          <div className="acp-rail-thought__text">
            {renderSearchMarkedText(visibleText, searchQuery)}
          </div>
          {(lines.length > 2 || rawText.length > 180) && (
            <button
              type="button"
              className="btn-link acp-rail-thought__toggle"
              onClick={() => toggleItem(item.id, false)}
              data-testid={`msg-expand-${item.id}`}
            >
              {isExpanded
                ? t('acp.collapseLong')
                : t('acp.expandLong', { lines: lines.length })}
            </button>
          )}
        </div>
      );
    }

    // De-boxed Quiet Studio layout: top-level assistant replies flow directly on the reading canvas;
    // user messages sit in a neutral graphite bubble; compact/embedded items stay understated.
    const articleClass = compact
      ? `acp-rail-msg msg-bubble--${item.role}`
      : isUser
        ? 'msg-bubble msg-bubble--user'
        : isAgent
          ? 'msg-flow msg-flow--agent'
          : `msg-bubble msg-bubble--${item.role}`;

    return (
      <article
        key={item.id}
        className={`${articleClass}${itemSearchClass(item.id)}`}
        data-testid={`acp-msg-${item.id}`}
        data-item-id={item.id}
        onPointerDown={(event) => {
          cancelPress();
          if (!showCopy || compact || event.pointerType === 'mouse' || !event.isPrimary
            || (event.target as HTMLElement).closest('button, a, pre, img')) return;
          press.current = {
            x: event.clientX, y: event.clientY,
            timer: window.setTimeout(() => {
              press.current = null;
              setMessageActionsId(item.id);
            }, 520),
          };
        }}
        onPointerMove={(event) => {
          const start = press.current;
          if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9) cancelPress();
        }}
        onPointerUp={cancelPress}
        onPointerCancel={cancelPress}
        onContextMenu={(event) => {
          if (!showCopy || compact || (event.target as HTMLElement).closest('button, a, pre, img')
            || window.getSelection()?.toString()) return;
          event.preventDefault();
          cancelPress();
          setMessageActionsId(item.id);
        }}
      >
        <div className="msg-bubble__meta">
          <div className="msg-bubble__meta-left">
            <span className="msg-role-label">
              {t(`acp.role.${item.role}` as MobileMessageKey)}
            </span>
            {item.sender && (
              <span className="pill pill--neutral">{shortSessionId(item.sender)?.short}</span>
            )}
            {item.truncated && <span className="pill pill--warning">{t('acp.truncated')}</span>}
          </div>
          <div className="msg-bubble__actions">
            {showCopy && (
              <button
                type="button"
                className="msg-action-btn"
                onClick={() => void handleCopyMessage(item.id, rawText)}
                data-testid={`msg-copy-${item.id}`}
                aria-label={t('acp.msg.copyAll')}
              >
                {isCopied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{isCopied ? t('common.copied') : t('acp.msg.copyAll')}</span>
              </button>
            )}
            {showCopy && !compact && (
              <button type="button" className="msg-action-btn" aria-label={t('acp.msg.actions')}
                data-testid={'msg-actions-' + item.id} onClick={() => setMessageActionsId(item.id)}>•••</button>
            )}
            {showForkActions && (
              <>
                <button
                  type="button"
                  className="msg-action-btn"
                  disabled={busyAction !== null}
                  onClick={() => onEditResendMessage(item)}
                  data-testid={`msg-edit-resend-${item.id}`}
                >
                  <IconEdit size={12} />
                  <span>{t('acp.msg.editResend')}</span>
                </button>
                <button
                  type="button"
                  className="msg-action-btn"
                  disabled={busyAction !== null}
                  onClick={() => onForkAtMessage(item)}
                  data-testid={`msg-fork-${item.id}`}
                >
                  <IconBranch size={12} />
                  <span>{t('acp.msg.forkHere')}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {isThought ? (
          <div className="msg-bubble__text">
            {renderSearchMarkedText(visibleText, searchQuery)}
          </div>
        ) : (
          <MarkdownContent text={visibleText} searchQuery={searchQuery} onToast={onToast} />
        )}

        {item.attachments && item.attachments.length > 0 && (
          <div className="attach-chip-row">
            {item.attachments.map((att, idx) => (
              <span key={idx} className="pill pill--neutral">
                <IconClip size={12} /> {renderSearchMarkedText(att.name, searchQuery)}
              </span>
            ))}
          </div>
        )}

        {(isThought || isLong) && (
          <button
            type="button"
            className="btn-link"
            onClick={() => toggleItem(item.id, false)}
            data-testid={`msg-expand-${item.id}`}
          >
            {isExpanded
              ? t('acp.collapseLong')
              : t('acp.expandLong', { lines: lines.length })}
          </button>
        )}
      </article>
    );
  };

  const renderNotice = (item: Extract<AcpTimelineItem, { kind: 'notice' }>) => {
    if (isAutoApprovalCode(item.code)) {
      const parsed = parseAutoApprovalNotice(item.text);
      return (
        <div
          key={item.id}
          className={`audit-notice-row${itemSearchClass(item.id)}`}
          data-testid={`acp-notice-${item.id}`}
          data-item-id={item.id}
        >
          <span className="pill pill--neutral">{parsed.label || item.code}</span>
          <span className="audit-notice-row__text">
            {renderSearchMarkedText(parsed.compact || item.text, searchQuery)}
          </span>
          {parsed.option && <span className="meta-text">{parsed.option}</span>}
        </div>
      );
    }
    return (
      <div
        key={item.id}
        className={`notice-box notice-box--${item.level === 'error' ? 'danger' : item.level === 'warning' ? 'warning' : 'info'}${itemSearchClass(item.id)}`}
        data-testid={`acp-notice-${item.id}`}
        data-item-id={item.id}
      >
        {renderSearchMarkedText(item.text, searchQuery)}
      </div>
    );
  };

  const renderPlanCard = (item: AcpPlanItem) => {
    const entries = item.entries ?? [];
    const done = entries.filter((e) => e.status === 'completed').length;
    const isOpen =
      Boolean(forceExpandedItems?.has(item.id)) ||
      (item.id in expandedItems ? expandedItems[item.id] : true);
    return (
      <div
        key={item.id}
        className={`card card--subtle inline-plan-card${itemSearchClass(item.id)}`}
        data-testid={`acp-inline-plan-${item.id}`}
        data-item-id={item.id}
      >
        <button
          type="button"
          className="collapse-header"
          onClick={() => toggleItem(item.id, true)}
          aria-expanded={isOpen}
        >
          <span>{t('acp.plan.inlineTitle', { done, total: entries.length })}</span>
          <span>
            {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
          </span>
        </button>
        {isOpen && (
          <>
            {entries.length > 0 && (
              <ul className="plan-list">
                {entries.map((entry, idx) => (
                  <li key={idx} className={`plan-item plan-item--${entry.status}`}>
                    <span>
                      {entry.status === 'completed'
                        ? '✓'
                        : entry.status === 'in_progress'
                          ? '●'
                          : '○'}
                    </span>
                    <span>{renderSearchMarkedText(entry.content, searchQuery)}</span>
                  </li>
                ))}
              </ul>
            )}
            {item.markdown && (
              <MarkdownContent text={item.markdown} searchQuery={searchQuery} onToast={onToast} />
            )}
          </>
        )}
      </div>
    );
  };

  const renderCompactionCard = (item: AcpCompaction, embedded = false) => {
    const statusKey = `acp.compaction.${item.status}` as MobileMessageKey;
    const isOpen =
      Boolean(forceExpandedItems?.has(item.id)) || Boolean(expandedItems[item.id]);
    const tone =
      item.status === 'failed'
        ? 'pill--danger'
        : item.status === 'completed'
          ? 'pill--ok'
          : item.status === 'running'
            ? 'pill--warning'
            : 'pill--neutral';
    return (
      <div
        key={item.id}
        className={`${embedded ? 'acp-rail-compaction' : 'compaction-card'}${itemSearchClass(item.id)}`}
        data-testid={`acp-compaction-${item.id}`}
        data-item-id={item.id}
      >
        <div className="compaction-card__head">
          <span className={`pill ${tone}`}>{t(statusKey)}</span>
          {item.progress != null && item.progress > 0 && (
            <span className="meta-text" data-testid={`acp-compaction-progress-${item.id}`}>
              {item.progress.toLocaleString()}
            </span>
          )}
          {item.summary && (
            <button
              type="button"
              className="btn-link compaction-card__toggle"
              onClick={() => toggleItem(item.id, false)}
            >
              {isOpen ? t('common.collapse') : t('common.expand')}
            </button>
          )}
        </div>
        {isOpen && item.summary && (
          <div className="compaction-card__summary">
            <MarkdownContent text={item.summary} searchQuery={searchQuery} onToast={onToast} />
          </div>
        )}
      </div>
    );
  };

  const renderTurnDivider = (item: AcpTurnEnd) => {
    const isNormal = item.reason === 'end_turn';
    const isRegenHere =
      Boolean(regenerateTarget) &&
      regenerateTarget?.turnItemId === item.id &&
      capabilities.canWriteSession;
    const reasonKey = `acp.turn.${item.reason}` as MobileMessageKey;
    const tone =
      item.reason === 'failed' || item.reason === 'refusal' || item.reason === 'disconnected'
        ? 'pill--danger'
        : item.reason === 'cancelled' || item.reason === 'limit'
          ? 'pill--warning'
          : 'pill--neutral';

    return (
      <div
        key={item.id}
        className={`turn-divider ${isNormal ? 'turn-divider--normal' : 'turn-divider--abnormal'}`}
        data-testid={`acp-turn-${item.id}`}
        data-item-id={item.id}
      >
        <span className="turn-divider__line" />
        <span className={`pill ${tone}`}>{t(reasonKey)}</span>
        {isRegenHere && regenerateTarget && (
          <button
            type="button"
            className="btn btn--xs btn--ghost turn-divider__regen"
            disabled={busyAction !== null}
            onClick={() => onRegenerate(regenerateTarget)}
            data-testid="acp-regenerate-btn"
          >
            <IconRefresh size={11} />
            <span>{t('acp.msg.regenerate')}</span>
          </button>
        )}
        <span className="turn-divider__line" />
      </div>
    );
  };

  const renderDecidedAccess = (item: AcpAccess) => {
    if (item.decision === 'pending' && item.requestId && pendingSet.has(item.requestId)) {
      return null;
    }
    const decisionKey = `acp.access.decision.${item.decision}` as MobileMessageKey;
    const tone =
      item.decision === 'denied' || item.decision === 'withdrawn'
        ? 'pill--danger'
        : item.decision === 'pending'
          ? 'pill--warning'
          : 'pill--ok';
    return (
      <div
        key={item.id}
        className={`history-decision-card${itemSearchClass(item.id)}`}
        data-testid={`acp-access-history-${item.id}`}
        data-item-id={item.id}
      >
        <div className="history-decision-card__head">
          <span className="pill pill--neutral">
            {t('acp.access.decided', { kind: item.accessKind })}
          </span>
          <span className={`pill ${tone}`}>{t(decisionKey)}</span>
        </div>
        <div className="mono-wrap">{renderSearchMarkedText(item.path, searchQuery)}</div>
        {item.detail && (
          <div className="meta-text mono-wrap">
            {renderSearchMarkedText(item.detail, searchQuery)}
          </div>
        )}
        {item.diff && (
          <InlineDiffBlock
            path={item.diff.path}
            change="modify"
            oldText={item.diff.oldText}
            newText={item.diff.newText}
            truncated={item.diff.truncated}
            searchQuery={searchQuery}
            forceOpen={
              Boolean(forceExpandedItems?.has(item.id)) &&
              Boolean(searchQuery?.trim()) &&
              (textContainsQuery(item.diff.oldText, searchQuery) ||
                textContainsQuery(item.diff.newText, searchQuery))
            }
            testId={`access-diff-${item.id}`}
          />
        )}
      </div>
    );
  };

  const renderDecidedElicitation = (item: AcpElicitation) => {
    if (item.decision === 'pending' && item.requestId && pendingSet.has(item.requestId)) {
      return null;
    }
    const decisionKey = `acp.elicitation.decision.${item.decision}` as MobileMessageKey;
    const tone =
      item.decision === 'declined' ||
      item.decision === 'cancelled' ||
      item.decision === 'open_failed' ||
      item.decision === 'withdrawn'
        ? 'pill--danger'
        : item.decision === 'accepted' || item.decision === 'completed'
          ? 'pill--ok'
          : 'pill--warning';
    return (
      <div
        key={item.id}
        className={`history-decision-card${itemSearchClass(item.id)}`}
        data-testid={`acp-elicitation-history-${item.id}`}
        data-item-id={item.id}
      >
        <div className="history-decision-card__head">
          <span className="pill pill--info">{t('acp.elicitation.decided')}</span>
          <span className={`pill ${tone}`}>{t(decisionKey)}</span>
        </div>
        {item.message && (
          <div className="body-text">{renderSearchMarkedText(item.message, searchQuery)}</div>
        )}
        {item.url && (
          <div className="meta-text mono-wrap">
            {item.site ? `${item.site} · ` : ''}
            {renderSearchMarkedText(item.url, searchQuery)}
          </div>
        )}
      </div>
    );
  };

  const renderSubagentSegment = (
    item: AcpSubagent,
    children: readonly AcpTimelineItem[],
    segmentId: string,
    options?: { embedded?: boolean; dispatch?: MergedSubagentDispatch },
  ) => {
    const embedded = Boolean(options?.embedded);
    const dispatch = options?.dispatch;
    const summaryView = subagentSummaryView(item.summary);
    const historyKey = `${snapshot.id}:${item.sessionId}`;
    const historyState = subagentHistoryMap[historyKey];
    const displayedChildren = mergeTimelineItems(children, historyState?.items ?? []);
    const forcedOpen =
      Boolean(forceExpandedSegments?.has(segmentId)) ||
      Boolean(forceExpandedItems?.has(item.id)) ||
      Boolean(dispatch && forceExpandedItems?.has(dispatch.id)) ||
      displayedChildren.some((c) => Boolean(forceExpandedItems?.has(c.id)));
    const isLiveState =
      item.state === 'running' || item.state === 'requires_action' || !item.state;
    const defaultOpen = !embedded && (item.state === 'running' || summaryView.status === 'failed');
    const isOpen =
      forcedOpen || (segmentId in expandedSegments ? expandedSegments[segmentId] : defaultOpen);

    const canCancel =
      capabilities.canWriteSession &&
      (item.state === 'running' || item.state === 'requires_action') &&
      (item.capabilities ?? []).includes('cancel');

    const tone =
      summaryView.status === 'failed' || item.state === 'failed'
        ? 'pill--danger'
        : item.state === 'running'
          ? 'pill--accent'
          : item.state === 'requires_action'
            ? 'pill--warning'
            : 'pill--ok';

    const handleToggleSubagent = () => {
      const nextOpen = !isOpen;
      toggleSegment(segmentId, defaultOpen);
      // Lazy-load full subagent history on first expand when inline children are absent or truncated (R5)
      if (
        nextOpen &&
        (!historyState || historyState.status === 'idle') &&
        children.length === 0 &&
        item.sessionId
      ) {
        void loadSubagentHistory(item.sessionId, 0);
      }
    };

    const showLoadHistoryBtn =
      Boolean(item.sessionId) &&
      historyState?.status !== 'loading' &&
      historyState?.status !== 'unsupported' &&
      (historyState == null ||
        historyState.status === 'idle' ||
        historyState.status === 'error' ||
        historyState.nextOffset != null);

    const subagentSearchClass =
      itemSearchClass(item.id) || (dispatch ? itemSearchClass(dispatch.id) : '');

    return (
      <div
        key={segmentId}
        className={`subagent-card ${embedded ? 'subagent-card--embedded' : ''} ${
          isLiveState ? 'subagent-card--live' : ''
        }${subagentSearchClass}`}
        data-testid={`acp-subagent-${item.id}`}
        data-item-id={item.id}
        data-subagent-state={item.state || 'idle'}
      >
        <div className="subagent-card__head" data-item-id={dispatch?.id}>
          <button
            type="button"
            className="subagent-card__toggle"
            onClick={handleToggleSubagent}
            aria-expanded={isOpen}
            data-testid={`subagent-toggle-${item.id}`}
          >
            <span className="subagent-card__badge">
              <IconLayers size={12} />
              <span>{t('acp.subagent.title')}</span>
            </span>
            <span className="subagent-card__title">
              {renderSearchMarkedText(item.title || item.sessionId, searchQuery)}
            </span>
            <span className={`pill ${tone}`}>{item.state || summaryView.status || 'idle'}</span>
            <span className="tool-capsule__chev">
              {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            </span>
          </button>
          {canCancel && (
            <button
              type="button"
              className="btn btn--xs btn--danger-outline"
              disabled={busyAction !== null}
              onClick={() => onCancelWorkItem('session', item.sessionId, null)}
              data-testid={`subagent-cancel-${item.id}`}
            >
              {t('acp.subagent.cancel')}
            </button>
          )}
        </div>

        {(dispatch?.summary || item.description || summaryView.text) && (
          <div className="subagent-card__summary meta-text">
            {renderSearchMarkedText(
              summaryView.text || item.description || dispatch?.summary || '',
              searchQuery,
            )}
          </div>
        )}

        {isOpen && (
          <div className="subagent-card__children" data-testid={`subagent-children-${item.id}`}>
            {displayedChildren.map((child) => renderStandaloneItem(child, true))}

            {historyState?.status === 'loading' && (
              <div
                className="meta-text subagent-card__history-status"
                data-testid={`subagent-history-loading-${item.id}`}
              >
                {t('acp.subagent.loadingHistory')}
              </div>
            )}

            {historyState?.status === 'unsupported' && (
              <div
                className="meta-text subagent-card__history-status"
                data-testid={`subagent-history-unsupported-${item.id}`}
              >
                {historyState.error || t('acp.subagent.historyUnsupported')}
              </div>
            )}

            {historyState?.status === 'error' && historyState.error && (
              <div
                className="notice-box notice-box--danger"
                data-testid={`subagent-history-error-${item.id}`}
              >
                {historyState.error}
              </div>
            )}

            {historyState?.status === 'loaded' &&
              displayedChildren.length === 0 &&
              historyState.nextOffset == null && (
                <div className="meta-text subagent-card__history-status">
                  {t('acp.subagent.historyEmpty')}
                </div>
              )}

            {showLoadHistoryBtn && (
              <div className="subagent-card__history-actions">
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={() =>
                    void loadSubagentHistory(
                      item.sessionId,
                      historyState?.nextOffset ?? 0,
                    )
                  }
                  data-testid={`subagent-load-history-${item.id}`}
                >
                  <IconRefresh size={11} />
                  <span>
                    {historyState?.nextOffset != null
                      ? t('acp.subagent.loadMore')
                      : t('acp.subagent.loadHistory')}
                  </span>
                </button>
              </div>
            )}
          </div>
        )}

        {!isOpen && displayedChildren.length > 0 && (
          <div className="meta-text subagent-card__count">
            {t('acp.subagent.steps', { count: displayedChildren.length })}
          </div>
        )}
      </div>
    );
  };

  const renderProcessRichEntry = (entry: ProcessRichEntry) => {
    if (entry.kind === 'subagent') {
      return renderSubagentSegment(entry.item, entry.children, entry.id, {
        embedded: true,
        dispatch: entry.dispatch,
      });
    }
    if (entry.kind === 'compaction') {
      return renderCompactionCard(entry, true);
    }
    if (entry.kind === 'elicitation') {
      return renderDecidedElicitation(entry);
    }
    if (entry.kind === 'tool') {
      return renderToolCard(entry, true);
    }
    if (entry.kind === 'message') {
      return renderMessageCard(entry, true);
    }
    return renderNotice(entry);
  };

  const renderStandaloneItem = (item: AcpTimelineItem, compact = false) => {
    switch (item.kind) {
      case 'message':
        return renderMessageCard(item, compact);
      case 'tool':
        return renderToolCard(item, compact);
      case 'notice':
        return renderNotice(item);
      case 'plan':
        return renderPlanCard(item);
      case 'compaction':
        return renderCompactionCard(item, compact);
      case 'turn':
        return renderTurnDivider(item);
      case 'access':
        return renderDecidedAccess(item);
      case 'elicitation':
        return renderDecidedElicitation(item);
      case 'subagent':
        return renderSubagentSegment(item, [], item.id, { embedded: compact });
    }
  };

  const renderSegment = (segment: TimelineSegment) => {
    switch (segment.kind) {
      case 'item':
        return renderStandaloneItem(segment.item);

      case 'subagent':
        return renderSubagentSegment(segment.item, segment.children, segment.id, {
          embedded: false,
          dispatch: segment.dispatch,
        });

      case 'startup': {
        const forcedOpen = Boolean(forceExpandedSegments?.has(segment.id));
        const isOpen = forcedOpen || Boolean(expandedSegments[segment.id]);
        return (
          <div key={segment.id} className="acp-process" data-testid={`acp-startup-${segment.id}`}>
            <button
              type="button"
              className="acp-process__head"
              onClick={() => toggleSegment(segment.id, false)}
              aria-expanded={isOpen}
            >
              <span className="acp-process__chev">
                {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
              </span>
              <span className="acp-process__summary">
                {t('acp.startup.title', { count: segment.items.length })}
              </span>
            </button>
            {isOpen && (
              <div className="acp-process__rail">
                {segment.items.map((msg) => renderMessageCard(msg, true))}
              </div>
            )}
          </div>
        );
      }

      case 'toolGroup': {
        const forcedOpen = Boolean(forceExpandedSegments?.has(segment.id));
        const isOpen = forcedOpen || Boolean(expandedSegments[segment.id]);
        return (
          <div
            key={segment.id}
            className="acp-process"
            data-testid={`acp-tool-group-${segment.id}`}
          >
            <button
              type="button"
              className="acp-process__head"
              onClick={() => toggleSegment(segment.id, false)}
              aria-expanded={isOpen}
              data-testid={`tool-group-toggle-${segment.id}`}
            >
              <span className="acp-process__chev">
                {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
              </span>
              <span className="acp-process__summary">
                {t('acp.toolGroup.title', { count: segment.items.length })}
              </span>
              <span className="acp-process__meta">
                {segment.kindCounts
                  .map((kc) => `${toolKindLabel(kc.kind)} ×${kc.count}`)
                  .join(' · ')}
              </span>
            </button>
            {isOpen && (
              <div className="acp-process__rail">
                {segment.items.map((tool) => renderToolCard(tool, true))}
              </div>
            )}
          </div>
        );
      }

      case 'process': {
        const entries = processRichEntries(segment);
        const hasFailures = segment.summary.failed > 0;
        // R4: Quiet Studio — collapse by default into a calm single-line summary even while running,
        // auto-expanding only on interrupted turns or search navigation.
        const defaultOpen = segment.interrupted;
        const forcedOpen = Boolean(forceExpandedSegments?.has(segment.id));
        const isOpen =
          forcedOpen ||
          (segment.id in expandedSegments ? expandedSegments[segment.id] : defaultOpen);
        const stepCount = Math.max(segment.summary.steps, segment.items.length);
        const subagentCount = segment.summary.subagents ?? 0;

        // Track elapsed process duration cleanly without polling when settled
        const elapsedMs = rememberStep(
          `${snapshot.id}:proc:${segment.id}`,
          segment.ended ? 'completed' : 'in_progress',
          tickNow,
        );
        const elapsedLabel =
          elapsedMs != null && elapsedMs >= 1000 ? formatElapsedSeconds(elapsedMs) : null;

        // Inline changed files strip (R5): aggregate across process items & folded subagents
        const allItemsForDiff: AcpTimelineItem[] = [...segment.items];
        for (const entry of entries) {
          if (entry.kind === 'subagent') {
            allItemsForDiff.push(...entry.children);
          }
        }
        const changedFiles = extractChangedFiles(allItemsForDiff);

        // Progressive 8-step window for long processes (R4)
        const targetId = activeSearchItemId ?? jumpItemId ?? null;
        const targetIdx = targetId
          ? entries.findIndex((e) => entryMatchesItemId(e, targetId))
          : -1;
        const showAll =
          Boolean(expandedProcessAll[segment.id]) ||
          entries.length <= PROCESS_RECENT_STEPS ||
          (targetIdx >= 0 && targetIdx < entries.length - PROCESS_RECENT_STEPS);
        const hiddenEarlierCount = showAll ? 0 : Math.max(0, entries.length - PROCESS_RECENT_STEPS);
        const visibleEntries =
          hiddenEarlierCount > 0 ? entries.slice(entries.length - PROCESS_RECENT_STEPS) : entries;

        const kindSummaryText = segment.summary.kinds
          .slice(0, 3)
          .map((kc) => `${toolKindLabel(kc.kind)} ${kc.count}`)
          .join(' · ');

        return (
          <div
            key={segment.id}
            className={`acp-process ${hasFailures ? 'acp-process--failed' : ''} ${
              !segment.ended ? 'acp-process--running' : ''
            }`}
            data-testid={`acp-process-${segment.id}`}
            data-ended={segment.ended ? 'true' : 'false'}
          >
            <button
              type="button"
              className="acp-process__head"
              onClick={() => toggleSegment(segment.id, defaultOpen)}
              aria-expanded={isOpen}
              data-testid={`process-toggle-${segment.id}`}
            >
              <span className="acp-process__chev" aria-hidden="true">
                {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
              </span>
              {!segment.ended ? (
                <span className="acp-process__live-dot" aria-hidden="true" />
              ) : hasFailures ? (
                <IconAlertTriangle size={13} className="process-icon--danger" />
              ) : (
                <IconSparkles size={12} className="process-icon--muted" />
              )}
              <span className="acp-process__summary">
                {!segment.ended
                  ? renderActivityLabel(segment.activity)
                  : t('acp.process.summary', { steps: stepCount })}
              </span>
              {kindSummaryText && <span className="acp-process__meta">{kindSummaryText}</span>}
              {subagentCount > 0 && (
                <span className="acp-process__meta">
                  {t('acp.process.subagentsBadge', { count: subagentCount })}
                </span>
              )}
              {elapsedLabel && (
                <span
                  className="acp-process__duration"
                  data-testid={`process-duration-${segment.id}`}
                >
                  {elapsedLabel}
                </span>
              )}
              {hasFailures && (
                <span className="pill pill--danger" data-testid={`process-failed-${segment.id}`}>
                  {t('acp.process.failedBadge', { count: segment.summary.failed })}
                </span>
              )}
              {segment.interrupted && (
                <span className="pill pill--warning">{t('acp.process.interrupted')}</span>
              )}
            </button>

            {/* Inline Changed Files Strip (R5): direct jump into Diff panel for each file */}
            {changedFiles.length > 0 && (
              <div
                className="acp-changed-files-strip"
                aria-label={t('acp.process.changedFilesLabel')}
                data-testid={`process-changed-files-${segment.id}`}
              >
                {changedFiles.map((file) => {
                  const parts = fileChipParts(snapshot.directory ?? '', file.path);
                  const letter = diffChangeLetter(file.change, false);
                  return (
                    <button
                      key={file.path}
                      type="button"
                      className="acp-file-chip"
                      onClick={() => onOpenDiffFile?.(file.path)}
                      title={file.path}
                      data-testid={`process-file-chip-${file.path}`}
                    >
                      <IconFileDiff size={11} className="acp-file-chip__icon" />
                      <span className={`acp-file-chip__kind acp-file-chip__kind--${file.change}`}>
                        {letter}
                      </span>
                      <span className="acp-file-chip__name">{parts.name || file.path}</span>
                      {file.added > 0 && (
                        <span className="diff-stat-add">+{file.added}</span>
                      )}
                      {file.removed > 0 && (
                        <span className="diff-stat-del">-{file.removed}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Frameless Left-Guide-Rail Trajectory Body */}
            {isOpen && (
              <div className="acp-process__rail" data-testid={`process-body-${segment.id}`}>
                {hiddenEarlierCount > 0 && (
                  <button
                    type="button"
                    className="acp-process__earlier-btn"
                    onClick={() =>
                      setExpandedProcessAll((prev) => ({ ...prev, [segment.id]: true }))
                    }
                    data-testid={`process-show-earlier-${segment.id}`}
                  >
                    {t('acp.process.showEarlier', { count: hiddenEarlierCount })}
                  </button>
                )}
                {visibleEntries.map((entry) => renderProcessRichEntry(entry))}
              </div>
            )}
          </div>
        );
      }
    }
  };

  const useVirtual = Boolean(scrollContainerRef);

  return (
    <>
      {useVirtual ? (
        <div
          ref={listWrapRef}
          className="acp-virtual-list"
          data-testid="acp-virtual-list"
          data-virtualized="true"
          data-virtual-total={segments.length}
          data-virtual-rendered={virtualItems.length}
          style={{
            position: 'relative',
            width: '100%',
            height: `${totalVirtualSize}px`,
            minWidth: 0,
          }}
        >
          {virtualItems.map((virtualRow) => {
            const segment = segments[virtualRow.index];
            if (!segment) return null;
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                data-acp-virtual-row=""
                ref={virtualizer.measureElement}
                className="acp-virtual-row"
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  minWidth: 0,
                  transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
                }}
              >
                {renderSegment(segment)}
              </div>
            );
          })}
        </div>
      ) : (
        segments.map(renderSegment)
      )}

      {selectedMessage && (
        <MobileSheet open onClose={() => setMessageActionsId(null)} testId="message-actions"
          label={t('acp.msg.actions')}>
          <div className="sheet__header">
            <h2 className="sheet__title">{t('acp.msg.actions')}</h2>
            <button className="btn btn--ghost" type="button" onClick={() => setMessageActionsId(null)}>{t('common.close')}</button>
          </div>
          <div className="sheet__body">
            <button className="btn btn--secondary" type="button" onClick={() => {
              setMessageActionsId(null);
              void handleCopyMessage(selectedMessage.id, visibleMessageText(selectedMessage));
            }}>{t('acp.msg.copyAll')}</button>
            {capabilities.canWriteSession && (
              <button className="btn btn--secondary" type="button" data-testid="message-quote"
                onClick={() => {
                  setMessageActionsId(null);
                  onQuote(visibleMessageText(selectedMessage));
                }}>{t('acp.msg.quote')}</button>
            )}
            {capabilities.canWriteSession && canFork && acpCanForkAt(selectedMessage) && (
              <>
                <button className="btn btn--secondary" type="button" disabled={Boolean(busyAction)}
                  onClick={() => { setMessageActionsId(null); onEditResendMessage(selectedMessage); }}>
                  {t('acp.msg.editResend')}
                </button>
                <button className="btn btn--secondary" type="button" disabled={Boolean(busyAction)}
                  onClick={() => { setMessageActionsId(null); onForkAtMessage(selectedMessage); }}>
                  {t('acp.msg.forkHere')}
                </button>
              </>
            )}
          </div>
        </MobileSheet>
      )}
      {lightbox && (
        <div
          className="media-lightbox"
          role="dialog"
          aria-modal="true"
          onClick={() => setLightbox(null)}
          data-testid="acp-media-lightbox"
        >
          <button
            type="button"
            className="media-lightbox__close icon-btn"
            onClick={() => setLightbox(null)}
            aria-label={t('common.close')}
            data-testid="acp-media-lightbox-close"
          >
            <IconX size={18} />
          </button>
          <img
            className="media-lightbox__img"
            src={lightbox.src}
            alt={lightbox.alt}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  );
}

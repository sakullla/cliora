import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { defaultRangeExtractor, useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import { acpCanForkAt, acpRetryTarget, type AcpRetryTarget } from '@cliora/features/sessions/acp/acpSummary';
import { visibleMessageText } from '@cliora/features/sessions/acp/acpView';
import { buildSegments, segmentOptions, type TimelineSegment } from '@cliora/features/sessions/acp/timelineModel';
import type { AcpCompaction, AcpMediaRecord, AcpMessage, AcpSessionSnapshot, AcpTimelineItem } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import type { AcpHistoryPagination } from '../lib/mobileSessionStore';
import { copyTextToClipboard } from './clipboard';
import type { MediaPreviewPayload } from './chat/LazyMediaImage';
import { Message } from './chat/Message';
import { ProcessLine, SubagentLine, ToolLine } from './chat/ProcessLine';
import type { InspectedStep } from './chat/StepDetail';
import { segmentKey } from './chat/timelineText';
import { MarkdownProse } from './MarkdownProse';
import styles from './ChatTimeline.module.css';

const VIRTUALIZE_THRESHOLD = 30;
const ROW_GAP = 16;

// The measured rows of the conversations read last. A reading place means the same text again only with them.
const MAX_MEASURED = 12;
const measuredBySession = new Map<string, VirtualItem[]>();

/** Turns that did not simply end are worth a line. */
const TURN_NOTES = {
  limit: 'acp.turn.limit',
  refusal: 'acp.turn.refusal',
  cancelled: 'acp.turn.cancelled',
  disconnected: 'acp.turn.disconnected',
  failed: 'acp.turn.failed',
} as const;

const COMPACTION_NOTES = {
  completed: 'acp.compaction.completed',
  failed: 'acp.compaction.failed',
  cancelled: 'acp.compaction.cancelled',
  unknown: 'acp.compaction.unknown',
  running: 'acp.compaction.running',
} as const;

function itemShown(item: AcpTimelineItem, pending: ReadonlySet<string>, illustrated: ReadonlySet<string>): boolean {
  switch (item.kind) {
    case 'message':
      return Boolean(visibleMessageText(item).trim())
        || illustrated.has(item.id)
        || Boolean(item.attachments?.some((file) => file.type === 'file'));
    case 'tool':
      return !item.permission?.requestId || !pending.has(item.permission.requestId);
    case 'notice':
      return Boolean(item.text.trim());
    case 'compaction':
      return item.status !== 'running';
    case 'turn':
      return item.reason in TURN_NOTES;
    default:
      return false;
  }
}

/** The rows of a conversation. What the approval area or the plan line shows has no row here. */
export function buildChatSegments(snapshot: AcpSessionSnapshot): TimelineSegment[] {
  const pending = new Set(snapshot.pending ?? []);
  const illustrated = new Set(
    (snapshot.media ?? []).flatMap((media) => (media.kind === 'image' && media.messageId ? [media.messageId] : [])),
  );
  return buildSegments(snapshot.timeline ?? [], {
    ...segmentOptions(snapshot),
    unifiedProcess: true,
    foldCompletedSubagents: true,
  }).filter((segment) => {
    if (segment.kind === 'item') return itemShown(segment.item, pending, illustrated);
    return segment.kind !== 'startup' || segment.items.some((item) => visibleMessageText(item).trim());
  });
}

type ChatTimelineProps = {
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  segments: readonly TimelineSegment[];
  /** Rows with selected text: they stay in the document, however far the view is scrolled. */
  heldKeys?: readonly string[] | null;
  scrollElementRef: React.RefObject<HTMLDivElement | null>;
  /** Where reading goes on. The list would start at its top otherwise and take the scroller there. */
  initialOffset: number;
  historyPagination?: AcpHistoryPagination;
  loadingEarlier: boolean;
  canQuote: boolean;
  canRetry?: boolean;
  canFork?: boolean;
  searchQuery: string;
  activeMatch: number | null;
  /** Changes when the view should go to the active match again. */
  searchScrollToken: number;
  /** Direct jump target (e.g. from Turn Outline). */
  jumpTarget?: { index: number; token: number } | null;
  onLoadEarlier: () => void;
  onInspectStep: (step: InspectedStep) => void;
  onQuoteMessage: (text: string) => void;
  onForkMessage?: (message: AcpMessage) => void;
  onRetryTurn?: (target: AcpRetryTarget) => void;
  onEditRetryTurn?: (target: AcpRetryTarget) => void;
  onPreviewMedia: (payload: MediaPreviewPayload) => void;
  onHoldPlace: () => void;
  onToast: (message: string) => void;
};

function CompactionRow({
  item,
  searchQuery,
  onHoldPlace,
  onToast,
}: {
  item: AcpCompaction;
  searchQuery: string;
  onHoldPlace: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const [expanded, setExpanded] = useState(false);
  const summary = item.summary.trim();
  const label = t(COMPACTION_NOTES[item.status] ?? 'acp.compaction.completed');

  if (item.status === 'failed') {
    return (
      <p className={styles.noteError} role="alert" data-testid={`compaction-${item.id}`}>
        {summary || label}
      </p>
    );
  }

  return (
    <div className={styles.compaction} data-testid={`compaction-${item.id}`}>
      <div className={styles.compactionRow}>
        <span className={styles.compactionRule} aria-hidden="true" />
        <span className={styles.compactionLabel}>{label}</span>
        {summary && (
          <button
            type="button"
            className={styles.compactionToggle}
            aria-expanded={expanded}
            onClick={() => {
              onHoldPlace();
              setExpanded((open) => !open);
            }}
            data-testid={`compaction-toggle-${item.id}`}
          >
            {expanded ? t('chat.compactionHideSummary') : t('chat.compactionShowSummary')}
          </button>
        )}
        <span className={styles.compactionRule} aria-hidden="true" />
      </div>
      {expanded && summary && (
        <div className={styles.compactionSummary} data-quotable data-testid={`compaction-summary-${item.id}`}>
          <MarkdownProse text={summary} searchQuery={searchQuery} onToast={onToast} />
        </div>
      )}
    </div>
  );
}

export const ChatTimeline = memo(function ChatTimeline({
  hostId,
  snapshot,
  segments,
  heldKeys = null,
  scrollElementRef,
  initialOffset,
  historyPagination,
  loadingEarlier,
  canQuote,
  canRetry = false,
  canFork = false,
  searchQuery,
  activeMatch,
  searchScrollToken,
  jumpTarget = null,
  onLoadEarlier,
  onInspectStep,
  onQuoteMessage,
  onForkMessage,
  onRetryTurn,
  onEditRetryTurn,
  onPreviewMedia,
  onHoldPlace,
  onToast,
}: ChatTimelineProps) {
  const { t } = useMobileI18n();
  const memoryKey = `${hostId || 'default'}\0${snapshot.id}`;
  const [activeMessage, setActiveMessage] = useState<string | null>(null);
  const turnOpen = ['running', 'starting', 'stopping', 'waiting_permission'].includes(snapshot.state);
  const retryTarget = useMemo(
    () => (canRetry ? acpRetryTarget(snapshot.timeline ?? []) : null),
    [canRetry, snapshot.timeline],
  );

  const imagesByMessage = useMemo(() => {
    const map = new Map<string, AcpMediaRecord[]>();
    for (const media of snapshot.media ?? []) {
      if (media.kind !== 'image' || !media.messageId) continue;
      map.set(media.messageId, [...(map.get(media.messageId) ?? []), media]);
    }
    return map;
  }, [snapshot.media]);

  // Changing the kind of list draws every row anew, which would end a selection.
  const wasVirtual = useRef(false);
  const virtual = heldKeys ? wasVirtual.current : segments.length > VIRTUALIZE_THRESHOLD;
  useLayoutEffect(() => {
    wasVirtual.current = virtual;
  });
  const heldRows = useMemo(
    () => (heldKeys ? segments.flatMap((segment, index) => (heldKeys.includes(segmentKey(segment)) ? [index] : [])) : []),
    [heldKeys, segments],
  );
  const virtualizer = useVirtualizer({
    count: virtual ? segments.length : 0,
    getScrollElement: () => scrollElementRef.current,
    // Sizes belong to rows, not to places: older rows arrive above.
    getItemKey: (index) => segmentKey(segments[index]) || index,
    estimateSize: () => 96,
    overscan: 8,
    gap: ROW_GAP,
    rangeExtractor: (range) => (heldRows.length
      ? [...new Set([...defaultRangeExtractor(range), ...heldRows])].sort((a, b) => a - b)
      : defaultRangeExtractor(range)),
    initialOffset,
    initialMeasurementsCache: measuredBySession.get(memoryKey) ?? [],
  });
  useLayoutEffect(() => () => {
    const rows = virtualizer.takeSnapshot();
    if (rows.length === 0) return;
    measuredBySession.delete(memoryKey);
    measuredBySession.set(memoryKey, rows);
    if (measuredBySession.size > MAX_MEASURED) measuredBySession.delete(measuredBySession.keys().next().value!);
  }, [memoryKey, virtualizer]);

  // A reply may span many screens. First mount its virtual row, then reveal the text, not the middle of the reply.
  useLayoutEffect(() => {
    const host = scrollElementRef.current;
    if (!host || activeMatch == null) return;
    const selector = `[data-segment-index="${activeMatch}"]`;
    if (virtual && !host.querySelector(selector)) virtualizer.scrollToIndex(activeMatch, { align: 'start' });
    let frame = 0;
    let tries = 0;
    const reveal = () => {
      const row = host.querySelector(selector);
      if (!row && ++tries < 12) {
        frame = requestAnimationFrame(reveal);
        return;
      }
      if (!row) return;
      const target = row.querySelector('mark') ?? row;
      const box = target.getBoundingClientRect();
      const viewport = host.getBoundingClientRect();
      const offset = box.height <= host.clientHeight ? (host.clientHeight - box.height) / 2 : 0;
      host.scrollTop += box.top - viewport.top - offset;
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [activeMatch, searchScrollToken, virtual, scrollElementRef, virtualizer]);

  useEffect(() => {
    if (!jumpTarget || jumpTarget.index < 0 || activeMatch != null) return;
    if (virtual) virtualizer.scrollToIndex(jumpTarget.index, { align: 'start' });
    else {
      scrollElementRef.current
        ?.querySelector(`[data-segment-index="${jumpTarget.index}"]`)
        ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }, [jumpTarget, virtual, activeMatch, scrollElementRef, virtualizer]);

  const toggleMessage = useCallback((id: string) => {
    onHoldPlace();
    setActiveMessage((current) => (current === id ? null : id));
  }, [onHoldPlace]);

  const copy = useCallback(async (text: string) => {
    const copied = await copyTextToClipboard(text);
    onToast(copied ? t('chat.copied') : t('common.copyFailed'));
    if (copied) setActiveMessage(null);
  }, [onToast, t]);

  const quote = useCallback((text: string) => {
    onQuoteMessage(text);
    setActiveMessage(null);
  }, [onQuoteMessage]);

  const fork = useCallback((message: AcpMessage) => {
    onForkMessage?.(message);
    setActiveMessage(null);
  }, [onForkMessage]);

  const renderItem = (item: AcpTimelineItem) => {
    switch (item.kind) {
      case 'message':
        if (item.role === 'thought') {
          return (
            <button type="button" className={styles.quiet} onClick={() => onInspectStep({ kind: 'thought', text: item.text })}>
              {t('chat.step.thought')}
            </button>
          );
        }
        return (
          <Message
            message={item}
            images={imagesByMessage.get(item.id) ?? []}
            hostId={hostId}
            sessionId={snapshot.id}
            searchQuery={searchQuery}
            active={activeMessage === item.id}
            onToggle={toggleMessage}
            onCopy={(text) => void copy(text)}
            onQuote={canQuote ? quote : undefined}
            onFork={canFork && onForkMessage && acpCanForkAt(item) ? fork : undefined}
            onPreview={onPreviewMedia}
            onToast={onToast}
          />
        );
      case 'tool':
        return <ToolLine tool={item} directory={snapshot.directory} onInspect={onInspectStep} />;
      case 'notice':
        return <p className={item.level === 'error' ? styles.noteError : styles.note}><MatchedText text={item.text} query={searchQuery.trim()} literal /></p>;
      case 'compaction':
        return <CompactionRow item={item} searchQuery={searchQuery} onHoldPlace={onHoldPlace} onToast={onToast} />;
      case 'turn': {
        const showRetry = Boolean(retryTarget && retryTarget.turnItemId === item.id && onRetryTurn);
        return (
          <div>
            <p className={item.reason === 'cancelled' ? styles.note : styles.noteError}>
              {t(TURN_NOTES[item.reason as keyof typeof TURN_NOTES])}
            </p>
            {showRetry && retryTarget && (
              <div className={styles.retryRow} data-testid="turn-retry-actions">
                <button
                  type="button"
                  className={styles.retryAction}
                  onClick={() => onRetryTurn!(retryTarget)}
                  data-testid="turn-retry-btn"
                >
                  {t('chat.retryTurn')}
                </button>
                {onEditRetryTurn && retryTarget.text.trim() && (
                  <button
                    type="button"
                    className={styles.retryAction}
                    onClick={() => onEditRetryTurn(retryTarget)}
                    data-testid="turn-edit-retry-btn"
                  >
                    {t('chat.editAndRetry')}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      }
      default:
        return null;
    }
  };

  const renderSegment = (seg: TimelineSegment) => {
    if (seg.kind === 'process') {
      return (
        <ProcessLine
          memoryKey={memoryKey}
          segment={seg}
          query={searchQuery}
          directory={snapshot.directory}
          onInspect={onInspectStep}
          onBeforeToggle={onHoldPlace}
        />
      );
    }
    if (seg.kind === 'subagent') return <SubagentLine segment={seg} turnOpen={turnOpen} onInspect={onInspectStep} />;
    if (seg.kind === 'subagentGroup') {
      return seg.subagents.map((one) => <SubagentLine key={one.id} segment={one} turnOpen={turnOpen} onInspect={onInspectStep} />);
    }
    if (seg.kind === 'toolGroup') {
      return seg.items.map((tool) => <ToolLine key={tool.id} tool={tool} directory={snapshot.directory} onInspect={onInspectStep} />);
    }
    if (seg.kind === 'startup') {
      return (
        <div data-quotable>
          <MarkdownProse searchQuery={searchQuery} text={seg.items.map((item) => visibleMessageText(item).trim()).filter(Boolean).join('\n\n')} onToast={onToast} />
        </div>
      );
    }
    return renderItem(seg.item);
  };

  const row = (seg: TimelineSegment, index: number) => (
    <div
      className={index === activeMatch ? styles.matchActive : undefined}
      data-segment-index={index}
      data-segment-key={segmentKey(seg)}
      data-search-active={index === activeMatch || undefined}
    >
      {renderSegment(seg)}
    </div>
  );

  return (
    <div className={styles.timeline} data-testid="chat-timeline" data-virtualized={virtual}>
      {historyPagination?.hasMoreHistory && (
        <button
          type="button"
          className={styles.earlier}
          disabled={loadingEarlier}
          onClick={onLoadEarlier}
          data-testid="chat-load-earlier-btn"
        >
          {loadingEarlier ? t('common.loading') : t('chat.loadEarlier')}
        </button>
      )}
      {virtual ? (
        <div className={styles.canvas} style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((place) => (
            <div
              key={place.key}
              data-index={place.index}
              ref={virtualizer.measureElement}
              className={styles.placed}
              style={{ transform: `translateY(${place.start}px)` }}
            >
              {segments[place.index] && row(segments[place.index], place.index)}
            </div>
          ))}
        </div>
      ) : (
        segments.map((seg, index) => <div key={segmentKey(seg)}>{row(seg, index)}</div>)
      )}
    </div>
  );
});

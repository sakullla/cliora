import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import { visibleMessageText } from '@cliora/features/sessions/acp/acpView';
import { buildSegments, segmentOptions, type TimelineSegment } from '@cliora/features/sessions/acp/timelineModel';
import type { AcpMediaRecord, AcpSessionSnapshot, AcpTimelineItem } from '@cliora/types/acp';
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
  scrollElementRef: React.RefObject<HTMLDivElement | null>;
  /** Where reading goes on. The list would start at its top otherwise and take the scroller there. */
  initialOffset: number;
  historyPagination?: AcpHistoryPagination;
  loadingEarlier: boolean;
  canQuote: boolean;
  searchQuery: string;
  activeMatch: number | null;
  /** Changes when the view should go to the active match again. */
  searchScrollToken: number;
  onLoadEarlier: () => void;
  onInspectStep: (step: InspectedStep) => void;
  onQuoteMessage: (text: string) => void;
  onPreviewMedia: (payload: MediaPreviewPayload) => void;
  onHoldPlace: () => void;
  onToast: (message: string) => void;
};

export const ChatTimeline = memo(function ChatTimeline({
  hostId,
  snapshot,
  segments,
  scrollElementRef,
  initialOffset,
  historyPagination,
  loadingEarlier,
  canQuote,
  searchQuery,
  activeMatch,
  searchScrollToken,
  onLoadEarlier,
  onInspectStep,
  onQuoteMessage,
  onPreviewMedia,
  onHoldPlace,
  onToast,
}: ChatTimelineProps) {
  const { t } = useMobileI18n();
  const memoryKey = `${hostId || 'default'}\0${snapshot.id}`;
  const [activeMessage, setActiveMessage] = useState<string | null>(null);
  const turnOpen = ['running', 'starting', 'stopping', 'waiting_permission'].includes(snapshot.state);

  const imagesByMessage = useMemo(() => {
    const map = new Map<string, AcpMediaRecord[]>();
    for (const media of snapshot.media ?? []) {
      if (media.kind !== 'image' || !media.messageId) continue;
      map.set(media.messageId, [...(map.get(media.messageId) ?? []), media]);
    }
    return map;
  }, [snapshot.media]);

  const virtual = segments.length > VIRTUALIZE_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: virtual ? segments.length : 0,
    getScrollElement: () => scrollElementRef.current,
    // Sizes belong to rows, not to places: older rows arrive above.
    getItemKey: (index) => segmentKey(segments[index]) || index,
    estimateSize: () => 96,
    overscan: 8,
    gap: ROW_GAP,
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

  useEffect(() => {
    if (activeMatch == null || activeMatch >= segments.length) return;
    if (virtual) virtualizer.scrollToIndex(activeMatch, { align: 'center' });
    else {
      scrollElementRef.current
        ?.querySelector(`[data-segment-index="${activeMatch}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [activeMatch, searchScrollToken, virtual, segments.length, scrollElementRef, virtualizer]);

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
            onPreview={onPreviewMedia}
            onToast={onToast}
          />
        );
      case 'tool':
        return <ToolLine tool={item} directory={snapshot.directory} onInspect={onInspectStep} />;
      case 'notice':
        return <p className={item.level === 'error' ? styles.noteError : styles.note}>{item.text}</p>;
      case 'turn':
        return (
          <p className={item.reason === 'cancelled' ? styles.note : styles.noteError}>
            {t(TURN_NOTES[item.reason as keyof typeof TURN_NOTES])}
          </p>
        );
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
      return <MarkdownProse text={seg.items.map((item) => visibleMessageText(item).trim()).filter(Boolean).join('\n\n')} onToast={onToast} />;
    }
    return renderItem(seg.item);
  };

  const row = (seg: TimelineSegment, index: number) => (
    <div
      className={index === activeMatch ? styles.matchActive : undefined}
      data-segment-index={index}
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

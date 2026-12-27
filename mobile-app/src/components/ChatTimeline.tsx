import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  activityCommandTitle,
  cleanCommandTitle,
  displayPath,
  resolveSubagentOutcome,
  visibleMessageText,
} from '@cliora/features/sessions/acp/acpView';
import {
  buildSegments,
  processRichEntries,
  segmentOptions,
  type ProcessRichEntry,
  type SubagentSegment,
  type TimelineSegment,
} from '@cliora/features/sessions/acp/timelineModel';
import { subagentTitle } from '@cliora/features/sessions/acp/subagentGroupModel';
import type { AcpMediaRecord, AcpSessionSnapshot, AcpToolCall } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import { remoteRpc } from '../lib/mobileClient';
import type { AcpHistoryPagination } from '../lib/mobileSessionStore';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFile,
  IconImage,
  IconMessage,
  IconRefresh,
  IconSparkles,
} from './Icons';
import { MarkdownProse } from './MarkdownProse';
import styles from './ChatTimeline.module.css';

export type InspectedStep =
  | { kind: 'tool'; item: AcpToolCall }
  | { kind: 'thought'; text: string }
  | { kind: 'subagent'; segment: SubagentSegment };

export type MediaPreviewPayload = {
  mimeType: string;
  dataBase64: string;
  alt: string;
};

const VIRTUALIZE_THRESHOLD = 30;
const MAX_MEDIA_CACHE_ENTRIES = 60;

// Module-level view memory: survives ChatScreen -> ChangesScreen -> ChatScreen unmount/remount
const expandedCapsulesBySession = new Map<string, Set<string>>();

// Bounded LRU-like cache for loaded media blobs across virtualized unmount/remount
const mediaBlobCache = new Map<string, { mimeType: string; dataBase64: string }>();

function getCachedMedia(key: string) {
  const hit = mediaBlobCache.get(key);
  if (!hit) return null;
  mediaBlobCache.delete(key);
  mediaBlobCache.set(key, hit);
  return hit;
}

function setCachedMedia(key: string, value: { mimeType: string; dataBase64: string }) {
  if (mediaBlobCache.has(key)) mediaBlobCache.delete(key);
  mediaBlobCache.set(key, value);
  if (mediaBlobCache.size > MAX_MEDIA_CACHE_ENTRIES) {
    const oldest = mediaBlobCache.keys().next().value;
    if (oldest !== undefined) mediaBlobCache.delete(oldest);
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    }
  } catch {
    return false;
  }
  return false;
}

export function buildChatSegments(snapshot: AcpSessionSnapshot): TimelineSegment[] {
  return buildSegments(snapshot.timeline ?? [], {
    ...segmentOptions(snapshot),
    unifiedProcess: true,
    foldCompletedSubagents: true,
  });
}

export function getSegmentSearchableText(seg: TimelineSegment, directory: string): string {
  if (seg.kind === 'item') {
    const item = seg.item;
    if (item.kind === 'message') return visibleMessageText(item);
    if (item.kind === 'tool') {
      return [
        stepTitle(item, directory),
        item.rawInput ?? '',
        item.output?.text ?? '',
        ...(item.content ?? []).map((c) => (c.type === 'text' ? c.text : c.type === 'diff' ? `${c.path} ${c.newText}` : '')),
      ].join('\n');
    }
    if (item.kind === 'notice') return item.text;
    return '';
  }
  if (seg.kind === 'startup') {
    return seg.items.map((m) => visibleMessageText(m)).join('\n');
  }
  if (seg.kind === 'process') {
    const entries = processRichEntries(seg);
    return entries
      .map((entry) => {
        const base = stepTitle(entry, directory);
        if ('kind' in entry && entry.kind === 'tool') {
          return `${base} ${entry.output?.text ?? ''}`;
        }
        if ('kind' in entry && entry.kind === 'message') {
          return `${base} ${entry.text}`;
        }
        return base;
      })
      .join('\n');
  }
  if (seg.kind === 'subagent') {
    return [
      subagentTitle(seg),
      seg.item.title ?? '',
      seg.item.description ?? '',
      seg.item.summary ?? '',
    ].join('\n');
  }
  if (seg.kind === 'subagentGroup') {
    return seg.subagents
      .map((s) => `${subagentTitle(s)} ${s.item.title ?? ''} ${s.item.summary ?? ''}`)
      .join('\n');
  }
  if (seg.kind === 'toolGroup') {
    return seg.items.map((item) => stepTitle(item, directory)).join('\n');
  }
  return '';
}

function renderHighlightedText(text: string, query: string) {
  const q = query.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const qLower = q.toLowerCase();
  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  let idx = lower.indexOf(qLower, cursor);
  while (idx !== -1) {
    if (idx > cursor) parts.push({ text: text.slice(cursor, idx), hit: false });
    parts.push({ text: text.slice(idx, idx + q.length), hit: true });
    cursor = idx + q.length;
    idx = lower.indexOf(qLower, cursor);
  }
  if (cursor === 0) return text;
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return parts.map((part, i) =>
    part.hit ? (
      <mark key={i} className={styles.searchMark}>
        {part.text}
      </mark>
    ) : (
      <Fragment key={i}>{part.text}</Fragment>
    ),
  );
}

export function LazyMediaImage({
  hostId,
  sessionId,
  mediaId,
  mimeType,
  available = true,
  reason,
  alt,
  onPreview,
}: {
  hostId: string | null;
  sessionId: string;
  mediaId: string;
  mimeType?: string;
  available?: boolean;
  reason?: string | null;
  alt?: string;
  onPreview?: (payload: MediaPreviewPayload) => void;
}) {
  const { t } = useMobileI18n();
  const cacheKey = `${hostId || 'default'}\0${sessionId}\0${mediaId}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === 'undefined' || Boolean(getCachedMedia(cacheKey)),
  );
  const [blob, setBlob] = useState<{ mimeType: string; dataBase64: string } | null>(() =>
    getCachedMedia(cacheKey),
  );
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    const cached = getCachedMedia(cacheKey);
    setBlob(cached);
    setFailed(false);
    if (cached) {
      setInView(true);
    }
  }, [cacheKey]);

  useEffect(() => {
    if (inView || !available) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView, available]);

  useEffect(() => {
    if (!available || !inView || blob || failed) return;
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    remoteRpc
      .acpGetMedia(sessionId, mediaId, hostId)
      .then((res) => {
        if (cancelled) return;
        const resolved = {
          mimeType: res.mime_type || mimeType || 'image/png',
          dataBase64: res.data_base64,
        };
        setCachedMedia(cacheKey, resolved);
        setBlob(resolved);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [available, inView, blob, failed, sessionId, mediaId, hostId, mimeType, cacheKey, retryTick]);

  if (!available) {
    return (
      <div className={styles.mediaFallback} data-testid={`media-unavailable-${mediaId}`}>
        <IconImage size={15} />
        <span>{t('acp.media.unavailable', { reason: reason || 'unavailable' })}</span>
      </div>
    );
  }

  return (
    <div ref={containerRef} className={styles.mediaCard} data-testid={`media-card-${mediaId}`}>
      {blob ? (
        <button
          type="button"
          className={styles.mediaThumbBtn}
          onClick={() =>
            onPreview?.({
              mimeType: blob.mimeType,
              dataBase64: blob.dataBase64,
              alt: alt || t('chat.mediaPreviewTitle'),
            })
          }
          aria-label={t('acp.media.viewFull')}
          data-testid={`media-thumb-${mediaId}`}
        >
          <img
            src={`data:${blob.mimeType};base64,${blob.dataBase64}`}
            alt={alt || t('chat.mediaPreviewTitle')}
            className={styles.mediaImg}
            loading="lazy"
            onError={() => {
              mediaBlobCache.delete(cacheKey);
              setBlob(null);
              setFailed(true);
            }}
          />
        </button>
      ) : failed ? (
        <div className={styles.mediaFallback} data-testid={`media-failed-${mediaId}`}>
          <IconAlertTriangle size={14} />
          <span>{t('chat.mediaFailed')}</span>
          <button
            type="button"
            className={styles.mediaRetryBtn}
            onClick={() => {
              setFailed(false);
              setInView(true);
              setRetryTick((n) => n + 1);
            }}
            data-testid={`media-retry-${mediaId}`}
          >
            <IconRefresh size={12} />
            <span>{t('common.retry')}</span>
          </button>
        </div>
      ) : (
        <div className={styles.mediaLoading} data-testid={`media-loading-${mediaId}`}>
          <IconImage size={14} />
          <span>{loading ? t('chat.mediaLoading') : t('acp.media.loadImage')}</span>
        </div>
      )}
    </div>
  );
}

type ChatTimelineProps = {
  hostId?: string | null;
  snapshot: AcpSessionSnapshot;
  segments?: readonly TimelineSegment[];
  scrollElementRef?: React.RefObject<HTMLDivElement | null>;
  historyPagination?: AcpHistoryPagination;
  loadingEarlier?: boolean;
  canQuote?: boolean;
  searchQuery?: string;
  searchMatchIndices?: ReadonlySet<number>;
  activeSearchSegmentIndex?: number | null;
  searchScrollToken?: number;
  onLoadEarlier?: () => void;
  onInspectStep: (step: InspectedStep) => void;
  onQuoteMessage?: (text: string) => void;
  onPreviewMedia?: (payload: MediaPreviewPayload) => void;
  onToast?: (message: string) => void;
};

function stepTitle(entry: ProcessRichEntry, directory: string): string {
  if ('kind' in entry && entry.kind === 'tool') {
    const raw = (entry.title || entry.callId || '').trim();
    if (entry.toolKind === 'execute') {
      return cleanCommandTitle(activityCommandTitle(raw)) || raw;
    }
    if (entry.locations?.length) {
      const p = displayPath(directory, entry.locations[0].path);
      if (p && !raw.includes(p)) return raw ? `${raw} · ${p}` : p;
    }
    return raw || entry.toolKind || 'tool';
  }
  if ('kind' in entry && entry.kind === 'message') {
    const snippet = visibleMessageText(entry).trim().split('\n')[0] ?? '';
    return snippet.slice(0, 72) || (entry.role === 'thought' ? 'Thinking' : 'Note');
  }
  if ('kind' in entry && entry.kind === 'subagent') {
    return subagentTitle(entry) || entry.item.title || 'Subagent';
  }
  if ('kind' in entry && entry.kind === 'notice') {
    return entry.text;
  }
  if ('kind' in entry && entry.kind === 'compaction') {
    return entry.status === 'completed' ? 'Context compacted' : 'Compacting context…';
  }
  if ('kind' in entry && entry.kind === 'access') {
    return `${entry.accessKind}: ${displayPath(directory, entry.path)}`;
  }
  if ('kind' in entry && entry.kind === 'elicitation') {
    return entry.message || 'Input requested';
  }
  return 'Step';
}

function ProcessCapsule({
  memoryKey,
  segment,
  directory,
  onInspectStep,
}: {
  memoryKey: string;
  segment: Extract<TimelineSegment, { kind: 'process' }>;
  directory: string;
  onInspectStep: (step: InspectedStep) => void;
}) {
  const { t } = useMobileI18n();
  const [expanded, setExpanded] = useState<boolean>(
    () => expandedCapsulesBySession.get(memoryKey)?.has(segment.id) ?? false,
  );

  // Sync if memoryKey or segment.id changes
  useEffect(() => {
    setExpanded(expandedCapsulesBySession.get(memoryKey)?.has(segment.id) ?? false);
  }, [memoryKey, segment.id]);

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      let set = expandedCapsulesBySession.get(memoryKey);
      if (!set) {
        set = new Set();
        expandedCapsulesBySession.set(memoryKey, set);
      }
      if (next) set.add(segment.id);
      else set.delete(segment.id);
      return next;
    });
  }, [memoryKey, segment.id]);

  const entries = useMemo(() => processRichEntries(segment), [segment]);
  const live = !segment.ended;

  const summaryText = useMemo(() => {
    if (live && segment.activity) {
      switch (segment.activity.kind) {
        case 'running':
          return activityCommandTitle(segment.activity.title) || t('chat.processRunning');
        case 'thinking':
          return t('acp.layer2.thinking');
        case 'replying':
          return t('acp.layer2.replying');
        case 'waiting':
          return t('acp.process.waiting');
        default:
          return t('chat.processRunning');
      }
    }
    const steps = Math.max(1, segment.summary.steps || entries.length);
    if (segment.summary.files > 0) {
      return t('chat.processDoneFiles', { steps, files: segment.summary.files });
    }
    return t('chat.processDone', { steps });
  }, [live, segment.activity, segment.summary, entries.length, t]);

  return (
    <div className={styles.processWrap} data-testid={`process-capsule-${segment.id}`}>
      <button
        type="button"
        className={styles.processLine}
        aria-expanded={expanded}
        onClick={toggleExpanded}
        data-testid={`process-toggle-${segment.id}`}
      >
        <span
          className={`${styles.processIndicator} ${
            live
              ? styles.indicatorLive
              : segment.summary.failed > 0
                ? styles.indicatorFail
                : styles.indicatorDone
          }`}
          aria-hidden="true"
        />
        <span className={styles.processSummary}>{summaryText}</span>
        {segment.summary.failed > 0 && (
          <span className={styles.processFailedBadge}>
            {t('chat.processFailed', { count: segment.summary.failed })}
          </span>
        )}
        <span className={styles.processChevron} aria-hidden="true">
          {expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        </span>
      </button>

      {expanded && (
        <div className={styles.processBody} data-testid={`process-body-${segment.id}`}>
          {entries.map((entry, idx) => {
            const title = stepTitle(entry, directory);
            if ('kind' in entry && entry.kind === 'tool') {
              const failed = entry.status === 'failed';
              const running = entry.status === 'in_progress' || entry.status === 'pending';
              return (
                <button
                  key={entry.id || idx}
                  type="button"
                  className={styles.stepRow}
                  onClick={() => onInspectStep({ kind: 'tool', item: entry })}
                  data-testid={`process-step-${entry.id}`}
                >
                  <span
                    className={`${styles.stepIcon} ${
                      failed ? styles.stepFail : running ? styles.stepLive : styles.stepDone
                    }`}
                  >
                    {failed ? (
                      <IconAlertTriangle size={12} />
                    ) : running ? (
                      <span className={styles.miniPulse} />
                    ) : (
                      <IconCheck size={12} />
                    )}
                  </span>
                  <span className={styles.stepLabel}>{title}</span>
                  <IconChevronRight size={13} className={styles.stepArrow} />
                </button>
              );
            }
            if ('kind' in entry && entry.kind === 'subagent') {
              return (
                <button
                  key={entry.id || idx}
                  type="button"
                  className={styles.stepRow}
                  onClick={() => onInspectStep({ kind: 'subagent', segment: entry })}
                  data-testid={`process-subagent-${entry.id}`}
                >
                  <span className={styles.stepIcon}>
                    <IconSparkles size={12} />
                  </span>
                  <span className={styles.stepLabel}>{title}</span>
                  <IconChevronRight size={13} className={styles.stepArrow} />
                </button>
              );
            }
            if ('kind' in entry && entry.kind === 'message' && entry.role === 'thought') {
              return (
                <button
                  key={entry.id || idx}
                  type="button"
                  className={styles.stepRow}
                  onClick={() => onInspectStep({ kind: 'thought', text: entry.text })}
                >
                  <span className={styles.stepIcon}>
                    <span className={styles.thoughtDot} />
                  </span>
                  <span className={styles.stepLabelMuted}>{title}</span>
                  <IconChevronRight size={13} className={styles.stepArrow} />
                </button>
              );
            }
            return (
              <div key={idx} className={styles.stepStaticRow}>
                <span className={styles.stepLabelMuted}>{title}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SubagentRow({
  segment,
  turnOpen,
  onInspect,
}: {
  segment: SubagentSegment;
  turnOpen: boolean;
  onInspect: (segment: SubagentSegment) => void;
}) {
  const outcome = resolveSubagentOutcome(segment.item, turnOpen);
  const title = subagentTitle(segment) || segment.item.title || 'Subagent';
  return (
    <button
      type="button"
      className={styles.subagentPill}
      onClick={() => onInspect(segment)}
      data-testid={`subagent-row-${segment.id}`}
    >
      <span
        className={`${styles.processIndicator} ${
          outcome === 'running'
            ? styles.indicatorLive
            : outcome === 'failed'
              ? styles.indicatorFail
              : outcome === 'action'
                ? styles.indicatorWarn
                : styles.indicatorDone
        }`}
      />
      <span className={styles.subagentTitle}>{title}</span>
      <IconChevronRight size={14} className={styles.processChevron} />
    </button>
  );
}

export const ChatTimeline = memo(function ChatTimeline({
  hostId = null,
  snapshot,
  segments: providedSegments,
  scrollElementRef,
  historyPagination,
  loadingEarlier = false,
  canQuote = false,
  searchQuery = '',
  searchMatchIndices,
  activeSearchSegmentIndex = null,
  searchScrollToken = 0,
  onLoadEarlier,
  onInspectStep,
  onQuoteMessage,
  onPreviewMedia,
  onToast,
}: ChatTimelineProps) {
  const { t } = useMobileI18n();
  const memoryKey = `${hostId || 'default'}\0${snapshot.id}`;
  const pendingSet = useMemo(() => new Set(snapshot.pending ?? []), [snapshot.pending]);
  const turnOpen =
    snapshot.state === 'running' ||
    snapshot.state === 'starting' ||
    snapshot.state === 'stopping' ||
    snapshot.state === 'waiting_permission';

  const computedSegments = useMemo(
    () => (providedSegments ? null : buildChatSegments(snapshot)),
    [providedSegments, snapshot],
  );
  const segments = providedSegments ?? computedSegments ?? [];

  const mediaByMessageId = useMemo(() => {
    const map = new Map<string, AcpMediaRecord[]>();
    for (const m of snapshot.media ?? []) {
      if (!m.messageId) continue;
      const list = map.get(m.messageId);
      if (list) list.push(m);
      else map.set(m.messageId, [m]);
    }
    return map;
  }, [snapshot.media]);

  const shouldVirtualize = segments.length > VIRTUALIZE_THRESHOLD && Boolean(scrollElementRef);

  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? segments.length : 0,
    getScrollElement: () => scrollElementRef?.current ?? null,
    estimateSize: () => 96,
    overscan: 8,
    gap: 16,
  });

  // Scroll to active search match (both virtualized and non-virtualized)
  useEffect(() => {
    if (activeSearchSegmentIndex == null || activeSearchSegmentIndex < 0) return;
    if (activeSearchSegmentIndex >= segments.length) return;
    if (shouldVirtualize) {
      virtualizer.scrollToIndex(activeSearchSegmentIndex, { align: 'center' });
    } else {
      const container = scrollElementRef?.current;
      const target = container?.querySelector<HTMLElement>(
        `[data-segment-index="${activeSearchSegmentIndex}"]`,
      );
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [activeSearchSegmentIndex, searchScrollToken, shouldVirtualize, segments.length, scrollElementRef, virtualizer]);

  const handleCopy = useCallback(
    async (text: string) => {
      const ok = await copyTextToClipboard(text);
      onToast?.(ok ? t('chat.copied') : t('common.copyFailed'));
    },
    [onToast, t],
  );

  const renderSegment = (seg: TimelineSegment, idx: number) => {
    const isMatch = Boolean(searchQuery.trim() && searchMatchIndices?.has(idx));
    const isActiveMatch = isMatch && activeSearchSegmentIndex === idx;
    const matchClass = isActiveMatch
      ? styles.searchHitActive
      : isMatch
        ? styles.searchHit
        : '';

    let content: React.ReactNode = null;

    if (seg.kind === 'process') {
      content = (
        <ProcessCapsule
          memoryKey={memoryKey}
          segment={seg}
          directory={snapshot.directory}
          onInspectStep={onInspectStep}
        />
      );
    } else if (seg.kind === 'subagent') {
      content = (
        <SubagentRow
          segment={seg}
          turnOpen={turnOpen}
          onInspect={(s) => onInspectStep({ kind: 'subagent', segment: s })}
        />
      );
    } else if (seg.kind === 'subagentGroup') {
      content = (
        <div className={styles.subagentGroup}>
          {seg.subagents.map((sub) => (
            <SubagentRow
              key={sub.id}
              segment={sub}
              turnOpen={turnOpen}
              onInspect={(s) => onInspectStep({ kind: 'subagent', segment: s })}
            />
          ))}
        </div>
      );
    } else if (seg.kind === 'startup') {
      const combined = seg.items
        .map((m) => visibleMessageText(m).trim())
        .filter(Boolean)
        .join('\n\n');
      if (combined) {
        content = (
          <div className={styles.agentTurn}>
            <MarkdownProse text={combined} onToast={onToast} />
          </div>
        );
      }
    } else if (seg.kind === 'toolGroup') {
      content = (
        <div className={styles.processWrap}>
          <button
            type="button"
            className={styles.processLine}
            onClick={() => onInspectStep({ kind: 'tool', item: seg.items[0] })}
          >
            <span className={`${styles.processIndicator} ${styles.indicatorDone}`} />
            <span className={styles.processSummary}>
              {t('chat.processDone', { steps: seg.items.length })}
            </span>
            <IconChevronRight size={14} className={styles.processChevron} />
          </button>
        </div>
      );
    } else if (seg.kind === 'item') {
      const item = seg.item;
      if (item.kind === 'message') {
        const msgMedia = mediaByMessageId.get(item.id) ?? [];
        const imageMedia = msgMedia.filter((m) => m.kind === 'image');
        const fileAttachments = (item.attachments ?? []).filter((a) => a.type === 'file');

        if (item.role === 'user') {
          const text = visibleMessageText(item).trim();
          if (text || imageMedia.length > 0 || fileAttachments.length > 0) {
            content = (
              <div className={styles.userRow} data-testid={`msg-user-${item.id}`}>
                <div className={styles.userCol}>
                  <div className={styles.userBubble}>
                    {imageMedia.length > 0 && (
                      <div className={styles.mediaGrid}>
                        {imageMedia.map((m) => (
                          <LazyMediaImage
                            key={m.id}
                            hostId={hostId}
                            sessionId={snapshot.id}
                            mediaId={m.id}
                            mimeType={m.mimeType}
                            available={m.available}
                            reason={m.reason}
                            onPreview={onPreviewMedia}
                          />
                        ))}
                      </div>
                    )}
                    {fileAttachments.length > 0 && (
                      <div className={styles.attachChips}>
                        {fileAttachments.map((att, aIdx) => (
                          <span key={`${att.name}-${aIdx}`} className={styles.attachChip}>
                            <IconFile size={12} />
                            <span>{att.name}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {text && (
                      <div className={styles.userText}>
                        {renderHighlightedText(text, searchQuery)}
                      </div>
                    )}
                  </div>
                  {text && (
                    <div className={styles.msgActionsUser} data-testid={`msg-actions-${item.id}`}>
                      <button
                        type="button"
                        className={styles.msgActionBtn}
                        onClick={() => void handleCopy(text)}
                        data-testid={`msg-copy-${item.id}`}
                      >
                        <IconCopy size={12} />
                        <span>{t('chat.copyMessage')}</span>
                      </button>
                      {canQuote && onQuoteMessage && (
                        <button
                          type="button"
                          className={styles.msgActionBtn}
                          onClick={() => onQuoteMessage(text)}
                          data-testid={`msg-quote-${item.id}`}
                        >
                          <IconMessage size={12} />
                          <span>{t('chat.quoteToDraft')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          }
        } else if (item.role === 'agent') {
          const text = visibleMessageText(item).trim();
          if (text || imageMedia.length > 0) {
            content = (
              <div className={styles.agentTurn} data-testid={`msg-agent-${item.id}`}>
                {text && <MarkdownProse text={text} onToast={onToast} />}
                {imageMedia.length > 0 && (
                  <div className={styles.mediaGrid}>
                    {imageMedia.map((m) => (
                      <LazyMediaImage
                        key={m.id}
                        hostId={hostId}
                        sessionId={snapshot.id}
                        mediaId={m.id}
                        mimeType={m.mimeType}
                        available={m.available}
                        reason={m.reason}
                        onPreview={onPreviewMedia}
                      />
                    ))}
                  </div>
                )}
                {text && (
                  <div className={styles.msgActionsAgent} data-testid={`msg-actions-${item.id}`}>
                    <button
                      type="button"
                      className={styles.msgActionBtn}
                      onClick={() => void handleCopy(text)}
                      data-testid={`msg-copy-${item.id}`}
                    >
                      <IconCopy size={12} />
                      <span>{t('chat.copyMessage')}</span>
                    </button>
                    {canQuote && onQuoteMessage && (
                      <button
                        type="button"
                        className={styles.msgActionBtn}
                        onClick={() => onQuoteMessage(text)}
                        data-testid={`msg-quote-${item.id}`}
                      >
                        <IconMessage size={12} />
                        <span>{t('chat.quoteToDraft')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          }
        } else if (item.role === 'thought') {
          content = (
            <button
              type="button"
              className={styles.processLine}
              onClick={() => onInspectStep({ kind: 'thought', text: item.text })}
            >
              <span className={`${styles.processIndicator} ${styles.indicatorDone}`} />
              <span className={styles.processSummary}>{t('acp.layer2.thinking')}</span>
              <IconChevronRight size={14} className={styles.processChevron} />
            </button>
          );
        }
      } else if (item.kind === 'tool') {
        if (!item.permission?.requestId || !pendingSet.has(item.permission.requestId)) {
          const failed = item.status === 'failed';
          const running = item.status === 'in_progress' || item.status === 'pending';
          content = (
            <button
              type="button"
              className={styles.processLine}
              onClick={() => onInspectStep({ kind: 'tool', item })}
            >
              <span
                className={`${styles.processIndicator} ${
                  failed ? styles.indicatorFail : running ? styles.indicatorLive : styles.indicatorDone
                }`}
              />
              <span className={styles.processSummary}>
                {stepTitle(item, snapshot.directory)}
              </span>
              <IconChevronRight size={14} className={styles.processChevron} />
            </button>
          );
        }
      } else if (item.kind === 'notice' && item.text.trim()) {
        content = (
          <div
            className={`${styles.noticeLine} ${item.level === 'error' ? styles.noticeError : ''}`}
          >
            {item.text}
          </div>
        );
      }
    }

    if (!content) return null;

    return (
      <div
        className={`${styles.segmentSlot} ${matchClass}`}
        data-segment-index={idx}
        data-search-match={isMatch ? 'true' : undefined}
        data-search-active={isActiveMatch ? 'true' : undefined}
      >
        {content}
      </div>
    );
  };

  return (
    <div
      className={styles.timeline}
      data-testid="chat-timeline"
      data-virtualized={shouldVirtualize ? 'true' : 'false'}
    >
      {historyPagination?.hasMoreHistory && onLoadEarlier && (
        <div className={styles.earlierWrap}>
          <button
            type="button"
            className={styles.earlierBtn}
            disabled={loadingEarlier}
            onClick={onLoadEarlier}
            data-testid="chat-load-earlier-btn"
          >
            {loadingEarlier ? t('common.loading') : t('chat.loadEarlier')}
          </button>
        </div>
      )}

      {shouldVirtualize ? (
        <div
          className={styles.virtualCanvas}
          style={{ height: `${virtualizer.getTotalSize()}px` }}
        >
          {virtualizer.getVirtualItems().map((vItem) => {
            const seg = segments[vItem.index];
            const key = seg ? ('id' in seg ? seg.id : seg.kind === 'item' ? seg.item.id : `seg-${vItem.index}`) : `seg-${vItem.index}`;
            return (
              <div
                key={key}
                data-index={vItem.index}
                ref={virtualizer.measureElement}
                className={styles.virtualRow}
                style={{ transform: `translateY(${vItem.start}px)` }}
              >
                {seg ? renderSegment(seg, vItem.index) : null}
              </div>
            );
          })}
        </div>
      ) : (
        segments.map((seg, idx) => {
          const key = 'id' in seg ? seg.id : seg.kind === 'item' ? seg.item.id : `seg-${idx}`;
          const rendered = renderSegment(seg, idx);
          if (!rendered) return <Fragment key={key} />;
          return <Fragment key={key}>{rendered}</Fragment>;
        })
      )}
    </div>
  );
});

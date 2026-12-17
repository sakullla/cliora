import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { buildNumberedDiffRows } from '@cliora/lib/textDiff';
import {
  activityCommandTitle,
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
import {
  buildSegments,
  isAutoApprovalCode,
  locateTimelineAnchor,
  parseAutoApprovalNotice,
  segmentOptions,
  type ProcessActivity,
  type ProcessItem,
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
import { useMobileI18n, type MobileMessageKey } from '../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import { computeDiffLineNumberDigits, type CapabilitySet } from '../models/companionModels';
import type { AcpCancelWorkItemKind } from '../types/companion';
import { copyTextToClipboard } from './clipboard';
import {
  IconAlertTriangle,
  IconBranch,
  IconCheck,
  IconClip,
  IconCopy,
  IconEdit,
  IconImage,
  IconLayers,
  IconRefresh,
  IconSparkles,
  IconTerminal,
  IconVolume,
  IconX,
} from './Icons';
import { MarkdownContent } from './MarkdownContent';

const LONG_MESSAGE_LINE_THRESHOLD = 12;
const HISTORY_PAGE_SIZE = 80;

export type AcpTimelineCardsProps = {
  snapshot: AcpSessionSnapshot;
  capabilities: CapabilitySet;
  canFork: boolean;
  busyAction: string | null;
  jumpItemId: string | null;
  activeSearchItemId?: string | null;
  searchMatchedItemIds?: ReadonlySet<string>;
  forceExpandedSegments?: ReadonlySet<string>;
  forceExpandedItems?: ReadonlySet<string>;
  onCancelWorkItem: (
    kind: AcpCancelWorkItemKind,
    target: string,
    subagent?: string | null,
  ) => void;
  onKillTerminal: (terminalId: string) => void;
  onForkAtMessage: (message: AcpMessage) => void;
  onEditResendMessage: (message: AcpMessage) => void;
  onRegenerate: (target: AcpRegenerateTarget) => void;
  onToast: (message: string) => void;
};

type InlineDiffBlockProps = {
  path: string;
  change: string;
  oldText: string | null;
  newText: string;
  isBinary?: boolean;
  truncated?: boolean;
  testId: string;
};

function InlineDiffBlock({
  path,
  change,
  oldText,
  newText,
  isBinary,
  truncated,
  testId,
}: InlineDiffBlockProps) {
  const { t } = useMobileI18n();
  const [expanded, setExpanded] = useState(false);

  const rows = useMemo(() => {
    if (!expanded || isBinary) return [];
    return buildNumberedDiffRows(oldText ?? '', newText ?? '', { context: 3 }).rows;
  }, [expanded, isBinary, oldText, newText]);

  const lnDigits = useMemo(() => computeDiffLineNumberDigits(rows), [rows]);

  return (
    <div className="inline-diff-box" data-testid={testId}>
      <div className="inline-diff-box__head">
        <span className="pill pill--accent">{change}</span>
        <span className="mono-wrap inline-diff-box__path">{path}</span>
        {truncated && <span className="pill pill--warning">{t('acp.truncated')}</span>}
        {isBinary ? (
          <span className="meta-text">{t('acp.tool.diffBinary')}</span>
        ) : (
          <button
            type="button"
            className="btn btn--xs btn--ghost inline-diff-box__toggle"
            onClick={() => setExpanded((prev) => !prev)}
            data-testid={`${testId}-toggle`}
          >
            {expanded ? t('acp.tool.diffCollapse') : t('acp.tool.diffExpand')}
          </button>
        )}
      </div>

      {expanded && !isBinary && rows.length > 0 && (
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
                <span className="diff-row__code">{row.text}</span>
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
      const resolvedMime = res.mime_type || mimeType || (kind === 'image' ? 'image/png' : 'audio/mpeg');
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
          <span className="meta-text">{t('acp.media.failed', { reason: errorMsg || 'error' })}</span>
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
  activeSearchItemId = null,
  searchMatchedItemIds,
  forceExpandedSegments,
  forceExpandedItems,
  onCancelWorkItem,
  onKillTerminal,
  onForkAtMessage,
  onEditResendMessage,
  onRegenerate,
  onToast,
}: AcpTimelineCardsProps) {
  const { t } = useMobileI18n();
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [expandedSegments, setExpandedSegments] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);

  const segments = useMemo(
    () => buildSegments(snapshot.timeline ?? [], segmentOptions(snapshot)),
    [snapshot.timeline, snapshot.state, snapshot.pending],
  );
  const [historyStart, setHistoryStart] = useState(() => Math.max(0, segments.length - HISTORY_PAGE_SIZE));
  const firstVisible = Math.min(historyStart, Math.max(0, segments.length - HISTORY_PAGE_SIZE));
  const prependAnchor = useRef<{ element: Element; top: number } | null>(null);
  useLayoutEffect(() => {
    const anchor = prependAnchor.current;
    prependAnchor.current = null;
    if (!anchor?.element.isConnected) return;
    const container = anchor.element.closest('.session-scroll');
    if (container) container.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top;
  }, [firstVisible]);

  useLayoutEffect(() => {
    if (!jumpItemId || !firstVisible) return;
    const { index } = locateTimelineAnchor(segments, { key: jumpItemId, itemId: jumpItemId });
    if (index >= 0 && index < firstVisible) setHistoryStart(Math.max(0, index - 1));
  }, [jumpItemId, segments, firstVisible]);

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

  const renderToolCard = (item: AcpToolCall) => {
    const defaultOpen = item.status === 'failed';
    const forcedOpen = Boolean(forceExpandedItems?.has(item.id));
    const isOpen = forcedOpen || (item.id in expandedItems ? expandedItems[item.id] : defaultOpen);
    const isActive = item.status === 'pending' || item.status === 'in_progress';
    const canCancelTool =
      capabilities.canWriteSession && isActive && (item.capabilities ?? []).includes('cancel');

    return (
      <div
        key={item.id}
        className={`tool-capsule ${item.status === 'failed' ? 'tool-capsule--failed' : ''}${itemSearchClass(item.id)}`}
        data-testid={`tool-step-${item.id}`}
        data-item-id={item.id}
      >
        <div className="tool-capsule__header-wrap">
          <button
            type="button"
            className="tool-capsule__header"
            onClick={() => toggleItem(item.id, defaultOpen)}
            aria-expanded={isOpen}
            data-testid={`tool-toggle-${item.id}`}
          >
            <span className="pill pill--neutral">{item.toolKind}</span>
            <span className="tool-capsule__title">{item.title || item.callId}</span>
            <span
              className={`pill ${
                item.status === 'failed'
                  ? 'pill--danger'
                  : item.status === 'completed'
                    ? 'pill--ok'
                    : item.status === 'cancelled' || item.status === 'paused'
                      ? 'pill--neutral'
                      : 'pill--warning'
              }`}
            >
              {item.status}
            </span>
            <span className="tool-capsule__chev">{isOpen ? '▾' : '▸'}</span>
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
          <div className="tool-capsule__body" data-testid={`tool-body-${item.id}`}>
            {item.rawInput && <pre className="code-box">{item.rawInput}</pre>}
            {item.output?.text && (
              <pre className={`code-box ${item.output.error ? 'code-box--error' : ''}`}>
                {item.output.text}
              </pre>
            )}
            {(item.content ?? []).map((block, i) => {
              if (block.type === 'text') {
                return (
                  <pre key={i} className="code-box">
                    {block.text}
                  </pre>
                );
              }
              if (block.type === 'diff') {
                return (
                  <InlineDiffBlock
                    key={i}
                    path={block.path}
                    change={block.change}
                    oldText={block.oldText}
                    newText={block.newText}
                    isBinary={block.isBinary}
                    truncated={block.truncated}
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
                        <IconTerminal size={12} /> $ {term.command || term.terminalId}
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
                    {cleanOut && <pre className="code-box terminal-inline-card__out">{cleanOut}</pre>}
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
    const rawText = visibleMessageText(item);
    const lines = rawText.split('\n');
    const isLong = lines.length > LONG_MESSAGE_LINE_THRESHOLD || rawText.length > 700;
    const forcedOpen = Boolean(forceExpandedItems?.has(item.id));
    const isExpanded = forcedOpen || Boolean(expandedItems[item.id]);
    const shouldCollapse = (isThought || isLong) && !isExpanded;
    const visibleText = shouldCollapse
      ? isThought
        ? lines.slice(0, 2).join('\n')
        : `${lines.slice(0, 6).join('\n')}…`
      : rawText;

    const showForkActions =
      !compact &&
      canFork &&
      capabilities.canWriteSession &&
      acpCanForkAt(item);
    const showCopy = !isThought && rawText.trim().length > 0;
    const isCopied = copiedId === item.id;

    return (
      <article
        key={item.id}
        className={`msg-bubble msg-bubble--${item.role} ${compact ? 'msg-bubble--compact' : ''}${itemSearchClass(item.id)}`}
        data-testid={`acp-msg-${item.id}`}
        data-item-id={item.id}
      >
        <div className="msg-bubble__meta">
          <div className="msg-bubble__meta-left">
            <span>{t(`acp.role.${item.role}` as MobileMessageKey)}</span>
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
          <div className="msg-bubble__text">{visibleText}</div>
        ) : (
          <MarkdownContent text={visibleText} onToast={onToast} />
        )}

        {item.attachments && item.attachments.length > 0 && (
          <div className="attach-chip-row">
            {item.attachments.map((att, idx) => (
              <span key={idx} className="pill pill--neutral">
                <IconClip size={12} /> {att.name}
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
          <span className="audit-notice-row__text">{parsed.compact || item.text}</span>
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
        {item.text}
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
          <span>{isOpen ? '▾' : '▸'}</span>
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
                    <span>{entry.content}</span>
                  </li>
                ))}
              </ul>
            )}
            {item.markdown && <MarkdownContent text={item.markdown} onToast={onToast} />}
          </>
        )}
      </div>
    );
  };

  const renderCompactionCard = (item: AcpCompaction) => {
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
        className={`compaction-card${itemSearchClass(item.id)}`}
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
            <MarkdownContent text={item.summary} onToast={onToast} />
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
    // Pending access items live in the Sticky Layer-1 Action Dock.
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
        <div className="mono-wrap">{item.path}</div>
        {item.detail && <div className="meta-text mono-wrap">{item.detail}</div>}
        {item.diff && (
          <InlineDiffBlock
            path={item.diff.path}
            change="modify"
            oldText={item.diff.oldText}
            newText={item.diff.newText}
            truncated={item.diff.truncated}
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
        {item.message && <div className="body-text">{item.message}</div>}
        {item.url && (
          <div className="meta-text mono-wrap">
            {item.site ? `${item.site} · ` : ''}
            {item.url}
          </div>
        )}
      </div>
    );
  };

  const renderSubagentSegment = (
    item: AcpSubagent,
    children: readonly AcpTimelineItem[],
    segmentId: string,
  ) => {
    const summaryView = subagentSummaryView(item.summary);
    const forcedOpen = Boolean(forceExpandedSegments?.has(segmentId));
    const defaultOpen = item.state === 'running' || summaryView.status === 'failed';
    const isOpen =
      forcedOpen || (segmentId in expandedSegments ? expandedSegments[segmentId] : defaultOpen);
    const canCancel =
      capabilities.canWriteSession &&
      item.state === 'running' &&
      (item.capabilities ?? []).includes('cancel');
    const tone =
      summaryView.status === 'failed'
        ? 'pill--danger'
        : item.state === 'running'
          ? 'pill--warning'
          : item.state === 'requires_action'
            ? 'pill--info'
            : 'pill--ok';

    return (
      <div
        key={segmentId}
        className={`subagent-card${itemSearchClass(item.id)}`}
        data-testid={`acp-subagent-${item.id}`}
        data-item-id={item.id}
      >
        <div className="subagent-card__head">
          <button
            type="button"
            className="subagent-card__toggle"
            onClick={() => toggleSegment(segmentId, defaultOpen)}
            aria-expanded={isOpen}
            data-testid={`subagent-toggle-${item.id}`}
          >
            <span className="pill pill--info">
              <IconLayers size={11} />
              <span>{t('acp.subagent.title')}</span>
            </span>
            <span className="subagent-card__title">{item.title || item.sessionId}</span>
            <span className={`pill ${tone}`}>{item.state || summaryView.status || 'idle'}</span>
            <span className="tool-capsule__chev">{isOpen ? '▾' : '▸'}</span>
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

        {(item.description || summaryView.text) && (
          <div className="subagent-card__summary meta-text">
            {summaryView.text || item.description}
          </div>
        )}

        {isOpen && children.length > 0 && (
          <div className="subagent-card__children" data-testid={`subagent-children-${item.id}`}>
            {children.map((child) => renderStandaloneItem(child, true))}
          </div>
        )}

        {!isOpen && children.length > 0 && (
          <div className="meta-text subagent-card__count">
            {t('acp.subagent.steps', { count: children.length })}
          </div>
        )}
      </div>
    );
  };

  const renderProcessItem = (item: ProcessItem) => {
    if (item.kind === 'tool') return renderToolCard(item);
    if (item.kind === 'message') return renderMessageCard(item, true);
    return renderNotice(item);
  };

  const renderStandaloneItem = (item: AcpTimelineItem, compact = false) => {
    switch (item.kind) {
      case 'message':
        return renderMessageCard(item, compact);
      case 'tool':
        return renderToolCard(item);
      case 'notice':
        return renderNotice(item);
      case 'plan':
        return renderPlanCard(item);
      case 'compaction':
        return renderCompactionCard(item);
      case 'turn':
        return renderTurnDivider(item);
      case 'access':
        return renderDecidedAccess(item);
      case 'elicitation':
        return renderDecidedElicitation(item);
      case 'subagent':
        return renderSubagentSegment(item, [], item.id);
    }
  };

  const renderSegment = (segment: TimelineSegment) => {
    switch (segment.kind) {
      case 'item':
        return renderStandaloneItem(segment.item);

      case 'subagent':
        return renderSubagentSegment(segment.item, segment.children, segment.id);

      case 'startup': {
        const forcedOpen = Boolean(forceExpandedSegments?.has(segment.id));
        const isOpen = forcedOpen || Boolean(expandedSegments[segment.id]);
        return (
          <div key={segment.id} className="process-pill-card" data-testid={`acp-startup-${segment.id}`}>
            <button
              type="button"
              className="process-pill-card__head"
              onClick={() => toggleSegment(segment.id, false)}
              aria-expanded={isOpen}
            >
              <span className="pill pill--neutral">
                {t('acp.startup.title', { count: segment.items.length })}
              </span>
              <span className="tool-capsule__chev">{isOpen ? '▾' : '▸'}</span>
            </button>
            {isOpen && (
              <div className="process-pill-card__body">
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
          <div key={segment.id} className="process-pill-card" data-testid={`acp-tool-group-${segment.id}`}>
            <button
              type="button"
              className="process-pill-card__head"
              onClick={() => toggleSegment(segment.id, false)}
              aria-expanded={isOpen}
              data-testid={`tool-group-toggle-${segment.id}`}
            >
              <span className="process-pill-card__summary">
                {t('acp.toolGroup.title', { count: segment.items.length })}
              </span>
              <span className="process-pill-card__kinds">
                {segment.kindCounts.map((kc) => (
                  <span key={kc.kind} className="pill pill--neutral">
                    {toolKindLabel(kc.kind)} ×{kc.count}
                  </span>
                ))}
              </span>
              <span className="tool-capsule__chev">{isOpen ? '▾' : '▸'}</span>
            </button>
            {isOpen && (
              <div className="process-pill-card__body">
                {segment.items.map((tool) => renderToolCard(tool))}
              </div>
            )}
          </div>
        );
      }

      case 'process': {
        const hasFailures = segment.summary.failed > 0;
        const defaultOpen = !segment.ended || segment.interrupted || hasFailures;
        const forcedOpen = Boolean(forceExpandedSegments?.has(segment.id));
        const isOpen =
          forcedOpen ||
          (segment.id in expandedSegments ? expandedSegments[segment.id] : defaultOpen);
        const stepCount = Math.max(segment.summary.steps, segment.items.length);

        return (
          <div
            key={segment.id}
            className={`process-pill-card ${hasFailures ? 'process-pill-card--failed' : ''} ${
              !segment.ended ? 'process-pill-card--running' : ''
            }`}
            data-testid={`acp-process-${segment.id}`}
            data-ended={segment.ended ? 'true' : 'false'}
          >
            <button
              type="button"
              className="process-pill-card__head"
              onClick={() => toggleSegment(segment.id, defaultOpen)}
              aria-expanded={isOpen}
              data-testid={`process-toggle-${segment.id}`}
            >
              <span className="process-pill-card__lead">
                {!segment.ended ? (
                  <span className="process-pulse-dot" aria-hidden="true" />
                ) : hasFailures ? (
                  <IconAlertTriangle size={13} className="process-icon--danger" />
                ) : (
                  <IconSparkles size={13} className="process-icon--muted" />
                )}
                <span className="process-pill-card__summary">
                  {!segment.ended
                    ? renderActivityLabel(segment.activity)
                    : t('acp.process.summary', { steps: stepCount })}
                </span>
              </span>

              <span className="process-pill-card__badges">
                {segment.summary.kinds.slice(0, 3).map((kc) => (
                  <span key={kc.kind} className="pill pill--neutral">
                    {toolKindLabel(kc.kind)} {kc.count}
                  </span>
                ))}
                {segment.summary.files > 0 && (
                  <span className="pill pill--accent">
                    {t('acp.process.filesBadge', { count: segment.summary.files })}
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
              </span>

              <span className="tool-capsule__chev">{isOpen ? '▾' : '▸'}</span>
            </button>

            {isOpen && (
              <div className="process-pill-card__body" data-testid={`process-body-${segment.id}`}>
                {segment.items.map((entry) => renderProcessItem(entry))}
              </div>
            )}
          </div>
        );
      }
    }
  };

  return (
    <>
      {firstVisible > 0 && (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          data-testid="acp-load-earlier"
          onClick={(event) => {
            const element = event.currentTarget.nextElementSibling;
            if (element) prependAnchor.current = { element, top: element.getBoundingClientRect().top };
            setHistoryStart(Math.max(0, firstVisible - HISTORY_PAGE_SIZE));
          }}
        >
          {t('acp.loadEarlier')}
        </button>
      )}
      {segments.slice(firstVisible).map(renderSegment)}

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

import { memo, useMemo, useState } from 'react';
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
import type { AcpSessionSnapshot, AcpToolCall } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import type { AcpHistoryPagination } from '../lib/mobileSessionStore';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconSparkles,
} from './Icons';
import { MarkdownProse } from './MarkdownProse';
import styles from './ChatTimeline.module.css';

export type InspectedStep =
  | { kind: 'tool'; item: AcpToolCall }
  | { kind: 'thought'; text: string }
  | { kind: 'subagent'; segment: SubagentSegment };

type ChatTimelineProps = {
  snapshot: AcpSessionSnapshot;
  historyPagination?: AcpHistoryPagination;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => void;
  onInspectStep: (step: InspectedStep) => void;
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
  segment,
  directory,
  onInspectStep,
}: {
  segment: Extract<TimelineSegment, { kind: 'process' }>;
  directory: string;
  onInspectStep: (step: InspectedStep) => void;
}) {
  const { t } = useMobileI18n();
  const [expanded, setExpanded] = useState(false);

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
        onClick={() => setExpanded((v) => !v)}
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
  snapshot,
  historyPagination,
  loadingEarlier = false,
  onLoadEarlier,
  onInspectStep,
  onToast,
}: ChatTimelineProps) {
  const { t } = useMobileI18n();
  const pendingSet = useMemo(() => new Set(snapshot.pending ?? []), [snapshot.pending]);
  const turnOpen =
    snapshot.state === 'running' ||
    snapshot.state === 'starting' ||
    snapshot.state === 'stopping' ||
    snapshot.state === 'waiting_permission';

  const segments = useMemo(
    () =>
      buildSegments(snapshot.timeline ?? [], {
        ...segmentOptions(snapshot),
        unifiedProcess: true,
        foldCompletedSubagents: true,
      }),
    [snapshot],
  );

  return (
    <div className={styles.timeline} data-testid="chat-timeline">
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

      {segments.map((seg, idx) => {
        if (seg.kind === 'process') {
          return (
            <ProcessCapsule
              key={seg.id}
              segment={seg}
              directory={snapshot.directory}
              onInspectStep={onInspectStep}
            />
          );
        }

        if (seg.kind === 'subagent') {
          return (
            <SubagentRow
              key={seg.id}
              segment={seg}
              turnOpen={turnOpen}
              onInspect={(s) => onInspectStep({ kind: 'subagent', segment: s })}
            />
          );
        }

        if (seg.kind === 'subagentGroup') {
          return (
            <div key={seg.id} className={styles.subagentGroup}>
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
        }

        if (seg.kind === 'startup') {
          const combined = seg.items
            .map((m) => visibleMessageText(m).trim())
            .filter(Boolean)
            .join('\n\n');
          if (!combined) return null;
          return (
            <div key={seg.id} className={styles.agentTurn}>
              <MarkdownProse text={combined} onToast={onToast} />
            </div>
          );
        }

        if (seg.kind === 'toolGroup') {
          return (
            <div key={seg.id} className={styles.processWrap}>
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
        }

        if (seg.kind === 'item') {
          const item = seg.item;
          if (item.kind === 'message') {
            if (item.role === 'user') {
              const text = visibleMessageText(item).trim();
              if (!text) return null;
              return (
                <div key={item.id} className={styles.userRow} data-testid={`msg-user-${item.id}`}>
                  <div className={styles.userBubble}>{text}</div>
                </div>
              );
            }
            if (item.role === 'agent') {
              const text = visibleMessageText(item).trim();
              if (!text) return null;
              return (
                <div key={item.id} className={styles.agentTurn} data-testid={`msg-agent-${item.id}`}>
                  <MarkdownProse text={text} onToast={onToast} />
                </div>
              );
            }
            if (item.role === 'thought') {
              return (
                <button
                  key={item.id}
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
            return null;
          }

          // Pending tool / access / elicitation cards are handled directly in ApprovalDock,
          // so only show quiet inline markers for completed standalone tools or errors.
          if (item.kind === 'tool') {
            if (item.permission?.requestId && pendingSet.has(item.permission.requestId)) {
              return null;
            }
            const failed = item.status === 'failed';
            const running = item.status === 'in_progress' || item.status === 'pending';
            return (
              <button
                key={item.id}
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

          if (item.kind === 'notice' && item.text.trim()) {
            return (
              <div
                key={item.id}
                className={`${styles.noticeLine} ${item.level === 'error' ? styles.noticeError : ''}`}
              >
                {item.text}
              </div>
            );
          }
        }

        return <span key={`empty-${idx}`} />;
      })}
    </div>
  );
});

import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot, AcpSubagentHistory, AcpTimelineItem } from '../../../types/acp';
import type { AccessAnswer } from './AcpAccessCard';
import type { ElicitationAction } from './AcpElicitationForm';
import { AcpStep } from './AcpStep';
import { AcpSubagentInspector } from './AcpSubagentInspector';
import type { AcpTimelineRowState } from './acpRenderCache';
import { streamingMessageId } from '../acpSession';
import type { ChangedFileEntry } from './changedFilesModel';
import { buildSegments, flattenSubagentSegments, processRichEntries, segmentOptions, type ProcessRichEntry, type SubagentSegment } from './timelineModel';
import styles from './AcpInspector.module.css';

export type AcpStepsInspectorProps = {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  selectedProcessId?: string | null;
  selectedSubagentId?: string | null;
  onSelectProcess?: (processId: string | null) => void;
  onSelectSubagent?: (sessionId: string | null) => void;
  onCloseSubagent?: () => void;
  onLocateItem: (itemId: string) => void;
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  busyKey?: string;
  dockedAskUser?: boolean;
  dockedApprovals?: boolean;
  onFocusActionDock?: (requestId: string) => void;
  onAnswer?: (requestId: string, optionId: string | null) => void;
  onAnswerAccess?: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal?: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<void>;
  onRespondElicitation?: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
};

const EMPTY_TERMINALS: AcpSessionSnapshot['terminals'] = [];

/**
 * Right-drawer Steps & Subagents detail view.
 * Inspects a turn's folded steps (thinking, tool calls, terminal outputs) and subagent
 * trajectories cleanly inside the per-pane drawer without cluttering the conversation stream.
 */
export const AcpStepsInspector = memo(function AcpStepsInspector({
  snapshot,
  toolName,
  selectedProcessId = null,
  selectedSubagentId = null,
  onSelectProcess,
  onSelectSubagent,
  onCloseSubagent,
  onLocateItem,
  onOpenDiff,
  busyKey = '',
  dockedAskUser = false,
  dockedApprovals = false,
  onFocusActionDock,
  onAnswer,
  onAnswerAccess,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenExternal,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLoadSubagentHistory,
}: AcpStepsInspectorProps) {
  const { t } = useTranslation();
  const [activeSubMode, setActiveSubMode] = useState<'steps' | 'subagents'>(selectedSubagentId ? 'subagents' : 'steps');

  const segments = useMemo(
    () => buildSegments(snapshot.timeline ?? [], { ...segmentOptions(snapshot), unifiedProcess: true, foldCompletedSubagents: true }),
    [snapshot],
  );

  const processSegments = useMemo(
    () => segments.filter((seg): seg is Extract<typeof seg, { kind: 'process' }> => seg.kind === 'process'),
    [segments],
  );

  const subagentSegments = useMemo<SubagentSegment[]>(
    () => flattenSubagentSegments(segments),
    [segments],
  );

  // If a subagent is explicitly selected, show subagent deep view; otherwise follow mode.
  const showingSubagents = Boolean(selectedSubagentId) || (activeSubMode === 'subagents' && subagentSegments.length > 0);

  const rowSnapshot = useMemo<AcpTimelineRowState>(() => ({
    id: snapshot.id,
    state: snapshot.state,
    pending: snapshot.pending,
    terminals: snapshot.terminals ?? EMPTY_TERMINALS,
    omittedTerminalIds: snapshot.omittedTerminalIds,
    directory: snapshot.directory,
    media: snapshot.media,
  }), [snapshot]);

  const streamingId = snapshot.state === 'running' || snapshot.state === 'stopping'
    ? streamingMessageId(snapshot)
    : null;

  const activeProcess = useMemo(() => {
    if (!processSegments.length) return null;
    if (selectedProcessId) {
      const found = processSegments.find((seg) => seg.id === selectedProcessId);
      if (found) return found;
    }
    return processSegments[processSegments.length - 1];
  }, [processSegments, selectedProcessId]);

  const activeEntries = useMemo<readonly ProcessRichEntry[]>(() => {
    if (!activeProcess) {
      // Fallback: collect standalone tools/thoughts if no process segment grouped them.
      return (snapshot.timeline ?? []).filter(
        (item): item is Extract<AcpTimelineItem, { kind: 'tool' | 'message' }> => (
          item.kind === 'tool' || (item.kind === 'message' && item.role === 'thought')
        ),
      );
    }
    return processRichEntries(activeProcess);
  }, [activeProcess, snapshot.timeline]);

  if (showingSubagents && subagentSegments.length > 0) {
    return (
      <div className={styles.stepsInspectorWrap} data-acp-steps-inspector="subagents">
        {processSegments.length > 0 && (
          <div className={styles.stepsSubNav}>
            <button
              type="button"
              className={styles.stepsSubNavBtn}
              onClick={() => {
                onSelectSubagent?.(null);
                setActiveSubMode('steps');
              }}
            >
              <Icon name="chevronLeft" size={12} />
              <span>{t('sessions.acpInspectorStepsAll')}</span>
            </button>
          </div>
        )}
        <AcpSubagentInspector
          subagents={subagentSegments}
          selectedSessionId={selectedSubagentId}
          onSelectSubagent={(sid) => onSelectSubagent?.(sid)}
          onCloseSubagent={() => {
            onSelectSubagent?.(null);
            setActiveSubMode('steps');
            onCloseSubagent?.();
          }}
          snapshot={rowSnapshot}
          toolName={toolName}
          streamingId={streamingId}
          busyKey={busyKey}
          onAnswer={onAnswer ?? (() => {})}
          onAnswerAccess={onAnswerAccess ?? (() => {})}
          onKillTerminal={onKillTerminal ?? (async () => {})}
          onCancelWorkItem={onCancelWorkItem}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          onRespondElicitation={onRespondElicitation ?? (async () => {})}
          onRespondUrlElicitation={onRespondUrlElicitation}
          onOpenUrlElicitation={onOpenUrlElicitation}
          onLoadSubagentHistory={onLoadSubagentHistory}
          onOpenDiff={onOpenDiff}
          dockedAskUser={dockedAskUser}
          dockedApprovals={dockedApprovals}
          onFocusActionDock={onFocusActionDock}
        />
      </div>
    );
  }

  return (
    <div className={styles.stepsInspectorWrap} data-acp-steps-inspector="steps">
      {(processSegments.length > 1 || subagentSegments.length > 0) && (
        <div className={styles.stepsToolbar}>
          {processSegments.length > 1 && (
            <div className={styles.stepsTurnPills} role="tablist" aria-label={t('sessions.acpInspectorStepsTab')}>
              {processSegments.map((seg, index) => {
                const selected = seg.id === activeProcess?.id;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={styles.stepsTurnPill}
                    data-active={selected || undefined}
                    onClick={() => onSelectProcess?.(seg.id)}
                  >
                    <span>#{index + 1}</span>
                    <em>{seg.summary.steps}</em>
                  </button>
                );
              })}
            </div>
          )}
          {subagentSegments.length > 0 && (
            <button
              type="button"
              className={styles.stepsSubagentJump}
              data-acp-steps-subagents-btn=""
              onClick={() => {
                setActiveSubMode('subagents');
                onSelectSubagent?.(subagentSegments[0].item.sessionId);
              }}
            >
              <Icon name="branch" size={12} />
              <span>{t('sessions.acpSubagentTab')} ({subagentSegments.length})</span>
            </button>
          )}
        </div>
      )}

      <div className={styles.stepsList} data-acp-steps-list="">
        {activeEntries.length === 0 ? (
          <div className={styles.emptyState} data-acp-steps-empty="">
            <Icon name="sliders" size={18} />
            <p>{t('sessions.acpInspectorStepsEmpty')}</p>
          </div>
        ) : (
          activeEntries.map((entry) => {
            if (entry.kind === 'subagent') {
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={styles.stepsSubagentRow}
                  data-acp-steps-subagent-row={entry.item.sessionId}
                  onClick={() => {
                    setActiveSubMode('subagents');
                    onSelectSubagent?.(entry.item.sessionId);
                  }}
                >
                  <Icon name="branch" size={13} />
                  <span className={styles.stepsSubagentTitle}>{entry.item.title || entry.item.sessionId}</span>
                  <span className={styles.stepsSubagentMeta}>{entry.item.state ?? 'completed'}</span>
                  <Icon name="chevronRight" size={12} />
                </button>
              );
            }
            if (entry.kind === 'tool' || (entry.kind === 'message' && entry.role === 'thought')) {
              return (
                <div key={entry.id} className={styles.stepsItemCard}>
                  <AcpStep
                    item={entry}
                    snapshot={rowSnapshot}
                    latest={!activeProcess?.ended}
                    ended={Boolean(activeProcess?.ended)}
                    streaming={entry.id === streamingId}
                    onKillTerminal={onKillTerminal ?? (async () => {})}
                    onCancelWorkItem={onCancelWorkItem}
                    onOpenPath={onOpenPath}
                    forceOpen={entry.kind === 'tool' && entry.status === 'failed'}
                  />
                  <button
                    type="button"
                    className={styles.stepsLocateBtn}
                    title={t('sessions.acpDiffDrawerLocate')}
                    aria-label={t('sessions.acpDiffDrawerLocate')}
                    onClick={() => onLocateItem(entry.id)}
                  >
                    <Icon name="arrowUpRight" size={11} />
                  </button>
                </div>
              );
            }
            return null;
          })
        )}
      </div>
    </div>
  );
});

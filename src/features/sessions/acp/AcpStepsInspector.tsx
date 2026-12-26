import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { Button, IconButton } from '../../../components/ui';
import type { AcpSessionSnapshot, AcpSubagentHistory, AcpTimelineItem } from '../../../types/acp';
import type { AccessAnswer } from './AcpAccessCard';
import type { ElicitationAction } from './AcpElicitationForm';
import { AcpStep } from './AcpStep';
import { AcpSubagentInspector } from './AcpSubagentInspector';
import type { AcpTimelineRowState } from './acpRenderCache';
import { streamingMessageId } from '../acpSession';
import type { ChangedFileEntry } from './changedFilesModel';
import { buildStepTurns, shownStepTurn, type StepTurn } from './stepTurnsModel';
import { buildSegments, flattenSubagentSegments, processRichEntries, segmentOptions, type ProcessRichEntry, type SubagentSegment } from './timelineModel';
import { extractTurnPrompts } from './turnOutlineModel';
import { subagentOutcomeLabelKey, visibleControls } from './acpView';
import { subagentTitle, subagentTreeOutcome } from './subagentGroupModel';
import acpStyles from './acp.module.css';
import styles from './AcpInspector.module.css';

export type AcpStepsInspectorProps = {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  /** A process of the turn to show; null follows the latest turn. */
  selectedProcessId?: string | null;
  selectedSubagentId?: string | null;
  onSelectProcess?: (processId: string | null) => void;
  onSelectSubagent?: (sessionId: string | null) => void;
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

  // The chosen subagent alone decides the view, so "details" in the conversation always leads to steps.
  const showingSubagents = Boolean(selectedSubagentId) && subagentSegments.length > 0;
  const pending = useMemo(() => new Set(snapshot.pending), [snapshot.pending]);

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

  const turns = useMemo(() => buildStepTurns(processSegments, extractTurnPrompts(snapshot.timeline ?? [])), [processSegments, snapshot.timeline]);
  const turn = shownStepTurn(turns, selectedProcessId);
  const latest = turns[turns.length - 1] ?? null;
  const viewingOlder = turn !== latest;
  const listRef = useRef<HTMLDivElement | null>(null);

  // A turn split in several parts opens at the part that was asked for.
  useLayoutEffect(() => {
    if (showingSubagents || !selectedProcessId || !turn || turn.segments[0]?.id === selectedProcessId) return;
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-acp-steps-part="${CSS.escape(selectedProcessId)}"]`);
    if (list && row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    // Only a new choice moves the list, not the output that arrives afterwards.
  }, [selectedProcessId, showingSubagents]);

  // Choosing the latest turn is the same as following it.
  const chosenIsLatest = !!selectedProcessId && turn !== null && !viewingOlder;
  useEffect(() => {
    if (chosenIsLatest) onSelectProcess?.(null);
  }, [chosenIsLatest, onSelectProcess]);

  // Turns that started while an older one was open are announced on the way back.
  const [knownLatest, setKnownLatest] = useState(latest?.key ?? null);
  if (!viewingOlder && knownLatest !== (latest?.key ?? null)) setKnownLatest(latest?.key ?? null);
  const newerArrived = viewingOlder && knownLatest !== latest?.key;

  const parts = useMemo<readonly { id: string; ended: boolean; entries: readonly ProcessRichEntry[] }[]>(() => {
    if (!turn) {
      // Fallback: collect standalone tools/thoughts if no process segment grouped them.
      const entries = (snapshot.timeline ?? []).filter(
        (item): item is Extract<AcpTimelineItem, { kind: 'tool' | 'message' }> => (
          item.kind === 'tool' || (item.kind === 'message' && item.role === 'thought')
        ),
      );
      return entries.length ? [{ id: '', ended: false, entries }] : [];
    }
    return turn.segments.map((segment) => ({ id: segment.id, ended: segment.ended, entries: processRichEntries(segment) }));
  }, [turn, snapshot.timeline]);

  function showTurn(next: StepTurn | undefined) {
    if (next) onSelectProcess?.(next === latest ? null : next.segments[0].id);
  }

  // The number is its own mark beside the question, so a narrow drawer can shorten it.
  const turnOptions = useMemo(() => turns.map((entry) => ({
    value: String(entry.index),
    label: entry.prompt || t('sessions.acpTurnNoPrompt'),
    detail: [t('sessions.acpSubagentSteps', { count: entry.steps }), entry.failed > 0 ? t('sessions.acpTurnStepsFailed', { total: entry.failed }) : ''].filter(Boolean).join(' · '),
    keywords: `${t('sessions.acpTurnNumber', { index: entry.index })} #${entry.index}`,
    icon: <>
      <span className={styles.turnNumber}><span>{t('sessions.acpTurnNumber', { index: entry.index })}</span><span aria-hidden="true">#{entry.index}</span></span>
      {/* Two counts in words leave the question no room in a narrow drawer, where these stand in
          for them; the button's name says them whole. Steps alone are short enough as words. */}
      {entry.failed > 0 && <span className={styles.turnCounts} data-acp-turn-counts="" aria-hidden="true">
        <span data-count="steps"><Icon name="list" size={11} />{entry.steps}</span>
        <span data-count="failed"><Icon name="alert" size={11} />{entry.failed}</span>
      </span>}
    </>,
  })), [turns, t]);

  const shownOption = turn ? turnOptions[turn.index - 1] : undefined;
  const shownTurnText = turn && shownOption ? `${t('sessions.acpTurnNumber', { index: turn.index })} · ${shownOption.label} · ${shownOption.detail}` : '';

  if (showingSubagents) {
    return (
      <div className={styles.stepsInspectorWrap} data-acp-steps-inspector="subagents">
        {processSegments.length > 0 && (
          <div className={styles.stepsSubNav}>
            <button
              type="button"
              className={styles.stepsSubNavBtn}
              onClick={() => {
                onSelectSubagent?.(null);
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
      {(turns.length > 1 || subagentSegments.length > 0) && (
        <div className={styles.stepsToolbar} data-turns={turns.length > 1 || undefined}>
          {turns.length > 1 && turn && (
            <div className={styles.turnPicker} role="group" aria-label={t('sessions.acpTurnSelect')} data-acp-turn-picker="">
              {/* At either end the button stays focusable, so the keyboard keeps its place. */}
              <IconButton
                size="sm"
                icon={<Icon name="chevronLeft" size={14} />}
                aria-label={t('sessions.acpTurnPrevious')}
                aria-disabled={turn.index === 1 || undefined}
                data-acp-turn-previous=""
                onClick={() => showTurn(turns[turn.index - 2])}
              />
              <FilterSelect
                variant="quiet"
                label={`${t('sessions.acpTurnSelect')} · ${shownTurnText}`}
                title={shownTurnText}
                searchLabel={t('sessions.acpTurnSearch')}
                searchPlaceholder={t('sessions.acpTurnSearch')}
                emptyText={t('sessions.acpTurnEmpty')}
                className={styles.turnSelect}
                value={String(turn.index)}
                options={turnOptions}
                onChange={(value) => showTurn(turns[Number(value) - 1])}
              />
              <IconButton
                size="sm"
                icon={<Icon name="chevronRight" size={14} />}
                aria-label={t('sessions.acpTurnNext')}
                aria-disabled={!viewingOlder || undefined}
                data-acp-turn-next=""
                onClick={() => showTurn(turns[turn.index])}
              />
            </div>
          )}
          {subagentSegments.length > 0 && (
            <button
              type="button"
              className={styles.stepsSubagentJump}
              data-acp-steps-subagents-btn=""
              aria-label={`${t('sessions.acpSubagentTab')} (${subagentSegments.length})`}
              title={`${t('sessions.acpSubagentTab')} (${subagentSegments.length})`}
              onClick={() => {
                onSelectSubagent?.(subagentSegments[0].item.sessionId);
              }}
            >
              <Icon name="branch" size={12} />
              <span className={styles.stepsSubagentJumpLabel}>{t('sessions.acpSubagentTab')}</span>
              <span>{subagentSegments.length}</span>
            </button>
          )}
        </div>
      )}

      {/* Another turn is another list: it starts at its first step. */}
      <div key={turn?.key ?? ''} ref={listRef} className={styles.stepsList} data-acp-steps-list="" data-older={viewingOlder || undefined}>
        {parts.length === 0 ? (
          <div className={styles.emptyState} data-acp-steps-empty="">
            <Icon name="sliders" size={18} />
            <p>{t('sessions.acpInspectorStepsEmpty')}</p>
          </div>
        ) : (
          parts.flatMap((part) => part.entries.map((entry, entryIndex) => {
            const partStart = entryIndex === 0 ? part.id : undefined;
            if (entry.kind === 'subagent') {
              const title = visibleControls(subagentTitle(entry) || `${t('sessions.acpSubagentFallback')} ${subagentSegments.indexOf(entry) + 1}`);
              const outcome = subagentTreeOutcome(entry, { turnOpen: !part.ended, pending });
              const state = t(subagentOutcomeLabelKey(outcome, entry.item.state));
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={styles.stepsSubagentRow}
                  data-acp-steps-subagent-row={entry.item.sessionId}
                  data-acp-steps-part={partStart}
                  title={`${title} · ${state}`}
                  onClick={() => {
                    onSelectSubagent?.(entry.item.sessionId);
                  }}
                >
                  <Icon name="branch" size={13} />
                  <span className={styles.stepsSubagentTitle}>{title}</span>
                  <span className={outcome === 'done' ? acpStyles.srOnly : acpStyles.subagentState} data-state={outcome}>{state}</span>
                  <Icon name="chevronRight" size={12} />
                </button>
              );
            }
            if (entry.kind === 'tool' || (entry.kind === 'message' && entry.role === 'thought')) {
              return (
                <div key={entry.id} className={styles.stepsItemCard} data-acp-steps-part={partStart}>
                  <AcpStep
                    item={entry}
                    snapshot={rowSnapshot}
                    latest={!part.ended}
                    ended={part.ended}
                    streaming={entry.id === streamingId}
                    onKillTerminal={onKillTerminal ?? (async () => {})}
                    onCancelWorkItem={onCancelWorkItem}
                    onOpenPath={onOpenPath}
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
          }))
        )}
      </div>
      {viewingOlder && latest && (
        <div className={styles.turnLatest}>
          <Button size="sm" variant="ghost" data-acp-turn-latest={newerArrived ? 'new' : ''} onClick={() => showTurn(latest)}>
            {t(newerArrived ? 'sessions.acpTurnLatestNew' : 'sessions.acpTurnLatest')}
            <Icon name="arrowDown" size={12} />
          </Button>
        </div>
      )}
    </div>
  );
});

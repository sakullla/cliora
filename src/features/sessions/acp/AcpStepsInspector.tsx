import { type KeyboardEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { Button, IconButton, SearchField } from '../../../components/ui';
import type { AcpSessionSnapshot, AcpSubagentHistory, AcpTimelineItem, AcpToolCall } from '../../../types/acp';
import type { AccessAnswer } from './AcpAccessCard';
import type { ElicitationAction } from './AcpElicitationForm';
import { renderRuns } from './AcpToolBody';
import { toolTitleText } from './toolTitle';
import { AcpStep } from './AcpStep';
import { AcpSubagentInspector } from './AcpSubagentInspector';
import type { AcpTimelineRowState } from './acpRenderCache';
import { streamingMessageId } from '../acpSession';
import type { ChangedFileEntry } from './changedFilesModel';
import { buildStepTurns, inspectorSteps, shownStepTurn, type StepTurn } from './stepTurnsModel';
import { buildSegments, flattenSubagentSegments, processRichEntries, segmentOptions, type ProcessRichEntry, type SubagentSegment } from './timelineModel';
import { extractTurnPrompts } from './turnOutlineModel';
import { accessDecisionKey, accessKindKey, subagentOutcomeLabelKey, visibleControls } from './acpView';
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

function matchedFile(call: AcpToolCall, needle: string) {
  if (!needle) return undefined;
  for (const location of call.locations) {
    if (visibleControls(location.path).toLowerCase().includes(needle)) return location.path;
  }
  for (const piece of call.content) {
    if (piece.type === 'diff' && visibleControls(piece.path).toLowerCase().includes(needle)) return piece.path;
  }
  return undefined;
}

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

  const steps = useMemo(() => inspectorSteps(parts), [parts]);
  const failures = steps.filter((step) => step.failed).length;
  const searchRef = useRef<HTMLInputElement | null>(null);
  const scope = turn?.key ?? '';
  const [filter, setFilter] = useState({ scope, text: '', failed: false });
  if (scope !== filter.scope) setFilter({ scope, text: '', failed: false });
  const query = filter.text.trim();
  const failedOnly = filter.failed && failures > 0;
  const showSearch = steps.length >= 5 || failures > 0 || !!filter.text;
  const visible = useMemo(() => {
    const needle = query.toLowerCase();
    if (!needle && !failedOnly) return steps;
    const matches = (value?: string | null) => !!value && visibleControls(value).toLowerCase().includes(needle);
    return steps.filter(({ entry, failed }) => {
      if (failedOnly && !failed) return false;
      if (!needle) return true;
      // Search labels, commands and paths visible to the reader. Avoid loading tool
      // arguments, terminal buffers or file contents just to filter the list.
      switch (entry.kind) {
        case 'subagent': return matches(subagentTitle(entry));
        case 'access': return matches(entry.path) || matches(entry.detail) || matches(t(accessKindKey(entry.accessKind)));
        case 'message': return matches(entry.text);
        case 'tool': return matches(toolTitleText(entry, t)) || !!matchedFile(entry, needle);
      }
    });
  }, [steps, query, failedOnly, t]);

  function rowKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    const search = event.target === searchRef.current;
    const key = event.key;
    if (search && key === 'Escape' && !filter.text && failedOnly) {
      event.preventDefault();
      event.stopPropagation();
      setFilter({ ...filter, failed: false });
      return;
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && !(search ? key === 'Enter' : key === 'Home' || key === 'End')) return;
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>(
      ':scope > button[data-inspector-step], :scope > [data-inspector-step] > [data-step] > button[aria-expanded]',
    ) ?? []);
    const index = rows.indexOf(event.target as HTMLButtonElement);
    if (!search && index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (!search && index === 0 && key === 'ArrowUp' && searchRef.current) {
      searchRef.current.focus();
      return;
    }
    const next = search ? (key === 'ArrowUp' ? rows.length - 1 : 0)
      : key === 'Home' ? 0 : key === 'End' ? rows.length - 1 : index + (key === 'ArrowUp' ? -1 : 1);
    const button = rows[next];
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest' });
  }

  // Filtering always starts at the first match. New live output leaves the reader alone.
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, failedOnly]);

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

      {showSearch && (
        <div className={styles.stepsFilter} data-acp-steps-filter="">
          <SearchField
            size="sm"
            type="search"
            label={t('sessions.acpStepSearch')}
            placeholder={t('sessions.acpStepSearch')}
            title={t('sessions.acpStepSearchHint')}
            inputRef={searchRef}
            value={filter.text}
            onChange={(text) => setFilter({ ...filter, text })}
            onKeyDown={rowKeys}
          />
          {failures > 0 && (
            <button
              type="button"
              className={styles.stepsFailed}
              data-acp-steps-failed=""
              aria-pressed={failedOnly}
              aria-label={t('sessions.acpStepFailedOnly', { total: failures })}
              title={t(failedOnly ? 'sessions.acpStepClearFailed' : 'sessions.acpStepFailedOnly', { total: failures })}
              onClick={() => setFilter({ ...filter, failed: !failedOnly })}
            >
              <Icon name="alert" size={13} />
              {t('sessions.acpTurnStepsFailed', { total: failures })}
            </button>
          )}
        </div>
      )}
      {query && visible.length > 0 && <p className={styles.stepsResult} role="status">
        {t('sessions.acpStepSearchResult', { shown: visible.length, total: failedOnly ? failures : steps.length })}
      </p>}

      {/* Another turn is another list: it starts at its first step. */}
      <div key={turn?.key ?? ''} ref={listRef} className={styles.stepsList} data-acp-steps-list="" data-filtered={!!query || failedOnly || undefined} data-older={viewingOlder || undefined} onKeyDown={rowKeys}>
        {steps.length === 0 ? (
          <div className={styles.emptyState} data-acp-steps-empty="">
            <Icon name="sliders" size={18} />
            <p>{t('sessions.acpInspectorStepsEmpty')}</p>
          </div>
        ) : !visible.length ? (
          <div className={styles.emptyState} role="status">
            <Icon name="search" size={18} />
            <p>{t('sessions.acpStepNoMatches')}</p>
            <Button size="sm" variant="ghost" onClick={() => {
              setFilter({ scope, text: '', failed: false });
              searchRef.current?.focus();
            }}>{t('sessions.acpStepShowAll')}</Button>
          </div>
        ) : (
          visible.map(({ entry, partStart, ended }) => {
            if (entry.kind === 'subagent') {
              const title = visibleControls(subagentTitle(entry) || `${t('sessions.acpSubagentFallback')} ${subagentSegments.indexOf(entry) + 1}`);
              const outcome = subagentTreeOutcome(entry, { turnOpen: !ended, pending });
              const state = t(subagentOutcomeLabelKey(outcome, entry.item.state));
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={styles.stepsSubagentRow}
                  data-inspector-step={entry.id}
                  data-acp-steps-subagent-row={entry.item.sessionId}
                  data-acp-steps-part={partStart}
                  title={`${title} · ${state}`}
                  onClick={() => {
                    onSelectSubagent?.(entry.item.sessionId);
                  }}
                >
                  <Icon name="branch" size={13} />
                  <span className={styles.stepsSubagentTitle}>{renderRuns(title, query, false)}</span>
                  <span className={outcome === 'done' ? acpStyles.srOnly : acpStyles.subagentState} data-state={outcome}>{state}</span>
                  <Icon name="chevronRight" size={12} />
                </button>
              );
            }
            if (entry.kind === 'access') {
              const kind = t(accessKindKey(entry.accessKind));
              const subject = [entry.detail, entry.path].filter(Boolean).join(' · ');
              const decision = t(accessDecisionKey(entry.decision));
              return <button
                type="button"
                key={entry.id}
                className={styles.stepsSubagentRow}
                data-inspector-step={entry.id}
                data-acp-steps-part={partStart}
                title={`${kind} · ${subject} · ${decision}`}
                aria-description={t('sessions.acpDiffDrawerLocate')}
                onClick={() => onLocateItem(entry.id)}
              >
                <Icon name="shield" size={13} />
                <span className={styles.stepsSubagentTitle}>{renderRuns(`${kind} · ${subject}`, query, false)}</span>
                <span className={acpStyles.srOnly}>{decision}</span>
                <Icon name="arrowUpRight" size={12} />
              </button>;
            }
            if (entry.kind === 'tool' || (entry.kind === 'message' && entry.role === 'thought')) {
              return (
                <div key={entry.id} className={styles.stepsItemCard} data-inspector-step={entry.id} data-acp-steps-part={partStart}>
                  <AcpStep
                    item={entry}
                    snapshot={rowSnapshot}
                    latest={!ended}
                    ended={ended}
                    searchQuery={query}
                    matchedPath={entry.kind === 'tool' ? matchedFile(entry, query.toLowerCase()) : undefined}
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
          })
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

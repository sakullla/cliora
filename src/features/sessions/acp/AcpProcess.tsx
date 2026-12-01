import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot } from '../../../types/acp';
import {
  AcpChangedFilesStrip,
  CHANGED_FILES_PAGE,
  CHANGED_FILES_PREVIEW,
} from './AcpChangedFilesStrip';
import { AcpCollapseRail } from './AcpCollapseRail';
import { AcpStep } from './AcpStep';
import { useViewMemory } from './acpRenderCache';
import { toolKindView } from './acpView';
import { extractChangedFiles, type ChangedFileEntry } from './changedFilesModel';
import { processItemKind, type TimelineSegment } from './timelineModel';
import styles from './acp.module.css';

type ProcessSegment = Extract<TimelineSegment, { kind: 'process' }>;

/** A running turn shows its most recent steps; older ones fold into "N earlier steps". */
export const PROCESS_RECENT = 8;
/** Steps shown at once when expanding a large turn (e.g. hundreds of edited files). */
export const PROCESS_STEP_PAGE = 40;
/** Changed files shown inline before collapsing into the searchable file list. */
export const PROCESS_FILES_PREVIEW = CHANGED_FILES_PREVIEW;
/** Rows rendered per increment inside the expanded changed-files panel. */
export const PROCESS_FILES_PAGE = CHANGED_FILES_PAGE;
/** Below this many steps every step is already in view: no kind chips above them. */
const KIND_JUMP_MIN_STEPS = 6;

type StepWindow = { start: number; end: number | null };

/**
 * A turn's work process (R1, R4, R5): its thoughts, tool calls and interim text as compact
 * steps. While the turn runs the process is open and shows its most recent steps. Once the
 * turn ends it folds into a single summary line (step counts by kind, failures, changed files),
 * without exposing failed step cards outside the fold. Changed files live in an independent
 * AcpChangedFilesStrip that opens the built-in Diff preview drawer on click. Expanded bodies
 * provide a clickable left border rail for one-click collapse.
 */
export const AcpProcess = memo(function AcpProcess({
  segment,
  snapshot,
  streamingId = null,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenDiff,
  onLocateItem,
  forceOpen = false,
  locateNonce = 0,
  activeFindItemId = null,
  locatedId = null,
  searchQuery = '',
  searchCase = false,
}: {
  segment: ProcessSegment;
  snapshot: AcpSessionSnapshot;
  /** The item the agent is streaming into, if any. */
  streamingId?: string | null;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string) => Promise<void>;
  /** Opens the built-in Diff preview drawer focused on `activePath` (R5). */
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string) => void;
  /** Brings one step into view: the summary jumps to what it counts (R18). */
  onLocateItem?: (id: string) => void;
  forceOpen?: boolean;
  /** Monotonic counter so repeated locate clicks on the same stepId never get ignored (R5). */
  locateNonce?: number;
  activeFindItemId?: string | null;
  locatedId?: string | null;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const [choice, setChoice] = useViewMemory<boolean | null>(segment.id, null);
  // Starts unforced, so a process that mounts already targeted opens too, and repeated locateNonce re-opens.
  const forceKey = forceOpen ? `open:${locateNonce}` : '';
  const [prevForceKey, setPrevForceKey] = useState('');
  if (forceKey !== prevForceKey) {
    setPrevForceKey(forceKey);
    if (forceOpen) setChoice(true);
  }
  const [stepWindow, setStepWindow] = useViewMemory<StepWindow | null>(`window:${segment.id}`, null);
  const [prevTargetKey, setPrevTargetKey] = useState<string>('');
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /** The step that was on screen when the reader opened the earlier ones, and where it
   *  stood: those steps keep their place instead of being pushed down (R18). */
  const pendingEarlier = useRef<{ id: string; top: number } | null>(null);

  const { items, summary, ended, interrupted } = segment;
  const open = choice ?? (!ended || interrupted);
  const targeted = (id: string) => id === activeFindItemId || id === locatedId;
  const running = !ended;
  const latestId = running ? items[items.length - 1]?.id ?? null : null;

  const changedFiles = useMemo(() => extractChangedFiles(items), [items]);

  const hasLocate = !!onLocateItem;
  const kindJumps = useMemo(() => {
    const worthJumping = summary.kinds.length > 1 && items.length > KIND_JUMP_MIN_STEPS;
    if (!worthJumping || !hasLocate) return [];
    return summary.kinds.flatMap(({ kind }) => {
      const first = items.find((item) => processItemKind(item) === kind);
      return first ? [{ kind, id: first.id }] : [];
    });
  }, [summary.kinds, items, hasLocate]);

  // Visible step slice [start, end). Small processes (<= PROCESS_STEP_PAGE) render whole
  // once opened; huge turns stay windowed to PROCESS_STEP_PAGE rows at a time.
  const defaultStart = running
    ? (items.length > PROCESS_RECENT ? items.length - PROCESS_RECENT : 0)
    : (items.length > PROCESS_STEP_PAGE ? items.length - PROCESS_STEP_PAGE : 0);
  let start = stepWindow ? Math.max(0, Math.min(stepWindow.start, items.length)) : defaultStart;
  let end = stepWindow?.end != null ? Math.max(start, Math.min(stepWindow.end, items.length)) : items.length;

  const targetId = activeFindItemId ?? locatedId ?? null;
  const targetCompositeKey = targetId ? `${targetId}:${locateNonce}` : '';
  if (targetCompositeKey !== prevTargetKey) {
    setPrevTargetKey(targetCompositeKey);
    if (targetId) {
      const targetIndex = items.findIndex((item) => item.id === targetId);
      if (targetIndex >= 0 && (targetIndex < start || targetIndex >= end)) {
        let winStart = 0;
        let winEnd: number | null = null;
        if (items.length > PROCESS_STEP_PAGE) {
          winStart = Math.max(0, targetIndex - 8);
          const candidateEnd = Math.min(items.length, winStart + PROCESS_STEP_PAGE);
          if (winStart <= 6) winStart = 0;
          winEnd = items.length - candidateEnd <= 6 ? null : candidateEnd;
        }
        setStepWindow({ start: winStart, end: winEnd });
        start = winStart;
        end = winEnd ?? items.length;
      }
    }
  }

  const hiddenBefore = start;
  const hiddenAfter = items.length - end;

  function toggle() {
    setChoice(!open);
  }

  /** "N earlier steps" (R18): the folded steps insert above the ones on screen, so the
   *  row grows where the reader is looking. Opening them must not push what they were
   *  reading down: the position of the first step that stays is kept, measured on the
   *  element itself so a row that also grew elsewhere still lands exactly. */
  function openEarlier() {
    const anchorId = items[start]?.id;
    const anchor = anchorId ? bodyRef.current?.querySelector<HTMLElement>(`[data-item-id="${anchorId}"]`) : null;
    pendingEarlier.current = anchor ? { id: anchorId, top: anchor.getBoundingClientRect().top } : null;
    setStepWindow({ start: Math.max(0, start - PROCESS_STEP_PAGE), end: stepWindow?.end ?? null });
  }

  function openLater() {
    const nextEnd = end + PROCESS_STEP_PAGE;
    setStepWindow({ start, end: nextEnd >= items.length ? null : nextEnd });
  }

  function jumpToLatestSteps() {
    setStepWindow(null);
  }

  useLayoutEffect(() => {
    const pending = pendingEarlier.current;
    if (!pending) return;
    pendingEarlier.current = null;
    const node = bodyRef.current?.querySelector<HTMLElement>(`[data-item-id="${pending.id}"]`);
    const scroller = bodyRef.current?.closest<HTMLElement>('[role="log"]');
    if (!node || !scroller) return;
    scroller.scrollTop += node.getBoundingClientRect().top - pending.top;
  }, [start]);

  function step(item: (typeof items)[number]) {
    return <AcpStep
      key={item.id}
      item={item}
      snapshot={snapshot}
      latest={item.id === latestId}
      ended={ended}
      streaming={item.id === streamingId}
      onKillTerminal={onKillTerminal}
      onCancelWorkItem={onCancelWorkItem}
      onOpenPath={onOpenPath}
      forceOpen={targeted(item.id)}
      locateNonce={item.id === locatedId ? locateNonce : 0}
      searchQuery={searchQuery}
      searchCase={searchCase}
      findActive={item.id === activeFindItemId}
      located={item.id === locatedId}
    />;
  }

  const kinds = summary.kinds.map(({ kind, count }) => t('sessions.acpProcessKindCount', {
    kind: kind === 'thought' ? t('sessions.acpRoleThought') : t(toolKindView(kind).key),
    count,
  }));

  return <section
    className={styles.process}
    data-acp-process={segment.id}
    data-state={running ? 'running' : interrupted ? 'interrupted' : 'ended'}
    data-reason={segment.reason || undefined}
    data-open={open || undefined}
    aria-label={t('sessions.acpProcessTitle')}
  >
    <button ref={toggleRef} type="button" className={styles.processToggle} aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
      <Icon name="chevronRight" size={12} className={styles.disclosure} />
      <span className={styles.processLine}>
        <span className={styles.processTitle}>{t('sessions.acpProcessSummary', { count: summary.steps })}</span>
        {kinds.length > 0 && <span className={styles.processKinds}>{t('sessions.acpProcessKinds', { kinds: kinds.join(' · ') })}</span>}
        {summary.failed > 0 && <>{' · '}<span
          className={styles.processFailed}
          data-acp-process-failed=""
          title={t('sessions.acpProcessFailedHint', { count: summary.failed })}
        >
          {t('sessions.acpProcessFailed', { count: summary.failed })}
        </span></>}
        {/* The changed-files strip right below already says how many files changed. */}
        {summary.files > 0 && changedFiles.length === 0 && <>{' · '}<span className={styles.processFiles}>{t('sessions.acpProcessFiles', { count: summary.files })}</span></>}
      </span>
    </button>

    {changedFiles.length > 0 && <AcpChangedFilesStrip
      segmentId={segment.id}
      files={changedFiles}
      directory={snapshot.directory}
      onOpenDiff={onOpenDiff}
      onLocateStep={onLocateItem}
      onOpenPath={onOpenPath}
    />}

    {open && <div id={bodyId} ref={bodyRef} className={styles.processBody}>
      <AcpCollapseRail label={t('sessions.acpProcessTitle')} onCollapse={() => setChoice(false)} headerRef={toggleRef} />
      {kindJumps.length > 0 && <div className={styles.processJumps} data-acp-process-jumps="">
        {kindJumps.map(({ kind, id }) => <button key={kind} type="button" className={styles.processJump}
          data-acp-process-jump={kind} title={t('sessions.acpProcessJumpStep')} onClick={() => onLocateItem?.(id)}>
          <Icon name={kind === 'thought' ? 'sparkle' : toolKindView(kind).icon} size={11} />
          {kind === 'thought' ? t('sessions.acpRoleThought') : t(toolKindView(kind).key)}
        </button>)}
      </div>}
      {hiddenBefore > 0 && <button type="button" className={styles.processEarlier} data-acp-process-earlier="" aria-expanded={false} onClick={() => openEarlier()}>
        <Icon name="chevronRight" size={12} className={styles.disclosure} />
        {hiddenBefore <= PROCESS_STEP_PAGE
          ? t('sessions.acpProcessEarlier', { count: hiddenBefore })
          : t('sessions.acpProcessEarlierBatch', { page: PROCESS_STEP_PAGE, count: hiddenBefore })}
      </button>}
      {items.slice(start, end).map(step)}
      {hiddenAfter > 0 && <div className={styles.processPager}>
        <button type="button" className={styles.processEarlier} data-acp-process-later="" onClick={() => openLater()}>
          <Icon name="chevronDown" size={12} />
          {t('sessions.acpProcessLater', { page: Math.min(PROCESS_STEP_PAGE, hiddenAfter), count: hiddenAfter })}
        </button>
        <button type="button" className={styles.linkAction} data-acp-process-latest="" onClick={() => jumpToLatestSteps()}>
          {t('sessions.acpProcessBackToLatest')}
        </button>
      </div>}
    </div>}
  </section>;
});

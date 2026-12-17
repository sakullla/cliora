import { memo, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import {
  CHANGED_FILES_PAGE,
  CHANGED_FILES_PREVIEW,
} from './AcpChangedFilesStrip';
import { AcpDuration } from './AcpDuration';
import { AcpStep } from './AcpStep';
import { AcpDetailContext } from './acpDetailContext';
import { TimelineFollowContext, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import { computeFoldAnchorScrollTop, toolKindView } from './acpView';
import { extractChangedFiles, summarizeChangedFiles, type ChangedFileEntry } from './changedFilesModel';
import { processEntries, processItemKind, type TimelineSegment } from './timelineModel';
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
/** Below this many steps the summary line already counts each kind: no kind chips above them. */
const KIND_JUMP_MIN_STEPS = 12;

type StepWindow = { start: number; end: number | null };

/**
 * A turn's work process (R1, R4, R5): its thoughts, tool calls and interim text as a
 * lightweight frameless trajectory. While the turn runs the process is open and shows
 * its most recent steps along a quiet left guide rail. Once the turn ends it folds into
 * a calm single-line summary (step counts by kind, failures, duration) with a compact
 * direct link to open this turn's changed files in the right-hand Inspector / Diff view.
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
  snapshot: AcpTimelineRowState;
  /** The item the agent is streaming into, if any. */
  streamingId?: string | null;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string) => Promise<void>;
  /** Opens the built-in Diff preview drawer focused on `activePath` (R5). */
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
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
  // The detailed process (ADR-4) opens an ended process too and shows every step loaded.
  const detail = useContext(AcpDetailContext);
  const suspendFollow = useContext(TimelineFollowContext);
  const [choice, setChoice] = useViewMemory<boolean | null>(segment.id, null);
  // Starts unforced, so a process that mounts already targeted opens too, and repeated locateNonce re-opens.
  const forceKey = forceOpen ? `open:${locateNonce}` : '';
  const [prevForceKey, setPrevForceKey] = useState('');
  if (forceKey !== prevForceKey) {
    setPrevForceKey(forceKey);
    if (forceOpen) setChoice(true);
  }
  const [stepWindow, setStepWindow] = useViewMemory<StepWindow | null>(`window:${segment.id}`, null);
  const [kindFilter, setKindFilter] = useViewMemory<string | null>(`filter:${segment.id}`, null);
  const [prevTargetKey, setPrevTargetKey] = useState<string>('');
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /** The step that was on screen when the reader opened the earlier ones, and where it
   *  stood: those steps keep their place instead of being pushed down (R18). */
  const pendingEarlier = useRef<{ id: string; top: number } | null>(null);
  /** Anchor back to the collapsed process summary when folding via the left rail after scrolling past it (R6). */
  const pendingCollapseAnchor = useRef(false);

  const { items, summary, ended, interrupted } = segment;
  const entries = processEntries(segment);
  const open = choice ?? (detail || !ended || interrupted);
  const targeted = (id: string) => id === activeFindItemId || id === locatedId;
  const running = !ended;
  const latestId = running ? entries[entries.length - 1]?.id ?? null : null;

  const changedFiles = useMemo(() => extractChangedFiles(items), [items]);
  const changedSummary = useMemo(() => summarizeChangedFiles(changedFiles), [changedFiles]);

  const showKindFilters = (summary.kinds.length > 1 && entries.length > KIND_JUMP_MIN_STEPS)
    || (summary.failed > 0 && entries.length > 2);

  // If find or locate targets an item excluded by the current kind filter, clear the filter
  // immediately so the step is visible and never stranded behind a filter chip.
  const targetId = activeFindItemId ?? locatedId ?? null;
  const activeFilter = useMemo(() => {
    if (!kindFilter) return null;
    if (kindFilter === 'failed') return summary.failed > 0 ? 'failed' : null;
    return summary.kinds.some((entry) => entry.kind === kindFilter) ? kindFilter : null;
  }, [kindFilter, summary.failed, summary.kinds]);

  const filteredItems = useMemo(() => {
    if (!activeFilter) return entries;
    if (activeFilter === 'failed') {
      return entries.filter((item) => item.kind === 'tool' && item.status === 'failed');
    }
    return entries.filter((item) => processItemKind(item) === activeFilter);
  }, [entries, activeFilter]);

  const targetOutsideFilter = !!targetId && !!activeFilter
    && !filteredItems.some((item) => item.id === targetId)
    && entries.some((item) => item.id === targetId);
  if (targetOutsideFilter) {
    setKindFilter(null);
  }
  const effectiveItems = targetOutsideFilter ? entries : filteredItems;
  const effectiveFilter = targetOutsideFilter ? null : activeFilter;

  function toggleKindFilter(kind: string) {
    setKindFilter(effectiveFilter === kind ? null : kind);
    setStepWindow(null);
  }

  // Visible step slice [start, end). Small processes (<= PROCESS_STEP_PAGE) render whole
  // once opened; huge turns stay windowed to PROCESS_STEP_PAGE rows at a time even in
  // detailed mode so first-screen DOM size stays bounded.
  const defaultStart = effectiveFilter || detail
    ? (effectiveItems.length > PROCESS_STEP_PAGE ? effectiveItems.length - PROCESS_STEP_PAGE : 0)
    : running
      ? (effectiveItems.length > PROCESS_RECENT ? effectiveItems.length - PROCESS_RECENT : 0)
      : (effectiveItems.length > PROCESS_STEP_PAGE ? effectiveItems.length - PROCESS_STEP_PAGE : 0);
  let start = stepWindow ? Math.max(0, Math.min(stepWindow.start, effectiveItems.length)) : defaultStart;
  let end = stepWindow?.end != null ? Math.max(start, Math.min(stepWindow.end, effectiveItems.length)) : effectiveItems.length;

  const targetCompositeKey = targetId ? `${targetId}:${locateNonce}` : '';
  if (targetCompositeKey !== prevTargetKey) {
    setPrevTargetKey(targetCompositeKey);
    if (targetId) {
      const targetIndex = effectiveItems.findIndex((item) => item.id === targetId);
      if (targetIndex >= 0 && (targetIndex < start || targetIndex >= end)) {
        let winStart = 0;
        let winEnd: number | null = null;
        if (effectiveItems.length > PROCESS_STEP_PAGE) {
          winStart = Math.max(0, targetIndex - 8);
          const candidateEnd = Math.min(effectiveItems.length, winStart + PROCESS_STEP_PAGE);
          if (winStart <= 6) winStart = 0;
          winEnd = effectiveItems.length - candidateEnd <= 6 ? null : candidateEnd;
        }
        setStepWindow({ start: winStart, end: winEnd });
        start = winStart;
        end = winEnd ?? effectiveItems.length;
      }
    }
  }

  const hiddenBefore = start;
  const hiddenAfter = effectiveItems.length - end;

  function toggle() {
    setChoice(!open);
  }

  function collapseFromRail(event: MouseEvent<HTMLButtonElement>) {
    const head = toggleRef.current;
    const scroller = head?.closest<HTMLElement>('[role="log"]');
    if (head && scroller) {
      const headOffset = head.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (headOffset < 16) {
        suspendFollow();
        pendingCollapseAnchor.current = true;
      }
    }
    if (event.detail === 0 || document.activeElement === event.currentTarget) {
      head?.focus({ preventScroll: true });
    }
    setChoice(false);
  }

  /** "N earlier steps" (R18): the folded steps insert above the ones on screen, so the
   *  row grows where the reader is looking. Opening them must not push what they were
   *  reading down: the position of the first step that stays is kept, measured on the
   *  element itself so a row that also grew elsewhere still lands exactly. A reader who
   *  was following the latest output stops following first (R4): the steps they asked
   *  for are what they read now, and streaming output must not pull them away. */
  function openEarlier() {
    suspendFollow();
    const anchorId = effectiveItems[start]?.id;
    const anchor = anchorId ? bodyRef.current?.querySelector<HTMLElement>(`[data-item-id="${anchorId}"]`) : null;
    pendingEarlier.current = anchor ? { id: anchorId, top: anchor.getBoundingClientRect().top } : null;
    setStepWindow({ start: Math.max(0, start - PROCESS_STEP_PAGE), end: stepWindow?.end ?? null });
  }

  function openLater() {
    const nextEnd = end + PROCESS_STEP_PAGE;
    setStepWindow({ start, end: nextEnd >= effectiveItems.length ? null : nextEnd });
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

  useLayoutEffect(() => {
    if (open || !pendingCollapseAnchor.current) return;
    pendingCollapseAnchor.current = false;
    const head = toggleRef.current;
    const scroller = head?.closest<HTMLElement>('[role="log"]');
    if (!head || !scroller) return;
    const nextTop = computeFoldAnchorScrollTop({
      headTop: head.getBoundingClientRect().top,
      scrollerTop: scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    });
    if (nextTop != null) {
      scroller.scrollTop = nextTop;
      scroller.dispatchEvent(new Event('scroll'));
    }
  }, [open]);

  function step(item: (typeof entries)[number]) {
    return <AcpStep
      key={item.id}
      item={item}
      snapshot={snapshot}
      latest={item.id === latestId}
      ended={ended}
      awaiting={segment.awaiting?.includes(item.id)}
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
    // Every turn has its own process block, so this is a labelled group rather than a region:
    // several landmarks that all read "工作过程" are indistinguishable when navigating by landmark.
    role="group"
    data-acp-process={segment.id}
    data-state={running ? 'running' : interrupted ? 'interrupted' : 'ended'}
    data-reason={segment.reason || undefined}
    data-open={open || undefined}
    aria-label={t('sessions.acpProcessTitle')}
  >
    <div className={styles.processHead}>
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
          {/* Fallback count when files were touched without structured diff entries. */}
          {summary.files > 0 && changedFiles.length === 0 && <>{' · '}<span className={styles.processFiles}>{t('sessions.acpProcessFiles', { count: summary.files })}</span></>}
          <AcpDuration sessionId={snapshot.id} id={`proc:${segment.id}`} running={running} kind="process" />
        </span>
      </button>

      {changedFiles.length > 0 && <button
        type="button"
        className={styles.processFilesLink}
        data-acp-changed-files={segment.id}
        data-acp-changed-files-review=""
        data-acp-process-files-link=""
        title={t('sessions.acpProcessFilesLinkHint', { count: changedFiles.length })}
        onClick={() => {
          if (onOpenDiff) {
            onOpenDiff(changedFiles, changedFiles[0].path, segment.id);
          } else if (onLocateItem) {
            onLocateItem(changedFiles[0].lastStepId || changedFiles[0].stepId);
          }
        }}
      >
        <Icon name="file" size={11} />
        <span>{t('sessions.acpProcessFiles', { count: changedSummary.files })}</span>
        {(changedSummary.added > 0 || changedSummary.removed > 0) && <span className={styles.changedFilesStats}>
          {changedSummary.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: changedSummary.added })}</span>}
          {changedSummary.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: changedSummary.removed })}</span>}
        </span>}
        <Icon name="chevronRight" size={10} />
      </button>}
    </div>

    {open && <div id={bodyId} ref={bodyRef} className={styles.processBody}>
      <button
        type="button"
        className={styles.collapseRail}
        data-acp-fold-rail="process"
        aria-label={t('sessions.acpCollapseSection', { label: t('sessions.acpProcessTitle') })}
        title={t('sessions.acpCollapseRail')}
        onClick={collapseFromRail}
      />
      {showKindFilters && <div className={styles.processJumps} data-acp-process-jumps="">
        {summary.kinds.map(({ kind, count }) => {
          const pressed = effectiveFilter === kind;
          return <button
            key={kind}
            type="button"
            className={styles.processJump}
            data-acp-process-jump={kind}
            data-active={pressed || undefined}
            aria-pressed={pressed}
            title={t('sessions.acpProcessFilterHint')}
            onClick={() => toggleKindFilter(kind)}
          >
            <Icon name={kind === 'thought' ? 'sparkle' : toolKindView(kind).icon} size={11} />
            <span>{kind === 'thought' ? t('sessions.acpRoleThought') : t(toolKindView(kind).key)}</span>
            <span className={styles.processJumpCount}>{count}</span>
          </button>;
        })}
        {summary.failed > 0 && <button
          type="button"
          className={styles.processJump}
          data-acp-process-jump="failed"
          data-tone="failed"
          data-active={effectiveFilter === 'failed' || undefined}
          aria-pressed={effectiveFilter === 'failed'}
          title={t('sessions.acpProcessFilterHint')}
          onClick={() => toggleKindFilter('failed')}
        >
          <Icon name="alert" size={11} />
          <span>{t('sessions.acpProcessFilterFailed')}</span>
          <span className={styles.processJumpCount}>{summary.failed}</span>
        </button>}
        {effectiveFilter && <button
          type="button"
          className={styles.linkAction}
          data-acp-process-filter-clear=""
          onClick={() => { setKindFilter(null); setStepWindow(null); }}
        >
          {t('sessions.acpProcessFilterClear')}
        </button>}
      </div>}
      {hiddenBefore > 0 && <button type="button" className={styles.processEarlier} data-acp-process-earlier="" aria-expanded={false} onClick={() => openEarlier()}>
        <Icon name="chevronRight" size={12} className={styles.disclosure} />
        {hiddenBefore <= PROCESS_STEP_PAGE
          ? t('sessions.acpProcessEarlier', { count: hiddenBefore })
          : t('sessions.acpProcessEarlierBatch', { page: PROCESS_STEP_PAGE, count: hiddenBefore })}
      </button>}
      {effectiveItems.slice(start, end).map(step)}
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

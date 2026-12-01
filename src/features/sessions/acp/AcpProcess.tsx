import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { AcpStep } from './AcpStep';
import { useViewMemory } from './acpRenderCache';
import type { TimelineSegment } from './timelineModel';
import { displayPath, fileChipParts, insideDirectory, toolKindView } from './acpView';
import styles from './acp.module.css';

type ProcessSegment = Extract<TimelineSegment, { kind: 'process' }>;

/** A running turn shows its most recent steps; older ones fold into "N earlier steps". */
export const PROCESS_RECENT = 8;
/** Steps shown at once when expanding a large turn (e.g. hundreds of edited files). */
export const PROCESS_STEP_PAGE = 40;
/** Changed files shown inline as jump chips before collapsing into a filterable file list. */
export const PROCESS_FILES_PREVIEW = 8;
/** Rows rendered per increment inside the expanded changed-files panel. */
export const PROCESS_FILES_PAGE = 40;
/** Failed steps previewed under a collapsed process before offering a summary link. */
export const PROCESS_FAILED_PREVIEW = 5;
/** Below this many steps every step is already in view: no kind chips above them. */
const KIND_JUMP_MIN_STEPS = 6;
const FILE_TOOL_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

type StepWindow = { start: number; end: number | null };

type ChangedFileEntry = {
  path: string;
  stepId: string;
  count: number;
  hasDiff: boolean;
};

/**
 * A turn's work process (R14): its thoughts, tool calls and interim text as compact
 * steps. While the turn runs the process is open and shows its most recent steps; what
 * the agent is doing now is said once, in the status line above the input. Once the turn
 * ends it folds into a single summary line (step counts by kind, failures, changed files),
 * with failed steps still listed under it; a stopped or disconnected turn stays open.
 *
 * When a single turn touches hundreds of files, both the step list and the changed-file
 * strip stay bounded: steps render in pages (or a window around a found/located step),
 * and changed files fold into a filterable, paginated panel so DOM size and memory stay
 * small while every file remains one click away.
 */
export const AcpProcess = memo(function AcpProcess({
  segment,
  snapshot,
  streamingId = null,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onLocateItem,
  forceOpen = false,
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
  /** Brings one step into view: the summary jumps to what it counts (R18). */
  onLocateItem?: (id: string) => void;
  forceOpen?: boolean;
  activeFindItemId?: string | null;
  locatedId?: string | null;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const filesPanelId = useId();
  const [choice, setChoice] = useViewMemory<boolean | null>(segment.id, null);
  // Starts unforced, so a process that mounts already targeted opens too.
  const [prevForceOpen, setPrevForceOpen] = useState(false);
  if (forceOpen !== prevForceOpen) {
    setPrevForceOpen(forceOpen);
    if (forceOpen) setChoice(true);
  }
  const [stepWindow, setStepWindow] = useViewMemory<StepWindow | null>(`window:${segment.id}`, null);
  const [filesOpen, setFilesOpen] = useViewMemory(`files:${segment.id}`, false);
  const [fileFilter, setFileFilter] = useState('');
  const [fileLimit, setFileLimit] = useState(PROCESS_FILES_PAGE);
  const [prevTargetKey, setPrevTargetKey] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /** The step that was on screen when the reader opened the earlier ones, and where it
   *  stood: those steps keep their place instead of being pushed down (R18). */
  const pendingEarlier = useRef<{ id: string; top: number } | null>(null);

  const { items, summary, ended, interrupted } = segment;
  const open = choice ?? (!ended || interrupted);
  const targeted = (id: string) => id === activeFindItemId || id === locatedId;
  const running = !ended;
  const latestId = running ? items[items.length - 1]?.id ?? null : null;

  const failedSteps = useMemo(
    () => items.filter((item) => item.kind === 'tool' && item.status === 'failed'),
    [items],
  );

  const changedFiles = useMemo<ChangedFileEntry[]>(() => {
    const byPath = new Map<string, ChangedFileEntry>();
    for (const item of items) {
      if (item.kind !== 'tool') continue;
      const seenInStep = new Set<string>();
      for (const content of item.content ?? []) {
        if (content.type !== 'diff' || !content.path) continue;
        seenInStep.add(content.path);
        const existing = byPath.get(content.path);
        if (existing) {
          existing.count += 1;
          if (!existing.hasDiff) {
            existing.stepId = item.id;
            existing.hasDiff = true;
          }
        } else {
          byPath.set(content.path, { path: content.path, stepId: item.id, count: 1, hasDiff: true });
        }
      }
      if (FILE_TOOL_KINDS.has(item.toolKind ?? '')) {
        for (const location of item.locations ?? []) {
          if (!location.path || seenInStep.has(location.path)) continue;
          seenInStep.add(location.path);
          const existing = byPath.get(location.path);
          if (existing) existing.count += 1;
          else byPath.set(location.path, { path: location.path, stepId: item.id, count: 1, hasDiff: false });
        }
      }
    }
    return [...byPath.values()];
  }, [items]);

  const hasLocate = !!onLocateItem;
  const kindJumps = useMemo(() => {
    const worthJumping = summary.kinds.length > 1 && items.length > KIND_JUMP_MIN_STEPS;
    if (!worthJumping || !hasLocate) return [];
    return summary.kinds.flatMap(({ kind }) => {
      const first = items.find((item) => (kind === 'thought'
        ? item.kind === 'message' && item.role === 'thought'
        : item.kind === 'tool' && (item.toolKind ?? 'other') === kind));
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
  if (targetId !== prevTargetKey) {
    setPrevTargetKey(targetId);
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

  const autoOpenFailed = failedSteps.length <= PROCESS_FAILED_PREVIEW;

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
      autoOpenFailed={autoOpenFailed}
      searchQuery={searchQuery}
      searchCase={searchCase}
      findActive={item.id === activeFindItemId}
      located={item.id === locatedId}
    />;
  }

  function activateFile(entry: ChangedFileEntry, button?: HTMLButtonElement) {
    const inside = !!onOpenPath && insideDirectory(snapshot.directory, entry.path);
    if (inside) void onOpenPath?.(entry.path).catch(() => undefined);
    else onLocateItem?.(entry.stepId);
    button?.blur();
  }

  const kinds = summary.kinds.map(({ kind, count }) => t('sessions.acpProcessKindCount', {
    kind: kind === 'thought' ? t('sessions.acpRoleThought') : t(toolKindView(kind).key),
    count,
  }));

  const hasManyFiles = changedFiles.length > PROCESS_FILES_PREVIEW;
  const previewFiles = hasManyFiles ? changedFiles.slice(0, PROCESS_FILES_PREVIEW) : changedFiles;
  const canJump = open && (kindJumps.length > 0 || changedFiles.length > 0);

  const filteredFiles = useMemo(() => {
    if (!hasManyFiles || !filesOpen) return [];
    const needle = fileFilter.trim().toLowerCase();
    if (!needle) return changedFiles;
    return changedFiles.filter((entry) => {
      const shown = displayPath(snapshot.directory, entry.path);
      return entry.path.toLowerCase().includes(needle) || shown.toLowerCase().includes(needle);
    });
  }, [hasManyFiles, filesOpen, fileFilter, changedFiles, snapshot.directory]);

  const shownFiles = filteredFiles.slice(0, fileLimit);
  const remainingFiles = filteredFiles.length - shownFiles.length;
  const previewFailed = failedSteps.length > PROCESS_FAILED_PREVIEW ? failedSteps.slice(0, PROCESS_FAILED_PREVIEW) : failedSteps;
  const hiddenFailed = failedSteps.length - previewFailed.length;

  return <section
    className={styles.process}
    data-acp-process={segment.id}
    data-state={running ? 'running' : interrupted ? 'interrupted' : 'ended'}
    data-reason={segment.reason || undefined}
    data-open={open || undefined}
    aria-label={t('sessions.acpProcessTitle')}
  >
    <button type="button" className={styles.processToggle} aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
      <Icon name="chevronRight" size={12} className={styles.disclosure} />
      <span className={styles.processLine}>
        <span className={styles.processTitle}>{t('sessions.acpProcessSummary', { count: summary.steps })}</span>
        {kinds.length > 0 && <span>{t('sessions.acpProcessKinds', { kinds: kinds.join(' · ') })}</span>}
        {summary.failed > 0 && <>{' · '}<span className={styles.processFailed} data-acp-process-failed="">{t('sessions.acpProcessFailed', { count: summary.failed })}</span></>}
        {summary.files > 0 && <>{' · '}<span className={styles.processFiles}>{t('sessions.acpProcessFiles', { count: summary.files })}</span></>}
      </span>
    </button>
    {open
      ? <div id={bodyId} ref={bodyRef} className={styles.processBody}>
          {canJump && <div className={styles.processJumps} data-acp-process-jumps="">
            {kindJumps.map(({ kind, id }) => <button key={kind} type="button" className={styles.processJump}
              data-acp-process-jump={kind} title={t('sessions.acpProcessJumpStep')} onClick={() => onLocateItem?.(id)}>
              <Icon name={kind === 'thought' ? 'sparkle' : toolKindView(kind).icon} size={11} />
              {kind === 'thought' ? t('sessions.acpRoleThought') : t(toolKindView(kind).key)}
            </button>)}
            {previewFiles.map((entry) => <button key={entry.path} type="button" className={styles.processJump} data-acp-process-file={entry.path}
              title={t('sessions.acpProcessJumpFile', { path: entry.path })}
              onClick={(event) => activateFile(entry, event.currentTarget)}>
              <Icon name="pencil" size={11} />
              {(() => {
                const { name, folder } = fileChipParts(snapshot.directory, entry.path);
                return <>
                  <span className={styles.processJumpName}>{name}</span>
                  {folder && <span className={styles.processJumpPath}>{folder}</span>}
                </>;
              })()}
            </button>)}
            {hasManyFiles && <button
              type="button"
              className={styles.processJump}
              data-acp-process-files-toggle=""
              aria-expanded={filesOpen}
              aria-controls={filesPanelId}
              onClick={() => setFilesOpen(!filesOpen)}
            >
              <Icon name={filesOpen ? 'chevronDown' : 'folder'} size={11} />
              {filesOpen ? t('sessions.acpProcessFilesHide') : t('sessions.acpProcessFilesAll', { count: changedFiles.length })}
            </button>}
          </div>}
          {hasManyFiles && filesOpen && <div id={filesPanelId} className={styles.processFilesPanel} data-acp-process-files-panel="">
            <div className={styles.processFilesHead}>
              <div className={styles.processFilesFilterBox}>
                <Icon name="search" size={12} />
                <input
                  type="search"
                  className={styles.processFilesFilter}
                  data-acp-process-files-filter=""
                  value={fileFilter}
                  aria-label={t('sessions.acpProcessFilesFilter', { count: changedFiles.length })}
                  placeholder={t('sessions.acpProcessFilesFilter', { count: changedFiles.length })}
                  onChange={(event) => {
                    setFileFilter(event.target.value);
                    setFileLimit(PROCESS_FILES_PAGE);
                  }}
                />
                {fileFilter && <button
                  type="button"
                  className={styles.processFilesClear}
                  aria-label={t('sessions.acpProcessFilesFilterClear')}
                  onClick={() => {
                    setFileFilter('');
                    setFileLimit(PROCESS_FILES_PAGE);
                  }}
                >
                  <Icon name="close" size={11} />
                </button>}
              </div>
              <span className={styles.processFilesCount}>
                {fileFilter.trim()
                  ? t('sessions.acpProcessFilesFilteredCount', { matched: filteredFiles.length, total: changedFiles.length })
                  : t('sessions.acpProcessFilesCount', { total: changedFiles.length })}
              </span>
            </div>
            {shownFiles.length > 0
              ? <div className={styles.processFilesList} role="list">
                  {shownFiles.map((entry) => {
                    const { name, folder } = fileChipParts(snapshot.directory, entry.path);
                    const inside = !!onOpenPath && insideDirectory(snapshot.directory, entry.path);
                    return <div key={entry.path} className={styles.processFileRow} role="listitem">
                      <button
                        type="button"
                        className={styles.processFileMain}
                        data-acp-process-file-row={entry.path}
                        title={t('sessions.acpProcessJumpFile', { path: entry.path })}
                        onClick={(event) => activateFile(entry, event.currentTarget)}
                      >
                        <Icon name="pencil" size={11} />
                        <span className={styles.processJumpName}>{name}</span>
                        {folder && <span className={styles.processJumpPath}>{folder}</span>}
                        {entry.count > 1 && <span className={styles.processFileHits}>×{entry.count}</span>}
                      </button>
                      {inside && onLocateItem && <button
                        type="button"
                        className={styles.processFileLocate}
                        data-acp-process-file-locate={entry.path}
                        aria-label={t('sessions.acpProcessFileLocate')}
                        title={t('sessions.acpProcessFileLocate')}
                        onClick={() => onLocateItem(entry.stepId)}
                      >
                        <Icon name="arrowDown" size={11} />
                      </button>}
                    </div>;
                  })}
                  {remainingFiles > 0 && <button
                    type="button"
                    className={styles.processFilesMore}
                    data-acp-process-files-more=""
                    onClick={() => setFileLimit((current) => current + PROCESS_FILES_PAGE)}
                  >
                    {t('sessions.acpProcessFilesMore', { page: Math.min(PROCESS_FILES_PAGE, remainingFiles), count: remainingFiles })}
                  </button>}
                </div>
              : <p className={styles.processFilesEmpty}>{t('sessions.acpProcessFilesEmpty')}</p>}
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
        </div>
      : previewFailed.length > 0 && <div id={bodyId} className={styles.processBody} data-acp-process-failures="">
          {previewFailed.map(step)}
          {hiddenFailed > 0 && <button type="button" className={styles.processEarlier} data-acp-process-failed-more="" onClick={() => setChoice(true)}>
            <Icon name="alert" size={12} />
            {t('sessions.acpProcessFailedMore', { count: hiddenFailed })}
          </button>}
        </div>}
  </section>;
});

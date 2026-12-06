import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpBackgroundItem, AcpDiffChange, AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { acpStateKey } from '../acpSession';
import { CHANGED_FILES_PAGE } from './AcpChangedFilesStrip';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDiffDrawer } from './AcpDiffDrawer';
import { AcpDuration } from './AcpDuration';
import { AcpTerminalOutput } from './AcpTerminalOutput';
import {
  displayPath,
  fileChipParts,
  formatTokens,
  insideDirectory,
  planPriorityKey,
  planStatusIcon,
  planStatusKey,
  subagentStateKey,
  visibleControls,
} from './acpView';
import {
  createChangedFilesExtractor,
  filterChangedFiles,
  type ChangedFileEntry,
} from './changedFilesModel';
import {
  buildInspectorChangedFiles,
  buildInspectorModel,
  clampInspectorWidth,
  defaultInspectorWidth,
  INSPECTOR_DIFF_MIN_WIDTH,
  INSPECTOR_OVERVIEW_DEFAULT_WIDTH,
  INSPECTOR_OVERVIEW_MAX_WIDTH,
  INSPECTOR_OVERVIEW_MIN_WIDTH,
  resolveInspectorDiffFiles,
  type InspectorBackgroundTask,
  type InspectorSectionId,
  type InspectorSubagentSummary,
} from './inspectorModel';
import {
  latestTurnTimelineSlice,
  resolveActiveTurnItemId,
  type TurnOutlineItem,
} from './turnOutlineModel';
import styles from './AcpInspector.module.css';

const INSPECTOR_FILES_FILTER_THRESHOLD = 10;

/** Shared empty timeline so a session without one keeps a stable identity. */
const EMPTY_TIMELINE: AcpTimelineItem[] = [];

/** The change type a file row carries, as text for assistive tech. */
function changeBadgeKey(change: AcpDiffChange): string {
  switch (change) {
    case 'add': return 'sessions.acpDiffChangeAdd';
    case 'delete': return 'sessions.acpDiffChangeDelete';
    case 'rename': return 'sessions.acpDiffChangeRename';
    case 'copy': return 'sessions.acpDiffChangeCopy';
    case 'binary': return 'sessions.acpDiffChangeBinary';
    case 'patch': return 'sessions.acpDiffChangePatch';
    default: return 'sessions.acpDiffChangeModify';
  }
}

export type AcpInspectorDiffState = {
  /** Whether Diff mode shows only the current turn's files or all session files. */
  scope: 'turn' | 'all';
  /** Optional segmentId (e.g. from a timeline process/subagent strip) preserved for external sync. */
  segmentId?: string | null;
  /** Optional explicit file list override (falls back to snapshot's currentTurn or all changed files). */
  files?: readonly ChangedFileEntry[];
  /** Currently focused file path inside Diff review mode. */
  activePath: string;
};

export type AcpInspectorProps = {
  snapshot: AcpSessionSnapshot;
  live: boolean;
  /** Whether the Inspector panel is visible (false renders null). */
  open?: boolean;
  /** 'docked' sits alongside the conversation timeline; 'overlay' floats on narrow panes. */
  layout?: 'docked' | 'overlay';
  /** Controlled Diff review state; omit to let AcpInspector manage overview <-> diff transitions internally. */
  diffState?: AcpInspectorDiffState | null;
  /** Called whenever Diff review state changes (open file, switch file/scope, or return to overview with null). */
  onDiffStateChange?: (next: AcpInspectorDiffState | null) => void;
  /** Called when the user closes/collapses the Inspector panel. */
  onClose?: () => void;
  /** Scrolls to and highlights an item in the main timeline (step, plan, subagent, or turn user message). */
  onLocateItem?: (itemId: string) => void;
  /** Currently visible/focused timeline item id used to highlight the active turn in Turn Outline. */
  activeItemId?: string | null;
  /** Explicit active turnId override for Turn Outline highlighting. */
  activeTurnId?: string | null;
  /** Stops a host-managed terminal from Background Tasks. */
  onKillTerminal?: (terminalId: string) => Promise<void>;
  /** Cancels an agent-published work item (tool, terminal, or subagent session). */
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  /** Opens a changed file in the external editor. */
  onOpenPath?: (target: string) => Promise<void>;
  /** Launches Twiglane review for the session's worktree. */
  onOpenTwiglane?: () => Promise<void>;
  /** Optional section emphasized/opened on mount. */
  initialSection?: InspectorSectionId;
  /** Reports the real-time docked width in px (0 when closed or overlay) so find layers avoid overlapping Inspector actions. */
  onDockedWidthChange?: (width: number) => void;
};

function backgroundKindIcon(kind: AcpBackgroundItem['kind']) {
  switch (kind) {
    case 'terminal': return 'terminal' as const;
    case 'session': return 'branch' as const;
    case 'tool': return 'tool' as const;
    default: return 'info' as const;
  }
}

function backgroundStateLabel(
  state: string,
  t: (key: string) => string,
): string {
  const lower = state.trim().toLowerCase();
  if (!lower || lower === 'running' || lower === 'in_progress') return t('sessions.acpBackgroundRunning');
  if (lower === 'pending') return t('sessions.acpToolPending');
  if (lower === 'idle' || lower === 'completed' || lower === 'done' || lower === 'exited' || lower === 'released') {
    return t('sessions.acpBackgroundDone');
  }
  return visibleControls(state);
}

function subagentStatusLabel(
  subagent: InspectorSubagentSummary,
  t: (key: string) => string,
): string {
  if (subagent.status === 'failed') return t('sessions.acpSubagentFailed');
  if (subagent.status === 'done') return t('sessions.acpSubagentDone');
  const key = subagentStateKey(subagent.rawState);
  return key === 'sessions.acpSubagentUnknown' ? '' : t(key);
}

function turnStatusLabel(
  status: TurnOutlineItem['status'],
  t: (key: string) => string,
): string {
  switch (status) {
    case 'running': return t('sessions.acpStateRunning');
    case 'waiting': return t('sessions.acpStateWaiting');
    case 'failed': return t('sessions.acpSubagentFailed');
    case 'cancelled': return t('sessions.acpTurnStopped');
    default: return t('sessions.acpSubagentDone');
  }
}

/**
 * One changed file in the Inspector's file list. The row is memoised on the
 * aggregated file record, so a streamed text chunk does not re-render every row.
 */
const InspectorFileRow = memo(function InspectorFileRow({
  entry,
  directory,
  canExternal,
  onOpenDiff,
  onLocate,
  onOpenExternal,
}: {
  entry: ChangedFileEntry;
  directory: string | undefined;
  canExternal: boolean;
  onOpenDiff: (path: string) => void;
  onLocate?: (stepId: string) => void;
  onOpenExternal: (entry: ChangedFileEntry) => void;
}) {
  const { t } = useTranslation();
  const { name, folder } = fileChipParts(directory ?? '', entry.path);
  return <div className={styles.fileRow} role="listitem">
    <button
      type="button"
      className={styles.fileBtn}
      data-acp-inspector-file={entry.path}
      data-change={entry.change}
      title={t('sessions.acpChangedFilesOpenDiff', { path: entry.path })}
      onClick={() => onOpenDiff(entry.path)}
    >
      <span className={styles.fileTop}>
        <span className={styles.changeDot} data-change={entry.change} aria-hidden="true" />
        <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
        <span className={styles.fileName}>{name}</span>
        {(entry.added > 0 || entry.removed > 0) && <span className={styles.deltaStats}>
          {entry.added > 0 && <span className={styles.deltaAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
          {entry.removed > 0 && <span className={styles.deltaRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
        </span>}
      </span>
      {folder && <span className={styles.fileFolder}>{folder}</span>}
    </button>
    <div className={styles.fileRowActions}>
      {onLocate && <button
        type="button"
        className={styles.miniIconBtn}
        data-acp-inspector-file-locate={entry.path}
        aria-label={t('sessions.acpDiffDrawerLocate')}
        title={t('sessions.acpDiffDrawerLocate')}
        onClick={() => onLocate(entry.lastStepId || entry.stepId)}
      >
        <Icon name="arrowDown" size={11} />
      </button>}
      {canExternal && <button
        type="button"
        className={styles.miniIconBtn}
        data-acp-inspector-file-open={entry.path}
        aria-label={t('sessions.acpDiffDrawerOpenExternal')}
        title={t('sessions.acpDiffDrawerOpenExternal')}
        onClick={() => onOpenExternal(entry)}
      >
        <Icon name="arrowUpRight" size={11} />
      </button>}
    </div>
  </div>;
});

/**
 * Right-hand Engineering Inspector for ACP conversations (three-column workspace):
 * aggregates Plan (v1 & v2), Changed Files, Background Tasks, live Subagents, and
 * Turn Outline, and smoothly widens in place into the embedded Diff review view
 * whenever the reader clicks any changed file.
 */
export const AcpInspector = memo(function AcpInspector({
  snapshot,
  live,
  open = true,
  layout = 'docked',
  diffState,
  onDiffStateChange,
  onClose,
  onLocateItem,
  activeItemId = null,
  activeTurnId = null,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenTwiglane,
  initialSection,
  onDockedWidthChange,
}: AcpInspectorProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLElement | null>(null);
  // The element that opened the Diff view, so the keyboard gets its focus back.
  const diffOpenerRef = useRef<HTMLElement | null>(null);
  const diffOpenerPathRef = useRef<string | null>(null);
  const wasDiffModeRef = useRef(false);

  const [internalDiff, setInternalDiff] = useState<AcpInspectorDiffState | null>(null);
  const controlledDiff = diffState !== undefined;
  const activeDiff = controlledDiff ? diffState : internalDiff;

  const updateDiff = useCallback((next: AcpInspectorDiffState | null) => {
    if (!controlledDiff) setInternalDiff(next);
    onDiffStateChange?.(next);
  }, [controlledDiff, onDiffStateChange]);

  const [filesScope, setFilesScope] = useState<'all' | 'turn'>('all');
  const [filesFilter, setFilesFilter] = useState('');
  const [filesLimit, setFilesLimit] = useState(CHANGED_FILES_PAGE);
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<InspectorSectionId>>(() => new Set());
  const [dismissedBgIds, setDismissedBgIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedBgOutputId, setExpandedBgOutputId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState('');
  const [actionError, setActionError] = useState('');
  const [openingTwiglane, setOpeningTwiglane] = useState(false);

  const [overviewWidth, setOverviewWidth] = useState<number | null>(null);
  const [diffWidth, setDiffWidth] = useState<number | null>(null);
  const [parentWidth, setParentWidth] = useState(0);
  const [resizing, setResizing] = useState(false);

  const scopeTablistId = useId();
  const filesPanelId = `${scopeTablistId}-files`;
  const turnTabId = `${scopeTablistId}-turn`;
  const allTabId = `${scopeTablistId}-all`;

  useEffect(() => {
    setDismissedBgIds(new Set());
    setExpandedBgOutputId(null);
    setFilesFilter('');
    setFilesScope('all');
    setFilesLimit(CHANGED_FILES_PAGE);
    setActionError('');
    if (!controlledDiff) setInternalDiff(null);
  }, [snapshot.id, controlledDiff]);

  useEffect(() => {
    if (!initialSection) return;
    setCollapsedSections((current) => {
      if (!current.has(initialSection)) return current;
      const next = new Set(current);
      next.delete(initialSection);
      return next;
    });
  }, [initialSection]);

  // Measure the enclosing pane width so Overview <-> Diff width transitions clamp cleanly.
  useEffect(() => {
    if (!open) return undefined;
    const parent = rootRef.current?.parentElement;
    if (!parent) return undefined;
    const measure = () => setParentWidth(parent.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open]);

  // The changed-file lists are aggregated incrementally: a streamed text chunk leaves
  // every file-touching tool item identical, so nothing is re-aggregated or re-rendered.
  const [extractAllChangedFiles] = useState(createChangedFilesExtractor);
  const [extractTurnChangedFiles] = useState(createChangedFilesExtractor);
  const timeline = snapshot.timeline ?? EMPTY_TIMELINE;
  const allChangedFiles = useMemo(
    () => extractAllChangedFiles(timeline),
    [extractAllChangedFiles, timeline],
  );
  const latestTurn = useMemo(() => latestTurnTimelineSlice(timeline), [timeline]);
  const turnChangedFiles = useMemo(
    () => extractTurnChangedFiles(latestTurn.items),
    [extractTurnChangedFiles, latestTurn],
  );
  const filesSection = useMemo(
    () => buildInspectorChangedFiles(allChangedFiles, turnChangedFiles, latestTurn.turnId),
    [allChangedFiles, turnChangedFiles, latestTurn.turnId],
  );

  // The model reads the timeline and a few snapshot fields, not the snapshot object
  // itself, so an unrelated snapshot update does not rebuild every section.
  const modelInput = useMemo(() => ({
    timeline,
    plans: snapshot.plans,
    plan: snapshot.plan,
    background: snapshot.background,
    terminals: snapshot.terminals,
    state: snapshot.state,
    pending: snapshot.pending,
    lastTurnReason: snapshot.lastTurnReason,
  }), [
    timeline,
    snapshot.plans,
    snapshot.plan,
    snapshot.background,
    snapshot.terminals,
    snapshot.state,
    snapshot.pending,
    snapshot.lastTurnReason,
  ]);

  const model = useMemo(
    () => buildInspectorModel(modelInput, { live, dismissedBackgroundIds: dismissedBgIds }, filesSection),
    [modelInput, live, dismissedBgIds, filesSection],
  );

  const activeTurnItemId = useMemo(
    () => resolveActiveTurnItemId(model.turns, activeItemId, activeTurnId),
    [model.turns, activeItemId, activeTurnId],
  );

  const effectiveFilesScope = filesScope === 'turn' && model.files.hasDistinctTurnScope ? 'turn' : 'all';
  const scopedFiles = effectiveFilesScope === 'turn' ? model.files.currentTurn : model.files.all;
  const scopedSummary = effectiveFilesScope === 'turn' ? model.files.currentTurnSummary : model.files.allSummary;

  const filteredFiles = useMemo(
    () => (scopedFiles.length > INSPECTOR_FILES_FILTER_THRESHOLD
      ? filterChangedFiles(scopedFiles, filesFilter, snapshot.directory)
      : scopedFiles),
    [scopedFiles, filesFilter, snapshot.directory],
  );

  // The list is paged so a turn that edited hundreds of files keeps the DOM bounded.
  const visibleFiles = useMemo(() => filteredFiles.slice(0, filesLimit), [filteredFiles, filesLimit]);
  const remainingFiles = filteredFiles.length - visibleFiles.length;

  const diffFiles = useMemo(
    () => resolveInspectorDiffFiles(snapshot, model.files, activeDiff),
    [snapshot, model.files, activeDiff],
  );

  const canToggleDiffScope = Boolean(
    activeDiff && model.files.all.length > 0 && (
      model.files.hasDistinctTurnScope
      || (activeDiff.segmentId && (activeDiff.scope === 'all' || model.files.all.length > diffFiles.length))
    ),
  );

  const inDiffMode = Boolean(activeDiff && diffFiles.length > 0);
  const mode: 'overview' | 'diff' = inDiffMode ? 'diff' : 'overview';

  // Leaving the Diff view gives the keyboard back to the row that opened it.
  useEffect(() => {
    if (inDiffMode) {
      wasDiffModeRef.current = true;
      return;
    }
    if (!wasDiffModeRef.current) return;
    wasDiffModeRef.current = false;
    const opener = diffOpenerRef.current;
    const path = diffOpenerPathRef.current;
    diffOpenerRef.current = null;
    diffOpenerPathRef.current = null;
    if (opener?.isConnected) {
      opener.focus({ preventScroll: true });
      return;
    }
    if (!path) return;
    const row = rootRef.current
      ? [...rootRef.current.querySelectorAll<HTMLElement>('[data-acp-inspector-file]')]
        .find((node) => node.dataset.acpInspectorFile === path)
      : null;
    row?.focus({ preventScroll: true });
  }, [inDiffMode]);

  // The narrow Inspector floats over the conversation: a click outside it closes it.
  useEffect(() => {
    if (layout !== 'overlay' || !open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      const root = rootRef.current;
      if (root?.contains(target)) return;
      // The stage bar's own menu/toggle owns the open state: a pointerdown there must not
      // close the Inspector before its menu item runs.
      if (target instanceof Element && target.closest('[data-tool="inspector"], [data-tool="more"], [role="menu"]')) return;
      onClose?.();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [layout, open, onClose]);

  const handleInspectorKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return;
    if (layout !== 'overlay') return;
    event.preventDefault();
    event.stopPropagation();
    onClose?.();
  }, [layout, onClose]);

  const resolvedWidth = useMemo(() => {
    if (layout === 'overlay' && mode === 'diff') return undefined;
    const raw = mode === 'diff'
      ? (diffWidth ?? defaultInspectorWidth('diff', parentWidth))
      : (overviewWidth ?? defaultInspectorWidth('overview', parentWidth));
    return clampInspectorWidth(raw, mode, parentWidth);
  }, [layout, mode, diffWidth, overviewWidth, parentWidth]);
  const widthLimits = useMemo(() => ({
    min: clampInspectorWidth(mode === 'diff' ? INSPECTOR_DIFF_MIN_WIDTH : INSPECTOR_OVERVIEW_MIN_WIDTH, mode, parentWidth),
    max: clampInspectorWidth(mode === 'diff' ? Number.MAX_SAFE_INTEGER : INSPECTOR_OVERVIEW_MAX_WIDTH, mode, parentWidth),
  }), [mode, parentWidth]);
  const setWidth = useCallback((width: number) => {
    const next = clampInspectorWidth(width, mode, parentWidth);
    if (mode === 'diff') setDiffWidth(next);
    else setOverviewWidth(next);
  }, [mode, parentWidth]);

  const reportedDockedWidth = open && layout === 'docked'
    ? (resolvedWidth ?? INSPECTOR_OVERVIEW_DEFAULT_WIDTH)
    : 0;
  const onDockedWidthChangeRef = useRef(onDockedWidthChange);
  onDockedWidthChangeRef.current = onDockedWidthChange;
  useEffect(() => {
    onDockedWidthChangeRef.current?.(reportedDockedWidth);
  }, [reportedDockedWidth]);
  useEffect(() => () => {
    onDockedWidthChangeRef.current?.(0);
  }, []);

  const toggleSection = useCallback((section: InspectorSectionId) => {
    setCollapsedSections((current) => {
      const next = new Set(current);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  }, []);

  const isSectionOpen = (section: InspectorSectionId) => !collapsedSections.has(section);

  const setFilesScopeAndReset = useCallback((scope: 'all' | 'turn') => {
    setFilesScope(scope);
    setFilesLimit(CHANGED_FILES_PAGE);
  }, []);

  const setFilesFilterAndReset = useCallback((value: string) => {
    setFilesFilter(value);
    setFilesLimit(CHANGED_FILES_PAGE);
  }, []);

  // The scope tabs are one tablist: the arrow keys move between them.
  const handleScopeTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = effectiveFilesScope === 'turn' ? 'all' : 'turn';
    setFilesScopeAndReset(next);
    document.getElementById(next === 'turn' ? turnTabId : allTabId)?.focus();
  }, [effectiveFilesScope, setFilesScopeAndReset, turnTabId, allTabId]);

  const openFileDiff = useCallback((path: string, scope: 'all' | 'turn' = effectiveFilesScope) => {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    diffOpenerRef.current = active instanceof HTMLElement ? active : null;
    diffOpenerPathRef.current = path;
    updateDiff({
      scope: scope === 'turn' && model.files.hasDistinctTurnScope ? 'turn' : 'all',
      segmentId: null,
      activePath: path,
    });
  }, [effectiveFilesScope, model.files.hasDistinctTurnScope, updateDiff]);

  const handleStopBackgroundTask = useCallback((task: InspectorBackgroundTask) => {
    if (!task.stopTarget) return;
    let promise: Promise<void> | null = null;
    if (task.stopTarget.kind === 'killTerminal' && onKillTerminal) {
      promise = onKillTerminal(task.stopTarget.terminalId);
    } else if (task.stopTarget.kind === 'cancelWorkItem' && onCancelWorkItem) {
      promise = onCancelWorkItem(task.stopTarget.workKind, task.stopTarget.target, task.stopTarget.subagent);
    }
    if (!promise) return;
    setStoppingId(task.id);
    setActionError('');
    void promise
      .catch((value) => setActionError(String((value as { message?: string })?.message ?? value ?? '')))
      .finally(() => setStoppingId(''));
  }, [onKillTerminal, onCancelWorkItem]);

  const handleOpenExternal = useCallback((entry: ChangedFileEntry) => {
    if (!onOpenPath) return;
    setActionError('');
    if (!snapshot.directory || !insideDirectory(snapshot.directory, entry.path)) {
      setActionError(t('sessions.acpDiffDrawerOpenMissing'));
      return;
    }
    void onOpenPath(entry.path).catch((value) => {
      const reason = String((value as { message?: string })?.message ?? value ?? '');
      setActionError(t('sessions.acpDiffDrawerOpenFailed', { path: displayPath(snapshot.directory, entry.path), reason }));
    });
  }, [onOpenPath, snapshot.directory, t]);

  const handleOpenTwiglane = useCallback(() => {
    if (!onOpenTwiglane || openingTwiglane) return;
    setActionError('');
    setOpeningTwiglane(true);
    void onOpenTwiglane()
      .catch((value) => setActionError(String((value as { message?: string })?.message ?? value ?? '')))
      .finally(() => setOpeningTwiglane(false));
  }, [onOpenTwiglane, openingTwiglane]);

  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    if (layout === 'overlay' && mode === 'diff') return;
    const panel = rootRef.current;
    if (!panel) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panel.getBoundingClientRect().width;
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      setWidth(startWidth + (startX - moveEvent.clientX));
    };

    const onUp = () => {
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function resizeWithKeyboard(event: React.KeyboardEvent<HTMLDivElement>) {
    const current = resolvedWidth ?? defaultInspectorWidth(mode, parentWidth);
    const next = event.key === 'ArrowLeft'
      ? current + 16
      : event.key === 'ArrowRight'
        ? current - 16
        : event.key === 'Home'
          ? widthLimits.min
          : event.key === 'End'
            ? widthLimits.max
            : null;
    if (next == null) return;
    event.preventDefault();
    setWidth(next);
  }

  function resetResize() {
    if (mode === 'diff') setDiffWidth(null);
    else setOverviewWidth(null);
  }

  if (!open) return null;

  const canStopTask = (task: InspectorBackgroundTask) => Boolean(
    task.stopTarget && (
      (task.stopTarget.kind === 'killTerminal' && onKillTerminal)
      || (task.stopTarget.kind === 'cancelWorkItem' && onCancelWorkItem)
    ),
  );

  const activeUsage = snapshot.info?.usage ?? null;
  const usagePercent = activeUsage && activeUsage.size > 0
    ? Math.min(100, Math.round((activeUsage.used / activeUsage.size) * 100))
    : null;

  // A closed or failed connection leaves the panel showing the last known state.
  const transportPhase = snapshot.transport?.phase;
  const stale = !live || transportPhase === 'closed' || transportPhase === 'failed';

  return <aside
    ref={rootRef}
    className={styles.inspector}
    style={resolvedWidth != null ? { width: resolvedWidth } : undefined}
    data-acp-inspector=""
    data-mode={mode}
    data-layout={layout}
    data-resizing={resizing || undefined}
    data-has-content={model.hasContent || undefined}
    role="complementary"
    aria-label={t('sessions.acpInspectorTitle', '控制台')}
    onKeyDown={handleInspectorKeyDown}
  >
    {!(layout === 'overlay' && mode === 'diff') && <div
      className={styles.resizer}
      data-acp-inspector-resizer=""
      role="separator"
      aria-orientation="vertical"
      aria-label={t('sessions.acpInspectorResize', '拖拽或用方向键、Home/End 调整控制台宽度，双击重置')}
      title={t('sessions.acpInspectorResize', '拖拽或用方向键、Home/End 调整控制台宽度，双击重置')}
      aria-valuenow={resolvedWidth ?? INSPECTOR_OVERVIEW_DEFAULT_WIDTH}
      aria-valuemin={widthLimits.min}
      aria-valuemax={widthLimits.max}
      aria-keyshortcuts="ArrowLeft ArrowRight Home End"
      tabIndex={0}
      onPointerDown={startResize}
      onKeyDown={resizeWithKeyboard}
      onDoubleClick={resetResize}
    />}

    {inDiffMode && activeDiff
      ? <AcpDiffDrawer
        open
        embedded
        files={diffFiles}
        activePath={activeDiff.activePath}
        directory={snapshot.directory}
        scope={canToggleDiffScope ? activeDiff.scope : undefined}
        allFilesCount={model.files.all.length}
        onToggleScope={canToggleDiffScope
          ? () => {
              const nextScope = activeDiff.scope === 'all' ? 'turn' : 'all';
              const nextFiles = resolveInspectorDiffFiles(snapshot, model.files, {
                scope: nextScope,
                segmentId: activeDiff.segmentId,
                files: activeDiff.files,
              });
              const keepPath = nextFiles.some((item) => item.path === activeDiff.activePath)
                ? activeDiff.activePath
                : (nextFiles[0]?.path ?? activeDiff.activePath);
              updateDiff({
                scope: nextScope,
                segmentId: activeDiff.segmentId ?? null,
                ...(activeDiff.segmentId && activeDiff.files ? { files: activeDiff.files } : {}),
                activePath: keepPath,
              });
            }
          : undefined}
        onSelectPath={(path) => updateDiff({ ...activeDiff, activePath: path })}
        onBackToOverview={() => updateDiff(null)}
        onClose={() => {
          updateDiff(null);
          if (layout === 'overlay') onClose?.();
        }}
        onLocateStep={onLocateItem
          ? (stepId) => {
              if (layout === 'overlay') onClose?.();
              onLocateItem(stepId);
            }
          : undefined}
        onOpenPath={onOpenPath}
        onOpenTwiglane={onOpenTwiglane}
      />
      : <>
        <header className={styles.header} data-acp-inspector-header="">
          <div className={styles.headerTitleGroup}>
            <Icon name="columns" size={14} className={styles.headerIcon} />
            <span className={styles.headerTitle}>{t('sessions.acpInspectorTitle', '控制台')}</span>
            <div className={styles.headerSummaryPills}>
              {model.counts.background > 0 && <span
                className={styles.headerPill}
                data-tone="running"
                title={t('sessions.acpBackgroundTasks', { count: model.counts.background })}
              >
                <span className={styles.pulseDot} aria-hidden="true" />
                {model.counts.background}
              </span>}
              {model.counts.files > 0 && <span
                className={styles.headerPill}
                title={t('sessions.acpChangedFilesSummary', { count: model.counts.files })}
              >
                <Icon name="file" size={10} />
                {model.counts.files}
              </span>}
            </div>
          </div>
          <div className={styles.headerActions}>
            {onClose && <button
              type="button"
              className={styles.iconBtn}
              data-acp-inspector-close=""
              aria-label={t('sessions.acpInspectorClose', '收起控制台')}
              title={t('sessions.acpInspectorClose', '收起控制台')}
              onClick={onClose}
            >
              <Icon name="close" size={13} />
            </button>}
          </div>
          {stale && <p className={styles.headerStale} data-acp-inspector-stale="">
            {t('sessions.acpInspectorStale')}
          </p>}
        </header>

        <div className={styles.body} data-acp-inspector-body="">
          {actionError && <p className={styles.inlineError} role="alert" data-acp-inspector-error="">{actionError}</p>}

          {/* 1. Plan Section (v1 & v2 compatible) */}
          {model.plan.plans.length > 0 && <section
            className={styles.section}
            data-section="plan"
            data-acp-inspector-section="plan"
            data-open={isSectionOpen('plan') || undefined}
            aria-label={t('sessions.acpInspectorPlan', '任务计划')}
          >
            <div className={styles.sectionHead}>
              <button
                type="button"
                className={styles.sectionToggle}
                aria-expanded={isSectionOpen('plan')}
                onClick={() => toggleSection('plan')}
              >
                <Icon name="chevronRight" size={11} className={styles.sectionChevron} />
                <Icon name={model.plan.finished ? 'check' : 'list'} size={12} className={styles.sectionIcon} />
                <span className={styles.sectionTitle}>{t('sessions.acpInspectorPlan', '任务计划')}</span>
                <span
                  className={styles.sectionBadge}
                  data-tone={model.plan.finished ? 'done' : 'running'}
                >
                  {model.plan.completedSteps}/{model.plan.totalSteps}
                </span>
              </button>
              {model.plan.activePlan?.itemId && onLocateItem && <button
                type="button"
                className={styles.miniIconBtn}
                data-acp-inspector-plan-locate=""
                aria-label={t('sessions.acpBackgroundLocate')}
                title={t('sessions.acpBackgroundLocate')}
                onClick={() => onLocateItem(model.plan.activePlan!.itemId!)}
              >
                <Icon name="arrowUpRight" size={11} />
              </button>}
            </div>

            {isSectionOpen('plan') && <div className={styles.sectionBody}>
              {model.plan.plans.map((group) => <div key={group.id} className={styles.planBlock} data-acp-inspector-plan-group={group.id}>
                {group.total > 0 && <div className={styles.planProgressRow}>
                  <span
                    className={styles.planProgressBar}
                    data-finished={group.finished || undefined}
                    role="progressbar"
                    aria-label={t('sessions.acpPlanProgress')}
                    aria-valuemin={0}
                    aria-valuemax={group.total}
                    aria-valuenow={group.done}
                  >
                    <span className={styles.planProgressFill} style={{ width: `${group.progress}%` }} />
                  </span>
                  <span className={styles.planProgressPct}>{group.progress}%</span>
                </div>}
                {group.entries.length > 0 && <ol className={styles.planSteps}>
                  {group.entries.map((entry, index) => <li
                    key={`${group.id}:${index}`}
                    className={styles.planStep}
                    data-status={entry.status}
                    data-priority={entry.priority}
                  >
                    <span className={styles.planStepGlyph} aria-label={t(planStatusKey(entry.status))}>
                      <Icon name={planStatusIcon(entry.status)} size={10} />
                    </span>
                    <span className={styles.planStepText}>{entry.content}</span>
                    {entry.priority === 'high' && entry.status !== 'completed' && <span className={styles.planPriorityTag}>
                      {t(planPriorityKey(entry.priority))}
                    </span>}
                  </li>)}
                </ol>}
                {group.entries.length === 0 && group.markdown && <p className={styles.planMarkdownNote}>
                  {group.markdown}
                </p>}
              </div>)}
            </div>}
          </section>}

          {/* 2. Changed Files Section */}
          {model.files.all.length > 0 && <section
            className={styles.section}
            data-section="files"
            data-acp-inspector-section="files"
            data-open={isSectionOpen('files') || undefined}
            aria-label={t('sessions.acpChangedFilesTitle')}
          >
            <div className={styles.sectionHead}>
              <button
                type="button"
                className={styles.sectionToggle}
                aria-expanded={isSectionOpen('files')}
                onClick={() => toggleSection('files')}
              >
                <Icon name="chevronRight" size={11} className={styles.sectionChevron} />
                <Icon name="file" size={12} className={styles.sectionIcon} />
                <span className={styles.sectionTitle}>{t('sessions.acpChangedFilesTitle')}</span>
                <span className={styles.sectionBadge}>{scopedSummary.files}</span>
              </button>
              <div className={styles.sectionMetaRight}>
                {(scopedSummary.added > 0 || scopedSummary.removed > 0) && <span className={styles.deltaStats}>
                  {scopedSummary.added > 0 && <span className={styles.deltaAdded}>{t('sessions.acpDiffAdded', { count: scopedSummary.added })}</span>}
                  {scopedSummary.removed > 0 && <span className={styles.deltaRemoved}>{t('sessions.acpDiffRemoved', { count: scopedSummary.removed })}</span>}
                </span>}
                {onOpenTwiglane && <button
                  type="button"
                  className={styles.sectionActionBtn}
                  data-tone="accent"
                  data-acp-inspector-twiglane=""
                  disabled={openingTwiglane}
                  title={t('sessions.acpDiffDrawerTwiglane')}
                  onClick={handleOpenTwiglane}
                >
                  <Icon name="branch" size={11} />
                </button>}
              </div>
            </div>

            {isSectionOpen('files') && <div className={styles.sectionBody}>
              {model.files.hasDistinctTurnScope && <div className={styles.filesToolbar}>
                <div
                  className={styles.scopeTabs}
                  role="tablist"
                  aria-label={t('sessions.acpChangedFilesTitle')}
                  onKeyDown={handleScopeTabKeyDown}
                >
                  <button
                    type="button"
                    role="tab"
                    id={turnTabId}
                    aria-controls={filesPanelId}
                    aria-selected={effectiveFilesScope === 'turn'}
                    tabIndex={effectiveFilesScope === 'turn' ? 0 : -1}
                    className={styles.scopeTab}
                    data-active={effectiveFilesScope === 'turn' || undefined}
                    data-acp-inspector-files-scope="turn"
                    onClick={() => setFilesScopeAndReset('turn')}
                  >
                    {t('sessions.acpDiffDrawerScopeTurn')} ({model.files.currentTurn.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id={allTabId}
                    aria-controls={filesPanelId}
                    aria-selected={effectiveFilesScope === 'all'}
                    tabIndex={effectiveFilesScope === 'all' ? 0 : -1}
                    className={styles.scopeTab}
                    data-active={effectiveFilesScope === 'all' || undefined}
                    data-acp-inspector-files-scope="all"
                    onClick={() => setFilesScopeAndReset('all')}
                  >
                    {t('sessions.acpDiffDrawerScopeAll', { count: model.files.all.length })}
                  </button>
                </div>
              </div>}

              <div
                id={filesPanelId}
                role={model.files.hasDistinctTurnScope ? 'tabpanel' : undefined}
                aria-labelledby={model.files.hasDistinctTurnScope
                  ? (effectiveFilesScope === 'turn' ? turnTabId : allTabId)
                  : undefined}
                className={styles.filesPanel}
              >
              {scopedFiles.length > INSPECTOR_FILES_FILTER_THRESHOLD && <div className={styles.searchBox}>
                <Icon name="search" size={11} />
                <input
                  type="search"
                  className={styles.searchInput}
                  data-acp-inspector-files-filter=""
                  value={filesFilter}
                  aria-label={t('sessions.acpDiffDrawerFilter')}
                  placeholder={t('sessions.acpDiffDrawerFilter')}
                  onChange={(event) => setFilesFilterAndReset(event.target.value)}
                />
                {filesFilter && <button
                  type="button"
                  className={styles.miniIconBtn}
                  aria-label={t('sessions.acpProcessFilesFilterClear')}
                  onClick={() => setFilesFilterAndReset('')}
                >
                  <Icon name="close" size={10} />
                </button>}
              </div>}

              {visibleFiles.length > 0
                ? <>
                  <div className={styles.fileList} role="list">
                  {visibleFiles.map((entry) => <InspectorFileRow
                    key={entry.path}
                    entry={entry}
                    directory={snapshot.directory}
                    canExternal={Boolean(onOpenPath && snapshot.directory && insideDirectory(snapshot.directory, entry.path))}
                    onOpenDiff={openFileDiff}
                    onLocate={onLocateItem}
                    onOpenExternal={handleOpenExternal}
                  />)}
                  </div>
                  {remainingFiles > 0 && <button
                    type="button"
                    className={styles.filesMore}
                    data-acp-inspector-files-more=""
                    onClick={() => setFilesLimit((current) => current + CHANGED_FILES_PAGE)}
                  >
                    {t('sessions.acpProcessFilesMore', {
                      page: Math.min(CHANGED_FILES_PAGE, remainingFiles),
                      count: remainingFiles,
                    })}
                  </button>}
                </>
                : <p className={styles.emptyFilterNote}>{t('sessions.acpProcessFilesEmpty')}</p>}
              </div>
            </div>}
          </section>}

          {/* 3. Background Tasks Section */}
          {model.background.length > 0 && <section
            className={styles.section}
            data-section="background"
            data-acp-inspector-section="background"
            data-acp-background=""
            data-open={isSectionOpen('background') || undefined}
            aria-label={t('sessions.acpBackgroundTasks', { count: model.background.length })}
          >
            <div className={styles.sectionHead}>
              <button
                type="button"
                className={styles.sectionToggle}
                data-acp-background-toggle=""
                aria-expanded={isSectionOpen('background')}
                onClick={() => toggleSection('background')}
              >
                <Icon name="chevronRight" size={11} className={styles.sectionChevron} />
                <span className={styles.pulseDot} aria-hidden="true" />
                <span className={styles.sectionTitle}>{t('sessions.acpInspectorBackground', '后台任务')}</span>
                <span className={styles.sectionBadge} data-tone="running">{model.background.length}</span>
              </button>
              {isSectionOpen('background') && model.background.length > 1 && <button
                type="button"
                className={styles.sectionActionBtn}
                data-acp-background-clear=""
                onClick={() => {
                  setDismissedBgIds((current) => {
                    const next = new Set(current);
                    for (const entry of model.background) next.add(entry.id);
                    return next;
                  });
                  setExpandedBgOutputId(null);
                }}
              >
                {t('sessions.acpBackgroundDismissAll')}
              </button>}
            </div>

            {isSectionOpen('background') && <ul className={styles.bgList} data-acp-background-list="">
              {model.background.map((task) => {
                const showOutput = Boolean(task.terminal && expandedBgOutputId === task.id);
                const displayTitle = visibleControls(task.title);
                const stateText = task.rawState ? backgroundStateLabel(task.rawState, t) : '';
                return <li
                  key={`${task.kind}:${task.id}`}
                  className={styles.bgItem}
                  data-background-kind={task.kind}
                  data-background-id={task.id}
                >
                  <div className={styles.bgTop}>
                    <Icon name={backgroundKindIcon(task.kind)} size={12} className={styles.bgGlyph} />
                    <span
                      className={styles.bgName}
                      data-mono={task.kind === 'terminal' || task.title === task.id || undefined}
                      title={displayTitle}
                    >
                      {displayTitle}
                    </span>
                    {stateText && <span className={styles.bgState} data-running={task.running || undefined}>
                      {stateText}
                    </span>}
                  </div>
                  <div className={styles.bgActions}>
                    {task.terminal && <button
                      type="button"
                      className={styles.bgActionBtn}
                      data-acp-background-output={task.id}
                      aria-expanded={showOutput}
                      onClick={() => setExpandedBgOutputId((current) => (current === task.id ? null : task.id))}
                    >
                      <Icon name="terminal" size={11} />
                      <span>{t(showOutput ? 'sessions.acpBackgroundHideOutput' : 'sessions.acpBackgroundOutput')}</span>
                    </button>}
                    {task.timelineItemId && onLocateItem && <button
                      type="button"
                      className={styles.miniIconBtn}
                      data-acp-background-locate={task.id}
                      aria-label={t('sessions.acpBackgroundLocate')}
                      title={t('sessions.acpBackgroundLocate')}
                      onClick={() => onLocateItem(task.timelineItemId!)}
                    >
                      <Icon name="arrowUpRight" size={11} />
                    </button>}
                    <AcpCopyButton text={task.title} label={t('sessions.acpBackgroundCopy')} />
                    {canStopTask(task) && <button
                      type="button"
                      className={styles.bgActionBtn}
                      data-tone="danger"
                      data-acp-background-stop={task.id}
                      disabled={stoppingId === task.id}
                      onClick={() => handleStopBackgroundTask(task)}
                    >
                      <Icon name="square" size={10} />
                      <span>{t('sessions.acpTerminalKill')}</span>
                    </button>}
                    <button
                      type="button"
                      className={styles.miniIconBtn}
                      data-acp-background-dismiss={task.id}
                      aria-label={t('sessions.acpBackgroundDismiss')}
                      title={t('sessions.acpBackgroundDismiss')}
                      onClick={() => {
                        setDismissedBgIds((current) => new Set(current).add(task.id));
                        if (expandedBgOutputId === task.id) setExpandedBgOutputId(null);
                      }}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </div>
                  {showOutput && task.terminal && <div className={styles.bgConsole}>
                    <AcpTerminalOutput
                      terminalId={task.terminal.terminalId}
                      terminal={task.terminal}
                      live={live}
                      active
                      onKill={onKillTerminal ?? (async () => {})}
                      onCancel={onCancelWorkItem ? (terminalId) => onCancelWorkItem('terminal', terminalId, null) : undefined}
                      shownCommand={task.title}
                    />
                  </div>}
                </li>;
              })}
            </ul>}
          </section>}

          {/* 4. Subagents Live View Section */}
          {model.subagents.length > 0 && <section
            className={styles.section}
            data-section="subagents"
            data-acp-inspector-section="subagents"
            data-open={isSectionOpen('subagents') || undefined}
            aria-label={t('sessions.acpInspectorSubagents', '子代理')}
          >
            <div className={styles.sectionHead}>
              <button
                type="button"
                className={styles.sectionToggle}
                aria-expanded={isSectionOpen('subagents')}
                onClick={() => toggleSection('subagents')}
              >
                <Icon name="chevronRight" size={11} className={styles.sectionChevron} />
                <Icon name="branch" size={12} className={styles.sectionIcon} />
                <span className={styles.sectionTitle}>{t('sessions.acpInspectorSubagents', '子代理')}</span>
                <span
                  className={styles.sectionBadge}
                  data-tone={model.counts.activeSubagents > 0 ? 'running' : undefined}
                >
                  {model.counts.activeSubagents > 0
                    ? `${model.counts.activeSubagents}/${model.counts.subagents}`
                    : model.counts.subagents}
                </span>
              </button>
            </div>

            {isSectionOpen('subagents') && <div className={styles.subagentList} role="list">
              {model.subagents.map((sub) => {
                const title = sub.title || t('sessions.acpSubagentFallback');
                const stateLabel = subagentStatusLabel(sub, t);
                return <div
                  key={sub.id}
                  className={styles.subagentCard}
                  data-status={sub.status}
                  data-acp-inspector-subagent={sub.sessionId}
                  role="listitem"
                >
                  <button
                    type="button"
                    className={styles.subagentCardBtn}
                    title={title}
                    onClick={() => onLocateItem?.(sub.id)}
                  >
                    <span className={styles.subagentCardTop}>
                      <span className={styles.statusDot} data-status={sub.status} aria-hidden="true" />
                      <span className={styles.subagentCardTitle}>{title}</span>
                      {stateLabel && <span className={styles.subagentCardStatus} data-status={sub.status}>
                        {stateLabel}
                      </span>}
                    </span>
                    {sub.livePreview && <span className={styles.subagentCardPreview} title={sub.livePreview}>
                      {sub.livePreview}
                    </span>}
                    <span className={styles.subagentCardMetrics}>
                      <AcpDuration
                        sessionId={snapshot.id}
                        id={sub.id}
                        running={sub.status === 'running'}
                        kind="card"
                      />
                      {sub.stepCount > 0 && <span>{t('sessions.acpSubagentSteps', { count: sub.stepCount })}</span>}
                      {sub.changedFilesCount > 0 && <span>{t('sessions.acpProcessFiles', { count: sub.changedFilesCount })}</span>}
                      {sub.tokensUsed > 0 && <span>{formatTokens(sub.tokensUsed)}</span>}
                    </span>
                  </button>
                  {sub.canCancel && sub.status === 'running' && onCancelWorkItem && <button
                    type="button"
                    className={`${styles.miniIconBtn} ${styles.subagentCardCancel}`}
                    data-tone="danger"
                    data-acp-inspector-subagent-cancel={sub.sessionId}
                    disabled={stoppingId === sub.sessionId}
                    aria-label={t('sessions.acpCancelItem')}
                    title={t('sessions.acpCancelItem')}
                    onClick={() => {
                      setStoppingId(sub.sessionId);
                      setActionError('');
                      void onCancelWorkItem('session', sub.sessionId, null)
                        .catch((value) => setActionError(String((value as { message?: string })?.message ?? value ?? '')))
                        .finally(() => setStoppingId(''));
                    }}
                  >
                    <Icon name="square" size={10} />
                  </button>}
                </div>;
              })}
            </div>}
          </section>}

          {/* 5. Turn Outline Section */}
          {model.turns.length > 0 && <section
            className={styles.section}
            data-section="turns"
            data-acp-inspector-section="turns"
            data-open={isSectionOpen('turns') || undefined}
            aria-label={t('sessions.acpInspectorTurns', '对话轮次')}
          >
            <div className={styles.sectionHead}>
              <button
                type="button"
                className={styles.sectionToggle}
                aria-expanded={isSectionOpen('turns')}
                onClick={() => toggleSection('turns')}
              >
                <Icon name="chevronRight" size={11} className={styles.sectionChevron} />
                <Icon name="chat" size={12} className={styles.sectionIcon} />
                <span className={styles.sectionTitle}>{t('sessions.acpInspectorTurns', '对话轮次')}</span>
                <span className={styles.sectionBadge}>{model.turns.length}</span>
              </button>
            </div>

            {isSectionOpen('turns') && <ol className={styles.turnList} data-acp-inspector-turn-list="">
              {model.turns.map((turn) => {
                const isActive = activeTurnItemId === turn.itemId;
                const promptText = turn.prompt || t('sessions.acpInspectorTurnEmpty', '（含附件消息）');
                return <li key={turn.itemId}>
                  <button
                    type="button"
                    className={styles.turnBtn}
                    data-acp-inspector-turn={turn.turnId}
                    data-turn-index={turn.index}
                    data-status={turn.status}
                    data-active={isActive || undefined}
                    aria-current={isActive ? 'location' : undefined}
                    title={promptText}
                    onClick={() => onLocateItem?.(turn.itemId)}
                  >
                    <span className={styles.turnIndex}>#{turn.index}</span>
                    <span className={styles.turnMain}>
                      <span className={styles.turnPrompt}>{promptText}</span>
                      {(turn.changedFilesCount > 0 || turn.stepCount > 0 || turn.subagentCount > 0) && <span className={styles.turnMeta}>
                        {turn.changedFilesCount > 0 && <span className={styles.turnMetaChip}>
                          <Icon name="file" size={10} />
                          {turn.changedFilesCount}
                        </span>}
                        {turn.stepCount > 0 && <span className={styles.turnMetaChip}>
                          {t('sessions.acpSubagentSteps', { count: turn.stepCount })}
                        </span>}
                        {turn.subagentCount > 0 && <span className={styles.turnMetaChip}>
                          <Icon name="branch" size={10} />
                          {turn.subagentCount}
                        </span>}
                      </span>}
                    </span>
                    <span className={styles.turnStatusWrap} title={turnStatusLabel(turn.status, t)}>
                      <span className={styles.statusDot} data-status={turn.status} aria-hidden="true" />
                    </span>
                  </button>
                </li>;
              })}
            </ol>}
          </section>}

          {/* Quiet / Empty Session Overview when no engineering artifacts exist yet */}
          {!model.hasContent && <div className={styles.quietState} data-acp-inspector-empty="">
            <div className={styles.quietHead}>
              <Icon name="sparkle" size={14} className={styles.headerIcon} />
              <span>{t('sessions.acpInspectorEmptyTitle', '会话概览')}</span>
            </div>
            <p className={styles.quietHint}>
              {t('sessions.acpInspectorEmptyHint', '任务计划、改动文件、后台任务、子代理与多轮目录会在对话推进时自动汇聚于此。')}
            </p>
            <dl className={styles.quietFacts}>
              <div className={styles.quietFact}>
                <dt className={styles.quietFactLabel}>{t('sessions.acpInspectorStatus', '状态')}</dt>
                <dd className={styles.quietFactValue}>{t(acpStateKey(snapshot.state))}</dd>
              </div>
              {snapshot.directory && <div className={styles.quietFact}>
                <dt className={styles.quietFactLabel}>{t('sessions.acpInspectorDirectory', '目录')}</dt>
                <dd className={styles.quietFactValue} title={snapshot.directory}>
                  {displayPath(undefined, snapshot.directory)}
                </dd>
              </div>}
              {usagePercent != null && activeUsage && <div className={styles.quietFact}>
                <dt className={styles.quietFactLabel}>{t('sessions.acpTelemetryContext')}</dt>
                <dd className={styles.quietFactValue}>
                  {formatTokens(activeUsage.used)} / {formatTokens(activeUsage.size)} ({usagePercent}%)
                </dd>
              </div>}
            </dl>
          </div>}
        </div>
      </>}
  </aside>;
});

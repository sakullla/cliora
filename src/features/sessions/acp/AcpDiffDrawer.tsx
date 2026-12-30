import { reviewStatus } from './diffCommentsModel';
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { MatchedText } from '../../../components/MatchedText';
import { SearchField } from '../../../components/SearchField';
import { scrollStripWithWheel } from '../../../lib/horizontalWheel';
import { modLabel } from '../../../lib/shortcut';
import { useDiffFind } from './AcpDiffFind';
import { writeClipboard } from '../../../lib/clipboard';
import { distinctPaths } from '../../../lib/paths';
import { formatUnifiedPatch } from '../../../lib/textDiff';
import type { AcpDiffChange, AcpHunkRange, AcpHunkRevertResult, AcpReviewFileDiff, AcpReviewScope, GitHunkActionResult } from '../../../types/acp';
import type { WorkbenchMenuNode } from '../workbenchMenuModel';
import { AcpDiff, type AcpDiffHunkNav, type AcpDiffHunkReview } from './AcpDiff';
import { AcpMoreMenu, useMenuCopy } from './AcpMoreMenu';
import { insideDirectory } from './acpView';
import { AcpRepositoryRootContext, changedFileLabel, changedFilePath } from './repositoryPath';
import { CHANGED_FILES_FILTER_THRESHOLD, diffChangeLetter, fileHighlightQuery, filterChangedFiles, type AcpFilesScope, type ChangedFileEntry } from './changedFilesModel';
import { readDiffViewMode, subscribeDiffViewMode, writeDiffViewMode, type DiffHunkRange } from './diffHunksModel';
import { AcpSessionContext } from './acpImageCache';
import {
  AcpDiffCommentsContext,
  commentsForPath,
  commentsToSend,
  formatDiffReviewComments,
  normalizeReviewPath,
  reconcileDiffComments,
} from './diffCommentsModel';
import { keepDiffHunks, unkeepDiffHunk, useKeptHunkHashes } from './diffKeptModel';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/**
 * Hunk review of the turn/all scopes on checkpoint-net diffs (ADR-1). Present
 * only for a local Git session with checkpoints; SSH, endpoint and non-Git
 * sessions pass nothing and keep the tool-reported diffs without actions.
 */
export type AcpDiffDrawerReview = {
  scope: AcpReviewScope;
  /** Loads one file's checkpoint-net or worktree diff. */
  load: (scope: AcpReviewScope, path: string) => Promise<AcpReviewFileDiff>;
  /** Reverts one reviewed hunk and reports the host's outcome. */
  revertHunk: (scope: AcpReviewScope, review: AcpReviewFileDiff, hunk: AcpHunkRange) => Promise<AcpHunkRevertResult>;
  /** Optional single-hunk Git stage/unstage handlers for worktree scope (R3). */
  stageHunk?: (review: AcpReviewFileDiff, hunk: AcpHunkRange) => Promise<GitHunkActionResult>;
  unstageHunk?: (review: AcpReviewFileDiff, hunk: AcpHunkRange) => Promise<GitHunkActionResult>;
  /** Why rejecting cannot run right now (a turn is running). */
  busyReason?: string | null;
  /** Changes whenever files may have changed (a revert, an undo, a finished turn). */
  revision: number;
  /** File reject: the existing single-file checkpoint revert with its preview. */
  onRejectFile?: (path: string) => void;
  /** Scope reject: the existing whole-turn revert with its preview. */
  onRejectScope?: (scope: AcpReviewScope) => void;
};

type NetDiffState = { fileKey: string; revision: string; data: AcpReviewFileDiff | null };

/** Standalone docked drawer width bounds (matches CSS min/default and pointer resize). */
const DIFF_DRAWER_MIN_WIDTH = 320;
const DIFF_DRAWER_DEFAULT_MAX_WIDTH = 620;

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

function diffNoticeKey(change: AcpDiffChange): string {
  switch (change) {
    case 'delete': return 'sessions.acpDiffDelete';
    case 'rename': return 'sessions.acpDiffRename';
    case 'copy': return 'sessions.acpDiffCopy';
    case 'binary': return 'sessions.acpDiffBinary';
    case 'patch': return 'sessions.acpDiffPartial';
    default: return '';
  }
}

export type AcpDiffDrawerProps = {
  open: boolean;
  files: readonly ChangedFileEntry[];
  activePath: string | null;
  /** The embedded drawer shares its filter with the overview for this scope. */
  fileQuery?: string;
  onFileQueryChange?: (value: string) => void;
  directory?: string;
  /** 'auto' docks side-by-side on >= 1040px and overlays below; 'overlay' always overlays. */
  mode?: 'auto' | 'overlay';
  /** Embedded inside AcpInspector without a duplicate outer frame, border, or resizer. */
  embedded?: boolean;
  /** Optional "Back to Overview" action shown in the header when embedded inside AcpInspector. */
  onBackToOverview?: () => void;
  /** Optional scope switch between current turn, all conversation files, and real Git worktree changes. */
  scope?: AcpFilesScope;
  availableScopes?: readonly AcpFilesScope[];
  filesByScope?: Record<AcpFilesScope, readonly ChangedFileEntry[]>;
  allFilesCount?: number;
  worktreeFilesCount?: number;
  worktreeBranch?: string | null;
  worktreeLoading?: boolean;
  worktreeDiffLoading?: boolean;
  worktreeDiffError?: string | null;
  onRefreshWorktree?: () => void;
  onRetryWorktreeDiff?: (path: string) => void;
  onChangeScope?: (scope: AcpFilesScope, path?: string) => void;
  onToggleScope?: () => void;
  onSelectPath: (path: string) => void;
  onClose: () => void;
  onLocateStep?: (stepId: string) => void;
  onOpenPath?: (target: string) => Promise<void>;
  /** Launches Twiglane review for this session's worktree (local or remote SSH). */
  onOpenTwiglane?: () => Promise<void>;
  /** Fallback action surfaced inline when launching Twiglane fails. */
  onOpenCompanionTerminal?: () => void | Promise<void>;
  /** Optional single-file checkpoint revert preview trigger (R5). */
  onRevertFile?: (path: string) => void;
  revertBusy?: boolean;
  /** Hunk revert on checkpoint-net diffs; absent for worktree scope and non-local sessions. */
  review?: AcpDiffDrawerReview | null;
  /** Worktree paths Git does not track yet; their status letter reads `?`. */
  untrackedPaths?: ReadonlySet<string>;
  /** Fired when the user manually scrolls the diff content so Follow Mode yields cleanly. */
  onUserScrollDiff?: () => void;
  /** Optional Follow Mode status/resume banner rendered at the top of the diff drawer. */
  followBanner?: ReactNode;
};

export const AcpDiffDrawer = memo(function AcpDiffDrawer({
  open,
  files,
  activePath,
  fileQuery,
  onFileQueryChange,
  directory,
  mode = 'auto',
  embedded = false,
  onBackToOverview,
  scope,
  availableScopes,
  filesByScope,
  allFilesCount = 0,
  worktreeFilesCount = 0,
  worktreeBranch = null,
  worktreeLoading = false,
  worktreeDiffLoading = false,
  worktreeDiffError = null,
  onRefreshWorktree,
  onRetryWorktreeDiff,
  onChangeScope,
  onToggleScope,
  onSelectPath,
  onClose,
  onLocateStep,
  onOpenPath,
  onOpenTwiglane,
  onOpenCompanionTerminal,
  onRevertFile,
  revertBusy = false,
  review = null,
  untrackedPaths,
  onUserScrollDiff,
  followBanner = null,
}: AcpDiffDrawerProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const sessionId = useContext(AcpSessionContext);
  const repositoryRoot = useContext(AcpRepositoryRootContext);
  const commentsCtx = useContext(AcpDiffCommentsContext);
  const comments = commentsCtx?.comments ?? [];
  const [commentsListOpen, setCommentsListOpen] = useState(false);
  const [commentTarget, setCommentTarget] = useState<{ id: string; path: string; scope: AcpFilesScope } | null>(null);
  const clearCommentTarget = useCallback(() => setCommentTarget(null), []);
  const [clearTarget, setClearTarget] = useState<typeof comments | null>(null);
  const confirmClear = clearTarget === comments;
  const [commentsNotice, setCommentsNotice] = useState<'' | 'inserted' | 'failed' | 'changed'>('');
  const [checkingComments, setCheckingComments] = useState(false);
  const [copyCommentsResult, setCopyCommentsResult] = useState<'' | 'copied' | 'failed'>('');
  const copyCommentsTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyCommentsTimerRef.current), []);

  const drawerRef = useRef<HTMLElement | null>(null);
  const fileListRef = useRef<HTMLDivElement | null>(null);
  const fileStripRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const [localFilter, setLocalFilter] = useState('');
  const filter = fileQuery ?? localFilter;
  const setFilter = onFileQueryChange ?? setLocalFilter;
  const canFilter = files.length > CHANGED_FILES_FILTER_THRESHOLD || Boolean(filter);
  const highlight = fileHighlightQuery(filter);
  const [openError, setOpenError] = useState('');
  const [openErrorKind, setOpenErrorKind] = useState<'' | 'twiglane' | 'external'>('');
  const [opening, setOpening] = useState(false);
  const [openingTwiglane, setOpeningTwiglane] = useState(false);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [parentWidth, setParentWidth] = useState(0);
  const [resizing, setResizing] = useState(false);
  const [wrap, setWrap] = useState(true);
  const viewMode = useSyncExternalStore(subscribeDiffViewMode, readDiffViewMode, () => 'unified' as const);
  const hunkNavRef = useRef<AcpDiffHunkNav | null>(null);
  const [copyResult, copyFromMenu] = useMenuCopy();

  const filtered = useMemo(
    () => (filter.trim() ? filterChangedFiles(files, filter, directory, (path) => (
      changedFileLabel(changedFilePath(directory, repositoryRoot, path, scope === 'worktree'))
    )) : [...files]),
    [files, filter, directory, repositoryRoot, scope],
  );

  // Tabs have no second line for the folder. Keep the shortest unique suffix
  // stable even when filtering temporarily removes one of two matching names.
  const tabNames = useMemo(() => distinctPaths(files.map(entry => entry.path), 1), [files]);

  const activeEntry = useMemo(() => {
    if (!files.length) return null;
    if (activePath) {
      const exact = files.find((entry) => entry.path === activePath);
      if (exact) return exact;
    }
    return filtered[0] ?? files[0] ?? null;
  }, [files, filtered, activePath]);

  const activeIndex = activeEntry ? filtered.findIndex((entry) => entry.path === activeEntry.path) : -1;

  useEffect(() => {
    if (commentTarget && (!open || activeEntry?.path !== commentTarget.path || (scope ?? 'all') !== commentTarget.scope)) {
      clearCommentTarget();
    }
  }, [open, activeEntry?.path, scope, commentTarget, clearCommentTarget]);

  // Checkpoint-net diff of the active file (ADR-1): reloaded whenever the scope,
  // the file or the review revision changes; the last answer stays shown
  // meanwhile so a refresh after a revert does not flash the tool diffs.
  const reviewRef = useRef(review);
  reviewRef.current = review;
  const [net, setNet] = useState<NetDiffState | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [pendingHash, setPendingHash] = useState<string | null>(null);
  const [stagingHash, setStagingHash] = useState<string | null>(null);
  const [activeHunks, setActiveHunks] = useState<readonly DiffHunkRange[]>([]);
  const reviewScope = review?.scope ?? null;
  const netFileKey = open && reviewScope && activeEntry ? `${reviewScope}\u0000${activeEntry.path}` : '';
  const netRevision = `${review?.revision ?? 0}:${reloadNonce}`;
  useEffect(() => {
    const current = reviewRef.current;
    if (!netFileKey || !current || !activeEntry) {
      setNet(null);
      return undefined;
    }
    let cancelled = false;
    void current.load(current.scope, activeEntry.path)
      .then((data) => { if (!cancelled) setNet({ fileKey: netFileKey, revision: netRevision, data }); })
      .catch(() => { if (!cancelled) setNet({ fileKey: netFileKey, revision: netRevision, data: null }); });
    return () => { cancelled = true; };
    // activeEntry.path is part of netFileKey; the loader is read through a ref.
  }, [netFileKey, netRevision]);
  const netDiff = net && net.fileKey === netFileKey && net.data?.available ? net.data : null;
  // A file created in this turn/scope whose sole hunk was rejected no longer exists on
  // disk or in the base checkpoint (host reports `not_found`): show a reverted/deleted
  // state instead of falling back to the tool's creation diff (R1, ADR-10).
  const netRevertedAbsent = Boolean(
    net && net.fileKey === netFileKey && net.data && !net.data.available && net.data.reason === 'not_found',
  );
  const keptHashes = useKeptHunkHashes(sessionId, netDiff?.path ?? '');

  // One authoritative comparison per path. Do not anchor notes to an older tool
  // step while waiting for an updated checkpoint or a worktree response.
  const commentSession = commentsCtx?.sessionId;
  useLayoutEffect(() => {
    if (!open || !commentSession || !activeEntry || worktreeDiffLoading || worktreeDiffError) return;
    if (netFileKey && (net?.fileKey !== netFileKey || net.revision !== netRevision)) return;
    const check = (before: string | null, after: string) =>
      reconcileDiffComments(commentSession, activeEntry.path, directory, before, after,
        reviewScope ?? scope);
    if (netDiff) check(netDiff.baseText, netDiff.currentText ?? '');
    else if (netRevertedAbsent) check(null, '');
    else {
      const latest = activeEntry.diffs.at(-1);
      if (latest && !latest.partial && !latest.truncated && !latest.isBinary) check(latest.oldText, latest.newText);
    }
  }, [open, activeEntry, commentSession, directory, net, netDiff, netFileKey, netRevision, netRevertedAbsent, worktreeDiffLoading, worktreeDiffError, reviewScope, scope]);

  useEffect(() => {
    setPendingHash(null);
    setStagingHash(null);
    setActiveHunks([]);
  }, [netFileKey]);

  useEffect(() => {
    setOpenError('');
    setOpenErrorKind('');
  }, [activeEntry?.path, open, reviewScope]);

  const rejectHunk = useCallback((range: DiffHunkRange) => {
    const current = reviewRef.current;
    if (!current || !netDiff || pendingHash || stagingHash) return;
    setOpenError('');
    setOpenErrorKind('');
    setPendingHash(range.hash);
    const hunk: AcpHunkRange = { oldStart: range.oldStart, oldCount: range.oldCount, newStart: range.newStart, newCount: range.newCount };
    void current.revertHunk(current.scope, netDiff, hunk)
      .then((result) => {
        if (result.status === 'reverted') return;
        if (result.status === 'turn_busy') setOpenError(t('sessions.acpDiffHunkBusy'));
        else if (result.status === 'conflict') setOpenError(t('sessions.acpDiffHunkConflict'));
        else setOpenError(t('sessions.acpDiffHunkUnavailable'));
        setReloadNonce((value) => value + 1);
      })
      .catch((value) => {
        setOpenError(String((value as { message?: string })?.message ?? value ?? ''));
        setReloadNonce((value) => value + 1);
      })
      .finally(() => setPendingHash(null));
  }, [netDiff, pendingHash, stagingHash, t]);

  const runGitHunkAction = useCallback((kind: 'stage' | 'unstage', range: DiffHunkRange) => {
    const current = reviewRef.current;
    const fn = kind === 'stage' ? current?.stageHunk : current?.unstageHunk;
    if (!current || !fn || !netDiff || pendingHash || stagingHash) return;
    setOpenError('');
    setOpenErrorKind('');
    setStagingHash(range.hash);
    const hunk: AcpHunkRange = { oldStart: range.oldStart, oldCount: range.oldCount, newStart: range.newStart, newCount: range.newCount };
    void fn(netDiff, hunk)
      .then((result) => {
        if (result.status === 'applied') {
          setReloadNonce((value) => value + 1);
          return;
        }
        if (result.status === 'conflict') setOpenError(t('sessions.acpDiffHunkConflict'));
        else setOpenError(result.reason || t('sessions.acpDiffHunkUnavailable'));
        setReloadNonce((value) => value + 1);
      })
      .catch((value) => {
        setOpenError(String((value as { message?: string })?.message ?? value ?? ''));
        setReloadNonce((value) => value + 1);
      })
      .finally(() => setStagingHash(null));
  }, [netDiff, pendingHash, stagingHash, t]);

  const hunkReview = useMemo<AcpDiffHunkReview | null>(() => {
    if (!netDiff || !review) return null;
    const keptPath = netDiff.path;
    return {
      kept: keptHashes,
      disabledReason: review.busyReason ?? null,
      pendingHash,
      stagingHash,
      onReject: rejectHunk,
      onKeep: (range) => { keepDiffHunks(sessionId, [{ path: keptPath, hash: range.hash }]); },
      onUnkeep: (range) => { unkeepDiffHunk(sessionId, keptPath, range.hash); },
      onStage: review.stageHunk ? (range) => runGitHunkAction('stage', range) : undefined,
      onUnstage: review.unstageHunk ? (range) => runGitHunkAction('unstage', range) : undefined,
      onHunks: setActiveHunks,
    };
  }, [netDiff, review, keptHashes, pendingHash, stagingHash, rejectHunk, runGitHunkAction, sessionId]);

  useEffect(() => {
    if (!comments.length) setCommentsListOpen(false);
    setClearTarget(null);
  }, [comments]);

  useEffect(() => {
    if (!confirmClear) return undefined;
    const timer = window.setTimeout(() => setClearTarget(null), 3200);
    return () => window.clearTimeout(timer);
  }, [confirmClear]);

  useEffect(() => {
    if (!commentsNotice) return undefined;
    const timer = window.setTimeout(() => setCommentsNotice(''), 4000);
    return () => window.clearTimeout(timer);
  }, [commentsNotice]);

  const revealSelectedFile = useCallback(() => {
    const strip = fileStripRef.current;
    const tab = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (tab && tab.offsetWidth) {
      if (strip?.contains(document.activeElement)) tab.focus({ preventScroll: true });
      tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else {
      const list = fileListRef.current;
      if (list && list.contains(document.activeElement) && document.activeElement !== list) {
        list.focus({ preventScroll: true });
      }
      list?.querySelector<HTMLElement>('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, []);

  useLayoutEffect(() => {
    if (open && activeIndex >= 0) revealSelectedFile();
  }, [open, activeEntry?.path, activeIndex, revealSelectedFile]);

  useEffect(() => {
    if (!open) {
      setLocalFilter('');
      setOpenError('');
      return;
    }
    drawerRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    const strip = fileStripRef.current;
    if (!strip) return;
    const wheel = (event: WheelEvent) => scrollStripWithWheel(strip, event);
    strip.addEventListener('wheel', wheel, { passive: false });
    return () => strip.removeEventListener('wheel', wheel);
  }, [open, embedded, files.length > 1]);

  const hasActiveEntry = Boolean(activeEntry);
  // The file list and the file strip trade places with the width; keep the open file in view.
  useLayoutEffect(() => {
    if (!open || !hasActiveEntry) return undefined;
    const drawer = drawerRef.current;
    if (!drawer) return undefined;
    revealSelectedFile();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(revealSelectedFile);
    observer.observe(drawer);
    return () => observer.disconnect();
  }, [open, hasActiveEntry, revealSelectedFile]);

  useEffect(() => {
    if (!open || !hasActiveEntry || embedded || mode === 'overlay') return undefined;
    const parent = drawerRef.current?.parentElement;
    if (!parent) return undefined;
    const measure = () => setParentWidth(parent.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open, hasActiveEntry, embedded, mode]);

  const maxDrawerWidth = parentWidth >= 1040
    ? Math.max(360, Math.round(parentWidth * 0.72))
    : DIFF_DRAWER_DEFAULT_MAX_WIDTH;
  const defaultDrawerWidth = parentWidth > 0
    ? Math.min(Math.round(parentWidth * 0.48), DIFF_DRAWER_DEFAULT_MAX_WIDTH)
    : DIFF_DRAWER_DEFAULT_MAX_WIDTH;
  const resolvedDrawerWidth = Math.max(
    DIFF_DRAWER_MIN_WIDTH,
    Math.min(maxDrawerWidth, customWidth ?? defaultDrawerWidth),
  );

  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    if (embedded || mode === 'overlay') return;
    const drawer = drawerRef.current;
    const parent = drawer?.parentElement;
    if (!drawer || !parent || parent.clientWidth < 1040) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = drawer.getBoundingClientRect().width;
    const maxW = Math.max(360, Math.round(parent.clientWidth * 0.72));
    setResizing(true);
    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.max(DIFF_DRAWER_MIN_WIDTH, Math.min(maxW, Math.round(startWidth + (startX - moveEvent.clientX))));
      setCustomWidth(next);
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
    if (embedded || mode === 'overlay') return;
    const measured = drawerRef.current ? Math.round(drawerRef.current.getBoundingClientRect().width) : 0;
    const current = measured > 0 ? measured : resolvedDrawerWidth;
    const next = event.key === 'ArrowLeft'
      ? current + 16
      : event.key === 'ArrowRight'
        ? current - 16
        : event.key === 'Home'
          ? DIFF_DRAWER_MIN_WIDTH
          : event.key === 'End'
            ? maxDrawerWidth
            : null;
    if (next == null) return;
    event.preventDefault();
    event.stopPropagation();
    setCustomWidth(Math.max(DIFF_DRAWER_MIN_WIDTH, Math.min(maxDrawerWidth, next)));
  }

  const find = useDiffFind(
    drawerRef,
    open && activeEntry ? JSON.stringify([scope, activeEntry.path, !!netDiff]) : '',
    netDiff ? 1 : activeEntry?.diffs.length ?? 0,
    onUserScrollDiff,
  );
  if (!open || !activeEntry) return null;

  const activePathParts = changedFilePath(directory, repositoryRoot, activeEntry.path, scope === 'worktree');
  const { name: activeName, folder: activeFolder } = activePathParts;
  const shownPath = changedFileLabel(activePathParts);
  const hasMultiple = files.length > 1;
  const canStepPrev = filtered.length > 1 && activeIndex !== 0;
  const canStepNext = activeIndex < filtered.length - 1;
  // The narrow Inspector swaps the sidebar for a pill strip; both are tab patterns.
  const hasFileStrip = embedded && hasMultiple;
  const optionId = (index: number) => `${listId}-option-${index}`;
  const pillId = (index: number) => `${listId}-pill-${index}`;
  const contentPanelId = `${listId}-content`;
  const activeOptionId = activeIndex >= 0 ? optionId(activeIndex) : undefined;
  const isWorktreeScope = scope === 'worktree';
  const canLocateEntry = Boolean(onLocateStep && !isWorktreeScope && activeEntry.stepId && activeEntry.stepId !== 'worktree');
  // A loaded net diff is what is on disk now, so its counts replace the tool-reported ones.
  const shownAdded = netRevertedAbsent ? 0 : netDiff ? activeHunks.reduce((sum, range) => sum + range.newCount, 0) : activeEntry.added;
  const shownRemoved = netRevertedAbsent ? 0 : netDiff ? activeHunks.reduce((sum, range) => sum + range.oldCount, 0) : activeEntry.removed;

  function scopeLabel(value: AcpFilesScope): string {
    if (value === 'worktree') {
      return isZh
        ? (worktreeFilesCount > 0 ? `工作树 (${worktreeFilesCount})` : '工作树')
        : (worktreeFilesCount > 0 ? `Worktree (${worktreeFilesCount})` : 'Worktree');
    }
    if (value === 'all') return t('sessions.acpDiffDrawerScopeAll', { count: allFilesCount });
    return t('sessions.acpDiffDrawerScopeTurn');
  }

  // Typing never changes the file under review. If it is outside the filtered
  // set, the first deliberate step enters at the nearest end of that set.
  function stepFile(delta: -1 | 1) {
    if (!filtered.length) return;
    const last = filtered.length - 1;
    const next = activeIndex < 0 ? (delta > 0 ? 0 : last) : Math.max(0, Math.min(last, activeIndex + delta));
    const path = filtered[next].path;
    if (path !== activeEntry?.path) onSelectPath(path);
  }

  function focusFileChoice() {
    const strip = fileStripRef.current;
    if (strip?.clientWidth) strip.querySelector<HTMLButtonElement>('[role="tab"][tabindex="0"]')?.focus();
    else fileListRef.current?.focus();
  }

  function onFileViewBlur(event: React.FocusEvent<HTMLElement>) {
    const previous = event.target;
    // Container queries swap the two controls. Only follow a control hidden by
    // layout, never a click outside or a move to a different editor.
    if (event.relatedTarget || !previous.isConnected || previous.getClientRects().length) return;
    const wasField = previous instanceof HTMLInputElement
      && previous.matches('[data-acp-diff-strip-filter], [data-acp-diff-drawer-filter]');
    if (!wasField && !fileListRef.current?.contains(previous) && !fileStripRef.current?.contains(previous)) return;
    const start = wasField ? previous.selectionStart : null;
    const end = wasField ? previous.selectionEnd : null;
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body || !drawerRef.current?.getClientRects().length) return;
      if (!wasField) {
        focusFileChoice();
        return;
      }
      const next = drawerRef.current.querySelector<HTMLInputElement>(
        fileStripRef.current?.clientWidth ? '[data-acp-diff-strip-filter]' : '[data-acp-diff-drawer-filter]',
      );
      next?.focus({ preventScroll: true });
      if (start != null && end != null) next?.setSelectionRange(start, end);
    });
  }

  function handleFileKey(event: React.KeyboardEvent<HTMLDivElement>, horizontal: boolean) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229
      || event.ctrlKey || event.metaKey || event.altKey || !filtered.length) return;
    const { key } = event;
    const before = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const after = horizontal ? 'ArrowRight' : 'ArrowDown';
    if (![before, after, 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (key === 'Home' || key === 'End') {
      const next = filtered[key === 'Home' ? 0 : filtered.length - 1];
      if (next.path !== activeEntry?.path) onSelectPath(next.path);
    } else stepFile(key === before ? -1 : 1);
  }

  function fileSearch(strip: boolean) {
    if (!canFilter) return null;
    return <div className={strip ? inspectorStyles.diffStripFilterWrap : styles.diffDrawerFilterWrap}>
      <SearchField
        type="search"
        size="sm"
        inputData={strip ? { 'data-acp-diff-strip-filter': '' } : { 'data-acp-diff-drawer-filter': '' }}
        value={filter}
        label={t('sessions.acpDiffDrawerFilter')}
        placeholder={t('sessions.acpDiffDrawerFilter')}
        onChange={setFilter}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key === 'Escape' && !filter) {
            event.preventDefault();
            event.stopPropagation();
            focusFileChoice();
            return;
          }
          if (!filtered.length || !['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === 'Enter') {
            if (event.repeat) return;
            if (activeIndex < 0) onSelectPath(filtered[0].path);
            focusFileChoice();
          } else stepFile(event.key === 'ArrowUp' ? -1 : 1);
        }}
      />
    </div>;
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (find.handleKey(event, textPieces.length > 0)) return;
    if (event.key === 'Escape') {
      const target = event.target as HTMLElement | null;
      if (target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.tagName === 'SELECT') return;
      event.preventDefault();
      event.stopPropagation();
      if (embedded && onBackToOverview) onBackToOverview();
      else onClose();
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.ctrlKey && !event.metaKey) {
      const target = event.target as HTMLElement | null;
      const inInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.tagName === 'SELECT';
      const inDiffContent = !!target?.closest('[data-acp-diff-content], [data-acp-diff-comments-list]');
      if (!event.altKey && (inInput || inDiffContent)) return;
      if (filtered.length > 1 || (filtered.length === 1 && activeIndex < 0)) {
        event.preventDefault();
        stepFile(event.key === 'ArrowUp' ? -1 : 1);
      }
      return;
    }
    if (!event.defaultPrevented && !event.nativeEvent.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = event.target as HTMLElement | null;
      const isEditable = Boolean(
        target
        && (target.isContentEditable
          || target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')),
      );
      if (isEditable || target?.closest('[data-content="diff"]')) return;
      const hunkDelta: -1 | 1 | 0 = event.key === ']' || (event.key === 'F7' && !event.shiftKey)
        ? 1
        : event.key === '[' || (event.key === 'F7' && event.shiftKey)
          ? -1
          : 0;
      if (hunkDelta !== 0) {
        // One comparison is stepped from the toolbar's side; separate pieces keep their own buttons.
        const nav = hunkNavRef.current;
        if (nav && nav.count > 1) {
          event.preventDefault();
          event.stopPropagation();
          nav.step(hunkDelta);
          return;
        }
        const selector = hunkDelta > 0 ? '[data-diff-hunk-next]' : '[data-diff-hunk-prev]';
        const button = drawerRef.current?.querySelector<HTMLButtonElement>(selector);
        if (button && !button.disabled) {
          event.preventDefault();
          event.stopPropagation();
          button.click();
        } else {
          // A single hunk has no previous/next controls but F7 still locates it.
          const only = drawerRef.current?.querySelector<HTMLElement>('[data-diff-hunk-index="0"]');
          if (only) {
            event.preventDefault();
            event.stopPropagation();
            only.scrollIntoView({ block: 'center', inline: 'nearest' });
          }
        }
      }
    }
  }

  function handleExternalOpen(entry: ChangedFileEntry) {
    if (!onOpenPath || opening) return;
    setOpenError('');
    setOpenErrorKind('');
    const rel = changedFileLabel(changedFilePath(directory, repositoryRoot, entry.path, isWorktreeScope));
    if (!directory || !insideDirectory(directory, entry.path)) {
      setOpenErrorKind('external');
      setOpenError(t('sessions.acpDiffDrawerOpenMissing'));
      return;
    }
    setOpening(true);
    void onOpenPath(entry.path)
      .catch((value) => {
        const reason = String((value as { message?: string })?.message ?? value ?? '');
        setOpenErrorKind('external');
        setOpenError(`${t('sessions.acpDiffDrawerOpenFailed', { path: rel, reason })} ${t('sessions.acpDiffDrawerOpenMissing')}`);
      })
      .finally(() => setOpening(false));
  }

  function handleOpenTwiglane() {
    if (!onOpenTwiglane || openingTwiglane) return;
    setOpenError('');
    setOpenErrorKind('');
    setOpeningTwiglane(true);
    void onOpenTwiglane()
      .catch((value) => {
        setOpenErrorKind('twiglane');
        setOpenError(String((value as { message?: string })?.message ?? value ?? ''));
      })
      .finally(() => setOpeningTwiglane(false));
  }

  function handleFallback(action?: () => void | Promise<void>) {
    if (!action) return;
    void Promise.resolve(action()).catch((value) => {
      setOpenError(String((value as { message?: string })?.message ?? value ?? ''));
    });
  }

  const showMultiScopeSwitch = Boolean(availableScopes && availableScopes.length > 1 && onChangeScope && scope);
  const showToggleScope = Boolean(!showMultiScopeSwitch && onToggleScope && scope && allFilesCount > 0);
  const hasScopeControl = showMultiScopeSwitch || showToggleScope;
  const updatingHunk = Boolean(pendingHash || stagingHash);
  const keptCount = activeHunks.filter((range) => keptHashes.has(range.hash)).length;
  const reviewed = netDiff && activeHunks.length > 1 ? { kept: keptCount, total: activeHunks.length } : null;
  const fileCommentCount = commentsForPath(comments, activeEntry.path, directory ?? commentsCtx?.directory)
    .filter((note) => !note.scope || note.scope === (netDiff ? reviewScope ?? scope : scope ?? 'all')).length;
  const worktreeUnread = isWorktreeScope && Boolean(worktreeDiffError);
  // What the body compares: the net change on disk, or the pieces the tools reported.
  const textPieces = worktreeUnread || netRevertedAbsent ? []
    : netDiff ? [{ path: activeEntry.path, oldText: netDiff.baseText, newText: netDiff.currentText ?? '', oldPath: null }]
      : activeEntry.diffs.filter((piece) => !piece.isBinary);
  const separatePieces = !netDiff && activeEntry.diffs.length > 1;
  const netLabel = netDiff && reviewScope !== 'worktree'
    ? t(reviewScope === 'turn' ? 'sessions.acpDiffNetTurn' : 'sessions.acpDiffNetAll') : '';

  /** Everything beside moving between files, the scope and closing. */
  function moreNodes(entry: ChangedFileEntry): WorkbenchMenuNode[] {
    const nodes: WorkbenchMenuNode[] = [];
    const divider = (id: string) => nodes.push({ kind: 'divider', id });
    const nav = hunkNavRef.current;
    if (nav && nav.count > 1) nodes.push({
      kind: 'action', id: 'hunk-next', icon: 'chevronDown', shortcut: '] / F7',
      label: t(nav.unreviewed ? 'sessions.acpDiffHunkNextUnreviewed' : 'sessions.acpDiffHunkNext'),
      onSelect: () => nav.step(1),
    }, {
      kind: 'action', id: 'hunk-prev', icon: 'chevronUp', shortcut: '[ / ⇧F7',
      label: t('sessions.acpDiffHunkPrev'),
      onSelect: () => nav.step(-1),
    });
    divider('view');
    if (textPieces.length > 0) nodes.push({
      kind: 'action', id: 'find', icon: 'search', shortcut: `${modLabel}+F`,
      label: t('sessions.acpDiffFind'), onSelect: find.show,
    }, {
      kind: 'action', id: 'split-view', icon: 'columns', checked: viewMode === 'split', ariaPressed: viewMode === 'split',
      label: t('sessions.acpDiffSplitView'),
      onSelect: () => writeDiffViewMode(viewMode === 'split' ? 'unified' : 'split'),
    }, {
      kind: 'action', id: 'wrap', icon: 'list', checked: wrap, ariaPressed: wrap,
      label: t('sessions.acpDiffWrap'),
      onSelect: () => setWrap(!wrap),
    });
    divider('copy');
    if (textPieces.length > 0) nodes.push({
      kind: 'action', id: 'copy-patch', icon: 'copy', label: t('sessions.acpDiffCopyPatch'),
      onSelect: () => copyFromMenu(textPieces.map((piece) => formatUnifiedPatch(piece.path, piece.oldText, piece.newText, { oldPath: piece.oldPath })).join('\n')),
    });
    // Separate pieces copy their own text from their headings.
    if (textPieces.length === 1 && !separatePieces) nodes.push({
      kind: 'action', id: 'copy-new', icon: 'clipboard', label: t('sessions.acpDiffCopyNew'),
      onSelect: () => copyFromMenu(textPieces[0].newText),
    });
    nodes.push({
      kind: 'action', id: 'copy-path', icon: 'link', label: t('sessions.acpDiffDrawerCopyPath'),
      onSelect: () => copyFromMenu(shownPath),
    });
    divider('open');
    if (onOpenTwiglane) nodes.push({
      kind: 'action', id: 'twiglane', icon: 'branch', disabled: openingTwiglane, title: t('sessions.reviewHint'),
      label: t(openingTwiglane ? 'sessions.acpDiffDrawerTwiglaneOpening' : 'sessions.acpDiffDrawerTwiglane'),
      dataAttrs: { 'data-acp-diff-drawer-twiglane': '' },
      onSelect: handleOpenTwiglane,
    });
    if (onOpenPath) nodes.push({
      kind: 'action', id: 'open-external', icon: 'arrowUpRight', disabled: opening,
      label: t('sessions.acpDiffDrawerOpenExternal'),
      onSelect: () => handleExternalOpen(entry),
    });
    if (canLocateEntry && onLocateStep) nodes.push({
      kind: 'action', id: 'locate', icon: 'search', label: t('sessions.acpDiffDrawerLocate'),
      onSelect: () => onLocateStep(entry.lastStepId || entry.stepId),
    });
    if (isWorktreeScope && onRefreshWorktree) nodes.push({
      kind: 'action', id: 'refresh', icon: 'refresh', disabled: worktreeLoading,
      label: t('sessions.acpDiffDrawerRefreshWorktree'),
      dataAttrs: { 'data-acp-worktree-refresh': '' },
      onSelect: onRefreshWorktree,
    });
    divider('review');
    if (netDiff && review && activeHunks.length > 0) {
      nodes.push({
        kind: 'action', id: 'file-keep', icon: 'check', title: t('sessions.acpDiffFileKeepHint'),
        label: t('sessions.acpDiffFileKeep'),
        disabled: updatingHunk || keptCount === activeHunks.length,
        onSelect: () => keepDiffHunks(sessionId, activeHunks.map((range) => ({ path: netDiff.path, hash: range.hash }))),
      });
      if (!onRevertFile && review.onRejectFile) nodes.push({
        kind: 'action', id: 'file-reject', icon: 'close', danger: true,
        title: review.busyReason || t('sessions.acpDiffFileRejectHint'),
        label: t('sessions.acpDiffFileReject'),
        disabled: updatingHunk || Boolean(review.busyReason),
        onSelect: () => review.onRejectFile?.(entry.path),
      });
    }
    if (onRevertFile) nodes.push({
      kind: 'action', id: 'revert-file', icon: 'records', title: t('sessions.acpDiffRevertFileHint'),
      label: t('sessions.acpDiffRevertFile'),
      disabled: updatingHunk || revertBusy,
      onSelect: () => onRevertFile(entry.path),
    });
    if (review?.onRejectScope) nodes.push({
      kind: 'action', id: 'scope-reject', icon: 'close', danger: true, title: review.busyReason || undefined,
      label: t(review.scope === 'turn' ? 'sessions.acpDiffScopeRejectTurn' : 'sessions.acpDiffScopeRejectAll'),
      disabled: updatingHunk || Boolean(review.busyReason),
      onSelect: () => review.onRejectScope?.(review.scope),
    });
    return nodes.map((node) => (node.kind === 'action'
      ? { ...node, dataAttrs: { 'data-acp-diff-more-item': node.id, ...node.dataAttrs } } : node));
  }

  function errorNodes(entry: ChangedFileEntry): WorkbenchMenuNode[] {
    const nodes: WorkbenchMenuNode[] = [];
    if (onOpenPath) nodes.push({
      kind: 'action', id: 'open', icon: 'arrowUpRight', disabled: opening,
      label: t('sessions.acpDiffDrawerOpenExternal'),
      dataAttrs: { 'data-acp-diff-error-open': '' },
      onSelect: () => handleExternalOpen(entry),
    });
    nodes.push({
      kind: 'action', id: 'copy', icon: 'copy',
      label: t('sessions.acpDiffDrawerCopyPath'),
      dataAttrs: { 'data-acp-diff-error-copy': '' },
      onSelect: () => copyFromMenu(shownPath),
    });
    return nodes;
  }

  /** "发送全部批注": one Markdown block into the composer draft; nothing is sent. */
  async function handleSendAllComments() {
    if (!commentsCtx?.onInsertDraft || checkingComments) return;
    const batch = commentsToSend(commentsCtx.comments);
    const markdown = formatDiffReviewComments(batch, directory ?? commentsCtx.directory);
    if (!markdown) return;
    if (commentsCtx.checkReview) {
      setCheckingComments(true);
      try {
        if (!await commentsCtx.checkReview(markdown)) {
          setCommentsNotice('changed');
          return;
        }
      } finally {
        setCheckingComments(false);
      }
    }
    if (commentsCtx.onInsertDraft(markdown)) {
      setCommentsNotice('inserted');
    } else {
      setCommentsNotice('failed');
    }
  }

  function handleCopyComments() {
    if (!commentsCtx) return;
    const markdown = formatDiffReviewComments(commentsCtx.comments, directory ?? commentsCtx.directory);
    if (!markdown) return;
    void writeClipboard(markdown).then((ok) => {
      setCopyCommentsResult(ok ? 'copied' : 'failed');
      window.clearTimeout(copyCommentsTimerRef.current);
      copyCommentsTimerRef.current = window.setTimeout(() => setCopyCommentsResult(''), 1600);
    });
  }

  const sentCommentCount = comments.filter((comment) => comment.sentAt).length;
  const staleCommentCount = comments.filter((comment) => comment.stale).length;
  const commentsBar = commentsCtx && comments.length > 0 ? <div className={inspectorStyles.commentsBar} data-acp-diff-comments-bar="">
    <div className={inspectorStyles.commentsBarMain}>
      <button
        type="button"
        className={inspectorStyles.commentsBarToggle}
        data-acp-diff-comments-toggle=""
        aria-expanded={commentsListOpen}
        onClick={() => setCommentsListOpen((value) => !value)}
      >
        <Icon name="chevronRight" size={11} className={inspectorStyles.commentsBarChevron} />
        <span className={inspectorStyles.commentsBarCount} data-acp-diff-comments-count={comments.length}>
          {t('sessions.acpDiffCommentsCount', { count: comments.length })}
          {staleCommentCount > 0 && <> · {t('sessions.acpReviewStaleCount', { count: staleCommentCount })}</>}
        </span>
        {sentCommentCount > 0 && <span className={inspectorStyles.commentsBarSent} data-acp-diff-comments-sent={sentCommentCount}>
          {t('sessions.acpDiffCommentsSentCount', { count: sentCommentCount })}
        </span>}
      </button>
      <div className={inspectorStyles.commentsBarActions}>
        {commentsCtx.onInsertDraft && <button
          type="button"
          className={inspectorStyles.commentsBarBtn}
          data-tone="primary"
          data-acp-diff-comments-send=""
          disabled={checkingComments || !commentsToSend(comments).length}
          title={t('sessions.acpDiffCommentsSendAllHint')}
          onClick={handleSendAllComments}
        >
          <Icon name="arrowRight" size={11} />
          <span>{t('sessions.acpDiffCommentsSendAll')}</span>
        </button>}
        <button
          type="button"
          className={inspectorStyles.commentsBarBtn}
          data-acp-diff-comments-copy=""
          data-copy-result={copyCommentsResult || undefined}
          aria-label={copyCommentsResult === 'copied' ? t('sessions.acpCopied') : copyCommentsResult === 'failed' ? t('sessions.acpCopyFailed') : t('sessions.acpDiffCommentsCopy')}
          title={t('sessions.acpDiffCommentsCopy')}
          onClick={handleCopyComments}
        >
          <Icon name={copyCommentsResult === 'copied' ? 'check' : 'copy'} size={11} />
        </button>
        <button
          type="button"
          className={inspectorStyles.commentsBarBtn}
          data-tone="danger"
          data-acp-diff-comments-clear=""
          data-confirming={confirmClear ? '' : undefined}
          aria-label={t(confirmClear ? 'sessions.acpDiffCommentsConfirmClear' : 'sessions.acpDiffCommentsClearAria')}
          title={t('sessions.acpDiffCommentsClearAria')}
          onBlur={() => setClearTarget(null)}
          onKeyDown={event => {
            if (event.key !== 'Escape' || !confirmClear) return;
            event.stopPropagation();
            setClearTarget(null);
          }}
          onClick={() => {
            if (comments.length > 1 && !confirmClear) {
              setClearTarget(comments);
              return;
            }
            setClearTarget(null);
            commentsCtx.clearComments();
          }}
        >
          <Icon name="trash" size={11} />
          <span>{t(confirmClear ? 'sessions.acpDiffCommentsConfirmClear' : 'sessions.acpDiffCommentsClear')}</span>
        </button>
      </div>
    </div>
    {commentsNotice && <p className={inspectorStyles.commentsBarNotice} data-acp-diff-comments-notice={commentsNotice} role="status">
      {t(commentsNotice === 'changed' ? 'sessions.acpReviewRecheck' :
        commentsNotice === 'inserted' ? 'sessions.acpDiffCommentsInserted' : 'sessions.acpDiffCommentsInsertFailed')}
    </p>}
    {commentsListOpen && <ul className={inspectorStyles.commentsPreviewList} data-acp-diff-comments-list="">
      {comments.map((comment) => {
        const relPath = normalizeReviewPath(comment.path, directory);
        const line = t(comment.side === 'old' ? 'sessions.acpDiffCommentOldLine' : 'sessions.acpDiffCommentLine', { line: comment.line });
        const targetScope = comment.scope ?? scope ?? 'all';
        const location = <>
          <span>{relPath}</span>
          <span>{targetScope !== (scope ?? 'all') && `${scopeLabel(targetScope)} · `}{line}</span>
        </>;
        const changeScope = targetScope !== (scope ?? 'all');
        const candidates = changeScope
          ? onChangeScope && availableScopes?.includes(targetScope) && filesByScope?.[targetScope]
          : files;
        const matchingFile = candidates && candidates.find(entry => entry.path === comment.path || normalizeReviewPath(entry.path, directory) === relPath);
        return <li key={comment.id} className={inspectorStyles.commentsPreviewItem} data-comment-id={comment.id} data-sent={comment.sentAt ? '' : undefined}>
          <div className={inspectorStyles.commentsPreviewMeta}>
            {matchingFile
              ? <button
                type="button"
                className={inspectorStyles.commentsPreviewPathBtn}
                title={`${relPath} · ${line}`}
                onClick={() => {
                  if (!changeScope && !filtered.includes(matchingFile)) setFilter('');
                  setCommentsListOpen(false);
                  setCommentTarget(comment.stale ? null : { id: comment.id, path: matchingFile.path, scope: targetScope });
                  if (changeScope) onChangeScope?.(targetScope, matchingFile.path);
                  else onSelectPath(matchingFile.path);
                }}
              >
                {location}
              </button>
              : <span className={inspectorStyles.commentsPreviewPath} title={`${relPath} · ${line}`}>{location}</span>}
            {comment.delivery && <span className={inspectorStyles.commentsPreviewSent}>{reviewStatus(comment.delivery, isZh)}</span>}
            <button
              type="button"
              className={inspectorStyles.miniIconBtn}
              data-tone="danger"
              aria-label={t('sessions.acpDiffCommentDelete')}
              title={t('sessions.acpDiffCommentDelete')}
              onClick={() => commentsCtx.removeComment(comment.id)}
            >
              <Icon name="close" size={10} />
            </button>
          </div>
          {comment.stale && <span data-acp-comment-stale="">{t('sessions.acpReviewChanged')}</span>}
          {comment.stale && <code className={inspectorStyles.commentsPreviewBody}>{comment.codeExcerpt}</code>}
          <p className={inspectorStyles.commentsPreviewBody}>{comment.body}</p>
        </li>;
      })}
    </ul>}
  </div> : null;

  return <aside
    ref={drawerRef}
    className={embedded ? inspectorStyles.diffDrawerEmbedded : `${styles.diffDrawer} ${inspectorStyles.diffDrawerShell}`}
    style={!embedded && mode !== 'overlay' && customWidth != null ? { width: customWidth } : undefined}
    data-acp-diff-drawer=""
    data-mode={embedded ? 'embedded' : mode}
    data-embedded={embedded || undefined}
    data-resizing={resizing || undefined}
    role="region"
    aria-label={t('sessions.acpDiffDrawerTitle')}
    tabIndex={-1}
    onKeyDown={handleKeyDown}
    onBlurCapture={onFileViewBlur}
  >
    {!embedded && mode !== 'overlay' && <div
      className={styles.diffDrawerResizer}
      data-acp-diff-drawer-resizer=""
      role="separator"
      aria-orientation="vertical"
      aria-label={t('sessions.acpDiffDrawerResize')}
      title={t('sessions.acpDiffDrawerResize')}
      aria-valuenow={resolvedDrawerWidth}
      aria-valuemin={DIFF_DRAWER_MIN_WIDTH}
      aria-valuemax={maxDrawerWidth}
      aria-keyshortcuts="ArrowLeft ArrowRight Home End"
      tabIndex={0}
      onPointerDown={startResize}
      onKeyDown={resizeWithKeyboard}
      onDoubleClick={() => setCustomWidth(null)}
    />}
    <div
      className={inspectorStyles.diffToolbar}
      data-acp-diff-toolbar=""
      data-multiple={hasMultiple || undefined}
    >
      <div className={inspectorStyles.diffToolbarStart} data-acp-diff-toolbar-group="start">
        {onBackToOverview && <button
          type="button"
          className={inspectorStyles.diffBackBtn}
          data-acp-inspector-back=""
          aria-label={t('sessions.acpInspectorBackChanges')}
          title={t('sessions.acpInspectorBackChangesHint')}
          onClick={onBackToOverview}
        >
          <Icon name="arrowLeft" size={12} />
          <span className={inspectorStyles.diffBackLabel}>{t('sessions.acpInspectorBackChanges')}</span>
        </button>}
        <div className={inspectorStyles.diffToolbarPath} title={activeEntry.path} data-acp-diff-toolbar-path="">
          <strong className={styles.diffDrawerName}>{activeName}</strong>
          {activeFolder && <span className={styles.diffDrawerFolder}>{activeFolder}</span>}
        </div>
        <span
          className={inspectorStyles.diffToolbarChip}
          data-change={netRevertedAbsent ? 'delete' : activeEntry.change}
          data-acp-diff-reverted-badge={netRevertedAbsent || undefined}
          data-acp-diff-toolbar-status=""
        >
          {t(netRevertedAbsent ? 'sessions.acpDiffChangeReverted' : changeBadgeKey(activeEntry.change))}
        </span>
        {(shownAdded > 0 || shownRemoved > 0) && <span className={`${styles.changedFilesStats} ${inspectorStyles.diffToolbarStats}`} data-acp-diff-drawer-stats="">
          {shownAdded > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: shownAdded })}</span>}
          {shownRemoved > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: shownRemoved })}</span>}
        </span>}
        {reviewed && <span
          className={`${styles.diffReviewedChip} ${inspectorStyles.diffToolbarNote}`}
          data-diff-reviewed={`${reviewed.kept}/${reviewed.total}`}
          data-complete={reviewed.kept === reviewed.total || undefined}
          title={t('sessions.acpDiffReviewedHint', reviewed)}
        >
          {t('sessions.acpDiffReviewedCount', reviewed)}
        </span>}
        {fileCommentCount > 0 && fileCommentCount !== comments.length && <span
          className={`${styles.diffCommentBadge} ${inspectorStyles.diffToolbarNote}`}
          data-diff-file-comment-count={fileCommentCount}
          title={t('sessions.acpDiffFileCommentCount', { count: fileCommentCount })}
          // A bare span cannot carry an aria-label; the icon-plus-count badge is one labelled image.
          role="img"
          aria-label={t('sessions.acpDiffFileCommentCount', { count: fileCommentCount })}
        >
          <Icon name="chat" size={10} />
          <span aria-hidden="true">{fileCommentCount}</span>
        </span>}
      </div>
      {(hasScopeControl || hasMultiple) && <div className={inspectorStyles.diffToolbarCenter} data-acp-diff-toolbar-group="center">
        {hasMultiple && <div className={styles.diffDrawerStepper}>
          <button
            type="button"
            className={styles.iconAction}
            data-acp-diff-drawer-prev=""
            disabled={!canStepPrev}
            aria-label={t('sessions.acpDiffDrawerPrev')}
            title={t('sessions.acpDiffDrawerPrev')}
            onClick={() => stepFile(-1)}
          >
            <Icon name="arrowUp" size={12} />
          </button>
          <span className={styles.diffDrawerCounter} data-acp-diff-drawer-counter="" role="status">
            {activeIndex >= 0 ? t('sessions.acpDiffDrawerIndex', { current: activeIndex + 1, total: filtered.length })
              : t('sessions.acpDiffFileMatches', { count: filtered.length })}
          </span>
          <button
            type="button"
            className={styles.iconAction}
            data-acp-diff-drawer-next=""
            disabled={!canStepNext}
            aria-label={t('sessions.acpDiffDrawerNext')}
            title={t('sessions.acpDiffDrawerNext')}
            onClick={() => stepFile(1)}
          >
            <Icon name="arrowDown" size={12} />
          </button>
        </div>}
        {showMultiScopeSwitch && availableScopes && onChangeScope && scope
          ? <AcpMoreMenu
            label={t('sessions.acpDiffScopeLabel', { scope: scopeLabel(scope) })}
            className={inspectorStyles.diffScopeBtn}
            triggerAttrs={{ 'data-acp-diff-scope': scope, ...(netLabel ? { title: netLabel } : {}) }}
            nodes={() => availableScopes.map((itemScope) => ({
              kind: 'action',
              id: itemScope,
              label: scopeLabel(itemScope),
              detail: itemScope === 'worktree' ? worktreeBranch || undefined : itemScope === scope ? netLabel || undefined : undefined,
              icon: itemScope === 'worktree' ? 'branch' : itemScope === 'all' ? 'chat' : 'clock',
              checked: scope === itemScope,
              ariaPressed: scope === itemScope,
              dataAttrs: { 'data-acp-diff-drawer-scope': itemScope },
              onSelect: () => onChangeScope(itemScope),
            }))}
          >
            <span>{scopeLabel(scope)}</span>
            <Icon name="chevronDown" size={11} />
          </AcpMoreMenu>
          : showToggleScope && onToggleScope && scope && <button
            type="button"
            className={styles.diffDrawerActionBtn}
            data-acp-diff-drawer-scope={scope}
            onClick={onToggleScope}
          >
            <span>{scopeLabel(scope)}</span>
          </button>}
      </div>}
      <div className={inspectorStyles.diffToolbarEnd} data-acp-diff-toolbar-group="end">
        <AcpMoreMenu
          key={activeEntry.path}
          label={t('sessions.acpDiffDrawerMore')}
          result={copyResult}
          triggerAttrs={{ 'data-acp-diff-drawer-more': '' }}
          nodes={() => moreNodes(activeEntry)}
        />
        <button
          type="button"
          className={styles.iconAction}
          data-acp-diff-drawer-close=""
          aria-label={t('sessions.acpDiffDrawerClose')}
          title={t('sessions.acpDiffDrawerClose')}
          onClick={onClose}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
    </div>

    {followBanner}

    {commentsBar}

    {openError && <div className={styles.diffDrawerError} role="alert" data-acp-diff-drawer-error="" data-error-kind={openErrorKind || undefined}>
      <span className={styles.diffDrawerErrorMain}>
        <Icon name="alert" size={13} />
        <span>{openError}</span>
      </span>
      {openErrorKind === 'twiglane' && onOpenCompanionTerminal && (
        <span className={styles.diffDrawerErrorActions} data-acp-diff-twiglane-fallbacks="">
          <button
            type="button"
            className={styles.diffDrawerActionBtn}
            data-acp-diff-twiglane-fallback-terminal=""
            onClick={() => handleFallback(onOpenCompanionTerminal)}
          >
            <Icon name="terminal" size={12} />
            <span>{t('sessions.acpDiffFallbackTerminal')}</span>
          </button>
        </span>
      )}
    </div>}

    {hasFileStrip && <div className={inspectorStyles.diffStripWrap} data-acp-diff-strip-wrap="">
      {fileSearch(true)}
      <div
        ref={fileStripRef}
        className={inspectorStyles.diffFileStrip}
        data-acp-diff-file-strip=""
        role="tablist"
        aria-label={t('sessions.acpDiffDrawerFiles')}
        onKeyDown={(event) => handleFileKey(event, true)}
      >
        {filtered.length > 0 ? filtered.map((entry, index) => {
          const { name } = changedFilePath(directory, repositoryRoot, entry.path, isWorktreeScope);
          const selected = entry.path === activeEntry.path;
          return <button
            key={entry.path}
            type="button"
            role="tab"
            id={pillId(index)}
            aria-controls={contentPanelId}
            aria-selected={selected}
            tabIndex={selected || (activeIndex < 0 && index === 0) ? 0 : -1}
            className={inspectorStyles.diffFilePill}
            data-selected={selected || undefined}
            title={entry.path}
            onClick={() => onSelectPath(entry.path)}
          >
            <span className={inspectorStyles.diffStatusMark} data-change={entry.change} data-untracked={untrackedPaths?.has(entry.path) || undefined} aria-hidden="true">
              <span className={inspectorStyles.diffStatusLetter}>{diffChangeLetter(entry.change, untrackedPaths?.has(entry.path))}</span>
            </span>
            <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
            <span className={inspectorStyles.diffFilePillName}><MatchedText text={tabNames.get(entry.path) || name} query={highlight} /></span>
          </button>;
        }) : <span className={inspectorStyles.diffStripEmpty}>{t('sessions.acpProcessFilesEmpty')}</span>}
      </div>
    </div>}

    <div className={styles.diffDrawerBody}>
      {hasMultiple && <div className={`${styles.diffDrawerSidebar} ${inspectorStyles.diffSidebarRefined}`} role="navigation" aria-label={t('sessions.acpDiffDrawerFiles')}>
        {fileSearch(false)}
        <div
          ref={fileListRef}
          className={styles.diffDrawerFileList}
          role="listbox"
          aria-label={t('sessions.acpDiffDrawerFiles')}
          aria-activedescendant={activeOptionId}
          tabIndex={0}
          onKeyDown={(event) => handleFileKey(event, false)}
        >
          {filtered.length > 0 ? filtered.map((entry, index) => {
            const { name, folder } = changedFilePath(directory, repositoryRoot, entry.path, isWorktreeScope);
            const selected = entry.path === activeEntry.path;
            const entryCanLocate = Boolean(onLocateStep && !isWorktreeScope && entry.stepId && entry.stepId !== 'worktree');
            return <div key={entry.path} className={styles.diffDrawerFileItem} data-selected={selected || undefined}>
              <button
                type="button"
                role="option"
                id={optionId(index)}
                aria-selected={selected}
                tabIndex={-1}
                className={`${styles.diffDrawerFileBtn} ${inspectorStyles.diffFileRow}`}
                data-acp-diff-drawer-file={entry.path}
                title={entry.path}
                onClick={() => onSelectPath(entry.path)}
              >
                <span className={styles.diffDrawerFileTop}>
                  <span
                    className={inspectorStyles.diffStatusMark}
                    data-change={entry.change}
                    data-untracked={untrackedPaths?.has(entry.path) || undefined}
                    data-acp-diff-file-status={diffChangeLetter(entry.change, untrackedPaths?.has(entry.path))}
                    aria-hidden="true"
                  >
                    <span className={inspectorStyles.diffStatusLetter}>{diffChangeLetter(entry.change, untrackedPaths?.has(entry.path))}</span>
                  </span>
                  <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
                  <span className={styles.diffDrawerFileName}><MatchedText text={name} query={highlight} /></span>
                  {(entry.added > 0 || entry.removed > 0) && <span className={styles.diffDrawerFileDelta}>
                    {entry.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
                    {entry.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
                  </span>}
                </span>
                {folder && <span className={`${styles.diffDrawerFileFolder} ${inspectorStyles.diffFileFolder}`}><bdi dir="ltr"><MatchedText text={folder} query={highlight} /></bdi></span>}
              </button>
              <div className={styles.diffDrawerFileHoverActions}>
                {entryCanLocate && onLocateStep && <button
                  type="button"
                  className={styles.processFileLocate}
                  tabIndex={-1}
                  aria-label={t('sessions.acpDiffDrawerLocate')}
                  title={t('sessions.acpDiffDrawerLocate')}
                  onClick={() => onLocateStep(entry.lastStepId || entry.stepId)}
                >
                  <Icon name="arrowDown" size={11} />
                </button>}
                {onOpenPath && <button
                  type="button"
                  className={styles.processFileLocate}
                  tabIndex={-1}
                  aria-label={t('sessions.acpDiffDrawerOpenExternal')}
                  title={t('sessions.acpDiffDrawerOpenExternal')}
                  onClick={() => handleExternalOpen(entry)}
                >
                  <Icon name="arrowUpRight" size={11} />
                </button>}
              </div>
            </div>;
          }) : <p className={styles.processFilesEmpty}>{t('sessions.acpProcessFilesEmpty')}</p>}
        </div>
      </div>}

      {find.bar}
      <div
        className={`${styles.diffDrawerContent} ${inspectorStyles.diffContentRefined}`}
        data-acp-diff-content=""
        id={contentPanelId}
        role={hasFileStrip ? 'tabpanel' : undefined}
        aria-labelledby={hasFileStrip && activeIndex >= 0 ? pillId(activeIndex) : undefined}
        onWheel={() => onUserScrollDiff?.()}
        onScroll={(event) => {
          if (event.currentTarget.scrollTop > 0) onUserScrollDiff?.();
        }}
      >
        {!netDiff && !netRevertedAbsent && activeEntry.diffs.length > 1 && <div className={styles.diffDrawerPieceMeta}>
          <p className={styles.note}>{t('sessions.acpDiffDrawerStepCount', { count: activeEntry.diffs.length })}</p>
        </div>}

        {!(isWorktreeScope && worktreeDiffError) && netDiff
          ? <div key={`net:${netFileKey}`} className={styles.diffDrawerPiece} data-acp-diff-net="" data-diff-change={activeEntry.change}>
            <AcpDiff
              path={activeEntry.path}
              oldText={netDiff.baseText}
              newText={netDiff.currentText ?? ''}
              truncated={false}
              toolbar={{ wrap, navRef: hunkNavRef, find: find.forPiece(0) }}
              open
              embedded
              directory={directory}
              onOpenPath={onOpenPath}
              onOpenTwiglane={onOpenTwiglane ? handleOpenTwiglane : undefined}
              twiglaneBusy={openingTwiglane}
              hunkReview={hunkReview}
              commentScope={reviewScope ?? scope}
              commentsEnabled
              focusCommentId={commentTarget?.id}
              onCommentFocused={clearCommentTarget}
            />
          </div>
          : netRevertedAbsent
            ? <div key={`reverted:${netFileKey}`} className={styles.diffDrawerFallback} data-acp-diff-net-reverted="">
              <p className={styles.note}>{t('sessions.acpDiffNetRevertedAbsent')}</p>
              <p className={styles.plainText}><code>{shownPath}</code></p>
              {canLocateEntry && onLocateStep && <div className={styles.inlineActions}>
                <button
                  type="button"
                  className={styles.action}
                  data-variant="secondary"
                  onClick={() => onLocateStep(activeEntry.lastStepId || activeEntry.stepId)}
                >
                  <Icon name="arrowDown" size={12} />
                  {t('sessions.acpDiffDrawerLocate')}
                </button>
              </div>}
            </div>
          : activeEntry.diffs.length > 0
          ? activeEntry.diffs.map((piece, index) => {
              const noticeKey = diffNoticeKey(piece.change);
              const multi = activeEntry.diffs.length > 1;
              const hasDistinctSteps = multi && new Set(activeEntry.diffs.map((item) => item.stepId).filter(Boolean)).size > 1;
              return <div key={`${activeEntry.path}:${piece.stepId}:${index}`} className={styles.diffDrawerPiece} data-diff-change={piece.change}>
                {noticeKey && <p className={styles.fieldLabel} data-diff-label="">
                  {t(noticeKey, { path: piece.path, old: piece.oldPath ?? '' })}
                </p>}
                {piece.isBinary
                  ? <div className={styles.diffDrawerFallback}>
                    <p className={styles.note}>{t('sessions.acpDiffBinary', { path: shownPath })}</p>
                    <div className={styles.inlineActions}>
                      {onOpenTwiglane && <button
                        type="button"
                        className={styles.diffTwiglaneBtn}
                        data-acp-diff-open-twiglane=""
                        disabled={openingTwiglane}
                        onClick={handleOpenTwiglane}
                      >
                        <Icon name="branch" size={12} />
                        <span>{openingTwiglane ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
                      </button>}
                      {canLocateEntry && onLocateStep && <button
                        type="button"
                        className={styles.action}
                        data-variant="secondary"
                        onClick={() => onLocateStep(piece.stepId)}
                      >
                        <Icon name="arrowDown" size={12} />
                        {t('sessions.acpDiffDrawerLocate')}
                      </button>}
                    </div>
                  </div>
                  : <AcpDiff
                    path={piece.path}
                    oldText={piece.oldText}
                    newText={piece.newText}
                    truncated={piece.truncated}
                    partial={piece.partial || piece.change === 'patch'}
                    oldPath={piece.oldPath}
                    label={multi ? t('sessions.acpDiffDrawerStepHeading', { index: index + 1, title: piece.stepTitle }) : undefined}
                    open
                    embedded
                    hideStats
                    toolbar={{ wrap, navRef: multi ? undefined : hunkNavRef, find: find.forPiece(index) }}
                    embeddedActions={hasDistinctSteps && canLocateEntry && onLocateStep ? <button
                      type="button"
                      className={styles.linkAction}
                      onClick={() => onLocateStep(piece.stepId)}
                    >
                      {t('sessions.acpDiffDrawerLocate')}
                    </button> : undefined}
                    directory={directory}
                    onOpenPath={onOpenPath}
                    onOpenTwiglane={onOpenTwiglane ? handleOpenTwiglane : undefined}
                    twiglaneBusy={openingTwiglane}
                    commentScope={scope ?? 'all'}
                    commentsEnabled={index === activeEntry.diffs.length - 1}
                    focusCommentId={!netFileKey || net?.fileKey === netFileKey ? commentTarget?.id : undefined}
                    onCommentFocused={clearCommentTarget}
                  />}
              </div>;
            })
          : isWorktreeScope && worktreeDiffLoading
            ? <div className={styles.diffDrawerFallback} data-acp-worktree-diff-loading="">
              <p className={styles.note}>{isZh ? '正在读取工作树文件 Diff…' : 'Loading worktree file diff…'}</p>
              <p className={styles.plainText}><code>{shownPath}</code></p>
            </div>
            : isWorktreeScope && worktreeDiffError
              ? <div className={inspectorStyles.diffErrorCard} data-acp-worktree-diff-error="" data-acp-diff-error-card="" role="alert">
                <div className={inspectorStyles.diffErrorHead}>
                  <span className={inspectorStyles.diffErrorIcon} aria-hidden="true"><Icon name="alert" size={14} /></span>
                  <strong className={inspectorStyles.diffErrorTitle}>{t('sessions.acpDiffErrorTitle')}</strong>
                </div>
                <dl className={inspectorStyles.diffErrorFacts}>
                  <dt>{t('sessions.acpDiffErrorReasonLabel')}</dt>
                  <dd className={inspectorStyles.diffErrorReason} data-acp-diff-error-reason="">{worktreeDiffError}</dd>
                  <dt>{t('sessions.acpDiffErrorPathLabel')}</dt>
                  <dd><code className={inspectorStyles.diffErrorPath} data-acp-diff-error-path="">{shownPath}</code></dd>
                </dl>
                <div className={inspectorStyles.diffErrorActions}>
                  {onRetryWorktreeDiff && <button
                    type="button"
                    className={styles.action}
                    data-variant="primary"
                    data-acp-diff-error-retry=""
                    onClick={() => onRetryWorktreeDiff(activeEntry.path)}
                  >
                    <Icon name="refresh" size={12} />
                    {t('sessions.acpDiffErrorRetry')}
                  </button>}
                  <AcpMoreMenu
                    label={t('sessions.acpCardMore')}
                    result={copyResult}
                    triggerAttrs={{ 'data-acp-diff-error-more': '' }}
                    nodes={() => errorNodes(activeEntry)}
                  />
                </div>
              </div>
              : <div className={styles.diffDrawerFallback} data-acp-diff-drawer-fallback="">
                <p className={styles.note}>{t('sessions.acpDiffDrawerNoDiff')}</p>
                <p className={styles.plainText}><code>{shownPath}</code></p>
                {activeEntry.summaries.length > 0 && <ul className={styles.diffDrawerSummaryList}>
                  {activeEntry.summaries.map((summary, index) => <li key={index}>{summary}</li>)}
                </ul>}
                {(onOpenTwiglane || (canLocateEntry && onLocateStep)) && <div className={styles.inlineActions}>
                  {onOpenTwiglane && <button
                    type="button"
                    className={styles.diffTwiglaneBtn}
                    data-acp-diff-open-twiglane=""
                    disabled={openingTwiglane}
                    onClick={handleOpenTwiglane}
                  >
                    <Icon name="branch" size={12} />
                    <span>{openingTwiglane ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
                  </button>}
                  {canLocateEntry && onLocateStep && <button
                    type="button"
                    className={styles.action}
                    data-variant="secondary"
                    onClick={() => onLocateStep(activeEntry.lastStepId || activeEntry.stepId)}
                  >
                    <Icon name="arrowDown" size={12} />
                    {t('sessions.acpDiffDrawerLocate')}
                  </button>}
                </div>}
              </div>}
      </div>
    </div>
  </aside>;
});

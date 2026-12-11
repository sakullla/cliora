import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { writeClipboard } from '../../../lib/clipboard';
import type { AcpDiffChange, AcpHunkRange, AcpHunkRevertResult, AcpReviewFileDiff, AcpReviewScope } from '../../../types/acp';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDiff, type AcpDiffHunkReview } from './AcpDiff';
import { AcpSessionContext } from './acpImageCache';
import { displayPath, fileChipParts, insideDirectory } from './acpView';
import { filterChangedFiles, type ChangedFileEntry } from './changedFilesModel';
import {
  AcpDiffCommentsContext,
  clearDiffComments,
  countCommentsByPath,
  diffChangeLetter,
  formatDiffReviewComments,
  normalizeReviewPath,
  removeDiffComment,
  useSessionDiffComments,
  type AcpDiffComment,
  type AcpFilesScope,
} from './diffCommentsModel';
import { keepDiffHunks, unkeepDiffHunk, useKeptHunkHashes } from './diffKeptModel';
import { netDiffHunkRanges, type DiffHunkRange } from './diffHunksModel';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/**
 * Hunk review of the turn/all scopes on checkpoint-net diffs (ADR-1). Present
 * only for a local Git session with checkpoints; SSH, endpoint and non-Git
 * sessions pass nothing and keep the tool-reported diffs without actions.
 */
export type AcpDiffDrawerReview = {
  scope: AcpReviewScope;
  /** Loads one file's checkpoint-net diff. */
  load: (scope: AcpReviewScope, path: string) => Promise<AcpReviewFileDiff>;
  /** Reverts one reviewed hunk and reports the host's outcome. */
  revertHunk: (scope: AcpReviewScope, review: AcpReviewFileDiff, hunk: AcpHunkRange) => Promise<AcpHunkRevertResult>;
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

/** Upper bound of files the scope-wide "keep" reads in one go. */
const SCOPE_KEEP_MAX_FILES = 200;

/** Show file filter box in the drawer when more than this many files changed (R5). */
const DRAWER_FILTER_THRESHOLD = 12;
/** Standalone docked drawer width bounds (matches CSS min/default and pointer resize). */
const DIFF_DRAWER_MIN_WIDTH = 320;
const DIFF_DRAWER_DEFAULT_MAX_WIDTH = 620;
/**
 * Below this drawer width the toolbar's secondary actions always fold into the "⋯" menu
 * (ADR-8). Above it the toolbar measures its start group and folds by need: first the
 * scope keep/reject actions, then the whole compact layout (see `ToolbarFit`).
 */
export const DIFF_TOOLBAR_COMPACT_WIDTH = 760;
/** Below this drawer width the inline secondary actions drop their labels except Twiglane's. */
export const DIFF_TOOLBAR_LABELED_WIDTH = 1200;

/**
 * Measured fold widths of the toolbar for one content key: below `scopeAt` the scope
 * keep/reject actions move into "⋯", below `compactAt` the toolbar turns compact.
 * 0 means not measured yet (assume it fits). A content change resets both.
 */
type ToolbarFit = { key: string; scopeAt: number; compactAt: number };

type DrawerSecondaryAction = {
  id: 'revert-file' | 'twiglane' | 'open-external' | 'scope-keep' | 'scope-reject';
  label: string;
  title?: string;
  icon: 'records' | 'branch' | 'arrowUpRight' | 'check' | 'close';
  disabled: boolean;
  /** Only offered from the "⋯" menu; wide toolbars show it elsewhere. */
  menuOnly?: boolean;
  tone?: 'danger';
  run: () => void;
};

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
  allFilesCount?: number;
  worktreeFilesCount?: number;
  worktreeBranch?: string | null;
  worktreeLoading?: boolean;
  worktreeDiffLoading?: boolean;
  worktreeDiffError?: string | null;
  onRefreshWorktree?: () => void;
  onRetryWorktreeDiff?: (path: string) => void;
  onChangeScope?: (scope: AcpFilesScope) => void;
  onToggleScope?: () => void;
  onSelectPath: (path: string) => void;
  onClose: () => void;
  onLocateStep?: (stepId: string) => void;
  onOpenPath?: (target: string) => Promise<void>;
  /** Launches Twiglane review for this session's worktree (local or remote SSH). */
  onOpenTwiglane?: () => Promise<void>;
  /** Optional cross-file review comments override; falls back to AcpDiffCommentsContext or session store. */
  diffComments?: readonly AcpDiffComment[];
  canSendReview?: boolean;
  onInsertDiffComments?: (markdown: string) => boolean;
  onSendDiffComments?: (markdown: string) => Promise<void> | void;
  onClearDiffComments?: () => void;
  onRemoveDiffComment?: (commentId: string) => void;
  /** Optional single-file checkpoint revert preview trigger (R5). */
  onRevertFile?: (path: string) => void;
  revertBusy?: boolean;
  /** Hunk reject/keep on checkpoint-net diffs; absent for worktree scope and non-local sessions. */
  review?: AcpDiffDrawerReview | null;
  /** Worktree paths Git does not track yet; their status letter reads `?`. */
  untrackedPaths?: ReadonlySet<string>;
};

/**
 * Built-in Diff preview drawer (R3, R4, R5). Clicking any changed file opens this drawer
 * focused on that file, supporting multi-file switching (↑/↓, Esc, filter when > 12 files),
 * Myers Unified/Split diffs via AcpDiff, cross-file review comment bar, worktree diff refresh,
 * single-file checkpoint revert, step locate, Twiglane handoff, and explicit error reporting.
 */
export const AcpDiffDrawer = memo(function AcpDiffDrawer({
  open,
  files,
  activePath,
  directory,
  mode = 'auto',
  embedded = false,
  onBackToOverview,
  scope,
  availableScopes,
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
  diffComments,
  canSendReview,
  onInsertDiffComments,
  onSendDiffComments,
  onClearDiffComments,
  onRemoveDiffComment,
  onRevertFile,
  revertBusy = false,
  review = null,
  untrackedPaths,
}: AcpDiffDrawerProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const sessionId = useContext(AcpSessionContext);
  const commentsCtx = useContext(AcpDiffCommentsContext);
  const storeComments = useSessionDiffComments(diffComments || commentsCtx ? '' : sessionId);
  const comments = diffComments ?? commentsCtx?.comments ?? storeComments;
  const effectiveCanSend = canSendReview ?? commentsCtx?.canSend ?? false;
  const insertHandler = onInsertDiffComments ?? commentsCtx?.onInsertDraft;
  const sendHandler = onSendDiffComments ?? commentsCtx?.onSendReview;
  const clearHandler = onClearDiffComments ?? commentsCtx?.clearComments ?? (sessionId ? () => clearDiffComments(sessionId) : undefined);
  const removeHandler = onRemoveDiffComment ?? commentsCtx?.removeComment ?? (sessionId ? (id: string) => { removeDiffComment(sessionId, id); } : undefined);

  const drawerRef = useRef<HTMLElement | null>(null);
  const fileListRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const [filter, setFilter] = useState('');
  const [openError, setOpenError] = useState('');
  const [opening, setOpening] = useState(false);
  const [openingTwiglane, setOpeningTwiglane] = useState(false);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [parentWidth, setParentWidth] = useState(0);
  const [resizing, setResizing] = useState(false);
  const [commentsPreviewOpen, setCommentsPreviewOpen] = useState(false);
  const [copyCommentsResult, setCopyCommentsResult] = useState<'' | 'copied' | 'failed'>('');
  const [sendingComments, setSendingComments] = useState(false);
  const copyCommentsTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyCommentsTimerRef.current), []);
  const [drawerWidth, setDrawerWidth] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [toolbarFit, setToolbarFit] = useState<ToolbarFit>({ key: '', scopeAt: 0, compactAt: 0 });
  const toolbarStartRef = useRef<HTMLDivElement | null>(null);
  const scopeActionsRef = useRef<HTMLSpanElement | null>(null);
  /** What the last render laid out: its content key, drawer width and fold level (0 full, 1 scope folded, 2 compact). */
  const toolbarLayoutRef = useRef<{ key: string; width: number; level: 0 | 1 | 2 } | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const [errorCopyResult, setErrorCopyResult] = useState<'' | 'copied' | 'failed'>('');
  const errorCopyTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(errorCopyTimerRef.current), []);

  const commentCounts = useMemo(
    () => countCommentsByPath(comments, directory),
    [comments, directory],
  );

  const filtered = useMemo(
    () => (files.length > DRAWER_FILTER_THRESHOLD ? filterChangedFiles(files, filter, directory) : [...files]),
    [files, filter, directory],
  );

  const activeEntry = useMemo(() => {
    if (!files.length) return null;
    if (activePath) {
      const exact = files.find((entry) => entry.path === activePath);
      if (exact) return exact;
    }
    return filtered[0] ?? files[0] ?? null;
  }, [files, filtered, activePath]);

  const activeIndex = activeEntry ? filtered.findIndex((entry) => entry.path === activeEntry.path) : -1;

  // Checkpoint-net diff of the active file (ADR-1): reloaded whenever the scope,
  // the file or the review revision changes; the last answer stays shown
  // meanwhile so a refresh after a revert does not flash the tool diffs.
  const reviewRef = useRef(review);
  reviewRef.current = review;
  const [net, setNet] = useState<NetDiffState | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [pendingHash, setPendingHash] = useState<string | null>(null);
  const [activeHunks, setActiveHunks] = useState<readonly DiffHunkRange[]>([]);
  const [scopeKeeping, setScopeKeeping] = useState(false);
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

  useEffect(() => {
    setPendingHash(null);
    setActiveHunks([]);
  }, [netFileKey]);

  useEffect(() => {
    setOpenError('');
  }, [activeEntry?.path, open, reviewScope]);

  const rejectHunk = useCallback((range: DiffHunkRange) => {
    const current = reviewRef.current;
    if (!current || !netDiff || pendingHash) return;
    setOpenError('');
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
  }, [netDiff, pendingHash, t]);

  const hunkReview = useMemo<AcpDiffHunkReview | null>(() => {
    if (!netDiff || !review) return null;
    const keepFile = () => {
      keepDiffHunks(sessionId, activeHunks.map((range) => ({ path: netDiff.path, hash: range.hash })));
    };
    return {
      kept: keptHashes,
      disabledReason: review.busyReason ?? null,
      pendingHash,
      onReject: rejectHunk,
      onKeep: (range) => { keepDiffHunks(sessionId, [{ path: netDiff.path, hash: range.hash }]); },
      onUnkeep: (range) => { unkeepDiffHunk(sessionId, netDiff.path, range.hash); },
      onHunks: setActiveHunks,
      fileActions: activeHunks.length > 0 ? <>
        <button
          type="button"
          className={styles.diffHunkActionBtn}
          data-diff-file-keep=""
          title={t('sessions.acpDiffFileKeepHint')}
          disabled={activeHunks.every((range) => keptHashes.has(range.hash))}
          onClick={keepFile}
        >
          <Icon name="check" size={10} />
          <span>{t('sessions.acpDiffFileKeep')}</span>
        </button>
        {!onRevertFile && review.onRejectFile && <button
          type="button"
          className={styles.diffHunkActionBtn}
          data-tone="danger"
          data-diff-file-reject=""
          aria-disabled={Boolean(review.busyReason) || undefined}
          title={review.busyReason || t('sessions.acpDiffFileRejectHint')}
          onClick={() => { if (!review.busyReason && activeEntry) review.onRejectFile?.(activeEntry.path); }}
        >
          <Icon name="close" size={10} />
          <span>{t('sessions.acpDiffFileReject')}</span>
        </button>}
      </> : undefined,
    };
  }, [netDiff, review, keptHashes, pendingHash, rejectHunk, activeHunks, sessionId, activeEntry, onRevertFile, t]);

  /** Keep every hunk of every file in the scope: one batch of review marks. */
  const keepScope = useCallback(async () => {
    const current = reviewRef.current;
    if (!current || scopeKeeping) return;
    setScopeKeeping(true);
    setOpenError('');
    try {
      const marks: Array<{ path: string; hash: string }> = [];
      for (const entry of files.slice(0, SCOPE_KEEP_MAX_FILES)) {
        const data = await current.load(current.scope, entry.path).catch(() => null);
        if (!data?.available) continue;
        for (const range of netDiffHunkRanges(data.baseText, data.currentText ?? '')) {
          marks.push({ path: data.path, hash: range.hash });
        }
      }
      keepDiffHunks(sessionId, marks);
    } finally {
      setScopeKeeping(false);
    }
  }, [files, scopeKeeping, sessionId]);

  useEffect(() => {
    if (!comments.length) setCommentsPreviewOpen(false);
  }, [comments.length]);

  useEffect(() => {
    if (!open || !activeEntry) return;
    const item = fileListRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, activeEntry?.path]);

  useEffect(() => {
    if (!open) {
      setFilter('');
      setOpenError('');
      return;
    }
    drawerRef.current?.focus({ preventScroll: true });
  }, [open]);

  const hasActiveEntry = Boolean(activeEntry);
  // The toolbar folds its secondary actions by the drawer's own width, which differs
  // from the viewport when docked beside the conversation or inside the Inspector.
  useLayoutEffect(() => {
    if (!open || !hasActiveEntry) return undefined;
    const drawer = drawerRef.current;
    if (!drawer) return undefined;
    const measure = () => setDrawerWidth(Math.round(drawer.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(drawer);
    return () => observer.disconnect();
  }, [open, hasActiveEntry]);

  // Fold by need: when the start group's content (with the hover-only scope actions
  // counted even while hidden) does not fit, remember the width it needs and fold one
  // level. Runs before paint, so a too-wide layout is never shown.
  useLayoutEffect(() => {
    const layout = toolbarLayoutRef.current;
    const start = toolbarStartRef.current;
    if (!layout || !start || layout.level === 2 || layout.width <= 0) return;
    // Lay the hidden scope actions out in the row (still invisible) just for this read,
    // so the file name shrinks exactly as it would on hover; restored before paint.
    const actions = scopeActionsRef.current;
    if (actions) actions.style.position = 'static';
    const shortfall = start.scrollWidth - start.clientWidth;
    if (actions) actions.style.position = '';
    if (shortfall <= 1) return;
    const foldAt = layout.width + Math.ceil(shortfall);
    setToolbarFit((prev) => {
      const base = prev.key === layout.key ? prev : { key: layout.key, scopeAt: 0, compactAt: 0 };
      if (layout.level === 0) return foldAt > base.scopeAt ? { ...base, scopeAt: foldAt } : base;
      return foldAt > base.compactAt ? { ...base, compactAt: foldAt } : base;
    });
  });

  useEffect(() => {
    setMoreOpen(false);
    setErrorCopyResult('');
  }, [activeEntry?.path, open]);

  useEffect(() => {
    if (!moreOpen) return undefined;
    moreMenuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (moreMenuRef.current?.contains(target) || moreButtonRef.current?.contains(target))) return;
      setMoreOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [moreOpen]);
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

  if (!open || !activeEntry) return null;

  const shownPath = displayPath(directory, activeEntry.path);
  const { name: activeName, folder: activeFolder } = fileChipParts(directory ?? '', activeEntry.path);
  const hasMultiple = files.length > 1;
  const canStepPrev = filtered.length > 1 && activeIndex > 0;
  const canStepNext = filtered.length > 1 && activeIndex >= 0 && activeIndex < filtered.length - 1;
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

  function stepFile(delta: -1 | 1) {
    if (!filtered.length) return;
    const base = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = Math.max(0, Math.min(filtered.length - 1, base + delta));
    const next = filtered[nextIndex];
    if (next && next.path !== activeEntry?.path) onSelectPath(next.path);
  }

  /** The file list owns the keyboard: the arrows move the active file. */
  function handleListKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Home' && event.key !== 'End') return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!filtered.length) return;
    event.preventDefault();
    event.stopPropagation();
    const last = filtered.length - 1;
    const base = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = event.key === 'ArrowUp'
      ? Math.max(0, base - 1)
      : event.key === 'ArrowDown'
        ? Math.min(last, base + 1)
        : event.key === 'Home' ? 0 : last;
    const next = filtered[nextIndex];
    if (next && next.path !== activeEntry?.path) onSelectPath(next.path);
  }

  /** The pill strip is one tablist: the arrow keys move between the files. */
  function handlePillKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!filtered.length) return;
    event.preventDefault();
    event.stopPropagation();
    const last = filtered.length - 1;
    const base = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = event.key === 'ArrowLeft' ? Math.max(0, base - 1) : Math.min(last, base + 1);
    const next = filtered[nextIndex];
    if (next && next.path !== activeEntry?.path) onSelectPath(next.path);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      const target = event.target as HTMLElement | null;
      if (target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.tagName === 'SELECT') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.ctrlKey && !event.metaKey) {
      const target = event.target as HTMLElement | null;
      const inInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.tagName === 'SELECT';
      const inDiffContent = !!target?.closest('[data-acp-diff-content]');
      if (!event.altKey && (inInput || inDiffContent)) return;
      if (filtered.length > 1) {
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
        const selector = hunkDelta > 0 ? '[data-diff-hunk-next]' : '[data-diff-hunk-prev]';
        const button = drawerRef.current?.querySelector<HTMLButtonElement>(selector);
        if (button && !button.disabled) {
          event.preventDefault();
          event.stopPropagation();
          button.click();
        }
      }
    }
  }

  function handleExternalOpen(entry: ChangedFileEntry) {
    if (!onOpenPath || opening) return;
    setOpenError('');
    const rel = displayPath(directory, entry.path);
    if (!directory || !insideDirectory(directory, entry.path)) {
      setOpenError(t('sessions.acpDiffDrawerOpenMissing'));
      return;
    }
    setOpening(true);
    void onOpenPath(entry.path)
      .catch((value) => {
        const reason = String((value as { message?: string })?.message ?? value ?? '');
        setOpenError(`${t('sessions.acpDiffDrawerOpenFailed', { path: rel, reason })} ${t('sessions.acpDiffDrawerOpenMissing')}`);
      })
      .finally(() => setOpening(false));
  }

  function handleOpenTwiglane() {
    if (!onOpenTwiglane || openingTwiglane) return;
    setOpenError('');
    setOpeningTwiglane(true);
    void onOpenTwiglane()
      .catch((value) => {
        setOpenError(String((value as { message?: string })?.message ?? value ?? ''));
      })
      .finally(() => setOpeningTwiglane(false));
  }

  function handleCopyComments() {
    const markdown = formatDiffReviewComments(comments, directory);
    if (!markdown) return;
    void writeClipboard(markdown).then((ok) => {
      setCopyCommentsResult(ok ? 'copied' : 'failed');
      window.clearTimeout(copyCommentsTimerRef.current);
      copyCommentsTimerRef.current = window.setTimeout(() => setCopyCommentsResult(''), 1600);
    });
  }

  function handleInsertComments() {
    if (!insertHandler) return;
    const markdown = formatDiffReviewComments(comments, directory);
    if (!markdown) return;
    if (insertHandler(markdown) !== true) return;
    clearHandler?.();
    setCommentsPreviewOpen(false);
  }

  async function handleSendComments() {
    if (!sendHandler || !effectiveCanSend || sendingComments) return;
    const markdown = formatDiffReviewComments(comments, directory);
    if (!markdown) return;
    setOpenError('');
    setSendingComments(true);
    try {
      await sendHandler(markdown);
      clearHandler?.();
      setCommentsPreviewOpen(false);
    } catch (value) {
      setOpenError(String((value as { message?: string })?.message ?? value ?? ''));
    } finally {
      setSendingComments(false);
    }
  }

  const showMultiScopeSwitch = Boolean(availableScopes && availableScopes.length > 1 && onChangeScope && scope);
  const showToggleScope = Boolean(!showMultiScopeSwitch && onToggleScope && scope && allFilesCount > 0);
  const hasScopeControl = showMultiScopeSwitch || showToggleScope;
  const labeledWidth = !(drawerWidth > 0 && drawerWidth < DIFF_TOOLBAR_LABELED_WIDTH);
  // Everything that changes the start group's or the bar's natural width.
  const toolbarFitKey = [
    activeEntry.path, activeEntry.change, netRevertedAbsent, shownAdded, shownRemoved,
    isWorktreeScope ? worktreeBranch ?? '' : '', review?.scope ?? '', Boolean(review?.onRejectScope), scopeKeeping,
    hasScopeControl, scope ?? '', hasMultiple, activeIndex, filtered.length, labeledWidth, isZh,
    Boolean(onBackToOverview), Boolean(onRevertFile), Boolean(onOpenTwiglane), openingTwiglane, Boolean(onOpenPath),
    Boolean(canLocateEntry && onLocateStep), Boolean(isWorktreeScope && onRefreshWorktree),
  ].join('\u0000');
  const fit = toolbarFit.key === toolbarFitKey ? toolbarFit : null;
  const compact = drawerWidth > 0 && (drawerWidth < DIFF_TOOLBAR_COMPACT_WIDTH || Boolean(fit && drawerWidth < fit.compactAt));
  const foldScope = compact || Boolean(fit && drawerWidth < fit.scopeAt);
  toolbarLayoutRef.current = { key: toolbarFitKey, width: drawerWidth, level: compact ? 2 : foldScope ? 1 : 0 };
  const iconOnly = compact || !labeledWidth;

  // Right-hand group: refresh, locate and close stay in the bar; these fold into "⋯" when narrow.
  const secondaryActions: DrawerSecondaryAction[] = [];
  if (onRevertFile) {
    secondaryActions.push({
      id: 'revert-file',
      label: isZh ? '回退该文件' : 'Revert file',
      title: isZh ? '预览并回退该文件至 Checkpoint 快照' : 'Preview & revert this file to checkpoint',
      icon: 'records',
      disabled: revertBusy,
      run: () => onRevertFile(activeEntry.path),
    });
  }
  if (onOpenTwiglane) {
    secondaryActions.push({
      id: 'twiglane',
      label: openingTwiglane ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffDrawerTwiglane'),
      title: t('sessions.reviewHint'),
      icon: 'branch',
      disabled: openingTwiglane,
      run: handleOpenTwiglane,
    });
  }
  if (onOpenPath) {
    secondaryActions.push({
      id: 'open-external',
      label: t('sessions.acpDiffDrawerOpenExternal'),
      icon: 'arrowUpRight',
      disabled: opening,
      run: () => handleExternalOpen(activeEntry),
    });
  }

  // Narrow, or measured not to fit: the hover-only scope review actions would crowd out
  // or be clipped with the file name, so they join the "⋯" menu instead of the heading.
  if (foldScope && review) {
    const currentReview = review;
    secondaryActions.push({
      id: 'scope-keep',
      label: scopeKeeping
        ? t('sessions.acpDiffScopeKeeping')
        : t(currentReview.scope === 'turn' ? 'sessions.acpDiffScopeKeepTurn' : 'sessions.acpDiffScopeKeepAll'),
      icon: 'check',
      disabled: scopeKeeping,
      menuOnly: true,
      run: () => { void keepScope(); },
    });
    if (currentReview.onRejectScope) {
      secondaryActions.push({
        id: 'scope-reject',
        label: t(currentReview.scope === 'turn' ? 'sessions.acpDiffScopeRejectTurn' : 'sessions.acpDiffScopeRejectAll'),
        title: currentReview.busyReason || undefined,
        icon: 'close',
        disabled: Boolean(currentReview.busyReason),
        menuOnly: true,
        tone: 'danger',
        run: () => { currentReview.onRejectScope?.(currentReview.scope); },
      });
    }
  }
  const inlineActions = secondaryActions.filter((action) => !action.menuOnly);
  // Compact: every secondary action; scope folded only: just the scope review actions.
  const menuActions = compact ? secondaryActions : secondaryActions.filter((action) => action.menuOnly);

  function secondaryActionAttr(id: DrawerSecondaryAction['id']): Record<string, string> {
    if (id === 'revert-file') return { 'data-acp-diff-drawer-revert-file': '' };
    if (id === 'twiglane') return { 'data-acp-diff-drawer-twiglane': '' };
    if (id === 'scope-keep') return { 'data-acp-diff-scope-keep': '' };
    if (id === 'scope-reject') return { 'data-acp-diff-scope-reject': '' };
    return { 'data-acp-diff-drawer-open-external': '' };
  }

  /** The "⋯" menu keeps focus inside: arrows move, Esc and Tab close it. */
  function handleMoreMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        moreButtonRef.current?.focus({ preventScroll: true });
      }
      setMoreOpen(false);
      return;
    }
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length;
    else if (event.key === 'ArrowUp') next = index <= 0 ? items.length - 1 : index - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next < 0) return;
    event.preventDefault();
    event.stopPropagation();
    items[next]?.focus();
  }

  function renderInlineAction(action: DrawerSecondaryAction) {
    const labeled = !iconOnly || action.id === 'twiglane';
    return <button
      key={action.id}
      type="button"
      className={labeled
        ? `${styles.diffDrawerActionBtn}${action.id === 'twiglane' ? ` ${styles.diffDrawerTwiglaneBtn}` : ''}`
        : styles.iconAction}
      {...secondaryActionAttr(action.id)}
      disabled={action.disabled}
      aria-label={action.id === 'twiglane' ? t('sessions.acpDiffDrawerTwiglane') : action.label}
      title={action.title ?? action.label}
      onClick={action.run}
    >
      <Icon name={action.icon} size={12} />
      {labeled && <span>{action.label}</span>}
    </button>;
  }

  function handleCopyErrorPath() {
    void writeClipboard(shownPath).then((ok) => {
      setErrorCopyResult(ok ? 'copied' : 'failed');
      window.clearTimeout(errorCopyTimerRef.current);
      errorCopyTimerRef.current = window.setTimeout(() => setErrorCopyResult(''), 1600);
    });
  }
  const copyCommentsLabel = copyCommentsResult === 'copied'
    ? t('sessions.acpCopied')
    : copyCommentsResult === 'failed'
      ? t('sessions.acpCopyFailed')
      : (isZh ? '复制' : 'Copy');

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
      className={`${styles.diffDrawerHead} ${inspectorStyles.diffHeadRefined} ${inspectorStyles.diffToolbar}`}
      data-acp-diff-toolbar=""
      data-compact={compact || undefined}
      data-icon-only={iconOnly || undefined}
    >
      <div ref={toolbarStartRef} className={`${styles.diffDrawerHeading} ${inspectorStyles.diffToolbarStart}`} data-acp-diff-toolbar-group="start">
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
        <Icon name="file" size={14} className={styles.diffDrawerGlyph} />
        <div className={`${styles.diffDrawerPathGroup} ${inspectorStyles.diffToolbarPath}`} title={activeEntry.path} data-acp-diff-toolbar-path="">
          <strong className={styles.diffDrawerName}>{activeName}</strong>
          {activeFolder && <span className={styles.diffDrawerFolder}>{activeFolder}</span>}
        </div>
        <AcpCopyButton text={shownPath} label={t('sessions.acpDiffDrawerCopyPath')} className={styles.diffDrawerCopyPath} />
        <span
          className={`${styles.changedFileBadge} ${inspectorStyles.diffToolbarChip}`}
          data-change={netRevertedAbsent ? 'delete' : activeEntry.change}
          data-acp-diff-reverted-badge={netRevertedAbsent || undefined}
          data-acp-diff-toolbar-status=""
        >
          {t(netRevertedAbsent ? 'sessions.acpDiffChangeReverted' : changeBadgeKey(activeEntry.change))}
        </span>
        {isWorktreeScope && worktreeBranch && <span className={`${inspectorStyles.worktreeBranchChip} ${inspectorStyles.diffToolbarBranch}`} data-acp-worktree-branch="" title={worktreeBranch}>
          <Icon name="branch" size={10} />
          <span>{worktreeBranch}</span>
        </span>}
        {(shownAdded > 0 || shownRemoved > 0) && <span className={`${styles.changedFilesStats} ${inspectorStyles.diffToolbarStats}`} data-acp-diff-drawer-stats="">
          {shownAdded > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: shownAdded })}</span>}
          {shownRemoved > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: shownRemoved })}</span>}
        </span>}
        {review && !foldScope && <span ref={scopeActionsRef} className={`${styles.diffScopeReviewActions} ${inspectorStyles.diffToolbarScopeActions}`} data-acp-diff-scope-actions="">
          <button
            type="button"
            className={styles.diffHunkActionBtn}
            data-acp-diff-scope-keep=""
            disabled={scopeKeeping}
            onClick={() => { void keepScope(); }}
          >
            <Icon name="check" size={10} />
            <span>{scopeKeeping
              ? t('sessions.acpDiffScopeKeeping')
              : t(review.scope === 'turn' ? 'sessions.acpDiffScopeKeepTurn' : 'sessions.acpDiffScopeKeepAll')}</span>
          </button>
          {review.onRejectScope && <button
            type="button"
            className={styles.diffHunkActionBtn}
            data-tone="danger"
            data-acp-diff-scope-reject=""
            aria-disabled={Boolean(review.busyReason) || undefined}
            title={review.busyReason || undefined}
            onClick={() => { if (!review.busyReason) review.onRejectScope?.(review.scope); }}
          >
            <Icon name="close" size={10} />
            <span>{t(review.scope === 'turn' ? 'sessions.acpDiffScopeRejectTurn' : 'sessions.acpDiffScopeRejectAll')}</span>
          </button>}
        </span>}
      </div>
      {(hasScopeControl || hasMultiple) && <div className={inspectorStyles.diffToolbarCenter} data-acp-diff-toolbar-group="center">
        {showMultiScopeSwitch && availableScopes && onChangeScope && scope
          ? <div className={inspectorStyles.drawerScopeGroup} role="group" aria-label={t('sessions.acpChangedFilesTitle')}>
            {availableScopes.map((itemScope) => <button
              key={itemScope}
              type="button"
              className={inspectorStyles.drawerScopeBtn}
              data-acp-diff-drawer-scope={itemScope}
              data-active={scope === itemScope || undefined}
              aria-pressed={scope === itemScope}
              onClick={() => onChangeScope(itemScope)}
            >
              {scopeLabel(itemScope)}
            </button>)}
          </div>
          : showToggleScope && onToggleScope && scope && <button
            type="button"
            className={styles.diffDrawerActionBtn}
            data-acp-diff-drawer-scope={scope}
            onClick={onToggleScope}
          >
            <span>{scopeLabel(scope)}</span>
          </button>}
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
          {activeIndex >= 0 && <span className={styles.diffDrawerCounter} data-acp-diff-drawer-counter="">
            {t('sessions.acpDiffDrawerIndex', { current: activeIndex + 1, total: filtered.length })}
          </span>}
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
      </div>}
      <div className={`${styles.diffDrawerActions} ${inspectorStyles.diffToolbarEnd}`} data-acp-diff-toolbar-group="end">
        {isWorktreeScope && onRefreshWorktree && <button
          type="button"
          className={styles.iconAction}
          data-acp-worktree-refresh=""
          disabled={worktreeLoading}
          aria-label={t('sessions.acpDiffDrawerRefreshWorktree')}
          title={t('sessions.acpDiffDrawerRefreshWorktree')}
          onClick={onRefreshWorktree}
        >
          <Icon name="refresh" size={12} />
        </button>}
        {!compact && inlineActions.filter((action) => action.id !== 'open-external').map(renderInlineAction)}
        {canLocateEntry && onLocateStep && <button
          type="button"
          className={iconOnly ? styles.iconAction : styles.diffDrawerActionBtn}
          data-acp-diff-drawer-locate=""
          aria-label={t('sessions.acpDiffDrawerLocate')}
          title={t('sessions.acpDiffDrawerLocate')}
          onClick={() => onLocateStep(activeEntry.lastStepId || activeEntry.stepId)}
        >
          <Icon name="arrowDown" size={12} />
          {!iconOnly && <span>{t('sessions.acpDiffDrawerLocate')}</span>}
        </button>}
        {!compact && inlineActions.filter((action) => action.id === 'open-external').map(renderInlineAction)}
        {menuActions.length > 0 && <span className={inspectorStyles.diffMoreWrap}>
          <button
            ref={moreButtonRef}
            type="button"
            className={styles.iconAction}
            data-acp-diff-drawer-more=""
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-label={t('sessions.acpDiffDrawerMore')}
            title={t('sessions.acpDiffDrawerMore')}
            onClick={() => setMoreOpen((value) => !value)}
          >
            <Icon name="more" size={13} />
          </button>
          {moreOpen && <div
            ref={moreMenuRef}
            className={inspectorStyles.diffMoreMenu}
            data-acp-diff-drawer-more-menu=""
            role="menu"
            aria-label={t('sessions.acpDiffDrawerMore')}
            onKeyDown={handleMoreMenuKeyDown}
          >
            {menuActions.map((action) => <button
              key={action.id}
              type="button"
              role="menuitem"
              className={inspectorStyles.diffMoreItem}
              data-tone={action.tone}
              {...secondaryActionAttr(action.id)}
              data-acp-diff-more-item={action.id}
              disabled={action.disabled}
              title={action.title}
              onClick={() => {
                setMoreOpen(false);
                moreButtonRef.current?.focus({ preventScroll: true });
                action.run();
              }}
            >
              <Icon name={action.icon} size={12} />
              <span>{action.label}</span>
            </button>)}
          </div>}
        </span>}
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

    {/* Cross-file accumulated diff review comments bar (R4) */}
    {comments.length > 0 && <div className={inspectorStyles.commentsBar} data-acp-diff-comments-bar="">
      <div className={inspectorStyles.commentsBarMain}>
        <button
          type="button"
          className={inspectorStyles.commentsBarToggle}
          data-acp-diff-comments-toggle=""
          aria-expanded={commentsPreviewOpen}
          onClick={() => setCommentsPreviewOpen((current) => !current)}
        >
          <Icon name="chevronRight" size={11} className={inspectorStyles.commentsBarChevron} />
          <Icon name="chat" size={12} />
          <span className={inspectorStyles.commentsBarCount} data-acp-diff-comments-count={comments.length}>
            {isZh ? `${comments.length} 条待发批注` : `${comments.length} ${comments.length === 1 ? 'comment' : 'comments'}`}
          </span>
        </button>
        <div className={inspectorStyles.commentsBarActions}>
          <button
            type="button"
            className={inspectorStyles.commentsBarBtn}
            data-acp-diff-comments-copy=""
            data-copy-result={copyCommentsResult || undefined}
            onClick={handleCopyComments}
          >
            <Icon name={copyCommentsResult === 'copied' ? 'check' : 'copy'} size={11} />
            <span>{copyCommentsLabel}</span>
          </button>
          {insertHandler && <button
            type="button"
            className={inspectorStyles.commentsBarBtn}
            data-acp-diff-comments-insert=""
            onClick={handleInsertComments}
          >
            <Icon name="pencil" size={11} />
            <span>{isZh ? '填入草稿' : 'Insert draft'}</span>
          </button>}
          {sendHandler && <button
            type="button"
            className={inspectorStyles.commentsBarBtn}
            data-tone="primary"
            data-acp-diff-comments-send=""
            disabled={!effectiveCanSend || sendingComments}
            title={!effectiveCanSend
              ? (isZh ? '当前会话暂不可发送消息，仍可查看、编辑、删除或复制批注' : 'Session cannot accept messages right now; you can still view, edit, delete, or copy comments')
              : (isZh ? '以纯文本直接发送审阅批注到对话' : 'Send review comments directly as plain text')}
            onClick={() => { void handleSendComments(); }}
          >
            <Icon name="arrowRight" size={11} />
            <span>{sendingComments ? (isZh ? '发送中…' : 'Sending…') : (isZh ? '直接发送' : 'Send review')}</span>
          </button>}
          {clearHandler && <button
            type="button"
            className={inspectorStyles.commentsBarBtn}
            data-tone="danger"
            data-acp-diff-comments-clear=""
            aria-label={isZh ? '清空全部批注' : 'Clear all comments'}
            title={isZh ? '清空全部批注' : 'Clear all comments'}
            onClick={clearHandler}
          >
            <Icon name="trash" size={11} />
            <span>{isZh ? '清空' : 'Clear'}</span>
          </button>}
        </div>
      </div>
      {commentsPreviewOpen && <ul className={inspectorStyles.commentsPreviewList} data-acp-diff-comments-list="">
        {comments.map((comment) => {
          const relPath = normalizeReviewPath(comment.path, directory);
          const matchingFile = files.find((entry) => (
            entry.path === comment.path || normalizeReviewPath(entry.path, directory) === relPath
          ));
          return <li key={comment.id} className={inspectorStyles.commentsPreviewItem} data-comment-id={comment.id}>
            <div className={inspectorStyles.commentsPreviewMeta}>
              {matchingFile
                ? <button
                  type="button"
                  className={inspectorStyles.commentsPreviewPathBtn}
                  onClick={() => onSelectPath(matchingFile.path)}
                >
                  {relPath}:{comment.line}
                </button>
                : <span className={inspectorStyles.commentsPreviewPath}>{relPath}:{comment.line}</span>}
              {removeHandler && <button
                type="button"
                className={inspectorStyles.miniIconBtn}
                data-tone="danger"
                aria-label={isZh ? '删除批注' : 'Delete comment'}
                onClick={() => removeHandler(comment.id)}
              >
                <Icon name="close" size={10} />
              </button>}
            </div>
            <p className={inspectorStyles.commentsPreviewBody}>{comment.body}</p>
          </li>;
        })}
      </ul>}
    </div>}

    {openError && <div className={styles.diffDrawerError} role="alert" data-acp-diff-drawer-error="">
      <Icon name="alert" size={13} />
      <span>{openError}</span>
    </div>}

    {hasFileStrip && <div className={inspectorStyles.diffStripWrap} data-acp-diff-strip-wrap="">
      {files.length > DRAWER_FILTER_THRESHOLD && <div className={inspectorStyles.diffStripFilterWrap}>
        <div className={styles.processFilesFilterBox}>
          <Icon name="search" size={12} />
          <input
            type="search"
            className={styles.processFilesFilter}
            data-acp-diff-strip-filter=""
            value={filter}
            aria-label={t('sessions.acpDiffDrawerFilter')}
            placeholder={t('sessions.acpDiffDrawerFilter')}
            onChange={(event) => setFilter(event.target.value)}
          />
          {filter && <button
            type="button"
            className={styles.processFilesClear}
            aria-label={t('sessions.acpProcessFilesFilterClear')}
            onClick={() => setFilter('')}
          >
            <Icon name="close" size={11} />
          </button>}
        </div>
      </div>}
      <div
        className={inspectorStyles.diffFileStrip}
        data-acp-diff-file-strip=""
        role="tablist"
        aria-label={t('sessions.acpDiffDrawerFiles')}
        onKeyDown={handlePillKeyDown}
      >
        {filtered.length > 0 ? filtered.map((entry, index) => {
          const { name } = fileChipParts(directory ?? '', entry.path);
          const selected = entry.path === activeEntry.path;
          const fileCommentCount = commentCounts.get(normalizeReviewPath(entry.path, directory)) ?? 0;
          return <button
            key={entry.path}
            type="button"
            role="tab"
            id={pillId(index)}
            aria-controls={contentPanelId}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className={inspectorStyles.diffFilePill}
            data-selected={selected || undefined}
            data-comment-count={fileCommentCount || undefined}
            title={entry.path}
            onClick={() => onSelectPath(entry.path)}
          >
            <span className={inspectorStyles.diffStatusMark} data-change={entry.change} data-untracked={untrackedPaths?.has(entry.path) || undefined} aria-hidden="true">
              <span className={styles.diffDrawerChangeDot} data-change={entry.change} />
              <span className={inspectorStyles.diffStatusLetter}>{diffChangeLetter(entry.change, untrackedPaths?.has(entry.path))}</span>
            </span>
            <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
            <span className={inspectorStyles.diffFilePillName}>{name}</span>
            {fileCommentCount > 0 && <span className={inspectorStyles.fileCommentPill}>{fileCommentCount}</span>}
          </button>;
        }) : <span className={inspectorStyles.diffStripEmpty}>{t('sessions.acpProcessFilesEmpty')}</span>}
      </div>
    </div>}

    <div className={styles.diffDrawerBody} data-has-sidebar={hasMultiple || undefined}>
      {hasMultiple && <div className={`${styles.diffDrawerSidebar} ${inspectorStyles.diffSidebarRefined}`} role="navigation" aria-label={t('sessions.acpDiffDrawerFiles')}>
        {files.length > DRAWER_FILTER_THRESHOLD && <div className={styles.diffDrawerFilterWrap}>
          <div className={styles.processFilesFilterBox}>
            <Icon name="search" size={12} />
            <input
              type="search"
              className={styles.processFilesFilter}
              data-acp-diff-drawer-filter=""
              value={filter}
              aria-label={t('sessions.acpDiffDrawerFilter')}
              placeholder={t('sessions.acpDiffDrawerFilter')}
              onChange={(event) => setFilter(event.target.value)}
            />
            {filter && <button
              type="button"
              className={styles.processFilesClear}
              aria-label={t('sessions.acpProcessFilesFilterClear')}
              onClick={() => setFilter('')}
            >
              <Icon name="close" size={11} />
            </button>}
          </div>
        </div>}
        <div
          ref={fileListRef}
          className={styles.diffDrawerFileList}
          role="listbox"
          aria-label={t('sessions.acpDiffDrawerFiles')}
          aria-activedescendant={activeOptionId}
          tabIndex={0}
          onKeyDown={handleListKeyDown}
        >
          {filtered.length > 0 ? filtered.map((entry, index) => {
            const { name, folder } = fileChipParts(directory ?? '', entry.path);
            const selected = entry.path === activeEntry.path;
            const fileCommentCount = commentCounts.get(normalizeReviewPath(entry.path, directory)) ?? 0;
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
                data-comment-count={fileCommentCount || undefined}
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
                    <span className={styles.diffDrawerChangeDot} data-change={entry.change} />
                    <span className={inspectorStyles.diffStatusLetter}>{diffChangeLetter(entry.change, untrackedPaths?.has(entry.path))}</span>
                  </span>
                  <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
                  <span className={styles.diffDrawerFileName}>{name}</span>
                  {fileCommentCount > 0 && <span className={inspectorStyles.fileCommentPill}>{fileCommentCount}</span>}
                  {(entry.added > 0 || entry.removed > 0) && <span className={styles.diffDrawerFileDelta}>
                    {entry.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
                    {entry.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
                  </span>}
                </span>
                {folder && <span className={`${styles.diffDrawerFileFolder} ${inspectorStyles.diffFileFolder}`}>{folder}</span>}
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

      <div
        className={`${styles.diffDrawerContent} ${inspectorStyles.diffContentRefined}`}
        data-acp-diff-content=""
        id={contentPanelId}
        role={hasFileStrip ? 'tabpanel' : undefined}
        aria-labelledby={hasFileStrip && activeIndex >= 0 ? pillId(activeIndex) : undefined}
      >
        {!netDiff && !netRevertedAbsent && activeEntry.diffs.length > 1 && <div className={styles.diffDrawerPieceMeta}>
          <p className={styles.note}>{t('sessions.acpDiffDrawerStepCount', { count: activeEntry.diffs.length })}</p>
        </div>}

        {netDiff
          ? <div key={`net:${netFileKey}`} className={styles.diffDrawerPiece} data-acp-diff-net="" data-diff-change={activeEntry.change}>
            <AcpDiff
              path={activeEntry.path}
              oldText={netDiff.baseText}
              newText={netDiff.currentText ?? ''}
              truncated={false}
              label={t(netDiff && reviewScope === 'turn' ? 'sessions.acpDiffNetTurn' : 'sessions.acpDiffNetAll')}
              open
              embedded
              hideStats
              directory={directory}
              onOpenPath={onOpenPath}
              onOpenTwiglane={onOpenTwiglane ? handleOpenTwiglane : undefined}
              twiglaneBusy={openingTwiglane}
              hunkReview={hunkReview}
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
                    hidePath={!multi}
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
                  {onOpenPath && <button
                    type="button"
                    className={styles.action}
                    data-variant="secondary"
                    data-acp-diff-error-open=""
                    disabled={opening}
                    onClick={() => handleExternalOpen(activeEntry)}
                  >
                    <Icon name="arrowUpRight" size={12} />
                    {t('sessions.acpDiffDrawerOpenExternal')}
                  </button>}
                  <button
                    type="button"
                    className={styles.action}
                    data-variant="secondary"
                    data-acp-diff-error-copy=""
                    data-copy-result={errorCopyResult || undefined}
                    onClick={handleCopyErrorPath}
                  >
                    <Icon name={errorCopyResult === 'copied' ? 'check' : 'copy'} size={12} />
                    {errorCopyResult === 'copied'
                      ? t('sessions.acpCopied')
                      : errorCopyResult === 'failed'
                        ? t('sessions.acpCopyFailed')
                        : t('sessions.acpDiffDrawerCopyPath')}
                  </button>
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

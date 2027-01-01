import { modLabel } from '../../../lib/shortcut';
import { reviewStatus } from './diffCommentsModel';
import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { writeClipboard } from '../../../lib/clipboard';
import {
  buildNumberedDiffRows,
  buildSplitDiffRows,
  expandNumberedSkipRow,
  formatUnifiedPatch,
  type DiffPiece,
  type NumberedDiffLineRow,
  type NumberedDiffSkipRow,
  type SplitDiffCell,
} from '../../../lib/textDiff';
import type { DiffPieceFind } from './AcpDiffFind';
import { AcpCopyButton } from './AcpCopyButton';
import { useImeGuard } from '../../../lib/useImeGuard';
import type { HighlightRun } from './acpHighlight';
import { AcpSessionContext } from './acpImageCache';
import { readHighlight, useViewMemory, writeHighlight } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import { displayPath, insideDirectory, visibleControls } from './acpView';
import {
  buildSplitHunkRowMap,
  computeRowLimitForHunk,
  diffHunkRanges,
  extractDiffHunks,
  readDiffViewMode,
  resolveEffectiveDiffViewMode,
  stepHunkIndex,
  subscribeDiffViewMode,
  writeDiffViewMode,
  type AcpDiffViewMode,
  type DiffHunkRange,
} from './diffHunksModel';
import {
  ACP_DIFF_COMMENT_BODY_MAX,
  ACP_DIFF_COMMENTS_MAX,
  AcpDiffCommentsContext,
  commentsForPath,
  normalizeReviewPath,
  relocateDiffComment,
  resolveDiffLine,
  type AcpDiffComment,
  type AcpDiffCommentLineKind,
  type AcpDiffCommentSide,
} from './diffCommentsModel';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';
import { errorMessage } from '../../../lib/feedback';

/** Line budget for an exact Myers diff on the changed core; beyond it only counts + Twiglane fallback are shown. */
const DIFF_LINE_LIMIT = 4000;
/** Rows drawn per increment; remaining rows can be expanded on demand. */
const ROW_LIMIT = 400;
/** Row count above which AcpDiff switches to virtualized scrolling (R4). */
const VIRTUAL_DIFF_ROW_THRESHOLD = 120;
/** Context lines retained around the trimmed changed region. */
const DIFF_CONTEXT = 2;
/** Context lines revealed per click on a skipped unchanged block. */
const SKIP_EXPAND_STEP = 20;
/** Syntax highlighting safety bounds for Diff views (R8, ADR-6). */
const DIFF_HIGHLIGHT_MAX_ROWS = 800;
const DIFF_HIGHLIGHT_MAX_SIDE_CHARS = 24_000;

/** How a toolbar outside the diff steps between its changes. */
export type AcpDiffHunkNav = {
  count: number;
  /** Some change is not kept yet, so "next" skips the kept ones. */
  unreviewed: boolean;
  step: (delta: -1 | 1) => void;
};

type DisplaySkipRow = NumberedDiffSkipRow & { skipKey: string };
type DisplayRow = DisplaySkipRow | NumberedDiffLineRow;

type CommentDraftTarget = {
  side: AcpDiffCommentSide;
  line: number;
  lineKind: AcpDiffCommentLineKind;
  codeExcerpt: string;
};

type ReviewDraft = { target: CommentDraftTarget; editingId: string | null; text: string };

// Closing the drawer unmounts its editor. Keep unsaved text in local memory only,
// separate from the saved comments and from any outgoing chat draft.
const reviewDrafts = new Map<string, ReviewDraft[]>();
function holdDraft(key: string, draft: ReviewDraft, discard = false) {
  const saved = (reviewDrafts.get(key) ?? []).filter(item =>
    draft.editingId ? item.editingId !== draft.editingId :
      item.editingId || item.target.side !== draft.target.side || item.target.codeExcerpt !== draft.target.codeExcerpt
        || item.target.line !== draft.target.line);
  if (!discard && draft.text) saved.push(draft);
  reviewDrafts.delete(key);
  if (saved.length) reviewDrafts.set(key, saved.slice(-ACP_DIFF_COMMENTS_MAX));
  if (reviewDrafts.size > 128) reviewDrafts.delete(reviewDrafts.keys().next().value!);
}

function commentKey(side: AcpDiffCommentSide, line: number): string {
  return `${side}:${line}`;
}

function commentTargetForUnifiedRow(row: NumberedDiffLineRow): CommentDraftTarget | null {
  if (row.kind === 'delete' && row.oldLine != null) {
    return { side: 'old', line: row.oldLine, lineKind: 'delete', codeExcerpt: row.text };
  }
  if (row.kind === 'insert' && row.newLine != null) {
    return { side: 'new', line: row.newLine, lineKind: 'add', codeExcerpt: row.text };
  }
  const line = row.newLine ?? row.oldLine;
  if (line == null) return null;
  return { side: row.newLine != null ? 'new' : 'old', line, lineKind: 'context', codeExcerpt: row.text };
}

function commentTargetForSplitCell(cell: SplitDiffCell | null, side: AcpDiffCommentSide): CommentDraftTarget | null {
  if (!cell) return null;
  const line = side === 'old' ? cell.oldLine : cell.newLine;
  if (line == null) return null;
  const lineKind: AcpDiffCommentLineKind = cell.kind === 'insert' ? 'add' : cell.kind === 'delete' ? 'delete' : 'context';
  return { side, line, lineKind, codeExcerpt: cell.text };
}

/**
 * Hunk-level review on a checkpoint-net diff (ADR-5): reject (revert on disk)
 * and keep (a pure review mark). Each hunk has a header row holding its
 * actions, so they never sit on top of the code; a kept hunk folds to that row.
 */
export type AcpDiffHunkReview = {
  /** Content hashes of the hunks marked kept. */
  kept: ReadonlySet<string>;
  /** Why the reject action cannot run now (a turn is running); read on hover. */
  disabledReason?: string | null;
  /** Hash of the hunk being reverted right now. */
  pendingHash?: string | null;
  /** Hash of the hunk being staged/unstaged right now (Worktree scope, R3). */
  stagingHash?: string | null;
  onReject: (hunk: DiffHunkRange) => void;
  onKeep: (hunk: DiffHunkRange) => void;
  onUnkeep: (hunk: DiffHunkRange) => void;
  /** Optional Git worktree single-hunk stage / unstage handlers (R3). */
  onStage?: (hunk: DiffHunkRange) => void;
  onUnstage?: (hunk: DiffHunkRange) => void;
  /** Reports the file's hunks so file actions can address them. */
  onHunks?: (hunks: readonly DiffHunkRange[]) => void;
};

/**
 * Virtualized row viewport for large AcpDiff tables (> VIRTUAL_DIFF_ROW_THRESHOLD rows, R4).
 * Keeps DOM size constant during rapid scrolling and supports direct hunk jump scrolling.
 */
function VirtualizedDiffRows({
  count,
  renderItem,
  scrollTargetRow,
  scrollNonce,
  className,
  nowrap,
  viewMode,
  ariaLabel,
  footer,
}: {
  count: number;
  renderItem: (index: number) => ReactNode;
  scrollTargetRow: number | null;
  scrollNonce: number | string;
  className: string;
  nowrap: boolean;
  viewMode: 'unified' | 'split';
  ariaLabel: string;
  footer?: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 22,
    overscan: 16,
  });
  const lastNonceRef = useRef<number | string>(-1);
  useEffect(() => {
    if (scrollTargetRow == null || scrollTargetRow < 0 || scrollTargetRow >= count) {
      lastNonceRef.current = -1;
      return;
    }
    if (scrollNonce === lastNonceRef.current) return;
    lastNonceRef.current = scrollNonce;
    virtualizer.scrollToIndex(scrollTargetRow, { align: 'center' });
  }, [scrollTargetRow, scrollNonce, count, virtualizer]);

  const items = virtualizer.getVirtualItems();
  return (
    <div
      ref={scrollRef}
      className={className}
      data-nowrap={nowrap || undefined}
      data-view-mode={viewMode}
      data-virtualized="true"
      role="table"
      aria-label={ariaLabel}
      style={{ maxHeight: 'min(65vh, 640px)', overflowY: 'auto' }}
    >
      <div style={{ height: `${virtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
        {items.map((virtualRow) => (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualRow.start}px)`,
            }}
          >
            {renderItem(virtualRow.index)}
          </div>
        ))}
      </div>
      {footer}
    </div>
  );
}

const HIGHLIGHTABLE_EXTS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'javascript',
  'ts', 'tsx', 'mts', 'cts', 'typescript',
  'json', 'jsonc', 'json5',
  'rs', 'rust',
  'py', 'python', 'python3',
  'sh', 'bash', 'zsh', 'shell',
  'toml',
  'yml', 'yaml',
  'go', 'golang',
  'css', 'scss', 'less',
  'html', 'htm', 'xml', 'svg', 'vue',
  'sql',
  'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx',
  'java', 'cs', 'kt', 'kts', 'scala', 'dart', 'objc',
  'swift', 'rb', 'php', 'phtml',
  'diff', 'patch',
  'md', 'markdown', 'mdx',
  'ini', 'env', 'properties', 'conf', 'cfg',
  'ps1', 'lua', 'cmake', 'proto',
]);

function languageFromPath(path: string): string | null {
  const base = path.split(/[\\/]/).pop() ?? '';
  const lowerBase = base.toLowerCase();
  if (lowerBase === 'dockerfile' || lowerBase === 'containerfile') return 'dockerfile';
  if (lowerBase === 'cmakelists.txt') return 'cmake';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return HIGHLIGHTABLE_EXTS.has(ext) ? ext : null;
}

function splitHighlightLines(runs: HighlightRun[]): HighlightRun[][] {
  const lines: HighlightRun[][] = [[]];
  for (const run of runs) {
    const parts = run.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i]) lines[lines.length - 1].push({ text: parts[i], className: run.className });
    }
  }
  return lines;
}

function renderSyntaxRuns(runs: HighlightRun[] | undefined, fallbackText: string): ReactNode {
  if (!runs || !runs.length) return visibleControls(fallbackText) || ' ';
  return runs.map((run, index) => {
    const text = visibleControls(run.text);
    return run.className ? <span key={index} className={run.className}>{text}</span> : text;
  });
}

function mergePiecesWithSyntax(pieces: readonly DiffPiece[], runs: readonly HighlightRun[]): ReactNode {
  const out: ReactNode[] = [];
  let pIdx = 0;
  let pOff = 0;
  let rIdx = 0;
  let rOff = 0;
  let key = 0;

  while (pIdx < pieces.length) {
    const piece = pieces[pIdx];
    const pRemain = piece.text.length - pOff;
    if (pRemain <= 0) {
      pIdx += 1;
      pOff = 0;
      continue;
    }
    const run = rIdx < runs.length ? runs[rIdx] : null;
    const rRemain = run ? run.text.length - rOff : pRemain;
    if (run && rRemain <= 0) {
      rIdx += 1;
      rOff = 0;
      continue;
    }
    const take = Math.min(pRemain, rRemain);
    const slice = visibleControls(piece.text.slice(pOff, pOff + take));
    const tokenClass = run?.className ?? '';
    const opClass = piece.op === 'insert'
      ? styles.diffWordIns
      : piece.op === 'delete'
        ? styles.diffWordDel
        : '';
    const combined = [opClass, tokenClass].filter(Boolean).join(' ');
    out.push(combined ? <span key={key++} className={combined}>{slice}</span> : slice);
    pOff += take;
    if (run) rOff += take;
  }

  return out.length ? out : ' ';
}

function renderHighlighted(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe || ' ';
  const runs = splitMatchRuns(safe, query, caseSensitive);
  if (!runs.length) return ' ';
  return runs.map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

function renderRowContent(
  row: { text: string; pieces?: DiffPiece[] },
  query: string,
  caseSensitive: boolean,
  syntaxRuns?: HighlightRun[],
) {
  if (query.trim()) return renderHighlighted(row.text, query, caseSensitive);
  if (row.pieces?.length) {
    if (syntaxRuns?.length) return mergePiecesWithSyntax(row.pieces, syntaxRuns);
    return row.pieces.map((piece, index) => {
      const text = visibleControls(piece.text);
      if (piece.op === 'insert') return <span key={index} className={styles.diffWordIns}>{text}</span>;
      if (piece.op === 'delete') return <span key={index} className={styles.diffWordDel}>{text}</span>;
      return text;
    });
  }
  if (syntaxRuns?.length) return renderSyntaxRuns(syntaxRuns, row.text);
  return visibleControls(row.text) || ' ';
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));
}

/**
 * A file change: its path (clickable when inside the session directory), added
 * and removed line counts, Unified/Split dual-pane toggle with narrow-screen
 * fallback, line-level review comments, copy-updated-text action, line-number
 * gutters, and incremental row expansion for long diffs.
 */
export function AcpDiff({
  path,
  oldText,
  newText,
  truncated,
  partial = false,
  oldPath = null,
  previousOmitted = false,
  label,
  badge,
  open = true,
  embedded = false,
  hideStats = false,
  hidePath = false,
  embeddedActions,
  toolbar,
  forceOpen = false,
  directory,
  onOpenPath,
  onOpenTwiglane,
  twiglaneBusy = false,
  searchQuery = '',
  searchCase = false,
  memoryKey = '',
  defaultViewMode,
  hunkReview,
  commentsEnabled = false,
  commentScope = '',
  focusCommentId,
  onCommentFocused,
}: {
  path: string;
  oldText: string | null;
  newText: string;
  truncated: boolean;
  /** Partial patch snippet without full surrounding file context (disables skip expansion). */
  partial?: boolean;
  /** Previous path when renamed or copied, used for unified patch headers. */
  oldPath?: string | null;
  previousOmitted?: boolean;
  /** The heading; defaults to "new" or "edit" with the path. */
  label?: string;
  /** A small badge in the heading, e.g. the decision behind a write the host made. */
  badge?: ReactNode;
  open?: boolean;
  /** Slimmer embedded presentation inside AcpDiffDrawer where the drawer header already shows the filename and actions. */
  embedded?: boolean;
  /** Suppresses the embedded +N -N badge when an outer drawer header already displays the file's delta stats. */
  hideStats?: boolean;
  /** Suppresses the embedded file path when an outer drawer header already displays it and no piece label is set. */
  hidePath?: boolean;
  /** Optional inline actions placed in the slim embedded header (e.g. locate step). */
  embeddedActions?: ReactNode;
  /** The surrounding toolbar owns the view tools: the diff follows its wrapping, keeps a
   *  heading only for a labelled piece, and hands over how to step between changes. */
  toolbar?: { wrap: boolean; navRef?: MutableRefObject<AcpDiffHunkNav | null>; find?: DiffPieceFind };
  /** Forces the diff open when search or navigation lands inside it. */
  forceOpen?: boolean;
  /** Session working directory; enables direct file opening when `path` lies inside. */
  directory?: string;
  onOpenPath?: (target: string) => Promise<void>;
  /** Launches Twiglane review for the full worktree when inline diff is degraded or user wants full review. */
  onOpenTwiglane?: () => void;
  twiglaneBusy?: boolean;
  searchQuery?: string;
  searchCase?: boolean;
  /** Remembers what the reader opened under this key when the card can unmount with its timeline. */
  memoryKey?: string;
  /** Optional initial view mode override when no persisted preference exists. */
  defaultViewMode?: AcpDiffViewMode;
  /** Hunk reject/keep actions for a checkpoint-net diff; absent everywhere else. */
  hunkReview?: AcpDiffHunkReview | null;
  /** Offers line-level review comments when an `AcpDiffCommentsContext` is provided. */
  commentsEnabled?: boolean;
  commentScope?: string;
  focusCommentId?: string;
  onCommentFocused?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const commentsCtx = useContext(AcpDiffCommentsContext);
  const canComment = Boolean(commentsEnabled && commentsCtx);
  const allComments = commentsCtx?.comments;
  const commentDirectory = directory ?? commentsCtx?.directory;
  const atCommentLimit = (allComments?.length ?? 0) >= ACP_DIFF_COMMENTS_MAX;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyId = useId();
  const [expanded, setExpanded] = useViewMemory(memoryKey && `${memoryKey}:open`, open || forceOpen);
  const [prevForceOpen, setPrevForceOpen] = useState(false);
  if (forceOpen !== prevForceOpen) {
    setPrevForceOpen(forceOpen);
    if (forceOpen) setExpanded(true);
  }
  const [rowLimit, setRowLimit] = useViewMemory(memoryKey && `${memoryKey}:rows`, ROW_LIMIT);
  const [expandedSkips, setExpandedSkips] = useViewMemory<Record<string, number>>(memoryKey && `${memoryKey}:skips`, {});
  const [activeHunkIndex, setActiveHunkIndex] = useState(0);
  const [highlightedHunkIndex, setHighlightedHunkIndex] = useState<number | null>(null);
  const [pendingScrollHunk, setPendingScrollHunk] = useState<{ index: number; nonce: number } | null>(null);
  const lastScrolledNonceRef = useRef(-1);
  const [ownWrap, setWrap] = useViewMemory(memoryKey && `${memoryKey}:wrap`, true);
  const wrap = toolbar?.wrap ?? ownWrap;
  const [revealedKept, setRevealedKept] = useState<ReadonlySet<string>>(() => new Set());
  const [draftTarget, setDraftTarget] = useState<CommentDraftTarget | null>(null);
  const [draftBody, setDraftBody] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState('');
  const justSaved = useRef<string | null>(null);
  const [detached, setDetached] = useState<ReviewDraft | null>(null);
  const draftKey = JSON.stringify([commentsCtx?.sessionId, commentScope, normalizeReviewPath(path, commentDirectory)]);
  const commentIme = useImeGuard();
  const [openError, setOpenError] = useState('');
  const [patchResult, setPatchResult] = useState<'' | 'copied' | 'failed'>('');
  const patchTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(patchTimerRef.current), []);

  // Persisted Unified / Split preference synced across diff cards (R3).
  const storedViewMode = useSyncExternalStore(
    subscribeDiffViewMode,
    readDiffViewMode,
    () => defaultViewMode ?? 'unified',
  );
  const [localViewMode, setLocalViewMode] = useState<AcpDiffViewMode | null>(defaultViewMode ?? null);
  const preferredViewMode: AcpDiffViewMode = localViewMode ?? storedViewMode;
  const [containerWidth, setContainerWidth] = useState<number | null>(null);

  useEffect(() => {
    if (!expanded) return undefined;
    const node = rootRef.current;
    if (!node) return undefined;
    const measure = () => {
      const width = Math.round(node.getBoundingClientRect().width || node.clientWidth);
      setContainerWidth((prev) => (prev === width ? prev : width));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded]);

  const selectViewMode = useCallback((next: AcpDiffViewMode) => {
    setLocalViewMode(null);
    writeDiffViewMode(next);
  }, []);

  const { mode: effectiveViewMode, autoFallback: splitAutoFallback } = resolveEffectiveDiffViewMode(
    preferredViewMode,
    containerWidth,
  );

  // Compute line diffs lazily when expanded so a batch tool call with dozens of folded diffs
  // spends zero CPU and memory until the reader opens one.
  const diff = useMemo(
    () => (expanded ? buildNumberedDiffRows(oldText, newText, { context: DIFF_CONTEXT, lineLimit: DIFF_LINE_LIMIT }) : null),
    [expanded, oldText, newText],
  );

  const shownContent = useRef({ path, oldText, newText });
  useEffect(() => {
    // Only other content starts over: a card mounted again keeps the rows its reader opened.
    const shown = shownContent.current;
    if (shown.path === path && shown.oldText === oldText && shown.newText === newText) return;
    shownContent.current = { path, oldText, newText };
    setRowLimit(ROW_LIMIT);
    setExpandedSkips({});
    setActiveHunkIndex(0);
    setHighlightedHunkIndex(null);
    setPendingScrollHunk(null);
    lastScrolledNonceRef.current = -1;
  }, [path, oldText, newText, setRowLimit, setExpandedSkips]);

  useLayoutEffect(() => {
    setRevealedKept(new Set());
    const saved = canComment ? reviewDrafts.get(draftKey)?.at(-1) : null;
    const line = saved && resolveDiffLine(saved.target, oldText, newText);
    const restored = saved && line != null ? saved : null;
    if (restored && line && restored.target.line !== line) {
      holdDraft(draftKey, restored, true);
      holdDraft(draftKey, { ...restored, target: { ...restored.target, line } });
    }
    setDetached(saved && !restored ? saved : null);
    setDraftTarget(restored && !restored.editingId && line ? { ...restored.target, line } : null);
    setDraftBody(restored && !restored.editingId ? restored.text : '');
    setEditingId(restored?.editingId ?? null);
    setEditingBody(restored?.editingId ? restored.text : '');
  }, [draftKey, canComment, oldText, newText]);

  const fileComments = useMemo(
    () => (canComment && allComments ? commentsForPath(allComments, path, commentDirectory)
      .filter(note => !note.scope || note.scope === commentScope) : []),
    [canComment, allComments, path, commentDirectory, commentScope],
  );
  const commentsByRowKey = useMemo(() => {
    const map = new Map<string, AcpDiffComment[]>();
    for (const comment of fileComments) {
      if (comment.stale) continue;
      const key = commentKey(comment.side, comment.line);
      const list = map.get(key);
      if (list) list.push(comment);
      else map.set(key, [comment]);
    }
    return map;
  }, [fileComments]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (justSaved.current) {
      const card = Array.from(root.querySelectorAll<HTMLElement>('[data-diff-comment-card]'))
        .find(node => node.dataset.diffCommentCard === justSaved.current);
      justSaved.current = null;
      card?.focus({ preventScroll: true });
      card?.scrollIntoView({ block: 'nearest' });
    } else if (draftTarget || editingId) {
      // autoFocus only reveals the textarea. Include its Save and Cancel buttons.
      root.querySelector('[data-diff-comment-input], [data-diff-comment-edit-input]')
        ?.closest('[data-diff-comment-composer], [data-diff-comment-card]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [draftTarget, editingId]);

  function openDraftComposer(target: CommentDraftTarget) {
    setEditingId(null);
    setEditingBody('');
    setDraftTarget(target);
    const saved = reviewDrafts.get(draftKey)?.find(item => !item.editingId &&
      item.target.side === target.side && item.target.line === target.line && item.target.codeExcerpt === target.codeExcerpt);
    setDraftBody(saved?.text ?? '');
  }

  function closeDraftComposer() {
    if (draftTarget) holdDraft(draftKey, { target: draftTarget, editingId: null, text: '' }, true);
    setDraftTarget(null);
    setDraftBody('');
  }

  function closeEditedComment(comment: AcpDiffComment) {
    holdDraft(draftKey, { target: comment, editingId: comment.id, text: '' }, true);
    setEditingId(null);
    setEditingBody('');
  }

  function saveDraftComment() {
    if (!commentsCtx || !draftTarget || !draftBody.trim() || atCommentLimit) return;
    const created = commentsCtx.addComment({
      path,
      scope: commentScope === 'worktree' || commentScope === 'turn' ? commentScope : 'all',
      side: draftTarget.side,
      line: draftTarget.line,
      lineKind: draftTarget.lineKind,
      codeExcerpt: draftTarget.codeExcerpt,
      body: draftBody,
    });
    if (created) {
      justSaved.current = created.id;
      closeDraftComposer();
    }
  }

  function saveEditedComment(commentId: string) {
    if (!commentsCtx || !editingBody.trim()) return;
    const updated = commentsCtx.updateComment(commentId, editingBody);
    if (updated) {
      justSaved.current = updated.id;
      closeEditedComment(updated);
    }
  }

  function deleteComment(commentId: string) {
    commentsCtx?.removeComment(commentId);
    const comment = fileComments.find(item => item.id === commentId);
    if (editingId === commentId && comment) closeEditedComment(comment);
  }

  const canExpandSkip = oldText != null && !partial && !previousOmitted;

  const displayRows = useMemo<DisplayRow[]>(() => {
    if (!diff || diff.tooLarge) return [];
    const out: DisplayRow[] = [];
    const total = diff.rows.length;
    for (let index = 0; index < total; index += 1) {
      const row = diff.rows[index];
      if (row.kind !== 'skip') {
        out.push(row);
        continue;
      }
      const skipKey = `${row.oldStart}:${row.oldEnd}:${row.newStart}:${row.newEnd}`;
      const revealed = canExpandSkip ? (expandedSkips[skipKey] ?? 0) : 0;
      if (!revealed) {
        out.push({ ...row, skipKey });
        continue;
      }
      const position: 'leading' | 'middle' | 'trailing' = index === 0
        ? 'leading'
        : index === total - 1
          ? 'trailing'
          : 'middle';
      const expandedChunk = expandNumberedSkipRow(row, diff.beforeLines, { expanded: revealed, position });
      for (const piece of expandedChunk) {
        if (piece.kind === 'skip') out.push({ ...piece, skipKey });
        else out.push(piece);
      }
    }
    return out;
  }, [diff, canExpandSkip, expandedSkips]);

  const find = toolbar?.find;
  const findQuery = find?.query ?? '';
  const findCase = !!find?.matchCase;
  const matches = useMemo(() => {
    const rows: number[] = [];
    const texts = new Set<string>();
    if (findQuery) {
      const needle = findCase ? findQuery : findQuery.toLowerCase();
      displayRows.forEach((row, index) => {
        if (row.kind === 'skip') return;
        const text = visibleControls(row.text);
        if (!(findCase ? text : text.toLowerCase()).includes(needle)) return;
        rows.push(index);
        texts.add(row.text);
      });
    }
    return { rows, texts };
  }, [displayRows, findQuery, findCase]);
  const pieceIndex = find?.piece ?? 0;
  const report = displayRows.length ? find?.report : undefined;
  useLayoutEffect(() => {
    if (!report) return;
    report(pieceIndex, matches.rows.length);
    return () => report(pieceIndex, null);
  }, [report, pieceIndex, matches.rows.length]);

  const minLimitForSearch = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!diff || !forceOpen || !trimmed || displayRows.length <= ROW_LIMIT) return ROW_LIMIT;
    const needle = searchCase ? trimmed : trimmed.toLowerCase();
    let lastHit = -1;
    for (let index = displayRows.length - 1; index >= 0; index -= 1) {
      const row = displayRows[index];
      if (row.kind === 'skip') continue;
      const hay = visibleControls(row.text);
      if ((searchCase ? hay : hay.toLowerCase()).includes(needle)) {
        lastHit = index;
        break;
      }
    }
    return lastHit >= ROW_LIMIT ? Math.ceil((lastHit + 1) / ROW_LIMIT) * ROW_LIMIT : ROW_LIMIT;
  }, [forceOpen, searchQuery, searchCase, diff, displayRows]);

  const effectiveLimit = Math.max(rowLimit, minLimitForSearch);
  const shown = useMemo(() => displayRows.slice(0, effectiveLimit), [displayRows, effectiveLimit]);
  const hidden = diff ? displayRows.length - shown.length : 0;

  const splitRows = useMemo(
    () => (effectiveViewMode === 'split' ? buildSplitDiffRows(shown) : []),
    [effectiveViewMode, shown],
  );

  const hunks = useMemo(() => extractDiffHunks(displayRows), [displayRows]);
  const reviewing = Boolean(hunkReview);
  const hunkRanges = useMemo(
    () => (reviewing ? diffHunkRanges(displayRows, hunks) : []),
    [reviewing, displayRows, hunks],
  );
  const onHunks = hunkReview?.onHunks;
  useEffect(() => {
    if (onHunks && diff) onHunks(diff.tooLarge ? [] : hunkRanges);
  }, [onHunks, hunkRanges, diff]);
  const safeActiveHunkIndex = hunks.length > 0
    ? Math.min(Math.max(activeHunkIndex, 0), hunks.length - 1)
    : -1;

  const unifiedHunkLookup = useMemo(() => {
    const startByRow = new Map<number, number>();
    const endByRow = new Map<number, number>();
    const hunkByRow = new Map<number, number>();
    for (const hunk of hunks) {
      startByRow.set(hunk.startRowIndex, hunk.index);
      endByRow.set(hunk.endRowIndex, hunk.index);
      for (let r = hunk.startRowIndex; r <= hunk.endRowIndex; r += 1) {
        hunkByRow.set(r, hunk.index);
      }
    }
    return { startByRow, endByRow, hunkByRow };
  }, [hunks]);

  const splitHunkLookup = useMemo(
    () => (effectiveViewMode === 'split' ? buildSplitHunkRowMap(splitRows) : null),
    [effectiveViewMode, splitRows],
  );

  // Review links identify a side and line. Reveal hidden context and kept changes
  // before asking a virtualized table to mount the destination row.
  const focusComment = focusCommentId && fileComments.find(note => note.id === focusCommentId && !note.stale);
  const focusRow = focusComment ? displayRows.findIndex(row => {
    const old = focusComment.side === 'old';
    if (row.kind !== 'skip') return (old ? row.oldLine : row.newLine) === focusComment.line;
    return (old ? row.oldStart : row.newStart) <= focusComment.line && (old ? row.oldEnd : row.newEnd) >= focusComment.line;
  }) : -1;
  const focusViewRow = focusComment && effectiveViewMode === 'split'
    ? splitRows.findIndex(row => row.kind === 'pair' && (focusComment.side === 'old' ? row.left : row.right)?.line === focusComment.line)
    : focusRow;
  useLayoutEffect(() => {
    if (!focusComment || focusRow < 0) return;
    const row = displayRows[focusRow];
    if (row.kind === 'skip') {
      if (canExpandSkip) setExpandedSkips(prev => ({ ...prev, [row.skipKey]: (prev[row.skipKey] ?? 0) + row.count }));
      return;
    }
    if (pendingScrollHunk) {
      setPendingScrollHunk(null);
      lastScrolledNonceRef.current = -1;
    }
    if (focusRow >= effectiveLimit) setRowLimit(Math.ceil((focusRow + 1) / ROW_LIMIT) * ROW_LIMIT);
    const index = unifiedHunkLookup.hunkByRow.get(focusRow);
    if (index === undefined) return;
    setActiveHunkIndex(index);
    const hash = hunkRanges[index]?.hash;
    if (hash && hunkReview?.kept.has(hash) && !revealedKept.has(hash)) {
      setRevealedKept(previous => new Set(previous).add(hash));
    }
  }, [focusComment, focusRow, displayRows, canExpandSkip, setExpandedSkips, effectiveLimit, setRowLimit, unifiedHunkLookup, hunkRanges, hunkReview, revealedKept, pendingScrollHunk]);
  const focusCommentCard = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: 'center', inline: 'nearest' });
    onCommentFocused?.();
  }, [onCommentFocused]);

  // Searching the drawer is independent of timeline search. Keep virtualization
  // on, and only reveal the page and folded review group of the destination.
  const foundRow = matches.rows[find?.current ?? -1] ?? -1;
  const found = displayRows[foundRow];
  const onLeft = found?.kind === 'delete';
  const foundViewRow = found && found.kind !== 'skip' && effectiveViewMode === 'split'
    ? splitRows.findIndex(row => row.kind === 'pair' && (onLeft
      ? row.left?.line === found.oldLine
      : row.right?.line === found.newLine))
    : foundRow;
  const findToken = foundRow === -1 ? '' : JSON.stringify([find?.nonce, findQuery, findCase, foundRow, effectiveViewMode, wrap]);
  const lastFind = useRef('');
  const jumpToMatch = !!findToken && lastFind.current !== findToken && !focusComment;
  useLayoutEffect(() => {
    if (!findToken) lastFind.current = '';
    if (!jumpToMatch) return;
    if (pendingScrollHunk) {
      setPendingScrollHunk(null);
      lastScrolledNonceRef.current = -1;
    }
    if (foundRow >= effectiveLimit) setRowLimit(Math.ceil((foundRow + 1) / ROW_LIMIT) * ROW_LIMIT);
    const index = unifiedHunkLookup.hunkByRow.get(foundRow);
    if (index === undefined) return;
    setActiveHunkIndex(index);
    setHighlightedHunkIndex(null);
    const hash = hunkRanges[index]?.hash;
    if (hash && hunkReview?.kept.has(hash) && !revealedKept.has(hash)) {
      setRevealedKept(previous => new Set(previous).add(hash));
    }
  }, [findToken, jumpToMatch, pendingScrollHunk, foundRow, effectiveLimit, setRowLimit, unifiedHunkLookup, hunkRanges, hunkReview, revealedKept]);
  const revealMatch = useCallback((node: HTMLSpanElement | null) => {
    if (!node || !findToken || lastFind.current === findToken) return;
    lastFind.current = findToken;
    // Wait until the virtual row has been measured. Never steal keyboard focus
    // from the query or scroll back when a user later revisits this row.
    requestAnimationFrame(() => {
      if (node.isConnected && lastFind.current === findToken) {
        (node.querySelector('mark') ?? node).scrollIntoView({ block: 'center', inline: 'nearest' });
      }
    });
  }, [findToken]);

  const jumpToHunk = useCallback((targetIndex: number) => {
    if (!hunks.length) return;
    const clamped = ((targetIndex % hunks.length) + hunks.length) % hunks.length;
    const target = hunks[clamped];
    if (!target) return;
    setActiveHunkIndex(clamped);
    setHighlightedHunkIndex(clamped);
    const nextLimit = computeRowLimitForHunk(target, effectiveLimit, ROW_LIMIT);
    if (nextLimit > rowLimit) {
      setRowLimit(nextLimit);
    }
    setPendingScrollHunk((prev) => ({ index: clamped, nonce: (prev?.nonce ?? 0) + 1 }));
  }, [hunks, effectiveLimit, rowLimit]);

  const hasUnreviewed = hunkReview && hunkRanges.some(range => !hunkReview.kept.has(range.hash));
  const nextHunkLabel = hasUnreviewed
    ? t('sessions.acpDiffNextUnreviewed')
    : isZh ? '下一处改动 (] / F7)' : 'Next change (] / F7)';
  const stepHunk = useCallback((delta: -1 | 1) => {
    if (!hunks.length) return;
    let next = stepHunkIndex(safeActiveHunkIndex, hunks.length, delta);
    if (delta === 1 && hasUnreviewed && hunkReview) {
      while (next !== safeActiveHunkIndex && hunkRanges[next] && hunkReview.kept.has(hunkRanges[next].hash)) {
        next = stepHunkIndex(next, hunks.length, delta);
      }
    }
    if (next >= 0) jumpToHunk(next);
  }, [hunks.length, safeActiveHunkIndex, jumpToHunk, hasUnreviewed, hunkRanges, hunkReview]);

  const navRef = toolbar?.navRef;
  useEffect(() => {
    if (!navRef) return undefined;
    const nav: AcpDiffHunkNav = { count: hunks.length, unreviewed: !!hasUnreviewed, step: stepHunk };
    navRef.current = nav;
    return () => { if (navRef.current === nav) navRef.current = null; };
  }, [navRef, hunks.length, hasUnreviewed, stepHunk]);

  useEffect(() => {
    if (!pendingScrollHunk || !expanded) return;
    if (pendingScrollHunk.nonce === lastScrolledNonceRef.current) return;
    const root = rootRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>(`[data-diff-hunk-index="${pendingScrollHunk.index}"]`);
    if (!target) return;
    lastScrolledNonceRef.current = pendingScrollHunk.nonce;
    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({
      block: 'nearest',
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
  }, [pendingScrollHunk, expanded, effectiveLimit, effectiveViewMode]);

  const language = useMemo(() => languageFromPath(path), [path]);
  const syntaxEligible = Boolean(
    expanded
    && language
    && diff
    && !diff.tooLarge
    && shown.length > 0
    && shown.length <= DIFF_HIGHLIGHT_MAX_ROWS
    && (oldText == null || oldText.length <= DIFF_HIGHLIGHT_MAX_SIDE_CHARS)
    && newText.length <= DIFF_HIGHLIGHT_MAX_SIDE_CHARS,
  );
  const sessionId = useContext(AcpSessionContext) || '';
  const [syntaxLines, setSyntaxLines] = useState<{
    oldLines: HighlightRun[][] | null;
    newLines: HighlightRun[][] | null;
  }>({ oldLines: null, newLines: null });

  useEffect(() => {
    if (!syntaxEligible || !language) {
      setSyntaxLines((prev) => (prev.oldLines || prev.newLines ? { oldLines: null, newLines: null } : prev));
      return undefined;
    }
    const cachedOld = oldText != null ? readHighlight(sessionId, oldText, language) : null;
    const cachedNew = readHighlight(sessionId, newText, language);
    if ((oldText == null || cachedOld) && cachedNew) {
      setSyntaxLines({
        oldLines: cachedOld ? splitHighlightLines(cachedOld) : null,
        newLines: splitHighlightLines(cachedNew),
      });
      return undefined;
    }
    let cancelled = false;
    let stopWaiting: (() => void) | undefined;
    void import('./acpHighlight').then((module) => Promise.all([
      oldText != null
        ? (cachedOld ? Promise.resolve(cachedOld) : module.highlight(oldText, language).then((runs) => {
            if (runs) writeHighlight(sessionId, oldText, language, runs);
            return runs;
          }))
        : Promise.resolve(null),
      cachedNew
        ? Promise.resolve(cachedNew)
        : module.highlight(newText, language).then((runs) => {
            if (runs) writeHighlight(sessionId, newText, language, runs);
            return runs;
          }),
    ])).then(([oldRuns, newRuns]) => {
      if (cancelled) return;
      const apply = () => setSyntaxLines({
        oldLines: oldRuns ? splitHighlightLines(oldRuns) : null,
        newLines: newRuns ? splitHighlightLines(newRuns) : null,
      });
      // The colors draw the lines anew, which drops a selection inside them: they wait for its end.
      const selecting = () => {
        const selection = window.getSelection();
        return !!selection && !selection.isCollapsed && !!rootRef.current
          && (rootRef.current.contains(selection.anchorNode) || rootRef.current.contains(selection.focusNode));
      };
      if (!selecting()) { apply(); return; }
      const retry = () => { if (!selecting()) { stopWaiting?.(); apply(); } };
      stopWaiting = () => document.removeEventListener('selectionchange', retry);
      document.addEventListener('selectionchange', retry);
    }).catch(() => {});
    return () => { cancelled = true; stopWaiting?.(); };
  }, [syntaxEligible, language, sessionId, oldText, newText]);

  const heading = label ?? (oldText == null ? t('sessions.acpDiffNew', { path }) : t('sessions.acpDiffEdit', { path }));
  const canOpenPath = !!onOpenPath && !!directory && insideDirectory(directory, path);
  // A path inside the session directory is shown relative to it. While finding,
  // the whole path stays so every hit the count includes is visible.
  const pathAt = heading.lastIndexOf(path);
  const shownPath = searchQuery.trim() ? path : displayPath(directory, path);
  const headingSuffix = pathAt < 0 ? '' : heading.slice(pathAt + path.length);
  const headingView = !path || pathAt < 0
    ? renderHighlighted(heading, searchQuery, searchCase)
    : <>
      {pathAt > 0 && renderHighlighted(heading.slice(0, pathAt), searchQuery, searchCase)}
      <span className={styles.diffPathName}>{renderHighlighted(shownPath, searchQuery, searchCase)}</span>
      {headingSuffix && renderHighlighted(headingSuffix, searchQuery, searchCase)}
    </>;

  const canWrapToggle = expanded && !!diff && !diff.tooLarge && diff.rows.length > 0;
  const canNavigateHunks = canWrapToggle && hunks.length > 0;

  function handleDiffKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!canNavigateHunks || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;

    if (event.key === ']' || (event.key === 'F7' && !event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      stepHunk(1);
      return;
    }
    if (event.key === '[' || (event.key === 'F7' && event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      stepHunk(-1);
    }
  }

  const hunkNav = canNavigateHunks && hunks.length > 1 && !navRef ? <span
    className={inspectorStyles.diffHunkNav}
    role="group"
    aria-label={isZh ? '改动块导航' : 'Diff hunk navigation'}
    data-diff-hunk-nav=""
  >
    <button
      type="button"
      className={inspectorStyles.diffHunkBtn}
      data-diff-hunk-prev=""
      aria-label={isZh ? '上一处改动 ([ / Shift+F7)' : 'Previous change ([ / Shift+F7)'}
      title={isZh ? '上一处改动 ([ / Shift+F7)' : 'Previous change ([ / Shift+F7)'}
      onClick={() => stepHunk(-1)}
    >
      <Icon name="arrowUp" size={11} />
    </button>
    <span
      className={inspectorStyles.diffHunkCounter}
      data-diff-hunk-counter=""
      data-active-hunk={safeActiveHunkIndex + 1}
      data-total-hunks={hunks.length}
      aria-live="polite"
    >
      {`${safeActiveHunkIndex + 1} / ${hunks.length}`}
    </span>
    <button
      type="button"
      className={inspectorStyles.diffHunkBtn}
      data-diff-hunk-next=""
      aria-label={nextHunkLabel}
      title={nextHunkLabel}
      onClick={() => stepHunk(1)}
    >
      <Icon name="arrowDown" size={11} />
    </button>
  </span> : null;

  const viewModeToggle = canWrapToggle && !toolbar ? <span
    className={styles.diffViewModeGroup}
    role="group"
    aria-label={isZh ? 'Diff 视图模式' : 'Diff view mode'}
    data-diff-view-toggle=""
  >
    <button
      type="button"
      className={styles.diffViewModeBtn}
      data-diff-view-mode="unified"
      aria-pressed={preferredViewMode === 'unified'}
      title={isZh ? '单栏 Unified 视图' : 'Unified view'}
      onClick={() => selectViewMode('unified')}
    >
      {isZh ? '单栏' : 'Unified'}
    </button>
    <button
      type="button"
      className={styles.diffViewModeBtn}
      data-diff-view-mode="split"
      aria-pressed={preferredViewMode === 'split'}
      title={isZh ? '双栏 Split 视图' : 'Split side-by-side view'}
      onClick={() => selectViewMode('split')}
    >
      {isZh ? '双栏' : 'Split'}
    </button>
  </span> : null;

  const wrapButton = canWrapToggle && !toolbar ? <button
    type="button"
    className={styles.codeToggle}
    data-diff-wrap=""
    aria-pressed={wrap}
    title={t(wrap ? 'sessions.acpDiffNoWrap' : 'sessions.acpDiffWrap')}
    onClick={() => setWrap((current) => !current)}
  >
    {t(wrap ? 'sessions.acpDiffWrap' : 'sessions.acpDiffNoWrap')}
  </button> : null;

  const patchLabel = patchResult === 'copied'
    ? t('sessions.acpCopied')
    : patchResult === 'failed'
      ? t('sessions.acpCopyFailed')
      : t('sessions.acpDiffCopyPatch');
  const copyPatchButton = canWrapToggle && !toolbar ? <button
    type="button"
    className={styles.codeToggle}
    data-diff-copy-patch=""
    data-copy-result={patchResult || undefined}
    aria-label={patchLabel}
    title={patchLabel}
    onClick={() => {
      const patch = formatUnifiedPatch(path, oldText, newText, { oldPath });
      void writeClipboard(patch).then((ok) => {
        setPatchResult(ok ? 'copied' : 'failed');
        window.clearTimeout(patchTimerRef.current);
        patchTimerRef.current = window.setTimeout(() => setPatchResult(''), 1600);
      });
    }}
  >
    {patchLabel}
  </button> : null;

  function handleExpandSkip(row: DisplaySkipRow) {
    if (!canExpandSkip) return;
    const step = row.count <= SKIP_EXPAND_STEP ? row.count : SKIP_EXPAND_STEP;
    setExpandedSkips((current) => ({
      ...current,
      [row.skipKey]: (current[row.skipKey] ?? 0) + step,
    }));
    setRowLimit((current) => current + step);
  }

  function renderSkipRow(row: DisplaySkipRow, isSplit: boolean) {
    const step = Math.min(SKIP_EXPAND_STEP, row.count);
    return <div
      key={`skip:${row.skipKey}:${row.oldStart}`}
      className={`${styles.diffSkip} ${isSplit ? styles.diffSplitSkip : ''} ${inspectorStyles.diffSkipRefined}`}
      role="row"
    >
      {canExpandSkip
        ? <button
          type="button"
          role="cell"
          className={styles.diffSkipBtn}
          data-diff-skip-expand=""
          aria-label={t('sessions.acpDiffSkipExpandAria', { step, count: row.count })}
          onClick={() => handleExpandSkip(row)}
        >
          <Icon name="chevronsUpDown" size={11} />
          <span>{t('sessions.acpDiffSkip', { count: row.count })}</span>
          <span className={styles.diffSkipHint}>{t('sessions.acpDiffSkipExpandHint')}</span>
        </button>
        : <span role="cell">{t('sessions.acpDiffSkip', { count: row.count })}</span>}
    </div>;
  }

  function commentLineLabel(side: AcpDiffCommentSide, line: number): string {
    return t(side === 'old' ? 'sessions.acpDiffCommentOldLine' : 'sessions.acpDiffCommentLine', { line });
  }

  function renderCommentTrigger(target: CommentDraftTarget): ReactNode {
    const label = t(target.side === 'old' ? 'sessions.acpDiffCommentAddOldAria' : 'sessions.acpDiffCommentAddAria', { line: target.line });
    return <button
      type="button"
      className={styles.diffCommentTrigger}
      data-diff-comment-add=""
      data-side={target.side}
      data-line={target.line}
      aria-label={label}
      title={label}
      onClick={() => openDraftComposer(target)}
    >
      <Icon name="chat" size={10} />
      <span>{t('sessions.acpDiffCommentAdd')}</span>
    </button>;
  }

  /** A line-number cell; with comments on, it also holds the "+ 批注" trigger shown on hover or focus. */
  function renderLineNo(
    value: number | null,
    labelKey: string,
    className: string,
    target: CommentDraftTarget | null,
    asCell: boolean,
  ): ReactNode {
    return <span
      className={`${className}${target ? ` ${styles.diffLineNoCommentable}` : ''}`}
      role={asCell ? 'cell' : undefined}
      aria-label={t(labelKey)}
    >
      {value ?? ''}
      {target && renderCommentTrigger(target)}
    </span>;
  }

  function renderCommentCards(rowComments: readonly AcpDiffComment[], key: string): ReactNode {
    if (!rowComments.length) return null;
    return <div key={key} className={styles.diffCommentThread} data-diff-comment-thread="" role="row">
      <div role="cell" className={styles.diffCommentThreadCell}>
        {rowComments.map((comment) => {
          const isEditing = editingId === comment.id;
          return <div
            key={comment.id}
            ref={comment === focusComment ? focusCommentCard : undefined}
            className={styles.diffCommentCard}
            tabIndex={-1}
            data-diff-comment-card={comment.id}
            data-sent={comment.sentAt ? '' : undefined}
          >
            <div className={styles.diffCommentCardHead}>
              <span className={styles.diffCommentLineTag} data-kind={comment.lineKind}>{commentLineLabel(comment.side, comment.line)}</span>
              {comment.delivery && <span className={styles.diffCommentSentTag} data-diff-comment-sent={comment.sentAt ? '' : undefined} data-delivery={comment.delivery}>{reviewStatus(comment.delivery, isZh)}</span>}
              <span className={styles.diffCommentCardActions}>
                {!isEditing && <button
                  type="button"
                  className={styles.diffCommentActionBtn}
                  data-diff-comment-edit={comment.id}
                  aria-label={t('sessions.acpDiffCommentEdit')}
                  title={t('sessions.acpDiffCommentEdit')}
                  onClick={() => {
                    setDraftTarget(null);
                    setDraftBody('');
                    setEditingId(comment.id);
                    setEditingBody(reviewDrafts.get(draftKey)?.find(item => item.editingId === comment.id)?.text ?? comment.body);
                  }}
                >
                  <Icon name="pencil" size={11} />
                </button>}
                <button
                  type="button"
                  className={styles.diffCommentActionBtn}
                  data-tone="danger"
                  data-diff-comment-delete={comment.id}
                  aria-label={t('sessions.acpDiffCommentDelete')}
                  title={t('sessions.acpDiffCommentDelete')}
                  onClick={() => deleteComment(comment.id)}
                >
                  <Icon name="trash" size={11} />
                </button>
              </span>
            </div>
            {isEditing
              ? <div className={styles.diffCommentEditor}>
                <textarea
                  className={styles.diffCommentTextarea}
                  data-diff-comment-edit-input={comment.id}
                  value={editingBody}
                  maxLength={ACP_DIFF_COMMENT_BODY_MAX}
                  rows={2}
                  autoFocus
                  aria-label={t('sessions.acpDiffCommentEdit')}
                  onChange={(event) => {
                    setEditingBody(event.target.value);
                    holdDraft(draftKey, { target: comment, editingId: comment.id, text: event.target.value });
                  }}
                  onCompositionStart={commentIme.onCompositionStart}
                  onCompositionEnd={commentIme.onCompositionEnd}
                  onBlur={commentIme.reset}
                  onKeyDown={(event) => {
                    if (commentIme.isImeEvent(event)) return;
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      closeEditedComment(comment);
                    } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                      event.preventDefault();
                      event.stopPropagation();
                      saveEditedComment(comment.id);
                    }
                  }}
                />
                <div className={styles.diffCommentEditorActions}>
                  <button type="button" className={styles.diffCommentCancelBtn} onClick={() => closeEditedComment(comment)}>
                    {t('sessions.acpDiffCommentCancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.diffCommentSaveBtn}
                    data-diff-comment-edit-save={comment.id}
                    disabled={!editingBody.trim()}
                    onClick={() => saveEditedComment(comment.id)}
                  >
                    {t('sessions.acpDiffCommentUpdate')}
                  </button>
                </div>
              </div>
              : <p className={styles.diffCommentBody} data-diff-comment-body="">{comment.body}</p>}
          </div>;
        })}
      </div>
    </div>;
  }

  function renderDraftComposer(target: CommentDraftTarget, key: string): ReactNode {
    const lineTag = commentLineLabel(target.side, target.line);
    const stale = fileComments.filter(note => note.stale);
    const unique = stale.length > 0 && resolveDiffLine(target, oldText, newText) === target.line;
    return <div key={key} className={styles.diffCommentComposer} data-diff-comment-composer="" data-side={target.side} data-line={target.line} role="row">
      <div role="cell" className={styles.diffCommentThreadCell}>
        <div className={styles.diffCommentComposerHead}>
          <span className={styles.diffCommentLineTag} data-kind={target.lineKind}>{lineTag}</span>
          {atCommentLimit && <span className={styles.diffCommentLimitNote} role="status">
            {t('sessions.acpDiffCommentLimit', { count: ACP_DIFF_COMMENTS_MAX })}
          </span>}
        </div>
        {!draftBody && stale.map(note => <div key={note.id} className={styles.diffCommentCard}>
          <code className={styles.diffCommentBody}>{note.codeExcerpt}</code>
          <p className={styles.diffCommentBody}>{note.body}</p>
          <button type="button" className={styles.diffCommentCancelBtn} disabled={!unique}
            data-diff-relocate={note.id} onClick={() => {
              if (!commentsCtx || !relocateDiffComment(commentsCtx.sessionId, note, target, oldText, newText)) return;
              const edit = reviewDrafts.get(draftKey)?.find(item => item.editingId === note.id);
              if (edit) holdDraft(draftKey, { ...edit, target });
              if (detached?.editingId === note.id) setDetached(null);
              closeDraftComposer();
            }}>
            {t(unique ? 'sessions.acpReviewRelocate' : 'sessions.acpReviewChooseUnique')}
          </button>
        </div>)}
        <textarea
          className={styles.diffCommentTextarea}
          data-diff-comment-input=""
          value={draftBody}
          maxLength={ACP_DIFF_COMMENT_BODY_MAX}
          rows={2}
          autoFocus
          disabled={atCommentLimit}
          aria-label={t('sessions.acpDiffCommentPlaceholder', { target: lineTag, mod: modLabel })}
          placeholder={t('sessions.acpDiffCommentPlaceholder', { target: lineTag, mod: modLabel })}
          onChange={(event) => {
            setDraftBody(event.target.value);
            holdDraft(draftKey, { target, editingId: null, text: event.target.value });
          }}
          onCompositionStart={commentIme.onCompositionStart}
          onCompositionEnd={commentIme.onCompositionEnd}
          onBlur={commentIme.reset}
          onKeyDown={(event) => {
            if (commentIme.isImeEvent(event)) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              closeDraftComposer();
            } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              saveDraftComment();
            }
          }}
        />
        <div className={styles.diffCommentEditorActions}>
          <button type="button" className={styles.diffCommentCancelBtn} data-diff-comment-cancel="" onClick={closeDraftComposer}>
            {t('sessions.acpDiffCommentCancel')}
          </button>
          <button
            type="button"
            className={styles.diffCommentSaveBtn}
            data-diff-comment-save=""
            disabled={atCommentLimit || !draftBody.trim()}
            onClick={saveDraftComment}
          >
            {t('sessions.acpDiffCommentSave')}
          </button>
        </div>
      </div>
    </div>;
  }

  function renderLineText(row: NumberedDiffLineRow, syntax: HighlightRun[] | undefined, current: boolean, unified = false) {
    const matched = matches.texts.has(row.text);
    return <span
      className={styles.diffText}
      role={unified ? 'cell' : undefined}
      data-diff-find-current={current || undefined}
      ref={current ? revealMatch : undefined}
    >{renderRowContent(row, matched ? findQuery : searchQuery, matched ? findCase : searchCase, syntax)}</span>;
  }

  function renderSplitRow(row: (typeof splitRows)[number], index: number): ReactNode {
    if (row.kind === 'skip') {
      return renderSkipRow(row.skip, true);
    }
    const leftTarget = canComment ? commentTargetForSplitCell(row.left, 'old') : null;
    const rightTarget = canComment ? commentTargetForSplitCell(row.right, 'new') : null;
    const leftSyntax = row.left?.oldLine != null ? syntaxLines.oldLines?.[row.left.oldLine - 1] : undefined;
    const rightSyntax = row.right?.newLine != null ? syntaxLines.newLines?.[row.right.newLine - 1] : undefined;
    const leftComments = leftTarget ? (commentsByRowKey.get(commentKey('old', leftTarget.line)) ?? []) : [];
    const rightComments = rightTarget ? (commentsByRowKey.get(commentKey('new', rightTarget.line)) ?? []) : [];
    const rowComments = leftComments.length && rightComments.length ? [...leftComments, ...rightComments] : leftComments.length ? leftComments : rightComments;
    const draftOnLeft = Boolean(draftTarget && leftTarget && draftTarget.side === 'old' && draftTarget.line === leftTarget.line);
    const draftOnRight = Boolean(draftTarget && rightTarget && draftTarget.side === 'new' && draftTarget.line === rightTarget.line);
    const splitHunkStart = splitHunkLookup?.startByRow.get(index);
    const splitRowHunk = splitHunkLookup?.hunkByRow.get(index);
    const splitHunkEnd = splitHunkLookup?.endByRow.get(index) !== undefined;
    const isSplitHunkActive = splitRowHunk !== undefined && highlightedHunkIndex === splitRowHunk;

    return <Fragment key={`split:${index}`}>
      <div
        className={`${styles.diffSplitRow} ${inspectorStyles.diffSplitRowRefined}`}
        data-diff-hunk-index={splitHunkStart !== undefined ? splitHunkStart : undefined}
        data-diff-hunk-member={splitRowHunk !== undefined ? splitRowHunk : undefined}
        data-diff-hunk-active={isSplitHunkActive ? 'true' : undefined}
        data-diff-hunk-start={isSplitHunkActive && splitHunkStart !== undefined ? 'true' : undefined}
        data-diff-hunk-end={isSplitHunkActive && splitHunkEnd ? 'true' : undefined}
        role="row"
      >
        {row.left
          ? <div className={`${styles.diffSplitCell} ${inspectorStyles.diffRowRefined}`} data-side="old" data-op={row.left.kind} role="cell">
            {renderLineNo(row.left.oldLine, 'sessions.acpDiffOldLine', `${styles.diffLineNo} ${styles.diffSplitLineNo} ${inspectorStyles.diffLineNoRefined}`, leftTarget, false)}
            <span className={styles.diffSign} aria-hidden="true">
              {row.left.kind === 'delete' ? '−' : ' '}
            </span>
            {renderLineText(row.left, leftSyntax, onLeft && index === foundViewRow)}
          </div>
          : <div className={styles.diffSplitEmpty} data-side="old" data-empty="true" role="cell" aria-hidden="true" />}

        {row.right
          ? <div className={`${styles.diffSplitCell} ${inspectorStyles.diffRowRefined}`} data-side="new" data-op={row.right.kind} role="cell">
            {renderLineNo(row.right.newLine, 'sessions.acpDiffNewLine', `${styles.diffLineNo} ${styles.diffSplitLineNo} ${inspectorStyles.diffLineNoRefined}`, rightTarget, false)}
            <span className={styles.diffSign} aria-hidden="true">
              {row.right.kind === 'insert' ? '+' : ' '}
            </span>
            {renderLineText(row.right, rightSyntax, !onLeft && index === foundViewRow)}
          </div>
          : <div className={styles.diffSplitEmpty} data-side="new" data-empty="true" role="cell" aria-hidden="true" />}
      </div>
      {renderCommentCards(rowComments, `split-comments:${index}`)}
      {(draftOnLeft || draftOnRight) && draftTarget && renderDraftComposer(draftTarget, `split-draft:${index}`)}
    </Fragment>;
  }

  function renderUnifiedRow(row: DisplayRow, index: number): ReactNode {
    if (row.kind === 'skip') {
      return renderSkipRow(row, false);
    }
    const rowSyntax = row.kind === 'delete'
      ? (row.oldLine != null ? syntaxLines.oldLines?.[row.oldLine - 1] : undefined)
      : (row.newLine != null ? syntaxLines.newLines?.[row.newLine - 1] : undefined);
    const target = canComment ? commentTargetForUnifiedRow(row) : null;
    const rowComments = target ? (commentsByRowKey.get(commentKey(target.side, target.line)) ?? []) : [];
    // Old-side comments on an unchanged line (added in Split view) show here too.
    const extraOldComments = row.kind === 'equal' && row.oldLine != null && target?.side === 'new'
      ? (commentsByRowKey.get(commentKey('old', row.oldLine)) ?? [])
      : [];
    const allRowComments = extraOldComments.length ? [...extraOldComments, ...rowComments] : rowComments;
    const showDraft = Boolean(draftTarget && target && draftTarget.side === target.side && draftTarget.line === target.line);
    const unifiedHunkStart = unifiedHunkLookup.startByRow.get(index);
    const unifiedRowHunk = unifiedHunkLookup.hunkByRow.get(index);
    const unifiedHunkEnd = unifiedHunkLookup.endByRow.get(index) !== undefined;
    const isUnifiedHunkActive = unifiedRowHunk !== undefined && highlightedHunkIndex === unifiedRowHunk;
    const lineNoClass = `${styles.diffLineNo} ${inspectorStyles.diffLineNoRefined}`;
    return <Fragment key={index}>
      <div
        className={`${styles.diffRow} ${inspectorStyles.diffRowRefined}`}
        data-op={row.kind}
        data-diff-hunk-index={unifiedHunkStart !== undefined ? unifiedHunkStart : undefined}
        data-diff-hunk-member={unifiedRowHunk !== undefined ? unifiedRowHunk : undefined}
        data-diff-hunk-active={isUnifiedHunkActive ? 'true' : undefined}
        data-diff-hunk-start={isUnifiedHunkActive && unifiedHunkStart !== undefined ? 'true' : undefined}
        data-diff-hunk-end={isUnifiedHunkActive && unifiedHunkEnd ? 'true' : undefined}
        role="row"
      >
        {renderLineNo(row.oldLine, 'sessions.acpDiffOldLine', lineNoClass, target?.side === 'old' ? target : null, true)}
        {renderLineNo(row.newLine, 'sessions.acpDiffNewLine', lineNoClass, target?.side === 'new' ? target : null, true)}
        <span className={styles.diffSign} role="cell" aria-label={t(row.kind === 'insert' ? 'sessions.acpDiffInsertLine' : row.kind === 'delete' ? 'sessions.acpDiffDeleteLine' : 'sessions.acpDiffSameLine')}>
          {row.kind === 'insert' ? '+' : row.kind === 'delete' ? '−' : ' '}
        </span>
        {renderLineText(row, rowSyntax, index === foundRow, true)}
      </div>
      {renderCommentCards(allRowComments, `comments:${index}`)}
      {showDraft && draftTarget && renderDraftComposer(draftTarget, `draft:${index}`)}
    </Fragment>;
  }

  function toggleKeptReveal(hash: string) {
    setRevealedKept((current) => {
      const next = new Set(current);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  }

  /**
   * One hunk under its own header row: the label, its +N -N and the review
   * actions sit in that row, never on top of the code. A kept hunk folds to
   * the header row until it is shown again.
   */
  function renderHunkGroup(range: DiffHunkRange, rows: ReactNode[], virtualizeConfig?: {
    count: number;
    start: number;
    renderItem: (localIndex: number) => ReactNode;
    viewMode: 'unified' | 'split';
  }): ReactNode {
    if (!hunkReview) return rows;
    const hunk = hunks[range.index];
    const added = hunk?.added ?? range.newCount;
    const removed = hunk?.removed ?? range.oldCount;
    const kept = hunkReview.kept.has(range.hash);
    const folded = kept && !revealedKept.has(range.hash);
    const pending = hunkReview.pendingHash === range.hash;
    const staging = hunkReview.stagingHash === range.hash;
    const updating = Boolean(hunkReview.pendingHash || hunkReview.stagingHash);
    const blocked = Boolean(hunkReview.disabledReason) || updating;
    const label = t('sessions.acpDiffHunkLabel', { index: range.index + 1, total: hunks.length });
    return <div
      key={`hunk:${range.index}`}
      className={styles.diffHunkGroup}
      data-diff-hunk-group={range.index}
      data-kept={kept || undefined}
      data-folded={folded || undefined}
      role="rowgroup"
      aria-label={label}
    >
      <div className={styles.diffHunkHead} data-diff-hunk-head="" data-diff-hunk-kept={folded ? range.index : undefined} role="row">
        <span role="cell" className={styles.diffHunkHeadCell}>
          {kept
            ? <button
              type="button"
              className={styles.diffHunkHeadToggle}
              data-diff-hunk-fold=""
              aria-expanded={!folded}
              title={folded ? t('sessions.acpDiffHunkKeptShow') : t('sessions.acpDiffHunkKeptHide')}
              onClick={() => toggleKeptReveal(range.hash)}
            >
              <Icon name={folded ? 'chevronRight' : 'chevronDown'} size={11} />
              <Icon name="check" size={11} className={styles.diffHunkKeptGlyph} />
              <span>{t('sessions.acpDiffHunkKept')}</span>
              {hunks.length > 1 && <span className={styles.diffHunkHeadLabel}>{label}</span>}
            </button>
            : hunks.length > 1 && <span className={styles.diffHunkHeadLabel}>{label}</span>}
          <span className={styles.diffHunkHeadStats}>
            {added > 0 && <span className={styles.diffAdded}>{t('sessions.acpDiffAdded', { count: added })}</span>}
            {removed > 0 && <span className={styles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: removed })}</span>}
          </span>
          <span className={styles.diffHunkActionsCell} data-diff-hunk-actions="">
            {hunkReview.onStage && <button
              type="button"
              className={styles.diffHunkActionBtn}
              data-tone="keep"
              data-diff-hunk-stage=""
              aria-disabled={blocked || undefined}
              aria-busy={staging || undefined}
              aria-label={`${t('sessions.acpDiffHunkStage')} · ${label}`}
              title={hunkReview.disabledReason || t('sessions.acpDiffHunkStageHint')}
              onClick={() => { if (!blocked) hunkReview.onStage?.(range); }}
            >
              <Icon name="plus" size={10} />
              <span>{t('sessions.acpDiffHunkStage')}</span>
            </button>}
            {hunkReview.onUnstage && <button
              type="button"
              className={styles.diffHunkActionBtn}
              data-diff-hunk-unstage=""
              aria-disabled={blocked || undefined}
              aria-busy={staging || undefined}
              aria-label={`${t('sessions.acpDiffHunkUnstage')} · ${label}`}
              title={hunkReview.disabledReason || t('sessions.acpDiffHunkUnstageHint')}
              onClick={() => { if (!blocked) hunkReview.onUnstage?.(range); }}
            >
              <span>{t('sessions.acpDiffHunkUnstage')}</span>
            </button>}
            {kept
              ? <button
                type="button"
                className={styles.diffHunkActionBtn}
                data-diff-hunk-unkeep=""
                disabled={updating}
                aria-label={`${t('sessions.acpDiffHunkUnkeep')} · ${label}`}
                onClick={() => hunkReview.onUnkeep(range)}
              >
                {t('sessions.acpDiffHunkUnkeep')}
              </button>
              : <>
                <button
                  type="button"
                  className={styles.diffHunkActionBtn}
                  data-tone="danger"
                  data-diff-hunk-reject=""
                  aria-disabled={blocked || undefined}
                  aria-busy={pending || undefined}
                  aria-label={`${t('sessions.acpDiffHunkReject')} · ${label}`}
                  title={hunkReview.disabledReason || t('sessions.acpDiffHunkRejectHint')}
                  onClick={() => { if (!blocked) hunkReview.onReject(range); }}
                >
                  <Icon name="close" size={10} />
                  <span>{pending ? t('sessions.acpDiffHunkRejecting') : t('sessions.acpDiffHunkReject')}</span>
                </button>
                <button
                  type="button"
                  className={styles.diffHunkActionBtn}
                  data-tone="keep"
                  data-diff-hunk-keep=""
                  disabled={updating}
                  aria-label={`${t('sessions.acpDiffHunkKeep')} · ${label}`}
                  title={t('sessions.acpDiffHunkKeepHint')}
                  onClick={() => hunkReview.onKeep(range)}
                >
                  <Icon name="check" size={10} />
                  <span>{t('sessions.acpDiffHunkKeep')}</span>
                </button>
              </>}
          </span>
        </span>
      </div>
      {!folded && (virtualizeConfig
        ? <VirtualizedDiffRows
          count={virtualizeConfig.count}
          renderItem={virtualizeConfig.renderItem}
          scrollTargetRow={focusComment ? focusViewRow - virtualizeConfig.start : jumpToMatch ? foundViewRow - virtualizeConfig.start : null}
          scrollNonce={focusComment ? focusComment.id : findToken}
          className={virtualizeConfig.viewMode === 'split' ? `${styles.diffRows} ${styles.diffRowsSplit}` : styles.diffRows}
          nowrap={!wrap}
          viewMode={virtualizeConfig.viewMode}
          ariaLabel={label}
        />
        : rows)}
    </div>;
  }

  /** Rows of one view with every hunk grouped for review; plain rows otherwise. */
  function renderGroupedRows<R>(
    rows: readonly R[],
    lookup: { startByRow: Map<number, number>; endByRow: Map<number, number> } | null,
    render: (row: R, index: number) => ReactNode,
    viewMode: 'unified' | 'split',
  ): ReactNode[] {
    if (!hunkReview || !lookup) return rows.map(render);
    const out: ReactNode[] = [];
    for (let index = 0; index < rows.length; index += 1) {
      const hunkIndex = lookup.startByRow.get(index);
      const range = hunkIndex === undefined ? undefined : hunkRanges[hunkIndex];
      if (!range) {
        out.push(render(rows[index], index));
        continue;
      }
      let end = index;
      while (end < rows.length - 1 && lookup.endByRow.get(end) !== hunkIndex) end += 1;
      const hunkLen = end - index + 1;
      if (!searchQuery.trim() && hunkLen > VIRTUAL_DIFF_ROW_THRESHOLD) {
        const startIdx = index;
        out.push(renderHunkGroup(range, [], {
          count: hunkLen,
          start: startIdx,
          renderItem: (localIdx) => render(rows[startIdx + localIdx], startIdx + localIdx),
          viewMode,
        }));
      } else {
        const group: ReactNode[] = [];
        for (let r = index; r <= end; r += 1) group.push(render(rows[r], r));
        out.push(renderHunkGroup(range, group));
      }
      index = end;
    }
    return out;
  }

  function renderUnifiedBody(): ReactNode[] {
    return renderGroupedRows(shown, unifiedHunkLookup, renderUnifiedRow, 'unified');
  }

  function renderSplitBody(): ReactNode[] {
    return renderGroupedRows(splitRows, splitHunkLookup, renderSplitRow, 'split');
  }

  return <div
    ref={rootRef}
    className={styles.diff}
    data-content="diff"
    data-open={expanded || undefined}
    data-embedded={embedded || undefined}
    data-view-mode={effectiveViewMode}
    tabIndex={canNavigateHunks ? -1 : undefined}
    onKeyDown={handleDiffKeyDown}
  >
    {detached && <div className={styles.diffCommentCard} role="status" data-acp-detached-draft="">
      <strong>{t('sessions.acpReviewChanged')}</strong>
      <code className={styles.diffCommentBody}>{detached.target.codeExcerpt}</code>
      <p className={styles.diffCommentBody}>{detached.text}</p>
      <div className={styles.diffCommentEditorActions}>
        <AcpCopyButton text={detached.text} label={t('sessions.acpDiffCommentsCopy')} />
        <button type="button" className={styles.diffCommentCancelBtn} onClick={() => {
          holdDraft(draftKey, detached, true);
          setDetached(null);
        }}>{t('sessions.acpDiffCommentDelete')}</button>
      </div>
    </div>}
    {toolbar && !label ? null : embedded
      ? <div
        className={styles.diffHeadEmbedded}
        data-compact-head={(!label && hidePath) || undefined}
      >
        <span className={styles.diffContext}>
          {(label || !hidePath) && <span className={styles.diffPath} title={label || path}>
            <span className={label ? styles.diffPieceTitle : styles.diffPathName}>{label ?? shownPath}</span>
          </span>}
          {!hideStats && diff && (diff.added > 0 || diff.removed > 0) && <span className={styles.diffStats}>
            {diff.added > 0 && <span className={styles.diffAdded}>{t('sessions.acpDiffAdded', { count: diff.added })}</span>}
            {diff.removed > 0 && <span className={styles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: diff.removed })}</span>}
          </span>}
          {hunkNav}
        </span>
        <span className={styles.diffHeadTools}>
          {viewModeToggle}
          {wrapButton}
          {copyPatchButton}
          {embeddedActions}
          <AcpCopyButton text={newText} label={t('sessions.acpDiffCopyNew')} />
        </span>
      </div>
      : <div className={styles.diffHead}>
        <button
          type="button"
          className={styles.diffToggle}
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((value) => !value)}
        >
          <Icon name="chevronRight" size={12} className={styles.disclosure} />
          <span className={styles.diffPath} title={path}>
            {headingView}
          </span>
        </button>
        <span className={styles.diffHeadTools}>
          {badge}
          {diff && (diff.added > 0 || diff.removed > 0) && <span className={styles.diffStats}>
            {diff.added > 0 && <span className={styles.diffAdded}>{t('sessions.acpDiffAdded', { count: diff.added })}</span>}
            {diff.removed > 0 && <span className={styles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: diff.removed })}</span>}
          </span>}
          {hunkNav}
          {viewModeToggle}
          {wrapButton}
          {copyPatchButton}
          {canOpenPath && <button
            type="button"
            className={styles.iconAction}
            data-diff-open=""
            aria-label={t('sessions.acpLocationOpen', { path })}
            title={t('sessions.acpLocationOpen', { path })}
            onClick={() => {
              setOpenError('');
              void onOpenPath(path).catch((value) => setOpenError(errorMessage(value)));
            }}
          >
            <Icon name="arrowUpRight" size={12} />
          </button>}
          <AcpCopyButton text={newText} label={t('sessions.acpDiffCopyNew')} />
        </span>
      </div>}
    {expanded && diff && <div id={bodyId} className={styles.diffBody}>
      {openError && <p className={styles.error} role="alert">{openError}</p>}
      {previousOmitted && <p className={styles.note}>{t('sessions.acpDiffPreviousOmitted')}</p>}
      {splitAutoFallback && !diff.tooLarge && diff.rows.length > 0 && <p
        className={styles.diffSplitFallbackNote}
        data-diff-split-fallback=""
        role="status"
      >
        {isZh ? '当前宽度使用单栏，加宽后恢复双栏。' : 'Showing a unified diff until the pane is wide enough for split view.'}
      </p>}
      {diff.tooLarge
        ? <div className={styles.diffFallbackBanner} data-acp-diff-too-large="">
          <p className={styles.note}>{t('sessions.acpDiffTooLarge')}</p>
          {onOpenTwiglane && <button
            type="button"
            className={styles.diffTwiglaneBtn}
            data-acp-diff-open-twiglane=""
            disabled={twiglaneBusy}
            onClick={onOpenTwiglane}
          >
            <Icon name="branch" size={12} />
            <span>{twiglaneBusy ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
          </button>}
        </div>
        : diff.rows.length === 0
          ? <div className={styles.diffFallbackBanner}>
            <p className={styles.note}>{t('sessions.acpDiffNoLineChanges')}</p>
            {truncated && onOpenTwiglane && <button
              type="button"
              className={styles.diffTwiglaneBtn}
              data-acp-diff-open-twiglane=""
              disabled={twiglaneBusy}
              onClick={onOpenTwiglane}
            >
              <Icon name="branch" size={12} />
              <span>{twiglaneBusy ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
            </button>}
          </div>
          : (() => {
            const isSplit = effectiveViewMode === 'split';
            const rowClassName = isSplit
              ? `${styles.diffRows} ${styles.diffRowsSplit}`
              : styles.diffRows;
            const moreFooter = hidden > 0 ? <div className={styles.diffMoreBar}>
              <span className={styles.note}>{t('sessions.acpDiffMoreRows', { count: hidden })}</span>
              <button
                type="button"
                className={styles.linkAction}
                data-diff-more=""
                onClick={() => setRowLimit((current) => Math.max(current, effectiveLimit) + ROW_LIMIT)}
              >
                {t('sessions.acpDiffShowMore', { count: hidden })}
              </button>
            </div> : null;
            const activeRowCount = isSplit ? splitRows.length : shown.length;
            const useVirtualized = !hunkReview && !searchQuery.trim() && activeRowCount > VIRTUAL_DIFF_ROW_THRESHOLD;
            if (useVirtualized) {
              const targetHunk = !focusComment && !jumpToMatch && pendingScrollHunk ? hunks[pendingScrollHunk.index] : null;
              let scrollTargetRow: number | null = focusComment ? focusViewRow : jumpToMatch ? foundViewRow : null;
              if (targetHunk) {
                if (isSplit && splitHunkLookup) {
                  for (const [rowIdx, hIdx] of splitHunkLookup.startByRow.entries()) {
                    if (hIdx === pendingScrollHunk!.index) { scrollTargetRow = rowIdx; break; }
                  }
                } else {
                  scrollTargetRow = targetHunk.startRowIndex;
                }
              }
              return <VirtualizedDiffRows
                count={activeRowCount}
                renderItem={(idx) => (isSplit ? renderSplitRow(splitRows[idx], idx) : renderUnifiedRow(shown[idx], idx))}
                scrollTargetRow={scrollTargetRow}
                scrollNonce={focusComment ? focusComment.id : jumpToMatch ? findToken : pendingScrollHunk?.nonce ?? 0}
                className={rowClassName}
                nowrap={!wrap}
                viewMode={effectiveViewMode}
                ariaLabel={heading}
                footer={moreFooter}
              />;
            }
            return <div
              className={rowClassName}
              data-nowrap={!wrap || undefined}
              data-view-mode={effectiveViewMode}
              role="table"
              aria-label={heading}
            >
              {isSplit ? renderSplitBody() : renderUnifiedBody()}
              {moreFooter}
            </div>;
          })()}
      {truncated && <div className={styles.diffTruncatedBar}>
        <p className={styles.truncatedNote}>{t('sessions.acpDiffTruncated')}</p>
        {!diff.tooLarge && diff.rows.length > 0 && onOpenTwiglane && <button
          type="button"
          className={styles.diffTwiglaneBtn}
          data-acp-diff-open-twiglane=""
          disabled={twiglaneBusy}
          onClick={onOpenTwiglane}
        >
          <Icon name="branch" size={12} />
          <span>{twiglaneBusy ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
        </button>}
      </div>}
    </div>}
  </div>;
}

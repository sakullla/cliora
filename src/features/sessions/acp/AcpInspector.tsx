import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
import { writeClipboard } from '../../../lib/clipboard';
import type {
  AcpBackgroundItem,
  AcpCheckpointList,
  AcpCheckpointSummary,
  AcpDiffChange,
  AcpHunkRange,
  AcpHunkRevertResult,
  AcpReviewFileDiff,
  AcpReviewScope,
  AcpRevertPreview,
  AcpRevertResult,
  AcpSessionSnapshot,
  AcpTimelineItem,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
} from '../../../types/acp';
import { acpStateKey } from '../acpSession';
import { CHANGED_FILES_PAGE } from './AcpChangedFilesStrip';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDiffDrawer, type AcpDiffDrawerReview } from './AcpDiffDrawer';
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
  summarizeChangedFiles,
  type ChangedFileEntry,
} from './changedFilesModel';
import {
  AcpDiffCommentsContext,
  clearDiffComments,
  countCommentsByPath,
  findCheckpointForFile,
  formatDiffReviewComments,
  normalizeReviewPath,
  removeDiffComment,
  resolveCheckpointForFile,
  useSessionDiffComments,
  untrackedWorktreePaths,
  worktreeChangesToEntries,
  type AcpFilesScope,
} from './diffCommentsModel';
import {
  buildInspectorChangedFiles,
  buildInspectorModel,
  clampInspectorWidth,
  defaultInspectorTab,
  defaultInspectorWidth,
  INSPECTOR_OVERVIEW_DEFAULT_WIDTH,
  INSPECTOR_OVERVIEW_MAX_WIDTH,
  INSPECTOR_OVERVIEW_MIN_WIDTH,
  inspectorSectionToTab,
  resolveInspectorDiffFiles,
  shouldClearStaleDiff,
  type InspectorBackgroundTask,
  type InspectorSectionId,
  type InspectorSubagentSummary,
  type InspectorTabId,
} from './inspectorModel';
import {
  latestTurnTimelineSlice,
  resolveActiveTurnItemId,
  type TurnOutlineItem,
} from './turnOutlineModel';
import styles from './AcpInspector.module.css';

export type { AcpFilesScope };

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

function worktreeUnavailableMessage(reason: AcpWorktreeChanges['reason'], isZh: boolean): string {
  switch (reason) {
    case 'not_git_repo':
      return isZh
        ? '当前会话目录不是 Git 仓库，无法读取工作树真实变更。'
        : 'This session directory is not a Git repository.';
    case 'ssh_unverified':
      return isZh
        ? 'SSH 目标通道尚未验证，为确保安全未读取远端或本机工作树。'
        : 'SSH target channel is unverified; worktree changes are unavailable.';
    case 'endpoint_unsupported':
      return isZh
        ? 'Endpoint 远程会话不支持直接读取工作树文件系统变更。'
        : 'Worktree changes are not supported for endpoint sessions.';
    case 'git_missing':
      return isZh
        ? '未检测到可用的 Git 命令，无法读取工作树变更。'
        : 'Git is not available in this environment.';
    default:
      return isZh
        ? '读取 Git 工作树变更失败，请点击刷新重试。'
        : 'Failed to read Git worktree changes. Try refreshing.';
  }
}

function checkpointUnavailableMessage(reason: AcpCheckpointList['reason'], isZh: boolean): string {
  switch (reason) {
    case 'not_git_repo':
      return isZh ? '非 Git 仓库，轮次快照回退不可用' : 'Checkpoints unavailable (not a Git repository)';
    case 'ssh_unsupported':
      return isZh ? 'SSH 远端会话不支持本地轮次快照回退' : 'Checkpoints unavailable for SSH sessions';
    case 'endpoint_unsupported':
      return isZh ? 'Endpoint 远程会话不支持本地轮次快照回退' : 'Checkpoints unavailable for endpoint sessions';
    case 'git_missing':
      return isZh ? '未找到 Git，轮次快照回退不可用' : 'Checkpoints unavailable (Git missing)';
    default:
      return isZh ? '轮次快照回退当前不可用' : 'Checkpoints unavailable';
  }
}

type RevertModalState =
  | { phase: 'closed' }
  | { phase: 'loading'; turnId: string; path: string | null; label: string }
  | { phase: 'ready'; turnId: string; path: string | null; label: string; preview: AcpRevertPreview; error: string }
  | { phase: 'executing'; turnId: string; path: string | null; label: string; preview: AcpRevertPreview }
  | { phase: 'error'; turnId: string; path: string | null; label: string; error: string };

export type AcpInspectorDiffState = {
  /** Whether Diff mode shows current turn files, all session files, or real Git worktree changes. */
  scope: AcpFilesScope;
  /** Optional segmentId (e.g. from a timeline process/subagent strip) preserved for external sync. */
  segmentId?: string | null;
  /** Optional explicit file list override (falls back to snapshot's currentTurn, all, or worktree changed files). */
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
  /** Called when the user switches from the focused Diff overlay back to the 2-Tab drawer's Changes tab. */
  onOpenOverview?: () => void;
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
  /** Optional section or tab emphasized/opened on request. */
  initialSection?: InspectorSectionId | InspectorTabId;
  /** Monotonic counter so repeated requests for the same section still switch tabs and expand. */
  sectionNonce?: number;
  /** Reports the real-time docked width in px (0 when closed or overlay) so find layers avoid overlapping Inspector actions. */
  onDockedWidthChange?: (width: number) => void;
  /** Real Git worktree changes summary for this session (R3). */
  worktreeChanges?: AcpWorktreeChanges | null;
  worktreeLoading?: boolean;
  worktreeError?: string | null;
  onRefreshWorktree?: () => Promise<void> | void;
  /** Lazily loaded old/new diffs keyed by worktree file path (R3). */
  worktreeFileDiffs?: Readonly<Record<string, AcpWorktreeFileDiff>>;
  worktreeDiffLoadingPath?: string | null;
  worktreeDiffError?: string | null;
  onLoadWorktreeFileDiff?: (path: string) => Promise<void> | void;
  /** Optional review comment delivery overrides (also read from AcpDiffCommentsContext) (R4). */
  canSendReview?: boolean;
  onInsertDiffComments?: (markdown: string) => boolean;
  onSendDiffComments?: (markdown: string) => Promise<void> | void;
  /** Local Git pre-turn checkpoints and safe revert handlers (R5). */
  checkpoints?: AcpCheckpointList | null;
  onPreviewRevert?: (turnId: string, path: string | null) => Promise<AcpRevertPreview>;
  onRevertCheckpoint?: (turnId: string, path: string | null) => Promise<AcpRevertResult>;
  /** Checkpoint-net hunk review of the turn/all Diff scopes (R1); only used while checkpoints are available. */
  onReviewFileDiff?: (scope: AcpReviewScope, path: string) => Promise<AcpReviewFileDiff>;
  onRevertHunk?: (scope: AcpReviewScope, review: AcpReviewFileDiff, hunk: AcpHunkRange) => Promise<AcpHunkRevertResult>;
  /** Changes whenever reviewed files may have changed (a revert, an undo or a finished turn). */
  reviewRevision?: number;
  /** Protocol-gated turn fork (`sessionCapabilities.fork === true`) and editable-summary fallback (R6). */
  onForkTurn?: (turnId: string, anchorMessageId: string | null) => Promise<void> | void;
  onSummaryFromTurn?: (turnId: string) => void;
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
  commentCount = 0,
  canRevert = false,
  revertDisabled = false,
  isZh = true,
  onOpenDiff,
  onLocate,
  onOpenExternal,
  onRevertFile,
}: {
  entry: ChangedFileEntry;
  directory: string | undefined;
  canExternal: boolean;
  commentCount?: number;
  canRevert?: boolean;
  revertDisabled?: boolean;
  isZh?: boolean;
  onOpenDiff: (path: string) => void;
  onLocate?: (stepId: string) => void;
  onOpenExternal: (entry: ChangedFileEntry) => void;
  onRevertFile?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { name, folder } = fileChipParts(directory ?? '', entry.path);
  const canLocateRow = Boolean(onLocate && entry.stepId && entry.stepId !== 'worktree');
  return <div className={styles.fileRow} role="listitem">
    <button
      type="button"
      className={styles.fileBtn}
      data-acp-inspector-file={entry.path}
      data-change={entry.change}
      data-comment-count={commentCount || undefined}
      title={t('sessions.acpChangedFilesOpenDiff', { path: entry.path })}
      onClick={() => onOpenDiff(entry.path)}
    >
      <span className={styles.fileTop}>
        <span className={styles.changeDot} data-change={entry.change} aria-hidden="true" />
        <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
        <span className={styles.fileName}>{name}</span>
        {commentCount > 0 && <span className={styles.fileCommentPill}>{commentCount}</span>}
        {(entry.added > 0 || entry.removed > 0) && <span className={styles.deltaStats}>
          {entry.added > 0 && <span className={styles.deltaAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
          {entry.removed > 0 && <span className={styles.deltaRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
        </span>}
      </span>
      {folder && <span className={styles.fileFolder}>{folder}</span>}
    </button>
    <div className={styles.fileRowActions}>
      {canRevert && onRevertFile && <button
        type="button"
        className={styles.miniIconBtn}
        data-acp-checkpoint-revert-file={entry.path}
        disabled={revertDisabled}
        aria-label={isZh ? `回退文件 ${name}` : `Revert file ${name}`}
        title={isZh ? '回退该文件至快照' : 'Revert this file to checkpoint'}
        onClick={() => onRevertFile(entry.path)}
      >
        <Icon name="records" size={11} />
      </button>}
      {canLocateRow && onLocate && <button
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
 * Right-hand on-demand 2-Tab Engineering Inspector (`changes` / `activity`) paired with a
 * spacious focused Diff review overlay whenever the reader opens any changed file.
 */
export const AcpInspector = memo(function AcpInspector({
  snapshot,
  live,
  open = true,
  layout = 'docked',
  diffState,
  onDiffStateChange,
  onOpenOverview,
  onClose,
  onLocateItem,
  activeItemId = null,
  activeTurnId = null,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenTwiglane,
  initialSection,
  sectionNonce = 0,
  onDockedWidthChange,
  worktreeChanges = null,
  worktreeLoading = false,
  worktreeError = null,
  onRefreshWorktree,
  worktreeFileDiffs,
  worktreeDiffLoadingPath = null,
  worktreeDiffError = null,
  onLoadWorktreeFileDiff,
  canSendReview,
  onInsertDiffComments,
  onSendDiffComments,
  checkpoints = null,
  onPreviewRevert,
  onRevertCheckpoint,
  onReviewFileDiff,
  onRevertHunk,
  reviewRevision = 0,
  onForkTurn,
  onSummaryFromTurn,
}: AcpInspectorProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const rootRef = useRef<HTMLElement | null>(null);
  // The element that opened the Diff view, so the keyboard gets its focus back.
  const diffOpenerRef = useRef<HTMLElement | null>(null);
  const diffOpenerPathRef = useRef<string | null>(null);
  const wasDiffModeRef = useRef(false);

  const commentsCtx = useContext(AcpDiffCommentsContext);
  const storeComments = useSessionDiffComments(commentsCtx ? '' : snapshot.id);
  const comments = commentsCtx ? commentsCtx.comments : storeComments;
  const effectiveCanSend = canSendReview
    ?? commentsCtx?.canSend
    ?? (live && (snapshot.state === 'ready' || snapshot.state === 'running'));
  const insertCommentsHandler = onInsertDiffComments ?? commentsCtx?.onInsertDraft;
  const sendCommentsHandler = onSendDiffComments ?? commentsCtx?.onSendReview;
  const clearCommentsHandler = commentsCtx?.clearComments ?? (() => clearDiffComments(snapshot.id));
  const removeCommentHandler = commentsCtx?.removeComment ?? ((id: string) => { removeDiffComment(snapshot.id, id); });

  const [internalDiff, setInternalDiff] = useState<AcpInspectorDiffState | null>(null);
  const controlledDiff = diffState !== undefined;
  const activeDiff = controlledDiff ? diffState : internalDiff;

  const updateDiff = useCallback((next: AcpInspectorDiffState | null) => {
    if (!controlledDiff) setInternalDiff(next);
    onDiffStateChange?.(next);
  }, [controlledDiff, onDiffStateChange]);

  const [activeTab, setActiveTab] = useState<InspectorTabId>(() => (
    initialSection ? inspectorSectionToTab(initialSection) : 'changes'
  ));
  const userPickedTabRef = useRef(Boolean(initialSection));
  const wasOpenRef = useRef(open);

  const [filesScope, setFilesScope] = useState<AcpFilesScope>('all');
  const [filesFilter, setFilesFilter] = useState('');
  const [filesLimit, setFilesLimit] = useState(CHANGED_FILES_PAGE);
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<InspectorSectionId>>(() => new Set());
  const [dismissedBgIds, setDismissedBgIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedBgOutputId, setExpandedBgOutputId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState('');
  const [actionError, setActionError] = useState('');
  const [openingTwiglane, setOpeningTwiglane] = useState(false);

  const [commentsPreviewOpen, setCommentsPreviewOpen] = useState(false);
  const [copyCommentsResult, setCopyCommentsResult] = useState<'' | 'copied' | 'failed'>('');
  const [sendingComments, setSendingComments] = useState(false);
  const copyCommentsTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyCommentsTimerRef.current), []);

  const [revertModal, setRevertModal] = useState<RevertModalState>({ phase: 'closed' });
  const revertRequestSeqRef = useRef(0);

  const [overviewWidth, setOverviewWidth] = useState<number | null>(null);
  const [parentWidth, setParentWidth] = useState(0);
  const [resizing, setResizing] = useState(false);

  const inspectorTabsId = useId();
  const changesTabId = `${inspectorTabsId}-tab-changes`;
  const activityTabId = `${inspectorTabsId}-tab-activity`;
  const changesPanelId = `${inspectorTabsId}-panel-changes`;
  const activityPanelId = `${inspectorTabsId}-panel-activity`;

  const scopeTablistId = useId();
  const filesPanelId = `${scopeTablistId}-files`;
  const turnTabId = `${scopeTablistId}-turn`;
  const allTabId = `${scopeTablistId}-all`;
  const worktreeTabId = `${scopeTablistId}-worktree`;

  const lastAutoLoadedWorktreePathRef = useRef<string | null>(null);
  // Bumped by the Diff error card's retry: the auto-load key is cleared first, so the
  // lazy loader below runs again for the same file (ADR-8).
  const [worktreeRetryNonce, setWorktreeRetryNonce] = useState(0);

  const closeRevertModal = useCallback(() => {
    revertRequestSeqRef.current += 1;
    setRevertModal({ phase: 'closed' });
  }, []);

  const triggerRefreshWorktree = useCallback(() => {
    if (!onRefreshWorktree) return;
    lastAutoLoadedWorktreePathRef.current = null;
    void onRefreshWorktree();
  }, [onRefreshWorktree]);

  useEffect(() => {
    setDismissedBgIds(new Set());
    setExpandedBgOutputId(null);
    setFilesFilter('');
    setFilesScope('all');
    setFilesLimit(CHANGED_FILES_PAGE);
    setActionError('');
    setCommentsPreviewOpen(false);
    closeRevertModal();
    lastAutoLoadedWorktreePathRef.current = null;
    userPickedTabRef.current = false;
    setActiveTab('changes');
    if (!controlledDiff) setInternalDiff(null);
  }, [snapshot.id, controlledDiff, closeRevertModal]);

  useEffect(() => {
    lastAutoLoadedWorktreePathRef.current = null;
  }, [worktreeChanges]);

  useEffect(() => {
    if (!comments.length) setCommentsPreviewOpen(false);
  }, [comments.length]);

  useEffect(() => {
    if (!initialSection) return;
    setActiveTab(inspectorSectionToTab(initialSection));
    userPickedTabRef.current = true;
    if (
      initialSection === 'plan'
      || initialSection === 'files'
      || initialSection === 'background'
      || initialSection === 'subagents'
      || initialSection === 'turns'
    ) {
      setCollapsedSections((current) => {
        if (!current.has(initialSection)) return current;
        const next = new Set(current);
        next.delete(initialSection);
        return next;
      });
    }
  }, [initialSection, sectionNonce]);

  // Auto-refresh real Git worktree changes when a turn settles (R3, ADR-3).
  const turnBusy = snapshot.state === 'running' || snapshot.state === 'stopping' || snapshot.state === 'waiting_permission';
  const wasTurnBusyRef = useRef(turnBusy);
  useEffect(() => {
    const wasBusy = wasTurnBusyRef.current;
    wasTurnBusyRef.current = turnBusy;
    if (wasBusy && !turnBusy && live && onRefreshWorktree) {
      triggerRefreshWorktree();
    }
  }, [turnBusy, live, onRefreshWorktree, triggerRefreshWorktree]);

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

  const worktreeEntries = useMemo(
    () => (worktreeChanges?.available ? worktreeChangesToEntries(worktreeChanges.files, worktreeFileDiffs) : []),
    [worktreeChanges, worktreeFileDiffs],
  );
  const untrackedPaths = useMemo(
    () => untrackedWorktreePaths(worktreeChanges?.available ? worktreeChanges.files : null),
    [worktreeChanges],
  );
  const worktreeSummary = useMemo(
    () => summarizeChangedFiles(worktreeEntries),
    [worktreeEntries],
  );
  const hasWorktreeSection = worktreeChanges != null || Boolean(onRefreshWorktree);
  const showFilesSection = modelHasToolFiles(filesSection) || hasWorktreeSection;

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

  const overviewScopes = useMemo<AcpFilesScope[]>(() => {
    const scopes: AcpFilesScope[] = [];
    if (model.files.hasDistinctTurnScope) scopes.push('turn');
    if (model.files.all.length > 0) scopes.push('all');
    if (hasWorktreeSection) scopes.push('worktree');
    return scopes;
  }, [model.files.hasDistinctTurnScope, model.files.all.length, hasWorktreeSection]);

  const effectiveFilesScope: AcpFilesScope = overviewScopes.includes(filesScope)
    ? filesScope
    : overviewScopes.includes('all')
      ? 'all'
      : (overviewScopes[0] ?? 'all');

  const scopedFiles = effectiveFilesScope === 'worktree'
    ? worktreeEntries
    : effectiveFilesScope === 'turn'
      ? model.files.currentTurn
      : model.files.all;
  const scopedSummary = effectiveFilesScope === 'worktree'
    ? worktreeSummary
    : effectiveFilesScope === 'turn'
      ? model.files.currentTurnSummary
      : model.files.allSummary;

  const filteredFiles = useMemo(
    () => (scopedFiles.length > INSPECTOR_FILES_FILTER_THRESHOLD
      ? filterChangedFiles(scopedFiles, filesFilter, snapshot.directory)
      : scopedFiles),
    [scopedFiles, filesFilter, snapshot.directory],
  );

  // The list is paged so a turn that edited hundreds of files keeps the DOM bounded.
  const visibleFiles = useMemo(() => filteredFiles.slice(0, filesLimit), [filteredFiles, filesLimit]);
  const remainingFiles = filteredFiles.length - visibleFiles.length;

  const commentCounts = useMemo(
    () => countCommentsByPath(comments, snapshot.directory),
    [comments, snapshot.directory],
  );

  const checkpointsByTurnId = useMemo(() => {
    const map = new Map<string, AcpCheckpointSummary>();
    if (checkpoints?.available) {
      for (const item of checkpoints.items) {
        map.set(item.turnId, item);
      }
    }
    return map;
  }, [checkpoints]);

  const canRevert = Boolean(checkpoints?.available && onPreviewRevert && onRevertCheckpoint);

  const resolveFilesForScope = useCallback((
    scope: AcpFilesScope,
    segmentId?: string | null,
    explicitFiles?: readonly ChangedFileEntry[],
  ): readonly ChangedFileEntry[] => {
    if (scope === 'worktree') return worktreeEntries;
    return resolveInspectorDiffFiles(snapshot, model.files, {
      scope,
      segmentId,
      files: explicitFiles,
    });
  }, [worktreeEntries, snapshot, model.files]);

  const diffFiles = useMemo(() => {
    if (!activeDiff) return [];
    return resolveFilesForScope(activeDiff.scope, activeDiff.segmentId, activeDiff.files);
  }, [activeDiff, resolveFilesForScope]);

  const diffAvailableScopes = useMemo<AcpFilesScope[]>(() => {
    if (!activeDiff) return [];
    const scopes: AcpFilesScope[] = [];
    if (model.files.hasDistinctTurnScope || (activeDiff.segmentId && activeDiff.files?.length)) {
      scopes.push('turn');
    }
    if (model.files.all.length > 0) scopes.push('all');
    if (worktreeEntries.length > 0) scopes.push('worktree');
    return scopes;
  }, [activeDiff, model.files.hasDistinctTurnScope, model.files.all.length, worktreeEntries.length]);

  const canToggleDiffScope = Boolean(
    activeDiff && model.files.all.length > 0 && (
      model.files.hasDistinctTurnScope
      || (activeDiff.segmentId && (activeDiff.scope === 'all' || model.files.all.length > diffFiles.length))
    ),
  );

  const inDiffMode = Boolean(activeDiff && diffFiles.length > 0);
  const mode: 'overview' | 'diff' = inDiffMode ? 'diff' : 'overview';
  const effectiveLayout: 'docked' | 'overlay' = inDiffMode ? 'overlay' : layout;

  // When the drawer opens without a prior user tab choice, land on the most relevant tab.
  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!prevOpen && open && !inDiffMode && !userPickedTabRef.current) {
      setActiveTab(defaultInspectorTab(model, {
        worktreeFilesCount: worktreeEntries.length,
        commentsCount: comments.length,
      }));
    }
  }, [open, inDiffMode, model, worktreeEntries.length, comments.length]);

  const resolvedDiffActivePath = useMemo(() => {
    if (!activeDiff || !diffFiles.length) return null;
    if (activeDiff.activePath && diffFiles.some((entry) => entry.path === activeDiff.activePath)) {
      return activeDiff.activePath;
    }
    return diffFiles[0]?.path ?? null;
  }, [activeDiff, diffFiles]);

  // Lazily load the active worktree file diff whenever the user opens or steps to a worktree file.
  useEffect(() => {
    if (!inDiffMode || !activeDiff || activeDiff.scope !== 'worktree' || !onLoadWorktreeFileDiff) return;
    const path = resolvedDiffActivePath;
    if (!path) return;
    if (worktreeFileDiffs && Object.prototype.hasOwnProperty.call(worktreeFileDiffs, path)) return;
    if (worktreeDiffLoadingPath === path) return;
    const requestKey = `${snapshot.id}:${path}`;
    if (lastAutoLoadedWorktreePathRef.current === requestKey) return;
    lastAutoLoadedWorktreePathRef.current = requestKey;
    // The loader reports its failure through worktreeDiffError; the rejection is not lost.
    void Promise.resolve(onLoadWorktreeFileDiff(path)).catch(() => undefined);
  }, [inDiffMode, activeDiff, resolvedDiffActivePath, onLoadWorktreeFileDiff, worktreeFileDiffs, worktreeDiffLoadingPath, snapshot.id, worktreeRetryNonce]);

  // Clear stale diffState once its resolved file list becomes empty (e.g. after reverting
  // the last uncommitted file or refreshing a now-clean Git worktree) so the prior layout
  // restores cleanly and subsequent turns never auto-pop a stale Diff overlay.
  useEffect(() => {
    if (shouldClearStaleDiff({
      hasDiff: activeDiff != null,
      scope: activeDiff?.scope,
      resolvedFilesCount: diffFiles.length,
      worktreeLoading,
      worktreeLoaded: worktreeChanges != null,
    })) {
      updateDiff(null);
    }
  }, [activeDiff, diffFiles.length, worktreeLoading, worktreeChanges, updateDiff]);

  // Capture the external trigger before AcpDiffDrawer's passive mount effect moves focus
  // into the drawer, and restore focus to the opener as soon as the Diff overlay closes.
  useLayoutEffect(() => {
    if (inDiffMode) {
      if (!wasDiffModeRef.current && !diffOpenerRef.current && typeof document !== 'undefined') {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active !== document.body && !rootRef.current?.contains(active)) {
          diffOpenerRef.current = active;
        }
      }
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

  // The narrow overview drawer floats over the conversation: a click outside it closes it.
  useEffect(() => {
    if (layout !== 'overlay' || inDiffMode || !open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      const root = rootRef.current;
      if (root?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-tool="inspector"], [data-tool="more"], [role="menu"], dialog')) return;
      onClose?.();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [layout, inDiffMode, open, onClose]);

  const handleInspectorKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return;
    if (revertModal.phase !== 'closed') return;
    const target = event.target as HTMLElement | null;
    if (target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.tagName === 'SELECT') return;
    if (inDiffMode) {
      event.preventDefault();
      event.stopPropagation();
      updateDiff(null);
      return;
    }
    if (layout !== 'overlay') return;
    event.preventDefault();
    event.stopPropagation();
    onClose?.();
  }, [inDiffMode, layout, onClose, revertModal.phase, updateDiff]);

  const resolvedWidth = useMemo(() => {
    if (inDiffMode) return undefined;
    const raw = overviewWidth ?? defaultInspectorWidth('overview', parentWidth);
    return clampInspectorWidth(raw, 'overview', parentWidth);
  }, [inDiffMode, overviewWidth, parentWidth]);
  const widthLimits = useMemo(() => ({
    min: clampInspectorWidth(INSPECTOR_OVERVIEW_MIN_WIDTH, 'overview', parentWidth),
    max: clampInspectorWidth(INSPECTOR_OVERVIEW_MAX_WIDTH, 'overview', parentWidth),
  }), [parentWidth]);
  const setWidth = useCallback((width: number) => {
    const next = clampInspectorWidth(width, 'overview', parentWidth);
    setOverviewWidth(next);
  }, [parentWidth]);

  const reportedDockedWidth = open && !inDiffMode && layout === 'docked'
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

  const selectTab = useCallback((tab: InspectorTabId) => {
    setActiveTab(tab);
    userPickedTabRef.current = true;
  }, []);

  const handleInspectorTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const next: InspectorTabId = event.key === 'Home'
      ? 'changes'
      : event.key === 'End'
        ? 'activity'
        : activeTab === 'changes' ? 'activity' : 'changes';
    selectTab(next);
    document.getElementById(next === 'changes' ? changesTabId : activityTabId)?.focus();
  }, [activeTab, selectTab, changesTabId, activityTabId]);

  const toggleSection = useCallback((section: InspectorSectionId) => {
    setCollapsedSections((current) => {
      const next = new Set(current);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  }, []);

  const isSectionOpen = (section: InspectorSectionId) => !collapsedSections.has(section);

  const setFilesScopeAndReset = useCallback((scope: AcpFilesScope) => {
    setFilesScope(scope);
    setFilesLimit(CHANGED_FILES_PAGE);
    if (scope === 'worktree' && !worktreeChanges && !worktreeLoading && onRefreshWorktree) {
      triggerRefreshWorktree();
    }
  }, [worktreeChanges, worktreeLoading, onRefreshWorktree, triggerRefreshWorktree]);

  const setFilesFilterAndReset = useCallback((value: string) => {
    setFilesFilter(value);
    setFilesLimit(CHANGED_FILES_PAGE);
  }, []);

  const scopeTabIdOf = useCallback((scope: AcpFilesScope) => {
    if (scope === 'turn') return turnTabId;
    if (scope === 'worktree') return worktreeTabId;
    return allTabId;
  }, [turnTabId, allTabId, worktreeTabId]);

  // The scope tabs are one tablist: the arrow keys move between them.
  const handleScopeTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (overviewScopes.length < 2) return;
    event.preventDefault();
    const currentIndex = overviewScopes.indexOf(effectiveFilesScope);
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const nextIndex = (Math.max(0, currentIndex) + delta + overviewScopes.length) % overviewScopes.length;
    const next = overviewScopes[nextIndex];
    setFilesScopeAndReset(next);
    document.getElementById(scopeTabIdOf(next))?.focus();
  }, [overviewScopes, effectiveFilesScope, setFilesScopeAndReset, scopeTabIdOf]);

  const openFileDiff = useCallback((path: string, scope: AcpFilesScope = effectiveFilesScope) => {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    diffOpenerRef.current = active instanceof HTMLElement ? active : null;
    diffOpenerPathRef.current = path;
    const targetScope: AcpFilesScope = scope === 'worktree'
      ? 'worktree'
      : scope === 'turn' && model.files.hasDistinctTurnScope
        ? 'turn'
        : 'all';
    if (targetScope === 'worktree' && onLoadWorktreeFileDiff && (!worktreeFileDiffs || !Object.prototype.hasOwnProperty.call(worktreeFileDiffs, path))) {
      lastAutoLoadedWorktreePathRef.current = `${snapshot.id}:${path}`;
      void onLoadWorktreeFileDiff(path);
    }
    updateDiff({
      scope: targetScope,
      segmentId: null,
      activePath: path,
    });
  }, [effectiveFilesScope, model.files.hasDistinctTurnScope, onLoadWorktreeFileDiff, worktreeFileDiffs, snapshot.id, updateDiff]);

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

  const openRevertPreview = useCallback((turnId: string, path: string | null, label: string) => {
    if (!onPreviewRevert || !onRevertCheckpoint) return;
    const seq = ++revertRequestSeqRef.current;
    setRevertModal({ phase: 'loading', turnId, path, label });
    void onPreviewRevert(turnId, path)
      .then((preview) => {
        if (revertRequestSeqRef.current !== seq) return;
        setRevertModal({ phase: 'ready', turnId, path, label, preview, error: '' });
      })
      .catch((value) => {
        if (revertRequestSeqRef.current !== seq) return;
        const message = String((value as { message?: string })?.message ?? value ?? '');
        setRevertModal({ phase: 'error', turnId, path, label, error: message });
      });
  }, [onPreviewRevert, onRevertCheckpoint]);

  const handleRevertFileTrigger = useCallback((filePath: string) => {
    const resolved = resolveCheckpointForFile(checkpoints, filePath, snapshot.directory);
    if (!resolved) return;
    const shown = displayPath(snapshot.directory, filePath);
    openRevertPreview(resolved.checkpoint.turnId, resolved.revertPath, shown);
  }, [checkpoints, snapshot.directory, openRevertPreview]);

  // Hunk review of the turn/all scopes: only a local Git session with checkpoints
  // gets one; SSH, endpoint and non-Git sessions keep the plain tool diffs.
  const reviewScope: AcpReviewScope | null = activeDiff && activeDiff.scope !== 'worktree' ? activeDiff.scope : null;
  const checkpointItems = checkpoints?.available ? checkpoints.items : null;
  const diffReview = useMemo<AcpDiffDrawerReview | null>(() => {
    if (!reviewScope || !canRevert || !checkpointItems?.length || !onReviewFileDiff || !onRevertHunk) return null;
    return {
      scope: reviewScope,
      load: onReviewFileDiff,
      revertHunk: onRevertHunk,
      busyReason: turnBusy ? t('sessions.acpDiffHunkBusy') : null,
      revision: reviewRevision,
      onRejectFile: handleRevertFileTrigger,
      onRejectScope: (scope) => {
        // The net diff's base is the latest checkpoint (turn) or the earliest kept one (all):
        // rejecting the scope is the existing whole-turn revert to that same checkpoint.
        const target = scope === 'turn' ? checkpointItems[checkpointItems.length - 1] : checkpointItems[0];
        if (!target) return;
        const index = checkpointItems.indexOf(target) + 1;
        openRevertPreview(target.turnId, null, `#${index} ${target.promptPreview || t('sessions.acpInspectorTurnEmpty', '（含附件消息）')}`);
      },
    };
  }, [reviewScope, canRevert, checkpointItems, onReviewFileDiff, onRevertHunk, turnBusy, t, reviewRevision, handleRevertFileTrigger, openRevertPreview]);

  const handleConfirmRevert = useCallback(async () => {
    if (revertModal.phase !== 'ready' || !onRevertCheckpoint) return;
    const { turnId, path, label, preview } = revertModal;
    const seq = ++revertRequestSeqRef.current;
    setRevertModal({ phase: 'executing', turnId, path, label, preview });
    try {
      await onRevertCheckpoint(turnId, path);
      if (revertRequestSeqRef.current !== seq) return;
      setRevertModal({ phase: 'closed' });
      triggerRefreshWorktree();
    } catch (value) {
      if (revertRequestSeqRef.current !== seq) return;
      const error = String((value as { message?: string })?.message ?? value ?? '');
      setRevertModal({ phase: 'ready', turnId, path, label, preview, error });
    }
  }, [revertModal, onRevertCheckpoint, triggerRefreshWorktree]);

  const handleCopyComments = useCallback(() => {
    const markdown = formatDiffReviewComments(comments, snapshot.directory);
    if (!markdown) return;
    void writeClipboard(markdown).then((ok) => {
      setCopyCommentsResult(ok ? 'copied' : 'failed');
      window.clearTimeout(copyCommentsTimerRef.current);
      copyCommentsTimerRef.current = window.setTimeout(() => setCopyCommentsResult(''), 1600);
    });
  }, [comments, snapshot.directory]);

  const handleInsertComments = useCallback(() => {
    if (!insertCommentsHandler) return;
    const markdown = formatDiffReviewComments(comments, snapshot.directory);
    if (!markdown) return;
    if (insertCommentsHandler(markdown) !== true) return;
    clearCommentsHandler();
    setCommentsPreviewOpen(false);
  }, [insertCommentsHandler, comments, snapshot.directory, clearCommentsHandler]);

  const handleSendComments = useCallback(async () => {
    if (!sendCommentsHandler || !effectiveCanSend || sendingComments) return;
    const markdown = formatDiffReviewComments(comments, snapshot.directory);
    if (!markdown) return;
    setActionError('');
    setSendingComments(true);
    try {
      await sendCommentsHandler(markdown);
      clearCommentsHandler();
      setCommentsPreviewOpen(false);
    } catch (value) {
      setActionError(String((value as { message?: string })?.message ?? value ?? ''));
    } finally {
      setSendingComments(false);
    }
  }, [sendCommentsHandler, effectiveCanSend, sendingComments, comments, snapshot.directory, clearCommentsHandler]);

  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    if (inDiffMode) return;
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
    if (inDiffMode) return;
    const current = resolvedWidth ?? defaultInspectorWidth('overview', parentWidth);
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
    setOverviewWidth(null);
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
  const hasChangesContent = showFilesSection || comments.length > 0;
  const hasActivityContent = model.plan.plans.length > 0
    || model.background.length > 0
    || model.subagents.length > 0
    || model.turns.length > 0;
  const hasAnyContent = model.hasContent || hasChangesContent || hasActivityContent;
  const headerFileCount = effectiveFilesScope === 'worktree' && worktreeEntries.length > 0
    ? worktreeEntries.length
    : (model.counts.files || worktreeEntries.length);
  const activityRunning = model.counts.background > 0 || model.counts.activeSubagents > 0;
  const activityBadgeCount = activityRunning
    ? (model.counts.background + model.counts.activeSubagents)
    : (model.counts.turns || model.counts.planSteps);

  let latestCheckpointTurn: { turnId: string; index: number; prompt: string } | null = null;
  if (canRevert && checkpoints?.available && checkpoints.items.length > 0) {
    for (let i = model.turns.length - 1; i >= 0; i -= 1) {
      const turn = model.turns[i];
      if (checkpointsByTurnId.has(turn.turnId)) {
        latestCheckpointTurn = { turnId: turn.turnId, index: turn.index, prompt: turn.prompt };
        break;
      }
    }
    if (!latestCheckpointTurn) {
      const latest = checkpoints.items[checkpoints.items.length - 1];
      if (latest) {
        latestCheckpointTurn = { turnId: latest.turnId, index: checkpoints.items.length, prompt: '' };
      }
    }
  }
  const checkpointCount = checkpoints?.available ? checkpoints.items.length : 0;

  const activeDiffCheckpoint = inDiffMode && resolvedDiffActivePath && canRevert
    ? findCheckpointForFile(checkpoints, resolvedDiffActivePath, snapshot.directory)
    : null;

  const copyCommentsLabel = copyCommentsResult === 'copied'
    ? t('sessions.acpCopied')
    : copyCommentsResult === 'failed'
      ? t('sessions.acpCopyFailed')
      : (isZh ? '复制' : 'Copy');

  const revertDialog = revertModal.phase !== 'closed' && typeof document !== 'undefined'
    ? createPortal(
      <GuideDialog
        open
        title={revertModal.path
          ? (isZh ? '回退文件快照' : 'Revert File to Checkpoint')
          : (isZh ? '回退到此轮之前' : 'Revert to Before Turn')}
        hint={isZh
          ? '仅恢复本地工作区代码文件，不会改写远端对话上下文。'
          : 'Restores local workspace files only; conversation history is not rewritten.'}
        closeDisabled={revertModal.phase === 'executing'}
        onClose={() => {
          if (revertModal.phase !== 'executing') closeRevertModal();
        }}
      >
        <div className={styles.revertDialogBody} data-acp-checkpoint-dialog="">
          <p className={styles.revertTargetLine}>
            <span className={styles.revertTargetLabel}>{isZh ? '目标：' : 'Target:'}</span>
            <code className={styles.revertTargetCode}>{revertModal.label}</code>
          </p>

          {revertModal.phase === 'loading' && <p className={styles.revertLoadingNote} data-acp-checkpoint-loading="">
            {isZh ? '正在比对工作区文件与快照差异…' : 'Comparing current workspace with checkpoint…'}
          </p>}

          {revertModal.phase === 'error' && <p className={styles.inlineError} role="alert" data-acp-checkpoint-error="">
            {revertModal.error}
          </p>}

          {(revertModal.phase === 'ready' || revertModal.phase === 'executing') && <>
            {revertModal.preview.hasExternalConflicts && <div
              className={styles.revertConflictBanner}
              role="alert"
              data-acp-checkpoint-conflict=""
            >
              <Icon name="alert" size={14} className={styles.revertConflictIcon} />
              <span>
                {isZh
                  ? '检测到外部手工修改：以下标记冲突的文件在轮次之外被修改过，确认回退将覆盖这些改动。'
                  : 'External edits detected: marked files were modified outside this turn and will be overwritten if you confirm.'}
              </span>
            </div>}

            {revertModal.preview.files.length === 0
              ? <p className={styles.revertEmptyNote} data-acp-checkpoint-noop="">
                {isZh
                  ? '当前工作区内容与该快照一致，无需修改任何文件。'
                  : 'Workspace already matches this checkpoint; no files need to change.'}
              </p>
              : <div className={styles.revertPlanWrap} data-acp-checkpoint-plan="">
                <p className={styles.revertPlanSummary}>
                  {(() => {
                    const restoreCount = revertModal.preview.files.filter((item) => item.action === 'restore').length;
                    const deleteCount = revertModal.preview.files.filter((item) => item.action === 'delete').length;
                    if (isZh) {
                      return `共 ${revertModal.preview.files.length} 个文件：恢复 ${restoreCount} 个，删除新建 ${deleteCount} 个`;
                    }
                    return `${revertModal.preview.files.length} files: ${restoreCount} to restore, ${deleteCount} new to delete`;
                  })()}
                </p>
                <ul className={styles.revertFileList}>
                  {revertModal.preview.files.map((item) => <li
                    key={`${item.action}:${item.path}`}
                    className={styles.revertFileItem}
                    data-action={item.action}
                    data-conflict={item.externalModified || undefined}
                  >
                    <span className={styles.revertActionTag} data-action={item.action}>
                      {item.action === 'delete'
                        ? (isZh ? '删除' : 'Delete')
                        : (isZh ? '恢复' : 'Restore')}
                    </span>
                    <code className={styles.revertFilePath} title={item.path}>{item.path}</code>
                    {item.externalModified && <span className={styles.revertConflictTag} data-acp-checkpoint-file-conflict="">
                      {isZh ? '外部已修改' : 'Modified externally'}
                    </span>}
                  </li>)}
                </ul>
              </div>}

            {revertModal.phase === 'ready' && revertModal.error && <p className={styles.inlineError} role="alert" data-acp-checkpoint-error="">
              {revertModal.error}
            </p>}
          </>}

          <div className={styles.revertDialogActions}>
            <Button
              size="sm"
              variant="secondary"
              data-acp-checkpoint-cancel=""
              disabled={revertModal.phase === 'executing'}
              onClick={closeRevertModal}
            >
              {isZh ? '取消' : 'Cancel'}
            </Button>
            {(revertModal.phase === 'ready' || revertModal.phase === 'executing') && <Button
              size="sm"
              variant={revertModal.preview.hasExternalConflicts || revertModal.preview.files.some((f) => f.action === 'delete') ? 'danger' : 'primary'}
              data-acp-checkpoint-confirm=""
              disabled={revertModal.phase === 'executing' || revertModal.preview.files.length === 0}
              onClick={() => { void handleConfirmRevert(); }}
            >
              {revertModal.phase === 'executing'
                ? (isZh ? '正在回退…' : 'Reverting…')
                : revertModal.preview.hasExternalConflicts
                  ? (isZh ? '确认覆盖并回退' : 'Overwrite & Revert')
                  : (isZh ? '确认回退' : 'Confirm Revert')}
            </Button>}
          </div>
        </div>
      </GuideDialog>,
      document.body,
    )
    : null;

  return <aside
    ref={rootRef}
    className={styles.inspector}
    style={resolvedWidth != null ? { width: resolvedWidth } : undefined}
    data-acp-inspector=""
    data-mode={mode}
    data-layout={effectiveLayout}
    data-diff-overlay={inDiffMode || undefined}
    data-active-tab={!inDiffMode ? activeTab : undefined}
    data-resizing={resizing || undefined}
    data-has-content={hasAnyContent || undefined}
    role="complementary"
    aria-label={t('sessions.acpInspectorTitle', '控制台')}
    onKeyDown={handleInspectorKeyDown}
    onClick={inDiffMode ? (event) => {
      if (event.target === event.currentTarget) updateDiff(null);
    } : undefined}
  >
    {!inDiffMode && <div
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
      ? <div className={styles.diffOverlayFrame} data-acp-diff-overlay-frame="">
        <AcpDiffDrawer
          open
          embedded
          files={diffFiles}
          activePath={resolvedDiffActivePath}
          directory={snapshot.directory}
          scope={diffAvailableScopes.length > 1 || canToggleDiffScope || activeDiff.scope === 'worktree' ? activeDiff.scope : undefined}
          availableScopes={diffAvailableScopes.length > 1 ? diffAvailableScopes : undefined}
          allFilesCount={model.files.all.length}
          worktreeFilesCount={worktreeEntries.length}
          worktreeBranch={worktreeChanges?.branch ?? null}
          worktreeLoading={worktreeLoading}
          worktreeDiffLoading={activeDiff.scope === 'worktree' && resolvedDiffActivePath != null && worktreeDiffLoadingPath === resolvedDiffActivePath}
          worktreeDiffError={activeDiff.scope === 'worktree' ? worktreeDiffError : null}
          onRefreshWorktree={onRefreshWorktree ? triggerRefreshWorktree : undefined}
          onRetryWorktreeDiff={onLoadWorktreeFileDiff ? () => {
            lastAutoLoadedWorktreePathRef.current = null;
            setWorktreeRetryNonce((value) => value + 1);
          } : undefined}
          untrackedPaths={activeDiff.scope === 'worktree' ? untrackedPaths : undefined}
          onChangeScope={diffAvailableScopes.length > 1
            ? (nextScope) => {
                const nextFiles = resolveFilesForScope(nextScope, activeDiff.segmentId, activeDiff.files);
                const keepPath = nextFiles.some((item) => item.path === activeDiff.activePath)
                  ? activeDiff.activePath
                  : (nextFiles[0]?.path ?? activeDiff.activePath);
                updateDiff({
                  scope: nextScope,
                  segmentId: nextScope === 'turn' ? (activeDiff.segmentId ?? null) : null,
                  ...(nextScope === 'turn' && activeDiff.segmentId && activeDiff.files ? { files: activeDiff.files } : {}),
                  activePath: keepPath,
                });
              }
            : undefined}
          onToggleScope={canToggleDiffScope && diffAvailableScopes.length <= 1
            ? () => {
                const nextScope: AcpFilesScope = activeDiff.scope === 'all' ? 'turn' : 'all';
                const nextFiles = resolveFilesForScope(nextScope, activeDiff.segmentId, activeDiff.files);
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
          onBackToOverview={() => {
            selectTab('changes');
            if (onOpenOverview) onOpenOverview();
            else updateDiff(null);
          }}
          onClose={() => {
            updateDiff(null);
          }}
          onLocateStep={onLocateItem
            ? (stepId) => {
                updateDiff(null);
                if (layout === 'overlay') onClose?.();
                onLocateItem(stepId);
              }
            : undefined}
          onOpenPath={onOpenPath}
          onOpenTwiglane={onOpenTwiglane}
          diffComments={comments}
          canSendReview={effectiveCanSend}
          onInsertDiffComments={insertCommentsHandler}
          onSendDiffComments={sendCommentsHandler}
          onClearDiffComments={clearCommentsHandler}
          onRemoveDiffComment={removeCommentHandler}
          onRevertFile={activeDiffCheckpoint && !turnBusy ? handleRevertFileTrigger : undefined}
          revertBusy={turnBusy || revertModal.phase === 'loading' || revertModal.phase === 'executing'}
          review={diffReview}
        />
      </div>
      : <>
        <header className={styles.header} data-acp-inspector-header="">
          <div className={styles.headerTitleGroup}>
            <Icon name="columns" size={14} className={styles.headerIcon} />
            <span className={styles.headerTitle}>{t('sessions.acpInspectorTitle', '控制台')}</span>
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

        <div className={styles.tabBar} data-acp-inspector-tabs="">
          <div
            className={styles.tabList}
            role="tablist"
            aria-label={t('sessions.acpInspectorTabsLabel')}
            onKeyDown={handleInspectorTabKeyDown}
          >
            <button
              type="button"
              role="tab"
              id={changesTabId}
              aria-controls={changesPanelId}
              aria-selected={activeTab === 'changes'}
              tabIndex={activeTab === 'changes' ? 0 : -1}
              className={styles.tabBtn}
              data-active={activeTab === 'changes' || undefined}
              data-acp-inspector-tab="changes"
              onClick={() => selectTab('changes')}
            >
              <span className={styles.tabLabel}>{t('sessions.acpInspectorTabChanges')}</span>
              {headerFileCount > 0 && <span className={styles.tabCount}>{headerFileCount}</span>}
              {comments.length > 0 && <span
                className={styles.tabCount}
                data-tone="accent"
                data-acp-inspector-comments-pill={comments.length}
                title={isZh ? `${comments.length} 条 Diff 批注` : `${comments.length} diff comments`}
              >
                <Icon name="chat" size={9} />
                {comments.length}
              </span>}
            </button>
            <button
              type="button"
              role="tab"
              id={activityTabId}
              aria-controls={activityPanelId}
              aria-selected={activeTab === 'activity'}
              tabIndex={activeTab === 'activity' ? 0 : -1}
              className={styles.tabBtn}
              data-active={activeTab === 'activity' || undefined}
              data-acp-inspector-tab="activity"
              onClick={() => selectTab('activity')}
            >
              {activityRunning && <span className={styles.pulseDot} aria-hidden="true" />}
              <span className={styles.tabLabel}>{t('sessions.acpInspectorTabActivity')}</span>
              {activityBadgeCount > 0 && <span
                className={styles.tabCount}
                data-tone={activityRunning ? 'running' : undefined}
              >
                {activityBadgeCount}
              </span>}
            </button>
          </div>
        </div>

        <div
          id={activeTab === 'changes' ? changesPanelId : activityPanelId}
          role="tabpanel"
          aria-labelledby={activeTab === 'changes' ? changesTabId : activityTabId}
          className={styles.body}
          data-acp-inspector-body=""
          data-acp-inspector-panel={activeTab}
        >
          {actionError && <p className={styles.inlineError} role="alert" data-acp-inspector-error="">{actionError}</p>}

          {activeTab === 'changes' ? <>
            {/* Accumulated Cross-File Diff Review Comments Bar (R4) */}
            {comments.length > 0 && <section
              className={styles.commentsCard}
              data-acp-inspector-comments-bar=""
              aria-label={isZh ? 'Diff 审阅批注' : 'Diff review comments'}
            >
              <div className={styles.commentsBarMain}>
                <button
                  type="button"
                  className={styles.commentsBarToggle}
                  data-acp-inspector-comments-toggle=""
                  aria-expanded={commentsPreviewOpen}
                  onClick={() => setCommentsPreviewOpen((current) => !current)}
                >
                  <Icon name="chevronRight" size={11} className={styles.commentsBarChevron} />
                  <Icon name="chat" size={12} />
                  <span className={styles.commentsBarCount} data-acp-inspector-comments-count={comments.length}>
                    {isZh ? `${comments.length} 条待发批注` : `${comments.length} ${comments.length === 1 ? 'comment' : 'comments'}`}
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.miniIconBtn}
                  data-tone="danger"
                  data-acp-inspector-comments-clear=""
                  aria-label={isZh ? '清空全部批注' : 'Clear all comments'}
                  title={isZh ? '清空全部批注' : 'Clear all comments'}
                  onClick={clearCommentsHandler}
                >
                  <Icon name="trash" size={11} />
                </button>
              </div>
              <div className={styles.commentsBarActions}>
                <button
                  type="button"
                  className={styles.commentsBarBtn}
                  data-acp-inspector-comments-copy=""
                  data-copy-result={copyCommentsResult || undefined}
                  onClick={handleCopyComments}
                >
                  <Icon name={copyCommentsResult === 'copied' ? 'check' : 'copy'} size={11} />
                  <span>{copyCommentsLabel}</span>
                </button>
                {insertCommentsHandler && <button
                  type="button"
                  className={styles.commentsBarBtn}
                  data-acp-inspector-comments-insert=""
                  onClick={handleInsertComments}
                >
                  <Icon name="pencil" size={11} />
                  <span>{isZh ? '填入草稿' : 'Insert draft'}</span>
                </button>}
                {sendCommentsHandler && <button
                  type="button"
                  className={styles.commentsBarBtn}
                  data-tone="primary"
                  data-acp-inspector-comments-send=""
                  disabled={!effectiveCanSend || sendingComments}
                  title={!effectiveCanSend
                    ? (isZh ? '当前会话暂不可发送消息，仍可查看、编辑、删除或复制批注' : 'Session cannot accept messages right now')
                    : (isZh ? '以纯文本直接发送审阅批注到对话' : 'Send review comments directly as plain text')}
                  onClick={() => { void handleSendComments(); }}
                >
                  <Icon name="arrowRight" size={11} />
                  <span>{sendingComments ? (isZh ? '发送中…' : 'Sending…') : (isZh ? '直接发送' : 'Send')}</span>
                </button>}
              </div>
              {commentsPreviewOpen && <ul className={styles.commentsPreviewList} data-acp-inspector-comments-list="">
                {comments.map((comment) => {
                  const relPath = normalizeReviewPath(comment.path, snapshot.directory);
                  const toolMatch = model.files.all.find((entry) => (
                    entry.path === comment.path || normalizeReviewPath(entry.path, snapshot.directory) === relPath
                  ));
                  const wtMatch = worktreeEntries.find((entry) => (
                    entry.path === comment.path || normalizeReviewPath(entry.path, snapshot.directory) === relPath
                  ));
                  return <li key={comment.id} className={styles.commentsPreviewItem} data-comment-id={comment.id}>
                    <div className={styles.commentsPreviewMeta}>
                      {toolMatch
                        ? <button
                          type="button"
                          className={styles.commentsPreviewPathBtn}
                          onClick={() => openFileDiff(toolMatch.path, 'all')}
                        >
                          {relPath}:{comment.line}
                        </button>
                        : wtMatch
                          ? <button
                            type="button"
                            className={styles.commentsPreviewPathBtn}
                            onClick={() => openFileDiff(wtMatch.path, 'worktree')}
                          >
                            {relPath}:{comment.line}
                          </button>
                          : <span className={styles.commentsPreviewPath}>{relPath}:{comment.line}</span>}
                      <button
                        type="button"
                        className={styles.miniIconBtn}
                        data-tone="danger"
                        aria-label={isZh ? '删除批注' : 'Delete comment'}
                        onClick={() => removeCommentHandler(comment.id)}
                      >
                        <Icon name="close" size={10} />
                      </button>
                    </div>
                    <p className={styles.commentsPreviewBody}>{comment.body}</p>
                  </li>;
                })}
              </ul>}
            </section>}

            {/* Changed Files Surface (Turn / All / Git Worktree) */}
            {showFilesSection && <section
              className={styles.changesSurface}
              data-section="files"
              data-acp-inspector-section="files"
              data-open=""
              aria-label={t('sessions.acpChangedFilesTitle')}
            >
              <div className={styles.filesToolbar}>
                {overviewScopes.length > 1
                  ? <div
                    className={styles.scopeTabs}
                    role="tablist"
                    aria-label={t('sessions.acpChangedFilesTitle')}
                    onKeyDown={handleScopeTabKeyDown}
                  >
                    {overviewScopes.includes('turn') && <button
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
                    </button>}
                    {overviewScopes.includes('all') && <button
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
                    </button>}
                    {overviewScopes.includes('worktree') && <button
                      type="button"
                      role="tab"
                      id={worktreeTabId}
                      aria-controls={filesPanelId}
                      aria-selected={effectiveFilesScope === 'worktree'}
                      tabIndex={effectiveFilesScope === 'worktree' ? 0 : -1}
                      className={styles.scopeTab}
                      data-active={effectiveFilesScope === 'worktree' || undefined}
                      data-acp-inspector-files-scope="worktree"
                      onClick={() => setFilesScopeAndReset('worktree')}
                    >
                      {isZh ? '工作树' : 'Worktree'}
                      {worktreeChanges?.available ? ` (${worktreeEntries.length})` : ''}
                    </button>}
                  </div>
                  : <span className={styles.changesScopeHeading}>
                    <Icon name="file" size={12} className={styles.sectionIcon} />
                    <span>{t('sessions.acpChangedFilesTitle')}</span>
                    <span className={styles.sectionBadge}>{scopedSummary.files}</span>
                  </span>}
                <div className={styles.sectionMetaRight}>
                  {(scopedSummary.added > 0 || scopedSummary.removed > 0) && <span className={styles.deltaStats}>
                    {scopedSummary.added > 0 && <span className={styles.deltaAdded}>{t('sessions.acpDiffAdded', { count: scopedSummary.added })}</span>}
                    {scopedSummary.removed > 0 && <span className={styles.deltaRemoved}>{t('sessions.acpDiffRemoved', { count: scopedSummary.removed })}</span>}
                  </span>}
                  {effectiveFilesScope === 'worktree' && onRefreshWorktree && <button
                    type="button"
                    className={styles.miniIconBtn}
                    data-acp-inspector-worktree-refresh=""
                    disabled={worktreeLoading}
                    aria-label={isZh ? '刷新工作树变更' : 'Refresh worktree changes'}
                    title={isZh ? '刷新工作树变更' : 'Refresh worktree changes'}
                    onClick={triggerRefreshWorktree}
                  >
                    <Icon name="refresh" size={11} />
                  </button>}
                  {onOpenTwiglane && <button
                    type="button"
                    className={styles.sectionActionBtn}
                    data-tone="accent"
                    data-acp-inspector-twiglane=""
                    disabled={openingTwiglane}
                    aria-label={t('sessions.acpDiffDrawerTwiglane')}
                    title={t('sessions.acpDiffDrawerTwiglane')}
                    onClick={handleOpenTwiglane}
                  >
                    <Icon name="branch" size={11} />
                  </button>}
                </div>
              </div>

              {effectiveFilesScope === 'worktree' && worktreeChanges?.available && worktreeChanges.branch && (
                <div className={styles.worktreeMetaRow} data-acp-inspector-worktree-meta="">
                  <span className={styles.worktreeBranchChip}>
                    <Icon name="branch" size={10} />
                    <span>{worktreeChanges.branch}</span>
                  </span>
                  {worktreeChanges.truncated && <span className={styles.worktreeTruncatedHint}>
                    {isZh ? '仅显示前 500 项' : 'First 500 shown'}
                  </span>}
                </div>
              )}

              <div
                id={filesPanelId}
                role={overviewScopes.length > 1 ? 'tabpanel' : undefined}
                aria-labelledby={overviewScopes.length > 1 ? scopeTabIdOf(effectiveFilesScope) : undefined}
                className={styles.filesPanel}
              >
                {effectiveFilesScope === 'worktree' && worktreeLoading && !worktreeChanges
                  ? <p className={styles.emptyFilterNote} data-acp-worktree-loading="">
                    {isZh ? '正在读取 Git 工作树变更…' : 'Loading Git worktree changes…'}
                  </p>
                  : effectiveFilesScope === 'worktree' && worktreeError
                    ? <div className={styles.worktreeNotice} data-acp-worktree-error="" role="alert">
                      <p className={styles.inlineError}>{worktreeError}</p>
                      {onRefreshWorktree && <button
                        type="button"
                        className={styles.sectionActionBtn}
                        onClick={triggerRefreshWorktree}
                      >
                        <Icon name="refresh" size={11} />
                        <span>{isZh ? '重试' : 'Retry'}</span>
                      </button>}
                    </div>
                    : effectiveFilesScope === 'worktree' && !worktreeChanges
                      ? <div className={styles.worktreeNotice} data-acp-worktree-unloaded="">
                        <Icon name="info" size={12} className={styles.worktreeNoticeIcon} />
                        <span>{isZh ? '尚未加载 Git 工作树变更。' : 'Git worktree changes have not been loaded yet.'}</span>
                        {onRefreshWorktree && <button
                          type="button"
                          className={styles.sectionActionBtn}
                          data-tone="accent"
                          data-acp-worktree-load=""
                          onClick={triggerRefreshWorktree}
                        >
                          <Icon name="refresh" size={11} />
                          <span>{isZh ? '加载工作树变更' : 'Load worktree changes'}</span>
                        </button>}
                      </div>
                      : effectiveFilesScope === 'worktree' && worktreeChanges && !worktreeChanges.available
                        ? <div
                          className={styles.worktreeNotice}
                          data-acp-worktree-unavailable={worktreeChanges.reason ?? 'unknown'}
                        >
                          <Icon name="info" size={12} className={styles.worktreeNoticeIcon} />
                          <span>{worktreeUnavailableMessage(worktreeChanges.reason, isZh)}</span>
                        </div>
                        : <>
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
                              {visibleFiles.map((entry) => {
                                const fileCheckpoint = canRevert
                                  ? findCheckpointForFile(checkpoints, entry.path, snapshot.directory)
                                  : null;
                                const fileCommentCount = commentCounts.get(normalizeReviewPath(entry.path, snapshot.directory)) ?? 0;
                                return <InspectorFileRow
                                  key={entry.path}
                                  entry={entry}
                                  directory={snapshot.directory}
                                  canExternal={Boolean(onOpenPath && snapshot.directory && insideDirectory(snapshot.directory, entry.path))}
                                  commentCount={fileCommentCount}
                                  canRevert={Boolean(fileCheckpoint)}
                                  revertDisabled={turnBusy || revertModal.phase === 'loading' || revertModal.phase === 'executing'}
                                  isZh={isZh}
                                  onOpenDiff={openFileDiff}
                                  onLocate={onLocateItem}
                                  onOpenExternal={handleOpenExternal}
                                  onRevertFile={fileCheckpoint ? handleRevertFileTrigger : undefined}
                                />;
                              })}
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
                          : effectiveFilesScope === 'worktree' && Boolean(worktreeChanges?.available) && !filesFilter
                            ? <p className={styles.emptyFilterNote} data-acp-worktree-clean="">
                              {isZh ? '工作树干净，当前无未提交变更。' : 'Working tree is clean — no uncommitted changes.'}
                            </p>
                            : <p className={styles.emptyFilterNote}>{t('sessions.acpProcessFilesEmpty')}</p>}
                      </>}
              </div>

              {latestCheckpointTurn && <div className={styles.checkpointBar} data-acp-inspector-checkpoint-bar="">
                <span className={styles.checkpointBarLabel}>
                  <Icon name="records" size={11} />
                  <span>{t('sessions.acpInspectorLatestCheckpoint', { index: latestCheckpointTurn.index })}</span>
                </span>
                <div className={styles.checkpointBarActions}>
                  {checkpointCount > 1 && <button
                    type="button"
                    className={styles.sectionActionBtn}
                    data-acp-inspector-all-checkpoints=""
                    onClick={() => selectTab('activity')}
                  >
                    {t('sessions.acpInspectorAllCheckpoints')}
                  </button>}
                  <button
                    type="button"
                    className={styles.sectionActionBtn}
                    data-tone="accent"
                    data-acp-checkpoint-revert-latest={latestCheckpointTurn.turnId}
                    disabled={turnBusy || revertModal.phase === 'loading' || revertModal.phase === 'executing'}
                    onClick={() => {
                      const promptText = latestCheckpointTurn.prompt || t('sessions.acpInspectorTurnEmpty', '（含附件消息）');
                      openRevertPreview(
                        latestCheckpointTurn.turnId,
                        null,
                        `#${latestCheckpointTurn.index} ${promptText}`,
                      );
                    }}
                  >
                    {t('sessions.acpInspectorRevertLatestTurn')}
                  </button>
                </div>
              </div>}
            </section>}

            {!hasChangesContent && <div className={styles.quietState} data-acp-inspector-empty="">
              <div className={styles.quietHead}>
                <Icon name="file" size={14} className={styles.headerIcon} />
                <span>{t('sessions.acpInspectorChangesEmptyTitle')}</span>
              </div>
              <p className={styles.quietHint}>
                {t('sessions.acpInspectorChangesEmptyHint')}
              </p>
            </div>}
          </> : <>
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

            {/* 2. Background Tasks Section */}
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

            {/* 3. Subagents Live View Section */}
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

            {/* 4. Turn Outline Section (with Fork / Summary / local Git Checkpoint Revert triggers) */}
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

              {isSectionOpen('turns') && <>
                <ol className={styles.turnList} data-acp-inspector-turn-list="">
                  {model.turns.map((turn) => {
                    const isActive = activeTurnItemId === turn.itemId;
                    const promptText = turn.prompt || t('sessions.acpInspectorTurnEmpty', '（含附件消息）');
                    const checkpoint = canRevert ? checkpointsByTurnId.get(turn.turnId) : undefined;
                    const supportsFork = !!snapshot.agent?.sessionCapabilities?.fork;
                    return <li key={turn.itemId} className={styles.turnRow}>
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
                      {supportsFork && onForkTurn && live && <button
                        type="button"
                        className={`${styles.miniIconBtn} ${styles.turnRevertBtn}`}
                        data-acp-inspector-turn-fork={turn.turnId}
                        disabled={turnBusy || stoppingId === `fork:${turn.turnId}`}
                        aria-label={t('sessions.acpForkTurn')}
                        title={t('sessions.acpForkTurn')}
                        onClick={() => {
                          setStoppingId(`fork:${turn.turnId}`);
                          setActionError('');
                          void Promise.resolve(onForkTurn(turn.turnId, turn.itemId))
                            .catch((value) => setActionError(String((value as { message?: string })?.message ?? value ?? '')))
                            .finally(() => setStoppingId(''));
                        }}
                      >
                        <Icon name="branch" size={11} />
                      </button>}
                      {!supportsFork && onSummaryFromTurn && <button
                        type="button"
                        className={`${styles.miniIconBtn} ${styles.turnRevertBtn}`}
                        data-acp-inspector-turn-summary={turn.turnId}
                        aria-label={t('sessions.acpNewWithSummaryTurn')}
                        title={t('sessions.acpNewWithSummaryTurn')}
                        onClick={() => onSummaryFromTurn(turn.turnId)}
                      >
                        <Icon name="branch" size={11} />
                      </button>}
                      {checkpoint && <button
                        type="button"
                        className={`${styles.miniIconBtn} ${styles.turnRevertBtn}`}
                        data-acp-checkpoint-revert-turn={turn.turnId}
                        disabled={turnBusy || revertModal.phase === 'loading' || revertModal.phase === 'executing'}
                        aria-label={isZh ? `回退到第 ${turn.index} 轮之前` : `Revert to before turn #${turn.index}`}
                        title={isZh ? `回退工作区到第 ${turn.index} 轮之前` : `Revert workspace to before turn #${turn.index}`}
                        onClick={() => openRevertPreview(
                          turn.turnId,
                          null,
                          `#${turn.index} ${promptText}`,
                        )}
                      >
                        <Icon name="records" size={11} />
                      </button>}
                    </li>;
                  })}
                </ol>
                {checkpoints && !checkpoints.available && checkpoints.reason && (
                  <p className={styles.checkpointUnavailableHint} data-acp-checkpoints-unavailable={checkpoints.reason}>
                    {checkpointUnavailableMessage(checkpoints.reason, isZh)}
                  </p>
                )}
              </>}
            </section>}

            {/* Quiet / Empty Activity Overview */}
            {!hasActivityContent && <div className={styles.quietState} data-acp-inspector-empty="">
              <div className={styles.quietHead}>
                <Icon name="sparkle" size={14} className={styles.headerIcon} />
                <span>{t('sessions.acpInspectorActivityEmptyTitle')}</span>
              </div>
              <p className={styles.quietHint}>
                {t('sessions.acpInspectorActivityEmptyHint')}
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
          </>}
        </div>
      </>}
    {revertDialog}
  </aside>;
});

function modelHasToolFiles(files: { all: readonly ChangedFileEntry[] }): boolean {
  return files.all.length > 0;
}

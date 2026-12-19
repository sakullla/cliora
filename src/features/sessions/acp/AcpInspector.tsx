import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import { Segmented } from '../../../components/ui';
import type {
  AcpCheckpointList,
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
import { AcpDiffDrawer, type AcpDiffDrawerReview } from './AcpDiffDrawer';
import { AcpFileBrowser } from './AcpFileBrowser';
import { AcpGitDeliveryPanel, type GitDeliverySection } from './AcpGitDeliveryPanel';
import {
  extractLatestAgentEditedPath,
  initialFollowModeState,
  pauseFollowMode,
  readSessionFollowPref,
  reduceFollowOnAgentEdit,
  resumeFollowMode,
  writeSessionFollowPref,
  type FollowModeState,
} from './followModeModel';
import { extractTurnOutline, type TurnOutlineStatus } from './turnOutlineModel';
import { displayPath, fileChipParts } from './acpView';
import {
  createChangedFilesExtractor,
  diffChangeLetter,
  extractChangedFiles,
  filterChangedFiles,
  summarizeChangedFiles,
  untrackedWorktreePaths,
  worktreeChangesToEntries,
  type AcpFilesScope,
  type ChangedFileEntry,
} from './changedFilesModel';
import {
  buildInspectorChangedFiles,
  clampInspectorWidth,
  defaultInspectorWidth,
  latestTurnTimelineSlice,
  resolveInspectorDiffFiles,
  shouldClearStaleDiff,
} from './inspectorModel';
import acpStyles from './acp.module.css';
import styles from './AcpInspector.module.css';

export type { AcpFilesScope };

const INSPECTOR_FILES_FILTER_THRESHOLD = 10;
const EMPTY_TIMELINE: readonly AcpTimelineItem[] = [];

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
      return isZh ? '当前工作目录不是 Git 仓库，无法读取工作树变更。' : 'Current directory is not a Git repository; worktree changes are unavailable.';
    case 'ssh_unverified':
      return isZh ? '远端 SSH 目标通道尚未验证，暂无法读取工作树变更。' : 'SSH target channel is unverified; worktree changes are unavailable.';
    case 'endpoint_unsupported':
      return isZh ? '当前会话端点暂不支持读取 Git 工作树变更。' : 'Git worktree changes are not supported for this session endpoint.';
    case 'git_missing':
      return isZh ? '未检测到可用的 Git 命令，请先安装 Git。' : 'Git binary is unavailable on this target.';
    default:
      return isZh ? '读取 Git 工作树变更失败，请稍后重试。' : 'Failed to read Git worktree changes. Try refreshing.';
  }
}

/** What the drawer's overview shows: changed files, read-only workspace files (R3), or conversation outline (ADR-7). */
export type AcpInspectorView = 'changes' | 'files' | 'outline';

const OUTLINE_STATUS_KEYS: Record<Exclude<TurnOutlineStatus, 'done'>, string> = {
  running: 'sessions.acpOutlineStatusRunning',
  waiting: 'sessions.acpOutlineStatusWaiting',
  failed: 'sessions.acpOutlineStatusFailed',
  cancelled: 'sessions.acpOutlineStatusCancelled',
};

function hasMainPrompt(timeline: readonly AcpTimelineItem[]): boolean {
  return timeline.some((item) => item.kind === 'message' && item.role === 'user' && !item.subagent);
}

/**
 * The conversation outline: one row per turn (number, prompt, state when not plainly
 * done, line changes). A click brings the turn's prompt to the top of the log, the same
 * way Alt+↑/↓ does.
 */
const InspectorOutline = memo(function InspectorOutline({
  snapshot,
  activeTurnId,
  onLocateTurn,
}: {
  snapshot: AcpSessionSnapshot;
  activeTurnId: string | null;
  onLocateTurn: (itemId: string) => void;
}) {
  const { t } = useTranslation();
  const turns = useMemo(() => extractTurnOutline(snapshot), [snapshot]);

  return <div className={styles.body} data-acp-outline="">
    <ol className={styles.outlineList} aria-label={t('sessions.acpOutlineTab')}>
      {turns.map((turn) => <li key={turn.itemId}>
        <button
          type="button"
          className={styles.outlineRow}
          data-acp-outline-turn={turn.itemId}
          data-status={turn.status}
          aria-current={activeTurnId === turn.itemId ? 'true' : undefined}
          title={turn.prompt || undefined}
          onClick={() => onLocateTurn(turn.itemId)}
        >
          <span className={styles.outlineIndex}>{turn.index}</span>
          <span className={styles.outlinePrompt}>{turn.prompt || t('sessions.acpOutlineAttachmentsOnly', { count: turn.attachmentCount })}</span>
          {turn.status !== 'done' && <span className={styles.outlineStatus} data-status={turn.status}>{t(OUTLINE_STATUS_KEYS[turn.status])}</span>}
          {(turn.changedFilesCount > 0 || turn.addedLines > 0 || turn.removedLines > 0) && <span className={styles.fileDelta}>
            {turn.changedFilesCount > 0 && <span className={styles.outlineFiles} data-acp-outline-files={turn.changedFilesCount}>{t('sessions.acpOutlineFiles', { count: turn.changedFilesCount })}</span>}
            {turn.addedLines > 0 && <span className={acpStyles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: turn.addedLines })}</span>}
            {turn.removedLines > 0 && <span className={acpStyles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: turn.removedLines })}</span>}
          </span>}
        </button>
      </li>)}
    </ol>
  </div>;
});

export type AcpInspectorDiffState = {
  scope: AcpFilesScope;
  segmentId?: string | null;
  files?: readonly ChangedFileEntry[];
  activePath: string | null;
};

export type AcpInspectorProps = {
  snapshot: AcpSessionSnapshot;
  live: boolean;
  open: boolean;
  layout: 'docked' | 'overlay';
  diffState: AcpInspectorDiffState | null;
  onDiffStateChange: (next: AcpInspectorDiffState | null) => void;
  onOpenOverview: () => void;
  onClose: () => void;
  onLocateItem: (itemId: string) => void;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenTwiglane?: () => Promise<void>;
  onOpenCompanionTerminal?: () => void | Promise<void>;
  onOpenInIde?: () => void | Promise<void>;
  onDockedWidthChange?: (width: number) => void;
  worktreeChanges?: AcpWorktreeChanges | null;
  worktreeLoading?: boolean;
  worktreeError?: string | null;
  onRefreshWorktree?: () => void;
  worktreeFileDiffs?: Readonly<Record<string, AcpWorktreeFileDiff>>;
  worktreeDiffLoadingPath?: string | null;
  worktreeDiffError?: string | null;
  onLoadWorktreeFileDiff?: (path: string) => void;
  checkpoints?: AcpCheckpointList | null;
  onPreviewRevert?: (turnId: string, path: string | null) => Promise<AcpRevertPreview>;
  onRevertCheckpoint?: (turnId: string, path: string | null) => Promise<AcpRevertResult>;
  onReviewFileDiff?: (scope: AcpReviewScope, path: string) => Promise<AcpReviewFileDiff>;
  onRevertHunk?: (scope: AcpReviewScope, review: AcpReviewFileDiff, hunk: AcpHunkRange) => Promise<AcpHunkRevertResult>;
  reviewRevision?: number;
  /** Changes, files, or outline; outline is offered once the conversation has a prompt. */
  view?: AcpInspectorView;
  onViewChange?: (view: AcpInspectorView) => void;
  /** The turn in view, highlighted in the outline. */
  activeTurnId?: string | null;
  /** Brings a turn's prompt into view the way Alt+↑/↓ does. */
  onLocateTurn?: (itemId: string) => void;
  /** Inserts `@relative/path:Lstart-Lend` from the workspace file browser into the ACP composer (R3). */
  onInsertFileReference?: (reference: string) => void;
  /** Sends a commit/conflict refinement prompt to the active Agent (R1). */
  onAskAgentPrompt?: (prompt: string) => void | Promise<void>;
  /** Latest assistant reply text so Commit form can 1-click backfill Agent refinement (R1). */
  latestAgentReply?: string | null;
  /** Incremented externally (e.g. from Cmd+K palette) to toggle Inspector Follow Mode (R4). */
  followToggleNonce?: number;
  /** Explicit external request to expand the Git Delivery panel (e.g., Compare adopt -> Worktree merge, R1/R13). */
  gitDeliveryRequest?: { nonce: number; section?: GitDeliverySection } | null;
};

const InspectorFileRow = memo(function InspectorFileRow({
  entry,
  directory,
  isZh,
  untracked = false,
  highlighted = false,
  onSelect,
  onLocate,
  onOpenPath,
  onRevert,
}: {
  entry: ChangedFileEntry;
  directory: string;
  isZh: boolean;
  untracked?: boolean;
  highlighted?: boolean;
  onSelect: (entry: ChangedFileEntry) => void;
  onLocate?: (stepId: string) => void;
  onOpenPath?: (path: string) => void;
  onRevert?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { name, folder } = fileChipParts(directory, entry.path);
  const statusLetter = diffChangeLetter(entry.change, untracked);
  const canLocateRow = Boolean(onLocate && entry.stepId && entry.stepId !== 'worktree');

  return (
    <div className={styles.fileRow} data-acp-inspector-file={entry.path} data-follow-target={highlighted || undefined}>
      <button
        type="button"
        className={styles.fileMainBtn}
        title={entry.path}
        onClick={() => onSelect(entry)}
      >
        <span
          className={styles.diffStatusMark}
          data-change={entry.change}
          data-untracked={untracked || undefined}
          data-acp-inspector-file-status={statusLetter}
          aria-hidden="true"
        >
          <span className={styles.fileDot} data-change={entry.change} />
          <span className={styles.diffStatusLetter}>{statusLetter}</span>
        </span>
        <span className={acpStyles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
        <span className={styles.fileCopy}>
          <span className={styles.fileName}>{name}</span>
          {folder && <span className={styles.fileFolder}>{folder}</span>}
        </span>
        {(entry.added > 0 || entry.removed > 0) && (
          <span className={styles.fileDelta}>
            {entry.added > 0 && <span className={acpStyles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
            {entry.removed > 0 && <span className={acpStyles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
          </span>
        )}
      </button>
      <div className={styles.fileActions}>
        {onRevert && (
          <button
            type="button"
            className={styles.miniIconBtn}
            data-acp-checkpoint-revert-file={entry.path}
            aria-label={isZh ? '回退该文件至快照' : 'Revert this file to checkpoint'}
            title={isZh ? '回退该文件至快照' : 'Revert this file to checkpoint'}
            onClick={() => onRevert(entry.path)}
          >
            <Icon name="records" size={11} />
          </button>
        )}
        {canLocateRow && (
          <button
            type="button"
            className={styles.miniIconBtn}
            aria-label={t('sessions.acpDiffDrawerLocate')}
            title={t('sessions.acpDiffDrawerLocate')}
            onClick={() => onLocate?.(entry.lastStepId || entry.stepId)}
          >
            <Icon name="arrowDown" size={11} />
          </button>
        )}
        {onOpenPath && (
          <button
            type="button"
            className={styles.miniIconBtn}
            aria-label={t('sessions.acpDiffDrawerOpenExternal')}
            title={t('sessions.acpDiffDrawerOpenExternal')}
            onClick={() => onOpenPath(entry.path)}
          >
            <Icon name="arrowUpRight" size={11} />
          </button>
        )}
      </div>
    </div>
  );
});

/**
 * Focused Changes & Diff review drawer (R4).
 * Presents Session Changes (current turn / all session) and Git Worktree changes
 * with unified/split diff, locate-turn, checkpoint & single-hunk revert, Twiglane
 * handoff, and clear non-Git / SSH / error states.
 */
export const AcpInspector = memo(function AcpInspector({
  snapshot,
  live,
  open,
  layout,
  diffState,
  onDiffStateChange,
  onOpenOverview,
  onClose,
  onLocateItem,
  onOpenPath,
  onOpenTwiglane,
  onOpenCompanionTerminal,
  onOpenInIde,
  onDockedWidthChange,
  worktreeChanges = null,
  worktreeLoading = false,
  worktreeError = null,
  onRefreshWorktree,
  worktreeFileDiffs,
  worktreeDiffLoadingPath = null,
  worktreeDiffError = null,
  onLoadWorktreeFileDiff,
  checkpoints = null,
  onPreviewRevert,
  onRevertCheckpoint,
  onReviewFileDiff,
  onRevertHunk,
  reviewRevision = 0,
  view = 'changes',
  onViewChange,
  activeTurnId = null,
  onLocateTurn,
  onInsertFileReference,
  onAskAgentPrompt,
  latestAgentReply = null,
  followToggleNonce = 0,
  gitDeliveryRequest = null,
}: AcpInspectorProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const drawerRef = useRef<HTMLElement | null>(null);
  const [parentWidth, setParentWidth] = useState(0);
  const [overviewWidth, setOverviewWidth] = useState<number | null>(null);
  const [diffWidth, setDiffWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);

  const [filesScope, setFilesScope] = useState<AcpFilesScope>('all');
  const [filesFilter, setFilesFilter] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionErrorKind, setActionErrorKind] = useState<'' | 'twiglane' | 'external'>('');
  const [openingTwiglane, setOpeningTwiglane] = useState(false);
  const [gitDeliveryOpen, setGitDeliveryOpen] = useState(false);
  const [gitDeliverySection, setGitDeliverySection] = useState<GitDeliverySection>('commit');
  const [gitDeliverySectionNonce, setGitDeliverySectionNonce] = useState(0);
  const lastGitDeliveryReqNonceRef = useRef(0);
  const [followState, setFollowState] = useState<FollowModeState>(() =>
    initialFollowModeState(readSessionFollowPref(snapshot.id)),
  );
  const [followedPath, setFollowedPath] = useState<string | null>(null);
  const followToggleNonceRef = useRef(followToggleNonce);

  // Checkpoint revert preview dialog state
  const [revertDialog, setRevertDialog] = useState<{
    turnId: string;
    path: string | null;
    loading: boolean;
    preview: AcpRevertPreview | null;
    error: string | null;
    reverting: boolean;
  } | null>(null);
  const revertPreviewSeqRef = useRef(0);

  const [worktreeRetryNonce, setWorktreeRetryNonce] = useState(0);
  const requestedWorktreeDiffRef = useRef<string | null>(null);
  const scopePanelId = useId();

  const [extractAllFiles] = useState(createChangedFilesExtractor);
  const liveTimeline = open ? (snapshot.timeline ?? EMPTY_TIMELINE) : EMPTY_TIMELINE;
  const allFiles = useMemo(() => extractAllFiles(liveTimeline), [extractAllFiles, liveTimeline]);
  const latestTurn = useMemo(() => latestTurnTimelineSlice(liveTimeline), [liveTimeline]);
  const latestTurnFiles = useMemo(
    () => (latestTurn.items.length > 0 ? extractChangedFiles(latestTurn.items) : []),
    [latestTurn.items],
  );
  const filesSection = useMemo(
    () => buildInspectorChangedFiles(allFiles, latestTurnFiles, latestTurn.turnId),
    [allFiles, latestTurnFiles, latestTurn.turnId],
  );

  // Auto-refresh Git worktree changes when a turn finishes while the drawer is open.
  const turnBusy = live && (snapshot.state === 'running' || snapshot.state === 'stopping' || snapshot.state === 'waiting_permission');
  const wasTurnBusyRef = useRef(turnBusy);
  useEffect(() => {
    const wasBusy = wasTurnBusyRef.current;
    wasTurnBusyRef.current = turnBusy;
    if (open && wasBusy && !turnBusy && onRefreshWorktree) {
      onRefreshWorktree();
    }
  }, [open, turnBusy, onRefreshWorktree]);

  useEffect(() => {
    setFilesFilter('');
    setActionError('');
    setRevertDialog(null);
    requestedWorktreeDiffRef.current = null;
    setGitDeliveryOpen(false);
    setFollowState(initialFollowModeState(readSessionFollowPref(snapshot.id)));
    setFollowedPath(null);
  }, [snapshot.id]);

  // Expand Git Delivery panel when requested externally (e.g., R13 Compare adopt or Cmd+K palette).
  useEffect(() => {
    if (!gitDeliveryRequest || gitDeliveryRequest.nonce <= 0) return;
    if (gitDeliveryRequest.nonce === lastGitDeliveryReqNonceRef.current) return;
    lastGitDeliveryReqNonceRef.current = gitDeliveryRequest.nonce;
    setGitDeliveryOpen(true);
    setGitDeliverySection(gitDeliveryRequest.section ?? 'commit');
    setGitDeliverySectionNonce(gitDeliveryRequest.nonce);
  }, [gitDeliveryRequest]);

  // Toggle Follow Mode when triggered externally (e.g., from Cmd+K Command Palette).
  useEffect(() => {
    if (followToggleNonce === followToggleNonceRef.current) return;
    followToggleNonceRef.current = followToggleNonce;
    setFollowState((prev) => {
      const nextEnabled = !prev.enabled;
      writeSessionFollowPref(snapshot.id, nextEnabled);
      return initialFollowModeState(nextEnabled);
    });
  }, [followToggleNonce, snapshot.id]);

  const latestAgentEdit = useMemo(
    () => extractLatestAgentEditedPath(liveTimeline),
    [liveTimeline],
  );

  // Auto-track Agent-modified files while Follow Mode is enabled and not paused by user.
  const diffStateRef = useRef(diffState);
  diffStateRef.current = diffState;
  useEffect(() => {
    if (!open || !followState.enabled || !latestAgentEdit) return;
    const { state: nextState, autoSwitchTo } = reduceFollowOnAgentEdit(followState, latestAgentEdit);
    if (nextState !== followState) {
      setFollowState(nextState);
    }
    if (autoSwitchTo) {
      setFollowedPath(autoSwitchTo);
      if (view !== 'changes' && onViewChange) {
        onViewChange('changes');
      }
      const currentDiff = diffStateRef.current;
      if (currentDiff) {
        onDiffStateChange({
          ...currentDiff,
          scope: currentDiff.scope === 'worktree' ? 'all' : currentDiff.scope,
          activePath: autoSwitchTo,
        });
      }
    }
  }, [open, followState, latestAgentEdit, view, onViewChange, onDiffStateChange]);

  const toggleFollowMode = useCallback(() => {
    setFollowState((prev) => {
      const nextEnabled = !prev.enabled;
      writeSessionFollowPref(snapshot.id, nextEnabled);
      if (nextEnabled && latestAgentEdit) {
        setFollowedPath(latestAgentEdit.path);
        const currentDiff = diffStateRef.current;
        if (currentDiff) {
          onDiffStateChange({ ...currentDiff, activePath: latestAgentEdit.path });
        }
        return {
          enabled: true,
          paused: false,
          lastFollowedKey: latestAgentEdit.revisionKey,
          pendingLatestPath: null,
          pendingLatestKey: null,
        };
      }
      return initialFollowModeState(nextEnabled);
    });
  }, [snapshot.id, latestAgentEdit, onDiffStateChange]);

  const pauseFollowByUser = useCallback(() => {
    setFollowState((prev) => pauseFollowMode(prev));
  }, []);

  const handleResumeFollow = useCallback(() => {
    setFollowState((prev) => {
      const { state: next, jumpTo } = resumeFollowMode(prev, latestAgentEdit);
      if (jumpTo) {
        setFollowedPath(jumpTo);
        if (view !== 'changes' && onViewChange) onViewChange('changes');
        const currentDiff = diffStateRef.current;
        if (currentDiff) {
          onDiffStateChange({ ...currentDiff, activePath: jumpTo });
        }
      }
      return next;
    });
  }, [latestAgentEdit, view, onViewChange, onDiffStateChange]);

  const localWorkspaceSupported = Boolean(
    snapshot.directory
    && !snapshot.hasSshOwner
    && snapshot.transport?.target !== 'endpoint',
  );
  const gitDeliveryProps = useMemo(() => ({
    localSupported: localWorkspaceSupported,
    verificationSnapshot: snapshot,
    onAskAgentPrompt,
    latestAgentReply,
    onGitChanged: onRefreshWorktree,
  }), [localWorkspaceSupported, snapshot, onAskAgentPrompt, latestAgentReply, onRefreshWorktree]);

  const worktreeEntries = useMemo(
    () => (worktreeChanges?.available ? worktreeChangesToEntries(worktreeChanges.files, worktreeFileDiffs) : []),
    [worktreeChanges, worktreeFileDiffs],
  );
  const untrackedPaths = useMemo(
    () => untrackedWorktreePaths(worktreeChanges?.available ? worktreeChanges.files : null),
    [worktreeChanges],
  );
  const worktreeSummary = useMemo(() => summarizeChangedFiles(worktreeEntries), [worktreeEntries]);
  const hasWorktreeSection = worktreeChanges != null || Boolean(onRefreshWorktree);

  // Resolve active scope cleanly across current turn, session changes, and Git worktree.
  const effectiveFilesScope: AcpFilesScope = useMemo(() => {
    if (filesScope === 'worktree' && hasWorktreeSection) return 'worktree';
    if (filesScope === 'turn' && filesSection.hasDistinctTurnScope) return 'turn';
    if (filesScope === 'all' && filesSection.all.length > 0) return 'all';
    if (filesSection.all.length > 0) return 'all';
    if (hasWorktreeSection) return 'worktree';
    return 'all';
  }, [filesScope, filesSection.hasDistinctTurnScope, filesSection.all.length, hasWorktreeSection]);

  const availableScopes = useMemo<AcpFilesScope[]>(() => {
    const scopes: AcpFilesScope[] = [];
    if (filesSection.hasDistinctTurnScope) scopes.push('turn');
    if (filesSection.all.length > 0) scopes.push('all');
    if (hasWorktreeSection) scopes.push('worktree');
    return scopes;
  }, [filesSection.hasDistinctTurnScope, filesSection.all.length, hasWorktreeSection]);

  const scopedFiles = effectiveFilesScope === 'worktree'
    ? worktreeEntries
    : effectiveFilesScope === 'turn'
      ? filesSection.currentTurn
      : filesSection.all;
  const scopedSummary = effectiveFilesScope === 'worktree'
    ? worktreeSummary
    : effectiveFilesScope === 'turn'
      ? filesSection.currentTurnSummary
      : filesSection.allSummary;

  const filteredFiles = useMemo(
    () => (scopedFiles.length > INSPECTOR_FILES_FILTER_THRESHOLD
      ? filterChangedFiles(scopedFiles, filesFilter, snapshot.directory)
      : scopedFiles),
    [scopedFiles, filesFilter, snapshot.directory],
  );

  // Resolve diff files when embedded Diff view is active.
  const resolvedDiffFiles = useMemo<readonly ChangedFileEntry[]>(() => {
    if (!diffState) return [];
    if (diffState.scope === 'worktree') return worktreeEntries;
    return resolveInspectorDiffFiles(snapshot, filesSection, {
      scope: diffState.scope,
      segmentId: diffState.segmentId,
      files: diffState.files,
    });
  }, [diffState, worktreeEntries, snapshot, filesSection]);

  const diffActive = Boolean(diffState && resolvedDiffFiles.length > 0);
  const drawerMode: 'overview' | 'diff' = diffActive ? 'diff' : 'overview';

  useEffect(() => {
    if (shouldClearStaleDiff({
      hasDiff: Boolean(diffState),
      scope: diffState?.scope,
      resolvedFilesCount: resolvedDiffFiles.length,
      worktreeLoading,
      worktreeLoaded: worktreeChanges !== null,
    })) {
      onDiffStateChange(null);
    }
  }, [diffState, resolvedDiffFiles.length, worktreeLoading, worktreeChanges, onDiffStateChange]);

  const activeDiffPath = useMemo(() => {
    if (!diffActive || !diffState) return null;
    if (diffState.activePath && resolvedDiffFiles.some((entry) => entry.path === diffState.activePath)) {
      return diffState.activePath;
    }
    return resolvedDiffFiles[0]?.path ?? null;
  }, [diffActive, diffState, resolvedDiffFiles]);

  // Lazy-load single Git worktree file diff when viewing it in Diff mode.
  useEffect(() => {
    if (!open || !diffActive || diffState?.scope !== 'worktree' || !activeDiffPath || !onLoadWorktreeFileDiff) {
      return;
    }
    if (worktreeFileDiffs?.[activeDiffPath]) return;
    const key = `${snapshot.id}:${activeDiffPath}:${worktreeRetryNonce}`;
    if (requestedWorktreeDiffRef.current === key) return;
    requestedWorktreeDiffRef.current = key;
    onLoadWorktreeFileDiff(activeDiffPath);
  }, [open, diffActive, diffState?.scope, activeDiffPath, onLoadWorktreeFileDiff, worktreeFileDiffs, snapshot.id, worktreeRetryNonce]);

  const canRevert = Boolean(checkpoints?.available && onPreviewRevert && onRevertCheckpoint);
  const latestCheckpointTurnId = useMemo(() => {
    if (!checkpoints?.available || !checkpoints.items.length) return null;
    if (filesSection.currentTurnId && checkpoints.items.some((item) => item.turnId === filesSection.currentTurnId)) {
      return filesSection.currentTurnId;
    }
    return checkpoints.items[checkpoints.items.length - 1]?.turnId ?? null;
  }, [checkpoints, filesSection.currentTurnId]);

  const earliestCheckpointTurnId = useMemo(() => {
    if (!checkpoints?.available || !checkpoints.items.length) return null;
    return checkpoints.items[0]?.turnId ?? null;
  }, [checkpoints]);

  const openRevertPreview = useCallback((turnId: string, path: string | null) => {
    if (!onPreviewRevert) return;
    const seq = (revertPreviewSeqRef.current += 1);
    setRevertDialog({ turnId, path, loading: true, preview: null, error: null, reverting: false });
    void onPreviewRevert(turnId, path)
      .then((preview) => {
        if (revertPreviewSeqRef.current !== seq) return;
        setRevertDialog((current) => (current ? { ...current, loading: false, preview, error: null } : null));
      })
      .catch((value) => {
        if (revertPreviewSeqRef.current !== seq) return;
        setRevertDialog((current) => (current
          ? { ...current, loading: false, error: String((value as { message?: string })?.message ?? value ?? '') }
          : null));
      });
  }, [onPreviewRevert]);

  const confirmRevertCheckpoint = useCallback(async () => {
    if (!revertDialog || !onRevertCheckpoint || revertDialog.reverting) return;
    setRevertDialog((current) => (current ? { ...current, reverting: true, error: null } : null));
    try {
      await onRevertCheckpoint(revertDialog.turnId, revertDialog.path);
      setRevertDialog(null);
    } catch (value) {
      setRevertDialog((current) => (current
        ? { ...current, reverting: false, error: String((value as { message?: string })?.message ?? value ?? '') }
        : null));
    }
  }, [revertDialog, onRevertCheckpoint, isZh]);

  const activeDiffReview = useMemo<AcpDiffDrawerReview | null>(() => {
    if (!diffActive || !diffState || diffState.scope === 'worktree') return null;
    if (!checkpoints?.available || !onReviewFileDiff || !onRevertHunk) return null;
    const scope: AcpReviewScope = diffState.scope === 'turn' ? 'turn' : 'all';
    const turnForReject = scope === 'turn' ? latestCheckpointTurnId : earliestCheckpointTurnId;
    return {
      scope,
      load: onReviewFileDiff,
      revertHunk: onRevertHunk,
      busyReason: turnBusy ? t('sessions.acpDiffHunkBusy') : null,
      revision: reviewRevision,
      onRejectFile: canRevert && turnForReject ? (path) => openRevertPreview(turnForReject, path) : undefined,
      onRejectScope: canRevert && turnForReject ? () => openRevertPreview(turnForReject, null) : undefined,
    };
  }, [diffActive, diffState, checkpoints?.available, onReviewFileDiff, onRevertHunk, turnBusy, reviewRevision, canRevert, latestCheckpointTurnId, earliestCheckpointTurnId, openRevertPreview, t]);

  // Parent container width tracking for clamped docked widths.
  useLayoutEffect(() => {
    const parent = drawerRef.current?.parentElement;
    if (!open || !parent) return undefined;
    const measure = () => setParentWidth(Math.round(parent.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open]);

  const activeCustomWidth = drawerMode === 'diff' ? diffWidth : overviewWidth;
  const resolvedWidth = useMemo(() => {
    if (activeCustomWidth != null) {
      return clampInspectorWidth(activeCustomWidth, drawerMode, parentWidth);
    }
    return defaultInspectorWidth(drawerMode, parentWidth);
  }, [activeCustomWidth, drawerMode, parentWidth]);

  useEffect(() => {
    onDockedWidthChange?.(open && layout === 'docked' && !diffActive ? resolvedWidth : 0);
  }, [open, layout, diffActive, resolvedWidth, onDockedWidthChange]);

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (layout === 'overlay') return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = drawerRef.current?.getBoundingClientRect().width ?? resolvedWidth;
    setResizing(true);
    const onMove = (moveEvent: PointerEvent) => {
      const next = clampInspectorWidth(startWidth + (startX - moveEvent.clientX), drawerMode, parentWidth);
      if (drawerMode === 'diff') setDiffWidth(next);
      else setOverviewWidth(next);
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

  function resizeWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (layout === 'overlay') return;
    const step = event.shiftKey ? 48 : 20;
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = resolvedWidth + step;
    else if (event.key === 'ArrowRight') next = resolvedWidth - step;
    else if (event.key === 'Home') next = defaultInspectorWidth(drawerMode, parentWidth);
    if (next == null) return;
    event.preventDefault();
    const clamped = clampInspectorWidth(next, drawerMode, parentWidth);
    if (drawerMode === 'diff') setDiffWidth(clamped);
    else setOverviewWidth(clamped);
  }

  function handleOpenTwiglane() {
    if (!onOpenTwiglane || openingTwiglane) return;
    setActionError('');
    setActionErrorKind('');
    setOpeningTwiglane(true);
    void onOpenTwiglane()
      .catch((value) => {
        setActionErrorKind('twiglane');
        setActionError(String((value as { message?: string })?.message ?? value ?? ''));
      })
      .finally(() => setOpeningTwiglane(false));
  }

  function handleOpenFileExternally(path: string) {
    if (!onOpenPath) return;
    setActionError('');
    setActionErrorKind('');
    void onOpenPath(path).catch((value) => {
      setActionErrorKind('external');
      setActionError(String((value as { message?: string })?.message ?? value ?? ''));
    });
  }

  function openFileDiff(entry: ChangedFileEntry) {
    if (followState.enabled && followedPath && entry.path !== followedPath) {
      pauseFollowByUser();
    }
    onDiffStateChange({
      scope: effectiveFilesScope,
      segmentId: null,
      files: effectiveFilesScope === 'worktree' ? worktreeEntries : undefined,
      activePath: entry.path,
    });
  }

  const scopeOptions = useMemo(() => availableScopes.map((scope) => ({
    value: scope,
    label: scope === 'turn'
      ? `${t('sessions.acpChangedScopeTurn')} (${filesSection.currentTurn.length})`
      : scope === 'all'
        ? `${t('sessions.acpChangedScopeAll')} (${filesSection.all.length})`
        : `${isZh ? 'Git 工作树' : 'Git worktree'}${worktreeChanges?.available ? ` (${worktreeEntries.length})` : ''}`,
  })), [availableScopes, t, filesSection.currentTurn.length, filesSection.all.length, isZh, worktreeChanges?.available, worktreeEntries.length]);

  const outlineOffered = Boolean(onViewChange && onLocateTurn) && hasMainPrompt(liveTimeline);
  const showFiles = view === 'files';
  const showOutline = outlineOffered && view === 'outline';
  const effectiveView: AcpInspectorView = showOutline ? 'outline' : showFiles ? 'files' : 'changes';
  const inspectorViewOptions = useMemo(() => {
    const opts: Array<{ value: AcpInspectorView; label: string }> = [
      { value: 'changes', label: t('sessions.acpChangedFilesTitle') },
      { value: 'files', label: t('sessions.acpFilesTab') },
    ];
    if (outlineOffered) {
      opts.push({ value: 'outline', label: t('sessions.acpOutlineTab') });
    }
    return opts;
  }, [outlineOffered, t]);

  if (!open) return null;

  const isOverlay = layout === 'overlay' || diffActive;

  const followPausedBanner = followState.enabled && followState.paused ? (
    <div className={styles.followBanner} data-acp-follow-paused="" role="status">
      <span className={styles.followBannerCopy}>
        <Icon name="eye" size={12} />
        <span>
          {followState.pendingLatestPath
            ? t('sessions.acpFollowPausedWithFile', { file: fileChipParts(snapshot.directory, followState.pendingLatestPath).name })
            : t('sessions.acpFollowPausedBanner')}
        </span>
      </span>
      <button
        type="button"
        className={styles.followResumeBtn}
        data-acp-follow-resume=""
        onClick={handleResumeFollow}
      >
        {t('sessions.acpFollowResume')}
      </button>
    </div>
  ) : null;

  return (
    <>
      <aside
        ref={drawerRef}
        className={styles.inspector}
        style={layout === 'docked' && !diffActive ? { width: resolvedWidth } : undefined}
        data-acp-inspector=""
        data-layout={isOverlay ? 'overlay' : 'docked'}
        data-mode={drawerMode}
        data-resizing={resizing || undefined}
        role="region"
        aria-label={t('sessions.acpChangedFilesTitle')}
        onClick={(event) => {
          if (diffActive && event.target === event.currentTarget) {
            onDiffStateChange(null);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !diffActive) {
            event.preventDefault();
            onClose();
          }
        }}
      >
        {layout === 'docked' && !diffActive && (
          <div
            className={styles.resizer}
            data-acp-inspector-resizer=""
            role="separator"
            aria-orientation="vertical"
            aria-label={t('sessions.acpDiffDrawerResize')}
            // A focusable separator is a window splitter, so it reports its range and current size.
            // The bounds come from the same clamp the pointer and keyboard use (a huge width hits the upper bound).
            aria-valuemin={clampInspectorWidth(0, drawerMode, parentWidth)}
            aria-valuemax={clampInspectorWidth(1e6, drawerMode, parentWidth)}
            aria-valuenow={Math.round(resolvedWidth)}
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={resizeWithKeyboard}
            onDoubleClick={() => {
              if (drawerMode === 'diff') setDiffWidth(null);
              else setOverviewWidth(null);
            }}
          />
        )}

        {diffActive && diffState ? (
          <div className={styles.diffOverlayFrame} data-acp-diff-overlay-frame="">
            <AcpDiffDrawer
              open
              embedded
              files={resolvedDiffFiles}
              activePath={activeDiffPath}
              directory={snapshot.directory}
              onBackToOverview={onOpenOverview}
              scope={diffState.scope}
              availableScopes={availableScopes}
              allFilesCount={filesSection.all.length}
              worktreeFilesCount={worktreeEntries.length}
              worktreeBranch={worktreeChanges?.branch ?? null}
              worktreeLoading={worktreeLoading}
              worktreeDiffLoading={Boolean(activeDiffPath && worktreeDiffLoadingPath === activeDiffPath)}
              worktreeDiffError={worktreeDiffError}
              onRefreshWorktree={onRefreshWorktree}
              onRetryWorktreeDiff={(path) => {
                requestedWorktreeDiffRef.current = null;
                setWorktreeRetryNonce((n) => n + 1);
                onLoadWorktreeFileDiff?.(path);
              }}
              onChangeScope={(nextScope) => {
                setFilesScope(nextScope);
                const nextFiles = nextScope === 'worktree'
                  ? worktreeEntries
                  : nextScope === 'turn'
                    ? filesSection.currentTurn
                    : filesSection.all;
                if (nextFiles.length === 0) {
                  onDiffStateChange(null);
                } else {
                  onDiffStateChange({
                    scope: nextScope,
                    segmentId: null,
                    files: nextScope === 'worktree' ? worktreeEntries : undefined,
                    activePath: nextFiles[0]?.path ?? null,
                  });
                }
              }}
              onSelectPath={(path) => {
                if (followState.enabled && path !== activeDiffPath) {
                  pauseFollowByUser();
                }
                onDiffStateChange({ ...diffState, activePath: path });
              }}
              onClose={onClose}
              onLocateStep={onLocateItem}
              onOpenPath={onOpenPath}
              onOpenTwiglane={onOpenTwiglane}
              onOpenCompanionTerminal={onOpenCompanionTerminal}
              onOpenInIde={onOpenInIde}
              onRevertFile={
                canRevert && diffState.scope !== 'worktree' && (diffState.scope === 'turn' ? latestCheckpointTurnId : earliestCheckpointTurnId)
                  ? (path) => openRevertPreview((diffState.scope === 'turn' ? latestCheckpointTurnId : earliestCheckpointTurnId)!, path)
                  : undefined
              }
              revertBusy={Boolean(revertDialog?.reverting) || turnBusy}
              review={activeDiffReview}
              untrackedPaths={diffState.scope === 'worktree' ? untrackedPaths : undefined}
              gitDelivery={gitDeliveryProps}
              onUserScrollDiff={pauseFollowByUser}
              followBanner={followPausedBanner}
            />
          </div>
        ) : (
          <div className={styles.overview} data-acp-inspector-overview="">
            <div className={styles.head}>
              <div className={styles.headTitle}>
                {onViewChange ? (
                  <Segmented<AcpInspectorView>
                    size="sm"
                    role="tablist"
                    label={t('sessions.acpInspectorViews')}
                    value={effectiveView}
                    options={inspectorViewOptions}
                    onChange={(next) => {
                      if (next !== 'changes' && followState.enabled) {
                        pauseFollowByUser();
                      }
                      onViewChange(next);
                    }}
                  />
                ) : <>
                  <Icon name="file" size={14} />
                  <strong>{t('sessions.acpChangedFilesTitle')}</strong>
                </>}
                {effectiveView === 'changes' && scopedSummary.files > 0 && (
                  <span className={styles.headStats}>
                    {scopedSummary.added > 0 && <span className={acpStyles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: scopedSummary.added })}</span>}
                    {scopedSummary.removed > 0 && <span className={acpStyles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: scopedSummary.removed })}</span>}
                  </span>
                )}
              </div>
              <div className={styles.headActions}>
                <button
                  type="button"
                  className={styles.followBtn}
                  data-acp-follow-toggle=""
                  data-active={followState.enabled || undefined}
                  data-paused={(followState.enabled && followState.paused) || undefined}
                  aria-pressed={followState.enabled}
                  title={t('sessions.acpFollowActiveHint')}
                  onClick={toggleFollowMode}
                >
                  <Icon name={followState.enabled ? 'eye' : 'eyeOff'} size={11} />
                  <span>{t('sessions.acpFollowToggle')}</span>
                </button>
                {effectiveView === 'changes' && onRefreshWorktree && (
                  <button
                    type="button"
                    className={styles.iconBtn}
                    data-acp-worktree-refresh=""
                    disabled={worktreeLoading}
                    aria-label={t('sessions.acpDiffDrawerRefreshWorktree')}
                    title={t('sessions.acpDiffDrawerRefreshWorktree')}
                    onClick={onRefreshWorktree}
                  >
                    <Icon name="refresh" size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className={styles.iconBtn}
                  data-acp-inspector-close=""
                  aria-label={t('sessions.acpDiffDrawerClose')}
                  title={t('sessions.acpDiffDrawerClose')}
                  onClick={onClose}
                >
                  <Icon name="close" size={13} />
                </button>
              </div>
            </div>

            {followPausedBanner}

            {showFiles && (
              <AcpFileBrowser
                directory={snapshot.directory}
                available={localWorkspaceSupported}
                unavailableReason={
                  snapshot.hasSshOwner
                    ? worktreeUnavailableMessage('ssh_unverified', isZh)
                    : snapshot.transport?.target === 'endpoint'
                      ? worktreeUnavailableMessage('endpoint_unsupported', isZh)
                      : null
                }
                onInsertReference={onInsertFileReference}
              />
            )}

            {showOutline && onLocateTurn && (
              <InspectorOutline
                snapshot={snapshot}
                activeTurnId={activeTurnId}
                onLocateTurn={onLocateTurn}
              />
            )}

            {effectiveView === 'changes' && (availableScopes.length > 1 || onOpenTwiglane || localWorkspaceSupported) && (
              <div className={styles.scopeBar} data-acp-inspector-scopes="">
                {availableScopes.length > 1 && (
                  <Segmented<AcpFilesScope>
                    size="sm"
                    label={t('sessions.acpChangedFilesTitle')}
                    value={effectiveFilesScope}
                    options={scopeOptions}
                    onChange={setFilesScope}
                  />
                )}
                {localWorkspaceSupported && (
                  <button
                    type="button"
                    className={styles.twiglaneBtn}
                    data-acp-inspector-git-delivery-toggle=""
                    aria-expanded={gitDeliveryOpen || effectiveFilesScope === 'worktree'}
                    onClick={() => setGitDeliveryOpen((v) => !v)}
                  >
                    <Icon name="gitWorktree" size={12} />
                    <span>{t('sessions.gitDeliveryTitle')}</span>
                  </button>
                )}
                {onOpenTwiglane && (
                  <button
                    type="button"
                    className={styles.twiglaneBtn}
                    data-acp-inspector-twiglane=""
                    disabled={openingTwiglane}
                    title={t('sessions.reviewHint')}
                    onClick={handleOpenTwiglane}
                  >
                    <Icon name="branch" size={12} />
                    <span>{openingTwiglane ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffDrawerTwiglane')}</span>
                  </button>
                )}
              </div>
            )}

            {effectiveView === 'changes' && effectiveFilesScope === 'worktree' && worktreeChanges?.available && worktreeChanges.branch && (
              <div className={styles.branchRow}>
                <span className={styles.worktreeBranchChip} data-acp-worktree-branch="">
                  <Icon name="branch" size={11} />
                  <span>{worktreeChanges.branch}</span>
                </span>
                {worktreeChanges.truncated && (
                  <span className={styles.branchNote}>{isZh ? '仅展示部分变更' : 'Showing partial changes'}</span>
                )}
              </div>
            )}

            {effectiveView === 'changes' && actionError && (
              <div className={styles.errorBanner} role="alert" data-acp-inspector-error="">
                <Icon name="alert" size={12} />
                <span>{actionError}</span>
                {actionErrorKind === 'twiglane' && (onOpenCompanionTerminal || onOpenInIde) && (
                  <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, marginLeft: 'auto' }} data-acp-inspector-twiglane-fallbacks="">
                    {onOpenCompanionTerminal && (
                      <button
                        type="button"
                        className={styles.twiglaneBtn}
                        data-acp-inspector-twiglane-fallback-terminal=""
                        onClick={() => { void Promise.resolve(onOpenCompanionTerminal()).catch((value) => setActionError(String((value as { message?: string })?.message ?? value ?? ''))); }}
                      >
                        <Icon name="terminal" size={11} />
                        <span>{t('sessions.acpDiffFallbackTerminal')}</span>
                      </button>
                    )}
                    {onOpenInIde && (
                      <button
                        type="button"
                        className={styles.twiglaneBtn}
                        data-acp-inspector-twiglane-fallback-ide=""
                        onClick={() => { void Promise.resolve(onOpenInIde()).catch((value) => setActionError(String((value as { message?: string })?.message ?? value ?? ''))); }}
                      >
                        <Icon name="arrowUpRight" size={11} />
                        <span>{t('sessions.acpDiffFallbackIde')}</span>
                      </button>
                    )}
                  </span>
                )}
              </div>
            )}

            {effectiveView === 'changes' && scopedFiles.length > INSPECTOR_FILES_FILTER_THRESHOLD && (
              <div className={styles.filterWrap}>
                <div className={styles.filterBox} data-field-frame="">
                  <Icon name="search" size={12} />
                  <input
                    type="search"
                    className={styles.filterInput}
                    data-acp-inspector-filter=""
                    value={filesFilter}
                    placeholder={t('sessions.acpDiffDrawerFilter')}
                    aria-label={t('sessions.acpDiffDrawerFilter')}
                    onChange={(event) => setFilesFilter(event.target.value)}
                  />
                  {filesFilter && (
                    <button
                      type="button"
                      className={styles.miniIconBtn}
                      aria-label={t('sessions.acpProcessFilesFilterClear')}
                      onClick={() => setFilesFilter('')}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  )}
                </div>
              </div>
            )}

            {effectiveView === 'changes' && <div id={scopePanelId} className={styles.body} data-acp-inspector-body="">
              {effectiveFilesScope === 'worktree' && worktreeLoading && !worktreeChanges ? (
                <div className={styles.emptyState} data-acp-worktree-loading="">
                  <Icon name="refresh" size={16} />
                  <p>{isZh ? '正在读取 Git 工作树变更…' : 'Loading Git worktree changes…'}</p>
                </div>
              ) : effectiveFilesScope === 'worktree' && worktreeError ? (
                <div className={styles.emptyState} data-tone="error" data-acp-worktree-error="" role="alert">
                  <Icon name="alert" size={16} />
                  <p>{worktreeError}</p>
                  {onRefreshWorktree && (
                    <button type="button" className={styles.retryBtn} onClick={onRefreshWorktree}>
                      <Icon name="refresh" size={12} />
                      <span>{t('sessions.acpDiffErrorRetry')}</span>
                    </button>
                  )}
                </div>
              ) : effectiveFilesScope === 'worktree' && worktreeChanges && !worktreeChanges.available ? (
                <div className={styles.emptyState} data-acp-worktree-unavailable={worktreeChanges.reason ?? 'unknown'}>
                  <Icon name="info" size={16} />
                  <p>{worktreeUnavailableMessage(worktreeChanges.reason, isZh)}</p>
                </div>
              ) : filteredFiles.length > 0 ? (
                <div className={styles.fileList} data-acp-inspector-file-list="">
                  {filteredFiles.map((entry) => (
                    <InspectorFileRow
                      key={entry.path}
                      entry={entry}
                      directory={snapshot.directory}
                      isZh={isZh}
                      untracked={effectiveFilesScope === 'worktree' && untrackedPaths.has(entry.path)}
                      highlighted={Boolean(followState.enabled && !followState.paused && followedPath === entry.path)}
                      onSelect={openFileDiff}
                      onLocate={effectiveFilesScope !== 'worktree' ? onLocateItem : undefined}
                      onOpenPath={onOpenPath ? handleOpenFileExternally : undefined}
                      onRevert={
                        canRevert && effectiveFilesScope !== 'worktree' && !turnBusy && latestCheckpointTurnId
                          ? (path) => openRevertPreview(
                            effectiveFilesScope === 'turn' ? latestCheckpointTurnId : (earliestCheckpointTurnId ?? latestCheckpointTurnId),
                            path,
                          )
                          : undefined
                      }
                    />
                  ))}
                </div>
              ) : (
                <div className={styles.emptyState} data-acp-inspector-empty="">
                  <Icon name="file" size={18} />
                  <p>{filesFilter ? t('sessions.acpProcessFilesEmpty') : (isZh ? '暂无代码变更' : 'No code changes yet')}</p>
                  {!filesFilter && effectiveFilesScope === 'all' && hasWorktreeSection && (
                    <button
                      type="button"
                      className={styles.retryBtn}
                      onClick={() => setFilesScope('worktree')}
                    >
                      <Icon name="branch" size={12} />
                      <span>{isZh ? '查看 Git 工作树变更' : 'Inspect Git worktree'}</span>
                    </button>
                  )}
                </div>
              )}
              {(gitDeliveryOpen || (effectiveFilesScope === 'worktree' && worktreeChanges?.available)) && (
                <AcpGitDeliveryPanel
                  directory={snapshot.directory}
                  verificationSnapshot={snapshot}
                  onLocateCheck={onLocateItem}
                  variant="inspector"
                  defaultSection={gitDeliverySection}
                  sectionNonce={gitDeliverySectionNonce}
                  localSupported={localWorkspaceSupported}
                  onAskAgentPrompt={onAskAgentPrompt}
                  latestAgentReply={latestAgentReply}
                  onGitChanged={onRefreshWorktree}
                />
              )}
            </div>}
          </div>
        )}
      </aside>

      {revertDialog && createPortal(
        <GuideDialog
          open
          title={revertDialog.path
            ? (isZh ? '回退文件至快照' : 'Revert file to checkpoint')
            : (isZh ? '回退变更至快照' : 'Revert changes to checkpoint')}
          hint={revertDialog.path ? displayPath(snapshot.directory, revertDialog.path) : undefined}
          onClose={() => { if (!revertDialog.reverting) setRevertDialog(null); }}
        >
          <div className={styles.revertDialogBody} data-acp-revert-dialog="">
            {revertDialog.loading ? (
              <p className={styles.revertNote}>{isZh ? '正在计算回退影响…' : 'Calculating revert preview…'}</p>
            ) : revertDialog.error ? (
              <p className={styles.errorBanner} role="alert">{revertDialog.error}</p>
            ) : revertDialog.preview ? (() => {
              const restoreFiles = revertDialog.preview.files.filter((file) => file.action === 'restore');
              const deleteFiles = revertDialog.preview.files.filter((file) => file.action === 'delete');
              const conflictFiles = revertDialog.preview.files.filter((file) => file.externalModified);
              return (
                <>
                  {restoreFiles.length > 0 && (
                    <div className={styles.revertGroup}>
                      <strong>{isZh ? `恢复 (${restoreFiles.length})` : `Restore (${restoreFiles.length})`}</strong>
                      <ul>{restoreFiles.map((file) => <li key={file.path}><code>{displayPath(snapshot.directory, file.path)}</code></li>)}</ul>
                    </div>
                  )}
                  {deleteFiles.length > 0 && (
                    <div className={styles.revertGroup}>
                      <strong>{isZh ? `删除新建文件 (${deleteFiles.length})` : `Delete created (${deleteFiles.length})`}</strong>
                      <ul>{deleteFiles.map((file) => <li key={file.path}><code>{displayPath(snapshot.directory, file.path)}</code></li>)}</ul>
                    </div>
                  )}
                  {conflictFiles.length > 0 && (
                    <div className={styles.revertGroup} data-tone="warning">
                      <strong>{isZh ? `存在外部修改冲突 (${conflictFiles.length})` : `Conflicts (${conflictFiles.length})`}</strong>
                      <ul>{conflictFiles.map((file) => <li key={file.path}><code>{displayPath(snapshot.directory, file.path)}</code></li>)}</ul>
                    </div>
                  )}
                  {revertDialog.preview.files.length === 0 && (
                    <p className={styles.revertNote}>{isZh ? '文件内容与快照一致，无需回退。' : 'Files already match the checkpoint.'}</p>
                  )}
                </>
              );
            })() : null}
            <div className={styles.revertActions}>
              <button
                type="button"
                className={acpStyles.action}
                data-variant="quiet"
                disabled={revertDialog.reverting}
                onClick={() => setRevertDialog(null)}
              >
                {t('common.dialog.cancel')}
              </button>
              <button
                type="button"
                className={acpStyles.action}
                data-variant="danger"
                data-acp-revert-confirm=""
                disabled={
                  revertDialog.loading
                  || revertDialog.reverting
                  || !revertDialog.preview
                  || revertDialog.preview.files.length === 0
                }
                onClick={() => { void confirmRevertCheckpoint(); }}
              >
                {revertDialog.reverting
                  ? (isZh ? '正在回退…' : 'Reverting…')
                  : (isZh ? '确认回退' : 'Confirm revert')}
              </button>
            </div>
          </div>
        </GuideDialog>,
        document.body,
      )}
    </>
  );
});

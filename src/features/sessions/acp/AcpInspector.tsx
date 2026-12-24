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
import { SearchField } from '../../../components/SearchField';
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
  AcpSubagentHistory,
  AcpTimelineItem,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
} from '../../../types/acp';
import type { AccessAnswer } from './AcpAccessCard';
import { AcpDiffDrawer, type AcpDiffDrawerReview } from './AcpDiffDrawer';
import type { ElicitationAction } from './AcpElicitationForm';
import { AcpStepsInspector } from './AcpStepsInspector';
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

/** Per-pane right drawer has ONLY 2 clean views: Changes & Diff, or Steps & Subagents. */
export type AcpInspectorView = 'changes' | 'steps';

export type AcpInspectorDiffState = {
  scope: AcpFilesScope;
  segmentId?: string | null;
  files?: readonly ChangedFileEntry[];
  activePath: string | null;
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

const InspectorFileRow = memo(function InspectorFileRow({
  entry,
  directory,
  isZh,
  untracked = false,
  canRevert = false,
  revertBusy = false,
  onOpenDiff,
  onRevertFile,
}: {
  entry: ChangedFileEntry;
  directory?: string;
  isZh: boolean;
  untracked?: boolean;
  canRevert?: boolean;
  revertBusy?: boolean;
  onOpenDiff: (path: string) => void;
  onRevertFile?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { name, folder } = fileChipParts(directory ?? '', entry.path);
  const full = displayPath(directory ?? '', entry.path);
  const letter = untracked ? '?' : diffChangeLetter(entry.change);
  return (
    <div className={styles.fileRow} data-acp-inspector-file-row={entry.path}>
      <button
        type="button"
        className={styles.fileRowMain}
        data-acp-inspector-file={entry.path}
        title={full}
        onClick={() => onOpenDiff(entry.path)}
      >
        <span
          className={styles.fileBadge}
          data-change={untracked ? 'untracked' : entry.change}
          aria-label={t(changeBadgeKey(entry.change))}
        >
          {letter}
        </span>
        <span className={styles.filePath}>
          <span className={styles.fileName}>{name}</span>
          {folder && <span className={styles.fileDir}>{folder}</span>}
        </span>
        {(entry.added > 0 || entry.removed > 0) && (
          <span className={styles.fileDelta}>
            {entry.added > 0 && <span className={acpStyles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
            {entry.removed > 0 && <span className={acpStyles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
          </span>
        )}
      </button>
      {canRevert && onRevertFile && (
        <button
          type="button"
          className={styles.fileRevertBtn}
          data-acp-checkpoint-revert-file={entry.path}
          disabled={revertBusy}
          title={isZh ? '回退该文件至快照' : 'Revert file to checkpoint'}
          aria-label={isZh ? '回退该文件至快照' : 'Revert file to checkpoint'}
          onClick={() => onRevertFile(entry.path)}
        >
          <Icon name="records" size={11} />
        </button>
      )}
    </div>
  );
});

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
  onAutoRefreshWorktree?: () => void;
  worktreeRevision?: number;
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
  view?: AcpInspectorView;
  onViewChange?: (view: AcpInspectorView) => void;
  followToggleNonce?: number;
  toolName?: string;
  selectedProcessId?: string | null;
  onSelectProcess?: (processId: string | null) => void;
  selectedSubagentId?: string | null;
  onSelectSubagent?: (sessionId: string | null) => void;
  onCloseSubagent?: () => void;
  busyKey?: string;
  dockedAskUser?: boolean;
  dockedApprovals?: boolean;
  onFocusActionDock?: (requestId: string) => void;
  onAnswer?: (requestId: string, optionId: string | null) => void;
  onAnswerAccess?: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal?: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<void>;
  onRespondElicitation?: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
};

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
  onAutoRefreshWorktree,
  worktreeRevision = 0,
  worktreeFileDiffs = {},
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
  followToggleNonce = 0,
  toolName = '',
  selectedProcessId = null,
  onSelectProcess,
  selectedSubagentId = null,
  onSelectSubagent,
  onCloseSubagent,
  busyKey = '',
  dockedAskUser = false,
  dockedApprovals = false,
  onFocusActionDock,
  onAnswer,
  onAnswerAccess,
  onKillTerminal,
  onCancelWorkItem,
  onOpenExternal,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLoadSubagentHistory,
}: AcpInspectorProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const scopePanelId = useId();

  const asideRef = useRef<HTMLElement | null>(null);
  const [parentWidth, setParentWidth] = useState(0);
  const [overviewWidth, setOverviewWidth] = useState<number | null>(null);
  const [diffWidth, setDiffWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);

  const [filesScope, setFilesScope] = useState<AcpFilesScope | null>(null);
  const [filesFilter, setFilesFilter] = useState('');
  const [openingTwiglane, setOpeningTwiglane] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionErrorKind, setActionErrorKind] = useState<'' | 'twiglane'>('');
  const [worktreeRetryNonce, setWorktreeRetryNonce] = useState(0);
  const requestedWorktreeDiffRef = useRef<string | null>(null);

  const [revertDialog, setRevertDialog] = useState<{
    turnId: string;
    path: string | null;
    loading: boolean;
    reverting: boolean;
    preview: AcpRevertPreview | null;
    error: string;
  } | null>(null);

  // Follow Mode: auto-switches Diff view to latest agent-edited file unless paused by manual navigation.
  const [extractAllChangedFiles] = useState(createChangedFilesExtractor);
  const timeline = snapshot.timeline ?? EMPTY_TIMELINE;
  const latestEdit = useMemo(() => extractLatestAgentEditedPath(timeline), [timeline]);
  const latestEditRef = useRef(latestEdit);
  latestEditRef.current = latestEdit;

  const [followState, setFollowState] = useState<FollowModeState>(() =>
    initialFollowModeState(readSessionFollowPref(snapshot.id)),
  );
  const lastToggleNonceRef = useRef(0);
  useEffect(() => {
    if (followToggleNonce === lastToggleNonceRef.current) return;
    lastToggleNonceRef.current = followToggleNonce;
    setFollowState((cur): FollowModeState => {
      const nextEnabled = !cur.enabled;
      writeSessionFollowPref(snapshot.id, nextEnabled);
      return {
        ...initialFollowModeState(nextEnabled),
        lastFollowedKey: nextEnabled ? (latestEditRef.current?.revisionKey ?? null) : null,
      };
    });
  }, [followToggleNonce, snapshot.id]);

  const toggleFollowMode = useCallback(() => {
    setFollowState((cur): FollowModeState => {
      const nextEnabled = !cur.enabled;
      writeSessionFollowPref(snapshot.id, nextEnabled);
      return {
        ...initialFollowModeState(nextEnabled),
        lastFollowedKey: nextEnabled ? (latestEditRef.current?.revisionKey ?? null) : null,
      };
    });
  }, [snapshot.id]);

  const pauseFollowByUser = useCallback(() => {
    setFollowState((cur) => pauseFollowMode(cur));
  }, []);

  const filesSection = useMemo(() => {
    const all = extractAllChangedFiles(timeline);
    const latestTurn = latestTurnTimelineSlice(timeline);
    const currentTurn = latestTurn.items.length > 0 ? extractChangedFiles(latestTurn.items) : [];
    return buildInspectorChangedFiles(all, currentTurn, latestTurn.turnId);
  }, [extractAllChangedFiles, timeline]);

  const worktreeEntries = useMemo(
    () => worktreeChangesToEntries(worktreeChanges?.available ? worktreeChanges.files : null, worktreeFileDiffs),
    [worktreeChanges, worktreeFileDiffs],
  );
  const untrackedPaths = useMemo(
    () => untrackedWorktreePaths(worktreeChanges?.available ? worktreeChanges.files : null),
    [worktreeChanges],
  );
  const hasWorktreeSection = Boolean(worktreeChanges !== null || worktreeLoading || worktreeError || onRefreshWorktree);

  const availableScopes = useMemo<AcpFilesScope[]>(() => {
    const list: AcpFilesScope[] = [];
    if (filesSection.hasDistinctTurnScope) list.push('turn');
    list.push('all');
    if (hasWorktreeSection) list.push('worktree');
    return list;
  }, [filesSection.hasDistinctTurnScope, hasWorktreeSection]);

  const defaultScope: AcpFilesScope = filesSection.all.length > 0
    ? 'all'
    : (worktreeEntries.length > 0 && availableScopes.includes('worktree') ? 'worktree' : (availableScopes[0] ?? 'all'));
  const effectiveFilesScope: AcpFilesScope = filesScope && availableScopes.includes(filesScope)
    ? filesScope
    : defaultScope;

  const scopedFiles = useMemo<readonly ChangedFileEntry[]>(() => {
    if (effectiveFilesScope === 'worktree') return worktreeEntries;
    if (effectiveFilesScope === 'turn') return filesSection.currentTurn;
    return filesSection.all;
  }, [effectiveFilesScope, worktreeEntries, filesSection]);

  const scopedSummary = useMemo(() => summarizeChangedFiles(scopedFiles), [scopedFiles]);
  const filteredFiles = useMemo(
    () => (scopedFiles.length > INSPECTOR_FILES_FILTER_THRESHOLD
      ? filterChangedFiles(scopedFiles, filesFilter, snapshot.directory)
      : scopedFiles),
    [scopedFiles, filesFilter, snapshot.directory],
  );

  // Follow Mode auto-tracking when agent edits files while drawer is open on changes view.
  const followEditKey = latestEdit ? `${latestEdit.stepId}:${latestEdit.path}` : '';
  useEffect(() => {
    if (!open || view !== 'changes' || !followState.enabled || !latestEdit) return;
    const result = reduceFollowOnAgentEdit(followState, latestEdit);
    if (result.state !== followState) setFollowState(result.state);
    if (result.autoSwitchTo) {
      onDiffStateChange({
        scope: filesSection.hasDistinctTurnScope ? 'turn' : 'all',
        segmentId: null,
        activePath: result.autoSwitchTo,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followEditKey, open, view, followState.enabled]);

  // Resolve Diff Drawer files live.
  const resolvedDiffFiles = useMemo<readonly ChangedFileEntry[]>(() => {
    if (!diffState) return [];
    if (diffState.scope === 'worktree') return worktreeEntries;
    return resolveInspectorDiffFiles(snapshot, filesSection, {
      scope: diffState.scope,
      segmentId: diffState.segmentId,
      files: diffState.files,
    });
  }, [diffState, worktreeEntries, snapshot, filesSection]);

  const activeDiffPath = useMemo(() => {
    if (!diffState || resolvedDiffFiles.length === 0) return null;
    if (diffState.activePath && resolvedDiffFiles.some((f) => f.path === diffState.activePath)) {
      return diffState.activePath;
    }
    return resolvedDiffFiles[0]?.path ?? null;
  }, [diffState, resolvedDiffFiles]);

  // Clear stale diffState if files vanish.
  useEffect(() => {
    if (!diffState) return;
    if (shouldClearStaleDiff({
      hasDiff: true,
      scope: diffState.scope,
      resolvedFilesCount: resolvedDiffFiles.length,
      worktreeLoading,
      worktreeLoaded: worktreeChanges !== null,
    })) {
      onDiffStateChange(null);
    }
  }, [diffState, resolvedDiffFiles.length, worktreeLoading, worktreeChanges, onDiffStateChange]);

  // Lazily fetch real Git worktree file diff when viewing a worktree file.
  useEffect(() => {
    if (!open || !diffState || diffState.scope !== 'worktree' || !activeDiffPath || !onLoadWorktreeFileDiff) return;
    const key = `${worktreeRevision}:${worktreeRetryNonce}:${activeDiffPath}`;
    if (worktreeFileDiffs[activeDiffPath] || requestedWorktreeDiffRef.current === key) return;
    requestedWorktreeDiffRef.current = key;
    onLoadWorktreeFileDiff(activeDiffPath);
  }, [open, diffState, activeDiffPath, onLoadWorktreeFileDiff, worktreeFileDiffs, worktreeRevision, worktreeRetryNonce]);

  // Silent local Git worktree auto-refresh (on window focus + 4.5s poll), strictly skipping
  // remote SSH, endpoint, and non-Git directories.
  const canAutoWatchWorktree = Boolean(
    open
    && view === 'changes'
    && onAutoRefreshWorktree
    && !snapshot.hasSshOwner
    && snapshot.transport?.target !== 'remote'
    && snapshot.transport?.target !== 'endpoint'
    && (worktreeChanges == null || worktreeChanges.available),
  );
  useEffect(() => {
    if (!canAutoWatchWorktree || !onAutoRefreshWorktree) return undefined;
    const onFocus = () => onAutoRefreshWorktree();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') onAutoRefreshWorktree();
    }, 4500);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [canAutoWatchWorktree, onAutoRefreshWorktree]);

  // Measure parent pane width for docked resizing.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const parent = asideRef.current?.parentElement;
    if (!parent) return undefined;
    const measure = () => setParentWidth(parent.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open]);

  const diffActive = Boolean(open && diffState && view === 'changes');
  const drawerMode: 'overview' | 'diff' = diffActive ? 'diff' : 'overview';
  const storedWidth = drawerMode === 'diff' ? diffWidth : overviewWidth;
  const resolvedWidth = clampInspectorWidth(
    storedWidth ?? defaultInspectorWidth(drawerMode, parentWidth),
    drawerMode,
    parentWidth,
  );

  useEffect(() => {
    onDockedWidthChange?.(open && layout === 'docked' && !diffActive ? resolvedWidth : 0);
  }, [open, layout, diffActive, resolvedWidth, onDockedWidthChange]);

  const startResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (layout !== 'docked' || diffActive) return;
    event.preventDefault();
    const startX = event.clientX;
    const startW = resolvedWidth;
    setResizing(true);
    const onMove = (e: PointerEvent) => {
      const next = clampInspectorWidth(startW + (startX - e.clientX), drawerMode, parentWidth);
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
  }, [layout, diffActive, resolvedWidth, drawerMode, parentWidth]);

  const resizeWithKeyboard = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const delta = event.key === 'ArrowLeft' ? 24 : -24;
    const next = clampInspectorWidth(resolvedWidth + delta, drawerMode, parentWidth);
    if (drawerMode === 'diff') setDiffWidth(next);
    else setOverviewWidth(next);
  }, [resolvedWidth, drawerMode, parentWidth]);

  const turnBusy = live && (snapshot.state === 'running' || snapshot.state === 'stopping');
  const checkpointItems = checkpoints?.available ? checkpoints.items : [];
  const latestCheckpointTurnId = checkpointItems.length > 0 ? checkpointItems[checkpointItems.length - 1].turnId : null;
  const earliestCheckpointTurnId = checkpointItems.length > 0 ? checkpointItems[0].turnId : null;
  const canRevert = Boolean(onPreviewRevert && onRevertCheckpoint && checkpointItems.length > 0);

  const openRevertPreview = useCallback((turnId: string, path: string | null) => {
    if (!onPreviewRevert) return;
    setRevertDialog({ turnId, path, loading: true, reverting: false, preview: null, error: '' });
    void onPreviewRevert(turnId, path).then(
      (preview) => setRevertDialog((cur) => (cur && cur.turnId === turnId && cur.path === path ? { ...cur, loading: false, preview } : cur)),
      (err) => setRevertDialog((cur) => (cur && cur.turnId === turnId && cur.path === path
        ? { ...cur, loading: false, error: String((err as { message?: string })?.message ?? err) } : cur)),
    );
  }, [onPreviewRevert]);

  const confirmRevertCheckpoint = useCallback(async () => {
    if (!revertDialog || !onRevertCheckpoint) return;
    setRevertDialog((cur) => (cur ? { ...cur, reverting: true, error: '' } : cur));
    try {
      await onRevertCheckpoint(revertDialog.turnId, revertDialog.path);
      setRevertDialog(null);
    } catch (err) {
      setRevertDialog((cur) => (cur ? {
        ...cur,
        reverting: false,
        error: String((err as { message?: string })?.message ?? err),
      } : cur));
    }
  }, [revertDialog, onRevertCheckpoint]);

  const handleOpenTwiglane = useCallback(() => {
    if (!onOpenTwiglane || openingTwiglane) return;
    setActionError('');
    setActionErrorKind('');
    setOpeningTwiglane(true);
    void onOpenTwiglane().then(
      () => setOpeningTwiglane(false),
      (err) => {
        setOpeningTwiglane(false);
        setActionErrorKind('twiglane');
        setActionError(String((err as { message?: string })?.message ?? err));
      },
    );
  }, [onOpenTwiglane, openingTwiglane]);

  const activeDiffReview = useMemo<AcpDiffDrawerReview | null>(() => {
    if (!diffState || !onReviewFileDiff || !onRevertHunk) return null;
    if (diffState.scope === 'worktree') {
      return {
        scope: 'worktree',
        load: onReviewFileDiff,
        revertHunk: onRevertHunk,
        busyReason: turnBusy ? t('sessions.acpRewindBusy') : null,
        revision: reviewRevision + worktreeRevision,
      };
    }
    const turnId = diffState.scope === 'turn' ? latestCheckpointTurnId : earliestCheckpointTurnId;
    if (!turnId) return null;
    const scope: AcpReviewScope = diffState.scope === 'turn' ? 'turn' : 'all';
    return {
      scope,
      load: onReviewFileDiff,
      revertHunk: onRevertHunk,
      busyReason: turnBusy ? t('sessions.acpRewindBusy') : null,
      revision: reviewRevision,
      onRejectFile: canRevert ? (path) => openRevertPreview(turnId, path) : undefined,
      onRejectScope: canRevert ? () => openRevertPreview(turnId, null) : undefined,
    };
  }, [diffState, onReviewFileDiff, onRevertHunk, turnBusy, t, reviewRevision, worktreeRevision, latestCheckpointTurnId, earliestCheckpointTurnId, canRevert, openRevertPreview]);

  const openFileDiff = useCallback((path: string) => {
    if (followState.enabled) pauseFollowByUser();
    onDiffStateChange({
      scope: effectiveFilesScope,
      segmentId: null,
      files: effectiveFilesScope === 'worktree' ? worktreeEntries : undefined,
      activePath: path,
    });
  }, [followState.enabled, pauseFollowByUser, onDiffStateChange, effectiveFilesScope, worktreeEntries]);

  if (!open) return null;

  const inspectorViewOptions: { value: AcpInspectorView; label: string }[] = [
    { value: 'changes', label: t('sessions.acpChangesTab') },
    { value: 'steps', label: t('sessions.acpInspectorStepsTab') },
  ];

  const scopeOptions: { value: AcpFilesScope; label: string }[] = availableScopes.map((s) => ({
    value: s,
    label: s === 'turn'
      ? (isZh ? `本轮 (${filesSection.currentTurn.length})` : `Turn (${filesSection.currentTurn.length})`)
      : s === 'worktree'
        ? (isZh ? `Git 工作树 (${worktreeEntries.length})` : `Git Worktree (${worktreeEntries.length})`)
        : (isZh ? `全部 (${filesSection.all.length})` : `All (${filesSection.all.length})`),
  }));

  const followPausedBanner = followState.enabled && followState.paused && followState.pendingLatestPath ? (
    <div className={styles.followBanner} data-acp-follow-paused="">
      <Icon name="eye" size={12} />
      <span>{displayPath(snapshot.directory, followState.pendingLatestPath)}</span>
      <button
        type="button"
        className={styles.followResumeBtn}
        data-acp-follow-resume=""
        onClick={() => {
          const res = resumeFollowMode(followState, latestEdit);
          setFollowState(res.state);
          if (res.jumpTo) {
            onDiffStateChange({
              scope: filesSection.hasDistinctTurnScope ? 'turn' : 'all',
              segmentId: null,
              activePath: res.jumpTo,
            });
          }
        }}
      >
        {t('sessions.acpFollowResume')}
      </button>
    </div>
  ) : null;

  return (
    <>
      <aside
        ref={asideRef}
        className={styles.inspector}
        data-acp-inspector=""
        data-layout={layout}
        data-mode={drawerMode}
        data-view={view}
        data-resizing={resizing || undefined}
        style={!diffActive && layout === 'docked' ? { width: `${resolvedWidth}px` } : undefined}
        aria-label={t('sessions.acpInspectorViews')}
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
                if (followState.enabled && path !== activeDiffPath) pauseFollowByUser();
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
              onUserScrollDiff={pauseFollowByUser}
              followBanner={followPausedBanner}
            />
          </div>
        ) : (
          <div className={styles.overview} data-acp-inspector-overview="">
            <div className={styles.head} data-has-tabs={onViewChange ? '' : undefined}>
              <div className={styles.headBar}>
                {onViewChange ? (
                  <Segmented<AcpInspectorView>
                    size="sm"
                    role="tablist"
                    label={t('sessions.acpInspectorViews')}
                    value={view}
                    options={inspectorViewOptions}
                    className={styles.viewTabs}
                    onChange={(next) => {
                      if (next !== 'changes' && followState.enabled) pauseFollowByUser();
                      onViewChange(next);
                    }}
                  />
                ) : (
                  <div className={styles.headTitle}>
                    <Icon name="file" size={14} />
                    <strong>{t('sessions.acpChangesTab')}</strong>
                  </div>
                )}

                <div className={styles.headActions}>
                  {view === 'changes' && (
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
                      <Icon name={followState.enabled ? 'eye' : 'eyeOff'} size={12} />
                    </button>
                  )}
                  {view === 'changes' && onRefreshWorktree && (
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
            </div>

            {followPausedBanner}

            {view === 'steps' ? (
              <AcpStepsInspector
                snapshot={snapshot}
                toolName={toolName}
                selectedProcessId={selectedProcessId}
                selectedSubagentId={selectedSubagentId}
                onSelectProcess={onSelectProcess}
                onSelectSubagent={onSelectSubagent}
                onCloseSubagent={onCloseSubagent}
                onLocateItem={onLocateItem}
                onOpenDiff={(files, activePath, segmentId) => {
                  onViewChange?.('changes');
                  onDiffStateChange({ scope: 'turn', segmentId: segmentId ?? null, files, activePath });
                }}
                busyKey={busyKey}
                dockedAskUser={dockedAskUser}
                dockedApprovals={dockedApprovals}
                onFocusActionDock={onFocusActionDock}
                onAnswer={onAnswer}
                onAnswerAccess={onAnswerAccess}
                onKillTerminal={onKillTerminal}
                onCancelWorkItem={onCancelWorkItem}
                onOpenPath={onOpenPath}
                onOpenExternal={onOpenExternal}
                onRespondElicitation={onRespondElicitation}
                onRespondUrlElicitation={onRespondUrlElicitation}
                onOpenUrlElicitation={onOpenUrlElicitation}
                onLoadSubagentHistory={onLoadSubagentHistory}
              />
            ) : (
              <>
                {(availableScopes.length > 1 || onOpenTwiglane || scopedSummary.files > 0) && (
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

                {effectiveFilesScope === 'worktree' && worktreeChanges?.available && worktreeChanges.branch && (
                  <div className={styles.branchRow}>
                    <span className={styles.worktreeBranchChip} data-acp-worktree-branch="" title={worktreeChanges.branch}>
                      <Icon name="branch" size={11} />
                      <span>{worktreeChanges.branch}</span>
                    </span>
                    {worktreeChanges.truncated && (
                      <span className={styles.branchNote}>{isZh ? '仅展示部分变更' : 'Showing partial changes'}</span>
                    )}
                  </div>
                )}

                {actionError && (
                  <div className={styles.errorBanner} role="alert" data-acp-inspector-error="">
                    <Icon name="alert" size={12} />
                    <span>{actionError}</span>
                    {actionErrorKind === 'twiglane' && (onOpenCompanionTerminal || onOpenInIde) && (
                      <span className={styles.errorFallbacks} data-acp-inspector-twiglane-fallbacks="">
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

                {scopedFiles.length > INSPECTOR_FILES_FILTER_THRESHOLD && (
                  <div className={styles.filterWrap} data-acp-inspector-filter="">
                    <SearchField
                      size="sm"
                      type="search"
                      label={t('sessions.acpDiffDrawerFilter')}
                      placeholder={t('sessions.acpDiffDrawerFilter')}
                      value={filesFilter}
                      onChange={setFilesFilter}
                    />
                  </div>
                )}

                <div id={scopePanelId} className={styles.body} data-acp-inspector-body="">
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
                          canRevert={canRevert && effectiveFilesScope !== 'worktree'}
                          revertBusy={Boolean(revertDialog?.reverting) || turnBusy}
                          onOpenDiff={openFileDiff}
                          onRevertFile={
                            canRevert && effectiveFilesScope !== 'worktree'
                              ? (path) => {
                                const turnId = effectiveFilesScope === 'turn' ? latestCheckpointTurnId : earliestCheckpointTurnId;
                                if (turnId) openRevertPreview(turnId, path);
                              }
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
                </div>
              </>
            )}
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

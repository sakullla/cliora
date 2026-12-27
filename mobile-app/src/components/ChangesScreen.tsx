import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addDiffComment,
  commentsForPath,
  commentsToSend,
  countCommentsByPath,
  formatDiffReviewComments,
  mergeReviewDraft,
  normalizeReviewPath,
  reconcileDiffComments,
  removeDiffComment,
  reviewStatus,
  updateDiffComment,
  useSessionDiffComments,
  type AcpDiffComment,
} from '@cliora/features/sessions/acp/diffCommentsModel';
import {
  extractDiffHunks,
  stepHunkIndex,
  type DiffHunk,
} from '@cliora/features/sessions/acp/diffHunksModel';
import { buildNumberedDiffRows, type NumberedDiffLineRow } from '@cliora/lib/textDiff';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import {
  deriveCapabilities,
  disambiguateDiffPaths,
  hunkToRemoteHunkRange,
  type CapabilitySet,
} from '../models/companionModels';
import { composerDraft } from '../models/composerDraft';
import {
  DIFF_REVIEW_SCOPES,
  fetchReviewSources,
  type DiffReviewScope,
} from '../models/diffReviewHelper';
import type {
  AcpCheckpointList,
  AcpRevertPreview,
  AcpReviewFileDiff,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
  GitCreatePrResult,
  GitDeliveryStatus,
  GitMergeMode,
  GitMergeWorktreeResult,
  RewindTarget,
} from '../types/companion';
import { BottomSheet } from './BottomSheet';
import {
  IconAlertTriangle,
  IconBranch,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconEdit,
  IconMessage,
  IconPanelRight,
  IconRefresh,
  IconTrash,
} from './Icons';
import styles from './ChangesScreen.module.css';

export type ChangesScreenProps = {
  sessionId: string;
  hostId?: string | null;
  refreshToken: number;
  initialPath?: string | null;
  directory?: string | null;
  capabilities?: CapabilitySet;
  embedded?: boolean;
  expandedWide?: boolean;
  onToggleExpandWide?: () => void;
  onBack: () => void;
  onInsertReviewDraft?: (formattedText: string) => void;
  onRewindComplete?: () => Promise<void> | void;
  onToast?: (message: string) => void;
};

type ChangesTab = 'files' | 'git';
type AcpCheckpointSummary = AcpCheckpointList['items'][number];

type RewindConfirmState =
  | {
      kind: 'turn';
      checkpoint: AcpCheckpointSummary;
      target: Extract<RewindTarget, { kind: 'turn' }>;
      preview: AcpRevertPreview | null;
      previewError: string | null;
      previewBlocked?: boolean;
    }
  | {
      kind: 'hunk';
      path: string;
      hunkIndex: number;
      startLine: number;
      oldCount: number;
      newCount: number;
      target: Extract<RewindTarget, { kind: 'hunk' }>;
      previewError: string | null;
      previewBlocked?: boolean;
    }
  | {
      kind: 'undo';
      undoId: string;
      summary: string;
    };

type LineCommentDraft = {
  rowIndex: number;
  side: 'old' | 'new';
  line: number;
  lineKind: 'add' | 'delete' | 'context';
  codeExcerpt: string;
  body: string;
};

function statusLetter(status: string): string {
  const s = (status || '').toLowerCase();
  if (s.includes('add') || s === 'a' || s === 'untracked' || s === '?') return 'A';
  if (s.includes('del') || s === 'd') return 'D';
  if (s.includes('ren') || s === 'r') return 'R';
  return 'M';
}

function isSafeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  return null;
}

function isRevertPreviewPayload(val: unknown): val is AcpRevertPreview {
  return Boolean(val && typeof val === 'object' && Array.isArray((val as AcpRevertPreview).files));
}

function isReviewFileDiffPayload(val: unknown): val is AcpReviewFileDiff {
  return Boolean(
    val &&
      typeof val === 'object' &&
      typeof (val as AcpReviewFileDiff).available === 'boolean',
  );
}

function formatCheckpointTime(ms: number, locale: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function renderDiffLineContent(row: NumberedDiffLineRow) {
  if (row.pieces && row.pieces.length > 0) {
    return row.pieces.map((piece, idx) => {
      if (piece.op === 'insert') {
        return (
          <span key={idx} className={styles.wordIns}>
            {piece.text}
          </span>
        );
      }
      if (piece.op === 'delete') {
        return (
          <span key={idx} className={styles.wordDel}>
            {piece.text}
          </span>
        );
      }
      return <Fragment key={idx}>{piece.text}</Fragment>;
    });
  }
  return row.text || ' ';
}

const DEFAULT_FALLBACK_CAPS: CapabilitySet = deriveCapabilities({
  permission: 'control',
  allowPersistentRules: false,
  connectionState: 'connected',
});

/**
 * R4 Changes Review, Line Comments, Checkpoint/Hunk Rewind & Controlled Git Delivery.
 * Supports both standalone portrait view and embedded wide-screen split pane.
 */
export function ChangesScreen({
  sessionId,
  hostId,
  refreshToken,
  initialPath = null,
  directory = null,
  capabilities,
  embedded = false,
  expandedWide = false,
  onToggleExpandWide,
  onBack,
  onInsertReviewDraft,
  onRewindComplete,
  onToast,
}: ChangesScreenProps) {
  const { t, locale } = useMobileI18n();
  const caps = capabilities ?? DEFAULT_FALLBACK_CAPS;
  const hostKey = hostId || 'default';
  const sessionKey = `${hostKey}::${sessionId}`;
  const commentKey = sessionKey;
  const allComments = useSessionDiffComments(commentKey);

  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const prevSessionKeyRef = useRef(sessionKey);

  const filesSeqRef = useRef(0);
  const checkpointsSeqRef = useRef(0);
  const gitStatusSeqRef = useRef(0);
  const fileDiffSeqRef = useRef(0);
  const rewindPreviewSeqRef = useRef(0);

  const [activeTab, setActiveTab] = useState<ChangesTab>('files');
  const [reviewScope, setReviewScope] = useState<DiffReviewScope>('all');

  // File list & checkpoints state
  const [changes, setChanges] = useState<AcpWorktreeChanges | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [checkpoints, setCheckpoints] = useState<AcpCheckpointList | null>(null);
  const [checkpointsLoading, setCheckpointsLoading] = useState(false);

  // Selected file diff state (bound to sessionKey so switching session never flashes or fetches stale paths)
  const [selectedPathEntry, setSelectedPathEntry] = useState<{
    key: string;
    path: string | null;
  }>({ key: sessionKey, path: initialPath });
  const selectedPath =
    selectedPathEntry.key === sessionKey ? selectedPathEntry.path : initialPath;
  const setSelectedPath = useCallback((next: string | null) => {
    setSelectedPathEntry({ key: sessionKeyRef.current, path: next });
  }, []);
  const [fileDiff, setFileDiff] = useState<AcpWorktreeFileDiff | null>(null);
  const [fileReview, setFileReview] = useState<AcpReviewFileDiff | null>(null);
  const [fileTexts, setFileTexts] = useState<{ before: string | null; after: string } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [wrapLines, setWrapLines] = useState(true);
  const [activeHunkIndex, setActiveHunkIndex] = useState(0);
  const hunkRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  // Line comment editor state
  const [draftComment, setDraftComment] = useState<LineCommentDraft | null>(null);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState('');

  // Rewind & undo state
  const [rewindConfirm, setRewindConfirm] = useState<RewindConfirmState | null>(null);
  const [rewindPreviewLoading, setRewindPreviewLoading] = useState(false);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const [lastUndo, setLastUndo] = useState<{ undoId: string; summary: string } | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);

  // Git delivery state (preserved across errors within a session, reset when switching session/host)
  const [gitStatus, setGitStatus] = useState<GitDeliveryStatus | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [commitTitle, setCommitTitle] = useState('');
  const [commitBody, setCommitBody] = useState('');
  const [commitStageAll, setCommitStageAll] = useState(false);
  const [pushSetUpstream, setPushSetUpstream] = useState(true);
  const [mergeMode, setMergeMode] = useState<GitMergeMode>('merge');
  const [mergeTargetBranch, setMergeTargetBranch] = useState('');
  const [mergeOutcome, setMergeOutcome] = useState<GitMergeWorktreeResult | null>(null);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prBaseBranch, setPrBaseBranch] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [prResult, setPrResult] = useState<GitCreatePrResult | null>(null);

  // Reset all session/host-scoped state and invalidate in-flight RPCs whenever sessionId or hostId changes
  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return;
    prevSessionKeyRef.current = sessionKey;
    ++filesSeqRef.current;
    ++checkpointsSeqRef.current;
    ++gitStatusSeqRef.current;
    ++fileDiffSeqRef.current;
    ++rewindPreviewSeqRef.current;

    setSelectedPathEntry({ key: sessionKey, path: initialPath ?? null });
    if (initialPath) setActiveTab('files');
    setChanges(null);
    setLoading(true);
    setError(null);
    setCheckpoints(null);
    setCheckpointsLoading(false);
    setFileDiff(null);
    setFileReview(null);
    setFileTexts(null);
    setFileLoading(false);
    setFileError(null);
    setActiveHunkIndex(0);
    hunkRefs.current.clear();
    setDraftComment(null);
    setEditingCommentId(null);
    setEditingCommentBody('');
    setRewindConfirm(null);
    setRewindPreviewLoading(false);
    setRewindBusy(false);
    setRewindError(null);
    setLastUndo(null);
    setInlineNotice(null);
    setGitStatus(null);
    setGitLoading(false);
    setGitError(null);
    setGitBusy(false);
    setCommitTitle('');
    setCommitBody('');
    setCommitStageAll(false);
    setPushSetUpstream(true);
    setMergeMode('merge');
    setMergeTargetBranch('');
    setMergeOutcome(null);
    setPrTitle('');
    setPrBody('');
    setPrBaseBranch('');
    setPrDraft(false);
    setPrResult(null);
  }, [sessionKey, initialPath]);

  const notify = useCallback(
    (msg: string) => {
      if (onToast) onToast(msg);
      else setInlineNotice(msg);
    },
    [onToast],
  );

  useEffect(() => {
    if (initialPath) {
      setSelectedPath(initialPath);
      setActiveTab('files');
    }
  }, [initialPath, setSelectedPath]);

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    !embedded || Boolean(selectedPath || rewindConfirm),
    () => {
      if (rewindConfirm) {
        if (!rewindBusy) {
          ++rewindPreviewSeqRef.current;
          setRewindConfirm(null);
        }
        return true;
      }
      if (selectedPath) {
        setSelectedPath(null);
        setDraftComment(null);
        setEditingCommentId(null);
        return true;
      }
      onBack();
      return true;
    },
    {
      swipeBack: !embedded,
      id: selectedPath ? 'changes-diff-file' : 'changes-files-list',
    },
  );

  const formatPermissionError = useCallback(
    (err: unknown): string => {
      const norm = normalizeCommandError(err);
      if (norm.code === 'forbidden_read_only') {
        return t('diff.readonlyRewind');
      }
      if (norm.code === 'forbidden_high_risk_locked') {
        return t('changes.gitHighRiskLocked');
      }
      if (isUnsupportedHostMethodError(err)) {
        return t('acp.unsupportedHostMethod');
      }
      return norm.message;
    },
    [t],
  );

  const loadFiles = useCallback(async () => {
    const reqKey = sessionKey;
    const seq = ++filesSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await remoteRpc.acpGetWorktreeDiff(sessionId, hostId);
      if (filesSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
      setChanges(res);
    } catch (err) {
      if (filesSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
      setError(normalizeCommandError(err).message);
    } finally {
      if (filesSeqRef.current === seq && sessionKeyRef.current === reqKey) {
        setLoading(false);
      }
    }
  }, [sessionId, hostId, sessionKey]);

  const loadCheckpoints = useCallback(async () => {
    const reqKey = sessionKey;
    const seq = ++checkpointsSeqRef.current;
    setCheckpointsLoading(true);
    try {
      const list = await remoteRpc.acpListCheckpoints(sessionId, hostId);
      if (checkpointsSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
      setCheckpoints(list);
    } catch {
      if (checkpointsSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
      setCheckpoints(null);
    } finally {
      if (checkpointsSeqRef.current === seq && sessionKeyRef.current === reqKey) {
        setCheckpointsLoading(false);
      }
    }
  }, [sessionId, hostId, sessionKey]);

  const loadGitStatus = useCallback(async () => {
    const reqKey = sessionKey;
    const seq = ++gitStatusSeqRef.current;
    setGitLoading(true);
    setGitError(null);
    try {
      const st = await remoteRpc.gitDeliveryStatus(sessionId, hostId);
      if (gitStatusSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
      setGitStatus(st);
      if (st.defaultBaseBranch) {
        setMergeTargetBranch((prev) => prev || st.defaultBaseBranch || '');
        setPrBaseBranch((prev) => prev || st.defaultBaseBranch || '');
      }
    } catch (err) {
      if (gitStatusSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
      setGitError(formatPermissionError(err));
    } finally {
      if (gitStatusSeqRef.current === seq && sessionKeyRef.current === reqKey) {
        setGitLoading(false);
      }
    }
  }, [sessionId, hostId, sessionKey, formatPermissionError]);

  useEffect(() => {
    void loadFiles();
    void loadCheckpoints();
  }, [loadFiles, loadCheckpoints, refreshToken]);

  useEffect(() => {
    if (activeTab === 'git') {
      void loadGitStatus();
    }
  }, [activeTab, loadGitStatus, refreshToken]);

  const loadFileDiff = useCallback(
    async (path: string, scope: DiffReviewScope) => {
      const reqKey = sessionKey;
      const seq = ++fileDiffSeqRef.current;
      setFileLoading(true);
      setFileError(null);
      try {
        const { wt, review, texts } = await fetchReviewSources(sessionId, path, hostId, scope);
        if (fileDiffSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
        setFileDiff(wt);
        setFileReview(review);
        setFileTexts(texts);
        setActiveHunkIndex(0);
        if (texts) {
          reconcileDiffComments(commentKey, path, directory, texts.before, texts.after, scope);
        }
      } catch (err) {
        if (fileDiffSeqRef.current !== seq || sessionKeyRef.current !== reqKey) return;
        setFileDiff(null);
        setFileReview(null);
        setFileTexts(null);
        setFileError(normalizeCommandError(err).message);
      } finally {
        if (fileDiffSeqRef.current === seq && sessionKeyRef.current === reqKey) {
          setFileLoading(false);
        }
      }
    },
    [sessionId, hostId, sessionKey, commentKey, directory],
  );

  useEffect(() => {
    if (!selectedPath) {
      ++fileDiffSeqRef.current;
      setFileDiff(null);
      setFileReview(null);
      setFileTexts(null);
      setFileLoading(false);
      setFileError(null);
      setDraftComment(null);
      setEditingCommentId(null);
      return;
    }
    void loadFileDiff(selectedPath, reviewScope);
  }, [selectedPath, reviewScope, loadFileDiff, refreshToken]);

  const files = changes?.files ?? [];
  const pathDisplayMap = useMemo(
    () => disambiguateDiffPaths(files.map((f) => f.path)),
    [files],
  );

  const commentCountsByPath = useMemo(
    () => countCommentsByPath(allComments, directory),
    [allComments, directory],
  );

  const stalePathsSet = useMemo(() => {
    const s = new Set<string>();
    for (const c of allComments) {
      if (c.stale) s.add(normalizeReviewPath(c.path, directory));
    }
    return s;
  }, [allComments, directory]);

  const sendableComments = useMemo(() => commentsToSend(allComments), [allComments]);
  const staleCommentsCount = useMemo(
    () => allComments.filter((c) => c.stale).length,
    [allComments],
  );

  const diffRows = useMemo(() => {
    if (!fileTexts) return [];
    return buildNumberedDiffRows(fileTexts.before, fileTexts.after).rows;
  }, [fileTexts]);

  const hunks = useMemo(() => extractDiffHunks(diffRows), [diffRows]);

  const hunkStartMap = useMemo(() => {
    const map = new Map<number, DiffHunk>();
    for (const h of hunks) map.set(h.startRowIndex, h);
    return map;
  }, [hunks]);

  const currentFileComments = useMemo(
    () => (selectedPath ? commentsForPath(allComments, selectedPath, directory) : []),
    [allComments, selectedPath, directory],
  );

  const commentsByLineKey = useMemo(() => {
    const map = new Map<string, AcpDiffComment[]>();
    for (const c of currentFileComments) {
      if (c.stale) continue;
      const key = `${c.side}:${c.line}`;
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return map;
  }, [currentFileComments]);

  const staleFileComments = useMemo(
    () => currentFileComments.filter((c) => c.stale),
    [currentFileComments],
  );

  const jumpToHunk = (delta: -1 | 1) => {
    if (!hunks.length) return;
    const nextIdx = stepHunkIndex(activeHunkIndex, hunks.length, delta);
    if (nextIdx < 0) return;
    setActiveHunkIndex(nextIdx);
    const el = hunkRefs.current.get(nextIdx);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  const handleInsertCommentsToDraft = () => {
    if (sendableComments.length === 0) return;
    const markdown = formatDiffReviewComments(sendableComments, directory);
    if (!markdown.trim()) return;
    if (onInsertReviewDraft) {
      onInsertReviewDraft(markdown);
    } else {
      const store = composerDraft(hostKey, sessionId);
      const currentText = store.read().text;
      const merged = mergeReviewDraft(currentText, markdown, 'review');
      if (merged != null) {
        store.setDraftText(merged);
      } else {
        const base = currentText.trimEnd();
        store.setDraftText(base ? `${base}\n\n${markdown}` : markdown);
      }
    }
    notify(t('diff.inDraft'));
  };

  const openLineCommentEditor = (rowIndex: number, row: NumberedDiffLineRow) => {
    const side: 'old' | 'new' = row.kind === 'delete' ? 'old' : 'new';
    const line = side === 'old' ? row.oldLine : row.newLine ?? row.oldLine;
    if (!line || line < 1) return;
    const lineKind: 'add' | 'delete' | 'context' =
      row.kind === 'insert' ? 'add' : row.kind === 'delete' ? 'delete' : 'context';
    setDraftComment({
      rowIndex,
      side,
      line,
      lineKind,
      codeExcerpt: row.text,
      body: '',
    });
  };

  const handleSaveNewComment = () => {
    if (!draftComment || !selectedPath) return;
    const saved = addDiffComment(commentKey, {
      scope: reviewScope,
      path: selectedPath,
      side: draftComment.side,
      line: draftComment.line,
      lineKind: draftComment.lineKind,
      codeExcerpt: draftComment.codeExcerpt,
      body: draftComment.body,
    });
    if (saved) {
      setDraftComment(null);
    }
  };

  const handleSaveEditedComment = (commentId: string) => {
    const updated = updateDiffComment(commentKey, commentId, editingCommentBody);
    if (updated) {
      setEditingCommentId(null);
      setEditingCommentBody('');
    }
  };

  const canRewindAction = caps.canRewind && !caps.isReadOnly && caps.isConnected;

  const openCheckpointRewindPreview = async (cp: AcpCheckpointSummary) => {
    if (!canRewindAction) {
      notify(caps.isReadOnly ? t('diff.readonlyRewind') : t('changes.gitHighRiskLocked'));
      return;
    }
    const reqKey = sessionKey;
    const reqSeq = ++rewindPreviewSeqRef.current;
    const target: Extract<RewindTarget, { kind: 'turn' }> = { kind: 'turn', turn_id: cp.turnId };
    setRewindError(null);
    setRewindPreviewLoading(true);
    setRewindConfirm({
      kind: 'turn',
      checkpoint: cp,
      target,
      preview: null,
      previewError: null,
    });
    try {
      const res = await remoteRpc.acpPreviewRewind(sessionId, target, hostId);
      if (rewindPreviewSeqRef.current !== reqSeq || sessionKeyRef.current !== reqKey) return;
      setRewindConfirm((prev) =>
        prev && prev.kind === 'turn' && prev.checkpoint.turnId === cp.turnId
          ? {
              ...prev,
              preview: isRevertPreviewPayload(res) ? res : null,
              previewError: null,
            }
          : prev,
      );
    } catch (err) {
      if (rewindPreviewSeqRef.current !== reqSeq || sessionKeyRef.current !== reqKey) return;
      const norm = normalizeCommandError(err);
      const blocked =
        norm.code === 'forbidden_read_only' || norm.code === 'forbidden_high_risk_locked';
      const msg = formatPermissionError(err);
      setRewindConfirm((prev) =>
        prev && prev.kind === 'turn' && prev.checkpoint.turnId === cp.turnId
          ? { ...prev, previewError: msg, previewBlocked: blocked }
          : prev,
      );
    } finally {
      if (rewindPreviewSeqRef.current === reqSeq && sessionKeyRef.current === reqKey) {
        setRewindPreviewLoading(false);
      }
    }
  };

  const openHunkRewindPreview = async (hunk: DiffHunk) => {
    if (!selectedPath) return;
    if (!canRewindAction) {
      notify(caps.isReadOnly ? t('diff.readonlyRewind') : t('changes.gitHighRiskLocked'));
      return;
    }
    const reqKey = sessionKey;
    const reqSeq = ++rewindPreviewSeqRef.current;
    const range = hunkToRemoteHunkRange(diffRows, hunk);
    const reviewedSnapshot = fileReview?.available ? fileReview : null;
    const targetPath = reviewedSnapshot?.path || selectedPath;
    const target: Extract<RewindTarget, { kind: 'hunk' }> = {
      kind: 'hunk',
      scope: reviewScope,
      path: targetPath,
      base_ref: reviewedSnapshot?.baseRef ?? '',
      expected_hash: reviewedSnapshot?.currentHash ?? '',
      hunk: range,
    };

    setRewindError(null);
    setRewindPreviewLoading(true);
    setRewindConfirm({
      kind: 'hunk',
      path: targetPath,
      hunkIndex: hunk.index,
      startLine: hunk.firstLine ?? range.new_start,
      oldCount: range.old_count,
      newCount: range.new_count,
      target,
      previewError: null,
      previewBlocked: !reviewedSnapshot,
    });
    try {
      const res = await remoteRpc.acpPreviewRewind(sessionId, target, hostId);
      if (rewindPreviewSeqRef.current !== reqSeq || sessionKeyRef.current !== reqKey) return;

      if (isReviewFileDiffPayload(res)) {
        if (!res.available) {
          setRewindConfirm((prev) =>
            prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
              ? {
                  ...prev,
                  previewError: t('diff.unavailable', { reason: res.reason || 'unavailable' }),
                  previewBlocked: true,
                }
              : prev,
          );
          return;
        }

        if (reviewedSnapshot) {
          const baseChanged = Boolean(res.baseRef && res.baseRef !== reviewedSnapshot.baseRef);
          const fileChanged = Boolean(
            res.currentHash && res.currentHash !== reviewedSnapshot.currentHash,
          );
          if (baseChanged || fileChanged) {
            setRewindConfirm((prev) =>
              prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
                ? {
                    ...prev,
                    previewError: `${t('changes.commentStale')} (${
                      fileChanged ? 'file_changed' : 'base_changed'
                    })`,
                    previewBlocked: true,
                  }
                : prev,
            );
            return;
          }
          setRewindConfirm((prev) =>
            prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
              ? {
                  ...prev,
                  path: res.path || prev.path,
                  target: {
                    ...prev.target,
                    kind: 'hunk',
                    path: res.path || targetPath,
                    base_ref: res.baseRef || reviewedSnapshot.baseRef,
                    expected_hash: res.currentHash || reviewedSnapshot.currentHash,
                  },
                  previewError: null,
                  previewBlocked: false,
                }
              : prev,
          );
          return;
        }

        // Diff was rendered without an available review snapshot (e.g., worktree fallback):
        // only allow confirm if the preview returned authoritative OID/SHA-256 matching displayed texts.
        if (!res.baseRef || !res.currentHash) {
          setRewindConfirm((prev) =>
            prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
              ? {
                  ...prev,
                  previewError: t('diff.unavailable', { reason: res.reason || 'no_checkpoint' }),
                  previewBlocked: true,
                }
              : prev,
          );
          return;
        }
        const displayedBaseMatches =
          res.baseText === undefined || (res.baseText ?? null) === (fileTexts?.before ?? null);
        const displayedCurrentMatches =
          res.currentText === undefined || (res.currentText ?? '') === (fileTexts?.after ?? '');
        if (!displayedBaseMatches || !displayedCurrentMatches) {
          setRewindConfirm((prev) =>
            prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
              ? {
                  ...prev,
                  previewError: `${t('changes.commentStale')} (file_changed)`,
                  previewBlocked: true,
                }
              : prev,
          );
          return;
        }
        setRewindConfirm((prev) =>
          prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
            ? {
                ...prev,
                path: res.path || prev.path,
                target: {
                  ...prev.target,
                  kind: 'hunk',
                  path: res.path || targetPath,
                  base_ref: res.baseRef,
                  expected_hash: res.currentHash,
                },
                previewError: null,
                previewBlocked: false,
              }
            : prev,
        );
        return;
      }

      if (!reviewedSnapshot) {
        setRewindConfirm((prev) =>
          prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
            ? {
                ...prev,
                previewError: t('diff.unavailable', {
                  reason: fileReview?.reason || 'no_checkpoint',
                }),
                previewBlocked: true,
              }
            : prev,
        );
      } else {
        setRewindConfirm((prev) =>
          prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
            ? { ...prev, previewError: null, previewBlocked: false }
            : prev,
        );
      }
    } catch (err) {
      if (rewindPreviewSeqRef.current !== reqSeq || sessionKeyRef.current !== reqKey) return;
      const msg = formatPermissionError(err);
      setRewindConfirm((prev) =>
        prev && prev.kind === 'hunk' && prev.hunkIndex === hunk.index
          ? { ...prev, previewError: msg, previewBlocked: true }
          : prev,
      );
    } finally {
      if (rewindPreviewSeqRef.current === reqSeq && sessionKeyRef.current === reqKey) {
        setRewindPreviewLoading(false);
      }
    }
  };

  const openUndoConfirm = () => {
    if (!lastUndo) return;
    if (!canRewindAction) {
      notify(caps.isReadOnly ? t('diff.readonlyRewind') : t('changes.gitHighRiskLocked'));
      return;
    }
    setRewindError(null);
    setRewindConfirm({
      kind: 'undo',
      undoId: lastUndo.undoId,
      summary: lastUndo.summary,
    });
  };

  const executeRewindOrUndo = async () => {
    if (!rewindConfirm || rewindBusy) return;
    const reqKey = sessionKey;
    setRewindBusy(true);
    setRewindError(null);
    try {
      if (rewindConfirm.kind === 'undo') {
        const res = await remoteRpc.acpUndoRewind(sessionId, rewindConfirm.undoId, true, hostId);
        if (sessionKeyRef.current !== reqKey) return;
        if (res.status !== 'restored') {
          setRewindError(res.reason || res.status);
          return;
        }
        setLastUndo(null);
        setRewindConfirm(null);
        notify(
          res.paths.length > 0
            ? t('diff.undoneToast', { count: res.paths.length })
            : t('changes.rewindUndone'),
        );
        await Promise.all([
          loadFiles(),
          loadCheckpoints(),
          selectedPath ? loadFileDiff(selectedPath, reviewScope) : Promise.resolve(),
        ]);
        await onRewindComplete?.();
        return;
      }

      const outcome = await remoteRpc.acpRewindCheckpoint(
        sessionId,
        rewindConfirm.target,
        true,
        hostId,
      );
      if (sessionKeyRef.current !== reqKey) return;

      if ('status' in outcome) {
        if (outcome.status !== 'reverted') {
          setRewindError(outcome.reason || outcome.status);
          return;
        }
        if (outcome.undo_id) {
          setLastUndo({
            undoId: outcome.undo_id,
            summary: t('diff.hunkRevertedToast', { path: outcome.path }),
          });
        }
        notify(t('diff.hunkRevertedToast', { path: outcome.path }));
      } else {
        const affectedCount = outcome.restored.length + outcome.deleted.length;
        const summary = t('diff.revertedToast', {
          restored: outcome.restored.length,
          deleted: outcome.deleted.length,
        });
        if (outcome.undo_id) {
          setLastUndo({ undoId: outcome.undo_id, summary });
        }
        notify(affectedCount > 0 ? t('changes.rewindDone', { count: affectedCount }) : summary);
      }

      setRewindConfirm(null);
      await Promise.all([
        loadFiles(),
        loadCheckpoints(),
        selectedPath ? loadFileDiff(selectedPath, reviewScope) : Promise.resolve(),
      ]);
      await onRewindComplete?.();
    } catch (err) {
      if (sessionKeyRef.current !== reqKey) return;
      setRewindError(formatPermissionError(err));
    } finally {
      if (sessionKeyRef.current === reqKey) {
        setRewindBusy(false);
      }
    }
  };

  // --- Git Delivery handlers ---
  const canExecuteGitWrite = caps.canGitWrite && !gitStatus?.inProgressOp && !gitBusy;

  const handleGitStage = async (paths: string[] | null, unstage: boolean) => {
    if (!canExecuteGitWrite) {
      setGitError(caps.isReadOnly ? t('git.readonlyNotice') : t('changes.gitHighRiskLocked'));
      return;
    }
    const reqKey = sessionKey;
    setGitBusy(true);
    setGitError(null);
    try {
      const next = await remoteRpc.gitStage(sessionId, {
        paths,
        unstage,
        expectedRevision: gitStatus?.worktreeRevision ?? gitStatus?.indexRevision ?? null,
        hostId,
      });
      if (sessionKeyRef.current !== reqKey) return;
      setGitStatus(next);
      void loadFiles();
    } catch (err) {
      if (sessionKeyRef.current !== reqKey) return;
      setGitError(formatPermissionError(err));
    } finally {
      if (sessionKeyRef.current === reqKey) setGitBusy(false);
    }
  };

  const handleGitCommit = async () => {
    const title = commitTitle.trim();
    if (!title) return;
    if (!canExecuteGitWrite) {
      setGitError(caps.isReadOnly ? t('git.readonlyNotice') : t('changes.gitHighRiskLocked'));
      return;
    }
    const reqKey = sessionKey;
    setGitBusy(true);
    setGitError(null);
    try {
      const res = await remoteRpc.gitCommit(sessionId, {
        title,
        body: commitBody.trim() || null,
        stageAll: commitStageAll,
        expectedRevision: gitStatus?.indexRevision ?? gitStatus?.worktreeRevision ?? null,
        hostId,
      });
      if (sessionKeyRef.current !== reqKey) return;
      setGitStatus(res.status);
      setCommitTitle('');
      setCommitBody('');
      notify(t('git.commitSuccess', { oid: res.shortOid, title: res.title }));
      void loadFiles();
      await onRewindComplete?.();
    } catch (err) {
      if (sessionKeyRef.current !== reqKey) return;
      setGitError(formatPermissionError(err));
    } finally {
      if (sessionKeyRef.current === reqKey) setGitBusy(false);
    }
  };

  const handleGitPush = async () => {
    if (!canExecuteGitWrite) {
      setGitError(caps.isReadOnly ? t('git.readonlyNotice') : t('changes.gitHighRiskLocked'));
      return;
    }
    const reqKey = sessionKey;
    setGitBusy(true);
    setGitError(null);
    try {
      const res = await remoteRpc.gitPush(sessionId, {
        remote: gitStatus?.remoteName ?? null,
        setUpstream: pushSetUpstream,
        hostId,
      });
      if (sessionKeyRef.current !== reqKey) return;
      setGitStatus(res.status);
      notify(t('git.pushSuccess', { branch: res.branch, remote: res.remote }));
    } catch (err) {
      if (sessionKeyRef.current !== reqKey) return;
      setGitError(formatPermissionError(err));
    } finally {
      if (sessionKeyRef.current === reqKey) setGitBusy(false);
    }
  };

  const handleGitMergeWorktree = async (keepConflicts = false) => {
    if (!canExecuteGitWrite) {
      setGitError(caps.isReadOnly ? t('git.readonlyNotice') : t('changes.gitHighRiskLocked'));
      return;
    }
    const reqKey = sessionKey;
    setGitBusy(true);
    setGitError(null);
    setMergeOutcome(null);
    try {
      const res = await remoteRpc.gitMergeWorktree(sessionId, {
        mode: mergeMode,
        targetBranch: mergeTargetBranch.trim() || gitStatus?.defaultBaseBranch || null,
        keepConflicts,
        hostId,
      });
      if (sessionKeyRef.current !== reqKey) return;
      setMergeOutcome(res);
      setGitStatus(res.status);
      if (res.outcome === 'merged' || res.outcome === 'rebased') {
        notify(t('git.mergeSuccess', { message: res.message }));
        void loadFiles();
      } else if (res.outcome === 'conflictKept' && res.agentHandoffPrompt) {
        if (onInsertReviewDraft) onInsertReviewDraft(res.agentHandoffPrompt);
        notify(t('git.conflictHandedOff'));
      }
    } catch (err) {
      if (sessionKeyRef.current !== reqKey) return;
      setGitError(formatPermissionError(err));
    } finally {
      if (sessionKeyRef.current === reqKey) setGitBusy(false);
    }
  };

  const handleGitCreatePr = async () => {
    const title = prTitle.trim();
    if (!title) return;
    if (!canExecuteGitWrite) {
      setGitError(caps.isReadOnly ? t('git.readonlyNotice') : t('changes.gitHighRiskLocked'));
      return;
    }
    const reqKey = sessionKey;
    setGitBusy(true);
    setGitError(null);
    try {
      const res = await remoteRpc.gitCreatePr(sessionId, {
        title,
        body: prBody.trim() || null,
        baseBranch: prBaseBranch.trim() || gitStatus?.defaultBaseBranch || null,
        draft: prDraft,
        hostId,
      });
      if (sessionKeyRef.current !== reqKey) return;
      setPrResult(res);
      if (res.created) {
        setPrTitle('');
        setPrBody('');
        notify(t('git.prCreated', { url: res.prUrl || res.fallbackWebUrl || res.branch }));
      }
    } catch (err) {
      if (sessionKeyRef.current !== reqKey) return;
      setGitError(formatPermissionError(err));
    } finally {
      if (sessionKeyRef.current === reqKey) setGitBusy(false);
    }
  };

  const renderScopeBar = () => (
    <div className={styles.scopeBar} role="group" aria-label={t('changes.tabFiles')}>
      {DIFF_REVIEW_SCOPES.map((sc) => {
        const labelKey =
          sc === 'turn'
            ? 'changes.scopeTurn'
            : sc === 'all'
              ? 'changes.scopeAll'
              : 'changes.scopeWorktree';
        const active = reviewScope === sc;
        return (
          <button
            key={sc}
            type="button"
            aria-pressed={active}
            className={`${styles.scopeChip} ${active ? styles.scopeChipActive : ''}`}
            onClick={() => setReviewScope(sc)}
            data-testid={`changes-scope-${sc}`}
          >
            {t(labelKey)}
          </button>
        );
      })}
    </div>
  );

  const renderUndoBanner = () =>
    lastUndo ? (
      <div className={styles.undoBanner} role="status" data-testid="changes-undo-banner">
        <span className={styles.undoText}>
          <strong>{t('diff.undoTitle')}</strong> · {lastUndo.summary}
        </span>
        <button
          type="button"
          className={styles.undoBtn}
          disabled={!canRewindAction}
          onClick={openUndoConfirm}
          data-testid="changes-undo-rewind-btn"
        >
          {t('changes.rewindUndo')}
        </button>
      </div>
    ) : null;

  const renderPendingCommentsBar = (testId: string) =>
    sendableComments.length > 0 || staleCommentsCount > 0 ? (
      <div className={styles.commentSummaryBar} data-testid="changes-comments-summary-bar">
        <div className={styles.commentSummaryMeta}>
          <IconMessage size={14} />
          <span>{t('changes.pendingComments', { count: sendableComments.length })}</span>
          {staleCommentsCount > 0 && (
            <span className={styles.stalePill} data-testid="changes-stale-count-pill">
              {t('changes.commentStale')} ({staleCommentsCount})
            </span>
          )}
        </div>
        <button
          type="button"
          className={styles.draftInsertBtn}
          disabled={sendableComments.length === 0}
          onClick={handleInsertCommentsToDraft}
          data-testid={testId}
        >
          {t('changes.addToDraft', { count: sendableComments.length })}
        </button>
      </div>
    ) : null;

  const renderRewindConfirmSheet = () => (
    <BottomSheet
      open={Boolean(rewindConfirm)}
      onClose={() => {
        if (!rewindBusy) {
          ++rewindPreviewSeqRef.current;
          setRewindConfirm(null);
        }
      }}
      title={
        rewindConfirm?.kind === 'undo'
          ? t('diff.confirmUndoTitle')
          : t('changes.rewindConfirmTitle')
      }
      testId="changes-rewind-confirm-sheet"
    >
      {rewindConfirm && (
        <div className={styles.confirmStack}>
          {rewindPreviewLoading ? (
            <div className={styles.stateBox}>{t('common.loading')}</div>
          ) : rewindConfirm.kind === 'undo' ? (
            <div className={styles.confirmDesc}>{rewindConfirm.summary}</div>
          ) : rewindConfirm.kind === 'hunk' ? (
            <>
              <div className={styles.confirmDesc}>
                {t('diff.confirmHunkDesc', {
                  path: rewindConfirm.path,
                  start: rewindConfirm.startLine,
                  oldCount: rewindConfirm.oldCount,
                  newCount: rewindConfirm.newCount,
                })}
              </div>
              {rewindConfirm.previewError && (
                <div className={styles.warnBox} role="alert">
                  {rewindConfirm.previewError}
                </div>
              )}
            </>
          ) : (
            <>
              <div className={styles.confirmDesc}>
                {t('diff.confirmDesc', {
                  count:
                    rewindConfirm.preview?.files.length ??
                    rewindConfirm.checkpoint.changedFiles,
                })}
              </div>
              {rewindConfirm.preview?.hasExternalConflicts && (
                <div className={styles.warnBox} role="alert">
                  <IconAlertTriangle size={15} />
                  <span>
                    {t('diff.confirmConflict', {
                      count: rewindConfirm.preview.files.filter((f) => f.externalModified).length,
                    })}
                  </span>
                </div>
              )}
              {rewindConfirm.preview && rewindConfirm.preview.files.length > 0 && (
                <div className={styles.previewFileList} data-testid="changes-rewind-preview-files">
                  {rewindConfirm.preview.files.map((item) => (
                    <div key={item.path} className={styles.previewFileRow}>
                      <span
                        className={`${styles.actionTag} ${
                          item.action === 'delete' ? styles.actionTagDel : styles.actionTagRestore
                        }`}
                      >
                        {item.action === 'delete'
                          ? t('diff.action.delete')
                          : t('diff.action.restore')}
                      </span>
                      <span className={styles.previewFilePath}>{item.path}</span>
                    </div>
                  ))}
                </div>
              )}
              {rewindConfirm.previewError && (
                <div className={styles.warnBox} role="alert">
                  {rewindConfirm.previewError}
                </div>
              )}
            </>
          )}

          {rewindError && (
            <div className={styles.errorBanner} role="alert" data-testid="changes-rewind-error">
              {rewindError}
            </div>
          )}

          <div className={styles.confirmActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={rewindBusy}
              onClick={() => {
                ++rewindPreviewSeqRef.current;
                setRewindConfirm(null);
              }}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={
                rewindBusy ||
                rewindPreviewLoading ||
                (rewindConfirm.kind !== 'undo' && Boolean(rewindConfirm.previewBlocked))
              }
              onClick={() => void executeRewindOrUndo()}
              data-testid="changes-rewind-confirm-btn"
            >
              {rewindBusy
                ? t('common.loading')
                : rewindConfirm.kind === 'undo'
                  ? t('diff.confirmUndoExecute')
                  : t('changes.rewindConfirmAction')}
            </button>
          </div>
        </div>
      )}
    </BottomSheet>
  );

  // Step 2: File Unified Diff View with Scopes, Hunk Nav, Line Comments & Hunk Rewind
  if (activeTab === 'files' && selectedPath) {
    const label =
      pathDisplayMap.get(selectedPath)?.label ?? selectedPath.split('/').pop() ?? selectedPath;
    const scopeUnavailable =
      reviewScope === 'turn' && Boolean(fileReview && !fileReview.available);

    return (
      <div className={styles.page} data-testid="changes-diff-view">
        <header className={styles.header}>
          <button
            type="button"
            className={styles.backBtn}
            onClick={() => setSelectedPath(null)}
            aria-label={t('common.back')}
            data-testid="changes-diff-back-btn"
          >
            <IconChevronLeft size={22} />
          </button>
          <div className={styles.headerTitleWrap}>
            <div className={styles.headerTitle}>{label}</div>
            <div className={styles.headerSub}>{selectedPath}</div>
          </div>
          {embedded && onToggleExpandWide && (
            <button
              type="button"
              className={styles.iconBtn}
              onClick={onToggleExpandWide}
              aria-label={expandedWide ? t('layout.collapseDiff') : t('layout.expandDiff')}
              data-testid="changes-expand-wide-btn"
            >
              <IconPanelRight size={18} />
            </button>
          )}
          <button
            type="button"
            className={styles.toggleBtn}
            onClick={() => setWrapLines((w) => !w)}
            data-testid="changes-wrap-toggle"
          >
            {wrapLines ? t('changes.wrap') : t('changes.scroll')}
          </button>
        </header>

        <div className={styles.diffToolbar}>
          {renderScopeBar()}
          {hunks.length > 0 && (
            <div className={styles.hunkNav} data-testid="changes-hunk-nav">
              <button
                type="button"
                className={styles.navBtn}
                onClick={() => jumpToHunk(-1)}
                aria-label={t('changes.prevHunk')}
                data-testid="changes-prev-hunk-btn"
              >
                <IconChevronUp size={15} />
                <span>{t('changes.prevHunk')}</span>
              </button>
              <span className={styles.hunkCounter} data-testid="changes-hunk-counter">
                {t('changes.hunkIndex', {
                  current: Math.min(activeHunkIndex + 1, hunks.length),
                  total: hunks.length,
                })}
              </span>
              <button
                type="button"
                className={styles.navBtn}
                onClick={() => jumpToHunk(1)}
                aria-label={t('changes.nextHunk')}
                data-testid="changes-next-hunk-btn"
              >
                <span>{t('changes.nextHunk')}</span>
                <IconChevronDown size={15} />
              </button>
            </div>
          )}
        </div>

        {renderUndoBanner()}
        {renderPendingCommentsBar('changes-diff-add-draft-btn')}
        {inlineNotice && (
          <div className={styles.noticeStrip} role="status">
            {inlineNotice}
          </div>
        )}

        <main
          className={styles.diffBody}
          data-swipe-back-ignore={!wrapLines ? 'true' : undefined}
        >
          {staleFileComments.length > 0 && (
            <div className={styles.staleBanner} data-testid="changes-stale-comments-banner">
              <div className={styles.staleBannerTitle}>
                <IconAlertTriangle size={14} />
                <span>{t('diff.stale')}</span>
              </div>
              {staleFileComments.map((c) => (
                <div
                  key={c.id}
                  className={styles.commentCard}
                  data-testid={`changes-comment-card-${c.id}`}
                >
                  <div className={styles.commentCardHead}>
                    <span className={styles.stalePill}>{t('changes.commentStale')}</span>
                    <span className={styles.commentLineMeta}>L{c.line}</span>
                    <button
                      type="button"
                      className={styles.commentIconAction}
                      onClick={() => removeDiffComment(commentKey, c.id)}
                      aria-label={t('changes.deleteComment')}
                      data-testid={`changes-comment-delete-${c.id}`}
                    >
                      <IconTrash size={14} />
                    </button>
                  </div>
                  {c.codeExcerpt && <code className={styles.commentExcerpt}>{c.codeExcerpt}</code>}
                  <div className={styles.commentBody}>{c.body}</div>
                </div>
              ))}
            </div>
          )}

          {fileLoading ? (
            <div className={styles.stateBox}>{t('common.loading')}</div>
          ) : fileError ? (
            <div className={styles.stateBox}>
              <div className={styles.errorTitle}>{t('changes.fileLoadFailed')}</div>
              <div className={styles.errorDetail}>{fileError}</div>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={() => void loadFileDiff(selectedPath, reviewScope)}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : scopeUnavailable ? (
            <div className={styles.stateBox} data-testid="changes-scope-unavailable">
              <div className={styles.emptyTitle}>{t('changes.scopeUnavailable')}</div>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={() => setReviewScope('worktree')}
              >
                {t('changes.scopeWorktree')}
              </button>
            </div>
          ) : fileDiff?.isBinary ? (
            <div className={styles.stateBox}>{t('changes.binary')}</div>
          ) : (
            <>
              {fileDiff?.truncated && (
                <div className={styles.noticeStrip}>{t('changes.truncated')}</div>
              )}
              <div
                className={`${styles.diffList} ${wrapLines ? styles.diffWrap : styles.diffScroll}`}
              >
                {diffRows.map((row, idx) => {
                  if (row.kind === 'skip') {
                    return (
                      <div key={`skip-${idx}`} className={styles.hunkRow}>
                        ··· {row.count} lines hidden ···
                      </div>
                    );
                  }

                  const hunkStart = hunkStartMap.get(idx);
                  const toneClass =
                    row.kind === 'insert'
                      ? styles.rowAdd
                      : row.kind === 'delete'
                        ? styles.rowDel
                        : styles.rowCtx;
                  const sign = row.kind === 'insert' ? '+' : row.kind === 'delete' ? '-' : ' ';
                  const side: 'old' | 'new' = row.kind === 'delete' ? 'old' : 'new';
                  const lineNum = side === 'old' ? row.oldLine : row.newLine ?? row.oldLine;
                  const lineComments = lineNum ? commentsByLineKey.get(`${side}:${lineNum}`) : undefined;
                  const isDraftHere = draftComment?.rowIndex === idx;

                  return (
                    <Fragment key={idx}>
                      {hunkStart && (
                        <div
                          ref={(node) => {
                            if (node) hunkRefs.current.set(hunkStart.index, node);
                            else hunkRefs.current.delete(hunkStart.index);
                          }}
                          className={`${styles.hunkHeader} ${
                            activeHunkIndex === hunkStart.index ? styles.hunkHeaderActive : ''
                          }`}
                          data-testid={`changes-hunk-bar-${hunkStart.index}`}
                        >
                          <span className={styles.hunkLabel}>
                            #{hunkStart.index + 1}
                            {hunkStart.firstLine != null ? ` · L${hunkStart.firstLine}` : ''}
                            {' · '}
                            <span className={styles.statAdd}>+{hunkStart.added}</span>{' '}
                            <span className={styles.statDel}>-{hunkStart.removed}</span>
                          </span>
                          <button
                            type="button"
                            className={styles.hunkRewindBtn}
                            disabled={!canRewindAction}
                            onClick={() => void openHunkRewindPreview(hunkStart)}
                            data-testid={`changes-revert-hunk-${hunkStart.index}`}
                          >
                            {t('changes.revertHunk')}
                          </button>
                        </div>
                      )}

                      <div
                        className={`${styles.diffRow} ${toneClass}`}
                        data-testid={`changes-diff-row-${idx}`}
                      >
                        <button
                          type="button"
                          className={styles.lineCommentTrigger}
                          onClick={() => openLineCommentEditor(idx, row)}
                          aria-label={t('diff.comment.addOnLine', { line: lineNum ?? idx + 1 })}
                          data-testid={`changes-line-comment-btn-${idx}`}
                        >
                          <span className={styles.lineNum}>{lineNum ?? ''}</span>
                          <span className={styles.commentPlus} aria-hidden="true">
                            +
                          </span>
                        </button>
                        <span className={styles.lineSign}>{sign}</span>
                        <span
                          className={styles.lineCode}
                          onClick={() => openLineCommentEditor(idx, row)}
                        >
                          {renderDiffLineContent(row)}
                        </span>
                      </div>

                      {lineComments && lineComments.length > 0 && (
                        <div className={styles.inlineCommentsWrap}>
                          {lineComments.map((comment) => {
                            const isEditing = editingCommentId === comment.id;
                            return (
                              <div
                                key={comment.id}
                                className={styles.commentCard}
                                data-testid={`changes-comment-card-${comment.id}`}
                              >
                                <div className={styles.commentCardHead}>
                                  <span className={styles.commentLineMeta}>
                                    L{comment.line}
                                  </span>
                                  {comment.delivery && (
                                    <span className={styles.commentStatusPill}>
                                      {reviewStatus(comment.delivery, locale === 'zh')}
                                    </span>
                                  )}
                                  <div className={styles.commentCardActions}>
                                    <button
                                      type="button"
                                      className={styles.commentIconAction}
                                      onClick={() => {
                                        setEditingCommentId(comment.id);
                                        setEditingCommentBody(comment.body);
                                      }}
                                      aria-label={t('changes.editComment')}
                                      data-testid={`changes-comment-edit-${comment.id}`}
                                    >
                                      <IconEdit size={13} />
                                    </button>
                                    <button
                                      type="button"
                                      className={styles.commentIconAction}
                                      onClick={() => removeDiffComment(commentKey, comment.id)}
                                      aria-label={t('changes.deleteComment')}
                                      data-testid={`changes-comment-delete-${comment.id}`}
                                    >
                                      <IconTrash size={13} />
                                    </button>
                                  </div>
                                </div>
                                {isEditing ? (
                                  <div className={styles.commentEditorBox}>
                                    <textarea
                                      className={styles.commentTextarea}
                                      rows={2}
                                      value={editingCommentBody}
                                      onChange={(e) => setEditingCommentBody(e.target.value)}
                                      data-testid="changes-comment-edit-input"
                                    />
                                    <div className={styles.commentEditorBtns}>
                                      <button
                                        type="button"
                                        className={styles.secondaryBtnSmall}
                                        onClick={() => setEditingCommentId(null)}
                                      >
                                        {t('common.cancel')}
                                      </button>
                                      <button
                                        type="button"
                                        className={styles.primaryBtnSmall}
                                        disabled={!editingCommentBody.trim()}
                                        onClick={() => handleSaveEditedComment(comment.id)}
                                        data-testid="changes-comment-edit-save-btn"
                                      >
                                        {t('changes.commentSave')}
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <div className={styles.commentBody}>{comment.body}</div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {isDraftHere && draftComment && (
                        <div
                          className={styles.inlineCommentsWrap}
                          data-testid="changes-comment-editor"
                        >
                          <div className={styles.commentEditorBox}>
                            <div className={styles.commentLineMeta}>
                              {t('diff.comment.addOnLine', { line: draftComment.line })}
                            </div>
                            <textarea
                              className={styles.commentTextarea}
                              rows={3}
                              value={draftComment.body}
                              onChange={(e) =>
                                setDraftComment((prev) =>
                                  prev ? { ...prev, body: e.target.value } : null,
                                )
                              }
                              placeholder={t('changes.commentPlaceholder')}
                              data-testid="changes-comment-input"
                            />
                            <div className={styles.commentEditorBtns}>
                              <button
                                type="button"
                                className={styles.secondaryBtnSmall}
                                onClick={() => setDraftComment(null)}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className={styles.primaryBtnSmall}
                                disabled={!draftComment.body.trim()}
                                onClick={handleSaveNewComment}
                                data-testid="changes-comment-save-btn"
                              >
                                {t('changes.commentSave')}
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </Fragment>
                  );
                })}
              </div>
            </>
          )}
        </main>

        {renderRewindConfirmSheet()}
      </div>
    );
  }

  // Step 1: Files + Checkpoints OR Controlled Git Delivery View
  const prHref = isSafeExternalUrl(prResult?.prUrl ?? prResult?.fallbackWebUrl);

  return (
    <div className={styles.page} data-testid="changes-files-view">
      <header className={styles.header}>
        <button
          type="button"
          className={styles.backBtn}
          onClick={onBack}
          aria-label={t('common.back')}
          data-testid="changes-back-btn"
        >
          <IconChevronLeft size={22} />
        </button>
        <div className={styles.headerTitleWrap}>
          <div className={styles.headerTitle}>{t('changes.title')}</div>
          {files.length > 0 && (
            <div className={styles.headerSub}>
              {t('changes.fileCount', { count: files.length })}
              {changes?.branch ? ` · ${changes.branch}` : ''}
            </div>
          )}
        </div>
        {embedded && onToggleExpandWide && (
          <button
            type="button"
            className={styles.iconBtn}
            onClick={onToggleExpandWide}
            aria-label={expandedWide ? t('layout.collapseDiff') : t('layout.expandDiff')}
            data-testid="changes-expand-wide-btn"
          >
            <IconPanelRight size={18} />
          </button>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          onClick={() => {
            if (activeTab === 'git') void loadGitStatus();
            else {
              void loadFiles();
              void loadCheckpoints();
            }
          }}
          aria-label={t('common.refresh')}
          data-testid="changes-refresh-btn"
        >
          <IconRefresh size={18} />
        </button>
      </header>

      <div className={styles.topTabBar} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'files'}
          className={`${styles.topTabBtn} ${activeTab === 'files' ? styles.topTabBtnActive : ''}`}
          onClick={() => setActiveTab('files')}
          data-testid="changes-tab-files"
        >
          {t('changes.tabFiles')}
          {files.length > 0 && <span className={styles.tabCount}>{files.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'git'}
          className={`${styles.topTabBtn} ${activeTab === 'git' ? styles.topTabBtnActive : ''}`}
          onClick={() => setActiveTab('git')}
          data-testid="changes-tab-git"
        >
          <IconBranch size={14} />
          <span>{t('changes.tabGit')}</span>
        </button>
      </div>

      {renderUndoBanner()}
      {activeTab === 'files' && renderPendingCommentsBar('changes-add-draft-btn')}
      {inlineNotice && (
        <div className={styles.noticeStrip} role="status">
          {inlineNotice}
        </div>
      )}

      {activeTab === 'files' ? (
        <main className={styles.listBody}>
          <div className={styles.sectionBar}>{renderScopeBar()}</div>

          {loading ? (
            <div className={styles.stateBox}>{t('common.loading')}</div>
          ) : error ? (
            <div className={styles.stateBox} data-testid="changes-error">
              <div className={styles.errorTitle}>{t('changes.loadFailed')}</div>
              <div className={styles.errorDetail}>{error}</div>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={() => void loadFiles()}
                data-testid="changes-retry-btn"
              >
                {t('common.retry')}
              </button>
            </div>
          ) : files.length === 0 ? (
            <div className={styles.stateBox} data-testid="changes-empty">
              <div className={styles.emptyTitle}>{t('changes.empty')}</div>
              <div className={styles.emptyHint}>{t('changes.emptyHint')}</div>
            </div>
          ) : (
            <div className={styles.fileCard} data-testid="changes-file-list">
              {files.map((file) => {
                const info = pathDisplayMap.get(file.path);
                const letter = statusLetter(file.status);
                const normPath = normalizeReviewPath(file.path, directory);
                const noteCount = commentCountsByPath.get(normPath) ?? 0;
                const hasStale = stalePathsSet.has(normPath);

                return (
                  <button
                    key={file.path}
                    type="button"
                    className={styles.fileRow}
                    onClick={() => setSelectedPath(file.path)}
                    data-testid={`changes-file-${file.path}`}
                  >
                    <span
                      className={`${styles.letter} ${
                        letter === 'A'
                          ? styles.letterAdd
                          : letter === 'D'
                            ? styles.letterDel
                            : styles.letterMod
                      }`}
                    >
                      {letter}
                    </span>
                    <span className={styles.fileMeta}>
                      <span className={styles.fileName}>{info?.label ?? file.path}</span>
                      <span className={styles.filePath}>{file.path}</span>
                    </span>
                    {noteCount > 0 && (
                      <span
                        className={`${styles.commentBadge} ${
                          hasStale ? styles.commentBadgeStale : ''
                        }`}
                      >
                        {noteCount}
                      </span>
                    )}
                    <span className={styles.stats}>
                      {(file.additions ?? 0) > 0 && (
                        <span className={styles.statAdd}>+{file.additions}</span>
                      )}
                      {(file.deletions ?? 0) > 0 && (
                        <span className={styles.statDel}>-{file.deletions}</span>
                      )}
                    </span>
                    <IconChevronRight size={16} className={styles.chevron} />
                  </button>
                );
              })}
            </div>
          )}

          {/* Turn Checkpoints Section */}
          <section className={styles.sectionBlock} data-testid="changes-checkpoints-section">
            <div className={styles.sectionHeaderRow}>
              <h3 className={styles.sectionTitle}>{t('changes.checkpoints')}</h3>
              {!canRewindAction && (
                <span className={styles.lockHint}>
                  {caps.isReadOnly ? t('perm.readonly') : t('transport.offline')}
                </span>
              )}
            </div>
            {checkpointsLoading ? (
              <div className={styles.mutedCard}>{t('common.loading')}</div>
            ) : !checkpoints?.available || checkpoints.items.length === 0 ? (
              <div className={styles.mutedCard}>{t('changes.checkpointsEmpty')}</div>
            ) : (
              <div className={styles.fileCard}>
                {checkpoints.items.map((cp) => (
                  <div
                    key={cp.turnId}
                    className={styles.checkpointRow}
                    data-testid={`changes-checkpoint-${cp.turnId}`}
                  >
                    <div className={styles.checkpointMeta}>
                      <div className={styles.checkpointPrompt}>
                        {cp.promptPreview || cp.turnId}
                      </div>
                      <div className={styles.checkpointSub}>
                        {t('changes.fileCount', { count: cp.changedFiles })}
                        {cp.createdAtMs ? ` · ${formatCheckpointTime(cp.createdAtMs, locale)}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={styles.secondaryBtnSmall}
                      disabled={!canRewindAction}
                      onClick={() => void openCheckpointRewindPreview(cp)}
                      data-testid={`changes-checkpoint-preview-${cp.turnId}`}
                    >
                      {t('changes.rewindPreview')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </main>
      ) : (
        /* Controlled Git Delivery View */
        <main className={styles.listBody} data-testid="changes-git-view">
          {(caps.isReadOnly || !caps.canGitWrite) && (
            <div
              className={styles.warnBox}
              role="status"
              data-testid="changes-git-permission-banner"
            >
              <IconAlertTriangle size={15} />
              <span>
                {caps.isReadOnly ? t('git.readonlyNotice') : t('changes.gitHighRiskLocked')}
              </span>
            </div>
          )}

          {gitError && (
            <div className={styles.errorBanner} role="alert" data-testid="changes-git-error">
              <div className={styles.errorBannerText}>{gitError}</div>
              <button
                type="button"
                className={styles.secondaryBtnSmall}
                onClick={() => void loadGitStatus()}
              >
                {t('common.refresh')}
              </button>
            </div>
          )}

          {gitLoading && !gitStatus ? (
            <div className={styles.stateBox}>{t('common.loading')}</div>
          ) : !gitStatus ? (
            <div className={styles.stateBox}>
              <div className={styles.emptyTitle}>{t('changes.loadFailed')}</div>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={() => void loadGitStatus()}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : !gitStatus.available ? (
            <div className={styles.stateBox}>
              <div className={styles.emptyTitle}>
                {t('diff.unavailable', { reason: gitStatus.reason || 'unavailable' })}
              </div>
            </div>
          ) : (
            <div className={styles.gitStack}>
              {/* Branch summary card */}
              <section className={styles.card}>
                <div className={styles.gitBranchRow}>
                  <IconBranch size={16} />
                  <span className={styles.gitBranchName}>
                    {gitStatus.detachedHead
                      ? t('git.detached')
                      : gitStatus.branch || gitStatus.headOid?.slice(0, 7) || 'HEAD'}
                  </span>
                  <span className={styles.gitAheadBehind}>
                    {t('git.aheadBehind', { ahead: gitStatus.ahead, behind: gitStatus.behind })}
                  </span>
                </div>
                {gitStatus.upstream && (
                  <div className={styles.gitMetaLine}>{gitStatus.upstream}</div>
                )}
                {gitStatus.inProgressOp && (
                  <div className={styles.warnBox}>
                    {t('git.inProgressWarning', { op: gitStatus.inProgressOp })}
                  </div>
                )}
              </section>

              {/* Staging section */}
              <section className={styles.card} data-testid="changes-git-stage-section">
                <div className={styles.cardHeaderRow}>
                  <span className={styles.cardTitle}>
                    {t('git.stagedCount', { count: gitStatus.stagedFiles.length })} ·{' '}
                    {t('git.unstagedCount', {
                      count: gitStatus.unstagedFiles.length + gitStatus.untrackedFiles.length,
                    })}
                  </span>
                  <div className={styles.inlineBtnGroup}>
                    <button
                      type="button"
                      className={styles.secondaryBtnSmall}
                      disabled={
                        !canExecuteGitWrite ||
                        gitStatus.unstagedFiles.length + gitStatus.untrackedFiles.length === 0
                      }
                      onClick={() => void handleGitStage(null, false)}
                      data-testid="changes-git-stage-all"
                    >
                      {t('changes.gitStageAll')}
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryBtnSmall}
                      disabled={!canExecuteGitWrite || gitStatus.stagedFiles.length === 0}
                      onClick={() => void handleGitStage(null, true)}
                      data-testid="changes-git-unstage-all"
                    >
                      {t('changes.gitUnstageAll')}
                    </button>
                  </div>
                </div>

                {gitStatus.stagedFiles.map((f) => (
                  <div key={`staged-${f.path}`} className={styles.gitFileRow}>
                    <span className={`${styles.letter} ${styles.letterAdd}`}>S</span>
                    <span className={styles.gitFilePath}>{f.path}</span>
                    <button
                      type="button"
                      className={styles.secondaryBtnSmall}
                      disabled={!canExecuteGitWrite}
                      onClick={() => void handleGitStage([f.path], true)}
                      data-testid={`changes-git-unstage-${f.path}`}
                    >
                      {t('changes.gitUnstageFile')}
                    </button>
                  </div>
                ))}

                {[...gitStatus.unstagedFiles, ...gitStatus.untrackedFiles].map((f) => (
                  <div key={`unstaged-${f.path}`} className={styles.gitFileRow}>
                    <span className={`${styles.letter} ${styles.letterMod}`}>
                      {statusLetter(f.code)}
                    </span>
                    <span className={styles.gitFilePath}>{f.path}</span>
                    <button
                      type="button"
                      className={styles.secondaryBtnSmall}
                      disabled={!canExecuteGitWrite}
                      onClick={() => void handleGitStage([f.path], false)}
                      data-testid={`changes-git-stage-${f.path}`}
                    >
                      {t('changes.gitStageFile')}
                    </button>
                  </div>
                ))}
              </section>

              {/* Commit section */}
              <section className={styles.card} data-testid="changes-git-commit-section">
                <h3 className={styles.cardTitle}>{t('git.commitSection')}</h3>
                <input
                  type="text"
                  className={styles.textInput}
                  value={commitTitle}
                  onChange={(e) => setCommitTitle(e.target.value)}
                  placeholder={t('changes.gitCommitTitle')}
                  data-testid="changes-git-commit-title"
                />
                <textarea
                  className={styles.textArea}
                  rows={2}
                  value={commitBody}
                  onChange={(e) => setCommitBody(e.target.value)}
                  placeholder={t('changes.gitCommitBody')}
                  data-testid="changes-git-commit-body"
                />
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={commitStageAll}
                    onChange={(e) => setCommitStageAll(e.target.checked)}
                    data-testid="changes-git-commit-stage-all"
                  />
                  <span>{t('git.commitStageAll')}</span>
                </label>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={!canExecuteGitWrite || !commitTitle.trim()}
                  onClick={() => void handleGitCommit()}
                  data-testid="changes-git-commit-btn"
                >
                  {t('changes.gitCommitBtn')}
                </button>
              </section>

              {/* Push section */}
              <section className={styles.card} data-testid="changes-git-push-section">
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={pushSetUpstream}
                    onChange={(e) => setPushSetUpstream(e.target.checked)}
                    data-testid="changes-git-push-upstream"
                  />
                  <span>{t('changes.gitSetUpstream')}</span>
                </label>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={!canExecuteGitWrite}
                  onClick={() => void handleGitPush()}
                  data-testid="changes-git-push-btn"
                >
                  {t('changes.gitPushBtn')}
                </button>
              </section>

              {/* Linked Worktree Merge section */}
              {gitStatus.isLinkedWorktree && (
                <section className={styles.card} data-testid="changes-git-merge-section">
                  <h3 className={styles.cardTitle}>{t('git.mergeSection')}</h3>
                  <div className={styles.chipRow}>
                    {(['merge', 'squash', 'rebase'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={mergeMode === mode}
                        className={`${styles.scopeChip} ${
                          mergeMode === mode ? styles.scopeChipActive : ''
                        }`}
                        onClick={() => setMergeMode(mode)}
                        data-testid={`changes-git-merge-mode-${mode}`}
                      >
                        {t(`git.mergeMode.${mode}`)}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    className={styles.textInput}
                    value={mergeTargetBranch}
                    onChange={(e) => setMergeTargetBranch(e.target.value)}
                    placeholder={t('git.mergeTargetPlaceholder', {
                      branch: gitStatus.defaultBaseBranch || 'main',
                    })}
                    data-testid="changes-git-merge-target"
                  />
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={!canExecuteGitWrite}
                    onClick={() => void handleGitMergeWorktree(false)}
                    data-testid="changes-git-merge-btn"
                  >
                    {t('changes.gitMergeWorktree')}
                  </button>
                  {mergeOutcome?.outcome === 'conflictAborted' && (
                    <div className={styles.warnBox}>
                      <div>
                        <div>{t('git.conflictAborted')}</div>
                        <div className={styles.gitMetaLine}>
                          {mergeOutcome.conflictedFiles.join(', ')}
                        </div>
                        <button
                          type="button"
                          className={styles.secondaryBtnSmall}
                          disabled={!canExecuteGitWrite}
                          onClick={() => void handleGitMergeWorktree(true)}
                        >
                          {t('git.keepConflictsHandoff')}
                        </button>
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* Create PR section */}
              <section className={styles.card} data-testid="changes-git-pr-section">
                <h3 className={styles.cardTitle}>{t('changes.gitCreatePr')}</h3>
                <input
                  type="text"
                  className={styles.textInput}
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder={t('changes.gitPrTitle')}
                  data-testid="changes-git-pr-title"
                />
                <textarea
                  className={styles.textArea}
                  rows={2}
                  value={prBody}
                  onChange={(e) => setPrBody(e.target.value)}
                  placeholder={t('changes.gitPrBody')}
                  data-testid="changes-git-pr-body"
                />
                <input
                  type="text"
                  className={styles.textInput}
                  value={prBaseBranch}
                  onChange={(e) => setPrBaseBranch(e.target.value)}
                  placeholder={t('changes.gitTargetBranch')}
                  data-testid="changes-git-pr-base"
                />
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={prDraft}
                    onChange={(e) => setPrDraft(e.target.checked)}
                    data-testid="changes-git-pr-draft"
                  />
                  <span>{t('changes.gitPrDraft')}</span>
                </label>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={!canExecuteGitWrite || !prTitle.trim()}
                  onClick={() => void handleGitCreatePr()}
                  data-testid="changes-git-pr-btn"
                >
                  {t('changes.gitCreatePr')}
                </button>
                {prResult && (
                  <div className={styles.prResultBox} data-testid="changes-git-pr-result">
                    <div>{prResult.message}</div>
                    {prHref && (
                      <a
                        href={prHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.prLink}
                        data-testid="changes-git-pr-link"
                      >
                        {t('changes.gitPrOpenLink')}
                      </a>
                    )}
                  </div>
                )}
              </section>

              {/* Recent commits */}
              {gitStatus.recentCommits.length > 0 && (
                <section className={styles.card}>
                  <h3 className={styles.cardTitle}>
                    {t('git.recentCommits', { count: gitStatus.recentCommits.length })}
                  </h3>
                  {gitStatus.recentCommits.slice(0, 5).map((c) => (
                    <div key={c.oid} className={styles.commitRow}>
                      <code className={styles.commitOid}>{c.shortOid}</code>
                      <span className={styles.commitSubject}>{c.subject}</span>
                      <span className={styles.commitTime}>{c.relativeTime}</span>
                    </div>
                  ))}
                </section>
              )}
            </div>
          )}
        </main>
      )}

      {renderRewindConfirmSheet()}
    </div>
  );
}

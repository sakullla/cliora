import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { buildNumberedDiffRows, type NumberedDiffLineRow } from '@cliora/lib/textDiff';
import {
  diffHunkRanges,
  extractDiffHunks,
  type DiffHunk,
  type DiffHunkRange,
} from '@cliora/features/sessions/acp/diffHunksModel';
import {
  ACP_DIFF_COMMENTS_MAX,
  addDiffComment,
  clearDiffComments,
  commentsForPath,
  commentsToSend,
  countCommentsByPath,
  formatDiffReviewComments,
  reviewStatus,
  normalizeReviewPath,
  readDiffComments,
  remapDiffComments,
  removeDiffComment,
  subscribeDiffComments,
  updateDiffComment,
  type AcpDiffComment,
  type AcpDiffCommentLineKind,
  type AcpDiffCommentSide,
} from '@cliora/features/sessions/acp/diffCommentsModel';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  computeDiffLineNumberDigits,
  hunkToRemoteHunkRange,
  type CapabilitySet,
} from '../models/companionModels';
import { IconCheck, IconEdit, IconMessage, IconPlus, IconSend, IconTrash } from './Icons';
import { AcpGitDeliverySection } from './AcpGitDeliverySection';
import { MobileSheet } from './MobileSheet';
import type {
  AcpCheckpointList,
  AcpRevertPreview,
  AcpReviewFileDiff,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
  RewindTarget,
} from '../types/companion';

export type DiffFileJumpRequest = {
  path: string;
  nonce: number;
};

type AcpDiffRewindPanelProps = {
  commentKey?: string;
  commentHost?: string;
  sessionId: string;
  directory?: string | null;
  selectedFileRequest?: DiffFileJumpRequest | null;
  capabilities: CapabilitySet;
  canSubmitComments?: boolean;
  refreshToken: number;
  onSubmitReviewComments?: (markdown: string, commentIds: readonly string[]) => Promise<false | 'sent' | 'queued'>;
  onToast: (message: string) => void;
};

type ConfirmDialogState =
  | {
      kind: 'turn';
      turnId: string;
      preview: AcpRevertPreview;
    }
  | {
      kind: 'hunk';
      path: string;
      review: AcpReviewFileDiff;
      hunk: DiffHunk;
    }
  | {
      kind: 'undo';
      undoId: string;
    };

type CommentDraftTarget = {
  path: string;
  side: AcpDiffCommentSide;
  line: number;
  lineKind: AcpDiffCommentLineKind;
  codeExcerpt: string;
  rowKey: string;
};

function renderWordDiffCode(row: NumberedDiffLineRow) {
  if (row.pieces && row.pieces.length > 0) {
    return row.pieces.map((piece, idx) => {
      if (piece.op === 'insert') {
        return (
          <span key={idx} className="diff-word-ins">
            {piece.text}
          </span>
        );
      }
      if (piece.op === 'delete') {
        return (
          <span key={idx} className="diff-word-del">
            {piece.text}
          </span>
        );
      }
      return <Fragment key={idx}>{piece.text}</Fragment>;
    });
  }
  return row.text || ' ';
}

function resolveMatchingFilePath(
  files: ReadonlyArray<{ path: string }>,
  requested: string | null | undefined,
  directory?: string | null,
): string | null {
  if (!requested || files.length === 0) return null;
  const exact = files.find((f) => f.path === requested);
  if (exact) return exact.path;
  const normReq = normalizeReviewPath(requested, directory);
  const byNorm = files.find((f) => normalizeReviewPath(f.path, directory) === normReq);
  if (byNorm) return byNorm.path;
  const bySuffix = files.find(
    (f) => normReq.endsWith(`/${f.path}`) || f.path.endsWith(`/${normReq}`),
  );
  return bySuffix?.path ?? null;
}

export function AcpDiffRewindPanel({
  sessionId,
  commentKey = sessionId,
  commentHost,
  directory,
  selectedFileRequest,
  capabilities,
  canSubmitComments = capabilities.canWriteSession,
  refreshToken,
  onSubmitReviewComments,
  onToast,
}: AcpDiffRewindPanelProps) {
  const { t, locale, formatTimestamp } = useMobileI18n();
  const [changes, setChanges] = useState<AcpWorktreeChanges | null>(null);
  const [checkpoints, setCheckpoints] = useState<AcpCheckpointList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<AcpWorktreeFileDiff | null>(null);
  const [reviewDiff, setReviewDiff] = useState<AcpReviewFileDiff | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [wrapLines, setWrapLines] = useState(true);

  const [confirmState, setConfirmState] = useState<ConfirmDialogState | null>(null);
  const [executing, setExecuting] = useState(false);
  const [lastUndoId, setLastUndoId] = useState<string | null>(null);

  // Diff review comments (R5): subscribe using mobile-app's own React instance so
  // Vite never calls a React hook from the root repo's separate react package.
  const getSessionCommentsSnapshot = useCallback(
    () => readDiffComments(commentKey),
    [commentKey],
  );
  const sessionComments = useSyncExternalStore(
    subscribeDiffComments,
    getSessionCommentsSnapshot,
    getSessionCommentsSnapshot,
  );
  const legacy = useSyncExternalStore(subscribeDiffComments, () =>
    commentHost && commentKey !== sessionId && !sessionId.startsWith('[') ? readDiffComments(sessionId) : null);
  const canRecover = legacy && legacy.length + sessionComments.length <= ACP_DIFF_COMMENTS_MAX;
  const [commentTarget, setCommentTarget] = useState<CommentDraftTarget | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState('');
  const [submittingComments, setSubmittingComments] = useState(false);

  const commentCountsByPath = useMemo(
    () => countCommentsByPath(sessionComments, directory),
    [sessionComments, directory],
  );

  const activeFileComments = useMemo(
    () => (selectedPath ? commentsForPath(sessionComments, selectedPath, directory) : []),
    [sessionComments, selectedPath, directory],
  );
  const unlistedComments = useMemo(() => {
    if (!sessionComments.length) return [];
    const paths = new Set(changes?.files.map(file => normalizeReviewPath(file.path, directory)));
    return sessionComments.filter(note => !paths.has(normalizeReviewPath(note.path, directory)));
  }, [sessionComments, changes, directory]);

  const selectedFileRequestRef = useRef<DiffFileJumpRequest | null>(selectedFileRequest ?? null);
  selectedFileRequestRef.current = selectedFileRequest ?? null;
  const lastHandledJumpNonceRef = useRef<number | null>(null);

  useEffect(() => {
    lastHandledJumpNonceRef.current = null;
  }, [sessionId]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [diffRes, cpRes] = await Promise.all([
        remoteRpc.acpGetWorktreeDiff(sessionId),
        remoteRpc.acpListCheckpoints(sessionId),
      ]);
      setChanges(diffRes);
      setCheckpoints(cpRes);
      if (diffRes.files.length > 0) {
        setSelectedPath((prev) => {
          const req = selectedFileRequestRef.current;
          const pendingPath =
            req && req.nonce !== lastHandledJumpNonceRef.current ? req.path : null;
          const preferred = resolveMatchingFilePath(
            diffRes.files,
            pendingPath,
            directory,
          );
          if (preferred && !prev) return preferred;
          if (prev && diffRes.files.some((f) => f.path === prev)) return prev;
          return preferred ?? diffRes.files[0].path;
        });
      } else {
        setSelectedPath(null);
        setFileDiff(null);
        setReviewDiff(null);
      }
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setLoading(false);
    }
  }, [sessionId, directory]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

  // Honor each explicit file jump request from timeline inline changed-file chips at most once
  useEffect(() => {
    if (!selectedFileRequest || loading || changes === null) return;
    if (selectedFileRequest.nonce === lastHandledJumpNonceRef.current) return;
    lastHandledJumpNonceRef.current = selectedFileRequest.nonce;
    if (changes.files.length === 0) return;
    const matched = resolveMatchingFilePath(changes.files, selectedFileRequest.path, directory);
    if (matched) {
      setSelectedPath(matched);
    }
  }, [selectedFileRequest, loading, changes, directory]);

  useEffect(() => {
    setCommentTarget(null);
    setCommentBody('');
    setEditingCommentId(null);
    setEditingCommentBody('');
  }, [selectedPath]);

  useEffect(() => {
    if (!selectedPath) {
      setFileDiff(null);
      setReviewDiff(null);
      return;
    }
    let cancelled = false;
    setFileLoading(true);
    Promise.all([
      remoteRpc.acpGetWorktreeFileDiff(sessionId, selectedPath),
      remoteRpc.acpReviewFileDiff(sessionId, 'all', selectedPath).catch(() => null),
    ])
      .then(([wtDiff, revDiff]) => {
        if (cancelled) return;
        setFileDiff(wtDiff);
        setReviewDiff(revDiff);
      })
      .catch((err) => {
        if (!cancelled) setError(normalizeCommandError(err).message);
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, selectedPath, refreshToken]);

  const diffModel = useMemo(() => {
    if (reviewDiff?.available && (reviewDiff.baseText != null || reviewDiff.currentText != null)) {
      const built = buildNumberedDiffRows(reviewDiff.baseText, reviewDiff.currentText ?? '');
      const hunks = extractDiffHunks(built.rows);
      const ranges = diffHunkRanges(built.rows, hunks);
      return { ...built, hunks, ranges, source: 'review' as const };
    }
    if (fileDiff && !fileDiff.isBinary) {
      const built = buildNumberedDiffRows(fileDiff.oldText, fileDiff.newText);
      const hunks = extractDiffHunks(built.rows);
      const ranges = diffHunkRanges(built.rows, hunks);
      return { ...built, hunks, ranges, source: 'worktree' as const };
    }
    return null;
  }, [fileDiff, reviewDiff]);

  const hunkStartMap = useMemo(() => {
    const map = new Map<number, DiffHunk>();
    if (diffModel) {
      for (const hunk of diffModel.hunks) {
        map.set(hunk.startRowIndex, hunk);
      }
    }
    return map;
  }, [diffModel]);

  const diffLineNumberWidth = useMemo(() => {
    const digits = diffModel ? computeDiffLineNumberDigits(diffModel.rows) : 2;
    return `${Math.max(3, digits + 1)}ch`;
  }, [diffModel]);

  // Group comments for active file by `(side:line)` so each renders directly below its diff line
  const { commentsByLineKey, orphanFileComments } = useMemo(() => {
    const byKey = new Map<string, AcpDiffComment[]>();
    const visibleKeys = new Set<string>();
    if (diffModel) {
      for (const row of diffModel.rows) {
        if (row.kind === 'skip') continue;
        const side: AcpDiffCommentSide = row.kind === 'delete' ? 'old' : 'new';
        const line = side === 'old' ? row.oldLine : row.newLine;
        if (line != null) visibleKeys.add(`${side}:${line}`);
      }
    }
    const orphans: AcpDiffComment[] = [];
    for (const comment of activeFileComments) {
      const key = `${comment.side}:${comment.line}`;
      if (visibleKeys.has(key)) {
        const list = byKey.get(key) ?? [];
        list.push(comment);
        byKey.set(key, list);
      } else {
        orphans.push(comment);
      }
    }
    return { commentsByLineKey: byKey, orphanFileComments: orphans };
  }, [activeFileComments, diffModel]);

  const handleOpenRowComment = (row: NumberedDiffLineRow, rowIdx: number) => {
    if (!selectedPath) return;
    const side: AcpDiffCommentSide = row.kind === 'delete' ? 'old' : 'new';
    const line = (side === 'old' ? row.oldLine : row.newLine) ?? 1;
    const lineKind: AcpDiffCommentLineKind =
      row.kind === 'insert' ? 'add' : row.kind === 'delete' ? 'delete' : 'context';
    setCommentTarget({
      path: selectedPath,
      side,
      line,
      lineKind,
      codeExcerpt: row.text,
      rowKey: `row-${rowIdx}`,
    });
    setCommentBody('');
  };

  const handleOpenFileComment = () => {
    if (!selectedPath) return;
    const firstChanged = diffModel?.rows.find(
      (r): r is NumberedDiffLineRow => r.kind === 'insert' || r.kind === 'delete',
    );
    const firstLine = diffModel?.rows.find(
      (r): r is NumberedDiffLineRow => r.kind !== 'skip',
    );
    const target = firstChanged ?? firstLine;
    const side: AcpDiffCommentSide = target?.kind === 'delete' ? 'old' : 'new';
    const line = (side === 'old' ? target?.oldLine : target?.newLine) ?? 1;
    const lineKind: AcpDiffCommentLineKind =
      target?.kind === 'insert' ? 'add' : target?.kind === 'delete' ? 'delete' : 'context';
    setCommentTarget({
      path: selectedPath,
      side,
      line,
      lineKind,
      codeExcerpt: target?.text ?? '',
      rowKey: 'file-header',
    });
    setCommentBody('');
  };

  const handleSaveComment = () => {
    if (!commentTarget || !commentBody.trim()) return;
    const created = addDiffComment(commentKey, {
      path: commentTarget.path,
      side: commentTarget.side,
      line: commentTarget.line,
      lineKind: commentTarget.lineKind,
      codeExcerpt: commentTarget.codeExcerpt,
      body: commentBody,
    });
    if (created) {
      setCommentTarget(null);
      setCommentBody('');
    }
  };

  const handleSaveEditComment = (commentId: string) => {
    if (!editingCommentBody.trim()) return;
    const updated = updateDiffComment(commentKey, commentId, editingCommentBody);
    if (updated) {
      setEditingCommentId(null);
      setEditingCommentBody('');
    }
  };

  const handleSubmitComments = async () => {
    if (!capabilities.canWriteSession || !canSubmitComments || !onSubmitReviewComments) return;
    const toSend = commentsToSend(sessionComments);
    if (toSend.length === 0) return;
    const markdown = formatDiffReviewComments(toSend, directory);
    if (!markdown.trim()) return;
    setSubmittingComments(true);
    setError(null);
    try {
      const ids = toSend.map((c) => c.id);
      const ok = await onSubmitReviewComments(markdown, ids);
      if (ok) {
        onToast(ok === 'queued' ? reviewStatus(ok, locale === 'zh') : t('diff.comment.sentToast', { count: ids.length }));
      }
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setSubmittingComments(false);
    }
  };

  const renderCommentCard = (comment: AcpDiffComment) => {
    const isEditing = editingCommentId === comment.id;
    return (
      <div
        key={comment.id}
        className="diff-comment-card"
        data-testid={`diff-comment-card-${comment.id}`}
      >
        <div className="diff-comment-card__head">
          <span className="mono-wrap diff-comment-card__loc">
            L{comment.line}
            {comment.side === 'old' ? ' (old)' : ''}
          </span>
          {comment.delivery && !comment.sentAt && <span className="pill">
            {reviewStatus(comment.delivery, locale === 'zh')}
          </span>}
          {comment.sentAt && (
            <span className="pill pill--ok">
              <IconCheck size={10} />
              <span>{t('diff.comment.sent')}</span>
            </span>
          )}
          <div className="diff-comment-card__actions">
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => {
                setEditingCommentId(comment.id);
                setEditingCommentBody(comment.body);
              }}
              aria-label={t('common.edit')}
              data-testid={`diff-comment-edit-${comment.id}`}
            >
              <IconEdit size={11} />
            </button>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => removeDiffComment(commentKey, comment.id)}
              aria-label={t('common.delete')}
              data-testid={`diff-comment-delete-${comment.id}`}
            >
              <IconTrash size={11} />
            </button>
          </div>
        </div>
        {isEditing ? (
          <div className="diff-comment-editor">
            <textarea
              className="field__textarea diff-comment-editor__input"
              rows={2}
              value={editingCommentBody}
              onChange={(e) => setEditingCommentBody(e.target.value)}
              data-testid={`diff-comment-edit-input-${comment.id}`}
            />
            <div className="diff-comment-editor__actions">
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => {
                  setEditingCommentId(null);
                  setEditingCommentBody('');
                }}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--xs btn--primary"
                disabled={!editingCommentBody.trim()}
                onClick={() => handleSaveEditComment(comment.id)}
                data-testid={`diff-comment-edit-save-${comment.id}`}
              >
                {t('common.save')}
              </button>
            </div>
          </div>
        ) : (
          <div className="diff-comment-card__body">{comment.body}</div>
        )}
      </div>
    );
  };

  const renderCommentEditor = () => {
    if (!commentTarget) return null;
    return (
      <div className="diff-comment-editor" data-testid="diff-comment-editor">
        <div className="diff-comment-editor__head">
          <span className="meta-text">
            {t('diff.comment.addOnLine', { line: commentTarget.line })}
          </span>
        </div>
        <textarea
          className="field__textarea diff-comment-editor__input"
          rows={2}
          value={commentBody}
          onChange={(e) => setCommentBody(e.target.value)}
          placeholder={t('diff.comment.placeholder')}
          data-testid="diff-comment-input"
        />
        <div className="diff-comment-editor__actions">
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => {
              setCommentTarget(null);
              setCommentBody('');
            }}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--xs btn--primary"
            disabled={!commentBody.trim()}
            onClick={handleSaveComment}
            data-testid="diff-comment-save"
          >
            {t('diff.comment.save')}
          </button>
        </div>
      </div>
    );
  };

  const handlePreviewTurn = async (turnId: string) => {
    setError(null);
    try {
      const preview = (await remoteRpc.acpPreviewRewind(sessionId, {
        kind: 'turn',
        turn_id: turnId,
        path: null,
      })) as AcpRevertPreview;
      setConfirmState({ kind: 'turn', turnId, preview });
    } catch (err) {
      setError(normalizeCommandError(err).message);
    }
  };

  const handleExecuteConfirm = async () => {
    if (!confirmState) return;
    setExecuting(true);
    setError(null);
    try {
      if (confirmState.kind === 'turn') {
        const target: RewindTarget = {
          kind: 'turn',
          turn_id: confirmState.turnId,
          path: null,
        };
        const res = await remoteRpc.acpRewindCheckpoint(sessionId, target, true);
        if ('restored' in res) {
          setLastUndoId(res.undo_id ?? null);
          onToast(
            t('diff.revertedToast', {
              restored: res.restored.length,
              deleted: res.deleted.length,
            }),
          );
        }
      } else if (confirmState.kind === 'hunk' && diffModel) {
        const sharedRange: DiffHunkRange | undefined = diffModel.ranges.find(
          (entry) => entry.index === confirmState.hunk.index,
        );
        const range = sharedRange
          ? {
              old_start: sharedRange.oldStart,
              old_count: sharedRange.oldCount,
              new_start: sharedRange.newStart,
              new_count: sharedRange.newCount,
            }
          : hunkToRemoteHunkRange(diffModel.rows, confirmState.hunk);
        const target: RewindTarget = {
          kind: 'hunk',
          scope: 'all',
          path: confirmState.path,
          base_ref: confirmState.review.baseRef,
          expected_hash: confirmState.review.currentHash,
          hunk: range,
        };
        const res = await remoteRpc.acpRewindCheckpoint(sessionId, target, true);
        if ('status' in res) {
          if (res.status !== 'reverted') {
            setError(res.reason || res.status);
          } else {
            setLastUndoId(res.undo_id ?? null);
            onToast(t('diff.hunkRevertedToast', { path: res.path }));
          }
        }
      } else if (confirmState.kind === 'undo') {
        const res = await remoteRpc.acpUndoRewind(sessionId, confirmState.undoId, true);
        if (res.status !== 'restored') {
          setError(res.reason || res.status);
        } else {
          setLastUndoId(null);
          onToast(t('diff.undoneToast', { count: res.paths.length }));
        }
      }
      setConfirmState(null);
      await loadAll();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setExecuting(false);
    }
  };

  if (loading && !changes) {
    return <div className="muted-center">{t('common.loading')}</div>;
  }

  const pendingSendComments = commentsToSend(sessionComments);
  const canSendReview =
    capabilities.canWriteSession &&
    canSubmitComments &&
    Boolean(onSubmitReviewComments) &&
    pendingSendComments.length > 0;

  return (
    <div className="view-stack" data-testid="acp-diff-panel">
      {!capabilities.canRewind && (
        <div className="notice-box notice-box--info" data-testid="diff-readonly-notice">
          {t('diff.readonlyRewind')}
        </div>
      )}

      {error && (
        <div className="notice-box notice-box--danger" role="alert" data-testid="diff-error">
          <div>{error}</div>
          <button type="button" className="btn btn--sm btn--ghost" onClick={loadAll}>
            {t('common.retry')}
          </button>
        </div>
      )}

      {/* R2 Mobile Git Delivery Status & Controlled Actions */}
      <AcpGitDeliverySection
        sessionId={sessionId}
        capabilities={capabilities}
        refreshToken={refreshToken}
        onRefreshParent={() => void loadAll()}
        onSendAgentPrompt={
          onSubmitReviewComments
            ? async (promptText) => Boolean(await onSubmitReviewComments(promptText, []))
            : undefined
        }
        onToast={onToast}
      />

      {legacy && legacy.length > 0 && (
        <details className="card diff-comments-bar" data-testid="diff-legacy">
          <summary>{t('diff.legacy.title', { count: legacy.length })}</summary>
          <div className="meta-text">{t('diff.legacy.check')}</div>
          <strong className="mono-wrap">{[commentHost, sessionId, directory].filter(Boolean).join(' · ')}</strong>
          {legacy.map(note => (
            <div key={note.id} className="diff-comment-card">
              <span className="mono-wrap">{note.path}:{note.line}</span>
              <div className="diff-comment-card__body">{note.body}</div>
            </div>
          ))}
          {!canRecover && <div role="alert">{t('diff.legacy.full')}</div>}
          <button type="button" className="btn btn--primary" disabled={!canRecover}
            data-testid="diff-legacy-confirm" onClick={() => {
              if (readDiffComments(sessionId) === legacy && readDiffComments(commentKey) === sessionComments) {
                remapDiffComments(sessionId, commentKey);
              }
            }}>
            {t('diff.legacy.move')}
          </button>
        </details>
      )}

      {/* Review Comments Summary & Submit Bar (R5) */}
      {sessionComments.length > 0 && (
        <div className="card diff-comments-bar" data-testid="diff-comments-bar">
          <div className="diff-comments-bar__top">
            <span className="diff-comments-bar__title">
              <IconMessage size={13} />
              <span>{t('diff.comment.summaryTitle', { count: sessionComments.length })}</span>
            </span>
            <div className="diff-comments-bar__actions">
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => clearDiffComments(commentKey)}
                data-testid="diff-comments-clear-btn"
              >
                {t('diff.comment.clearAll')}
              </button>
              <button
                type="button"
                className="btn btn--xs btn--primary"
                disabled={!canSendReview || submittingComments}
                onClick={() => void handleSubmitComments()}
                data-testid="diff-comments-send-btn"
              >
                <IconSend size={11} />
                <span>{t('diff.comment.sendToAgent', { count: pendingSendComments.length })}</span>
              </button>
            </div>
          </div>
          {!capabilities.canWriteSession && (
            <div className="meta-text" data-testid="diff-comments-readonly-hint">
              {t('diff.comment.readonlyHint')}
            </div>
          )}
          {unlistedComments.map(note => (
            <div key={note.id}>
              <span className="mono-wrap">{note.path}</span>
              {renderCommentCard(note)}
            </div>
          ))}
        </div>
      )}

      {/* Undo Latest Rewind Banner */}
      {lastUndoId && capabilities.canRewind && (
        <div className="card undo-banner" data-testid="undo-rewind-banner">
          <div className="undo-banner__text">{t('diff.undoTitle')}</div>
          <button
            type="button"
            className="btn btn--sm btn--primary"
            onClick={() => setConfirmState({ kind: 'undo', undoId: lastUndoId })}
            data-testid="undo-rewind-btn"
          >
            ↩ {t('diff.undoBtn')}
          </button>
        </div>
      )}

      {/* Changed Files List & Quick Jump Strip */}
      <section className="section">
        <div className="section__header">
          <h3 className="section__title">
            {t('diff.filesTitle', { count: changes?.files.length ?? 0 })}
            {changes?.branch && <span className="pill pill--neutral">{changes.branch}</span>}
          </h3>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => setWrapLines((w) => !w)}
            data-testid="diff-wrap-toggle"
          >
            {wrapLines ? t('diff.wrapOn') : t('diff.wrapOff')}
          </button>
        </div>

        {changes && !changes.available ? (
          <div className="notice-box notice-box--warning">
            {t('diff.unavailable', { reason: changes.reason ?? 'unknown' })}
          </div>
        ) : !changes || changes.files.length === 0 ? (
          <div className="card card--muted">{t('diff.empty')}</div>
        ) : (
          <>
            {/* Quick file jump chips */}
            <div className="chip-scroll" data-testid="diff-file-jump">
              {changes.files.map((file) => {
                const shortName = file.path.split('/').pop() ?? file.path;
                const fileCommentCount =
                  commentCountsByPath.get(normalizeReviewPath(file.path, directory)) ?? 0;
                return (
                  <button
                    key={file.path}
                    type="button"
                    className={`chip ${selectedPath === file.path ? 'is-active' : ''}`}
                    onClick={() => setSelectedPath(file.path)}
                    data-testid={`diff-file-chip-${file.path}`}
                  >
                    <span className={`diff-status diff-status--${file.status}`}>
                      {file.status[0]?.toUpperCase()}
                    </span>
                    <span>{shortName}</span>
                    {file.additions != null && (
                      <span className="diff-stat-add">+{file.additions}</span>
                    )}
                    {file.deletions != null && (
                      <span className="diff-stat-del">-{file.deletions}</span>
                    )}
                    {fileCommentCount > 0 && (
                      <span
                        className="pill pill--accent"
                        data-testid={`diff-file-comment-count-${file.path}`}
                      >
                        {fileCommentCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Single-column stacked colored diff with word-level highlights & line comments */}
            {selectedPath && (
              <div className="card diff-card" data-testid="stacked-diff-view">
                <div className="diff-card__header">
                  <span className="mono-wrap diff-card__path">{selectedPath}</span>
                  <div className="diff-card__header-right">
                    {diffModel && (
                      <span className="diff-card__stats">
                        <span className="diff-stat-add">+{diffModel.added}</span>{' '}
                        <span className="diff-stat-del">-{diffModel.removed}</span>
                      </span>
                    )}
                    {!fileDiff?.isBinary && (
                      <button
                        type="button"
                        className="btn btn--xs btn--ghost"
                        onClick={handleOpenFileComment}
                        data-testid="diff-file-comment-btn"
                      >
                        <IconPlus size={11} />
                        <span>{t('diff.comment.fileComment')}</span>
                      </button>
                    )}
                  </div>
                </div>

                {commentTarget?.rowKey === 'file-header' && (
                  <div className="diff-comment-slot">{renderCommentEditor()}</div>
                )}

                {fileLoading ? (
                  <div className="muted-center">{t('common.loading')}</div>
                ) : fileDiff?.isBinary ? (
                  <div className="card--muted">{t('diff.binary')}</div>
                ) : diffModel && diffModel.rows.length > 0 ? (
                  <div
                    className={`diff-lines ${wrapLines ? 'diff-lines--wrap' : 'diff-lines--scroll'}`}
                    data-wrap={wrapLines ? 'true' : 'false'}
                    style={{ '--diff-ln-width': diffLineNumberWidth } as React.CSSProperties}
                  >
                    {diffModel.rows.map((row, idx) => {
                      const hunk = hunkStartMap.get(idx);
                      if (row.kind === 'skip') {
                        return (
                          <div key={`skip-${idx}`} className="diff-row diff-row--skip">
                            ⋯ {row.count} unchanged lines (L{row.oldStart}–{row.oldEnd})
                          </div>
                        );
                      }
                      const prefix = row.kind === 'insert' ? '+' : row.kind === 'delete' ? '-' : ' ';
                      const side: AcpDiffCommentSide = row.kind === 'delete' ? 'old' : 'new';
                      const lineNo = side === 'old' ? row.oldLine : row.newLine;
                      const lineKey = lineNo != null ? `${side}:${lineNo}` : '';
                      const lineComments = lineKey ? (commentsByLineKey.get(lineKey) ?? []) : [];
                      const isCommentingHere = commentTarget?.rowKey === `row-${idx}`;
                      return (
                        <div key={`row-${idx}`}>
                          {hunk && reviewDiff?.available && capabilities.canRewind && (
                            <div className="diff-hunk-bar">
                              <span className="meta-text">
                                @@ L{hunk.firstLine ?? 1} (+{hunk.added} / -{hunk.removed})
                              </span>
                              <button
                                type="button"
                                className="btn btn--xs btn--danger-outline"
                                onClick={() =>
                                  setConfirmState({
                                    kind: 'hunk',
                                    path: selectedPath,
                                    review: reviewDiff,
                                    hunk,
                                  })
                                }
                                data-testid={`hunk-rewind-btn-${hunk.index}`}
                              >
                                ↩ {t('diff.hunkRewind')}
                              </button>
                            </div>
                          )}
                          <div className={`diff-row diff-row--${row.kind}`}>
                            <span className="diff-row__ln">{row.oldLine ?? ''}</span>
                            <span className="diff-row__ln">{row.newLine ?? ''}</span>
                            <button
                              type="button"
                              className="diff-row__comment-btn"
                              onClick={() => handleOpenRowComment(row, idx)}
                              aria-label={t('diff.comment.addOnLine', { line: lineNo ?? 1 })}
                              data-testid={`diff-row-comment-btn-${idx}`}
                            >
                              +
                            </button>
                            <span className="diff-row__sign">{prefix}</span>
                            <span className="diff-row__code">{renderWordDiffCode(row)}</span>
                          </div>
                          {lineComments.length > 0 && (
                            <div className="diff-comment-slot">
                              {lineComments.map(renderCommentCard)}
                            </div>
                          )}
                          {isCommentingHere && (
                            <div className="diff-comment-slot">{renderCommentEditor()}</div>
                          )}
                        </div>
                      );
                    })}
                    {orphanFileComments.length > 0 && (
                      <div className="diff-comment-slot">
                        {orphanFileComments.map(renderCommentCard)}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="card--muted">{t('diff.empty')}</div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {/* Turn Checkpoints List */}
      <section className="section" data-testid="checkpoints-section">
        <div className="section__header">
          <h3 className="section__title">
            {t('diff.checkpointsTitle', { count: checkpoints?.items.length ?? 0 })}
          </h3>
        </div>

        {checkpoints && !checkpoints.available ? (
          <div className="card card--muted">
            {t('diff.unavailable', { reason: checkpoints.reason ?? 'unknown' })}
          </div>
        ) : !checkpoints || checkpoints.items.length === 0 ? (
          <div className="card card--muted">{t('diff.checkpointsEmpty')}</div>
        ) : (
          <div className="card-list">
            {checkpoints.items.map((cp) => (
              <div key={cp.turnId} className="card" data-testid={`checkpoint-card-${cp.turnId}`}>
                <div className="card__top">
                  <span className="pill pill--neutral">{cp.turnId}</span>
                  <span className="meta-text">{formatTimestamp(cp.createdAtMs)}</span>
                </div>
                <div className="card__title">{cp.promptPreview}</div>
                <div className="meta-text mono-wrap">
                  {cp.changedFiles} files: {cp.paths.join(', ')}
                </div>
                <div className="card__footer">
                  <span />
                  <button
                    type="button"
                    className="btn btn--sm btn--danger-outline"
                    disabled={!capabilities.canRewind}
                    onClick={() => handlePreviewTurn(cp.turnId)}
                    data-testid={`checkpoint-preview-btn-${cp.turnId}`}
                  >
                    ↩ {t('diff.previewRewind')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Explicit Confirmation Modal for Turn / Hunk Rewind and Undo */}
      <MobileSheet
        open={Boolean(confirmState)}
        onClose={() => setConfirmState(null)}
        dismissible={!executing}
        role="alertdialog"
        testId="rewind-confirm-dialog"
      >
        {confirmState && (
          <>
            <div className="sheet__header">
              <h3 className="sheet__title">
                {confirmState.kind === 'undo'
                  ? t('diff.confirmUndoTitle')
                  : t('diff.confirmTitle')}
              </h3>
            </div>
            <div className="sheet__body">
              {confirmState.kind === 'turn' && (
                <>
                  <p className="body-text">
                    {t('diff.confirmDesc', { count: confirmState.preview.files.length })}
                  </p>
                  {confirmState.preview.hasExternalConflicts && (
                    <div className="notice-box notice-box--danger">
                      {t('diff.confirmConflict', {
                        count: confirmState.preview.files.filter((f) => f.externalModified).length,
                      })}
                    </div>
                  )}
                  <div className="confirm-file-list">
                    {confirmState.preview.files.map((file) => (
                      <div key={file.path} className="confirm-file-row">
                        <span
                          className={`pill ${
                            file.action === 'delete' ? 'pill--danger' : 'pill--warning'
                          }`}
                        >
                          {file.action === 'delete'
                            ? t('diff.action.delete')
                            : t('diff.action.restore')}
                        </span>
                        <span className="mono-wrap">{file.path}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {confirmState.kind === 'hunk' && (
                <p className="body-text">
                  {t('diff.confirmHunkDesc', {
                    path: confirmState.path,
                    start: confirmState.hunk.firstLine ?? 1,
                    oldCount: confirmState.hunk.removed,
                    newCount: confirmState.hunk.added,
                  })}
                </p>
              )}

              {confirmState.kind === 'undo' && (
                <p className="body-text">{t('diff.confirmUndoTitle')}</p>
              )}
            </div>
            <div className="sheet__footer">
              <button
                type="button"
                className="btn btn--ghost"
                disabled={executing}
                onClick={() => setConfirmState(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--danger"
                disabled={executing}
                onClick={handleExecuteConfirm}
                data-testid="rewind-confirm-submit"
              >
                {confirmState.kind === 'undo'
                  ? t('diff.confirmUndoExecute')
                  : t('diff.confirmExecute')}
              </button>
            </div>
          </>
        )}
      </MobileSheet>
    </div>
  );
}

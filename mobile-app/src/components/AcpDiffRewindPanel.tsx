import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildNumberedDiffRows } from '@cliora/lib/textDiff';
import {
  diffHunkRanges,
  extractDiffHunks,
  type DiffHunk,
  type DiffHunkRange,
} from '@cliora/features/sessions/acp/diffHunksModel';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  computeDiffLineNumberDigits,
  hunkToRemoteHunkRange,
  type CapabilitySet,
} from '../models/companionModels';
import { MobileSheet } from './MobileSheet';
import type {
  AcpCheckpointList,
  AcpRevertPreview,
  AcpReviewFileDiff,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
  RewindTarget,
} from '../types/companion';

type AcpDiffRewindPanelProps = {
  sessionId: string;
  capabilities: CapabilitySet;
  refreshToken: number;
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

export function AcpDiffRewindPanel({
  sessionId,
  capabilities,
  refreshToken,
  onToast,
}: AcpDiffRewindPanelProps) {
  const { t, formatTimestamp } = useMobileI18n();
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
        setSelectedPath((prev) =>
          prev && diffRes.files.some((f) => f.path === prev) ? prev : diffRes.files[0].path,
        );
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
  }, [sessionId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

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

  if (loading) {
    return <div className="muted-center">{t('common.loading')}</div>;
  }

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
                  </button>
                );
              })}
            </div>

            {/* Single-column stacked colored diff */}
            {selectedPath && (
              <div className="card diff-card" data-testid="stacked-diff-view">
                <div className="diff-card__header">
                  <span className="mono-wrap diff-card__path">{selectedPath}</span>
                  {diffModel && (
                    <span className="diff-card__stats">
                      <span className="diff-stat-add">+{diffModel.added}</span>{' '}
                      <span className="diff-stat-del">-{diffModel.removed}</span>
                    </span>
                  )}
                </div>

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
                            <span className="diff-row__ln">
                              {row.oldLine ?? ''}
                            </span>
                            <span className="diff-row__ln">
                              {row.newLine ?? ''}
                            </span>
                            <span className="diff-row__sign">{prefix}</span>
                            <span className="diff-row__code">{row.text || ' '}</span>
                          </div>
                        </div>
                      );
                    })}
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

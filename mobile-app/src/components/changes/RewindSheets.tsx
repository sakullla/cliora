import { useMobileI18n } from '../../i18n/mobileI18n';
import type { AcpCheckpointList } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { Button, ListGroup, ListRow } from '../ui';
import { Notice, State } from './parts';
import { useReasonText } from './text';
import type { Rewind } from './useRewind';
import styles from './Changes.module.css';

type CheckpointSheetProps = {
  open: boolean;
  onClose: () => void;
  checkpoints: AcpCheckpointList | null;
  error: string | null;
  onRetry: () => void;
  rewind: Rewind;
  /** Why this device cannot rewind. */
  locked: string;
};

/** The turns of the conversation. A tap shows what going back would change; nothing changes here. */
export function CheckpointSheet({ open, onClose, checkpoints, error, onRetry, rewind, locked }: CheckpointSheetProps) {
  const { t, locale } = useMobileI18n();
  const reasonText = useReasonText();
  const time = (ms: number) => ms > 0
    ? new Date(ms).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' })
    : null;
  return (
    <BottomSheet open={open} onClose={onClose} title={t('changes.checkpoints')} testId="changes-checkpoints-section">
      {error ? (
        <State title={t('changes.checkpointsFailed')} detail={error} action={<Button onClick={onRetry}>{t('common.retry')}</Button>} />
      ) : !checkpoints ? (
        <State title={t('common.loading')} />
      ) : !checkpoints.available || !checkpoints.items.length ? (
        <State title={checkpoints.available ? t('changes.checkpointsEmpty') : reasonText(checkpoints.reason)} />
      ) : (
        <>
          <p className={styles.sheetText}>{rewind.allowed ? t('changes.checkpointsHint') : locked}</p>
          <ListGroup>
            {[...checkpoints.items].reverse().map((item) => (
              <ListRow
                key={item.turnId}
                title={item.promptPreview || item.turnId}
                note={[
                  Number.isFinite(item.changedFiles) && t('changes.fileCount', { count: item.changedFiles }),
                  time(item.createdAtMs),
                ].filter(Boolean).join(' · ')}
                onClick={rewind.allowed ? () => {
                  onClose();
                  rewind.openTurn(item);
                } : undefined}
                testId={`changes-checkpoint-preview-${item.turnId}`}
              />
            ))}
          </ListGroup>
        </>
      )}
    </BottomSheet>
  );
}

/** Every rewind and every undo is confirmed here, after its preview. */
export function RewindSheet({ rewind }: { rewind: Rewind }) {
  const { t } = useMobileI18n();
  const { request, previewing, busy } = rewind;
  const close = () => { if (!busy) rewind.close(); };
  const preview = request?.kind === 'turn' ? request.preview : null;
  const outside = preview?.files.filter((file) => file.externalModified).length ?? 0;

  return (
    <BottomSheet
      open={Boolean(request)}
      onClose={close}
      dismissible={!busy}
      title={request?.kind === 'undo' ? t('changes.undoConfirmTitle') : t('changes.rewindConfirmTitle')}
      testId="changes-rewind-confirm-sheet"
    >
      {request && (
        <div className={styles.confirm}>
          {previewing ? (
            <p className={styles.sheetText} role="status">{t('common.loading')}</p>
          ) : (
            <>
              <p className={styles.sheetText}>
                {request.kind === 'undo' && request.summary}
                {request.kind === 'hunk' && t('changes.rewindHunkDesc', {
                  path: request.path, start: request.startLine, oldCount: request.oldCount, newCount: request.newCount,
                })}
                {request.kind === 'turn' && t('changes.rewindTurnDesc', {
                  count: preview?.files.length ?? request.checkpoint.changedFiles,
                })}
              </p>
              {(preview?.hasExternalConflicts || outside > 0) && (
                <Notice tone="warning">{t('changes.rewindConflict', { count: outside })}</Notice>
              )}
              {preview && preview.files.length > 0 && (
                <ul className={styles.previewFiles} data-testid="changes-rewind-preview-files">
                  {preview.files.map((file) => (
                    <li key={file.path}>
                      <span className={file.action === 'delete' ? styles.removed : styles.muted}>
                        {file.action === 'delete' ? t('changes.action.delete') : t('changes.action.restore')}
                      </span>
                      <span className={styles.path}>{file.path}</span>
                    </li>
                  ))}
                </ul>
              )}
              {request.error && <Notice tone="warning">{request.error}</Notice>}
            </>
          )}
          {rewind.error && <Notice tone="danger" testId="changes-rewind-error">{rewind.error}</Notice>}
          <div className={styles.sheetButtons}>
            <Button disabled={busy} onClick={close}>{t('common.cancel')}</Button>
            <Button
              variant="danger"
              disabled={busy || previewing || request.blocked}
              onClick={() => void rewind.confirm()}
              data-testid="changes-rewind-confirm-btn"
            >
              {busy ? t('changes.working')
                : request.kind === 'undo' ? t('changes.rewindUndo') : t('changes.rewindConfirmAction')}
            </Button>
          </div>
        </div>
      )}
    </BottomSheet>
  );
}

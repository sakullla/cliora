import { useMobileI18n } from '../../i18n/mobileI18n';
import type { BatchItem, BatchMode, BatchOutcome } from '../../models/approvalModel';
import { BottomSheet } from '../BottomSheet';
import { Button } from '../ui';
import styles from './BatchSheet.module.css';

/** Several permissions with one decision: every item is listed before it, and what failed after it. */
export function BatchSheet({
  preview,
  outcome,
  retryable,
  canAnswer,
  busy,
  onConfirm,
  onRetry,
  onCancel,
  onClose,
}: {
  preview: { mode: BatchMode; items: readonly BatchItem[] } | null;
  outcome: BatchOutcome | null;
  retryable: readonly BatchItem[];
  canAnswer: boolean;
  busy: boolean;
  onConfirm: () => void;
  onRetry: (items: readonly BatchItem[]) => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  if (preview) {
    const allow = preview.mode === 'allow';
    return (
      <BottomSheet
        open
        onClose={onCancel}
        title={t(allow ? 'chat.batchAllowTitle' : 'chat.batchRejectTitle', { count: preview.items.length })}
        testId="batch-preview-panel"
      >
        <ItemList items={preview.items} testId="batch-preview-item" />
        <div className={styles.buttons}>
          <Button block variant={allow ? 'primary' : 'danger'} disabled={busy} onClick={onConfirm} data-testid="batch-preview-confirm-btn">
            {t(allow ? 'chat.batchAllowConfirm' : 'chat.batchRejectConfirm', { count: preview.items.length })}
          </Button>
        </div>
      </BottomSheet>
    );
  }
  if (!outcome) return null;
  const { settled, elsewhere, failed } = outcome;
  return (
    <BottomSheet
      open
      onClose={onClose}
      title={failed.length > 0 ? t('chat.batchFailed', { count: failed.length }) : t('chat.batchDone')}
      testId="batch-result-panel"
    >
      {failed.length > 0 && <div data-testid="batch-result-failed"><ItemList items={failed} /></div>}
      {settled.length > 0 && <p className={styles.note} data-testid="batch-result-settled">{t('chat.batchSettled', { count: settled.length })}</p>}
      {elsewhere.length > 0 && (
        <p className={styles.note} data-testid="batch-result-already-settled">{t('chat.batchAlreadySettled', { count: elsewhere.length })}</p>
      )}
      {canAnswer && retryable.length > 0 && (
        <div className={styles.buttons}>
          <Button block variant="primary" disabled={busy} onClick={() => onRetry(retryable)} data-testid="batch-retry-failed-btn">
            {t('chat.batchRetryFailed', { count: retryable.length })}
          </Button>
        </div>
      )}
    </BottomSheet>
  );
}

function ItemList({ items, testId }: { items: readonly BatchItem[]; testId?: string }) {
  const { t } = useMobileI18n();
  return (
    <ul className={styles.list}>
      {items.map((item) => (
        <li key={item.requestId} className={styles.item} data-testid={testId && `${testId}-${item.requestId}`}>
          <span>{item.title}</span>
          {item.scope && item.scope !== item.title && <span className={styles.scope}>{item.scope}</span>}
          {item.cut && <span className={styles.note}>{t('approval.contentCut')}</span>}
          {item.error && <span className={styles.error}>{item.error}</span>}
        </li>
      ))}
    </ul>
  );
}

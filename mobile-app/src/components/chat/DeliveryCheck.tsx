import { useMobileI18n } from '../../i18n/mobileI18n';
import { Button } from '../ui';
import styles from './Bars.module.css';

export type DeliveryResult = null | 'stale' | 'queued' | 'message' | 'absent';

const STATUS = {
  queued: 'acp.delivery.queued',
  message: 'acp.delivery.message',
  absent: 'acp.delivery.absent',
  stale: 'chat.sendPendingCheckFailed',
} as const;

/** The last send got no answer. It is never sent again by itself: the person checks and decides. */
export function DeliveryCheck({
  result,
  checking,
  attachments,
  onCheck,
  onSent,
  onNotSent,
}: {
  result: DeliveryResult;
  checking: boolean;
  attachments: number;
  onCheck: () => void;
  onSent: () => void;
  onNotSent: () => void;
}) {
  const { t } = useMobileI18n();
  return (
    <section className={styles.delivery} role="status" data-testid="send-pending-bar">
      <h2 className={styles.title}>{t('chat.sendPendingTitle')}</h2>
      <p className={styles.text} data-testid="send-pending-status">{t(result ? STATUS[result] : 'chat.sendPendingBody')}</p>
      {attachments > 0 && <p className={styles.text}>{t('acp.delivery.attachments', { count: attachments })}</p>}
      <Button variant="primary" disabled={checking} onClick={onCheck} data-testid="send-pending-check-btn">
        {checking ? t('chat.sendPendingChecking') : t('chat.sendPendingCheck')}
      </Button>
      <div className={styles.answers}>
        <button type="button" className={styles.action} disabled={checking} onClick={onSent} data-testid="send-pending-confirm-sent-btn">
          {t('chat.sendPendingConfirmSent')}
        </button>
        <button type="button" className={styles.action} disabled={checking} onClick={onNotSent} data-testid="send-pending-unlock-btn">
          {t('chat.sendPendingUnlock')}
        </button>
      </div>
    </section>
  );
}

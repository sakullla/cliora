import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import type { TwiglaneReviewState, WorkbenchCodeStatus } from '../../types/launch';
import { describeReturnedReview } from './TwiglaneReviewResult';
import styles from './TwiglaneDeliveryBanner.module.css';

type Props = {
  review: TwiglaneReviewState;
  codeStatus: WorkbenchCodeStatus | null;
  codeStatusUnknown: boolean;
  isManagedWorktree: boolean;
  hasFeedback?: boolean;
  canFillFeedback?: boolean;
  busy?: boolean;
  onCloseAndCleanWorktree?: () => void;
  onFillFeedback?: () => void;
  onOpenTwiglane: () => void;
  onDismiss: () => void;
};

export function TwiglaneDeliveryBanner({
  review,
  codeStatus,
  codeStatusUnknown,
  isManagedWorktree,
  hasFeedback = false,
  canFillFeedback = false,
  busy = false,
  onCloseAndCleanWorktree,
  onFillFeedback,
  onOpenTwiglane,
  onDismiss,
}: Props) {
  const { t } = useTranslation();
  const verdict = describeReturnedReview(t, review, codeStatus, codeStatusUnknown);
  const files = !codeStatusUnknown && codeStatus?.state === 'ready' && typeof codeStatus.uncommittedFiles === 'number'
    ? codeStatus.uncommittedFiles
    : null;
  const verifiedCleanDelivery = verdict.tone === 'confirmed'
    && (review.outcome === 'committed' || review.outcome === 'merged')
    && files === 0;
  const shortOid = review.headOid ? review.headOid.slice(0, 7) : '';

  const headline = verifiedCleanDelivery
    ? t(review.outcome === 'merged' ? 'sessions.deliveryBannerVerifiedMerged' : 'sessions.deliveryBannerVerifiedCommitted', { oid: shortOid })
    : verdict.tone === 'unconfirmed'
      ? t('sessions.deliveryBannerUnconfirmed')
      : verdict.text;

  const secondary = !verifiedCleanDelivery && files != null && files > 0
    ? t('sessions.deliveryBannerDirtyRemaining', { count: files })
    : verdict.tone === 'unconfirmed'
      ? verdict.text
      : '';

  return (
    <div
      className={styles.banner}
      role="status"
      data-twiglane-delivery-banner=""
      data-tone={verifiedCleanDelivery ? 'verified' : verdict.tone}
      data-outcome={review.outcome ?? undefined}
    >
      <span className={styles.iconWrap} aria-hidden="true">
        <Icon name={verifiedCleanDelivery ? 'check' : verdict.tone === 'unconfirmed' ? 'alert' : 'gitCompare'} size={15} />
      </span>
      <div className={styles.copy}>
        <strong className={styles.headline}>
          <span>{headline}</span>
          {verifiedCleanDelivery && shortOid && <code className={styles.oid}>{shortOid}</code>}
        </strong>
        {secondary && <p className={styles.detail}>{secondary}</p>}
      </div>
      <div className={styles.actions}>
        {verifiedCleanDelivery && isManagedWorktree && onCloseAndCleanWorktree && (
          <Button
            size="sm"
            variant="primary"
            data-delivery-close-clean=""
            disabled={busy}
            icon={<Icon name="gitWorktree" size={13} />}
            onClick={onCloseAndCleanWorktree}
          >
            {t('sessions.deliveryBannerCloseClean')}
          </Button>
        )}
        {!verifiedCleanDelivery && hasFeedback && canFillFeedback && onFillFeedback && (
          <Button
            size="sm"
            variant="primary"
            data-delivery-fill-feedback=""
            disabled={busy}
            icon={<Icon name="quote" size={13} />}
            onClick={onFillFeedback}
          >
            {t('sessions.deliveryBannerFillFeedback')}
          </Button>
        )}
        {!verifiedCleanDelivery && (
          <Button
            size="sm"
            variant={hasFeedback && canFillFeedback ? 'secondary' : 'primary'}
            data-delivery-open-twiglane=""
            disabled={busy}
            icon={<Icon name="arrowUpRight" size={13} />}
            onClick={onOpenTwiglane}
          >
            {t('sessions.deliveryBannerOpenTwiglane')}
          </Button>
        )}
        <IconButton
          size="sm"
          aria-label={t('sessions.deliveryBannerDismiss')}
          title={t('sessions.deliveryBannerDismiss')}
          icon={<Icon name="close" size={13} />}
          onClick={onDismiss}
        />
      </div>
    </div>
  );
}

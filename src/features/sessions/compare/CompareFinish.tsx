import { useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { SidePanel } from '../../../components/SidePanel';
import { Button } from '../../../components/ui';
import { PageVisibility } from '../../../lib/pageVisibility';
import { WorktreeCleanupList } from '../WorktreeCleanupList';
import type { CompareCandidateRecord } from './compareGroupModel';
import type { CompareCleanupState, SessionsRead } from './compareWorkspaceModel';
import type { useCompareCleanup } from './useCompareCleanup';
import styles from './CompareWorkspace.module.css';

type Finish = ReturnType<typeof useCompareCleanup>;

/**
 * Compact post-adoption bar above the candidate columns: review in Twiglane first, and open the
 * cleanup side panel on demand so destructive details never push the candidates off screen.
 */
export function CompareFinish({ adopted, reviewable, sessionsRead, reviewed, kept, cleanupOpen, cleanup, finish, onCleanupOpenChange, onKeep, onReview }: {
  adopted: CompareCandidateRecord;
  reviewable: boolean;
  sessionsRead: SessionsRead;
  reviewed: boolean;
  kept: readonly string[];
  cleanupOpen: boolean;
  cleanup: CompareCleanupState;
  finish: Finish;
  onCleanupOpenChange: (open: boolean) => void;
  onKeep: (id: string, keep: boolean) => void;
  onReview: () => void;
}) {
  const { t } = useTranslation();
  const visible = useContext(PageVisibility);
  const { plan, busy } = finish;
  const targets = plan.filter((item) => !item.blockedReason && !kept.includes(item.candidateId));
  const removed = Object.entries(cleanup.results).filter(([, item]) => item.outcome === 'removed');
  const second = reviewed || (!reviewable && sessionsRead === 'known');
  const statusText = !reviewable
    ? t(sessionsRead === 'loading' ? 'sessions.compareSessionsLoading' : sessionsRead === 'failed' ? 'sessions.compareReplyUnread' : 'sessions.compareReviewClosed')
    : reviewed ? t('sessions.compareReviewOpened')
      : plan.length === 0 ? t('sessions.compareCleanupNothing') : '';

  return <>
    <section className={styles.finish} data-compare-adopted-chain="" aria-label={t('sessions.compareAdoptedNextTitle', { label: adopted.label })}>
      <div className={styles.finishInfo}>
        <span className={styles.finishMark} aria-hidden="true"><Icon name="check" size={12} /></span>
        <strong className={styles.finishTitle}>{t('sessions.compareAdoptedNextTitle', { label: adopted.label })}</strong>
        <span className={styles.finishMeta} data-compare-step="review" data-done={reviewed || undefined}>{statusText}</span>
      </div>
      <div className={styles.finishActions}>
        {reviewable && (
          <Button
            size="sm"
            variant={cleanupOpen || second ? 'secondary' : 'primary'}
            data-compare-adopted-twiglane=""
            icon={<Icon name="arrowUpRight" size={13} />}
            onClick={onReview}
          >
            {t('sessions.compareAdoptedTwiglane')}
          </Button>
        )}
        {(plan.length > 0 || removed.length > 0) && (
          <Button
            size="sm"
            variant={!cleanupOpen && second && plan.length > 0 ? 'primary' : 'secondary'}
            data-compare-cleanup-open=""
            icon={<Icon name={plan.length > 0 ? 'trash' : 'check'} size={13} />}
            onClick={() => onCleanupOpenChange(true)}
          >
            {cleanup.running
              ? t('sessions.compareCleaning')
              : plan.length > 0
                ? t('sessions.compareCleanupOpen', { count: plan.length })
                : t('sessions.compareCleanupDoneCount', { count: removed.length })}
          </Button>
        )}
      </div>
    </section>

    <SidePanel
      open={cleanupOpen}
      size="medium"
      suspended={!visible}
      title={t('sessions.compareCleanupTitle')}
      hint={plan.length ? t('sessions.compareCleanupDesc') : undefined}
      fallbackFocus={() => document.querySelector<HTMLElement>('[data-compare-cleanup-open], [data-compare-adopted-twiglane], [data-compare-workspace]')}
      onClose={() => onCleanupOpenChange(false)}
      footer={plan.length > 0 ? <>
        <Button size="sm" variant="ghost" data-compare-check-again="" disabled={busy} icon={<Icon name="refresh" size={13} />} onClick={finish.recheck}>
          {t('sessions.compareRecheck')}
        </Button>
        <span className={styles.footerGap} />
        <Button
          size="sm"
          variant="danger"
          data-compare-cleanup-submit=""
          loading={cleanup.running}
          disabled={busy || !targets.length}
          icon={<Icon name="trash" size={13} />}
          onClick={() => void finish.run(targets)}
        >
          {cleanup.running ? t('sessions.compareCleaning') : t('sessions.compareCleanupSelected', { count: targets.length })}
        </Button>
      </> : <>
        <span className={styles.footerGap} />
        <Button size="sm" onClick={() => onCleanupOpenChange(false)}>{t('common.dialog.close')}</Button>
      </>}
    >
      <WorktreeCleanupList
        plan={plan}
        cleanup={cleanup}
        kept={kept}
        busy={busy}
        confirmed={finish.confirmed}
        checked={finish.checked}
        dataPrefix="compare"
        onKeep={onKeep}
        onConfirm={finish.confirm}
        onRetry={finish.retry}
        onCloseSession={finish.closeSession}
      />
    </SidePanel>
  </>;
}

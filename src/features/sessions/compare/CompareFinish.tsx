import { useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { SidePanel } from '../../../components/SidePanel';
import { Button } from '../../../components/ui';
import { PageVisibility } from '../../../lib/pageVisibility';
import { displayPath } from '../../../lib/paths';
import type { CompareCandidateRecord, RejectedCleanupPlanItem } from './compareGroupModel';
import type { CompareCleanupState, SessionsRead } from './compareWorkspaceModel';
import type { useCompareCleanup } from './useCompareCleanup';
import styles from './CompareWorkspace.module.css';

type Finish = ReturnType<typeof useCompareCleanup>;

const BLOCKED: Record<string, string> = {
  unmanaged_worktree: 'sessions.compareCleanupUnmanaged',
  other_sessions_running: 'sessions.compareCleanupBlocked',
  adopted_worktree: 'sessions.compareCleanupShared',
};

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
      <div className={styles.cleanup} data-compare-cleanup-section="">
        {removed.length > 0 && <div role="status" data-compare-cleanup-done="">
          {removed.map(([id, item]) => <p key={id} className={styles.removed}><Icon name="check" size={12} />{t('sessions.compareCleanupRemoved', { name: item.label })}<code>{displayPath(item.path)}</code></p>)}
        </div>}
        {plan.map((item) => <CleanupRow key={item.candidateId} item={item} result={cleanup.results[item.candidateId]} kept={kept.includes(item.candidateId)} finish={finish} onKeep={onKeep} />)}
        {!plan.length && !removed.length && <p className={styles.quiet}>{t('sessions.compareCleanupNothing')}</p>}
        {cleanup.error && <p className={styles.failure} role="alert" data-compare-cleanup-error="">{cleanup.error}</p>}
      </div>
    </SidePanel>
  </>;
}

function CleanupRow({ item, result, kept, finish, onKeep }: {
  item: RejectedCleanupPlanItem;
  result?: CompareCleanupState['results'][string];
  kept: boolean;
  finish: Finish;
  onKeep: (id: string, keep: boolean) => void;
}) {
  const { t } = useTranslation();
  const { inspection, blockedReason, candidateId: id } = item;
  const { busy } = finish;
  const read = finish.checked(id);
  const files = inspection?.dirtyFiles ?? [];
  const commits = inspection?.unmergedCommits ?? [];
  const ownSession = blockedReason === 'other_sessions_running' && !!item.sessionId
    && inspection?.otherRunningSessions.length === 1 && inspection.otherRunningSessions[0] === item.sessionId;
  const failed = result && result.outcome !== 'removed';
  return <div className={styles.cleanupRow} data-compare-cleanup-row={id}>
    <div className={styles.cleanupHead}>
      <label>
        <input type="checkbox" checked={!kept && !blockedReason} disabled={!!blockedReason || busy} onChange={(event) => onKeep(id, !event.target.checked)} />
        <strong>{item.label}</strong>
      </label>
      {ownSession && <Button size="sm" disabled={busy} data-compare-close-session={item.sessionId} onClick={() => void finish.closeSession(item)}>{t('sessions.compareCloseSession')}</Button>}
      {(failed || (blockedReason === 'inspection_unavailable' && read)) && <Button size="sm" data-compare-cleanup-retry={id} disabled={busy}
        icon={<Icon name="refresh" size={13} />} onClick={() => void finish.retry(item)}>{t('sessions.acpDiffErrorRetry')}</Button>}
    </div>
    <dl className={styles.losses} data-compare-cleanup-losses="">
      <dt>{t('sessions.compareLossFolder')}</dt><dd><code>{displayPath(item.worktreePath)}</code></dd>
      {(inspection?.branch || item.branch) && <><dt>{t('sessions.compareLossBranch')}</dt><dd><code>{inspection?.branch || item.branch}</code></dd></>}
      {files.length > 0 && <><dt>{t('sessions.worktreeCloseDirtyFiles', { count: files.length })}</dt>
        <dd tabIndex={0}><ul>{files.map((file, index) => <li key={index}><code>{file}</code></li>)}</ul></dd></>}
      {commits.length > 0 && <><dt>{t('sessions.worktreeCloseUnmergedCommits', { count: commits.length })}</dt>
        <dd tabIndex={0}><ul>{commits.map((commit, index) => <li key={index}><code>{commit}</code></li>)}</ul></dd></>}
    </dl>
    {(files.length >= 40 || commits.length >= 9) && <p className={styles.quiet}>{t('sessions.worktreeLimited')}</p>}
    {blockedReason ? <p className={styles.warn}>{t(BLOCKED[blockedReason] ?? (read ? 'sessions.compareCheckFailed' : 'sessions.compareChecking'))}</p>
      : !item.requiresForceConfirm ? <p className={styles.quiet}>{t('sessions.compareCleanupClean')}</p>
        : !kept && <label className={styles.consent}>
          <input type="checkbox" data-compare-confirm-dirty={id} checked={finish.confirmed.has(id)} disabled={busy} onChange={(event) => finish.confirm(id, event.target.checked)} />
          <span>{t('sessions.compareCleanupConfirmDirty')}</span>
        </label>}
    {failed && <p className={result.outcome === 'failed' ? styles.failure : styles.warn} role="alert" data-compare-cleanup-item-error={id}>
      {result.outcome === 'failed' ? t('sessions.compareCleanupFailed', { reason: result.detail }) : t('sessions.compareCleanupSkipped')}
    </p>}
  </div>;
}

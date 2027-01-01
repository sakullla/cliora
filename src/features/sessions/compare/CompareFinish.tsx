import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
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

/** After a candidate was adopted: hand it to the review, then remove what the others left. */
export function CompareFinish({ adopted, reviewable, sessionsRead, reviewed, kept, cleanup, finish, onKeep, onReview }: {
  adopted: CompareCandidateRecord;
  reviewable: boolean;
  sessionsRead: SessionsRead;
  reviewed: boolean;
  kept: readonly string[];
  cleanup: CompareCleanupState;
  finish: Finish;
  onKeep: (id: string, keep: boolean) => void;
  onReview: () => void;
}) {
  const { t } = useTranslation();
  const { plan, busy } = finish;
  const targets = plan.filter((item) => !item.blockedReason && !kept.includes(item.candidateId));
  const removed = Object.entries(cleanup.results).filter(([, item]) => item.outcome === 'removed');
  const second = reviewed || (!reviewable && sessionsRead === 'known');

  return <section className={styles.finish} data-compare-adopted-chain="" aria-label={t('sessions.compareAdoptedNextTitle', { label: adopted.label })}>
    <h3>{t('sessions.compareAdoptedNextTitle', { label: adopted.label })}</h3>
    <div className={styles.step} data-compare-step="review" data-done={reviewed || undefined}>
      <span className={styles.stepMark} aria-hidden="true">{reviewed ? <Icon name="check" size={12} /> : 1}</span>
      <div className={styles.stepText}>
        <strong>{t('sessions.compareReviewStep')}</strong>
        <span className={styles.quiet}>{t(!reviewable ? sessionsRead === 'loading' ? 'sessions.compareSessionsLoading' : sessionsRead === 'failed' ? 'sessions.compareReplyUnread' : 'sessions.compareReviewClosed' : reviewed ? 'sessions.compareReviewOpened' : 'sessions.compareReviewHint')}</span>
      </div>
      {reviewable && <Button size="sm" variant={second ? 'secondary' : 'primary'} data-compare-adopted-twiglane="" icon={<Icon name="arrowUpRight" size={13} />} onClick={onReview}>
        {t('sessions.compareAdoptedTwiglane')}
      </Button>}
    </div>
    <div className={styles.step} data-compare-step="cleanup" data-done={!plan.length || undefined}>
      <span className={styles.stepMark} aria-hidden="true">{plan.length ? 2 : <Icon name="check" size={12} />}</span>
      <div className={styles.stepText}>
        <strong>{t('sessions.compareCleanupTitle')}</strong>
        <span className={styles.quiet}>{t(plan.length ? 'sessions.compareCleanupDesc' : 'sessions.compareCleanupNothing')}</span>
      </div>
    </div>
    {(plan.length > 0 || removed.length > 0) && <div className={styles.cleanup} data-compare-cleanup-section="">
      {removed.length > 0 && <div role="status" data-compare-cleanup-done="">
        {removed.map(([id, item]) => <p key={id} className={styles.removed}><Icon name="check" size={12} />{t('sessions.compareCleanupRemoved', { name: item.label })}<code>{displayPath(item.path)}</code></p>)}
      </div>}
      {plan.map((item) => <CleanupRow key={item.candidateId} item={item} result={cleanup.results[item.candidateId]} kept={kept.includes(item.candidateId)} finish={finish} onKeep={onKeep} />)}
      {cleanup.error && <p className={styles.failure} role="alert" data-compare-cleanup-error="">{cleanup.error}</p>}
      {plan.length > 0 && <div className={styles.cleanupFoot}>
        <Button size="sm" variant="ghost" data-compare-check-again="" disabled={busy} icon={<Icon name="refresh" size={13} />} onClick={finish.recheck}>{t('sessions.compareRecheck')}</Button>
        <Button size="sm" variant={second ? 'danger' : 'secondary'} data-compare-cleanup-submit="" loading={cleanup.running} disabled={busy || !targets.length}
          icon={<Icon name="trash" size={13} />} onClick={() => void finish.run(targets)}>
          {cleanup.running ? t('sessions.compareCleaning') : t('sessions.compareCleanupSelected', { count: targets.length })}
        </Button>
      </div>}
    </div>}
  </section>;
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

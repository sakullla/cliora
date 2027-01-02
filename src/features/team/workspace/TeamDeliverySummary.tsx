import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button } from '../../../components/ui';
import type { TeamMemberRecord, TeamOverview, TeamTaskRecord } from '../../../types/team';
import { computeCoordinationOverhead, formatReportedUsd, isTeamTerminal } from '../teamModel';
import type { TeamAggregatedChanges } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

function formatElapsed(createdAt: number, updatedAt: number, terminal: boolean): string {
  const end = terminal && updatedAt > createdAt ? updatedAt : Date.now();
  const secs = Math.max(0, Math.round((end - createdAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

type Props = {
  overview: TeamOverview;
  completedTasks: readonly TeamTaskRecord[];
  aggregatedChanges: TeamAggregatedChanges;
  cleanupCount: number;
  busy: string;
  onCompleteTeam: () => void;
  onOpenChanges: () => void;
  onViewMemberChanges?: (memberId: string) => void;
  onReviewTwiglane?: () => void;
  onOpenCleanup: () => void;
  onOpenTask: (taskId: string) => void;
};

/**
 * Team delivery summary and acceptance handoff card shown when all non-cancelled tasks
 * are complete or the team has reached a terminal state (R4, R6).
 */
export function TeamDeliverySummary({
  overview,
  completedTasks,
  aggregatedChanges,
  cleanupCount,
  busy,
  onCompleteTeam,
  onOpenChanges,
  onViewMemberChanges,
  onReviewTwiglane,
  onOpenCleanup,
  onOpenTask,
}: Props) {
  const { t } = useTranslation();
  const { team, members } = overview;
  const overhead = computeCoordinationOverhead(overview);
  const terminal = isTeamTerminal(team.status);

  if (!overhead.allTasksCompleted && !terminal) return null;

  const hasTerminalMember = members.some((member: TeamMemberRecord) => member.launchMode === 'terminal');
  const highlights = completedTasks.filter((task) => task.resultSummary.trim().length > 0).slice(0, 6);
  const verifiedDone = completedTasks.filter((task) => task.status === 'completed' && task.verificationGate != null);
  const commandPassed = verifiedDone.filter((task) => task.verificationGate?.kind === 'command').length;
  const reviewerPassed = verifiedDone.filter((task) => task.verificationGate?.kind === 'reviewer').length;
  const pendingVerify = overview.tasks.filter((task) => task.status === 'verifying' || task.status === 'waiting_human').length;
  const verificationText = verifiedDone.length > 0 && commandPassed > 0 && reviewerPassed > 0
    ? t('sessions.teamDeliveryVerificationSplit', { total: verifiedDone.length, command: commandPassed, reviewer: reviewerPassed })
    : reviewerPassed > 0
      ? t('sessions.teamDeliveryVerificationReviewPassed', { count: reviewerPassed })
      : verifiedDone.length > 0
        ? t('sessions.teamDeliveryVerificationPassed', { count: verifiedDone.length })
        : pendingVerify > 0
          ? t('sessions.teamDeliveryVerificationPending', { count: pendingVerify })
          : t('sessions.teamDeliveryVerificationNone');

  const memberChangeEntries = members
    .map((member) => ({ member, stats: aggregatedChanges.byMember[member.id] }))
    .filter((entry): entry is { member: TeamMemberRecord; stats: NonNullable<typeof entry.stats> } =>
      !!entry.stats?.available && entry.stats.changedFiles > 0,
    );

  const elapsed = formatElapsed(team.createdAt, team.updatedAt, terminal);
  const heading = team.status === 'completed'
    ? t('sessions.teamDeliveryCompletedTitle')
    : team.status === 'disbanded'
      ? t('sessions.teamDeliveryDisbandedTitle')
      : team.status === 'failed'
        ? t('sessions.teamDeliveryFailedTitle')
        : t('sessions.teamDeliveryReadyTitle');

  return (
    <section className={styles.deliveryCard} data-team-delivery-summary="" aria-label={heading}>
      <div className={styles.deliveryHead}>
        <div className={styles.deliveryTitleWrap}>
          <span className={styles.deliveryIcon} data-tone={team.status === 'failed' ? 'bad' : 'live'} aria-hidden="true">
            <Icon name={team.status === 'failed' ? 'alert' : 'check'} size={15} />
          </span>
          <div>
            <h3 className={styles.deliveryTitle}>{heading}</h3>
            <p className={styles.quiet}>
              {t(
                terminal ? 'sessions.teamDeliveryTerminalHint' : 'sessions.teamDeliveryReadyHint',
                { done: overhead.completedTasks, total: overhead.totalTasks },
              )}
            </p>
          </div>
        </div>
        <div className={styles.deliveryActions}>
          {!terminal && overhead.allTasksCompleted && (
            <Button
              size="sm"
              variant="secondary"
              disabled={!!busy}
              loading={busy === 'complete'}
              icon={<Icon name="check" size={13} />}
              data-team-delivery-complete=""
              onClick={onCompleteTeam}
            >
              {t('sessions.teamAcceptComplete')}
            </Button>
          )}
          <Button
            size="sm"
            variant={terminal ? 'secondary' : 'ghost'}
            icon={<Icon name="gitCompare" size={13} />}
            data-team-delivery-changes=""
            onClick={onOpenChanges}
          >
            {t('sessions.teamViewAllChanges')}
          </Button>
          {onReviewTwiglane && (
            <Button
              size="sm"
              variant={terminal ? 'primary' : 'ghost'}
              icon={<Icon name="arrowUpRight" size={13} />}
              data-team-delivery-twiglane=""
              onClick={onReviewTwiglane}
            >
              {t('sessions.teamReviewTwiglane')}
            </Button>
          )}
          {cleanupCount > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon name="gitWorktree" size={13} />}
              data-team-delivery-cleanup=""
              onClick={onOpenCleanup}
            >
              {t('sessions.teamCleanupWorktreesCount', { count: cleanupCount })}
            </Button>
          )}
        </div>
      </div>

      <div className={styles.deliveryFacts}>
        <span>{t('sessions.teamMetricProgress')}: <strong>{overhead.completedTasks}/{overhead.totalTasks}</strong></span>
        <span data-team-delivery-verification="">
          {t('sessions.teamDeliveryVerificationLabel')}: <strong>{verificationText}</strong>
        </span>
        <span>
          {t('sessions.teamView_changes')}:{' '}
          <strong>
            {t('sessions.teamChangesFilesCount', { count: aggregatedChanges.totalFiles })}
            {aggregatedChanges.totalFiles > 0 && (
              <>
                {' '}
                <span className={styles.diffAdd}>+{aggregatedChanges.totalAdditions}</span>
                {' '}
                <span className={styles.diffDel}>-{aggregatedChanges.totalDeletions}</span>
              </>
            )}
          </strong>
        </span>
        <span>{t('sessions.teamMetricElapsed')}: <strong>{elapsed}</strong></span>
        <span>
          {t('sessions.teamMetricCost')}:{' '}
          <strong>{formatReportedUsd(overhead.estimatedCostUsd)}</strong>
          {hasTerminalMember && <span className={styles.quiet}> ({t('sessions.teamTerminalExcludedShort')})</span>}
        </span>
      </div>

      {memberChangeEntries.length > 0 && (
        <div className={styles.deliveryMemberChanges} data-team-delivery-member-changes="">
          <span className={styles.quiet}>{t('sessions.teamDeliveryMemberChangesTitle')}</span>
          <div className={styles.deliveryMemberList}>
            {memberChangeEntries.map(({ member, stats }) => (
              <button
                key={member.id}
                type="button"
                className={styles.deliveryMemberChip}
                data-team-delivery-member={member.id}
                onClick={() => (onViewMemberChanges ? onViewMemberChanges(member.id) : onOpenChanges())}
              >
                <ToolIcon toolId={member.toolId} size={13} />
                <span>{member.name}</span>
                <span className={styles.quiet}>{t('sessions.teamChangesFilesCount', { count: stats.changedFiles })}</span>
                <span className={styles.diffAdd}>+{stats.additions}</span>
                <span className={styles.diffDel}>-{stats.deletions}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {highlights.length > 0 && (
        <ul className={styles.deliveryResults} data-team-delivery-results="">
          {highlights.map((task) => (
            <li key={task.id}>
              <button type="button" className={styles.link} onClick={() => onOpenTask(task.id)}>
                {task.title}
              </button>
              <span className={styles.deliveryExcerpt}>{task.resultSummary}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

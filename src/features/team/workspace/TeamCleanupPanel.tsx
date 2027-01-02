import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
import { formatFailure } from '../../../lib/feedback';
import { native } from '../../../lib/native';
import type { TeamMemberRecord, TeamRecord } from '../../../types/team';
import {
  buildTeamCleanupCandidates, useWorktreeCleanup, type WorktreeCleanupPort,
} from '../../sessions/worktreeCleanup';
import { cleanupListPropsFromHandle, WorktreeCleanupList } from '../../sessions/WorktreeCleanupList';
import styles from '../TeamWorkspace.module.css';

type Props = {
  team: TeamRecord;
  members: readonly TeamMemberRecord[];
  open: boolean;
  port?: WorktreeCleanupPort;
  cleanedIds: ReadonlySet<string>;
  onCleaned: (ids: ReadonlySet<string>) => void;
  onClose: () => void;
};

/**
 * Safe worktree cleanup inspector drawer reusing Compare's `useWorktreeCleanup` and
 * `WorktreeCleanupList` (re-inspection before removal, dirty/unmerged force consent,
 * and running-session protection) (R4).
 */
export function TeamCleanupPanel({ team, members, open, port, cleanedIds, onCleaned, onClose }: Props) {
  const { t } = useTranslation();
  const [kept, setKept] = useState<string[]>([]);

  const candidates = useMemo(
    () => buildTeamCleanupCandidates(team, members, cleanedIds),
    [team, members, cleanedIds],
  );

  const resolvedPort = useMemo<WorktreeCleanupPort>(() => {
    const base: WorktreeCleanupPort = port ?? {
      inspect: (worktreePath) => native.inspectWorktreeCleanup(worktreePath),
      remove: (worktreePath, confirm, expected) => native.cleanupWorktree(worktreePath, confirm, expected),
      closeSession: (sessionId) => native.closeWorkbenchSession(sessionId),
    };
    return {
      ...base,
      onCleaned: (ids) => {
        base.onCleaned?.(ids);
        onCleaned(ids);
      },
    };
  }, [port, onCleaned]);

  const cleanup = useWorktreeCleanup({
    scopeKey: `team:${team.id}`,
    candidates,
    port: resolvedPort,
    enabled: open,
    protectedPaths: team.workspaceDir ? [team.workspaceDir] : [],
    texts: {
      changed: t('sessions.compareCleanupChanged'),
      confirm: (name) => t('sessions.compareCleanupConfirmNeeded', { name }),
    },
    explainError: (error) => formatFailure(error, t('sessions.compareCleanupChanged'), ''),
  });

  const selected = cleanup.plan.filter((item) => !item.blockedReason && !kept.includes(item.id));
  const pendingConsent = selected.some((item) => item.requiresForceConfirm && !cleanup.confirmed.has(item.id));

  function toggleKeep(id: string, keep: boolean) {
    setKept((prev) => (keep ? [...new Set([...prev, id])] : prev.filter((item) => item !== id)));
  }

  return (
    <div className={styles.cleanupDrawer} data-team-cleanup-panel="">
      <p className={styles.prose}>{t('sessions.teamCleanupIntro')}</p>
      <WorktreeCleanupList
        {...cleanupListPropsFromHandle(cleanup)}
        kept={kept}
        dataPrefix="team"
        emptyText={t('sessions.teamCleanupEmpty')}
        onKeep={toggleKeep}
      />
      <div className={styles.cleanupActions}>
        <Button
          size="sm"
          variant="ghost"
          disabled={cleanup.busy}
          icon={<Icon name="refresh" size={13} />}
          data-team-cleanup-recheck=""
          onClick={cleanup.recheck}
        >
          {t('sessions.teamCleanupRecheck')}
        </Button>
        <div className={styles.cleanupRight}>
          <Button size="sm" variant="ghost" disabled={cleanup.busy} onClick={onClose}>
            {t('common.dialog.close')}
          </Button>
          {cleanup.plan.length > 0 && (
            <Button
              size="sm"
              variant="primary"
              disabled={cleanup.busy || !selected.length || pendingConsent}
              loading={cleanup.busy}
              data-team-cleanup-run=""
              onClick={() => void cleanup.run(selected)}
            >
              {t('sessions.teamCleanupRemoveSelected', { count: selected.length })}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

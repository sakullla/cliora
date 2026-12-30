import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { displayPath, shortPath } from '../../lib/paths';
import type { WorktreeCleanupInspection } from '../../types/launch';
import styles from './WorktreeCloseDialog.module.css';

export type WorktreeOccupant = {
  id: string;
  label: string;
};

type Props = {
  open: boolean;
  worktreePath: string;
  branch?: string | null;
  inspection: WorktreeCleanupInspection | null;
  loading: boolean;
  busy: boolean;
  error?: string;
  /** When true (e.g. from Manage Worktrees), there is no active session being closed — only cleaning the worktree. */
  cleanupOnly?: boolean;
  occupants?: readonly WorktreeOccupant[];
  onClose: () => void;
  onCloseOnly?: () => void;
  onCloseAndClean: (force: boolean) => void;
  onOpenTwiglane?: () => void;
  onOpenTerminal?: () => void;
  onJumpSession?: (sessionId: string) => void;
  /** Re-inspects worktree cleanliness after an inline commit/merge/push in the dialog (R1). */
  onRefreshInspection?: () => void;
  /** Optional hook to delegate commit refinement or conflict resolution to the active session Agent. */
  onAskAgentPrompt?: (prompt: string) => void | Promise<void>;
};

export function WorktreeCloseDialog({
  open,
  worktreePath,
  branch,
  inspection,
  loading,
  busy,
  error = '',
  cleanupOnly = false,
  occupants = [],
  onClose,
  onCloseOnly,
  onCloseAndClean,
  onOpenTwiglane,
  onOpenTerminal,
  onJumpSession,
  onRefreshInspection,
}: Props) {
  const { t } = useTranslation();
  const [forceConfirmed, setForceConfirmed] = useState(false);

  useEffect(() => {
    setForceConfirmed(false);
  }, [open, worktreePath, inspection]);

  const effectiveBranch = inspection?.branch || branch || shortPath(displayPath(worktreePath));
  const occupiedCount = inspection?.otherRunningSessions.length ?? 0;
  const dirtyCount = inspection?.dirtyFiles.length ?? 0;
  const unmergedCount = inspection?.unmergedCommits.length ?? 0;
  const isOccupied = occupiedCount > 0;
  const isClean = Boolean(inspection?.managed && !isOccupied && inspection.cleanAndMerged && dirtyCount === 0 && unmergedCount === 0);
  const isDirtyOrUnmerged = Boolean(inspection?.managed && !isOccupied && !isClean);
  const unavailable = inspection && !inspection.managed;
  const message = error || (unavailable && (inspection.detail || t('sessions.worktreeCleanupFailed')));
  const retry = onRefreshInspection && <Button size="sm" variant="ghost" disabled={busy} onClick={onRefreshInspection}
    icon={<Icon name="refresh" size={13} />}>{t('sessions.worktreeRecheck')}</Button>;

  return (
    <GuideDialog
      open={open}
      title={cleanupOnly ? t(inspection?.missing ? 'sessions.worktreeForgetTitle' : 'sessions.worktreeCleanupConfirmTitle') : t('sessions.worktreeCloseTitle')}
      closeDisabled={busy}
      onClose={onClose}
    >
      <div
        className={styles.body}
        data-worktree-close-dialog=""
        data-state={loading ? 'loading' : !inspection || unavailable ? 'error' : isOccupied ? 'occupied' : isClean ? 'clean' : 'dirty'}
      >
        <div className={styles.meta}>
          <span className={styles.branchTag}>
            <Icon name="gitWorktree" size={13} />
            <strong>{effectiveBranch}</strong>
          </span>
          <span className={styles.path}>{displayPath(worktreePath)}</span>
        </div>

        {message && (
          <div className={styles.alert} role="alert" data-tone="danger">
            <Icon name="alert" size={14} />
            <span>{message}</span>
          </div>
        )}

        {loading ? (
          <p className={styles.loading} role="status">{t('sessions.worktreeCloseChecking')}</p>
        ) : inspection?.managed ? (
          <>
            {isOccupied && (
              <div className={styles.section} data-tone="warning">
                <p className={styles.summary}>
                  <Icon name="alert" size={14} />
                  <span>{t(cleanupOnly ? 'sessions.worktreeUsedSummary' : 'sessions.worktreeCloseOccupiedSummary', { count: occupiedCount })}</span>
                </p>
                <ul className={styles.detailList}>
                  {inspection.otherRunningSessions.map((id) => {
                    const match = occupants.find((item) => item.id === id);
                    return (
                      <li key={id} className={styles.occupantRow}>
                        <span>{match?.label || id}</span>
                        {onJumpSession && (
                          <Button
                            size="sm"
                            variant="ghost"
                            data-worktree-jump={id}
                            icon={<Icon name="arrowUpRight" size={12} />}
                            onClick={() => {
                              onClose();
                              onJumpSession(id);
                            }}
                          >
                            {t('sessions.worktreeCloseJumpSession')}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <div className={styles.actions}>
                  {retry}
                  {!cleanupOnly && onCloseOnly && (
                    <Button
                      size="sm"
                      variant="primary"
                      data-worktree-close-only=""
                      disabled={busy}
                      onClick={onCloseOnly}
                    >
                      {t('sessions.worktreeCloseActionCloseOnly')}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
                    {t('common.dialog.cancel')}
                  </Button>
                </div>
              </div>
            )}

            {isClean && (
              <div className={styles.section} data-tone="clean">
                <p className={styles.summary}>
                  <Icon name="check" size={14} />
                  <span>{t(inspection.missing ? 'sessions.worktreeMissingSummary' : 'sessions.worktreeCloseCleanSummary', { branch: effectiveBranch })}</span>
                </p>
                <div className={styles.actions}>
                  {cleanupOnly && <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>{t('common.dialog.cancel')}</Button>}
                  <Button
                    size="sm"
                    variant="danger"
                    data-worktree-close-and-clean=""
                    disabled={busy}
                    icon={<Icon name="trash" size={13} />}
                    onClick={() => onCloseAndClean(false)}
                  >
                    {cleanupOnly ? t(inspection.missing ? 'settings.worktrees.ledgerForget' : 'sessions.worktreeCleanupButton') : t('sessions.worktreeCloseActionCloseAndClean')}
                  </Button>
                  {!cleanupOnly && onCloseOnly && (
                    <Button
                      size="sm"
                      variant="secondary"
                      data-worktree-close-only=""
                      disabled={busy}
                      onClick={onCloseOnly}
                    >
                      {t('sessions.worktreeCloseActionCloseOnly')}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {isDirtyOrUnmerged && (
              <div className={styles.section} data-tone="danger">
                <p className={styles.summary}>
                  <Icon name="alert" size={14} />
                  <span>{dirtyCount || unmergedCount ? t('sessions.worktreeCloseDirtySummary') : inspection.detail || t('sessions.worktreeCloseDirtySummary')}</span>
                </p>
                {(dirtyCount > 0 || unmergedCount > 0) && <div className={styles.lists}>
                  {dirtyCount > 0 && <div>
                    <p className={styles.countBadge} data-dirty-count={dirtyCount}>{t('sessions.worktreeCloseDirtyFiles', { count: dirtyCount })}</p>
                    <ul className={styles.detailList} data-worktree-dirty-list="" tabIndex={0} aria-label={t('sessions.worktreeCloseDirtyFiles', { count: dirtyCount })}>
                      {inspection.dirtyFiles.map((file, i) => <li key={i}>{file}</li>)}
                    </ul>
                  </div>}
                  {unmergedCount > 0 && <div>
                    <p className={styles.countBadge} data-unmerged-count={unmergedCount}>{t('sessions.worktreeCloseUnmergedCommits', { count: unmergedCount })}</p>
                    <ul className={styles.detailList} data-worktree-unmerged-list="" tabIndex={0} aria-label={t('sessions.worktreeCloseUnmergedCommits', { count: unmergedCount })}>
                      {inspection.unmergedCommits.map((commit, i) => <li key={i}>{commit}</li>)}
                    </ul>
                  </div>}
                </div>}
                {(dirtyCount >= 40 || unmergedCount >= 9) && <p className={styles.loading}>{t('sessions.worktreeLimited')}</p>}

                <div className={cleanupOnly ? 'dialog-footer' : styles.safeActions}>
                  {retry}
                  {onOpenTwiglane && (
                    <Button
                      size="sm"
                      variant="primary"
                      data-worktree-route="twiglane"
                      disabled={busy}
                      icon={<Icon name="gitCompare" size={13} />}
                      onClick={() => {
                        onClose();
                        onOpenTwiglane();
                      }}
                    >
                      {t('sessions.worktreeCloseActionTwiglane')}
                    </Button>
                  )}
                  {onOpenTerminal && (
                    <Button
                      size="sm"
                      variant="secondary"
                      data-worktree-route="terminal"
                      disabled={busy}
                      icon={<Icon name="terminal" size={13} />}
                      onClick={() => {
                        onClose();
                        onOpenTerminal();
                      }}
                    >
                      {t('sessions.worktreeCloseActionTerminal')}
                    </Button>
                  )}
                  {!cleanupOnly && onCloseOnly && (
                    <Button
                      size="sm"
                      variant="ghost"
                      data-worktree-close-only=""
                      disabled={busy}
                      onClick={onCloseOnly}
                    >
                      {t('sessions.worktreeCloseActionCloseOnly')}
                    </Button>
                  )}
                  {(cleanupOnly || !onCloseOnly) && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
                      {t('common.dialog.cancel')}
                    </Button>
                  )}
                  {cleanupOnly && (
                    <Button
                      size="sm"
                      variant="danger"
                      className={styles.forceBtn}
                      data-worktree-force-clean=""
                      disabled={busy}
                      icon={<Icon name="trash" size={13} />}
                      onClick={() => onCloseAndClean(true)}
                    >
                      {t('sessions.worktreeCleanupConfirm')}
                    </Button>
                  )}
                </div>
                {!cleanupOnly && <div className={styles.forceBox}>
                      <label className={styles.forceCheck}>
                        <input
                          type="checkbox"
                          data-worktree-force-check=""
                          checked={forceConfirmed}
                          disabled={busy}
                          onChange={(event) => setForceConfirmed(event.target.checked)}
                        />
                        <span>{t('sessions.worktreeCloseForceConfirmLabel')}</span>
                      </label>
                      <Button
                        size="sm"
                        variant="secondary"
                        className={styles.forceBtn}
                        data-worktree-force-clean=""
                        disabled={busy || !forceConfirmed}
                        icon={<Icon name="trash" size={13} />}
                        onClick={() => onCloseAndClean(true)}
                      >
                        {t('sessions.worktreeCloseActionForce')}
                      </Button>
                </div>}
              </div>
            )}
          </>
        ) : (
          <div className={styles.actions}>
            {retry}
            {!cleanupOnly && onCloseOnly && (
              <Button size="sm" variant="primary" data-worktree-close-only="" disabled={busy} onClick={onCloseOnly}>
                {t('sessions.worktreeCloseActionCloseOnly')}
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.dialog.cancel')}
            </Button>
          </div>
        )}
      </div>
    </GuideDialog>
  );
}

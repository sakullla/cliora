import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { displayPath, shortPath } from '../../lib/paths';
import type { WorktreeCleanupInspection } from '../../types/launch';
import { AcpGitDeliveryPanel } from './acp/AcpGitDeliveryPanel';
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
  onOpenIde?: () => void;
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
  onOpenIde,
  onJumpSession,
  onRefreshInspection,
  onAskAgentPrompt,
}: Props) {
  const { t } = useTranslation();
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [deliveryExpanded, setDeliveryExpanded] = useState(false);

  useEffect(() => {
    if (!open) {
      setForceConfirmed(false);
      setDeliveryExpanded(false);
    }
  }, [open, worktreePath]);

  const effectiveBranch = inspection?.branch || branch || shortPath(displayPath(worktreePath));
  const occupiedCount = inspection?.otherRunningSessions.length ?? 0;
  const dirtyCount = inspection?.dirtyFiles.length ?? 0;
  const unmergedCount = inspection?.unmergedCommits.length ?? 0;
  const isOccupied = occupiedCount > 0;
  const isClean = Boolean(inspection && !isOccupied && inspection.cleanAndMerged && dirtyCount === 0 && unmergedCount === 0);
  const isDirtyOrUnmerged = Boolean(inspection && !isOccupied && !isClean);

  return (
    <GuideDialog
      open={open}
      title={cleanupOnly ? t('sessions.worktreeCleanupConfirmTitle') : t('sessions.worktreeCloseTitle')}
      closeDisabled={busy}
      onClose={onClose}
    >
      <div
        className={styles.body}
        data-worktree-close-dialog=""
        data-state={loading ? 'loading' : isOccupied ? 'occupied' : isClean ? 'clean' : 'dirty'}
      >
        <div className={styles.meta}>
          <span className={styles.branchTag}>
            <Icon name="gitWorktree" size={13} />
            <strong>{effectiveBranch}</strong>
          </span>
          <code className={styles.path} title={displayPath(worktreePath)}>
            {shortPath(displayPath(worktreePath))}
          </code>
        </div>

        {error && (
          <div className={styles.alert} role="alert" data-tone="danger">
            <Icon name="alert" size={14} />
            <span>{error}</span>
          </div>
        )}

        {loading ? (
          <p className={styles.loading} role="status">{t('sessions.worktreeCloseChecking')}</p>
        ) : inspection ? (
          <>
            {isOccupied && (
              <div className={styles.section} data-tone="warning">
                <p className={styles.summary}>
                  <Icon name="alert" size={14} />
                  <span>{t('sessions.worktreeCloseOccupiedSummary', { count: occupiedCount })}</span>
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
                  <span>{t('sessions.worktreeCloseCleanSummary', { branch: effectiveBranch })}</span>
                </p>
                <div className={styles.actions}>
                  <Button
                    size="sm"
                    variant="primary"
                    data-worktree-close-and-clean=""
                    disabled={busy}
                    icon={<Icon name="trash" size={13} />}
                    onClick={() => onCloseAndClean(false)}
                  >
                    {t('sessions.worktreeCloseActionCloseAndClean')}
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
                  <span>{inspection.detail || t('sessions.worktreeCloseDirtySummary')}</span>
                </p>
                <div className={styles.badges}>
                  {dirtyCount > 0 && (
                    <span className={styles.countBadge} data-dirty-count={dirtyCount}>
                      {t('sessions.worktreeCloseDirtyFiles', { count: dirtyCount })}
                    </span>
                  )}
                  {unmergedCount > 0 && (
                    <span className={styles.countBadge} data-unmerged-count={unmergedCount}>
                      {t('sessions.worktreeCloseUnmergedCommits', { count: unmergedCount })}
                    </span>
                  )}
                </div>

                {dirtyCount > 0 && (
                  <ul className={styles.detailList} data-worktree-dirty-list="">
                    {inspection.dirtyFiles.slice(0, 8).map((file) => (
                      <li key={file}><code>{file}</code></li>
                    ))}
                    {dirtyCount > 8 && <li className={styles.more}>… +{dirtyCount - 8}</li>}
                  </ul>
                )}

                {unmergedCount > 0 && (
                  <ul className={styles.detailList} data-worktree-unmerged-list="">
                    {inspection.unmergedCommits.slice(0, 5).map((commit) => (
                      <li key={commit}><code>{commit}</code></li>
                    ))}
                    {unmergedCount > 5 && <li className={styles.more}>… +{unmergedCount - 5}</li>}
                  </ul>
                )}

                <div className={styles.safeActions}>
                  <Button
                    size="sm"
                    variant="primary"
                    data-worktree-route="git-delivery"
                    disabled={busy}
                    icon={<Icon name="gitWorktree" size={13} />}
                    onClick={() => setDeliveryExpanded((v) => !v)}
                  >
                    {t('sessions.worktreeCloseDeliveryToggle')}
                  </Button>
                  {onOpenTwiglane && (
                    <Button
                      size="sm"
                      variant="secondary"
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
                  {onOpenIde && (
                    <Button
                      size="sm"
                      variant="secondary"
                      data-worktree-route="ide"
                      disabled={busy}
                      icon={<Icon name="arrowUpRight" size={13} />}
                      onClick={() => {
                        onOpenIde();
                      }}
                    >
                      {t('sessions.worktreeCloseActionIde')}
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
                </div>

                {deliveryExpanded && (
                  <AcpGitDeliveryPanel
                    directory={worktreePath}
                    variant="dialog"
                    defaultSection={unmergedCount > 0 && dirtyCount === 0 ? 'merge' : 'commit'}
                    onGitChanged={onRefreshInspection}
                    onAskAgentPrompt={onAskAgentPrompt}
                    onRequestCleanupWorktree={() => onCloseAndClean(false)}
                  />
                )}

                <div className={styles.forceBox}>
                  {cleanupOnly ? (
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
                  ) : (
                    <>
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
                    </>
                  )}
                </div>
              </div>
            )}
          </>
        ) : (
          <div className={styles.actions}>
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

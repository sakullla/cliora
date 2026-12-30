import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Button } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { native } from '../../lib/native';
import { displayPath } from '../../lib/paths';
import { useToastContext } from '../../lib/toast';
import type { WorktreeCleanupInspection, WorktreeLedgerEntry } from '../../types/launch';
import { WorktreeCloseDialog, type WorktreeOccupant } from './WorktreeCloseDialog';
import { inspectedTarget, sameInspection } from './worktreeInspection';
import styles from './WorktreeCloseDialog.module.css';

type Row = WorktreeLedgerEntry;
type Check = {
  row: Row;
  inspection: WorktreeCleanupInspection | null;
  loading: boolean;
  error: string;
};
type Batch = { rows: Row[]; completed: number; skipped: Row[] };

/** Shared by the repository dialog and Settings. Opening a row is read-only. */
export function useWorktreeCleanup(refresh: () => void, occupants?: readonly WorktreeOccupant[]) {
  const { t } = useTranslation();
  const toast = useToastContext();
  const [check, setCheck] = useState<Check | null>(null);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [busy, setBusy] = useState(false);
  const review = useRef(0);
  useEffect(() => () => { review.current++; }, []);
  const failureText = (failure: unknown) => formatFailure(failure, t('sessions.worktreeCleanupFailed'), t('sessions.failureHint'));

  async function inspect(row: Row, message = '') {
    const epoch = ++review.current;
    setCheck({ row, inspection: null, loading: true, error: '' });
    try {
      const result = await native.inspectWorktreeCleanup(row.worktreePath, null);
      if (epoch !== review.current) return;
      if (!inspectedTarget(result, row)) {
        setCheck({ row, inspection: null, loading: false, error: t('settings.worktrees.targetChanged') });
        void refresh();
        return;
      }
      setCheck({ row, inspection: result, loading: false, error: message });
    } catch (failure) {
      if (epoch === review.current) setCheck({ row, inspection: null, loading: false, error: failureText(failure) });
    }
  }

  async function remove(force: boolean) {
    if (busy || !check?.inspection || check.loading || check.inspection.otherRunningSessions.length) return;
    const { row, inspection } = check;
    const epoch = review.current;
    setBusy(true);
    try {
      if (force) {
        const fresh = await native.inspectWorktreeCleanup(row.worktreePath, null);
        if (epoch !== review.current) return;
        if (!inspectedTarget(fresh, row) || !sameInspection(inspection, fresh)) {
          await inspect(row, t('sessions.worktreeInspectionChanged'));
          return;
        }
      }
      const report = await native.cleanupWorktree(row.worktreePath, force, row);
      if (epoch !== review.current) return;
      if (report.needsConfirmation || !report.removed) {
        await inspect(row, t('sessions.worktreeInspectionChanged'));
        return;
      }
      setCheck(null);
      toast?.showNotice(t('settings.worktrees.ledgerRemoved', { count: 1 }));
      void refresh();
    } catch (failure) {
      if (epoch === review.current) {
        setCheck({ row, inspection: null, error: failureText(failure), loading: false });
        void refresh();
      }
    } finally { setBusy(false); }
  }

  // A batch is a frozen selection of missing directories. Never escalate to
  // force removal for a skipped row, even if the next entry is safe to remove.
  async function removeMissing() {
    if (!batch || busy || batch.completed) return;
    const epoch = review.current;
    const skipped: Row[] = [];
    setBusy(true);
    for (const [i, row] of batch.rows.entries()) {
      if (epoch !== review.current) return;
      try {
        const result = await native.cleanupWorktree(row.worktreePath, false, row);
        if (!result.removed || result.needsConfirmation) skipped.push(row);
      } catch {
        skipped.push(row);
      }
      if (epoch !== review.current) return;
      setBatch({ rows: batch.rows, completed: i + 1, skipped: [...skipped] });
    }
    setBusy(false);
    if (!skipped.length) {
      setBatch(null);
      toast?.showNotice(t('settings.worktrees.ledgerRemoved', { count: batch.rows.length }));
    }
    void refresh();
  }


  const dialog = check || batch ? <>
    <WorktreeCloseDialog open={!!check} cleanupOnly worktreePath={check?.row.worktreePath ?? ''} branch={check?.row.branch}
      inspection={check?.inspection ?? null} loading={!!check?.loading} busy={busy} error={check?.error}
      occupants={occupants}
      onClose={() => { review.current++; setCheck(null); }}
      onRefreshInspection={() => { if (check) void inspect(check.row); }}
      onCloseAndClean={force => void remove(force)} />
    <GuideDialog open={!!batch} title={t('settings.worktrees.batchTitle')} closeDisabled={busy} onClose={() => setBatch(null)}
      footer={batch && <>
        <Button variant="ghost" disabled={busy} onClick={() => setBatch(null)}>{t(batch.completed ? 'common.dialog.close' : 'common.dialog.cancel')}</Button>
        {(!batch.completed || busy) && <Button variant="danger" loading={busy} onClick={() => void removeMissing()}>
          {busy ? t('settings.worktrees.ledgerCleaning') + ' ' + batch.completed + ' / ' + batch.rows.length : t('settings.worktrees.ledgerForgetMissing', { count: batch.rows.length })}
        </Button>}
      </>}>
      {batch && <div className={styles.batch}>
        {batch.completed && !busy ? <p role="status">{t('settings.worktrees.batchSkipped', { removed: batch.completed - batch.skipped.length, count: batch.skipped.length })}</p>
          : <p>{t('settings.worktrees.batchDetail', { count: batch.rows.length })}</p>}
        <ul className={styles.targets}>{(batch.completed && !busy ? batch.skipped : batch.rows).map(row =>
          <li key={row.worktreePath}><strong>{row.branch}</strong><p>{displayPath(row.worktreePath)}</p></li>
        )}</ul>
      </div>}
    </GuideDialog>
  </> : null;
  return {
    dialog, busy, inspect,
    confirmMissing(rows: Row[]) {
      if (!busy && rows.length && rows.every(row => row.missing)) setBatch({ rows, completed: 0, skipped: [] });
    },
  };
}

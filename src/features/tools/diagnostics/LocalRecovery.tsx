import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StatusBanner } from '../../../components/StatusBanner';
import { Button, StatePanel } from '../../../components/ui';
import { errorMessage } from '../../../lib/feedback';
import { native } from '../../../lib/native';
import type { DoctorRun } from './doctorRun';
import styles from './Diagnostics.module.css';

export const PENDING_WRITES = 'config:pending-transactions';
type Reading = 'checking' | 'pending' | 'none' | 'failed';
type Outcome = { kind: 'restored' } | { kind: 'left'; count: number } | { kind: 'error'; detail: string } | null;

/**
 * Unfinished writes of this computer. Restoring puts files back, so it only ever starts with a press here.
 * Unfinished writes on a remote host have their own dialog and are not meant.
 */
export function LocalRecovery({ run }: { run: DoctorRun }) {
  const { t } = useTranslation();
  const [reading, setReading] = useState<Reading>('checking');
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const live = useRef(true);
  const turn = useRef(0);

  /** Reads whether something is left. The tools page may have restored it in the meantime. */
  async function look() {
    const mine = ++turn.current;
    let next: Reading = 'failed';
    try {
      const items = await run.refreshShared();
      if (items) next = items.some(item => item.id === PENDING_WRITES && item.severity !== 'ok') ? 'pending' : 'none';
    } catch { /* Said below; restoring stays possible. */ }
    if (live.current && mine === turn.current) setReading(next);
  }
  useEffect(() => {
    live.current = true;
    void look();
    return () => { live.current = false; };
  }, []);

  async function restore() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setOutcome(null);
    let result: Outcome;
    try {
      const left = await native.recoverNativeTransactions();
      if (!Array.isArray(left)) throw new TypeError('The recovery returned no list.');
      result = left.length ? { kind: 'left', count: left.length } : { kind: 'restored' };
    } catch (reason) { result = { kind: 'error', detail: errorMessage(reason) }; }
    if (live.current) setOutcome(result);
    // What the CLIs answered before is about files that may be different now.
    run.expire();
    // Also after a failure: part of the writes may be restored.
    await look();
    working.current = false;
    if (live.current) setBusy(false);
  }

  const restored = outcome?.kind === 'restored';
  return <div className={styles.recovery} data-local-recovery="">
    <p>{t('tools.doctor.recovery.what')}</p>
    {restored && reading !== 'pending' && reading !== 'failed' && <StatusBanner tone="success">{t('tools.doctor.recovery.restored')}</StatusBanner>}
    {outcome?.kind === 'left' && <StatusBanner tone="warning">{t('tools.doctor.recovery.left', { count: outcome.count })}</StatusBanner>}
    {outcome?.kind === 'error' && <StatusBanner tone="error">{t('tools.doctor.recovery.failed', { detail: outcome.detail })}</StatusBanner>}
    {reading === 'checking' ? <StatePanel state="loading" layout="inline" title={t('tools.doctor.recovery.checking')} />
      : reading === 'none' && !busy && outcome?.kind !== 'left' ? !restored && <StatePanel state="empty" layout="inline" icon="check" title={t('tools.doctor.recovery.none')} />
        : <>
          {reading === 'failed' && !busy && <StatusBanner tone="warning" action={<Button size="sm" onClick={() => { setReading('checking'); void look(); }}>{t('tools.doctor.runAgain')}</Button>}>{t(restored ? 'tools.doctor.recovery.restoredUnread' : 'tools.doctor.recovery.unread')}</StatusBanner>}
          {!(restored && !busy && reading === 'failed') && <>
            <p id="local-recovery-effect"><strong>{t('tools.doctor.recovery.effect')}</strong></p>
            <div className={styles.actions}>
              <Button variant="primary" loading={busy} aria-describedby="local-recovery-effect" onClick={() => void restore()}>{t(busy ? 'tools.doctor.recovery.restoring' : outcome ? 'tools.doctor.recovery.again' : 'tools.doctor.recovery.restore')}</Button>
            </div>
          </>}
        </>}
  </div>;
}

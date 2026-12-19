import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpSessionSnapshot } from '../../types/acp';
import { verificationEvidence } from './taskCenterModel';
import styles from './VerificationSummary.module.css';

const keys = {
  notRun: 'sessions.checksNotRun',
  unknown: 'sessions.checksUnknown',
  failed: 'sessions.checksFailed',
  passed: 'sessions.checksPassed',
} as const;

type Props = {
  snapshot?: AcpSessionSnapshot;
  scope?: ReadonlySet<string>;
  onLocate?: (itemId: string) => void;
};

/** Turn and unread summaries pass a scope. Compare and delivery use session history. */
export function VerificationSummary({ snapshot, scope, onLocate }: Props) {
  const { t } = useTranslation();
  const { state, checks, stale } = useMemo(() => verificationEvidence(snapshot, scope),
    [snapshot?.timeline, snapshot?.terminals, snapshot?.resume, scope]);
  const label = t(keys[state]);
  if (!checks.length) return <span className={styles.checks} data-verification={state}>{label}</span>;
  return <details className={styles.checks} data-verification={state}>
    <summary>{label} · {checks.length}{stale && ' · ' + t('sessions.checksStale')}</summary>
    <div className={styles.list}>
      {!scope && <span>{t('sessions.checksScope')}</span>}
      {checks.map((check, index) => <button type="button" key={index}
        className={styles.source} data-check-source={check.itemId} data-result={check.state}
        title={t('sessions.checkSource')} disabled={!onLocate} onClick={() => onLocate?.(check.itemId)}>
        <code>{check.command}</code>
        <span>{t(keys[check.state])}
          {check.signal && ' · ' + t('sessions.acpTerminalSignal', { signal: check.signal })}
          {check.exitCode != null && ' · ' + t('sessions.acpTerminalExit', { code: check.exitCode })}
          {' ↗'}
        </span>
      </button>)}
    </div>
  </details>;
}

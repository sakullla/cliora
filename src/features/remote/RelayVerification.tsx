import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { mobileRemote } from '../../lib/native';
import type { MobileDiagnosticStage, MobileRemoteStatus } from '../../types/mobileRemote';
import { copyTextSafe, formatUnixSeconds, resolveDiagnosticCodeKey } from './mobileRemoteHelpers';
import styles from './RelayVerification.module.css';

const stages = ['relay_health', 'relay_room', 'relay_host', 'relay_web', 'relay_device'] as const satisfies readonly MobileDiagnosticStage[];
type Stage = typeof stages[number];
type Result = { checkedAt: number; code: string; status: 'ok' | 'warn' | 'error' | 'unconfigured' };
type Report = Partial<Record<Stage, Result>>;

export function RelayVerification({
  status,
  onPair,
  onStatusChange,
}: {
  status: MobileRemoteStatus;
  onPair: () => void;
  onStatusChange?: (next: MobileRemoteStatus) => void;
}) {
  const { t, i18n } = useTranslation();
  const generation = useRef(0);
  const [results, setResults] = useState<Report>({});
  const [running, setRunning] = useState<Stage | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const { relay } = status;
  const { enabled, relayUrl, relayRoomId, updatedAt } = status.config;

  useEffect(() => {
    setResults({});
    setCopied(null);
    setRunning(null);
    return () => { generation.current++; };
  }, [enabled, relayUrl, relayRoomId, updatedAt]);

  const verify = async (steps: readonly Stage[], retry = false) => {
    const current = ++generation.current;
    setCopied(null);
    if (steps.length > 1) setResults({});
    let pendingRetry = retry;
    if (pendingRetry) {
      setRunning(steps[0] ?? 'relay_host');
      try {
        const next = await mobileRemote.reconnectRelay();
        if (generation.current !== current) return;
        onStatusChange?.(next);
        pendingRetry = false;
      } catch {
        if (generation.current !== current) return;
        // Fall back to `diagnose(..., true)` if reconnect command is unavailable.
      }
    }
    for (const stage of steps) {
      setRunning(stage);
      let result: Result;
      try {
        const retryStage = pendingRetry;
        pendingRetry = false;
        const { checks, checkedAt } = await mobileRemote.diagnose(stage, retryStage);
        const check = checks[0];
        // Older hosts ignore stage and return all paths. Only display scoped evidence.
        if (checks.length !== 1 || !check) throw new Error();
        const code = resolveDiagnosticCodeKey(check.code);
        result = {
          checkedAt: Number.isFinite(checkedAt) ? checkedAt : 0,
          status: code === 'unknown' || !['ok', 'warn', 'error', 'unconfigured'].includes(check.status) ? 'warn' : check.status,
          code,
        };
      } catch {
        result = { checkedAt: Math.floor(Date.now() / 1000), status: 'warn', code: 'unknown' };
      }
      if (generation.current !== current) return;
      setResults((previous) => ({ ...previous, [stage]: result }));
    }
    setRunning(null);
  };

  const preview = JSON.stringify({ transport: 'relay', checks: results }, null, 2);
  const explanation = (code: string) => t(`settings.mobileRemote.diagCode.${resolveDiagnosticCodeKey(code)}`);
  const format = (time?: number | null) => formatUnixSeconds(time, i18n.language);
  return (
    <section className={styles.verification} data-relay-verification="">
      {relay.state === 'error' && (
        <StatusBanner tone="warning" action={
          <Button variant="secondary" size="sm" disabled={!!running || !enabled} onClick={() => void verify(['relay_host'], true)}>
            {t('settings.mobileRemote.retryRelay')}
          </Button>
        }>
          {explanation(relay.error && resolveDiagnosticCodeKey(relay.error) !== 'unknown' ? relay.error : 'relay_disconnected')}
          {relay.lastResponseAt && <span> · {t('settings.mobileRemote.lastResponse', { time: format(relay.lastResponseAt) })}</span>}
          {relay.nextRetryAt ? (
            <>
              {(relay.maxRetryAttempts ?? 0) > 0 && (relay.retryAttempt ?? 0) > 0 && (
                <span> · {t('settings.mobileRemote.relayRetryProgress', { attempt: relay.retryAttempt, max: relay.maxRetryAttempts })}</span>
              )}
              <span> · {t('settings.mobileRemote.nextRetry', { time: format(relay.nextRetryAt) })}</span>
            </>
          ) : (
            <span> · {(relay.maxRetryAttempts ?? 0) > 0
              ? t('settings.mobileRemote.relayAutoRetryExhausted', { max: relay.maxRetryAttempts })
              : t('settings.mobileRemote.relayAutoRetryStopped')}</span>
          )}
        </StatusBanner>
      )}
      <details>
        <summary>{t('settings.mobileRemote.verifyRelay')}</summary>
        <p>{t('settings.mobileRemote.relayProbeHint')}</p>
        <div className={styles.actions}>
          <Button size="sm" variant="primary" disabled={!!running || !relayUrl} data-relay-run=""
            onClick={() => void verify(stages)}>
            {running ? t('settings.mobileRemote.diagnosing') : t('settings.mobileRemote.relayRun')}
          </Button>
          <Button size="sm" variant="secondary" disabled={!enabled || !status.running || !!status.listenError}
            onClick={onPair}>{t('settings.mobileRemote.relayGoPair')}</Button>
        </div>
        <ol aria-live="polite">
          {stages.map((stage) => {
            const result = results[stage];
            const title = t(`settings.mobileRemote.relayStep.${stage}`);
            return (
              <li key={stage} data-relay-step={stage} data-state={result?.status}>
                <div>
                  <strong>{title}</strong>
                  {result && <small> · {format(result.checkedAt)}</small>}
                  <p>{running === stage ? t('settings.mobileRemote.diagnosing') : result
                    ? explanation(result.code) : t('settings.mobileRemote.relayUnchecked')}</p>
                </div>
                <Button size="sm" variant="ghost" disabled={!!running || !relayUrl}
                  aria-label={t('settings.mobileRemote.relayRetest', { stage: title })}
                  onClick={() => void verify([stage])}>{t('settings.mobileRemote.relayCheck')}</Button>
              </li>
            );
          })}
        </ol>
        {Object.keys(results).length > 0 && (
          <details>
            <summary>{t('settings.mobileRemote.relayPreview')}</summary>
            <pre data-relay-preview="">{preview}</pre>
            <Button size="sm" variant="secondary" disabled={!!running}
              onClick={() => void copyTextSafe(preview).then(setCopied)}>
              {copied ? t('settings.mobileRemote.pairCopied') : t('settings.mobileRemote.relayCopyReport')}
            </Button>
            {copied === false && <p role="status">{t('settings.mobileRemote.relayCopyFailed')}</p>}
          </details>
        )}
      </details>
    </section>
  );
}

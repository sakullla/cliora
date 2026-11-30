import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { acpRateTracker, observeRate, rateSettlesIn, readRate } from './acpRate.ts';
import { formatTokens } from './acpView';
import styles from './acpComposer.module.css';

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** 48 tok/s; below ten keeps one decimal so a slow agent does not read as 0 or 1. */
function formatRate(rate: number): string {
  return rate < 10 ? rate.toFixed(1) : String(Math.round(rate));
}

/**
 * The agent's writing speed beside the context meter: "≈48 tok/s" while output streams,
 * then, quieter, the turn's average until the next turn writes. Hovering or focusing it
 * says what it measures and that it is an estimate (see acpRate.ts). Nothing is shown
 * until something was measured.
 */
export function AcpOutputRate({ snapshot }: { snapshot: Pick<AcpSessionSnapshot, 'id' | 'seq' | 'state' | 'timeline'> }) {
  const { t } = useTranslation();
  const [, setTick] = useState(0);
  const tracker = acpRateTracker(snapshot.id);
  // Read once per sequence; a render for any other reason changes nothing.
  observeRate(tracker, snapshot, now());
  const at = now();
  const rate = readRate(tracker, at);
  const settle = rateSettlesIn(tracker, at);
  // When the output pauses no snapshot arrives to say so: a timer turns the live figure
  // into the average once the pause is long enough to be one.
  useEffect(() => {
    if (settle == null) return undefined;
    const timer = setTimeout(() => setTick((tick) => tick + 1), settle);
    return () => clearTimeout(timer);
  }, [settle, snapshot.seq]);
  if (!rate) return null;
  const live = rate.live != null;
  const shown = rate.live ?? rate.average ?? 0;
  const tokens = formatTokens(Math.round(rate.tokens));
  const lines = [
    live ? t('sessions.acpRateLive', { rate: formatRate(rate.live!) }) : '',
    rate.average != null ? t(rate.current ? 'sessions.acpRateTurnAverage' : 'sessions.acpRatePreviousAverage', { rate: formatRate(rate.average) }) : '',
    t(rate.current ? 'sessions.acpRateTurnTokens' : 'sessions.acpRatePreviousTokens', { tokens }),
    t('sessions.acpRateEstimate'),
  ].filter(Boolean);
  const detail = lines.join(' · ');
  return <span
    className={`${styles.usage} ${styles.rate}`}
    data-acp-rate={live ? 'live' : 'average'}
    role="img"
    tabIndex={0}
    aria-label={t('sessions.acpRateLabel', { detail })}
  >
    <span className={styles.rateDot} aria-hidden="true" />
    <span className={styles.usageText} aria-hidden="true">{t('sessions.acpRateValue', { rate: formatRate(shown) })}</span>
    <span className={`${styles.usageTip} ${styles.rateTip}`} aria-hidden="true">{lines.join('\n')}</span>
  </span>;
}

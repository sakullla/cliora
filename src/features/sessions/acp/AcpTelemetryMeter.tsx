import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { acpRateTracker, observeRate, rateSettlesIn, readRate } from './acpRate.ts';
import { formatTokens, usageLevel } from './acpView';
import styles from './acpComposer.module.css';

const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** 48 tok/s; below ten keeps one decimal so a slow agent does not read as 0 or 1. */
function formatRate(rate: number): string {
  return rate < 10 ? rate.toFixed(1) : String(Math.round(rate));
}

/**
 * Unified compact telemetry meter fusing live output rate and context window usage (R8).
 * - Idle: cleanly renders only the compact context ring and usage figure (never leaves a
 *   misleading `≈XX tok/s` badge behind when waiting for input).
 * - Streaming: smoothly fuses live `≈XX tok/s` inside the same compact pill.
 * - Hover, focus, or click opens the unified detail card with exact context share, tokens,
 *   cost estimate, and live/average output speed.
 */
export function AcpTelemetryMeter({ snapshot, live, compact, inlineRate = true }: {
  snapshot: Pick<AcpSessionSnapshot, 'id' | 'seq' | 'state' | 'timeline' | 'info'>;
  live: boolean;
  compact: boolean;
  /** The figure fits beside the input's controls; without room only its pulse shows and the
   *  number stays in the detail card, so the speed never pushes a setting off the row. */
  inlineRate?: boolean;
}) {
  const { t } = useTranslation();
  const [, setTick] = useState(0);
  const [pinned, setPinned] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);

  const tracker = acpRateTracker(snapshot.id);
  if (live) observeRate(tracker, snapshot, now());
  const at = now();
  const rate = live ? readRate(tracker, at) : null;
  const settle = live ? rateSettlesIn(tracker, at) : null;

  useEffect(() => {
    if (settle == null) return undefined;
    const timer = window.setTimeout(() => setTick((tick) => tick + 1), settle);
    return () => window.clearTimeout(timer);
  }, [settle, snapshot.seq]);

  useEffect(() => {
    if (!pinned) return undefined;
    const close = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setPinned(false);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [pinned]);

  const usage = snapshot.info?.usage ?? null;
  const isStreamingState = live && (snapshot.state === 'running' || snapshot.state === 'stopping');
  const showLiveRate = isStreamingState && rate?.live != null;

  if (!usage && !showLiveRate) return null;

  const { ratio, high } = usage ? usageLevel(usage.used, usage.size) : { ratio: null, high: false };
  const percent = ratio == null ? null : Math.round(ratio * 100);
  const exact = usage
    ? (ratio == null
      ? t('sessions.acpUsageUsed', { used: usage.used.toLocaleString() })
      : t('sessions.acpUsagePercent', { used: usage.used.toLocaleString(), size: usage.size.toLocaleString(), percent }))
    : '';
  const cost = usage?.cost
    ? t('sessions.acpUsageCost', { amount: usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 4 }), currency: usage.cost.currency })
    : '';
  const usageLabel = usage
    ? (ratio == null
      ? formatTokens(usage.used)
      : compact ? `${percent}%` : `${formatTokens(usage.used)} / ${formatTokens(usage.size)}`)
    : '';
  // Near the limit the share itself is the warning (ADR-3), also where the label is tokens.
  const highPercent = usage && high && !compact && percent != null ? `${percent}%` : '';
  const filled = ratio == null ? 0 : Math.min(1, ratio) * CIRCUMFERENCE;

  const rateLines = rate
    ? [
      showLiveRate ? t('sessions.acpRateLive', { rate: formatRate(rate.live!) }) : '',
      rate.average != null ? t(rate.current ? 'sessions.acpRateTurnAverage' : 'sessions.acpRatePreviousAverage', { rate: formatRate(rate.average) }) : '',
      t(rate.current ? 'sessions.acpRateTurnTokens' : 'sessions.acpRatePreviousTokens', { tokens: formatTokens(Math.round(rate.tokens)) }),
    ].filter(Boolean)
    : [];

  const usageDetail = [exact, cost, high ? t('sessions.acpUsageHigh') : ''].filter(Boolean).join(' · ');
  const rateDetail = rateLines.join(' · ');
  const combinedDetail = [usageDetail, rateDetail].filter(Boolean).join(' · ');

  return <span
    ref={rootRef}
    className={`${styles.usage} ${styles.telemetry}`}
    data-acp-telemetry={showLiveRate ? 'streaming' : 'idle'}
    data-acp-usage={usage ? '' : undefined}
    data-acp-rate={showLiveRate ? 'live' : undefined}
    data-level={usage ? (high ? 'high' : 'normal') : undefined}
    data-open={pinned ? 'true' : undefined}
    role={usage ? 'meter' : 'status'}
    tabIndex={0}
    aria-label={usage ? t('sessions.acpTelemetryLabel') : t('sessions.acpRateLabel', { detail: rateDetail })}
    aria-expanded={pinned}
    aria-valuemin={usage ? 0 : undefined}
    aria-valuemax={usage && usage.size > 0 ? usage.size : undefined}
    aria-valuenow={usage ? usage.used : undefined}
    aria-valuetext={usage ? combinedDetail : undefined}
    onClick={() => setPinned((open) => !open)}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && pinned) {
        event.preventDefault();
        event.stopPropagation();
        setPinned(false);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        setPinned((open) => !open);
      }
    }}
  >
    {usage && <>
      {ratio != null && <svg className={styles.usageRing} width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        <circle className={styles.usageTrack} cx="7" cy="7" r={RADIUS} />
        <circle className={styles.usageFill} cx="7" cy="7" r={RADIUS} strokeDasharray={`${filled} ${CIRCUMFERENCE}`} transform="rotate(-90 7 7)" />
      </svg>}
      <span className={styles.usageText} aria-hidden="true">{usageLabel}</span>
      {highPercent && <span className={styles.usagePercent} data-acp-usage-percent="" aria-hidden="true">{highPercent}</span>}
    </>}
    {showLiveRate && <>
      {usage && <span className={styles.telemetrySep} data-acp-telemetry-sep="" aria-hidden="true" />}
      <span className={styles.telemetryRateInline} data-acp-telemetry-rate="" data-compact={inlineRate ? undefined : ''} aria-hidden="true">
        <span className={styles.rateDot} />
        {inlineRate && <span className={styles.usageText}>{t('sessions.acpRateValue', { rate: formatRate(rate!.live!) })}</span>}
      </span>
    </>}
    <span
      className={`${styles.usageTip} ${styles.telemetryTip}`}
      data-acp-telemetry-tip=""
      data-acp-usage-tip={usage ? '' : undefined}
      aria-hidden={!pinned}
      onClick={(event) => event.stopPropagation()}
    >
      {usage && <span className={styles.telemetryTipGroup}>
        <span className={styles.telemetryTipHeading}>{t('sessions.acpTelemetryContext')}</span>
        <span className={styles.telemetryTipLine}>{exact}{high ? ` · ${t('sessions.acpUsageHigh')}` : ''}</span>
        {ratio != null && <span className={styles.telemetryBar} aria-hidden="true">
          <span className={styles.telemetryBarFill} data-level={high ? 'high' : 'normal'} style={{ width: `${Math.min(100, Math.max(2, Math.round(ratio * 100)))}%` }} />
        </span>}
      </span>}
      {cost && <span className={styles.telemetryTipGroup}>
        <span className={styles.telemetryTipHeading}>{t('sessions.acpTelemetryCost')}</span>
        <span className={styles.telemetryTipLine}>{cost}</span>
      </span>}
      {rateLines.length > 0 && <span className={styles.telemetryTipGroup}>
        <span className={styles.telemetryTipHeading}>{t('sessions.acpTelemetryRate')}</span>
        {rateLines.map((line, index) => <span key={index} className={styles.telemetryTipLine}>{line}</span>)}
      </span>}
    </span>
  </span>;
}

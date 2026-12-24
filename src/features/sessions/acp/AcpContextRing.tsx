import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent as ReactFocusEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpUsage } from '../../../types/acp';
import { formatAcpRate, type AcpRateReading } from './acpRate';
import { formatTokens, usageLevel } from './acpView';
import styles from './acpComposer.module.css';

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const HOVER_OPEN_DELAY_MS = 120;
const HOVER_CLOSE_DELAY_MS = 220;

/**
 * Compact context-window usage ring and live output-speed indicator on the composer
 * action bar. Opens a rich detail popover on hover (with open/close grace bridge into
 * the popover), supports click-to-pin, keyboard focus, Esc, and outside-click close,
 * and shows exact used/total/remaining tokens, high-usage guidance, cost, live/average
 * estimated TPS, `/compact` (when declared by the agent), and "New conversation with summary".
 */
export function AcpContextRing({
  usage,
  rate,
  rateFits = true,
  compact,
  canCompact,
  busy,
  onCompact,
  onSummary,
}: {
  usage: AcpUsage | null | undefined;
  rate?: AcpRateReading | null;
  rateFits?: boolean;
  compact: boolean;
  canCompact: boolean;
  busy: boolean;
  onCompact?: () => void;
  onSummary?: () => void;
}) {
  const { t } = useTranslation();
  const [pinned, setPinned] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [focusOpen, setFocusOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const suppressFocusOpenRef = useRef(false);
  const popoverId = useId();

  const liveFormatted = rate?.streaming ? formatAcpRate(rate.live) : '';
  const hasLiveRate = Boolean(liveFormatted);
  const visible = Boolean(usage || hasLiveRate);
  const open = visible && (pinned || hoverOpen || focusOpen);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current != null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current != null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
  }, [clearCloseTimer, clearOpenTimer]);

  const closePopover = useCallback(() => {
    clearTimers();
    setPinned(false);
    setHoverOpen(false);
    setFocusOpen(false);
  }, [clearTimers]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    if (!visible) closePopover();
  }, [visible, closePopover]);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(null);
      return undefined;
    }
    const place = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const margin = 12;
      const vw = window.innerWidth;
      const maxWidth = Math.min(336, Math.max(220, vw - margin * 2));
      const popWidth = Math.min(maxWidth, Math.max(240, popoverRef.current?.offsetWidth ?? 280));
      const left = Math.min(Math.max(margin, rect.right - popWidth), Math.max(margin, vw - popWidth - margin));
      const bottom = Math.max(margin, window.innerHeight - rect.top + 8);
      setPopoverStyle({ position: 'fixed', left, right: 'auto', bottom, maxWidth });
    };
    place();
    const frame = requestAnimationFrame(place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, compact, usage?.used, usage?.size]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) closePopover();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      const focusInside = Boolean(rootRef.current?.contains(document.activeElement));
      const triggerFocused = document.activeElement === triggerRef.current;
      closePopover();
      if (focusInside && !triggerFocused && triggerRef.current) {
        suppressFocusOpenRef.current = true;
        triggerRef.current.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, closePopover]);

  if (!visible) return null;

  const { ratio, high } = usage ? usageLevel(usage.used, usage.size) : { ratio: null, high: false };
  const percent = ratio == null ? null : Math.min(100, Math.round(ratio * 100));
  const filled = ratio == null ? 0 : Math.min(1, ratio) * CIRCUMFERENCE;
  const remaining = usage && usage.size > 0 ? Math.max(0, usage.size - usage.used) : null;
  const exact = !usage
    ? ''
    : ratio == null
      ? t('sessions.acpUsageUsed', { used: usage.used.toLocaleString() })
      : t('sessions.acpUsagePercent', { used: usage.used.toLocaleString(), size: usage.size.toLocaleString(), percent });
  const cost = usage?.cost
    ? t('sessions.acpUsageCost', {
      amount: usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 4 }),
      currency: usage.cost.currency,
    })
    : '';
  const shortLabel = !usage
    ? ''
    : ratio == null
      ? formatTokens(usage.used)
      : `${percent}%`;

  const meta = usage?.meta ?? null;
  const metaTier = (meta?.tier ?? '').trim();
  const metaModels = (meta?.modelUsage ?? []).filter((entry) => Boolean(entry.model?.trim()));
  const hasTurnMeta = meta?.turnInputTokens != null || meta?.turnOutputTokens != null;
  const hasSubagentMeta = typeof meta?.subagentTokens === 'number' && meta.subagentTokens > 0;
  const hasUsageMeta = Boolean(metaTier || metaModels.length > 0 || hasTurnMeta || hasSubagentMeta);

  const turnAvgFormatted = formatAcpRate(rate?.turnAverage);
  const prevAvgFormatted = formatAcpRate(rate?.previousAverage);
  const turnTokens = rate?.turnTokens ?? 0;
  const prevTokens = rate?.previousTokens ?? 0;
  const hasRateDetails = Boolean(hasLiveRate || turnAvgFormatted || prevAvgFormatted || turnTokens > 0 || prevTokens > 0);

  const accessibleLabel = [
    exact,
    remaining != null ? t('sessions.acpUsageRemaining', { remaining: remaining.toLocaleString() }) : '',
    cost,
    metaTier ? t('sessions.acpUsageTier', { tier: metaTier }) : '',
    hasSubagentMeta ? t('sessions.acpUsageSubagentTokens', { tokens: formatTokens(meta!.subagentTokens!) }) : '',
    high ? t('sessions.acpUsageHigh') : '',
    hasLiveRate ? t('sessions.acpRateLive', { rate: liveFormatted }) : '',
    !hasLiveRate && turnAvgFormatted ? t('sessions.acpRateTurnAverage', { rate: turnAvgFormatted }) : '',
    !hasLiveRate && !turnAvgFormatted && prevAvgFormatted ? t('sessions.acpRatePreviousAverage', { rate: prevAvgFormatted }) : '',
  ].filter(Boolean).join(' · ') || t('sessions.acpTelemetryLabel');

  const closeAnd = (action?: () => void) => () => {
    closePopover();
    action?.();
  };

  const handlePointerEnter = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === 'touch') return;
    clearCloseTimer();
    if (open || openTimerRef.current != null) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setHoverOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const handlePointerLeave = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === 'touch') return;
    clearOpenTimer();
    if (pinned) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHoverOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handleTriggerClick = () => {
    clearTimers();
    if (pinned) {
      closePopover();
    } else {
      setPinned(true);
    }
  };

  const handleTriggerFocus = (event: ReactFocusEvent<HTMLButtonElement>) => {
    if (suppressFocusOpenRef.current) {
      suppressFocusOpenRef.current = false;
      return;
    }
    try {
      if (event.currentTarget.matches(':focus-visible')) setFocusOpen(true);
    } catch {
      setFocusOpen(true);
    }
  };

  const handleBlur = (event: ReactFocusEvent<HTMLSpanElement>) => {
    if (!rootRef.current?.contains(event.relatedTarget as Node | null)) {
      suppressFocusOpenRef.current = false;
      setFocusOpen(false);
    }
  };

  return (
    <span
      ref={rootRef}
      className={styles.contextRingWrap}
      data-acp-context-ring=""
      data-acp-usage={usage ? '' : undefined}
      data-level={high ? 'high' : 'normal'}
      data-open={open || undefined}
      data-pinned={pinned || undefined}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onBlur={handleBlur}
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.contextRingBtn}
        data-acp-context-trigger=""
        data-level={high ? 'high' : 'normal'}
        data-compact={compact || undefined}
        data-streaming={hasLiveRate || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={accessibleLabel}
        onClick={handleTriggerClick}
        onFocus={handleTriggerFocus}
      >
        {hasLiveRate && (
          <span
            className={styles.rateBadge}
            data-acp-rate={rateFits ? 'inline' : 'dot'}
            aria-hidden="true"
          >
            <span className={styles.rateDot} />
            {rateFits && (
              <span className={styles.rateText} data-acp-rate-text="">
                {t('sessions.acpRateValue', { rate: liveFormatted })}
              </span>
            )}
          </span>
        )}
        {hasLiveRate && usage && <span className={styles.contextRingSep} aria-hidden="true" />}
        {usage && (
          <>
            {ratio != null && (
              <svg className={styles.usageRing} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <circle className={styles.usageTrack} cx="8" cy="8" r={RADIUS} />
                <circle
                  className={styles.usageFill}
                  cx="8"
                  cy="8"
                  r={RADIUS}
                  strokeDasharray={`${filled} ${CIRCUMFERENCE}`}
                  transform="rotate(-90 8 8)"
                />
              </svg>
            )}
            <span className={styles.usageText} aria-hidden="true">{shortLabel}</span>
          </>
        )}
      </button>

      {open && (
        <div
          ref={popoverRef}
          id={popoverId}
          className={styles.contextRingPopover}
          style={popoverStyle ?? undefined}
          data-acp-context-popover=""
          data-pinned={pinned || undefined}
          role="dialog"
          aria-label={usage ? t('sessions.acpTelemetryContext') : t('sessions.acpTelemetryRate')}
        >
          {usage && (
            <div className={styles.contextRingStats}>
              <div className={styles.telemetryTipHead}>
                <span className={styles.telemetryTipHeading}>{t('sessions.acpTelemetryContext')}</span>
                {high && (
                  <span className={styles.telemetryHighBadge} data-acp-context-high="">
                    {t('sessions.acpUsageHigh')}
                  </span>
                )}
              </div>
              <span className={styles.telemetryTipLine}>{exact}</span>
              {ratio != null && (
                <span className={styles.telemetryBar} aria-hidden="true">
                  <span
                    className={styles.telemetryBarFill}
                    data-level={high ? 'high' : 'normal'}
                    style={{ width: `${Math.min(100, Math.max(2, Math.round(ratio * 100)))}%` }}
                  />
                </span>
              )}
              {(remaining != null || cost) && (
                <div className={styles.telemetryTipRow}>
                  {remaining != null && (
                    <span className={styles.telemetryTipMeta} data-acp-context-remaining="">
                      {t('sessions.acpUsageRemaining', { remaining: remaining.toLocaleString() })}
                    </span>
                  )}
                  {cost && (
                    <span className={styles.telemetryTipMeta} data-acp-context-cost="">
                      {cost}
                    </span>
                  )}
                </div>
              )}
              {high && (
                <span className={styles.telemetryTipWarning}>
                  {t('sessions.acpContextNoticeHint')}
                </span>
              )}
            </div>
          )}

          {hasUsageMeta && (
            <div className={styles.contextRingMetaSection} data-acp-context-meta="">
              <div className={styles.telemetryTipHead}>
                <span className={styles.telemetryTipHeading}>{t('sessions.acpUsageQuotaHeading')}</span>
                {metaTier && (
                  <span className={styles.telemetryTierPill} data-acp-usage-tier={metaTier}>
                    {t('sessions.acpUsageTier', { tier: metaTier })}
                  </span>
                )}
              </div>
              {hasTurnMeta && (
                <span className={styles.telemetryTipMeta} data-acp-usage-turn="">
                  {t('sessions.acpUsageTurnTokens', {
                    input: formatTokens(meta?.turnInputTokens ?? 0),
                    output: formatTokens(meta?.turnOutputTokens ?? 0),
                  })}
                </span>
              )}
              {hasSubagentMeta && (
                <span className={styles.telemetryTipMeta} data-acp-usage-subagent="">
                  {t('sessions.acpUsageSubagentTokens', { tokens: formatTokens(meta!.subagentTokens!) })}
                </span>
              )}
              {metaModels.length > 0 && (
                <div className={styles.telemetryModelList} data-acp-usage-models="">
                  {metaModels.map((entry) => {
                    const tokensSummary = entry.inputTokens != null || entry.outputTokens != null
                      ? t('sessions.acpUsageModelTokens', {
                        input: formatTokens(entry.inputTokens ?? 0),
                        output: formatTokens(entry.outputTokens ?? 0),
                      })
                      : entry.totalTokens != null
                        ? formatTokens(entry.totalTokens)
                        : '';
                    const cachedSummary = typeof entry.cachedTokens === 'number' && entry.cachedTokens > 0
                      ? t('sessions.acpUsageModelCached', { cached: formatTokens(entry.cachedTokens) })
                      : '';
                    const modelCost = entry.cost
                      ? `${entry.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 4 })} ${entry.cost.currency}`
                      : '';
                    const detail = [tokensSummary, cachedSummary, modelCost].filter(Boolean).join(' · ');
                    return (
                      <div key={entry.model} className={styles.telemetryModelRow} data-acp-usage-model={entry.model}>
                        <span className={styles.telemetryModelName} title={entry.model}>{entry.model}</span>
                        {detail && <span className={styles.telemetryModelStats}>{detail}</span>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {hasRateDetails && (
            <div className={styles.contextRingRateSection} data-acp-context-rate="">
              <div className={styles.telemetryTipHead}>
                <span className={styles.telemetryTipHeading}>{t('sessions.acpTelemetryRate')}</span>
                {hasLiveRate && (
                  <span className={styles.telemetryLivePill} data-acp-popover-live-rate="">
                    {t('sessions.acpRateValue', { rate: liveFormatted })}
                  </span>
                )}
              </div>
              {hasLiveRate && (
                <span className={styles.telemetryTipLine}>
                  {t('sessions.acpRateLive', { rate: liveFormatted })}
                </span>
              )}
              {turnAvgFormatted ? (
                <span className={styles.telemetryTipLine} data-acp-rate-average="turn">
                  {t('sessions.acpRateTurnAverage', { rate: turnAvgFormatted })}
                </span>
              ) : prevAvgFormatted ? (
                <span className={styles.telemetryTipLine} data-acp-rate-average="previous">
                  {t('sessions.acpRatePreviousAverage', { rate: prevAvgFormatted })}
                </span>
              ) : null}
              {turnTokens > 0 ? (
                <span className={styles.telemetryTipMeta}>
                  {t('sessions.acpRateTurnTokens', { tokens: formatTokens(turnTokens) })} · {t('sessions.acpRateEstimateNote')}
                </span>
              ) : prevTokens > 0 ? (
                <span className={styles.telemetryTipMeta}>
                  {t('sessions.acpRatePreviousTokens', { tokens: formatTokens(prevTokens) })} · {t('sessions.acpRateEstimateNote')}
                </span>
              ) : null}
            </div>
          )}

          {((canCompact && onCompact) || onSummary) && (
            <div className={styles.contextRingActions}>
              {canCompact && onCompact && (
                <button
                  type="button"
                  className={styles.contextRingAction}
                  data-variant="primary"
                  data-acp-context-compact=""
                  disabled={busy}
                  onClick={closeAnd(onCompact)}
                >
                  <Icon name="minimize" size={12} />
                  <span>{t('sessions.acpContextCompact')}</span>
                </button>
              )}
              {onSummary && (
                <button
                  type="button"
                  className={styles.contextRingAction}
                  data-acp-context-summary=""
                  disabled={busy}
                  title={t('sessions.acpContextSummaryHint')}
                  onClick={closeAnd(onSummary)}
                >
                  <Icon name="plus" size={12} />
                  <span>{t('sessions.acpNewWithSummary')}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </span>
  );
}

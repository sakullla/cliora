import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { formatAcpRate, type AcpRateReading } from '@cliora/features/sessions/acp/acpRate';
import { formatTokens, usageLevel } from '@cliora/features/sessions/acp/acpView';
import type { AcpUsage } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import { IconMinimize } from './Icons';

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const HOVER_OPEN_DELAY_MS = 120;
const HOVER_CLOSE_DELAY_MS = 220;

export type AcpContextChipProps = {
  usage: AcpUsage | null | undefined;
  rate?: AcpRateReading | null;
  rateFits?: boolean;
  canCompact?: boolean;
  busy?: boolean;
  onCompact?: () => void;
};

/**
 * Compact mobile/Web ACP context-usage ring + live/average TPS chip (R6).
 * - Desktop/Web pointer hover opens the rich detail popover with an open/close grace bridge
 *   so `/compact` stays clickable when moving into the popover.
 * - Mobile touch tap toggles pinned open/close without relying on hover.
 * - Supports keyboard `:focus-visible`, `Esc`, and outside-click dismissal, with zero native `title` tooltip.
 */
export function AcpContextChip({
  usage,
  rate,
  rateFits = true,
  canCompact = false,
  busy = false,
  onCompact,
}: AcpContextChipProps) {
  const { t } = useMobileI18n();
  const [pinned, setPinned] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [focusOpen, setFocusOpen] = useState(false);

  const rootRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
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

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        closePopover();
      }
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
  const filled = ratio == null ? 0 : Math.min(1, ratio) * RING_CIRCUMFERENCE;
  const remaining = usage && usage.size > 0 ? Math.max(0, usage.size - usage.used) : null;

  const exactLabel = !usage
    ? ''
    : ratio == null
      ? t('acp.context.used', { used: usage.used.toLocaleString() })
      : t('acp.context.percent', {
          used: usage.used.toLocaleString(),
          size: usage.size.toLocaleString(),
          percent: percent ?? 0,
        });

  const costLabel = usage?.cost
    ? t('acp.context.cost', {
        amount: usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 4 }),
        currency: usage.cost.currency,
      })
    : '';

  const shortLabel = !usage
    ? ''
    : ratio == null
      ? formatTokens(usage.used)
      : `${percent}%`;

  const turnAvgFormatted = formatAcpRate(rate?.turnAverage);
  const prevAvgFormatted = formatAcpRate(rate?.previousAverage);
  const turnTokens = rate?.turnTokens ?? 0;
  const prevTokens = rate?.previousTokens ?? 0;
  const hasRateDetails = Boolean(
    hasLiveRate || turnAvgFormatted || prevAvgFormatted || turnTokens > 0 || prevTokens > 0,
  );

  const ariaLabel =
    [
      exactLabel,
      remaining != null
        ? t('acp.context.remaining', { remaining: remaining.toLocaleString() })
        : '',
      costLabel,
      high ? t('acp.context.high') : '',
      hasLiveRate ? t('acp.rate.live', { rate: liveFormatted }) : '',
      !hasLiveRate && turnAvgFormatted ? t('acp.rate.turnAvg', { rate: turnAvgFormatted }) : '',
      !hasLiveRate && !turnAvgFormatted && prevAvgFormatted
        ? t('acp.rate.prevAvg', { rate: prevAvgFormatted })
        : '',
    ]
      .filter(Boolean)
      .join(' · ') || t('acp.context.title');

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
      className="ctx-chip-wrap"
      data-testid="acp-context-chip"
      data-acp-context-ring=""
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
        className={`ctx-chip-btn ${high ? 'ctx-chip-btn--high' : ''} ${hasLiveRate ? 'ctx-chip-btn--streaming' : ''}`}
        data-testid="acp-context-trigger"
        data-acp-context-trigger=""
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={ariaLabel}
        onClick={handleTriggerClick}
        onFocus={handleTriggerFocus}
      >
        {hasLiveRate && (
          <span
            className="ctx-rate-badge"
            data-testid="acp-context-rate"
            data-acp-rate={rateFits ? 'inline' : 'dot'}
            aria-hidden="true"
          >
            <span className="ctx-rate-dot" />
            {rateFits && (
              <span className="ctx-rate-text" data-testid="acp-context-rate-text">
                {t('acp.rate.value', { rate: liveFormatted })}
              </span>
            )}
          </span>
        )}
        {hasLiveRate && usage && <span className="ctx-chip-sep" aria-hidden="true" />}
        {usage && (
          <span className="ctx-ring-inline" aria-hidden="true">
            {ratio != null && (
              <svg className="ctx-ring-svg" width="15" height="15" viewBox="0 0 16 16">
                <circle className="ctx-ring-track" cx="8" cy="8" r={RING_RADIUS} />
                <circle
                  className="ctx-ring-fill"
                  cx="8"
                  cy="8"
                  r={RING_RADIUS}
                  strokeDasharray={`${filled} ${RING_CIRCUMFERENCE}`}
                  transform="rotate(-90 8 8)"
                />
              </svg>
            )}
            <span className="ctx-ring-label">{shortLabel}</span>
          </span>
        )}
      </button>

      {open && (
        <div
          id={popoverId}
          className="ctx-popover"
          data-testid="acp-context-popover"
          data-acp-context-popover=""
          data-pinned={pinned || undefined}
          role="dialog"
          aria-label={usage ? t('acp.context.title') : t('acp.rate.title')}
        >
          {usage && (
            <div className="ctx-popover__section">
              <div className="ctx-popover__head">
                <span className="ctx-popover__heading">{t('acp.context.title')}</span>
                {high && (
                  <span className="pill pill--danger" data-testid="acp-context-high-badge">
                    {t('acp.context.high')}
                  </span>
                )}
              </div>
              <div className="ctx-popover__line">{exactLabel}</div>
              {ratio != null && (
                <div className="ctx-bar" aria-hidden="true">
                  <div
                    className={`ctx-bar__fill ${high ? 'ctx-bar__fill--high' : ''}`}
                    style={{ width: `${Math.min(100, Math.max(2, Math.round(ratio * 100)))}%` }}
                  />
                </div>
              )}
              {(remaining != null || costLabel) && (
                <div className="ctx-popover__meta-row">
                  {remaining != null && (
                    <span className="meta-text" data-testid="acp-context-remaining">
                      {t('acp.context.remaining', { remaining: remaining.toLocaleString() })}
                    </span>
                  )}
                  {costLabel && (
                    <span className="meta-text" data-testid="acp-context-cost">
                      {costLabel}
                    </span>
                  )}
                </div>
              )}
              {high && <div className="ctx-popover__warn">{t('acp.context.highHint')}</div>}
            </div>
          )}

          {hasRateDetails && (
            <div className="ctx-popover__section" data-testid="acp-context-rate-details">
              <div className="ctx-popover__head">
                <span className="ctx-popover__heading">{t('acp.rate.title')}</span>
                {hasLiveRate && (
                  <span className="pill pill--accent">
                    {t('acp.rate.value', { rate: liveFormatted })}
                  </span>
                )}
              </div>
              {hasLiveRate && (
                <div className="ctx-popover__line">
                  {t('acp.rate.live', { rate: liveFormatted })}
                </div>
              )}
              {turnAvgFormatted ? (
                <div className="ctx-popover__line" data-testid="acp-context-rate-avg">
                  {t('acp.rate.turnAvg', { rate: turnAvgFormatted })}
                </div>
              ) : prevAvgFormatted ? (
                <div className="ctx-popover__line" data-testid="acp-context-rate-avg">
                  {t('acp.rate.prevAvg', { rate: prevAvgFormatted })}
                </div>
              ) : null}
              {turnTokens > 0 ? (
                <div className="meta-text">
                  {t('acp.rate.tokens', { tokens: formatTokens(turnTokens) })}
                </div>
              ) : prevTokens > 0 ? (
                <div className="meta-text">
                  {t('acp.rate.prevTokens', { tokens: formatTokens(prevTokens) })}
                </div>
              ) : null}
            </div>
          )}

          {canCompact && onCompact && (
            <div className="ctx-popover__actions">
              <button
                type="button"
                className="btn btn--xs btn--primary btn--block"
                disabled={busy}
                onClick={() => {
                  closePopover();
                  onCompact();
                }}
                data-testid="acp-context-compact-btn"
              >
                <IconMinimize size={12} />
                <span>{t('acp.context.compact')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </span>
  );
}

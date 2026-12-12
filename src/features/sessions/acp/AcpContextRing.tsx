import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpUsage } from '../../../types/acp';
import { formatTokens, usageLevel } from './acpView';
import styles from './acpComposer.module.css';

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * Compact context-window usage ring on the composer action bar.
 * Displays a crisp circular progress meter (turning amber near capacity) and
 * opens a clean popover on click with exact token/cost stats, `/compact`
 * (when declared by the agent), and "New conversation with summary".
 */
export function AcpContextRing({
  usage,
  compact,
  canCompact,
  busy,
  onCompact,
  onSummary,
}: {
  usage: AcpUsage | null | undefined;
  compact: boolean;
  canCompact: boolean;
  busy: boolean;
  onCompact?: () => void;
  onSummary?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const close = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [open]);

  if (!usage) return null;

  const { ratio, high } = usageLevel(usage.used, usage.size);
  const percent = ratio == null ? null : Math.min(100, Math.round(ratio * 100));
  const filled = ratio == null ? 0 : Math.min(1, ratio) * CIRCUMFERENCE;
  const exact = ratio == null
    ? t('sessions.acpUsageUsed', { used: usage.used.toLocaleString() })
    : t('sessions.acpUsagePercent', { used: usage.used.toLocaleString(), size: usage.size.toLocaleString(), percent });
  const cost = usage.cost
    ? t('sessions.acpUsageCost', {
      amount: usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 4 }),
      currency: usage.cost.currency,
    })
    : '';
  const shortLabel = ratio == null
    ? formatTokens(usage.used)
    : compact
      ? `${percent}%`
      : `${percent}%`;
  const tooltip = [exact, cost, high ? t('sessions.acpUsageHigh') : ''].filter(Boolean).join(' · ');

  const closeAnd = (action?: () => void) => () => {
    setOpen(false);
    action?.();
  };

  return (
    <span
      ref={rootRef}
      className={styles.contextRingWrap}
      data-acp-context-ring=""
      data-acp-usage=""
      data-level={high ? 'high' : 'normal'}
      data-open={open || undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          triggerRef.current?.focus();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.contextRingBtn}
        data-acp-context-trigger=""
        data-level={high ? 'high' : 'normal'}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={tooltip || t('sessions.acpTelemetryContext')}
        title={tooltip}
        onClick={() => setOpen((value) => !value)}
      >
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
      </button>

      {open && (
        <div
          id={popoverId}
          className={styles.contextRingPopover}
          data-acp-context-popover=""
          role="dialog"
          aria-label={t('sessions.acpTelemetryContext')}
        >
          <div className={styles.contextRingStats}>
            <span className={styles.telemetryTipHeading}>{t('sessions.acpTelemetryContext')}</span>
            <span className={styles.telemetryTipLine}>
              {exact}{high ? ` · ${t('sessions.acpUsageHigh')}` : ''}
            </span>
            {ratio != null && (
              <span className={styles.telemetryBar} aria-hidden="true">
                <span
                  className={styles.telemetryBarFill}
                  data-level={high ? 'high' : 'normal'}
                  style={{ width: `${Math.min(100, Math.max(2, Math.round(ratio * 100)))}%` }}
                />
              </span>
            )}
            {cost && <span className={styles.telemetryTipMeta}>{cost}</span>}
          </div>

          {(canCompact && onCompact || onSummary) && (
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

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import type { QuotaTone, UsageLevel } from './usageDisplay';
import styles from './QuotaBar.module.css';

export function QuotaBar({
  label,
  shortLabel,
  percent,
  left,
  used,
  level = 'normal',
  tone,
  unlimited = false,
  ariaLabel,
  inline = false,
  stacked = false,
  note,
}: {
  label?: string;
  shortLabel?: string;
  percent: number | null;
  /** What is left leads, what is used follows it. The bar and its accessible value both report what is left. */
  left?: string;
  used?: string;
  /** Anything but normal is named and marked beside the value, not only colored. */
  level?: UsageLevel;
  /** From `quotaTone`: a low limit that is nearly gone has the color of a spent one, as in every other view. */
  tone?: QuotaTone;
  unlimited?: boolean;
  ariaLabel: string;
  /** One line: name, bar, what is left and a note. The used share moves to the tooltip. */
  inline?: boolean;
  /** The name has a line of its own; what is left and what is used stand at the two ends of the next one. */
  stacked?: boolean;
  note?: ReactNode;
}) {
  const { t } = useTranslation();
  const clamped = percent === null ? null : Math.min(100, Math.max(0, percent));
  // Semantic meter tone: abundant remaining (>=60% left) reads Emerald, active usage reads Cobalt,
  // low capacity reads Amber, and exhausted/over reads Rose.
  const critical = level === 'near' && tone === 'danger' || undefined;
  const health = critical || level === 'over' || level === 'spent' || level === 'expired' ? 'critical'
    : level === 'near' ? 'near'
      : clamped !== null && clamped <= 40 ? 'abundant'
        : 'normal';
  const track = clamped !== null && (
    <div
      className={styles.track}
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round((100 - clamped) * 10) / 10}
      aria-valuetext={[left, used, level !== 'normal' && t(`tools.quota.level.${level}`)].filter(Boolean).join(' · ') || undefined}
    >
      <span className={styles.fill} style={{ width: `${100 - clamped}%` }} />
    </div>
  );
  const warning = level !== 'normal' && <span className={styles.level}><Icon name={level === 'near' ? 'info' : level === 'spent' ? 'ban' : 'alert'} size={12} /><span title={t(`tools.quota.level.${level}`)}>{t(`tools.quota.level.${level}`)}</span></span>;
  const displayLabel = shortLabel ?? label ?? '';
  const divider = displayLabel.lastIndexOf(' · ');
  if (inline) return <div className={styles.line} data-level={level} data-critical={critical} data-health={health} data-unlimited={unlimited || undefined}>
    {label && <span className={styles.label} title={label}>
      {divider > 0 ? <><span>{displayLabel.slice(0, divider)}</span><span>{displayLabel.slice(divider)}</span></> : displayLabel}
    </span>}
    {track || <span className={styles.noTrack} data-unlimited={unlimited || undefined} aria-hidden="true" />}
    <span className={styles.value} data-unlimited={unlimited || undefined} title={[left, used].filter(Boolean).join(' · ')}><strong>{left || used}</strong>{left && used && <><span className="sr-only"> · </span><span className="sr-only">{used}</span></>}</span>
    <span className={styles.note}>{warning}{note}</span>
  </div>;
  return (
    <div className={styles.wrap} data-stacked={stacked || undefined} data-level={level} data-critical={critical} data-health={health}>
      {(label || left || used || level !== 'normal') && (
        <div className={styles.head}>
          {label && <span className={styles.label} title={label}>{label}</span>}
          {warning}
          {(left || used) && <span className={styles.value} data-unlimited={unlimited || undefined}>{left && <strong>{left}</strong>}{left && used && (stacked ? ' ' : ' · ')}{used && <span>{used}</span>}</span>}
        </div>
      )}
      {track}
    </div>
  );
}

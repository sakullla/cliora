import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import type { UsageLevel } from './usageDisplay';
import styles from './QuotaBar.module.css';

export function QuotaBar({
  label,
  percent,
  valueText,
  level = 'normal',
  ariaLabel,
  inline = false,
}: {
  label?: string;
  percent: number | null;
  valueText?: string;
  /** Anything but normal is named and marked beside the value, not only colored. */
  level?: UsageLevel;
  ariaLabel: string;
  /** Inside a wide `quota-metric` container the label, bar and value share one line. */
  inline?: boolean;
}) {
  const { t } = useTranslation();
  const clamped = percent === null ? null : Math.min(100, Math.max(0, percent));
  return (
    <div className={styles.wrap} data-level={level} data-inline={inline || undefined}>
      {(label || valueText || level !== 'normal') && (
        <div className={styles.head}>
          {label && <span className={styles.label} title={label}>{label}</span>}
          {level !== 'normal' && <span className={styles.level}><Icon name={level === 'near' ? 'info' : level === 'spent' ? 'ban' : 'alert'} size={12} />{t(`tools.quota.level.${level}`)}</span>}
          {valueText && <strong className={styles.value}>{valueText}</strong>}
        </div>
      )}
      {clamped !== null && (
        <div
          className={styles.track}
          role="progressbar"
          aria-label={ariaLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(clamped * 10) / 10}
          aria-valuetext={level === 'normal' ? undefined : `${valueText ?? ''} ${t(`tools.quota.level.${level}`)}`.trim()}
        >
          <span className={styles.fill} style={{ width: `${clamped}%` }} />
        </div>
      )}
    </div>
  );
}

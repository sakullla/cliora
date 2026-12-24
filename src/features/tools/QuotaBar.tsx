import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import type { UsageLevel } from './usageDisplay';
import styles from './QuotaBar.module.css';

export function QuotaBar({
  label,
  percent,
  left,
  used,
  level = 'normal',
  ariaLabel,
}: {
  label?: string;
  percent: number | null;
  /** What is left leads, what is used follows it. The bar fills with what is used. */
  left?: string;
  used?: string;
  /** Anything but normal is named and marked beside the value, not only colored. */
  level?: UsageLevel;
  ariaLabel: string;
}) {
  const { t } = useTranslation();
  const clamped = percent === null ? null : Math.min(100, Math.max(0, percent));
  return (
    <div className={styles.wrap} data-level={level}>
      {(label || left || used || level !== 'normal') && (
        <div className={styles.head}>
          {label && <span className={styles.label} title={label}>{label}</span>}
          {level !== 'normal' && <span className={styles.level}><Icon name={level === 'near' ? 'info' : level === 'spent' ? 'ban' : 'alert'} size={12} />{t(`tools.quota.level.${level}`)}</span>}
          {(left || used) && <span className={styles.value}>{left && <strong>{left}</strong>}{left && used && ' · '}{used && <span>{used}</span>}</span>}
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
          aria-valuetext={[left, used, level !== 'normal' && t(`tools.quota.level.${level}`)].filter(Boolean).join(' · ') || undefined}
        >
          <span className={styles.fill} style={{ width: `${clamped}%` }} />
        </div>
      )}
    </div>
  );
}

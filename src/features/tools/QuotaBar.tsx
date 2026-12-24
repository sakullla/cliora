import styles from './QuotaBar.module.css';

export function QuotaBar({
  label,
  percent,
  valueText,
  warning = false,
  ariaLabel,
  inline = false,
}: {
  label?: string;
  percent: number | null;
  valueText?: string;
  warning?: boolean;
  ariaLabel: string;
  /** Inside a wide `quota-metric` container the label, bar and value share one line. */
  inline?: boolean;
}) {
  const clamped = percent === null ? null : Math.min(100, Math.max(0, percent));
  return (
    <div className={styles.wrap} data-warning={warning || undefined} data-inline={inline || undefined}>
      {(label || valueText) && (
        <div className={styles.head}>
          {label && <span className={styles.label} title={label}>{label}</span>}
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
        >
          <span className={styles.fill} style={{ width: `${clamped}%` }} />
        </div>
      )}
    </div>
  );
}

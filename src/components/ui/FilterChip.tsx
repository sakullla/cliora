import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cx } from './Button';
import styles from './FilterChip.module.css';

export type FilterChipProps = ComponentPropsWithRef<'button'> & {
  /** Whether this filter or tag is currently active. */
  active?: boolean;
  size?: 'md' | 'sm';
  icon?: ReactNode;
  /** Optional count rendered in tabular numerals beside the label. */
  count?: ReactNode;
};

/**
 * Shared filter/tag toggle pill. Replaces page-specific filter chips with one
 * height, border rhythm, neutral active fill, and focus ring.
 */
export function FilterChip({
  active = false,
  size = 'md',
  icon,
  count,
  className,
  type = 'button',
  children,
  ...rest
}: FilterChipProps) {
  return <button
    {...rest}
    type={type}
    aria-pressed={rest['aria-pressed'] ?? active}
    data-active={active || undefined}
    data-size={size}
    className={cx(styles.chip, className)}
  >
    {icon && <span className={styles.icon} aria-hidden="true">{icon}</span>}
    <span className={styles.label}>{children}</span>
    {count !== undefined && count !== null && <span className={styles.count}>{count}</span>}
  </button>;
}

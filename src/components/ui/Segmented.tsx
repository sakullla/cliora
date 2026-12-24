import type { ReactNode } from 'react';
import { navigateChoices } from '../../lib/choiceNavigation';
import { cx } from './Button';
import styles from './Segmented.module.css';

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
  count?: ReactNode;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

export interface SegmentedProps<V extends string> {
  /** Accessible name of the group. */
  label: string;
  value: V;
  options: ReadonlyArray<SegmentedOption<V>>;
  onChange: (value: V) => void;
  size?: 'md' | 'sm';
  /** Use `tablist` when switching page panels; defaults to `radiogroup` for value pickers. */
  role?: 'radiogroup' | 'tablist';
  fullWidth?: boolean;
  className?: string;
}

/**
 * Unified single-row segmented control and tab switcher (density-sized segments, crisp
 * recessed track, elevated active pill, inset focus ring). Single Tab stop; ←/→/Home/End
 * move and select.
 */
export function Segmented<V extends string>({
  label,
  value,
  options,
  onChange,
  size = 'md',
  role = 'radiogroup',
  fullWidth = false,
  className,
}: SegmentedProps<V>) {
  const selectable = options.some(option => option.value === value && !option.disabled);
  const focusable = selectable ? value : options.find(option => !option.disabled)?.value;
  const isTablist = role === 'tablist';

  return <div
    role={role}
    aria-label={label}
    className={cx(styles.segmented, className)}
    data-size={size}
    data-full-width={fullWidth || undefined}
    onKeyDown={navigateChoices}
  >
    {options.map(option => {
      const active = option.value === value;
      return <button
        key={option.value}
        type="button"
        role={isTablist ? 'tab' : 'radio'}
        aria-checked={isTablist ? undefined : active}
        aria-selected={isTablist ? active : undefined}
        aria-label={option.ariaLabel}
        title={option.title}
        data-active={active || undefined}
        tabIndex={option.value === focusable ? 0 : -1}
        disabled={option.disabled}
        onClick={() => { if (!active) onChange(option.value); }}
      >
        {option.icon && <span className={styles.icon} aria-hidden="true">{option.icon}</span>}
        <span className={styles.label}>{option.label}</span>
        {option.count !== undefined && option.count !== null && <span className={styles.count}>{option.count}</span>}
      </button>;
    })}
  </div>;
}

import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { navigateChoices } from '../../lib/choiceNavigation';
import { cx } from './Button';
import styles from './Tabs.module.css';

export interface TabOption<V extends string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
  count?: ReactNode;
  title?: string;
  /** Full name when the visible label is shortened. */
  ariaLabel?: string;
  disabled?: boolean;
}

export interface TabsProps<V extends string> {
  /** Accessible name of the tab list. */
  label: string;
  value: V;
  options: ReadonlyArray<TabOption<V>>;
  onChange: (value: V) => void;
  /** `sm` for a side panel or a card, `md` for a page. */
  size?: 'md' | 'sm';
  /** A page heading can share the line with a short, unframed tab list. */
  variant?: 'underline' | 'quiet';
  /** Prefix of the tab and panel ids; see `tabPanelProps`. Without it the tabs name no panel. */
  idBase?: string;
  className?: string;
}

/** Spread on the panel a tab shows, with the same `idBase`, to tie the two together. */
export function tabPanelProps(idBase: string, value: string) {
  return { id: `${idBase}-panel-${value}`, role: 'tabpanel' as const, 'aria-labelledby': `${idBase}-tab-${value}` };
}

/**
 * Tabs that switch the content below them. The row is text on a hairline with an underline
 * under the current tab. For picking a value (a view, a range) use Segmented instead.
 * One Tab stop; left, right, Home and End move and select. A row too narrow for its tabs scrolls,
 * and keeps the current tab in view.
 */
export function Tabs<V extends string>({ label, value, options, onChange, size = 'md', variant = 'underline', idBase, className }: TabsProps<V>) {
  const list = useRef<HTMLDivElement>(null);
  const selectable = options.some((option) => option.value === value && !option.disabled);
  const focusable = selectable ? value : options.find((option) => !option.disabled)?.value;

  useEffect(() => {
    const row = list.current;
    const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !tab) return;
    const start = tab.offsetLeft;
    const end = start + tab.offsetWidth;
    if (start < row.scrollLeft) row.scrollLeft = start;
    else if (end > row.scrollLeft + row.clientWidth) row.scrollLeft = end - row.clientWidth;
  }, [value]);

  return <div ref={list} role="tablist" aria-label={label} className={cx(styles.tabs, className)} data-size={size} data-variant={variant} onKeyDown={navigateChoices}>
    {options.map((option) => {
      const active = option.value === value;
      return <button
        key={option.value}
        type="button"
        role="tab"
        id={idBase ? `${idBase}-tab-${option.value}` : undefined}
        aria-controls={idBase && active ? `${idBase}-panel-${option.value}` : undefined}
        aria-selected={active}
        aria-label={option.ariaLabel}
        title={option.title}
        tabIndex={option.value === focusable ? 0 : -1}
        disabled={option.disabled}
        onClick={() => { if (!active) onChange(option.value); }}
      >
        {option.icon && <span className={styles.icon} aria-hidden="true">{option.icon}</span>}
        <span>{option.label}</span>
        {option.count !== undefined && option.count !== null && <span className={styles.count}>{option.count}</span>}
      </button>;
    })}
  </div>;
}

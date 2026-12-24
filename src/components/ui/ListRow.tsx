import type { ComponentPropsWithRef, MouseEventHandler, ReactNode } from 'react';
import { cx } from './Button';
import styles from './ListRow.module.css';

export type ListRowProps = Omit<ComponentPropsWithRef<'div'>, 'title' | 'children' | 'onClick'> & {
  title: ReactNode;
  /** Full title for the tooltip; taken from `title` when that is a string. */
  titleText?: string;
  /** Second line, usually an InlineMeta. */
  meta?: ReactNode;
  /** Icon or state glyph before the title. */
  leading?: ReactNode;
  /** Always visible at the end: a state, a time, a primary shortcut. */
  trailing?: ReactNode;
  /**
   * Secondary actions. They keep their place and show on hover, on keyboard focus and while one
   * of their menus is open; a device without hover always shows them. Offer them in a menu too.
   */
  actions?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  /** Opens the row. Without it the row is plain text with actions. */
  onOpen?: MouseEventHandler<HTMLButtonElement>;
  /** Accessible name of the open button when the title alone is not enough. */
  openLabel?: string;
};

/**
 * The shared list row. The open target is a real button that covers everything but the trailing
 * content and actions, which stay siblings, so no control is nested in another.
 */
export function ListRow({ title, titleText, meta, leading, trailing, actions, selected = false, disabled = false, onOpen, openLabel, className, ...rest }: ListRowProps) {
  const copy = <>
    {leading && <span className={styles.leading}>{leading}</span>}
    <span className={styles.copy}>
      <span className={styles.title} title={titleText ?? (typeof title === 'string' ? title : undefined)}>{title}</span>
      {meta && <span className={styles.meta}>{meta}</span>}
    </span>
  </>;
  return <div {...rest} className={cx(styles.row, className)} data-list-row="" data-two-line={meta ? '' : undefined} data-selected={selected || undefined} data-interactive={onOpen && !disabled ? '' : undefined}>
    {onOpen
      ? <button type="button" className={styles.main} disabled={disabled} aria-label={openLabel} aria-current={selected || undefined} onClick={onOpen}>{copy}</button>
      : <div className={styles.main}>{copy}</div>}
    {trailing && <span className={styles.trailing}>{trailing}</span>}
    {actions && <span className={styles.actions} data-row-actions="">{actions}</span>}
  </div>;
}

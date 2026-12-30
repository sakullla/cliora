import { useId, type ReactNode } from 'react';
import styles from './List.module.css';

type ListGroupProps = {
  title?: string;
  count?: string;
  rowsClassName?: string;
  inset?: boolean;
  /** One sentence below the rows. */
  note?: ReactNode;
  children: ReactNode;
  testId?: string;
};

/** Rows that belong together. Space separates groups: no frame, no rules between rows. */
export function ListGroup({ title, count, inset, note, rowsClassName, children, testId }: ListGroupProps) {
  const titleId = useId();
  return (
    <section className={styles.group} aria-labelledby={title ? titleId : undefined} data-testid={testId} data-inset={inset || undefined}>
      {title && <h2 id={titleId} className={styles.groupTitle}>{title}{count && <span>{count}</span>}</h2>}
      <div className={`${styles.rows} ${rowsClassName ?? ''}`}>{children}</div>
      {note && <p className={styles.groupNote}>{note}</p>}
    </section>
  );
}

type ListRowProps = {
  title: ReactNode;
  wrapTitle?: boolean;
  /** The second line. */
  note?: ReactNode;
  /** Shows the whole note over several lines, for an explanation. Lists of sessions or files keep one line. */
  wrapNote?: boolean;
  /** An icon or a ToolIcon in front. */
  icon?: ReactNode;
  /** The current value, a time or a short state at the end. Plain words, no badge and no arrow. */
  end?: ReactNode;
  /** Without it the row is plain text, for example the read-only notice of a Prompt Secret. */
  onClick?: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** The row that is open beside the list. */
  current?: boolean;
  testId?: string;
};

export function ListRow({ title, wrapTitle, note, wrapNote, icon, end, onClick, disabled, danger, current, testId }: ListRowProps) {
  const content = (
    <>
      {icon && <span className={styles.icon}>{icon}</span>}
      <span className={styles.text}>
        <span className={styles.title} data-wrap={wrapTitle || undefined}>{title}</span>
        {note && <span className={wrapNote ? styles.noteWrap : styles.note}>{note}</span>}
      </span>
      {end && <span className={styles.end}>{end}</span>}
    </>
  );
  const className = `${styles.row} ${danger ? styles.danger : ''}`;
  if (!onClick) return <div className={className} data-testid={testId}>{content}</div>;
  return (
    <button
      type="button"
      className={className}
      disabled={disabled}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      data-testid={testId}
    >
      {content}
    </button>
  );
}

type SwitchRowProps = {
  title: string;
  note?: ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  testId?: string;
};

/** The whole row is the switch. */
export function SwitchRow({ title, note, checked, onChange, disabled, testId }: SwitchRowProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={styles.row}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      data-testid={testId}
    >
      <span className={styles.text}>
        <span className={styles.title}>{title}</span>
        {note && <span className={styles.noteWrap}>{note}</span>}
      </span>
      <span className={styles.track} aria-hidden="true">
        <span className={styles.thumb} />
      </span>
    </button>
  );
}

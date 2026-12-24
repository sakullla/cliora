import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ListRow } from '../../components/ui';
import styles from './LibrarySplit.module.css';

/** Content width from which a list keeps the detail of its current item beside it. */
export const LIBRARY_SPLIT_MIN = 1100;

/** Follows the container, not the window: the page may share the window with other panels. */
export function useLibrarySplit(container: RefObject<HTMLElement | null>): boolean {
  const [split, setSplit] = useState(false);
  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    // A hidden page measures 0 and keeps the layout it had.
    const measure = () => { if (node.clientWidth) setSplit(node.clientWidth >= LIBRARY_SPLIT_MIN); };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [container]);
  return split;
}

/**
 * The item whose detail is shown: the picked one while the list has it, otherwise the first.
 * A pick survives a search that hides it for a moment.
 */
export function useLibraryCurrent<T extends { id: string }>(items: readonly T[]): [T | null, (id: string) => void] {
  const [picked, setPicked] = useState<string | null>(null);
  return [items.find((item) => item.id === picked) ?? items[0] ?? null, setPicked];
}

export type LibrarySplitRow = {
  id: string;
  title: string;
  leading?: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  /** The row's menu. */
  actions?: ReactNode;
  /** A control before the row, outside its open button. */
  before?: ReactNode;
  /** Data attributes of the list item. */
  data?: Record<`data-${string}`, string | undefined>;
};

/**
 * List and detail side by side. A click or an arrow key shows a row's detail; the current row opens
 * its editor when it is activated again. The detail carries the visible edit button.
 */
export function LibrarySplit({ label, rows, currentId, onPick, onEdit, busy, footer, children }: {
  label: string;
  rows: readonly LibrarySplitRow[];
  currentId: string | null;
  onPick: (id: string) => void;
  onEdit?: (id: string) => void;
  busy?: boolean;
  /** Paging and selection controls that belong to the list. */
  footer?: ReactNode;
  /** The detail of the current row. */
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // What sits above differs per section and changes with notices and wrapped filters, so the detail's
  // height is measured from where it starts: its end stays on the first screen.
  useLayoutEffect(() => {
    const node = root.current;
    const parent = node?.parentElement;
    if (!node || !parent) return;
    const measure = () => {
      if (!node.offsetWidth) return;
      // From the top of the page card, which is what --page-h measures.
      const card = node.closest('main');
      const origin = card ? card.getBoundingClientRect().top - card.scrollTop : 0;
      node.style.setProperty('--split-top', `${Math.round(node.getBoundingClientRect().top - origin)}px`);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  function move(event: KeyboardEvent<HTMLUListElement>) {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    // Only from a row's own button: menus and checkboxes keep their keys.
    if (!step || !(event.target instanceof Element) || !event.target.matches('[data-list-row] > button')) return;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-list-row] > button') ?? []);
    const index = buttons.indexOf(event.target as HTMLElement) + step;
    const next = buttons[index];
    if (!next) return;
    event.preventDefault();
    next.focus();
    onPick(rows[index].id);
  }
  return <div ref={root} className={styles.split} data-library-split="">
    <div className={styles.listColumn}>
      <ul ref={list} className={styles.list} aria-label={label} aria-busy={busy || undefined} onKeyDown={move}>
        {rows.map((row) => <li key={row.id} className={styles.item} {...row.data}>
          {row.before}
          <ListRow
            className={styles.row}
            title={<span data-card-title="">{row.title}</span>}
            titleText={row.title}
            openLabel={row.title}
            leading={row.leading}
            meta={row.meta}
            trailing={row.trailing}
            actions={row.actions}
            selected={row.id === currentId}
            onOpen={() => { if (row.id === currentId) onEdit?.(row.id); else onPick(row.id); }}
          />
        </li>)}
      </ul>
      {footer}
    </div>
    {children}
  </div>;
}

export type LibraryFact = { label: string; value: ReactNode };

/** The read-only detail of one library item: facts and its content, with the actions on top. */
export function LibraryDetail({ title, badges, actions, facts, children }: {
  title: string;
  badges?: ReactNode;
  actions: ReactNode;
  facts: ReadonlyArray<LibraryFact | null | undefined | false>;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const shown = facts.filter((fact): fact is LibraryFact => !!fact);
  return <article className={styles.detail} aria-label={t('library.detail.label', { title })} data-library-detail="">
    <header className={styles.head}>
      <div className={styles.heading}><h2 title={title}>{title}</h2>{badges}</div>
      <div className={styles.actions} role="group" aria-label={t('library.page.itemActions', { title })}>{actions}</div>
    </header>
    <div className={styles.body} tabIndex={0} role="region" aria-label={t('library.detail.content', { title })} data-library-detail-body="">
      <div className={styles.columns} data-single={children ? undefined : ''}>
        {shown.length > 0 && <dl className={styles.facts}>{shown.map((fact) => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl>}
        {children && <div className={styles.content}>{children}</div>}
      </div>
    </div>
  </article>;
}

/** Stored text as written: line breaks kept, long lines wrapped, never rendered or resolved. */
export function LibraryText({ text, busy }: { text: string; busy?: boolean }) {
  return <pre className={styles.text} aria-busy={busy || undefined}>{text}</pre>;
}

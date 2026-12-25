import { useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, ListRow } from '../../components/ui';
import { cx } from '../../components/ui/Button';
import styles from './LibrarySplit.module.css';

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
 * One section of the library: what narrows the list and the list itself on the left, the current
 * item on the right, each scrolling on its own. A click or an arrow key shows a row's detail; the
 * current row opens its editor when it is activated again. The detail carries the visible edit button.
 * Without an item there is nothing to stand beside the list, so `state` has the whole width. A page
 * too narrow for both shows one at a time, with a way back.
 */
export function LibrarySplit({ label, tools, rows, currentId, onPick, onEdit, busy, state, footer, children }: {
  label: string;
  /** Search and filters. They keep their place while the rows below load, fail or run out. */
  tools?: ReactNode;
  rows: readonly LibrarySplitRow[];
  currentId: string | null;
  onPick: (id: string) => void;
  onEdit?: (id: string) => void;
  busy?: boolean;
  /** Stands in for the rows: loading, empty, nothing found, failed. */
  state?: ReactNode;
  /** Paging and links that belong to the list. */
  footer?: ReactNode;
  /** The detail of the current row. */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const list = useRef<HTMLUListElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState(false);
  const bare = !!state || !rows.length;
  function open(id: string) {
    const beside = !!detail.current?.offsetWidth;
    if (id === currentId && beside) { onEdit?.(id); return; }
    onPick(id);
    setOpened(true);
  }
  function back() {
    setOpened(false);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>('[data-list-row][data-selected] > button')?.focus());
  }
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
  return <div className={styles.split} data-library-split="" data-bare={bare || undefined} data-opened={opened || undefined}>
    <div className={styles.listColumn}>
      {tools && <div className={styles.tools}>{tools}</div>}
      {bare ? <div className={styles.state}>{state}</div> : <ul ref={list} className={styles.list} aria-label={label} aria-busy={busy || undefined} onKeyDown={move}>
        {rows.map((row) => <li key={row.id} className={cx(styles.item, !!row.before && styles.checkable)} {...row.data}>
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
            onOpen={() => open(row.id)}
          />
        </li>)}
      </ul>}
      {footer && <div className={styles.footer}>{footer}</div>}
    </div>
    {!bare && <div ref={detail} className={styles.detailColumn}>
      <Button className={styles.back} variant="ghost" size="sm" icon={<Icon name="arrowLeft" size={14} />} onClick={back}>{t('library.detail.back')}</Button>
      {children}
    </div>}
  </div>;
}

export type LibraryFact = { label: string; value: ReactNode };

/** The read-only detail of one library item: what it is, its actions, then its content. */
export function LibraryDetail({ title, badges, meta, actions, facts = [], children }: {
  title: string;
  badges?: ReactNode;
  /** Short facts on one line under the title. */
  meta?: ReactNode;
  actions: ReactNode;
  /** Facts that need a line, or a control, of their own. */
  facts?: ReadonlyArray<LibraryFact | null | undefined | false>;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const shown = facts.filter((fact): fact is LibraryFact => !!fact);
  return <article className={styles.detail} aria-label={t('library.detail.label', { title })} data-library-detail="">
    <header className={styles.head}>
      <div className={styles.heading}>
        <div className={styles.headingLine}><h2 title={title}>{title}</h2>{badges}</div>
        {meta}
      </div>
      <div className={styles.actions} role="group" aria-label={t('library.page.itemActions', { title })}>{actions}</div>
    </header>
    <div className={styles.body} tabIndex={0} role="region" aria-label={t('library.detail.content', { title })} data-library-detail-body="">
      {shown.length > 0 && <dl className={styles.facts}>{shown.map((fact) => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl>}
      {children && <div className={styles.content}>{children}</div>}
    </div>
  </article>;
}

/** Stored text as written: line breaks kept, long lines wrapped, never rendered or resolved. */
export function LibraryText({ text, busy }: { text: string; busy?: boolean }) {
  return <pre className={styles.text} aria-busy={busy || undefined}>{text}</pre>;
}

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { MatchedText, literalRuns } from '../../components/MatchedText';
import { withMod } from '../../lib/shortcut';
import { useImeGuard } from '../../lib/useImeGuard';
import { Button, IconButton, ListRow } from '../../components/ui';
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
export function LibrarySplit({ label, query = '', literal, pending: placeholder, tools, rows, currentId, onPick, onEdit, busy, state, footer, children }: {
  label: string;
  query?: string;
  literal?: boolean;
  /** Keep the previous list's layout while a changed query is pending. */
  pending?: boolean;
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
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const pending = useRef<{ input: HTMLInputElement; value: string; key: string } | null>(null);
  const ime = useImeGuard();
  const [opened, setOpened] = useState(false);
  const bare = !!state || !rows.length;
  const selected = Math.max(0, rows.findIndex(row => row.id === currentId));
  const searchField = () => root.current?.querySelector<HTMLInputElement>('input[data-page-search]');
  function focusDetail() {
    detail.current?.querySelector<HTMLElement>('[data-library-detail-body]')?.focus({ preventScroll: true });
  }
  function focusRow(index: number) {
    const button = list.current?.children[index]?.querySelector<HTMLButtonElement>('[data-list-row] > button');
    if (!button) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function open(id: string, read = false) {
    const beside = !!detail.current?.offsetWidth;
    if (id === currentId && beside && !read && onEdit) { onEdit(id); return; }
    onPick(id);
    setOpened(true);
    if (read || !beside) requestAnimationFrame(focusDetail);
  }
  function back(search = false) {
    setOpened(false);
    requestAnimationFrame(() => {
      const input = searchField();
      if (search && input) {
        input.focus();
        input.select();
      } else focusRow(selected);
    });
  }
  function enterResults(key: string) {
    if (bare) return;
    if (key === 'Enter') {
      open(rows[selected].id, true);
      return;
    }
    const index = key === 'ArrowUp' ? rows.length - 1 : 0;
    onPick(rows[index].id);
    focusRow(index);
  }
  // A quick Enter during a remote or debounced search belongs to this exact
  // input. A subsequent edit, a blur or an empty response cancels the move.
  useLayoutEffect(() => {
    const intent = pending.current;
    if (!intent || busy) return;
    pending.current = null;
    if (intent.input === document.activeElement && intent.value === intent.input.value) enterResults(intent.key);
  }, [busy, rows, query]);

  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || ime.isImeEvent(event) || event.altKey || !(event.target instanceof HTMLElement)
      || !event.currentTarget.contains(event.target)) return;
    const target = event.target;
    const key = event.key;
    if (event.ctrlKey || event.metaKey) {
      if (withMod(event) && key.toLowerCase() === 'f' && searchField()) {
        event.preventDefault();
        event.stopPropagation();
        back(true);
      }
      return;
    }
    if (key === 'F3' && detail.current?.offsetWidth && !placeholder) {
      const button = detail.current.querySelector<HTMLButtonElement>(`[data-library-step="${event.shiftKey ? -1 : 1}"]`);
      if (button) {
        event.preventDefault();
        event.stopPropagation();
        button.click();
      }
      return;
    }
    if (event.shiftKey) return;
    if (target instanceof HTMLInputElement && target.matches('[data-page-search]')) {
      if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (busy) pending.current = { input: target, value: target.value, key };
      else enterResults(key);
      return;
    }
    if (detail.current?.contains(target)) {
      if ((key === 'Escape' || key === 'ArrowLeft') && !target.closest('input, textarea, select, [role="menu"], [role="listbox"], [contenteditable="true"]')) {
        event.preventDefault();
        event.stopPropagation();
        back();
      }
      return;
    }
    // Row menus and the checkboxes for batch assignment own their own keys.
    if (!target.matches('[data-list-row] > button') || !list.current) return;
    const index = Array.from(list.current.children).findIndex(node => node.contains(target));
    if (index < 0) return;
    const step = Math.max(1, Math.floor(list.current.clientHeight / (target.offsetHeight || 1)) - 1);
    if (key === 'ArrowRight') open(rows[index].id, true);
    else if (key === 'Escape' || key === 'ArrowUp' && index === 0) back(true);
    else {
      const next = key === 'ArrowDown' ? index + 1 : key === 'ArrowUp' ? index - 1
        : key === 'Home' ? 0 : key === 'End' ? rows.length - 1
          : key === 'PageDown' ? index + step : key === 'PageUp' ? index - step : -1;
      if (next === -1 && key !== 'PageUp') return;
      const clamped = Math.max(0, Math.min(next, rows.length - 1));
      focusRow(clamped);
      onPick(rows[clamped].id);
    }
    event.preventDefault();
    event.stopPropagation();
  }
  return <div
    className={styles.split}
    ref={root}
    data-library-split=""
    data-bare={bare || undefined}
    data-pending={placeholder || undefined}
    data-opened={opened || undefined}
    onKeyDown={move}
    onCompositionStart={ime.onCompositionStart}
    onCompositionEnd={ime.onCompositionEnd}
    onInput={() => { pending.current = null; }}
    onBlur={event => {
      pending.current = null;
      ime.reset();
      // Resizing may replace the two columns with one, hiding the focused
      // control. Never take focus back from another control or a dialog.
      if (event.relatedTarget || !event.target.isConnected || event.target.getClientRects().length) return;
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body || !root.current?.offsetWidth) return;
        if (list.current?.offsetWidth) focusRow(selected);
        else focusDetail();
      });
    }}
  >
    <div className={styles.listColumn}>
      {tools && <div className={styles.tools}>{tools}</div>}
      {bare ? <div className={styles.state}>{state}</div> : <ul ref={list} className={styles.list} inert={placeholder} aria-label={label} aria-busy={busy || undefined}>
        {rows.map((row) => <li key={row.id} className={cx(styles.item, !!row.before && styles.checkable)} {...row.data}>
          {row.before}
          <ListRow
            className={styles.row}
            title={<span data-card-title=""><MatchedText text={row.title} query={query} literal={literal} /></span>}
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
      {footer && <div className={styles.footer} inert={placeholder}>{footer}</div>}
    </div>
    {!bare && <div ref={detail} className={styles.detailColumn} inert={placeholder}>
      <Button className={styles.back} variant="ghost" size="sm" icon={<Icon name="arrowLeft" size={14} />} onClick={() => back()}>{t('library.detail.back')}</Button>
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

/** Search only the text the reader may see. A busy preview isn't the complete document. */
export function LibraryText({ text, busy, query = '' }: { text: string; busy?: boolean; query?: string }) {
  const { t } = useTranslation();
  const field = useRef<HTMLPreElement>(null);
  const needle = busy ? '' : query.trim();
  const [position, setPosition] = useState({ needle: '', index: 0 });
  const runs = useMemo(() => needle ? literalRuns(text, needle) : [], [text, needle]);
  const count = runs.filter(run => run.hit).length;
  const last = runs.at(-1);
  const capped = !!(last && !last.hit && last.text.toLowerCase().includes(needle.toLowerCase()));
  const current = position.needle === needle ? Math.min(position.index, Math.max(0, count - 1)) : 0;
  function step(delta: number) {
    setPosition({ needle, index: (current + delta + count) % count });
  }
  useLayoutEffect(() => {
    const body = field.current?.closest<HTMLElement>('[data-library-detail-body]');
    if (!body) return;
    const mark = field.current?.querySelector('mark[data-current]');
    if (!mark) { body.scrollTop = 0; return; }
    function reveal() {
      if (!body?.clientHeight || !mark) return;
      const box = body.getBoundingClientRect();
      const hit = mark.getBoundingClientRect();
      body.scrollTop += hit.top - box.top - Math.max(body.clientHeight * 0.4, 42);
    }
    if (body.clientHeight) { reveal(); return; }
    // In the single-column layout the full text can arrive before the reader
    // opens it. Wait for the first real layout without disturbing later scrolls.
    const observer = new ResizeObserver(() => {
      if (!body.clientHeight) return;
      observer.disconnect();
      reveal();
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [text, needle, current]);
  let hit = -1;
  const label = t('library.detail.matches', { current: current + 1, total: count + (capped ? '+' : '') });
  return <div className={styles.reader}>
    {count > 1 && <div className={styles.matches} data-library-hits="">
      <span role="status">{label}</span>
      {([-1, 1] as const).map(delta => {
        const title = t(delta < 0 ? 'sessions.findPrev' : 'sessions.findNext');
        const keys = delta < 0 ? 'Shift+F3' : 'F3';
        return <IconButton
          key={delta}
          data-library-step={delta}
          variant="ghost"
          size="sm"
          aria-label={title}
          aria-keyshortcuts={keys}
          title={`${title} · ${keys}`}
          icon={<Icon name={delta < 0 ? 'arrowUp' : 'arrowDown'} size={14} />}
          onClick={() => step(delta)}
        />;
      })}
    </div>}
    <pre className={styles.text} ref={field} aria-busy={busy || undefined}>
      {needle ? runs.map((run, index) => run.hit
        ? <mark key={index} data-current={++hit === current || undefined}>{run.text}</mark>
        : run.text) : text}
    </pre>
  </div>;
}

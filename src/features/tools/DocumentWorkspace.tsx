import { Children, createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent as ReactFocusEvent, type MouseEvent as ReactMouseEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { writeClipboard } from '../../lib/clipboard';
import { useFillHeight } from '../../lib/fillHeight';
import { displayPath } from '../../lib/paths';
import { useFeedback } from '../../lib/toast';
import styles from './DocumentWorkspace.module.css';
import { Button, IconButton, Switch } from '../../components/ui';

export { styles as documentStyles };

export type DocumentWorkspaceProps = {
  /** Accessible name of the page region. */
  label: string;
  /** Accessible name of the list header group (title, actions, search and filters). */
  toolbarLabel?: string;
  /** Layered puts search + actions on the top row and filters + count on a dedicated row below. */
  toolbarLayout?: 'inline' | 'layered';
  /** Name of the list. The tab above says it already, so it is for assistive technology only. Not a heading. */
  heading?: ReactNode;
  /** What the list is responsible for; the tooltip of the count. */
  subtitle?: ReactNode;
  /** Count or summary at the end of the filters. */
  count?: ReactNode;
  /** Create, import and refresh actions; compact icon buttons fit best. */
  actions?: ReactNode;
  /** Search field, first in the list header. */
  search?: ReactNode;
  /** Filter controls under the search field. */
  filters?: ReactNode;
  /** Settings and notes pinned under the list. */
  listFooter?: ReactNode;
  /** Accessible name of the list footer group. */
  listFooterLabel?: string;
  /** Failures and notes. They take height above the workbench instead of pushing it. */
  notices?: ReactNode;
  /** List column. The direct child must scroll itself (`min-height: 0`, `overflow: auto`). */
  list?: ReactNode;
  /** Document column. Null gives the list the whole width; an empty half beside it would say nothing. */
  document?: ReactNode | null;
  /** Identity of the open document. A change starts the new one at the top instead of keeping the old scroll. */
  documentKey?: string | null;
  /** Narrow pages show this above the document. Wide pages hide it. */
  backLabel?: string;
  onBack?: () => void;
  /** Accessible name of the header close control. Defaults to `common.dialog.close`. */
  closeLabel?: string;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
};

type Shell = { focused: boolean; toggleFocus: () => void; close: { label: string; run: () => void } | null };
const ShellContext = createContext<Shell>({ focused: false, toggleFocus: () => {}, close: null });

const widthKey = 'cliora:document-list-width';
const focusKey = 'cliora:document-focus';
const minWidth = 240;
const maxWidth = 560;
const defaultWidth = 320;
// Leave the reader enough room for a name, controls and a line of text after a resize.
const readerMin = 420;

function storedWidth() {
  try { const value = Number(localStorage.getItem(widthKey)); return Number.isFinite(value) && value >= minWidth && value <= maxWidth ? value : defaultWidth; } catch { return defaultWidth; }
}
function storedFocus() {
  try { return localStorage.getItem(focusKey) === 'true'; } catch { return false; }
}

/**
 * List and document workbench for memory, skills, and agents.
 * One framed surface: the list column carries its own title, actions, search
 * and filters; the document column reads and edits. The divider resizes the
 * list, and focus mode hides it so a long document gets the full width.
 * Without an open document the list has the whole width and is as high as its rows.
 * A narrow window or content area shows one column at a time.
 * Short windows let the outer page scroll so the controls and several entries fit.
 */
export function DocumentWorkspace({ label, toolbarLabel, toolbarLayout = 'inline', heading, subtitle, count, actions, search, filters, listFooter, listFooterLabel, notices, list, document, documentKey, backLabel, onBack, closeLabel, onKeyDown }: DocumentWorkspaceProps) {
  const { t } = useTranslation();
  const root = useRef<HTMLElement>(null);
  const split = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const listPane = useRef<HTMLDivElement>(null);
  const open = !!document;
  // The reader, source editor and details each scroll inside the document pane; rewind all of them.
  useLayoutEffect(() => {
    const node = pane.current;
    if (!node) return;
    for (const element of [node, ...node.querySelectorAll<HTMLElement>('*')]) if (element.scrollTop) element.scrollTop = 0;
  }, [documentKey]);
  const [width, setWidth] = useState(storedWidth);
  const [focused, setFocused] = useState(storedFocus);
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  useFillHeight(root);
  useEffect(() => { try { localStorage.setItem(widthKey, String(Math.round(width))); } catch { /* Layout works without storage. */ } }, [width]);
  const toggleFocus = useCallback(() => setFocused(value => {
    const next = !value;
    try { localStorage.setItem(focusKey, String(next)); } catch { /* Layout works without storage. */ }
    return next;
  }), []);

  const [room, setRoom] = useState(maxWidth);
  useLayoutEffect(() => {
    const node = split.current;
    if (!node) return;
    const measure = () => {
      const total = node.clientWidth;
      if (total) setRoom(Math.max(minWidth, Math.min(maxWidth, total - readerMin - 1, Math.floor(total * .55))));
    };
    measure();
    const list = listPane.current;
    let listShown = !!list?.clientWidth;
    const fromList = (target: Element) => list?.contains(target) || target.matches(`.${styles.resizer}`);
    const updateFocus = () => {
      const wasShown = listShown;
      listShown = !!list?.clientWidth;
      // If the whole page is hidden, nothing changed places.
      if (!wasShown || listShown || !pane.current?.clientWidth) return;
      // The browser may already have dropped the list's focus onto the body.
      const owner = node.ownerDocument;
      const active = owner.activeElement;
      if (!active || active === owner.body || fromList(active)) {
        pane.current.focus({ preventScroll: true });
      }
    };
    // A list can appear, take focus and disappear within one frame. Its
    // final size is unchanged, so ResizeObserver may skip that transition.
    let frame = 0;
    const onFocus = (event: FocusEvent) => {
      if (listShown || !(event.target instanceof Element) || !fromList(event.target)) return;
      listShown = true;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateFocus);
    };
    node.addEventListener('focusin', onFocus);
    const observer = new ResizeObserver(() => {
      measure();
      updateFocus();
    });
    observer.observe(node);
    if (list) observer.observe(list);
    return () => {
      observer.disconnect();
      node.removeEventListener('focusin', onFocus);
      cancelAnimationFrame(frame);
    };
  }, []);
  const clamp = (value: number) => Math.round(Math.max(minWidth, Math.min(room, value)));
  // A resize constrains the visible column, not the preference saved by a drag.
  const shownWidth = clamp(width);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag.current = { pointer: event.pointerId, x: event.clientX, width: shownWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId) return;
    setWidth(clamp(state.width + event.clientX - state.x));
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const onSeparatorKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    if (event.key === 'ArrowLeft') { event.preventDefault(); setWidth(clamp(shownWidth - step)); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); setWidth(clamp(shownWidth + step)); }
    else if (event.key === 'Home') { event.preventDefault(); setWidth(clamp(minWidth)); }
    else if (event.key === 'End') { event.preventDefault(); setWidth(clamp(maxWidth)); }
  };

  const rows = () => Array.from(listPane.current?.querySelectorAll<HTMLButtonElement>(`.${styles.row}:not(:disabled)`) ?? []);
  const searchInput = () => listPane.current?.querySelector<HTMLInputElement>(`.${styles.listSearch} input`);
  const onSearchKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target !== searchInput()) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Enter') return;
    const row = rows().at(event.key === 'ArrowUp' ? -1 : 0);
    if (!row) return;
    event.preventDefault();
    if (event.key === 'Enter' && event.repeat) return;
    row.focus();
    if (event.key === 'Enter') row.click();
  };

  // A list alone keeps focus on the rows until the reader asks to open one. With a document
  // beside it, arrow keys also move the preview, through the normal unsaved-changes guard.
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLButtonElement;
    if (!target.matches(`.${styles.row}`)) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (target.matches('[aria-current="true"]')) pane.current?.focus();
      else if (!event.repeat) target.click();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const all = rows();
    const index = all.indexOf(target);
    if (index < 0) return;
    event.preventDefault();
    if (index === 0 && event.key === 'ArrowUp' && !open && searchInput()) {
      searchInput()?.focus();
      return;
    }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : Math.max(0, Math.min(all.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
    if (next === index) return;
    all[next].focus();
    if (open && pane.current?.clientWidth) all[next].click();
  };

  // The first click of a double click opens the document, and the list makes room for it. The second one belongs
  // to the same row: it must not press whatever came under the pointer.
  const pressed = useRef<{ row: HTMLElement; x: number; y: number; at: number } | null>(null);
  const onClickCapture = (event: ReactMouseEvent<HTMLElement>) => {
    if (!event.detail) return; // From the keyboard.
    const first = pressed.current;
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>(`.${styles.row}`);
    pressed.current = row ? { row, x: event.clientX, y: event.clientY, at: event.timeStamp } : null;
    if (!first || first.row === row || event.timeStamp - first.at > 500 || Math.abs(event.clientX - first.x) > 4 || Math.abs(event.clientY - first.y) > 4) return;
    event.preventDefault();
    event.stopPropagation();
    pressed.current = null;
    if (first.row.isConnected) first.row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  };

  // Leaving a document puts focus back on its row, so the keyboard user keeps
  // their place instead of landing on <body> when the document unmounts.
  const lastRow = useRef<HTMLButtonElement | null>(null);
  const onListFocus = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (open) return; // An open document returns to its own row; a cancelled switch must not steal it.
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>(`.${styles.row}`);
    if (row) lastRow.current = row;
  };
  // Closing names the row the document belongs to before it unmounts; documents
  // that disappear for other reasons (deletion, rescan) fall back to the last row.
  const closeDocument = () => {
    const current = root.current?.querySelector<HTMLButtonElement>(`.${styles.row}[aria-current]`);
    if (current) lastRow.current = current;
    onBack?.();
  };
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (open) {
      wasOpen.current = true;
      const node = pane.current;
      const owner = node?.ownerDocument;
      const focus = owner?.activeElement;
      if (node?.clientWidth && !listPane.current?.clientWidth && (!focus || focus === owner?.body || listPane.current?.contains(focus))) {
        node.focus({ preventScroll: true });
      }
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const target = lastRow.current;
    lastRow.current = null;
    const row = target?.isConnected && !target.disabled ? target : rows()[0];
    const next = row ?? searchInput();
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [open, focused]);
  useLayoutEffect(() => {
    // On a short screen the toolbar can otherwise be all that is visible on entry.
    // Measure the region itself. During a lazy read the list can still be a short skeleton.
    const node = root.current;
    const outer = node?.closest<HTMLElement>('.content');
    if (!node || !outer || !node.clientHeight) return;
    const box = node.getBoundingClientRect();
    if (outer.getBoundingClientRect().bottom - box.top < Math.min(260, box.height)) {
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [open]);
  const handleKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || !event.currentTarget.contains(event.target as Node)) return;
    onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable], [role="combobox"], [role="menu"], [aria-expanded="true"][aria-haspopup], .cm-editor')) return;
    if (open && onBack) closeDocument();
    else if (target.closest(`.${styles.row}`) && searchInput()) searchInput()?.focus();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const close = document && onBack ? { label: closeLabel ?? t('common.dialog.close'), run: closeDocument } : null;
  const view = document ? 'document' : 'list';
  const single = !document;
  const hasHead = heading || subtitle || count || actions || search || filters;
  return <ShellContext value={{ focused: focused && !!document, toggleFocus, close }}>
    <section ref={root} className={styles.page} aria-label={label} data-view={view} data-focus={(focused && !!document) || undefined} data-document-shell="" onKeyDown={handleKey} onClickCapture={onClickCapture}>
      {Children.count(notices) > 0 && <div className={styles.notices}>{notices}</div>}
      <div ref={split} className={styles.split} data-single={single || undefined} style={{ '--list-width': `${shownWidth}px` } as CSSProperties}>
        <div ref={listPane} className={styles.listPane}>
          {hasHead && <div className={styles.listHead} data-layered={toolbarLayout === 'layered' || undefined} role="group" aria-label={toolbarLabel}>
            {heading && <strong className="sr-only">{heading}</strong>}
            {subtitle && <span className="sr-only">{subtitle}</span>}
            {toolbarLayout === 'layered' ? <>
              {(search || actions) && <div className={styles.listHeadRow}>
                {search && <div className={styles.listSearch} onKeyDown={onSearchKey}>{search}</div>}
                {actions && <span className={styles.listActions}>{actions}</span>}
              </div>}
              {(filters || count) && <div className={styles.listHeadSub}>
                {filters && <div className={styles.listFilters}>{filters}</div>}
                {count && <span className={styles.count} aria-live="polite" aria-atomic="true" title={typeof subtitle === 'string' ? subtitle : undefined}>{count}</span>}
              </div>}
            </> : <>
              {search && <div className={styles.listSearch} onKeyDown={onSearchKey}>{search}</div>}
              {filters && <div className={styles.listFilters}>{filters}</div>}
              {count && <span className={styles.count} aria-live="polite" aria-atomic="true" title={typeof subtitle === 'string' ? subtitle : undefined}>{count}</span>}
              {actions && <span className={styles.listActions}>{actions}</span>}
            </>}
          </div>}
          <div className={styles.listBody} onKeyDown={onListKey} onFocus={onListFocus}>{list}</div>
          {listFooter && <div className={styles.listFoot} role="group" aria-label={listFooterLabel}>{listFooter}</div>}
        </div>
        {!single && <div className={styles.resizer} role="separator" aria-orientation="vertical" aria-label={t('common.document.resize')} title={t('common.document.resize')} aria-valuemin={minWidth} aria-valuemax={room} aria-valuenow={shownWidth} tabIndex={0} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} onDoubleClick={() => setWidth(defaultWidth)} onKeyDown={onSeparatorKey} />}
        {!single && <div ref={pane} className={styles.documentPane} data-document-pane role="group" aria-label={label} tabIndex={-1}>
          {document ? <>
            {onBack && <Button variant="ghost" size="sm" className={styles.back} icon={<Icon name="arrowLeft" size={14} />} onClick={closeDocument}>{backLabel}</Button>}
            <div className={styles.documentBody}>{document}</div>
          </> : null}
        </div>}
      </div>
    </section>
  </ShellContext>;
}


/** Hides or restores the list column. Only shown on a wide workbench. */
export function FocusToggle() {
  const { t } = useTranslation();
  const { focused, toggleFocus } = useContext(ShellContext);
  const label = focused ? t('common.document.unfocus') : t('common.document.focus');
  return <IconButton size="sm" className={styles.iconButton} data-focus-toggle="" aria-pressed={focused} aria-label={label} title={label} onClick={toggleFocus} icon={<Icon name={focused ? 'sidebarOpen' : 'sidebarClose'} size={15} />} />;
}

/**
 * Document title bar: title, state badges, tools on the right, and an
 * optional second line for source notes and secondary actions.
 */
export function DocumentHeader({ title, badges, tools, meta, metaActions }: { title: ReactNode; badges?: ReactNode; tools?: ReactNode; meta?: ReactNode; metaActions?: ReactNode }) {
  const { close } = useContext(ShellContext);
  return <header className={styles.header}>
    <div className={styles.titleRow}>
      <h3 title={typeof title === 'string' ? title : undefined}>{title}</h3>
      {badges && <span className={styles.badges}>{badges}</span>}
      <span className={styles.tools}>
        {tools}
        {close && <IconButton size="sm" data-document-close="" className={styles.iconButton} aria-label={close.label} title={close.label} onClick={close.run} icon={<Icon name="close" size={15} />} />}
        <FocusToggle />
      </span>
    </div>
    {(meta || metaActions) && <div className={styles.metaRow}>
      {meta && <span className={styles.metaText}>{meta}</span>}
      {metaActions && <span className={styles.metaActions}>{metaActions}</span>}
    </div>}
  </header>;
}

export type DocumentMode = 'read' | 'edit';

/** Reading and source share one surface; switching never discards a draft. */
export function ModeSwitch({ mode, editable, disabled, onChange }: { mode: DocumentMode; editable: boolean; disabled?: boolean; onChange: (mode: DocumentMode) => void }) {
  const { t } = useTranslation();
  return <div className={styles.segmented} data-size="sm" role="group" aria-label={t('common.document.modeLabel')}>
    <button type="button" aria-pressed={mode === 'read'} data-active={mode === 'read' || undefined} disabled={disabled} onClick={() => { if (mode !== 'read') onChange('read'); }}><Icon name="eye" size={14} />{t('common.document.read')}</button>
    <button type="button" aria-pressed={mode === 'edit'} data-active={mode === 'edit' || undefined} disabled={disabled} onClick={() => { if (mode !== 'edit') onChange('edit'); }}><Icon name={editable ? 'pencil' : 'terminal'} size={14} />{editable ? t('common.document.edit') : t('common.document.source')}</button>
  </div>;
}

/** Small switch with an accessible name; the label stays visual only. */
export function Toggle({ checked, label, text, disabled, onChange }: { checked: boolean; label: string; text?: string; disabled?: boolean; onChange: (value: boolean) => void }) {
  return <span className={styles.toggle} data-on={checked || undefined}>
    {text && <span aria-hidden="true">{text}</span>}
    <Switch checked={checked} aria-checked={checked} aria-label={label} title={label} disabled={disabled} onChange={onChange} />
  </span>;
}

/** Path row with a copy action, used inside a document details panel. */
export function PathLine({ path, label }: { path: string; label?: string }) {
  const { t } = useTranslation();
  const feedback = useFeedback();
  const shown = displayPath(path);
  return <p className={styles.pathLine}>
    {label && <span className={styles.pathLabel}>{label}</span>}
    <span className={styles.mono} title={shown}>{shown}</span>
    <Button variant="ghost" size="sm" className={styles.ghostButton} onClick={() => { void writeClipboard(shown).then(ok => feedback.setNotice(ok ? t('common.document.pathCopied') : t('common.document.copyFailed'))); }}><Icon name="copy" size={13} />{t('common.document.copyPath')}</Button>
  </p>;
}

/** Footer for drafts: state on the left, discard and save on the right. */
export function DocumentFoot({ dirty, note, children }: { dirty: boolean; note?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  return <div className={styles.foot}>
    <span className={styles.footNote} data-dirty={dirty || undefined}>{dirty ? t('common.document.unsaved') : note}</span>
    {children}
  </div>;
}

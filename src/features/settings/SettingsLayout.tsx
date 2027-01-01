import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { displayPath } from '../../lib/paths';
import { useTranslation } from 'react-i18next';
import { MatchedText } from '../../components/MatchedText';
import { Icon, type IconName } from '../../components/Icon';
import { ToastHost } from '../../components/Toast';
import { ToolIcon } from '../../components/ToolIcon';
import { Badge, Button, IconButton, SearchField, StatePanel } from '../../components/ui';
import { containDialogScroll } from '../../lib/dialogScroll';
import { isEditableTarget, modLabel, searchShortcutHint, withMod } from '../../lib/shortcut';
import { scrollStripWithWheel } from '../../lib/horizontalWheel';
import { useImeGuard } from '../../lib/useImeGuard';
import type { ApiError } from '../../types/domain';
import { filterSettingsSearchEntries, type SettingsSearchEntry } from './settingsSearch';
import styles from './SettingsLayout.module.css';

export type SettingsCategory<T extends string> = { id: T; icon: IconName; label: string; hint: string };

/** Width of the edge fades of the narrow category bar (.navWrap::before / ::after). */
const NAV_FADE = 28;

/** Panes register their in-panel sub-view's Escape handling here; the modal walks
 *  the top of the stack before clearing search or closing. */
const SubViewEscapeContext = createContext<((handler: () => boolean) => () => void) | null>(null);

/**
 * A second-level view inside one settings category: back button + title, rendered
 * in place of the category's main view instead of stacking another dialog.
 */
export function SettingsSubView({ title, hint, onBack, onEscape, backDisabled = false, hidden = false, fallbackFocus, children }: {
  title: string;
  hint?: string;
  onBack: () => void;
  onEscape?: () => void;
  backDisabled?: boolean;
  hidden?: boolean;
  fallbackFocus?: () => HTMLElement | null;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const register = useContext(SubViewEscapeContext);
  const ime = useImeGuard();
  const view = useRef<HTMLDivElement>(null);
  // Capture the opener during initial render, before any child useLayoutEffect focuses a form field.
  const openerRef = useRef<HTMLElement | null>(typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const disabledRef = useRef(backDisabled);
  disabledRef.current = backDisabled;
  const fallbackRef = useRef(fallbackFocus);
  fallbackRef.current = fallbackFocus;
  useLayoutEffect(() => {
    if (hidden) return;
    // A subview replaces its parent page. Do not inherit a scroll offset from a
    // button far down that page or let autofocus hide the back button.
    const stage = view.current?.closest(`.${styles.body}, .guide-dialog-body`);
    if (stage && view.current?.getClientRects().length) stage.scrollTop = 0;
  }, [hidden]);
  useEffect(() => {
    if (hidden) return;
    const node = view.current;
    if (!node) return;
    // If no child field took focus (e.g. a review or preview sub-view), park focus inside the
    // sub-view so keyboard navigation and Escape stay within the active layer.
    if (!node.contains(document.activeElement)) node.focus({ preventScroll: true });
  }, [hidden]);
  useEffect(() => () => {
    const target = openerRef.current;
    openerRef.current = null;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      // Preserve explicit focus moves (such as focusing a newly saved row).
      if (active && active !== document.body && active.tagName !== 'DIALOG' && !active.classList.contains(styles.subView)) return;
      if (target?.isConnected && target.getClientRects().length) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'nearest' });
        if (document.activeElement === target) return;
      }
      const fallback = fallbackRef.current?.();
      if (fallback?.isConnected && fallback.getClientRects().length) {
        fallback.focus({ preventScroll: true });
        fallback.scrollIntoView({ block: 'nearest' });
      }
    });
  }, []);
  useEffect(() => register?.(() => {
    if (!view.current?.getClientRects().length) return false;
    // While a save is in flight Escape neither leaves the view nor closes settings.
    if (disabledRef.current) return true;
    (onEscapeRef.current ?? onBackRef.current)();
    return true;
  }), [register]);
  useEffect(() => {
    if (register || hidden) return;
    const node = view.current;
    const hostDialog = node?.closest('dialog');
    if (!node || !hostDialog) return;
    // Outside SettingsModal (e.g. inside GuideDialog), catch Escape when focus is on
    // the host dialog/chrome or fell back to document.body while a save disabled controls.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (!hostDialog.open || !node.getClientRects().length) return;
      const target = event.target;
      if (target instanceof Node && node.contains(target)) return;
      if ([...document.querySelectorAll('dialog[open]')].some((dialog) => dialog !== hostDialog)) return;
      const insideHost = target instanceof Node && hostDialog.contains(target);
      if (!insideHost && target !== document.body && target !== document.documentElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (!disabledRef.current && !event.repeat) (onEscapeRef.current ?? onBackRef.current)();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [register, hidden]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (register || hidden) return;
    if (ime.isImeEvent(event)) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing) event.preventDefault();
      }
      return;
    }
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const node = view.current;
    if (!node?.getClientRects().length) return;
    if (event.target instanceof Element && event.target.closest('dialog') !== node.closest('dialog')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!disabledRef.current && !event.repeat) (onEscapeRef.current ?? onBackRef.current)();
  }

  return <div
    ref={view}
    tabIndex={-1}
    hidden={hidden || undefined}
    className={styles.subView}
    role="region"
    aria-labelledby={titleId}
    onKeyDown={handleKeyDown}
    onCompositionStart={ime.onCompositionStart}
    onCompositionEnd={ime.onCompositionEnd}
    onBlur={ime.reset}
  >
    <header className={styles.subHead}>
      <IconButton
        className={styles.backBtn}
        aria-label={t('settings.subView.back')}
        title={t('settings.subView.backEsc')}
        disabled={backDisabled}
        onClick={() => onBackRef.current()}
        icon={<Icon name="arrowLeft" size={16} />}
      />
      <div className={styles.subCopy}>
        <h2 id={titleId}>{title}</h2>
        {hint && <p>{hint}</p>}
      </div>
    </header>
    {children}
  </div>;
}

/**
 * Group intros (`.setting-intro`) stick to the scroller's top edge while their group scrolls
 * underneath. Once the end of the group pushes a header partly above that edge it could only
 * show its lower part, so it is marked `data-pushed` and painted invisible (it stays in the
 * accessibility tree and Tab order) until it scrolls back or leaves the viewport entirely.
 * A one-line header marked `data-solid-sticky` is never hidden: it stays opaque and moves out
 * with its group, so no row shows through where it sits.
 * The scroller gets `data-header-stuck` while a header covers its top edge, which turns off
 * the edge fade that would otherwise wash out the header's top strip.
 */
function syncStickyGroupHeaders(scroller: HTMLElement) {
  const edge = scroller.getBoundingClientRect().top + scroller.clientTop;
  let stuck = false;
  scroller.querySelectorAll<HTMLElement>('.setting-intro').forEach((intro) => {
    if (!intro.getClientRects().length) {
      if (intro.hasAttribute('data-pushed')) intro.removeAttribute('data-pushed');
      return;
    }
    const { top, bottom } = intro.getBoundingClientRect();
    const pushed = !intro.hasAttribute('data-solid-sticky') && top < edge - 0.5 && bottom > edge + 0.5;
    if (pushed !== intro.hasAttribute('data-pushed')) intro.toggleAttribute('data-pushed', pushed);
    const groupTop = intro.parentElement?.getBoundingClientRect().top ?? top;
    if (!pushed && top <= edge + 0.5 && groupTop < edge - 0.5) stuck = true;
  });
  if (stuck !== scroller.hasAttribute('data-header-stuck')) scroller.toggleAttribute('data-header-stuck', stuck);
}

/** Keyboard focus that lands in a half-cut group header scrolls the header back whole. */
function revealFocusedGroupHeader(scroller: HTMLElement, target: EventTarget | null) {
  if (!(target instanceof Element)) return;
  const intro = target.closest<HTMLElement>('.setting-intro');
  if (!intro || !scroller.contains(intro)) return;
  const edge = scroller.getBoundingClientRect().top + scroller.clientTop;
  const { top, bottom } = intro.getBoundingClientRect();
  if (top < edge - 0.5 && bottom > edge + 0.5) scroller.scrollTop -= Math.ceil(edge - top);
  syncStickyGroupHeaders(scroller);
}

function Highlighted({ text, query }: { text: string; query: string }) {
  return <MatchedText text={text} query={query} className={styles.mark} />;
}

/**
 * Centered modal settings workspace: single-layer category navigation on the left
 * (collapsing to a horizontal pill bar on narrow screens), cross-category instant search,
 * and an independent scrollable panel on the right without wheel-edge category hijacking.
 */
export function SettingsModal<T extends string>({
  open,
  onClose,
  items,
  value,
  onChange,
  searchEntries = [],
  onSelectSearchResult,
  anchorRequest,
  error,
  onDismissError,
  previewBanner,
  onSubViewEscape,
  closeDisabled = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  items: SettingsCategory<T>[];
  value: T;
  onChange: (value: T) => void;
  searchEntries?: ReadonlyArray<SettingsSearchEntry>;
  onSelectSearchResult?: (entry: SettingsSearchEntry) => void;
  anchorRequest?: { anchor?: string; token: number } | null;
  error?: ApiError | null;
  onDismissError?: () => void;
  previewBanner?: string | null;
  onSubViewEscape?: () => boolean;
  closeDisabled?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const beforeSearch = useRef<number | null>(null);
  const ime = useImeGuard();
  const flashTargetRef = useRef<HTMLElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const pointerIndex = useRef<number | null>(null);
  const [previous, setPrevious] = useState<{ query: string; id: string; category: string } | null>(null);
  const [horizontal, setHorizontal] = useState(false);
  const [flashAnchor, setFlashAnchor] = useState<string | null>(null);
  const [navFade, setNavFade] = useState({ left: false, right: false });
  const [bodyScrolled, setBodyScrolled] = useState(false);
  const updateBodyScrolled = useCallback(() => {
    const scroller = scrollerRef.current;
    const scrolled = (scroller?.scrollTop ?? 0) > 0;
    setBodyScrolled((prev) => (prev === scrolled ? prev : scrolled));
    if (scroller) syncStickyGroupHeaders(scroller);
  }, []);
  const subViewHandlers = useRef<Array<() => boolean>>([]);
  const clearFlashTarget = useCallback(() => {
    if (flashTargetRef.current) {
      flashTargetRef.current.removeAttribute('data-flash-anchor');
      flashTargetRef.current = null;
    }
  }, []);
  const updateNavFade = useCallback(() => {
    const el = navRef.current;
    if (!el) return;
    setHorizontal(!!listRef.current && getComputedStyle(listRef.current).display === 'flex');
    const overflow = el.scrollWidth - el.clientWidth > 2;
    const left = overflow && el.scrollLeft > 2;
    const right = overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setNavFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  const registerSubViewEscape = useCallback((handler: () => boolean) => {
    subViewHandlers.current.push(handler);
    return () => { subViewHandlers.current = subViewHandlers.current.filter((item) => item !== handler); };
  }, []);
  const escapeSubView = useCallback(() => {
    return [...subViewHandlers.current].reverse().some(handler => handler());
  }, []);

  const active = items.find((item) => item.id === value) ?? items[0];
  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;
  const results = useMemo(() => filterSettingsSearchEntries(searchEntries, trimmedQuery), [searchEntries, trimmedQuery]);
  const safeIndex = results.length ? Math.min(activeIndex, results.length - 1) : 0;

  useLayoutEffect(() => {
    const element = dialogRef.current;
    if (!element || !open) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!element.open) {
      element.showModal();
      element.focus({ preventScroll: true });
    }
    const release = containDialogScroll(element);
    return () => {
      release();
      if (element.open) element.close();
      const target = returnFocus.current;
      if (target?.isConnected) requestAnimationFrame(() => {
        if (!dialogRef.current?.open && document.activeElement === document.body) target.focus({ preventScroll: true });
      });
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIndex(0);
      setPrevious(null);
      beforeSearch.current = null;
      setFlashAnchor(null);
      clearFlashTarget();
    }
  }, [open, clearFlashTarget]);

  useEffect(() => {
    if (!open) return;
    const el = navRef.current;
    const raf = requestAnimationFrame(updateNavFade);
    const wheel = (event: WheelEvent) => { if (el) scrollStripWithWheel(el, event); };
    el?.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('resize', updateNavFade);
    let observer: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateNavFade);
      observer.observe(el);
      if (listRef.current) observer.observe(listRef.current);
    }
    return () => {
      cancelAnimationFrame(raf);
      el?.removeEventListener('wheel', wheel);
      window.removeEventListener('resize', updateNavFade);
      observer?.disconnect();
    };
  }, [open, items.length, updateNavFade]);

  useLayoutEffect(() => {
    if (!open) return;
    const section = scrollerRef.current;
    if (section) section.scrollTop = isSearching ? 0 : beforeSearch.current ?? 0;
    if (!isSearching) beforeSearch.current = null;
    updateBodyScrolled();
  }, [open, value, isSearching, updateBodyScrolled]);

  useLayoutEffect(() => {
    if (!isSearching || !results.length) return;
    // A partially visible result under the pointer should stay under it.
    if (pointerIndex.current === safeIndex) {
      pointerIndex.current = null;
      return;
    }
    const current = resultsRef.current?.children[safeIndex];
    if (!current) return;
    current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [safeIndex, trimmedQuery, isSearching, results.length, horizontal]);

  // The narrow category bar scrolls sideways: bring the selected category clear of the edge fades.
  useLayoutEffect(() => {
    const nav = navRef.current;
    const tab = listRef.current?.querySelector<HTMLElement>(`[data-category="${active.id}"]`);
    if (!open || !nav || !tab || nav.scrollWidth <= nav.clientWidth) return;
    const bar = nav.getBoundingClientRect();
    const box = tab.getBoundingClientRect();
    if (box.right > bar.right - NAV_FADE) nav.scrollLeft += box.right - bar.right + NAV_FADE;
    else if (box.left < bar.left + NAV_FADE) nav.scrollLeft += box.left - bar.left - NAV_FADE;
  }, [open, active.id, horizontal]);

  // Group heights change without a scroll (async lists, expanded rows, search results):
  // re-derive which sticky headers are stuck or pushed once per frame.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!open || !scroller) return;
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; syncStickyGroupHeaders(scroller); });
    };
    const mutations = typeof MutationObserver !== 'undefined' ? new MutationObserver(schedule) : null;
    mutations?.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden'] });
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    resize?.observe(scroller);
    const onFocusIn = (event: FocusEvent) => revealFocusedGroupHeader(scroller, event.target);
    scroller.addEventListener('focusin', onFocusIn);
    schedule();
    return () => {
      cancelAnimationFrame(raf);
      mutations?.disconnect();
      resize?.disconnect();
      scroller.removeEventListener('focusin', onFocusIn);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !anchorRequest?.anchor) return;
    const anchor = anchorRequest.anchor;
    let raf = 0;
    let observer: MutationObserver | null = null;
    let timeout = 0;
    const applyTarget = () => {
      const target = dialogRef.current?.querySelector<HTMLElement>(`#${CSS.escape(anchor)}`);
      if (!target?.getClientRects().length) return false;
      if (target instanceof HTMLDetailsElement) target.open = true;
      target.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior });
      if (dialogRef.current && (document.activeElement === searchRef.current || document.activeElement === document.body || document.activeElement === dialogRef.current)) {
        // Tab should continue from the destination instead of traversing the
        // entire category again. Avoid triggering or selecting a control.
        if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
      clearFlashTarget();
      target.setAttribute('data-flash-anchor', 'true');
      flashTargetRef.current = target;
      setFlashAnchor(anchor);
      observer?.disconnect();
      observer = null;
      if (timeout) {
        window.clearTimeout(timeout);
        timeout = 0;
      }
      return true;
    };
    raf = requestAnimationFrame(() => {
      if (applyTarget()) return;
      const root = scrollerRef.current ?? dialogRef.current;
      if (!root || typeof MutationObserver === 'undefined') return;
      observer = new MutationObserver(() => {
        applyTarget();
      });
      observer.observe(root, { childList: true, subtree: true });
      timeout = window.setTimeout(() => {
        observer?.disconnect();
        observer = null;
      }, 2500);
    });
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      if (timeout) window.clearTimeout(timeout);
    };
  }, [open, value, anchorRequest, clearFlashTarget]);

  useEffect(() => {
    if (!flashAnchor) {
      clearFlashTarget();
      return;
    }
    const timer = window.setTimeout(() => {
      setFlashAnchor(null);
      clearFlashTarget();
    }, 1400);
    return () => window.clearTimeout(timer);
  }, [flashAnchor, clearFlashTarget]);

  useEffect(() => clearFlashTarget, [clearFlashTarget]);

  function hasOtherOpenDialog() {
    return [...document.querySelectorAll('dialog[open]')].some((node) => node !== dialogRef.current);
  }

  function search(next: string, index = 0) {
    pointerIndex.current = null;
    if (!isSearching && next.trim()) beforeSearch.current = scrollerRef.current?.scrollTop ?? 0;
    setQuery(next);
    setActiveIndex(index);
  }

  function cancelLayer() {
    if (closeDisabled) return true;
    if (query) { search(''); searchRef.current?.focus(); return true; }
    return escapeSubView() || !!onSubViewEscape?.();
  }

  function selectCategory(next: T) {
    if (value !== next) beforeSearch.current = null;
    setPrevious(null);
    search('');
    onChange(next);
  }

  function pickSearchResult(entry: SettingsSearchEntry) {
    beforeSearch.current = null;
    setPrevious({ query, id: entry.id, category: entry.category });
    search('');
    onSelectSearchResult?.(entry);
  }

  function backToResults() {
    if (!previous) return;
    const found = filterSettingsSearchEntries(searchEntries, previous.query);
    search(previous.query, Math.max(0, found.findIndex(entry => entry.id === previous.id)));
    setPrevious(null);
    searchRef.current?.focus();
  }

  function moveResults(event: KeyboardEvent<HTMLInputElement>) {
    if (ime.isImeEvent(event)) {
      if (!event.nativeEvent.isComposing && ['Enter', 'Escape'].includes(event.key)) event.preventDefault();
      return;
    }
    if (!results.length || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Enter' && results[safeIndex]) {
      event.preventDefault();
      if (!event.repeat) pickSearchResult(results[safeIndex]);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp'].includes(event.key)) return;
    event.preventDefault();
    pointerIndex.current = null;
    const count = results.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      setActiveIndex((safeIndex + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
    } else {
      const row = resultsRef.current?.children[safeIndex]?.getBoundingClientRect().height;
      const step = row ? Math.max(1, Math.floor((scrollerRef.current?.clientHeight ?? 0) / row) - 1) : 1;
      setActiveIndex(Math.max(0, Math.min(count - 1, safeIndex + (event.key === 'PageDown' ? step : -step))));
    }
  }

  function moveTabs(event: KeyboardEvent<HTMLDivElement>) {
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const index = items.findIndex((item) => item.id === value);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : (index + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
    selectCategory(items[next].id);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-category="${items[next].id}"]`)?.focus());
  }

  function handleDialogKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || !(event.target instanceof Element) || event.target.closest('dialog') !== event.currentTarget || ime.isImeEvent(event)) return;
    if (event.key === 'Escape') {
      if (cancelLayer()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (withMod(event) && event.key.toLowerCase() === 's') {
      if (isSearching) { event.preventDefault(); return; }
      const saveButton = [...(dialogRef.current?.querySelectorAll<HTMLButtonElement>('[data-dialog-save]:not(:disabled)') ?? [])]
        .find((button) => button.getClientRects().length > 0);
      if (saveButton) {
        event.preventDefault();
        if (!event.repeat) saveButton.click();
      }
      return;
    }
    const findShortcut = withMod(event) && event.key.toLowerCase() === 'f';
    const slashShortcut = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditableTarget(event.target);
    if (findShortcut) {
      event.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }
    if (slashShortcut) {
      event.preventDefault();
      const scroller = scrollerRef.current;
      const viewport = scroller?.getBoundingClientRect();
      const fields = [...(scroller?.querySelectorAll<HTMLInputElement>('input[data-page-search]:enabled') ?? [])]
        .filter(field => field.getClientRects().length && !field.closest('[data-pushed]'));
      const visible = fields.find(field => {
        const box = field.getBoundingClientRect();
        return viewport && box.bottom <= viewport.bottom && box.top >= viewport.top;
      });
      const local = event.target.closest('section')?.querySelector<HTMLInputElement>('input[data-page-search]:enabled');
      const target = local?.getClientRects().length ? local : visible ?? fields[0] ?? searchRef.current;
      target?.focus();
      target?.select();
    }
  }

  if (!open) return null;

  return <dialog
    ref={dialogRef}
    tabIndex={-1}
    className={styles.modal}
    data-settings-modal="true"
    data-searching={isSearching || undefined}
    aria-labelledby={titleId}
    data-flash-anchor={flashAnchor ?? undefined}
    onCancel={(event) => {
      if (event.target !== dialogRef.current) return;
      event.preventDefault();
      if (!cancelLayer()) onClose();
    }}
    onMouseDown={(event) => {
      if (event.target === dialogRef.current && !closeDisabled && !hasOtherOpenDialog()) onClose();
    }}
    onKeyDown={handleDialogKeyDown}
    onCompositionStart={ime.onCompositionStart}
    onCompositionEnd={ime.onCompositionEnd}
    onBlur={ime.reset}
  >
    <ToastHost>
    <div className={styles.shell}>
      <aside className={styles.sidebar}>
        <div className={styles.railTop}>
          <div className={styles.brandRow}>
            <h1 id={titleId} className={styles.modalTitle}>{t('common.pages.settings.title')}</h1>
            <kbd className={styles.searchKey} aria-hidden="true">{modLabel} F</kbd>
          </div>
          <IconButton
            size="sm"
            className={styles.mobileClose}
            disabled={closeDisabled}
            onClick={onClose}
            aria-label={t('common.dialog.close')}
            title={t('common.dialog.closeEsc')}
            icon={<Icon name="close" size={16} />}
          />
        </div>

        <SearchField
          size="sm"
          type="search"
          inputRef={searchRef}
          value={query}
          title={searchShortcutHint()}
          label={t('settings.search.label')}
          placeholder={t('settings.search.placeholder')}
          inputData={{ 'aria-controls': isSearching ? `${titleId}-results` : undefined, 'aria-activedescendant': results.length ? `${titleId}-hit-${safeIndex}` : undefined }}
          onChange={search}
          onKeyDown={moveResults}
        />

        <div
          className={styles.navWrap}
          data-fade-left={navFade.left ? 'true' : undefined}
          data-fade-right={navFade.right ? 'true' : undefined}
        >
          <nav ref={navRef} className={styles.nav} aria-label={t('settings.tabs.label')} onScroll={updateNavFade}>
            <div
              ref={listRef}
              className={styles.list}
              role="tablist"
              aria-orientation={horizontal ? 'horizontal' : 'vertical'}
              aria-label={t('settings.tabs.label')}
              onKeyDown={moveTabs}
            >
              {items.map((item) => {
                const selected = !isSearching && item.id === active.id;
                return <button
                  key={item.id}
                  type="button"
                  role="tab"
                  id={`settings-tab-${item.id}`}
                  data-category={item.id}
                  aria-selected={selected}
                  aria-controls="settings-panel"
                  tabIndex={item.id === active.id ? 0 : -1}
                  className={styles.item}
                  aria-label={item.label}
                  title={item.hint}
                  onClick={() => selectCategory(item.id)}
                >
                  <span className={styles.glyph} aria-hidden="true"><Icon name={item.icon} size={16} /></span>
                  <span className={styles.text}>
                    <strong>{item.label}</strong>
                  </span>
                </button>;
              })}
            </div>
          </nav>
        </div>
      </aside>

      <div className={styles.stage}>
        <header className={styles.stageHead}>
          <div className={styles.stageCopy}>
            {!isSearching && previous?.category === value && <IconButton
              size="sm" variant="ghost" className={styles.backSearch}
              aria-label={t('settings.search.return')} title={t('settings.search.return')}
              icon={<Icon name="arrowLeft" size={16} />} onClick={backToResults}
            />}
            <span className={styles.stageTitle}>{isSearching ? t('settings.search.resultsLabel') : active.label}</span>
            {isSearching ? <p className={styles.stageHint} role="status">
              {t('settings.search.resultCount', { count: results.length })}
            </p> : <p className={styles.stageHint}>{active.hint}</p>}
          </div>
          <IconButton
            size="sm"
            className={styles.desktopClose}
            disabled={closeDisabled}
            onClick={onClose}
            aria-label={t('common.dialog.close')}
            title={t('common.dialog.closeEsc')}
            icon={<Icon name="close" size={16} />}
          />
        </header>

        <div
          ref={scrollerRef}
          className={styles.body}
          data-settings-scroll=""
          data-scrolled={bodyScrolled ? 'true' : undefined}
          onScroll={updateBodyScrolled}
        >
          {previewBanner && <div className="environment-banner" role="status">
            <span className="banner-icon"><Icon name="info" size={16} /></span>
            <span>{previewBanner}</span>
          </div>}
          {error && <div className="error-banner" role="alert">
            <span className="banner-icon"><Icon name="alert" size={16} /></span>
            <div className="error-copy">
              <strong>{error.message}</strong>
              {error.action && <span>{error.action}</span>}
              {error.data_directory && <code>{displayPath(error.data_directory)}</code>}
            </div>
            {onDismissError && <button type="button" onClick={onDismissError} aria-label={t('common.dismissError')}><Icon name="close" size={14} /></button>}
          </div>}

          {isSearching && <div id={`${titleId}-results`} className={styles.searchPane} role="region" aria-label={t('settings.search.resultsLabel')}>
            {results.length > 0 ? <ul ref={resultsRef} className={styles.resultList}>
              {results.map((entry, idx) => <li key={entry.id}>
                <button
                  type="button"
                  id={`${titleId}-hit-${idx}`}
                  className={styles.resultRow}
                  data-active={idx === safeIndex || undefined}
                  aria-current={idx === safeIndex || undefined}
                  onFocus={() => setActiveIndex(idx)}
                  onPointerMove={event => {
                    if (event.pointerType !== 'mouse' || idx === safeIndex || !(event.movementX || event.movementY)) return;
                    pointerIndex.current = idx;
                    setActiveIndex(idx);
                  }}
                  onClick={() => pickSearchResult(entry)}
                >
                  <span className={styles.resultIcon} aria-hidden="true">
                    {entry.toolId ? <ToolIcon toolId={entry.toolId} size={20} /> : <Icon name={entry.categoryIcon} size={16} />}
                  </span>
                  <span className={styles.resultBody}>
                    <span className={styles.resultHead}>
                      <strong><Highlighted text={entry.title} query={trimmedQuery} /></strong>
                      <Badge tone="neutral">{entry.categoryLabel}</Badge>
                    </span>
                    <small><Highlighted text={entry.description} query={trimmedQuery} /></small>
                  </span>
                  <span className={styles.resultAction} aria-hidden="true">
                    <span>{t('settings.search.jumpHint')}</span>
                    <Icon name="chevronRight" size={14} />
                  </span>
                </button>
              </li>)}
            </ul> : <StatePanel
              state="no-results"
              title={t('settings.search.noMatchTitle')}
              detail={t('settings.search.noMatchDetail', { query: trimmedQuery })}
              action={<Button size="sm" onClick={() => { search(''); searchRef.current?.focus(); }}>{t('common.search.clear')}</Button>}
            />}
          </div>}

          <section
            hidden={isSearching}
            className={styles.panel}
            role="tabpanel"
            id="settings-panel"
            aria-label={active.label}
          >
            <SubViewEscapeContext.Provider value={registerSubViewEscape}>{children}</SubViewEscapeContext.Provider>
          </section>
        </div>
      </div>
    </div>
    </ToastHost>
  </dialog>;
}

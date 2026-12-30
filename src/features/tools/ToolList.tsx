import { scrollStripWithWheel } from '../../lib/horizontalWheel';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterSelectOption } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { MatchedText } from '../../components/MatchedText';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, FilterChip, SearchField } from '../../components/ui';
import type { AdapterDescriptor } from '../../types/native';
import { MANY_TOOLS, needsAttention, toolGroups, type ToolStatus } from './toolStatusModel';
import styles from './ToolList.module.css';

/** The same tools for the narrow header dropdown: the mark as text, the ones not installed last. */
export function toolPickerOptions(tools: AdapterDescriptor[], statuses: Readonly<Record<string, ToolStatus>>, missing: ReadonlySet<string>, t: TFunction): FilterSelectOption[] {
  const groups = toolGroups(tools, { missing, statuses, current: '' });
  return [...groups.installed, ...groups.missing].map(tool => {
    const state = statuses[tool.id]?.state;
    return { value: tool.id, label: tool.name, icon: <ToolIcon toolId={tool.id} size={18} />, note: state && state !== 'checking' && state !== 'current' ? t(`tools.list.state.${state}`) : undefined };
  });
}

/** One Tab stop. The cards are one line: ←/→ (and ↑/↓) go through them in order; none of them opens one. */
function navigateCards(event: KeyboardEvent<HTMLElement>): boolean {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return false;
  const cards = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-tool-id]')];
  const current = cards.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return false;
  event.preventDefault();
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? cards.length - 1 : (current + step + cards.length) % cards.length;
  cards[next].focus({ preventScroll: true });
  reveal(event.currentTarget, cards[next]);
  return true;
}

/** Scrolls only the line, never the page; scrollIntoView would move both. */
function reveal(box: HTMLElement, card: HTMLElement) {
  const line = box.getBoundingClientRect();
  const at = card.getBoundingClientRect();
  if (at.left < line.left) box.scrollLeft += at.left - line.left;
  else if (at.right > line.right) box.scrollLeft += at.right - line.right;
}

/** The managed CLIs above the open one: one click, or arrows and Enter, switches. They stay on one line that
    scrolls sideways; many of them are smaller and get a search, which the page puts in its title line. */
export function ToolList({ tools, statuses, missing, value, onPick, searchSlot }: {
  tools: AdapterDescriptor[];
  statuses: Readonly<Record<string, ToolStatus>>;
  missing: ReadonlySet<string>;
  value: string;
  onPick: (toolId: string) => void;
  searchSlot?: HTMLElement | null;
}) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState('');
  const [attentionOnly, setAttentionOnly] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const many = tools.length > MANY_TOOLS;
  const attention = tools.filter(tool => needsAttention(statuses[tool.id])).length;
  useEffect(() => { if (!many) { setQuery(''); setAttentionOnly(false); } }, [many]);
  const groups = useMemo(() => toolGroups(tools, { missing, statuses, query, attentionOnly, current: value }), [tools, missing, statuses, query, attentionOnly, value]);
  const shown = [...groups.installed, ...groups.missing];
  // One Tab stop: the open tool, or the first match while a search hides it.
  const stop = shown.some(tool => tool.id === value) ? value : shown[0]?.id;
  const [ends, setEnds] = useState({ before: false, after: false });
  // Once a reader slides the line, only another pick or search moves it for them.
  const slid = useRef(false);
  const scrolling = ends.before || ends.after;
  const showOpen = useCallback(() => {
    const box = list.current;
    if (!box) return;
    const focused = box.querySelector<HTMLElement>('[data-tool-id]:focus-visible');
    if (focused) reveal(box, focused);
    else if (!slid.current) {
      const open = box.querySelector<HTMLElement>('[aria-current="true"]');
      if (open) reveal(box, open);
      else box.scrollLeft = 0;
    }
  }, []);
  useLayoutEffect(() => { slid.current = false; showOpen(); }, [value, query, attentionOnly, showOpen]);
  // States that arrive late make the cards wider.
  useLayoutEffect(showOpen, [statuses, missing, scrolling, showOpen]);
  // The arrows show only where there is more. Names, states and the window all change the width.
  const measure = useCallback(() => {
    const box = list.current;
    if (!box) return;
    // Compare with the entire line so the arrows can disappear again when the window grows.
    const overflow = box.scrollWidth > (box.parentElement?.clientWidth ?? box.clientWidth) + 1;
    const before = overflow && box.scrollLeft > 1;
    const after = overflow && box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
    setEnds(last => last.before === before && last.after === after ? last : { before, after });
  }, []);
  useLayoutEffect(measure);
  useEffect(() => {
    const box = list.current;
    if (!box) return;
    const observer = new ResizeObserver(() => { showOpen(); measure(); });
    observer.observe(box);
    // A plain wheel moves the line sideways and goes back to the page at either end.
    const wheel = (event: WheelEvent) => {
      slid.current = true;
      scrollStripWithWheel(box, event);
    };
    box.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); box.removeEventListener('wheel', wheel); };
  }, [measure, showOpen]);
  const slide = (direction: 1 | -1) => {
    const box = list.current;
    slid.current = true;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!box) return;
    // The next group starts at a card boundary, keeping one whole tool as a point of reference.
    const { left, right } = box.getBoundingClientRect();
    const cards = Array.from(box.querySelectorAll<HTMLElement>('[data-tool-id]'), node => node.getBoundingClientRect());
    const anchor = direction > 0
      ? cards.filter(at => at.left > left + 1 && at.right <= right + 1).pop()
      : cards.find(at => at.left >= left - 1 && at.right < right - 1);
    const step = anchor ? (direction > 0 ? anchor.left - left : anchor.right - right) : direction * box.clientWidth * .7;
    box.scrollBy({ left: step, behavior: still ? 'auto' : 'smooth' });
  };
  const reset = () => {
    setQuery('');
    setAttentionOnly(false);
    searchInput.current?.focus({ preventScroll: true });
  };
  const focusFirst = () => {
    const box = list.current;
    const first = box?.querySelector<HTMLButtonElement>('[data-tool-id]');
    if (!box || !first) return;
    slid.current = true;
    first.focus({ preventScroll: true });
    reveal(box, first);
  };

  const card = (tool: AdapterDescriptor) => {
    const status = statuses[tool.id];
    const state = status?.state ?? 'checking';
    const label = t(`tools.list.state.${state}`);
    const mark = state === 'update' ? <i className={styles.dot} />
      : state === 'problem' || state === 'unknown' ? <Icon name="alert" size={13} />
        : state === 'missing' ? <Icon name="download" size={13} /> : null;
    return <button key={tool.id} type="button" className={styles.card} data-tool-id={tool.id} data-state={state} aria-label={`${tool.name} ${label}`} aria-current={tool.id === value || undefined} tabIndex={tool.id === stop ? 0 : -1} title={[tool.name, status?.version, label].filter(Boolean).join(' · ')} onClick={() => { if (tool.id !== value) onPick(tool.id); }}>
      <ToolIcon toolId={tool.id} size={many ? 20 : 26} />
      <span className={styles.copy}>
        <span className={styles.name}><MatchedText text={tool.name} query={query} /></span>
        {!many && <span className={styles.detail} aria-hidden="true">
          {status?.version && <span className={styles.version}>{status.version}</span>}
          {(!status?.version || mark) && <span className={styles.state}>{mark}<span>{label}</span></span>}
        </span>}
      </span>
      {many && mark && <span className={styles.state} aria-hidden="true">{mark}</span>}
    </button>;
  };
  const search = many && <div className={styles.tools} data-tool-search>
      <SearchField inputRef={searchInput} size="sm" className={styles.search} label={t('tools.workspace.searchTool')} placeholder={t('tools.workspace.searchTool')} value={query} onChange={setQuery} onKeyDown={event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); focusFirst(); }
        else if (event.key === 'Escape' && !query && attentionOnly) { event.preventDefault(); event.stopPropagation(); reset(); }
        else if (event.key === 'Enter' && query.trim() && shown[0]) {
          event.preventDefault();
          focusFirst();
          if (shown[0].id !== value) onPick(shown[0].id);
        }
      }} />
      <FilterChip active={attentionOnly} disabled={!attention && !attentionOnly} count={attention} onClick={() => setAttentionOnly(on => !on)}>{t('tools.list.attention')}</FilterChip>
    </div>;
  return <nav className={styles.list} lang={i18n.language} aria-label={t('tools.list.label')} data-tool-list data-many={many || undefined}>
    {searchSlot ? createPortal(search, searchSlot) : search}
    <div className={styles.line} data-scrollable={scrolling || undefined}>
      <div ref={list} className={styles.cards} data-before={ends.before || undefined} data-after={ends.after || undefined} onKeyDown={event => {
        if (navigateCards(event)) slid.current = true;
        else if (event.key === 'Escape' && (query || attentionOnly)) { event.preventDefault(); event.stopPropagation(); reset(); }
      }} onFocus={event => {
        if (event.target.matches('[data-tool-id]:focus-visible')) reveal(event.currentTarget, event.target);
      }} onScroll={measure} onTouchMove={() => { slid.current = true; }}>
        {groups.installed.map(card)}
        {groups.missing.length > 0 && <div className={styles.group} role="group" aria-label={t('tools.list.state.missing')} data-tool-group="missing">{groups.missing.map(card)}</div>}
        {!shown.length && <div className={styles.empty}>
          <span role="status">{t('tools.list.noMatch')}</span>
          <Button variant="ghost" size="sm" onClick={reset}>{t('tools.list.reset')}</Button>
        </div>}
      </div>
      {/* The keyboard has the arrow keys. The gutters keep both pointer controls off the names. */}
      {ends.before && <button type="button" className={styles.slide} data-side="before" title={t('tools.list.previous')} aria-label={t('tools.list.previous')} tabIndex={-1} onClick={() => slide(-1)}><Icon name="chevronLeft" size={16} /></button>}
      {ends.after && <button type="button" className={styles.slide} data-side="after" title={t('tools.list.next')} aria-label={t('tools.list.next')} tabIndex={-1} onClick={() => slide(1)}><Icon name="chevronRight" size={16} /></button>}
    </div>
  </nav>;
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterSelectOption } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { FilterChip, SearchField } from '../../components/ui';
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

/** Room the arrow and its fade take at each end of the line. */
const EDGE = 56;

/** Scrolls only the line, never the page; scrollIntoView would move both. */
function reveal(box: HTMLElement, card: HTMLElement) {
  const line = box.getBoundingClientRect();
  const at = card.getBoundingClientRect();
  if (at.left < line.left + EDGE) box.scrollLeft += at.left - line.left - EDGE;
  else if (at.right > line.right - EDGE) box.scrollLeft += at.right - line.right + EDGE;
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
  const showOpen = useCallback(() => {
    const box = list.current;
    const open = box?.querySelector<HTMLElement>('[aria-current="true"]');
    if (box && open && !slid.current) reveal(box, open);
  }, []);
  useLayoutEffect(() => { slid.current = false; showOpen(); }, [value, query, attentionOnly, showOpen]);
  // States that arrive late make the cards wider.
  useLayoutEffect(showOpen, [statuses, missing, showOpen]);
  // The arrows show only where there is more. Names, states and the window all change the width.
  const measure = useCallback(() => {
    const box = list.current;
    if (!box) return;
    const before = box.scrollLeft > 1;
    const after = box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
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
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const from = box.scrollLeft;
      box.scrollLeft += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      if (box.scrollLeft !== from) event.preventDefault();
    };
    box.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); box.removeEventListener('wheel', wheel); };
  }, [measure, showOpen]);
  const slide = (direction: 1 | -1) => {
    const box = list.current;
    slid.current = true;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    box?.scrollBy({ left: direction * box.clientWidth * .7, behavior: still ? 'auto' : 'smooth' });
  };

  const card = (tool: AdapterDescriptor) => {
    const status = statuses[tool.id];
    const state = status?.state ?? 'checking';
    const label = t(`tools.list.state.${state}`);
    const installedQuiet = state === 'current' || state === 'unverified';
    return <button key={tool.id} type="button" className={styles.card} data-tool-id={tool.id} data-state={state} aria-current={tool.id === value || undefined} tabIndex={tool.id === stop ? 0 : -1} title={[tool.name, status?.version, label].filter(Boolean).join(' · ')} onClick={() => { if (tool.id !== value) onPick(tool.id); }}>
      <ToolIcon toolId={tool.id} size={many ? 20 : 26} />
      <span className={styles.copy}>
        <span className={styles.name}>{tool.name}</span>
        {!many && <span className={styles.version} aria-hidden="true">{status?.version || (state === 'missing' || state === 'checking' ? '–' : label)}</span>}
      </span>
      {/* Installed CLIs show a quiet live dot; states that ask for action keep their mark or wording. */}
      {(state === 'update' || state === 'problem' || state === 'missing' || installedQuiet) && <span className={styles.state} aria-hidden="true">{installedQuiet ? <i className={styles.dot} /> : many && state === 'missing' ? <Icon name="arrowDown" size={12} /> : many && state === 'problem' ? <Icon name="alert" size={12} /> : many && state === 'update' ? <i className={styles.dot} /> : <><span>{label}</span><i className={styles.dot} /></>}</span>}
      <span className="sr-only">{` ${label}`}</span>
    </button>;
  };
  const search = many && <div className={styles.tools} data-tool-search>
      <SearchField size="sm" className={styles.search} label={t('tools.workspace.searchTool')} placeholder={t('tools.workspace.searchTool')} value={query} onChange={setQuery} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'ArrowDown') { event.preventDefault(); list.current?.querySelector<HTMLButtonElement>('button')?.focus(); }
        else if (event.key === 'Enter' && query.trim() && shown[0]) { event.preventDefault(); if (shown[0].id !== value) onPick(shown[0].id); }
      }} />
      <FilterChip active={attentionOnly} disabled={!attention && !attentionOnly} count={attention} onClick={() => setAttentionOnly(on => !on)}>{t('tools.list.attention')}</FilterChip>
    </div>;
  return <nav className={styles.list} lang={i18n.language} aria-label={t('tools.list.label')} data-tool-list data-many={many || undefined}>
    {searchSlot ? createPortal(search, searchSlot) : search}
    <div className={styles.line} data-before={ends.before || undefined} data-after={ends.after || undefined}>
    <div ref={list} className={styles.cards} onKeyDown={event => { if (navigateCards(event)) slid.current = true; }} onScroll={measure} onTouchMove={() => { slid.current = true; }}>
      {groups.installed.map(card)}
      {groups.missing.length > 0 && <div className={styles.group} role="group" aria-label={t('tools.list.state.missing')} data-tool-group="missing">{groups.missing.map(card)}</div>}
      {!shown.length && <p className={styles.empty} role="status">{t('tools.list.noMatch')}</p>}
    </div>
    {/* The keyboard has the arrow keys; these are for the pointer. */}
    {ends.before && <button type="button" className={styles.slide} data-side="before" tabIndex={-1} aria-hidden="true" onClick={() => slide(-1)}><Icon name="chevronLeft" size={16} /></button>}
    {ends.after && <button type="button" className={styles.slide} data-side="after" tabIndex={-1} aria-hidden="true" onClick={() => slide(1)}><Icon name="chevronRight" size={16} /></button>}
    </div>
  </nav>;
}

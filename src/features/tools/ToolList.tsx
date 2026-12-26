import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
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

/** One Tab stop. ←/→ go through the cards in order, ↑/↓ to the nearest card of the next line; none of them opens one. */
function navigateCards(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
  const cards = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-tool-id]')];
  const current = cards.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;
  event.preventDefault();
  let next = event.key === 'Home' ? 0 : event.key === 'End' ? cards.length - 1 : current;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') next = (current + (event.key === 'ArrowRight' ? 1 : -1) + cards.length) % cards.length;
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    const from = cards[current].getBoundingClientRect();
    const down = event.key === 'ArrowDown';
    const places = cards.map((card, index) => ({ index, box: card.getBoundingClientRect() })).filter(({ box }) => down ? box.top > from.top + 1 : box.top < from.top - 1);
    const line = down ? Math.min(...places.map(({ box }) => box.top)) : Math.max(...places.map(({ box }) => box.top));
    next = places.filter(({ box }) => Math.abs(box.top - line) < 1).sort((a, b) => Math.abs(a.box.left - from.left) - Math.abs(b.box.left - from.left))[0]?.index ?? current;
  }
  cards[next].focus();
}

/** The managed CLIs above the open one: one click, or arrows and Enter, switches. Many of them take one line each and get a search. */
export function ToolList({ tools, statuses, missing, value, onPick }: {
  tools: AdapterDescriptor[];
  statuses: Readonly<Record<string, ToolStatus>>;
  missing: ReadonlySet<string>;
  value: string;
  onPick: (toolId: string) => void;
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
  // Only the cards scroll to the open tool; scrollIntoView would move the page as well.
  useLayoutEffect(() => {
    const box = list.current;
    const card = box?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!box || !card) return;
    const top = card.offsetTop - box.offsetTop;
    if (top < box.scrollTop) box.scrollTop = top;
    else if (top + card.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + card.offsetHeight - box.clientHeight;
  }, [value, query, attentionOnly, missing]);

  const card = (tool: AdapterDescriptor) => {
    const status = statuses[tool.id];
    const state = status?.state ?? 'checking';
    const label = t(`tools.list.state.${state}`);
    const installedQuiet = state === 'current' || state === 'unverified';
    return <button key={tool.id} type="button" className={styles.card} data-tool-id={tool.id} data-state={state} aria-current={tool.id === value || undefined} tabIndex={tool.id === stop ? 0 : -1} title={[tool.name, status?.version, label].filter(Boolean).join(' · ')} onClick={() => { if (tool.id !== value) onPick(tool.id); }}>
      <ToolIcon toolId={tool.id} size={many ? 16 : 22} />
      <span className={styles.copy}>
        <span className={styles.name}>{tool.name}</span>
        {!many && <span className={styles.version} aria-hidden="true">{status?.version || (state === 'missing' || state === 'checking' ? '–' : label)}</span>}
      </span>
      {/* Installed CLIs show a quiet live dot; states that ask for action keep their mark or wording. */}
      {(state === 'update' || state === 'problem' || state === 'missing' || installedQuiet) && <span className={styles.state} aria-hidden="true">{installedQuiet ? <i className={styles.dot} /> : many && state === 'missing' ? <Icon name="arrowDown" size={12} /> : many && state === 'problem' ? <Icon name="alert" size={12} /> : many && state === 'update' ? <i className={styles.dot} /> : <><span>{label}</span><i className={styles.dot} /></>}</span>}
      <span className="sr-only">{` ${label}`}</span>
    </button>;
  };
  return <nav className={styles.list} lang={i18n.language} aria-label={t('tools.list.label')} data-tool-list data-many={many || undefined} style={{ '--tools': Math.max(shown.length, 1) } as CSSProperties}>
    {many && <div className={styles.tools}>
      <SearchField size="sm" className={styles.search} label={t('tools.workspace.searchTool')} placeholder={t('tools.workspace.searchTool')} value={query} onChange={setQuery} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'ArrowDown') { event.preventDefault(); list.current?.querySelector<HTMLButtonElement>('button')?.focus(); }
        else if (event.key === 'Enter' && query.trim() && shown[0]) { event.preventDefault(); if (shown[0].id !== value) onPick(shown[0].id); }
      }} />
      <FilterChip active={attentionOnly} disabled={!attention && !attentionOnly} count={attention} onClick={() => setAttentionOnly(on => !on)}>{t('tools.list.attention')}</FilterChip>
    </div>}
    <div ref={list} className={styles.cards} onKeyDown={navigateCards}>
      {groups.installed.map(card)}
      {groups.missing.length > 0 && <div className={styles.group} role="group" aria-label={t('tools.list.state.missing')} data-tool-group="missing">{groups.missing.map(card)}</div>}
      {!shown.length && <p className={styles.empty} role="status">{t('tools.list.noMatch')}</p>}
    </div>
  </nav>;
}

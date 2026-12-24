import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterSelectOption } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { FilterChip, SearchField } from '../../components/ui';
import { navigateList } from '../../lib/choiceNavigation';
import type { AdapterDescriptor } from '../../types/native';
import { MANY_TOOLS, needsAttention, toolGroups, type ToolStatus } from './toolStatusModel';
import styles from './ToolList.module.css';

/** The same rows for the narrow header dropdown: the mark as text, the ones not installed last. */
export function toolPickerOptions(tools: AdapterDescriptor[], statuses: Readonly<Record<string, ToolStatus>>, missing: ReadonlySet<string>, t: TFunction): FilterSelectOption[] {
  const groups = toolGroups(tools, { missing, statuses, current: '' });
  return [...groups.installed, ...groups.missing].map(tool => {
    const state = statuses[tool.id]?.state;
    return { value: tool.id, label: tool.name, icon: <ToolIcon toolId={tool.id} size={18} />, note: state && state !== 'checking' && state !== 'current' ? t(`tools.list.state.${state}`) : undefined };
  });
}

/** The managed CLIs beside the open one: one click, or arrows and Enter, switches. */
export function ToolList({ tools, statuses, missing, value, onPick }: {
  tools: AdapterDescriptor[];
  statuses: Readonly<Record<string, ToolStatus>>;
  missing: ReadonlySet<string>;
  value: string;
  onPick: (toolId: string) => void;
}) {
  const { t } = useTranslation();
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
  // Only this list scrolls to the open tool; scrollIntoView would move the page as well.
  useLayoutEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!box || !row) return;
    const top = row.offsetTop - box.offsetTop;
    if (top < box.scrollTop) box.scrollTop = top;
    else if (top + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + row.offsetHeight - box.clientHeight;
  }, [value, query, attentionOnly, missing]);

  const row = (tool: AdapterDescriptor) => {
    const status = statuses[tool.id];
    const state = status?.state ?? 'checking';
    const label = t(`tools.list.state.${state}`);
    return <button key={tool.id} type="button" className={styles.row} data-tool-id={tool.id} data-state={state} aria-current={tool.id === value || undefined} tabIndex={tool.id === stop ? 0 : -1} title={[tool.name, status?.version, label].filter(Boolean).join(' · ')} onClick={() => { if (tool.id !== value) onPick(tool.id); }}>
      <ToolIcon toolId={tool.id} size={20} />
      <span className={styles.copy}>
        <span className={styles.name}>{tool.name}</span>
        {/* The version, and a state in words or a dot only when it is not simply installed. The name says every state. */}
        <span className={styles.detail} aria-hidden="true">{state === 'problem' && <Icon name="alert" size={12} />}{state === 'problem' || state === 'unknown' || state === 'missing' ? label : status?.version || '–'}{state === 'update' && <i className={styles.dot} />}</span>
      </span>
      <span className="sr-only">{` ${label}`}</span>
    </button>;
  };
  return <nav className={styles.list} aria-label={t('tools.list.label')} data-tool-list>
    {many && <div className={styles.tools}>
      <SearchField size="sm" label={t('tools.workspace.searchTool')} placeholder={t('tools.workspace.searchTool')} value={query} onChange={setQuery} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'ArrowDown') { event.preventDefault(); list.current?.querySelector<HTMLButtonElement>('button')?.focus(); }
        else if (event.key === 'Enter' && query.trim() && shown[0]) { event.preventDefault(); if (shown[0].id !== value) onPick(shown[0].id); }
      }} />
      <FilterChip active={attentionOnly} disabled={!attention && !attentionOnly} count={attention} onClick={() => setAttentionOnly(on => !on)}>{t('tools.list.attention')}</FilterChip>
    </div>}
    <div ref={list} className={styles.rows} onKeyDown={navigateList}>
      {groups.installed.map(row)}
      {groups.missing.length > 0 && <div className={styles.group} role="group" aria-label={t('tools.list.state.missing')} data-tool-group="missing">
        <span className={styles.groupLabel} aria-hidden="true">{t('tools.list.state.missing')} {groups.missing.length}</span>
        {groups.missing.map(row)}
      </div>}
      {!shown.length && <p className={styles.empty} role="status">{t('tools.list.noMatch')}</p>}
    </div>
  </nav>;
}

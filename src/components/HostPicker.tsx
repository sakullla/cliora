import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { MatchedText } from './MatchedText';
import { RECENTS_SHOWN, hostAddress, hostQuery, keepHosts, noteRecentHost, togglePinnedHost, useHostOrder } from '../lib/hostList';
import { DENSITY_METRICS, useInterfaceDensity, type InterfaceDensity } from '../lib/interfaceDensity';
import { getRemoteHostHealth, getRemoteHostResults, native, nativeAvailable, subscribeRemoteHostResults, type RemoteHostResult } from '../lib/native';
import { rowWindow } from '../lib/rowWindow';
import { Icon } from './Icon';
import type { RemoteTarget } from '../types/remote';
import styles from './HostPicker.module.css';

/** Row and section heading heights in px. The list is laid out by arithmetic, never by measuring rows. */
const ROW: Record<InterfaceDensity, number> = { compact: 28, standard: 32, relaxed: 36 };
const HEADING = 24;
const OVERSCAN = 6;
const LIST_MAX = 384;
/** With this few hosts everything is in view, so a list of recent ones would only repeat it. */
const RECENTS_FROM = 9;

type Section = 'local' | 'pinned' | 'recent' | 'all' | 'match';
type Row = { key: string; heading: string } | { key: string; heading?: undefined; target: RemoteTarget | null };

export type HostPickerProps = {
  targets: RemoteTarget[];
  value: string;
  onChange: (targetId: string) => void;
  onManage?: () => void;
  label?: string;
};

const OPEN_EVENT = 'cliora:pick-host';

/**
 * Opens the picker mounted by HostPickerOutlet. `beside` places it next to the control that has the
 * focus once the current event is over, such as the trigger of the menu that is closing.
 */
export function openHostPicker({ beside = false }: { beside?: boolean } = {}) {
  const open = (anchor: Element | null) => window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: anchor instanceof HTMLElement && anchor !== document.body ? anchor : null }));
  if (beside) queueMicrotask(() => open(document.activeElement)); else open(null);
}

/** Mounted once by the shell: the picker for menus and the command palette, and the record of recent hosts. */
export function HostPickerOutlet({ savedHosts, ...picker }: HostPickerProps & { savedHosts: RemoteTarget[] | null }) {
  const [opened, setOpened] = useState<{ anchor: HTMLElement | null } | null>(null);
  useEffect(() => {
    const open = (event: Event) => setOpened({ anchor: (event as CustomEvent<HTMLElement | null>).detail });
    window.addEventListener(OPEN_EVENT, open);
    return () => window.removeEventListener(OPEN_EVENT, open);
  }, []);
  useEffect(() => { noteRecentHost(picker.value); }, [picker.value]);
  useEffect(() => { if (savedHosts) keepHosts(savedHosts.map((target) => target.id)); }, [savedHosts]);
  return opened && <HostPicker {...picker} anchor={opened.anchor} side onClose={() => setOpened(null)} />;
}

/**
 * The one place to choose where things run. It is a searchable list whose size on screen does not depend
 * on how many hosts are saved, and opening it asks the backend and the hosts nothing.
 */
export function HostPicker({ targets, value, onChange, onManage, label, anchor, side = false, onClose }: HostPickerProps & {
  /** The control the picker belongs to; without one it opens near the top of the window. */
  anchor: HTMLElement | null;
  /** Beside the anchor rather than above or below it. */
  side?: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { density } = useInterfaceDensity();
  const results = useSyncExternalStore(subscribeRemoteHostResults, getRemoteHostResults);
  const healthMap = useSyncExternalStore(subscribeRemoteHostResults, getRemoteHostHealth);
  const { pinned, recent } = useHostOrder();
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [probingIds, setProbingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [box, setBox] = useState<{ top?: number; bottom?: number; left: number; width: number; list: number } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const manage = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const reveal = useRef(true);
  const reclaimed = useRef(false);
  const listId = useId();
  const name = label ?? t('common.host.label');
  const localName = t('common.host.local');
  const localDetail = t('common.host.localDetail');
  const rowHeight = ROW[density];
  const typed = query.trim();

  const enabled = useMemo(() => targets.filter((target) => target.enabled !== false), [targets]);
  const rows = useMemo<Row[]>(() => {
    const row = (section: Section, target: RemoteTarget | null): Row => ({ key: `${section}:${target?.id ?? 'local'}`, target });
    if (typed) {
      const words = typed.toLowerCase().split(/\s+/);
      const matches = enabled.filter(hostQuery(typed));
      return [
        ...(words.every((word) => `${localName} ${localDetail}`.toLowerCase().includes(word)) ? [row('match', null)] : []),
        ...matches.map((target) => row('match', target)),
      ];
    }
    const byId = new Map(enabled.map((target) => [target.id, target]));
    const pick = (ids: readonly string[]) => ids.flatMap((id) => byId.get(id) ?? []);
    const pinnedHosts = pick(pinned);
    const recentHosts = enabled.length < RECENTS_FROM ? [] : pick(recent.filter((id) => !pinned.includes(id))).slice(0, RECENTS_SHOWN);
    const section = (id: 'pinned' | 'recent' | 'all', items: RemoteTarget[]): Row[] => items.length ? [{ key: `heading:${id}`, heading: t(`common.host.${id}`) }, ...items.map((target) => row(id, target))] : [];
    return [row('local', null), ...section('pinned', pinnedHosts), ...section('recent', recentHosts), ...section('all', enabled)];
  }, [enabled, pinned, recent, typed, localName, localDetail, t]);

  const { offsets, height, choices } = useMemo(() => {
    const offsets: number[] = [];
    const choices: number[] = [];
    let height = 0;
    rows.forEach((row, index) => {
      offsets.push(height);
      if (row.heading === undefined) choices.push(index);
      height += row.heading === undefined ? rowHeight : HEADING;
    });
    return { offsets, height, choices };
  }, [rows, rowHeight]);
  const idOf = (row: Row) => row.heading === undefined ? row.target?.id ?? 'local' : '';
  // An unknown value is a host that no longer exists; the app then runs on this device.
  const current = useMemo(() => value !== 'local' && enabled.some((target) => target.id === value) ? value : 'local', [enabled, value]);
  const activeIndex = useMemo(() => {
    const found = activeKey === null ? -1 : rows.findIndex((row) => row.key === activeKey);
    if (found >= 0) return found;
    // Unpinning takes the active row away from its section: stay on the same host.
    const host = activeKey?.slice(activeKey.indexOf(':') + 1) ?? current;
    const same = typed ? -1 : rows.findIndex((row) => idOf(row) === host);
    return same >= 0 ? same : choices[0] ?? -1;
  }, [rows, activeKey, current, typed, choices]);
  // The height is settled when the picker opens, so the search field stays put while matches come and go.
  const fullHeight = useRef(0);
  if (!typed) fullHeight.current = height;

  useLayoutEffect(() => {
    returnFocus.current = anchor ?? (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
  }, [anchor]);
  useLayoutEffect(() => {
    const chrome = DENSITY_METRICS[density].control * 2 + 22;
    const place = () => {
      const width = Math.min(440, window.innerWidth - 16);
      const wanted = Math.min(LIST_MAX, fullHeight.current);
      const fit = (space: number) => Math.max(rowHeight * 2, Math.min(wanted, space - chrome));
      const across = (left: number) => Math.max(8, Math.min(left, window.innerWidth - width - 8));
      const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
      if (!rect) {
        const top = Math.max(8, Math.round(window.innerHeight * .12));
        setBox({ top, left: across((window.innerWidth - width) / 2), width, list: fit(window.innerHeight - top - 8) });
      } else if (side && window.innerWidth - rect.right > width) {
        const height = fit(window.innerHeight - 16);
        setBox({ top: Math.max(8, Math.min(rect.top, window.innerHeight - height - chrome - 8)), left: rect.right + 8, width, list: height });
      } else {
        const below = window.innerHeight - rect.bottom - 12;
        const above = rect.top - 12;
        const up = below < wanted + chrome && above > below;
        setBox({ left: across(rect.left), width, list: fit(up ? above : below), ...(up ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }) });
      }
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor, side, density, rowHeight]);

  useLayoutEffect(() => { if (box) input.current?.focus({ preventScroll: true }); }, [box !== null]);
  useLayoutEffect(() => {
    const node = list.current;
    if (!box || !node || !reveal.current || activeIndex < 0) return;
    reveal.current = false;
    // The first choice brings its heading, and anything above it, into view.
    const top = activeIndex === choices[0] ? 0 : offsets[activeIndex];
    const bottom = offsets[activeIndex] + rowHeight;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (bottom > node.scrollTop + box.list) node.scrollTop = bottom - box.list;
    setScrollTop(node.scrollTop);
  }, [box, activeIndex, offsets, rowHeight, choices]);

  function close(refocus = true) {
    onClose();
    if (refocus && returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
  }
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !anchor?.contains(target)) closeRef.current(false);
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [anchor]);

  function choose(index: number) {
    const row = rows[index];
    if (!row || row.heading !== undefined) return;
    close();
    if (idOf(row) !== value) onChange(idOf(row));
  }
  function search(next: string) {
    setQuery(next);
    setActiveKey(null);
    reveal.current = true;
  }
  function move(to: number) {
    const index = choices[Math.max(0, Math.min(choices.length - 1, to))];
    if (index === undefined) return;
    reveal.current = true;
    setActiveKey(rows[index].key);
  }
  function togglePin(row: Row) {
    if (row.heading !== undefined || !row.target) return;
    setActiveKey(row.key);
    reveal.current = true;
    togglePinnedHost(row.target.id);
  }
  function probeHost(target: RemoteTarget) {
    if (!nativeAvailable || probingIds.has(target.id)) return;
    setProbingIds((current) => new Set([...current, target.id]));
    void native.probeRemoteTargetHealth(target.id)
      .catch(() => undefined)
      .finally(() => {
        setProbingIds((current) => {
          if (!current.has(target.id)) return current;
          const next = new Set(current);
          next.delete(target.id);
          return next;
        });
      });
  }
  /** Tab and the pointer are handled elsewhere, so the focus only leaves here because the app moved it. */
  function onBlur(event: FocusEvent<HTMLDivElement>) {
    const next = event.relatedTarget;
    if (!(next instanceof Element) || event.currentTarget.contains(next) || anchor?.contains(next)) return;
    // Another dialog, such as quick jump, replaces the picker. A page that focuses its own field while
    // it settles must not take the keys of a picker the user just opened.
    if (next.closest('dialog') !== (anchor?.closest('dialog') ?? null)) close(false);
    else if (!reclaimed.current) { reclaimed.current = true; queueMicrotask(() => input.current?.focus({ preventScroll: true })); }
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    const inSearch = event.target === input.current;
    const at = choices.indexOf(activeIndex);
    const steps: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, PageDown: at + 10, PageUp: at - 10, ...(query ? {} : { Home: 0, End: choices.length - 1 }) };
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      if (query) { search(''); input.current?.focus(); } else close();
    } else if (event.key === 'Tab') {
      // Two stops, the search and the manage entry; leaving either end closes the picker.
      event.preventDefault();
      if (inSearch && !event.shiftKey && manage.current) manage.current.focus();
      else if (!inSearch && event.shiftKey) input.current?.focus();
      else close();
    } else if (event.key in steps) {
      event.preventDefault();
      input.current?.focus();
      move(steps[event.key]);
    } else if (event.key === 'Enter' && inSearch) {
      event.preventDefault();
      if (event.altKey) { if (rows[activeIndex]) togglePin(rows[activeIndex]); } else choose(activeIndex);
    }
  }

  if (!box) return null;
  const { start, end } = rowWindow(offsets, scrollTop, box.list, OVERSCAN);
  const status = (target: RemoteTarget): RemoteHostResult | 'untested' => results.get(target.id) ?? 'untested';
  const text = (value: string) => <MatchedText text={value} query={typed} />;
  return createPortal(<div ref={panel} className={styles.panel} role="dialog" aria-label={name} data-host-picker="" style={{ top: box.top, bottom: box.bottom, left: box.left, width: box.width }}
    onKeyDown={onKeyDown} onBlur={onBlur}>
    <div className={styles.search} data-field-frame="">
      <Icon name="search" size={14} />
      <input ref={input} role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={listId} aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined} aria-label={t('common.host.search')} placeholder={t('common.host.searchHint')} value={query}
        spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" onChange={(event) => search(event.target.value)} />
      <span className={styles.count} role="status">{typed ? t('common.host.matches', { count: choices.length }) : ''}</span>
      {query && <button type="button" tabIndex={-1} className={styles.icon} aria-label={t('common.search.clear')} title={t('common.search.clear')} onClick={() => { search(''); input.current?.focus(); }}><Icon name="close" size={14} /></button>}
    </div>
    <div ref={list} id={listId} className={styles.list} role="listbox" aria-label={name} style={{ height: box.list }} onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
      {!choices.length && <p>{t('common.host.noMatch')}</p>}
      <div role="presentation" className={styles.rows} style={{ height }}>
        {rows.slice(start, end).map((row, slot) => {
          const index = start + slot;
          if (row.heading !== undefined) return <div key={row.key} className={styles.heading} aria-hidden="true" style={{ top: offsets[index], height: HEADING }}>{row.heading}</div>;
          const { target } = row;
          const id = idOf(row);
          const selected = id === current;
          const label = target ? target.name : localName;
          const detail = target ? hostAddress(target) : localDetail;
          const state = target && status(target);
          const health = target ? healthMap.get(target.id) : undefined;
          const probing = !!target && probingIds.has(target.id);
          const rttText = state === 'ok' && typeof health?.rttMs === 'number'
            ? t('common.host.rttMs', { ms: Math.round(health.rttMs) })
            : '';
          const stageKey = health?.stage && ['auth_failed', 'timeout', 'unreachable'].includes(health.stage)
            ? `common.host.stage.${health.stage}`
            : '';
          const stageText = state === 'failed' && stageKey ? t(stageKey) : '';
          const stateText = state
            ? [t(`common.host.status.${state}`), rttText || stageText].filter(Boolean).join(' · ')
            : '';
          const isPinned = !!target && pinned.includes(target.id);
          const pinText = t(isPinned ? 'common.host.unpin' : 'common.host.pin');
          const probeText = probing ? t('common.host.probing') : t('common.host.probe');
          return <div key={row.key} id={`${listId}-${index}`} className={styles.row} role="option" aria-selected={selected} aria-setsize={choices.length} aria-posinset={choices.indexOf(index) + 1} data-host-id={id} data-section={row.key.slice(0, row.key.indexOf(':'))} data-active={index === activeIndex || undefined}
            title={[label, detail, stateText, health?.detail].filter(Boolean).join('\n')} style={{ top: offsets[index], height: rowHeight }}
            onMouseDown={(event) => event.preventDefault()} onMouseMove={() => { if (index !== activeIndex) setActiveKey(row.key); }} onClick={() => choose(index)}>
            <Icon name={target ? 'server' : 'laptop'} size={15} />
            <strong>{text(label)}</strong>
            <span className={styles.detail}>{text(detail)}</span>
            {selected && <Icon name="check" size={14} />}
            {state && <span className={styles.state} data-state={state} data-host-rtt={health?.rttMs ?? undefined}>{probing ? t('common.host.probing') : stateText}</span>}
            {target && nativeAvailable && <button type="button" tabIndex={-1} className={styles.icon} data-host-probe={target.id} disabled={probing} aria-label={probeText} title={probeText} onClick={(event) => { event.stopPropagation(); probeHost(target); }}><Icon name="refresh" size={12} className={probing ? styles.spin : undefined} /></button>}
            {target && <button type="button" tabIndex={-1} className={styles.icon} data-pinned={isPinned || undefined} aria-label={pinText} title={`${pinText} (Alt+Enter)`} onClick={(event) => { event.stopPropagation(); togglePin(row); }}><Icon name="pin" size={13} /></button>}
          </div>;
        })}
      </div>
    </div>
    {onManage && <button ref={manage} type="button" className={styles.manage} onClick={() => { close(false); onManage(); }}><Icon name="settings" size={14} />{t('common.host.manage')}</button>}
  </div>, anchor?.closest('dialog') ?? document.body);
}

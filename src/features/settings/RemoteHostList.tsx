import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../components/Icon';
import { FilterChip, IconButton, SearchField } from '../../components/ui';
import { extractRemoteAgentFailure } from '../../lib/feedback';
import { hostAddress, hostQuery, togglePinnedHost, useHostOrder } from '../../lib/hostList';
import { useInterfaceDensity } from '../../lib/interfaceDensity';
import { getRemoteHostResults, subscribeRemoteHostResults } from '../../lib/native';
import { RemoteAgentRecovery } from '../remote/RemoteAgentRecovery';
import type { RemoteTarget } from '../../types/remote';
import styles from './RemoteHostList.module.css';

export type HostTest = { state: 'running' } | { state: 'ok'; detail: string } | { state: 'failed'; detail: string; error?: unknown };
type HostState = 'running' | 'ok' | 'failed' | 'untested' | 'disabled';
type Filter = 'all' | Exclude<HostState, 'running'>;

const ROW = { compact: 36, standard: 40, relaxed: 44 } as const;
/** Longer lists scroll inside the page and get a search, so what follows them stays in reach. */
const INLINE_HOSTS = 8;
const stateIcon: Partial<Record<HostState, IconName>> = { ok: 'check', failed: 'alert' };
const stateKey = { running: 'testing', ok: 'statusOk', failed: 'statusFailed', untested: 'statusUntested', disabled: 'statusDisabled' } as const;

export function RemoteHostList({ targets, tests, passwords, focusHost, onVisible, onTest, onCancelTest, onRecovery, onEdit, onRemove, onAgentImported }: {
  targets: RemoteTarget[];
  tests: Record<string, HostTest>;
  /** Whether a host has a saved password, for the hosts looked up so far. */
  passwords: ReadonlyMap<string, boolean>;
  /** The host to show and focus when the list appears, after its editor closed. */
  focusHost: string | null;
  /** The hosts now on screen. */
  onVisible: (ids: string[]) => void;
  onTest: (target: RemoteTarget) => void;
  onCancelTest: (id: string) => void;
  onRecovery: (target: RemoteTarget) => void;
  onEdit: (target: RemoteTarget) => void;
  /** Resolves to true once the host is gone. */
  onRemove: (target: RemoteTarget) => Promise<boolean>;
  onAgentImported: () => void;
}) {
  const { t } = useTranslation();
  const { density } = useInterfaceDensity();
  const results = useSyncExternalStore(subscribeRemoteHostResults, getRemoteHostResults);
  const { pinned } = useHostOrder();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  /** The row whose buttons are in the Tab order; the arrow keys move it. */
  const [activeId, setActiveId] = useState<string | null>(focusHost);
  const scroller = useRef<HTMLDivElement>(null);
  const focusWanted = useRef<{ id: string; action: string } | null>(focusHost ? { id: focusHost, action: 'edit' } : null);
  const long = targets.length > INLINE_HOSTS;
  // Hosts removed until few are left take the search away; it must not keep filtering unseen.
  const needle = long ? query : '';
  const shownFilter = long ? filter : 'all';

  const states = useMemo(() => new Map(targets.map((target): [string, HostState] => [target.id,
    tests[target.id]?.state ?? (target.enabled === false ? 'disabled' : results.get(target.id) ?? 'untested')])), [targets, tests, results]);
  const counts = useMemo(() => {
    const counts: Record<Filter, number> = { all: targets.length, ok: 0, failed: 0, untested: 0, disabled: 0 };
    for (const state of states.values()) if (state !== 'running') counts[state] += 1;
    return counts;
  }, [targets, states]);
  const shown = useMemo(() => {
    const matches = hostQuery(needle);
    // A test in progress keeps its row where it was started.
    return targets.filter((target) => matches(target) && (shownFilter === 'all' || states.get(target.id) === shownFilter || states.get(target.id) === 'running'));
  }, [targets, needle, shownFilter, states]);
  const active = Math.max(0, shown.findIndex((target) => target.id === activeId));

  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW[density],
    getItemKey: (index) => shown[index]?.id ?? index,
    overscan: 6,
    // The row with the keyboard focus stays mounted when it is scrolled out of view.
    rangeExtractor: ({ startIndex, endIndex, overscan, count }) => {
      const from = Math.max(0, startIndex - overscan);
      const to = Math.min(count - 1, endIndex + overscan);
      const range = Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
      if (active < count && (active < from || active > to)) range.push(active);
      return range.sort((a, b) => a - b);
    },
  });
  useLayoutEffect(() => { virtualizer.measure(); }, [density, virtualizer]);
  const items = virtualizer.getVirtualItems();
  const visible = items.map((item) => shown[item.index]?.id).filter(Boolean).join('\n');
  useEffect(() => { if (visible) onVisible(visible.split('\n')); }, [visible, targets]);

  // Focus a row that may not be rendered yet: bring it into view, then take it on the render that has it.
  useEffect(() => {
    const wanted = focusWanted.current;
    if (!wanted) return;
    const index = shown.findIndex((target) => target.id === wanted.id);
    if (index < 0) { focusWanted.current = null; return; }
    const button = scroller.current?.querySelector<HTMLElement>(`[data-index="${index}"] [data-host-action="${wanted.action}"]`);
    if (!button) { virtualizer.scrollToIndex(index); return; }
    focusWanted.current = null;
    button.focus({ preventScroll: true });
    virtualizer.scrollToIndex(index);
  });

  function focusRow(index: number, action: string) {
    const target = shown[Math.max(0, Math.min(shown.length - 1, index))];
    if (!target) return;
    focusWanted.current = { id: target.id, action };
    setActiveId(target.id);
    virtualizer.scrollToIndex(shown.indexOf(target));
  }
  function onKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    const action = (event.target as HTMLElement).dataset.hostAction;
    const steps: Record<string, number> = { ArrowDown: active + 1, ArrowUp: active - 1, PageDown: active + 10, PageUp: active - 10, Home: 0, End: shown.length - 1 };
    if (!action || !(event.key in steps)) return;
    event.preventDefault();
    focusRow(steps[event.key], action);
  }
  async function remove(target: RemoteTarget, index: number) {
    if (!await onRemove(target)) return;
    const next = shown[index + 1] ?? shown[index - 1];
    if (next) { focusWanted.current = { id: next.id, action: 'delete' }; setActiveId(next.id); }
  }
  function narrow(change: () => void) {
    change();
    setActiveId(null);
    virtualizer.scrollToOffset(0);
  }

  return <div className={styles.hosts}>
    {long && <div className={styles.tools}>
      <SearchField className={styles.search} label={t('common.host.search')} placeholder={t('common.host.searchHint')} value={query} onChange={(value) => narrow(() => setQuery(value))} />
      <div className={styles.filters} role="group" aria-label={t('settings.remoteSsh.filterLabel')}>
        {(['all', 'ok', 'failed', 'untested', 'disabled'] as const).filter((item) => item === 'all' || item === filter || counts[item] > 0).map((item) =>
          <FilterChip key={item} size="sm" active={filter === item} count={counts[item]} onClick={() => narrow(() => setFilter(item))}>{t(item === 'all' ? 'settings.remoteSsh.filterAll' : `settings.remoteSsh.${stateKey[item]}`)}</FilterChip>)}
      </div>
    </div>}
    {!shown.length && <p className={styles.noMatch} role="status">{t('common.host.noMatch')}</p>}
    <div ref={scroller} className={styles.scroller} data-long={long || undefined} hidden={!shown.length}>
      <ul className={styles.list} aria-label={t('settings.remoteSsh.hostsTitle')} style={{ height: virtualizer.getTotalSize() }} onKeyDown={onKeyDown}>
        {items.map((item) => {
          const target = shown[item.index];
          if (!target) return null;
          const test = tests[target.id];
          const state = states.get(target.id)!;
          const running = state === 'running';
          const agentFailure = test?.state === 'failed' ? extractRemoteAgentFailure(test.error) : null;
          const passwordSaved = passwords.get(target.id);
          const isPinned = pinned.includes(target.id);
          const tab = item.index === active ? 0 : -1;
          const address = hostAddress(target);
          const pinText = t(isPinned ? 'common.host.unpin' : 'common.host.pin');
          return <li key={item.key} ref={virtualizer.measureElement} data-index={item.index} className={styles.host} data-connection={state} aria-setsize={shown.length} aria-posinset={item.index + 1}
            style={{ transform: `translateY(${item.start}px)` }} onFocus={() => setActiveId(target.id)}>
            <div className={styles.hostLine} style={{ minHeight: ROW[density] }}>
              <span className={styles.hostGlyph} aria-hidden="true"><Icon name="server" size={15} /></span>
              <strong title={target.name}>{target.name}</strong>
              <span className={styles.address} title={[address, target.defaultPath].filter(Boolean).join('\n')}>{address}{target.defaultPath && <span className={styles.path}>{target.defaultPath}</span>}</span>
              <span className={styles.state} data-state={state}>{stateIcon[state] && <Icon name={stateIcon[state]} size={12} />}{t(`settings.remoteSsh.${stateKey[state]}`)}</span>
              <span className={styles.tail}>
                <span className={styles.auth} data-missing={target.authMethod === 'password' && passwordSaved === false || undefined}>{target.authMethod === 'key' ? t('settings.remoteSsh.keyBadge') : passwordSaved === undefined ? '' : t(passwordSaved ? 'settings.remoteSsh.passwordSavedBadge' : 'settings.remoteSsh.passwordAskBadge')}</span>
                <span className={styles.hostActions}>
                  {running
                    ? <IconButton size="sm" tabIndex={tab} data-host-action="test" aria-label={t('settings.remoteSsh.cancelTest')} icon={<Icon name="close" size={14} />} onClick={() => onCancelTest(target.id)} />
                    : <IconButton size="sm" tabIndex={tab} data-host-action="test" aria-label={t('settings.remoteSsh.test')} icon={<Icon name="refresh" size={14} />} onClick={() => onTest(target)} />}
                  <IconButton size="sm" tabIndex={tab} data-host-action="pin" aria-pressed={isPinned} aria-label={`${pinText} ${target.name}`} title={pinText} icon={<Icon name="pin" size={14} />} onClick={() => togglePinnedHost(target.id)} />
                  <IconButton size="sm" tabIndex={tab} data-host-action="recovery" aria-label={`${t('settings.remoteSsh.writeRecoveryAction')} ${target.name}`} title={t('settings.remoteSsh.writeRecoveryAction')} data-remote-write-recovery-trigger={target.id} icon={<Icon name="records" size={14} />} onClick={() => onRecovery(target)} />
                  <IconButton size="sm" tabIndex={tab} data-host-action="edit" aria-label={`${t('settings.remoteSsh.edit')} ${target.name}`} title={t('settings.remoteSsh.edit')} icon={<Icon name="pencil" size={14} />} onClick={() => onEdit(target)} />
                  <IconButton size="sm" tabIndex={tab} data-host-action="delete" className={styles.danger} aria-label={`${t('settings.remoteSsh.delete')} ${target.name}`} title={t('settings.remoteSsh.delete')} icon={<Icon name="trash" size={14} />} onClick={() => void remove(target, item.index)} />
                </span>
              </span>
            </div>
            {test && test.state !== 'running' && !agentFailure && <p className={styles.result} data-tone={test.state} role="status"><Icon name={test.state === 'ok' ? 'check' : 'alert'} size={12} />{test.state === 'ok' ? `${t('settings.remoteSsh.testOk')} · ${test.detail}` : test.detail}</p>}
            {test?.state === 'failed' && agentFailure && <div className={styles.agentRecovery}><RemoteAgentRecovery compact error={test.error} onRetry={() => onTest(target)} onImported={onAgentImported} /></div>}
          </li>;
        })}
      </ul>
    </div>
  </div>;
}

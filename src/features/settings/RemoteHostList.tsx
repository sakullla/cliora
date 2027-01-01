import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../components/Icon';
import { MatchedText } from '../../components/MatchedText';
import { Button, FilterChip, IconButton, SearchField } from '../../components/ui';
import { extractRemoteAgentFailure } from '../../lib/feedback';
import { hostAddress, hostQuery, togglePinnedHost, useHostOrder } from '../../lib/hostList';
import { DENSITY_METRICS, useInterfaceDensity } from '../../lib/interfaceDensity';
import { getRemoteHostResults, subscribeRemoteHostResults } from '../../lib/native';
import { RemoteAgentRecovery } from '../remote/RemoteAgentRecovery';
import type { RemoteTarget } from '../../types/remote';
import type { PasswordStatus } from './RemoteHosts';
import styles from './RemoteHostList.module.css';

export type HostTest =
  | { state: 'running' }
  | { state: 'ok'; detail: string; rttMs?: number | null }
  | { state: 'failed'; detail: string; stage?: string | null; error?: unknown };
type HostState = 'running' | 'ok' | 'failed' | 'untested' | 'disabled';
type Filter = 'all' | Exclude<HostState, 'running'>;

/** Longer lists scroll inside the page and get a search, so what follows them stays in reach. */
const INLINE_HOSTS = 8;
const stateIcon: Partial<Record<HostState, IconName>> = { ok: 'check', failed: 'alert' };
const stateKey = { running: 'testing', ok: 'statusOk', failed: 'statusFailed', untested: 'statusUntested', disabled: 'statusDisabled' } as const;

export function RemoteHostList({ hidden = false, targets, tests, passwords, focusHost, removing, onVisible, onTest, onCancelTest, onRecovery, onEdit, onRemove, onAgentImported }: {
  /** Whether the list is hidden behind a settings sub-view while preserving search and filter state. */
  hidden?: boolean;
  targets: RemoteTarget[];
  tests: Record<string, HostTest>;
  /** Whether a host has a saved password, for the hosts looked up so far. */
  passwords: ReadonlyMap<string, PasswordStatus>;
  removing: string;
  /** The host to show and focus when the list appears, after its editor closed. */
  focusHost: RemoteTarget | null;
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
  const [activeId, setActiveId] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<RemoteTarget | null>(null);
  const rowHeight = DENSITY_METRICS[density].rowTwoLine;
  const scroller = useRef<HTMLDivElement>(null);
  const focusWanted = useRef<{ id: string; action: string } | null>(null);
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
    estimateSize: () => rowHeight,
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
  useLayoutEffect(() => { if (!hidden) virtualizer.measure(); }, [hidden, density, virtualizer]);
  const items = virtualizer.getVirtualItems();
  const visible = items.map((item) => shown[item.index]?.id).filter(Boolean).join('\n');
  useEffect(() => { if (!hidden && visible) onVisible(visible.split('\n')); }, [hidden, visible, targets]);

  useLayoutEffect(() => {
    if (!focusHost || focusHost === previousFocus.current) return;
    previousFocus.current = focusHost;
    if (!shown.some(item => item.id === focusHost.id)) {
      setQuery('');
      setFilter('all');
    }
    focusWanted.current = { id: focusHost.id, action: 'edit' };
    setActiveId(focusHost.id);
  }, [focusHost, shown]);

  // Focus a row that may not be rendered yet: bring it into view, then take it on the render that has it.
  useEffect(() => {
    if (hidden) return;
    const wanted = focusWanted.current;
    if (!wanted) return;
    const index = shown.findIndex((target) => target.id === wanted.id);
    if (index < 0) { if (!needle && shownFilter === 'all') focusWanted.current = null; return; }
    const button = scroller.current?.querySelector<HTMLElement>(`[data-index="${index}"] [data-host-action="${wanted.action}"]`);
    if (!button) { virtualizer.scrollToIndex(index); return; }
    focusWanted.current = null;
    button.focus({ preventScroll: true });
    virtualizer.scrollToIndex(index, { align: 'auto' });
    requestAnimationFrame(() => {
      if (button.isConnected && document.activeElement === button) button.closest('li')?.scrollIntoView({ block: 'nearest' });
    });
  });

  function focusRow(index: number, action: string) {
    const target = shown[Math.max(0, Math.min(shown.length - 1, index))];
    if (!target) return;
    focusWanted.current = { id: target.id, action };
    setActiveId(target.id);
    virtualizer.scrollToIndex(shown.indexOf(target));
    const ready = scroller.current?.querySelector<HTMLElement>(`[data-index="${shown.indexOf(target)}"] [data-host-action="${action}"]`);
    if (ready) {
      focusWanted.current = null;
      ready.focus({ preventScroll: true });
      ready.closest('li')?.scrollIntoView({ block: 'nearest' });
    }
  }
  function onKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    const action = (event.target as HTMLElement).dataset.hostAction;
    if (!action || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (long && event.key === 'Escape' && (query || filter !== 'all')) {
      event.preventDefault();
      event.stopPropagation();
      const selected = shown[active];
      if (selected) focusWanted.current = { id: selected.id, action };
      setQuery('');
      setFilter('all');
      return;
    }
    if (long && event.key === '/') {
      event.preventDefault();
      event.stopPropagation();
      input.current?.focus();
      input.current?.select();
      return;
    }
    const step = Math.max(1, Math.floor((scroller.current?.clientHeight ?? rowHeight) / rowHeight) - 1);
    const steps: Record<string, number> = { ArrowDown: active + 1, ArrowUp: active - 1, PageDown: active + step, PageUp: active - step, Home: 0, End: shown.length - 1 };
    if (!Object.hasOwn(steps, event.key)) return;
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
      <SearchField className={styles.search} size="sm" pageSearch inputRef={input} label={t('common.host.search')}
        placeholder={t('settings.remoteSsh.searchHint')} value={query} onChange={value => narrow(() => setQuery(value))}
        onKeyDown={event => {
          if (!shown.length || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
          if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
          event.preventDefault();
          focusRow(event.key === 'ArrowUp' ? shown.length - 1 : 0, 'edit');
        }} />
      <div className={styles.filters} role="group" aria-label={t('settings.remoteSsh.filterLabel')}>
        {(['all', 'ok', 'failed', 'untested', 'disabled'] as const).filter((item) => item === 'all' || item === filter || counts[item] > 0).map((item) =>
          <FilterChip key={item} size="sm" active={filter === item} count={counts[item]} onClick={() => narrow(() => setFilter(item))}>{t(item === 'all' ? 'settings.remoteSsh.filterAll' : `settings.remoteSsh.${stateKey[item]}`)}</FilterChip>)}
      </div>
    </div>}
    {!shown.length && <div className={styles.noMatch} role="status">{t('common.host.noMatch')}
      <Button size="sm" onClick={() => {
        narrow(() => { setQuery(''); setFilter('all'); });
        input.current?.focus();
      }}>{t('settings.remoteSsh.reset')}</Button>
    </div>}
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
            <div className={styles.hostLine} style={{ minHeight: rowHeight }}>
              <span className={styles.hostGlyph} data-pinned={isPinned || undefined} aria-hidden="true">
                <Icon name={isPinned ? 'pin' : 'server'} size={15} />
              </span>
              <div className={styles.copy}>
                <strong title={target.name}><MatchedText text={target.name} query={needle} /></strong>
                <span className={styles.address} title={[address, target.defaultPath].filter(Boolean).join('\n')}>
                  <MatchedText text={address} query={needle} />
                  {target.defaultPath && <span className={styles.path}><MatchedText text={target.defaultPath} query={needle} /></span>}
                </span>
              </div>
              <span className={styles.state} data-state={state}>
                {stateIcon[state] && <Icon name={stateIcon[state]} size={12} />}
                {t(`settings.remoteSsh.${stateKey[state]}`)}
                {test?.state === 'ok' && typeof test.rttMs === 'number' && (
                  <span className={styles.rtt}>{t('settings.sshImport.rttMs', { ms: test.rttMs })}</span>
                )}
              </span>
              <span className={styles.tail}>
                <span className={styles.auth} data-missing={target.authMethod === 'password' && (passwordSaved === false || passwordSaved === 'failed') || undefined}>
                  {target.authMethod === 'key' ? t('settings.remoteSsh.keyBadge') : passwordSaved === undefined ? '' : passwordSaved === 'failed'
                    ? t('settings.remoteSsh.unknown') : t(passwordSaved ? 'settings.remoteSsh.passwordSavedBadge' : 'settings.remoteSsh.passwordAskBadge')}
                </span>
                <span className={styles.hostActions}>
                  {running
                    ? <IconButton size="sm" tabIndex={tab} disabled={removing === target.id} data-host-action="test" aria-label={t('settings.remoteSsh.cancelTest')} icon={<Icon name="close" size={14} />} onClick={() => onCancelTest(target.id)} />
                    : <IconButton size="sm" tabIndex={tab} disabled={removing === target.id} data-host-action="test" aria-label={t('settings.remoteSsh.test')} icon={<Icon name="refresh" size={14} />} onClick={() => onTest(target)} />}
                  <IconButton size="sm" tabIndex={tab} disabled={removing === target.id} data-host-action="pin" aria-pressed={isPinned} aria-label={`${pinText} ${target.name}`} title={pinText} icon={<Icon name="pin" size={14} />} onClick={() => togglePinnedHost(target.id)} />
                  <IconButton size="sm" tabIndex={tab} disabled={removing === target.id} data-host-action="recovery" aria-label={`${t('settings.remoteSsh.writeRecoveryAction')} ${target.name}`} title={t('settings.remoteSsh.writeRecoveryAction')} data-remote-write-recovery-trigger={target.id} icon={<Icon name="records" size={14} />} onClick={() => onRecovery(target)} />
                  <IconButton size="sm" tabIndex={tab} disabled={removing === target.id} data-host-action="edit" aria-label={`${t('settings.remoteSsh.edit')} ${target.name}`} title={t('settings.remoteSsh.edit')} icon={<Icon name="pencil" size={14} />} onClick={() => onEdit(target)} />
                  <IconButton size="sm" tabIndex={tab} disabled={!!removing} data-host-action="delete" className={styles.danger} aria-label={`${t('settings.remoteSsh.delete')} ${target.name}`} title={t('settings.remoteSsh.delete')} icon={<Icon name="trash" size={14} />} onClick={() => void remove(target, item.index)} />
                </span>
              </span>
            </div>
            {test && test.state !== 'running' && !agentFailure && (
              <p className={styles.result} data-tone={test.state} role="status">
                <Icon name={test.state === 'ok' ? 'check' : 'alert'} size={12} />
                <span className={styles.resultText}>
                  {test.state === 'ok'
                    ? [t('settings.remoteSsh.testOk'), typeof test.rttMs === 'number' ? t('settings.sshImport.rttMs', { ms: test.rttMs }) : '', test.detail].filter(Boolean).join(' · ')
                    : [
                        test.stage === 'auth_failed'
                          ? t('settings.sshImport.stageAuthFailed')
                          : test.stage === 'timeout'
                            ? t('settings.sshImport.stageTimeout')
                            : test.stage === 'unreachable'
                              ? t('settings.sshImport.stageUnreachable')
                              : test.stage === 'remote_path'
                                ? t('settings.sshImport.stageRemotePath')
                                : '',
                        test.detail,
                      ].filter(Boolean).join(' · ')}
                </span>
                {test.state === 'failed' && (
                  <Button size="sm" variant="ghost" onClick={() => onTest(target)}>
                    {t('settings.sshImport.quickRetry')}
                  </Button>
                )}
              </p>
            )}
            {test?.state === 'failed' && agentFailure && <div className={styles.agentRecovery}><RemoteAgentRecovery compact error={test.error} onRetry={() => onTest(target)} onImported={onAgentImported} /></div>}
          </li>;
        })}
      </ul>
    </div>
  </div>;
}

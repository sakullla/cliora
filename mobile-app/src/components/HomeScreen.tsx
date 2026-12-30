import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PwaInstall } from '../hooks/usePwaInstall';
import { useMobileI18n, type MobileMessageKey } from '../i18n/mobileI18n';
import { isIosBrowser, isStandaloneDisplayMode } from '../lib/pwaServiceWorker';
import {
  classifyConnectionReason,
  extractDirectoryBasename,
  formatToolDisplayName,
  isLanOnlyEndpoints,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
} from '../models/companionModels';
import { formatListTime, type HomeList, type HomeRow } from '../models/homeModel';
import type {
  ConnectionStatus,
  HostProfileSummary,
  RemoteSessionIndexEntry,
} from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { CompanionGraphic } from './home/CompanionGraphic';
import { SecretRow, SessionRow } from './home/HomeRows';
import { usePendingDetails } from './home/usePendingDetails';
import { usePullToRefresh } from './home/usePullToRefresh';
import {
  IconBrandLeaf,
  IconChevronDown,
  IconPanelRight,
  IconPlus,
  IconSettings,
  IconSearch,
  IconCamera,
} from './Icons';
import { InstallEntry } from './InstallEntry';
import { ToolIcon } from './ToolIcon';
import { Button, IconButton, ListGroup, ListRow, MoreMenu, Page, PageHeader, Select } from './ui';
import styles from './HomeScreen.module.css';

type RecentFilter = 'all' | 'unread' | 'chat' | 'terminal' | 'running' | 'ended';
export type HomePosition = { filter: RecentFilter; scroll: number; requests: string[] };

function inRecentFilter(row: HomeRow, filter: RecentFilter) {
  switch (filter) {
    case 'unread': return row.unread;
    case 'chat': return row.kind === 'acp';
    case 'terminal': return row.kind === 'pty';
    case 'running': return row.running;
    case 'ended': return row.ended;
    case 'all': return true;
  }
}

/** A computer of the list of all computers that is not in step now. */
export type ComputerNotice = {
  hostId: string;
  name: string;
  state: 'offline' | 'reconnecting' | 'revoked' | 'disabled' | 'failed';
  /** When what the list shows of it was last in step, in milliseconds. */
  at: number | null;
};

export type AllComputers = {
  online: boolean;
  /** Something may still arrive, so an empty list is no answer yet. */
  loading: boolean;
  notices: ComputerNotice[];
  canStart: boolean;
  readOnly: boolean;
  onRetry: (notice: ComputerNotice) => void;
};

type HomeScreenProps = {
  /** Set while the list holds the sessions of every computer. */
  all: AllComputers | null;
  /** Null when no listed computer can tell what is new. */
  onMarkAllRead: (() => void) | null;
  positions: Map<string, HomePosition>;
  pwaInstall: PwaInstall;
  bootstrapping: boolean;
  hosts: HostProfileSummary[];
  activeHost: HostProfileSummary | null;
  connectionStatus: ConnectionStatus;
  syncState: 'pending' | 'ready' | 'failed';
  /** The desktop spoke since the last summary, and a request may have been replaced by one that looks the same. */
  attentionDoubted: boolean;
  unattachedRemote: readonly RemoteSessionIndexEntry[];
  attachingId: string | null;
  adapterCatalog?: AdapterCatalogLookupInput;
  capabilities: CapabilitySet;
  handoffUnavailable: boolean;
  /** Set when a newer web app waits for a reload. */
  onApplyUpdate?: () => void;
  onOpenHostSwitcher: () => void;
  onOpenOverview: () => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onOpenPair: () => void;
  onRetryConnect: () => void;
  onRefreshConversations: () => void;
  onEnableActiveHost: () => void;
  onOpenRow: (row: HomeRow) => void;
  onAttachRemote: (entry: RemoteSessionIndexEntry) => void;
  onOpenNewChat: () => void;
  /** Pre-computed home list when lifted into App.tsx (avoids duplicate derivation). */
  homeList: HomeList;
  /** Timestamp (ms) of the local offline read-only cache currently displayed, or null when live. */
  offlineCacheAt?: number | null;
  /** Another page is open beside the list. */
  quietNewChat?: boolean;
  /** The session beside the list in the wide layout. */
  currentSessionId?: string | null;
  /** Set in the wide layout only. */
  onCollapseRail?: () => void;
};

/** A reconnect that succeeds at once needs no words. */
function useLasting(active: boolean, ms: number): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setLasting(true), ms);
    return () => {
      window.clearTimeout(timer);
      setLasting(false);
    };
  }, [active, ms]);
  return active && lasting;
}

type StatusLineProps = { text: string; action?: string; onAction?: () => void; testId: string; actionTestId?: string };

function StatusLine({ text, action, onAction, testId, actionTestId }: StatusLineProps) {
  return (
    <div className={styles.status} role="status" data-testid={testId}>
      <span>{text}</span>
      {action && (
        <button type="button" onClick={onAction} data-testid={actionTestId}>{action}</button>
      )}
    </div>
  );
}

export function HomeScreen(props: HomeScreenProps) {
  const {
    activeHost,
    connectionStatus,
    hosts,
    syncState,
  } = props;
  const { t, locale } = useMobileI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [sheet, setSheet] = useState<'archived' | 'remote' | null>(null);

  const hostId = activeHost?.hostId ?? null;
  const { all } = props;
  const place = all ? '*' : hostId;
  const [filter, setFilter] = useState<RecentFilter>(() => place ? props.positions.get(place)?.filter ?? 'all' : 'all');
  const disabled = activeHost?.enabled === false;
  const reason = classifyConnectionReason(connectionStatus.reason, {
    routeAttempts: connectionStatus.routeAttempts,
    lanOnly: isLanOnlyEndpoints(activeHost?.endpoints),
  }).code;
  const revoked = reason === 'revoked';
  const state = disabled ? 'disabled' : connectionStatus.state;
  const online = all ? all.online : !revoked && state === 'connected';
  const live = !revoked && !disabled && state !== 'host_offline';
  const reconnecting = useLasting(all
    ? all.notices.some((notice) => notice.state === 'reconnecting')
    : Boolean(activeHost) && live && state === 'reconnecting', 1500);

  useEffect(() => setSheet(null), [hostId]);

  const list = props.homeList;

  const details = usePendingDetails(hostId, list.needsYou, online, props.currentSessionId ?? null, props.attentionDoubted);
  const pull = usePullToRefresh(scrollRef, online && syncState !== 'pending', props.onRefreshConversations);

  const filterOptions = [
    { value: 'all', label: t('home.filterAll') },
    { value: 'unread', label: t('home.unread') },
    { value: 'chat', label: t('home.filterChats') },
    { value: 'terminal', label: t('home.filterTerminals') },
    { value: 'running', label: t('home.filterRunning') },
    { value: 'ended', label: t('home.filterEnded') },
  ] as const;
  const shown = list.recent.filter(row => inRecentFilter(row, filter));
  const choices = filterOptions.flatMap(option => {
    const count = option.value === 'all' ? list.recent.length : list.recent.filter(row => inRecentFilter(row, option.value)).length;
    if (option.value !== 'all' && option.value !== filter && (count === 0
      || (option.value !== 'unread' && count === list.recent.length))) return [];
    return [{ ...option, note: t('home.recentCount', { count }) }];
  });
  const waiting = list.needsYou.reduce((total, item) => total + item.count, list.secrets.length);
  const requestKeys = [
    ...list.needsYou.map(item => JSON.stringify([item.key, item.attentionId, item.need, item.count])),
    ...list.secrets.map(item => item.key),
  ];
  const position = useRef<HomePosition>({ filter, scroll: 0, requests: [] });
  const restored = useRef(false);
  useLayoutEffect(() => {
    position.current.filter = filter;
    position.current.requests = requestKeys;
    const scroller = scrollRef.current;
    if (!place || !scroller || restored.current || syncState === 'pending') return;
    restored.current = true;
    const saved = props.positions.get(place);
    if (saved && !requestKeys.some(key => !saved.requests.includes(key))) scroller.scrollTop = saved.scroll;
  });
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    return () => {
      if (place && scroller && restored.current) {
        props.positions.set(place, { ...position.current, scroll: scroller.scrollTop });
      }
    };
  }, [place, props.positions]);

  function changeFilter(next: RecentFilter) {
    setFilter(next);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }

  const settingsButton = (
    <IconButton label={t('home.settings')} onClick={props.onOpenSettings} testId="home-settings-btn">
      <IconSettings size={22} />
    </IconButton>
  );
  const update = props.onApplyUpdate && (
    <StatusLine
      text={t('home.updateReady')}
      action={t('home.updateAction')}
      onAction={props.onApplyUpdate}
      testId="pwa-update"
      actionTestId="pwa-update-btn"
    />
  );

  if (!props.bootstrapping && hosts.length === 0) {
    const standaloneIos = isStandaloneDisplayMode() && isIosBrowser(navigator.userAgent);
    return (
      <Page header={<PageHeader title="Cliora" actions={settingsButton} />} testId="home-screen">
        {update}
        <div className={styles.welcome}>
          <CompanionGraphic />
          <h2>{t('home.welcomeTitle')}</h2>
          <p>{t(standaloneIos ? 'install.standalone' : 'home.welcome')}</p>
          <Button variant="primary" block onClick={props.onOpenPair} data-testid="home-pair-desktop-btn">
            <IconCamera size={20} />
            {t('home.pairBtn')}
          </Button>
        </div>
        <InstallEntry state={props.pwaInstall} />
      </Page>
    );
  }

  const connectionLine = !activeHost || all ? null
    : revoked ? { text: t('home.revoked'), action: t('conn.pairAgain'), run: props.onOpenPair, id: 'inline-pair-again-btn' }
      : disabled ? { text: t('home.disabled'), action: t('conn.enableHost'), run: props.onEnableActiveHost, id: 'inline-enable-host-btn' }
        : state === 'host_offline' ? {
          text: t(reason === 'unknown' || reason === 'host_offline'
            ? 'conn.host_offline.title' : `conn.reason.${reason}` as MobileMessageKey),
          action: t('conn.retryNow'), run: props.onRetryConnect, id: 'inline-retry-btn',
        }
          : reconnecting ? { text: t('home.reconnecting'), action: t('conn.retryNow'), run: props.onRetryConnect, id: 'inline-retry-btn' }
            : syncState === 'failed' ? { text: t('conn.syncFailed'), action: t('common.retry'), run: props.onRefreshConversations, id: 'inline-retry-btn' }
              : null;

  const row = (item: HomeRow) => (
    <SessionRow
      key={item.key}
      row={item}
      detail={details[item.key]}
      adapterCatalog={props.adapterCatalog}
      current={!item.otherHost && item.sessionId === props.currentSessionId}
      onOpen={(opened) => {
        setSheet(null);
        props.onOpenRow(opened);
      }}
    />
  );
  const needsYou = waiting > 0;
  const offlineCacheTime = !all && !online && props.offlineCacheAt
    ? formatListTime(props.offlineCacheAt, Date.now(), locale, t('home.yesterday'))
    : '';
  const showOfflineCacheLine = Boolean(offlineCacheTime && (list.recent.length > 0 || needsYou));
  const loading = props.bootstrapping || (all ? all.loading : syncState === 'pending' && !connectionLine && !showOfflineCacheLine);

  const computerName = all ? t('home.allComputers') : activeHost?.hostName;
  const header = (
    <PageHeader
      title={(
        <button
          type="button"
          className={styles.host}
          onClick={props.onOpenHostSwitcher}
          aria-label={[computerName, t(online ? 'home.switchOnline' : 'home.switchOffline'), t('home.switchHostTitle')].filter(Boolean).join(' · ')}
          aria-haspopup="dialog"
          data-testid="host-switcher-pill"
        >
          <span className={styles.dot} data-conn-state={all ? (all.online ? 'connected' : 'host_offline') : revoked ? 'revoked' : state} aria-hidden="true" />
          <span className={styles.hostName}>{computerName ?? t('home.addHost')}</span>
          <IconChevronDown size={16} />
        </button>
      )}
      actions={(
        <>
          <MoreMenu
            testId="home-more-btn"
            groups={[{
              actions: [
                { id: 'search', label: t('home.search'), onSelect: props.onOpenSearch },
                ...(props.onMarkAllRead ? [{
                  id: 'read', label: t('home.markAllRead'),
                  disabled: ![...list.needsYou, ...list.recent, ...list.archived].some((item) => item.unread),
                  onSelect: props.onMarkAllRead,
                }] : []),
                { id: 'overview', label: t('overview.title'), onSelect: props.onOpenOverview },
                ...(online ? [{
                  id: 'refresh', label: t('common.refresh'),
                  disabled: syncState === 'pending', onSelect: props.onRefreshConversations,
                }] : []),
              ],
            }, {
              actions: [
                ...(list.archived.length ? [{
                  id: 'archived', label: t('home.archived'),
                  end: list.archived.length, onSelect: () => setSheet('archived'),
                }] : []),
                ...(props.unattachedRemote.length ? [{
                  id: 'remote', label: t('home.unattachedRemote'),
                  end: props.unattachedRemote.length, onSelect: () => setSheet('remote'),
                }] : []),
              ],
            }]}
          />
          {settingsButton}
          {props.onCollapseRail && (
            <IconButton label={t('wb.toggleRail')} onClick={props.onCollapseRail} testId="wide-rail-collapse-btn">
              <IconPanelRight size={20} />
            </IconButton>
          )}
        </>
      )}
    />
  );

  return (
    <section className={styles.page} data-testid="home-screen">
      {header}
      {activeHost && (
        <div className={styles.quick}>
          <button type="button" onClick={props.onOpenSearch} className={styles.search} data-testid="home-search-btn">
            <IconSearch size={18} />
            <span>{t('search.placeholder')}</span>
          </button>
          {choices.length > 1 && (
            <div className={styles.filter}>
              <Select
                label={t('home.recentFilter')}
                value={filter}
                options={choices}
                onChange={changeFilter}
                testId="home-filter"
              />
            </div>
          )}
        </div>
      )}
      <div className={styles.scroll} ref={scrollRef} data-toast-room data-testid="home-scroll">
        <div className={styles.pull} style={{ height: pull.distance }} aria-hidden="true">
          {pull.distance > 0 && <span>{t(pull.ready ? 'home.pullRelease' : 'home.pullDown')}</span>}
        </div>
        {update}
        {connectionLine && (
          <StatusLine
            text={connectionLine.text}
            action={connectionLine.action}
            onAction={connectionLine.run}
            testId="inline-retry-bar"
            actionTestId={connectionLine.id}
          />
        )}
        {all?.notices.map((notice) => {
          const { hostId: id, name, state: kind, at } = notice;
          if (kind === 'reconnecting' && !reconnecting) return null;
          const time = at ? formatListTime(at, Date.now(), locale, t('home.yesterday')) : '';
          return (
            <StatusLine
              key={id}
              text={[
                t(`home.computer.${kind}`, { name }),
                kind !== 'revoked' && kind !== 'disabled' && time && t('home.syncedAt', { time }),
              ].filter(Boolean).join(' · ')}
              action={t(kind === 'revoked' ? 'conn.pairAgain' : kind === 'disabled' ? 'conn.enableHost' : 'common.retry')}
              onAction={() => all.onRetry(notice)}
              testId={`home-computer-${id}`}
              actionTestId={`home-computer-${id}-action`}
            />
          );
        })}
        {showOfflineCacheLine && (
          <StatusLine
            text={t('home.offlineCache', { time: offlineCacheTime })}
            testId="home-offline-cache-strip"
          />
        )}
        {props.handoffUnavailable && <StatusLine text={t('home.targetGone')} testId="home-target-gone" />}

        {needsYou && (
          <ListGroup inset title={t('home.needsYou')} count={t('home.needCount', { count: waiting })} testId="pending-approvals-strip">
            {list.needsYou.map(row)}
            {list.secrets.map((secret) => <SecretRow key={secret.key} secret={secret} />)}
          </ListGroup>
        )}
        {shown.length > 0 ? (
          <ListGroup inset title={t('home.recent')} count={t('home.recentCount', { count: shown.length })} testId="conversation-list">
            {shown.map(row)}
          </ListGroup>
        ) : loading ? (
          <p className={styles.quiet} role="status">{t('common.loading')}</p>
        ) : filter !== 'all' ? (
          <div className={styles.empty}>
            <p>{t('home.noMatches')}</p>
            <Button onClick={() => changeFilter('all')} data-testid="home-clear-filter">{t('home.resetFilter')}</Button>
          </div>
        ) : !needsYou && !connectionLine && !all?.notices.length ? (
          <div className={styles.empty} data-testid="home-empty-sessions">
            <IconBrandLeaf size={48} />
            <h2>{t('home.noConversations')}</h2>
            <p className={styles.quiet}>{t('home.emptyHint')}</p>
          </div>
        ) : !all && !needsYou && state === 'host_offline' && !revoked && !disabled && (
          <div className={styles.empty} data-testid="home-offline-help">
            <CompanionGraphic offline />
            <p className={styles.quiet}>{t('home.offlineHelp')}</p>
            {hosts.length > 1 && <Button onClick={props.onOpenHostSwitcher}>{t('home.otherComputer')}</Button>}
          </div>
        )}
        <InstallEntry state={props.pwaInstall} />
      </div>

      {activeHost && (
        <div className={styles.footer}>
          {(all ? all.readOnly : props.capabilities.isReadOnly && !revoked) ? (
            <p className={styles.quiet} data-testid="home-readonly-note">{t('home.readonly')}</p>
          ) : (
            <Button
              variant={props.quietNewChat ? undefined : 'primary'}
              block
              disabled={all ? !all.canStart : !props.capabilities.canLaunchNormal}
              onClick={props.onOpenNewChat}
              data-testid="home-new-chat-fab"
            >
              <IconPlus size={20} />
              {t('home.newChat')}
            </Button>
          )}
        </div>
      )}

      <BottomSheet
        open={sheet === 'archived' && list.archived.length > 0}
        onClose={() => setSheet(null)}
        title={t('home.archived')}
        testId="home-archived-sheet"
      >
        <ListGroup>{list.archived.map(row)}</ListGroup>
      </BottomSheet>
      <BottomSheet
        open={sheet === 'remote' && props.unattachedRemote.length > 0}
        onClose={() => setSheet(null)}
        title={t('home.unattachedRemote')}
        testId="home-remote-sheet"
      >
        <ListGroup note={props.capabilities.canAttachRemoteSession ? undefined : t('home.attachDenied')}>
          {props.unattachedRemote.map((entry) => {
            const tool = formatToolDisplayName(entry.toolId, props.adapterCatalog) || entry.toolId;
            return (
              <ListRow
                key={entry.remoteSessionId}
                icon={<ToolIcon toolId={entry.toolId} size={32} />}
                title={extractDirectoryBasename(entry.directory, tool)}
                note={`${tool} · ${entry.targetId}`}
                end={props.attachingId === entry.remoteSessionId ? t('home.attaching') : t('home.attach')}
                disabled={!props.capabilities.canAttachRemoteSession || props.attachingId !== null}
                onClick={() => props.onAttachRemote(entry)}
                testId={`remote-row-${entry.remoteSessionId}`}
              />
            );
          })}
        </ListGroup>
      </BottomSheet>
    </section>
  );
}

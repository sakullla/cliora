import { useEffect, useMemo, useRef, useState } from 'react';
import type { PwaInstall } from '../hooks/usePwaInstall';
import { useMobileI18n, type MobileMessageKey } from '../i18n/mobileI18n';
import { mobileSessionStore } from '../lib/mobileSessionStore';
import { isIosBrowser, isStandaloneDisplayMode } from '../lib/pwaServiceWorker';
import {
  buildPinnedAttentionList,
  classifyConnectionReason,
  extractDirectoryBasename,
  formatToolDisplayName,
  groupAttention,
  isLanOnlyEndpoints,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
} from '../models/companionModels';
import { buildHomeList, formatListTime, type HomeList, type HomeRow, type HostAttention } from '../models/homeModel';
import type {
  AcpSessionSnapshot,
  AttentionItem,
  ConnectionStatus,
  HostProfileSummary,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  WorkbenchSession,
} from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { SecretRow, SessionRow } from './home/HomeRows';
import { usePendingDetails } from './home/usePendingDetails';
import { usePullToRefresh } from './home/usePullToRefresh';
import {
  IconBrandLeaf,
  IconChevronDown,
  IconPanelRight,
  IconPlus,
  IconSettings,
} from './Icons';
import { InstallEntry } from './InstallEntry';
import { ToolIcon } from './ToolIcon';
import { Button, IconButton, ListGroup, ListRow, MoreMenu, Page, PageHeader } from './ui';
import styles from './HomeScreen.module.css';

type HomeScreenProps = {
  pwaInstall: PwaInstall;
  bootstrapping: boolean;
  hosts: HostProfileSummary[];
  activeHost: HostProfileSummary | null;
  connectionStatus: ConnectionStatus;
  syncState: 'pending' | 'ready' | 'failed';
  attention: AttentionItem[];
  /** Moves when the desktop reports other waiting requests than before. */
  attentionRevision: number;
  /** The desktop spoke since the last summary, and a request may have been replaced by one that looks the same. */
  attentionDoubted: boolean;
  secretNotices: SecretApprovalReadonlyNotice[];
  otherHostsAttention: HostAttention[];
  sessions: readonly AcpSessionSnapshot[];
  terminals: readonly WorkbenchSession[];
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
  homeList?: HomeList;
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
    attention,
    attentionRevision,
    connectionStatus,
    hosts,
    otherHostsAttention,
    secretNotices,
    sessions,
    syncState,
    terminals,
  } = props;
  const { t, locale } = useMobileI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [sheet, setSheet] = useState<'archived' | 'remote' | null>(null);

  const hostId = activeHost?.hostId ?? null;
  const disabled = activeHost?.enabled === false;
  const reason = classifyConnectionReason(connectionStatus.reason, {
    routeAttempts: connectionStatus.routeAttempts,
    lanOnly: isLanOnlyEndpoints(activeHost?.endpoints),
  }).code;
  const revoked = reason === 'revoked';
  const state = disabled ? 'disabled' : connectionStatus.state;
  const online = !revoked && state === 'connected';
  const live = !revoked && !disabled && state !== 'host_offline';
  const reconnecting = useLasting(Boolean(activeHost) && live && state === 'reconnecting', 1500);

  useEffect(() => setSheet(null), [hostId]);

  const computedList = useMemo(() => (
    props.homeList ?? buildHomeList({
      sessions,
      terminals,
      attention: live ? groupAttention(buildPinnedAttentionList(attention, secretNotices, 'local')) : [],
      otherHosts: otherHostsAttention,
      live,
      activity: mobileSessionStore.getAcpActivity(hostId),
      versions: mobileSessionStore.getAcpVersions(hostId),
      revision: attentionRevision,
    })
  ), [props.homeList, sessions, terminals, attention, attentionRevision, secretNotices, otherHostsAttention, live, hostId]);
  const list = props.homeList ?? computedList;

  const details = usePendingDetails(hostId, list.needsYou, online, props.currentSessionId ?? null, props.attentionDoubted);
  const pull = usePullToRefresh(scrollRef, online && syncState !== 'pending', props.onRefreshConversations);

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
          <IconBrandLeaf size={48} />
          <p>{t(standaloneIos ? 'install.standalone' : 'home.welcome')}</p>
          <Button variant="primary" block onClick={props.onOpenPair} data-testid="home-pair-desktop-btn">
            {t('home.pairBtn')}
          </Button>
        </div>
        <InstallEntry state={props.pwaInstall} />
      </Page>
    );
  }

  const connectionLine = !activeHost ? null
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
  const needsYou = list.needsYou.length + list.secrets.length > 0;
  const offlineCacheTime = !online && props.offlineCacheAt
    ? formatListTime(props.offlineCacheAt, Date.now(), locale, t('home.yesterday'))
    : '';
  const showOfflineCacheLine = Boolean(offlineCacheTime && (list.recent.length > 0 || needsYou));
  const loading = props.bootstrapping || (syncState === 'pending' && !connectionLine && !showOfflineCacheLine);

  const header = (
    <PageHeader
      title={(
        <button
          type="button"
          className={styles.host}
          onClick={props.onOpenHostSwitcher}
          aria-label={`${t('home.switchHostTitle')}: ${activeHost?.hostName ?? ''}`}
          data-testid="host-switcher-pill"
        >
          <span className={styles.dot} data-conn-state={revoked ? 'revoked' : state} aria-hidden="true" />
          <span className={styles.hostName}>{activeHost?.hostName ?? t('home.addHost')}</span>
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
        {showOfflineCacheLine && (
          <StatusLine
            text={t('home.offlineCache', { time: offlineCacheTime })}
            testId="home-offline-cache-strip"
          />
        )}
        {props.handoffUnavailable && <StatusLine text={t('home.targetGone')} testId="home-target-gone" />}

        {needsYou && (
          <ListGroup title={t('home.needsYou')} testId="pending-approvals-strip">
            {list.needsYou.map(row)}
            {list.secrets.map((secret) => <SecretRow key={secret.key} secret={secret} />)}
          </ListGroup>
        )}
        {list.recent.length > 0 ? (
          <ListGroup title={needsYou ? t('home.recent') : undefined} testId="conversation-list">
            {list.recent.map(row)}
          </ListGroup>
        ) : loading ? (
          <p className={styles.quiet} role="status">{t('common.loading')}</p>
        ) : !needsYou && !connectionLine && (
          <div className={styles.empty} data-testid="home-empty-sessions">
            <p>{t('home.noConversations')}</p>
            <p className={styles.quiet}>{t('home.emptyHint')}</p>
          </div>
        )}
        <InstallEntry state={props.pwaInstall} />
      </div>

      {activeHost && (
        <div className={styles.footer}>
          {props.capabilities.isReadOnly && !revoked ? (
            <p className={styles.quiet} data-testid="home-readonly-note">{t('home.readonly')}</p>
          ) : (
            <Button
              variant={props.quietNewChat ? undefined : 'primary'}
              block
              disabled={!props.capabilities.canLaunchNormal}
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

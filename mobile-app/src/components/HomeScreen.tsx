import { useMemo, useState } from 'react';
import { acpIsLive } from '@cliora/features/sessions/acpSession';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  buildPinnedAttentionList,
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  groupAttention,
  waitingForUser,
  type AdapterCatalogLookupInput,
  type AttentionGroup,
  type CapabilitySet,
} from '../models/companionModels';
import type {
  AcpSessionSnapshot,
  AttentionItem,
  ConnectionStatus,
  HostProfileSummary,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  WorkbenchSession,
} from '../types/companion';
import {
  IconAlertTriangle,
  IconBrandLeaf,
  IconChart,
  IconChevronDown,
  IconChevronRight,
  IconLock,
  IconPanelRight,
  IconPlus,
  IconRefresh,
  IconSettings,
} from './Icons';
import { SecretExpiryCountdown } from './LiveTimers';
import { InstallEntry } from './InstallEntry';
import type { PwaInstall } from '../hooks/usePwaInstall';
import { isIosBrowser, isStandaloneDisplayMode } from '../lib/pwaServiceWorker';
import styles from './HomeScreen.module.css';

export type CrossHostAttention = {
  hostId: string;
  hostName: string;
  item: AttentionGroup;
};

type HomeScreenProps = {
  pwaInstall: PwaInstall;
  bootstrapping: boolean;
  autoPairing: boolean;
  hosts: HostProfileSummary[];
  activeHost: HostProfileSummary | null;
  connectionStatus: ConnectionStatus;
  syncState: 'pending' | 'ready' | 'failed';
  attention: AttentionItem[];
  secretNotices: SecretApprovalReadonlyNotice[];
  otherHostsAttention: CrossHostAttention[];
  sessions: readonly AcpSessionSnapshot[];
  terminals: readonly WorkbenchSession[];
  onOpenTerminal: (sessionId: string) => void;
  unattachedRemote: readonly RemoteSessionIndexEntry[];
  attachingId: string | null;
  adapterCatalog?: AdapterCatalogLookupInput;
  capabilities: CapabilitySet;
  handoffUnavailable: boolean;
  onOpenHostSwitcher: () => void;
  onOpenOverview: () => void;
  onOpenSettings: () => void;
  onOpenPair: () => void;
  onRetryConnect: () => void;
  onRefreshConversations: () => void;
  onEnableActiveHost: () => void;
  onOpenSession: (sessionId: string, attentionKind?: 'approval' | 'answer') => void;
  onOpenCrossHostAttention: (entry: CrossHostAttention) => void;
  onAttachRemote: (entry: RemoteSessionIndexEntry) => void;
  onOpenNewChat: () => void;
  railMode?: boolean;
  activeScreen?: 'home' | 'overview' | 'settings' | 'chat' | 'pty';
  activeSessionId?: string | null;
  onToggleCollapseRail?: () => void;
};

type FilterMode = 'all' | 'active' | 'archived';

export function HomeScreen({
  pwaInstall,
  bootstrapping,
  autoPairing,
  hosts,
  activeHost,
  connectionStatus,
  syncState,
  attention,
  secretNotices,
  otherHostsAttention,
  sessions,
  terminals,
  onOpenTerminal,
  unattachedRemote,
  attachingId,
  adapterCatalog,
  capabilities,
  handoffUnavailable,
  onOpenHostSwitcher,
  onOpenOverview,
  onOpenSettings,
  onOpenPair,
  onRetryConnect,
  onRefreshConversations,
  onEnableActiveHost,
  onOpenSession,
  onOpenCrossHostAttention,
  onAttachRemote,
  onOpenNewChat,
  railMode = false,
  activeScreen = 'home',
  activeSessionId = null,
  onToggleCollapseRail,
}: HomeScreenProps) {
  const { t } = useMobileI18n();
  const [filters, setFilters] = useState<Record<string, FilterMode>>({});

  const isRevoked = Boolean(
    connectionStatus.reason && connectionStatus.reason.toLowerCase().includes('revoked'),
  );
  const hostDisabled = activeHost?.enabled === false;
  const connState = hostDisabled ? 'disabled' : connectionStatus.state;

  const showRetryPill =
    Boolean(activeHost) &&
    (hostDisabled || isRevoked || connState === 'host_offline' || syncState === 'failed');

  const activePinned = useMemo(() => {
    if (!activeHost || hostDisabled || connState === 'host_offline' || isRevoked) return [];
    return groupAttention(buildPinnedAttentionList(attention, secretNotices, 'local'));
  }, [activeHost, hostDisabled, connState, isRevoked, attention, secretNotices]);

  const hasAnyPending = activePinned.length > 0 || otherHostsAttention.length > 0;

  const hasArchived = useMemo(() => sessions.some((s) => Boolean(s.archived)), [sessions]);
  const filter = hasArchived && activeHost ? filters[activeHost.hostId] ?? 'all' : 'all';

  const sortedSessions = useMemo(() => {
    const list = sessions.filter((s) => {
      if (filter === 'active') return !s.archived && acpIsLive(s);
      if (filter === 'archived') return Boolean(s.archived);
      return !s.archived;
    });
    return [...list].sort((a, b) => {
      const aWait = waitingForUser(a) ? 0 : 1;
      const bWait = waitingForUser(b) ? 0 : 1;
      if (aWait !== bWait) return aWait - bWait;
      const aLive = acpIsLive(a) ? 0 : 1;
      const bLive = acpIsLive(b) ? 0 : 1;
      if (aLive !== bLive) return aLive - bLive;
      const aTime = a.info?.updatedAt ? Date.parse(a.info.updatedAt) : 0;
      const bTime = b.info?.updatedAt ? Date.parse(b.info.updatedAt) : 0;
      return bTime - aTime;
    });
  }, [sessions, filter]);

  // Empty / unpaired onboarding state
  if (!bootstrapping && hosts.length === 0) {
    return (
      <div className={styles.page} data-testid="home-screen">
        <header className={styles.header}>
          <div className={styles.brandChip}>
            <IconBrandLeaf size={20} />
            <span className={styles.brandName}>Cliora</span>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={onOpenSettings}
            aria-label={t('home.settings')}
            data-testid="home-settings-btn"
          >
            <IconSettings size={20} />
          </button>
        </header>

        <main className={styles.onboarding}>
          <div className={styles.onboardingMark}>
            <IconBrandLeaf size={44} />
          </div>
          <h1 className={styles.onboardingTitle}>{t('home.welcomeTitle')}</h1>
          <p className={styles.onboardingDesc}>
            {t(isStandaloneDisplayMode() && isIosBrowser(navigator.userAgent)
              ? 'install.standalone' : 'home.welcomeDesc')}
          </p>
          {autoPairing ? (
            <div className={styles.autoPairStatus}>{t('wb.autoPairing')}</div>
          ) : (
            <button
              type="button"
              className={styles.pairPrimaryBtn}
              onClick={onOpenPair}
              data-testid="home-pair-desktop-btn"
            >
              {t('home.pairBtn')}
            </button>
          )}
          <InstallEntry state={pwaInstall} />
        </main>
      </div>
    );
  }

  return (
    <div className={styles.page} data-testid="home-screen">
      <header className={styles.header}>
        <button
          type="button"
          className={styles.hostPill}
          onClick={onOpenHostSwitcher}
          data-testid="host-switcher-pill"
          aria-label={t('home.switchHostTitle')}
        >
          <span
            className={`${styles.statusDot} ${
              connState === 'connected'
                ? styles.dotOnline
                : connState === 'reconnecting'
                  ? styles.dotReconnecting
                  : styles.dotOffline
            }`}
            data-conn-state={connState}
            aria-hidden="true"
          />
          <span className={styles.hostName}>
            {activeHost?.hostName ?? t('home.addHost')}
          </span>
          <IconChevronDown size={14} className={styles.hostChevron} />
        </button>

        <div className={styles.headerActions}>
          <button
            type="button"
            className={`${styles.iconBtn} ${railMode && activeScreen === 'overview' ? styles.iconBtnCurrent : ''}`}
            onClick={onOpenOverview}
            aria-label={t('overview.entry')}
            aria-current={railMode && activeScreen === 'overview' ? 'page' : undefined}
            title={t('overview.entry')}
            data-testid="home-overview-btn"
          >
            <IconChart size={18} />
          </button>
          {connState === 'connected' && syncState !== 'failed' && (
            <button
              type="button"
              className={styles.iconBtn}
              disabled={syncState === 'pending'}
              aria-label={t('home.refreshConversations')}
              onClick={onRefreshConversations}
              data-testid="home-refresh-sessions"
            >
              <IconRefresh size={18} />
            </button>
          )}
          <button
            type="button"
            className={`${styles.iconBtn} ${railMode && activeScreen === 'settings' ? styles.iconBtnCurrent : ''}`}
            onClick={onOpenSettings}
            aria-label={t('home.settings')}
            aria-current={railMode && activeScreen === 'settings' ? 'page' : undefined}
            data-testid="home-settings-btn"
          >
            <IconSettings size={20} />
          </button>
          {railMode && onToggleCollapseRail && (
            <button
              type="button"
              className={styles.iconBtn}
              onClick={onToggleCollapseRail}
              aria-label={t('wb.toggleRail')}
              title={t('wb.toggleRail')}
              data-testid="wide-rail-collapse-btn"
            >
              <IconPanelRight size={18} />
            </button>
          )}
        </div>
      </header>

      <main className={styles.scrollBody}>
        {/* Subtle inline retry pill ONLY when auto-reconnect actually fails / revoked / paused */}
        {showRetryPill && (
          <div className={styles.retryRow} data-testid="inline-retry-bar">
            {isRevoked ? (
              <button
                type="button"
                className={`${styles.retryPill} ${styles.retryPillDanger}`}
                onClick={onOpenPair}
                data-testid="inline-pair-again-btn"
              >
                <IconAlertTriangle size={14} />
                <span>{t('home.revokedAction')}</span>
              </button>
            ) : hostDisabled ? (
              <button
                type="button"
                className={styles.retryPill}
                onClick={onEnableActiveHost}
                data-testid="inline-enable-host-btn"
              >
                <span>{t('home.hostDisabledHint')}</span>
              </button>
            ) : (
              <button
                type="button"
                className={styles.retryPill}
                onClick={connState === 'connected' ? onRefreshConversations : onRetryConnect}
                data-testid="inline-retry-btn"
              >
                <IconRefresh size={13} />
                <span>
                  {syncState === 'failed' ? t('conn.syncFailed') : t('home.offlineRetry')}
                </span>
              </button>
            )}
          </div>
        )}

        {handoffUnavailable && (
          <div className={styles.subtleBanner} role="status">
            {t('wb.targetGone')}
          </div>
        )}

        <InstallEntry state={pwaInstall} />

        {/* Pinned "待审批" (Pending Approvals) Attention Strip */}
        {hasAnyPending && (
          <section className={styles.pendingSection} data-testid="pending-approvals-strip">
            <div className={styles.sectionHeader}>
              <span className={styles.pendingTitle}>{t('home.pendingApprovals')}</span>
              <span className={styles.pendingCount}>
                {activePinned.length + otherHostsAttention.length}
              </span>
            </div>

            <div className={styles.pendingList}>
              {activePinned.map((item) => {
                if (item.kind === 'secret_desktop_only') {
                  return (
                    <div
                      key={item.item_id}
                      className={`${styles.pendingCard} ${styles.pendingSecret}`}
                      data-testid="secret-readonly-notice"
                    >
                      <span className={styles.secretIcon} aria-hidden="true">
                        <IconLock size={15} />
                      </span>
                      <div className={styles.pendingBody}>
                        <div className={styles.pendingRowTop}>
                          <span className={styles.pendingLabel}>{item.title}</span>
                          <span className={styles.secretTag}>
                            {t('home.secretDesktopOnlyTag')}
                          </span>
                        </div>
                        {item.secret_aliases && item.secret_aliases.length > 0 && (
                          <div className={styles.pendingSummary}>
                            {t('wb.secretAliases', { aliases: item.secret_aliases.join(', ') })}
                          </div>
                        )}
                        <div className={styles.secretHint}>
                          {t('wb.secretCardNotice')}
                          {item.expires_at ? (
                            <>
                              {' · '}
                              <SecretExpiryCountdown
                                expiresAt={item.expires_at}
                                formatLabel={(rem) => t('wb.secretExpires', { time: rem })}
                              />
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                }

                const kindTag =
                  item.kind === 'approval'
                    ? t('wb.attn.approval')
                    : item.kind === 'answer'
                      ? t('wb.attn.answer')
                      : t('wb.attn.failure');

                return (
                  <button
                    key={item.item_id}
                    type="button"
                    className={`${styles.pendingCard} ${
                      item.kind === 'failure' ? styles.pendingDanger : styles.pendingAction
                    }`}
                    onClick={() => {
                      if (item.session_id && item.session_kind === 'pty') {
                        onOpenTerminal(item.session_id);
                      } else if (item.session_id) {
                        onOpenSession(
                          item.session_id,
                          item.kind === 'approval' || item.kind === 'answer'
                            ? item.kind
                            : undefined,
                        );
                      }
                    }}
                    data-testid={`pending-item-${item.item_id}`}
                  >
                    <span
                      className={`${styles.pendingDot} ${
                        item.kind === 'failure' ? styles.pendingDotDanger : ''
                      }`}
                      aria-hidden="true"
                    />
                    <div className={styles.pendingBody}>
                      <div className={styles.pendingRowTop}>
                        <span className={styles.pendingLabel}>{item.title}</span>
                        <span className={styles.pendingBadge}>
                          {item.pending_count > 1
                            ? t('wb.pendingCount', { count: item.pending_count })
                            : kindTag}
                        </span>
                      </div>
                      {item.summary && (
                        <div className={styles.pendingSummary}>{item.summary}</div>
                      )}
                    </div>
                    <IconChevronRight size={16} className={styles.chevron} />
                  </button>
                );
              })}

              {otherHostsAttention.map((entry) => {
                const { item } = entry;
                if (item.kind === 'secret_desktop_only') {
                  return (
                    <div
                      key={`${entry.hostId}-${item.item_id}`}
                      className={`${styles.pendingCard} ${styles.pendingSecret}`}
                      data-testid="secret-readonly-notice"
                    >
                      <span className={styles.secretIcon} aria-hidden="true">
                        <IconLock size={15} />
                      </span>
                      <div className={styles.pendingBody}>
                        <div className={styles.pendingRowTop}>
                          <span className={styles.pendingLabel}>
                            {entry.hostName} · {item.title}
                          </span>
                          <span className={styles.secretTag}>
                            {t('home.secretDesktopOnlyTag')}
                          </span>
                        </div>
                        <div className={styles.secretHint}>{t('wb.secretCardNotice')}</div>
                      </div>
                    </div>
                  );
                }

                return (
                  <button
                    key={`${entry.hostId}-${item.item_id}`}
                    type="button"
                    className={`${styles.pendingCard} ${styles.pendingAction}`}
                    onClick={() => onOpenCrossHostAttention(entry)}
                    data-testid={`pending-cross-host-${entry.hostId}-${item.item_id}`}
                  >
                    <span className={styles.pendingDot} aria-hidden="true" />
                    <div className={styles.pendingBody}>
                      <div className={styles.pendingRowTop}>
                        <span className={styles.pendingLabel}>{item.title}</span>
                        <span className={styles.hostTag}>{entry.hostName}</span>
                      </div>
                      {item.summary && (
                        <div className={styles.pendingSummary}>{item.summary}</div>
                      )}
                    </div>
                    <IconChevronRight size={16} className={styles.chevron} />
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Conversations List */}
        <section className={styles.convSection}>
          <div className={styles.sectionHeader}>
            <span className={styles.sectionTitle}>{t('home.conversations')}</span>
            {hasArchived && (
              <div className={styles.filterGroup} role="tablist">
                {(['all', 'active', 'archived'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={filter === mode}
                    className={`${styles.filterChip} ${filter === mode ? styles.filterChipActive : ''}`}
                    onClick={() => activeHost && setFilters((prev) => ({ ...prev, [activeHost.hostId]: mode }))}
                    data-testid={`home-filter-${mode}`}
                  >
                    {mode === 'all'
                      ? t('home.filterAll')
                      : mode === 'active'
                        ? t('home.filterActive')
                        : t('home.filterArchived')}
                  </button>
                ))}
              </div>
            )}
          </div>

          {bootstrapping || (sortedSessions.length === 0 && !showRetryPill && syncState === 'pending') ? (
            <div className={styles.emptyState} role="status">{t('common.loading')}</div>
          ) : sortedSessions.length === 0 ? (
            !showRetryPill && (
              <div className={styles.emptyState} data-testid="home-empty-sessions">
                <div className={styles.emptyTitle}>{t('home.noConversations')}</div>
                <div className={styles.emptyHint}>{t('home.noConversationsHint')}</div>
              </div>
            )
          ) : (
            <div className={styles.convList} data-testid="conversation-list">
              {sortedSessions.map((session) => {
                const toolName =
                  formatToolDisplayName(session.toolId, adapterCatalog) || session.toolId;
                const dirName = extractDirectoryBasename(
                  session.directory,
                  formatShortSessionId(session.id) || session.id,
                );
                const title = session.customTitle || session.info?.title || dirName;
                const live = acpIsLive(session);
                const waiting = waitingForUser(session);
                const running = session.state === 'running' || session.state === 'starting';
                const stateKey = `wb.state.${session.state}` as Parameters<typeof t>[0];

                const isCurrent = railMode && activeScreen === 'chat' && activeSessionId === session.id;
                return (
                  <button
                    key={session.id}
                    type="button"
                    className={`${styles.convRow} ${isCurrent ? styles.convRowCurrent : ''}`}
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={() => onOpenSession(session.id)}
                    data-testid={`conversation-row-${session.id}`}
                  >
                    <div className={styles.convMain}>
                      <div className={styles.convTop}>
                        <span className={styles.convTitle}>{title}</span>
                        {waiting ? (
                          <span className={styles.convWaitBadge}>
                            {t('wb.waiting')}
                          </span>
                        ) : running ? (
                          <span className={styles.convLiveDot} aria-label={t('wb.state.running')} />
                        ) : null}
                      </div>
                      <div className={styles.convMeta}>
                        <span>{toolName}</span>
                        <span className={styles.sep}>·</span>
                        <span className={styles.convDir}>{dirName}</span>
                        {!live && (
                          <>
                            <span className={styles.sep}>·</span>
                            <span>{t(stateKey)}</span>
                          </>
                        )}
                      </div>
                    </div>
                    <IconChevronRight size={16} className={styles.chevron} />
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {terminals.length > 0 && (
          <section className={styles.convSection}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionTitle}>{t('newChat.terminal')} · {terminals.length}</span>
            </div>
            <div className={styles.convList}>
              {terminals.map((session) => {
                const isCurrent = railMode && activeScreen === 'pty' && activeSessionId === session.id;
                return (
                  <button
                    key={session.id}
                    type="button"
                    className={`${styles.convRow} ${isCurrent ? styles.convRowCurrent : ''}`}
                    aria-current={isCurrent ? 'page' : undefined}
                    data-testid={`terminal-row-${session.id}`}
                    onClick={() => onOpenTerminal(session.id)}
                  >
                    <div className={styles.convMain}>
                      <div className={styles.convTop}>
                        <span className={styles.convTitle}>
                          {formatToolDisplayName(session.toolId, adapterCatalog) || session.toolId}
                          {' · '}{extractDirectoryBasename(session.directory, formatShortSessionId(session.id))}
                        </span>
                        {session.running && <span className={styles.convLiveDot} aria-label={t('wb.state.running')} />}
                      </div>
                      <div className={styles.convMeta}>
                        <span className={styles.convDir}>{session.directory}</span>
                        {!session.running && <span>{t('wb.state.closed')}</span>}
                      </div>
                    </div>
                    <IconChevronRight size={16} className={styles.chevron} />
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Quiet unattached remote sessions if any */}
        {unattachedRemote.length > 0 && (
          <section className={styles.convSection}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionTitle}>{t('home.unattachedRemote')}</span>
            </div>
            <div className={styles.convList}>
              {unattachedRemote.map((entry) => (
                <div key={entry.remoteSessionId} className={styles.remoteRow}>
                  <div className={styles.convMain}>
                    <div className={styles.convTitle}>
                      {extractDirectoryBasename(entry.directory, entry.toolId)}
                    </div>
                    <div className={styles.convMeta}>
                      <span>{entry.targetId}</span>
                      <span className={styles.sep}>·</span>
                      <span>{entry.toolId}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.attachBtn}
                    disabled={!capabilities.canAttachRemoteSession || attachingId === entry.remoteSessionId}
                    onClick={() => onAttachRemote(entry)}
                  >
                    {attachingId === entry.remoteSessionId ? t('wb.attaching') : t('home.attach')}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </main>

      {/* Bottom-right thumb-reachable New Chat FAB */}
      {activeHost && (
        <button
          type="button"
          className={styles.fab}
          disabled={!capabilities.canLaunchNormal}
          onClick={onOpenNewChat}
          aria-label={t('home.newChat')}
          data-testid="home-new-chat-fab"
        >
          <IconPlus size={20} />
          <span>{t('home.newChat')}</span>
        </button>
      )}
    </div>
  );
}

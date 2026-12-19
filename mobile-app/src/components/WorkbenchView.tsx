import { useEffect, useMemo, useState } from 'react';
import { displayPath } from '@cliora/lib/paths';
import { useMobileI18n } from '../i18n/mobileI18n';
import { canRedeemSameOriginShortCode } from '../lib/mobileClient';
import {
  buildPinnedAttentionList,
  buildRemoteHostLookup,
  extractDirectoryBasename,
  formatCompactPath,
  formatRemainingCountdown,
  formatRemoteHostChipLabel,
  formatShortSessionId,
  formatToolDisplayName,
  resolveSessionRemoteHost,
  type CapabilitySet,
} from '../models/companionModels';
import type {
  AcpSessionSnapshot,
  AttentionItem,
  HostProfileSummary,
  LaunchCatalogPayload,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  WorkbenchSession,
} from '../types/companion';
import { IconDesktop, IconPhone, IconRefresh, IconShield } from './Icons';

export type CrossHostAttentionEntry = {
  hostId: string;
  hostName: string;
  item: AttentionItem;
};

type WorkbenchViewProps = {
  activeHost: HostProfileSummary | null;
  capabilities: CapabilitySet;
  loading?: boolean;
  refreshing?: boolean;
  compactRail?: boolean;
  activeSessionId?: string | null;
  activeSessionKind?: 'acp' | 'pty' | null;
  attention: AttentionItem[];
  secretNotices: SecretApprovalReadonlyNotice[];
  otherHostsAttention?: CrossHostAttentionEntry[];
  acpSessions: AcpSessionSnapshot[];
  ptySessions: WorkbenchSession[];
  unattachedRemoteSessions: RemoteSessionIndexEntry[];
  launchCatalog?: LaunchCatalogPayload | null;
  attachingId: string | null;
  onOpenAcp: (sessionId: string) => void;
  onOpenPty: (sessionId: string) => void;
  onOpenOtherHostAttention?: (hostId: string, item: AttentionItem) => void;
  onAttachRemote: (entry: RemoteSessionIndexEntry) => void;
  onOpenQuickLaunch: () => void;
  onOpenPair: () => void;
  onRefresh: () => void;
};

export function WorkbenchView({
  activeHost,
  capabilities,
  loading = false,
  refreshing = false,
  compactRail = false,
  activeSessionId = null,
  activeSessionKind = null,
  attention,
  secretNotices,
  otherHostsAttention = [],
  acpSessions,
  ptySessions,
  unattachedRemoteSessions,
  launchCatalog,
  attachingId,
  onOpenAcp,
  onOpenPty,
  onOpenOtherHostAttention,
  onAttachRemote,
  onOpenQuickLaunch,
  onOpenPair,
  onRefresh,
}: WorkbenchViewProps) {
  const { t } = useMobileI18n();
  const [hostFilter, setHostFilter] = useState<string>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [nowSecs, setNowSecs] = useState<number>(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const id = window.setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(id);
  }, []);

  const pinnedAttention = useMemo(
    () => buildPinnedAttentionList(attention, secretNotices, 'local'),
    [attention, secretNotices],
  );

  const remoteHostLookup = useMemo(
    () =>
      buildRemoteHostLookup({
        remoteTargets: launchCatalog?.remote_targets,
        remoteProjects: launchCatalog?.projects,
        attention: pinnedAttention,
        unattachedRemoteSessions,
      }),
    [launchCatalog, pinnedAttention, unattachedRemoteSessions],
  );

  const resolveAcpHost = (s: AcpSessionSnapshot) => {
    const isSshTransport = s.transport?.kind === 'sshStdio';
    const transportTargetId =
      isSshTransport && s.transport?.target && s.transport.target !== 'local'
        ? s.transport.target
        : null;
    const transportHostName = isSshTransport && s.transport?.name ? s.transport.name : null;
    return resolveSessionRemoteHost(
      {
        id: s.id,
        projectId: s.projectId,
        targetId: transportTargetId,
        hostLabel: transportHostName,
      },
      remoteHostLookup,
    );
  };

  const resolvePtyHost = (s: WorkbenchSession) =>
    resolveSessionRemoteHost(
      {
        id: s.id,
        projectId: s.projectId,
        targetId: s.targetId,
        hostLabel: s.hostLabel,
      },
      remoteHostLookup,
    );

  const resolveAttentionHost = (item: AttentionItem) =>
    resolveSessionRemoteHost(
      {
        id: item.session_id,
        targetId: item.target_id,
        hostLabel: item.host_label,
      },
      remoteHostLookup,
    );

  const resolveUnattachedHost = (entry: RemoteSessionIndexEntry) =>
    resolveSessionRemoteHost(
      {
        projectId: entry.projectId,
        targetId: entry.targetId,
      },
      remoteHostLookup,
    );

  const hostFilterOptions = useMemo(() => {
    const remoteChips = new Map<string, string>();
    const registerRemote = (resolved: { isRemote: boolean; targetId: string | null; hostLabel: string }) => {
      if (!resolved.isRemote) return;
      const id = resolved.targetId || resolved.hostLabel;
      if (!id || id === 'local') return;
      const existing = remoteChips.get(id);
      if (!existing || existing === id) {
        remoteChips.set(id, resolved.hostLabel || id);
      }
    };

    for (const item of pinnedAttention) {
      registerRemote(resolveAttentionHost(item));
    }
    for (const s of acpSessions) {
      registerRemote(resolveAcpHost(s));
    }
    for (const s of ptySessions) {
      registerRemote(resolvePtyHost(s));
    }
    for (const r of unattachedRemoteSessions) {
      registerRemote(resolveUnattachedHost(r));
    }

    return [
      { id: 'all', label: t('common.all') },
      { id: 'local', label: t('common.local') },
      ...Array.from(remoteChips.entries()).map(([id, label]) => ({
        id,
        label: formatRemoteHostChipLabel(label, id),
      })),
    ];
  }, [pinnedAttention, acpSessions, ptySessions, unattachedRemoteSessions, remoteHostLookup, t]);

  useEffect(() => {
    if (hostFilter !== 'all' && !hostFilterOptions.some((opt) => opt.id === hostFilter)) {
      setHostFilter('all');
    }
  }, [hostFilter, hostFilterOptions]);

  const matchesHostFilter = (resolved: { isRemote: boolean; targetId: string | null; hostLabel: string }) => {
    if (hostFilter === 'all') return true;
    if (hostFilter === 'local') return !resolved.isRemote;
    return resolved.targetId === hostFilter || resolved.hostLabel === hostFilter;
  };

  const visibleAttention = useMemo(
    () => pinnedAttention.filter((item) => matchesHostFilter(resolveAttentionHost(item))),
    [pinnedAttention, hostFilter, remoteHostLookup],
  );

  const filteredAcpByHost = useMemo(
    () => acpSessions.filter((s) => matchesHostFilter(resolveAcpHost(s))),
    [acpSessions, hostFilter, remoteHostLookup],
  );

  const archivedAcpCount = useMemo(
    () => filteredAcpByHost.filter((s) => Boolean(s.archived)).length,
    [filteredAcpByHost],
  );

  const visibleAcp = useMemo(
    () =>
      showArchived
        ? filteredAcpByHost
        : filteredAcpByHost.filter((s) => !s.archived),
    [filteredAcpByHost, showArchived],
  );

  const visiblePty = useMemo(
    () => ptySessions.filter((s) => matchesHostFilter(resolvePtyHost(s))),
    [ptySessions, hostFilter, remoteHostLookup],
  );

  const visibleUnattached = useMemo(
    () => unattachedRemoteSessions.filter((r) => matchesHostFilter(resolveUnattachedHost(r))),
    [unattachedRemoteSessions, hostFilter, remoteHostLookup],
  );

  if (loading && !activeHost) {
    return (
      <div className="view-stack" data-testid="workbench-skeleton" aria-busy="true">
        {[0, 1, 2].map((idx) => (
          <div key={idx} className="card">
            <div className="skeleton-pills">
              <div className="skeleton-pill" />
              <div className="skeleton-pill" />
            </div>
            <div className="skeleton-line skeleton-line--title" />
            <div className="skeleton-line skeleton-line--full" />
          </div>
        ))}
      </div>
    );
  }

  if (!activeHost) {
    const shortCodeAllowed = canRedeemSameOriginShortCode();
    return (
      <div className="empty-hero" data-testid="no-host-empty">
        <div className="empty-hero__emblem">
          <IconPhone size={30} />
        </div>
        <h2 className="empty-hero__title">{t('wb.noHostTitle')}</h2>
        <p className="empty-hero__desc">
          {shortCodeAllowed ? t('wb.noHostDesc') : t('wb.noHostDescNative')}
        </p>
        <ol className="empty-hero__steps">
          <li className="empty-hero__step">
            <span className="empty-hero__step-num">1</span>
            <span>{t('wb.noHostStep1')}</span>
          </li>
          <li className="empty-hero__step">
            <span className="empty-hero__step-num">2</span>
            <span>{shortCodeAllowed ? t('wb.noHostStep2') : t('wb.noHostStep2Native')}</span>
          </li>
          <li className="empty-hero__step">
            <span className="empty-hero__step-num">3</span>
            <span>{t('wb.noHostStep3')}</span>
          </li>
        </ol>
        <button
          type="button"
          className="btn btn--primary btn--block"
          style={{ maxWidth: 340 }}
          onClick={onOpenPair}
          data-testid="empty-pair-btn"
        >
          {t('wb.pairDesktop')}
        </button>
      </div>
    );
  }

  const showInitialSkeleton =
    loading &&
    pinnedAttention.length === 0 &&
    acpSessions.length === 0 &&
    ptySessions.length === 0;

  return (
    <div
      className={`view-stack ${compactRail ? 'view-stack--rail' : ''}`}
      data-testid="workbench-view"
      data-rail-mode={compactRail ? 'true' : 'false'}
    >
      {capabilities.isReadOnly && (
        <div className="notice-box notice-box--info" data-testid="workbench-readonly-banner">
          {t('wb.readonlyHint')}
        </div>
      )}

      <div className="toolbar-row">
        <div className="toolbar-row__scroll">
          <div className="chip-scroll" role="tablist" aria-label="Host filter">
            {hostFilterOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                className={`chip ${hostFilter === option.id ? 'is-active' : ''}`}
                onClick={() => setHostFilter(option.id)}
                data-testid={`host-filter-${option.id}`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          className={`icon-btn icon-btn--compact toolbar-row__refresh ${refreshing ? 'is-spinning' : ''}`}
          onClick={onRefresh}
          disabled={refreshing}
          aria-label={refreshing ? t('common.refreshing') : t('common.refresh')}
          data-testid="workbench-refresh-btn"
        >
          <IconRefresh size={15} />
        </button>
      </div>

      {showInitialSkeleton ? (
        <div className="card-list" data-testid="workbench-skeleton" aria-busy="true">
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="card">
              <div className="skeleton-pills">
                <div className="skeleton-pill" />
                <div className="skeleton-pill" />
              </div>
              <div className="skeleton-line skeleton-line--title" />
              <div className="skeleton-line skeleton-line--short" />
            </div>
          ))}
        </div>
      ) : (
        <>
          {/* Tiered Attention-Pinned Section (compact single-line bar when clear) */}
          <section className="section" data-testid="attention-section">
            {visibleAttention.length === 0 && otherHostsAttention.length === 0 ? (
              <div className="attention-clear-bar" data-testid="attention-clear-bar">
                <div className="attention-clear-bar__status">
                  <span className="status-dot status-dot--ok" />
                  <span className="attention-clear-bar__text">{t('wb.attentionClearCompact')}</span>
                </div>
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  onClick={onOpenQuickLaunch}
                  data-testid="workbench-quick-launch-btn"
                >
                  + {t('wb.quickLaunch')}
                </button>
              </div>
            ) : (
              <>
                <div className="section__header">
                  <h2 className="section__title">
                    {t('wb.attentionTitle')}
                    <span className="pill pill--danger">
                      {visibleAttention.length + otherHostsAttention.length}
                    </span>
                  </h2>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    onClick={onOpenQuickLaunch}
                    data-testid="workbench-quick-launch-btn"
                  >
                    + {t('wb.quickLaunch')}
                  </button>
                </div>

                {visibleAttention.length > 0 && (
                  <div className="card-list" data-testid="attention-list">
                    {visibleAttention.map((item) => {
                      const isSecret = item.kind === 'secret_desktop_only';
                      const countdown = formatRemainingCountdown(item.expires_at, nowSecs);
                      const badgeKey =
                        item.kind === 'secret_desktop_only'
                          ? 'wb.attn.secret_desktop_only'
                          : item.kind === 'approval'
                            ? 'wb.attn.approval'
                            : item.kind === 'answer'
                              ? 'wb.attn.answer'
                              : 'wb.attn.failure';
                      const pillTone =
                        isSecret || item.kind === 'failure'
                          ? 'pill--danger'
                          : item.kind === 'answer'
                            ? 'pill--info'
                            : 'pill--warning';

                      const resolvedHost = resolveAttentionHost(item);
                      const hostDisplay = resolvedHost.isRemote
                        ? formatRemoteHostChipLabel(resolvedHost.hostLabel, resolvedHost.targetId)
                        : t('common.local');
                      const toolLabel = item.tool_id
                        ? formatToolDisplayName(item.tool_id, launchCatalog?.adapters) || item.tool_id
                        : '';
                      return (
                        <div
                          key={item.item_id}
                          className={`card attention-card attention-card--${item.kind}`}
                          data-testid={`attention-card-${item.item_id}`}
                          data-attention-kind={item.kind}
                        >
                          <div className="card__top">
                            <span className={`pill ${pillTone}`}>
                              {isSecret && <IconShield size={11} />}
                              {t(badgeKey)}
                            </span>
                            <span className="pill pill--neutral">{hostDisplay}</span>
                            {countdown && (
                              <span className="meta-text">
                                {t('wb.secretExpires', { time: countdown })}
                              </span>
                            )}
                          </div>
                          <div className="card__title">{item.title}</div>
                          {item.project_name && <div className="meta-text">{item.project_name}</div>}
                          <div className="card__summary">{item.summary}</div>

                          {isSecret ? (
                            <div
                              className="secret-redline-box"
                              data-testid={`secret-redline-${item.item_id}`}
                            >
                              <div className="secret-redline-box__aliases">
                                {t('wb.secretAliases', {
                                  aliases: (item.secret_aliases ?? []).join(', ') || item.summary,
                                })}
                              </div>
                              <div className="secret-redline-box__notice">
                                {t('wb.secretCardNotice')}
                              </div>
                            </div>
                          ) : (
                            <div className="card__footer">
                              <span className="meta-text">
                                {toolLabel ? `${toolLabel} · ` : ''}
                                {t('wb.pendingCount', { count: Math.max(1, item.pending_count) })}
                              </span>
                              {item.session_id && (
                                <button
                                  type="button"
                                  className="btn btn--sm btn--secondary"
                                  onClick={() =>
                                    item.session_kind === 'pty'
                                      ? onOpenPty(item.session_id!)
                                      : onOpenAcp(item.session_id!)
                                  }
                                  data-testid={`attention-open-${item.item_id}`}
                                >
                                  {item.session_kind === 'pty' ? t('wb.kind.pty') : t('wb.kind.acp')} →
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {otherHostsAttention.length > 0 && (
                  <div
                    className="cross-host-attention-group"
                    data-testid="cross-host-attention-section"
                  >
                    <div className="cross-host-attention-group__label">
                      <IconDesktop size={12} />
                      <span>{t('wb.otherHostsAttentionTitle')}</span>
                      <span className="section__count">{otherHostsAttention.length}</span>
                    </div>
                    <div className="card-list">
                      {otherHostsAttention.map((entry) => {
                        const { item } = entry;
                        const isSecret = item.kind === 'secret_desktop_only';
                        const countdown = formatRemainingCountdown(item.expires_at, nowSecs);
                        const badgeKey =
                          item.kind === 'secret_desktop_only'
                            ? 'wb.attn.secret_desktop_only'
                            : item.kind === 'approval'
                              ? 'wb.attn.approval'
                              : item.kind === 'answer'
                                ? 'wb.attn.answer'
                                : 'wb.attn.failure';
                        const pillTone =
                          isSecret || item.kind === 'failure'
                            ? 'pill--danger'
                            : item.kind === 'answer'
                              ? 'pill--info'
                              : 'pill--warning';
                        return (
                          <div
                            key={`${entry.hostId}:${item.item_id}`}
                            className={`card attention-card attention-card--${item.kind}`}
                            data-testid={`cross-host-attention-${entry.hostId}-${item.item_id}`}
                            data-attention-kind={item.kind}
                          >
                            <div className="card__top">
                              <span className="pill pill--accent">
                                <IconDesktop size={10} />
                                {entry.hostName}
                              </span>
                              <span className={`pill ${pillTone}`}>
                                {isSecret && <IconShield size={11} />}
                                {t(badgeKey)}
                              </span>
                              {countdown && (
                                <span className="meta-text">
                                  {t('wb.secretExpires', { time: countdown })}
                                </span>
                              )}
                            </div>
                            <div className="card__title">{item.title}</div>
                            {item.summary && <div className="card__summary">{item.summary}</div>}
                            {isSecret ? (
                              <div className="secret-redline-box">
                                <div className="secret-redline-box__aliases">
                                  {t('wb.secretAliases', {
                                    aliases: (item.secret_aliases ?? []).join(', ') || item.summary,
                                  })}
                                </div>
                                <div className="secret-redline-box__notice">
                                  {t('wb.secretCardNotice')}
                                </div>
                              </div>
                            ) : (
                              onOpenOtherHostAttention && (
                                <div className="card__footer">
                                  <span className="meta-text">
                                    {t('wb.pendingCount', {
                                      count: Math.max(1, item.pending_count),
                                    })}
                                  </span>
                                  <button
                                    type="button"
                                    className="btn btn--sm btn--secondary"
                                    onClick={() => onOpenOtherHostAttention(entry.hostId, item)}
                                    data-testid={`cross-host-attention-open-${entry.hostId}-${item.item_id}`}
                                  >
                                    {t('wb.otherHostSwitchOpen')} →
                                  </button>
                                </div>
                              )
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </>
            )}
          </section>

          {/* Active ACP & PTY Sessions (clean, de-noised Graphite & Jade cards) */}
          <section className="section" data-testid="active-sessions-section">
            <div className="section__header">
              <h2 className="section__title">
                {t('wb.sessionsTitle')}
                <span className="section__count">{visibleAcp.length + visiblePty.length}</span>
              </h2>
              {archivedAcpCount > 0 && (
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={() => setShowArchived((prev) => !prev)}
                  data-testid="wb-toggle-archived-btn"
                >
                  {showArchived
                    ? t('wb.hideArchived', { count: archivedAcpCount })
                    : t('wb.showArchived', { count: archivedAcpCount })}
                </button>
              )}
            </div>

            {visibleAcp.length + visiblePty.length === 0 ? (
              <div className="card card--muted">{t('wb.sessionsEmpty')}</div>
            ) : (
              <div className="card-list">
                {visibleAcp.map((session) => {
                  const toolName =
                    formatToolDisplayName(session.toolId, launchCatalog?.adapters) || session.toolId;
                  const title =
                    session.customTitle?.trim() ||
                    session.info?.title ||
                    extractDirectoryBasename(
                      session.directory,
                      toolName || formatShortSessionId(session.id) || session.id,
                    );
                  const resolvedHost = resolveAcpHost(session);
                  const hostDisplay = resolvedHost.isRemote
                    ? formatRemoteHostChipLabel(resolvedHost.hostLabel, resolvedHost.targetId)
                    : t('common.local');
                  const stateKey = `wb.state.${session.state}` as Parameters<typeof t>[0];
                  const statusTone =
                    session.state === 'waiting_permission' || session.state === 'auth_required'
                      ? 'warn'
                      : session.state === 'failed' || session.state === 'closed'
                        ? 'off'
                        : 'ok';
                  const compactDir = formatCompactPath(session.directory);
                  const isSelected = activeSessionKind === 'acp' && activeSessionId === session.id;
                  return (
                    <button
                      key={session.id}
                      type="button"
                      className={`card session-card ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => onOpenAcp(session.id)}
                      aria-current={isSelected ? 'true' : undefined}
                      data-selected={isSelected ? 'true' : 'false'}
                      data-testid={`acp-session-card-${session.id}`}
                    >
                      <div className="session-card__meta-row">
                        <div className="session-card__tags">
                          <span className="kind-tag kind-tag--acp">{t('wb.kind.acp')}</span>
                          <span className="session-card__host">{hostDisplay}</span>
                          {session.archived && (
                            <span
                              className="pill pill--neutral"
                              data-testid={`acp-archived-badge-${session.id}`}
                            >
                              {t('wb.archivedBadge')}
                            </span>
                          )}
                        </div>
                        <span className={`status-inline status-inline--${statusTone}`}>
                          <span className={`status-dot status-dot--${statusTone}`} />
                          <span>{t(stateKey)}</span>
                        </span>
                      </div>
                      <div className="card__title">{title}</div>
                      <div className="meta-text" title={displayPath(session.directory)}>
                        {toolName}
                        {compactDir ? ` · ${compactDir}` : ''}
                      </div>
                    </button>
                  );
                })}

                {visiblePty.map((session) => {
                  const toolName =
                    formatToolDisplayName(session.toolId, launchCatalog?.adapters) || session.toolId;
                  const title = extractDirectoryBasename(
                    session.directory,
                    toolName || formatShortSessionId(session.id) || session.id,
                  );
                  const resolvedHost = resolvePtyHost(session);
                  const hostDisplay = resolvedHost.isRemote
                    ? formatRemoteHostChipLabel(resolvedHost.hostLabel, resolvedHost.targetId)
                    : t('common.local');
                  const statusTone = session.running ? 'ok' : 'off';
                  const compactDir = formatCompactPath(session.directory);
                  const isSelected = activeSessionKind === 'pty' && activeSessionId === session.id;
                  return (
                    <button
                      key={session.id}
                      type="button"
                      className={`card session-card ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => onOpenPty(session.id)}
                      aria-current={isSelected ? 'true' : undefined}
                      data-selected={isSelected ? 'true' : 'false'}
                      data-testid={`pty-session-card-${session.id}`}
                    >
                      <div className="session-card__meta-row">
                        <div className="session-card__tags">
                          <span className="kind-tag kind-tag--pty">{t('wb.kind.pty')}</span>
                          <span className="session-card__host">{hostDisplay}</span>
                        </div>
                        <span className={`status-inline status-inline--${statusTone}`}>
                          <span className={`status-dot status-dot--${statusTone}`} />
                          <span>
                            {session.running ? t('wb.state.running') : t('wb.state.exited')}
                          </span>
                        </span>
                      </div>
                      <div className="card__title">{title}</div>
                      <div className="meta-text" title={displayPath(session.directory)}>
                        {toolName}
                        {compactDir ? ` · ${compactDir}` : ''}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Unattached SSH Remote Sessions */}
          {visibleUnattached.length > 0 && (
            <section className="section" data-testid="unattached-ssh-section">
              <div className="section__header">
                <h2 className="section__title">
                  {t('wb.unattachedTitle')}
                  <span className="section__count">{visibleUnattached.length}</span>
                </h2>
              </div>
              <div className="card-list">
                {visibleUnattached.map((entry) => {
                  const resolvedHost = resolveUnattachedHost(entry);
                  const hostDisplay = formatRemoteHostChipLabel(
                    resolvedHost.hostLabel,
                    resolvedHost.targetId,
                  );
                  const toolName =
                    formatToolDisplayName(entry.toolId, launchCatalog?.adapters) || entry.toolId;
                  const shortId = formatShortSessionId(entry.remoteSessionId);
                  const title = extractDirectoryBasename(
                    entry.directory,
                    toolName || shortId || entry.remoteSessionId,
                  );
                  const compactDir = formatCompactPath(entry.directory);
                  return (
                    <div
                      key={entry.remoteSessionId}
                      className="card"
                      data-testid={`unattached-ssh-${entry.remoteSessionId}`}
                    >
                      <div className="session-card__meta-row">
                        <div className="session-card__tags">
                          <span
                            className={`kind-tag ${
                              entry.interaction === 'acp' ? 'kind-tag--acp' : 'kind-tag--pty'
                            }`}
                          >
                            {entry.interaction === 'acp' ? t('wb.kind.acp') : t('wb.kind.pty')}
                          </span>
                          <span className="session-card__host">{hostDisplay}</span>
                        </div>
                      </div>
                      <div className="card__title">{title}</div>
                      {compactDir && (
                        <div className="meta-text" title={displayPath(entry.directory)}>
                          {compactDir}
                        </div>
                      )}
                      <div className="card__footer">
                        <span className="meta-text">
                          {toolName}
                          {shortId ? ` · ${shortId}` : ''}
                        </span>
                        <button
                          type="button"
                          className="btn btn--sm btn--secondary"
                          disabled={
                            !capabilities.canAttachRemoteSession ||
                            attachingId === entry.remoteSessionId
                          }
                          onClick={() => onAttachRemote(entry)}
                          data-testid={`attach-ssh-btn-${entry.remoteSessionId}`}
                        >
                          {attachingId === entry.remoteSessionId
                            ? t('wb.attaching')
                            : t('wb.attachBtn')}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

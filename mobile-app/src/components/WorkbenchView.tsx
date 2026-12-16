import { useEffect, useMemo, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { canRedeemSameOriginShortCode } from '../lib/mobileClient';
import {
  buildPinnedAttentionList,
  buildRemoteHostLookup,
  formatCompactPath,
  formatRemainingCountdown,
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
import { IconPhone, IconRefresh, IconShield } from './Icons';

type WorkbenchViewProps = {
  activeHost: HostProfileSummary | null;
  capabilities: CapabilitySet;
  loading?: boolean;
  refreshing?: boolean;
  attention: AttentionItem[];
  secretNotices: SecretApprovalReadonlyNotice[];
  acpSessions: AcpSessionSnapshot[];
  ptySessions: WorkbenchSession[];
  unattachedRemoteSessions: RemoteSessionIndexEntry[];
  launchCatalog?: LaunchCatalogPayload | null;
  attachingId: string | null;
  onOpenAcp: (sessionId: string) => void;
  onOpenPty: (sessionId: string) => void;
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
  attention,
  secretNotices,
  acpSessions,
  ptySessions,
  unattachedRemoteSessions,
  launchCatalog,
  attachingId,
  onOpenAcp,
  onOpenPty,
  onAttachRemote,
  onOpenQuickLaunch,
  onOpenPair,
  onRefresh,
}: WorkbenchViewProps) {
  const { t } = useMobileI18n();
  const [hostFilter, setHostFilter] = useState<string>('all');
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
    resolveSessionRemoteHost({ id: s.id, projectId: s.projectId }, remoteHostLookup);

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
        label: `SSH · ${label}`,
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

  const visibleAcp = useMemo(
    () => acpSessions.filter((s) => matchesHostFilter(resolveAcpHost(s))),
    [acpSessions, hostFilter, remoteHostLookup],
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
    <div className="view-stack" data-testid="workbench-view">
      {capabilities.isReadOnly && (
        <div className="notice-box notice-box--info" data-testid="workbench-readonly-banner">
          {t('wb.readonlyHint')}
        </div>
      )}

      <div className="toolbar-row">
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
        <button
          type="button"
          className={`icon-btn icon-btn--compact ${refreshing ? 'is-spinning' : ''}`}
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
          {/* Tiered Attention-Pinned Section */}
          <section className="section" data-testid="attention-section">
            <div className="section__header">
              <h2 className="section__title">
                {t('wb.attentionTitle')}
                {visibleAttention.length > 0 && (
                  <span className="pill pill--danger">{visibleAttention.length}</span>
                )}
              </h2>
              <button
                type="button"
                className="btn btn--sm btn--primary"
                onClick={onOpenQuickLaunch}
                disabled={!capabilities.canLaunchNormal}
                data-testid="workbench-quick-launch-btn"
              >
                + {t('wb.quickLaunch')}
              </button>
            </div>

            {visibleAttention.length === 0 ? (
              <div className="card card--muted">{t('wb.attentionEmpty')}</div>
            ) : (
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
                        <span className="pill pill--neutral">
                          {resolvedHost.isRemote
                            ? `SSH · ${resolvedHost.hostLabel}`
                            : t('common.local')}
                        </span>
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
                            {item.tool_id ? `${item.tool_id} · ` : ''}
                            {t('wb.pendingCount', { count: Math.max(1, item.pending_count) })}
                          </span>
                          {item.session_id && (
                            <button
                              type="button"
                              className="btn btn--sm btn--primary"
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
          </section>

          {/* Active ACP & PTY Sessions (clean, concise cards) */}
          <section className="section" data-testid="active-sessions-section">
            <div className="section__header">
              <h2 className="section__title">
                {t('wb.sessionsTitle')} ({visibleAcp.length + visiblePty.length})
              </h2>
            </div>

            {visibleAcp.length + visiblePty.length === 0 ? (
              <div className="card card--muted">{t('wb.sessionsEmpty')}</div>
            ) : (
              <div className="card-list">
                {visibleAcp.map((session) => {
                  const title =
                    session.info?.title || session.directory.split('/').pop() || session.id;
                  const resolvedHost = resolveAcpHost(session);
                  const stateKey = `wb.state.${session.state}` as Parameters<typeof t>[0];
                  const compactDir = formatCompactPath(session.directory);
                  return (
                    <button
                      key={session.id}
                      type="button"
                      className="card session-card"
                      onClick={() => onOpenAcp(session.id)}
                      data-testid={`acp-session-card-${session.id}`}
                    >
                      <div className="card__top">
                        <span className="pill pill--accent">{t('wb.kind.acp')}</span>
                        <span className="pill pill--neutral">
                          {resolvedHost.isRemote
                            ? `SSH · ${resolvedHost.hostLabel}`
                            : t('common.local')}
                        </span>
                        <span
                          className={`pill ${
                            session.state === 'waiting_permission'
                              ? 'pill--warning'
                              : session.state === 'failed'
                                ? 'pill--danger'
                                : 'pill--ok'
                          }`}
                        >
                          {t(stateKey)}
                        </span>
                      </div>
                      <div className="card__title">{title}</div>
                      <div className="meta-text" title={session.directory}>
                        {session.toolId}
                        {compactDir ? ` · ${compactDir}` : ''}
                      </div>
                    </button>
                  );
                })}

                {visiblePty.map((session) => {
                  const title = session.directory.split('/').pop() || session.id;
                  const resolvedHost = resolvePtyHost(session);
                  const compactDir = formatCompactPath(session.directory);
                  return (
                    <button
                      key={session.id}
                      type="button"
                      className="card session-card"
                      onClick={() => onOpenPty(session.id)}
                      data-testid={`pty-session-card-${session.id}`}
                    >
                      <div className="card__top">
                        <span className="pill pill--dark">{t('wb.kind.pty')}</span>
                        <span className="pill pill--neutral">
                          {resolvedHost.isRemote
                            ? `SSH · ${resolvedHost.hostLabel}`
                            : t('common.local')}
                        </span>
                        <span className={`pill ${session.running ? 'pill--ok' : 'pill--neutral'}`}>
                          {session.running ? t('wb.state.running') : t('wb.state.exited')}
                        </span>
                      </div>
                      <div className="card__title">{title}</div>
                      <div className="meta-text" title={session.directory}>
                        {session.toolId}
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
                <h2 className="section__title">{t('wb.unattachedTitle')}</h2>
              </div>
              <div className="card-list">
                {visibleUnattached.map((entry) => {
                  const resolvedHost = resolveUnattachedHost(entry);
                  const compactDir = formatCompactPath(entry.directory);
                  return (
                    <div
                      key={entry.remoteSessionId}
                      className="card"
                      data-testid={`unattached-ssh-${entry.remoteSessionId}`}
                    >
                      <div className="card__top">
                        <span className="pill pill--neutral">SSH · {resolvedHost.hostLabel}</span>
                        <span className="pill pill--accent">
                          {entry.interaction === 'acp' ? t('wb.kind.acp') : t('wb.kind.pty')}
                        </span>
                      </div>
                      <div className="card__title">{entry.toolId}</div>
                      <div className="meta-text" title={entry.directory}>
                        {compactDir}
                      </div>
                      <div className="card__footer">
                        <span className="meta-text mono-wrap">{entry.remoteSessionId}</span>
                        <button
                          type="button"
                          className="btn btn--sm btn--primary"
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

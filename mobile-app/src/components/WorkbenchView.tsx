import { useEffect, useMemo, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  buildPinnedAttentionList,
  formatRemainingCountdown,
  type CapabilitySet,
} from '../models/companionModels';
import type {
  AcpSessionSnapshot,
  AttentionItem,
  HostProfileSummary,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  WorkbenchSession,
} from '../types/companion';
import { IconPhone } from './Icons';

type WorkbenchViewProps = {
  activeHost: HostProfileSummary | null;
  capabilities: CapabilitySet;
  attention: AttentionItem[];
  secretNotices: SecretApprovalReadonlyNotice[];
  acpSessions: AcpSessionSnapshot[];
  ptySessions: WorkbenchSession[];
  unattachedRemoteSessions: RemoteSessionIndexEntry[];
  attachingId: string | null;
  onOpenAcp: (sessionId: string) => void;
  onOpenPty: (sessionId: string) => void;
  onAttachRemote: (entry: RemoteSessionIndexEntry) => void;
  onOpenQuickLaunch: () => void;
  onOpenPair: () => void;
  onRefresh: () => void;
};

function hostLabelOfSession(projectId: string | null | undefined, defaultLocal: string): string {
  if (!projectId) return defaultLocal;
  if (projectId.startsWith('remote:')) {
    return projectId.slice('remote:'.length) || 'SSH';
  }
  return defaultLocal;
}

export function WorkbenchView({
  activeHost,
  capabilities,
  attention,
  secretNotices,
  acpSessions,
  ptySessions,
  unattachedRemoteSessions,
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

  const hostFilterOptions = useMemo(() => {
    const labels = new Set<string>(['local']);
    for (const item of pinnedAttention) {
      if (item.host_label && item.host_label !== 'local') labels.add(item.host_label);
    }
    for (const s of acpSessions) {
      if (s.projectId?.startsWith('remote:')) {
        labels.add(hostLabelOfSession(s.projectId, 'local'));
      }
    }
    for (const s of ptySessions) {
      if (s.projectId?.startsWith('remote:')) {
        labels.add(hostLabelOfSession(s.projectId, 'local'));
      }
    }
    for (const r of unattachedRemoteSessions) {
      if (r.targetId) labels.add(r.targetId);
    }
    return ['all', ...Array.from(labels)];
  }, [pinnedAttention, acpSessions, ptySessions, unattachedRemoteSessions]);

  const matchesHostFilter = (label: string, targetId?: string | null) => {
    if (hostFilter === 'all') return true;
    if (hostFilter === 'local') return label === 'local' && !targetId;
    return label === hostFilter || targetId === hostFilter;
  };

  const visibleAttention = useMemo(
    () => pinnedAttention.filter((item) => matchesHostFilter(item.host_label, item.target_id)),
    [pinnedAttention, hostFilter],
  );

  const visibleAcp = useMemo(
    () =>
      acpSessions.filter((s) =>
        matchesHostFilter(
          s.projectId?.startsWith('remote:') ? hostLabelOfSession(s.projectId, 'local') : 'local',
          s.projectId?.startsWith('remote:') ? hostLabelOfSession(s.projectId, 'local') : null,
        ),
      ),
    [acpSessions, hostFilter],
  );

  const visiblePty = useMemo(
    () =>
      ptySessions.filter((s) =>
        matchesHostFilter(
          s.projectId?.startsWith('remote:') ? hostLabelOfSession(s.projectId, 'local') : 'local',
          s.projectId?.startsWith('remote:') ? hostLabelOfSession(s.projectId, 'local') : null,
        ),
      ),
    [ptySessions, hostFilter],
  );

  const visibleUnattached = useMemo(
    () =>
      unattachedRemoteSessions.filter((r) => matchesHostFilter(r.targetId || 'remote', r.targetId)),
    [unattachedRemoteSessions, hostFilter],
  );

  if (!activeHost) {
    return (
      <div className="empty-hero" data-testid="no-host-empty">
        <div className="empty-hero__icon">
          <IconPhone size={40} />
        </div>
        <h2 className="empty-hero__title">{t('wb.noHostTitle')}</h2>
        <p className="empty-hero__desc">{t('wb.noHostDesc')}</p>
        <button
          type="button"
          className="btn btn--primary"
          onClick={onOpenPair}
          data-testid="empty-pair-btn"
        >
          {t('wb.pairDesktop')}
        </button>
      </div>
    );
  }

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
              key={option}
              type="button"
              className={`chip ${hostFilter === option ? 'is-active' : ''}`}
              onClick={() => setHostFilter(option)}
              data-testid={`host-filter-${option}`}
            >
              {option === 'all' ? t('common.all') : option === 'local' ? t('common.local') : `SSH · ${option}`}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          onClick={onRefresh}
          aria-label={t('common.refresh')}
        >
          ↻
        </button>
      </div>

      {/* Attention-Pinned Section (R3, R10) */}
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

              return (
                <div
                  key={item.item_id}
                  className={`card attention-card attention-card--${item.kind}`}
                  data-testid={`attention-card-${item.item_id}`}
                  data-attention-kind={item.kind}
                >
                  <div className="card__top">
                    <span className={`pill pill--${isSecret || item.kind === 'failure' ? 'danger' : 'warning'}`}>
                      {t(badgeKey)}
                    </span>
                    <span className="pill pill--neutral">
                      {item.host_label === 'local' ? t('common.local') : `SSH · ${item.host_label}`}
                    </span>
                    {countdown && <span className="meta-text">{t('wb.secretExpires', { time: countdown })}</span>}
                  </div>
                  <div className="card__title">{item.title}</div>
                  {item.project_name && <div className="meta-text">{item.project_name}</div>}
                  <div className="card__summary">{item.summary}</div>

                  {isSecret ? (
                    <div className="secret-redline-box" data-testid={`secret-redline-${item.item_id}`}>
                      <div className="secret-redline-box__aliases">
                        {t('wb.secretAliases', {
                          aliases: (item.secret_aliases ?? []).join(', ') || item.summary,
                        })}
                      </div>
                      <div className="secret-redline-box__notice">{t('wb.secretCardNotice')}</div>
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

      {/* Active ACP & PTY Sessions */}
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
              const title = session.info?.title || session.directory.split('/').pop() || session.id;
              const isRemote = Boolean(session.projectId?.startsWith('remote:'));
              const stateKey = `wb.state.${session.state}` as Parameters<typeof t>[0];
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
                      {isRemote
                        ? `SSH · ${hostLabelOfSession(session.projectId, t('common.local'))}`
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
                  <div className="meta-text mono-wrap">
                    {session.toolId} · {session.directory}
                  </div>
                </button>
              );
            })}

            {visiblePty.map((session) => {
              const title = session.directory.split('/').pop() || session.id;
              const isRemote = Boolean(session.projectId?.startsWith('remote:'));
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
                      {isRemote
                        ? `SSH · ${hostLabelOfSession(session.projectId, t('common.local'))}`
                        : t('common.local')}
                    </span>
                    <span className={`pill ${session.running ? 'pill--ok' : 'pill--neutral'}`}>
                      {session.running ? t('wb.state.running') : t('wb.state.exited')}
                    </span>
                  </div>
                  <div className="card__title">{title}</div>
                  <div className="meta-text mono-wrap">
                    {session.toolId} · {session.directory}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Unattached SSH Remote Sessions (R3 / ADR-4) */}
      {visibleUnattached.length > 0 && (
        <section className="section" data-testid="unattached-ssh-section">
          <div className="section__header">
            <h2 className="section__title">{t('wb.unattachedTitle')}</h2>
          </div>
          <div className="card-list">
            {visibleUnattached.map((entry) => (
              <div
                key={entry.remoteSessionId}
                className="card"
                data-testid={`unattached-ssh-${entry.remoteSessionId}`}
              >
                <div className="card__top">
                  <span className="pill pill--neutral">SSH · {entry.targetId}</span>
                  <span className="pill pill--accent">
                    {entry.interaction === 'acp' ? t('wb.kind.acp') : t('wb.kind.pty')}
                  </span>
                </div>
                <div className="card__title">{entry.toolId}</div>
                <div className="meta-text mono-wrap">{entry.directory}</div>
                <div className="card__footer">
                  <span className="meta-text mono-wrap">{entry.remoteSessionId}</span>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    disabled={!capabilities.canAttachRemoteSession || attachingId === entry.remoteSessionId}
                    onClick={() => onAttachRemote(entry)}
                    data-testid={`attach-ssh-btn-${entry.remoteSessionId}`}
                  >
                    {attachingId === entry.remoteSessionId ? t('wb.attaching') : t('wb.attachBtn')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { canRedeemSameOriginShortCode } from '../lib/mobileClient';
import { normalizeRouteOutcome } from '../models/companionModels';
import type {
  ConnectionStatus,
  DeviceIdentitySummary,
  HostProfileSummary,
} from '../types/companion';
import { IconLock } from './Icons';
import { MobileSheet } from './MobileSheet';
import { useMobileTheme } from './MobileThemeProvider';

type HostsViewProps = {
  identity: DeviceIdentitySummary | null;
  hosts: HostProfileSummary[];
  activeHostId: string | null;
  connectionStatus: ConnectionStatus;
  onSelectHost: (hostId: string) => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onRemoveHost: (hostId: string) => void;
  onOpenPair: () => void;
  onUpdateDeviceName: (name: string) => Promise<void>;
};

export function HostsView({
  identity,
  hosts,
  activeHostId,
  connectionStatus,
  onSelectHost,
  onConnect,
  onDisconnect,
  onRemoveHost,
  onOpenPair,
  onUpdateDeviceName,
}: HostsViewProps) {
  const { t, locale, setLocale, formatTimestamp } = useMobileI18n();
  const { themePreference, setThemePreference } = useMobileTheme();
  const [deviceNameDraft, setDeviceNameDraft] = useState(identity?.deviceName ?? '');
  const [savingName, setSavingName] = useState(false);
  const [confirmRemoveHost, setConfirmRemoveHost] = useState<HostProfileSummary | null>(null);
  const [expandedDiag, setExpandedDiag] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setDeviceNameDraft(identity?.deviceName ?? '');
  }, [identity?.deviceName]);

  const handleSaveName = async () => {
    const trimmed = deviceNameDraft.trim();
    if (!trimmed) return;
    setSavingName(true);
    try {
      await onUpdateDeviceName(trimmed);
    } finally {
      setSavingName(false);
    }
  };

  const toggleDiag = (hostId: string) => {
    setExpandedDiag((prev) => ({ ...prev, [hostId]: !prev[hostId] }));
  };

  return (
    <div className="view-stack" data-testid="hosts-view">
      <section className="section">
        <div className="section__header">
          <h2 className="section__title">{t('hosts.title')}</h2>
          <button
            type="button"
            className="btn btn--sm btn--primary"
            onClick={onOpenPair}
            data-testid="hosts-pair-new-btn"
          >
            + {t('hosts.pairNew')}
          </button>
        </div>

        {hosts.length === 0 ? (
          <div className="card card--muted">
            {canRedeemSameOriginShortCode() ? t('wb.noHostDesc') : t('wb.noHostDescNative')}
          </div>
        ) : (
          <div className="card-list">
            {hosts.map((host) => {
              const isActive = host.hostId === activeHostId;
              const isConnected = isActive && connectionStatus.state === 'connected';
              const diagOpen = Boolean(expandedDiag[host.hostId]);
              const activeTransportLabel =
                isActive && isConnected && connectionStatus.activeTransport
                  ? t(`transport.${connectionStatus.activeTransport}` as Parameters<typeof t>[0])
                  : host.lastTransport
                    ? t(`transport.${host.lastTransport}` as Parameters<typeof t>[0])
                    : t('transport.offline');

              return (
                <div
                  key={host.hostId}
                  className={`card ${isActive ? 'card--selected' : ''}`}
                  data-testid={`host-card-${host.hostId}`}
                >
                  <div className="session-card__meta-row">
                    <div className="host-card__identity">
                      <span
                        className={`status-dot status-dot--${
                          isConnected ? 'ok' : isActive ? 'warn' : 'muted'
                        }`}
                      />
                      <span className="card__title">{host.hostName}</span>
                    </div>
                    <div className="host-card__badges">
                      {isActive && <span className="kind-tag kind-tag--acp">{t('hosts.activeBadge')}</span>}
                      <span className="meta-text">
                        {host.permission === 'control' ? t('perm.control') : t('perm.readonly')}
                      </span>
                    </div>
                  </div>

                  <div className="meta-text">
                    {activeTransportLabel} ·{' '}
                    {formatTimestamp(host.lastConnectedAt ?? host.pairedAt)}
                  </div>

                  {/* Collapsible Connection Details & Diagnostics (R5, ADR-5) */}
                  <div className="host-diag">
                    <button
                      type="button"
                      className="host-diag__toggle"
                      aria-expanded={diagOpen}
                      onClick={() => toggleDiag(host.hostId)}
                      data-testid={`host-diag-toggle-${host.hostId}`}
                    >
                      <span>{t('hosts.diagnosticsTitle')}</span>
                      <span>{diagOpen ? '▾' : '▸'}</span>
                    </button>

                    {diagOpen && (
                      <div
                        className="host-diag__body"
                        data-testid={`host-diag-body-${host.hostId}`}
                      >
                        <div className="kv-line mono-wrap">
                          {t('hosts.fingerprint')}: {host.hostFingerprint}
                        </div>

                        {host.endpoints.length > 0 && (
                          <div className="route-list">
                            <div className="card__label">{t('hosts.routesTitle')}</div>
                            {host.endpoints.map((ep, idx) => (
                              <div key={`${ep.kind}-${idx}`} className="route-row">
                                <span className="pill pill--neutral">{ep.kind.toUpperCase()}</span>
                                <span className="meta-text mono-wrap">{ep.url}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        {isActive && connectionStatus.routeAttempts.length > 0 && (
                          <div className="route-list">
                            <div className="card__label">{t('hosts.attemptsTitle')}</div>
                            {connectionStatus.routeAttempts.map((attempt, idx) => {
                              const outcomeKey = normalizeRouteOutcome(attempt.outcome);
                              return (
                                <div key={idx} className="route-row">
                                  <span
                                    className={`pill ${
                                      outcomeKey === 'connected'
                                        ? 'pill--ok'
                                        : outcomeKey === 'host_offline'
                                          ? 'pill--danger'
                                          : 'pill--warning'
                                    }`}
                                  >
                                    {attempt.kind.toUpperCase()} ·{' '}
                                    {t(`hosts.routeOutcome.${outcomeKey}`)}
                                  </span>
                                  {attempt.detail && (
                                    <span className="meta-text">{attempt.detail}</span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="action-row">
                    {!isActive ? (
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        onClick={() => onSelectHost(host.hostId)}
                        data-testid={`switch-host-btn-${host.hostId}`}
                      >
                        {t('hosts.switchBtn')}
                      </button>
                    ) : isConnected ? (
                      <button
                        type="button"
                        className="btn btn--sm btn--secondary"
                        onClick={onDisconnect}
                      >
                        {t('hosts.disconnectBtn')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        onClick={onConnect}
                      >
                        {t('hosts.connectBtn')}
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn--sm btn--danger-outline"
                      onClick={() => setConfirmRemoveHost(host)}
                      data-testid={`remove-host-btn-${host.hostId}`}
                    >
                      {t('hosts.removeBtn')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Device Identity, Theme & Language */}
      <section className="section">
        <div className="section__header">
          <h2 className="section__title">{t('hosts.deviceTitle')}</h2>
        </div>
        <div className="card settings-group">
          {identity && (
            <>
              <div className="settings-row settings-row--stacked">
                <span className="field__label">{t('hosts.deviceName')}</span>
                <div className="inline-input-row">
                  <input
                    type="text"
                    className="field__input"
                    value={deviceNameDraft}
                    onChange={(e) => setDeviceNameDraft(e.target.value)}
                    aria-label={t('hosts.deviceName')}
                    data-testid="hosts-device-name-input"
                  />
                  <button
                    type="button"
                    className="btn btn--sm btn--secondary"
                    disabled={savingName || !deviceNameDraft.trim()}
                    onClick={() => void handleSaveName()}
                    data-testid="hosts-device-name-save"
                  >
                    {t('common.save')}
                  </button>
                </div>
              </div>
              <div className="settings-row settings-row--stacked">
                <span className="field__label">{t('hosts.fingerprint')}</span>
                <div className="kv-line mono-wrap">{identity.fingerprint}</div>
              </div>
            </>
          )}

          <div className="settings-row">
            <span className="settings-row__label">{t('common.theme')}</span>
            <div className="segmented segmented--inline" data-testid="theme-selector">
              <button
                type="button"
                className={`segmented__btn ${themePreference === 'system' ? 'is-active' : ''}`}
                onClick={() => setThemePreference('system')}
                data-testid="theme-system-btn"
              >
                {t('theme.system')}
              </button>
              <button
                type="button"
                className={`segmented__btn ${themePreference === 'light' ? 'is-active' : ''}`}
                onClick={() => setThemePreference('light')}
                data-testid="theme-light-btn"
              >
                {t('theme.light')}
              </button>
              <button
                type="button"
                className={`segmented__btn ${themePreference === 'dark' ? 'is-active' : ''}`}
                onClick={() => setThemePreference('dark')}
                data-testid="theme-dark-btn"
              >
                {t('theme.dark')}
              </button>
            </div>
          </div>

          <div className="settings-row">
            <span className="settings-row__label">{t('common.language')}</span>
            <div className="segmented segmented--inline">
              <button
                type="button"
                className={`segmented__btn ${locale === 'zh' ? 'is-active' : ''}`}
                onClick={() => setLocale('zh')}
                data-testid="lang-zh-btn"
              >
                中文
              </button>
              <button
                type="button"
                className={`segmented__btn ${locale === 'en' ? 'is-active' : ''}`}
                onClick={() => setLocale('en')}
                data-testid="lang-en-btn"
              >
                English
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Security Boundary Summary */}
      <section className="section">
        <div className="card card--subtle">
          <div className="card__label card__label--icon">
            <IconLock size={13} /> {t('hosts.securityTitle')}
          </div>
          <p className="meta-text" style={{ margin: 0 }}>
            {t('hosts.securityBody')}
          </p>
        </div>
      </section>

      <MobileSheet
        open={Boolean(confirmRemoveHost)}
        onClose={() => setConfirmRemoveHost(null)}
        role="alertdialog"
      >
        <div className="sheet__header">
          <h3 className="sheet__title">{t('hosts.removeBtn')}</h3>
        </div>
        <div className="sheet__body">
          <p className="body-text">
            {confirmRemoveHost
              ? t('hosts.removeConfirm', { name: confirmRemoveHost.hostName })
              : ''}
          </p>
        </div>
        <div className="sheet__footer">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => setConfirmRemoveHost(null)}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => {
              if (!confirmRemoveHost) return;
              const id = confirmRemoveHost.hostId;
              setConfirmRemoveHost(null);
              onRemoveHost(id);
            }}
          >
            {t('common.confirm')}
          </button>
        </div>
      </MobileSheet>
    </div>
  );
}

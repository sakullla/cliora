import { useEffect, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import type {
  ConnectionStatus,
  DeviceIdentitySummary,
  HostProfileSummary,
} from '../types/companion';
import { IconLock } from './Icons';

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
  const [deviceNameDraft, setDeviceNameDraft] = useState(identity?.deviceName ?? '');
  const [savingName, setSavingName] = useState(false);
  const [confirmRemoveHost, setConfirmRemoveHost] = useState<HostProfileSummary | null>(null);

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
          <div className="card card--muted">{t('wb.noHostDesc')}</div>
        ) : (
          <div className="card-list">
            {hosts.map((host) => {
              const isActive = host.hostId === activeHostId;
              const isConnected = isActive && connectionStatus.state === 'connected';
              return (
                <div
                  key={host.hostId}
                  className={`card ${isActive ? 'card--selected' : ''}`}
                  data-testid={`host-card-${host.hostId}`}
                >
                  <div className="card__top">
                    <span className="card__title">{host.hostName}</span>
                    {isActive && <span className="pill pill--accent">{t('hosts.activeBadge')}</span>}
                    <span
                      className={`pill ${
                        host.permission === 'control' ? 'pill--ok' : 'pill--neutral'
                      }`}
                    >
                      {host.permission === 'control' ? t('perm.control') : t('perm.readonly')}
                    </span>
                  </div>

                  <div className="meta-text mono-wrap">{host.hostFingerprint}</div>
                  <div className="meta-text">
                    {host.lastTransport
                      ? t(`transport.${host.lastTransport}` as Parameters<typeof t>[0])
                      : t('transport.offline')}{' '}
                    · {formatTimestamp(host.lastConnectedAt ?? host.pairedAt)}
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
                      {connectionStatus.routeAttempts.map((attempt, idx) => (
                        <div key={idx} className="route-row">
                          <span
                            className={`pill ${
                              attempt.outcome === 'connected'
                                ? 'pill--ok'
                                : attempt.outcome === 'host_offline'
                                  ? 'pill--danger'
                                  : 'pill--warning'
                            }`}
                          >
                            {attempt.kind.toUpperCase()} · {attempt.outcome}
                          </span>
                          {attempt.detail && <span className="meta-text">{attempt.detail}</span>}
                        </div>
                      ))}
                    </div>
                  )}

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

      {/* Device Identity & Language */}
      <section className="section">
        <div className="card">
          <div className="card__label">{t('hosts.deviceTitle')}</div>
          {identity && (
            <>
              <div className="kv-line mono-wrap">
                {t('hosts.fingerprint')}: {identity.fingerprint}
              </div>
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
                  onClick={handleSaveName}
                  data-testid="hosts-device-name-save"
                >
                  {t('common.save')}
                </button>
              </div>
            </>
          )}

          <div className="kv-split" style={{ marginTop: 12 }}>
            <span>{t('common.language')}</span>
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
          <p className="meta-text">{t('hosts.securityBody')}</p>
        </div>
      </section>

      {confirmRemoveHost && (
        <div className="sheet-backdrop" role="alertdialog" aria-modal="true">
          <div className="sheet">
            <div className="sheet__header">
              <h3 className="sheet__title">{t('hosts.removeBtn')}</h3>
            </div>
            <div className="sheet__body">
              <p className="body-text">
                {t('hosts.removeConfirm', { name: confirmRemoveHost.hostName })}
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
                  const id = confirmRemoveHost.hostId;
                  setConfirmRemoveHost(null);
                  onRemoveHost(id);
                }}
              >
                {t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

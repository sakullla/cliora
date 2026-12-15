import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button, Segmented } from '../../components/ui';
import { native } from '../../lib/native';
import type { DevicePlatform, IssuedPairingTicket, TransportKind } from '../../types/mobileRemote';
import { CLIORA_RELEASES_URL, copyTextSafe, formatCountdown, isDirectDesktopWebUrl } from './mobileRemoteHelpers';
import styles from './MobilePairingPanel.module.css';

export type PairingTrack = 'web' | 'app';

export type PairedEventSummary = {
  deviceName: string;
  platform: DevicePlatform | null;
};

export function MobilePairingPanel({
  ticket,
  loading,
  error,
  webBundleEmbedded,
  pairedDevice,
  showEndpoints = true,
  onRegenerate,
  onManageDevices,
  onClearPairedNotice,
}: {
  ticket: IssuedPairingTicket | null;
  loading: boolean;
  error: string;
  webBundleEmbedded?: boolean;
  pairedDevice?: PairedEventSummary | null;
  showEndpoints?: boolean;
  onRegenerate: () => void;
  onManageDevices?: () => void;
  onClearPairedNotice?: () => void;
}) {
  const { t } = useTranslation();
  const [track, setTrack] = useState<PairingTrack>('web');
  const [copiedTarget, setCopiedTarget] = useState<'web' | 'app' | 'short' | null>(null);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    setCopiedTarget(null);
  }, [ticket?.ticketId, track]);

  useEffect(() => {
    if (!ticket) return;
    setNowSecs(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(() => {
      setNowSecs(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [ticket]);

  const platformLabel = (platform: DevicePlatform | null | undefined): string => {
    switch (platform) {
      case 'web': return t('settings.mobileRemote.platformWeb');
      case 'ios': return t('settings.mobileRemote.platformIos');
      case 'android': return t('settings.mobileRemote.platformAndroid');
      case 'desktop': return t('settings.mobileRemote.platformDesktop');
      default: return t('settings.mobileRemote.platformUnknown');
    }
  };

  const transportLabel = (transport: TransportKind): string => {
    switch (transport) {
      case 'lan': return t('settings.mobileRemote.transportLan');
      case 'tailscale': return t('settings.mobileRemote.transportTailscale');
      case 'tunnel': return t('settings.mobileRemote.transportTunnel');
      case 'relay': return t('settings.mobileRemote.transportRelay');
    }
  };

  const remainingSecs = ticket ? ticket.expiresAt - nowSecs : 0;
  const expired = Boolean(ticket && remainingSecs <= 0);
  const hasWebUrl = Boolean(ticket?.webUrl);
  const showShortCode = track === 'web' && isDirectDesktopWebUrl(ticket) && Boolean(ticket?.shortCode);
  const activeQrSvg = track === 'web'
    ? (ticket?.webQrSvg || ticket?.qrSvg || '')
    : (ticket?.qrSvg || '');
  const qrSrc = activeQrSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(activeQrSvg)}`
    : '';

  const copyValue = async (target: 'web' | 'app' | 'short', value: string) => {
    if (!value) return;
    const ok = await copyTextSafe(value);
    if (ok) setCopiedTarget(target);
  };

  return (
    <div className={styles.root} data-mobile-pair-panel="">
      {pairedDevice && (
        <div className={styles.successCard} role="status" data-mobile-pair-success="">
          <div className={styles.successCopy}>
            <strong>
              <Icon name="check" size={16} />
              {t('settings.mobileRemote.pairSuccessTitle', { name: pairedDevice.deviceName })}
            </strong>
            <p>
              {t('settings.mobileRemote.pairSuccessDetail', {
                platform: platformLabel(pairedDevice.platform),
              })}
            </p>
          </div>
          <div className={styles.actions}>
            {onManageDevices && (
              <Button variant="primary" size="sm" onClick={onManageDevices}>
                {t('settings.mobileRemote.pairSuccessManage')}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                onClearPairedNotice?.();
                onRegenerate();
              }}
            >
              {t('settings.mobileRemote.pairSuccessContinue')}
            </Button>
          </div>
        </div>
      )}

      {error && (
        <StatusBanner
          tone="error"
          action={<Button variant="secondary" size="sm" onClick={onRegenerate}>{t('settings.mobileRemote.retry')}</Button>}
        >
          {error}
        </StatusBanner>
      )}

      <div className={styles.modeBar}>
        <Segmented<PairingTrack>
          size="sm"
          label={t('settings.mobileRemote.pairViewTitle')}
          value={track}
          onChange={setTrack}
          options={[
            { value: 'web', label: t('settings.mobileRemote.pairTabWeb') },
            { value: 'app', label: t('settings.mobileRemote.pairTabApp') },
          ]}
        />
        {ticket && (
          <Badge tone={expired ? 'danger' : 'info'} dot>
            {expired
              ? t('settings.mobileRemote.pairExpired')
              : t('settings.mobileRemote.pairExpiresIn', { time: formatCountdown(remainingSecs) })}
          </Badge>
        )}
      </div>

      {track === 'web' && webBundleEmbedded === false && (
        <StatusBanner tone="warning">
          {t('settings.mobileRemote.pairWebFallbackNotice')}
        </StatusBanner>
      )}

      {loading && !ticket ? (
        <div className={styles.loadingBox} role="status">
          <strong>{t('settings.mobileRemote.pairLoading')}</strong>
        </div>
      ) : ticket ? (
        <>
          <div className={styles.pairCard}>
            <div className={styles.qrColumn}>
              <div className={styles.qrFrame}>
                <img
                  className={styles.qrImage}
                  src={qrSrc}
                  alt={t('settings.mobileRemote.pairQrAlt')}
                  width={204}
                  height={204}
                  data-mobile-pair-qr=""
                />
              </div>
              {showShortCode && ticket.shortCode && (
                <div className={styles.shortCodePill} title={t('settings.mobileRemote.pairShortCodeHint')}>
                  <span>{t('settings.mobileRemote.pairShortCodeLabel')}</span>
                  <code data-mobile-pair-short-code="">{ticket.shortCode}</code>
                </div>
              )}
            </div>

            <div className={styles.details}>
              <div className={styles.titleRow}>
                <strong>{ticket.hostName}</strong>
                {ticket.targetSessionId && (
                  <Badge tone="info">
                    {ticket.targetSessionKind === 'pty'
                      ? t('settings.mobileRemote.handoffTargetPty')
                      : t('settings.mobileRemote.handoffTargetAcp')}
                  </Badge>
                )}
              </div>

              <p className={styles.hint}>
                {track === 'web'
                  ? t('settings.mobileRemote.pairWebHint')
                  : t('settings.mobileRemote.pairViewHint')}
              </p>

              {track === 'web' ? (
                <div className={styles.codeBox}>
                  <span className={styles.codeLabel}>{t('settings.mobileRemote.pairWebUrlLabel')}</span>
                  <code className={styles.codeText} data-mobile-pair-web-url="">
                    {hasWebUrl ? ticket.webUrl : ticket.uri}
                  </code>
                  <div className={styles.actions}>
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Icon name={copiedTarget === 'web' ? 'check' : 'copy'} size={14} />}
                      onClick={() => void copyValue('web', hasWebUrl ? ticket.webUrl : ticket.uri)}
                    >
                      {copiedTarget === 'web'
                        ? t('settings.mobileRemote.pairCopied')
                        : t('settings.mobileRemote.pairWebCopyButton')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={loading}
                      icon={<Icon name="refresh" size={14} />}
                      onClick={onRegenerate}
                    >
                      {t('settings.mobileRemote.pairRegenerateButton')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className={styles.codeBox}>
                  <span className={styles.codeLabel}>{t('settings.mobileRemote.pairTextCodeLabel')}</span>
                  <code className={styles.codeText} data-mobile-pair-uri="">{ticket.uri}</code>
                  <div className={styles.actions}>
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Icon name={copiedTarget === 'app' ? 'check' : 'copy'} size={14} />}
                      onClick={() => void copyValue('app', ticket.uri)}
                    >
                      {copiedTarget === 'app'
                        ? t('settings.mobileRemote.pairCopied')
                        : t('settings.mobileRemote.pairCopyButton')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={loading}
                      icon={<Icon name="refresh" size={14} />}
                      onClick={onRegenerate}
                    >
                      {t('settings.mobileRemote.pairRegenerateButton')}
                    </Button>
                  </div>
                </div>
              )}

              <div className={styles.metaBar}>
                <span>{t('settings.mobileRemote.hostFingerprintLabel')}:</span>
                <code>{ticket.hostFingerprint}</code>
              </div>

              <p className={styles.hint}>{t('settings.mobileRemote.pairOneTimeNotice')}</p>
            </div>
          </div>

          {track === 'app' && (
            <div className={styles.guideCard} data-companion-install-guide="">
              <strong>{t('settings.mobileRemote.pairCompanionGuideTitle')}</strong>
              <p>{t('settings.mobileRemote.pairCompanionGuideBody')}</p>
              <div className={styles.actions}>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Icon name="arrowUpRight" size={14} />}
                  onClick={() => {
                    void native.openExternalUrl(CLIORA_RELEASES_URL).catch(() => {});
                  }}
                >
                  {t('settings.mobileRemote.pairCompanionDownloadButton')}
                </Button>
              </div>
            </div>
          )}

          {showEndpoints && ticket.endpoints.length > 0 && (
            <div className={styles.endpointCard}>
              <span className={styles.codeLabel}>{t('settings.mobileRemote.pairEndpointsTitle')}</span>
              <ul className={styles.endpointList}>
                {ticket.endpoints.map((ep, idx) => (
                  <li key={`${ep.kind}-${ep.url}-${idx}`} className={styles.endpointRow}>
                    <Badge tone={ep.kind === 'lan' || ep.kind === 'tailscale' ? 'success' : 'info'}>
                      {transportLabel(ep.kind)}
                    </Badge>
                    <code>{ep.url}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

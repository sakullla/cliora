import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { SkeletonRows } from '../../components/Skeleton';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button, Segmented } from '../../components/ui';
import { mobileRemote, native } from '../../lib/native';
import type { DevicePlatform, IssuedPairingTicket, MobileDiagnosticStage, TransportKind } from '../../types/mobileRemote';
import { CLIORA_RELEASES_URL, copyTextSafe, formatCountdown, isDirectDesktopWebUrl, mobilePairingEndpoints, mobilePairingOrigin, parseHttpOrigin, resolveDiagnosticCodeKey } from './mobileRemoteHelpers';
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
  quickUrl,
  targeted = false,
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
  quickUrl?: string | null;
  targeted?: boolean;
  pairedDevice?: PairedEventSummary | null;
  showEndpoints?: boolean;
  onRegenerate: () => void;
  onManageDevices?: () => void;
  onClearPairedNotice?: () => void;
}) {
  const { t } = useTranslation();
  const [track, setTrack] = useState<PairingTrack>('web');
  const [copiedTarget, setCopiedTarget] = useState<'web' | 'app' | 'short' | null>(null);
  const [feedback, setFeedback] = useState<'copy' | 'open' | null>(null);
  const copyRequest = useRef(0);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    if (!ticket || pairedDevice) return;
    setNowSecs(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(() => {
      setNowSecs(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [ticket, pairedDevice]);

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
  const [external, setExternal] = useState(false);
  const [revision, setRevision] = useState(0);
  const [probe, setProbe] = useState<{ key: string; code: string } | null>(null);
  const routes = mobilePairingEndpoints(ticket?.endpoints ?? []);
  const relayOrigin = ticket?.relayWebUrl && mobilePairingOrigin(ticket.relayWebUrl);
  const relayAvailable = Boolean(ticket?.relayWebQrSvg && relayOrigin
    && routes.some((ep) => ep.kind === 'relay' && parseHttpOrigin(ep.url) === relayOrigin));
  const useRelay = external && relayAvailable;
  const url = (useRelay ? ticket?.relayWebUrl : ticket?.webUrl) ?? '';
  const origin = mobilePairingOrigin(url);
  const endpoint = routes.find((ep) => origin && parseHttpOrigin(ep.url) === origin);
  const anyRoute = routes.length > 0;
  const stage: MobileDiagnosticStage | null = endpoint?.kind === 'relay' ? 'relay_web'
    : endpoint?.kind === 'tunnel' ? (quickUrl && parseHttpOrigin(quickUrl) === origin ? 'quick_web' : 'tunnel_web')
      : null;
  const probeKey = JSON.stringify([ticket?.ticketId, origin, stage, revision]);
  useEffect(() => {
    if (!stage || track !== 'web' || !origin || expired || pairedDevice) return;
    let active = true;
    void mobileRemote.diagnose(stage).then((result) => {
      if (!active) return;
      const check = result.checks.find((item) => item.path === 'relay_web');
      const expected = url.split('#')[0].replace(/\/$/, '');
      const verified = check?.code === 'web_available' && check.status === 'ok'
        && check.url?.replace(/\/$/, '') === expected;
      const code = verified ? 'web_available'
        : check?.code && check.code !== 'web_available' ? check.code : 'web_unverified';
      setProbe({ key: probeKey, code });
    }).catch(() => { if (active) setProbe({ key: probeKey, code: 'web_unverified' }); });
    return () => { active = false; };
  }, [stage, track, origin, expired, url, probeKey, pairedDevice]);
  const probeCode = probe?.key === probeKey ? probe.code : null;
  const webProbePending = Boolean(track === 'web' && stage && origin && !expired && probeCode === null);
  const webProbeFailed = Boolean(track === 'web' && stage && probeCode !== null && probeCode !== 'web_available');
  // Keep already-reachable QR codes and URLs visible & responsive while background reachability
  // probes run (R10); only switch to the fallback card if the probe explicitly reports unavailability.
  const webBlocked = track === 'web' && (!endpoint || (stage
    ? webProbeFailed : webBundleEmbedded === false));
  const isDirectWeb = isDirectDesktopWebUrl(ticket);
  const directWebFallbackAvailable = Boolean(useRelay && ticket?.webUrl && ticket?.webQrSvg && isDirectWeb);
  const showShortCode = track === 'web' && !useRelay && isDirectWeb && Boolean(ticket?.shortCode);
  const activeQrSvg = track === 'web'
    ? (useRelay ? ticket?.relayWebQrSvg : ticket?.webQrSvg)
    : ticket?.qrSvg;
  const appCode = ticket?.appTarget || ticket?.uri || '';
  const pathHint = track === 'app'
    ? routes.find((ep) => ep.kind === 'relay' || ep.kind === 'tunnel')?.kind
      ?? routes.find((ep) => ep.kind === 'tailscale')?.kind ?? 'lan'
    : endpoint?.kind;
  const qrSrc = activeQrSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(activeQrSvg)}`
    : '';

  useEffect(() => {
    setCopiedTarget(null);
    setFeedback(null);
    return () => { ++copyRequest.current; };
  }, [ticket?.ticketId, track, useRelay, expired, pairedDevice]);

  useEffect(() => {
    if (!copiedTarget) return;
    const timer = window.setTimeout(() => setCopiedTarget(null), 2200);
    return () => window.clearTimeout(timer);
  }, [copiedTarget]);

  const available = () => {
    const now = Math.floor(Date.now() / 1000);
    setNowSecs(now);
    return ticket && !loading && !pairedDevice && now < ticket.expiresAt;
  };

  const copyValue = async (target: 'web' | 'app' | 'short', value: string) => {
    if (!value || !available()) return;
    const request = ++copyRequest.current;
    setFeedback(null);
    setCopiedTarget(null);
    const ok = await copyTextSafe(value);
    if (copyRequest.current !== request) return;
    if (ok) setCopiedTarget(target);
    else setFeedback('copy');
  };

  const openLink = async (target: string) => {
    const request = ++copyRequest.current;
    setFeedback(null);
    try {
      await native.openExternalUrl(target);
    } catch {
      if (copyRequest.current === request) setFeedback('open');
    }
  };

  if (pairedDevice) return (
    <div className={styles.root} data-mobile-pair-panel="">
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
    </div>
  );

  return (
    <div className={styles.root} data-mobile-pair-panel="">
      {error && (
        <StatusBanner
          tone="error"
          action={<Button variant="secondary" size="sm" onClick={onRegenerate}>{t('settings.mobileRemote.retry')}</Button>}
        >
          {error}
        </StatusBanner>
      )}

      {feedback && (
        <StatusBanner tone="error" onDismiss={() => setFeedback(null)}>
          {t(feedback === 'copy' ? 'settings.mobileRemote.pairCopyFailed' : 'settings.mobileRemote.pairOpenFailed')}
        </StatusBanner>
      )}
      {loading ? (
        <div className={styles.loadingBox} role="status" aria-label={t('settings.mobileRemote.pairLoading')}>
          <SkeletonRows count={2} />
          <strong>{t('settings.mobileRemote.pairLoading')}</strong>
        </div>
      ) : ticket && (expired || !anyRoute || webBlocked || !qrSrc) ? (
        <div className={styles.guideCard} role="status" data-mobile-pair-unavailable="">
          <strong>{expired ? t('settings.mobileRemote.pairExpired')
            : !anyRoute || (track === 'web' && !origin) ? t('settings.mobileRemote.handoffNoReachable')
              : !stage && webBundleEmbedded === false ? t('settings.mobileRemote.pairWebFallbackNotice')
                : t(`settings.mobileRemote.diagCode.${resolveDiagnosticCodeKey(probeCode ?? 'web_unverified')}`)}</strong>
          <div className={styles.actions}>
            {directWebFallbackAvailable && !expired && (
              <Button variant="primary" size="sm" onClick={() => setExternal(false)}>{t('settings.mobileRemote.pairDirect')}</Button>
            )}
            {anyRoute && track === 'web' && !expired && (
              <Button variant={directWebFallbackAvailable ? 'secondary' : 'primary'} size="sm" onClick={() => setTrack('app')}>{t('settings.mobileRemote.pairTabApp')}</Button>
            )}
            <Button variant="secondary" size="sm" disabled={loading}
              onClick={() => !expired && stage && track === 'web' ? setRevision((n) => n + 1) : onRegenerate()}>
              {expired || !stage ? t('settings.mobileRemote.pairRegenerateButton') : t('settings.mobileRemote.retry')}
            </Button>
          </div>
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
            </div>

            <div className={styles.details}>
              <div className={styles.headerRow}>
                {appCode && ticket.qrSvg && Boolean(endpoint || ticket.webUrl) && (
                  <Segmented<PairingTrack>
                    size="sm"
                    label={t('settings.mobileRemote.pairMethod')}
                    value={track}
                    onChange={setTrack}
                    options={[
                      { value: 'web', label: t('settings.mobileRemote.pairCamera') },
                      { value: 'app', label: t('settings.mobileRemote.pairApp') },
                    ]}
                  />
                )}
                <span className={styles.timer} data-urgent={remainingSecs <= 30 || undefined}>
                  {t('settings.mobileRemote.pairTime', { time: formatCountdown(remainingSecs) })}
                </span>
              </div>
              <div className={styles.titleRow}>
                <strong>{ticket.hostName}</strong>
                {ticket.targetSessionId && (
                  <Badge tone="info">
                    {ticket.targetSessionKind === 'pty'
                      ? t('settings.mobileRemote.handoffTargetPty')
                      : t('settings.mobileRemote.handoffTargetAcp')}
                  </Badge>
                )}
                {webProbePending && (
                  <Badge tone="info" dot data-mobile-pair-probing="">
                    {t('settings.mobileRemote.verifyingWeb')}
                  </Badge>
                )}
              </div>
              <p className={styles.hint}>
                {track === 'web'
                  ? (useRelay || !isDirectWeb
                    ? t('settings.mobileRemote.pairSmartRelayHint')
                    : t('settings.mobileRemote.pairSmartHint'))
                  : t('settings.mobileRemote.pairViewHint')}
              </p>

              {targeted && (!ticket.targetSessionId || (track === 'app' && !ticket.appTarget)) && (
                <StatusBanner tone="warning">{t('settings.mobileRemote.pairLegacy')}</StatusBanner>
              )}

              {track === 'web' ? (
                <div className={styles.primaryActions}>
                  <div className={styles.fieldGroup}>
                    <span className={styles.fieldLabel}>{t('settings.mobileRemote.pairSmartLinkLabel')}</span>
                    <div className={styles.linkRow}>
                      <a
                        className={styles.linkText}
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        title={t('settings.mobileRemote.pairOpen')}
                        data-mobile-pair-web-url=""
                        onClick={(event) => {
                          event.preventDefault();
                          if (available()) void openLink(url);
                        }}
                      >
                        {origin}
                      </a>
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<Icon name={copiedTarget === 'web' ? 'check' : 'copy'} size={14} />}
                        onClick={() => void copyValue('web', url)}
                      >
                        {copiedTarget === 'web'
                          ? t('settings.mobileRemote.pairCopied')
                          : t('settings.mobileRemote.pairSmartCopyLink')}
                      </Button>
                    </div>
                  </div>

                  {showShortCode && ticket.shortCode && (
                    <div className={styles.shortCodeRow} title={t('settings.mobileRemote.pairShortCodeHint')}>
                      <span className={styles.fieldLabel}>{t('settings.mobileRemote.pairSmartShortCodeLabel')}</span>
                      <div className={styles.shortCodeActions}>
                        <code className={styles.shortCodeValue} data-mobile-pair-short-code="">
                          {ticket.shortCode}
                        </code>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Icon name={copiedTarget === 'short' ? 'check' : 'copy'} size={14} />}
                          onClick={() => void copyValue('short', ticket.shortCode)}
                        >
                          {copiedTarget === 'short'
                            ? t('settings.mobileRemote.pairCopied')
                            : t('settings.mobileRemote.pairSmartCopyShortCode')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className={styles.fieldGroup}>
                  <details className={styles.inlineDisclosure}>
                    <summary>{t('settings.mobileRemote.pairShowCode')}</summary>
                    <code className={styles.codeText} data-mobile-pair-uri="">{appCode}</code>
                  </details>
                  {ticket.appTarget && (
                    <details className={styles.inlineDisclosure}>
                      <summary>{t('settings.mobileRemote.pairLegacy')}</summary>
                      <code className={styles.codeText}>{ticket.uri}</code>
                    </details>
                  )}
                  <div className={styles.actions}>
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Icon name={copiedTarget === 'app' ? 'check' : 'copy'} size={14} />}
                      onClick={() => void copyValue('app', appCode)}
                    >
                      {copiedTarget === 'app'
                        ? t('settings.mobileRemote.pairCopied')
                        : t('settings.mobileRemote.pairCopyButton')}
                    </Button>
                  </div>
                </div>
              )}

              <div className={styles.cardFooter}>
                <span className={styles.footnote}>{t('settings.mobileRemote.pairSafety')}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={loading}
                  icon={<Icon name="refresh" size={14} />}
                  onClick={onRegenerate}
                >
                  {t('settings.mobileRemote.pairRegenerateButton')}
                </Button>
              </div>
            </div>
          </div>

          <details className={styles.advanced} data-mobile-pair-advanced="">
            <summary className={styles.advancedSummary}>
              {t('settings.mobileRemote.pairAdvancedSummary')}
            </summary>
            <div className={styles.advancedBody}>
              <p className={styles.hint} data-mobile-pair-route={pathHint}>
                {pathHint === 'lan' ? t('settings.mobileRemote.pairLan')
                  : pathHint === 'tailscale' ? t('settings.mobileRemote.pairPrivate') : t('settings.mobileRemote.pairExternal')}
              </p>

              {track === 'web' && relayAvailable && (
                <div className={styles.advancedRow}>
                  <span className={styles.fieldLabel}>{t('settings.mobileRemote.pairAdvancedRouteLabel')}</span>
                  <Segmented<'direct' | 'relay'>
                    size="sm"
                    label={t('settings.mobileRemote.handoffReachableLabel')}
                    value={useRelay ? 'relay' : 'direct'}
                    onChange={(choice) => setExternal(choice === 'relay')}
                    options={[
                      { value: 'direct', label: t('settings.mobileRemote.pairDirect') },
                      { value: 'relay', label: t('settings.mobileRemote.transportRelay') },
                    ]}
                  />
                </div>
              )}

              <div className={styles.guideCard} data-companion-install-guide="">
                <div className={styles.advancedRow}>
                  <strong>{t('settings.mobileRemote.pairCompanionGuideTitle')}</strong>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Icon name="arrowUpRight" size={14} />}
                    onClick={() => {
                      void openLink(CLIORA_RELEASES_URL);
                    }}
                  >
                    {t('settings.mobileRemote.pairCompanionDownloadButton')}
                  </Button>
                </div>
                <p>{t('settings.mobileRemote.pairCompanionGuideBody')}</p>
              </div>

              <div className={styles.metaBar}>
                <span>{t('settings.mobileRemote.hostFingerprintLabel')}</span>
                <code>{ticket.hostFingerprint}</code>
              </div>

              {showEndpoints && routes.length > 0 && (
                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>{t('settings.mobileRemote.pairEndpointsTitle')}</span>
                  <ul className={styles.endpointList}>
                    {routes.map((ep, idx) => (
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
            </div>
          </details>
        </>
      ) : !error ? (
        <EmptyState
          icon="smartphone"
          title={t('settings.mobileRemote.pairEmptyTitle')}
          detail={t('settings.mobileRemote.pairEmptyDetail')}
          action={<Button variant="primary" size="sm" icon={<Icon name="refresh" size={14} />} onClick={onRegenerate}>{t('settings.mobileRemote.pairRegenerateButton')}</Button>}
        />
      ) : null}
    </div>
  );
}

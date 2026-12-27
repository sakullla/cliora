import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '../../components/EmptyState';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button } from '../../components/ui';
import { mobileRemote, nativeAvailable, onMobileRemoteChanged } from '../../lib/native';
import type { IssuedPairingTicket, MobileRemoteStatus, TransportKind } from '../../types/mobileRemote';
import { MobilePairingPanel, type PairedEventSummary } from './MobilePairingPanel';
import { mobileNetworkRoutes, readMobileRemoteError, shouldAutoCloseHandoff, type MobileHandoffTarget } from './mobileRemoteHelpers';
import styles from './MobileHandoffDialog.module.css';

export { shouldAutoCloseHandoff };

export function MobileHandoffDialog(props: Parameters<typeof HandoffSession>[0]) {
  // Discard outstanding status/ticket responses as soon as a different session is selected.
  const key = JSON.stringify([props.open, props.target?.sessionId, props.target?.kind]);
  return <HandoffSession key={key} {...props} />;
}

function HandoffSession({
  open,
  target = null,
  status: initialStatus,
  onStatusChange,
  onRestartingChange,
  onClose,
  onOpenSettings,
}: {
  open: boolean;
  target?: MobileHandoffTarget | null;
  status: MobileRemoteStatus | null;
  onStatusChange?: (status: MobileRemoteStatus) => void;
  onRestartingChange?: (restarting: boolean) => void;
  onClose: () => void;
  onOpenSettings: (anchor?: string) => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<MobileRemoteStatus | null>(initialStatus);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [actionError, setActionError] = useState('');
  const [ticket, setTicket] = useState<IssuedPairingTicket | null>(null);
  const [ticketLoading, setTicketLoading] = useState(false);
  const [ticketError, setTicketError] = useState('');
  const [pairedDevice, setPairedDevice] = useState<PairedEventSummary | null>(null);

  const mountedRef = useRef(true);
  const issueRequest = useRef(0);
  const restartingRef = useRef(false);
  const wasEnabledRef = useRef(Boolean(initialStatus?.config.enabled));
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (initialStatus) {
      setStatus(initialStatus);
      if (initialStatus.config.enabled) {
        wasEnabledRef.current = true;
      }
    }
  }, [initialStatus]);

  const issueForTarget = useCallback(async (nextTarget: MobileHandoffTarget | null) => {
    const request = ++issueRequest.current;
    setTicket(null);
    setTicketLoading(true);
    setTicketError('');
    try {
      const issued = await mobileRemote.issuePairingTicket(
        null,
        nextTarget?.sessionId ?? null,
        nextTarget?.kind ?? null,
      );
      if (!mountedRef.current || request !== issueRequest.current) return;
      if (issued.targetSessionId && (issued.targetSessionId !== nextTarget?.sessionId
        || issued.targetSessionKind !== nextTarget.kind)) {
        setTicketError(t('settings.mobileRemote.targetMismatch'));
        return;
      }
      setTicket(issued);
    } catch (error) {
      if (mountedRef.current && request === issueRequest.current) {
        setTicketError(readMobileRemoteError(error, t('settings.mobileRemote.pairError')));
      }
    } finally {
      if (mountedRef.current && request === issueRequest.current) setTicketLoading(false);
    }
  }, [t]);

  const refreshStatusAndMaybeIssue = useCallback(async (shouldIssue: boolean) => {
    if (!nativeAvailable) return;
    setLoadingStatus(true);
    setActionError('');
    try {
      const fresh = await mobileRemote.status();
      if (!mountedRef.current) return;
      setStatus(fresh);
      onStatusChange?.(fresh);
      if (fresh.config.enabled) {
        wasEnabledRef.current = true;
      } else {
        if (shouldAutoCloseHandoff(wasEnabledRef.current, fresh.config.enabled)) {
          onCloseRef.current();
        }
        return;
      }
      if (shouldIssue && fresh.running && !fresh.listenError) {
        await issueForTarget(target);
      }
    } catch (error) {
      if (mountedRef.current) {
        setActionError(readMobileRemoteError(error, t('settings.mobileRemote.loadFailed')));
      }
    } finally {
      if (mountedRef.current) setLoadingStatus(false);
    }
  }, [issueForTarget, onStatusChange, t, target]);

  // Reset per-open state and issue ticket when opened
  useEffect(() => {
    if (!open || !nativeAvailable) return;
    setTicket(null);
    setTicketError('');
    setActionError('');
    setPairedDevice(null);
    void refreshStatusAndMaybeIssue(true);
  }, [open, refreshStatusAndMaybeIssue]);

  // Real-time event subscription while dialog is open (cleaned up on close/unmount)
  useEffect(() => {
    if (!open || !nativeAvailable) return;
    let active = true;
    let dispose: (() => void) | null = null;
    void onMobileRemoteChanged((event) => {
      if (!active || !mountedRef.current || restartingRef.current) return;
      if (event.kind === 'device_paired') {
        setPairedDevice({
          deviceName: event.deviceName?.trim() || event.deviceId || t('settings.mobileRemote.platformUnknown'),
          platform: event.platform ?? null,
        });
      }
      void mobileRemote.status().then((fresh) => {
        if (!active || !mountedRef.current || restartingRef.current) return;
        setStatus(fresh);
        onStatusChange?.(fresh);
        if (fresh.config.enabled) {
          wasEnabledRef.current = true;
        } else if (shouldAutoCloseHandoff(wasEnabledRef.current, fresh.config.enabled)) {
          onCloseRef.current();
        }
      }).catch(() => {});
    }).then((unlisten) => {
      if (!active) unlisten();
      else dispose = unlisten;
    }).catch(() => {});

    return () => {
      active = false;
      dispose?.();
    };
  }, [open, onStatusChange, t]);

  const handleEnableAndPair = async () => {
    setEnabling(true);
    setActionError('');
    setTicketError('');
    try {
      const next = await mobileRemote.updateConfig({ enabled: true });
      if (!mountedRef.current) return;
      if (next.config.enabled) {
        wasEnabledRef.current = true;
      }
      setStatus(next);
      onStatusChange?.(next);
      if (next.running && !next.listenError) {
        await issueForTarget(target);
      }
    } catch (error) {
      if (mountedRef.current) {
        setActionError(readMobileRemoteError(error, t('settings.mobileRemote.saveFailed')));
      }
    } finally {
      if (mountedRef.current) setEnabling(false);
    }
  };

  /** Force a full listener restart when `config.enabled` is already true with a stale `listenError`. */
  const handleRetryListener = async () => {
    setEnabling(true);
    setActionError('');
    setTicketError('');
    restartingRef.current = true;
    onRestartingChange?.(true);
    try {
      if (status?.config.enabled) {
        await mobileRemote.updateConfig({ enabled: false });
        if (!mountedRef.current) return;
      }
      const next = await mobileRemote.updateConfig({ enabled: true });
      if (!mountedRef.current) return;
      if (next.config.enabled) {
        wasEnabledRef.current = true;
      }
      setStatus(next);
      onStatusChange?.(next);
      if (next.running && !next.listenError) {
        await issueForTarget(target);
      }
    } catch (error) {
      if (mountedRef.current) {
        setActionError(readMobileRemoteError(error, t('settings.mobileRemote.saveFailed')));
      }
    } finally {
      restartingRef.current = false;
      onRestartingChange?.(false);
      if (mountedRef.current) setEnabling(false);
    }
  };

  const handleDisableService = async () => {
    setDisabling(true);
    setActionError('');
    try {
      const next = await mobileRemote.updateConfig({ enabled: false });
      if (!mountedRef.current) return;
      setStatus(next);
      setTicket(null);
      setPairedDevice(null);
      onStatusChange?.(next);
      if (!next.config.enabled) {
        onClose();
      }
    } catch (error) {
      if (mountedRef.current) {
        setActionError(readMobileRemoteError(error, t('settings.mobileRemote.saveFailed')));
      }
    } finally {
      if (mountedRef.current) setDisabling(false);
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

  const { lanEndpoints, tailscaleEndpoints, hasQuickTunnel, hasCustomTunnel, hasRelayConnected } =
    mobileNetworkRoutes(status, ticket?.endpoints);
  const hasLan = lanEndpoints.length > 0;
  const hasTailscale = tailscaleEndpoints.length > 0;
  const serviceReady = Boolean(status?.config.enabled && status?.running && !status?.listenError);

  return (
    <GuideDialog
      open={open}
      wide
      title={t('settings.mobileRemote.handoffTitle')}
      hint={t('settings.mobileRemote.handoffHint')}
      onClose={onClose}
    >
      {!nativeAvailable ? (
        <EmptyState icon="smartphone" title={t('settings.categories.nativeOnly')} />
      ) : (
        <div className={styles.body} data-mobile-handoff-dialog="">
          {target && (
            <div className={styles.targetBar} data-mobile-handoff-target={target.sessionId}>
              <div className={styles.targetCopy}>
                <Badge tone="info">
                  {target.kind === 'pty'
                    ? t('settings.mobileRemote.handoffTargetPty')
                    : t('settings.mobileRemote.handoffTargetAcp')}
                </Badge>
                <span>{t('settings.mobileRemote.handoffTargetSession')}:</span>
                <strong>{target.title || target.sessionId}</strong>
                {target.directory && <span title={target.directory} className={styles.project}>{target.directory}</span>}
              </div>
            </div>
          )}

          {actionError && (
            <StatusBanner
              tone="error"
              action={
                <Button variant="secondary" size="sm" onClick={() => void refreshStatusAndMaybeIssue(true)}>
                  {t('settings.mobileRemote.retry')}
                </Button>
              }
            >
              {actionError}
            </StatusBanner>
          )}

          {status?.listenError && (
            <StatusBanner
              tone="error"
              action={
                <div className={styles.footerActions}>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      onClose();
                      onOpenSettings('settings-mobile-security');
                    }}
                  >
                    {t('settings.mobileRemote.handoffFixPort')}
                  </Button>
                  <Button variant="secondary" size="sm" disabled={enabling} onClick={() => void handleRetryListener()}>
                    {t('settings.mobileRemote.retry')}
                  </Button>
                </div>
              }
            >
              {t('settings.mobileRemote.statusListenError', { error: status.listenError })}
            </StatusBanner>
          )}

          {!status && loadingStatus ? (
            <div className={styles.offCard} role="status">
              <strong>{t('settings.mobileRemote.loading')}</strong>
            </div>
          ) : !status?.config.enabled ? (
            <div className={styles.offCard} data-mobile-handoff-off="">
              <div className={styles.offCopy}>
                <strong>{t('settings.mobileRemote.handoffOffTitle')}</strong>
                <p>{t('settings.mobileRemote.handoffOffDetail')}</p>
              </div>
              <div className={styles.footerActions}>
                <Button
                  variant="primary"
                  disabled={enabling}
                  icon={<Icon name="smartphone" size={15} />}
                  onClick={() => void handleEnableAndPair()}
                >
                  {enabling
                    ? t('settings.mobileRemote.handoffEnabling')
                    : t('settings.mobileRemote.handoffEnableAndPair')}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    onClose();
                    onOpenSettings();
                  }}
                >
                  {t('settings.mobileRemote.handoffOpenSettings')}
                </Button>
              </div>
            </div>
          ) : serviceReady ? (
            <>
              <MobilePairingPanel
                ticket={ticket}
                quickUrl={status.quickTunnel?.publicUrl}
                targeted={Boolean(target)}
                loading={ticketLoading}
                error={ticketError}
                webBundleEmbedded={status.webBundleEmbedded}
                pairedDevice={pairedDevice}
                showEndpoints={false}
                onRegenerate={() => void issueForTarget(target)}
                onClearPairedNotice={() => setPairedDevice(null)}
                onManageDevices={() => {
                  onClose();
                  onOpenSettings('settings-mobile-devices');
                }}
              />

              <div className={styles.statusStrip}>
                <div className={styles.reachablePills} data-mobile-handoff-routes="">
                  {hasLan && <Badge tone="success" dot>{t('settings.mobileRemote.tierLanTitle')}</Badge>}
                  {hasTailscale && <Badge tone="success" dot>{t('settings.mobileRemote.transportTailscale')}</Badge>}
                  {hasQuickTunnel && <Badge tone="info" dot>{t('settings.mobileRemote.diagPath.quick_tunnel')}</Badge>}
                  {hasCustomTunnel && !hasQuickTunnel && <Badge tone="info" dot>{t('settings.mobileRemote.transportTunnel')}</Badge>}
                  {hasRelayConnected && <Badge tone="info" dot>{t('settings.mobileRemote.transportRelay')}</Badge>}
                  {!hasLan && !hasTailscale && !hasQuickTunnel && !hasCustomTunnel && !hasRelayConnected && (
                    <Badge tone="warning">{t('settings.mobileRemote.handoffNoReachable')}</Badge>
                  )}
                </div>
                <Badge tone={status.activeDeviceCount > 0 ? 'success' : 'neutral'} dot={status.activeDeviceCount > 0}>
                  {t('settings.mobileRemote.activeDevicesCount', {
                    active: status.activeDeviceCount,
                    paired: status.pairedDeviceCount,
                  })}
                </Badge>
              </div>

              {status.activeConnections.length > 0 && (
                <div className={styles.connectedCard} data-mobile-handoff-connections="">
                  <div className={styles.connectedHead}>
                    <strong>{t('settings.mobileRemote.handoffConnectedTitle')}</strong>
                    <Badge tone="success" dot>{status.activeConnections.length}</Badge>
                  </div>
                  <ul className={styles.connectedList}>
                    {status.activeConnections.map((conn) => (
                      <li key={conn.connectionId} className={styles.connectedChip}>
                        <span>{conn.deviceName}</span>
                        <Badge tone="info">{transportLabel(conn.transport)}</Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : null}

          <div className={styles.footer}>
            <Button
              variant="secondary"
              size="sm"
              icon={<Icon name="settings" size={14} />}
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
            >
              {t('settings.mobileRemote.handoffOpenSettings')}
            </Button>
            {status?.config.enabled && (
              <Button
                variant="ghost"
                size="sm"
                className={styles.dangerBtn}
                disabled={disabling}
                icon={<Icon name="ban" size={14} />}
                onClick={() => void handleDisableService()}
              >
                {t('settings.mobileRemote.handoffDisableService')}
              </Button>
            )}
          </div>
        </div>
      )}
    </GuideDialog>
  );
}

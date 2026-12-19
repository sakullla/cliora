import { useMobileI18n } from '../i18n/mobileI18n';
import {
  classifyConnectionReason,
  describeConnectionBanner,
  isLanOnlyEndpoints,
} from '../models/companionModels';
import type {
  ConnectionState,
  ConnectionStatus,
  EndpointCandidate,
  SessionEndedInfo,
} from '../types/companion';

type ConnectionBannerProps = {
  effectiveState: ConnectionState;
  status: ConnectionStatus;
  hostDisabled?: boolean;
  hostEndpoints?: EndpointCandidate[] | null;
  endedInfo?: SessionEndedInfo | null;
  onRetry: () => void;
  onEnableHost?: () => void;
  onSwitchHost: () => void;
  onOpenPair: () => void;
};

export function ConnectionBanner({
  effectiveState,
  status,
  hostDisabled = false,
  hostEndpoints,
  endedInfo,
  onRetry,
  onEnableHost,
  onSwitchHost,
  onOpenPair,
}: ConnectionBannerProps) {
  const { t } = useMobileI18n();
  const model = describeConnectionBanner(effectiveState, status.reason);

  if (hostDisabled && !model.revoked && effectiveState !== 'session_ended') {
    return (
      <div
        className="conn-banner conn-banner--info"
        role="status"
        data-testid="connection-banner"
        data-connection-state={model.state}
        data-host-disabled="true"
      >
        <div className="conn-banner__body">
          <div className="conn-banner__title">{t('conn.disabled.title')}</div>
          <div className="conn-banner__detail">{t('conn.disabled.detail')}</div>
        </div>
        <div className="conn-banner__actions">
          {onEnableHost && (
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={onEnableHost}
              data-testid="conn-banner-enable-btn"
            >
              {t('conn.enableHost')}
            </button>
          )}
          <button type="button" className="btn btn--sm btn--ghost" onClick={onSwitchHost}>
            {t('conn.switchHost')}
          </button>
        </div>
      </div>
    );
  }

  if (!model.visible) return null;

  const lanOnly =
    hostEndpoints && hostEndpoints.length > 0
      ? isLanOnlyEndpoints(hostEndpoints)
      : isLanOnlyEndpoints(status.routeAttempts);

  let title = '';
  let detail = '';

  if (model.revoked) {
    title = t('conn.revoked.title');
    detail = t('conn.revoked.detail');
  } else if (model.state === 'reconnecting') {
    title = t('conn.reconnecting.title');
    const classified = classifyConnectionReason(status.reason, {
      lanOnly,
      routeAttempts: status.routeAttempts,
    });
    const baseDetail = t('conn.reconnecting.detail', { count: Math.max(1, status.attemptCount) });
    if (classified.code === 'unreachable_lan_only') {
      detail = `${baseDetail} ${t('conn.reason.unreachable_lan_only')}`;
    } else if (classified.code === 'unreachable_routes') {
      detail = `${baseDetail} ${t('conn.reason.unreachable_routes')}`;
    } else if (classified.code === 'timeout') {
      detail = `${baseDetail} ${t('conn.reason.timeout')}`;
    } else if (classified.code === 'relay_unreachable') {
      detail = `${baseDetail} ${t('conn.reason.relay_unreachable')}`;
    } else if (classified.code === 'mixed_content') {
      detail = `${baseDetail} ${t('conn.reason.mixed_content')}`;
    } else {
      detail = baseDetail;
    }
  } else if (model.state === 'host_offline') {
    title = t('conn.host_offline.title');
    const classified = classifyConnectionReason(status.reason, {
      lanOnly,
      routeAttempts: status.routeAttempts,
    });
    switch (classified.code) {
      case 'desktop_sleeping':
        detail = t('conn.reason.desktop_sleeping');
        break;
      case 'host_shutting_down':
        detail = t('conn.reason.host_shutting_down');
        break;
      case 'unreachable_lan_only':
        detail = t('conn.reason.unreachable_lan_only');
        break;
      case 'unreachable_routes':
        detail = t('conn.reason.unreachable_routes');
        break;
      case 'network_lost':
        detail = t('conn.reason.network_lost');
        break;
      case 'timeout':
        detail = t('conn.reason.timeout');
        break;
      case 'handshake_failed':
        detail = t('conn.reason.handshake_failed');
        break;
      case 'relay_unreachable':
        detail = t('conn.reason.relay_unreachable');
        break;
      case 'mixed_content':
        detail = t('conn.reason.mixed_content');
        break;
      case 'disconnected':
        detail = t('conn.reason.disconnected');
        break;
      default:
        detail = lanOnly ? t('conn.reason.unreachable_lan_only') : t('conn.host_offline.detail');
        break;
    }
  } else {
    title = t('conn.session_ended.title');
    const classified = classifyConnectionReason(endedInfo?.reason);
    if (classified.code === 'pty_exited') {
      const code =
        endedInfo?.exitCode != null
          ? String(endedInfo.exitCode)
          : classified.exitCode;
      detail = code
        ? t('conn.reason.pty_exited', { code })
        : t('conn.reason.pty_exited_unknown');
    } else if (classified.code === 'session_closed') {
      detail = t('conn.reason.session_closed');
    } else if (classified.code === 'session_failed') {
      detail = t('conn.reason.session_failed');
    } else {
      detail = t('conn.session_ended.detail');
    }
  }

  return (
    <div
      className={`conn-banner conn-banner--${model.tone}`}
      role="status"
      data-testid="connection-banner"
      data-connection-state={model.state}
    >
      <div className="conn-banner__body">
        <div className="conn-banner__title">{title}</div>
        <div className="conn-banner__detail">{detail}</div>
      </div>
      <div className="conn-banner__actions">
        {model.revoked ? (
          <button type="button" className="btn btn--sm btn--primary" onClick={onOpenPair}>
            {t('conn.pairAgain')}
          </button>
        ) : (
          <>
            {model.canRetry && (
              <button type="button" className="btn btn--sm btn--primary" onClick={onRetry}>
                {t('conn.retryNow')}
              </button>
            )}
            {model.state !== 'session_ended' && (
              <button type="button" className="btn btn--sm btn--ghost" onClick={onSwitchHost}>
                {t('conn.switchHost')}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

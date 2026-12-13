import { useMobileI18n } from '../i18n/mobileI18n';
import { describeConnectionBanner } from '../models/companionModels';
import type { ConnectionState, ConnectionStatus, SessionEndedInfo } from '../types/companion';

type ConnectionBannerProps = {
  effectiveState: ConnectionState;
  status: ConnectionStatus;
  endedInfo?: SessionEndedInfo | null;
  onRetry: () => void;
  onSwitchHost: () => void;
  onOpenPair: () => void;
};

export function ConnectionBanner({
  effectiveState,
  status,
  endedInfo,
  onRetry,
  onSwitchHost,
  onOpenPair,
}: ConnectionBannerProps) {
  const { t } = useMobileI18n();
  const model = describeConnectionBanner(effectiveState, status.reason);
  if (!model.visible) return null;

  let title = '';
  let detail = '';
  if (model.revoked) {
    title = t('conn.revoked.title');
    detail = t('conn.revoked.detail');
  } else if (model.state === 'reconnecting') {
    title = t('conn.reconnecting.title');
    detail = t('conn.reconnecting.detail', { count: Math.max(1, status.attemptCount) });
  } else if (model.state === 'host_offline') {
    title = t('conn.host_offline.title');
    detail = status.reason && status.reason !== 'host_offline' && status.reason !== 'no_paired_host'
      ? `${t('conn.host_offline.detail')} (${status.reason})`
      : t('conn.host_offline.detail');
  } else {
    title = t('conn.session_ended.title');
    detail = endedInfo?.reason
      ? `${t('conn.session_ended.detail')} (${endedInfo.reason})`
      : t('conn.session_ended.detail');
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

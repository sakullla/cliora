import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../../lib/mobileClient';
import { pushOwner, setPushOwner } from '../../lib/notificationPreferences';
import { evaluateWebPushContextSupport } from '../../lib/pwaServiceWorker';
import type { ConnectionStatus, HostProfileSummary, WebPushStatusPayload } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { Button, ListGroup, ListRow, SwitchRow } from '../ui';
import { hostState } from './hostState';
import styles from './settings.module.css';
import { canChangePush, disablePush, enablePush, readPush, type PushState, type StatusOf } from './webPush';

/** What the host itself lacks for push, or null. */
function hostBlocker(push: WebPushStatusPayload, connection: ConnectionStatus | null) {
  if (!push.enabled || !push.supported || !push.vapid_public_key) return 'hosts.webPushHostDisabled' as const;
  if (connection?.activeTransport === 'relay' && !push.relay_push_available && !push.subscribed) {
    return 'settings.webPushRelayDisabled' as const;
  }
  return null;
}

type WebPushGroupProps = {
  host: HostProfileSummary;
  hosts: HostProfileSummary[];
  statusOf: StatusOf;
  deviceName: string | null;
  permission: NotificationPermission | null;
  onPermission: (permission: NotificationPermission | null) => void;
  onToast: (message: string) => void;
};

/**
 * Push that the browser receives while the page is closed. It needs HTTPS, a permission and the host's consent, and
 * works for one host at a time.
 */
export function WebPushGroup({
  host, hosts, statusOf, deviceName, permission, onPermission, onToast,
}: WebPushGroupProps) {
  const { t } = useMobileI18n();
  const { hostId } = host;
  const support = useMemo(() => evaluateWebPushContextSupport(), []);
  const connection = statusOf(hostId);
  const connected = connection?.state === 'connected';
  const [push, setPush] = useState<PushState | 'loading' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);

  const latest = useRef({ host, hosts, statusOf });
  latest.current = { host, hosts, statusOf };
  const reads = useRef(0);
  const load = useCallback(async () => {
    const read = ++reads.current;
    const now = latest.current;
    const next = await readPush(now.host, now.hosts, now.statusOf).catch(() => 'failed' as const);
    if (read === reads.current) setPush(next);
    return next;
  }, []);

  // Another host that comes online may turn out to be the one that pushes.
  const online = hosts.filter((item) => statusOf(item.hostId)?.state === 'connected').map((item) => item.hostId).join();
  useEffect(() => {
    if (!support.supported) return;
    setPush((current) => (typeof current === 'object' && current.status ? current : 'loading'));
    void load();
  }, [support.supported, online, load]);

  const errorText = (err: unknown) => {
    const { message } = normalizeCommandError(err);
    return message === 'notification_permission_denied' ? t('hosts.webPushPermissionDenied') : message;
  };

  // Push was on when the phone was silenced: it comes back for that host and no other, without asking for anything.
  const waiting = pushOwner()?.endpoint === null ? pushOwner() : null;
  const waitingHost = waiting && hosts.find((item) => item.hostId === waiting.hostId);
  const waitingState = waitingHost && hostState(waitingHost, statusOf(waitingHost.hostId));
  const resumeBlocker = !waiting
    ? null
    : !waitingHost
      ? 'settings.webPushResumeRemoved' as const
      : waitingState === 'disabled'
        ? 'settings.webPushResumeDisabled' as const
        : waitingState === 'revoked'
          ? 'settings.webPushResumeRevoked' as const
          : waitingState !== 'connected'
            ? 'settings.webPushResumeOffline' as const
            : !canChangePush(waitingHost, statusOf(waitingHost.hostId))
              ? 'settings.webPushResumeReadonly' as const
              : permission !== 'granted' ? 'settings.webPushResumePermission' as const : null;

  const resume = async () => {
    if (!waitingHost) return;
    setBusy(true);
    setResumeError(null);
    try {
      const status = await remoteRpc.webPushStatus(waitingHost.hostId);
      const blocker = hostBlocker(status, statusOf(waitingHost.hostId));
      if (blocker) throw new Error(t(blocker));
      await enablePush(waitingHost, status.vapid_public_key!, deviceName, null, statusOf, hosts);
    } catch (err) {
      setResumeError(errorText(err));
    }
    await load();
    setBusy(false);
  };
  const resumeRef = useRef(resume);
  resumeRef.current = resume;
  const canResume = Boolean(support.supported && waiting && !resumeBlocker);
  // Once per obstacle removed. A failure puts the host back to waiting, and then the reader decides.
  const tried = useRef(false);
  useEffect(() => {
    if (resumeBlocker) tried.current = false;
    if (!canResume || tried.current) return;
    tried.current = true;
    void resumeRef.current();
  }, [canResume, resumeBlocker]);

  const status = typeof push === 'object' ? push.status : null;
  const owner = typeof push === 'object' ? push.owner : null;
  const on = owner?.hostId === hostId;
  /** The host that loses push when this one gets it. A host that was removed has nothing to lose. */
  const previous = owner ?? (waitingHost ? waiting : null);
  const mustMove = previous ? previous.hostId !== hostId : typeof push === 'object' && push.unknownOwner;

  const change = async (next: boolean) => {
    setMoving(false);
    if (!status?.vapid_public_key || typeof push !== 'object') return;
    setBusy(true);
    try {
      if (next) {
        await enablePush(host, status.vapid_public_key, deviceName, push.endpoint, statusOf, hosts);
        onPermission('granted');
        setResumeError(null);
      } else {
        await disablePush(hostId);
      }
      await load();
    } catch (err) {
      const error = errorText(err);
      const left = await load();
      const lost = owner && !on && typeof left === 'object' && left.owner?.hostId !== owner.hostId;
      onToast(lost ? t('settings.webPushMoveFailed', { error, previous: owner.hostName }) : error);
    } finally {
      setBusy(false);
    }
  };

  const reason = (): { id: string; text: string } | null => {
    if (!support.supported) {
      if (support.reason === 'ios_requires_homescreen') return { id: 'ios', text: t('settings.webPushIosHomeScreen') };
      if (support.reason === 'insecure_http') return { id: 'http', text: t('settings.webPushHttpHint') };
      return { id: 'unsupported', text: t('settings.webPushUnsupported') };
    }
    if (!connected) {
      return { id: 'offline', text: t(waiting?.hostId === hostId ? 'settings.webPushResume' : 'settings.webPushOffline') };
    }
    if (!canChangePush(host, connection)) return { id: 'readonly', text: t('settings.webPushReadonly') };
    if (permission === 'denied') return { id: 'denied', text: t('settings.webPushDenied') };
    if (push === 'failed') return { id: 'failed', text: t('settings.loadFailed') };
    const blocker = status && hostBlocker(status, connection);
    if (blocker) return { id: blocker === 'hosts.webPushHostDisabled' ? 'host-disabled' : 'relay-disabled', text: t(blocker) };
    return null;
  };
  const unavailable = reason();

  const resumeRow = () => {
    if (!support.supported || !waiting) return null;
    const name = waiting.hostName;
    if (resumeBlocker) {
      // The row of the host in use already gives the reason.
      if (waiting.hostId === hostId) return null;
      return (
        <ListRow
          title={t('settings.webPushNotResumed')}
          note={t(resumeBlocker, { name })}
          wrapNote
          onClick={waitingHost ? undefined : () => { setPushOwner(null); void load(); }}
          testId="webpush-not-resumed"
        />
      );
    }
    return resumeError && (
      <ListRow
        title={t('settings.webPushNotResumed')}
        note={t('settings.webPushResumeFailed', { name, error: resumeError })}
        wrapNote
        disabled={busy}
        onClick={() => void resume()}
        testId="webpush-not-resumed"
      />
    );
  };

  return (
    <ListGroup
      note={owner ? t('settings.webPushOwner', { name: owner.hostName }) + t('settings.webPushKinds') : t('settings.webPushKinds')}
      testId="settings-webpush-section"
    >
      {resumeRow()}
      {unavailable ? (
        <ListRow
          title={t('settings.webPush')}
          note={unavailable.text}
          wrapNote
          onClick={unavailable.id === 'failed' ? () => { setPush('loading'); void load(); } : undefined}
          testId={`webpush-reason-${unavailable.id}`}
        />
      ) : !status ? (
        <ListRow title={t('settings.webPush')} note={t('common.loading')} testId="webpush-status-loading" />
      ) : (
        <SwitchRow
          title={t('settings.webPush')}
          note={!status.relay_push_available && host.hasRelayToken
            ? <span data-testid="webpush-relay-hint">{t('settings.webPushRelayDisabled')}</span>
            : t('hosts.webPushPrivacyHint')}
          checked={on}
          disabled={busy}
          onChange={(next) => (next && mustMove ? setMoving(true) : void change(next))}
          testId="settings-webpush-toggle-btn"
        />
      )}
      <BottomSheet
        open={moving}
        onClose={() => setMoving(false)}
        title={t('settings.webPushMoveTitle', { name: host.hostName })}
        role="alertdialog"
        testId="webpush-move-sheet"
      >
        <div className={styles.stack}>
          <p className={styles.text}>
            {previous
              ? t('settings.webPushMove', { previous: previous.hostName })
              : t('settings.webPushMoveUnknown')}
          </p>
          <div className={styles.actions}>
            <Button onClick={() => setMoving(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" onClick={() => void change(true)} data-testid="webpush-move-confirm">
              {t('settings.webPushMoveConfirm')}
            </Button>
          </div>
        </div>
      </BottomSheet>
    </ListGroup>
  );
}

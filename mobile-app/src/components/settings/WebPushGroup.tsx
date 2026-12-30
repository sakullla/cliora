import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../../lib/mobileClient';
import { pushOwner, sessionNamesShown, setPushOwner } from '../../lib/notificationPreferences';
import { clearPushResyncPending, evaluateWebPushContextSupport } from '../../lib/pwaServiceWorker';
import type { ConnectionStatus, HostProfileSummary, WebPushStatusPayload } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { Button, ListGroup, ListRow, SwitchRow } from '../ui';
import { hostState } from './hostState';
import styles from './settings.module.css';
import {
  canChangePush,
  clearPushResyncFailure,
  disablePush,
  enablePush,
  getPushPreferencesProblem,
  getPushResyncFailure,
  readPush,
  subscribePushPreferencesProblem,
  subscribePushResyncFailure,
  syncPushPreferences,
  syncWebPushIfNeeded,
  type PushState,
  type SentAgain,
  type StatusOf,
} from './webPush';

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
  const failureText = useErrorText();
  const { hostId } = host;
  const support = useMemo(() => evaluateWebPushContextSupport(), []);
  const connection = statusOf(hostId);
  const connected = connection?.state === 'connected';
  const [push, setPush] = useState<PushState | 'loading' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const resyncFailure = useSyncExternalStore(
    subscribePushResyncFailure,
    getPushResyncFailure,
    getPushResyncFailure,
  );
  const preferencesProblem = useSyncExternalStore(
    subscribePushPreferencesProblem,
    getPushPreferencesProblem,
    getPushPreferencesProblem,
  );

  const latest = useRef({ host, hosts, statusOf, deviceName });
  latest.current = { host, hosts, statusOf, deviceName };
  const sentAgain = useRef<SentAgain>(new Map());
  const reads = useRef(0);
  const load = useCallback(async () => {
    const read = ++reads.current;
    const now = latest.current;
    const next = await readPush(now.host, now.hosts, now.statusOf, now.deviceName, sentAgain.current)
      .catch(() => 'failed' as const);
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
    if (message === 'notification_permission_denied') return t('hosts.webPushPermissionDenied');
    if (message === 'web_push_host_disabled') return t('hosts.webPushHostDisabled');
    return failureText(err);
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
  const unconfirmed = typeof push === 'object' ? push.unconfirmed : null;
  const on = owner?.hostId === hostId;
  /** The host that loses push when this one gets it. A host that was removed has nothing to lose. */
  const previous = owner ?? unconfirmed?.owner ?? (waitingHost ? waiting : null);
  const mustMove = previous ? previous.hostId !== hostId : typeof push === 'object' && push.unknownOwner;

  const change = async (next: boolean) => {
    setMoving(false);
    if (!status?.vapid_public_key || typeof push !== 'object') return;
    setBusy(true);
    try {
      if (next) {
        await enablePush(host, status.vapid_public_key, deviceName, push.endpoint, statusOf, hosts);
        clearPushResyncFailure();
        void clearPushResyncPending();
        onPermission('granted');
        setResumeError(null);
      } else {
        await disablePush(hostId);
        clearPushResyncFailure();
        void clearPushResyncPending();
      }
      await load();
    } catch (err) {
      const error = errorText(err);
      const left = await load();
      const held = owner ?? unconfirmed?.owner;
      const lost = held && held.hostId !== hostId && typeof left === 'object' && left.endpoint !== held.endpoint;
      onToast(lost ? t('settings.webPushMoveFailed', { error, previous: held.hostName }) : error);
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

  const confirm = async () => {
    sentAgain.current.clear();
    setBusy(true);
    clearPushResyncFailure();
    await load();
    setBusy(false);
  };

  const retryResync = async () => {
    setBusy(true);
    try {
      const res = await syncWebPushIfNeeded(hosts, statusOf, deviceName, { force: true });
      if (res.status === 'synced') onToast(t('settings.webPushResyncOk'));
    } finally {
      await load();
      setBusy(false);
    }
  };

  const resyncFailureRow = () => {
    if (!resyncFailure || unconfirmed) return null;
    if (unavailable && resyncFailure.hostId === hostId) return null;
    return (
      <ListRow
        title={t('settings.webPushResyncTitle')}
        note={t('settings.webPushResyncFailed', { name: resyncFailure.hostName, error: errorText(resyncFailure.error) })}
        wrapNote
        disabled={busy}
        onClick={() => void retryResync()}
        testId="webpush-resync-failed"
      />
    );
  };

  const preferencesRow = () => {
    if (!preferencesProblem || unconfirmed || resyncFailure) return null;
    const { hostName: name, why, error } = preferencesProblem;
    return (
      <ListRow
        title={t('settings.pushChoicesTitle')}
        note={why === 'failed'
          ? t('settings.pushChoicesFailed', { name, error: errorText(error) })
          : t(why === 'offline' ? 'settings.pushChoicesOffline' : 'settings.pushChoicesReadonly', { name })}
        wrapNote
        disabled={busy}
        onClick={why === 'failed' ? async () => {
          setBusy(true);
          await syncPushPreferences(hosts, statusOf);
          setBusy(false);
        } : undefined}
        testId="webpush-choices-problem"
      />
    );
  };

  const follows = typeof push === 'object' && push.followsChoices;
  /** The computer whose kinds decide, when they are not the ones listed above. */
  const elsewhere = [owner, unconfirmed?.owner].find((item) => item && item.hostId !== hostId);
  const kindsNote = !follows ? t('settings.webPushKinds')
    : elsewhere ? t('settings.webPushOtherKinds', { name: elsewhere.hostName }) : t('settings.webPushSameKinds');

  const unconfirmedRow = () => {
    // The row of the host in use already says that it is offline or read-only, or lacks push.
    if (!unconfirmed || (unavailable && unconfirmed.owner.hostId === hostId)) return null;
    const name = unconfirmed.owner.hostName;
    return (
      <ListRow
        title={t('settings.webPushUnconfirmed')}
        note={unconfirmed.why === 'failed'
          ? t('settings.webPushConfirmFailed', { name, error: errorText(unconfirmed.error) })
          : t(unconfirmed.why === 'offline' ? 'settings.webPushConfirmOffline' : 'settings.webPushConfirmReadonly', { name })}
        wrapNote
        disabled={busy}
        onClick={unconfirmed.why === 'failed' ? () => void confirm() : undefined}
        testId="webpush-unconfirmed"
      />
    );
  };

  return (
    <ListGroup
      note={owner ? t('settings.webPushOwner', { name: owner.hostName }) + kindsNote : kindsNote}
      testId="settings-webpush-section"
    >
      {resumeRow()}
      {unconfirmedRow()}
      {resyncFailureRow()}
      {preferencesRow()}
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
            : t(follows && sessionNamesShown() ? 'settings.webPushNamesHint' : 'hosts.webPushPrivacyHint')}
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

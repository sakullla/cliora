import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n, type MobileMessageKey } from '../../i18n/mobileI18n';
import {
  isNativeTauriRuntime,
  isUnsupportedHostMethodError,
  localNotificationPermission,
  normalizeCommandError,
  remoteRpc,
} from '../../lib/mobileClient';
import {
  deviceNotificationsEnabled,
  notificationEnabled,
  pushResumePending,
  setDeviceNotificationsEnabled,
  setNotificationEnabled,
  setPushResumePending,
  type NotificationKind,
} from '../../lib/notificationPreferences';
import {
  evaluateWebPushContextSupport,
  hasBrowserWebPush,
  subscribeBrowserWebPush,
  unsubscribeBrowserWebPush,
} from '../../lib/pwaServiceWorker';
import type {
  ConnectionStatus,
  HostProfileSummary,
  NotifyChannelsStatusPayload,
  WebPushStatusPayload,
} from '../../types/companion';
import { ListGroup, ListRow, Page, PageHeader, SwitchRow } from '../ui';

const KINDS: Array<{ kind: NotificationKind; label: MobileMessageKey }> = [
  { kind: 'approval', label: 'settings.notifApproval' },
  { kind: 'answer', label: 'settings.notifAnswer' },
  { kind: 'completed', label: 'settings.notifCompleted' },
  { kind: 'failure', label: 'settings.notifFailure' },
];

type NotificationsPageProps = {
  host: HostProfileSummary | null;
  status: ConnectionStatus | null;
  connectedHostIds: string[];
  deviceName: string | null;
  permission: NotificationPermission | null;
  onPermission: (permission: NotificationPermission | null) => void;
  /** Hands the choice to the part that shows system notifications. */
  onChange: () => Promise<void>;
  onBack: () => void;
  onToast: (message: string) => void;
};

export function NotificationsPage(props: NotificationsPageProps) {
  const { host, status, connectedHostIds, permission, onPermission, onChange, onBack, onToast } = props;
  const { t } = useMobileI18n();
  const [enabled, setEnabled] = useState(deviceNotificationsEnabled);
  const [busy, setBusy] = useState(false);
  const [, redraw] = useState(0);

  const switchDevice = async (next: boolean) => {
    const apply = (value: boolean) => {
      setDeviceNotificationsEnabled(value);
      setEnabled(value);
    };
    setBusy(true);
    apply(next);
    try {
      await onChange();
      if (!next && !isNativeTauriRuntime()) {
        if (await unsubscribeBrowserWebPush()) setPushResumePending(true);
        // The browser has given up the subscription, so nothing arrives any more. Hosts that are online drop
        // their copy now; one that is offline drops it when its next push is refused.
        for (const hostId of connectedHostIds) void remoteRpc.webPushUnsubscribe(null, hostId).catch(() => {});
      }
    } catch (err) {
      // Do not claim silence that was not reached.
      apply(!next);
      void onChange().catch(() => {});
      onToast(t('settings.notificationsFailed', { error: normalizeCommandError(err).message }));
    } finally {
      setBusy(false);
    }
  };

  const allow = async () => {
    setBusy(true);
    try {
      const next = await localNotificationPermission(true);
      onPermission(next);
      if (next === 'denied') onToast(t('settings.notificationDenied'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page header={<PageHeader title={t('settings.notifications')} onBack={onBack} backTestId="settings-back-btn" />}>
      <ListGroup>
        <SwitchRow
          title={t('settings.notifyDevice')}
          note={t(enabled ? 'settings.notifyDeviceHint' : 'settings.notifyDeviceOff')}
          checked={enabled}
          disabled={busy}
          onChange={(next) => void switchDevice(next)}
          testId="settings-notif-device"
        />
        {enabled && permission && permission !== 'granted' && (
          <ListRow
            title={t('settings.allowNotifications')}
            note={t(permission === 'denied' ? 'settings.notificationDenied' : 'settings.allowNotificationsHint')}
            wrapNote
            disabled={busy}
            onClick={() => void allow()}
            testId="settings-notification-permission"
          />
        )}
      </ListGroup>

      {enabled && host && (
        <ListGroup title={t('settings.notifyFrom', { name: host.hostName })}>
          {KINDS.map(({ kind, label }) => (
            <SwitchRow
              key={kind}
              title={t(label)}
              checked={notificationEnabled(host.hostId, kind)}
              onChange={(next) => {
                setNotificationEnabled(host.hostId, kind, next);
                redraw((count) => count + 1);
                void onChange().catch((err) => onToast(normalizeCommandError(err).message));
              }}
              testId={`settings-notif-${kind}`}
            />
          ))}
        </ListGroup>
      )}

      {enabled && host && !isNativeTauriRuntime() && <WebPushGroup {...props} key={host.hostId} host={host} />}
      {host && <ChannelsGroup host={host} status={status} onToast={onToast} />}
    </Page>
  );
}

/** Push that the browser receives while the page is closed. It needs HTTPS, a permission and the host's consent. */
function WebPushGroup({
  host, status, deviceName, permission, onPermission, onToast,
}: NotificationsPageProps & { host: HostProfileSummary }) {
  const { t } = useMobileI18n();
  const { hostId } = host;
  const support = useMemo(() => evaluateWebPushContextSupport(), []);
  const connected = status?.state === 'connected';
  const relayed = status?.activeTransport === 'relay';
  const [push, setPush] = useState<WebPushStatusPayload | 'loading' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [next, inBrowser] = await Promise.all([remoteRpc.webPushStatus(hostId), hasBrowserWebPush()]);
    return { ...next, subscribed: next.subscribed && inBrowser };
  }, [hostId]);

  useEffect(() => {
    if (!support.supported || !connected) return;
    let current = true;
    setPush('loading');
    load().then((next) => current && setPush(next), () => current && setPush('failed'));
    return () => { current = false; };
  }, [support.supported, connected, load]);

  const usable = typeof push === 'object' && push.enabled && push.supported && push.vapid_public_key ? push : null;
  const blockedByRelay = Boolean(usable && relayed && !usable.relay_push_available && !usable.subscribed);
  const ready = support.supported && connected && permission !== 'denied' && usable && !blockedByRelay ? usable : null;

  const change = async (on: boolean) => {
    if (!ready?.vapid_public_key) return;
    setBusy(true);
    setPushResumePending(false);
    try {
      if (on) {
        const subscription = await subscribeBrowserWebPush(ready.vapid_public_key);
        onPermission('granted');
        setPush(await remoteRpc.webPushSubscribe({ ...subscription, label: deviceName }, hostId));
      } else {
        setPush(await remoteRpc.webPushUnsubscribe(await unsubscribeBrowserWebPush(), hostId));
      }
    } catch (err) {
      const { message } = normalizeCommandError(err);
      onToast(message === 'notification_permission_denied' ? t('hosts.webPushPermissionDenied') : message);
      await load().then(setPush, () => setPush('failed'));
    } finally {
      setBusy(false);
    }
  };

  // Push was on before the phone was silenced: bring it back for the host in use, without asking for anything.
  const changeRef = useRef(change);
  changeRef.current = change;
  const resume = Boolean(ready && !ready.subscribed && permission === 'granted');
  useEffect(() => {
    if (resume && pushResumePending()) void changeRef.current(true);
  }, [resume]);

  const reason = (): { id: string; text: string } | null => {
    if (!support.supported) {
      if (support.reason === 'ios_requires_homescreen') return { id: 'ios', text: t('settings.webPushIosHomeScreen') };
      if (support.reason === 'insecure_http') return { id: 'http', text: t('settings.webPushHttpHint') };
      return { id: 'unsupported', text: t('settings.webPushUnsupported') };
    }
    if (!connected) {
      return { id: 'offline', text: t(pushResumePending() ? 'settings.webPushResume' : 'settings.webPushOffline') };
    }
    if (permission === 'denied') return { id: 'denied', text: t('settings.webPushDenied') };
    if (push === 'failed') return { id: 'failed', text: t('settings.loadFailed') };
    if (push !== 'loading' && !usable) return { id: 'host-disabled', text: t('hosts.webPushHostDisabled') };
    if (blockedByRelay) return { id: 'relay-disabled', text: t('settings.webPushRelayDisabled') };
    return null;
  };
  const unavailable = reason();

  return (
    <ListGroup note={t('settings.webPushKinds')} testId="settings-webpush-section">
      {unavailable ? (
        <ListRow
          title={t('settings.webPush')}
          note={unavailable.text}
          wrapNote
          onClick={unavailable.id === 'failed'
            ? () => { setPush('loading'); void load().then(setPush, () => setPush('failed')); }
            : undefined}
          testId={`webpush-reason-${unavailable.id}`}
        />
      ) : !ready ? (
        <ListRow title={t('settings.webPush')} note={t('common.loading')} testId="webpush-status-loading" />
      ) : (
        <SwitchRow
          title={t('settings.webPush')}
          note={!ready.relay_push_available && host.hasRelayToken
            ? <span data-testid="webpush-relay-hint">{t('settings.webPushRelayDisabled')}</span>
            : t('hosts.webPushPrivacyHint')}
          checked={ready.subscribed}
          disabled={busy}
          onChange={(next) => void change(next)}
          testId="settings-webpush-toggle-btn"
        />
      )}
    </ListGroup>
  );
}

/** Webhook, ntfy and Bark on the desktop. This phone can look at them and send a test. */
function ChannelsGroup({
  host, status, onToast,
}: { host: HostProfileSummary; status: ConnectionStatus | null; onToast: (message: string) => void }) {
  const { t } = useMobileI18n();
  const { hostId } = host;
  const connected = status?.state === 'connected';
  const canTest = (status?.permission ?? host.permission) === 'control';
  const [channels, setChannels] = useState<NotifyChannelsStatusPayload | 'loading' | 'failed' | 'unsupported'>('loading');
  const [testing, setTesting] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      return await remoteRpc.notifyChannelsStatus(hostId);
    } catch (err) {
      return isUnsupportedHostMethodError(err) ? 'unsupported' as const : 'failed' as const;
    }
  }, [hostId]);

  useEffect(() => {
    if (!connected) return;
    let current = true;
    setChannels('loading');
    void load().then((next) => { if (current) setChannels(next); });
    return () => { current = false; };
  }, [connected, load]);

  const test = async (id: string) => {
    setTesting(id);
    try {
      const result = await remoteRpc.notifyChannelTest(id, hostId);
      onToast(result.ok
        ? t('settings.notifyChannelTestOk')
        : t('settings.notifyChannelTestFailed', { error: result.error || t('hosts.routeOutcome.failed') }));
      setChannels(await load());
    } catch (err) {
      onToast(t('settings.notifyChannelTestFailed', { error: normalizeCommandError(err).message }));
    } finally {
      setTesting(null);
    }
  };

  const rows = () => {
    if (!connected) return <ListRow title={t('hosts.pushOfflineHint')} />;
    if (channels === 'loading') return <ListRow title={t('common.loading')} />;
    if (channels === 'unsupported') return <ListRow title={t('hosts.pushUnsupportedHost')} />;
    if (channels === 'failed') {
      return (
        <ListRow
          title={t('settings.loadFailed')}
          onClick={() => { setChannels('loading'); void load().then(setChannels); }}
          testId="notify-channels-retry"
        />
      );
    }
    if (channels.channels.length === 0) return <ListRow title={t('settings.notifyChannelsEmpty')} />;
    return channels.channels.map((channel) => (
      <ListRow
        key={channel.id}
        title={channel.name}
        note={channel.last_error || `${channel.kind} · ${channel.redacted_target}`}
        wrapNote={Boolean(channel.last_error)}
        end={!channel.enabled
          ? t('hosts.pushDisabled')
          : canTest && t(testing === channel.id ? 'hosts.pushTesting' : 'settings.notifyChannelTest')}
        disabled={testing !== null}
        onClick={canTest && channel.enabled ? () => void test(channel.id) : undefined}
        testId={`notify-channel-${channel.id}`}
      />
    ));
  };

  return (
    <ListGroup
      title={t('settings.notifyChannels')}
      note={t(connected && !canTest ? 'hosts.pushReadonlyHint' : 'settings.notifyChannelsHint')}
      testId="settings-notify-channels"
    >
      {rows()}
    </ListGroup>
  );
}

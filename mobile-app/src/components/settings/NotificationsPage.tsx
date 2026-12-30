import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n, type MobileMessageKey } from '../../i18n/mobileI18n';
import {
  isNativeTauriRuntime,
  isUnsupportedHostMethodError,
  localNotificationPermission,
  remoteRpc,
} from '../../lib/mobileClient';
import {
  deviceNotificationsEnabled,
  notificationEnabled,
  notificationPreferencesRevision,
  sessionNamesShown,
  setDeviceNotificationsEnabled,
  setNotificationEnabled,
  setSessionNamesShown,
  subscribeNotificationPreferences,
  type NotificationKind,
} from '../../lib/notificationPreferences';
import type {
  ConnectionStatus,
  HostProfileSummary,
  NotifyChannelsStatusPayload,
} from '../../types/companion';
import { ListGroup, ListRow, Page, PageHeader, SwitchRow } from '../ui';
import styles from './settings.module.css';
import { silencePush } from './webPush';
import { WebPushGroup } from './WebPushGroup';

const KINDS: Array<{ kind: NotificationKind; label: MobileMessageKey }> = [
  { kind: 'approval', label: 'settings.notifApproval' },
  { kind: 'answer', label: 'settings.notifAnswer' },
  { kind: 'completed', label: 'settings.notifCompleted' },
  { kind: 'failure', label: 'settings.notifFailure' },
];

type NotificationsPageProps = {
  host: HostProfileSummary | null;
  status: ConnectionStatus | null;
  hosts: HostProfileSummary[];
  statusOf: (hostId: string) => ConnectionStatus | null;
  deviceName: string | null;
  permission: NotificationPermission | null;
  onPermission: (permission: NotificationPermission | null) => void;
  /** Hands the choice to the part that shows system notifications. */
  onChange: () => Promise<void>;
  onBack: () => void;
  onToast: (message: string) => void;
};

export function NotificationsPage(props: NotificationsPageProps) {
  const {
    host, status, hosts, statusOf, deviceName, permission, onPermission, onChange, onBack, onToast,
  } = props;
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [enabled, setEnabled] = useState(deviceNotificationsEnabled);
  const [busy, setBusy] = useState(false);
  useSyncExternalStore(subscribeNotificationPreferences, notificationPreferencesRevision);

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
        await silencePush(hosts, statusOf, () => onToast(t('settings.webPushLost')));
      }
    } catch (err) {
      // Do not claim silence that was not reached.
      apply(!next);
      void onChange().catch(() => {});
      onToast(t('settings.notificationsFailed', { error: errorText(err) }));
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
      onToast(errorText(err));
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
        {enabled && (
          <SwitchRow
            title={t('settings.notifySessionNames')}
            note={t('settings.notifySessionNamesHint')}
            checked={sessionNamesShown()}
            onChange={(next) => {
              setSessionNamesShown(next);
              void onChange().catch((err) => onToast(errorText(err)));
            }}
            testId="settings-notif-names"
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
                void onChange().catch((err) => onToast(errorText(err)));
              }}
              testId={`settings-notif-${kind}`}
            />
          ))}
        </ListGroup>
      )}

      {enabled && host && !isNativeTauriRuntime() && (
        <WebPushGroup
          key={host.hostId}
          host={host}
          hosts={hosts}
          statusOf={statusOf}
          deviceName={deviceName}
          permission={permission}
          onPermission={onPermission}
          onToast={onToast}
        />
      )}
      {host && <ChannelsGroup host={host} status={status} onToast={onToast} />}
    </Page>
  );
}

/** Webhook, ntfy and Bark on the desktop. This phone can look at them and send a test. */
function ChannelsGroup({
  host, status, onToast,
}: { host: HostProfileSummary; status: ConnectionStatus | null; onToast: (message: string) => void }) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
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
      onToast(t('settings.notifyChannelTestFailed', { error: errorText(err) }));
    } finally {
      setTesting(null);
    }
  };

  const rows = () => {
    if (!connected) return <p className={styles.explain}>{t('hosts.pushOfflineHint')}</p>;
    if (channels === 'loading') return <ListRow title={t('common.loading')} />;
    if (channels === 'unsupported') return <p className={styles.explain}>{t('hosts.pushUnsupportedHost')}</p>;
    if (channels === 'failed') {
      return (
        <ListRow
          title={t('settings.loadFailed')}
          onClick={() => { setChannels('loading'); void load().then(setChannels); }}
          testId="notify-channels-retry"
        />
      );
    }
    if (channels.channels.length === 0) return <p className={styles.explain}>{t('settings.notifyChannelsEmpty')}</p>;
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

import { useEffect, useRef, useState } from 'react';
import type { PwaInstall } from '../hooks/usePwaInstall';
import { useMobileI18n, type MobileLocale } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { isNativeTauriRuntime, localNotificationPermission, mobileApi } from '../lib/mobileClient';
import { deviceNotificationsEnabled } from '../lib/notificationPreferences';
import type { SettingsPage } from '../models/companionModels';
import type {
  ConnectionStatus,
  DeviceIdentitySummary,
  EndpointCandidate,
  HostProfileSummary,
  MobileStorageStatus,
  NativeCapabilities,
  ProfileBackupImportResult,
} from '../types/companion';
import { InstallEntry } from './InstallEntry';
import { IconComputer, IconContrast, IconLanguage, IconEdit, IconNotification, IconPhone } from './Icons';
import { useMobileTheme } from './MobileThemeProvider';
import { AppearancePage } from './settings/AppearancePage';
import { ChoicePage } from './settings/ChoicePage';
import { DevicePage } from './settings/DevicePage';
import { HostPage } from './settings/HostPage';
import { HostsPage } from './settings/HostsPage';
import { NotificationsPage } from './settings/NotificationsPage';
import { QuickRepliesPage } from './settings/QuickRepliesPage';
import { useQuickReplies } from './chat/useQuickReplies';
import styles from './settings/settings.module.css';
import { ListGroup, ListRow, Page, PageHeader } from './ui';

export type SettingsScreenProps = {
  /** The open subpage. `onBack` leads one level up from it. */
  at: SettingsPage;
  onOpenPage: (at: SettingsPage) => void;
  pwaInstall: PwaInstall;
  identity: DeviceIdentitySummary | null;
  nativeCaps?: NativeCapabilities | null;
  browserStoragePersisted?: boolean | null;
  hosts: HostProfileSummary[];
  activeHostId: string | null;
  connectionStatus: ConnectionStatus;
  connectionStatusByHost: Record<string, ConnectionStatus>;
  onBack: () => void;
  onSelectHost: (hostId: string) => void;
  onConnectHost: (hostId: string) => Promise<void> | void;
  /** Not used: disconnecting without `onToggleHostEnabled` would last until the next start only. */
  onDisconnectHost?: (hostId: string) => Promise<void> | void;
  onToggleHostEnabled: (hostId: string, enabled: boolean) => Promise<HostProfileSummary | void>;
  onUpdateHostEndpoints: (hostId: string, endpoints: EndpointCandidate[]) => Promise<HostProfileSummary | void>;
  onHostUpdated?: (host: HostProfileSummary) => Promise<void> | void;
  onRemoveHost: (hostId: string) => Promise<void> | void;
  onOpenPair: () => void;
  onUpdateDeviceName: (name: string) => Promise<void>;
  onNotificationChange: () => Promise<void>;
  onBackupImported?: (result: ProfileBackupImportResult) => Promise<void> | void;
  onOfflineCacheCleared?: () => void;
  onToast: (message: string) => void;
};

/** Each language is written in itself, so that a reader finds it in either one. */
const LANGUAGES: Record<MobileLocale, string> = { zh: '中文', en: 'English' };

/** The first screen names each area and its current value. Everything else is on the subpages. */
export function SettingsScreen(props: SettingsScreenProps) {
  const { at, onOpenPage, hosts, activeHostId, connectionStatus, connectionStatusByHost, identity, onBack } = props;
  const { t, locale, setLocale } = useMobileI18n();
  const { themePreference, setThemePreference } = useMobileTheme();
  const quickReplies = useQuickReplies();
  const [permission, setPermission] = useState<NotificationPermission | null>(null);
  const [storage, setStorage] = useState<MobileStorageStatus | null>(null);

  /** The page on screen now, or null after the settings were left, for work that ends later. */
  const shown = useRef<SettingsPage | null>(null);
  useEffect(() => {
    shown.current = at;
    return () => { shown.current = null; };
  }, [at]);

  useBackHandler(BACK_PRIORITY.TAB, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: 'settings-screen' });

  useEffect(() => {
    const refresh = () => {
      void localNotificationPermission().then(setPermission).catch(() => setPermission(null));
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  useEffect(() => {
    void mobileApi.getStorageStatus().then(setStorage).catch(() => setStorage(null));
  }, [identity, hosts]);

  const statusOf = (hostId: string): ConnectionStatus | null =>
    connectionStatusByHost[hostId] ?? (hostId === activeHostId ? connectionStatus : null);
  const activeHost = hosts.find((host) => host.hostId === activeHostId) ?? null;
  const storageRisk = storage?.backend === 'memory_fallback'
    ? 'memory' as const
    : !isNativeTauriRuntime() && (storage?.persistent === false || props.browserStoragePersisted === false)
      ? 'evictable' as const
      : null;

  const page = () => {
    switch (at.page) {
      case 'host': {
        const host = hosts.find((item) => item.hostId === at.hostId);
        if (host) {
          return (
            <HostPage
              {...props}
              key={host.hostId}
              host={host}
              status={statusOf(host.hostId)}
              onRemoved={() => {
                const now = shown.current;
                if (now?.page === 'host' && now.hostId === host.hostId) onOpenPage({ page: 'hosts' });
              }}
            />
          );
        }
        return <HostsPage {...props} statusOf={statusOf} />;
      }
      case 'hosts':
        return <HostsPage {...props} statusOf={statusOf} />;
      case 'notifications':
        return (
          <NotificationsPage
            host={activeHost}
            status={activeHost && statusOf(activeHost.hostId)}
            hosts={hosts}
            statusOf={statusOf}
            deviceName={identity?.deviceName ?? null}
            permission={permission}
            onPermission={setPermission}
            onChange={props.onNotificationChange}
            onBack={onBack}
            onToast={props.onToast}
          />
        );
      case 'appearance':
        return (
          <AppearancePage
            value={themePreference}
            onChange={setThemePreference}
            onBack={onBack}
          />
        );
      case 'language':
        return (
          <ChoicePage
            title={t('settings.language')}
            value={locale}
            options={(Object.keys(LANGUAGES) as MobileLocale[]).map((value) => ({ value, label: LANGUAGES[value] }))}
            onChange={setLocale}
            onBack={onBack}
            testId="settings-lang"
          />
        );
      case 'quickReplies':
        return <QuickRepliesPage onBack={onBack} />;
      case 'device':
        return <DevicePage {...props} storageRisk={storageRisk} />;
      default: {
        const online = hosts.filter(({ hostId }) => statusOf(hostId)?.state === 'connected').length;
        const notifications = !deviceNotificationsEnabled()
          ? t('settings.off')
          : permission === 'denied' ? t('settings.notificationsBlocked') : t('settings.on');
        return (
          <Page header={<PageHeader title={t('settings.title')} onBack={onBack} backTestId="settings-back-btn" />}>
            <InstallEntry state={props.pwaInstall} settings />
            <ListGroup inset rowsClassName={styles.settingRows}>
              <ListRow
                icon={<IconComputer size={21} />}
                title={t('settings.hosts')}
                note={activeHost?.hostName}
                end={hosts.length ? t('hosts.onlineCount', { online, total: hosts.length }) : t('settings.noHostsShort')}
                onClick={() => onOpenPage({ page: 'hosts' })}
                testId="settings-open-hosts"
              />
              <ListRow
                icon={<IconNotification size={21} />}
                title={t('settings.notifications')}
                end={<span className={styles.value}>{notifications}</span>}
                onClick={() => onOpenPage({ page: 'notifications' })}
                testId="settings-open-notifications"
              />
            </ListGroup>
            <ListGroup inset rowsClassName={styles.settingRows}>
              <ListRow
                icon={<IconContrast size={21} />}
                title={t('settings.appearance')}
                end={t(`theme.${themePreference}`)}
                onClick={() => onOpenPage({ page: 'appearance' })}
                testId="settings-open-appearance"
              />
              <ListRow
                icon={<IconLanguage size={21} />}
                title={t('settings.language')}
                end={LANGUAGES[locale]}
                onClick={() => onOpenPage({ page: 'language' })}
                testId="settings-open-language"
              />
              <ListRow
                icon={<IconEdit size={21} />}
                title={t('settings.quickReplies')}
                end={quickReplies.enabled ? quickReplies.items.length : t('settings.off')}
                onClick={() => onOpenPage({ page: 'quickReplies' })}
                testId="settings-open-quick-replies"
              />
            </ListGroup>
            <ListGroup inset rowsClassName={styles.settingRows}>
              <ListRow
                icon={<IconPhone size={21} />}
                title={t('settings.device')}
                wrapTitle
                note={storageRisk && <span className={styles.risk}>{t('settings.storageRiskShort')}</span>}
                wrapNote
                end={identity?.deviceName && <span className={styles.value}>{identity.deviceName}</span>}
                onClick={() => onOpenPage({ page: 'device' })}
                testId="settings-open-device"
              />
            </ListGroup>
          </Page>
        );
      }
    }
  };

  // One element for the whole area: the wide layout and the tests find it on every subpage.
  return <div style={{ display: 'contents' }} data-testid="settings-screen">{page()}</div>;
}

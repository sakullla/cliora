import { useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isNativeTauriRuntime, mobileApi } from '../../lib/mobileClient';
import type { ConnectionStatus, DiscoveredLanHost } from '../../types/companion';
import type { SettingsScreenProps } from '../SettingsScreen';
import { ListGroup, ListRow, Page, PageHeader } from '../ui';
import { hostState, hostSummary } from './hostState';
import styles from './settings.module.css';

type HostsPageProps = Pick<
  SettingsScreenProps,
  'hosts' | 'activeHostId' | 'nativeCaps' | 'onBack' | 'onOpenPage' | 'onOpenPair' | 'onHostUpdated' | 'onToast'
> & { statusOf: (hostId: string) => ConnectionStatus | null };

export function HostsPage({
  hosts, activeHostId, nativeCaps, statusOf, onBack, onOpenPage, onOpenPair, onHostUpdated, onToast,
}: HostsPageProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [scanning, setScanning] = useState(false);
  const [found, setFound] = useState<DiscoveredLanHost[] | null>(null);
  const [applying, setApplying] = useState(false);
  const canScan = Boolean(nativeCaps?.lanDiscovery || isNativeTauriRuntime());

  const scan = async () => {
    setScanning(true);
    try {
      const result = await mobileApi.discoverLanHosts(2500);
      setFound(Array.isArray(result) ? result : []);
    } catch (err) {
      setFound(null);
      onToast(errorText(err));
    } finally {
      setScanning(false);
    }
  };

  const apply = async (hostId: string, wsUrl: string) => {
    setApplying(true);
    try {
      await onHostUpdated?.(await mobileApi.applyDiscoveredHostRoute(hostId, wsUrl));
      onToast(t('settings.applyLanRouteDone'));
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <Page header={<PageHeader title={t('settings.hosts')} onBack={onBack} backTestId="settings-back-btn" />}>
      {hosts.length > 0 ? (
        <ListGroup>
          {hosts.map((host) => {
            const status = statusOf(host.hostId);
            return (
              <ListRow
                key={host.hostId}
                icon={<span className={styles.dot} data-state={hostState(host, status)} />}
                title={host.hostName}
                note={hostSummary(host, status, t)}
                end={hosts.length > 1 && host.hostId === activeHostId && t('hosts.activeBadge')}
                onClick={() => onOpenPage({ page: 'host', hostId: host.hostId })}
                testId={`settings-host-${host.hostId}`}
              />
            );
          })}
        </ListGroup>
      ) : <p className={styles.lead}>{t('settings.noHosts')}</p>}

      <ListGroup>
        <ListRow title={t('home.addHost')} onClick={onOpenPair} testId="settings-add-host-btn" />
        {canScan && (
          <ListRow
            title={t('settings.scanLan')}
            note={scanning ? t('settings.scanningLan') : t('settings.scanLanHint')}
            wrapNote
            disabled={scanning}
            onClick={() => void scan()}
            testId="settings-scan-lan-btn"
          />
        )}
      </ListGroup>

      {found && !scanning && (
        <ListGroup title={t('settings.lanFound')} testId="lan-discovered-list">
          {found.length === 0 && <ListRow title={t('settings.scanLanEmpty')} />}
          {found.map((item) => {
            const hostId = item.matchedHostId || item.hostId;
            const usable = item.isPaired && hostId;
            return (
              <ListRow
                key={`${item.hostId}-${item.wsUrl}`}
                title={item.hostName}
                note={item.ipChanged ? `${item.wsUrl} · ${t('hosts.lanIpChanged')}` : item.wsUrl}
                wrapNote
                end={usable ? t('settings.applyLanRoute') : t('hosts.lanUnpairedBadge')}
                disabled={applying}
                onClick={usable ? () => void apply(hostId, item.wsUrl) : undefined}
                testId={usable ? `apply-lan-route-${hostId}` : undefined}
              />
            );
          })}
        </ListGroup>
      )}
    </Page>
  );
}

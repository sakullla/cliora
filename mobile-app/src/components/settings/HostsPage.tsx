import { useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isNativeTauriRuntime, mobileApi } from '../../lib/mobileClient';
import type { ConnectionStatus, DiscoveredLanHost } from '../../types/companion';
import type { SettingsScreenProps } from '../SettingsScreen';
import { ListGroup, ListRow, Page, PageHeader } from '../ui';
import { useHostFilter } from '../useHostFilter';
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
  const [error, setError] = useState<string | null>(null);
  const filter = useHostFilter(hosts);
  const canScan = Boolean(nativeCaps?.lanDiscovery || isNativeTauriRuntime());

  const scan = async () => {
    setScanning(true);
    setError(null);
    try {
      const result = await mobileApi.discoverLanHosts(2500);
      setFound(Array.isArray(result) ? result : []);
    } catch (err) {
      setFound(null);
      setError(errorText(err));
    } finally {
      setScanning(false);
    }
  };

  const apply = async (hostId: string, wsUrl: string) => {
    setApplying(true);
    setError(null);
    try {
      const updated = await mobileApi.applyDiscoveredHostRoute(hostId, wsUrl);
      await onHostUpdated?.(updated);
      setFound(previous => {
        const rest = previous?.filter(item => item.wsUrl !== wsUrl || (item.matchedHostId || item.hostId) !== hostId);
        return rest?.length ? rest : null;
      });
      onToast(t('settings.applyLanRouteDone'));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <Page header={<PageHeader title={t('settings.hosts')} onBack={onBack} backTestId="settings-back-btn" />}>
      {filter.search}
      {hosts.length > 0 ? (
        <ListGroup>
          {filter.rows.map((host) => {
            const status = statusOf(host.hostId);
            return (
              <ListRow
                key={host.hostId}
                icon={<span className={styles.dot} data-state={hostState(host, status)} />}
                {...filter.identity(host, hostSummary(host, status, t))}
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
            disabled={scanning || applying}
            onClick={() => void scan()}
            testId="settings-scan-lan-btn"
          />
        )}
      </ListGroup>

      {error && <p className={styles.error} role="alert">{error}</p>}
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

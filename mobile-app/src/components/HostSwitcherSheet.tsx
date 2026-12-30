import { useMobileI18n } from '../i18n/mobileI18n';
import type { ConnectionStatus, HostProfileSummary } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { IconCheck, IconPlus } from './Icons';
import { ListGroup, ListRow } from './ui';
import { useHostFilter } from './useHostFilter';
import styles from './HostSwitcherSheet.module.css';

type HostSwitcherSheetProps = {
  open: boolean;
  hosts: HostProfileSummary[];
  activeHostId: string | null;
  connectionStatus: ConnectionStatus;
  connectionStatusByHost: Record<string, ConnectionStatus>;
  attentionCountByHost: Record<string, number>;
  onSelectHost: (hostId: string) => void;
  onAddHost: () => void;
  onClose: () => void;
};

/** Switches the desktop or adds one. Everything else about a desktop is in the settings. */
export function HostSwitcherSheet({
  open,
  hosts,
  activeHostId,
  connectionStatus,
  connectionStatusByHost,
  attentionCountByHost,
  onSelectHost,
  onAddHost,
  onClose,
}: HostSwitcherSheetProps) {
  const { t } = useMobileI18n();
  const filter = useHostFilter(hosts, open);

  return (
    <BottomSheet open={open} onClose={onClose} title={t('home.switchHostTitle')} testId="host-switcher-sheet">
      {filter.search}
      <ListGroup>
        {filter.rows.map((host) => {
          const active = host.hostId === activeHostId;
          const status = connectionStatusByHost[host.hostId] ?? (active ? connectionStatus : null);
          const state = host.enabled === false ? 'disabled' : status?.state ?? 'host_offline';
          const waiting = attentionCountByHost[host.hostId] ?? 0;
          // A desktop that is online and can be controlled needs no words.
          const note = [
            state === 'reconnecting' ? t('wb.hostStatus.reconnecting')
              : state === 'disabled' ? t('wb.hostStatus.disabled')
                : state === 'host_offline' ? t('wb.hostStatus.host_offline') : '',
            host.permission === 'readonly' ? t('home.readonlyShort') : '',
          ].filter(Boolean).join(' · ');
          return (
            <ListRow
              key={host.hostId}
              icon={<span className={styles.dot} data-conn-state={state} />}
              {...filter.identity(host, note)}
              current={active}
              end={(waiting > 0 || active) && (
                <span className={styles.end}>
                  {waiting > 0 && (
                    <span data-testid={`host-switch-attn-${host.hostId}`}>
                      {t('home.waitingCount', { count: waiting })}
                    </span>
                  )}
                  {active && <IconCheck size={20} />}
                </span>
              )}
              onClick={() => {
                onClose();
                if (!active) onSelectHost(host.hostId);
              }}
              testId={`host-switch-${host.hostId}`}
            />
          );
        })}
        <ListRow
          icon={<span className={styles.add}><IconPlus size={18} /></span>}
          title={t('home.addHost')}
          onClick={() => {
            onClose();
            onAddHost();
          }}
          testId="host-switcher-add-btn"
        />
      </ListGroup>
    </BottomSheet>
  );
}

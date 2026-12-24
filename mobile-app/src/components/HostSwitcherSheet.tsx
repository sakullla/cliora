import { useMobileI18n } from '../i18n/mobileI18n';
import type { ConnectionStatus, HostProfileSummary } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { IconCheck, IconPlus } from './Icons';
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

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={t('home.switchHostTitle')}
      testId="host-switcher-sheet"
    >
      <div className={styles.list}>
        {hosts.map((host) => {
          const active = host.hostId === activeHostId;
          const st =
            connectionStatusByHost[host.hostId] ??
            (active ? connectionStatus : null);
          const state = host.enabled === false ? 'disabled' : st?.state ?? 'host_offline';
          const attn = attentionCountByHost[host.hostId] ?? 0;

          const statusLabel =
            state === 'connected'
              ? t('wb.hostStatus.connected')
              : state === 'reconnecting'
                ? t('wb.hostStatus.reconnecting')
                : state === 'disabled'
                  ? t('wb.hostStatus.disabled')
                  : t('wb.hostStatus.host_offline');

          return (
            <button
              key={host.hostId}
              type="button"
              className={`${styles.row} ${active ? styles.rowActive : ''}`}
              onClick={() => {
                onClose();
                if (!active) onSelectHost(host.hostId);
              }}
              data-testid={`host-switch-${host.hostId}`}
            >
              <span
                className={`${styles.dot} ${
                  state === 'connected'
                    ? styles.dotOnline
                    : state === 'reconnecting'
                      ? styles.dotReconnecting
                      : styles.dotOffline
                }`}
                aria-hidden="true"
              />
              <span className={styles.meta}>
                <span className={styles.name}>{host.hostName}</span>
                <span className={styles.sub}>
                  {statusLabel}
                  {host.permission === 'readonly' ? ` · ${t('perm.readonly')}` : ''}
                </span>
              </span>
              {attn > 0 && (
                <span className={styles.badge} data-testid={`host-switch-attn-${host.hostId}`}>
                  {attn}
                </span>
              )}
              {active && (
                <span className={styles.check} aria-hidden="true">
                  <IconCheck size={16} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      <button
        type="button"
        className={styles.addBtn}
        onClick={() => {
          onClose();
          onAddHost();
        }}
        data-testid="host-switcher-add-btn"
      >
        <IconPlus size={16} />
        <span>{t('home.addHost')}</span>
      </button>
    </BottomSheet>
  );
}

import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { SearchField } from '../../components/SearchField';
import { Badge, Button, Segmented, StatePanel } from '../../components/ui';
import type {
  AuditEventKind,
  AuditOutcome,
  DevicePermission,
  DevicePlatform,
  PairedDeviceRecord,
  RemoteAuditEntry,
  TransportKind,
} from '../../types/mobileRemote';
import { formatUnixSeconds } from '../remote/mobileRemoteHelpers';
import styles from './RemoteControlSettings.module.css';

type DeviceFilter = 'all' | 'online' | 'control';
type AuditFilter = 'all' | Exclude<AuditOutcome, 'allowed'>;

function useResults<F extends string>() {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<F | 'all'>('all');
  const input = useRef<HTMLInputElement>(null);
  const { t } = useTranslation();
  const empty = <StatePanel layout="inline" state="empty" icon="search"
    title={t('settings.mobileRemote.emptyFilter')}
    action={<Button size="sm" variant="secondary" onClick={() => {
      setQuery('');
      setFilter('all');
      input.current?.focus();
    }}>{t('settings.mobileRemote.clearFilter')}</Button>} />;
  return { query, setQuery, filter, setFilter, words: searchWords(query), input, empty };
}

function ResultSize({ visible, total }: { visible: number; total: number }) {
  const { t } = useTranslation();
  return <span className={styles.resultSize} role="status">
    {t('settings.mobileRemote.resultSize', { visible, total })}
  </span>;
}

type ConnectionLabels = {
  transportLabel: (kind: TransportKind) => string;
  locale: string;
};

export function PairedDevices({
  devices, active, busy, locale, platformLabel, transportLabel, onRevoke, onPermission, notice,
}: ConnectionLabels & {
  devices: PairedDeviceRecord[];
  active: Map<string, TransportKind>;
  busy: boolean;
  platformLabel: (platform: DevicePlatform) => string;
  onRevoke: (device: PairedDeviceRecord, label: string) => void;
  onPermission: (device: PairedDeviceRecord, permission: DevicePermission, label: string) => void;
  notice: ReactNode;
}) {
  const { t } = useTranslation();
  const { query, setQuery, words, filter, setFilter, input, empty } = useResults<DeviceFilter>();
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const device of devices) {
    if (names.has(device.name)) duplicates.add(device.name);
    names.add(device.name);
  }
  const rows = devices.map(device => {
    const live = active.get(device.deviceId);
    const route = live ?? device.lastTransport;
    const label = duplicates.has(device.name) ? device.name + ' · ' + device.deviceId.slice(-6) : device.name;
    const platform = platformLabel(device.platform);
    const transport = route ? transportLabel(route) : '';
    return { device, label, platform, transport, online: !!live };
  }).filter(({ device, online, label, platform, transport }) =>
    (filter !== 'online' || online) && (filter !== 'control' || device.permission === 'control')
    && matchesWords(words, label, platform, transport)
  ).sort((a, b) => Number(b.online) - Number(a.online) || b.device.lastSeenAt - a.device.lastSeenAt
    || b.device.createdAt - a.device.createdAt);
  const find = t('settings.mobileRemote.deviceFind');
  return <section className={styles.section} id="settings-mobile-devices" tabIndex={-1}>
    <div className={styles.sectionHead}>
      <div className={styles.sectionCopy}>
        <h3>{t('settings.mobileRemote.devicesTitle')}</h3>
        <p>{t('settings.mobileRemote.devicesDescription')}</p>
      </div>
    </div>
    {(devices.length > 5 || !!query || filter !== 'all') && (
      <div className={styles.filters}>
        <SearchField label={find} placeholder={find} value={query} onChange={setQuery} size="sm"
          inputRef={input} pageSearch className={styles.find} />
        <Segmented<DeviceFilter> size="sm" label={t('settings.mobileRemote.showDevices')}
          value={filter} onChange={setFilter} options={[
            { value: 'all', label: t('settings.mobileRemote.listAll') },
            { value: 'online', label: t('settings.mobileRemote.deviceOnline') },
            { value: 'control', label: t('settings.mobileRemote.permissionControl') },
          ]} />
        <ResultSize visible={rows.length} total={devices.length} />
      </div>
    )}
    {notice}
    {!devices.length ? <StatePanel layout="inline" state="empty" icon="smartphone"
      title={t('settings.mobileRemote.devicesEmptyTitle')} detail={t('settings.mobileRemote.devicesEmptyDetail')} />
      : !rows.length ? empty : <ul className={styles.list}>
        {rows.map(({ device, label, platform, transport, online }) => (
          <li key={device.deviceId} className={styles.listItem} data-paired-device={device.deviceId}>
            <span className={styles.deviceIcon} aria-hidden="true">
              <Icon name={device.platform === 'web' ? 'globe' : device.platform === 'desktop' ? 'monitor' : 'smartphone'} size={17} />
            </span>
            <div className={styles.itemMain}>
              <div className={styles.deviceTitle}>
                <strong title={label}><MatchedText text={label} query={query} /></strong>
                <span data-online={online || undefined}>
                  {online ? t('settings.mobileRemote.deviceOnline') : t('settings.mobileRemote.deviceOffline')}
                </span>
              </div>
              <div className={styles.itemMeta}>
                <span><MatchedText text={platform} query={query} /></span>
                {transport && <span><MatchedText text={transport} query={query} /></span>}
                {!online && <span>{device.lastSeenAt > 0
                  ? t('settings.mobileRemote.deviceLastSeen', { time: formatUnixSeconds(device.lastSeenAt, locale) })
                  : t('settings.mobileRemote.deviceNeverSeen')}</span>}
              </div>
            </div>
            <div className={styles.itemActions}>
              <Button variant="ghost" size="sm" className={styles.dangerBtn} disabled={busy}
                icon={<Icon name="ban" size={14} />} onClick={() => onRevoke(device, label)}>
                {t('settings.mobileRemote.revokeButton')}
              </Button>
              <Segmented<DevicePermission> size="sm"
                label={t('settings.mobileRemote.permissionGroupLabel', { name: label })}
                value={device.permission} onChange={next => onPermission(device, next, label)}
                options={[
                  { value: 'readonly', label: t('settings.mobileRemote.permissionReadonly'), disabled: busy },
                  { value: 'control', label: t('settings.mobileRemote.permissionControl'), disabled: busy },
                ]} />
            </div>
          </li>
        ))}
      </ul>}
  </section>;
}

export function RemoteAudit({
  entries, loading, failed, notice, onRefresh, transportLabel, locale, kindLabel, outcomeLabel,
}: ConnectionLabels & {
  entries: RemoteAuditEntry[];
  loading: boolean;
  failed: boolean;
  notice: ReactNode;
  onRefresh: () => void;
  kindLabel: (kind: AuditEventKind) => string;
  outcomeLabel: (outcome: AuditOutcome) => string;
}) {
  const { t } = useTranslation();
  const { query, setQuery, words, filter, setFilter, input, empty } = useResults<AuditFilter>();
  const rows = entries.map(entry => ({
    entry,
    kind: kindLabel(entry.event_kind),
    transport: entry.transport ? transportLabel(entry.transport) : '',
    outcome: outcomeLabel(entry.outcome),
    date: formatUnixSeconds(entry.timestamp, locale),
  })).filter(({ entry, kind, transport, outcome, date }) => (filter === 'all' || entry.outcome === filter)
    && matchesWords(words, kind, outcome, transport, date, entry.action, entry.device_name, entry.reason_code));
  const find = t('settings.mobileRemote.auditFind');
  const hit = (text: string) => <MatchedText text={text} query={query} />;
  return <div className={styles.panel} data-mobile-audit-view="">
    <div className={styles.filters}>
      <SearchField label={find} placeholder={find} value={query} onChange={setQuery} size="sm"
        pageSearch inputRef={input} className={styles.find} />
      <Segmented<AuditFilter> size="sm" label={t('settings.mobileRemote.showEvents')}
        value={filter} onChange={setFilter} options={[
          { value: 'all', label: t('settings.mobileRemote.listAll') },
          { value: 'denied', label: outcomeLabel('denied') },
          { value: 'failed', label: outcomeLabel('failed') },
        ]} />
      <ResultSize visible={rows.length} total={entries.length} />
      <Button variant="secondary" size="sm" disabled={loading} icon={<Icon name="refresh" size={14} />}
        onClick={onRefresh}>{t('settings.mobileRemote.refresh')}</Button>
    </div>
    {notice}
    {!entries.length ? loading ? (
      <StatePanel state="loading" title={t('settings.mobileRemote.auditLoading')} rows={4} twoLine />
    ) : !failed && (
      <StatePanel layout="inline" state="empty" icon="smartphone" title={t('settings.mobileRemote.auditEmptyTitle')} detail={t('settings.mobileRemote.auditEmptyDetail')} />
    ) : !rows.length ? empty : (
      <ul className={styles.list}>
        {rows.map(({ entry, kind, outcome, transport, date }) => (
          <li key={entry.id} className={styles.listItem} data-audit-kind={entry.event_kind}>
            <div className={styles.itemMain}>
              <div className={styles.itemTitleRow}>
                <strong>{hit(kind)}</strong>
                <Badge tone={entry.outcome === 'allowed' ? 'success' : entry.outcome === 'denied' ? 'danger' : 'warning'}>
                  {hit(outcome)}
                </Badge>
                {transport && <Badge tone="neutral">{hit(transport)}</Badge>}
                <span className={styles.eventTime}>{hit(date)}</span>
              </div>
              <div className={styles.auditMeta}>
                {entry.device_name && <span>{hit(entry.device_name)}</span>}
                {entry.action && <code>{hit(entry.action)}</code>}
                {entry.reason_code && <code>{hit(entry.reason_code)}</code>}
              </div>
            </div>
          </li>
        ))}
      </ul>
    )}
  </div>;
}

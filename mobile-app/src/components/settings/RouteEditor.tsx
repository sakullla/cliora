import { useLayoutEffect, useRef, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { EndpointCandidate, HostProfileSummary, TransportKind } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { IconArrowDown, IconArrowUp, IconTrash } from '../Icons';
import { Button, IconButton, Select } from '../ui';
import styles from './settings.module.css';

type Props = {
  host: HostProfileSummary;
  onSave: (endpoints: EndpointCandidate[]) => Promise<void>;
  onClose: () => void;
};

const TRANSPORTS: TransportKind[] = ['lan', 'tailscale', 'tunnel', 'relay'];
type Row = Pick<EndpointCandidate, 'kind' | 'url'> & { id: number };
const order = (a: Row, b: Row) => TRANSPORTS.indexOf(a.kind) - TRANSPORTS.indexOf(b.kind);
const signature = (items: Row[] | EndpointCandidate[]) => JSON.stringify(items.map(({ kind, url }) => [kind, url.trim()]));

function validUrl(raw: string) {
  if (!/^wss?:\/\//i.test(raw) || /[\s#]/.test(raw)) return false;
  try {
    return Boolean(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/** Priority is user-editable within a transport. The computer and PWA sort different transports themselves. */
export function RouteEditor({ host, onSave, onClose }: Props) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [original] = useState(() => host.endpoints.map(({ kind, url }, id) => ({ id, kind, url })).sort(order));
  const [baseline] = useState(() => signature(host.endpoints));
  const [rows, setRows] = useState(original);
  const [issue, setIssue] = useState<{ id?: number; text: string } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [saving, setSaving] = useState(false);
  const [focus, setFocus] = useState<number | null>(null);
  const fields = useRef(new Map<number, HTMLInputElement>());
  const nextId = useRef(original.length);
  const busy = useRef(false);
  const changed = signature(original) !== signature(rows);
  const conflict = baseline !== signature(host.endpoints);
  const edit = (next: Row[]) => {
    if (busy.current) return;
    setIssue(null);
    setLeaving(false);
    setRows(next);
  };
  const change = (id: number, patch: Partial<Pick<Row, 'kind' | 'url'>>) => {
    const next = rows.map(row => row.id === id ? { ...row, ...patch } : row);
    edit(patch.kind ? next.sort(order) : next);
  };
  const add = () => {
    const id = nextId.current++;
    const next: Row[] = [...rows, { id, kind: 'lan', url: '' }];
    edit(next.sort(order));
    setFocus(id);
  };
  const swap = (i: number, j: number) => {
    const next = [...rows];
    [next[i], next[j]] = [next[j], next[i]];
    edit(next);
    fields.current.get(rows[i].id)?.parentElement?.scrollIntoView({ block: 'nearest' });
  };
  const close = () => {
    if (busy.current) return;
    if (changed) setLeaving(true);
    else onClose();
  };

  useLayoutEffect(() => {
    if (focus == null) return;
    const field = fields.current.get(focus);
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: 'nearest' });
    setFocus(null);
  }, [focus]);

  const save = async () => {
    if (busy.current || leaving || conflict) return;
    if (!rows.length) return setIssue({ text: t('hosts.routeErrorEmpty') });
    const seen = new Set<string>();
    for (const row of rows) {
      const value = row.url.trim();
      const key = `${row.kind}::${value}`;
      const reason = !validUrl(value) ? t('hosts.routeErrorScheme')
        : seen.has(key) ? t('settings.routeDuplicate')
          : row.kind === 'relay' && !host.relayRoomId ? t('settings.routeRelay') : null;
      if (reason) {
        setIssue({ id: row.id, text: reason });
        setFocus(row.id);
        return;
      }
      seen.add(key);
    }
    busy.current = true;
    setSaving(true);
    setIssue(null);
    try {
      await onSave(rows.map(({ kind, url }, priority) => ({ kind, url: url.trim(), priority })));
    } catch (err) {
      setIssue({ text: errorText(err) });
      setSaving(false);
      busy.current = false;
    }
  };

  return (
    <BottomSheet
      open
      onClose={close}
      dismissible={!saving}
      title={t('settings.routes')}
      subtitle={host.hostName}
      testId="settings-routes-sheet"
      footer={leaving ? (
        <div className={styles.routeActions}>
          <p role="alert">{t('settings.discardRoutes')}</p>
          <div className={styles.actions}>
            <Button onClick={() => setLeaving(false)} data-testid="settings-route-keep">{t('settings.keepEditing')}</Button>
            <Button variant="danger" onClick={onClose} data-testid="settings-route-discard">{t('settings.discard')}</Button>
          </div>
        </div>
      ) : (
        <div className={styles.routeActions}>
          {(issue || (conflict && !saving)) && (
            <p className={styles.error} role="alert" id="route-error">{conflict ? t('settings.routesChanged') : issue?.text}</p>
          )}
          <div className={styles.actions}>
            <Button onClick={add} disabled={saving || rows.length >= 256} data-testid="settings-route-add">{t('settings.addRoute')}</Button>
            <Button variant="primary" disabled={saving || conflict} onClick={() => void save()} data-testid="settings-routes-save">
              {t(saving ? 'settings.routeSaving' : 'common.save')}
            </Button>
          </div>
        </div>
      )}
    >
      <div className={styles.stack} inert={leaving || saving}>
        {rows.some((row, i) => rows[i + 1]?.kind === row.kind) && (
          <p className={styles.text}>{t('settings.routeOrder')}</p>
        )}
        {rows.map((row, index) => {
          const up = rows[index - 1]?.kind === row.kind;
          const down = rows[index + 1]?.kind === row.kind;
          return (
            <div key={row.id} className={styles.route} data-testid="settings-route">
              <div className={styles.routeHead}>
                <Select
                  label={t('hosts.routeKindLabel')}
                  value={row.kind}
                  options={TRANSPORTS.map(value => ({ value, label: t(`transport.${value}`),
                    disabled: value === 'relay' && !host.relayRoomId,
                    note: value === 'relay' && !host.relayRoomId ? t('settings.routeRelay') : undefined,
                  }))}
                  onChange={kind => change(row.id, { kind })}
                />
                <div className={styles.routeTools}>
                  {(up || down) && <>
                    <IconButton label={t('settings.routeUp')} disabled={!up} onClick={() => swap(index, index - 1)} testId="settings-route-up">
                      <IconArrowUp size={18} />
                    </IconButton>
                    <IconButton label={t('settings.routeDown')} disabled={!down} onClick={() => swap(index, index + 1)} testId="settings-route-down">
                      <IconArrowDown size={18} />
                    </IconButton>
                  </>}
                  <IconButton label={t('common.delete')} onClick={() => edit(rows.filter(item => item.id !== row.id))} testId="settings-route-delete">
                    <IconTrash size={18} />
                  </IconButton>
                </div>
              </div>
              <input
                ref={node => { if (node) fields.current.set(row.id, node); else fields.current.delete(row.id); }}
                className={styles.field}
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={row.url}
                onChange={event => change(row.id, { url: event.target.value })}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.blur();
                  }
                }}
                aria-label={t('hosts.routeUrlLabel')}
                aria-invalid={issue?.id === row.id || undefined}
                aria-describedby={issue?.id === row.id ? 'route-error' : undefined}
                placeholder="ws://192.168.1.20:37219/ws"
              />
            </div>
          );
        })}
      </div>
    </BottomSheet>
  );
}

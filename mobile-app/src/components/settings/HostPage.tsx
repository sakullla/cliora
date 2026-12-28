import { useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { mobileApi } from '../../lib/mobileClient';
import type { ConnectionStatus, HostProfileSummary, RouteAttemptSummary, TransportKind } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { IconTrash } from '../Icons';
import type { SettingsScreenProps } from '../SettingsScreen';
import { Button, IconButton, ListGroup, ListRow, Page, PageHeader, Select, SwitchRow } from '../ui';
import { hostProblem, hostState, hostSummary } from './hostState';
import styles from './settings.module.css';
import { stopHostPush } from './webPush';

type HostPageProps = Pick<
  SettingsScreenProps,
  | 'hosts' | 'activeHostId' | 'onBack' | 'onSelectHost' | 'onConnectHost' | 'onToggleHostEnabled'
  | 'onUpdateHostEndpoints' | 'onRemoveHost' | 'onToast'
> & {
  host: HostProfileSummary;
  status: ConnectionStatus | null;
  /** Called after the host is gone, also when this page was left while that happened. */
  onRemoved: () => void;
};

const TRANSPORTS: TransportKind[] = ['lan', 'tailscale', 'tunnel', 'relay'];

function isWsUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'ws:' || url.protocol === 'wss:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function HostPage({
  host, status, hosts, activeHostId, onBack, onSelectHost, onConnectHost, onToggleHostEnabled, onUpdateHostEndpoints,
  onRemoveHost, onRemoved, onToast,
}: HostPageProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<'routes' | 'diagnostics' | 'remove' | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  /** Push could not be stopped and the sheet says so: the next tap removes the host all the same. */
  const [pushWarned, setPushWarned] = useState(false);
  const [removing, setRemoving] = useState<'waiting' | 'committed' | null>(null);
  /** The step before a host is disconnected or removed. Aborting it keeps the host; null once there is no way back. */
  const waiting = useRef<{ action: 'disable' | 'remove'; abort: AbortController } | null>(null);
  /** The same as `removing === 'committed'`, for a tap that comes before the sheet shows it. */
  const committed = useRef(false);
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      waiting.current?.abort.abort();
    };
  }, []);
  const state = hostState(host, status);
  const enabled = host.enabled !== false;

  const run = async (action: () => Promise<unknown> | unknown) => {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  /** Ends push first. Null when the reader called it off meanwhile, which has then been said. */
  const stopPush = async (action: 'disable' | 'remove') => {
    const abort = new AbortController();
    waiting.current = { action, abort };
    const push = await stopHostPush(host, status, hosts.length === 1, abort.signal);
    waiting.current = null;
    if (!abort.signal.aborted) return push;
    const kept = t(action === 'remove' ? 'settings.removeCancelled' : 'settings.disableCancelled', { name: host.hostName });
    onToast(push === 'stopped' ? `${kept} ${t('settings.webPushStoppedReopen')}` : kept);
    return null;
  };

  const toggle = async (next: boolean) => {
    const push = next ? 'none' : await stopPush('disable');
    if (!push) return;
    try {
      await onToggleHostEnabled(host.hostId, next);
    } catch (err) {
      const message = errorText(err);
      onToast(push === 'stopped' ? `${message} ${t('settings.webPushStopped')}` : message);
      return;
    }
    if (push === 'stopped') onToast(t('settings.webPushStopped'));
    if (push === 'failed') onToast(t('settings.webPushStopFailed'));
    if (push === 'unknown') onToast(t('settings.webPushStopUnknown'));
  };

  const openRemove = () => {
    setRemoveError(null);
    setPushWarned(false);
    setSheet('remove');
  };

  const closeRemove = () => {
    if (committed.current) return;
    if (waiting.current?.action === 'remove') waiting.current.abort.abort();
    setSheet(null);
  };

  const remove = async () => {
    setRemoveError(null);
    setRemoving('waiting');
    const push = await stopPush('remove');
    if (!push) return;
    if (!pushWarned && (push === 'failed' || push === 'unknown')) {
      setPushWarned(true);
      setRemoveError(t(push === 'failed' ? 'settings.webPushStopFailed' : 'settings.webPushStopUnknown'));
      return;
    }
    committed.current = true;
    setRemoving('committed');
    try {
      await onRemoveHost(host.hostId);
      // The app reports a failure in a toast instead of throwing, so look whether the host is gone.
      if ((await mobileApi.listHosts()).hosts.some(({ hostId }) => hostId === host.hostId)) {
        throw new Error(t('settings.removeHostFailed'));
      }
    } catch (err) {
      const message = errorText(err);
      const text = push === 'stopped' ? `${message} ${t('settings.webPushStopped')}` : message;
      if (left.current) onToast(text);
      else setRemoveError(text);
      return;
    }
    onRemoved();
  };

  return (
    <Page
      header={<PageHeader title={host.hostName} onBack={onBack} backTestId="settings-back-btn" />}
      testId="settings-host-page"
    >
      <ListGroup>
        <ListRow
          icon={<span className={styles.dot} data-state={state} />}
          title={hostSummary(host, status, t)}
          note={hostProblem(host, status, t)}
          wrapNote
          testId="settings-host-state"
        />
        <SwitchRow
          title={t('settings.connectHost')}
          note={t('settings.connectHostHint')}
          checked={enabled}
          disabled={busy}
          onChange={(next) => void run(() => toggle(next))}
          testId="settings-host-enabled"
        />
        {enabled && state !== 'connected' && state !== 'revoked' && (
          <ListRow
            title={t('conn.retryNow')}
            disabled={busy}
            onClick={() => void run(() => onConnectHost(host.hostId))}
            testId="settings-host-retry"
          />
        )}
        {host.hostId !== activeHostId && (
          <ListRow
            title={t('hosts.switchBtn')}
            onClick={() => onSelectHost(host.hostId)}
            testId="settings-host-switch"
          />
        )}
      </ListGroup>

      <ListGroup>
        <ListRow
          title={t('settings.routes')}
          end={String(host.endpoints.length)}
          onClick={() => setSheet('routes')}
          testId="settings-host-routes"
        />
        <ListRow
          title={t('settings.diagnostics')}
          onClick={() => setSheet('diagnostics')}
          testId="settings-host-diagnostics"
        />
      </ListGroup>

      <ListGroup>
        <ListRow
          title={t('settings.removeHost')}
          danger
          onClick={openRemove}
          testId="settings-host-remove"
        />
      </ListGroup>

      <BottomSheet
        open={sheet === 'routes'}
        onClose={() => setSheet(null)}
        title={t('settings.routes')}
        testId="settings-routes-sheet"
      >
        <RouteEditor
          host={host}
          onSave={async (endpoints) => {
            await onUpdateHostEndpoints(host.hostId, endpoints);
            setSheet(null);
            onToast(t('settings.routesSaved'));
          }}
        />
      </BottomSheet>

      <BottomSheet
        open={sheet === 'diagnostics'}
        onClose={() => setSheet(null)}
        title={t('settings.diagnostics')}
        testId="host-diagnostics-panel"
      >
        <Diagnostics status={status} />
      </BottomSheet>

      <BottomSheet
        open={sheet === 'remove'}
        onClose={closeRemove}
        dismissible={removing !== 'committed'}
        title={t('settings.removeHostTitle', { name: host.hostName })}
        role="alertdialog"
        testId="settings-remove-sheet"
      >
        <div className={styles.stack}>
          <p className={styles.text}>{t('settings.removeHostConfirm')}</p>
          {removeError && <p className={styles.error} role="alert">{removeError}</p>}
          <div className={styles.actions}>
            {removing !== 'committed' && (
              <Button onClick={closeRemove}>{t('common.cancel')}</Button>
            )}
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => void run(remove).finally(() => {
                committed.current = false;
                setRemoving(null);
              })}
              data-testid="settings-remove-confirm"
            >
              {t(removing === 'committed'
                ? 'settings.removingHost'
                : removing === 'waiting'
                  ? 'settings.removeHostWaiting'
                  : pushWarned ? 'settings.removeHostAnyway' : 'common.remove')}
            </Button>
          </div>
        </div>
      </BottomSheet>
    </Page>
  );
}

type RouteEditorProps = {
  host: HostProfileSummary;
  onSave: (endpoints: Array<{ kind: TransportKind; url: string; priority: number }>) => Promise<void>;
};

/** Mounted with the sheet, so every opening starts from the saved addresses. */
function RouteEditor({ host, onSave }: RouteEditorProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [rows, setRows] = useState(() => host.endpoints.map(({ kind, url }, id) => ({ id, kind, url })));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const change = (id: number, patch: { kind?: TransportKind; url?: string }) => {
    setError(null);
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const save = async () => {
    const filled = rows.map((row) => ({ kind: row.kind, url: row.url.trim() })).filter((row) => row.url);
    if (!filled.length) return setError(t('hosts.routeErrorEmpty'));
    if (filled.some((row) => !isWsUrl(row.url))) return setError(t('hosts.routeErrorScheme'));
    setBusy(true);
    try {
      await onSave(filled.map((row, priority) => ({ ...row, priority })));
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className={styles.stack} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {rows.map((row) => (
        <div key={row.id} className={styles.route} data-testid="settings-route">
          <div className={styles.routeHead}>
            <Select
              label={t('hosts.routeKindLabel')}
              value={row.kind}
              options={TRANSPORTS.map((value) => ({ value, label: t(`transport.${value}`) }))}
              onChange={(kind) => change(row.id, { kind })}
            />
            <IconButton
              label={t('common.delete')}
              onClick={() => { setError(null); setRows((prev) => prev.filter(({ id }) => id !== row.id)); }}
            >
              <IconTrash size={18} />
            </IconButton>
          </div>
          <input
            className={styles.field}
            type="text"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={row.url}
            onChange={(event) => change(row.id, { url: event.target.value })}
            aria-label={t('hosts.routeUrlLabel')}
            placeholder="ws://192.168.1.20:37219/ws"
          />
        </div>
      ))}
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.actions}>
        <Button
          onClick={() => setRows((prev) => [
            ...prev, { id: Math.max(-1, ...prev.map(({ id }) => id)) + 1, kind: 'lan', url: '' },
          ])}
          data-testid="settings-route-add"
        >
          {t('settings.addRoute')}
        </Button>
        <Button type="submit" variant="primary" disabled={busy} data-testid="settings-routes-save">
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}

const OUTCOMES = ['connected', 'host_offline', 'failed', 'skipped'] as const;

function Diagnostics({ status }: { status: ConnectionStatus | null }) {
  const { t, locale } = useMobileI18n();
  const time = (seconds: number | null | undefined) => {
    if (!seconds || !Number.isFinite(seconds)) return t('common.none');
    return new Date(seconds > 1e12 ? seconds : seconds * 1000)
      .toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };
  const outcome = (attempt: RouteAttemptSummary) => {
    const known = OUTCOMES.find((item) => item === attempt.outcome);
    return known ? t(`hosts.routeOutcome.${known}`) : attempt.outcome;
  };
  const attempts = status?.routeAttempts ?? [];
  return (
    <>
      <ListGroup>
        <ListRow
          title={t('settings.currentRoute')}
          note={status?.activeEndpoint || t('transport.offline')}
          wrapNote
          testId="diag-active-endpoint"
        />
        <ListRow title={t('settings.lastResponseAt')} end={time(status?.lastResponseAt)} testId="diag-last-response" />
        {status?.retryAt ? (
          <ListRow title={t('settings.retryAt')} end={time(status.retryAt)} testId="diag-retry-at" />
        ) : null}
        {status?.reason && <ListRow title={t('settings.reason')} note={status.reason} wrapNote testId="diag-reason" />}
      </ListGroup>
      {attempts.length > 0 && (
        <ListGroup title={t('settings.routeAttempts')} testId="diag-route-attempts">
          {attempts.map((attempt, index) => (
            <ListRow
              key={`${attempt.url}-${index}`}
              title={t(`transport.${attempt.kind}`)}
              note={[attempt.url, attempt.outcome !== 'connected' && attempt.detail].filter(Boolean).join(' · ')}
              wrapNote
              end={outcome(attempt)}
              testId={`diag-attempt-${attempt.kind}`}
            />
          ))}
        </ListGroup>
      )}
    </>
  );
}

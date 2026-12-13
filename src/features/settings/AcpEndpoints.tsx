import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { confirmAction } from '../../lib/confirm';
import { acp, nativeAvailable } from '../../lib/native';
import type { AcpEndpointSettings, AcpEndpointSummary, EndpointTest } from '../../types/acp';
import { Badge, Button, IconButton, Segmented } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { SettingsSubView } from './SettingsLayout';
import styles from './RemoteHosts.module.css';

/**
 * HTTP and WebSocket ACP endpoints. One row names the transport, the host and the
 * credential *reference*; the value stays in this device's credential store and is
 * read for one connection only. A test opens a real conversation over the endpoint
 * and closes it again, so the state shown is what the endpoint really answered,
 * including which certificate check failed.
 */
type Draft = { id: string; name: string; kind: 'http' | 'websocket'; url: string; auth: 'none' | 'bearer'; credentialReference: string; http2PriorKnowledge: boolean };

const emptyDraft: Draft = { id: '', name: '', kind: 'http', url: '', auth: 'none', credentialReference: '', http2PriorKnowledge: false };

function draftFrom(row: AcpEndpointSummary): Draft {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    url: row.url,
    auth: row.auth,
    credentialReference: row.credentialReference ?? '',
    http2PriorKnowledge: row.http2PriorKnowledge,
  };
}

function errorText(error: unknown, fallback: string) {
  if (typeof error === 'string') return error;
  const value = error as { message?: string; action?: string } | null;
  return [value?.message || fallback, value?.action].filter(Boolean).join(' · ');
}

function addressLabel(row: AcpEndpointSummary) {
  return `${row.kind === 'websocket' ? 'WS' : 'HTTP'} · ${row.host}`;
}

/** What a finished test says: the negotiation result, or the failure with its reason. */
function testDetail(t: { (key: string): string; (key: string, options: Record<string, unknown>): string }, result: EndpointTest) {
  if (!result.ok) {
    const certificate = result.certificate ? ` ${t(`sessions.acpTransportCertificate_${result.certificate}`)}` : '';
    return `${result.error ?? t('settings.acpEndpoints.testFailed')}${certificate}`;
  }
  const transport = result.transport;
  const parts = [
    transport ? t(`sessions.acpTransportKind_${transport.kind}`) : '',
    transport?.host ?? '',
    result.agent ?? t('sessions.acpDiagnosticsAgentUnknown'),
    result.protocolVersion ? `ACP v${result.protocolVersion}` : '',
  ];
  return parts.filter(Boolean).join(' · ');
}

export function AcpEndpoints() {
  const { t } = useTranslation();
  const [rows, setRows] = useState<AcpEndpointSummary[]>([]);
  const [loaded, setLoaded] = useState(!nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [tests, setTests] = useState<Record<string, EndpointTest | 'running'>>({});
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function reload() {
    if (!nativeAvailable) return;
    try {
      const list = await acp.endpoints();
      setRows(Array.isArray(list) ? list : []);
      setLoadError('');
    } catch {
      setLoadError(t('settings.acpEndpoints.loadFailed'));
    } finally {
      setLoaded(true);
    }
  }
  useEffect(() => { void reload(); }, []);

  async function test(row: AcpEndpointSummary) {
    setTests((old) => ({ ...old, [row.id]: 'running' }));
    try {
      const result = await acp.testEndpoint(row.id);
      if (!mounted.current) return;
      setTests((old) => ({ ...old, [row.id]: result }));
    } catch (error) {
      if (!mounted.current) return;
      setTests((old) => ({
        ...old,
        [row.id]: { ok: false, transport: null, agent: null, protocolVersion: null, services: null, error: errorText(error, t('settings.acpEndpoints.testFailed')), certificate: null },
      }));
    }
  }

  async function remove(row: AcpEndpointSummary) {
    const accepted = await confirmAction(t('settings.acpEndpoints.deleteMessage'), () => true, { title: t('settings.acpEndpoints.deleteTitle', { name: row.name }), confirmLabel: t('settings.acpEndpoints.delete'), destructive: true });
    if (!accepted) return;
    try {
      await acp.deleteEndpoint(row.id);
      setRows((items) => items.filter((item) => item.id !== row.id));
      setNotice(t('settings.acpEndpoints.deleted'));
    } catch (error) {
      setTests((old) => ({ ...old, [row.id]: { ok: false, transport: null, agent: null, protocolVersion: null, services: null, error: errorText(error, t('settings.acpEndpoints.deleteFailed')), certificate: null } }));
    }
  }

  if (editing) {
    return <section className={styles.panel} id="acp-endpoint-settings" aria-label={t('settings.acpEndpoints.title')}>
      <SettingsSubView
        title={editing.id ? t('settings.acpEndpoints.edit') : t('settings.acpEndpoints.add')}
        hint={t('settings.acpEndpoints.hint')}
        onBack={() => setEditing(null)}
        backDisabled={editorBusy}
      >
        <EndpointEditor
          draft={editing}
          onCancel={() => setEditing(null)}
          onBusyChange={setEditorBusy}
          onSaved={() => { setEditing(null); setNotice(t('settings.acpEndpoints.saved')); void reload(); }}
        />
      </SettingsSubView>
    </section>;
  }

  return <section className={styles.panel} id="acp-endpoint-settings" aria-labelledby="acp-endpoints-title">
    <header className={styles.head}>
      <div>
        <h2 id="acp-endpoints-title">{t('settings.acpEndpoints.title')}</h2>
        <p>{t('settings.acpEndpoints.description')}</p>
        {rows.length > 0 && <p className={styles.hostCount}>{t('settings.acpEndpoints.count', { count: rows.length })}</p>}
      </div>
      <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => setEditing({ ...emptyDraft })}>{t('settings.acpEndpoints.add')}</Button>
    </header>
    {notice && <StatusBanner tone="success" autoDismissMs={5000} onDismiss={() => setNotice('')}>{notice}</StatusBanner>}
    {loadError && <div className={styles.error} role="alert"><span>{loadError}</span><Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void reload()}>{t('settings.acpEndpoints.retry')}</Button></div>}
    {loaded && !loadError && !rows.length && <div className={styles.empty}>
      <span className={styles.emptyGlyph} aria-hidden="true"><Icon name="plug" size={22} /></span>
      <strong>{t('settings.acpEndpoints.emptyTitle')}</strong>
      <p>{t('settings.acpEndpoints.emptyDetail')}</p>
      <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => setEditing({ ...emptyDraft })}>{t('settings.acpEndpoints.add')}</Button>
    </div>}
    {rows.length > 0 && <ul className={styles.list} aria-label={t('settings.acpEndpoints.title')}>
      {rows.map((row) => {
        const status = tests[row.id];
        const state = status === 'running' ? 'running' : status ? (status.ok ? 'ok' : 'failed') : 'untested';
        return <li key={row.id} className={styles.host} data-connection={state}>
          <span className={styles.hostGlyph} aria-hidden="true"><Icon name="plug" size={16} /></span>
          <span className={styles.hostCopy}>
            <strong title={row.name}>{row.name}</strong>
            <span className={styles.hostMeta}>
              <code title={row.url}>{addressLabel(row)}</code>
              <Badge tone="neutral"><Icon name="plug" size={12} />{t(row.kind === 'websocket' ? 'settings.acpEndpoints.kindWebsocket' : 'settings.acpEndpoints.kindHttp')}</Badge>
              <Badge tone={row.auth === 'bearer' ? 'neutral' : 'warning'}><Icon name={row.auth === 'bearer' ? 'lock' : 'alert'} size={12} />{t(row.auth === 'bearer' ? 'settings.acpEndpoints.authBearer' : 'settings.acpEndpoints.authNone')}</Badge>
              {/* The address itself never carries a secret; this is the host the user configured. */}
              <span className={styles.path} title={row.url}>{row.secure ? t('settings.acpEndpoints.secure') : t('settings.acpEndpoints.loopbackOnly')}</span>
            </span>
            {status && status !== 'running' && <span className={styles.result} data-tone={status.ok ? 'ok' : 'failed'} role="status">
              <Icon name={status.ok ? 'check' : 'alert'} size={12} />{testDetail(t, status)}
            </span>}
          </span>
          <span className={styles.hostActions}>
            <Button disabled={status === 'running'} loading={status === 'running'} icon={<Icon name="refresh" size={14} />} onClick={() => void test(row)}>
              {status === 'running' ? t('settings.acpEndpoints.testing') : t('settings.acpEndpoints.test')}
            </Button>
            <IconButton aria-label={`${t('settings.acpEndpoints.edit')} ${row.name}`} title={t('settings.acpEndpoints.edit')} icon={<Icon name="pencil" size={15} />} onClick={() => setEditing(draftFrom(row))} />
            <IconButton className={styles.danger} aria-label={`${t('settings.acpEndpoints.delete')} ${row.name}`} title={t('settings.acpEndpoints.delete')} icon={<Icon name="trash" size={15} />} onClick={() => void remove(row)} />
          </span>
        </li>;
      })}
    </ul>}
  </section>;
}

function EndpointEditor({ draft: initial, onCancel, onSaved, onBusyChange }: {
  draft: Draft;
  onCancel: () => void;
  onSaved: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState<'' | 'save' | 'test'>('');
  const [result, setResult] = useState<EndpointTest | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{ id: string } | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  useEffect(() => { nameRef.current?.focus(); }, []);
  useEffect(() => { onBusyChange?.(busy !== ''); }, [busy, onBusyChange]);

  const settings = (): AcpEndpointSettings => ({
    id: draft.id,
    name: draft.name.trim(),
    kind: draft.kind,
    url: draft.url.trim(),
    auth: draft.auth,
    credentialReference: draft.auth === 'bearer' ? draft.credentialReference.trim() : null,
    http2PriorKnowledge: draft.http2PriorKnowledge,
  });

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy('save');
    setError('');
    try {
      const row = await acp.saveEndpoint(settings());
      setSaved({ id: row.id });
      setBusy('');
      onSaved();
    } catch (failure) {
      setError(errorText(failure, t('settings.acpEndpoints.saveFailed')));
      setBusy('');
    }
  }

  async function test() {
    setBusy('test');
    setError('');
    setResult(null);
    try {
      // The test runs the stored row: save first so the endpoint the test opens is
      // exactly the endpoint a later session would use.
      const row = saved ?? await acp.saveEndpoint(settings());
      setSaved({ id: row.id });
      setResult(await acp.testEndpoint(row.id));
    } catch (failure) {
      setError(errorText(failure, t('settings.acpEndpoints.testFailed')));
    } finally {
      setBusy('');
    }
  }

  return <form className={styles.editor} onSubmit={save} aria-label={t('settings.acpEndpoints.title')} id={formId}>
    <label className={styles.field}><span>{t('settings.acpEndpoints.name')}</span>
      <input ref={nameRef} value={draft.name} maxLength={120} placeholder={t('settings.acpEndpoints.namePlaceholder')} onChange={(event) => setDraft({ ...draft, name: event.target.value })} required />
    </label>
    <div className={styles.field}><span>{t('settings.acpEndpoints.kind')}</span>
      <Segmented label={t('settings.acpEndpoints.kind')} value={draft.kind} onChange={(kind) => setDraft({ ...draft, kind })} options={[
        { value: 'http', label: t('settings.acpEndpoints.kindHttp') },
        { value: 'websocket', label: t('settings.acpEndpoints.kindWebsocket') },
      ]} />
    </div>
    <label className={styles.field}><span>{t('settings.acpEndpoints.url')}</span>
      <input value={draft.url} maxLength={2048} placeholder={draft.kind === 'websocket' ? 'wss://host/acp' : 'https://host/acp'} spellCheck={false} onChange={(event) => setDraft({ ...draft, url: event.target.value })} required />
      <small>{t('settings.acpEndpoints.urlHint')}</small>
    </label>
    <div className={styles.field}><span>{t('settings.acpEndpoints.auth')}</span>
      <Segmented label={t('settings.acpEndpoints.auth')} value={draft.auth} onChange={(auth) => setDraft({ ...draft, auth })} options={[
        { value: 'none', label: t('settings.acpEndpoints.authNone') },
        { value: 'bearer', label: t('settings.acpEndpoints.authBearer') },
      ]} />
    </div>
    {draft.auth === 'bearer' && <label className={styles.field}><span>{t('settings.acpEndpoints.credentialReference')}</span>
      <input value={draft.credentialReference} maxLength={200} placeholder="connection-…" spellCheck={false} onChange={(event) => setDraft({ ...draft, credentialReference: event.target.value })} required />
      <small>{t('settings.acpEndpoints.credentialHint')}</small>
    </label>}
    {draft.url.trim().startsWith('http://') && <label className={styles.field}>
      <span>{t('settings.acpEndpoints.priorKnowledge')}</span>
      <span className={styles.hint}>
        <input type="checkbox" checked={draft.http2PriorKnowledge} onChange={(event) => setDraft({ ...draft, http2PriorKnowledge: event.target.checked })} />
        {t('settings.acpEndpoints.priorKnowledgeHint')}
      </span>
    </label>}
    {error && <div className={styles.error} role="alert"><span>{error}</span></div>}
    {result && <div className={styles.result} data-tone={result.ok ? 'ok' : 'failed'} role="status">
      <Icon name={result.ok ? 'check' : 'alert'} size={12} />{testDetail(t, result)}
    </div>}
    <div className={styles.footer}>
      <Button type="button" onClick={onCancel} disabled={busy !== ''}>{t('settings.acpEndpoints.cancel')}</Button>
      <Button type="button" onClick={() => void test()} loading={busy === 'test'} disabled={busy === 'save'} icon={<Icon name="plug" size={14} />}>{t('settings.acpEndpoints.test')}</Button>
      <Button type="submit" variant="primary" loading={busy === 'save'} disabled={busy === 'test'}>{t('settings.acpEndpoints.save')}</Button>
    </div>
  </form>;
}

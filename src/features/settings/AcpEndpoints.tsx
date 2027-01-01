import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { matchesWords, MatchedText, searchWords } from '../../components/MatchedText';
import { RowMenu } from '../../components/RowMenu';
import { Icon } from '../../components/Icon';
import { confirmAction } from '../../lib/confirm';
import { acp, nativeAvailable } from '../../lib/native';
import type { AcpEndpointSettings, AcpEndpointSummary, EndpointTest } from '../../types/acp';
import { Button, IconButton, SearchField, Segmented, StatePanel } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { ConnectionDialog, type ConnectionBusy } from './ConnectionDialog';
import { endpointAddress, validConnectionReference } from './endpointAddress';
import endpoint from './AcpEndpoints.module.css';
import styles from './RemoteHosts.module.css';
import { errorMessage, withNextStep } from '../../lib/feedback';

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
  return withNextStep(errorMessage(error, '') || fallback, error);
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

export function AcpEndpoints({ hidden = false, onSubViewChange }: { hidden?: boolean; onSubViewChange?: (active: boolean) => void } = {}) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<AcpEndpointSummary[]>([]);
  const [loaded, setLoaded] = useState(!nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [tests, setTests] = useState<Record<string, EndpointTest | 'running'>>({});
  const [deleteError, setDeleteError] = useState<{ id: string; message: string } | null>(null);
  const sequence = useRef(0);
  const section = useRef<HTMLElement>(null);
  const words = searchWords(query);
  const kindName = (kind: Draft['kind']) => t(kind === 'websocket' ? 'settings.acpEndpoints.kindWebsocket' : 'settings.acpEndpoints.kindHttp');
  const visible = rows.filter(row => matchesWords(words, row.name, row.host, kindName(row.kind), row.url));

  async function reload() {
    if (!nativeAvailable) return;
    const current = ++sequence.current;
    setLoaded(false);
    setLoadError('');
    try {
      const list = await acp.endpoints();
      if (current === sequence.current) setRows(Array.isArray(list) ? list : []);
    } catch (error) {
      if (current === sequence.current) setLoadError(errorText(error, t('settings.acpEndpoints.loadFailed')));
    } finally {
      if (current === sequence.current) setLoaded(true);
    }
  }
  useEffect(() => {
    void reload();
    return () => { ++sequence.current; };
  }, []);

  function status(id: string, value: EndpointTest | 'running' | null) {
    setTests(old => {
      const next = { ...old };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }

  async function test(row: AcpEndpointSummary) {
    status(row.id, 'running');
    setDeleteError(null);
    try {
      status(row.id, await acp.testEndpoint(row.id));
    } catch (error) {
      status(row.id, { ok: false, transport: null, agent: null, protocolVersion: null, services: null,
        error: errorText(error, t('settings.acpEndpoints.testFailed')), certificate: null });
    }
  }

  function focus(id?: string) {
    requestAnimationFrame(() => {
      const root = section.current;
      const row = id && root?.querySelector<HTMLElement>('[data-endpoint-id="' + CSS.escape(id) + '"]');
      const target = row ? row.querySelector('button') : root?.querySelector<HTMLElement>('input,button');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
    });
  }

  function saved(row: AcpEndpointSummary, tested: EndpointTest | null) {
    setEditing(null);
    setRows(current => current.some(item => item.id === row.id)
      ? current.map(item => item.id === row.id ? row : item) : [...current, row]);
    setQuery('');
    setDeleteError(null);
    setNotice(t('settings.acpEndpoints.saved'));
    status(row.id, tested);
    focus(row.id);
  }

  async function remove(row: AcpEndpointSummary, index: number) {
    if (deleting || !await confirmAction(t('settings.acpEndpoints.deleteMessage'), () => !!section.current, {
      title: t('settings.acpEndpoints.deleteTitle', { name: row.name }), confirmLabel: t('settings.acpEndpoints.delete'), destructive: true,
    })) return;
    setDeleteError(null);
    setDeleting(row.id);
    try {
      await acp.deleteEndpoint(row.id);
      setRows(items => items.filter(item => item.id !== row.id));
      status(row.id, null);
      setNotice(t('settings.acpEndpoints.deleted'));
      if (rows.length === 1) setQuery('');
      focus((visible[index + 1] ?? visible[index - 1])?.id);
    } catch (error) {
      setDeleteError({ id: row.id, message: errorText(error, t('settings.acpEndpoints.deleteFailed')) });
    } finally { setDeleting(''); }
  }

  const add = <Button size="sm" icon={<Icon name="plus" size={14} />} disabled={!!deleting || !nativeAvailable}
    onClick={() => setEditing(emptyDraft)}>{t('settings.acpEndpoints.add')}</Button>;

  const inSubView = Boolean(editing);
  const onSubViewChangeRef = useRef(onSubViewChange);
  onSubViewChangeRef.current = onSubViewChange;
  useLayoutEffect(() => {
    onSubViewChangeRef.current?.(inSubView);
  }, [inSubView]);
  useLayoutEffect(() => () => {
    onSubViewChangeRef.current?.(false);
  }, []);
  return <section ref={section} tabIndex={-1} className={styles.panel} id="acp-endpoint-settings" aria-labelledby="acp-endpoints-title" hidden={hidden || undefined}>
    <div className={styles.panel} hidden={inSubView}>
    <header className={styles.head}>
      <div className={styles.headLine}>
        <h2 id="acp-endpoints-title">{t('settings.acpEndpoints.title')}</h2>
        {!!rows.length && <span className={styles.hostCount}>{t('settings.acpEndpoints.count', { count: rows.length })}</span>}
      </div>
      {!!rows.length && add}
    </header>
    {notice && <StatusBanner tone="success" autoDismissMs={5000} onDismiss={() => setNotice('')}>{notice}</StatusBanner>}
    {loadError && <StatePanel layout="inline" state="error" title={loadError} action={
      <Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void reload()}>{t('settings.acpEndpoints.retry')}</Button>
    } />}
    {!loaded && <StatePanel state="loading" title={t('common.loading.note')} rows={3} twoLine />}
    {loaded && !loadError && !rows.length && <StatePanel layout="inline" state="empty" icon="plug"
      title={t('settings.acpEndpoints.emptyTitle')} detail={t('settings.acpEndpoints.emptyDetail')} action={add} />}
    {(rows.length > 4 || !!query) && <SearchField type="search" size="sm" pageSearch label={t('settings.acpEndpoints.search')}
      value={query} onChange={setQuery} placeholder={t('settings.acpEndpoints.search')} />}
    {!!rows.length && !visible.length && <StatePanel state="no-results" layout="inline" action={
      <Button size="sm" onClick={() => setQuery('')}>{t('common.search.clear')}</Button>
    } />}
    {!!visible.length && <ul className={styles.list} aria-label={t('settings.acpEndpoints.title')}>
      {visible.map((row, index) => {
        const result = tests[row.id];
        const running = result === 'running';
        const state = running ? 'running' : result ? (result.ok ? 'ok' : 'failed') : 'untested';
        const locked = running || deleting === row.id;
        const edit = () => setEditing(draftFrom(row));
        const testLabel = t(running ? 'settings.acpEndpoints.testing' : 'settings.acpEndpoints.test');
        return <li key={row.id} className={styles.host} data-connection={state} data-endpoint-id={row.id}>
          <span className={styles.hostGlyph} aria-hidden="true"><Icon name="plug" size={16} /></span>
          <div className={styles.hostCopy}>
            <button type="button" className={endpoint.name} title={row.name} disabled={locked}
              aria-label={t('settings.acpEndpoints.edit') + ' ' + row.name} onClick={edit}><MatchedText text={row.name} query={query} /></button>
            <div className={styles.hostMeta}>
              <span className={endpoint.address} title={row.url}><MatchedText text={row.host} query={query} /></span>
              <span><MatchedText text={kindName(row.kind)} query={query} /></span>
              <span className={endpoint.auth} data-warning={!row.secure || undefined}>
                <Icon name={row.secure ? 'lock' : 'alert'} size={12} />
                {row.secure ? t('settings.acpEndpoints.secure') : t('settings.acpEndpoints.loopbackOnly')}
              </span>
              <span>{t(row.auth === 'none' ? 'settings.acpEndpoints.authNone' : 'settings.acpEndpoints.authBearer')}</span>
            </div>
            {result && !running && <p className={styles.result} data-tone={result.ok ? 'ok' : 'failed'} role="status">
              <Icon name={result.ok ? 'check' : 'alert'} size={12} />{testDetail(t, result)}
            </p>}
            {deleteError?.id === row.id && <p className={styles.result} data-tone="failed" role="alert">{deleteError.message}</p>}
          </div>
          <div className={endpoint.actions}>
            <Button size="sm" disabled={locked} loading={running} title={t('settings.acpEndpoints.testHint')} onClick={() => void test(row)}>{testLabel}</Button>
            <RowMenu label={t('tools.workspace.moreActions') + ' ' + row.name}>
              <button role="menuitem" disabled={locked} onClick={edit}><Icon name="pencil" size={14} /><span>{t('settings.acpEndpoints.edit')}</span></button>
              <button role="menuitem" disabled={locked || !!deleting} className="danger" onClick={() => void remove(row, index)}>
                <Icon name="trash" size={14} /><span>{t('settings.acpEndpoints.delete')}</span>
              </button>
            </RowMenu>
          </div>
        </li>;
      })}
    </ul>}
    </div>
    {editing && <EndpointEditor draft={editing} onCancel={() => setEditing(null)} onSaved={saved} />}
  </section>;
}

function EndpointEditor({ draft: initial, onCancel, onSaved }: {
  draft: Draft;
  onCancel: () => void;
  onSaved: (target: AcpEndpointSummary, tested: EndpointTest | null) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState<ConnectionBusy>('');
  const [result, setResult] = useState<EndpointTest | null>(null);
  const [error, setError] = useState('');
  const [tried, setTried] = useState(false);
  const [showRef, setShowRef] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const pending = useRef(false);
  const revision = useRef(0);
  useEffect(() => { nameRef.current?.focus({ preventScroll: true }); }, []);

  const check = endpointAddress(draft.url, draft.kind);
  const nameIssue = tried && !draft.name.trim();
  const urlIssue = check.issue && (!!draft.url.trim() || tried) ? t(`settings.acpEndpoints.address.${check.issue}`) : '';
  const refIssue = draft.auth === 'bearer' && (tried || !!draft.credentialReference.trim()) && !validConnectionReference(draft.credentialReference);
  const dirty = (Object.keys(initial) as (keyof Draft)[]).some(key => initial[key] !== draft[key]);
  const reuse = initial.auth === 'bearer' && draft.auth === 'bearer'
    && draft.credentialReference.trim() === initial.credentialReference && draft.url.trim() !== initial.url;

  function change(patch: Partial<Draft>) {
    revision.current++;
    setResult(null);
    setError('');
    if (patch.auth) setShowRef(false);
    setDraft(old => ({ ...old, ...patch }));
  }

  async function run(action: 'save' | 'test') {
    if (pending.current || busy) return;
    setTried(true);
    setError('');
    setShowRef(false);
    const settings: AcpEndpointSettings = {
      id: draft.id, name: draft.name.trim(), kind: draft.kind, url: draft.url.trim(), auth: draft.auth,
      credentialReference: draft.auth === 'bearer' ? draft.credentialReference.trim() : null,
      http2PriorKnowledge: !!check.localHttp && draft.http2PriorKnowledge,
    };
    const invalid = !settings.name ? nameRef.current : check.issue ? document.getElementById(id + '-url')
      : settings.auth === 'bearer' && !validConnectionReference(draft.credentialReference) ? document.getElementById(id + '-ref') : null;
    if (invalid) {
      invalid.focus();
      invalid.scrollIntoView({ block: 'nearest' });
      return;
    }
    const requested = revision.current;
    const current = () => !!nameRef.current && requested === revision.current;
    if (reuse && !await confirmAction(t('settings.acpEndpoints.reuseMessage', { address: settings.url }), current, {
      title: t('settings.acpEndpoints.reuseTitle'),
      confirmLabel: t(action === 'save' ? 'settings.acpEndpoints.save' : 'settings.acpEndpoints.test'),
    })) return;
    if (!current() || pending.current) return;
    pending.current = true;
    setBusy(action);
    try {
      if (action === 'test') {
        setResult(null);
        const response = await acp.testEndpointDraft(settings);
        if (current()) setResult(response);
      } else {
        const saved = await acp.saveEndpoint(settings);
        if (current()) onSaved(saved, result);
      }
    } catch (failure) {
      if (current()) setError(errorText(failure, t(action === 'test' ? 'settings.acpEndpoints.testFailed' : 'settings.acpEndpoints.saveFailed')));
    } finally {
      pending.current = false;
      setBusy('');
    }
  }

  const outcome = error ? <p className={styles.result} data-tone="failed" role="alert"><Icon name="alert" size={14} />{error}</p>
    : result && <p className={styles.result} data-tone={result.ok ? 'ok' : 'failed'} role="status">
      <Icon name={result.ok ? 'check' : 'alert'} size={14} />{testDetail(t, result)}
    </p>;
  const revealLabel = t(showRef ? 'settings.acpEndpoints.hideRef' : 'settings.acpEndpoints.showRef');

  return <ConnectionDialog title={t(draft.id ? 'settings.acpEndpoints.edit' : 'settings.acpEndpoints.add')}
    dirty={dirty} busy={busy} result={outcome} onTest={() => void run('test')} onSave={() => void run('save')} onCancel={onCancel}>
    <div className={endpoint.pair}>
      <label className={styles.field}>
        <span>{t('settings.acpEndpoints.name')}</span>
        <input ref={nameRef} value={draft.name} maxLength={120} placeholder={t('settings.acpEndpoints.namePlaceholder')}
          aria-invalid={nameIssue || undefined} onChange={event => change({ name: event.target.value })} required />
        {nameIssue && <small className={styles.fieldError}>{t('settings.acpEndpoints.missingName')}</small>}
      </label>
      <div className={styles.field}>
        <span>{t('settings.acpEndpoints.kind')}</span>
        <Segmented fullWidth label={t('settings.acpEndpoints.kind')} value={draft.kind} onChange={kind => change({ kind })} options={[
          { value: 'http', label: t('settings.acpEndpoints.kindHttp') },
          { value: 'websocket', label: t('settings.acpEndpoints.kindWebsocket') },
        ]} />
      </div>
    </div>
    <div className={styles.field}>
      <label htmlFor={id + '-url'}>{t('settings.acpEndpoints.url')}</label>
      <input id={id + '-url'} value={draft.url} maxLength={2048} placeholder={draft.kind === 'websocket' ? 'wss://host/acp' : 'https://host/acp'}
        spellCheck={false} onChange={event => change({ url: event.target.value })}
        aria-invalid={!!urlIssue || undefined} aria-describedby={id + '-address-note'} required />
      <div className={endpoint.hint}>
        <small id={id + '-address-note'} className={urlIssue ? styles.fieldError : styles.hint}>
          {urlIssue || (check.host ? <><Icon name={check.secure ? 'lock' : 'info'} size={12} />
            {check.host} · {t(check.secure ? 'settings.acpEndpoints.secure' : 'settings.acpEndpoints.loopbackOnly')}</>
            : t('settings.acpEndpoints.addressHint'))}
        </small>
        {check.correction && <Button size="sm" title={check.correction} onClick={() => change({ url: check.correction })}>
          {t(check.issue === 'path' ? 'settings.acpEndpoints.fixPath' : 'settings.acpEndpoints.fixProtocol')}
        </Button>}
        {check.transport && <Button size="sm" onClick={() => change({ kind: check.transport })}>
          {t(check.transport === 'websocket' ? 'settings.acpEndpoints.useSocket' : 'settings.acpEndpoints.useHttp')}
        </Button>}
      </div>
    </div>
    <div className={endpoint.pair}>
      <div className={styles.field}>
        <span>{t('settings.acpEndpoints.auth')}</span>
        <Segmented label={t('settings.acpEndpoints.auth')} value={draft.auth} onChange={auth => change({ auth })} options={[
          { value: 'none', label: t('settings.acpEndpoints.authNone') },
          { value: 'bearer', label: t('settings.acpEndpoints.authBearer') },
        ]} />
      </div>
      {draft.auth === 'bearer' && <div className={styles.field}>
        <label htmlFor={id + '-ref'}>{t('settings.acpEndpoints.credentialReference')}</label>
        <span className={styles.inputGroup}>
          <input id={id + '-ref'} type={showRef ? 'text' : 'password'} autoComplete="new-password"
            value={draft.credentialReference} maxLength={200} placeholder="connection-…" spellCheck={false}
            onChange={event => change({ credentialReference: event.target.value })}
            aria-invalid={refIssue || undefined} aria-describedby={id + '-ref-note'} required />
          <IconButton size="sm" className={styles.inline} aria-label={revealLabel} title={revealLabel}
            icon={<Icon name={showRef ? 'eyeOff' : 'eye'} size={15} />} onClick={() => setShowRef(!showRef)} />
        </span>
        <small id={id + '-ref-note'} className={refIssue ? styles.fieldError : styles.hint}>
          {t(refIssue ? 'settings.acpEndpoints.invalidRef' : 'settings.acpEndpoints.refHint')}
        </small>
      </div>}
    </div>
    {check.localHttp && <label className={styles.enabled} title={t('settings.acpEndpoints.priorKnowledgeHint')}>
      <input type="checkbox" checked={draft.http2PriorKnowledge} onChange={event => change({ http2PriorKnowledge: event.target.checked })} />
      {t('settings.acpEndpoints.priorKnowledge')}
    </label>}
    <small className={styles.hint}><Icon name="info" size={13} />{t('settings.acpEndpoints.testHint')}</small>
  </ConnectionDialog>;
}

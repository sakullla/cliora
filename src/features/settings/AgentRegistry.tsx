import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { matchesWords, MatchedText, searchWords } from '../../components/MatchedText';
import { StatusBanner } from '../../components/StatusBanner';
import { Button, IconButton, SearchField, StatePanel } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { acp, nativeAvailable } from '../../lib/native';
import type { AcpCustomAgent, AcpRegistryEntry, AcpRegistryFetchResult, AcpRegistrySource } from '../../types/acp';
import { commandPreview } from './CustomAgentReview';
import rows from './RemoteHosts.module.css';
import styles from './AcpCustomAgents.module.css';

export function registryAgentId(entry: AcpRegistryEntry) {
  const id = entry.id.trim();
  return id.startsWith('registry-') ? id : 'registry-' + id;
}

function validUrl(value: string) {
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === 'https:'
      || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch {
    return false;
  }
}

// Native offline caches can predate a source being deleted or disabled.
function available({ entries, sources }: AcpRegistryFetchResult) {
  const enabled = new Set(sources.filter(source => source.enabled).map(source => source.id));
  return entries.filter(entry => enabled.has(entry.sourceId));
}

export function AgentRegistry({ agents, disabled, onEntries, onInstall }: {
  agents: AcpCustomAgent[];
  disabled: boolean;
  onEntries: (entries: AcpRegistryEntry[]) => void;
  onInstall: (entry: AcpRegistryEntry) => void;
}) {
  const { t, i18n } = useTranslation();
  const [registry, setRegistry] = useState<AcpRegistryFetchResult | null>(null);
  const [busy, setBusy] = useState<'cache' | 'refresh' | 'source' | null>(null);
  const [error, setError] = useState('');
  const [sourceError, setSourceError] = useState('');
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [tried, setTried] = useState(false);
  const request = useRef(0);
  const sourceForm = useRef<HTMLFormElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const sources = registry?.sources ?? [];
  const enabled = sources.filter(source => source.enabled);
  const words = searchWords(query);
  const entries = registry ? available(registry) : [];
  const results = entries.filter(item => matchesWords(words, item.name, item.description, item.command, item.packageSpec, item.sourceName, item.version));
  const installed = new Set(agents.map(row => row.id));
  const timestamp = registry?.cachedAt ? new Date(registry.cachedAt).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' }) : '';
  const invalidUrl = tried && !validUrl(url.trim());

  function show(data: AcpRegistryFetchResult) {
    setRegistry(data);
    onEntries(available(data));
  }

  async function load(cacheOnly = false) {
    if (!nativeAvailable) return;
    const current = ++request.current;
    setBusy(cacheOnly ? 'cache' : 'refresh');
    setError('');
    try {
      const data = await acp.fetchRegistry(cacheOnly);
      if (current === request.current) show(data);
    } catch (failure) {
      if (current === request.current) setError(formatFailure(failure, t('settings.acpCustomAgents.registryFailed'), t('settings.acpCustomAgents.retryHint')));
    } finally {
      if (current === request.current) setBusy(null);
    }
  }

  useEffect(() => {
    void load(true);
    return () => { ++request.current; };
  }, []);

  async function changeSource(write: () => Promise<AcpRegistrySource[]>, refresh = false) {
    if (busy || !registry) return;
    setSourceError('');
    setBusy('source');
    try {
      const next = await write();
      if (!root.current) return;
      show({ ...registry, sources: next });
      if (refresh) {
        setName('');
        setUrl('');
        setTried(false);
        await load();
      } else setBusy(null);
    } catch (failure) {
      setSourceError(formatFailure(failure, t('settings.acpCustomAgents.sourceFailed'), t('settings.acpCustomAgents.retryHint')));
      setBusy(null);
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (!name.trim() || !validUrl(url.trim())) {
      sourceForm.current?.querySelector<HTMLInputElement>(name.trim() ? '[type="url"]' : 'input')?.focus();
      return;
    }
    void changeSource(() => acp.saveRegistrySource({ id: '', name: name.trim(), url: url.trim(), official: false, enabled: true }), true);
  }

  async function remove(source: AcpRegistrySource) {
    const accepted = await confirmAction(t('settings.acpCustomAgents.deleteSourceMessage'), () => !!root.current, {
      title: t('settings.acpCustomAgents.deleteSourceTitle', { name: source.name }),
      confirmLabel: t('settings.acpCustomAgents.delete'), destructive: true,
    });
    if (accepted) await changeSource(() => acp.deleteRegistrySource(source.id));
  }

  return <div ref={root} className={styles.panel} data-acp-registry-panel="">
    <div className={styles.line}>
      <SearchField className={styles.search} size="sm" type="search" pageSearch value={query} onChange={setQuery}
        label={t('settings.acpCustomAgents.registrySearchPlaceholder')} placeholder={t('settings.acpCustomAgents.registrySearchPlaceholder')} />
      <Button size="sm" disabled={!!busy || (!!registry && !enabled.length)} loading={busy === 'refresh'}
        icon={<Icon name="refresh" size={14} />} onClick={() => void load()}>
        {t(busy === 'refresh' ? 'settings.acpCustomAgents.registryRefreshing' : 'settings.acpCustomAgents.registryRefresh')}
      </Button>
    </div>
    {registry && <details className={styles.disclosure}>
      <summary>
        <Icon name="chevronRight" size={15} />
        <span>{t('settings.acpCustomAgents.registrySourcesTitle')} · {enabled.length} / {sources.length}</span>
        {timestamp && <span className={styles.time}>{t(registry.fromCache ? 'settings.acpCustomAgents.registryCacheNotice'
          : 'settings.acpCustomAgents.registryUpdated', { time: timestamp })}</span>}
      </summary>
      <ul className={rows.list}>
        {sources.map(source => <li key={source.id} className={rows.host}>
          <span className={rows.hostCopy}>
            <strong title={source.name}>{source.name}</strong>
            <span className={rows.hostMeta}>
              <span>{t(source.official ? 'settings.acpCustomAgents.registryOfficialBadge' : 'settings.acpCustomAgents.registryPrivateBadge')}</span>
              <code title={source.url}>{source.url}</code>
            </span>
          </span>
          <div className={rows.hostActions}>
            <Button size="sm" disabled={!!busy} onClick={() => void changeSource(() => acp.saveRegistrySource({ ...source, enabled: !source.enabled }))}>
              {t(source.enabled ? 'settings.acpCustomAgents.disable' : 'settings.acpCustomAgents.enable')}
            </Button>
            {!source.official && <IconButton disabled={!!busy} className={styles.remove} aria-label={t('settings.acpCustomAgents.delete') + ' ' + source.name}
              icon={<Icon name="trash" size={14} />} onClick={() => void remove(source)} />}
          </div>
        </li>)}
      </ul>
      <form ref={sourceForm} onSubmit={add} noValidate className={styles.sourceForm}>
        <input className={styles.sourceNameInput} disabled={!!busy} value={name} maxLength={120} aria-invalid={tried && !name.trim() || undefined}
          aria-label={t('settings.acpCustomAgents.registrySourceNamePlaceholder')} placeholder={t('settings.acpCustomAgents.registrySourceNamePlaceholder')}
          onChange={e => setName(e.target.value)} required />
        <input type="url" className={styles.sourceUrlInput} disabled={!!busy} value={url} maxLength={2048} aria-invalid={invalidUrl || undefined}
          aria-label={t('settings.acpCustomAgents.sourceUrlLabel')} placeholder={t('settings.acpCustomAgents.registrySourceUrlPlaceholder')} spellCheck={false}
          onChange={e => setUrl(e.target.value)} required />
        <Button type="submit" size="sm" disabled={!!busy} icon={<Icon name="plus" size={14} />}>{t('settings.acpCustomAgents.registryAddSource')}</Button>
        {tried && (!name.trim() || invalidUrl) && <p className={styles.invalid} role="alert">{t('settings.acpCustomAgents.invalidSource')}</p>}
      </form>
    </details>}
    {sourceError && <StatusBanner tone="error" onDismiss={() => setSourceError('')}>{sourceError}</StatusBanner>}
    {error && <StatePanel layout="inline" state="error" title={error} action={
      <Button size="sm" disabled={!!busy} onClick={() => void load(!registry)}>{t('settings.acpCustomAgents.retry')}</Button>
    } />}
    {registry?.warnings.map((warning, idx) => <StatusBanner key={idx} tone="warning">{warning}</StatusBanner>)}
    {busy && !registry && <StatePanel state="loading" title={t('settings.acpCustomAgents.registryRefreshing')} rows={3} twoLine />}
    {registry && !error && !entries.length && <StatePanel layout="inline" state="empty" icon="plug"
      title={t(!enabled.length ? 'settings.acpCustomAgents.noSources' : 'settings.acpCustomAgents.registryEmpty')} />}
    {!!entries.length && !results.length && <StatePanel state="no-results" layout="inline" action={
      <Button size="sm" onClick={() => setQuery('')}>{t('common.search.clear')}</Button>
    } />}
    {!!results.length && <ul className={rows.list} aria-label={t('settings.acpCustomAgents.tabRegistry')}>
      {results.map(entry => {
        const cmd = commandPreview(entry.command, entry.args);
        const current = installed.has(registryAgentId(entry));
        return <li key={entry.sourceId + ':' + entry.id} className={rows.host + ' ' + styles.item} data-registry-entry-id={entry.id}>
          <Icon name="plug" size={17} />
          <div className={rows.hostCopy}>
            <strong title={entry.name}><MatchedText text={entry.name} query={query} /></strong>
            {entry.description && <span className={styles.detail} title={entry.description}><MatchedText text={entry.description} query={query} /></span>}
            <span className={rows.hostMeta}>
              <span className={styles.version} title={entry.sourceName}><MatchedText text={entry.sourceName} query={query} /></span>
              <span className={styles.version}><MatchedText text={entry.version} query={query} /></span>
              <code title={cmd}><MatchedText text={cmd} query={query} /></code>
            </span>
          </div>
          <Button size="sm" disabled={disabled || !!busy} variant={current ? 'ghost' : 'secondary'} onClick={() => onInstall(entry)}>
            {t(current ? 'settings.acpCustomAgents.registryInstalled' : 'settings.acpCustomAgents.registryInstall')}
          </Button>
        </li>;
      })}
    </ul>}
  </div>;
}

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { matchesWords, MatchedText, searchWords } from '../../components/MatchedText';
import { RowMenu } from '../../components/RowMenu';
import { StatusBanner } from '../../components/StatusBanner';
import { Button, SearchField, StatePanel, Tabs, tabPanelProps } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { acp, nativeAvailable } from '../../lib/native';
import type { AcpCustomAgent, AcpRegistryEntry, CustomAgentHandshakeResult } from '../../types/acp';
import { AgentRegistry, registryAgentId } from './AgentRegistry';
import { CustomAgentEditor } from './CustomAgentEditor';
import { commandPreview, CustomAgentReview, type AgentReview } from './CustomAgentReview';
import rows from './RemoteHosts.module.css';
import styles from './AcpCustomAgents.module.css';

function needsDownload(command: string, spec?: string | null) {
  const url = spec?.trim() ?? '';
  return (/^https:\/\//i.test(url) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(url))
    && !/^(?:[a-z]:)?[\\/]/i.test(command.trim());
}

function agentReview(row: AcpCustomAgent, action: 'enable' | 'test', onConfirm: AgentReview['onConfirm']): AgentReview {
  return {
    name: row.name, command: row.command, args: row.args, packageSpec: row.packageSpec, version: row.version,
    sourceUrl: row.sourceUrl, cwd: row.cwd, keys: row.env.map(item => item.key), action, onConfirm,
  };
}

export function AcpCustomAgents({ onSubViewChange }: { onSubViewChange?: (active: boolean) => void } = {}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'local' | 'registry'>('local');
  const [agents, setAgents] = useState<AcpCustomAgent[]>([]);
  const [loaded, setLoaded] = useState(!nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<AcpCustomAgent | 'new' | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  const [tests, setTests] = useState<Record<string, CustomAgentHandshakeResult | 'running'>>({});
  const [writing, setWriting] = useState('');
  const [review, setReview] = useState<AgentReview | null>(null);
  const [entries, setEntries] = useState<AcpRegistryEntry[]>([]);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLElement>(null);
  const sequence = useRef(0);
  const [registryOpened, setRegistryOpened] = useState(false);
  const words = searchWords(query);
  const visible = agents.filter(agent => matchesWords(words, agent.name, agent.description, agent.command, agent.version));
  const search = agents.length > 4 || !!query;

  async function reloadAgents() {
    if (!nativeAvailable) return;
    const current = ++sequence.current;
    setLoadError('');
    setLoaded(false);
    try {
      const list = await acp.customAgents();
      if (current === sequence.current) setAgents(Array.isArray(list) ? list : []);
    } catch (failure) {
      if (current === sequence.current) setLoadError(formatFailure(failure, t('settings.acpCustomAgents.loadFailed'), t('settings.acpCustomAgents.retryHint')));
    } finally {
      if (current === sequence.current) setLoaded(true);
    }
  }

  useEffect(() => {
    void reloadAgents();
    return () => { ++sequence.current; };
  }, []);

  function forgetTest(id: string) {
    setTests(previous => {
      const copy = { ...previous };
      delete copy[id];
      return copy;
    });
  }

  function saved(row: AcpCustomAgent, message = t('settings.acpCustomAgents.saved'), reveal = true) {
    setAgents(current => current.some(item => item.id === row.id)
      ? current.map(item => item.id === row.id ? row : item) : [...current, row]);
    setError(null);
    setEditing(null);
    setNotice(message);
    forgetTest(row.id);
    if (reveal) {
      setTab('local');
      setQuery('');
      requestAnimationFrame(() => {
        const target = root.current?.querySelector<HTMLElement>('[data-custom-agent-id="' + CSS.escape(row.id) + '"]');
        target?.querySelector('button')?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: 'nearest' });
      });
    }
  }

  async function testAgent(row: AcpCustomAgent) {
    setTests(old => ({ ...old, [row.id]: 'running' }));
    setError(null);
    try {
      const result = await acp.testCustomAgent(row.id);
      setTests(old => ({ ...old, [row.id]: result }));
    } catch (failure) {
      setTests(old => ({
        ...old, [row.id]: {
          ok: false, agentName: null, agentVersion: null, protocolVersion: null, capabilities: null,
          error: formatFailure(failure, t('settings.acpCustomAgents.testFailed'), t('settings.acpCustomAgents.retryHint')),
          diagnostics: [],
        },
      }));
    }
  }

  function requestTest(row: AcpCustomAgent) {
    if (row.confirmed) void testAgent(row);
    else setReview(agentReview(row, 'test', () => testAgent(row)));
  }

  async function write(row: AcpCustomAgent, action: () => Promise<void>) {
    if (writing) return;
    setWriting(row.id);
    setError(null);
    setNotice('');
    try {
      await action();
    } catch (failure) {
      setError({ id: row.id, text: formatFailure(failure, t('settings.acpCustomAgents.saveFailed'), t('settings.acpCustomAgents.retryHint')) });
    } finally {
      setWriting('');
    }
  }

  function toggle(row: AcpCustomAgent) {
    if (!row.enabled && !row.confirmed) {
      setReview(agentReview(row, 'enable', async () => saved(await acp.saveCustomAgent({ ...row, enabled: true, confirmed: true }))));
    } else {
      void write(row, async () => saved(await acp.saveCustomAgent({ ...row, enabled: !row.enabled }), undefined, false));
    }
  }

  async function remove(row: AcpCustomAgent) {
    if (!await confirmAction(t('settings.acpCustomAgents.deleteMessage'), () => !!root.current, {
      title: t('settings.acpCustomAgents.deleteTitle', { name: row.name }),
      confirmLabel: t('settings.acpCustomAgents.delete'), destructive: true,
    })) return;
    await write(row, async () => {
      await acp.deleteCustomAgent(row.id);
      forgetTest(row.id);
      setAgents(items => items.filter(item => item.id !== row.id));
      if (agents.length === 1) setQuery('');
      setNotice(t('settings.acpCustomAgents.deleted'));
    });
  }

  function install(entry: AcpRegistryEntry) {
    const existing = agents.find(row => row.id === registryAgentId(entry));
    const keys = new Set(existing?.env.map(item => item.key));
    Object.keys(entry.env ?? {}).forEach(key => keys.add(key));
    const download = needsDownload(entry.command, entry.packageSpec);
    setReview({
      name: entry.name, command: entry.command, args: entry.args, version: entry.version || 'latest',
      sourceUrl: entry.repository || entry.homepage || entry.sourceUrl, packageSpec: entry.packageSpec,
      registryUrl: entry.sourceUrl, keys: [...keys], cwd: existing?.cwd, download,
      action: existing ? 'replace' : 'install', previous: existing && commandPreview(existing.command, existing.args),
      onConfirm: async () => saved(await acp.installRegistryAgent(entry), t('settings.acpCustomAgents.installed', { name: entry.name })),
    });
  }

  function repair(row: AcpCustomAgent) {
    const match = entries.find(entry => registryAgentId(entry) === row.id && entry.packageSpec === row.packageSpec);
    install({
      id: row.id, name: row.name, command: row.command, args: row.args, version: row.version || match?.version || 'latest',
      description: row.description ?? '', packageSpec: row.packageSpec, repository: row.sourceUrl,
      archiveSha256: match?.archiveSha256, sourceId: match?.sourceId ?? '', sourceName: match?.sourceName ?? '',
      sourceUrl: match?.sourceUrl ?? row.sourceUrl ?? '',
    });
  }

  const ready = loaded && !loadError && !writing && nativeAvailable;
  const add = <Button variant="primary" size="sm" disabled={!ready} icon={<Icon name="plus" size={14} />} onClick={() => setEditing('new')}>
    {t('settings.acpCustomAgents.add')}
  </Button>;
  const inSubView = Boolean(editing || review);
  const onSubViewChangeRef = useRef(onSubViewChange);
  onSubViewChangeRef.current = onSubViewChange;
  useLayoutEffect(() => {
    onSubViewChangeRef.current?.(inSubView);
  }, [inSubView]);
  useLayoutEffect(() => () => {
    onSubViewChangeRef.current?.(false);
  }, []);
  return <section ref={root} className={styles.panel} id="acp-custom-agents-settings" aria-labelledby="acp-custom-agents-title">
    <div className={styles.panel} hidden={inSubView}>
    <header className={styles.head}>
      <div>
        <h2 id="acp-custom-agents-title">{t('settings.acpCustomAgents.title')}</h2>
        <p>{t('settings.acpCustomAgents.description')}</p>
      </div>
      <div className={styles.line}>
        <Tabs size="sm" idBase="custom-agents" label={t('settings.acpCustomAgents.title')} value={tab}
          onChange={next => {
            setTab(next);
            if (next === 'registry') setRegistryOpened(true);
            setNotice('');
          }}
          options={[
            { value: 'local', label: t('settings.acpCustomAgents.tabLocal'), count: agents.length || undefined },
            { value: 'registry', label: t('settings.acpCustomAgents.tabRegistry') },
          ]} />
        {tab === 'local' && agents.length > 0 && add}
      </div>
    </header>

    {notice && <StatusBanner tone="success" autoDismissMs={5000} onDismiss={() => setNotice('')}>{notice}</StatusBanner>}
    {loadError && <StatePanel layout="inline" state="error" title={loadError} action={
      <Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void reloadAgents()}>{t('settings.acpCustomAgents.retry')}</Button>
    } />}

    {tab === 'local' && <div {...tabPanelProps('custom-agents', 'local')} className={styles.panel}>
      {!loaded && <StatePanel state="loading" title={t('common.loading.note')} rows={3} twoLine />}
      {loaded && !loadError && !agents.length && <div data-custom-agents-empty="">
        <StatePanel layout="inline" state="empty" icon="terminal" title={t('settings.acpCustomAgents.emptyTitle')}
          detail={t('settings.acpCustomAgents.emptyDetail')} action={add} />
      </div>}
      {search && <SearchField label={t('settings.acpCustomAgents.search')} type="search" size="sm" pageSearch
        value={query} onChange={setQuery} placeholder={t('settings.acpCustomAgents.search')} />}
      {!!agents.length && !visible.length && <StatePanel state="no-results" layout="inline" action={
        <Button size="sm" onClick={() => setQuery('')}>{t('common.search.clear')}</Button>
      } />}
      {!!visible.length && <ul className={rows.list} aria-label={t('settings.acpCustomAgents.tabLocal')}>
        {visible.map(row => {
          const status = tests[row.id];
          const state = status === 'running' ? 'running' : status ? (status.ok ? 'ok' : 'failed') : 'untested';
          const cmd = commandPreview(row.command, row.args);
          const pendingBinary = needsDownload(row.command, row.packageSpec);
          const disabled = !ready || status === 'running';
          const test = t(status === 'running' ? 'settings.acpCustomAgents.testing' : 'settings.acpCustomAgents.test');
          const edit = () => setEditing(row);
          return <li key={row.id} className={rows.host + ' ' + styles.item} data-connection={state} data-custom-agent-id={row.id}>
            <Icon name="terminal" size={17} />
            <div className={rows.hostCopy}>
              <button type="button" className={styles.name} title={row.name} disabled={disabled}
                aria-label={t('settings.acpCustomAgents.edit') + ' ' + row.name} onClick={edit}>
                <MatchedText text={row.name} query={query} />
              </button>
              {row.description && <span className={styles.detail} title={row.description}><MatchedText text={row.description} query={query} /></span>}
              <div className={rows.hostMeta}>
                <code title={cmd}><MatchedText text={cmd} query={query} /></code>
                {row.version && <span className={styles.version}><MatchedText text={row.version} query={query} /></span>}
                {!row.confirmed && <span className={styles.wait}>{t('settings.acpCustomAgents.unconfirmedBadge')}</span>}
              </div>
              {status && status !== 'running' && <span className={rows.result} data-tone={status.ok ? 'ok' : 'failed'} role="status">
                <Icon name={status.ok ? 'check' : 'alert'} size={12} />
                {status.ok ? t('settings.acpCustomAgents.testOk', { agent: status.agentName ?? row.name, version: status.protocolVersion ?? 1 })
                  : status.error || t('settings.acpCustomAgents.testFailed')}
              </span>}
              {error?.id === row.id && <span className={styles.invalid} role="alert">{error.text}</span>}
            </div>
            <div className={styles.actions}>
              {pendingBinary
                ? <Button size="sm" disabled={disabled} data-download-binary={row.id} onClick={() => repair(row)}>{t('settings.acpCustomAgents.downloadBinary')}</Button>
                : <Button className={styles.test} size="sm" disabled={disabled} loading={status === 'running'} data-visible={!!status || undefined} onClick={() => requestTest(row)}>{test}</Button>}
              <Button size="sm" disabled={disabled} loading={writing === row.id} onClick={() => toggle(row)}>
                {t(row.enabled ? 'settings.acpCustomAgents.disable' : 'settings.acpCustomAgents.enable')}
              </Button>
              <RowMenu label={t('tools.workspace.moreActions') + ' ' + row.name}>
                <button role="menuitem" disabled={disabled} onClick={edit}><Icon name="pencil" size={14} /><span>{t('settings.acpCustomAgents.edit')}</span></button>
                <button role="menuitem" disabled={disabled} onClick={() => requestTest(row)}><Icon name="refresh" size={14} /><span>{test}</span></button>
                <button role="menuitem" className="danger" disabled={disabled} onClick={() => void remove(row)}>
                  <Icon name="trash" size={14} /><span>{t('settings.acpCustomAgents.delete')}</span>
                </button>
              </RowMenu>
            </div>
          </li>;
        })}
      </ul>}
    </div>}

    {registryOpened && <div {...tabPanelProps('custom-agents', 'registry')} hidden={tab !== 'registry'}>
      <AgentRegistry agents={agents} disabled={!ready} onEntries={setEntries} onInstall={install} />
    </div>}
    </div>
    {editing && <CustomAgentEditor agent={editing === 'new' ? null : editing} onSaved={saved} onCancel={() => setEditing(null)} />}
    {review && <CustomAgentReview target={review} onClose={() => setReview(null)} />}
  </section>;
}

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { SkeletonRows } from '../../components/Skeleton';
import { confirmAction } from '../../lib/confirm';
import { acp, nativeAvailable } from '../../lib/native';
import type {
  AcpCustomAgent,
  AcpCustomAgentEnvVar,
  AcpRegistryEntry,
  AcpRegistryFetchResult,
  AcpRegistrySource,
  CustomAgentHandshakeResult,
} from '../../types/acp';
import { Badge, Button, IconButton, Segmented } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { SettingsSubView } from './SettingsLayout';
import styles from './RemoteHosts.module.css';
import customStyles from './AcpCustomAgents.module.css';

type EnvDraft = {
  id: string;
  key: string;
  value: string;
  credentialReference: string | null;
  savingSecret?: boolean;
};

type AgentDraft = {
  id: string;
  name: string;
  command: string;
  argsText: string;
  cwd: string;
  probeCapabilities: boolean;
  enabled: boolean;
  confirmed: boolean;
  sourceUrl: string;
  packageSpec: string;
  version: string;
  description: string;
  env: EnvDraft[];
};

type ConfirmationTarget = {
  name: string;
  command: string;
  args: string[];
  packageSpec: string | null;
  version: string | null;
  sourceUrl: string | null;
  isBinaryDownload?: boolean;
  onConfirm: () => Promise<void>;
};

const emptyDraft = (): AgentDraft => ({
  id: '',
  name: '',
  command: '',
  argsText: '',
  cwd: '',
  probeCapabilities: true,
  enabled: false,
  confirmed: false,
  sourceUrl: '',
  packageSpec: '',
  version: '',
  description: '',
  env: [],
});

function draftFrom(agent: AcpCustomAgent): AgentDraft {
  return {
    id: agent.id,
    name: agent.name,
    command: agent.command,
    argsText: agent.args.join('\n'),
    cwd: agent.cwd ?? '',
    probeCapabilities: agent.probeCapabilities,
    enabled: agent.enabled,
    confirmed: agent.confirmed,
    sourceUrl: agent.sourceUrl ?? '',
    packageSpec: agent.packageSpec ?? '',
    version: agent.version ?? '',
    description: agent.description ?? '',
    env: agent.env.map((item, idx) => ({
      id: `${idx}-${item.key}`,
      key: item.key,
      value: item.value ?? '',
      credentialReference: item.credentialReference ?? null,
    })),
  };
}

function errorText(error: unknown, fallback: string) {
  if (typeof error === 'string') return error;
  const value = error as { message?: string; action?: string } | null;
  return [value?.message || fallback, value?.action].filter(Boolean).join(' · ');
}

function fullCommandLine(command: string, args: readonly string[]): string {
  return [command, ...args].filter(Boolean).join(' ');
}

function isArchiveDownloadSpec(spec?: string | null): boolean {
  const trimmed = spec?.trim() ?? '';
  return /^https:\/\//i.test(trimmed) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(trimmed);
}

function isRelativeCommandPath(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  return !trimmed.startsWith('/') && !trimmed.startsWith('\\') && !/^[A-Za-z]:[\\/]/.test(trimmed);
}

function needsBinaryDownload(command: string, packageSpec?: string | null): boolean {
  return isArchiveDownloadSpec(packageSpec) && isRelativeCommandPath(command);
}

export function AcpCustomAgents() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'local' | 'registry'>('local');
  const [agents, setAgents] = useState<AcpCustomAgent[]>([]);
  const [loaded, setLoaded] = useState(!nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<AgentDraft | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [tests, setTests] = useState<Record<string, CustomAgentHandshakeResult | 'running'>>({});
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [confirming, setConfirming] = useState<ConfirmationTarget | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // Registry state
  const [registry, setRegistry] = useState<AcpRegistryFetchResult | null>(null);
  const [registryBusy, setRegistryBusy] = useState(false);
  const [registryQuery, setRegistryQuery] = useState('');
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceUrl, setNewSourceUrl] = useState('');
  const [sourceError, setSourceError] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function reloadAgents() {
    if (!nativeAvailable) return;
    try {
      const list = await acp.customAgents();
      if (!mounted.current) return;
      setAgents(Array.isArray(list) ? list : []);
      setLoadError('');
    } catch {
      if (!mounted.current) return;
      setLoadError(t('settings.acpCustomAgents.loadFailed'));
    } finally {
      if (mounted.current) setLoaded(true);
    }
  }

  async function loadRegistry(cacheOnly = false) {
    if (!nativeAvailable) return;
    setRegistryBusy(true);
    setSourceError('');
    try {
      const result = await acp.fetchRegistry(cacheOnly);
      if (!mounted.current) return;
      setRegistry(result);
    } catch (error) {
      if (!mounted.current) return;
      setSourceError(errorText(error, t('settings.acpCustomAgents.loadFailed')));
    } finally {
      if (mounted.current) setRegistryBusy(false);
    }
  }

  useEffect(() => { void reloadAgents(); }, []);
  useEffect(() => {
    if (tab === 'registry' && !registry && !registryBusy) {
      void loadRegistry(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  async function testAgent(row: AcpCustomAgent) {
    setTests((old) => ({ ...old, [row.id]: 'running' }));
    try {
      const result = await acp.testCustomAgent(row.id);
      if (!mounted.current) return;
      setTests((old) => ({ ...old, [row.id]: result }));
    } catch (error) {
      if (!mounted.current) return;
      setTests((old) => ({
        ...old,
        [row.id]: {
          ok: false,
          agentName: null,
          agentVersion: null,
          protocolVersion: null,
          capabilities: null,
          error: errorText(error, t('settings.acpCustomAgents.testFailed')),
          diagnostics: [],
        },
      }));
    }
  }

  async function toggleEnable(row: AcpCustomAgent) {
    if (row.enabled) {
      try {
        await acp.saveCustomAgent({ ...row, enabled: false });
        setNotice(t('settings.acpCustomAgents.saved'));
        await reloadAgents();
      } catch (error) {
        setLoadError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
      }
      return;
    }
    if (!row.confirmed) {
      setConfirming({
        name: row.name,
        command: row.command,
        args: row.args,
        packageSpec: row.packageSpec ?? null,
        version: row.version ?? null,
        sourceUrl: row.sourceUrl ?? null,
        onConfirm: async () => {
          await acp.saveCustomAgent({ ...row, confirmed: true, enabled: true });
          setNotice(t('settings.acpCustomAgents.saved'));
          await reloadAgents();
        },
      });
      return;
    }
    try {
      await acp.saveCustomAgent({ ...row, enabled: true });
      setNotice(t('settings.acpCustomAgents.saved'));
      await reloadAgents();
    } catch (error) {
      setLoadError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
    }
  }

  async function removeAgent(row: AcpCustomAgent) {
    const accepted = await confirmAction(
      t('settings.acpCustomAgents.deleteMessage'),
      () => true,
      {
        title: t('settings.acpCustomAgents.deleteTitle', { name: row.name }),
        confirmLabel: t('settings.acpCustomAgents.delete'),
        destructive: true,
      },
    );
    if (!accepted) return;
    try {
      await acp.deleteCustomAgent(row.id);
      setAgents((items) => items.filter((item) => item.id !== row.id));
      setNotice(t('settings.acpCustomAgents.deleted'));
    } catch (error) {
      setLoadError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
    }
  }

  function requestInstallFromRegistry(entry: AcpRegistryEntry) {
    setConfirming({
      name: entry.name,
      command: entry.command,
      args: entry.args,
      packageSpec: entry.packageSpec ?? null,
      version: entry.version || null,
      sourceUrl: entry.repository ?? entry.sourceUrl,
      isBinaryDownload: needsBinaryDownload(entry.command, entry.packageSpec),
      onConfirm: async () => {
        await acp.installRegistryAgent(entry);
        setNotice(t('settings.acpCustomAgents.installed', { name: entry.name }));
        await reloadAgents();
        setTab('local');
      },
    });
  }

  async function runBinaryRepair(row: AcpCustomAgent) {
    const matchedEntry = registry?.entries.find(
      (entry) => `registry-${entry.id}` === row.id || entry.id === row.id,
    );
    const entry: AcpRegistryEntry = {
      id: row.id,
      name: row.name,
      version: row.version || matchedEntry?.version || 'latest',
      description: row.description || matchedEntry?.description || '',
      repository: row.sourceUrl ?? matchedEntry?.repository ?? null,
      homepage: matchedEntry?.homepage ?? null,
      command: row.command,
      args: row.args,
      packageSpec: row.packageSpec ?? matchedEntry?.packageSpec ?? null,
      archiveSha256: matchedEntry?.archiveSha256 ?? null,
      env: matchedEntry?.env ?? null,
      sourceId: matchedEntry?.sourceId ?? 'official',
      sourceName: matchedEntry?.sourceName ?? 'ACP Registry',
      sourceUrl: row.sourceUrl ?? matchedEntry?.sourceUrl ?? '',
    };
    setDownloadingIds((prev) => ({ ...prev, [row.id]: true }));
    setLoadError('');
    try {
      await acp.installRegistryAgent(entry);
      if (!mounted.current) return;
      setTests((prev) => {
        const next = { ...prev };
        delete next[row.id];
        return next;
      });
      setNotice(t('settings.acpCustomAgents.binaryDownloaded', { name: row.name }));
      await reloadAgents();
    } catch (error) {
      if (!mounted.current) return;
      setLoadError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
    } finally {
      if (mounted.current) {
        setDownloadingIds((prev) => {
          const next = { ...prev };
          delete next[row.id];
          return next;
        });
      }
    }
  }

  function requestBinaryRepair(row: AcpCustomAgent) {
    if (row.confirmed) {
      void runBinaryRepair(row);
      return;
    }
    setConfirming({
      name: row.name,
      command: row.command,
      args: row.args,
      packageSpec: row.packageSpec ?? null,
      version: row.version ?? null,
      sourceUrl: row.sourceUrl ?? null,
      isBinaryDownload: true,
      onConfirm: async () => {
        await runBinaryRepair(row);
      },
    });
  }

  async function addPrivateSource(event: FormEvent) {
    event.preventDefault();
    setSourceError('');
    try {
      const sources = await acp.saveRegistrySource({
        id: '',
        name: newSourceName.trim(),
        url: newSourceUrl.trim(),
        official: false,
        enabled: true,
      });
      setRegistry((prev) => (prev ? { ...prev, sources } : { entries: [], sources, fromCache: true, cachedAt: null, warnings: [] }));
      setNewSourceName('');
      setNewSourceUrl('');
      await loadRegistry(false);
    } catch (error) {
      setSourceError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
    }
  }

  async function toggleSource(source: AcpRegistrySource) {
    setSourceError('');
    try {
      const sources = await acp.saveRegistrySource({ ...source, enabled: !source.enabled });
      setRegistry((prev) => (prev ? { ...prev, sources } : null));
    } catch (error) {
      setSourceError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
    }
  }

  async function removeSource(source: AcpRegistrySource) {
    const accepted = await confirmAction(
      t('settings.acpCustomAgents.deleteSourceMessage', { name: source.name }),
      () => mounted.current,
      {
        title: t('settings.acpCustomAgents.deleteSourceTitle', { name: source.name }),
        confirmLabel: t('settings.acpCustomAgents.delete'),
        destructive: true,
      },
    );
    if (!accepted) return;
    setSourceError('');
    try {
      const sources = await acp.deleteRegistrySource(source.id);
      setRegistry((prev) => (prev ? { ...prev, sources } : null));
      setNotice(t('settings.acpCustomAgents.sourceDeleted'));
    } catch (error) {
      setSourceError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
    }
  }

  const filteredRegistry = useMemo(() => {
    const items = registry?.entries ?? [];
    const q = registryQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter((entry) => (
      entry.name.toLowerCase().includes(q)
      || entry.description.toLowerCase().includes(q)
      || entry.command.toLowerCase().includes(q)
      || (entry.packageSpec ?? '').toLowerCase().includes(q)
    ));
  }, [registry, registryQuery]);

  const installedIds = useMemo(() => new Set(agents.map((a) => a.id)), [agents]);

  if (editing) {
    return <section className={styles.panel} id="acp-custom-agents-settings" aria-label={t('settings.acpCustomAgents.title')}>
      <SettingsSubView
        title={editing.id ? t('settings.acpCustomAgents.edit') : t('settings.acpCustomAgents.add')}
        hint={t('settings.acpCustomAgents.hint')}
        onBack={() => setEditing(null)}
        backDisabled={editorBusy}
      >
        <CustomAgentEditor
          draft={editing}
          onCancel={() => setEditing(null)}
          onBusyChange={setEditorBusy}
          onRequestConfirm={(payload, onConfirmedSave) => {
            setConfirming({
              name: payload.name,
              command: payload.command,
              args: payload.args,
              packageSpec: payload.packageSpec ?? null,
              version: payload.version ?? null,
              sourceUrl: payload.sourceUrl ?? null,
              onConfirm: async () => {
                await onConfirmedSave();
                setEditing(null);
                setNotice(t('settings.acpCustomAgents.saved'));
                await reloadAgents();
              },
            });
          }}
          onSaved={() => {
            setEditing(null);
            setNotice(t('settings.acpCustomAgents.saved'));
            void reloadAgents();
          }}
        />
      </SettingsSubView>
      {confirming && <CommandConfirmModal
        target={confirming}
        busy={confirmBusy}
        onCancel={() => { if (!confirmBusy) setConfirming(null); }}
        onAccept={async () => {
          setConfirmBusy(true);
          try {
            await confirming.onConfirm();
            setConfirming(null);
          } catch (error) {
            setLoadError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
            setConfirming(null);
          } finally {
            setConfirmBusy(false);
          }
        }}
      />}
    </section>;
  }

  return <section className={styles.panel} id="acp-custom-agents-settings" aria-labelledby="acp-custom-agents-title">
    <header className={styles.head}>
      <div>
        <h2 id="acp-custom-agents-title">{t('settings.acpCustomAgents.title')}</h2>
        <p>{t('settings.acpCustomAgents.description')}</p>
        {agents.length > 0 && <p className={styles.hostCount}>{t('settings.acpCustomAgents.count', { count: agents.length })}</p>}
      </div>
      <div className={customStyles.headControls}>
        <Segmented
          label={t('settings.acpCustomAgents.title')}
          value={tab}
          onChange={setTab}
          options={[
            { value: 'local', label: t('settings.acpCustomAgents.tabLocal') },
            { value: 'registry', label: t('settings.acpCustomAgents.tabRegistry') },
          ]}
        />
        {/* An empty list carries its own add button; the header only takes over once there is content or a load error. */}
        {tab === 'local'
          ? (agents.length > 0 || Boolean(loadError)) && <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => setEditing(emptyDraft())}>{t('settings.acpCustomAgents.add')}</Button>
          : <Button variant="primary" loading={registryBusy} disabled={registryBusy} icon={<Icon name="refresh" size={14} />} onClick={() => void loadRegistry(false)}>
            {registryBusy ? t('settings.acpCustomAgents.registryRefreshing') : t('settings.acpCustomAgents.registryRefresh')}
          </Button>}
      </div>
    </header>

    {notice && <StatusBanner tone="success" autoDismissMs={5000} onDismiss={() => setNotice('')}>{notice}</StatusBanner>}
    {loadError && <div className={styles.error} role="alert"><span>{loadError}</span><Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void reloadAgents()}>{t('settings.acpCustomAgents.retry')}</Button></div>}

    {tab === 'local' && <>
      {!loaded && !loadError && <div className={customStyles.skeletonWrap} role="status" aria-label={t('common.loading.note')}><SkeletonRows count={2} /></div>}
      {loaded && !loadError && !agents.length && <div className={customStyles.empty} data-custom-agents-empty="">
        <span className={styles.hostGlyph} aria-hidden="true"><Icon name="terminal" size={16} /></span>
        <div className={customStyles.emptyCopy}>
          <strong>{t('settings.acpCustomAgents.emptyTitle')}</strong>
          <p>{t('settings.acpCustomAgents.emptyDetail')}</p>
        </div>
        <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => setEditing(emptyDraft())}>{t('settings.acpCustomAgents.add')}</Button>
      </div>}
      {agents.length > 0 && <ul className={styles.list} aria-label={t('settings.acpCustomAgents.tabLocal')}>
        {agents.map((row) => {
          const status = tests[row.id];
          const state = status === 'running' ? 'running' : status ? (status.ok ? 'ok' : 'failed') : 'untested';
          const cmd = fullCommandLine(row.command, row.args);
          const pendingBinary = needsBinaryDownload(row.command, row.packageSpec);
          const downloading = Boolean(downloadingIds[row.id]);
          return <li key={row.id} className={styles.host} data-connection={state} data-custom-agent-id={row.id}>
            <span className={styles.hostGlyph} aria-hidden="true"><Icon name="terminal" size={16} /></span>
            <span className={styles.hostCopy}>
              <strong title={row.name}>{row.name}</strong>
              <span className={styles.hostMeta}>
                <code title={cmd}>{cmd}</code>
                <Badge tone={row.enabled ? 'neutral' : 'warning'}>{t(row.enabled ? 'settings.acpCustomAgents.enabledBadge' : 'settings.acpCustomAgents.disabledBadge')}</Badge>
                <Badge tone={row.confirmed ? 'neutral' : 'warning'}>{t(row.confirmed ? 'settings.acpCustomAgents.confirmedBadge' : 'settings.acpCustomAgents.unconfirmedBadge')}</Badge>
                {pendingBinary && <Badge tone="warning">{t('settings.acpCustomAgents.binaryPendingBadge')}</Badge>}
                {row.version && <Badge tone="neutral">v{row.version}</Badge>}
              </span>
              {status && status !== 'running' && <span className={styles.result} data-tone={status.ok ? 'ok' : 'failed'} role="status">
                <Icon name={status.ok ? 'check' : 'alert'} size={12} />
                {status.ok
                  ? t('settings.acpCustomAgents.testOk', { agent: status.agentName ?? row.name, version: status.protocolVersion ?? 1 })
                  : (status.error ?? t('settings.acpCustomAgents.testFailed'))}
              </span>}
            </span>
            <span className={styles.hostActions}>
              {pendingBinary && <Button
                size="sm"
                variant="primary"
                disabled={downloading}
                loading={downloading}
                data-download-binary={row.id}
                onClick={() => requestBinaryRepair(row)}
              >
                {downloading ? t('settings.acpCustomAgents.downloadingBinary') : t('settings.acpCustomAgents.downloadBinary')}
              </Button>}
              <Button size="sm" onClick={() => void toggleEnable(row)}>
                {t(row.enabled ? 'settings.acpCustomAgents.disable' : 'settings.acpCustomAgents.enable')}
              </Button>
              <Button disabled={status === 'running' || downloading} loading={status === 'running'} icon={<Icon name="refresh" size={14} />} onClick={() => void testAgent(row)}>
                {status === 'running' ? t('settings.acpCustomAgents.testing') : t('settings.acpCustomAgents.test')}
              </Button>
              <IconButton aria-label={`${t('settings.acpCustomAgents.edit')} ${row.name}`} title={t('settings.acpCustomAgents.edit')} icon={<Icon name="pencil" size={15} />} onClick={() => setEditing(draftFrom(row))} />
              <IconButton className={styles.danger} aria-label={`${t('settings.acpCustomAgents.delete')} ${row.name}`} title={t('settings.acpCustomAgents.delete')} icon={<Icon name="trash" size={15} />} onClick={() => void removeAgent(row)} />
            </span>
          </li>;
        })}
      </ul>}
    </>}

    {tab === 'registry' && <div className={styles.editor} data-acp-registry-panel="">
      {registry?.fromCache && <StatusBanner tone="warning">{t('settings.acpCustomAgents.registryCacheNotice')}</StatusBanner>}
      {registry?.warnings.map((warning, idx) => <StatusBanner key={idx} tone="warning">{warning}</StatusBanner>)}
      {sourceError && <div className={styles.error} role="alert"><span>{sourceError}</span></div>}

      <div className={styles.field}>
        <span>{t('settings.acpCustomAgents.registrySourcesTitle')}</span>
        <ul className={styles.list}>
          {(registry?.sources ?? []).map((src) => <li key={src.id} className={styles.host}>
            <span className={styles.hostCopy}>
              <strong>{src.name}</strong>
              <span className={styles.hostMeta}>
                <code title={src.url}>{src.url}</code>
                <Badge tone="neutral">{t(src.official ? 'settings.acpCustomAgents.registryOfficialBadge' : 'settings.acpCustomAgents.registryPrivateBadge')}</Badge>
              </span>
            </span>
            <span className={styles.hostActions}>
              <Button size="sm" onClick={() => void toggleSource(src)}>
                {t(src.enabled ? 'settings.acpCustomAgents.disable' : 'settings.acpCustomAgents.enable')}
              </Button>
              {!src.official && <IconButton className={styles.danger} aria-label={`${t('settings.acpCustomAgents.delete')} ${src.name}`} icon={<Icon name="trash" size={15} />} onClick={() => void removeSource(src)} />}
            </span>
          </li>)}
        </ul>
        <form onSubmit={addPrivateSource} className={customStyles.sourceForm}>
          <input
            className={customStyles.sourceNameInput}
            value={newSourceName}
            maxLength={120}
            placeholder={t('settings.acpCustomAgents.registrySourceNamePlaceholder')}
            onChange={(e) => setNewSourceName(e.target.value)}
            required
          />
          <input
            className={customStyles.sourceUrlInput}
            value={newSourceUrl}
            maxLength={2048}
            placeholder={t('settings.acpCustomAgents.registrySourceUrlPlaceholder')}
            spellCheck={false}
            onChange={(e) => setNewSourceUrl(e.target.value)}
            required
          />
          <Button type="submit" icon={<Icon name="plus" size={14} />}>{t('settings.acpCustomAgents.registryAddSource')}</Button>
        </form>
      </div>

      <label className={styles.field}>
        <input
          value={registryQuery}
          placeholder={t('settings.acpCustomAgents.registrySearchPlaceholder')}
          onChange={(e) => setRegistryQuery(e.target.value)}
        />
      </label>

      {registryBusy && !registry
        ? <div className={customStyles.skeletonWrap} role="status" aria-label={t('settings.acpCustomAgents.registryRefreshing')}><SkeletonRows count={3} /></div>
        : filteredRegistry.length === 0
          ? <EmptyState icon="plug" title={t('settings.acpCustomAgents.registryEmpty')} />
        : <ul className={styles.list} aria-label={t('settings.acpCustomAgents.tabRegistry')}>
          {filteredRegistry.map((entry) => {
            const cmd = fullCommandLine(entry.command, entry.args);
            const alreadyInstalled = installedIds.has(`registry-${entry.id}`);
            return <li key={`${entry.sourceId}:${entry.id}`} className={styles.host} data-registry-entry-id={entry.id}>
              <span className={styles.hostGlyph} aria-hidden="true"><Icon name="plug" size={16} /></span>
              <span className={styles.hostCopy}>
                <strong>{entry.name}</strong>
                {entry.description && <span className={styles.path}>{entry.description}</span>}
                <span className={styles.hostMeta}>
                  <code title={cmd}>{cmd}</code>
                  <Badge tone="neutral">v{entry.version}</Badge>
                  <Badge tone="neutral">{entry.sourceName}</Badge>
                </span>
              </span>
              <span className={styles.hostActions}>
                <Button
                  variant={alreadyInstalled ? 'ghost' : 'primary'}
                  onClick={() => requestInstallFromRegistry(entry)}
                >
                  {t(alreadyInstalled ? 'settings.acpCustomAgents.registryInstalled' : 'settings.acpCustomAgents.registryInstall')}
                </Button>
              </span>
            </li>;
          })}
        </ul>}
    </div>}

    {confirming && <CommandConfirmModal
      target={confirming}
      busy={confirmBusy}
      onCancel={() => { if (!confirmBusy) setConfirming(null); }}
      onAccept={async () => {
        setConfirmBusy(true);
        try {
          await confirming.onConfirm();
          setConfirming(null);
        } catch (error) {
          setLoadError(errorText(error, t('settings.acpCustomAgents.saveFailed')));
          setConfirming(null);
        } finally {
          setConfirmBusy(false);
        }
      }}
    />}
  </section>;
}

function CommandConfirmModal({
  target,
  busy,
  onCancel,
  onAccept,
}: {
  target: ConfirmationTarget;
  busy: boolean;
  onCancel: () => void;
  onAccept: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const cmd = fullCommandLine(target.command, target.args);
  return <GuideDialog
    open
    title={`${t('settings.acpCustomAgents.confirmTitle')} — ${target.name}`}
    closeDisabled={busy}
    onClose={onCancel}
  >
    <div className={customStyles.confirmBody} data-acp-custom-agent-confirm="">
      <p className={customStyles.confirmWarning}>
        <Icon name="alert" size={16} />
        <span>{t('settings.acpCustomAgents.confirmWarning')}</span>
      </p>
      <div className={customStyles.confirmFields}>
        <div className={customStyles.confirmField}>
          <span>{t('settings.acpCustomAgents.confirmCommand')}</span>
          <code className={customStyles.confirmCode} data-confirm-command="">{cmd}</code>
        </div>
        <div className={customStyles.confirmField}>
          <span>{t('settings.acpCustomAgents.confirmPackage')}</span>
          <code className={customStyles.confirmCode} data-confirm-package="">{[target.packageSpec, target.version ? `v${target.version}` : null].filter(Boolean).join(' · ') || '—'}</code>
        </div>
        <div className={customStyles.confirmField}>
          <span>{t('settings.acpCustomAgents.confirmSource')}</span>
          <code className={customStyles.confirmCode} data-confirm-source="">{target.sourceUrl || t('settings.acpCustomAgents.confirmSourceLocal')}</code>
        </div>
      </div>
      {target.isBinaryDownload && <p className={customStyles.confirmNote}>{t('settings.acpCustomAgents.confirmBinaryNote')}</p>}
      <div className="dialog-footer">
        <span className="dialog-footer-gap" />
        <Button type="button" onClick={onCancel} disabled={busy}>{t('settings.acpCustomAgents.cancel')}</Button>
        <Button type="button" variant="primary" loading={busy} disabled={busy} data-confirm-accept="" onClick={() => void onAccept()}>
          {busy && target.isBinaryDownload ? t('settings.acpCustomAgents.confirmInstalling') : t('settings.acpCustomAgents.confirmAccept')}
        </Button>
      </div>
    </div>
  </GuideDialog>;
}

function CustomAgentEditor({
  draft: initial,
  onCancel,
  onSaved,
  onBusyChange,
  onRequestConfirm,
}: {
  draft: AgentDraft;
  onCancel: () => void;
  onSaved: () => void;
  onBusyChange?: (busy: boolean) => void;
  onRequestConfirm: (agent: AcpCustomAgent, onConfirmedSave: () => Promise<void>) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [secretNotice, setSecretNotice] = useState('');
  const formId = useId();

  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);

  function buildPayload(forceConfirm = false): AcpCustomAgent {
    const args = draft.argsText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const env: AcpCustomAgentEnvVar[] = draft.env
      .filter((row) => row.key.trim().length > 0)
      .map((row) => (
        row.credentialReference
          ? { key: row.key.trim(), value: null, credentialReference: row.credentialReference }
          : { key: row.key.trim(), value: row.value, credentialReference: null }
      ));
    return {
      id: draft.id,
      name: draft.name.trim(),
      command: draft.command.trim(),
      args,
      cwd: draft.cwd.trim() || null,
      env,
      probeCapabilities: draft.probeCapabilities,
      enabled: draft.enabled,
      confirmed: forceConfirm || draft.confirmed,
      sourceUrl: draft.sourceUrl.trim() || null,
      packageSpec: draft.packageSpec.trim() || null,
      version: draft.version.trim() || null,
      description: draft.description.trim() || null,
      updatedAt: Date.now(),
    };
  }

  async function saveSecretForRow(index: number) {
    const row = draft.env[index];
    if (!row || !row.value.trim()) return;
    setError('');
    setDraft((prev) => ({
      ...prev,
      env: prev.env.map((item, i) => (i === index ? { ...item, savingSecret: true } : item)),
    }));
    try {
      const refId = await acp.storeCustomAgentSecret(row.credentialReference, row.value);
      setDraft((prev) => ({
        ...prev,
        env: prev.env.map((item, i) => (
          i === index
            ? { ...item, value: '', credentialReference: refId, savingSecret: false }
            : item
        )),
      }));
      setSecretNotice(t('settings.acpCustomAgents.envSecretSaved'));
    } catch (err) {
      setError(errorText(err, t('settings.acpCustomAgents.saveFailed')));
      setDraft((prev) => ({
        ...prev,
        env: prev.env.map((item, i) => (i === index ? { ...item, savingSecret: false } : item)),
      }));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    const payload = buildPayload(false);
    if (payload.enabled && !payload.confirmed) {
      onRequestConfirm(payload, async () => {
        await acp.saveCustomAgent(buildPayload(true));
      });
      return;
    }
    setBusy(true);
    try {
      await acp.saveCustomAgent(payload);
      onSaved();
    } catch (failure) {
      setError(errorText(failure, t('settings.acpCustomAgents.saveFailed')));
    } finally {
      setBusy(false);
    }
  }

  return <form className={styles.editor} onSubmit={submit} id={formId}>
    <label className={styles.field}>
      <span>{t('settings.acpCustomAgents.name')}</span>
      <input value={draft.name} maxLength={120} placeholder={t('settings.acpCustomAgents.namePlaceholder')} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required />
    </label>
    <label className={styles.field}>
      <span>{t('settings.acpCustomAgents.command')}</span>
      <input value={draft.command} maxLength={512} spellCheck={false} placeholder={t('settings.acpCustomAgents.commandPlaceholder')} onChange={(e) => setDraft({ ...draft, command: e.target.value, confirmed: false })} required />
    </label>
    <label className={styles.field}>
      <span>{t('settings.acpCustomAgents.args')}</span>
      <textarea rows={3} value={draft.argsText} spellCheck={false} placeholder={t('settings.acpCustomAgents.argsPlaceholder')} onChange={(e) => setDraft({ ...draft, argsText: e.target.value, confirmed: false })} />
    </label>
    <label className={styles.field}>
      <span>{t('settings.acpCustomAgents.cwd')}</span>
      <input value={draft.cwd} maxLength={1024} spellCheck={false} placeholder={t('settings.acpCustomAgents.cwdPlaceholder')} onChange={(e) => setDraft({ ...draft, cwd: e.target.value })} />
    </label>
    <div className={customStyles.checkboxGroup}>
      <label className={customStyles.checkboxField} data-agent-checkbox="probeCapabilities">
        <input type="checkbox" checked={draft.probeCapabilities} onChange={(e) => setDraft({ ...draft, probeCapabilities: e.target.checked })} />
        <span>{t('settings.acpCustomAgents.probeCapabilities')}</span>
      </label>
      <label className={customStyles.checkboxField} data-agent-checkbox="enabled">
        <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
        <span>{t('settings.acpCustomAgents.enable')}</span>
      </label>
    </div>

    <div className={styles.field}>
      <span>{t('settings.acpCustomAgents.envTitle')}</span>
      {secretNotice && <StatusBanner tone="success" autoDismissMs={4000} onDismiss={() => setSecretNotice('')}>{secretNotice}</StatusBanner>}
      {draft.env.map((row, idx) => <div key={row.id} className={customStyles.envRow}>
        <input
          className={customStyles.envKeyInput}
          value={row.key}
          maxLength={128}
          spellCheck={false}
          placeholder={t('settings.acpCustomAgents.envKeyPlaceholder')}
          onChange={(e) => setDraft((prev) => ({ ...prev, env: prev.env.map((it, i) => (i === idx ? { ...it, key: e.target.value } : it)) }))}
        />
        {row.credentialReference
          ? <Badge tone="neutral"><Icon name="lock" size={12} />{t('settings.acpCustomAgents.envSecretBadge')} · {row.credentialReference}</Badge>
          : <>
            <input
              className={customStyles.envValueInput}
              value={row.value}
              spellCheck={false}
              placeholder={t('settings.acpCustomAgents.envValuePlaceholder')}
              onChange={(e) => setDraft((prev) => ({ ...prev, env: prev.env.map((it, i) => (i === idx ? { ...it, value: e.target.value } : it)) }))}
            />
            <Button type="button" size="sm" disabled={!row.value.trim() || row.savingSecret} loading={row.savingSecret} onClick={() => void saveSecretForRow(idx)}>
              {t('settings.acpCustomAgents.envStoreSecret')}
            </Button>
          </>}
        <IconButton
          type="button"
          className={styles.danger}
          aria-label={t('settings.acpCustomAgents.delete')}
          icon={<Icon name="trash" size={14} />}
          onClick={() => setDraft((prev) => ({ ...prev, env: prev.env.filter((_, i) => i !== idx) }))}
        />
      </div>)}
      <Button
        type="button"
        size="sm"
        icon={<Icon name="plus" size={13} />}
        onClick={() => setDraft((prev) => ({ ...prev, env: [...prev.env, { id: `env-${Date.now()}-${prev.env.length}`, key: '', value: '', credentialReference: null }] }))}
      >
        {t('settings.acpCustomAgents.envAdd')}
      </Button>
    </div>

    <label className={styles.field}>
      <span>{t('settings.acpCustomAgents.sourceUrl')}</span>
      <input value={draft.sourceUrl} maxLength={1024} spellCheck={false} onChange={(e) => setDraft({ ...draft, sourceUrl: e.target.value })} />
    </label>
    <label className={styles.field}>
      <span>{t('settings.acpCustomAgents.packageSpec')}</span>
      <input value={draft.packageSpec} maxLength={512} spellCheck={false} onChange={(e) => setDraft({ ...draft, packageSpec: e.target.value })} />
    </label>
    <label className={styles.field}>
      <span>{t('settings.acpCustomAgents.version')}</span>
      <input value={draft.version} maxLength={128} spellCheck={false} onChange={(e) => setDraft({ ...draft, version: e.target.value })} />
    </label>

    {error && <div className={styles.error} role="alert"><span>{error}</span></div>}
    <div className={styles.footer}>
      <Button type="button" onClick={onCancel} disabled={busy}>{t('settings.acpCustomAgents.cancel')}</Button>
      <Button type="submit" variant="primary" loading={busy} disabled={busy}>{t('settings.acpCustomAgents.save')}</Button>
    </div>
  </form>;
}

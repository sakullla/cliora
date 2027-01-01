import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFile } from '@tauri-apps/plugin-dialog';
import { Icon } from '../../components/Icon';
import { confirmAction } from '../../lib/confirm';
import { errorMessage, formatFailure, withNextStep } from '../../lib/feedback';
import { getRemoteHostHealth, native, nativeAvailable } from '../../lib/native';
import type { LocalRemoteAgentInfo, RemoteTarget, SshConfigImportPreview, SshConfigImportSelection } from '../../types/remote';
import { Badge, Button, IconButton, StatePanel } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { REMOTE_AGENTS_CHANGED_EVENT, pickAndImportLocalRemoteAgent } from '../remote/RemoteAgentRecovery';
import { RemoteWriteRecovery } from '../remote/RemoteWriteRecovery';
import { keepHosts } from '../../lib/hostList';
import { RemoteHostList, type HostTest as TestState } from './RemoteHostList';
import { RemoteHostEditor } from './RemoteHostEditor';
import { SettingsSubView } from './SettingsLayout';
import styles from './RemoteHosts.module.css';

export type PasswordStatus = boolean | 'failed';

const knownAgentSources = new Set(['cache', 'download', 'manual', 'dev_override']);
/** Cap automatic health refresh on entering the Remote Hosts page so large host lists remain bounded. */
const AUTO_HEALTH_LIMIT = 12;
const AUTO_HEALTH_TTL_MS = 60_000;
const SSH_PAGE_SIZE = 48;

function formatBytes(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '0 B';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function errorText(error: unknown, fallback: string) {
  if (typeof error === 'string') return error;
  return withNextStep(errorMessage(error, '') || fallback, error);
}

const notifyTargetsChanged = () => window.dispatchEvent(new Event('cliora:remote-targets-changed'));

/** Add, edit, test and remove SSH hosts. One form, three required fields; the rest is optional. */
export function RemoteHosts({ hidden = false, onSubViewChange }: { hidden?: boolean; onSubViewChange?: (active: boolean) => void } = {}) {
  const { t } = useTranslation();
  const [targets, setTargets] = useState<RemoteTarget[]>([]);
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  /** Saved passwords, known only for the hosts looked up so far: each lookup reads the credential store. */
  const [passwords, setPasswords] = useState<ReadonlyMap<string, PasswordStatus>>(() => new Map());
  const passwordReads = useRef(new Map<string, Promise<ReadonlyMap<string, PasswordStatus>>>());
  const [lastEdited, setLastEdited] = useState<RemoteTarget | null>(null);
  const [loaded, setLoaded] = useState(!nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<RemoteTarget | 'new' | null>(null);
  const [removing, setRemoving] = useState('');
  const [notice, setNotice] = useState('');
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [agents, setAgents] = useState<LocalRemoteAgentInfo[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsError, setAgentsError] = useState('');
  const [agentNotice, setAgentNotice] = useState('');
  const [importingAgent, setImportingAgent] = useState(false);
  const [recoveryState, setRecoveryState] = useState<{ target: RemoteTarget; token: number } | null>(null);
  const sshRead = useRef(0);
  const importingSsh = useRef(false);
  const [sshQuery, setSshQuery] = useState('');
  const [sshLimit, setSshLimit] = useState(SSH_PAGE_SIZE);
  const [sshImportOpen, setSshImportOpen] = useState(false);
  const [sshImportPath, setSshImportPath] = useState<string | null>(null);
  const [sshPreview, setSshPreview] = useState<SshConfigImportPreview | null>(null);
  const [sshLoading, setSshLoading] = useState(false);
  const [sshImporting, setSshImporting] = useState(false);
  const [sshError, setSshError] = useState('');
  const [sshSelected, setSshSelected] = useState<Set<string>>(() => new Set());
  const [sshOverwrite, setSshOverwrite] = useState<Set<string>>(() => new Set());
  const [checkingAll, setCheckingAll] = useState<{ done: number; total: number } | null>(null);
  const batchCheckSeq = useRef(0);
  const batchCancelledIds = useRef(new Set<string>());
  const initialHealthChecked = useRef(false);
  const testRequests = useRef(new Map<string, AbortController>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sshRead.current += 1;
      batchCheckSeq.current += 1;
      clearTimeout(visibleTimer.current);
      for (const request of testRequests.current.values()) request.abort();
      testRequests.current.clear();
    };
  }, []);
  function cancelTest(id: string) {
    batchCancelledIds.current.add(id);
    testRequests.current.get(id)?.abort();
    testRequests.current.delete(id);
    setTests(old => { const next = { ...old }; delete next[id]; return next; });
  }
  function edit(target: RemoteTarget) {
    cancelTest(target.id);
    setEditing(target);
    void readPasswords([target]);
  }

  function retryPassword(target: RemoteTarget) {
    passwordReads.current.delete(target.id);
    setPasswords(old => { const next = new Map(old); next.delete(target.id); return next; });
    return readPasswords([target]);
  }

  /** Looks up hosts not asked about yet, all in one call; a host already being read joins that read. */
  async function readPasswords(hosts: RemoteTarget[]): Promise<ReadonlyMap<string, PasswordStatus>> {
    const wanted = hosts.filter((target) => target.authMethod === 'password');
    const ids = wanted.map((target) => target.id).filter((id) => !passwordReads.current.has(id));
    if (ids.length) {
      const read = native.listRemoteSavedPasswords(ids).then(
        found => new Map<string, PasswordStatus>(ids.map(id => [id, Array.isArray(found) ? found.includes(id) : 'failed'])),
        () => new Map<string, PasswordStatus>(ids.map(id => [id, 'failed'])),
      );
      for (const id of ids) passwordReads.current.set(id, read);
      void read.then((values) => {
        // A password saved while this read was under way is the newer answer.
        const fresh = [...values].filter(([id]) => passwordReads.current.get(id) === read);
        if (mounted.current && fresh.length) setPasswords((old) => new Map([...old, ...fresh]));
      });
    }
    const reads = await Promise.all(wanted.map((target) => passwordReads.current.get(target.id)!));
    return new Map(reads.flatMap((values) => [...values]));
  }
  const visibleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Scrolling passes many rows; only where it comes to rest is worth a read. */
  function onVisible(ids: string[]) {
    clearTimeout(visibleTimer.current);
    const known = new Set(ids);
    const missing = targets.filter((target) => known.has(target.id) && target.authMethod === 'password' && !passwordReads.current.has(target.id));
    if (missing.length) visibleTimer.current = setTimeout(() => { if (mounted.current) void readPasswords(missing); }, 60);
  }

  const agentRead = useRef(0);
  async function reloadAgents() {
    if (!nativeAvailable) return;
    const request = ++agentRead.current;
    setAgentsLoading(true);
    try {
      const items = await native.listLocalRemoteAgents();
      if (!mounted.current || request !== agentRead.current) return;
      setAgents(Array.isArray(items) ? items : []);
      setAgentsError('');
    } catch {
      if (mounted.current && request === agentRead.current) setAgentsError(t('settings.remoteSsh.agents.loadFailed'));
    } finally {
      if (mounted.current && request === agentRead.current) setAgentsLoading(false);
    }
  }

  async function importLocalAgent() {
    if (importingAgent || !nativeAvailable) return;
    setImportingAgent(true);
    setAgentsError('');
    setAgentNotice('');
    try {
      const imported = await pickAndImportLocalRemoteAgent(
        t('common.remoteAgent.pickArchiveTitle'),
        t('common.remoteAgent.archiveFilter'),
      );
      if (!imported || !mounted.current) return;
      setAgents(current => [...current.filter(item => !(item.target === imported.target && item.version === imported.version)), imported].sort((a, b) => a.target.localeCompare(b.target)));
      setAgentNotice(t('settings.remoteSsh.agents.importSuccess', { target: imported.target, version: imported.version }));
      void reloadAgents();
    } catch (error) {
      if (mounted.current) {
        setAgentsError(formatFailure(error, t('settings.remoteSsh.agents.importFailed'), t('common.remoteAgent.importFailedNext')));
      }
    } finally {
      if (mounted.current) setImportingAgent(false);
    }
  }

  const targetRead = useRef(0);
  async function reload() {
    if (!nativeAvailable) return;
    const request = ++targetRead.current;
    setLoadError('');
    setLoaded(false);
    try {
      const list = await native.listRemoteTargets();
      if (!mounted.current || request !== targetRead.current) return;
      const resolved = Array.isArray(list) ? list : [];
      setTargets(resolved);
      if (Array.isArray(list)) keepHosts(list.map((target) => target.id));
      setLoadError('');
      if (!initialHealthChecked.current) {
        initialHealthChecked.current = true;
        // A password or an external config may prompt or invoke local
        // commands. Leave these hosts for an explicit connectivity check.
        const health = getRemoteHostHealth();
        const now = Date.now();
        const recent: Record<string, TestState> = {};
        const autoTargets: RemoteTarget[] = [];
        for (const item of resolved) {
          if (item.enabled === false) continue;
          const known = health.get(item.id);
          if (known?.probedAt && (known.status === 'failed' || known.rttMs != null) && now - known.probedAt < AUTO_HEALTH_TTL_MS) {
            if (known.status === 'ok' && known.stage !== 'remote_path') {
              recent[item.id] = { state: 'ok', rttMs: known.rttMs, detail: t('settings.remoteSsh.ready') };
            } else {
              recent[item.id] = { state: 'failed', detail: known.detail || t('settings.remoteSsh.testFailed'), stage: known.stage };
            }
          } else if (autoTargets.length < AUTO_HEALTH_LIMIT && !item.sshConfig && item.authMethod === 'key') {
            autoTargets.push(item);
          }
        }
        if (Object.keys(recent).length) setTests(old => ({ ...recent, ...old }));
        if (autoTargets.length > 0) void checkAllHealth(autoTargets);
      }
    } catch { if (request === targetRead.current) setLoadError(t('settings.remoteSsh.loadFailed')); }
    finally { if (request === targetRead.current) setLoaded(true); }
  }
  useEffect(() => { void reload(); void reloadAgents(); }, []);
  useEffect(() => {
    const onChanged = () => { void reloadAgents(); };
    window.addEventListener(REMOTE_AGENTS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(REMOTE_AGENTS_CHANGED_EVENT, onChanged);
  }, []);

  async function test(target: RemoteTarget) {
    cancelTest(target.id);
    const controller = new AbortController();
    testRequests.current.set(target.id, controller);
    const current = () => mounted.current && testRequests.current.get(target.id) === controller && !controller.signal.aborted;
    setTests((old) => ({ ...old, [target.id]: { state: 'running' } }));
    try {
      if (target.authMethod === 'password') {
        const checked = await (passwords.get(target.id) === 'failed' ? retryPassword(target) : readPasswords([target]));
        if (!current()) return;
        const state = checked.get(target.id);
        if (state !== true) {
          const detail = t(state === 'failed' ? 'settings.remoteSsh.readFailed' : 'settings.remoteSsh.testNeedsPassword');
          setTests(old => ({ ...old, [target.id]: { state: 'failed', detail } }));
          return;
        }
      }
      const result = await native.testRemoteTarget(target, null, { signal: controller.signal });
      if (!current()) return;
      if (result.reachable) {
        setTests((old) => ({
          ...old,
          [target.id]: {
            state: 'ok',
            rttMs: result.rttMs ?? null,
            detail: result.system?.trim() || t('settings.remoteSsh.ready'),
          },
        }));
      } else {
        setTests((old) => ({
          ...old,
          [target.id]: {
            state: 'failed',
            stage: result.stage || null,
            detail: result.detail?.trim() || t('settings.remoteSsh.testFailed'),
          },
        }));
      }
    } catch (error) {
      const stage = error && typeof error === 'object' && 'remote' in error
        ? String((error as { remote?: { stage?: string } }).remote?.stage ?? '') || null
        : null;
      if (current()) setTests((old) => ({ ...old, [target.id]: { state: 'failed', stage, detail: errorText(error, t('settings.remoteSsh.testFailed')), error } }));
    } finally { if (testRequests.current.get(target.id) === controller) testRequests.current.delete(target.id); }
  }

  async function checkAllHealth(subset?: RemoteTarget[]) {
    if (!nativeAvailable || checkingAll) return;
    const candidates = (subset ?? targetsRef.current).filter((item) => item.enabled !== false && !testRequests.current.has(item.id));
    if (!candidates.length) return;
    const seq = ++batchCheckSeq.current;
    batchCancelledIds.current.clear();
    let done = 0;
    setCheckingAll({ done: 0, total: candidates.length });
    setTests(old => {
      const next = { ...old };
      for (const item of candidates) next[item.id] = { state: 'running' };
      return next;
    });
    let cursor = 0;
    const concurrency = Math.min(3, candidates.length);
    const worker = async () => {
      while (cursor < candidates.length && mounted.current && batchCheckSeq.current === seq) {
        const target = candidates[cursor++];
        if (batchCancelledIds.current.has(target.id)) {
          done += 1;
          if (mounted.current && batchCheckSeq.current === seq) {
            setCheckingAll({ done, total: candidates.length });
          }
          continue;
        }
        try {
          const probe = await native.probeRemoteTargetHealth(target.id);
          if (!mounted.current || batchCheckSeq.current !== seq) return;
          if (batchCancelledIds.current.has(target.id)) continue;
          if (!probe || typeof probe !== 'object' || typeof probe.reachable !== 'boolean') {
            setTests((old) => { const next = { ...old }; if (next[target.id]?.state === 'running') delete next[target.id]; return next; });
          } else if (probe.reachable) {
            setTests((old) => ({
              ...old,
              [target.id]: {
                state: 'ok',
                rttMs: probe.rttMs ?? null,
                detail: probe.system?.trim() || t('settings.remoteSsh.ready'),
              },
            }));
          } else {
            setTests((old) => ({
              ...old,
              [target.id]: {
                state: 'failed',
                stage: probe.stage || null,
                detail: probe.detail?.trim() || t('settings.remoteSsh.testFailed'),
              },
            }));
          }
        } catch (error) {
          if (!mounted.current || batchCheckSeq.current !== seq) return;
          if (batchCancelledIds.current.has(target.id)) continue;
          setTests((old) => ({
            ...old,
            [target.id]: {
              state: 'failed',
              stage: null,
              detail: errorText(error, t('settings.remoteSsh.testFailed')),
              error,
            },
          }));
        } finally {
          done += 1;
          if (mounted.current && batchCheckSeq.current === seq) {
            setCheckingAll({ done, total: candidates.length });
          }
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    } finally {
      if (mounted.current && batchCheckSeq.current === seq) setCheckingAll(null);
    }
  }

  async function loadSshPreview(path: string | null) {
    if (!nativeAvailable) return;
    const request = ++sshRead.current;
    setSshLoading(true);
    setSshQuery('');
    setSshLimit(SSH_PAGE_SIZE);
    setSshError('');
    setSshPreview(null);
    setSshSelected(new Set());
    setSshOverwrite(new Set());
    try {
      const preview = await native.previewSshConfigImport(path);
      if (!mounted.current || request !== sshRead.current) return;
      setSshPreview(preview);
      setSshSelected(new Set(preview.candidates.filter((item) => !item.duplicate).map((item) => item.alias)));
    } catch (err) {
      if (!mounted.current || request !== sshRead.current) return;
      setSshError(t('settings.sshImport.loadFailed', { detail: errorText(err, t('settings.remoteSsh.loadFailed')) }));
    } finally {
      if (mounted.current && request === sshRead.current) setSshLoading(false);
    }
  }

  function openSshImport() {
    setSshImportPath(null);
    setSshImportOpen(true);
    void loadSshPreview(null);
  }

  function closeSshImport() {
    if (importingSsh.current) return;
    sshRead.current += 1;
    setSshImportOpen(false);
    setSshPreview(null);
  }

  async function chooseSshConfigFile() {
    const request = sshRead.current;
    try {
      const picked = await pickFile({ directory: false, multiple: false, title: t('settings.sshImport.chooseFile') });
      if (typeof picked === 'string' && mounted.current && request === sshRead.current && !importingSsh.current) {
        setSshImportPath(picked);
        await loadSshPreview(picked);
      }
    } catch { /* User cancelled file picker. */ }
  }

  const needsOverwrite = sshPreview?.candidates.some(item =>
    item.duplicate && sshSelected.has(item.alias) && !sshOverwrite.has(item.alias));
  const query = sshQuery.trim().toLowerCase();
  const sshMatches = sshPreview?.candidates.filter(item => !query
    || [item.alias, item.hostName, item.user].some(field => field.toLowerCase().includes(query))) ?? [];
  async function confirmSshImport() {
    if (!sshPreview || !sshSelected.size || importingSsh.current || needsOverwrite) return;
    importingSsh.current = true;
    setSshImporting(true);
    setSshError('');
    try {
      const selections: SshConfigImportSelection[] = sshPreview.candidates
        .filter((item) => sshSelected.has(item.alias))
        .map((item) => ({
          alias: item.alias,
          overwriteDuplicate: item.duplicate ? sshOverwrite.has(item.alias) : false,
        }));
      const result = await native.importSshConfigHosts(selections, sshImportPath, sshPreview.revision);
      if (!mounted.current) return;
      for (const target of result.imported) cancelTest(target.id);
      setSshImportOpen(false);
      setSshPreview(null);
      setNotice(t('settings.sshImport.importDone', {
        imported: result.imported.length,
        skipped: result.skipped.length > 0 ? t('settings.sshImport.importSkipped', { count: result.skipped.length }) : '',
      }));
      await reload();
      notifyTargetsChanged();
    } catch (err) {
      if (!mounted.current) return;
      setSshError(t('settings.sshImport.importFailed', { detail: errorText(err, t('settings.remoteSsh.saveFailed')) }));
    } finally {
      importingSsh.current = false;
      if (mounted.current) setSshImporting(false);
    }
  }

  async function remove(target: RemoteTarget): Promise<boolean> {
    if (removing) return false;
    const accepted = await confirmAction(t('settings.remoteSsh.deleteMessage'), () => mounted.current && targetsRef.current.includes(target), { title: t('settings.remoteSsh.deleteTitle', { name: target.name }), confirmLabel: t('settings.remoteSsh.delete'), destructive: true });
    if (!accepted) return false;
    setRemoving(target.id);
    try {
      cancelTest(target.id);
      await native.deleteRemoteTarget(target.id);
      const left = targetsRef.current.filter((item) => item.id !== target.id);
      setTargets(left);
      passwordReads.current.delete(target.id);
      keepHosts(left.map((item) => item.id));
      notifyTargetsChanged();
      return true;
    } catch (error) {
      setTests((old) => ({ ...old, [target.id]: { state: 'failed', detail: errorText(error, t('settings.remoteSsh.saveFailed')) } }));
      return false;
    } finally { setRemoving(''); }
  }

  function onSaved(target: RemoteTarget, passwordSaved: boolean) {
    cancelTest(target.id);
    setTargets((items) => [...items.filter((item) => item.id !== target.id), target].sort((a, b) => a.name.localeCompare(b.name)));
    // Switching to a key drops the saved password; a typed one is saved now; otherwise nothing changed.
    if (passwordSaved || target.authMethod === 'key') {
      const known = new Map([[target.id, passwordSaved]]);
      if (passwordSaved) passwordReads.current.set(target.id, Promise.resolve(known)); else passwordReads.current.delete(target.id);
      setPasswords((old) => new Map([...old, ...known]));
    }
    setLastEdited(target);
    setTests((old) => { const next = { ...old }; delete next[target.id]; return next; });
    setEditing(null);
    notifyTargetsChanged();
  }

  const importSshBtn = nativeAvailable && (
    <Button size="sm" variant="ghost" icon={<Icon name="download" size={14} />} disabled={!!removing} onClick={openSshImport}>
      {t('settings.sshImport.button')}
    </Button>
  );
  const checkAllBtn = nativeAvailable && targets.length > 0 && (
    <Button size="sm" variant="ghost" loading={!!checkingAll} disabled={!!removing || !!checkingAll} icon={<Icon name="refresh" size={14} />} onClick={() => void checkAllHealth()}>
      {checkingAll
        ? t('settings.sshImport.checkingAll', { done: checkingAll.done, total: checkingAll.total })
        : t('settings.sshImport.checkAll')}
    </Button>
  );
  const add = <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} disabled={!!removing} onClick={() => setEditing('new')}>
    {t('settings.remoteSsh.addHost')}
  </Button>;
  const inSubView = Boolean(editing || sshImportOpen);
  const onSubViewChangeRef = useRef(onSubViewChange);
  onSubViewChangeRef.current = onSubViewChange;
  useLayoutEffect(() => {
    onSubViewChangeRef.current?.(inSubView);
  }, [inSubView]);
  useLayoutEffect(() => () => {
    onSubViewChangeRef.current?.(false);
  }, []);
  return <section className={styles.panel} id="remote-ssh-settings" aria-labelledby="remote-hosts-title" hidden={hidden || undefined}>
    <div className={styles.panel} hidden={inSubView}>
    <header className={styles.head}>
      <div className={styles.headLine}>
        <h2 id="remote-hosts-title">{t('settings.remoteSsh.hostsTitle')}</h2>
        {targets.length > 0 && <span className={styles.hostCount}>{t('settings.remoteSsh.hostCount', { count: targets.length })}</span>}
      </div>
      <div className={styles.headActions}>
        {checkAllBtn}
        {importSshBtn}
        {targets.length > 0 && add}
      </div>
    </header>
    {notice && <StatusBanner tone="success" autoDismissMs={5000} onDismiss={() => setNotice('')}>{notice}</StatusBanner>}
    {loadError && <StatePanel layout="inline" state="error" title={loadError} action={<Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void reload()}>{t('settings.remoteSsh.retry')}</Button>} />}
    {!loaded && !loadError && <StatePanel state="loading" title={t('common.loading.note')} rows={3} twoLine />}
    {loaded && !loadError && !targets.length && <StatePanel layout="inline" state="empty"
      icon="server" title={t('settings.remoteSsh.emptyTitle')} detail={t('settings.remoteSsh.emptyDetail')} action={<div className={styles.emptyActions}>{add}{importSshBtn}</div>} />}
    {targets.length > 0 && <RemoteHostList hidden={hidden || inSubView} targets={targets} tests={tests} passwords={passwords} focusHost={lastEdited} removing={removing} onVisible={onVisible}
      onTest={(target) => void test(target)} onCancelTest={cancelTest} onRecovery={(target) => setRecoveryState({ target, token: Date.now() })}
      onEdit={edit} onRemove={remove} onAgentImported={() => void reloadAgents()} />}
    <section className={styles.agentSection} aria-labelledby="remote-agents-title">
      <header className={styles.agentHead}>
        <div>
          <h3 id="remote-agents-title">{t('settings.remoteSsh.agents.title')}</h3>
          {!!agents.length && <p>{t('settings.remoteSsh.agents.description')}</p>}
        </div>
        <div className={styles.agentHeadActions}>
          {nativeAvailable && (
            <IconButton
              aria-label={t('settings.remoteSsh.agents.refresh')}
              title={t('settings.remoteSsh.agents.refresh')}
              disabled={agentsLoading || importingAgent}
              icon={<Icon name="refresh" size={15} />}
              onClick={() => void reloadAgents()}
            />
          )}
          {nativeAvailable && (
            <Button
              size="sm"
              loading={importingAgent}
              disabled={importingAgent}
              icon={<Icon name="upload" size={14} />}
              onClick={() => void importLocalAgent()}
            >
              {importingAgent ? t('settings.remoteSsh.agents.importing') : t('settings.remoteSsh.agents.importButton')}
            </Button>
          )}
        </div>
      </header>
      {agentNotice && <StatusBanner tone="success" autoDismissMs={5000} onDismiss={() => setAgentNotice('')}>{agentNotice}</StatusBanner>}
      {agentsError && <StatusBanner tone="error" action={<Button size="sm" disabled={agentsLoading} onClick={() => void reloadAgents()}>{t('settings.remoteSsh.retry')}</Button>}>{agentsError}</StatusBanner>}
      {agentsLoading && !agents.length ? <StatePanel layout="inline" state="loading" />
        : agentsError && !agents.length ? null : agents.length === 0 ? (
        <StatePanel layout="inline" state="empty" icon="package" title={t('settings.remoteSsh.agents.emptyTitle')} detail={t('settings.remoteSsh.agents.emptyDetail')} />
      ) : (
        <ul className={styles.agentList} aria-label={t('settings.remoteSsh.agents.title')}>
          {agents.map((agent) => {
            const sourceKey = knownAgentSources.has(agent.source) ? agent.source : 'cache';
            return (
              <li key={`${agent.version}:${agent.target}`} className={styles.agentRow} data-agent-target={agent.target}>
                <span className={styles.agentGlyph} aria-hidden="true"><Icon name="package" size={16} /></span>
                <span className={styles.agentCopy}>
                  <span className={styles.agentTitleRow}>
                    <code>{agent.target}</code>
                    <Badge tone={agent.verified ? 'success' : 'warning'}>
                      <Icon name={agent.verified ? 'shield' : 'alert'} size={12} />
                      {agent.verified ? t('settings.remoteSsh.agents.verified') : t('settings.remoteSsh.agents.unverified')}
                    </Badge>
                  </span>
                  <span className={styles.agentMeta}>
                    <span>{`v${agent.version}`}</span>
                    <span>{t(`settings.remoteSsh.agents.sources.${sourceKey}`)}</span>
                    <span>{t('settings.remoteSsh.agents.protocol', { protocol: agent.protocol })}</span>
                    <span>{formatBytes(agent.sizeBytes)}</span>
                    {agent.sha256 && <code title={agent.sha256}>{t('settings.remoteSsh.agents.digestLabel', { digest: agent.sha256.slice(0, 12) })}</code>}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
    </div>
    {editing && <RemoteHostEditor target={editing === 'new' ? null : editing}
      passwordSaved={editing !== 'new' && editing.authMethod === 'password' ? passwords.get(editing.id) : false}
      onRetry={() => { if (editing !== 'new') void retryPassword(editing); }}
      onCancel={refresh => {
        if (editing !== 'new') setLastEdited({ ...editing });
        setEditing(null);
        if (!refresh) return;
        // A password-store failure may follow a successful host write.
        if (editing !== 'new') {
          passwordReads.current.delete(editing.id);
          setPasswords(old => { const next = new Map(old); next.delete(editing.id); return next; });
        }
        void reload();
        notifyTargetsChanged();
      }}
      onSaved={(target, passwordSaved) => { onSaved(target, passwordSaved); setNotice(t('settings.remoteSsh.saved')); }} />}
    <RemoteWriteRecovery
      target={recoveryState?.target ?? null}
      openRequest={recoveryState ? { token: recoveryState.token } : null}
      listenGlobalEvents={false}
      onCloseRequest={() => setRecoveryState(null)}
    />
    {sshImportOpen && <SettingsSubView
      title={t('settings.sshImport.dialogTitle')}
      hint={t('settings.sshImport.dialogHint')}
      backDisabled={sshImporting}
      onBack={closeSshImport}
    >
      <div className={styles.sshDialog} data-ssh-import-view="">
        <div className={styles.sshToolbar}>
          <span className={styles.sshPath}>
            {sshPreview?.sourcePath
              ? t('settings.sshImport.sourcePath', { path: sshPreview.sourcePath })
              : sshImportPath
                ? t('settings.sshImport.sourcePath', { path: sshImportPath })
                : ''}
          </span>
          <Button size="sm" variant="ghost" disabled={sshLoading || sshImporting} icon={<Icon name="folder" size={14} />} onClick={() => void chooseSshConfigFile()}>
            {t('settings.sshImport.chooseFile')}
          </Button>
        </div>

        {sshError && <StatusBanner tone="error" action={<Button size="sm" disabled={sshImporting || sshLoading} onClick={() => void loadSshPreview(sshImportPath)}>{t('settings.sshImport.previewAgain')}</Button>}>{sshError}</StatusBanner>}

        {sshLoading && <StatePanel layout="inline" state="loading" title={t('settings.sshImport.loading')} rows={3} />}

        {!sshLoading && sshPreview && (
          <>
            {sshPreview.warnings.length > 0 && (
              <StatusBanner tone="warning">{sshPreview.warnings.join(' · ')}</StatusBanner>
            )}
            {sshPreview.skippedPatterns.length > 0 && (
              <p className={styles.sshMuted}>
                {t('settings.sshImport.skippedPatterns', { patterns: sshPreview.skippedPatterns.join(', ') })}
              </p>
            )}
            {sshPreview.candidates.length === 0 ? (
              <StatePanel layout="inline" state="empty" icon="server" title={t('settings.sshImport.empty')} />
            ) : (
              <>
                <div className={styles.sshListHead}>
                  <span className={styles.sshMuted}>{t('settings.sshImport.selectedCount', { count: sshSelected.size })}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={sshImporting}
                    onClick={() => {
                      setSshOverwrite(new Set());
                      const newAliases = sshPreview.candidates.filter((item) => !item.duplicate).map((item) => item.alias);
                      setSshSelected(new Set(newAliases));
                    }}
                  >
                    {t('settings.sshImport.selectAll')}
                  </Button>
                </div>
                {sshPreview.candidates.length > SSH_PAGE_SIZE && <input type="search" disabled={sshImporting}
                  aria-label={t('settings.sshImport.filter')} placeholder={t('settings.sshImport.filter')} value={sshQuery}
                  onChange={event => { setSshQuery(event.currentTarget.value); setSshLimit(SSH_PAGE_SIZE); }} />}
                <ul className={styles.sshList}>
                  {sshMatches.slice(0, sshLimit).map((candidate) => {
                    const checked = sshSelected.has(candidate.alias);
                    const overwrite = sshOverwrite.has(candidate.alias);
                    return (
                      <li key={`${candidate.sourceFile}:${candidate.alias}`} className={styles.sshItem} data-duplicate={candidate.duplicate || undefined}>
                        <label className={styles.sshCheckRow}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={sshImporting || candidate.duplicateUsesPassword}
                            onChange={(event) => {
                              const selected = event.currentTarget.checked;
                              setSshSelected((current) => {
                                const next = new Set(current);
                                if (selected) next.add(candidate.alias);
                                else next.delete(candidate.alias);
                                return next;
                              });
                              if (!selected && candidate.duplicate) setSshOverwrite(current => {
                                const next = new Set(current);
                                next.delete(candidate.alias);
                                return next;
                              });
                            }}
                          />
                          <div className={styles.sshCopy}>
                            <div className={styles.sshTitleRow}>
                              <strong>{candidate.alias}</strong>
                              <code>{`${candidate.user}@${candidate.hostName}:${candidate.port}`}</code>
                              {candidate.userInferred && <Badge>{t('settings.sshImport.userInferred')}</Badge>}
                              {candidate.duplicate && <Badge tone="warning">{t('settings.sshImport.duplicateBadge')}</Badge>}
                            </div>
                            {candidate.duplicate && <span className={styles.sshWarn}>{t(candidate.duplicateUsesPassword
                              ? 'settings.sshImport.passwordHost' : candidate.duplicateReason === 'name'
                                ? 'settings.sshImport.sameName' : 'settings.sshImport.sameEndpoint')}</span>}
                            {candidate.identityFile && <span className={styles.sshMeta}>{t('settings.sshImport.identityFile', { path: candidate.identityFile })}</span>}
                            {candidate.proxyJump && <span className={styles.sshMeta}>{t('settings.sshImport.proxyJump', { jump: candidate.proxyJump })}</span>}
                            {candidate.unsupportedDirectives.length > 0 && (
                              <span className={styles.sshMeta}>
                                {t('settings.sshImport.unsupportedDirectives', { list: candidate.unsupportedDirectives.join(', ') })}
                              </span>
                            )}
                          </div>
                        </label>
                        {candidate.duplicate && checked && (
                          <label className={styles.sshOverwrite}>
                            <input
                              type="checkbox"
                              checked={overwrite}
                              disabled={sshImporting}
                              onChange={(event) => {
                                const nextChecked = event.currentTarget.checked;
                                setSshOverwrite((current) => {
                                  const next = new Set(current);
                                  if (nextChecked) next.add(candidate.alias);
                                  else next.delete(candidate.alias);
                                  return next;
                                });
                              }}
                            />
                            <span>{t('settings.sshImport.overwriteDuplicate')}</span>
                          </label>
                        )}
                      </li>
                    );
                  })}
                  {!sshMatches.length && <li className={styles.sshMuted}>{t('settings.sshImport.noMatches')}</li>}
                  {sshMatches.length > sshLimit && <li><Button size="sm" variant="ghost" onClick={() => setSshLimit(value => value + SSH_PAGE_SIZE)}>
                    {t('settings.sshImport.more', { count: sshMatches.length - sshLimit })}
                  </Button></li>}
                </ul>
              </>
            )}
          </>
        )}

        <div className={styles.footer}>
          <Button disabled={sshImporting} onClick={closeSshImport}>{t('common.dialog.cancel')}</Button>
          <span className="dialog-footer-gap" />
          <Button
            variant="primary"
            loading={sshImporting}
            disabled={sshLoading || sshImporting || sshSelected.size === 0 || needsOverwrite}
            onClick={() => void confirmSshImport()}
          >
            {sshImporting ? t('settings.sshImport.importing') : t('settings.sshImport.importAction', { count: sshSelected.size })}
          </Button>
        </div>
      </div>
    </SettingsSubView>}
  </section>;
}

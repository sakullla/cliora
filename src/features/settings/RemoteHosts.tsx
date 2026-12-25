import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { confirmAction } from '../../lib/confirm';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { native, nativeAvailable } from '../../lib/native';
import type { LocalRemoteAgentInfo, RemoteTarget } from '../../types/remote';
import { Badge, Button, IconButton, Segmented, StatePanel } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { REMOTE_AGENTS_CHANGED_EVENT, RemoteAgentRecovery, pickAndImportLocalRemoteAgent } from '../remote/RemoteAgentRecovery';
import { RemoteWriteRecovery } from '../remote/RemoteWriteRecovery';
import { hostAddress as address, keepHosts } from '../../lib/hostList';
import { RemoteHostList, type HostTest as TestState } from './RemoteHostList';
import { SettingsSubView } from './SettingsLayout';
import styles from './RemoteHosts.module.css';

type AuthMethod = RemoteTarget['authMethod'];
type Draft = { id: string; name: string; host: string; port: string; user: string; authMethod: AuthMethod; password: string; identityFile: string; sshConfig: string; defaultPath: string };

const knownAgentSources = new Set(['cache', 'download', 'manual', 'dev_override']);

function formatBytes(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '0 B';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

const emptyDraft: Draft = { id: '', name: '', host: '', port: '22', user: 'root', authMethod: 'password', password: '', identityFile: '', sshConfig: '', defaultPath: '' };

function draftFrom(target: RemoteTarget): Draft {
  // A name equal to the address is the automatic default; keep it automatic while editing.
  return { id: target.id, name: target.name === target.host ? '' : target.name, host: target.host, port: String(target.port), user: target.user, authMethod: target.authMethod, password: '', identityFile: target.identityFile ?? '', sshConfig: target.sshConfig ?? '', defaultPath: target.defaultPath ?? '' };
}

function errorText(error: unknown, fallback: string) {
  if (typeof error === 'string') return error;
  const value = error as { message?: string; action?: string } | null;
  return [value?.message || fallback, value?.action].filter(Boolean).join(' · ');
}

const notifyTargetsChanged = () => window.dispatchEvent(new Event('cliora:remote-targets-changed'));

/** Add, edit, test and remove SSH hosts. One form, three required fields; the rest is optional. */
export function RemoteHosts() {
  const { t } = useTranslation();
  const [targets, setTargets] = useState<RemoteTarget[]>([]);
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  /** Saved passwords, known only for the hosts looked up so far: each lookup reads the credential store. */
  const [passwords, setPasswords] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const passwordReads = useRef(new Map<string, Promise<ReadonlyMap<string, boolean>>>());
  const [lastEdited, setLastEdited] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(!nativeAvailable);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [agents, setAgents] = useState<LocalRemoteAgentInfo[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsError, setAgentsError] = useState('');
  const [agentNotice, setAgentNotice] = useState('');
  const [importingAgent, setImportingAgent] = useState(false);
  const [recoveryState, setRecoveryState] = useState<{ target: RemoteTarget; token: number } | null>(null);
  const testRequests = useRef(new Map<string, AbortController>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; for (const request of testRequests.current.values()) request.abort(); testRequests.current.clear(); };
  }, []);
  function cancelTest(id: string) {
    testRequests.current.get(id)?.abort();
    testRequests.current.delete(id);
    setTests(old => { const next = { ...old }; delete next[id]; return next; });
  }
  function edit(target: RemoteTarget) { cancelTest(target.id); setLastEdited(target.id); setEditing(draftFrom(target)); void readPasswords([target]); }

  /** Looks up hosts not asked about yet, all in one call; a host already being read joins that read. */
  async function readPasswords(hosts: RemoteTarget[]): Promise<ReadonlyMap<string, boolean>> {
    const wanted = hosts.filter((target) => target.authMethod === 'password');
    const ids = wanted.map((target) => target.id).filter((id) => !passwordReads.current.has(id));
    if (ids.length) {
      const read = native.listRemoteSavedPasswords(ids).catch(() => [] as string[]).then((found) => new Map(ids.map((id) => [id, Array.isArray(found) && found.includes(id)])));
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

  async function reloadAgents() {
    if (!nativeAvailable) return;
    setAgentsLoading(true);
    try {
      const items = await native.listLocalRemoteAgents();
      if (!mounted.current) return;
      setAgents(Array.isArray(items) ? items : []);
      setAgentsError('');
    } catch {
      if (mounted.current) setAgentsError(t('settings.remoteSsh.agents.loadFailed'));
    } finally {
      if (mounted.current) setAgentsLoading(false);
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

  async function reload() {
    if (!nativeAvailable) return;
    try {
      const list = await native.listRemoteTargets();
      setTargets(Array.isArray(list) ? list : []);
      if (Array.isArray(list)) keepHosts(list.map((target) => target.id));
      setLoadError('');
    } catch { setLoadError(t('settings.remoteSsh.loadFailed')); }
    finally { setLoaded(true); }
  }
  useEffect(() => { void reload(); void reloadAgents(); }, []);
  useEffect(() => {
    const onChanged = () => { void reloadAgents(); };
    window.addEventListener(REMOTE_AGENTS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(REMOTE_AGENTS_CHANGED_EVENT, onChanged);
  }, []);

  async function test(target: RemoteTarget) {
    if (target.authMethod === 'password' && !(await readPasswords([target])).get(target.id)) {
      if (!mounted.current) return;
      setTests((old) => ({ ...old, [target.id]: { state: 'failed', detail: t('settings.remoteSsh.testNeedsPassword') } }));
      return;
    }
    cancelTest(target.id);
    const controller = new AbortController();
    testRequests.current.set(target.id, controller);
    const current = () => mounted.current && testRequests.current.get(target.id) === controller && !controller.signal.aborted;
    setTests((old) => ({ ...old, [target.id]: { state: 'running' } }));
    try {
      const result = await native.testRemoteTarget(target, null, { signal: controller.signal });
      if (!current()) return;
      setTests((old) => ({ ...old, [target.id]: { state: 'ok', detail: result.system?.trim() || t('settings.remoteSsh.ready') } }));
    } catch (error) {
      if (current()) setTests((old) => ({ ...old, [target.id]: { state: 'failed', detail: errorText(error, t('settings.remoteSsh.testFailed')), error } }));
    } finally { if (testRequests.current.get(target.id) === controller) testRequests.current.delete(target.id); }
  }

  async function remove(target: RemoteTarget): Promise<boolean> {
    const accepted = await confirmAction(t('settings.remoteSsh.deleteMessage'), () => true, { title: t('settings.remoteSsh.deleteTitle', { name: target.name }), confirmLabel: t('settings.remoteSsh.delete'), destructive: true });
    if (!accepted) return false;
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
    }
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
    setLastEdited(target.id);
    setTests((old) => { const next = { ...old }; delete next[target.id]; return next; });
    setEditing(null);
    notifyTargetsChanged();
  }

  const adding = editing !== null && !editing.id;
  if (editing) {
    return <section className={styles.panel} id="remote-ssh-settings" aria-label={t('settings.remoteSsh.hostsTitle')}>
      <SettingsSubView title={editing.id ? t('settings.remoteSsh.editHost') : t('settings.remoteSsh.newHost')} hint={t('settings.remoteSsh.hostDialogHint')}
        onBack={() => setEditing(null)} backDisabled={editorBusy}>
        <HostEditor draft={editing} passwordSaved={editing.id ? passwords.get(editing.id) ?? false : false}
          onCancel={() => setEditing(null)}
          onSaved={(target, passwordSaved) => { onSaved(target, passwordSaved); setNotice(t('settings.remoteSsh.saved')); }}
          onBusyChange={setEditorBusy} />
      </SettingsSubView>
    </section>;
  }
  return <section className={styles.panel} id="remote-ssh-settings" aria-labelledby="remote-hosts-title">
    <header className={styles.head}>
      <div>
        <h2 id="remote-hosts-title">{t('settings.remoteSsh.hostsTitle')}</h2>
        <p>{t('settings.remoteSsh.hostsDescription')}</p>
        {targets.length > 0 && <p className={styles.hostCount}>{t('settings.remoteSsh.hostCount', { count: targets.length })}</p>}
      </div>
      {targets.length > 0 && !adding && <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => { setLastEdited(null); setEditing({ ...emptyDraft }); }}>{t('settings.remoteSsh.addHost')}</Button>}
    </header>
    {notice && <StatusBanner tone="success" autoDismissMs={5000} onDismiss={() => setNotice('')}>{notice}</StatusBanner>}
    {loadError && <StatePanel layout="inline" state="error" title={loadError} action={<Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void reload()}>{t('settings.remoteSsh.retry')}</Button>} />}
    {!loaded && !loadError && <StatePanel state="loading" title={t('common.loading.note')} rows={3} twoLine />}
    {loaded && !loadError && !targets.length && !adding && <EmptyState
      icon="server"
      title={t('settings.remoteSsh.emptyTitle')}
      detail={t('settings.remoteSsh.emptyDetail')}
      action={<Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => { setLastEdited(null); setEditing({ ...emptyDraft }); }}>{t('settings.remoteSsh.addHost')}</Button>}
    />}
    {targets.length > 0 && <RemoteHostList targets={targets} tests={tests} passwords={passwords} focusHost={lastEdited} onVisible={onVisible}
      onTest={(target) => void test(target)} onCancelTest={cancelTest} onRecovery={(target) => setRecoveryState({ target, token: Date.now() })}
      onEdit={edit} onRemove={remove} onAgentImported={() => void reloadAgents()} />}
    <section className={styles.agentSection} aria-labelledby="remote-agents-title">
      <header className={styles.agentHead}>
        <div>
          <h3 id="remote-agents-title">{t('settings.remoteSsh.agents.title')}</h3>
          <p>{t('settings.remoteSsh.agents.description')}</p>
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
      {agentsError && <StatusBanner tone="error" onDismiss={() => setAgentsError('')}>{agentsError}</StatusBanner>}
      {agents.length === 0 ? (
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
                    <Badge>{`v${agent.version}`}</Badge>
                    <Badge>{t(`settings.remoteSsh.agents.sources.${sourceKey}`)}</Badge>
                  </span>
                  <span className={styles.agentMeta}>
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
    <RemoteWriteRecovery
      target={recoveryState?.target ?? null}
      openRequest={recoveryState ? { token: recoveryState.token } : null}
      listenGlobalEvents={false}
      onCloseRequest={() => setRecoveryState(null)}
    />
  </section>;
}

function HostEditor({ draft: initial, passwordSaved, onCancel, onSaved, onBusyChange }: { draft: Draft; passwordSaved: boolean; onCancel: () => void; onSaved: (target: RemoteTarget, passwordSaved: boolean) => void; onBusyChange?: (busy: boolean) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [showPassword, setShowPassword] = useState(false);
  const [moreOpen, setMoreOpen] = useState(Boolean(initial.defaultPath || (initial.name && initial.name !== initial.host)));
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState<'' | 'save' | 'test'>('');
  const [result, setResult] = useState<TestState | null>(null);
  const hostRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const revision = useRef(0);
  const testRequest = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; testRequest.current?.abort(); }; }, []);
  function cancelTest() { testRequest.current?.abort(); testRequest.current = null; setBusy(''); setResult(null); }
  function close() { if (busy === 'save') return; testRequest.current?.abort(); onCancel(); }
  useEffect(() => { hostRef.current?.focus(); }, []);
  useEffect(() => {
    onBusyChange?.(busy === 'save');
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const port = Number(draft.port);
  const errors = {
    host: !draft.host.trim() || /[\s/\\]/.test(draft.host.trim()) ? t('settings.remoteSsh.hostRequired') : '',
    port: !Number.isInteger(port) || port < 1 || port > 65535 ? t('settings.remoteSsh.invalidPort') : '',
    user: !draft.user.trim() || /[\s/\\@]/.test(draft.user.trim()) ? t('settings.remoteSsh.userRequired') : '',
    password: draft.authMethod === 'password' && !passwordSaved && !draft.password ? t('settings.remoteSsh.passwordRequired') : '',
  };
  const valid = !errors.host && !errors.port && !errors.user;
  const set = (patch: Partial<Draft>) => { if (busy === 'save') return; revision.current++; if (testRequest.current) cancelTest(); setDraft((old) => ({ ...old, ...patch })); setResult(null); };

  function toTarget(): RemoteTarget {
    const host = draft.host.trim();
    return {
      id: draft.id, name: draft.name.trim() || host, host, port, user: draft.user.trim(), authMethod: draft.authMethod,
      identityFile: draft.authMethod === 'key' ? draft.identityFile.trim() || null : null,
      sshConfig: draft.sshConfig.trim() || null, defaultPath: draft.defaultPath.trim() || null,
      enabled: true, createdAt: 0, updatedAt: 0,
    };
  }

  async function save(event?: FormEvent) {
    event?.preventDefault();
    setSubmitted(true);
    if (!valid || errors.password || busy) return;
    setBusy('save');
    try {
      const password = draft.authMethod === 'password' ? draft.password : '';
      const saved = await native.saveRemoteTarget(toTarget(), password || null);
      if (alive.current) onSaved(saved, Boolean(password));
    } catch (error) {
      if (alive.current) setResult({ state: 'failed', detail: errorText(error, t('settings.remoteSsh.saveFailed')) });
    } finally { if (alive.current) setBusy(''); }
  }

  async function test() {
    setSubmitted(true);
    if (!valid || busy) return;
    if (draft.authMethod === 'password' && !draft.password && !passwordSaved) { setResult({ state: 'failed', detail: t('settings.remoteSsh.testNeedsPassword') }); return; }
    const controller = new AbortController();
    const testedRevision = revision.current;
    testRequest.current = controller;
    const current = () => alive.current && !controller.signal.aborted && testRequest.current === controller && revision.current === testedRevision;
    setBusy('test');
    setResult({ state: 'running' });
    try {
      const probe = await native.testRemoteTarget(toTarget(), draft.authMethod === 'password' ? draft.password || null : null, { signal: controller.signal });
      if (!current()) return;
      setResult({ state: 'ok', detail: probe.system?.trim() || t('settings.remoteSsh.ready') });
    } catch (error) {
      if (current()) setResult({ state: 'failed', detail: errorText(error, t('settings.remoteSsh.testFailed')), error });
    } finally { if (current()) { testRequest.current = null; setBusy(''); } }
  }

  async function pickKey() {
    try {
      const value = await open({ directory: false, multiple: false, title: t('settings.remoteSsh.pickIdentityFile') });
      if (typeof value === 'string') set({ identityFile: value });
    } catch { /* The dialog stays optional; typing a path works too. */ }
  }

  const field = (name: keyof typeof errors) => submitted && errors[name] ? errors[name] : '';
  const previewHost = draft.host.trim();
  const preview = previewHost ? address({ user: draft.user.trim() || '…', host: previewHost, port }) : '';
  return <form className={styles.editor} aria-label={draft.id ? t('settings.remoteSsh.editHost') : t('settings.remoteSsh.newHost')} onSubmit={(event) => void save(event)} noValidate>
    <fieldset className={styles.fields} disabled={busy === 'save'}>
    <div className={styles.grid}>
      <label className={styles.field} data-span="host">
        <span>{t('settings.remoteSsh.address')}</span>
        <input ref={hostRef} value={draft.host} placeholder={t('settings.remoteSsh.addressPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={Boolean(field('host')) || undefined} onChange={(event) => set({ host: event.target.value })} />
        {field('host') && <small className={styles.fieldError}>{field('host')}</small>}
      </label>
      <label className={styles.field} data-span="port">
        <span>{t('settings.remoteSsh.port')}</span>
        <input value={draft.port} inputMode="numeric" autoComplete="off" aria-invalid={Boolean(field('port')) || undefined} onChange={(event) => set({ port: event.target.value.replace(/[^\d]/g, '').slice(0, 5) })} />
        {field('port') && <small className={styles.fieldError}>{field('port')}</small>}
      </label>
      <label className={styles.field} data-span="user">
        <span>{t('settings.remoteSsh.user')}</span>
        <input value={draft.user} autoComplete="off" spellCheck={false} aria-invalid={Boolean(field('user')) || undefined} onChange={(event) => set({ user: event.target.value })} />
        {field('user') && <small className={styles.fieldError}>{field('user')}</small>}
      </label>
      <div className={styles.field} data-span="auth" role="group" aria-labelledby={`${formId}-auth`}>
        <span id={`${formId}-auth`}>{t('settings.remoteSsh.authMethod')}</span>
        <Segmented fullWidth label={t('settings.remoteSsh.authMethod')} value={draft.authMethod} onChange={(method) => set({ authMethod: method })}
          options={(['password', 'key'] as AuthMethod[]).map((method) => ({ value: method, icon: <Icon name={method === 'password' ? 'lock' : 'shield'} size={14} />, label: method === 'password' ? t('settings.remoteSsh.authPassword') : t('settings.remoteSsh.authKey') }))} />
      </div>
      {draft.authMethod === 'password' ? <label className={styles.field} data-span="secret">
        <span>{t('settings.remoteSsh.password')}</span>
        <span className={styles.inputGroup}>
          <input type={showPassword ? 'text' : 'password'} value={draft.password} autoComplete="new-password" placeholder={passwordSaved ? t('settings.remoteSsh.passwordSaved') : t('settings.remoteSsh.passwordPlaceholder')} aria-invalid={Boolean(field('password')) || undefined} onChange={(event) => set({ password: event.target.value })} />
          <IconButton size="sm" className={styles.inline} aria-label={showPassword ? t('settings.remoteSsh.hidePassword') : t('settings.remoteSsh.showPassword')} icon={<Icon name={showPassword ? 'eyeOff' : 'eye'} size={15} />} onClick={() => setShowPassword((value) => !value)} />
        </span>
        {field('password') ? <small className={styles.fieldError}>{field('password')}</small> : <small className={styles.hint}><Icon name="lock" size={11} />{t('settings.remoteSsh.passwordNote')}</small>}
      </label> : <label className={styles.field} data-span="secret">
        <span>{t('settings.remoteSsh.keyFile')}</span>
        <span className={styles.inputGroup}>
          <input value={draft.identityFile} placeholder={t('settings.remoteSsh.keyFilePlaceholder')} autoComplete="off" spellCheck={false} onChange={(event) => set({ identityFile: event.target.value })} />
          {nativeAvailable && <Button variant="ghost" size="sm" className={styles.inline} onClick={() => void pickKey()}>{t('settings.remoteSsh.browse')}</Button>}
        </span>
      </label>}
    </div>
    {preview && <p className={styles.preview}><Icon name="terminal" size={13} /><span>{t('settings.remoteSsh.connectAs')}</span><code>{preview}</code></p>}
    <div className={styles.more}>
      <Button variant="ghost" size="sm" className={styles.moreToggle} aria-expanded={moreOpen} icon={<Icon name="chevronRight" size={13} />} onClick={() => setMoreOpen((value) => !value)}>{t('settings.remoteSsh.more')}</Button>
      {moreOpen && <div className={styles.grid}>
        <label className={styles.field} data-span="half">
          <span>{t('settings.remoteSsh.name')}</span>
          <input value={draft.name} placeholder={draft.host.trim() || t('settings.remoteSsh.namePlaceholder')} autoComplete="off" onChange={(event) => set({ name: event.target.value })} />
        </label>
        <label className={styles.field} data-span="half">
          <span>{t('settings.remoteSsh.path')}</span>
          <input value={draft.defaultPath} placeholder={t('settings.remoteSsh.pathPlaceholder')} autoComplete="off" spellCheck={false} onChange={(event) => set({ defaultPath: event.target.value })} />
        </label>
      </div>}
    </div>
    {result && !(result.state === 'failed' && extractRemoteAgentFailure(result.error)) && <p className={styles.result} data-tone={result.state} role="status">{result.state === 'running' ? <span className="spinner" aria-hidden="true" /> : <Icon name={result.state === 'ok' ? 'check' : 'alert'} size={13} />}{result.state === 'running' ? t('settings.remoteSsh.testing') : result.state === 'ok' ? `${t('settings.remoteSsh.testOk')} · ${result.detail}` : result.detail}</p>}
    {result?.state === 'failed' && extractRemoteAgentFailure(result.error) && (
      <RemoteAgentRecovery compact error={result.error} onRetry={() => void test()} />
    )}
    <div className={styles.footer}>
      <Button disabled={!!busy} loading={busy === 'test'} icon={<Icon name="refresh" size={14} />} onClick={() => void test()}>{t('settings.remoteSsh.test')}</Button>
      {busy === 'test' && <Button onClick={cancelTest}>{t('settings.remoteSsh.cancelTest')}</Button>}
      <span className={styles.footerGap} />
      <Button onClick={close}>{t('settings.remoteSsh.cancel')}</Button>
      <Button variant="primary" type="submit" data-dialog-save disabled={!!busy} loading={busy === 'save'}>{t('settings.remoteSsh.save')}</Button>
    </div>
    </fieldset>
  </form>;
}

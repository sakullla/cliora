import { uiAdapterFor } from '../../adapters';
import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { useTranslation } from 'react-i18next';
import i18n from '../../i18n';
import { confirmAction } from '../../lib/confirm';
import { CodeEditor } from '../../components/CodeEditor';
import type { Scope } from '../../types/native';
import type { AgentEntry, AgentRequest, AgentResult, AgentSnapshot, PluginTarget } from '../../types/resources';
import { useAccountLabels } from '../library/resourceContexts';
import { DocumentFoot, DocumentHeader, DocumentWorkspace, ModeSwitch, PathLine, Toggle, documentStyles as doc, type DocumentMode } from './DocumentWorkspace';
import { DocumentReader, readModel } from './DocumentReader';
import { samePath } from '../library/CliMarks';
import styles from './AgentsWorkspace.module.css';
import { StatusBanner } from '../../components/StatusBanner';
import { extractRemoteAgentFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { SearchField } from '../../components/SearchField';
import { SkeletonRows } from '../../components/Skeleton';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { modLabel, saveShortcutHint, searchShortcutHint, withMod } from '../../lib/shortcut';
import { Badge, Button, IconButton, StatePanel } from '../../components/ui';

function message(error: unknown) { return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error); }
function remoteAgentPath(toolId: string, scope: Scope, projectPath: string, name: string, format: string) {
  const layout = uiAdapterFor(toolId).remoteAgent;
  if (!layout) throw new Error('此适配器未声明远程 Agent 写入能力');
  if ((format === 'toml' ? 'toml' : 'md') !== layout.extension) throw new Error('Agent 格式与适配器不一致');
  const base = scope === 'project' && projectPath ? `${projectPath}/${layout.root}` : `$HOME/${layout.root}`;
  return `${base}/${name}.${layout.extension}`;
}

/** Agents owned by a plugin carry `插件：<id>` (resources/agents.rs). */
function pluginOwner(owner: string) { const match = /^插件[:：]\s*(.+)$/.exec(owner); return match?.[1] ?? null; }

export function AgentsWorkspace({ toolId, scope, projectPath, contextId, remoteTargetId = null, onDirtyChange, focusPath = null, onOpenPlugin }: { toolId: string; scope: Scope; projectPath: string; contextId: string | null; remoteTargetId?: string | null; onDirtyChange: (value: boolean) => void; focusPath?: { path: string; token: number } | null; onOpenPlugin?: (pluginId: string) => void }) {
  const { t } = useTranslation();
  const remoteReads = useRemoteReads(remoteTargetId, JSON.stringify([toolId, scope, projectPath]), true);
  const native = remoteReads.native;
  const target = useMemo<PluginTarget>(() => ({ toolId, scope, projectPath: scope === 'project' ? projectPath : null, contextId }), [toolId, scope, projectPath, contextId]);
  const [snapshot, setSnapshot] = useState<AgentSnapshot | null>(null);
  const [selected, setSelected] = useState<AgentEntry | null>(null);
  const [creating, setCreating] = useState(false);
  const [mode, setMode] = useState<DocumentMode>('read');
  const [infoOpen, setInfoOpen] = useState(false);
  const [name, setName] = useState('reviewer');
  const [content, setContent] = useState('');
  const [initial, setInitial] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [agentError, setAgentError] = useState<unknown>(null);
  const remoteStoreRef = useRef<{ key: string; store: { snapshot?: AgentSnapshot; [key: string]: unknown } } | null>(null);
  const [last, setLast] = useState<AgentResult | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const importInput = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const accountLabel = useAccountLabels(!!remoteTargetId);
  remoteReads.bindWriteDraft(creating ? 'new' : selected?.id ?? null);
  const dirty = creating ? !!content : !!selected && !selected.readOnly && content !== initial;
  const entries = snapshot?.entries ?? [];
  const supported = !!snapshot?.capability.supported;
  const words = searchWords(search);
  const filtered = entries.filter(entry => matchesWords(words, entry.name, entry.description, entry.owner) && (filter === 'all' || (filter === 'readonly' ? entry.readOnly : filter === 'enabled' ? entry.enabled : !entry.enabled)));
  // Narrowing the list should never hide an open draft or its Save and Discard actions.
  const opened = !creating ? selected : null;
  useEffect(() => { onDirtyChange(dirty); return () => onDirtyChange(false); }, [dirty, onDirtyChange]);
  useEffect(() => {
    generation.current += 1;
    remoteStoreRef.current = null;
    setBusy(false);
    setSnapshot(null);
    setError('');
    setAgentError(null);
    setMode('read');
    setCreating(false);
    setSelected(null);
    setLast(null);
  }, [target, remoteTargetId, remoteReads.identity]);

  useEffect(() => {
    if (!remoteReads.active) return;
    const id = generation.current;
    let live = true;
    const storeKey = JSON.stringify([remoteReads.identity, toolId]);
    setBusy(true);
    setError('');
    setAgentError(null);
    const fallbackSnapshot = (): AgentSnapshot => ({ target, capability: { version: 'remote', supported: false, format: 'text' as const, detail: i18n.t('tools.agents.remoteSourceLabel'), template: '' }, entries: [], baseline: 'remote', detail: '' });
    if (remoteTargetId) {
      // Inventory updates never replace the independently edited document.
      const applyRemote = (raw: unknown) => {
        if (!live || generation.current !== id) return;
        const store = (raw ?? {}) as { snapshot?: AgentSnapshot; [key: string]: unknown };
        remoteStoreRef.current = { key: storeKey, store };
        setSnapshot(store.snapshot ?? fallbackSnapshot());
        setError('');
        setAgentError(null);
      };
      void native.getRemoteResourceStore(remoteTargetId, toolId, 'agents', {
        swr: true,
        onRevalidated: applyRemote,
        onRevalidateError: value => {
          if (!live || generation.current !== id) return;
          setError(message(value));
          setAgentError(extractRemoteAgentFailure(value) ? value : null);
        },
      }, target.projectPath).then(applyRemote)
        .catch(value => { if (live && generation.current === id) { setError(message(value)); setAgentError(extractRemoteAgentFailure(value) ? value : null); } })
        .finally(() => { if (live && generation.current === id) setBusy(false); });
      return () => { live = false; };
    }
    void native.scanNativeAgents(target)
      .then(value => { if (live && generation.current === id) setSnapshot(value); })
      .catch(value => { if (live && generation.current === id) setError(message(value)); })
      .finally(() => { if (live && generation.current === id) setBusy(false); });
    return () => { live = false; };
  }, [target, remoteTargetId, remoteReads.identity, remoteReads.active, native]);

  function applyEntry(entry: AgentEntry | null) {
    setSelected(entry);
    if (!entry) return;
    setName(entry.name);
    setContent(entry.content);
    setInitial(entry.content);
  }
  async function abandon() {
    const id = generation.current;
    return !dirty || await confirmAction(t('tools.agents.confirmAbandon'), () => generation.current === id, { title: t('tools.agents.abandonTitle'), confirmLabel: t('tools.agents.abandonConfirm') });
  }
  async function refresh() {
    remoteReads.rebaseWriteAction();
    if (!await abandon()) return;
    const currentId = selected?.id ?? null;
    const id = ++generation.current;
    const storeKey = JSON.stringify([remoteReads.identity, toolId]);
    setBusy(true); setError(''); setAgentError(null);
    try {
      let value: AgentSnapshot;
      if (remoteTargetId) {
        const store = (await native.getRemoteResourceStore(remoteTargetId, toolId, 'agents', { fresh: true }, target.projectPath) ?? {}) as { snapshot?: AgentSnapshot; [key: string]: unknown };
        remoteStoreRef.current = { key: storeKey, store };
        value = store.snapshot ?? snapshot ?? { target, capability: { version: 'remote', supported: false, format: 'text' as const, detail: i18n.t('tools.agents.remoteSourceLabel'), template: '' }, entries: [], baseline: 'remote', detail: '' };
      } else {
        value = await native.scanNativeAgents(target);
      }
      if (id !== generation.current) return;
      remoteReads.bindWriteDraft(null); // Explicit rescan rebuilds this editor from the actual new snapshot.
      setSnapshot(value);
      setMode('read');
      setCreating(false);
      applyEntry(currentId ? value.entries.find(item => item.id === currentId) ?? null : null);
    } catch (e) { if (id === generation.current) { setError(message(e)); setAgentError(extractRemoteAgentFailure(e) ? e : null); } }
    finally { if (id === generation.current) setBusy(false); }
  }
  async function openEntry(entry: AgentEntry) {
    if (!creating && selected?.id === entry.id) return;
    if (!await abandon()) return;
    setCreating(false);
    setMode('read');
    setInfoOpen(false);
    setError('');
    applyEntry(entry);
  }
  // A jump from a plugin's contents opens that agent definition once it is listed.
  const appliedFocus = useRef<number | null>(null);
  useEffect(() => {
    if (!focusPath || appliedFocus.current === focusPath.token || !snapshot) return;
    const entry = snapshot.entries.find(item => samePath(item.path, focusPath.path));
    if (!entry) return;
    appliedFocus.current = focusPath.token;
    void openEntry(entry);
  }, [focusPath, snapshot]);
  async function createNew() {
    if (!snapshot?.capability.supported || busy || !await abandon()) return;
    const text = snapshot.capability.template ?? '';
    setSelected(null);
    setCreating(true);
    setMode('edit');
    setName('reviewer');
    setContent(text);
    setInitial(text);
    setError('');
  }
  async function closeEditor() {
    if (!await abandon()) return;
    if (selected) { setContent(initial); setMode('read'); return; }
    setMode('read');
    setCreating(false);
    setContent('');
    setInitial('');
  }
  async function closeDocument() {
    if (!await abandon()) return;
    setMode('read');
    setCreating(false);
    setSelected(null);
    setContent('');
    setInitial('');
  }
  async function operate(action: AgentRequest['action'], entry?: AgentEntry) {
    remoteReads.beginWriteAction();
    if (!snapshot || busy) return;
    const id = generation.current;
    if ((action === 'delete' || action === 'restore') && !await confirmAction(action === 'delete' ? t('tools.agents.confirmDelete', { name: entry?.name }) : t('tools.agents.confirmRestore', { paths: last?.changedPaths.join('\n') }), () => generation.current === id, { title: action === 'delete' ? t('tools.agents.deleteTitle') : t('tools.agents.restoreTitle'), confirmLabel: action === 'delete' ? t('tools.agents.delete') : t('tools.agents.restore') })) return;
    if (id !== generation.current) return;
    setBusy(true); setError('');
    try {
      if (remoteTargetId) {
        const storeKey = JSON.stringify([remoteReads.identity, toolId]);
        const store = remoteStoreRef.current?.key === storeKey
          ? remoteStoreRef.current.store
          : ((await native.getRemoteResourceStore(remoteTargetId, toolId, 'agents', undefined, target.projectPath) ?? {}) as { snapshot?: AgentSnapshot; [key: string]: unknown });
        const current = store.snapshot ?? snapshot;
        if (!current) throw new Error(t('tools.config.loadFailed'));
        const selectedId = action === 'restore' ? null : entry?.id ?? selected?.id ?? null;
        let entries = [...current.entries];
        if (action === 'create') {
          const id = `remote:${name.trim()}`;
          if (!name.trim() || entries.some(item => item.name === name.trim())) throw new Error(t('tools.config.nameRequired'));
          const format = current.capability.format === 'toml' ? 'toml' : 'markdown';
          const path = remoteAgentPath(toolId, scope, projectPath, name.trim(), format);
          entries.push({ id, name: name.trim(), description: '', path, format, content, enabled: true, readOnly: false, builtin: false, owner: 'remote', detail: t('tools.agents.remoteSourceLabel') });
        } else if (action === 'delete' && selectedId) entries = entries.filter(item => item.id !== selectedId);
        else if ((action === 'save' || action === 'enable' || action === 'disable') && selectedId) entries = entries.map(item => item.id === selectedId ? { ...item, content: action === 'save' ? content : item.content, enabled: action === 'enable' ? true : action === 'disable' ? false : item.enabled } : item);
        const next = { ...current, entries, baseline: 'remote' };
        const nextStore = { ...store, snapshot: next };
        await native.saveRemoteResourceStore(remoteTargetId, toolId, 'agents', { ...nextStore, snapshot: {
          ...next, entries: entries.filter(item => !item.id.startsWith('plugin:')),
        } });
        remoteStoreRef.current = { key: storeKey, store: nextStore };
        if (id !== generation.current) return;
        setSnapshot(next); setLast(null); setMode('read'); setCreating(false); setAgentError(null);
        if (action === 'delete') { setSelected(null); return; }
        const focus = action === 'create' ? entries.find(item => item.name === name.trim()) : selectedId ? entries.find(item => item.id === selectedId) : null;
        applyEntry(focus ?? null);
        return;
      }
      const result = await native.operateNativeAgent({ target, action, id: action === 'restore' ? last?.restorePath ?? null : entry?.id ?? selected?.id ?? null, name, content, baseline: snapshot.baseline, transactionId: action === 'restore' ? last?.transactionId ?? null : null });
      if (id !== generation.current) return;
      setSnapshot(result.snapshot);
      setLast(action === 'create' || action === 'restore' ? null : result);
      setMode('read');
      setCreating(false);
      if (action === 'delete' || action === 'restore') { setSelected(null); return; }
      if (action === 'create') {
        const previous = new Set(snapshot.entries.map(item => item.id));
        const created = result.snapshot.entries.find(item => !previous.has(item.id)) ?? result.snapshot.entries.find(item => item.name === name) ?? null;
        applyEntry(created);
        return;
      }
      const focusId = entry?.id ?? selected?.id ?? null;
      applyEntry(focusId ? result.snapshot.entries.find(item => item.id === focusId) ?? null : null);
    } catch (e) { if (id === generation.current) { setError(message(e)); setAgentError(extractRemoteAgentFailure(e) ? e : null); } }
    finally { if (id === generation.current) setBusy(false); }
  }
  async function importFile(file: File | undefined) {
    if (!file || !snapshot || !await abandon()) return;
    const id = generation.current;
    if (file.size > 256 * 1024) { setError(t('tools.agents.tooLarge')); return; }
    const extension = snapshot.capability.format === 'toml' ? '.toml' : '.md';
    if (!file.name.endsWith(extension)) { setError(t('tools.agents.wrongFormat', { extension })); return; }
    try {
      const text = await file.text();
      if (id !== generation.current) return;
      setSelected(null);
      setCreating(true);
      setMode('edit');
      setName(file.name.slice(0, -extension.length));
      setContent(text);
      setInitial('');
      setError('');
    } catch (e) { if (id === generation.current) setError(message(e)); }
  }
  function onKey(event: KeyboardEvent<HTMLElement>) {
    if (!withMod(event) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    if (event.repeat || busy || !content.trim()) return;
    if (creating && name.trim()) void operate('create');
    else if (opened && !opened.readOnly && dirty) void operate('save', opened);
  }

  const statusText = (entry: AgentEntry) => entry.builtin ? entry.enabled ? t('tools.agents.builtin') : t('tools.agents.override') : entry.enabled ? t('tools.plugins.enabled') : t('tools.plugins.disabled');
  const reasonFor = (entry: AgentEntry) => entry.detail || (entry.readOnly ? t('tools.agents.managedTitle') : '');
  const restoreNode = last ? <div className={styles.restore} role="status">
    <Icon name="info" size={14} />
    <p>{last.detail}</p>
    <details><summary>{t('tools.agents.lastFiles')}</summary>{last.changedPaths.map(path => <p key={path}>{path}</p>)}</details>
    <Button size="sm" disabled={busy || dirty} onClick={() => void operate('restore')}>{t('tools.agents.restoreLast')}</Button>
  </div> : null;
  // Nothing was read at all: the list itself says so, with the retry.
  const loadFailed = !snapshot && !busy && !!error && !agentError;
  const notices = (busy && snapshot) || (error && !agentError && !loadFailed) ? <>
    {busy && snapshot && <p className={styles.busy} role="status">{t('tools.agents.busy')}</p>}
    {error && !agentError && !loadFailed && <StatusBanner tone="error" onDismiss={() => setError('')}>{error}</StatusBanner>}
  </> : null;
  const account = accountLabel(contextId);
  const format = snapshot?.capability.format ?? 'text';
  const readable = opened && !opened.builtin ? !!readModel(content, opened.format) : false;
  const foot = (save: () => void, disabled: boolean) => <DocumentFoot dirty={dirty} note={t('common.document.saveHint', { mod: modLabel })}>
    <Button size="sm" disabled={busy} onClick={() => void closeEditor()}>{dirty || creating ? t('tools.agents.closeEditor') : t('common.document.done')}</Button>
    <Button variant="primary" title={saveShortcutHint()} disabled={disabled} onClick={save}>{t('tools.agents.save')}</Button>
  </DocumentFoot>;

  return <DocumentWorkspace documentKey={creating ? 'new' : selected?.id} label={t('tools.agents.label')} toolbarLabel={t('tools.agents.toolbar')} backLabel={t('common.dialog.back')} onBack={() => { void closeDocument(); }} closeLabel={t('tools.workspace.closeDocument')} onKeyDown={onKey}
    heading={t('tools.workspace.view.agents')}
    count={supported ? filtered.length === entries.length ? t('tools.agents.count', { count: entries.length }) : t('tools.agents.countFiltered', { filtered: filtered.length, total: entries.length }) : undefined}
    actions={<>
      <IconButton size="sm" className={doc.iconButton} aria-label={t('tools.agents.rescan')} title={t('tools.agents.rescan')} disabled={busy} data-spinning={(busy && !!snapshot) || undefined} onClick={() => void refresh()} icon={<Icon name="refresh" size={15} />} />
      <IconButton size="sm" className={doc.iconButton} aria-label={t('tools.agents.import')} title={t('tools.agents.import')} disabled={busy || !supported} onClick={() => importInput.current?.click()} icon={<Icon name="upload" size={15} />} />
      {(entries.length > 0 || !supported) && <IconButton variant={supported && !opened && !creating ? 'primary' : 'secondary'} size="sm" aria-label={t('tools.agents.create')} title={t('tools.agents.create')} disabled={busy || !supported} onClick={() => void createNew()} icon={<Icon name="plus" size={16} />} />}
      <input ref={importInput} hidden aria-label={t('tools.agents.importAria')} type="file" accept={format === 'toml' ? '.toml' : '.md'} disabled={busy || !supported} onChange={event => { void importFile(event.target.files?.[0]); event.target.value = ''; }} />
    </>}
    search={supported && entries.length > 0 ? <SearchField type="search" pageSearch title={searchShortcutHint()} label={t('tools.agents.searchLabel')} placeholder={t('tools.agents.searchPlaceholder')} value={search} onChange={setSearch} /> : undefined}
    filters={supported && entries.length > 0 ? <select className={styles.filter} aria-label={t('tools.agents.filterLabel')} value={filter} onChange={event => setFilter(event.target.value)}>
      <option value="all">{t('tools.agents.filterAll')}</option>
      <option value="enabled">{t('tools.plugins.enabled')}</option>
      <option value="disabled">{t('tools.plugins.disabled')}</option>
      <option value="readonly">{t('tools.agents.filterReadonly')}</option>
    </select> : undefined}
    listFooterLabel={t('tools.agents.compatSummary')}
    listFooter={<>
      {account && <span className={doc.footChip} title={account}><Icon name="user" size={12} />{account}</span>}
      {snapshot && <details><summary>{t('tools.agents.compatSummary')}</summary><p>{t('tools.plugins.compatVersion', { version: snapshot.capability.version, detail: snapshot.capability.detail })}</p><p>{snapshot.detail}</p>{supported && entries.length > 0 && <p>{t('tools.agents.listNote')}</p>}</details>}
    </>}
    notices={<><RemoteReadStatus state={remoteReads} /><RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale} /><RemoteAgentRecovery error={agentError} onRetry={() => void refresh()} />{notices}</>}
    list={!snapshot && busy
      ? <div className={styles.listWrap} role="status" aria-label={t('tools.agents.loading')}><SkeletonRows count={3} /></div>
      : !snapshot
        ? <div className={styles.listWrap}>{loadFailed && <EmptyState state="error" title={t('tools.agents.loadFailed')} detail={error} action={<Button onClick={() => void refresh()}>{t('tools.workspace.contextRetry')}</Button>} />}</div>
        : <div className={styles.listWrap}>
          {!supported && <StatePanel state="offline" title={t('library.resources.installState.unavailable')} detail={[snapshot.capability.detail, snapshot.detail].filter(Boolean).join(' ')} />}
          {supported && !entries.length && <EmptyState icon={null} title={t('tools.agents.emptyTitle')} detail={t('tools.agents.empty')} action={!creating && <Button variant="primary" disabled={busy} onClick={() => void createNew()}>{t('tools.agents.create')}</Button>} />}
          {supported && entries.length > 0 && filtered.length === 0 && <div className={doc.noMatch}><Icon name="search" size={18} /><p>{t('tools.agents.noMatch')}</p><Button size="sm" onClick={() => { setSearch(''); setFilter('all'); }}>{t('tools.plugins.clearFilter')}</Button></div>}
          {supported && filtered.length > 0 && <ul className={doc.rows} data-resources="" aria-label={t('tools.agents.title')}>{filtered.map(entry => <li key={entry.id}>
            <button type="button" className={doc.row} aria-current={opened?.id === entry.id ? 'true' : undefined} data-disabled={!entry.enabled || undefined} disabled={busy} onClick={() => void openEntry(entry)}>
              <span className={doc.rowTitle}><strong title={entry.name}><MatchedText text={entry.name} query={search} /></strong></span>
              <span className={doc.rowSummary} title={entry.description || undefined}>{entry.description ? <MatchedText text={entry.description} query={search} /> : t('tools.agents.noDescription')}</span>
              <span className={doc.rowMeta}>
                {entry.owner && (entry.readOnly || words.some(word => entry.owner?.toLowerCase().includes(word))) && <span className={doc.rowNote} title={entry.owner}><MatchedText text={entry.owner} query={search} /></span>}
                {entry.launchable != null && <Badge>{entry.launchable ? t('tools.agents.mainAgentBadge') : t('tools.agents.subagentBadge')}</Badge>}
                {entry.readOnly && <Badge><Icon name="lock" size={10} />{t('tools.plugins.readonly')}</Badge>}
                <Badge tone={entry.enabled ? 'success' : 'neutral'} title={t('tools.agents.badgeTitle')}>{statusText(entry)}</Badge>
              </span>
            </button>
          </li>)}</ul>}
          {!creating && !opened && restoreNode}
        </div>}
    document={creating ? <article className={doc.doc} aria-label={t('tools.agents.createTitle')}>
      <DocumentHeader title={t('tools.agents.createTitle')} meta={t('tools.agents.editorNote')} />
      <div className={doc.form}>
        <label className={doc.field}>{t('tools.agents.fileName')}<input aria-label={t('tools.agents.fileNameAria')} value={name} spellCheck={false} onChange={event => setName(event.target.value)} disabled={busy} /></label>
      </div>
      <div className={doc.editor}><CodeEditor label={t('tools.agents.editorLabel')} format={format} value={content} onChange={setContent} readOnly={busy} documentId="create" /></div>
      {restoreNode}
      {foot(() => void operate('create'), busy || !content.trim() || !name.trim())}
    </article> : opened ? <article className={doc.doc} aria-label={opened.name}>
      <DocumentHeader
        title={opened.name}
        badges={<>
          {/* The enable switch in the tools already says enabled / disabled, and the
              read-only strip below states the lock with its reason; only a built-in's
              distinct state (built-in / overridden) earns a badge here. */}
          {opened.builtin && <Badge tone={opened.enabled ? 'success' : 'neutral'} title={t('tools.agents.badgeTitle')}>{statusText(opened)}</Badge>}
          {opened.launchable != null && <Badge>{opened.launchable ? t('tools.agents.mainAgentBadge') : t('tools.agents.subagentBadge')}</Badge>}
          {opened.readOnly && !reasonFor(opened) && <Badge><Icon name="lock" size={11} />{t('tools.plugins.readonly')}</Badge>}
        </>}
        tools={<>
          {!opened.builtin && <ModeSwitch mode={mode} editable={!opened.readOnly} disabled={busy} onChange={setMode} />}
          <Toggle checked={opened.enabled} label={t('tools.agents.enableAria')} text={opened.enabled ? t('tools.plugins.enabled') : t('tools.plugins.disabled')} disabled={busy || opened.readOnly || dirty} onChange={value => void operate(value ? 'enable' : 'disable', opened)} />
          <IconButton size="sm" className={doc.iconButton} aria-expanded={infoOpen} aria-label={t('tools.agents.detail')} title={t('tools.agents.detail')} onClick={() => setInfoOpen(value => !value)} icon={<Icon name="info" size={15} />} />
          <IconButton size="sm" className={doc.iconButton} data-tone="danger" aria-label={t('tools.agents.delete')} title={opened.readOnly ? t('tools.agents.managedTitle') : t('tools.agents.delete')} disabled={busy || opened.readOnly} onClick={() => void operate('delete', opened)} icon={<Icon name="trash" size={15} />} />
        </>}
        meta={opened.owner ? <span>{opened.owner}</span> : undefined}
        metaActions={onOpenPlugin && pluginOwner(opened.owner) ? <Button size="sm" variant="ghost" className={doc.ghostButton} onClick={() => onOpenPlugin(pluginOwner(opened.owner)!)}><Icon name="package" size={13} />{t('tools.agents.openPlugin')}</Button> : undefined}
      />
      {reasonFor(opened) && <p className={doc.strip} data-tone={opened.readOnly ? 'warn' : undefined}><Icon name={opened.readOnly ? 'lock' : 'info'} size={14} /><span>{reasonFor(opened)}</span></p>}
      {infoOpen && <div className={doc.info}>
        {opened.description && <p>{opened.description}</p>}
        {opened.path && <PathLine path={opened.path} label={t('common.document.path')} />}
        {opened.detail && <p>{opened.detail}</p>}
        <p>{t('tools.agents.editorNote')}</p>
      </div>}
      {opened.builtin
        ? <div className={doc.body}><div className={doc.readColumn}><p className={doc.lead}>{opened.description}</p>{opened.detail && <p className={doc.lead}>{opened.detail}</p>}</div></div>
        : mode === 'read' && readable
          ? <DocumentReader text={content} format={opened.format} label={t('tools.agents.previewRegion')} />
          : <div className={doc.editor} data-readonly={opened.readOnly || mode === 'read' || undefined}><CodeEditor label={t('tools.agents.editorLabel')} format={opened.format} value={content} onChange={setContent} readOnly={busy || mode === 'read' || opened.readOnly} documentId={opened.id} /></div>}
      {restoreNode}
      {!opened.readOnly && !opened.builtin && (mode === 'edit' || dirty) && foot(() => void operate('save', opened), busy || !content.trim() || !dirty)}
    </article> : null}
  />;
}

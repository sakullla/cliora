import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { removalContext, useAccountLabels } from './resourceContexts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { McpConflictCompare } from '../../components/mcp/McpConflictCompare';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { SearchField } from '../../components/SearchField';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { EmptyState } from '../../components/EmptyState';
import { StatusBanner } from '../../components/StatusBanner';
import { ScopeMarks, samePath, scopeLabel } from './CliMarks';
import { confirmAction } from '../../lib/confirm';
import { applyParsedServer, blankMcpDraft, editableRowsOf, hasMcpIssues, isRemoteMcp, keptMcpArgs, maskMcpArgs, maskMcpCommand, maskMcpUrl, mcpCopyName, mcpCwdOf, mcpDefaultName, mcpDraftIssues, mcpDraftOf, mcpParseIssueTexts, mcpSummary, mcpTransportBadge, recordOfRows, type KeyValueRow, type McpParsedServer } from '../../lib/mcp';
import { McpFormFields } from '../../components/mcp/McpFormFields';
import { McpBatchImport, type McpBatchItem } from '../../components/mcp/McpBatchImport';
import { useFeedback } from '../../lib/toast';
import { errorMessage, extractRemoteAgentFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { saveShortcutHint, searchShortcutHint } from '../../lib/shortcut';
import type { Project } from '../../types/launch';
import type { AdapterDescriptor, Scope } from '../../types/native';
import type { McpDefinition, McpDraft, McpDraftTargetRequest, McpPlacement, McpProbeResult, McpTargetRequest, McpTargetResult, NativeMcpEntry } from '../../types/resources';
import { McpProbeResultPanel } from '../tools/McpProbeResultPanel';
import { failedProbe, McpProbePanel, type McpProbeItem } from '../tools/McpProbePanel';
import { McpDistribution, type McpConfirmation, type McpDistributeHandle } from './McpDistribution';
import { Button, IconButton, InlineMeta, StatePanel } from '../../components/ui';
import { LibraryDetail, LibrarySplit, useLibraryCurrent } from './LibrarySplit';
import { RowMenu } from '../../components/RowMenu';
import i18n from '../../i18n';
import styles from './LibraryMcp.module.css';

function failure(error: unknown) {
  return errorMessage(error, i18n.t('tools.workspace.operationFailed'));
}

type EditorState = { draft: McpDraft; envRows: KeyValueRow[]; headerRows: KeyValueRow[] };
// Same order as the native list: by name, case-insensitive. Saves, writes and removals never move a row.
const byName = (left: McpDefinition, right: McpDefinition) => {
  const a = left.name.toLowerCase(), b = right.name.toLowerCase();
  return a < b ? -1 : a > b ? 1 : left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
};
const fingerprint = (state: EditorState) => JSON.stringify([state.draft.name, state.draft.transport, state.draft.command, keptMcpArgs(state.draft.args), mcpCwdOf(state.draft), state.draft.url, recordOfRows(state.envRows), recordOfRows(state.headerRows)]);

export function LibraryMcp({ active, tools, projects, createSignal = 0, onCountChange, spotlight = null, onOpenConnections, remoteTargetId = null }: { active: boolean; tools: AdapterDescriptor[]; projects: Project[]; createSignal?: number; onCountChange?: (count: number) => void; spotlight?: { id: string; token: number } | null; onOpenConnections?: () => void; remoteTargetId?: string | null }) {
  const { t } = useTranslation();
  const contextLabel = useAccountLabels(!!remoteTargetId);
  const remoteTools = tools.filter(tool => tool.remoteResources ? !!tool.remoteResources.mcp : tool.management?.mcp === true);
  const remoteToolId = remoteTools[0]?.id ?? '';
  const remoteToolIds = remoteTools.map(tool => tool.id);
  const remoteReads = useRemoteReads(remoteTargetId, remoteToolIds.join('|'), active);
  const native = remoteReads.native;
  const [definitions, setDefinitions] = useState<McpDefinition[]>([]);
  const [placements, setPlacements] = useState<McpPlacement[]>([]);
  const remoteToolsFor = (id: string | null | undefined) => {
    const placed = id ? [...new Set(placements.filter(entry => entry.definitionId === id).map(entry => entry.toolId))] : [];
    return placed.length ? placed : remoteToolId ? [remoteToolId] : [];
  };
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [agentError, setAgentError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [stale, setStale] = useState(false);
  const mcpContext = JSON.stringify([remoteTargetId, remoteReads.identity, remoteToolIds]);
  const loadedContext = useRef('');
  const remoteStoresRef = useRef<{ context: string; stores: Record<string, { entries?: NativeMcpEntry[]; definitions?: McpDefinition[] }> } | null>(null);
  const [willDistribute, setWillDistribute] = useState(false);
  const [confirmation, setConfirmation] = useState<McpConfirmation>('none');
  const [formKey, setFormKey] = useState(0);
  const [pasteFirst, setPasteFirst] = useState(false);
  const distributeRef = useRef<McpDistributeHandle>(null);
  const loadRequest = useRef(0);
  const [draft, setDraft] = useState<McpDraft | null>(null);
  const [envRows, setEnvRows] = useState<KeyValueRow[]>([{ key: '', value: '' }]);
  const [headerRows, setHeaderRows] = useState<KeyValueRow[]>([{ key: '', value: '' }]);
  const [baseline, setBaseline] = useState('');
  const [showIssues, setShowIssues] = useState(false);
  const [busy, setBusy] = useState(false);
  const { setError, setNotice } = useFeedback();
  const [dialogError, setDialogError] = useState('');
  const [search, setSearch] = useState('');
  const [batchItems, setBatchItems] = useState<McpBatchItem[] | null>(null);
  const [batchTools, setBatchTools] = useState<string[]>([]);
  const [importSource, setImportSource] = useState('');
  const [removalConflict, setRemovalConflict] = useState<{ draft: McpDraft; target: McpDraftTargetRequest; result: McpTargetResult } | null>(null);
  const [writeConflict, setWriteConflict] = useState<{ definitionId: string; name: string; target: McpTargetRequest; result: McpTargetResult } | null>(null);
  const [probeResults, setProbeResults] = useState(() => new Map<string, { version: number; result: McpProbeResult }>());
  const [probingId, setProbingId] = useState<string | null>(null);
  const [batchProbeOpen, setBatchProbeOpen] = useState(false);
  const batchProbeButton = useRef<HTMLButtonElement>(null);

  async function readRemoteMcpStore(targetToolId: string) {
    if (remoteStoresRef.current?.context === mcpContext && remoteStoresRef.current.stores[targetToolId]) {
      return remoteStoresRef.current.stores[targetToolId];
    }
    return await native.getRemoteResourceStore(remoteTargetId!, targetToolId, 'mcp') as { entries?: NativeMcpEntry[]; definitions?: McpDefinition[] };
  }

  async function reload(fresh = true) {
    if (fresh) remoteReads.rebaseWriteAction();
    const request = ++loadRequest.current;
    const context = mcpContext;
    setLoading(true);
    setError('');
    setLoadError('');
    setAgentError(null);
    try {
      if (remoteTargetId) {
        const applyRemoteBundle = (bundle: { stores?: Record<string, unknown> }) => {
          if (request !== loadRequest.current) return;
          const rawStores: Record<string, { entries?: NativeMcpEntry[]; definitions?: McpDefinition[] }> = {};
          const byNameMap = new Map<string, McpDefinition>();
          const placed: McpPlacement[] = [];
          for (const toolId of remoteToolIds) {
            const store = (bundle.stores?.[toolId] ?? { entries: [] }) as { entries?: NativeMcpEntry[]; definitions?: McpDefinition[] };
            rawStores[toolId] = store;
            for (const [index, entry] of (store.entries ?? []).entries()) {
              const definitionId = `remote:${entry.name}`;
              const existing = byNameMap.get(entry.name);
              const inLibrary = entry.inLibrary !== false;
              if (!existing) {
                byNameMap.set(entry.name, {
                  id: definitionId,
                  name: entry.name,
                  transport: entry.transport,
                  command: entry.command,
                  args: entry.args ?? [],
                  cwd: entry.cwd ?? '',
                  url: entry.url ?? '',
                  env: entry.env ?? {},
                  headers: entry.headers ?? {},
                  inLibrary,
                  version: index + 1,
                });
              } else if (inLibrary && !existing.inLibrary) {
                existing.inLibrary = true;
              }
              placed.push({
                definitionId,
                toolId,
                scope: 'global',
                projectPath: null,
                contextId: null,
                enabled: entry.enabled !== false,
              });
            }
          }
          loadedContext.current = context;
          remoteStoresRef.current = { context, stores: rawStores };
          setDefinitions([...byNameMap.values()]);
          setPlacements(placed);
          setLoaded(true);
          setStale(false);
          setLoadError('');
          setAgentError(null);
        };
        const bundle = await native.listRemoteResourceStores(remoteTargetId, remoteToolIds, 'mcp', {
          fresh,
          swr: !fresh,
          onRevalidated: applyRemoteBundle,
          onRevalidateError: value => {
            if (request !== loadRequest.current) return;
            const detail = failure(value);
            setStale(true);
            setLoadError(detail);
            setAgentError(extractRemoteAgentFailure(value) ? value : null);
            setError(detail);
          },
        });
        applyRemoteBundle(bundle);
        return;
      }
      const [items, placed] = await Promise.all([native.listMcpDefinitions(), native.listMcpPlacements()]);
      if (request !== loadRequest.current) return;
      loadedContext.current = context;
      setDefinitions(items);
      setPlacements(placed);
      setLoaded(true);
      setStale(false);
    } catch (value) {
      if (request !== loadRequest.current) return;
      const detail = failure(value);
      setStale(true);
      setLoadError(detail);
      setAgentError(extractRemoteAgentFailure(value) ? value : null);
      // A list that was never read already shows this failure in its place.
      if (loadedContext.current === context) setError(detail);
    } finally {
      if (request === loadRequest.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (!active) return;
    if (loadedContext.current !== mcpContext) {
      remoteStoresRef.current = null;
      setDefinitions([]);
      setPlacements([]);
      setLoaded(false);
      setLoadError('');
      setAgentError(null);
      setStale(false);
    }
    void reload(false);
    return () => { loadRequest.current++; };
  }, [active, mcpContext]);

  useEffect(() => {
    // An unread list has no count; the tab keeps its last known value instead of 0.
    if (loaded) onCountChange?.(definitions.filter((item) => item.inLibrary !== false).length);
  }, [loaded, definitions, onCountChange]);

  const current: EditorState | null = draft ? { draft, envRows, headerRows } : null;
  remoteReads.bindWriteDraft(draft || batchItems ? `mcp:${formKey}` : null);
  const dirty = !!current && fingerprint(current) !== baseline;

  function editMcp(item?: McpDefinition, paste = false) {
    const next: EditorState = { draft: item ? mcpDraftOf(item) : blankMcpDraft(), envRows: editableRowsOf(item?.env ?? {}), headerRows: editableRowsOf(item?.headers ?? {}) };
    setDraft(next.draft);
    setEnvRows(next.envRows);
    setHeaderRows(next.headerRows);
    setBaseline(fingerprint(next));
    setDialogError('');
    setShowIssues(false);
    setWillDistribute(false);
    setConfirmation('none');
    setPasteFirst(paste);
    setImportSource('');
    setFormKey((value) => value + 1);
  }

  const formKeyRef = useRef(formKey);
  formKeyRef.current = formKey;

  async function closeEditor() {
    if (dirty || batchItems) {
      const opened = formKey;
      const keep = !await confirmAction(t('library.resources.confirmDiscard'), () => opened === formKeyRef.current, { title: t('common.app.leaveDirtyTitle'), confirmLabel: t('common.app.leaveDirtyConfirm') });
      if (keep) return;
    }
    setBatchItems(null);
    setBatchTools([]);
    setImportSource('');
    setDraft(null);
    setConfirmation('none');
  }

  const handledCreate = useRef(createSignal);
  useEffect(() => {
    if (createSignal === handledCreate.current) return;
    handledCreate.current = createSignal;
    editMcp();
  }, [createSignal]);

  function importJson(parsed: McpParsedServer[], source: string) {
    // Single server fills the form directly in place so the user can review fields,
    // pick target CLIs on the right, and save in one step.
    if (parsed.length === 1 && draft) {
      const server = parsed[0];
      const applied = applyParsedServer(draft, server);
      setDraft(applied.draft);
      setEnvRows(applied.envRows);
      setHeaderRows(applied.headerRows);
      setShowIssues(false);
      const warning = mcpParseIssueTexts(t, server).join(' ');
      setDialogError(warning ? t('library.resources.pasteImportWarning', { detail: warning }) : '');
      setImportSource('');
      return false;
    }
    // Multiple servers open the streamlined batch import dialog.
    // Explicit names are claimed first, so a generated default never takes a name a later entry carries.
    const explicit = parsed.map(server => server.name.trim());
    const taken = new Set([...definitions.map(item => item.name), ...explicit.filter(Boolean)]);
    const items = parsed.map((server, index): McpBatchItem => {
      let name = explicit[index];
      const generatedName = !name;
      if (generatedName) { name = mcpDefaultName(taken); taken.add(name); }
      const blocked = mcpParseIssueTexts(t, server).join(' ');
      return { key: index + ':' + name, blocked: blocked || undefined, generatedName,
        draft: { ...blankMcpDraft(), name, transport: server.transport, command: server.command, args: server.args, cwd: server.cwd, url: server.url,
          env: server.env, headers: server.headers, inLibrary: true } };
    });
    setBatchItems(items);
    setImportSource(source);
    setDialogError('');
    return true;
  }

  function keepDefinition(saved: McpDefinition) {
    setDefinitions(current => [...current.filter(item => item.id !== saved.id), saved]);
  }

  async function refreshPlacements() {
    try {
      setPlacements(await native.listMcpPlacements());
      setStale(false);
    } catch (value) {
      setStale(true);
      setError(failure(value));
    }
  }

  async function remove(item: McpDefinition) {
    remoteReads.beginWriteAction();
    if (busy || !await confirmAction(t('library.resources.confirmRemoveMcp', { name: item.name }), () => true, { title: t('tools.mcp.removeTitle'), confirmLabel: t('tools.agents.delete'), destructive: true })) return;
    setBusy(true); setError('');
    try {
      if (remoteTargetId) {
        for (const targetToolId of remoteToolsFor(item.id)) {
          const store = await readRemoteMcpStore(targetToolId);
          const nextStore = { ...store, entries: (store.entries ?? []).filter(entry => entry.name !== item.name), definitions: (store.definitions ?? []).filter(entry => entry.name !== item.name) };
          await native.saveRemoteResourceStore(remoteTargetId, targetToolId, 'mcp', nextStore);
          if (remoteStoresRef.current?.context === mcpContext) remoteStoresRef.current.stores[targetToolId] = nextStore;
        }
        await reload();
        setDraft(null);
        setNotice(t('library.resources.removed'));
        return;
      } else await native.deleteMcpDefinition(item.id, item.version);
      setDefinitions(current => current.filter(entry => entry.id !== item.id));
      setDraft(null);
      setNotice(t('library.resources.removed'));
    } catch (value) { setError(failure(value)); if (extractRemoteAgentFailure(value)) setAgentError(value); }
    finally { setBusy(false); }
  }

  async function duplicateMcp(item: McpDefinition) {
    remoteReads.beginWriteAction();
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const name = mcpCopyName(item.name, definitions.map((entry) => entry.name));
      if (remoteTargetId) {
        const targetToolId = remoteToolsFor(item.id)[0];
        if (!targetToolId) throw new Error(t('library.resources.loadFailedDetail'));
        const store = await readRemoteMcpStore(targetToolId);
        const source = (store.entries ?? []).find(entry => entry.name === item.name);
        if (!source) throw new Error(t('library.resources.loadFailedDetail'));
        const copied = { ...source, name };
        const copiedDef: McpDefinition = { ...item, id: `remote:${name}`, name };
        const nextStore = { ...store, entries: [...(store.entries ?? []), copied], definitions: [...(store.definitions ?? []), copiedDef] };
        await native.saveRemoteResourceStore(remoteTargetId, targetToolId, 'mcp', nextStore);
        if (remoteStoresRef.current?.context === mcpContext) remoteStoresRef.current.stores[targetToolId] = nextStore;
        await reload();
      } else {
        const saved = await native.saveMcpDefinition({ ...mcpDraftOf(item), id: null, expectedVersion: null, name });
        setDefinitions(current => [...current.filter(entry => entry.id !== saved.id), saved]);
      }
      setNotice(t('library.resources.duplicated', { name }));
    } catch (value) { setError(failure(value)); if (extractRemoteAgentFailure(value)) setAgentError(value); }
    finally { setBusy(false); }
  }

  function keepCommittedDefinition(saved: McpDefinition) {
    keepDefinition(saved);
    const savedDraft = mcpDraftOf(saved);
    setDraft(savedDraft);
    setBaseline(fingerprint({ draft: savedDraft, envRows, headerRows }));
  }

  async function save() {
    if (!draft || busy) return;
    if (hasMcpIssues(mcpDraftIssues(draft))) { setShowIssues(true); return; }
    setBusy(true); setDialogError('');
    const normalized = { ...draft, name: draft.name.trim(), args: keptMcpArgs(draft.args), cwd: mcpCwdOf(draft), inLibrary: true, env: recordOfRows(envRows), headers: recordOfRows(headerRows) };
    try {
      const alreadyPlaced = !!draft.id && placements.some((item) => item.definitionId === draft.id);
      if (remoteTargetId) {
        const previousName = definitions.find(entry => entry.id === normalized.id)?.name ?? normalized.name;
        for (const targetToolId of remoteToolsFor(normalized.id)) {
          const store = await readRemoteMcpStore(targetToolId);
          const prior = (store.entries ?? []).find(entry => entry.name === previousName || entry.name === normalized.name);
          const entries = (store.entries ?? []).filter(entry => entry.name !== previousName && entry.name !== normalized.name);
          const remoteEntry: NativeMcpEntry = { ...normalized, enabled: prior?.enabled ?? true, protectedValues: false };
          const remoteDef: McpDefinition = { id: normalized.id ?? `remote:${normalized.name}`, name: normalized.name, transport: normalized.transport, command: normalized.command, args: normalized.args, cwd: normalized.cwd ?? '', url: normalized.url ?? '', env: normalized.env, headers: normalized.headers, inLibrary: true, version: normalized.expectedVersion ?? 1 };
          const nextStore = { ...store, entries: [...entries, remoteEntry], definitions: [...(store.definitions ?? []).filter(entry => entry.name !== previousName && entry.name !== normalized.name), remoteDef] };
          await native.saveRemoteResourceStore(remoteTargetId, targetToolId, 'mcp', nextStore);
          if (remoteStoresRef.current?.context === mcpContext) remoteStoresRef.current.stores[targetToolId] = nextStore;
        }
        await reload();
        setDraft(null);
        setNotice(t('library.resources.saved'));
      } else if (willDistribute || alreadyPlaced) {
        const outcome = await distributeRef.current?.run(normalized);
        if (outcome?.status === 'failed') setDialogError(outcome.message);
        else if (outcome?.status === 'stale') setDialogError(t('library.distribute.changedError'));
      } else {
        const saved = await native.saveMcpDefinition(normalized);
        keepCommittedDefinition(saved);
        await refreshPlacements();
        setDraft(null);
        setNotice(t('library.resources.saved'));
      }
      setError('');
    } catch (value) { setDialogError(failure(value)); if (extractRemoteAgentFailure(value)) setAgentError(value); }
    finally { setBusy(false); }
  }

  async function confirmDistribution() {
    if (busy) return;
    setBusy(true); setDialogError('');
    try {
      const outcome = await distributeRef.current?.commit();
      if (outcome && 'definition' in outcome && outcome.definition) keepCommittedDefinition(outcome.definition);
      await refreshPlacements();
      if (outcome?.status === 'written') {
        setConfirmation('none');
        setDraft(null);
        setNotice(outcome.notice);
        setError('');
      } else if (outcome?.status === 'failed') setDialogError(outcome.message);
      else if (outcome?.status === 'stale') setDialogError(t('library.distribute.changedError'));
    } catch (value) { setDialogError(failure(value)); }
    finally { setBusy(false); }
  }

  async function confirmRemovalConflict() {
    const current = removalConflict;
    if (!current || busy) return;
    const { result } = current;
    const toolName = tools.find((tool) => tool.id === result.toolId)?.name ?? result.toolId;
    const where = result.scope === 'project' ? t('library.page.whereScope', { scope: scopeLabel(result.scope, result.projectPath, projects) }) : '';
    setRemovalConflict(null);
    setBusy(true); setError(''); setNotice('');
    try {
      const committed = await native.commitMcpDraft(current.draft, [{ ...current.target, contextId: result.contextId, baselineHash: result.baselineHash, previewToken: result.previewToken, allowReplace: true }]);
      keepDefinition(committed.definition);
      const failed = committed.targets.find(target => target.status !== 'removed');
      if (failed) setError(failed.detail || t('library.resources.cannotWrite', { tool: toolName }));
      else setNotice(t('library.page.removed', { where, tool: toolName }));
      await refreshPlacements();
    } catch (value) { setError(failure(value)); if (extractRemoteAgentFailure(value)) setAgentError(value); }
    finally { setBusy(false); }
  }

  async function confirmWriteConflict() {
    const current = writeConflict;
    if (!current || busy) return;
    const { result } = current;
    const toolName = tools.find((tool) => tool.id === result.toolId)?.name ?? result.toolId;
    const where = result.scope === 'project' ? t('library.page.whereScope', { scope: scopeLabel(result.scope, result.projectPath, projects) }) : '';
    setWriteConflict(null);
    setBusy(true); setError(''); setNotice('');
    try {
      const results = await native.distributeMcp(current.definitionId, [{ ...current.target, contextId: result.contextId, baselineHash: result.baselineHash, previewToken: result.previewToken, allowReplace: true }]);
      const failed = results.find(target => target.status !== 'written');
      if (failed) setError(failed.detail || t('library.resources.cannotWrite', { tool: toolName }));
      else setNotice(t('library.page.written', { where, tool: toolName }));
      await refreshPlacements();
    } catch (value) { setError(failure(value)); if (extractRemoteAgentFailure(value)) setAgentError(value); }
    finally { setBusy(false); }
  }

  async function toggleMcp(item: McpDefinition, toolId: string, scope: Scope, projectPath: string | null, contextId: string | null) {
    remoteReads.beginWriteAction();
    if (busy) return;
    const toolName = tools.find((tool) => tool.id === toolId)?.name ?? toolId;
    const where = scope === 'project' ? t('library.page.whereScope', { scope: scopeLabel(scope, projectPath, projects) }) : '';
    const place = placements.find((entry) => entry.definitionId === item.id && entry.toolId === toolId && entry.scope === scope && (entry.contextId ?? null) === contextId && (scope === 'global' || samePath(entry.projectPath, projectPath)));
    setBusy(true); setError(''); setNotice('');
    try {
      if (remoteTargetId) {
        if (place) {
          if (!await confirmAction(t('library.resources.confirmRemoveMcpPlacement', { name: item.name, tool: toolName }), () => true, { title: t('library.resources.removeMcpPlacementTitle'), confirmLabel: t('library.skillDist.removeAction'), destructive: true })) return;
          const store = await readRemoteMcpStore(toolId);
          const entries = (store.entries ?? []).filter(entry => entry.name !== item.name);
          const defs = (store.definitions ?? []).filter(entry => entry.name !== item.name);
          const nextStore = { ...store, entries, definitions: defs };
          await native.saveRemoteResourceStore(remoteTargetId, toolId, 'mcp', nextStore);
          if (remoteStoresRef.current?.context === mcpContext) remoteStoresRef.current.stores[toolId] = nextStore;
          await reload();
          setNotice(t('library.page.removed', { where, tool: toolName }));
        } else {
          const store = await readRemoteMcpStore(toolId);
          const remoteEntry: NativeMcpEntry = { name: item.name, transport: item.transport, command: item.command, args: item.args, cwd: item.cwd ?? '', url: item.url ?? '', env: item.env ?? {}, headers: item.headers ?? {}, inLibrary: item.inLibrary !== false, enabled: true, protectedValues: false };
          const entries = [...(store.entries ?? []).filter(entry => entry.name !== item.name), remoteEntry];
          const defs = [...(store.definitions ?? []).filter(entry => entry.name !== item.name), { ...item, inLibrary: item.inLibrary !== false }];
          const nextStore = { ...store, entries, definitions: defs };
          await native.saveRemoteResourceStore(remoteTargetId, toolId, 'mcp', nextStore);
          if (remoteStoresRef.current?.context === mcpContext) remoteStoresRef.current.stores[toolId] = nextStore;
          await reload();
          setNotice(t('library.page.written', { where, tool: toolName }));
        }
        return;
      } else if (place) {
        const target: McpDraftTargetRequest = { toolId, scope, projectPath: place.projectPath, contextId: await removalContext(place), enabled: place.enabled, operation: 'remove' };
        const candidate = await native.previewMcpDraft(mcpDraftOf(item), [target]);
        const first = candidate.targets[0];
        if (!first || (first.status !== 'ready' && first.status !== 'conflict')) { setError(first?.detail || t('library.resources.cannotWrite', { tool: toolName })); return; }
        if (first.status === 'conflict') {
          setRemovalConflict({ draft: candidate.draft, target, result: first });
          return;
        }
        if (!await confirmAction(t('library.resources.confirmRemoveMcpPlacement', { name: item.name, tool: toolName }), () => true, { title: t('library.resources.removeMcpPlacementTitle'), confirmLabel: t('library.skillDist.removeAction'), destructive: true })) return;
        const committed = await native.commitMcpDraft(candidate.draft, [{ ...target, contextId: first.contextId, baselineHash: first.baselineHash, previewToken: first.previewToken }]);
        keepDefinition(committed.definition);
        const failed = committed.targets.find(result => result.status !== 'removed');
        if (failed) setError(failed.detail || t('library.resources.cannotWrite', { tool: toolName }));
        else setNotice(t('library.page.removed', { where, tool: toolName }));
      } else {
        const target: McpTargetRequest = { toolId, scope, projectPath, enabled: true };
        const preview = await native.previewMcpTargets(item.id, [target]);
        const first = preview[0];
        if (!first || (first.status !== 'ready' && first.status !== 'conflict')) { setError(first?.detail || t('library.resources.cannotWrite', { tool: toolName })); return; }
        if (first.status === 'conflict') {
          setWriteConflict({ definitionId: item.id, name: item.name, target, result: first });
          return;
        }
        const results = await native.distributeMcp(item.id, [{ ...target, contextId: first.contextId, baselineHash: first.baselineHash, previewToken: first.previewToken }]);
        const failed = results.find(result => result.status !== 'written');
        if (failed) setError(failed.detail || t('library.resources.cannotWrite', { tool: toolName }));
        else setNotice(t('library.page.written', { where, tool: toolName }));
      }
      await refreshPlacements();
    } catch (value) { setError(failure(value)); if (extractRemoteAgentFailure(value)) setAgentError(value); }
    finally { setBusy(false); }
  }

  const words = searchWords(search);
  const library = useMemo(() => definitions.filter((item) => item.inLibrary !== false).sort(byName), [definitions]);
  // Search only fields the reader may see, with the same masking as the detail.
  const shown = !words.length ? library : library.filter(item => matchesWords(
    words, item.name, mcpTransportBadge(item.transport), mcpSummary(item), item.cwd,
    ...Object.keys(item.env ?? {}), ...Object.keys(item.headers ?? {}),
  ));
  const marked = (text: string) => <MatchedText text={text} query={search} />;
  const [currentItem, pickCurrent] = useLibraryCurrent(shown);
  const placementsByDefinition = useMemo(() => {
    const grouped = new Map<string, McpPlacement[]>();
    for (const place of placements) {
      const group = grouped.get(place.definitionId);
      if (group) group.push(place); else grouped.set(place.definitionId, [place]);
    }
    return grouped;
  }, [placements]);

  const handledSpotlight = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !spotlight || handledSpotlight.current === spotlight.token) return;
    if (search) { setSearch(''); return; }
    const item = definitions.find(entry => entry.id === spotlight.id && entry.inLibrary !== false);
    if (!item) return;
    handledSpotlight.current = spotlight.token;
    pickCurrent(item.id);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-mcp-id="' + CSS.escape(item.id) + '"]')?.scrollIntoView({ block: 'center' }));
  }, [active, spotlight?.id, spotlight?.token, definitions, search]);

  const marksOf = (item: McpDefinition, places: McpPlacement[]) => <ScopeMarks className={styles.marks} contextLabel={contextLabel} accountContexts label={t('library.page.cliMarks', { title: item.name })} tools={remoteTargetId ? remoteTools : tools} places={places} projects={projects} busy={busy} onToggle={(toolId, scope, projectPath, contextId) => void toggleMcp(item, toolId, scope, projectPath, contextId)} mark={(place) => {
    if (!place) return { pressed: false, state: 'off', status: t('library.page.markOff') };
    if (!place.enabled) return { pressed: true, state: 'unavailable', status: t('library.resources.markDisabled') };
    return { pressed: true, state: 'current', status: t('library.page.markCurrent') };
  }} />;
  async function probeDefinition(item: McpDefinition) {
    if (remoteTargetId || probingId) return;
    setProbingId(item.id);
    const result = await native.probeMcpServer({ kind: 'definition', definitionId: item.id })
      .catch(error => failedProbe(item.transport, error, i18n.t('tools.workspace.operationFailed')));
    setProbingId(current => (current === item.id ? null : current));
    setProbeResults(current => new Map(current).set(item.id, { result, version: item.version }));
  }

  const probeItems = useMemo<McpProbeItem[]>(() => library.map(item => {
    const places = (placementsByDefinition.get(item.id) ?? []).filter(place => place.enabled);
    return { key: item.id, name: item.name, transport: item.transport, enabled: places.length > 0, global: places.some(place => place.scope === 'global'), summary: mcpSummary(item), revision: String(item.version) };
  }), [library, placementsByDefinition]);

  const menuOf = (item: McpDefinition, inList = false) => <RowMenu label={t('library.resources.rowMenu', { name: item.name })}>
    {!remoteTargetId && <button type="button" role="menuitem" disabled={busy || !!probingId} onClick={() => { pickCurrent(item.id); void probeDefinition(item); }}><Icon name="plug" size={14} /><span>{t('tools.mcpProbe.action')}</span></button>}
    {inList && <button type="button" role="menuitem" disabled={busy} onClick={() => editMcp(item)}><Icon name="pencil" size={14} /><span>{t('library.resources.edit')}</span></button>}
    <button type="button" role="menuitem" disabled={busy} onClick={() => void duplicateMcp(item)}><Icon name="copy" size={14} /><span>{t('library.resources.duplicate')}</span></button>
    <button type="button" role="menuitem" data-danger="true" disabled={busy} onClick={() => void remove(item)}><Icon name="trash" size={14} /><span>{t('tools.agents.delete')}</span></button>
  </RowMenu>;
  const glyphOf = (item: McpDefinition, size: number) => <Icon name={isRemoteMcp(item.transport) ? 'globe' : 'terminal'} size={size} />;
  /** Values of variables and headers may be credentials, so the detail names them and shows no value. */
  const namesOf = (record: Record<string, string> | undefined) => {
    const names = Object.keys(record ?? {});
    return names.length ? <><code>{marked(names.join('\n'))}</code><small className={styles.namesOnly}>{t('library.detail.namesOnly')}</small></> : null;
  };
  function detailOf(item: McpDefinition) {
    const probe = probeResults.get(item.id);
    const result = probe?.version === item.version ? probe.result : null;
    const remote = isRemoteMcp(item.transport);
    const env = namesOf(item.env);
    const headers = namesOf(item.headers);
    const places = placementsByDefinition.get(item.id) ?? [];
    const hasGlobalPlacement = places.some(place => place.scope === 'global' && place.enabled);
    return <LibraryDetail key={item.id} title={item.name} badges={<span className={styles.transport}>{mcpTransportBadge(item.transport)}</span>}
      actions={<>
        {!remoteTargetId && (
          <Button
            size="sm"
            variant="ghost"
            loading={probingId === item.id}
            disabled={busy || !!probingId}
            icon={<Icon name="plug" size={14} />}
            onClick={() => void probeDefinition(item)}
          >
            {probingId === item.id ? t('tools.mcpProbe.probing') : t('tools.mcpProbe.action')}
          </Button>
        )}
        <Button size="sm" disabled={busy} icon={<Icon name="pencil" size={14} />} onClick={() => editMcp(item)}>{t('library.resources.edit')}</Button>
        {menuOf(item)}
      </>}
      facts={[
        { label: t('library.detail.targets'), value: marksOf(item, places) },
        remote ? { label: t('library.detail.url'), value: <code>{marked(maskMcpUrl(item.url ?? '') || t('library.resources.noUrl'))}</code> } : { label: t('library.detail.command'), value: <code>{marked(maskMcpCommand(item.command) || t('library.resources.noCommand'))}</code> },
        !remote && item.args.length > 0 && { label: t('library.detail.args'), value: <code>{marked(maskMcpArgs(item.args).join('\n'))}</code> },
        !remote && !!item.cwd && { label: t('library.detail.cwd'), value: marked(item.cwd) },
        !!env && { label: t('library.detail.env'), value: env },
        !!headers && { label: t('library.detail.headers'), value: headers },
      ]}>
      {!remoteTargetId && (probingId === item.id || result) && (
        <McpProbeResultPanel
          result={result}
          loading={probingId === item.id}
          isGlobalScope={hasGlobalPlacement}
          onReprobe={probingId || busy ? undefined : () => void probeDefinition(item)}
          onDismiss={() => setProbeResults(current => { const next = new Map(current); next.delete(item.id); return next; })}
        />
      )}
    </LibraryDetail>;
  }

  const empty = loading && !loaded
    ? <StatePanel state="loading" title={t('library.resources.loading')} rows={6} twoLine />
    : !loaded
      ? <EmptyState title={t('library.resources.loadFailedTitle')} detail={loadError || t('library.resources.loadFailedDetail')} action={<Button onClick={() => void reload()}>{t('library.resources.retry')}</Button>} state="error" />
      : words.length > 0 && shown.length === 0
        ? <StatePanel state="no-results" title={t('library.resources.noMcpMatch', { query: search.trim() })} action={<Button onClick={() => setSearch('')}>{t('library.resources.clearSearch')}</Button>} />
        : library.length === 0
          ? <EmptyState title={t('library.resources.emptyMcpTitle')} detail={t('library.resources.emptyMcpDetail')} action={<div className={styles.emptyActions}><Button icon={<Icon name="plus" size={14} />} onClick={() => editMcp()}>{t('library.resources.emptyMcpCreate')}</Button><Button icon={<Icon name="clipboard" size={14} />} onClick={() => editMcp(undefined, true)}>{t('library.resources.pasteCreate')}</Button></div>} icon="connections" />
          : undefined;

  return <><RemoteReadStatus state={remoteReads} /><RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale && !stale} /><RemoteAgentRecovery error={agentError} onRetry={() => void reload(true)} />
    <section className={styles.layout} aria-label={t('library.resources.mcpWorkspaceAria')}>
      {stale && loaded && <StatusBanner tone="warning" action={<Button size="sm" icon={<Icon name="refresh" size={14} />} disabled={loading} onClick={() => void reload()}>{t('library.resources.retry')}</Button>}><strong>{t('library.resources.staleTitle')}</strong>{' '}<span>{t('library.resources.staleDetail')}</span></StatusBanner>}
      <LibrarySplit query={search} label={t('library.resources.mcpListAria')} busy={loading} currentId={currentItem?.id ?? null} onPick={pickCurrent} state={empty}
        onEdit={(id) => { const entry = shown.find((candidate) => candidate.id === id); if (entry && !busy) editMcp(entry); }}
        rows={shown.map((entry) => {
          const places = placementsByDefinition.get(entry.id) ?? [];
          return {
            id: entry.id,
            title: entry.name,
            leading: glyphOf(entry, 16),
            meta: <InlineMeta items={[{ content: mcpTransportBadge(entry.transport), keep: true }, places.length > 0 && { content: t('library.resources.placedCount', { count: places.length }), keep: true }, { content: marked(mcpSummary(entry)), shrink: true }]} />,
            actions: menuOf(entry, true),
            data: { 'data-mcp-id': entry.id, 'data-placed': places.length ? 'true' : undefined },
          };
        })}
        tools={<div className={styles.toolbar}>
          <SearchField className={styles.searchBox} label={t('library.page.searchLabel')} pageSearch title={searchShortcutHint()} value={search} onChange={setSearch} placeholder={t('library.resources.searchMcpPlaceholder')} />
          {library.length > 0 && <IconButton ref={batchProbeButton} variant="ghost" disabled={busy} aria-label={t('tools.mcpProbe.batchOpen')} title={t('tools.mcpProbe.batchOpen')} icon={<Icon name="plug" size={16} />} onClick={() => setBatchProbeOpen(true)} />}
          <IconButton variant="ghost" loading={loading && loaded} disabled={loading || busy} aria-label={t('library.resources.refresh')} title={t('library.resources.refresh')} icon={<Icon name="refresh" size={16} />} onClick={() => void reload()} />
          {loading && loaded && <span className="sr-only" role="status">{t('library.resources.refreshing')}</span>}
        </div>}
        footer={onOpenConnections && <Button size="sm" variant="ghost" icon={<Icon name="arrowLeft" size={14} />} onClick={onOpenConnections}>{t('tools.mcp.returnConnections')}</Button>}>
        {currentItem && detailOf(currentItem)}
      </LibrarySplit>
    </section>
    <McpProbePanel key={mcpContext} open={batchProbeOpen} items={probeItems}
      unsupported={remoteTargetId ? t('tools.mcpProbe.remoteUnsupported') : undefined}
      probe={item => native.probeMcpServer({ kind: 'definition', definitionId: item.key })}
      onResult={(item, result) => setProbeResults(current => new Map(current).set(item.key, { result, version: Number(item.revision) }))}
      onClose={() => setBatchProbeOpen(false)} fallbackFocus={batchProbeButton} />
    <GuideDialog wide open={!!writeConflict} title={t('library.resources.replaceMcpTitle')} hint={writeConflict ? t('library.resources.confirmReplace', { name: writeConflict.name, tool: tools.find(tool => tool.id === writeConflict.result.toolId)?.name ?? writeConflict.result.toolId }) : undefined} onClose={() => setWriteConflict(null)}>
      {writeConflict && <>
        <McpConflictCompare
          title={tools.find(tool => tool.id === writeConflict.result.toolId)?.name ?? writeConflict.result.toolId}
          banner={writeConflict.result.detail}
          target={writeConflict.result}
          busy={busy}
        />
        <div className="dialog-footer">
          <Button disabled={busy} onClick={() => setWriteConflict(null)}>{t('common.conflict.keepCurrent')}</Button>
          <span className="dialog-footer-gap" />
          <Button variant="primary" disabled={busy} onClick={() => void confirmWriteConflict()}>{t('library.page.replaceAction')}</Button>
        </div>
      </>}
    </GuideDialog>
    <GuideDialog wide open={!!removalConflict} title={t('library.resources.removeMcpPlacementTitle')} hint={removalConflict ? t('library.resources.confirmRemoveMcpPlacement', { name: removalConflict.draft.name, tool: tools.find(tool => tool.id === removalConflict.result.toolId)?.name ?? removalConflict.result.toolId }) : undefined} onClose={() => setRemovalConflict(null)}>
      {removalConflict && <>
        <McpConflictCompare
          title={tools.find(tool => tool.id === removalConflict.result.toolId)?.name ?? removalConflict.result.toolId}
          banner={removalConflict.result.detail}
          target={removalConflict.result}
          busy={busy}
        />
        <div className="dialog-footer">
          <Button disabled={busy} onClick={() => setRemovalConflict(null)}>{t('common.conflict.keepCurrent')}</Button>
          <span className="dialog-footer-gap" />
          <Button variant="danger" disabled={busy} onClick={() => void confirmRemovalConflict()}>{t('library.skillDist.removeAction')}</Button>
        </div>
      </>}
    </GuideDialog>
    <GuideDialog wide open={!!draft && !batchItems} title={draft?.id ? t('tools.mcp.editTitle') : t('library.resources.newMcpTitle')} hint={t('library.resources.mcpDialogHint')} onClose={() => void closeEditor()}>
      {draft && <>
        <div className={styles.editor}>
          <div className={styles.editorForm}>
            <McpFormFields key={formKey} title={t('library.resources.connectionTitle')} draft={draft} onChange={setDraft} envRows={envRows} onEnvRowsChange={setEnvRows} headerRows={headerRows} onHeaderRowsChange={setHeaderRows} showIssues={showIssues} onImport={importJson} initialPasteOpen={pasteFirst} initialPasteText={importSource} />
          </div>
          {!remoteTargetId && <McpDistribution key={formKey} ref={distributeRef} definition={definitions.find((item) => item.id === draft.id) ?? { ...draft, id: draft.id ?? '', version: draft.expectedVersion ?? 0 }} tools={tools} projects={projects} placements={placements} formStamp={JSON.stringify([draft.name, draft.transport, draft.command, draft.args, draft.cwd, draft.url, envRows, headerRows])} onWillDistribute={setWillDistribute} onConfirmationChange={setConfirmation} onRetry={() => void save()} />}
        </div>
        {dialogError && <p className={styles.error} role="alert">{dialogError}</p>}
        <div className="dialog-footer">
          {draft.id && <Button variant="ghost" className={styles.danger} disabled={busy} icon={<Icon name="trash" size={14} />} onClick={() => { const found = definitions.find((item) => item.id === draft.id); if (found) void remove(found); }}>{t('tools.agents.delete')}</Button>}
          <span className="dialog-footer-gap" />
          {dirty && confirmation === 'none' && <span className={styles.dirty}>{t('library.page.dirtyState')}</span>}
          {confirmation !== 'none' && <Button disabled={busy} onClick={() => { setConfirmation('none'); distributeRef.current?.dismiss(); }}>{t(confirmation === 'conflict' ? 'common.conflict.keepCurrent' : 'library.resources.back')}</Button>}
          <Button variant="primary" data-dialog-save title={saveShortcutHint()} disabled={busy || !draft.name.trim()} onClick={() => void (confirmation !== 'none' ? confirmDistribution() : save())}>{confirmation === 'conflict' ? t('library.resources.replaceDistribute') : confirmation === 'ready' ? t('library.resources.confirmDistribute') : willDistribute ? t('library.resources.saveDistribute') : t('home.launcher.save')}</Button>
        </div>
      </>}
    </GuideDialog>
    {batchItems && (() => {
      const mcpTools = remoteTargetId ? [] : tools.filter((tool) => tool.management?.mcp === true);
      const targetName = (id: string) => mcpTools.find(tool => tool.id === id)?.name ?? id;
      const batchTargetRequests = batchTools
        .filter((toolId) => mcpTools.some((tool) => tool.id === toolId))
        .map((toolId) => ({ toolId, scope: 'global' as const, projectPath: null, contextId: null, enabled: true }));
      const targetPicker = !remoteTargetId && mcpTools.length > 0 ? <section className={styles.batchTargets} aria-label={t('library.mcpBatch.targetsTitle')}>
        <div className={styles.batchTargetsHead}>
          <strong>{t('library.mcpBatch.targetsTitle')}</strong>
          <span>{t('library.mcpBatch.targetsHint')}</span>
        </div>
        <div className={styles.batchTargetList}>
          {mcpTools.map((tool) => {
            const checked = batchTools.includes(tool.id);
            return <label key={tool.id} className={styles.batchTargetItem} data-checked={checked || undefined}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() => setBatchTools(current => current.includes(tool.id)
                  ? current.filter(id => id !== tool.id) : [...current, tool.id])}
              />
              <ToolIcon toolId={tool.id} size={18} />
              <span>{tool.name}</span>
            </label>;
          })}
        </div>
      </section> : null;
      return <McpBatchImport
        items={batchItems}
        reservedNames={definitions.map(item => item.name)}
        targetPicker={targetPicker}
        targets={batchTargetRequests}
        targetName={targetName}
        hint={batchTargetRequests.length
          ? t('tools.mcp.batchLibraryTargets', { names: batchTargetRequests.map(item => targetName(item.toolId)).join(' · ') })
          : t('tools.mcp.batchLibraryHint')}
        onBack={() => setBatchItems(null)}
        onClose={() => void closeEditor()}
        onFinish={() => {
          setImportSource('');
          setBatchTools([]);
          setBatchItems(null);
          if (!dirty) setDraft(null);
        }}
        onPreview={(value, targets) => native.previewMcpDraft(value, targets)}
        onCommit={(value, targets) => native.commitMcpDraft(value, targets)}
        onDefinitionSaved={result => keepDefinition(result.definition)}
        onRefresh={() => void refreshPlacements()}
      />;
    })()}
  </>;
}

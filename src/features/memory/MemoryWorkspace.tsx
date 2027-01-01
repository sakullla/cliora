import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { mapSettled } from '../../lib/mapSettled';
import { inspectMemory, isExternalChange, writeMemoryDraft, type MemoryConflict } from './memoryWrites';
import type { SavedMemory } from '../../lib/savedAsset';
import { FlowGap, FlowPanel, type FlowStep } from '../../components/FlowPanel';
import { WritePreview } from '../../components/WritePreview';
import { BoundedCache } from '../../lib/boundedCache';
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { StatusBanner } from '../../components/StatusBanner';
import { SearchField } from '../../components/SearchField';
import { FilterSelect } from '../../components/FilterSelect';
import { CodeEditor } from '../../components/CodeEditor';
import { ConflictCompare } from '../../components/configuration/ConflictCompare';
import { GuideDialog } from '../../components/GuideDialog';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { DocumentFoot, DocumentHeader, DocumentWorkspace, ModeSwitch, Toggle, documentStyles as doc } from '../tools/DocumentWorkspace';
import { native } from '../../lib/native';
import { confirmAction } from '../../lib/confirm';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { writeClipboard } from '../../lib/clipboard';
import { useFeedback } from '../../lib/toast';
import { modLabel, searchShortcutHint, withMod } from '../../lib/shortcut';
import { displayPath } from '../../lib/paths';
import type { AdapterDescriptor, MemoryAggregate, MemoryDocument, MemoryReadRequest, MemoryManagement, MemoryOperation, MemoryStoreEntry, MemoryTarget } from '../../types/native';
import { MatchedText } from '../../components/MatchedText';
import { createTemplate, memoryFilePath, memoryPreview, parseMemory, relativeTime, storeLabelParts, type ParsedMemory } from './memoryDocument';
import { memoryLinks } from './memoryLinks';
import styles from './MemoryWorkspace.module.css';
import { Badge, Button, IconButton, Segmented, Switch } from '../../components/ui';

// Shared across remounts so switching tools cannot exceed two native batches.
const bodySlots: Promise<void>[] = [Promise.resolve(), Promise.resolve()];
let nextBodySlot = 0;
async function readBatch(requests: MemoryReadRequest[], current: () => boolean) {
  const slot = nextBodySlot++ % bodySlots.length;
  const previous = bodySlots[slot];
  let release!: () => void;
  bodySlots[slot] = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return current() ? await native.readMemories(requests) : null; }
  finally { release(); }
}

const MarkdownView = lazy(() => import('../../components/MarkdownView'));

type Failure = { message: string; retry: (() => Promise<void>) | null };
type Doc = { text: string; fingerprint: string; parsed: ParsedMemory; search: string };
function documentCache(id: string, text: string, fingerprint: string): Doc {
  const parsed = parseMemory(id, text);
  return { text, fingerprint, parsed, search: [id, parsed.title, parsed.description, parsed.body].join("\n").toLocaleLowerCase() };
}
type OpenEntry = { key: string; target: MemoryTarget; id: string; text: string; fingerprint: string };
type Compose = { destination: string; id: string; text: string; template: string };
type CopyDraft = {
  sourceTitle: string;
  source: MemoryReadRequest;
  text: string;
  targetToolId: string;
  destination: string;
  id: string;
  picked: string[];
  /** The name, the CLI or the place was changed by hand, so closing asks first. */
  touched: boolean;
  /** Set once the destination was read: null means the write creates the file. */
  checked: { conflict: MemoryConflict | null; again: boolean } | null;
  saved: SavedMemory | null;
};
type Store = { key: string; label: string; name: string; path: string; directory: string; target: MemoryTarget; inUse: boolean; detail: string; entryCount: number };
type Row = { entry: MemoryStoreEntry; key: string; store: string; parsed: ParsedMemory | null; pending: boolean; modified: ReturnType<typeof relativeTime> };
type Destination = { value: string; label: string; detail?: string; note?: string; target: MemoryTarget };
export type MemoryProject = { name: string; path: string };

function validMemoryId(id: string, nativeFileNames: boolean): boolean {
  return nativeFileNames
    ? id.length > 0 && id.length <= 240 && !/^[.]|[. ]$|[\u0000-\u001f\u007f-\u009f/\\:<>"|?*]/.test(id) && !/^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])(?:[. ]|$)/i.test(id)
    : /^[A-Za-z0-9_-]{1,80}$/.test(id) && id !== '_unbound';
}

function sanitizeCopyId(raw: string, nativeFileNames: boolean): string {
  const trimmed = raw.trim();
  if (validMemoryId(trimmed, nativeFileNames)) return trimmed;
  const slug = trimmed.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  if (slug && slug !== '_unbound') return slug;
  return 'copied_memory';
}

const knownTypes = ['user', 'feedback', 'project', 'reference'];

// Memory directories are native files and can be expensive to enumerate. Keep
// the last aggregate briefly so switching between tools/views shows the saved
// index immediately while an explicit refresh still revalidates the disk.
const MEMORY_CACHE_TTL = 30_000;
const aggregateCache = new BoundedCache<string, MemoryAggregate>(12, MEMORY_CACHE_TTL);

export const MEMORIES_CHANGED = 'cliora:memories-changed';

export function invalidateMemoryCache(toolId?: string) {
  if (toolId) aggregateCache.delete(`local:${toolId}`);
  else aggregateCache.clear();
}

export function notifyMemoriesChanged(toolId?: string) {
  invalidateMemoryCache(toolId);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(MEMORIES_CHANGED, { detail: { toolId } }));
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener(MEMORIES_CHANGED, (event: Event) => {
    const detail = (event as CustomEvent<{ toolId?: string }>).detail;
    invalidateMemoryCache(detail?.toolId);
  });
}

/** One store behind the aggregate. */
function storeKey(target: MemoryTarget): string {
  return JSON.stringify([target.toolId, target.scope, target.projectPath ?? null, target.contextId ?? null, target.storeDirectory ?? null]);
}

function samePath(left: string, right: string): boolean {
  const normal = (value: string) => displayPath(value).replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
  return normal(left) === normal(right);
}

/** Memory types keep distinct tones so the list scans by kind. */
/** Beside an open document the list is narrow: the number of sources gives its room to the type filter. */
function countAll(text: string, narrow: boolean) {
  const at = text.indexOf(' · ');
  return narrow && at > 0 ? <>{text.slice(0, at)}<span hidden>{text.slice(at)}</span></> : text;
}

export function MemoryWorkspace({ toolId, toolName, memory, active, suggestedProjectPath, projects = [], remoteTargetId = null, onDirtyChange, focus = null, onOpenMemory }: {
  toolId: string;
  toolName?: string;
  memory: MemoryManagement;
  active: boolean;
  suggestedProjectPath: string | null;
  projects?: MemoryProject[];
  remoteTargetId?: string | null;
  onDirtyChange?: (dirty: boolean) => void;
  /** An entry another flow just stored: it is selected once the list has it. */
  focus?: { memory: SavedMemory; token: number } | null;
  /** Opens an entry of any CLI, used after a copy. */
  onOpenMemory?: (memory: SavedMemory) => void;
}) {
  const { t, i18n } = useTranslation();
  const isEnglish = (i18n.language || '').toLowerCase().startsWith('en');
  const remoteReads = useRemoteReads(remoteTargetId, toolId, active);
  const native = remoteReads.native;
  const feedback = useFeedback();
  const tool = toolName || toolId;
  const mounted = useRef(true);
  const storeSwitchId = useId();
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const [externalConflict, setExternalConflict] = useState<{ title: string; currentContent: string; nextContent: string; resolve: (accepted: boolean) => void } | null>(null);
  const [aggregate, setAggregate] = useState<MemoryAggregate | null>(null);
  const aggregateRef = useRef(aggregate); aggregateRef.current = aggregate;
  const [docs, setDocs] = useState<Record<string, Doc | null>>({});
  const [docErrors, setDocErrors] = useState<Record<string, string>>({});
  const [listFailure, setListFailure] = useState<Failure | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [opened, setOpened] = useState<OpenEntry | null>(null);
  const openedRef = useRef(opened); openedRef.current = opened;
  const [reading, setReading] = useState(false);
  const [mode, setMode] = useState<'read' | 'edit'>('read');
  const [draft, setDraft] = useState('');
  const [missingDraft, setMissingDraft] = useState(false);
  const [compose, setCompose] = useState<Compose | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [agentError, setAgentError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  const [kind, setKind] = useState('all');
  const [viewMode, setViewMode] = useState<'single' | 'all'>('single');
  const [cliFilter, setCliFilter] = useState('all');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'project'>('all');
  const [catalogAdapters, setCatalogAdapters] = useState<AdapterDescriptor[]>([]);
  const [copyDraft, setCopyDraft] = useState<CopyDraft | null>(null);
  const [copyTargetAggregate, setCopyTargetAggregate] = useState<MemoryAggregate | null>(null);
  const [copyLoadingTarget, setCopyLoadingTarget] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const copyRunning = useRef(false);
  const [copyError, setCopyError] = useState('');
  const remoteDocuments = useRef<Record<string, MemoryDocument>>({});
  const remoteStoreKeyRef = useRef('');
  remoteReads.bindWriteDraft(compose ? 'compose' : opened && mode === 'edit' ? opened.key : null);

  useEffect(() => {
    if (!active || remoteTargetId) return;
    let live = true;
    void native.listCliAdapters().then((catalog) => {
      if (!live || !catalog) return;
      const managedSet = new Set(catalog.managedIds);
      const relevant = catalog.registered.filter((item) => managedSet.has(item.id) || item.id === toolId);
      setCatalogAdapters(relevant);
    }).catch(() => {});
    return () => { live = false; };
  }, [active, remoteTargetId, toolId, native]);

  const memoryAdapters = useMemo(
    () => catalogAdapters.filter((item) => !!item.management?.memory),
    [catalogAdapters],
  );
  const adapterById = useMemo(
    () => new Map(catalogAdapters.map((item) => [item.id, item])),
    [catalogAdapters],
  );
  const toolLabelOf = useCallback(
    (id: string) => adapterById.get(id)?.name ?? (id === toolId ? tool : id),
    [adapterById, toolId, tool],
  );
  const memoryCapabilityOf = useCallback(
    (id: string): MemoryManagement => adapterById.get(id)?.management?.memory ?? memory,
    [adapterById, memory],
  );
  const crossCliAvailable = !remoteTargetId && memoryAdapters.length > 1;
  const effectiveViewMode: 'single' | 'all' = crossCliAvailable ? viewMode : 'single';
  const can = (operation: MemoryOperation) => memory.operations.includes(operation);
  const limitation = (memory.limitation || '').trim();

  async function readRemoteMemoryStore(
    fresh = false,
    swr?: {
      onRevalidated?: (store: { aggregate: MemoryAggregate | null; documents: Record<string, MemoryDocument> }) => void;
      onRevalidateError?: (error: unknown) => void;
    },
  ) {
    if (!remoteTargetId) return { aggregate: null as MemoryAggregate | null, documents: {} as Record<string, MemoryDocument> };
    const parse = (raw: unknown) => {
      const value = (raw ?? {}) as { aggregate?: MemoryAggregate; documents?: Record<string, MemoryDocument> };
      return { aggregate: value.aggregate ?? null, documents: value.documents ?? {} };
    };
    const raw = await native.getRemoteResourceStore(remoteTargetId, toolId, 'memory', {
      fresh,
      swr: !fresh && !!swr,
      ...(swr?.onRevalidated ? { onRevalidated: value => swr.onRevalidated?.(parse(value)) } : {}),
      ...(swr?.onRevalidateError ? { onRevalidateError: swr.onRevalidateError } : {}),
    });
    return parse(raw);
  }
  async function currentRemoteMemoryStore() {
    const key = `${remoteReads.identity}:${toolId}`;
    if (remoteStoreKeyRef.current === key && aggregateRef.current) {
      return { aggregate: aggregateRef.current, documents: remoteDocuments.current };
    }
    return readRemoteMemoryStore(false);
  }
  async function writeRemoteMemoryStore(aggregate: MemoryAggregate, documents: Record<string, MemoryDocument>) {
    if (!remoteTargetId) return;
    await native.saveRemoteResourceStore(remoteTargetId, toolId, 'memory', { aggregate, documents });
    remoteStoreKeyRef.current = `${remoteReads.identity}:${toolId}`;
  }

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setPropertiesOpen(false); }, [selected]);

  const loadEpoch = useRef(0);
  const readEpoch = useRef(0);
  const docsRef = useRef<Record<string, Doc | null>>({});
  const docRevision = useRef<Record<string, number>>({});
  const publishDocs = useCallback((value: Record<string, Doc | null>) => { docsRef.current = value; setDocs(value); }, []);
  const cacheDocument = (key: string, id: string, text: string, fingerprint: string) => {
    setDocErrors(previous => { const next = { ...previous }; delete next[key]; return next; });
    docRevision.current[key] = (docRevision.current[key] ?? 0) + 1;
    publishDocs({ ...docsRef.current, [key]: documentCache(id, text, fingerprint) });
  };
  // Two bounded batches in flight; unchanged fingerprints retain parsed bodies.
  const loadDocs = useCallback(async (value: MemoryAggregate, epoch: number) => {
    if (remoteTargetId) {
      const next: Record<string, Doc | null> = {};
      for (const entry of value.entries) {
        const key = `${storeKey(entry.target)}:${entry.id}`;
        const document = remoteDocuments.current[key];
        if (document) next[key] = documentCache(entry.id, document.text, document.fingerprint);
        else if (entry.previewText !== undefined) next[key] = documentCache(entry.id, entry.previewText, entry.fingerprint);
      }
      publishDocs(next);
      setDocErrors({});
      return;
    }
    const next: Record<string, Doc | null> = {};
    const pending: MemoryStoreEntry[] = [];
    for (const entry of value.entries) {
      const key = `${storeKey(entry.target)}:${entry.id}`;
      const cached = docsRef.current[key];
      if (!entry.readError && cached?.fingerprint === entry.fingerprint) next[key] = cached;
      else if (!entry.readError && entry.previewText !== undefined) next[key] = documentCache(entry.id, entry.previewText, entry.fingerprint);
      else pending.push(entry);
    }
    publishDocs(next);
    setDocErrors(Object.fromEntries(value.entries.filter(entry => entry.readError).map(entry => [`${storeKey(entry.target)}:${entry.id}`, entry.readError!])));
    // Refresh the open document through the unrestricted single read. It must
    // not wait behind slow batches or retain stale text after a batch size limit.
    const focusedIndex = dirtyRef.current ? -1 : pending.findIndex(entry => `${storeKey(entry.target)}:${entry.id}` === openedRef.current?.key);
    const focused = focusedIndex >= 0 ? pending.splice(focusedIndex, 1)[0] : null;
    const refreshFocused = async () => {
      if (!focused) return;
      const key = `${storeKey(focused.target)}:${focused.id}`;
      const revision = docRevision.current[key] ?? 0;
      try {
        const document = await native.readMemory(focused.target, focused.id);
        if (!mounted.current || epoch !== loadEpoch.current || (docRevision.current[key] ?? 0) !== revision) return;
        publishDocs({ ...docsRef.current, [key]: documentCache(focused.id, document.text, document.fingerprint) });
        setDocErrors(previous => { const next = { ...previous }; delete next[key]; return next; });
      } catch (error) {
        if (!mounted.current || epoch !== loadEpoch.current || (docRevision.current[key] ?? 0) !== revision) return;
        publishDocs({ ...docsRef.current, [key]: null });
        setDocErrors(previous => ({ ...previous, [key]: formatFailure(error, t('common.memory.readFailed'), t('common.memory.retryNext')) }));
      }
    };
    let offset = 0;
    const worker = async () => {
      while (mounted.current && epoch === loadEpoch.current && offset < pending.length) {
        const batch = pending.slice(offset, offset += 32);
        const revisions = batch.map(entry => docRevision.current[`${storeKey(entry.target)}:${entry.id}`] ?? 0);
        const results = await readBatch(batch.map(entry => ({ target: entry.target, id: entry.id })), () => mounted.current && epoch === loadEpoch.current).catch(() => null);
        if (!mounted.current || epoch !== loadEpoch.current) return;
        const updated = { ...docsRef.current };
        const errors: Record<string, string> = {};
        const recovered: string[] = [];
        batch.forEach((entry, index) => {
          const key = `${storeKey(entry.target)}:${entry.id}`;
          if ((docRevision.current[key] ?? 0) !== revisions[index]) return;
          const document = results?.[index]?.document;
          if (!document) errors[key] = results?.[index]?.error || t('common.memory.readFailed');
          else recovered.push(key);
          updated[key] = document ? documentCache(entry.id, document.text, document.fingerprint) : null;
        });
        publishDocs(updated);
        setDocErrors(previous => { const next = { ...previous, ...errors }; for (const key of recovered) delete next[key]; return next; });
      }
    };
    await Promise.all([refreshFocused(), worker(), worker()]);
  }, [publishDocs, t, remoteTargetId, native]);

  const reload = useCallback(async (fresh = true): Promise<MemoryAggregate | null> => {
    if (fresh) remoteReads.rebaseWriteAction();
    const epoch = ++loadEpoch.current;
    ++readEpoch.current;
    setReading(false);
    setRefreshing(true);
    setAgentError(null);
    const applyLoaded = (value: MemoryAggregate, documents?: Record<string, MemoryDocument>) => {
      if (!mounted.current || epoch !== loadEpoch.current) return null;
      if (remoteTargetId && documents) {
        remoteDocuments.current = documents;
        remoteStoreKeyRef.current = `${remoteReads.identity}:${toolId}`;
      }
      // An externally deleted entry must not make an unsaved editor disappear.
      setMissingDraft(false);
      const editingKey = dirtyRef.current ? openedRef.current?.key : null;
      if (editingKey && !value.entries.some(entry => `${storeKey(entry.target)}:${entry.id}` === editingKey)) {
        const retained = aggregateRef.current?.entries.find(entry => `${storeKey(entry.target)}:${entry.id}` === editingKey);
        if (retained) { value = { ...value, entries: [...value.entries, retained] }; setMissingDraft(true); }
      }
      setAggregate(value);
      if (!remoteTargetId && value.toolId !== '__all__') aggregateCache.set(`local:${toolId}`, value);
      setListFailure(null);
      setAgentError(null);
      void loadDocs(value, epoch);
      return value;
    };
    try {
      const emptyRemote = (): MemoryAggregate => ({ toolId, entries: [], failedSources: [], stores: [], switchShared: false, nativeFileNames: false });
      const remote = remoteTargetId
        ? await readRemoteMemoryStore(fresh, {
          onRevalidated: store => {
            applyLoaded(store.aggregate ?? emptyRemote(), store.documents);
          },
          onRevalidateError: error => {
            if (!mounted.current || epoch !== loadEpoch.current) return;
            setAgentError(extractRemoteAgentFailure(error) ? error : null);
            setListFailure({ message: formatFailure(error, t('common.memory.listFailed'), t('common.memory.retryNext')), retry: async () => { await reload(true); } });
          },
        })
        : null;
      if (effectiveViewMode === 'all') {
        const targets = memoryAdapters.length ? memoryAdapters : [{ id: toolId, name: tool } as AdapterDescriptor];
        const settled = await mapSettled(targets, 3, async item => {
          if (!mounted.current || epoch !== loadEpoch.current) return null;
          const cached = !fresh && aggregateCache.get(`local:${item.id}`);
          if (cached) return cached;
          const agg = await native.listAllMemories(item.id);
          if (mounted.current && epoch === loadEpoch.current) aggregateCache.set(`local:${item.id}`, agg);
          return agg;
        });
        if (!mounted.current || epoch !== loadEpoch.current) return null;
        const entries: MemoryStoreEntry[] = [];
        const mergedStores: MemoryAggregate['stores'] = [];
        const failedSources: MemoryAggregate['failedSources'] = [];
        for (let idx = 0; idx < settled.length; idx += 1) {
          const res = settled[idx];
          const adapter = targets[idx];
          if (res.status === 'fulfilled') {
            if (!res.value) continue;
            entries.push(...res.value.entries);
            mergedStores.push(...res.value.stores);
            failedSources.push(...res.value.failedSources.map((fail) => ({
              label: `${adapter.name} · ${fail.label}`,
              reason: fail.reason,
            })));
          } else {
            failedSources.push({
              label: adapter.name,
              reason: formatFailure(res.reason, t('common.memory.listFailed'), ''),
            });
          }
        }
        const combined: MemoryAggregate = {
          toolId: '__all__',
          entries,
          stores: mergedStores,
          failedSources,
          switchShared: false,
          nativeFileNames: false,
        };
        return applyLoaded(combined);
      }
      const value = remoteTargetId
        ? (remote?.aggregate ?? emptyRemote())
        : await native.listAllMemories(toolId);
      return applyLoaded(value, remote?.documents);
    } catch (error) {
      if (!mounted.current || epoch !== loadEpoch.current) return null;
      setAgentError(extractRemoteAgentFailure(error) ? error : null);
      setListFailure({ message: formatFailure(error, t('common.memory.listFailed'), t('common.memory.retryNext')), retry: async () => { await reload(true); } });
      return null;
    } finally { if (mounted.current && epoch === loadEpoch.current) setRefreshing(false); }
  }, [toolId, tool, effectiveViewMode, memoryAdapters, t, loadDocs, remoteTargetId, remoteReads.identity, native]);

  useEffect(() => {
    ++loadEpoch.current; ++readEpoch.current; docRevision.current = {}; remoteStoreKeyRef.current = ''; remoteDocuments.current = {};
    setAggregate(null); publishDocs({}); setSelected(null); setOpened(null); setDraft(''); setMode('read');
    setCompose(null); setCopyDraft(null); setCopyTargetAggregate(null); setCopyError(''); setCopyBusy(false);
    setFailure(null); setListFailure(null); setAgentError(null); setBusy(false); setQuery(''); setSource('all'); setKind('all'); setCliFilter('all'); setScopeFilter('all'); setPicked([]);
    if (remoteTargetId) setViewMode('single');
  }, [toolId, remoteTargetId, remoteReads.identity, publishDocs]);
  useEffect(() => {
    if (!active) return;
    if (effectiveViewMode === 'single') {
      const cached = !remoteTargetId ? aggregateCache.get(`local:${toolId}`) : undefined;
      if (cached && cached.toolId === toolId) {
        const epoch = ++loadEpoch.current;
        setAggregate(cached);
        setListFailure(null);
        void loadDocs(cached, epoch);
        return;
      }
    }
    void reload(false);
  }, [active, toolId, effectiveViewMode, remoteTargetId, remoteReads.identity, loadDocs, reload]);
  useEffect(() => {
    if (!active || remoteTargetId) return;
    const onChanged = (event: Event) => {
      const changedToolId = (event as CustomEvent<{ toolId?: string }>).detail?.toolId;
      if (!changedToolId || effectiveViewMode === 'all' || changedToolId === toolId) {
        void reload(false);
      }
    };
    window.addEventListener(MEMORIES_CHANGED, onChanged);
    return () => window.removeEventListener(MEMORIES_CHANGED, onChanged);
  }, [active, remoteTargetId, effectiveViewMode, toolId, reload]);

  const report = useCallback((error: unknown, summary: string, retry: (() => Promise<void>) | null) => {
    if (extractRemoteAgentFailure(error)) setAgentError(error);
    setFailure({ message: formatFailure(error, summary, t('common.memory.retryNext')), retry });
  }, [t]);

  // ---------- Derived view ----------
  const stores = useMemo<Store[]>(() => {
    const summaries = aggregate?.stores ?? [];
    const map = new Map<string, Store>();
    const add = (label: string, directory: string, target: MemoryTarget, inUse: boolean, detail: string, entryCount: number) => {
      const key = storeKey(target);
      if (map.has(key)) return;
      const parts = storeLabelParts(displayPath(label));
      map.set(key, { key, label, name: parts.name, path: parts.path, directory, target, inUse, detail, entryCount });
    };
    for (const store of summaries) add(store.label, store.directory, store.target, store.inUse, store.detail, store.entryCount);
    const missing = new Map<string, { entry: MemoryStoreEntry; count: number }>();
    for (const entry of aggregate?.entries ?? []) {
      const key = storeKey(entry.target);
      if (map.has(key)) continue;
      const found = missing.get(key);
      if (found) found.count++;
      else missing.set(key, { entry, count: 1 });
    }
    for (const { entry, count } of missing.values()) {
      add(entry.sourceLabel, entry.target.storeDirectory ?? '', entry.target, entry.inUse, entry.detail, count);
    }
    return [...map.values()];
  }, [aggregate]);

  const rows = useMemo<Row[]>(() => (aggregate?.entries ?? []).map(entry => {
    const store = storeKey(entry.target);
    const key = `${store}:${entry.id}`;
    const doc = docs[key];
    const parsed = doc?.parsed ?? null;
    return { entry, key, store, parsed, pending: !(key in docs), modified: relativeTime(parsed?.modified ?? null, i18n.language) };
  }), [aggregate, docs, i18n.language]);
  const linkedRow = useMemo(() => memoryLinks(rows), [rows]);

  const types = useMemo(() => {
    const found = new Set(rows.map(row => row.parsed?.type).filter((value): value is string => !!value));
    return [...found].sort((left, right) => (knownTypes.indexOf(left) + 1 || 99) - (knownTypes.indexOf(right) + 1 || 99) || left.localeCompare(right));
  }, [rows]);

  const needle = query.trim().toLocaleLowerCase();
  const visible = useMemo(() => rows.filter(row => {
    if (effectiveViewMode === 'all' && cliFilter !== 'all' && row.entry.target.toolId !== cliFilter) return false;
    if (effectiveViewMode === 'all' && scopeFilter !== 'all' && row.entry.target.scope !== scopeFilter) return false;
    if (source !== 'all' && row.store !== source) return false;
    if (kind !== 'all' && row.parsed?.type !== kind) return false;
    if (!needle) return true;
    const cliText = effectiveViewMode === 'all' ? `\n${toolLabelOf(row.entry.target.toolId).toLocaleLowerCase()}` : '';
    return (docs[row.key]?.search ?? row.entry.id.toLocaleLowerCase()).includes(needle)
      || row.entry.sourceLabel.toLocaleLowerCase().includes(needle) || cliText.includes(needle);
  }), [rows, effectiveViewMode, cliFilter, scopeFilter, source, kind, needle, docs, toolLabelOf]);
  const ordered = useMemo(() => [...visible].sort((left, right) => (right.modified?.time ?? 0) - (left.modified?.time ?? 0) || (left.parsed?.title ?? left.entry.id).localeCompare(right.parsed?.title ?? right.entry.id)), [visible]);
  const filtering = !!needle || source !== 'all' || kind !== 'all' || (effectiveViewMode === 'all' && (cliFilter !== 'all' || scopeFilter !== 'all'));
  // Stores without entries stay valid write destinations but are not listed.
  const listedStores = useMemo(() => {
    const occupied = new Set(rows.map(row => row.store));
    return stores.filter(store => occupied.has(store.key));
  }, [stores, rows]);
  const total = rows.length;

  const current = rows.find(row => row.key === selected) ?? null;
  const currentToolId = current?.entry.target.toolId ?? toolId;
  const currentMemoryCap = memoryCapabilityOf(currentToolId);
  const currentCan = (operation: MemoryOperation) => currentMemoryCap.operations.includes(operation);
  const currentLimitation = (currentMemoryCap.limitation || '').trim();
  const currentStore = current ? stores.find(store => store.key === current.store) ?? null : null;
  // An open entry reads its draft, so switching to reading previews unsaved edits.
  const currentDoc = current ? (opened?.key === current.key ? { text: currentCan('edit') ? draft : opened.text, fingerprint: opened.fingerprint } : docs[current.key] ?? null) : null;
  const currentParsed = useMemo(() => current && currentDoc ? parseMemory(current.entry.id, currentDoc.text) : current?.parsed ?? null, [current?.entry.id, currentDoc?.text, current?.parsed]);
  const editing = mode === 'edit' && !!opened && opened.key === selected && currentCan('edit');
  const draftDirty = !!opened && opened.key === selected && currentCan('edit') && draft !== opened.text;
  remoteReads.bindWriteDraft(opened?.key ?? (compose ? 'new' : null));
  const dirty = draftDirty || (!!compose && (compose.id.trim() !== '' || compose.text !== compose.template));
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  useEffect(() => {
    if (!opened || dirty || busy) return;
    const fresh = docs[opened.key];
    if (fresh && fresh.fingerprint !== opened.fingerprint) {
      setOpened({ ...opened, text: fresh.text, fingerprint: fresh.fingerprint });
      setDraft(fresh.text);
    }
  }, [docs, opened, dirty, busy]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const switchGroups = effectiveViewMode === 'single' ? (aggregate?.switchGroups ?? []) : [];
  const shared = effectiveViewMode === 'single' && (!!aggregate?.switchShared || switchGroups.length > 0);
  const masterStore = effectiveViewMode === 'single' ? (stores[0] ?? null) : null;
  const storeSwitches = effectiveViewMode === 'single' && can('master_switch') && !shared ? listedStores : [];
  // A group carrying a reason while it is off means the native backend is not
  // in the file family Cliora edits (for example a remote or SQLite store).
  // Creating or editing would only repeat that reason, so the write entry stays
  // absent until the native switch selects the managed family again.
  const writesOff = switchGroups.some(group => group.enabled === false && group.detail.trim() !== '');
  const canCreate = effectiveViewMode === 'single' && can('create') && !writesOff;
  // A disabled group with a reason is the adapter's status for a backend whose
  // data (remote bank, SQLite, decision files, unknown value) is not this
  // Markdown family. With nothing to list it becomes the panel's state instead
  // of the generic "no memory yet" copy.
  const backendStatus = writesOff
    ? switchGroups.find(group => group.enabled === false && group.detail.trim() !== '') ?? null
    : null;

  // ---------- Destinations for new entries ----------
  const destinations = useMemo<Destination[]>(() => {
    const list: Destination[] = stores.map(store => ({ value: `store:${store.key}`, label: store.name, detail: store.path || undefined, note: t('common.memory.entryCount', { count: store.entryCount }), target: store.target }));
    if (memory.scope.global && !stores.some(store => store.target.scope === 'global')) list.push({ value: 'global', label: t('common.memory.targetGlobal'), target: { toolId, scope: 'global', projectPath: null } });
    if (memory.scope.project) {
      const candidates = [suggestedProjectPath, ...projects.map(project => project.path), ...picked].filter((value): value is string => !!value);
      const seen: string[] = [];
      for (const path of candidates) {
        if (seen.some(item => samePath(item, path))) continue;
        seen.push(path);
        if (stores.some(store => samePath(store.label, path) || (store.target.projectPath && samePath(store.target.projectPath, path)))) continue;
        const name = projects.find(project => samePath(project.path, path))?.name ?? storeLabelParts(displayPath(path)).name;
        list.push({ value: `project:${path}`, label: t('common.memory.targetProject', { name }), detail: displayPath(path), note: t('common.memory.newStore'), target: { toolId, scope: 'project', projectPath: path } });
      }
    }
    return list;
  }, [stores, memory.scope.global, memory.scope.project, suggestedProjectPath, projects, picked, toolId, t]);

  function defaultDestination(): string {
    const preferred = source !== 'all' ? source : current?.store ?? null;
    if (preferred && destinations.some(item => item.value === `store:${preferred}`)) return `store:${preferred}`;
    if (suggestedProjectPath) {
      const match = destinations.find(item => item.target.projectPath && samePath(item.target.projectPath, suggestedProjectPath))
        ?? destinations.find(item => item.value.startsWith('store:') && stores.find(store => `store:${store.key}` === item.value && samePath(store.label, suggestedProjectPath)));
      if (match) return match.value;
    }
    return destinations[0]?.value ?? '';
  }

  const [wanted, setWanted] = useState<SavedMemory | null>(null);
  const wantedRetried = useRef(false);
  const handledFocus = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !focus || handledFocus.current === focus.token) return;
    handledFocus.current = focus.token;
    clearFilters();
    setViewMode('single');
    wantedRetried.current = false;
    setWanted(focus.memory);
  }, [active, focus]);
  useEffect(() => {
    if (!active || !wanted || refreshing || busy || effectiveViewMode !== 'single' || ((!aggregate || aggregate.toolId === '__all__') && !listFailure)) return;
    const row = rows.find(({ entry }) => wanted.path ? samePath(entry.path, wanted.path)
      : entry.id === wanted.id && entry.target.scope === wanted.scope && (wanted.scope === 'global' || !!entry.target.projectPath && !!wanted.projectPath && samePath(entry.target.projectPath, wanted.projectPath)));
    if (row) {
      setWanted(null);
      void openRow(row);
      requestAnimationFrame(() => {
        const button = document.querySelector<HTMLElement>(`[data-key="${CSS.escape(row.key)}"]`);
        button?.scrollIntoView({ block: 'center' });
        button?.focus({ preventScroll: true });
      });
      return;
    }
    // The list on screen may be older than the entry: read it once more before saying it is gone.
    if (!wantedRetried.current) { wantedRetried.current = true; void reload(true); return; }
    setWanted(null);
    feedback.setError(t('library.memory.openMissing', { id: wanted.id }));
  }, [active, wanted, rows, refreshing, busy, effectiveViewMode, aggregate, listFailure]);

  // ---------- Actions ----------
  async function mayLeave(): Promise<boolean> {
    if (!dirtyRef.current) return true;
    return confirmAction(t('common.memory.abandonMessage'), () => mounted.current, { title: t('common.memory.abandonTitle'), confirmLabel: t('common.memory.abandonConfirm'), destructive: true });
  }

  async function openRow(row: Row, nextMode: 'read' | 'edit' = 'read') {
    const epoch = ++readEpoch.current;
    setSelected(row.key);
    setMode(nextMode);
    setCompose(null);
    setReading(true);
    try {
      const value = remoteTargetId
        ? remoteDocuments.current[row.key] ?? { id: row.entry.id, path: row.entry.path, text: row.entry.previewText ?? '', fingerprint: row.entry.fingerprint, enabled: row.entry.enabled, inUse: row.entry.inUse, detail: row.entry.detail }
        : await native.readMemory(row.entry.target, row.entry.id);
      if (!mounted.current || epoch !== readEpoch.current) return;
      setOpened({ key: row.key, target: row.entry.target, id: value.id, text: value.text, fingerprint: value.fingerprint });
      cacheDocument(row.key, row.entry.id, value.text, value.fingerprint);
      setDraft(value.text);
      setFailure(null);
    } catch (error) {
      if (!mounted.current || epoch !== readEpoch.current) return;
      setOpened(null);
      setMode('read');
      report(error, t('common.memory.readFailed'), () => openRow(row, nextMode));
    } finally { if (mounted.current && epoch === readEpoch.current) setReading(false); }
  }

  async function select(row: Row) {
    if (busy) return;
    if (row.key === selected && !compose && !docErrors[row.key]) return;
    if (!await mayLeave()) return;
    await openRow(row);
  }

  async function startEdit() {
    if (!current || busy) return;
    if (opened?.key === current.key) { setMode('edit'); return; }
    await openRow(current, 'edit');
  }

  async function stopEdit() {
    if (!await mayLeave()) return;
    if (missingDraft) {
      dirtyRef.current = false; setSelected(null); setOpened(null); setDraft(''); setMode('read');
      await reload(); return;
    }
    if (opened) setDraft(opened.text);
    setMode('read');
  }

  async function saveOpened(approvedText?: string) {
    const confirmExternal = approvedText !== undefined;
    if (!opened) return;
    const target = opened;
    const text = draft;
    setReading(false);
    setBusy(true);
    try {
      if (remoteTargetId) {
        const remote = await currentRemoteMemoryStore();
        const saved: MemoryDocument = { id: target.id, path: target.target.storeDirectory ? `${target.target.storeDirectory}/${target.id}` : target.id, text, fingerprint: `remote:${Date.now()}`, enabled: aggregate?.entries.find(item => storeKey(item.target) === storeKey(target.target) && item.id === target.id)?.enabled ?? true, inUse: true, detail: t('tools.memory.remoteSourceLabel') };
        const nextAggregate = remote.aggregate ?? aggregate ?? { toolId, entries: [], failedSources: [], stores: [], switchShared: false, nativeFileNames: false };
        const nextEntries = nextAggregate.entries.map(entry => entry.id === target.id && storeKey(entry.target) === storeKey(target.target) ? { ...entry, path: saved.path, fingerprint: saved.fingerprint, previewText: text, readError: undefined } : entry);
        const next = { ...nextAggregate, entries: nextEntries };
        const documents = { ...remote.documents, [target.key]: saved };
        remoteDocuments.current = documents;
        await writeRemoteMemoryStore(next, documents);
        if (!mounted.current) return;
        setOpened({ ...target, text, fingerprint: saved.fingerprint }); cacheDocument(target.key, saved.id, text, saved.fingerprint); setDraft(value => value === text ? text : value); setMode('read'); setFailure(null); await reload(); return;
      }
      let baseline = approvedText ?? target.text;
      let writeExternal = confirmExternal;
      if (!writeExternal) {
        const fresh = await native.readMemory(target.target, target.id);
        if (!mounted.current) return;
        if (fresh.fingerprint !== target.fingerprint) {
          setBusy(false);
          const accepted = await new Promise<boolean>((resolve) => {
            setExternalConflict({
              title: parseMemory(target.id, fresh.text).title || target.id,
              currentContent: fresh.text,
              nextContent: text,
              resolve: (ok) => { setExternalConflict(null); resolve(ok && mounted.current); },
            });
          });
          if (!accepted) return;
          baseline = fresh.text;
          writeExternal = true;
          setBusy(true);
        }
      }
      ++loadEpoch.current; ++readEpoch.current;
      const saved = await native.saveMemory({ target: target.target, id: target.id, text, baseline, expectedExists: true, confirmExternal: writeExternal });
      if (!mounted.current) return;
      setOpened({ ...target, id: saved.id, text: saved.text, fingerprint: saved.fingerprint });
      cacheDocument(target.key, saved.id, saved.text, saved.fingerprint);
      setDraft(value => value === text ? saved.text : value);
      setMode('read');
      setFailure(null);
      feedback.setNotice(t('common.memory.savedNotice', { title: parseMemory(target.id, saved.text).title }));
      await reload();
    } catch (error) {
      if (!mounted.current) return;
      if (!confirmExternal && isExternalChange(error)) {
        setBusy(false);
        const latest = await native.readMemory(target.target, target.id).catch(() => null);
        if (!latest) {
          if (mounted.current) report(error, t('common.memory.readFailed'), null);
          return;
        }
        const latestDisk = latest.text;
        if (!mounted.current) return;
        const accepted = await new Promise<boolean>((resolve) => {
          setExternalConflict({
            title: parseMemory(target.id, latestDisk).title || target.id,
            currentContent: latestDisk,
            nextContent: text,
            resolve: (ok) => { setExternalConflict(null); resolve(ok && mounted.current); },
          });
        });
        if (!accepted) { await reload(); return; }
        await saveOpened(latestDisk);
        return;
      }
      await reload();
      report(error, t('common.memory.saveFailed'), () => saveOpened());
    } finally { if (mounted.current) setBusy(false); }
  }

  async function startCompose() {
    if (!await mayLeave()) return;
    const template = rows.some(row => row.parsed?.hasFrontmatter) ? createTemplate('') : '';
    readEpoch.current++;
    setSelected(null);
    setOpened(null);
    setMode('read');
    setFailure(null);
    setCompose({ destination: defaultDestination(), id: '', text: template, template });
  }

  async function cancelCompose() {
    if (!await mayLeave()) return;
    setCompose(null);
  }

  async function closeDocument() {
    if (compose) { await cancelCompose(); return; }
    if (!await mayLeave()) return;
    setSelected(null);
    setMode('read');
  }

  const idValid = (id: string) => validMemoryId(id, !!aggregate?.nativeFileNames);
  const idInvalid = t(aggregate?.nativeFileNames ? 'common.memory.nativeIdInvalid' : 'common.memory.idInvalid');

  async function createMemory(approvedText?: string) {
    const confirmExternal = approvedText !== undefined;
    if (!compose) return;
    const destination = destinations.find(item => item.value === compose.destination);
    const id = compose.id.trim();
    if (!destination) return;
    if (!idValid(id)) { setFailure({ message: idInvalid, retry: null }); return; }
    if (!confirmExternal && rows.some(row => row.entry.id === id && storeKey(row.entry.target) === storeKey(destination.target))) { setFailure({ message: t('common.memory.idTaken', { id }), retry: null }); return; }
    const text = compose.text;
    ++loadEpoch.current; ++readEpoch.current;
    setReading(false);
    setBusy(true);
    try {
      if (remoteTargetId) {
        const remote = await currentRemoteMemoryStore();
        const nextAggregate = remote.aggregate ?? aggregate ?? { toolId, entries: [], failedSources: [], stores: [], switchShared: false, nativeFileNames: false };
        const target = destination.target;
        const path = target.storeDirectory ? `${target.storeDirectory}/${id}` : `$HOME/.cliora/memory/${id}`;
        const fingerprint = `remote:${Date.now()}`;
        const entry: MemoryStoreEntry = { id, path, enabled: true, fingerprint, sourceLabel: path, target, inUse: true, detail: t('tools.memory.remoteSourceLabel'), previewText: text };
        const saved: MemoryDocument = { id, path, text, fingerprint, enabled: true, inUse: true, detail: t('tools.memory.remoteSourceLabel') };
        const next = { ...nextAggregate, entries: [...nextAggregate.entries, entry] };
        const key = `${storeKey(target)}:${id}`;
        const documents = { ...remote.documents, [key]: saved };
        remoteDocuments.current = documents;
        await writeRemoteMemoryStore(next, documents);
        if (!mounted.current) return;
        setCompose(null); setFailure(null); await reload(); return;
      }
      const saved = await native.saveMemory({ target: destination.target, id, text, baseline: approvedText ?? '', expectedExists: confirmExternal, confirmExternal });
      if (!mounted.current) return;
      setCompose(null);
      setFailure(null);
      feedback.setNotice(t('common.memory.createdNotice', { title: parseMemory(id, saved.text).title }));
      const value = await reload();
      if (!mounted.current) return;
      if (value) {
        const created = value.entries.find(entry => entry.id === saved.id && (samePath(entry.path, saved.path) || storeKey(entry.target) === storeKey(destination.target)));
        if (created) {
          const key = `${storeKey(created.target)}:${created.id}`;
          setSelected(key);
          setMode('read');
          setOpened({ key, target: created.target, id: saved.id, text: saved.text, fingerprint: saved.fingerprint });
          setDraft(saved.text);
          cacheDocument(key, saved.id, saved.text, saved.fingerprint);
        }
      } else await reload();
    } catch (error) {
      if (!mounted.current) return;
      if (!confirmExternal && isExternalChange(error)) {
        setBusy(false);
        const latest = await native.readMemory(destination.target, id).catch(() => null);
        if (!latest) {
          if (mounted.current) report(error, t('common.memory.readFailed'), null);
          return;
        }
        const latestDisk = latest.text;
        if (!mounted.current) return;
        const accepted = await new Promise<boolean>((resolve) => {
          setExternalConflict({
            title: parseMemory(id, latestDisk || text).title || id,
            currentContent: latestDisk,
            nextContent: text,
            resolve: (ok) => { setExternalConflict(null); resolve(ok && mounted.current); },
          });
        });
        if (!accepted) { await reload(); return; }
        await createMemory(latestDisk);
        return;
      }
      await reload();
      report(error, t('common.memory.saveFailed'), () => createMemory());
    } finally { if (mounted.current) setBusy(false); }
  }

  async function remove(row: Row, baseline: string) {
    remoteReads.beginWriteAction();
    ++loadEpoch.current; ++readEpoch.current;
    setReading(false);
    setBusy(true);
    try {
      if (remoteTargetId) {
        const remote = await currentRemoteMemoryStore();
        const nextAggregate = remote.aggregate ?? aggregate ?? { toolId, entries: [], failedSources: [], stores: [], switchShared: false, nativeFileNames: false };
        const next = { ...nextAggregate, entries: nextAggregate.entries.filter(entry => !(entry.id === row.entry.id && storeKey(entry.target) === storeKey(row.entry.target))) };
        const documents = { ...remote.documents }; delete documents[row.key];
        remoteDocuments.current = documents;
        await writeRemoteMemoryStore(next, documents);
        if (!mounted.current) return;
        setFailure(null); await reload(); return;
      }
      await native.deleteMemory({ target: row.entry.target, id: row.entry.id, baseline });
      if (!mounted.current) return;
      if (selected === row.key) {
        const index = ordered.findIndex(item => item.key === row.key);
        const next = ordered[index + 1] ?? ordered[index - 1] ?? null;
        setSelected(next?.key ?? null);
        setOpened(null);
        setDraft('');
        setMode('read');
        if (next) void openRow(next);
      }
      setFailure(null);
      feedback.setNotice(t('common.memory.deletedNotice', { title: row.parsed?.title ?? row.entry.id }));
      await reload();
    } catch (error) {
      if (!mounted.current) return;
      await reload();
      report(error, t('common.memory.deleteFailed'), () => remove(row, baseline));
    } finally { if (mounted.current) setBusy(false); }
  }

  async function confirmRemove(row: Row) {
    const labelWithId = isEnglish ? `${row.parsed?.title} (${row.entry.id})` : `${row.parsed?.title}（${row.entry.id}）`;
    const accepted = await confirmAction(t('common.memory.deleteMessage', { id: row.parsed?.title && row.parsed.title !== row.entry.id ? labelWithId : row.entry.id }), () => mounted.current, {
      title: t('common.memory.deleteTitle'),
      confirmLabel: t('common.memory.deleteConfirm'),
      destructive: true,
    });
    if (!accepted || !mounted.current) return;
    let baseline = opened?.key === row.key ? opened.text : '';
    if (!baseline) {
      setBusy(true);
      try {
        const fresh = remoteTargetId
          ? remoteDocuments.current[row.key] ?? { id: row.entry.id, path: row.entry.path, text: row.entry.previewText ?? '', fingerprint: row.entry.fingerprint, enabled: row.entry.enabled, inUse: row.entry.inUse, detail: row.entry.detail }
          : await native.readMemory(row.entry.target, row.entry.id);
        if (!mounted.current) return;
        baseline = fresh.text;
      } catch (error) {
        if (!mounted.current) return;
        report(error, t('common.memory.readFailed'), () => confirmRemove(row));
        return;
      } finally { if (mounted.current) setBusy(false); }
    }
    await remove(row, baseline);
  }

  async function setEnabled(enabled: boolean, target: MemoryTarget, id?: string) {
    remoteReads.beginWriteAction();
    ++loadEpoch.current; ++readEpoch.current;
    setReading(false);
    setBusy(true);
    try {
      if (remoteTargetId) {
        const remote = await currentRemoteMemoryStore();
        const nextAggregate = remote.aggregate ?? aggregate ?? { toolId, entries: [], failedSources: [], stores: [], switchShared: false, nativeFileNames: false };
        const next = { ...nextAggregate, entries: nextAggregate.entries.map(entry => !id || (entry.id === id && storeKey(entry.target) === storeKey(target)) ? { ...entry, enabled } : entry) };
        const documents = { ...remote.documents }; Object.values(documents).forEach(document => { if (!id || document.id === id) document.enabled = enabled; });
        remoteDocuments.current = documents;
        await writeRemoteMemoryStore(next, documents); if (!mounted.current) return; setFailure(null); await reload(); return;
      }
      await native.setMemoryEnabled({ target, id: id ?? null, enabled });
      if (!mounted.current) return;
      setFailure(null);
      await reload();
    } catch (error) {
      if (!mounted.current) return;
      await reload();
      report(error, t('common.memory.saveFailed'), () => setEnabled(enabled, target, id));
    } finally { if (mounted.current) setBusy(false); }
  }

  async function setGroupEnabled(groupId: string, enabled: boolean) {
    remoteReads.beginWriteAction();
    ++loadEpoch.current; ++readEpoch.current;
    setBusy(true);
    try {
      if (remoteTargetId) {
        const remote = await currentRemoteMemoryStore();
        const nextAggregate = remote.aggregate ?? aggregate ?? { toolId, entries: [], failedSources: [], stores: [], switchShared: false, nativeFileNames: false };
        const next = { ...nextAggregate, switchGroups: (nextAggregate.switchGroups ?? []).map(group => group.id === groupId ? { ...group, enabled } : group) };
        await writeRemoteMemoryStore(next, remote.documents); if (!mounted.current) return; setFailure(null); await reload(); return;
      }
      await native.setMemorySwitchGroup(toolId, groupId, enabled);
      if (!mounted.current) return;
      setFailure(null);
      await reload();
    } catch (error) {
      if (mounted.current) { await reload(); report(error, t('common.memory.saveFailed'), () => setGroupEnabled(groupId, enabled)); }
    } finally { if (mounted.current) setBusy(false); }
  }

  async function copyPath(path: string) {
    const ok = await writeClipboard(displayPath(path));
    if (!mounted.current) return;
    feedback.setNotice(ok ? t('common.memory.pathCopied') : t('common.memory.copyFailed'));
  }

  async function chooseFolder() {
    try {
      const value = await pickFolder({ directory: true, multiple: false, title: t('common.memory.pickFolder') });
      if (typeof value !== 'string' || !mounted.current) return;
      setPicked(previous => previous.some(item => samePath(item, value)) ? previous : [...previous, value]);
      setCompose(previous => previous ? { ...previous, destination: `project:${value}` } : previous);
    } catch (error) {
      if (mounted.current) report(error, t('common.memory.pickFailed'), null);
    }
  }

  function onEditorKey(event: KeyboardEvent<HTMLElement>) {
    if (withMod(event) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (event.repeat || busy) return;
      if (compose) void createMemory();
      else if (editing && dirty) void saveOpened();
    }
  }

  function clearFilters() { setQuery(''); setSource('all'); setKind('all'); setCliFilter('all'); setScopeFilter('all'); }

  // ---------- Copy to another CLI (R9) ----------
  const copyWritableTargets = useMemo(() => {
    const sourceId = copyDraft?.source.target.toolId ?? currentToolId;
    return catalogAdapters.filter((item) => item.id !== sourceId && item.management?.memory?.operations.includes('create'));
  }, [catalogAdapters, copyDraft?.source.target.toolId, currentToolId]);

  const copyExcludedTargets = useMemo(() => {
    const sourceId = copyDraft?.source.target.toolId ?? currentToolId;
    return catalogAdapters
      .filter((item) => item.id !== sourceId && !item.management?.memory?.operations.includes('create'))
      .map((item) => {
        const reason = item.management?.memory
          ? (item.management.memory.limitation?.trim() || t('library.memory.copyReadOnlyFallback'))
          : (item.management?.memoryReason?.trim() || t('library.memory.copyUnsupportedFallback'));
        return isEnglish ? `${item.name} (${reason})` : `${item.name}（${reason}）`;
      });
  }, [catalogAdapters, copyDraft?.source.target.toolId, currentToolId, isEnglish, t]);
  const copyExcludedList = copyExcludedTargets.join(isEnglish ? '; ' : '；');

  const copyTargetAdapter = copyDraft ? adapterById.get(copyDraft.targetToolId) ?? null : null;
  const copyTargetMemory = copyTargetAdapter?.management?.memory ?? null;
  const copyTargetNativeNames = !!copyTargetAggregate?.nativeFileNames;

  const copyDestinations = useMemo<Destination[]>(() => {
    if (!copyDraft || !copyTargetMemory) return [];
    const targetId = copyDraft.targetToolId;
    const list: Destination[] = [];
    const seenStoreKeys = new Set<string>();
    for (const store of copyTargetAggregate?.stores ?? []) {
      const key = storeKey(store.target);
      if (seenStoreKeys.has(key)) continue;
      seenStoreKeys.add(key);
      const parts = storeLabelParts(displayPath(store.label));
      list.push({
        value: `store:${key}`,
        label: parts.name,
        detail: parts.path || undefined,
        note: t('common.memory.entryCount', { count: store.entryCount }),
        target: store.target,
      });
    }
    if (copyTargetMemory.scope.global && !list.some((item) => item.target.scope === 'global')) {
      list.push({
        value: 'global',
        label: t('common.memory.targetGlobal'),
        target: { toolId: targetId, scope: 'global', projectPath: null },
      });
    }
    if (copyTargetMemory.scope.project) {
      const candidates = [suggestedProjectPath, ...projects.map((p) => p.path), ...copyDraft.picked].filter((v): v is string => !!v);
      const seenPaths: string[] = [];
      for (const path of candidates) {
        if (seenPaths.some((item) => samePath(item, path))) continue;
        seenPaths.push(path);
        if (list.some((item) => item.target.projectPath && samePath(item.target.projectPath, path))) continue;
        const name = projects.find((p) => samePath(p.path, path))?.name ?? storeLabelParts(displayPath(path)).name;
        list.push({
          value: `project:${path}`,
          label: t('common.memory.targetProject', { name }),
          detail: displayPath(path),
          note: t('common.memory.newStore'),
          target: { toolId: targetId, scope: 'project', projectPath: path },
        });
      }
    }
    return list;
  }, [copyDraft, copyTargetMemory, copyTargetAggregate, suggestedProjectPath, projects, t]);

  const copyTargetLoadEpoch = useRef(0);
  // Hiding the page keeps the draft: the panel comes back with it.
  useEffect(() => () => { ++copyTargetLoadEpoch.current; }, [toolId, remoteTargetId]);
  const loadCopyTargetAggregate = useCallback(async (targetToolId: string) => {
    const epoch = ++copyTargetLoadEpoch.current;
    setCopyLoadingTarget(true);
    setCopyTargetAggregate(null);
    setCopyError('');
    try {
      const agg = await native.listAllMemories(targetToolId);
      if (!mounted.current || epoch !== copyTargetLoadEpoch.current) return;
      setCopyTargetAggregate(agg);
      setCopyDraft(prev => prev && prev.targetToolId === targetToolId
        ? { ...prev, id: sanitizeCopyId(prev.id, !!agg.nativeFileNames) } : prev);
    } catch (error) {
      if (!mounted.current || epoch !== copyTargetLoadEpoch.current) return;
      setCopyError(formatFailure(error, t('common.memory.listFailed'), t('common.memory.retryNext')));
    } finally {
      if (mounted.current && epoch === copyTargetLoadEpoch.current) setCopyLoadingTarget(false);
    }
  }, [native, t]);

  useEffect(() => {
    if (!copyDraft || copyDestinations.length === 0) return;
    if (!copyDestinations.some((item) => item.value === copyDraft.destination)) {
      setCopyDraft((prev) => prev ? { ...prev, destination: copyDestinations[0].value, checked: null } : prev);
    }
  }, [copyDraft, copyDestinations]);

  async function openCopyDialog() {
    if (!current || remoteTargetId) return;
    const selection = readEpoch.current;
    let bodyText = currentDoc?.text ?? '';
    if (!currentDoc) {
      setBusy(true);
      try {
        const doc = await native.readMemory(current.entry.target, current.entry.id);
        if (!mounted.current || readEpoch.current !== selection) return;
        bodyText = doc.text;
        cacheDocument(current.key, current.entry.id, doc.text, doc.fingerprint);
      } catch (error) {
        if (mounted.current) report(error, t('common.memory.readFailed'), () => openCopyDialog());
        return;
      } finally {
        if (mounted.current) setBusy(false);
      }
    }
    const candidates = catalogAdapters.filter((item) => item.id !== current.entry.target.toolId && item.management?.memory?.operations.includes('create'));
    const firstTarget = candidates[0]?.id ?? '';
    setCopyError('');
    setCopyDraft({
      sourceTitle: currentParsed?.title ?? current.entry.id,
      source: { target: current.entry.target, id: current.entry.id },
      text: bodyText,
      targetToolId: firstTarget,
      destination: '',
      id: current.entry.id,
      picked: [],
      touched: false,
      checked: null,
      saved: null,
    });
    if (firstTarget) {
      void loadCopyTargetAggregate(firstTarget);
    }
  }

  async function chooseCopyFolder() {
    try {
      const value = await pickFolder({ directory: true, multiple: false, title: t('common.memory.pickFolder') });
      if (typeof value !== 'string' || !mounted.current) return;
      setCopyDraft((prev) => prev ? {
        ...prev,
        picked: prev.picked.some((item) => samePath(item, value)) ? prev.picked : [...prev.picked, value],
        destination: `project:${value}`,
        touched: true,
        checked: null,
      } : prev);
    } catch (error) {
      if (mounted.current) setCopyError(formatFailure(error, t('common.memory.pickFailed'), ''));
    }
  }

  const copyIdValue = copyDraft?.id.trim() ?? '';
  const copyIdError = copyDraft && copyIdValue && !validMemoryId(copyIdValue, copyTargetNativeNames)
    ? t(copyTargetNativeNames ? 'common.memory.nativeIdInvalid' : 'common.memory.idInvalid')
    : '';
  const copySelectedDestination = copyDraft ? copyDestinations.find((item) => item.value === copyDraft.destination) ?? null : null;

  const copyFile = (() => {
    if (!copyDraft || !copySelectedDestination) return null;
    if (copyDraft.checked?.conflict?.path) return { path: copyDraft.checked.conflict.path, exact: true };
    const key = storeKey(copySelectedDestination.target);
    const directory = copyTargetAggregate?.stores.find(store => storeKey(store.target) === key)?.directory ?? '';
    const found = memoryFilePath((copyTargetAggregate?.entries ?? []).filter(entry => storeKey(entry.target) === key), directory, copyIdValue);
    return found.path ? found : null;
  })();
  const copyReady = !!copyTargetAggregate && copyTargetAggregate.toolId === copyDraft?.targetToolId && !!copySelectedDestination && !!copyIdValue && !copyIdError;

  /** Runs one step of the copy while its target is still the one on screen. */
  async function copyAction(run: (valid: () => boolean) => Promise<void>) {
    if (!copyDraft || !copyReady || copyRunning.current) return;
    const epoch = copyTargetLoadEpoch.current;
    const valid = () => mounted.current && epoch === copyTargetLoadEpoch.current;
    copyRunning.current = true;
    setCopyBusy(true);
    setCopyError('');
    try { await run(valid); }
    catch (error) { if (valid()) setCopyError(formatFailure(error, t('library.memory.copyFailed'), t('common.memory.retryNext'))); }
    finally { copyRunning.current = false; if (mounted.current) setCopyBusy(false); }
  }
  function previewCopy() {
    return copyAction(async valid => {
      const conflict = await inspectMemory(copySelectedDestination!.target, copyIdValue);
      if (valid()) setCopyDraft(prev => prev && { ...prev, checked: { conflict, again: false } });
    });
  }
  /** Writes what the preview showed. A target that changed since comes back as a new comparison. */
  function writeCopy() {
    const draft = copyDraft;
    if (!draft?.checked) return;
    const { target } = copySelectedDestination!;
    return copyAction(async valid => {
      const result = await writeMemoryDraft(target, copyIdValue, draft.text, draft.checked!.conflict, valid, draft.source);
      if (result && !result.conflict) notifyMemoriesChanged(draft.targetToolId);
      if (!result || !valid()) return;
      if (result.conflict) { setCopyDraft(prev => prev && { ...prev, checked: { conflict: result.conflict, again: true } }); return; }
      const saved: SavedMemory = { kind: 'memory', toolId: draft.targetToolId, scope: target.scope, projectPath: target.projectPath ?? null, id: result.saved?.id ?? copyIdValue, path: result.saved?.path ?? null };
      setCopyDraft(prev => prev && { ...prev, saved });
    });
  }
  function closeCopy() { setCopyDraft(null); setCopyTargetAggregate(null); setCopyError(''); }
  const copyConflict = copyDraft?.checked?.conflict ?? null;
  const copyStep: FlowStep = !copyDraft || !copyDraft.checked ? 'source' : copyDraft.saved ? 'result' : copyBusy || copyConflict ? 'confirm' : 'preview';

  // ---------- Render ----------
  const typeLabel = (value: string) => knownTypes.includes(value) ? t(`common.memory.type.${value}`) : value;
  const scopeOf = (entry: MemoryStoreEntry, store: Store | null) => {
    const title = store?.path || store?.label || entry.sourceLabel;
    if (entry.target.scope === 'global') return { text: t('common.memory.scopeUser'), title };
    const marker = ' · ';
    const short = !store ? ''
      : store.path ? store.name
      : store.name.includes(marker) ? store.name.split(marker).slice(1).join(marker)
      : store.name && store.name !== t('common.memory.scopeProject') ? store.name
      : '';
    return { text: short ? t('common.memory.scopeProjectNamed', { name: short }) : t('common.memory.scopeProject'), title };
  };
  const sourceOptions = [{ value: 'all', label: t('common.memory.sourceAll'), note: String(total) }, ...listedStores.map(store => ({ value: store.key, label: store.name, detail: store.path || undefined, note: String(store.entryCount) }))];
  const composeDestination = compose ? destinations.find(item => item.value === compose.destination) ?? null : null;
  const composeIdError = compose && compose.id.trim() && !idValid(compose.id.trim()) ? idInvalid : '';

  const master = can('master_switch') && shared && switchGroups.length === 0 ? masterStore : null;
  const anyOff = stores.some(store => !store.inUse);
  const offWithoutSwitch = anyOff && !can('master_switch');

  const offDetail = ((detail: string) => detail && detail !== t('common.memory.notInUse') ? detail : t('common.memory.notInUseHint'))((master ? master.detail : stores.find(store => !store.inUse)?.detail) ?? '');
  const storeSwitchRow = (store: Store, index: number) => {
    const sample = rows.find(row => row.store === store.key);
    const scope = sample ? scopeOf(sample.entry, store) : { text: store.name, title: store.path || store.label };
    // The switch itself shows whether the store is in use; an "off" badge beside it would
    // only repeat that. The native reason stays on the row (hover) and describes the switch,
    // so keyboard and screen-reader users reach it too.
    const off = !store.inUse && !master && !switchGroups.some(item => item.scope === store.target.scope && item.enabled === null);
    const reason = off ? store.detail || t('common.memory.notInUse') : '';
    const reasonId = `${storeSwitchId}-reason-${index}`;
    const switchTitle = t('common.memory.masterFor', { source: store.label });
    return <div key={store.key} className={styles.storeSwitch} data-state={off ? 'off' : undefined} title={reason || undefined}>
      <span className={styles.storeSwitchName} title={scope.title}><Icon name={store.target.scope === 'global' ? 'globe' : 'folder'} size={13} /><span>{scope.text}</span></span>
      <Switch checked={store.inUse} aria-checked={store.inUse} aria-label={switchTitle} aria-describedby={reason ? reasonId : undefined} title={reason ? `${switchTitle}\n${reason}` : switchTitle} disabled={busy} onChange={value => void setEnabled(value, store.target)} />
      {reason && <span id={reasonId} className="sr-only">{reason}</span>}
    </div>;
  };
  const listStop = ordered.find(row => row.key === selected) ?? ordered[0];
  const entryButton = (row: Row) => {
    const title = row.parsed?.title ?? row.entry.id;
    const summary = row.parsed ? memoryPreview(row.parsed, needle, row.entry.id, row.entry.sourceLabel) : '';
    const scope = scopeOf(row.entry, stores.find(item => item.key === row.store) ?? null);
    return <button key={row.key} type="button" tabIndex={row === listStop ? 0 : -1} data-key={row.key} data-entry-id={row.entry.id} disabled={busy} aria-current={selected === row.key || undefined} className={`${doc.row} ${styles.row}`} data-disabled={!row.entry.enabled || undefined} onClick={() => void select(row)}>
      <span className={doc.rowTitle}>
        <strong title={title}><MatchedText text={title} query={query} /></strong>
      </span>
      {row.modified && <time className={styles.rowTime} dateTime={row.parsed?.modified ?? undefined} title={row.modified.absolute}>{row.modified.text}</time>}
      <span className={`${doc.rowMeta} ${styles.rowMeta}`}>
        {effectiveViewMode === 'all' && <span className={styles.cliTag}>{toolLabelOf(row.entry.target.toolId)}</span>}
        {!row.entry.enabled && <span className={styles.rowType} data-type="off">{t('common.memory.disabledBadge')}</span>}
        {row.parsed?.type && <span className={styles.rowType} data-type={row.parsed.type}>{typeLabel(row.parsed.type)}</span>}
        {(!row.parsed?.type || typeLabel(row.parsed.type) !== scope.text) && <span className={styles.rowScope} data-scope={row.entry.target.scope} title={scope.title}>{scope.text}</span>}
        {docErrors[row.key]
          ? <span className={`${doc.rowSummary} ${styles.rowSummary}`} title={docErrors[row.key]}>{t('common.memory.entryReadFailed')}</span>
          : summary
            ? <span className={`${doc.rowSummary} ${styles.rowSummary}`} title={summary}><MatchedText text={summary} query={query} /></span>
            : row.pending && <span className={`${doc.rowSummaryPending} ${styles.rowSummary}`} aria-hidden="true" />}
      </span>
    </button>;
  };

  const footer = aggregate && (master || switchGroups.length > 0 || storeSwitches.length > 0 || offWithoutSwitch) ? <div className={styles.switchPanel}>
    {master && <span className={styles.autoToggle} data-state={master.inUse ? 'on' : 'off'} title={limitation || undefined}>
      <span className={styles.autoLabel}>{t('common.memory.autoTitle')}</span>
      <Switch checked={master.inUse} aria-checked={master.inUse} aria-label={t('common.memory.master')} title={t('common.memory.master')} disabled={busy} onChange={value => void setEnabled(value, master.target)} />
    </span>}
    {switchGroups.map(group => {
      const stateText = group.enabled === null ? t('common.memory.nativeDefault') : group.enabled ? t('common.memory.autoOnShort') : t('common.memory.autoOffShort');
      const detail = group.detail.trim() && group.detail !== t('common.memory.nativeDefault') && !(backendStatus && group.id === backendStatus.id) ? group.detail : '';
      return <div key={group.id} className={styles.scopeSwitch}>
        <strong>{t(group.scope === 'global' ? 'common.memory.userScopeSwitch' : 'common.memory.projectScopeSwitch')}</strong>
        <span>{stateText}</span>
        {detail && <span title={group.detail}>{detail}</span>}
        {can('master_switch') && <select aria-label={t(group.scope === 'global' ? 'common.memory.userScopeSwitch' : 'common.memory.projectScopeSwitch')} value={group.enabled === null ? 'default' : group.enabled ? 'on' : 'off'} disabled={busy} onChange={event => void setGroupEnabled(group.id, event.target.value === 'on')}>
          {group.enabled === null && <option value="default" disabled>{t('common.memory.nativeDefaultShort')}</option>}
          <option value="on">{t('common.memory.autoOnShort')}</option><option value="off">{t('common.memory.autoOffShort')}</option>
        </select>}
      </div>;
    })}
    {storeSwitches.map(storeSwitchRow)}
    {(master && !master.inUse || offWithoutSwitch) && <p className={styles.offNote} role="status" title={offDetail}><Icon name="eyeOff" size={14} />{t('common.memory.notInUse')}</p>}
  </div> : undefined;

  const propertiesPanel = current && propertiesOpen && <div className={doc.info} data-memory-path="">
    <p className={doc.pathLine}><span className={doc.mono}>{displayPath(current.entry.path)}</span><Button variant="ghost" size="sm" className={doc.ghostButton} onClick={() => void copyPath(current.entry.path)}><Icon name="copy" size={13} />{t('common.memory.copyPath')}</Button></p>
    {currentStore?.path && currentStore.path !== displayPath(current.entry.path) && <p>{currentStore.path}</p>}
    {currentParsed?.modified && <p className={styles.metaText} title={relativeTime(currentParsed.modified, i18n.language)?.absolute}><Icon name="clock" size={13} />{t('common.memory.modified', { time: relativeTime(currentParsed.modified, i18n.language)?.text ?? currentParsed.modified })}</p>}
    {currentParsed && currentParsed.properties.length > 0 && <dl className={doc.properties}>{currentParsed.properties.map(item => <div key={item.key}><dt>{item.key}</dt><dd>{item.value || '—'}</dd></div>)}</dl>}
  </div>;
  const currentScope = current ? scopeOf(current.entry, currentStore) : null;
  const currentModified = currentParsed?.modified ? relativeTime(currentParsed.modified, i18n.language) : null;

  const cliFilterOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.entry.target.toolId, (counts.get(row.entry.target.toolId) ?? 0) + 1);
    return [
      { value: 'all', label: t('library.memory.cliAll'), note: String(total) },
      ...memoryAdapters.map((adapter) => ({
        value: adapter.id,
        label: adapter.name,
        note: String(counts.get(adapter.id) ?? 0),
      })),
    ];
  }, [rows, total, memoryAdapters, t]);

  const scopeFilterOptions = useMemo(() => [
    { value: 'all', label: t('library.memory.scopeAll') },
    { value: 'global', label: t('library.memory.scopeGlobal') },
    { value: 'project', label: t('library.memory.scopeProject') },
  ], [t]);

  return <><DocumentWorkspace documentKey={compose ? 'new' : selected} label={t('tools.workspace.view.memory')} toolbarLabel={aggregate ? t('common.memory.toolbar') : undefined} onKeyDown={onEditorKey} backLabel={t('common.memory.back')} onBack={() => { void closeDocument(); }} closeLabel={t('tools.workspace.closeDocument')}
    heading={aggregate ? (effectiveViewMode === 'all' ? t('library.memory.allClisHeading') : t('tools.workspace.view.memory')) : undefined}
    count={aggregate && total > 0 ? filtering ? t('common.memory.countFiltered', { filtered: visible.length, total }) : countAll(t('common.memory.countAll', { count: total, stores: t('common.memory.sourceCount', { count: listedStores.length }) }), !!compose || !!selected) : undefined}
    actions={aggregate ? <>
      {crossCliAvailable && <Segmented
        size="sm"
        className={styles.viewSwitch}
        label={t('library.memory.viewSwitchAria')}
        value={effectiveViewMode}
        onChange={(next) => {
          void mayLeave().then((ok) => {
            if (!ok) return;
            setSelected(null); setOpened(null); setCompose(null); setMode('read');
            setSource('all'); setCliFilter('all'); setScopeFilter('all'); setKind('all');
            setViewMode(next);
          });
        }}
        options={[
          { value: 'single', label: tool },
          { value: 'all', label: t('library.memory.allClis') },
        ]}
      />}
      {effectiveViewMode === 'single' && (limitation && !master && (writesOff || (!can('edit') && !canCreate))
        ? <Badge title={limitation}><Icon name="lock" size={11} />{t('common.memory.readOnly')}</Badge>
        : limitation && !master && <Badge title={limitation}><Icon name="info" size={11} />{t('common.memory.noteTitle')}</Badge>)}
      <IconButton size="sm" className={doc.iconButton} aria-label={t('common.memory.refresh')} title={t('common.memory.refresh')} disabled={refreshing || busy} data-spinning={refreshing || undefined} onClick={() => void reload()} icon={<Icon name="refresh" size={15} />} />
      {canCreate && <IconButton variant="primary" size="sm" aria-label={t('common.memory.create')} disabled={busy || !aggregate || destinations.length === 0} title={destinations.length === 0 && aggregate ? t('common.memory.createUnavailable', { tool }) : t('common.memory.create')} onClick={() => void startCompose()} icon={<Icon name="plus" size={16} />} />}
    </> : undefined}
    search={aggregate && total > 0 ? <SearchField type="search" pageSearch title={searchShortcutHint()} label={t('common.memory.searchLabel')} placeholder={t('common.memory.searchPlaceholder')} value={query} onChange={setQuery} /> : undefined}
    filters={aggregate && total > 0 && (effectiveViewMode === 'all' || listedStores.length > 1 || types.length > 0) ? <>
      {effectiveViewMode === 'all' && <div className={styles.crossFilters}>
        <FilterSelect label={t('library.memory.cliFilter')} value={cliFilter} options={cliFilterOptions} triggerDetail={false} onChange={setCliFilter} />
        <FilterSelect label={t('library.memory.scopeFilter')} value={scopeFilter} options={scopeFilterOptions} triggerDetail={false} onChange={(value) => setScopeFilter(value as 'all' | 'global' | 'project')} />
      </div>}
      {listedStores.length > 1 && <FilterSelect className={styles.sourceSelect} label={t('common.memory.sourceFilter')} value={source} options={sourceOptions} triggerDetail={false} onChange={setSource} />}
      {types.length > 0 && <div className={styles.typeFilter} data-size="sm" role="group" aria-label={t('common.memory.typeFilter')}>
        {['all', ...types].map(value => <button key={value} type="button" aria-pressed={kind === value} data-active={kind === value || undefined} data-type={value} onClick={() => setKind(value)}>{value === 'all' ? t('common.memory.typeAll') : typeLabel(value)}</button>)}
      </div>}
    </> : undefined}
    listFooter={footer}
    listFooterLabel={t('common.memory.switches')}
    notices={<><RemoteReadStatus state={remoteReads} /><RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale} /><RemoteAgentRecovery error={agentError} onRetry={() => void reload(true)} />
      {missingDraft && <StatusBanner tone="warning">{t('common.memory.missingDraft')}</StatusBanner>}
      {Object.keys(docErrors).length > 0 && <StatusBanner tone="warning" action={<Button disabled={busy || refreshing} onClick={() => void reload()}>{t('common.memory.retryBodies')}</Button>}>{t('common.memory.partialBodies', { count: Object.keys(docErrors).length })} {Object.values(docErrors)[0]}</StatusBanner>}
      {listFailure && !agentError && aggregate && <StatusBanner tone="error" action={listFailure.retry ? <Button onClick={() => { const retry = listFailure.retry; setListFailure(null); void retry?.(); }}>{t('common.memory.retry')}</Button> : undefined}>{listFailure.message}</StatusBanner>}
      {failure && !agentError && <StatusBanner tone="error" onDismiss={() => setFailure(null)} action={failure.retry ? <Button onClick={() => { const retry = failure.retry; setFailure(null); void retry?.(); }}>{t('common.memory.retry')}</Button> : undefined}>{failure.message}</StatusBanner>}
      {aggregate && aggregate.failedSources.length > 0 && <div className={styles.sourceFailures}>{aggregate.failedSources.map(item => <p key={item.label} role="status"><Icon name="alert" size={14} />{t('common.memory.sourceFailed', { label: item.label, reason: item.reason })}</p>)}</div>}
      {aggregate && canCreate && destinations.length === 0 && <p className={styles.hint}><Icon name="info" size={14} />{t('common.memory.createUnavailable', { tool })}</p>}
    </>}
    list={!aggregate && listFailure
      ? agentError ? null : <EmptyState state="error" title={t('common.state.error')} detail={listFailure.message} action={listFailure.retry ? <Button onClick={() => { const retry = listFailure.retry; setListFailure(null); void retry?.(); }}>{t('common.memory.retry')}</Button> : undefined} />
      : !aggregate
      ? <div className={styles.loading} role="status" aria-label={t('common.memory.loading')}><span className="skeleton-block short" /><span className="skeleton-block" /><span className="skeleton-block tall" /></div>
      : aggregate && total === 0
        ? aggregate.failedSources.length
          ? <EmptyState state="error" title={t('common.state.error')} detail={t('common.memory.emptyFailed')} action={canCreate && destinations.length > 0 ? <Button variant="primary" disabled={busy} onClick={() => void startCompose()}><Icon name="plus" size={14} />{t('common.memory.create')}</Button> : undefined} />
          : backendStatus
            ? <EmptyState icon="lock" title={t('common.memory.noteTitle')} detail={backendStatus.detail} />
            : <EmptyState icon={null} title={t('common.memory.emptyTitle')} detail={t('common.memory.emptyAll')} action={canCreate && destinations.length > 0 ? <Button variant="primary" disabled={busy} onClick={() => void startCompose()}><Icon name="plus" size={14} />{t('common.memory.create')}</Button> : undefined} />
        : aggregate && filtering && visible.length === 0
          ? <div className={doc.noMatch}><Icon name="search" size={18} /><p>{needle ? t('common.memory.noMatch', { query: query.trim() }) : t('common.memory.noMatchFilter')}</p><Button onClick={clearFilters}>{t('common.memory.clearFilters')}</Button></div>
          : aggregate ? <nav className={doc.rows} aria-label={t('common.memory.listLabel')}>{ordered.map(entryButton)}</nav> : null}
    document={compose ? <form className={doc.doc} aria-label={t('common.memory.createTitle')} onSubmit={event => { event.preventDefault(); void createMemory(); }}>
      <DocumentHeader title={compose.id.trim() ? parseMemory(compose.id.trim(), compose.text).title : t('common.memory.untitled')} meta={composeDestination ? t('common.memory.writeLocation', { target: composeDestination.detail ?? composeDestination.label }) : undefined} />
      <div className={doc.form}>
        <div className={doc.field}>
          <span>{t('common.memory.destination')}</span>
          <FilterSelect label={t('common.memory.destination')} triggerDetail={false} value={compose.destination} options={destinations.map(item => ({ value: item.value, label: item.label, detail: item.detail, note: item.note }))} onChange={value => setCompose(previous => previous ? { ...previous, destination: value } : previous)} forceSearch={destinations.length > 6} onPickFolder={memory.scope.project ? () => void chooseFolder() : undefined} pickFolderLabel={t('common.memory.pickFolder')} />
        </div>
        <label className={doc.field}>
          <span>{t('common.memory.idLabel')}</span>
          <span className={styles.idInput} data-field-frame="" data-invalid={!!composeIdError || undefined}><input aria-label={t('common.memory.idLabel')} aria-invalid={!!composeIdError} value={compose.id} placeholder={t('common.memory.idPlaceholder')} spellCheck={false} autoFocus onChange={event => { const value = event.target.value; setCompose(previous => previous ? { ...previous, id: value } : previous); }} /><span aria-hidden="true">.md</span></span>
          <small className={doc.hint} data-tone={composeIdError ? 'error' : undefined}>{composeIdError || t(aggregate?.nativeFileNames ? 'common.memory.nativeIdHint' : 'common.memory.idHint')}</small>
        </label>
      </div>
      <div className={doc.editor}>
        <CodeEditor label={t('common.memory.textLabel')} format="markdown" value={compose.text} onChange={value => setCompose(previous => previous ? { ...previous, text: value } : previous)} placeholder={t('common.memory.textPlaceholder')} />
      </div>
      <DocumentFoot dirty={dirty} note={t('common.memory.saveShortcut', { mod: modLabel })}>
        <Button disabled={busy} onClick={() => void cancelCompose()}>{t('common.memory.cancel')}</Button>
        <Button variant="primary" type="submit" disabled={busy || !composeDestination || !compose.id.trim() || !!composeIdError}>{t('common.memory.save')}</Button>
      </DocumentFoot>
    </form> : current ? <article className={doc.doc} aria-label={currentParsed?.title ?? current.entry.id} aria-busy={reading || undefined}>
      <DocumentHeader
        title={currentParsed?.title ?? current.entry.id}
        badges={<>
          {effectiveViewMode === 'all' && <Badge>{toolLabelOf(current.entry.target.toolId)}</Badge>}
          {currentParsed?.type && <Badge data-type={currentParsed.type}>{typeLabel(currentParsed.type)}</Badge>}
          {!current.entry.enabled && !currentCan('item_enable') && <Badge data-type="off">{t('common.memory.disabledBadge')}</Badge>}
          {!currentCan('edit') && !currentLimitation && <Badge><Icon name="lock" size={11} />{t('common.memory.readOnly')}</Badge>}
        </>}
        tools={<>
          {!remoteTargetId && catalogAdapters.length > 1 && <Button size="sm" variant="ghost" data-memory-copy-cli="" disabled={busy || reading} icon={<Icon name="copy" size={13} />} onClick={() => void openCopyDialog()}>{t('library.memory.copyToCli')}</Button>}
          {currentCan('edit') && <ModeSwitch mode={editing ? 'edit' : 'read'} editable disabled={busy || (reading && !editing)} onChange={next => { if (next === 'edit') void startEdit(); else setMode('read'); }} />}
          {currentCan('item_enable') && <Toggle checked={current.entry.enabled} label={t('common.memory.enable', { id: current.entry.id })} text={t('common.memory.enabledLabel')} disabled={busy} onChange={value => void setEnabled(value, current.entry.target, current.entry.id)} />}
          <IconButton size="sm" className={doc.iconButton} aria-expanded={propertiesOpen} aria-label={t('common.memory.pathLayer')} title={t('common.memory.pathLayer')} onClick={() => setPropertiesOpen(value => !value)} icon={<Icon name="info" size={15} />} />
          {currentCan('delete') && <IconButton size="sm" className={doc.iconButton} data-tone="danger" aria-label={t('common.memory.delete', { id: current.entry.id })} title={t('common.memory.delete', { id: current.entry.id })} disabled={busy} onClick={() => void confirmRemove(current)} icon={<Icon name="trash" size={15} />} />}
        </>}
        meta={currentScope || currentModified ? <>
          {currentScope && <span className={styles.metaText} title={currentScope.title}><Icon name={current.entry.target.scope === 'global' ? 'globe' : 'folder'} size={12} />{currentScope.text}</span>}
          {currentModified && <span className={styles.metaText} title={currentModified.absolute}><Icon name="clock" size={12} />{t('common.memory.modified', { time: currentModified.text })}</span>}
        </> : undefined}
      />
      {propertiesPanel}
      {!currentCan('edit') && currentLimitation && <p className={doc.strip} data-tone="warn"><Icon name="lock" size={14} /><span>{t('tools.memory.readonlyNote', { reason: currentLimitation })}</span></p>}
      {editing
        ? <div className={doc.editor}><CodeEditor key={current.key} label={t('common.memory.textLabel')} format="markdown" value={draft} onChange={setDraft} readOnly={busy} documentId={current.key} /></div>
        : <div className={doc.body} role="region" aria-label={t('common.memory.textLabel')} tabIndex={0}>
          {currentParsed
            ? currentParsed.displayBody.trim()
              ? <div className={doc.readColumn}><Suspense fallback={<pre className={styles.raw}>{currentParsed.displayBody}</pre>}><MarkdownView text={currentParsed.displayBody} resolve={target => !!linkedRow(target, current.store)} onOpen={target => { const row = linkedRow(target, current.store); if (row) void select(row); }} /></Suspense></div>
              : <p className={doc.empty}>{t('common.memory.emptyBody')}</p>
            : reading || current.pending
              ? <div className={doc.pending} role="status" aria-label={t('common.memory.reading')}><span /><span /><span /></div>
              : <p className={doc.empty}>{t('common.memory.readFailed')}</p>}
        </div>}
      {currentCan('edit') && (editing || dirty) && <DocumentFoot dirty={dirty} note={t('common.memory.saveShortcut', { mod: modLabel })}>
        <Button disabled={busy} onClick={() => void stopEdit()}>{dirty ? t('common.memory.discard') : t('common.memory.done')}</Button>
        <Button variant="primary" disabled={busy || !dirty} onClick={() => void saveOpened()}>{t('common.memory.save')}</Button>
      </DocumentFoot>}
    </article> : null}
  />
  <GuideDialog wide open={!!externalConflict} title={t('common.memory.externalTitle')} hint={t('common.memory.externalMessage')} onClose={() => externalConflict?.resolve(false)}>
    {externalConflict && <div className={styles.conflictDialog}>
      <ConflictCompare
        title={externalConflict.title}
        currentContent={externalConflict.currentContent}
        nextContent={externalConflict.nextContent}
        format="markdown"
        actions={false}
        onUseNext={() => undefined}
        onKeepCurrent={() => undefined}
      />
      <div className="dialog-footer">
        <Button onClick={() => externalConflict.resolve(false)}>{t('common.dialog.cancel')}</Button>
        <span className="dialog-footer-gap" />
        <Button variant="primary" onClick={() => externalConflict.resolve(true)}>{t('common.memory.externalConfirm')}</Button>
      </div>
    </div>}
  </GuideDialog>
  <FlowPanel
    open={!!copyDraft}
    step={copyStep}
    busy={copyBusy}
    dirty={!!copyDraft?.touched && !copyDraft.saved}
    title={copyStep === 'result' ? t('library.memory.copyDoneTitle') : copyConflict ? t('library.memory.copyConflictTitle') : t('library.memory.copyDialogTitle')}
    hint={copyConflict && copyStep !== 'result' ? t('library.memory.copyConflictHint') : t('library.memory.copyDialogHint')}
    fallbackFocus={() => document.querySelector<HTMLElement>('[data-memory-copy-cli]:not(:disabled)') ?? document.querySelector<HTMLElement>('[data-entry-id][aria-current]')}
    onClose={closeCopy}
    footer={close => !copyDraft ? undefined : copyWritableTargets.length === 0 ? <Button onClick={closeCopy}>{t('common.dialog.close')}</Button>
      : copyStep === 'source' ? <>
        <Button disabled={copyBusy} onClick={close}>{t('common.dialog.cancel')}</Button>
        <FlowGap />
        <Button variant="primary" loading={copyBusy} disabled={copyLoadingTarget || !copyReady} onClick={() => void previewCopy()}>{t('library.memory.copyPreview')}</Button>
      </> : copyStep === 'result' ? <>
        <Button onClick={closeCopy}>{t('common.flow.done')}</Button>
        <FlowGap />
        {onOpenMemory && copyDraft.saved && <Button variant="primary" data-flow-open="" onClick={() => { const { saved } = copyDraft; closeCopy(); onOpenMemory(saved!); }}>{t('library.memory.copyOpen')}</Button>}
      </> : <>
        <Button disabled={copyBusy} onClick={() => { setCopyError(''); setCopyDraft(prev => prev && { ...prev, checked: null }); }}>{t('common.flow.back')}</Button>
        <FlowGap />
        <Button variant="primary" loading={copyBusy} onClick={() => void writeCopy()}>{copyBusy ? t('library.memory.copying') : t(copyConflict ? 'library.memory.copyConflictConfirm' : 'library.memory.copySubmit')}</Button>
      </>}
  >
    {copyDraft && <div className={styles.copyDialog} data-memory-copy-dialog="">
      {copyError && <StatusBanner tone="error" action={!copyTargetAggregate && !copyLoadingTarget ? <Button size="sm" onClick={() => void loadCopyTargetAggregate(copyDraft.targetToolId)}>{t('common.memory.retry')}</Button> : undefined}>{copyError}</StatusBanner>}
      {copyWritableTargets.length === 0 ? <p>{t('library.memory.copyNoTargets')}</p>
        : copyStep === 'result' && copyDraft.saved ? <StatusBanner tone="success">{t('library.memory.copiedNotice', { title: copyDraft.sourceTitle, tool: toolLabelOf(copyDraft.targetToolId) })}</StatusBanner>
        : copyStep === 'source' ? <>
          <div className={styles.copyField}>
            <span>{t('library.memory.copyTargetCli')}</span>
            <FilterSelect
              label={t('library.memory.copyTargetCli')}
              triggerDetail={false}
              value={copyDraft.targetToolId}
              options={copyWritableTargets.map((item) => ({ value: item.id, label: item.name }))}
              disabled={copyBusy}
              onChange={(nextTool) => {
                setCopyDraft((prev) => prev ? { ...prev, targetToolId: nextTool, destination: '', touched: true, checked: null } : prev);
                void loadCopyTargetAggregate(nextTool);
              }}
            />
          </div>
          <div className={styles.copyField}>
            <span>{t('library.memory.copyTargetStore')}</span>
            {copyLoadingTarget ? (
              <span className={styles.copyExcluded} role="status">{t('library.memory.loadingTargets')}</span>
            ) : (
              <FilterSelect
                label={t('library.memory.copyTargetStore')}
                triggerDetail={false}
                value={copyDraft.destination}
                options={copyDestinations.map((item) => ({ value: item.value, label: item.label, detail: item.detail, note: item.note }))}
                disabled={copyBusy || copyDestinations.length === 0}
                onChange={(value) => setCopyDraft((prev) => prev ? { ...prev, destination: value, touched: prev.touched || value !== prev.destination, checked: null } : prev)}
                onPickFolder={copyTargetMemory?.scope.project ? () => void chooseCopyFolder() : undefined}
                pickFolderLabel={t('common.memory.pickFolder')}
              />
            )}
          </div>
          <label className={styles.copyField}>
            <span>{t('library.memory.copyTargetId')}</span>
            <span className={styles.idInput} data-field-frame="" data-invalid={!!copyIdError || undefined}>
              <input
                aria-label={t('library.memory.copyTargetId')}
                aria-invalid={!!copyIdError}
                value={copyDraft.id}
                disabled={copyBusy}
                spellCheck={false}
                onChange={(event) => {
                  const val = event.currentTarget.value;
                  setCopyDraft((prev) => prev ? { ...prev, id: val, touched: true, checked: null } : prev);
                }}
              />
            </span>
            <small className={doc.hint} data-tone={copyIdError ? 'error' : undefined}>
              {copyIdError || t(copyTargetNativeNames ? 'common.memory.nativeIdHint' : 'common.memory.idHint')}
            </small>
          </label>
        </> : <WritePreview
          title={`${toolLabelOf(copyDraft.targetToolId)} · ${copyIdValue}`}
          current={copyConflict?.currentContent ?? null}
          next={copyDraft.text}
          changedAgain={copyDraft.checked?.again}
        />}
      {copyWritableTargets.length > 0 && <dl className={styles.copyFacts}>
        <div><dt>{t('library.memory.copySource')}</dt><dd>{toolLabelOf(copyDraft.source.target.toolId)} · {copyDraft.sourceTitle}</dd></div>
        {copyStep !== 'result' && copySelectedDestination && <div><dt>{t(copyFile && !copyFile.exact ? 'library.memory.copyDirectory' : 'library.memory.copyPath')}</dt><dd data-memory-copy-path="">{copyFile ? displayPath(copyFile.path) : t('library.memory.copyPathNew', { target: copySelectedDestination.detail ?? copySelectedDestination.label })}</dd></div>}
        {copyDraft.saved?.path && <div><dt>{t('library.memory.copyPath')}</dt><dd data-memory-copy-path="">{displayPath(copyDraft.saved.path)}</dd></div>}
      </dl>}
      {copyStep === 'source' && copyExcludedTargets.length > 0 && <p className={styles.copyExcluded}>{t('library.memory.copyUnavailableReason', { list: copyExcludedList })}</p>}
    </div>}
  </FlowPanel>
  </>;
}

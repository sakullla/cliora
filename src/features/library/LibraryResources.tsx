import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { removalContext, skillWriteState, useAccountLabels } from './resourceContexts';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickPath } from '@tauri-apps/plugin-dialog';
import { GuideDialog } from '../../components/GuideDialog';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { SearchField } from '../../components/SearchField';
import { Icon } from '../../components/Icon';
import { EmptyState } from '../../components/EmptyState';
import { ScopeMarks, samePath, scopeLabel } from './CliMarks';
import { confirmAction } from '../../lib/confirm';
import { CliTargetGrid } from './CliTargetGrid';
import { Badge, Button, InlineMeta, StatePanel } from '../../components/ui';
import { LibraryDetail, LibrarySplit, useLibraryCurrent } from './LibrarySplit';
import { RowMenu } from '../../components/RowMenu';
import { StatusBanner } from '../../components/StatusBanner';
import { extractRemoteAgentFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { useFeedback } from '../../lib/toast';
import { searchShortcutHint } from '../../lib/shortcut';
import type { Project } from '../../types/launch';
import type { AdapterDescriptor, Scope } from '../../types/native';
import type { NativeSkillEntry, SkillImportPreview, SkillInstallation, SkillPackage, SkillUpdateCheck } from '../../types/resources';
import type { LibrarySkillSpotlight } from './LibraryPage';
import { SkillDistribution } from './SkillDistribution';
import { SkillManifestView, isSkillManifest } from '../tools/SkillManifestView';
import { hasSkillUpstream, SkillRemoteDialog, SkillUpdateConfirmDialog } from '../tools/SkillRemoteDialog';
import i18n from '../../i18n';
import styles from './LibraryPage.module.css';

function failure(error: unknown) {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : i18n.t('tools.workspace.operationFailed');
}

function installStateLabel(state: SkillInstallation['state']): string {
  return i18n.t(`library.resources.installState.${state}`);
}

type LibrarySkill = SkillPackage & { remoteToolId?: string; remoteReadOnly?: boolean };

/** Where the card's files actually live: the library package, a remote root, or a read-only remote root. */
type SkillSource = 'managed' | 'remote' | 'remoteReadOnly';
/** One target of an import or sync, so a partial result names what worked and what did not. */
type TargetOutcome = { name: string; toolId: string; scope: Scope; projectPath: string | null; state: 'ok' | 'unchanged' | 'removed' | 'failed' | 'conflict'; detail: string };
/** Results belong to the host that produced them, so an old host cannot inherit new rows. */
type OutcomeReport = { host: string | null; packageId: string | null; rows: TargetOutcome[] };

function remoteSkillPackages(toolIds: string[], stores: unknown[]): LibrarySkill[] {
  return stores.flatMap((value, index) => ((value as { entries?: NativeSkillEntry[] }).entries ?? []).map(entry => {
    const toolId = toolIds[index];
    return { id: entry.packageId ?? `remote:${toolId}:${entry.path}`, name: entry.name, description: entry.detail, compatibility: null, source: entry.path, digest: entry.digest ?? '', fileCount: 1, updatedAt: 0, inLibrary: true, remoteToolId: toolId, remoteReadOnly: entry.source === 'read_only' || entry.state === 'read_only' };
  }));
}

function remoteSkillInstallations(items: LibrarySkill[]): SkillInstallation[] {
  return items.flatMap(item => item.remoteToolId ? [{ packageId: item.id, toolId: item.remoteToolId, scope: 'global' as const, projectPath: null, targetPath: item.source, digest: item.digest, state: 'current' as const }] : []);
}

type RemoteSkillStore = { entries?: NativeSkillEntry[]; documents?: Record<string, string> };

function extractRemoteSkillStores(toolIds: string[], bundle: { stores?: Record<string, unknown> }): Record<string, RemoteSkillStore> {
  const map: Record<string, RemoteSkillStore> = {};
  for (const toolId of toolIds) map[toolId] = (bundle.stores?.[toolId] ?? { entries: [] }) as RemoteSkillStore;
  return map;
}

/** Skill library section. MCP lives in LibraryMcp. */
export function LibraryResources({ active, tools, projects, createSignal = 0, onCountChange, remoteTargetId = null, spotlight = null, onOpenConnections }: { active: boolean; tools: AdapterDescriptor[]; projects: Project[]; createSignal?: number; onCountChange?: (count: number) => void; remoteTargetId?: string | null; spotlight?: LibrarySkillSpotlight | null; onOpenConnections?: () => void }) {
  const { t, i18n } = useTranslation();
  const contextLabel = useAccountLabels(!!remoteTargetId);
  const remoteTools = tools.filter(tool => tool.remoteSkillDirectories ? tool.remoteSkillDirectories.length > 0 : tool.remoteResources ? !!tool.remoteResources.skillRoot : tool.management?.skills === true);
  const remoteWritableTools = remoteTools.filter(tool => tool.remoteResources ? !!tool.remoteResources.skillRoot : tool.management?.skills === true);
  const remoteToolId = remoteTools[0]?.id ?? '';
  const remoteToolIds = remoteTools.map(tool => tool.id);
  const remoteToolFor = (item: SkillPackage) => (item as LibrarySkill).remoteToolId ?? remoteToolId;
  const packageWritable = (item: SkillPackage) => !remoteTargetId || (!(item as LibrarySkill).remoteReadOnly && remoteWritableTools.some(tool => tool.id === remoteToolFor(item)));
  const sourceOf = (item: SkillPackage): SkillSource => !remoteTargetId ? 'managed' : (item as LibrarySkill).remoteReadOnly ? 'remoteReadOnly' : 'remote';
  const sourceLabel = (item: SkillPackage) => t(sourceOf(item) === 'managed' ? 'library.resources.sourceManaged' : sourceOf(item) === 'remoteReadOnly' ? 'library.resources.sourceRemoteReadOnly' : 'library.resources.sourceRemote');
  const remoteReads = useRemoteReads(remoteTargetId, remoteToolIds.join('|'), active);
  const native = remoteReads.native;
  const [packages, setPackages] = useState<LibrarySkill[]>([]);
  const [installations, setInstallations] = useState<SkillInstallation[]>([]);
  // Package list and install locations are read separately; each keeps its own
  // outcome so a failed read never looks like an empty library or "not installed".
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [agentError, setAgentError] = useState<unknown>(null);
  const [installsKnown, setInstallsKnown] = useState(false);
  const [installsError, setInstallsError] = useState('');
  const [busy, setBusy] = useState(false);
  // Page results float as toasts so the card grid never jumps.
  const { setError, setNotice } = useFeedback();
  const [dialogError, setDialogError] = useState('');
  const [skillOpen, setSkillOpen] = useState(false);
  const [skillUrl, setSkillUrl] = useState('');
  const [archiveSelection, setArchiveSelection] = useState<{ source: string; local: boolean; entries: string[]; chosen: string | null } | null>(null);
  const [pendingImport, setPendingImport] = useState<{ preview: SkillImportPreview; kind: 'local' | 'zip' | 'local_zip'; source: string; subdirectory: string | null } | null>(null);
  const [skillTarget, setSkillTarget] = useState<SkillPackage | null>(null);
  const [skillSeed, setSkillSeed] = useState<string[]>([]);
  const [installTools, setInstallTools] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [outcomes, setOutcomes] = useState<OutcomeReport | null>(null);
  const [remoteImportOpen, setRemoteImportOpen] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [checkingSingleId, setCheckingSingleId] = useState<string | null>(null);
  const [updateChecks, setUpdateChecks] = useState<Record<string, SkillUpdateCheck>>({});
  const [activeUpdate, setActiveUpdate] = useState<SkillUpdateCheck | null>(null);

  const reloadSequence = useRef(0);
  const skillContext = JSON.stringify([remoteTargetId, remoteReads.identity, remoteToolIds]);
  const loadedContext = useRef('');
  const remoteStoresRef = useRef<{ context: string; stores: Record<string, RemoteSkillStore> } | null>(null);

  /** Reads packages, then (locally) their install locations. Superseded reads resolve silently. */
  async function loadSkills(fresh: boolean) {
    const sequence = ++reloadSequence.current;
    const context = skillContext;
    const current = () => sequence === reloadSequence.current;
    let stage: 'packages' | 'installs' = 'packages';
    setLoading(true);
    setAgentError(null);
    try {
      if (remoteTargetId) {
        const applyRemoteBundle = (bundle: { stores?: Record<string, unknown> }) => {
          if (!current()) return;
          const stores = extractRemoteSkillStores(remoteToolIds, bundle);
          remoteStoresRef.current = { context, stores };
          const values = remoteToolIds.map(toolId => stores[toolId]);
          const items = remoteSkillPackages(remoteToolIds, values);
          loadedContext.current = context;
          setPackages(items);
          setInstallations(remoteSkillInstallations(items));
          setLoaded(true); setLoadError(''); setAgentError(null); setInstallsKnown(true); setInstallsError('');
        };
        if (!remoteToolIds.length) {
          applyRemoteBundle({ stores: {} });
          return;
        }
        const bundle = await native.listRemoteResourceStores(remoteTargetId, remoteToolIds, 'skills', {
          fresh,
          swr: !fresh,
          onRevalidated: applyRemoteBundle,
          onRevalidateError: value => {
            if (!current()) return;
            setLoadError(failure(value));
            setAgentError(extractRemoteAgentFailure(value) ? value : null);
          },
        });
        applyRemoteBundle(bundle);
        return;
      }
      const items = await native.listSkillPackages();
      if (!current()) return;
      loadedContext.current = context;
      setPackages(items); setLoaded(true); setLoadError('');
      stage = 'installs';
      const found = (await Promise.all(items.map((item) => native.listSkillInstallations(item.id)))).flat();
      if (!current()) return;
      setInstallations(found); setInstallsKnown(true); setInstallsError('');
    } catch (value) {
      if (!current()) return;
      // Known packages stay; only the part that failed becomes unknown.
      if (stage === 'installs') { setInstallsKnown(false); setInstallsError(failure(value)); throw Object.assign(new Error(failure(value)), { installsOnly: true }); }
      setLoadError(failure(value));
      setAgentError(extractRemoteAgentFailure(value) ? value : null);
      throw value;
    } finally {
      if (current()) setLoading(false);
    }
  }

  useEffect(() => {
    if (!active) return;
    if (loadedContext.current !== skillContext) {
      // Another host or CLI set: rows of the previous one never stand in for this one.
      remoteStoresRef.current = null;
      setPackages([]); setInstallations([]); setLoaded(false); setLoadError(''); setAgentError(null); setInstallsKnown(false); setInstallsError('');
    }
    void loadSkills(false).catch(toastLoadFailure);
    return () => { reloadSequence.current++; };
  }, [active, skillContext]);

  // A report names the targets of one run: leaving the page or changing the host drops it,
  // so old rows never sit next to another host's Skill list.
  useEffect(() => { setOutcomes(null); }, [remoteTargetId, active]);

  useEffect(() => {
    // An unread list has no count; the tab keeps its last known value instead of 0.
    if (loaded) onCountChange?.(packages.filter((item) => item.inLibrary !== false).length);
  }, [loaded, packages, onCountChange]);

  const handledCreate = useRef(createSignal);
  useEffect(() => {
    if (createSignal === handledCreate.current) return;
    handledCreate.current = createSignal;
    if (!busy && (!remoteTargetId || remoteWritableTools.length > 0)) { setDialogError(''); setSkillOpen(true); }
  }, [createSignal]);

  const handledSpotlight = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !spotlight || handledSpotlight.current === spotlight.token) return;
    if (!spotlight.id) { handledSpotlight.current = spotlight.token; return; }
    if (search) { setSearch(''); return; }
    const item = packages.find(entry => entry.id === spotlight.id && entry.inLibrary !== false);
    if (!item) return;
    handledSpotlight.current = spotlight.token;
    pickCurrent(item.id);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-skill-id="' + CSS.escape(item.id) + '"]')?.scrollIntoView({ block: 'center' }));
  }, [active, spotlight?.id, spotlight?.token, packages, search]);

  async function reloadSkills() {
    remoteReads.rebaseWriteAction();
    await loadSkills(true);
  }
  // The install-location banner already carries that failure and its retry; packages failures keep the alert.
  function toastLoadFailure(value: unknown) {
    // A list that was never read already shows this failure in its place.
    if (loadedContext.current !== skillContext || (value as { installsOnly?: boolean } | null)?.installsOnly) return;
    setError(failure(value));
  }
  function retryLoad() { void loadSkills(true).catch(toastLoadFailure); }
  function openSkill(item: SkillPackage) {
    // Distribution edits depend on where the package is installed; unknown locations are not "none".
    if (!remoteTargetId && !installsKnown) { setError(t('library.resources.installsFailed')); return; }
    setSkillSeed([]); setSkillTarget(item);
  }

  function closeSkill() {
    setSkillOpen(false);
    setArchiveSelection(null);
    setPendingImport(null);
    setDialogError('');
  }

  async function finishSkillImport(item?: SkillPackage) {
    const prior = item ? installations.filter((entry) => entry.packageId === item.id && entry.state !== 'conflict' && entry.state !== 'disabled' && entry.state !== 'unavailable') : [];
    const checked = installTools.filter((toolId) => !prior.some((entry) => entry.toolId === toolId && entry.scope === 'global'));
    await reloadSkills();
    closeSkill();
    setInstallTools([]);
    const targets = [
      ...prior.map((entry) => ({ toolId: entry.toolId, scope: entry.scope, projectPath: entry.projectPath })),
      ...checked.map((toolId) => ({ toolId, scope: 'global' as const, projectPath: null })),
    ];
    if (item && targets.length) {
      // Every target keeps its own row: a skipped or unchanged target is a result, not a silent success.
      const rows: TargetOutcome[] = [];
      for (const target of targets) {
        const name = tools.find((tool) => tool.id === target.toolId)?.name ?? target.toolId;
        const row = { name, toolId: target.toolId, scope: target.scope, projectPath: target.projectPath };
        const preview = await native.previewSkillTarget(item.id, target.toolId, target.scope, target.projectPath);
        if (preview?.status === 'conflict') {
          rows.push({ ...row, state: 'conflict', detail: preview.detail || t('library.resources.resultConflictDetail') });
          continue;
        }
        const outcome = await native.installSkill(item.id, target.toolId, target.scope, target.projectPath, preview?.previewToken ?? null, false);
        const state = skillWriteState(outcome);
        rows.push({ ...row, state, detail: state === 'ok' ? t('library.resources.synced') : state === 'unchanged' ? t('library.resources.resultUnchanged') : outcome.detail || t('library.distribute.noWrite') });
      }
      await reloadSkills();
      const report: OutcomeReport | null = rows.length ? { host: remoteTargetId ?? null, packageId: item.id, rows } : null;
      setOutcomes(report);
      const failed = rows.filter((row) => row.state === 'failed');
      const conflicts = rows.filter((row) => row.state === 'conflict');
      // The panel already names every target, so only failures keep the alert toast.
      setError(failed.length ? failed.map((row) => t('library.resources.syncEntry', { name: row.name, result: row.detail })).join(t('tools.quota.errorSeparator')) : '');
      // Conflicted targets keep the existing replace flow: open the Skill and let the user confirm there.
      if (conflicts.length) { setSkillSeed([]); setSkillTarget(item); }
      return;
    }
    setOutcomes(null);
    setNotice(t('library.resources.addedToLibrary'));
    setError('');
  }

  /** Retry only the failed targets of the current report; successful rows stay as returned. */
  async function retrySkillImport() {
    const current = outcomes && outcomes.host === (remoteTargetId ?? null) ? outcomes : null;
    const unfinished = current?.rows.filter((row) => row.state === 'failed') ?? [];
    if (!current?.packageId || !unfinished.length) return;
    setBusy(true); setError('');
    try {
      const retried: TargetOutcome[] = [];
      for (const row of unfinished) {
        // Re-preview first: a target that now conflicts is reported, never silently replaced.
        const preview = await native.previewSkillTarget(current.packageId, row.toolId, row.scope, row.projectPath);
        if (preview?.status === 'conflict') { retried.push({ ...row, state: 'conflict', detail: preview.detail || t('library.resources.resultConflictDetail') }); continue; }
        const outcome = await native.installSkill(current.packageId, row.toolId, row.scope, row.projectPath, preview?.previewToken ?? null, false);
        const state = skillWriteState(outcome);
        retried.push({ ...row, state, detail: state === 'ok' ? t('library.resources.synced') : state === 'unchanged' ? t('library.resources.resultUnchanged') : outcome.detail || t('library.distribute.noWrite') });
      }
      await reloadSkills();
      const key = (row: TargetOutcome) => JSON.stringify([row.toolId, row.scope, row.projectPath]);
      const replaced = new Map(retried.map((row) => [key(row), row]));
      const rows = current.rows.map((row) => replaced.get(key(row)) ?? row);
      setOutcomes({ ...current, rows });
      const stillFailed = rows.filter((row) => row.state === 'failed');
      setError(stillFailed.length ? stillFailed.map((row) => t('library.resources.syncEntry', { name: row.name, result: row.detail })).join(t('tools.quota.errorSeparator')) : '');
      const conflicts = retried.filter((row) => row.state === 'conflict');
      if (conflicts.length) { const item = packages.find((entry) => entry.id === current.packageId); if (item) { setSkillSeed([]); setSkillTarget(item); } }
    } catch (value) { setError(failure(value)); }
    finally { setBusy(false); }
  }

  async function importPreview(preview: SkillImportPreview, kind: 'local' | 'zip' | 'local_zip', source: string, subdirectory: string | null) {
    if (preview.existingDigest && preview.existingDigest !== preview.digest) {
      setPendingImport({ preview, kind, source, subdirectory });
      setArchiveSelection(null);
      return;
    }
    const item = kind === 'local'
      ? await native.importSkillLocal(source, preview.digest, preview.existingDigest)
      : kind === 'local_zip'
        ? await native.importSkillLocalZip(source, subdirectory, preview.digest, preview.existingDigest)
        : await native.importSkillHttpsZip(source, subdirectory, preview.digest, preview.existingDigest);
    if (item) await finishSkillImport(item);
  }

  async function addFolder() {
    remoteReads.beginWriteAction();
    try {
      const source = await pickPath({ directory: true, multiple: false, title: t('tools.skills.pickDirTitle') });
      if (typeof source !== 'string') return;
      setBusy(true); setDialogError('');
      if (remoteTargetId) {
        const toolIds = installTools.length ? installTools.filter(id => remoteWritableTools.some(tool => tool.id === id)) : remoteWritableTools.slice(0, 1).map(tool => tool.id);
        if (!toolIds.length) throw new Error(t('library.page.remoteUnavailable'));
        for (const toolId of toolIds) await native.importRemoteSkillDirectory(remoteTargetId, toolId, source);
        await reloadSkills();
        closeSkill();
        setNotice(t('library.resources.addedToLibrary'));
        return;
      }
      await importPreview(await native.previewSkillLocal(source), 'local', source, null);
    } catch (value) { setDialogError(failure(value)); }
    finally { setBusy(false); }
  }

  async function addArchive(source: string, localZip: boolean, chosen?: string) {
    setBusy(true); setDialogError('');
    try {
      let child = chosen ?? null;
      if (chosen === undefined) {
        const entries = await native.listSkillZipEntries(source, localZip);
        if (entries.length > 1) { setArchiveSelection({ source, local: localZip, entries, chosen: null }); return; }
        child = entries[0] || null;
      }
      const preview = localZip ? await native.previewSkillLocalZip(source, child) : await native.previewSkillHttpsZip(source, child);
      await importPreview(preview, localZip ? 'local_zip' : 'zip', source, child);
      if (!localZip) setSkillUrl('');
    } catch (value) { setDialogError(failure(value)); }
    finally { setBusy(false); }
  }

  async function addZip() {
    try {
      const source = await pickPath({ directory: false, multiple: false, title: t('tools.skills.pickZipTitle'), filters: [{ name: 'ZIP', extensions: ['zip'] }] });
      if (typeof source === 'string') await addArchive(source, true);
    } catch (value) { setDialogError(failure(value)); }
  }

  async function confirmSkillImport() {
    if (!pendingImport || (!remoteTargetId && !installsKnown)) return;
    setBusy(true); setDialogError('');
    try {
      const { preview, kind, source, subdirectory } = pendingImport;
      const item = kind === 'local' ? await native.importSkillLocal(source, preview.digest, preview.existingDigest)
        : kind === 'local_zip' ? await native.importSkillLocalZip(source, subdirectory, preview.digest, preview.existingDigest)
        : await native.importSkillHttpsZip(source, subdirectory, preview.digest, preview.existingDigest);
      await finishSkillImport(item);
    } catch (value) { setDialogError(failure(value)); }
    finally { setBusy(false); }
  }

  async function removePackage(item: SkillPackage) {
    if (!packageWritable(item)) return;
    remoteReads.beginWriteAction();
    const placed = !remoteTargetId && installations.some((entry) => entry.packageId === item.id);
    const message = !remoteTargetId && !installsKnown ? t('library.resources.confirmDeleteUnknown', { name: item.name }) : placed ? t('library.resources.confirmDeletePlaced', { name: item.name }) : t('library.resources.confirmDelete', { name: item.name });
    if (busy || !await confirmAction(message, () => true, { title: t('library.resources.deleteSkillTitle'), confirmLabel: t('tools.agents.delete'), destructive: true })) return;
    setBusy(true); setError('');
    try {
      if (remoteTargetId) {
        const targetToolId = remoteToolFor(item);
        const store = remoteStoresRef.current?.context === skillContext && remoteStoresRef.current.stores[targetToolId]
          ? remoteStoresRef.current.stores[targetToolId]
          : await native.getRemoteResourceStore(remoteTargetId, targetToolId, 'skills') as RemoteSkillStore;
        const entry = (store.entries ?? []).find(value => (value.packageId ?? `remote:${targetToolId}:${value.path}`) === item.id || value.path === item.source);
        const entries = (store.entries ?? []).filter(value => value !== entry);
        const documents = { ...(store.documents ?? {}) };
        if (entry) delete documents[entry.path];
        const nextStore = { ...store, entries, documents };
        await native.saveRemoteResourceStore(remoteTargetId, targetToolId, 'skills', nextStore);
        if (remoteStoresRef.current?.context === skillContext) remoteStoresRef.current.stores[targetToolId] = nextStore;
      } else await native.deleteSkillPackage(item.id);
      await reloadSkills();
      setNotice(t('library.resources.removed'));
    } catch (value) { setError(failure(value)); if (extractRemoteAgentFailure(value)) setAgentError(value); }
    finally { setBusy(false); }
  }

  async function toggleSkill(item: SkillPackage, toolId: string, scope: Scope, projectPath: string | null, contextId: string | null) {
    if (remoteTargetId || !packageWritable(item) || !installsKnown) return;
    remoteReads.beginWriteAction();
    if (busy) return;
    const toolName = tools.find((tool) => tool.id === toolId)?.name ?? toolId;
    const where = scope === 'project' ? t('library.page.whereScope', { scope: scopeLabel(scope, projectPath, projects) }) : '';
    const place = installations.find((entry) => entry.packageId === item.id && entry.toolId === toolId && entry.scope === scope && (entry.contextId ?? null) === contextId && (scope === 'global' || samePath(entry.projectPath, projectPath)));
    setBusy(true); setError(''); setNotice('');
    try {
      if (place) {
        const outcome = await native.removeSkill(item.id, toolId, scope, place.projectPath, await removalContext(place));
        // A returned result is the only evidence of removal; the installation
        // stays and the failure is shown instead of announcing a removal.
        if (outcome && outcome.status !== 'removed') { setError(outcome.detail || t('library.resources.cannotWrite', { tool: toolName })); return; }
        setNotice(t('library.page.removed', { where, tool: toolName }));
      } else {
        const preview = await native.previewSkillTarget(item.id, toolId, scope, projectPath);
        if (preview?.status === 'conflict' && !await confirmAction(t('library.resources.confirmReplace', { name: item.name, tool: toolName }), () => true, { title: t('library.resources.replaceSkillTitle'), confirmLabel: t('library.resources.replaceInstall') })) return;
        const outcome = await native.installSkill(item.id, toolId, scope, projectPath, preview?.previewToken ?? null, preview?.status === 'conflict');
        const state = skillWriteState(outcome);
        if (state === 'failed') { setError(outcome.detail || t('library.resources.cannotWrite', { tool: toolName })); return; }
        setNotice(state === 'unchanged' ? t('library.resources.unchangedTo', { where, tool: toolName }) : t('library.resources.installedTo', { where, tool: toolName }));
      }
      await reloadSkills();
    } catch (value) { setError(failure(value)); }
    finally { setBusy(false); }
  }

  const words = searchWords(search);
  const libraryPackages = packages.filter((item) => item.inLibrary !== false)
    .filter(item => matchesWords(words, item.name, item.description));
  const [current, pickCurrent] = useLibraryCurrent(libraryPackages);

  // Only rows of the current host render; a stale report never speaks for another host.
  const report = outcomes && outcomes.host === (remoteTargetId ?? null) ? outcomes : null;
  const reportRows = report?.rows ?? null;
  const settled = (row: TargetOutcome) => row.state === 'ok' || row.state === 'unchanged' || row.state === 'removed';
  const allOk = !!reportRows && reportRows.every(settled);
  const count = (state: TargetOutcome['state']) => reportRows?.filter((row) => row.state === state).length ?? 0;
  const resultHeadline = () => {
    if (!reportRows) return '';
    if (allOk) {
      // A target that was already current is not a write, so the headline says which is which.
      if (!count('unchanged')) return t('library.resources.resultOk', { total: reportRows.length });
      if (!count('ok') && !count('removed')) return t('library.resources.resultUnchangedOnly', { total: reportRows.length });
      return t('library.resources.resultWrittenUnchanged', { ok: count('ok') + count('removed'), unchanged: count('unchanged') });
    }
    return t(count('conflict') ? 'library.resources.resultConflict' : count('unchanged') ? 'library.resources.resultMixedUnchanged' : 'library.resources.resultMixed', { total: reportRows.length, ok: count('ok'), failed: count('failed'), conflict: count('conflict'), unchanged: count('unchanged') });
  };
  const stale = loaded && !!loadError;
  const installsUnknown = loaded && !remoteTargetId && !installsKnown && !loading;
  // Before the first read commits (or while it runs) there is no outcome yet: wait, never show a failure.
  const emptyView = !loaded && (loading || !loadError)
    ? <StatePanel state="loading" title={t('library.resources.skillLoading')} rows={6} twoLine />
    : !loaded
      ? <EmptyState state="error" title={t('library.resources.skillLoadFailedTitle')} detail={loadError || t('library.resources.loadFailedDetail')} action={<Button icon={<Icon name="refresh" size={14} />} onClick={retryLoad}>{t('library.resources.retry')}</Button>} />
      : libraryPackages.length
        ? null
        : words.length > 0
          ? <StatePanel state="no-results" title={t('library.resources.noSkillMatch', { query: search.trim() })} action={<Button onClick={() => setSearch('')}>{t('library.resources.clearSearch')}</Button>} />
          : <EmptyState icon={null} title={t('library.resources.emptySkillTitle')} detail={t('library.resources.emptySkillDetail')} action={!remoteTargetId ? <Button icon={<Icon name="plus" size={14} />} disabled={busy} onClick={() => { setDialogError(''); setSkillOpen(true); }}>{t('tools.skills.add')}</Button> : undefined} />;
  const editLocked = busy || !!remoteTargetId || !installsKnown;
  const editReason = remoteTargetId ? t('library.page.remoteUnavailable') : !installsKnown ? t('library.resources.installsFailed') : undefined;
  const marksOf = (item: SkillPackage) => <ScopeMarks contextLabel={contextLabel} accountContexts label={t('library.page.cliMarks', { title: item.name })} tools={remoteTargetId ? remoteWritableTools : tools} places={installations.filter((entry) => entry.packageId === item.id)} projects={projects} busy={busy || !installsKnown} unavailable={remoteTargetId ? toolId => installations.some(entry => entry.packageId === item.id && entry.toolId === toolId) ? t('library.resources.remoteSkillInstalled') : t('library.resources.remoteSkillDistributionUnavailable') : undefined} onToggle={(toolId, scope, projectPath, contextId) => void toggleSkill(item, toolId, scope, projectPath, contextId)} mark={(place) => {
    if (!installsKnown) return { pressed: false, state: 'unavailable', status: t('library.resources.installsUnknown') };
    if (!place) return { pressed: false, state: 'off', status: t('tools.skills.stateNotInstalled') };
    if (place.state === 'current') return { pressed: true, state: 'current', status: t('library.page.markCurrent') };
    if (place.state === 'conflict' || place.state === 'update_available') return { pressed: true, state: 'drifted', status: installStateLabel(place.state) };
    return { pressed: true, state: 'unavailable', status: installStateLabel(place.state) };
  }} />;
  async function checkSingleUpdate(item: SkillPackage) {
    if (remoteTargetId || checkingSingleId || checkingUpdates) return;
    setCheckingSingleId(item.id);
    setError('');
    try {
      const check = await native.checkSkillUpdates(item.id);
      setUpdateChecks((current) => ({ ...current, [item.id]: check }));
      if (check.status === 'update_available' && check.preview) {
        setActiveUpdate(check);
      } else if (check.status === 'up_to_date') {
        setNotice(t('tools.skillRemote.upToDate'));
      } else if (check.status === 'unsupported_source') {
        setNotice(t('tools.skillRemote.unsupportedSource'));
      } else {
        setError(t('tools.skillRemote.updateCheckError', { detail: check.error || t('tools.workspace.operationFailed') }));
      }
    } catch (err) {
      setError(t('tools.skillRemote.updateCheckError', { detail: failure(err) }));
    } finally {
      setCheckingSingleId(null);
    }
  }

  async function checkAllUpdates() {
    if (remoteTargetId || checkingUpdates || checkingSingleId) return;
    setCheckingUpdates(true);
    setError('');
    try {
      const checks = await native.checkAllSkillUpdates();
      const map: Record<string, SkillUpdateCheck> = {};
      for (const check of checks) map[check.packageId] = check;
      setUpdateChecks(map);
      const available = checks.filter(check => check.status === 'update_available');
      const failed = checks.filter(check => check.status === 'error' || check.status === 'unsupported_source');
      if (failed.length) {
        setError(t('tools.skillRemote.checkFailures', {
          count: failed.length, name: failed[0].name, detail: failed[0].error || t('tools.workspace.operationFailed'),
        }));
      } else if (available.length) {
        setNotice(t('tools.skillRemote.updatesFound', { count: available.length }));
      } else if (checks.length > 0) {
        setNotice(t('tools.skillRemote.allUpToDate'));
      } else {
        setNotice(t('tools.skillRemote.unsupportedSource'));
      }
      const first = available.find(check => check.preview);
      if (first && !failed.length) setActiveUpdate(first);
    } catch (err) {
      setError(t('tools.skillRemote.updateCheckError', { detail: failure(err) }));
    } finally {
      setCheckingUpdates(false);
    }
  }

  const editButton = (item: SkillPackage, variant: 'ghost' | 'secondary') => <Button variant={variant} size="sm" disabled={editLocked} title={editReason} icon={variant === 'secondary' ? <Icon name="pencil" size={14} /> : undefined} onClick={() => openSkill(item)}>{t('tools.workspace.edit')}</Button>;
  const menuOf = (item: SkillPackage, inList = false) => <RowMenu label={t('library.resources.rowMenu', { name: item.name })}>
    {!remoteTargetId && hasSkillUpstream(item) && <button type="button" role="menuitem" disabled={busy || !!checkingSingleId || checkingUpdates} onClick={() => void checkSingleUpdate(item)}><Icon name="refresh" size={14} /><span>{t('tools.skillRemote.checkUpdate')}</span></button>}
    {inList && <button type="button" role="menuitem" disabled={editLocked} title={editReason} onClick={() => openSkill(item)}><Icon name="pencil" size={14} /><span>{t('tools.workspace.edit')}</span></button>}
    <button type="button" role="menuitem" data-danger="true" disabled={busy || !packageWritable(item)} onClick={() => void removePackage(item)}><Icon name="trash" size={14} /><span>{t('tools.agents.delete')}</span></button>
  </RowMenu>;
  const locale = i18n.language === 'en' ? 'en-US' : 'zh-CN';
  const placed = (entry: SkillPackage) => installations.filter((place) => place.packageId === entry.id).length;
  return <>{!stale && <RemoteReadStatus state={remoteReads} />}<RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale && !stale} /><RemoteAgentRecovery error={agentError} onRetry={retryLoad} />
    {stale && <StatusBanner tone="warning" action={<Button size="sm" icon={<Icon name="refresh" size={14} />} disabled={loading} onClick={retryLoad}>{t('library.resources.retry')}</Button>}>{t('library.resources.skillStale')}</StatusBanner>}
    {installsUnknown && <StatusBanner tone="warning" action={<Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={retryLoad}>{t('library.resources.retryInstalls')}</Button>}>{installsError ? `${t('library.resources.installsFailed')} ${installsError}` : t('library.resources.installsFailed')}</StatusBanner>}
    {reportRows && <section className={styles.result} data-tone={allOk ? undefined : 'warning'} role="status" aria-label={t('library.resources.resultAria')}>
      <div className={styles.resultHead}><Icon name={allOk ? 'check' : 'alert'} size={16} /><span>{resultHeadline()}</span><Button variant="ghost" size="sm" onClick={() => setOutcomes(null)}>{t('common.dialog.close')}</Button></div>
      <ul className={styles.resultList}>{reportRows.map((row, index) => <li key={`${row.name}:${index}`} data-state={row.state}><Icon name={settled(row) ? 'check' : 'alert'} size={14} /><strong>{row.name}</strong><small>{row.detail}</small></li>)}</ul>
      {!!count('failed') && !!report?.packageId && <div className={styles.resultFoot}><Button size="sm" disabled={busy} onClick={() => void retrySkillImport()}>{t('library.resources.retryUnfinished')}</Button></div>}
    </section>}
    <LibrarySplit query={search} label={t('library.resources.skillListAria')} busy={loading} currentId={current?.id ?? null} onPick={pickCurrent} state={emptyView}
      onEdit={(id) => { const entry = libraryPackages.find((candidate) => candidate.id === id); if (entry && !remoteTargetId) openSkill(entry); }}
      rows={emptyView ? [] : libraryPackages.map((entry) => ({
        id: entry.id,
        title: entry.name,
        leading: <Icon name="package" size={16} />,
        meta: <InlineMeta items={[sourceOf(entry) !== 'managed' && { content: sourceLabel(entry), keep: true }, installsKnown && placed(entry) > 0 && { content: t('library.resources.placedCount', { count: placed(entry) }), keep: true }, { content: <MatchedText text={entry.description || t('library.resources.fullPackage')} query={search} />, shrink: true }]} />,
        trailing: updateChecks[entry.id]?.status === 'update_available'
          ? <Badge tone="warning" dot>{t('tools.skillRemote.updateAvailable')}</Badge>
          : (entry.issues?.length ?? 0) > 0 ? <Badge tone="warning">{t('tools.skills.specIssues')}</Badge> : undefined,
        actions: menuOf(entry, true),
        data: { 'data-skill-id': entry.id, 'data-source': sourceOf(entry) },
      }))}
      tools={<div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-1_5)', width: '100%' }}>
        <SearchField className={styles.searchBox} label={t('library.page.searchLabel')} pageSearch title={searchShortcutHint()} value={search} onChange={setSearch} placeholder={t('library.resources.searchSkillPlaceholder')} />
        {!remoteTargetId && (
          <>
            <Button size="sm" variant="ghost" disabled={busy} icon={<Icon name="globe" size={14} />} onClick={() => setRemoteImportOpen(true)}>
              {t('tools.skillRemote.openButton')}
            </Button>
            {packages.some(hasSkillUpstream) && (
              <Button size="sm" variant="ghost" loading={checkingUpdates} disabled={busy || checkingUpdates || !!checkingSingleId} icon={<Icon name="refresh" size={14} />} onClick={() => void checkAllUpdates()}>
                {checkingUpdates ? t('tools.skillRemote.checkingUpdate') : t('tools.skillRemote.checkAllUpdates')}
              </Button>
            )}
          </>
        )}
      </div>}
      footer={onOpenConnections && <Button variant="ghost" size="sm" title={t('library.resources.skillScopeHint')} icon={<Icon name={spotlight?.source === 'connections' ? 'arrowLeft' : 'connections'} size={14} />} onClick={onOpenConnections}>{spotlight?.source === 'connections' ? t('tools.mcp.returnConnections') : t('library.resources.openInTools')}</Button>}>
      {current && <LibraryDetail key={current.id} title={current.name} badges={<>
          {current.upstreamRepo && <Badge>{t('tools.skillRemote.upstreamBadge', { repo: current.upstreamRepo })}</Badge>}
          {updateChecks[current.id]?.status === 'update_available' && <Badge tone="warning" dot>{t('tools.skillRemote.updateAvailable')}</Badge>}
          {(current.issues?.length ?? 0) > 0 && <Badge tone="warning">{t('tools.skills.specIssues')}</Badge>}
        </>}
        actions={<>
          {!remoteTargetId && hasSkillUpstream(current) && (
            <Button
              size="sm"
              variant="ghost"
              loading={checkingSingleId === current.id}
              disabled={busy || !!checkingSingleId || checkingUpdates}
              icon={<Icon name="refresh" size={14} />}
              onClick={() => {
                const known = updateChecks[current.id];
                if (known?.status === 'update_available' && known.currentDigest === current.digest && known.preview) setActiveUpdate(known);
                else void checkSingleUpdate(current);
              }}
            >
              {checkingSingleId === current.id
                ? t('tools.skillRemote.checkingUpdate')
                : updateChecks[current.id]?.status === 'update_available'
                  ? t('tools.skillRemote.updateAvailable')
                  : t('tools.skillRemote.checkUpdate')}
            </Button>
          )}
          {editButton(current, 'secondary')}
          {menuOf(current)}
        </>}
        meta={<InlineMeta items={[{ content: sourceLabel(current), keep: true }, t('tools.skills.fileCount', { count: current.fileCount }), !!current.updatedAt && { content: new Date(current.updatedAt * 1000).toLocaleString(locale), keep: true }]} />}
        facts={[packageWritable(current) && { label: t('library.detail.targets'), value: marksOf(current) }]}>
        <p className={styles.detailCopy}><MatchedText text={current.description || t('library.resources.fullPackage')} query={search} /></p>
      </LibraryDetail>}
    </LibrarySplit>
    <GuideDialog open={skillOpen} title={t('tools.skills.add')} hint={t('library.resources.addSkillHint')} onClose={closeSkill}>
      <div className={styles.skillAdd}>
        {!archiveSelection && !pendingImport && <>
          <section className={styles.skillSection}>
            <h3>{t('library.resources.installAfterImport')}</h3>
            <p>{t('library.resources.installAfterHint')}</p>
            <CliTargetGrid tools={remoteTargetId ? remoteWritableTools : tools} selected={installTools} onToggle={(id, checked) => setInstallTools(checked ? [...installTools, id] : installTools.filter((item) => item !== id))} />
          </section>
          <section className={styles.skillSection}>
            <h3>{t('library.resources.importFrom')}</h3>
            <div className={styles.sources}>
              <button type="button" aria-label={t('tools.skills.pickFolder')} disabled={busy} onClick={() => void addFolder()}><Icon name="folder" size={18} /><strong>{t('tools.skills.pickFolder')}</strong><span>{t('tools.skills.pickFolderHint')}</span></button>
              <button type="button" aria-label={t('tools.skills.importZip')} disabled={busy || !!remoteTargetId} onClick={() => void addZip()}><Icon name="archive" size={18} /><strong>{t('tools.skills.importZip')}</strong><span>{t('tools.skills.importZipHint')}</span></button>
              {!remoteTargetId && (
                <button type="button" aria-label={t('tools.skillRemote.openButton')} disabled={busy} onClick={() => { setSkillOpen(false); setRemoteImportOpen(true); }}>
                  <Icon name="globe" size={18} />
                  <strong>{t('tools.skillRemote.openButton')}</strong>
                  <span>{t('tools.skillRemote.tabGithub')} / {t('tools.skillRemote.tabDirectory')}</span>
                </button>
              )}
            </div>
            <label>{t('tools.skills.zipUrl')}<span className={styles.urlRow}><input aria-label={t('tools.skills.zipUrlAria')} disabled={!!remoteTargetId} value={skillUrl} onChange={(event) => setSkillUrl(event.target.value)} placeholder="https://example.com/skill.zip" /><Button disabled={busy || !!remoteTargetId || !skillUrl.trim()} onClick={() => void addArchive(skillUrl.trim(), false)}>{t('tools.skills.importUrl')}</Button></span></label>
          </section>
        </>}
        {archiveSelection && <section className={styles.skillSection}>
          <h3>{t('library.resources.archiveMultiTitle')}</h3>
          <label>{t('library.resources.archiveChoose')}<select aria-label={t('tools.skills.archiveAria')} value={archiveSelection.chosen ?? '__choose__'} onChange={(event) => setArchiveSelection({ ...archiveSelection, chosen: event.target.value === '__choose__' ? null : event.target.value })}><option value="__choose__">{t('tools.skills.archivePlaceholder')}</option>{archiveSelection.entries.map((entry) => <option key={entry} value={entry}>{entry || t('tools.skills.archiveRoot')}</option>)}</select></label>
          <div className={styles.actions}><Button onClick={() => setArchiveSelection(null)}>{t('library.resources.back')}</Button><Button variant="primary" disabled={busy || archiveSelection.chosen === null} onClick={() => void addArchive(archiveSelection.source, archiveSelection.local, archiveSelection.chosen ?? undefined)}>{t('tools.skills.archiveImport')}</Button></div>
        </section>}
        {pendingImport && <section className={styles.skillSection} role="group" aria-label={t('tools.skills.importLabel')}>
          <h3>{t('library.resources.existingTitle', { name: pendingImport.preview.name })}</h3>
          <p>{t('library.resources.existingNote', { source: pendingImport.preview.source, count: pendingImport.preview.fileCount, install: installTools.length ? t('library.resources.existingInstall') : '' })}</p>
          {isSkillManifest(pendingImport.preview.manifest) && <SkillManifestView manifest={pendingImport.preview.manifest} directory={pendingImport.preview.name} />}
          {!remoteTargetId && !installsKnown && <p className={styles.error}>{t('library.resources.installsFailed')}</p>}
          <div className={styles.actions}><Button onClick={() => setPendingImport(null)}>{t('library.resources.back')}</Button><Button variant="primary" disabled={busy || (!remoteTargetId && !installsKnown)} title={!remoteTargetId && !installsKnown ? t('library.resources.installsFailed') : undefined} onClick={() => void confirmSkillImport()}>{installations.some((entry) => packages.some((item) => item.id === entry.packageId && item.name === pendingImport.preview.name)) ? t('library.resources.updateAndSync') : t('library.resources.confirmUpdate')}</Button></div>
        </section>}
        {dialogError && <p className={styles.error} role="alert">{dialogError}</p>}
      </div>
    </GuideDialog>
    <GuideDialog open={!!skillTarget} title={t('library.resources.editSkillTitle')} hint={t('library.resources.editSkillHint')} onClose={() => { setSkillTarget(null); setSkillSeed([]); }}>
      {!remoteTargetId && skillTarget && <SkillDistribution item={skillTarget} tools={tools} projects={projects} installations={installations} initialTools={skillSeed} autoRun={skillSeed.length > 0} onChanged={reloadSkills} />}
    </GuideDialog>
    {!remoteTargetId && (
      <>
        <SkillRemoteDialog
          open={remoteImportOpen}
          onClose={() => setRemoteImportOpen(false)}
          onImported={(imported) => {
            setNotice(
              imported.length === 1
                ? t('tools.skillRemote.importedOne', { name: imported[0].name })
                : t('tools.skillRemote.importedBatch', { ok: imported.length, failed: '' }),
            );
            void reloadSkills();
            if (imported[0]) pickCurrent(imported[0].id);
          }}
        />
        <SkillUpdateConfirmDialog
          update={activeUpdate}
          onClose={() => setActiveUpdate(null)}
          onUpdated={(pkg) => {
            setUpdateChecks((current) => {
              const next = { ...current };
              delete next[pkg.id];
              return next;
            });
            setNotice(t('tools.skillRemote.updatedNotice', { name: pkg.name }));
            void reloadSkills();
          }}
        />
      </>
    )}
  </>;
}

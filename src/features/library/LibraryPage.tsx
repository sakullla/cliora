import { PromptLibrary } from '../prompts/PromptLibrary';
import { PromptSecrets } from '../prompts/PromptSecrets';
import { PromptTagInput } from '../prompts/PromptTagInput';
import { notifyPromptsChanged } from '../prompts/usePromptQuery';
import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { StatusBanner } from '../../components/StatusBanner';
import { BreakablePath } from '../../components/BreakablePath';
import { CodeEditor } from '../../components/CodeEditor';
import { ConflictCompare } from '../../components/configuration/ConflictCompare';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { writeClipboard } from '../../lib/clipboard';
import { useTranslation } from 'react-i18next';
import { nativeAvailable } from '../../lib/native';
import { useLaunchSettings } from '../home/useLaunchSettings';
import { confirmAction, type ConfirmationOptions } from '../../lib/confirm';
import type { LaunchMode, LaunchSettings, Project } from '../../types/launch';
import { preferredLaunchMode, worktreeIntentForNewWorkbench } from '../../types/launch';
import type { LibraryDraft, LibraryItem, LibraryKind } from '../../types/library';
import { launchYoloSupport, type AdapterDescriptor, type Scope } from '../../types/native';
import type { PluginTarget, RulePlacement, RuleSyncResult } from '../../types/resources';
import type { BusinessWorkspace, WorkspaceSelection } from '../../types/workspaces';
import { FOCUS_REFRESH_INTERVAL, WORKSPACES_CHANGED } from '../../lib/workspaceEvents';
import { repositoryPlaces } from '../workspaces/WorkspaceBrowser';
import { LibraryResources } from './LibraryResources';
import { LibraryMcp } from './LibraryMcp';
import { EnvGroupLibrary } from './EnvGroupLibrary';
import { NativeRuleEditor } from './NativeRuleEditor';
import { SessionEnvPicker } from '../../components/SessionEnvPicker';
import { emptyEnvironmentSelection, extractSkippedProtectedKeys, formatSkippedProtectedKeysNotice, normalizeEnvironmentSelection } from '../../lib/envVars';
import type { LaunchEnvironmentSelection } from '../../types/envVars';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { SearchField } from '../../components/SearchField';
import { GuideDialog } from '../../components/GuideDialog';
import { RowMenu } from '../../components/RowMenu';
import { toolOptions } from '../../components/ToolIcon';
import { Icon } from '../../components/Icon';
import { EmptyState } from '../../components/EmptyState';
import { displayPath, shortPath } from '../../lib/paths';
import { open } from '@tauri-apps/plugin-dialog';
import { saveShortcutHint, searchShortcutHint } from '../../lib/shortcut';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { failedInWorkbench, workbenchSessionId, type WorkbenchFailure } from '../sessions/workbenchLaunch';
import { useToastContext, useToasts } from '../../lib/toast';
import { ScopeMarks, samePath, scopeLabel } from './CliMarks';
import { Button, FilterChip, InlineMeta, Segmented, StatePanel, Tabs, tabPanelProps } from '../../components/ui';
import { useLibraryEditor } from './useLibraryEditor';
import { LibraryDetail, LibrarySplit, LibraryText, useLibraryCurrent } from './LibrarySplit';
import i18n from '../../i18n';
import styles from './LibraryPage.module.css';

const copiedText = () => i18n.t('library.page.copied');
const sentenceEnd = () => i18n.language === 'en' ? '. ' : '。';

function listFailureAfterSave(value: unknown): string {
  const formatted = formatFailure(value, i18n.t('library.page.listFailed'), i18n.t('library.page.listNext'));
  const advice = i18n.t('library.page.listNext');
  if (!advice || !formatted.includes(advice)) return formatted;
  const detail = formatted.replaceAll(advice, '').replace(/[。！？\s]+$/g, '').trim();
  return `${detail || i18n.t('library.page.listFailed')}${sentenceEnd()}${i18n.t('library.page.savedListNext')}`;
}

function empty(kind: LibraryKind): LibraryDraft {
  return { id: null, kind, title: '', body: '', category: '', projectId: null, expectedVersion: null };
}

function tagsOf(category: string): string[] {
  return [...new Set(category.split(/[,，、]/).map((item) => item.trim()).filter(Boolean))];
}

function dateLocale() { return i18n.language === 'en' ? 'en-US' : 'zh-CN'; }

function fullTime(value: number) {
  return new Date(value * 1000).toLocaleString(dateLocale(), { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function shortTime(value: number) {
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const clock = date.toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
  const start = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const day = start(date);
  const today = start(new Date());
  if (day === today) return i18n.t('library.page.today', { time: clock });
  if (day === today - 86_400_000) return i18n.t('library.page.yesterday', { time: clock });
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const calendar = date.toLocaleDateString(dateLocale(), sameYear ? { month: 'long', day: 'numeric' } : { year: 'numeric', month: 'long', day: 'numeric' });
  return `${calendar} ${clock}`;
}

function categoryOf(tags: string[]): string {
  return tags.join(',');
}

function edit(item: LibraryItem): LibraryDraft {
  return { id: item.id, kind: item.kind, title: item.title, body: item.body, category: item.category, projectId: item.projectId, expectedVersion: item.version };
}

type LibrarySection = LibraryKind | 'env' | 'mcp' | 'skill' | 'secrets';

/** One save-and-distribute run of a saved rule version on one host. The body
 * save is already settled; this records what happened to its targets. */
type RuleReport = {
  context: string;
  ruleId: string;
  version: number;
  /** done: native rows returned; kept: a replacement was declined, nothing written; error: the call failed. */
  outcome: 'done' | 'kept' | 'error';
  /** Preserves the global distribution outcome across follow-up project target syncs. */
  globalOutcome?: 'done' | 'kept' | 'error';
  rows: RuleSyncResult[];
  detail: string;
  /** Preserves the global distribution error detail across follow-up project target syncs. */
  globalDetail?: string;
  /** Whether the placement readback after the write succeeded. */
  readback: 'ok' | 'failed' | 'skipped';
  /** outdated: the rule changed elsewhere; checkFailed: the pre-retry read failed. */
  note?: 'outdated' | 'checkFailed';
  /** Project-scoped bindings that were not auto-written with global targets. */
  projectTargets?: Array<{ projectPath: string; toolIds: string[] }>;
};

const ruleOutcomeSeverity: Record<RuleReport['outcome'], number> = { done: 0, kept: 1, error: 2 };

function mergeRuleOutcome(left: RuleReport['outcome'], right: RuleReport['outcome']): RuleReport['outcome'] {
  return ruleOutcomeSeverity[left] >= ruleOutcomeSeverity[right] ? left : right;
}

function mergeRuleRows(existing: RuleSyncResult[], incoming: RuleSyncResult[]): RuleSyncResult[] {
  const next = [...existing];
  for (const row of incoming) {
    const matchIndex = row.path
      ? next.findIndex((item) => item.toolId === row.toolId && !!item.path && samePath(item.path, row.path))
      : -1;
    if (matchIndex >= 0) next[matchIndex] = row;
    else next.push(row);
  }
  return next;
}

function ruleReportSettled(report: RuleReport) {
  return report.outcome === 'done' && report.rows.every((row) => row.status === 'written' || row.status === 'unchanged');
}

/** Locate request emitted by the command palette; consumed once per token. */
export type LibrarySpotlight = { kind: LibraryKind; id: string; token: number };
export type LibraryMcpSpotlight = { id: string; token: number; source: 'connections' };
export type LibrarySkillSpotlight = { id: string; token: number; source: 'connections' };

export function LibraryPage({ managedTools = [], remoteTargetId = 'local', active = true, spotlight = null, mcpSpotlight = null, skillSpotlight = null, sectionIntent = null, onOpenConnections, onOpenToolSkills, onWorkbenchSession, onWorkbenchFailure }: { managedTools?: AdapterDescriptor[]; remoteTargetId?: string; active?: boolean; spotlight?: LibrarySpotlight | null; mcpSpotlight?: LibraryMcpSpotlight | null; skillSpotlight?: LibrarySkillSpotlight | null; sectionIntent?: { section: 'mcp' | 'skill'; token: number } | null; onOpenConnections?: () => void; onOpenToolSkills?: () => void; onWorkbenchSession?: (sessionId: string) => void; onWorkbenchFailure?: (failure: WorkbenchFailure) => void }) {
  const { t } = useTranslation();
  const kindName = (value: LibraryKind) => t(value === 'prompt' ? 'library.page.promptShort' : 'library.page.ruleShort');
  const [section, setSection] = useState<LibrarySection>('prompt');
  const [kind, setKind] = useState<LibraryKind>('prompt');
  const [search, setSearch] = useState('');
  const [createSignal, setCreateSignal] = useState(0);
  const [projectFilter, setProjectFilter] = useState('*');
  const [categoryFilter, setCategoryFilter] = useState('*');
  const remoteReads = useRemoteReads(remoteTargetId, JSON.stringify([section, kind, search]), active);
  const native = remoteReads.native;
  const hostReads = useRemoteReads(remoteTargetId, 'library-host', active);
  const hostNative = hostReads.native;
  const bindingContext = JSON.stringify([remoteTargetId, hostReads.identity, active]);
  const currentBindingContext = useRef(bindingContext); currentBindingContext.current = bindingContext;
  const bindingSequence = useRef(0);
  const [items, setItems] = useState<LibraryItem[]>([]);
  // `listLoaded` says the shown rows came from a successful read of this kind and
  // host; `listError` is the latest read failure. Together they keep a first
  // failure, a confirmed empty list and a failed refresh of older rows apart.
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState('');
  const [agentError, setAgentError] = useState<unknown>(null);
  const [listAttempt, setListAttempt] = useState(0);
  // Remote rows are per query; local rows stay while a new search is debounced.
  const listContext = JSON.stringify([remoteTargetId, remoteReads.identity, kind, remoteTargetId === 'local' ? '' : search]);
  useEffect(() => { setItems([]); setListLoaded(false); setListError(''); setAgentError(null); }, [listContext]);
  useEffect(() => { setAgentError(null); }, [remoteTargetId, remoteReads.identity, section]);
  const [counts, setCounts] = useState<Partial<Record<LibrarySection, number>>>({});
  // Sections whose count could not be read: the badge keeps the last value marked as stale, or says unknown.
  const [countsFailed, setCountsFailed] = useState<LibrarySection[]>([]);
  const [countStamp, setCountStamp] = useState(0);
  const [projects, setProjects] = useState<Project[]>([]);
  const [businessWorkspaces, setBusinessWorkspaces] = useState<BusinessWorkspace[]>([]);
  const [draft, setDraft] = useState<LibraryDraft | null>(null);
  const editor = useLibraryEditor(draft?.title);
  const [savedText, setSavedText] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(busy); busyRef.current = busy;
  const sharedToasts = useToastContext();
  const fallbackToasts = useToasts();
  const toasts = sharedToasts ?? fallbackToasts;
  const [listLoading, setListLoading] = useState(nativeAvailable);
  const [dialogError, setDialogError] = useState('');
  const [dialogNotice, setDialogNotice] = useState('');
  const [ruleReport, setRuleReport] = useState<RuleReport | null>(null);
  const [ruleConflict, setRuleConflict] = useState<{ rows: RuleSyncResult[]; hint: string; resolve: (replace: boolean) => void } | null>(null);
  const [tagText, setTagText] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [ruleBinding, setRuleBinding] = useState<{ context: string; rows: RulePlacement[] | null; loading: boolean; error: string }>({ context: '', rows: null, loading: false, error: '' });
  const binding = ruleBinding.context === bindingContext ? ruleBinding : { rows: null, loading: true, error: '' };
  const rulePlacements = binding.rows ?? [];
  const bindingsKnown = binding.rows !== null && !binding.loading && !binding.error;
  const [launchItem, setLaunchItem] = useState<LibraryItem | null>(null);
  const [launchTool, setLaunchTool] = useState('');
  /** The mode picked in the dialog; until then the launch settings decide. */
  const [pickedMode, setPickedMode] = useState<LaunchMode | null>(null);
  const { settings: launchSettings, unread: launchSettingsUnread, ready: launchSettingsReady } = useLaunchSettings(active);
  // Same choices as the workbench's new-session dialog: `__home`, `project:<id>` or `custom:<path>`.
  const [launchPlace, setLaunchPlace] = useState('__home');
  const [launchFolder, setLaunchFolder] = useState('');
  const [launchText, setLaunchText] = useState('');
  const [launchEnv, setLaunchEnv] = useState<LaunchEnvironmentSelection>(emptyEnvironmentSelection);
  const [skippedEnvKeys, setSkippedEnvKeys] = useState<string[]>([]);
  const [launchError, setLaunchError] = useState('');
  const [launchBusy, setLaunchBusy] = useState(false);
  // Agent roster for the launch dialog: only shown when the selected CLI
  // publishes agentLaunchAvailable. `null` while loading; a failed scan keeps
  // the picker on the default (no selection) instead of blocking the launch.
  const [launchAgents, setLaunchAgents] = useState<{ name: string; description: string }[] | null>(null);
  const [launchAgent, setLaunchAgent] = useState('');
  const agentRosterGeneration = useRef(0);
  // Host switching changes the execution target. Keep the same library/tool
  // choices as the local view; availability is resolved only when launching.
  const scopedTools = managedTools;
  // The agent roster follows the dialog's tool and working directory: a
  // project/custom directory merges the workspace scan with the global one
  // (the native roster holds both plus plugin agents), home lists global
  // only. Only main agents (launchable) join the picker. Remote hosts have
  // no roster read yet, so the picker stays local-only.
  useEffect(() => {
    const id = ++agentRosterGeneration.current;
    setLaunchAgent('');
    setLaunchAgents(null);
    const descriptor = scopedTools.find((item) => item.id === launchTool);
    if (!launchItem || remoteTargetId !== 'local' || !descriptor?.agentLaunchAvailable || descriptor.launchForm === 'desktop' || !nativeAvailable) return;
    const directory = launchPlace.startsWith('custom:') ? launchPlace.slice('custom:'.length) : launchPlace.startsWith('project:') ? projects.find((project) => project.id === launchPlace.slice('project:'.length))?.path ?? null : null;
    const targets: PluginTarget[] = directory
      ? [{ toolId: launchTool, scope: 'project', projectPath: directory, contextId: null }, { toolId: launchTool, scope: 'global', projectPath: null, contextId: null }]
      : [{ toolId: launchTool, scope: 'global', projectPath: null, contextId: null }];
    void Promise.all(targets.map((target) => native.scanNativeAgents(target)))
      .then((snapshots) => {
        if (agentRosterGeneration.current !== id) return;
        const seen = new Set<string>();
        const roster: { name: string; description: string }[] = [];
        for (const snapshot of snapshots) {
          for (const entry of snapshot.entries) {
            if (entry.builtin || !entry.enabled || entry.launchable !== true || seen.has(entry.name)) continue;
            seen.add(entry.name);
            roster.push({ name: entry.name, description: entry.description });
          }
        }
        setLaunchAgents(roster);
      })
      .catch(() => {
        if (agentRosterGeneration.current !== id) return;
        setLaunchAgents([]);
      });
    // scopedTools comes from the parent and projects re-resolve on change.
  }, [launchItem, launchTool, launchPlace, projects, native, scopedTools, remoteTargetId]);
  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedId, toasts.notice]);
  remoteReads.bindWriteDraft(draft ? `${draft.id ?? 'new'}:${draft.expectedVersion ?? ''}` : null);
  const [promptDirty, setPromptDirty] = useState(false);
  const [promptDiscard, setPromptDiscard] = useState(0);
  const [envDirty, setEnvDirty] = useState(false);
  const [envDiscard, setEnvDiscard] = useState(0);
  const dirty = promptDirty || envDirty || (!!draft && (JSON.stringify(draft) !== savedText || !!tagText.trim()));
  const latest = useRef(''); latest.current = JSON.stringify([kind, draft, active, busy]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function confirmCurrent(message: string, options: ConfirmationOptions = { title: t('common.app.leaveDirtyTitle'), confirmLabel: t('common.app.leaveDirtyConfirm') }) {
    const started = latest.current;
    return confirmAction(message, () => mounted.current && latest.current === started, options);
  }

  function showError(text: string) { toasts.showError(text); }
  function showNotice(text: string) { toasts.showNotice(text); }
  function showDialogError(text: string) { setDialogNotice(''); setDialogError(text); }
  function showDialogNotice(text: string) { setDialogError(''); setDialogNotice(text); }
  function clearDialogResult() { setDialogError(''); setDialogNotice(''); setRuleReport(null); }

  const reloadRulePlacements = useCallback(async (fresh = false) => {
    const context = bindingContext;
    const sequence = ++bindingSequence.current;
    const current = () => mounted.current && currentBindingContext.current === context && sequence === bindingSequence.current;
    setRuleBinding(previous => ({ context, rows: previous.context === context ? previous.rows : null, loading: true, error: '' }));
    try {
      let stale = false;
      const rows = remoteTargetId === 'local' ? await hostNative.listRulePlacements()
        : await hostNative.listRemoteRulePlacements(remoteTargetId, {
          fresh,
          swr: !fresh,
          onFreshness: state => { stale = state.stale; },
          onRevalidated: nextRows => {
            if (!current() || !Array.isArray(nextRows)) return;
            setRuleBinding({ context, rows: nextRows, loading: false, error: '' });
            setAgentError(null);
          },
          onRevalidateError: value => {
            if (!current()) return;
            if (extractRemoteAgentFailure(value)) setAgentError(value);
            setRuleBinding(previous => ({ context, rows: previous.context === context ? previous.rows : null, loading: false, error: t('library.page.bindingsFailed') }));
          },
        });
      if (!Array.isArray(rows)) throw new Error(t('library.page.bindingsFailed'));
      if (!current()) throw { reason: 'cancelled', message: t('library.page.bindingsUnknown') };
      setRuleBinding({ context, rows, loading: false, error: stale ? t('library.page.bindingsStale') : '' });
      if (!stale) setAgentError(null);
      if (stale) throw new Error(t('library.page.bindingsStale'));
      return rows;
    } catch (value) {
      if (current()) {
        if (extractRemoteAgentFailure(value)) setAgentError(value);
        setRuleBinding(previous => ({ context, rows: previous.context === context ? previous.rows : null, loading: false, error: t('library.page.bindingsFailed') }));
      }
      throw value;
    }
  }, [bindingContext, hostNative, remoteTargetId, t]);
  useEffect(() => {
    if (!nativeAvailable || !active) return;
    void reloadRulePlacements().catch(() => {});
    return () => { bindingSequence.current++; };
  }, [active, reloadRulePlacements]);
  useEffect(() => {
    if (!nativeAvailable || !active) return;
    if (remoteTargetId !== 'local') { setProjects([]); setBusinessWorkspaces([]); return; }
    let live = true;
    let generation = 0;
    let loadedAt = 0;
    void hostNative.listProjects().then(rows => { if (live) setProjects(rows); }).catch(value => { if (live) showError(formatFailure(value, t('library.page.projectsFailed'), t('library.page.projectsFailedNext'))); });
    const reloadWorkspaces = () => {
      const request = ++generation;
      loadedAt = Date.now();
      void hostNative.listBusinessWorkspaces().then(rows => { if (live && request === generation) setBusinessWorkspaces(Array.isArray(rows) ? rows : []); }).catch(() => {});
    };
    const focused = () => { if (Date.now() - loadedAt >= FOCUS_REFRESH_INTERVAL) reloadWorkspaces(); };
    reloadWorkspaces();
    window.addEventListener(WORKSPACES_CHANGED, reloadWorkspaces);
    window.addEventListener('focus', focused);
    return () => { live = false; generation++; window.removeEventListener(WORKSPACES_CHANGED, reloadWorkspaces); window.removeEventListener('focus', focused); };
  }, [active, remoteTargetId, hostNative]);
  useEffect(() => {
    if (!nativeAvailable || !active) return;
    let live = true;
    const markFailed = (sections: LibrarySection[]) => { if (live) setCountsFailed((previous) => [...new Set([...previous, ...sections])]); };
    const markRead = (next: Partial<Record<LibrarySection, number>>) => {
      if (!live) return;
      const read = Object.keys(next) as LibrarySection[];
      if (!read.length) return;
      setCounts((previous) => ({ ...previous, ...next }));
      setCountsFailed((previous) => previous.filter((id) => !read.includes(id)));
    };
    // Each section's count settles on its own: one failed read marks only that badge.
    const settle = (reads: Array<[LibrarySection, Promise<number>]>) => Promise.allSettled(reads.map(([, read]) => read)).then((results) => {
      const next: Partial<Record<LibrarySection, number>> = {};
      const failed: LibrarySection[] = [];
      let firstAgentFailure: unknown = null;
      results.forEach((result, index) => {
        const id = reads[index][0];
        if (result.status === 'fulfilled') next[id] = result.value;
        else {
          failed.push(id);
          if (!firstAgentFailure && extractRemoteAgentFailure(result.reason)) firstAgentFailure = result.reason;
        }
      });
      markRead(next);
      if (failed.length) markFailed(failed);
      if (firstAgentFailure && live) setAgentError(firstAgentFailure);
    });
    if (remoteTargetId !== 'local') {
      // MCP and Skill counts arrive from their own sections; a failed read is unknown, never zero.
      void settle([
        ['prompt', native.queryPrompts({ targetId: remoteTargetId }, { includeOtherScopes: true, limit: 1 }, {
          swr: true,
          onRevalidated: page => markRead({ prompt: page.total }),
          onRevalidateError: error => { if (live && extractRemoteAgentFailure(error)) setAgentError(error); },
        }).then(page => page.total)],
        ['rule', hostNative.listRemoteLibraryItems(remoteTargetId, 'rule', '', {
          swr: true,
          onRevalidated: rows => markRead({ rule: rows.length }),
          onRevalidateError: error => { if (live && extractRemoteAgentFailure(error)) setAgentError(error); },
        }).then((rows) => rows.length)],
      ]);
      return () => { live = false; };
    }
    void settle([
      ['prompt', native.queryPrompts({ targetId: null }, { includeOtherScopes: true, limit: 1 }).then(page => page.total)],
      ['rule', native.listLibraryItems('rule', null, '').then((rows) => rows.length)],
      ['env', native.queryEnvGroups({ includeOtherScopes: true, limit: 1 }).then((page) => page?.total ?? 0)],
      ['mcp', native.listMcpDefinitions().then((rows) => rows.filter((item) => item.inLibrary !== false).length)],
      ['skill', native.listSkillPackages().then((rows) => rows.filter((item) => item.inLibrary !== false).length)],
    ]);
    return () => { live = false; };
  }, [active, countStamp, remoteTargetId, hostNative]);
  useEffect(() => {
    // The editor/launch draft owns its own copy; the hidden list need not retain every body.
    if (!active || section !== 'rule') { setItems([]); setListLoaded(false); setListError(''); return; }
    if (!nativeAvailable) return;
    let live = true;
    const controller = new AbortController();
    setListLoading(true);
    // Search keystrokes debounce like Records (180ms) so fast typing merges into one
    // native query; clearing the field skips the delay and restores the full list at once.
    const timer = window.setTimeout(() => {
      const applyResult = (result: LibraryItem[]) => {
        if (!live) return;
        setItems(result); setListLoaded(true); setListError(''); setListLoading(false); setAgentError(null);
        // An unsearched read is the whole list of this kind, so it also settles that tab's count.
        if (!search) { setCounts((previous) => previous[kind] === result.length ? previous : { ...previous, [kind]: result.length }); setCountsFailed((previous) => previous.includes(kind) ? previous.filter((id) => id !== kind) : previous); }
      };
      const applyFailure = (value: unknown) => {
        if (!live) return;
        setListLoading(false);
        if (extractRemoteAgentFailure(value)) setAgentError(value);
        setListError(formatFailure(value, t('library.page.listFailed'), t('library.page.listRetryNext')));
      };
      const read = remoteTargetId === 'local'
        ? native.listLibraryItems(kind, null, search)
        : native.listRemoteLibraryItems(remoteTargetId, kind, search, {
          signal: controller.signal,
          swr: true,
          onRevalidated: applyResult,
          onRevalidateError: applyFailure,
        });
      void read.then(applyResult)
        // The failure stays beside the list with its own retry; older rows of the same list are kept.
        .catch(applyFailure);
    }, search ? 180 : 0);
    return () => { live = false; controller.abort(); window.clearTimeout(timer); };
  }, [active, section, kind, search, remoteTargetId, remoteReads.identity, listAttempt]);
  // Spotlight from the command palette: settle the section and filters first, then
  // open the entry's edit dialog (its view/copy surface) once the list shows it.
  // Waiting is event-driven: the reveal simply fires when a matching item arrives.
  const revealedSpotlight = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !spotlight || revealedSpotlight.current === spotlight.token) return;
    if (section !== spotlight.kind) { void openSection(spotlight.kind); return; }
    if (spotlight.kind === 'prompt') return;
    if (search || projectFilter !== '*' || categoryFilter !== '*') { setSearch(''); setProjectFilter('*'); setCategoryFilter('*'); return; }
    const item = items.find((entry) => entry.id === spotlight.id);
    if (!item) return;
    revealedSpotlight.current = spotlight.token;
    pickCurrent(item.id);
    document.querySelector<HTMLElement>(`[data-library-id="${CSS.escape(spotlight.id)}"]`)?.scrollIntoView({ block: 'center' });
    void choose(item);
  }, [spotlight?.id, spotlight?.kind, spotlight?.token, active, section, search, projectFilter, categoryFilter, items]);

  const revealedMcpSpotlight = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !mcpSpotlight || revealedMcpSpotlight.current === mcpSpotlight.token) return;
    if (section !== 'mcp') { void openSection('mcp'); return; }
    revealedMcpSpotlight.current = mcpSpotlight.token;
  }, [active, mcpSpotlight?.token, section]);

  const revealedSkillSpotlight = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !skillSpotlight || revealedSkillSpotlight.current === skillSpotlight.token) return;
    if (section !== 'skill') { void openSection('skill'); return; }
    revealedSkillSpotlight.current = skillSpotlight.token;
  }, [active, skillSpotlight?.token, section]);

  const revealedSectionIntent = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !sectionIntent || revealedSectionIntent.current === sectionIntent.token) return;
    revealedSectionIntent.current = sectionIntent.token;
    if (section !== sectionIntent.section) void openSection(sectionIntent.section);
  }, [active, sectionIntent?.section, sectionIntent?.token, section]);

  // Tags come from the rows on screen; the active tag stays listed even when the current
  // (searched) rows no longer carry it, so the filter never looks unset while it still applies.
  const categories = useMemo(() => Array.from(new Set([
    ...items.flatMap((item) => tagsOf(item.category)),
    ...(categoryFilter === '*' ? [] : [categoryFilter]),
  ])).sort(), [items, categoryFilter]);
  const shown = items.filter((item) => (projectFilter === '*' || (projectFilter === 'global' ? !item.projectId : item.projectId === projectFilter))
    && (categoryFilter === '*' || tagsOf(item.category).includes(categoryFilter)));

  const [current, pickCurrent] = useLibraryCurrent(shown);

  async function canReplace() {
    if (busyRef.current) return false;
    const allowed = !dirty || await confirmCurrent(t('library.page.confirmDiscard'));
    return allowed && !busyRef.current;
  }
  async function choose(item: LibraryItem) {
    if (!await canReplace()) return;
    const next = edit(item);
    setDraft(next); setSavedText(JSON.stringify(next)); setTagText(''); toasts.setError(null); toasts.setNotice(null); clearDialogResult();
  }
  async function start(kind: LibraryKind) {
    if (!await canReplace()) return;
    const next = empty(kind);
    setDraft(next); setSavedText(JSON.stringify(next)); setTagText(''); toasts.setError(null); toasts.setNotice(null); clearDialogResult();
  }
  async function openSection(next: LibrarySection) {
    if (next === section || !await canReplace()) return;
    setPromptDiscard(value => value + 1); setPromptDirty(false);
    setEnvDiscard(value => value + 1); setEnvDirty(false);
    setSection(next); setDraft(null); setSavedText(''); toasts.setNotice(null); toasts.setError(null); clearDialogResult();
    if (next === 'prompt' || next === 'rule') { setKind(next); setCategoryFilter('*'); }
  }
  const refreshSequence = useRef(0);
  useEffect(() => () => { refreshSequence.current++; }, [remoteTargetId, kind, search, active]);
  async function refresh(nextKind = kind) {
    remoteReads.rebaseWriteAction();
    const sequence = ++refreshSequence.current;
    const items = await (remoteTargetId === 'local' ? native.listLibraryItems(nextKind, null, search) : native.listRemoteLibraryItems(remoteTargetId, nextKind, search, { fresh: true }));
    if (sequence === refreshSequence.current && mounted.current) { setItems(items); setListLoaded(true); setListError(''); }
  }
  function keepSaved(saved: LibraryItem) {
    setItems((current) => current.some((item) => item.id === saved.id) ? current.map((item) => item.id === saved.id ? saved : item) : [saved, ...current]);
  }
  function withTags(base: LibraryDraft, raw: string): LibraryDraft {
    const incoming = tagsOf(raw);
    if (!incoming.length) return base;
    const merged = [...tagsOf(base.category)];
    for (const tag of incoming) {
      if (!merged.includes(tag)) merged.push(tag);
    }
    const category = categoryOf(merged);
    return category.length <= 80 ? { ...base, category } : base;
  }
  function projectTargetGroups(placements: RulePlacement[], ruleId: string) {
    const grouped = new Map<string, string[]>();
    for (const item of placements) {
      if (item.ruleId !== ruleId || item.scope !== 'project' || !item.projectPath) continue;
      const list = grouped.get(item.projectPath) ?? [];
      if (!list.includes(item.toolId)) list.push(item.toolId);
      grouped.set(item.projectPath, list);
    }
    return [...grouped.entries()].map(([projectPath, toolIds]) => ({ projectPath, toolIds }));
  }
  function confirmRuleConflicts(conflictRows: RuleSyncResult[], hint: string): Promise<boolean> {
    const started = latest.current;
    return new Promise((resolve) => {
      setRuleConflict({
        rows: conflictRows,
        hint,
        resolve: (replace) => {
          setRuleConflict(null);
          resolve(replace && mounted.current && latest.current === started);
        },
      });
    });
  }
  async function save() {
    if (!draft || busy || !nativeAvailable || (draft.kind === 'rule' && !bindingsKnown)) return;
    const candidate = tagText.trim() ? withTags(draft, tagText) : draft;
    if (tagText.trim()) { setDraft(candidate); setTagText(''); }
    setBusy(true); clearDialogResult();
    try {
      // Resolve actual bindings before committing the body. Unknown or stale
      // bindings must never turn a bound rule into a save without distribution.
      const placements = candidate.kind === 'rule' ? await reloadRulePlacements(true) : [];
      const saved = await (remoteTargetId === 'local' ? native.saveLibraryItem(candidate) : native.saveRemoteLibraryItem(remoteTargetId, candidate));
      setCountStamp((value) => value + 1);
      const next = edit(saved);
      setDraft(next); setSavedText(JSON.stringify(next));
      // The list read only refreshes what is shown. It never decides whether the
      // verified targets of a saved rule are updated.
      let listFailure = '';
      try { await refresh(); }
      catch (value) { keepSaved(saved); listFailure = listFailureAfterSave(value); }
      const boundGlobal = saved.kind === 'rule' && globalTargets(placements, saved.id).length > 0;
      const boundProjects = saved.kind === 'rule' ? projectTargetGroups(placements, saved.id) : [];
      const bound = boundGlobal || boundProjects.length > 0;
      const report = bound
        ? {
          ...(boundGlobal
            ? await distributeRule(saved.id, saved.version, globalTargets(placements, saved.id))
            : { context: bindingContext, ruleId: saved.id, version: saved.version, outcome: 'done' as const, globalOutcome: 'done' as const, rows: [], detail: '', globalDetail: '', readback: 'ok' as const }),
          projectTargets: boundProjects,
        }
        : null;
      if (report) setRuleReport(report);
      const savedMessage = t(remoteTargetId === 'local' ? 'library.page.saved' : 'library.page.remoteSaved');
      if (listFailure) {
        toasts.showMixed(savedMessage, listFailure);
        setDialogNotice(savedMessage);
        setDialogError(listFailure);
        return;
      }
      // Partial, declined, failed, unconfirmed or pending project target updates keep the dialog open.
      if (report && !(ruleReportSettled(report) && report.readback === 'ok' && !report.projectTargets?.length)) return;
      setDraft(null); setSavedText(''); clearDialogResult();
      showNotice(report ? report.rows.length ? t('library.page.ruleSavedTargets', { count: report.rows.length }) : t('library.page.ruleSaved') : savedMessage);
    } catch (value) { if (extractRemoteAgentFailure(value)) setAgentError(value); showDialogError(formatFailure(value, t('library.page.saveFailed'), t('library.page.saveFailedNext'))); }
    finally { setBusy(false); }
  }
  function globalTargets(placements: RulePlacement[], ruleId: string) {
    return placements.filter((item) => item.ruleId === ruleId && item.scope === 'global').map((item) => item.toolId);
  }
  function ruleFailure(value: unknown, hint = t('library.page.ruleFailedHint')) {
    const raw = value && typeof value === 'object' && 'message' in value ? String(value.message) : t('library.page.writeIncomplete');
    const detail = raw.trim().replace(/[。！？\s]+$/, '') || t('library.page.writeIncomplete');
    return t('library.page.ruleFailed', { detail, hint });
  }
  function ruleTargetsFailure(value: unknown) {
    const raw = value && typeof value === 'object' && 'message' in value ? String(value.message) : '';
    const detail = raw.trim().replace(/[。！？\s]+$/, '') || t('library.page.writeIncomplete');
    return t('library.page.ruleTargetsError', { detail });
  }
  function syncRuleSelection(id: string, version: number, toolIds: string[], scope: Scope, projectPath: string | null, allowReplace: boolean) {
    const selection = { toolIds, scope, projectPath, allowReplace };
    return remoteTargetId === 'local'
      ? native.syncRuleClients(id, version, selection)
      : native.syncRemoteRuleClients(remoteTargetId, id, version, selection);
  }
  /** Distributes one saved rule version to its complete expected global target set.
   * The selection is the whole set: submitting only failed targets would unbind the rest. */
  async function distributeRule(id: string, version: number, toolIds: string[]): Promise<RuleReport> {
    const context = bindingContext;
    let outcome: RuleReport['outcome'] = 'done';
    let rows: RuleSyncResult[] = [];
    let detail = '';
    try {
      const first = await syncRuleSelection(id, version, toolIds, 'global', null, false);
      rows = Array.isArray(first) ? first : [];
      if (rows.some((item) => item.status === 'conflict')) {
        // A declined replacement writes nothing: the native call returns conflicts before any write.
        if (!await confirmRuleConflicts(rows.filter((item) => item.status === 'conflict'), t('library.page.confirmReplace'))) {
          return { context, ruleId: id, version, outcome: 'kept', globalOutcome: 'kept', rows, detail: '', globalDetail: '', readback: 'skipped' };
        }
        const replaced = await syncRuleSelection(id, version, toolIds, 'global', null, true);
        rows = Array.isArray(replaced) ? replaced : [];
      }
    } catch (value) { outcome = 'error'; detail = ruleTargetsFailure(value); }
    // Any attempt may have written: the marks follow a fresh read, never the request.
    let readback: RuleReport['readback'] = 'ok';
    try { await reloadRulePlacements(true); }
    catch { readback = 'failed'; }
    return { context, ruleId: id, version, outcome, globalOutcome: outcome, rows, detail, globalDetail: detail, readback };
  }
  /** Retries the saved version without saving the body again. A changed rule or
   * unreadable targets stop before any write; the current full target set is re-read. */
  async function retryRuleTargets() {
    const report = ruleReport;
    if (!report || !draft || busyRef.current || dirty || draft.id !== report.ruleId || report.context !== bindingContext) return;
    setBusy(true); setDialogError(''); setDialogNotice('');
    try {
      let current: LibraryItem | undefined;
      let placements: RulePlacement[];
      try {
        remoteReads.rebaseWriteAction();
        const rows = await (remoteTargetId === 'local' ? native.listLibraryItems('rule', null, '') : native.listRemoteLibraryItems(remoteTargetId, 'rule', '', { fresh: true }));
        current = rows.find((item) => item.id === report.ruleId);
        if (!current || current.version !== report.version) {
          setRuleReport({ ...report, note: 'outdated' });
          void refresh().catch(() => {});
          return;
        }
        placements = await reloadRulePlacements(true);
      } catch {
        setRuleReport({ ...report, note: 'checkFailed' });
        return;
      }
      const next = await distributeRule(report.ruleId, report.version, globalTargets(placements, report.ruleId));
      const pendingProjects = report.projectTargets?.length
        ? projectTargetGroups(placements, report.ruleId).filter((group) =>
          report.projectTargets!.some((pending) => samePath(pending.projectPath, group.projectPath)))
        : [];
      setRuleReport({ ...next, projectTargets: pendingProjects });
    } finally { setBusy(false); }
  }
  async function syncProjectRuleTargets() {
    const report = ruleReport;
    if (!report || !draft || busyRef.current || dirty || draft.id !== report.ruleId || report.context !== bindingContext || !report.projectTargets?.length) return;
    setBusy(true); setDialogError(''); setDialogNotice('');
    try {
      const syncedRows: RuleSyncResult[] = [];
      const remainingProjects: Array<{ projectPath: string; toolIds: string[] }> = [];
      let batchOutcome: RuleReport['outcome'] = 'done';
      let detail = '';
      for (const group of report.projectTargets) {
        try {
          let rows = await syncRuleSelection(report.ruleId, report.version, group.toolIds, 'project', group.projectPath, false);
          rows = Array.isArray(rows) ? rows : [];
          if (rows.some((item) => item.status === 'conflict')) {
            const accepted = await confirmRuleConflicts(rows.filter((item) => item.status === 'conflict'), t('library.page.confirmReplace'));
            if (!accepted) {
              batchOutcome = mergeRuleOutcome(batchOutcome, 'kept');
              syncedRows.push(...rows);
              remainingProjects.push(group);
              continue;
            }
            rows = await syncRuleSelection(report.ruleId, report.version, group.toolIds, 'project', group.projectPath, true);
            rows = Array.isArray(rows) ? rows : [];
          }
          syncedRows.push(...rows);
          const groupSettled = (group.toolIds.length === 0 || rows.length > 0) && rows.every((row) => row.status === 'written' || row.status === 'unchanged');
          if (!groupSettled) remainingProjects.push(group);
        } catch (value) {
          batchOutcome = mergeRuleOutcome(batchOutcome, 'error');
          const nextDetail = ruleTargetsFailure(value);
          detail = detail && detail !== nextDetail ? `${detail} ${nextDetail}` : nextDetail;
          remainingProjects.push(group);
        }
      }
      let readback: RuleReport['readback'] = 'ok';
      try { await reloadRulePlacements(true); } catch { readback = 'failed'; }
      const baseOutcome = report.globalOutcome ?? report.outcome;
      const baseDetail = report.globalDetail ?? report.detail;
      const mergedOutcome = mergeRuleOutcome(baseOutcome, batchOutcome);
      const mergedDetail = baseDetail && detail && baseDetail !== detail
        ? `${baseDetail} ${detail}`
        : detail || baseDetail;
      setRuleReport({
        ...report,
        outcome: mergedOutcome,
        globalOutcome: baseOutcome,
        rows: mergeRuleRows(report.rows, syncedRows),
        detail: mergedDetail,
        globalDetail: baseDetail,
        readback,
        projectTargets: remainingProjects,
      });
    } finally { setBusy(false); }
  }
  async function toggleRule(item: LibraryItem, toolId: string, scope: Scope, projectPath: string | null) {
    remoteReads.beginWriteAction();
    if (busy || !bindingsKnown) return;
    const current = rulePlacements.filter((place) => place.ruleId === item.id && place.scope === scope && (scope === 'global' || samePath(place.projectPath, projectPath))).map((place) => place.toolId);
    const next = current.includes(toolId) ? current.filter((id) => id !== toolId) : [...current, toolId];
    const toolName = scopedTools.find((tool) => tool.id === toolId)?.name ?? toolId;
    const where = scope === 'project' ? t('library.page.whereScope', { scope: scopeLabel(scope, projectPath, projects) }) : '';
    setBusy(true); toasts.setError(null); toasts.setNotice(null);
    try {
      let rows = await syncRuleSelection(item.id, item.version, next, scope, projectPath, false);
      rows = Array.isArray(rows) ? rows : [];
      if (rows.some((row) => row.status === 'conflict')) {
        if (!await confirmRuleConflicts(rows.filter((row) => row.status === 'conflict'), t('library.page.confirmReplaceTool', { title: item.title, tool: toolName }))) return;
        rows = await syncRuleSelection(item.id, item.version, next, scope, projectPath, true);
        rows = Array.isArray(rows) ? rows : [];
      }
      const failed = rows.find((row) => row.status === 'failed');
      if (failed) { showError(ruleFailure({ message: failed.detail }, t('library.page.ruleFailedRetryIcon'))); return; }
      try { await reloadRulePlacements(true); }
      catch { showError(t('library.page.bindingsAfterWrite')); return; }
      showNotice(next.includes(toolId) ? t('library.page.written', { where, tool: toolName }) : t('library.page.removed', { where, tool: toolName }));
    } catch (value) { if (extractRemoteAgentFailure(value)) setAgentError(value); showError(ruleFailure(value, t('library.page.ruleFailedRetryIcon'))); }
    finally { setBusy(false); }
  }
  /** YOLO for a launch from the library: a conversation follows its ACP entry's own
   *  YOLO declaration, a terminal the adapter's YOLO arguments. */
  function yoloFor(descriptor: AdapterDescriptor | undefined, settings: LaunchSettings | null, desktop = descriptor?.launchForm === 'desktop') {
    const interaction = !desktop && settings?.interaction === 'acp' && !settings?.interactionError ? 'acp' : 'terminal';
    return launchYoloSupport(descriptor, interaction).available;
  }
  function launchModeFor(settings: LaunchSettings | null, place: string, descriptor: AdapterDescriptor | undefined) {
    return preferredLaunchMode(settings, place.startsWith('project:') ? 'project' : 'cli', yoloFor(descriptor, settings));
  }
  function openLaunch(item: LibraryItem) {
    const initialTool = scopedTools[0]?.id ?? '';
    const initialPlace = item.projectId && projects.some((project) => project.id === item.projectId && project.available) ? `project:${item.projectId}` : '__home';
    setLaunchItem(item);
    setLaunchText(item.body);
    setLaunchTool(initialTool);
    setLaunchPlace(initialPlace);
    setLaunchEnv(emptyEnvironmentSelection());
    setPickedMode(null);
    setLaunchError('');
    // Reads once more when the last read failed; the dialog follows what it finds.
    if (nativeAvailable) void launchSettingsReady();
  }
  const businessRepositoryOptions = useMemo(() => {
    if (remoteTargetId !== 'local') return [];
    const options: Array<{ value: string; label: string; detail: string; worktree: boolean; workspaceId: string; workspaceName: string; selection: WorkspaceSelection }> = [];
    const seen = new Set<string>();
    for (const workspace of businessWorkspaces) {
      const repositories = [...workspace.repositories].sort((a, b) => Number(b.favorite) - Number(a.favorite));
      for (const repository of repositories) {
        const location = repository.locations.find((item) => item.available && item.path);
        if (!location) continue;
        for (const [path, place] of repositoryPlaces(repository, t('workspaces.mainCheckout'), t('workspaces.worktreeKind'))) {
          if (seen.has(path)) continue;
          seen.add(path);
          options.push({
            value: `custom:${path}`,
            label: place.main ? repository.name : `${repository.name} · ${place.label}`,
            detail: shortPath(displayPath(path)),
            worktree: !place.main,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            selection: { workspaceId: workspace.id, repositoryId: repository.id, directory: path, projectId: location.projectId, label: `${workspace.name} / ${repository.name}` },
          });
        }
      }
    }
    return options;
  }, [businessWorkspaces, remoteTargetId, t]);
  async function startSession() {
    if (!launchItem || !launchTool || launchBusy) return;
    setLaunchBusy(true); setLaunchError('');
    const selectedDescriptor = scopedTools.find((item) => item.id === launchTool);
    const desktop = selectedDescriptor?.launchForm === 'desktop';
    const repoOption = !desktop && remoteTargetId === 'local' ? businessRepositoryOptions.find((option) => option.value === launchPlace) : undefined;
    const projectId = !desktop ? (repoOption?.selection.projectId ?? (launchPlace.startsWith('project:') ? launchPlace.slice('project:'.length) : null)) : null;
    // Desktop apps open without a directory, as on the home page.
    const directory = !desktop ? (repoOption?.selection.directory ?? (launchPlace.startsWith('custom:') ? launchPlace.slice('custom:'.length) : null)) : null;
    const shownMode = pickedMode ?? launchModeFor(launchSettings, launchPlace, selectedDescriptor);
    const { settings, unread } = await launchSettingsReady();
    // YOLO only when the dialog shows it, and unless it was picked only while the settings still say so.
    const wantsYolo = shownMode === 'yolo' && (pickedMode ?? launchModeFor(settings, launchPlace, selectedDescriptor)) === 'yolo';
    const mode: LaunchMode = wantsYolo && yoloFor(selectedDescriptor, settings, desktop) ? 'yolo' : 'normal';
    const unreadNote = unread ? t(mode === 'yolo' ? 'home.launcher.settingsUnreadYolo' : 'home.launcher.settingsUnread') : '';
    const environment = normalizeEnvironmentSelection(launchEnv);
    const request = { ...(repoOption ? { workspaceId: repoOption.selection.workspaceId, repositoryId: repoOption.selection.repositoryId } : {}), toolId: launchTool, projectId, sessionId: null, mode, directory, initialPrompt: launchText, worktreeIntent: repoOption ? 'given' as const : unread && !desktop && remoteTargetId === 'local' ? 'preference' as const : worktreeIntentForNewWorkbench(settings, { desktop }), agent: selectedDescriptor?.agentLaunchAvailable && launchAgent ? launchAgent : null, interaction: (settings?.interaction ?? launchSettings?.interaction) === 'acp' ? 'acp' as const : null, ...(environment ? { environment } : {}) };
    try {
      const result = await native.launchCli(request);
      const skippedKeys = extractSkippedProtectedKeys(result.envSummary);
      setSkippedEnvKeys(skippedKeys);
      const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
      const warningParts = [unreadNote, skippedNotice].filter(Boolean);
      const opened = workbenchSessionId(result);
      setLaunchItem(null);
      if (opened) {
        if (warningParts.length) toasts.showWarning(warningParts.join('\n'));
        onWorkbenchSession?.(opened);
        return;
      }
      const baseText = desktop ? t('home.tools.launchedDesktop', { name: selectedDescriptor?.name ?? launchTool }) : t('library.page.sessionStarted');
      if (skippedNotice || (unreadNote && !desktop)) toasts.showWarning([baseText, ...warningParts].join(' '));
      else showNotice(baseText);
    } catch (value) {
      if (await failedInWorkbench(desktop)) {
        setLaunchItem(null);
        onWorkbenchFailure?.({ detail: formatFailure(value, t('library.page.sessionFailed'), t('library.page.sessionFailedNext')), retry: { kind: 'launch', request } });
        return;
      }
      setLaunchError(formatFailure(value, t('library.page.sessionFailed'), t('library.page.sessionFailedNext')));
    }
    finally { setLaunchBusy(false); }
  }
  async function pickLaunchFolder() {
    try {
      const picked = await open({ directory: true, multiple: false, title: t('sessions.pickFolder') });
      if (typeof picked === 'string' && picked.trim()) { setLaunchFolder(picked.trim()); setLaunchPlace(`custom:${picked.trim()}`); }
    } catch { /* Folder dialog cancellation needs no feedback. */ }
  }
  const launchPlaces: FilterSelectOption[] = [
    { value: '__home', label: t('sessions.workspaceHome'), icon: <Icon name="home" size={14} /> },
    ...businessRepositoryOptions.flatMap(({ value, label, detail, worktree, workspaceId, workspaceName }, index, all) => [
      ...(index === 0 || all[index - 1].workspaceId !== workspaceId ? [{ value: `group:${workspaceId}`, label: workspaceName, group: true, icon: <Icon name="package" size={14} /> }] : []),
      { value, label, detail, parent: `group:${workspaceId}`, keywords: workspaceName, triggerLabel: label === workspaceName ? undefined : `${workspaceName} / ${label}`, icon: <Icon name={worktree ? 'gitWorktree' : 'branch'} size={14} /> },
    ]),
    ...projects.filter((project) => project.available && (!project.workspaceBacked || launchPlace === `project:${project.id}`)).map((project) => ({ value: `project:${project.id}`, label: project.name, detail: project.path ? shortPath(displayPath(project.path)) : undefined, icon: <Icon name="folder" size={14} /> })),
    ...(launchFolder && !businessRepositoryOptions.some((option) => option.value === `custom:${launchFolder}`) ? [{ value: `custom:${launchFolder}`, label: shortPath(displayPath(launchFolder)), detail: displayPath(launchFolder), icon: <Icon name="folder" size={14} /> }] : []),
  ];
  async function duplicateItem(item: LibraryItem) {
    if (busy || !nativeAvailable) return;
    setBusy(true); toasts.setError(null); toasts.setNotice(null);
    try {
      let title = `${item.title}${t('tools.workspace.copySuffix')}`;
      let suffix = 2;
      while (items.some((entry) => entry.title === title)) title = `${item.title}${t('tools.workspace.copySuffix')} ${suffix++}`;
      const copyDraft: LibraryDraft = { id: null, kind: item.kind, title, body: item.body, category: item.category, projectId: item.projectId, expectedVersion: null };
      const saved = await (remoteTargetId === 'local' ? native.saveLibraryItem(copyDraft) : native.saveRemoteLibraryItem(remoteTargetId, copyDraft));
      setCountStamp((value) => value + 1);
      try { await refresh(); }
      catch { keepSaved(saved); }
      showNotice(t('library.resources.duplicated', { name: saved.title }));
    } catch (value) { if (extractRemoteAgentFailure(value)) setAgentError(value); showError(formatFailure(value, t('library.page.saveFailed'), t('library.page.saveFailedNext'))); }
    finally { setBusy(false); }
  }
  async function removeItem(item: LibraryItem) {
    if (busy || !nativeAvailable || !await confirmCurrent(t('library.page.confirmDelete', { title: item.title }), { title: t('library.page.deleteTitle'), confirmLabel: t('library.page.deleteAction'), destructive: true })) return;
    setBusy(true); toasts.setError(null); toasts.setNotice(null);
    try {
      if (remoteTargetId === 'local') await native.deleteLibraryItem(item.id, item.version);
      else await native.deleteRemoteLibraryItem(remoteTargetId, item.id, item.version);
      setCountStamp((value) => value + 1);
      try { await refresh(); }
      catch (value) {
        setItems((current) => current.filter((entry) => entry.id !== item.id));
        toasts.showMixed(t('library.page.deleted'), formatFailure(value, t('library.page.listFailed'), t('library.page.listNext')));
        return;
      }
      showNotice(t(remoteTargetId === 'local' ? 'library.page.deleted' : 'library.page.remoteDeleted'));
    } catch (value) { if (extractRemoteAgentFailure(value)) setAgentError(value); showError(formatFailure(value, t('library.page.deleteFailed'), t('library.page.deleteFailedNext'))); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!draft?.id || draft.expectedVersion === null || busy || !await confirmCurrent(t('library.page.confirmDelete', { title: draft.title }), { title: t('library.page.deleteTitle'), confirmLabel: t('library.page.deleteAction'), destructive: true })) return;
    setBusy(true); clearDialogResult();
    try {
      if (remoteTargetId === 'local') await native.deleteLibraryItem(draft.id, draft.expectedVersion);
      else await native.deleteRemoteLibraryItem(remoteTargetId, draft.id, draft.expectedVersion);
      setCountStamp((value) => value + 1);
      setDraft(null); setSavedText('');
      try { await refresh(); }
      catch (value) {
        toasts.showMixed(t('library.page.deleted'), formatFailure(value, t('library.page.listFailed'), t('library.page.listNext')));
        return;
      }
      showNotice(t(remoteTargetId === 'local' ? 'library.page.deleted' : 'library.page.remoteDeleted'));
    } catch (value) { if (extractRemoteAgentFailure(value)) setAgentError(value); showDialogError(formatFailure(value, t('library.page.deleteFailed'), t('library.page.deleteFailedNext'))); }
    finally { setBusy(false); }
  }
  async function copy(text: string, surface: 'page' | 'dialog' = 'page', itemId: string | null = null) {
    if (surface === 'dialog') { setDialogError(''); setDialogNotice(''); }
    else { toasts.setNotice(null); toasts.setError(null); setCopiedId(null); }
    try {
      if (!await writeClipboard(text)) throw new Error('clipboard');
      if (surface === 'dialog') showDialogNotice(copiedText());
      else { showNotice(copiedText()); setCopiedId(itemId); }
    } catch {
      if (surface === 'dialog') showDialogError(t('library.page.copyFailed'));
      else showError(t('library.page.copyFailed'));
    }
  }
  function setTags(next: string[]) {
    if (!draft) return;
    const category = categoryOf(next);
    // The store keeps at most 80 characters of tags; removing one always goes through.
    if (category.length <= 80 || category.length < draft.category.length) setDraft({ ...draft, category });
  }

  if (!nativeAvailable) return <EmptyState icon="library" title={t('library.page.nativeOnly')} />;
  function bindingFeedback() {
    if (bindingsKnown) return null;
    return <StatusBanner tone={binding.error && binding.rows === null ? 'error' : 'warning'} action={!binding.loading && <Button size="sm" onClick={() => { void reloadRulePlacements(true).catch(() => {}); }}>{t('library.page.retryBindings')}</Button>}>
      {binding.loading ? t('library.page.bindingsLoading') : t(binding.rows === null ? 'library.page.bindingsFailed' : 'library.page.bindingsStale')}
    </StatusBanner>;
  }
  /** Save-and-distribute result for the open rule: the saved body, each target and what is still open. */
  function ruleResult() {
    const report = ruleReport && ruleReport.context === bindingContext && draft?.id === ruleReport.ruleId ? ruleReport : null;
    if (!report) return null;
    const count = (status: RuleSyncResult['status']) => report.rows.filter((row) => row.status === status).length;
    // A later successful placement read settles a failed readback; until then the state is pending.
    const unconfirmed = report.readback === 'failed' && !bindingsKnown;
    const rowsSettled = ruleReportSettled(report);
    const projectPending = report.projectTargets?.length ?? 0;
    const settled = rowsSettled && !unconfirmed && !report.note && projectPending === 0;
    // Every target reported success and only the follow-up placement read failed: nothing went wrong yet,
    // the result is just unconfirmed, so it reads as a neutral pending state rather than a warning.
    const pending = !settled && rowsSettled && (unconfirmed || projectPending > 0) && !report.note;
    const tone = settled ? undefined : pending ? 'pending' : 'warning';
    const retryable = report.note ? report.note === 'checkFailed' : !rowsSettled;
    const parts = (['written', 'unchanged', 'failed', 'conflict'] as const).filter((status) => count(status) > 0)
      .map((status) => t(`library.page.ruleTargetCount.${status}`, { count: count(status) }));
    const notes: string[] = [];
    if (report.note === 'outdated') notes.push(t('library.page.ruleTargetsOutdated'));
    if (report.note === 'checkFailed') notes.push(t('library.page.ruleTargetsCheckFailed'));
    if (report.outcome === 'kept') notes.push(t('library.page.ruleTargetsKept'));
    if (report.outcome === 'error') notes.push(report.detail);
    if (report.outcome === 'done' && !rowsSettled) notes.push(t('library.page.ruleTargetsPartial'));
    if (unconfirmed) notes.push(t(rowsSettled ? 'library.page.bindingsAfterWrite' : 'library.page.ruleTargetsPending'));
    if (projectPending > 0) {
      const names = report.projectTargets!.map((group) => scopeLabel('project', group.projectPath, projects)).join('、');
      notes.push(t('library.page.ruleProjectTargetsPending', { count: projectPending, projects: names }));
    }
    const toolName = (toolId: string) => scopedTools.find((tool) => tool.id === toolId)?.name ?? toolId;
    return <section className={styles.result} data-tone={tone} role="status" aria-label={t('library.page.ruleResultAria')} data-rule-result>
      <div className={styles.resultHead}><Icon name={settled ? 'check' : pending ? 'clock' : 'alert'} size={16} />{pending && <span className={styles.pendingBadge} data-rule-pending>{t('library.page.rulePendingBadge')}</span>}<span>{t('library.page.ruleBodySaved')}{report.rows.length ? ` ${t('library.page.ruleTargetsSummary', { total: report.rows.length, parts: parts.join(t('library.page.ruleTargetJoin')) })}` : ''}</span>
        {projectPending > 0 && <Button size="sm" variant="primary" icon={<Icon name="refresh" size={14} />} disabled={busy || dirty} title={dirty ? t('library.page.ruleRetryDirty') : undefined} onClick={() => void syncProjectRuleTargets()}>{t('library.page.ruleSyncProjectTargets')}</Button>}
        {retryable && <Button size="sm" icon={<Icon name="refresh" size={14} />} disabled={busy || dirty} title={dirty ? t('library.page.ruleRetryDirty') : undefined} onClick={() => void retryRuleTargets()}>{t('library.page.ruleRetry')}</Button>}
      </div>
      {notes.map((note) => <p className={styles.resultText} key={note}>{note}</p>)}
      {report.rows.length > 0 && <ul className={styles.resultList}>{report.rows.map((row, index) => <li key={`${row.toolId}:${row.path ?? ''}:${index}`} data-state={row.status}>
        <Icon name={row.status === 'written' || row.status === 'unchanged' ? 'check' : 'alert'} size={14} />
        <strong title={toolName(row.toolId)}>{toolName(row.toolId)}</strong>
        <span className={styles.resultState}>{t(`library.page.ruleTargetState.${row.status}`)}</span>
        {row.path && <small className={styles.resultPath} title={displayPath(row.path)}><BreakablePath path={displayPath(row.path)} /></small>}
        {(row.status === 'failed' || row.status === 'conflict') && row.detail && <small className={styles.resultDetail}>{row.detail}</small>}
      </li>)}</ul>}
    </section>;
  }
  const sectionTabs: Array<[LibrarySection, string]> = [
    ['prompt', t('library.page.prompt')],
    ['rule', t('library.page.rule')],
    ['env', t('library.env.navLabel')],
    ['mcp', 'MCP'],
    ['skill', 'Skill'],
    ['secrets', t('library.secrets.navLabel')],
  ];
  const listSection = section === 'rule';
  // A failed refresh of rows already on screen: the rows stay, marked stale, with a retry here.
  const listStale = listSection && listLoaded && !!listError;
  const filtering = !!search.trim() || projectFilter !== '*' || categoryFilter !== '*';
  function retryList() { setListError(''); setListAttempt((value) => value + 1); if (countsFailed.length) setCountStamp((value) => value + 1); }
  function childCount(id: 'prompt' | 'env' | 'mcp' | 'skill' | 'secrets', count: number) {
    setCounts((prev) => prev[id] === count ? prev : { ...prev, [id]: count });
    setCountsFailed((prev) => prev.includes(id) ? prev.filter((entry) => entry !== id) : prev);
  }
  function clearFilters() { setSearch(''); setProjectFilter('*'); setCategoryFilter('*'); }
  function countBadge(id: LibrarySection) {
    const failed = countsFailed.includes(id);
    if (!failed) return null;
    const label = t(counts[id] == null ? 'library.page.countUnknown' : 'library.page.countStale');
    return <span className={styles.tabCount} title={label} data-count-state={counts[id] == null ? 'unknown' : 'stale'} aria-hidden="true">{counts[id] ?? '?'}</span>;
  }
  function listBody() {
    if (listLoading && !items.length) return <StatePanel state="loading" rows={6} twoLine />;
    if (!listLoaded && listError) return <EmptyState state="error" title={t('library.page.loadFailedTitle', { kind: kindName(kind) })} detail={listError} action={<Button icon={<Icon name="refresh" size={14} />} onClick={retryList}>{t('library.page.retryList')}</Button>} />;
    if (!shown.length && !items.length && !filtering) return <EmptyState icon="library" title={t('library.page.emptyTitle', { kind: kindName(kind) })} detail={kind === 'prompt' ? t('library.page.emptyPrompt') : t('library.page.emptyRule')} action={<Button icon={<Icon name="plus" size={14} />} onClick={() => start(kind)}>{t('library.page.emptyCreate', { kind: kindName(kind) })}</Button>} />;
    if (!shown.length) return <StatePanel state="no-results" title={t('library.page.noResults', { kind: kindName(kind) })} action={filtering ? <Button onClick={clearFilters}>{t('library.page.clearFilters')}</Button> : undefined} />;
    return null;
  }
  function ruleMarks(item: LibraryItem) {
    return <ScopeMarks label={t('library.page.cliMarks', { title: item.title })} tools={scopedTools} places={rulePlacements.filter((entry) => entry.ruleId === item.id)} projects={projects} busy={busy || !bindingsKnown} unavailable={(toolId, scope) => { const support = scopedTools.find(tool => tool.id === toolId)?.management?.rules; if (!support) return null; if (scope === 'project' && support.catalog) return t('library.page.ruleCatalog'); if (!support[scope]) return (scope === 'global' ? support.globalReason : support.projectReason) || t('library.page.ruleUnsupported', { scope: scope === 'global' ? t('tools.apply.global') : t('tools.accounts.scopeProject') }); return null; }} onToggle={(toolId, scope, projectPath) => void toggleRule(item, toolId, scope, projectPath)} mark={(place) => {
      if (!place && binding.rows === null) return { pressed: false, state: 'unavailable', status: t('library.page.bindingsUnknown') };
      if (!place) return { pressed: false, state: 'off', status: t('library.page.markOff') };
      if (place.state === 'current') return { pressed: true, state: 'current', status: t('library.page.markCurrent') };
      if (place.state === 'unavailable') return { pressed: true, state: 'unavailable', status: t('library.page.markUnavailable') };
      return { pressed: true, state: 'drifted', status: t('library.page.markDrifted') };
    }} />;
  }
  function itemMenu(item: LibraryItem, inList = false) {
    return <RowMenu label={t('tools.workspace.moreActions')}>
      {inList && <button type="button" role="menuitem" onClick={() => void choose(item)}><Icon name="pencil" size={14} /><span>{t('tools.workspace.edit')}</span></button>}
      <button type="button" role="menuitem" disabled={busy} onClick={() => void duplicateItem(item)}><Icon name="copy" size={14} /><span>{t('library.resources.duplicate')}</span></button>
      <button type="button" role="menuitem" data-danger="true" disabled={busy} onClick={() => void removeItem(item)}><Icon name="trash" size={14} /><span>{t('tools.agents.delete')}</span></button>
    </RowMenu>;
  }
  function copyButton(item: LibraryItem) {
    return copiedId === item.id && toasts.notice?.text === copiedText()
      ? <Button variant="ghost" size="sm" aria-label={t('library.page.copy')} data-copied="true" icon={<Icon name="check" size={14} />} onClick={() => void copy(item.body, 'page', item.id)}>{t('home.launcher.copied')}</Button>
      : <Button variant="ghost" size="sm" onClick={() => void copy(item.body, 'page', item.id)} disabled={!item.body}>{t('library.page.copy')}</Button>;
  }
  function ruleSection() {
    const scopeName = (entry: LibraryItem) => entry.projectId ? projects.find((project) => project.id === entry.projectId)?.name ?? t('library.page.originalProject') : t('tools.apply.global');
    const targets = (entry: LibraryItem) => new Set(rulePlacements.filter((place) => place.ruleId === entry.id).map((place) => place.toolId)).size;
    const tagged = (entry: LibraryItem) => tagsOf(entry.category).map((tag) => `#${tag}`);
    const native = remoteTargetId === 'local' && scopedTools.some((tool) => tool.management?.rules && (tool.management.rules.global || tool.management.rules.project));
    return <LibrarySplit query={search} literal label={t('library.page.listAria', { kind: kindName(kind) })} busy={listLoading} currentId={current?.id ?? null} onPick={pickCurrent} state={active ? listBody() : undefined}
      onEdit={(id) => { const entry = shown.find((candidate) => candidate.id === id); if (entry) void choose(entry); }}
      rows={active ? shown.map((entry) => ({
        id: entry.id,
        title: entry.title,
        leading: <Icon name="shield" size={16} />,
        // A project's name gives way first: its beginning is enough beside the tags and the count.
        meta: <InlineMeta items={[{ content: scopeName(entry), keep: !entry.projectId, shrink: !!entry.projectId }, tagged(entry).length > 0 ? { content: tagged(entry).join(' '), keep: tagged(entry).join(' ').length <= 24 } : !!entry.updatedAt && { content: shortTime(entry.updatedAt), keep: true }, bindingsKnown && targets(entry) > 0 && { content: t('library.resources.placedCount', { count: targets(entry) }), keep: true }]} />,
        actions: itemMenu(entry, true),
        data: { 'data-library-id': entry.id, 'data-source': entry.projectId ? 'project' : 'global' },
      })) : []}
      tools={<>
        <SearchField className={styles.searchBox} label={t('library.page.searchLabel')} pageSearch title={searchShortcutHint()} value={search} onChange={setSearch} placeholder={t('library.page.searchPlaceholder')} />
        <div className={styles.filterPicks}>
          <FilterSelect label={t('library.page.projectFilter')} value={projectFilter} triggerDetail={false} options={[
            { value: '*', label: t('library.page.allProjects') },
            { value: 'global', label: t('library.page.globalItems') },
            ...projects.map((project) => ({ value: project.id, label: project.name, detail: project.path ? shortPath(project.path) : undefined, note: project.available ? undefined : t('library.page.staleDir') })),
          ]} searchLabel={t('home.launcher.searchLabel')} onChange={setProjectFilter} />
          <FilterSelect label={t('library.page.tagFilter')} value={categoryFilter} options={[
            { value: '*', label: t('library.page.allTags') },
            ...categories.map((category) => ({ value: category, label: category })),
          ]} searchLabel={t('library.page.searchTags')} onChange={setCategoryFilter} />
        </div>
        {/* Only actionable chips: quick tags and active filters. Counts and the source are already in the tab and the host switcher. */}
        {listLoaded && ((!listStale && categoryFilter === '*' && categories.length > 1) || filtering) && <div className={styles.resultBar} data-library-filters data-filtering={filtering || undefined}>
          {!listStale && categoryFilter === '*' && categories.length > 1 && categories.slice(0, 5).map((tag) => <FilterChip size="sm" key={tag} className={styles.quickTag} aria-label={t('library.page.filterByTag', { tag })} title={t('library.page.filterByTag', { tag })} onClick={() => setCategoryFilter(tag)}>#{tag}</FilterChip>)}
          {search.trim() && <FilterChip size="sm" active className={styles.filterChip} title={t('library.page.removeFilter')} onClick={() => setSearch('')}><span>{t('library.page.activeSearchChip', { query: search.trim() })}</span><Icon name="close" size={12} /></FilterChip>}
          {projectFilter !== '*' && <FilterChip size="sm" active className={styles.filterChip} title={t('library.page.removeFilter')} onClick={() => setProjectFilter('*')}><span>{t('library.page.activeProjectChip', { name: projectFilter === 'global' ? t('library.page.globalItems') : projects.find((project) => project.id === projectFilter)?.name ?? projectFilter })}</span><Icon name="close" size={12} /></FilterChip>}
          {categoryFilter !== '*' && <FilterChip size="sm" active className={styles.filterChip} title={t('library.page.removeFilter')} onClick={() => setCategoryFilter('*')}><span>{t('library.page.activeTagChip', { tag: categoryFilter })}</span><Icon name="close" size={12} /></FilterChip>}
          {filtering && shown.length > 0 && <Button variant="ghost" size="sm" className={styles.clearFiltersInline} onClick={clearFilters}>{t('library.page.clearFilters')}</Button>}
        </div>}
      </>}
      /* 修改当前 CLI 规则 reaches the native per-file rule editors. The entry follows the descriptors
         (only shown when some managed CLI publishes rule support) and stays local: per-file editing
         has no remote surface. */
      footer={native && <NativeRuleEditor tools={scopedTools} projects={projects} />}>
      {current && <LibraryDetail key={current.id} title={current.title} actions={<>{copyButton(current)}<Button variant="ghost" size="sm" icon={<Icon name="play" size={14} />} onClick={() => openLaunch(current)} disabled={!current.body}>{t('library.page.launchCli')}</Button><Button size="sm" icon={<Icon name="pencil" size={14} />} onClick={() => void choose(current)}>{t('tools.workspace.edit')}</Button>{itemMenu(current)}</>}
        meta={<InlineMeta items={[{ content: scopeName(current), keep: !current.projectId, shrink: !!current.projectId }, ...tagged(current).map((tag) => ({ content: tag, keep: tag.length <= 24 })), current.updatedAt ? { content: fullTime(current.updatedAt), keep: true } : null]} />}
        facts={[{ label: t('library.detail.targets'), value: ruleMarks(current) }]}>
        <LibraryText query={search} text={current.body || t('library.page.emptyBody')} />
      </LibraryDetail>}
    </LibrarySplit>;
  }
  const createHidden = (section === 'secrets' && remoteTargetId !== 'local') || (section === 'skill' && remoteTargetId !== 'local' && !scopedTools.some(tool => tool.remoteResources ? !!tool.remoteResources.skillRoot : tool.management?.skills === true));
  const header = active && <header className={styles.header}>
    <h1 tabIndex={-1}>{t('common.pages.library.title')}</h1>
    <Tabs variant="quiet" className={styles.sectionTabs} label={t('library.page.typesAria')} idBase="library" value={section} onChange={(next) => void openSection(next)} options={sectionTabs.map(([id, label]) => ({ value: id, label, count: countBadge(id) }))} />
    {!createHidden && <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => { if (section === 'rule') start(kind); else setCreateSignal((value) => value + 1); }}>{section === 'env' ? t('library.env.newGroup') : section === 'mcp' ? t('library.resources.newMcp') : section === 'skill' ? t('tools.skills.add') : section === 'secrets' ? t('library.secrets.create') : t('library.page.new', { kind: kindName(kind) })}</Button>}
  </header>;
  return <section className={styles.page} aria-label={t('library.page.label')} data-host-target={remoteTargetId}>{header}
    {!listStale && <RemoteReadStatus state={remoteReads} />}<RemoteRevalidatingNotice active={section === 'rule' && (remoteReads.status.revalidating || hostReads.status.revalidating) && !remoteReads.status.stale && !listStale} />{section === 'rule' && <RemoteAgentRecovery error={agentError} onRetry={() => { retryList(); void reloadRulePlacements(true).catch(() => {}); setCountStamp((value) => value + 1); notifyPromptsChanged(); }} />}
    {section === 'secrets' && <div {...tabPanelProps('library', 'secrets')} className={`${styles.tabPanel} ${styles.scrollPanel}`}><PromptSecrets standalone local={remoteTargetId === 'local'} createSignal={createSignal} onCountChange={(count) => childCount('secrets', count)} /></div>}
    {section === 'env' && <div {...tabPanelProps('library', 'env')} className={`${styles.tabPanel} ${styles.scrollPanel}`}><EnvGroupLibrary remoteTargetId={remoteTargetId} active={active && section === 'env'} createSignal={createSignal} discardSignal={envDiscard} onDirtyChange={setEnvDirty} onCountChange={(count) => childCount('env', count)} /></div>}
    {section === 'mcp' && <div {...tabPanelProps('library', 'mcp')} className={styles.tabPanel}><LibraryMcp active={active} tools={scopedTools} projects={projects} remoteTargetId={remoteTargetId === 'local' ? null : remoteTargetId} spotlight={section === 'mcp' ? mcpSpotlight : null} onOpenConnections={mcpSpotlight?.source === 'connections' ? onOpenConnections : undefined} createSignal={createSignal} onCountChange={(count) => childCount('mcp', count)} /></div>}
    {section === 'skill' && <div {...tabPanelProps('library', 'skill')} className={styles.tabPanel}><LibraryResources active={active} tools={scopedTools} projects={projects} remoteTargetId={remoteTargetId === 'local' ? null : remoteTargetId} spotlight={section === 'skill' ? skillSpotlight : null} onOpenConnections={onOpenToolSkills ?? onOpenConnections} createSignal={createSignal} onCountChange={(count) => childCount('skill', count)} /></div>}
    {section === 'prompt' && <div {...tabPanelProps('library', 'prompt')} className={styles.tabPanel} ><PromptLibrary context={{ targetId: remoteTargetId === 'local' ? null : remoteTargetId }} active={active && section === 'prompt'} createSignal={createSignal} discardSignal={promptDiscard} spotlight={spotlight?.kind === 'prompt' ? spotlight : null} onDirtyChange={setPromptDirty} onCountChange={count => childCount('prompt', count)} onRetryCounts={() => { setAgentError(null); void reloadRulePlacements(true).catch(() => {}); setCountStamp(value => value + 1); }} onLaunch={openLaunch} /></div>}
    {section === 'rule' && <div {...tabPanelProps('library', section)} className={styles.tabPanel}>
    {bindingFeedback()}
    {listStale && <StatusBanner tone="warning" action={<Button size="sm" icon={<Icon name="refresh" size={14} />} disabled={listLoading} onClick={retryList}>{t('library.page.retryList')}</Button>}>{t('library.page.listStale', { kind: kindName(kind) })}</StatusBanner>}
    {ruleSection()}
    <GuideDialog open={!!draft} closeDisabled={busy}
      title={draft?.id ? t('library.page.editTitle', { kind: kindName(kind) }) : t('library.page.newTitle', { kind: kindName(kind) })}
      hint={editor.expanded ? undefined : kind === 'rule' ? t('library.page.ruleHint') : t('library.page.promptHint')}
      onEscape={editor.onEscape}
      onClose={() => { void (async () => { if (await canReplace()) { setDraft(null); setSavedText(''); clearDialogResult(); } })(); }}
      footer={draft && <>
          <span className={styles.saveState} data-dirty={dirty || undefined}>{busy ? t('library.page.processing') : dirty ? t('library.page.dirtyState') : t('tools.config.statusSaved')}</span>
          <span className="dialog-footer-gap" />
          <Button onClick={() => void copy(draft.body, 'dialog')} disabled={!draft.body}>{t('library.page.copy')}</Button>
          {draft.id && <Button variant="ghost" className={styles.danger} onClick={() => void remove()} disabled={busy}>{t('tools.agents.delete')}</Button>}
          <Button variant="primary" data-dialog-save title={saveShortcutHint()} disabled={busy || !draft.title.trim() || (draft.kind === 'rule' && !bindingsKnown)} onClick={() => void save()}>{t('home.launcher.save')}</Button>
        </>}
    >
      {draft && <div className={`${styles.editor} ${editor.frame}`} data-writing={editor.expanded || undefined} aria-busy={busy}>
        {draft.kind === 'rule' && bindingFeedback()}
        {dialogError && <div className={styles.error} role="alert">{dialogError}</div>}
        {dialogNotice && <div className={styles.notice} role="status">{dialogNotice}</div>}
        {draft.kind === 'rule' && ruleResult()}
        <section hidden={editor.expanded} className={`${styles.fields} ${styles.editorFields}`}>
          <h3 className={styles.groupTitle}>{t('library.page.editorDetails')}</h3>
          <label className={styles.titleField}>{t('library.page.title')}<input ref={editor.titleInput} disabled={busy} autoFocus={!draft.id} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder={t('library.page.titlePlaceholder')} /></label>
          <label>{t('library.page.project')}<FilterSelect disabled={busy} label={t('library.page.project')} value={draft.projectId ?? ''} options={[{ value: '', label: t('tools.apply.global') }, ...projects.map((project) => ({ value: project.id, label: project.name, detail: project.path ? shortPath(project.path) : undefined, note: project.available ? undefined : t('library.page.staleDir') }))]} searchLabel={t('home.launcher.searchLabel')} onChange={(value) => setDraft({ ...draft, projectId: value || null })} /></label>
          <div className={styles.tags}>{t('library.page.tags')}
            <PromptTagInput
              tags={tagsOf(draft.category)}
              inputValue={tagText}
              onTagsChange={setTags}
              onInputChange={setTagText}
              suggestions={categories}
              ariaLabel={t('library.page.addTagAria')}
              placeholder={t('library.page.tagPlaceholder')}
              disabled={busy}
            />
          </div>
        </section>
        <div ref={editor.body} className={styles.body} data-body-editor="">
          <div className={styles.bodyHead}>
            {editor.titleButton || t('library.page.body')}
            <span className={styles.charCount}>{t('library.page.charCount', { count: draft.body.length })}</span>
            {editor.button}
          </div>
          <CodeEditor readOnly={busy} key={draft.id ?? 'new'} label={t('library.page.bodyEditorLabel')} format="markdown" value={draft.body} onChange={(body) => setDraft({ ...draft, body })} placeholder={kind === 'prompt' ? t('library.page.bodyPromptPlaceholder') : t('library.page.bodyRulePlaceholder')} />
        </div>
      </div>}
    </GuideDialog>
    </div>}
    <GuideDialog open={!!launchItem} title={t('library.page.launchTitle')} hint={t('library.page.launchHint')} onClose={() => { if (!launchBusy) setLaunchItem(null); }}>
      {launchItem && (() => {
        const selectedDescriptor = scopedTools.find((item) => item.id === launchTool);
        const desktop = selectedDescriptor?.launchForm === 'desktop';
        const inWorkbench = !desktop && launchSettings?.selected === 'workbench';
        const yoloAvailable = yoloFor(selectedDescriptor, launchSettings, desktop);
        const effectiveMode: LaunchMode = (pickedMode ?? launchModeFor(launchSettings, launchPlace, selectedDescriptor)) === 'yolo' && yoloAvailable ? 'yolo' : 'normal';
        const submitLabel = launchBusy ? t('library.page.launchStarting') : desktop ? t('library.page.launchSubmitDesktop') : inWorkbench ? t('library.page.launchSubmitWorkbench') : t('library.page.launchSubmit');
        return <div className={styles.editor}>
          {launchError && <div className={styles.error} role="alert">{launchError}</div>}
          {launchSettingsUnread && !desktop && <p className={styles.notice} role="status">{t('home.launcher.settingsUnreadDefault')}</p>}
          <div className={styles.fields}>
            <label>CLI<FilterSelect label={t('library.page.launchCli')} value={launchTool} options={toolOptions(scopedTools)} placeholder={t('library.page.noCli')} disabled={!scopedTools.length} searchLabel={t('library.page.searchCli')} onChange={(nextTool) => {
              setLaunchTool(nextTool);
              setPickedMode(null);
            }} /></label>
            {!desktop && <label>{t('sessions.pickWorkspaceLabel')}<FilterSelect label={t('sessions.pickWorkspaceLabel')} value={launchPlace} options={launchPlaces} searchable searchLabel={t('sessions.searchWorkspace')} onPickFolder={() => void pickLaunchFolder()} pickFolderLabel={t('sessions.pickFolder')} onChange={(nextPlace) => {
              setLaunchPlace(nextPlace);
              setPickedMode(null);
            }} /></label>}
            {!desktop && <div className={styles.launchModeField}><span>{t('sessions.launchModeLabel')}</span><Segmented size="sm" label={t('sessions.launchModeLabel')} value={effectiveMode} onChange={setPickedMode} options={[
              { value: 'normal', label: t('settings.terminal.modeNormal') },
              { value: 'yolo', label: t('settings.terminal.modeYolo'), disabled: !yoloAvailable },
            ]} /></div>}
            {!desktop && remoteTargetId === 'local' && !!selectedDescriptor?.agentLaunchAvailable && <label>{t('library.page.launchAgentLabel')}<FilterSelect label={t('library.page.launchAgentLabel')} value={launchAgent} searchable searchLabel={t('library.page.searchAgent')} options={[
              { value: '', label: t('library.page.launchAgentNone') },
              ...(launchAgents ?? []).map((entry) => ({ value: entry.name, label: entry.name, detail: entry.description || undefined })),
            ]} onChange={(next) => setLaunchAgent(next)} /></label>}
            {!desktop && (() => {
              const repoOption = remoteTargetId === 'local' ? businessRepositoryOptions.find((option) => option.value === launchPlace) : undefined;
              return <div className={styles.launchModeField}><span>{t('library.envPicker.triggerLabel')}</span><SessionEnvPicker variant="subtle" value={launchEnv} onChange={(next) => { setLaunchEnv(next); setSkippedEnvKeys([]); }} context={repoOption ? { workspaceId: repoOption.selection.workspaceId, repositoryId: repoOption.selection.repositoryId } : null} skippedProtectedKeys={skippedEnvKeys} disabled={launchBusy} /></div>;
            })()}
          </div>
          <label className={styles.body}>{t('library.page.firstMessage')}<textarea aria-label={t('library.page.launchPromptAria')} rows={8} value={launchText} onChange={(event) => setLaunchText(event.target.value)} onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing && !launchBusy && launchTool && launchText.trim()) { event.preventDefault(); void startSession(); } }} /></label>
          <div className="dialog-footer"><span className="dialog-footer-gap" /><Button onClick={() => setLaunchItem(null)} disabled={launchBusy}>{t('common.dialog.cancel')}</Button><Button variant="primary" data-dialog-save loading={launchBusy} disabled={launchBusy || !launchTool || !launchText.trim()} icon={<Icon name="play" size={14} />} onClick={() => void startSession()}>{submitLabel}</Button></div>
        </div>;
      })()}
    </GuideDialog>
    <GuideDialog wide open={!!ruleConflict} title={t('library.page.replaceTitle')} hint={ruleConflict?.hint} onClose={() => ruleConflict?.resolve(false)}>
      {ruleConflict && <div className={styles.editor}>
        {ruleConflict.rows.map((row, index) => <ConflictCompare
          key={`${row.toolId}:${row.path ?? ''}:${index}`}
          title={scopedTools.find((tool) => tool.id === row.toolId)?.name ?? row.toolId}
          banner={index === 0 ? row.detail || undefined : undefined}
          currentContent={row.existing ?? ''}
          nextContent={row.proposed ?? ''}
          format="markdown"
          busy={busy}
          actions={false}
          onUseNext={() => undefined}
          onKeepCurrent={() => undefined}
        />)}
        <div className="dialog-footer">
          <Button onClick={() => ruleConflict.resolve(false)}>{t('common.dialog.cancel')}</Button>
          <span className="dialog-footer-gap" />
          <Button variant="primary" onClick={() => ruleConflict.resolve(true)}>{t('library.page.replaceAction')}</Button>
        </div>
      </div>}
    </GuideDialog>
  </section>;
}

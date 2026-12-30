import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { BoundedCache } from '../../lib/boundedCache';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { nativeAvailable } from '../../lib/native';
import { useToastContext } from '../../lib/toast';
import type { LaunchEnvironmentSelection, LaunchRequest } from '../../types/launch';
import type { LaunchPreferences } from './useLaunchSettings';
import { cappedLaunchMode, preferredLaunchMode, worktreeIntentForNewWorkbench } from '../../types/launch';
import { SessionEnvPicker } from '../../components/SessionEnvPicker';
import { emptyEnvironmentSelection, extractSkippedProtectedKeys, formatSkippedProtectedKeysNotice, normalizeEnvironmentSelection } from '../../lib/envVars';
import { preferredYoloAvailable, type AdapterDescriptor, type ApplyComparison, type RegisteredToolWorkspace, type ToolProbe } from '../../types/native';
import type { RemoteCliProbe } from '../../types/remote';
import type { WorkspaceOpenIntent } from '../tools/ToolWorkspace';
import { useCliUpdate } from '../tools/cliUpdate';
import { RowMenu } from '../../components/RowMenu';
import { ConflictCompare } from '../../components/configuration/ConflictCompare';
import { FilterSelect } from '../../components/FilterSelect';
import type { FilterSelectOption } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, StatusBadge } from '../../components/ui';
import { displayPath } from '../../lib/paths';
import { extractRemoteAgentFailure, launchFailureDetail } from '../../lib/feedback';
import { failedInWorkbench, workbenchSessionId, type WorkbenchFailure } from '../sessions/workbenchLaunch';
import { ensureRemoteProject, forgetRemoteDir, lastRemoteDir, rememberRemoteDir, rememberedRemoteDir, useRemoteFolderPicker } from '../remote/remoteLaunch';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import i18n from '../../i18n';
import styles from './ManagedTools.module.css';

type Notice = { tone: 'ok' | 'error' | 'pending'; text: string; title: string };
type Activity = 'launch' | 'apply' | null;
type Loaded = { workspace: RegisteredToolWorkspace | null; error: string | null; busy: boolean; activity: Activity; notice: Notice | null };

const rememberedHome = new BoundedCache<string, RegisteredToolWorkspace>(24, 60_000);
function rememberHome(toolId: string, workspace: RegisteredToolWorkspace) {
  if (workspace.probe.selectedPath) rememberedHome.set(toolId, workspace);
  else rememberedHome.delete(toolId);
}
const launchDirectories = new BoundedCache<string, string>(48);

// Home shows the tools in daily use first: recently launched ones and those with saved profiles.
// The rest fold behind one toggle so a long managed list does not push projects off screen.
const recentToolsKey = 'cliora:home-recent-tools';
const configuredToolsKey = 'cliora:home-configured-tools';
const otherToolsExpandedKey = 'cliora:home-tools-expanded';
// Starred tools are pinned above the rest and never fold away.
const favoriteToolsKey = 'cliora:home-favorite-tools';
const commonToolLimit = 6;
function readIds(key: string): string[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; } catch { return []; }
}
function writeIds(key: string, ids: string[]) {
  try { localStorage.setItem(key, JSON.stringify(ids)); } catch { /* The fold still works for this session. */ }
}
let lastLaunchDirectory = '';

function message(value: unknown): string {
  const routed = launchFailureDetail(value);
  if (routed) return routed;
  return value && typeof value === 'object' && 'message' in value ? String(value.message) : i18n.t('home.tools.operationFailed');
}

function errorCode(value: unknown): string {
  return value && typeof value === 'object' && typeof (value as { code?: unknown }).code === 'string'
    ? (value as { code: string }).code
    : '';
}

function lineNotice(tone: Notice['tone'], text: string, detail = ''): Notice {
  const extra = detail && detail !== i18n.t('home.tools.operationFailed') ? detail.replace(/\s+/g, ' ').trim() : '';
  const full = extra ? `${text} ${extra}` : text;
  return { tone, text: full, title: full };
}

function settle(previous: Loaded, next: Notice | null): Loaded {
  return { ...previous, busy: false, activity: null, error: null, notice: next };
}

function remoteWorkspace(tool: AdapterDescriptor, probe: RemoteCliProbe, reason: string): RegisteredToolWorkspace {
  const toolProbe: ToolProbe = {
    latestVersionSupported: true,
    tool: tool.id as ToolProbe['tool'],
    installations: probe.installed ? [{ path: probe.executable, version: probe.version ?? null, source: 'native', status: 'available', detail: null }] : [],
    selectedPath: probe.installed ? probe.executable : null,
    nativeFiles: [],
    nativeWrites: { state: 'unsupported', reason, evidence: 'ssh' },
    interfaceFormats: tool.interfaceFormats,
    installUrl: '', upgradeHint: '', installCommand: probe.installed ? null : 'remote', upgradeCommand: probe.installed ? 'remote' : null,
    majorUpgrade: null, nativeInstallCommand: null, npmInstallCommand: null, providerPresets: [],
    connectionPolicy: { apiKey: { state: 'writable', reason: '' }, providerAddress: { state: 'configurable', reason: '' }, projection: 'single_connection' },
    dependencies: [],
  };
  return { probe: toolProbe, customPath: null, profiles: [], profileModelSummaries: {}, common: null, binding: null, effectiveContextId: null, nativeContextError: null, snapshots: [], recoveryNeeded: [] };
}

function profileLabel(name: string, connection: { model?: string | null } | null | undefined): string {
  const model = connection?.model?.trim();
  return model ? `${name} · ${model}` : name;
}

type SwitchableProfile = { id: string; name: string; connection: { model?: string | null } | null | undefined };

function ProfileMenu({ label, profiles, selected, appliedCurrent, disabled, title, onSwitch }: {
  label: string;
  profiles: SwitchableProfile[];
  selected: SwitchableProfile | undefined;
  appliedCurrent: boolean;
  disabled: boolean;
  title?: string;
  onSwitch: (profileId: string) => void;
}) {
  const { t } = useTranslation();
  const options: FilterSelectOption[] = profiles.map((item) => ({ value: item.id, label: item.name, detail: item.connection?.model?.trim() || undefined, note: item.id === selected?.id && !appliedCurrent ? t('home.tools.pendingChanges') : undefined }));
  // A choice writes native files. Moving focus must never apply another profile.
  const pending = !!selected && !appliedCurrent;
  const hover = [selected ? profileLabel(selected.name, selected.connection) : '', pending && t('home.tools.pendingChanges'), title].filter(Boolean).join(t('home.tools.titleSeparator'));
  return <div className={styles.switcher}>
    <FilterSelect className={styles.switchSelect} label={label} value={selected?.id ?? ''} options={options} placeholder={t('home.tools.pickProfile')} disabled={disabled} title={hover || undefined} variant="quiet" triggerDetail={false} searchLabel={t('home.tools.searchProfile')} searchPlaceholder={t('home.tools.searchProfilePlaceholder')} onChange={(value) => { if (value !== selected?.id || !appliedCurrent) onSwitch(value); }} />
    {pending && <span className={styles.pending} title={t('home.tools.pendingChanges')} role="img" aria-label={t('home.tools.pendingChanges')}><Icon name="clock" size={14} /></span>}
  </div>;
}

/** What is known about each CLI here. One whose check failed or has not answered is left out;
 *  `rechecking` was missing when it was last read. */
export type ToolInstalls = Record<string, 'installed' | 'missing' | 'rechecking'>;

export function ManagedTools({ tools, launchPreferences, visible = true, remoteTargetId = 'local', onInstalls, onOpenTool, onWorkbenchSession, onWorkbenchFailure }: {
  tools: AdapterDescriptor[];
  launchPreferences: LaunchPreferences;
  visible?: boolean;
  remoteTargetId?: string;
  onInstalls?: (installs: ToolInstalls) => void;
  onOpenTool: (toolId: string, intent?: WorkspaceOpenIntent) => void;
  onWorkbenchSession?: (sessionId: string) => void;
  onWorkbenchFailure?: (failure: WorkbenchFailure) => void;
}) {
  const { t } = useTranslation();
  const remoteReads = useRemoteReads(remoteTargetId, tools.map(item => item.id).join('|'), visible);
  const native = remoteReads.native;
  const [states, setStates] = useState<Record<string, Loaded>>(() => Object.fromEntries(tools.flatMap((tool) => {
    const cached = remoteTargetId === 'local' ? rememberedHome.get(tool.id) : null;
    const workspace = cached ?? null;
    return workspace ? [[tool.id, { workspace, error: null, busy: false, activity: null, notice: null }]] : [];
  })));
  const { settings: launchSettings, ready: launchSettingsReady } = launchPreferences;
  const toasts = useToastContext();
  const [conflict, setConflict] = useState<{ toolId: string; toolName: string; profileName: string; comparison: ApplyComparison } | null>(null);
  const [conflictError, setConflictError] = useState('');
  const [conflictBusy, setConflictBusy] = useState(false);
  const [toolEnvs, setToolEnvs] = useState<Record<string, LaunchEnvironmentSelection>>({});
  const [toolSkippedKeys, setToolSkippedKeys] = useState<Record<string, string[]>>({});
  const generation = useRef(0);
  const requests = useRef(new Map<string, number>());
  const recheck = useRef<(toolId: string) => void>(() => {});
  const [checking, setChecking] = useState(new Set<string>());
  const [remoteStates, setRemoteStates] = useState<Record<string, RemoteCliProbe | null>>({});
  const [remoteChecking, setRemoteChecking] = useState(new Set<string>());
  const [remoteProbeRetry, setRemoteProbeRetry] = useState(0);
  const [remoteAgentError, setRemoteAgentError] = useState<unknown>(null);
  const remoteProbeContext = useRef('');
  const lastRemoteRetry = useRef(0);
  const acting = useRef(new Set<string>());
  const [recent, setRecent] = useState(() => readIds(recentToolsKey));
  const [configured, setConfigured] = useState(() => readIds(configuredToolsKey));
  const [favorites, setFavorites] = useState(() => readIds(favoriteToolsKey));
  const [othersOpen, setOthersOpen] = useState(() => { try { return localStorage.getItem(otherToolsExpandedKey) === 'true'; } catch { return false; } });
  const toolKey = tools.map((item) => item.id).join('|');
  const isRemoteTarget = remoteTargetId !== 'local';
  const remotePicker = useRemoteFolderPicker();

  // Remember which tools have saved profiles so the fold is stable on the next start, before
  // every workspace has been read again.
  useEffect(() => {
    if (remoteTargetId !== 'local') return;
    setConfigured((old) => {
      const next = new Set(old);
      for (const tool of tools) {
        const workspace = states[tool.id]?.workspace;
        if (!workspace) continue;
        if (workspace.profiles.length) next.add(tool.id); else next.delete(tool.id);
      }
      const list = [...next];
      if (list.length === old.length && list.every((id, index) => id === old[index])) return old;
      writeIds(configuredToolsKey, list);
      return list;
    });
  }, [states, remoteTargetId, toolKey]);

  function markRecent(toolId: string) {
    setRecent((old) => {
      const next = [toolId, ...old.filter((id) => id !== toolId)].slice(0, 12);
      writeIds(recentToolsKey, next);
      return next;
    });
  }

  function toggleFavorite(toolId: string) {
    setFavorites((old) => {
      const next = old.includes(toolId) ? old.filter((id) => id !== toolId) : [...old, toolId];
      writeIds(favoriteToolsKey, next);
      return next;
    });
  }

  function toggleOthers() {
    setOthersOpen((old) => {
      try { localStorage.setItem(otherToolsExpandedKey, String(!old)); } catch { /* Folding works without storage. */ }
      return !old;
    });
  }
  const noticeTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const timers = noticeTimers.current;
    return () => { timers.forEach((timer) => clearTimeout(timer)); timers.clear(); };
  }, []);

  const installs = JSON.stringify(Object.fromEntries(tools.flatMap(({ id }): Array<[string, ToolInstalls[string]]> => {
    const loaded = states[id];
    const remote = remoteStates[id];
    const probe = loaded?.workspace?.probe;
    if (isRemoteTarget ? remote?.installed : probe?.selectedPath) return [[id, 'installed']];
    const missing = isRemoteTarget ? !!remote && !remote.detail : !!probe && !loaded.error && !probe.installations.some((item) => item.status === 'probe_failed');
    return missing ? [[id, checking.has(id) || remoteChecking.has(id) ? 'rechecking' : 'missing']] : [];
  })));
  const reportInstalls = useRef(onInstalls);
  reportInstalls.current = onInstalls;
  useEffect(() => { reportInstalls.current?.(JSON.parse(installs)); }, [installs]);

  function clearNoticeLater(toolId: string, notice: Notice) {
    const timers = noticeTimers.current;
    const old = timers.get(toolId);
    if (old) clearTimeout(old);
    if (notice.tone !== 'ok') { timers.delete(toolId); return; }
    timers.set(toolId, setTimeout(() => {
      timers.delete(toolId);
      setStates((old) => {
        const current = old[toolId];
        if (!current || current.notice !== notice) return old;
        return { ...old, [toolId]: { ...current, notice: null } };
      });
    }, 5000));
  }

  useEffect(() => {
    if (!nativeAvailable || remoteTargetId !== 'local') return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const clearRetries = () => { timers.forEach(timer => clearTimeout(timer)); timers.clear(); };
    const retry = (toolId: string, current: number, attempt: number, request: number) => {
      if (attempt >= 2 || !active || current !== generation.current) return;
      const timer = setTimeout(() => { timers.delete(timer); if (requests.current.get(toolId) === request) void load(toolId, current, true, attempt + 1); }, 8500);
      timers.add(timer);
    };
    const load = async (toolId: string, current: number, fresh = false, attempt = 0) => {
      if (!active || current !== generation.current || acting.current.has(toolId)) return;
      const request = (requests.current.get(toolId) ?? 0) + 1;
      requests.current.set(toolId, request);
      const valid = () => active && current === generation.current && requests.current.get(toolId) === request && !acting.current.has(toolId);
      setChecking(old => new Set(old).add(toolId));
      try {
        const workspace = await native.getRegisteredToolWorkspace(toolId, 'global', undefined, true, fresh);
        if (!valid()) return;
        rememberHome(toolId, workspace);
        setStates(old => ({ ...old, [toolId]: { workspace, error: null, busy: old[toolId]?.busy ?? false, activity: old[toolId]?.activity ?? null, notice: old[toolId]?.notice ?? null } }));
        if (!workspace.probe.selectedPath && workspace.probe.installations.some(item => item.status === 'probe_failed')) retry(toolId, current, attempt, request);
      } catch (error) {
        if (!valid()) return;
        rememberedHome.delete(toolId);
        setStates(old => ({ ...old, [toolId]: { workspace: null, error: message(error), busy: false, activity: null, notice: null } }));
        retry(toolId, current, attempt, request);
      } finally {
        if (active && requests.current.get(toolId) === request) setChecking(old => { const next = new Set(old); next.delete(toolId); return next; });
      }
    };
    recheck.current = toolId => { void load(toolId, generation.current, true); };
    const refresh = () => {
      clearRetries();
      const current = ++generation.current;
      let next = 0;
      const worker = async () => {
        while (active && current === generation.current && next < tools.length) {
          const tool = tools[next++];
          await load(tool.id, current);
        }
      };
      for (let index = 0; index < Math.min(3, tools.length); index++) void worker();
    };
    refresh();
    void listen('cliora:bindings-changed', refresh).then((stop) => {
      if (active) unsubscribe = stop; else stop();
    }).catch(() => {});
    return () => { active = false; generation.current++; clearRetries(); recheck.current = () => {}; unsubscribe?.(); };
  }, [remoteTargetId, tools.map((item) => item.id).join('|')]);

  useEffect(() => {
    if (!visible) return;
    if (!nativeAvailable || remoteTargetId === 'local') {
      remoteProbeContext.current = '';
      setRemoteStates({});
      setRemoteChecking(new Set());
      setRemoteAgentError(null);
      return;
    }
    let active = true;
    const ids = tools.map((item) => item.id);
    const contextKey = `${remoteReads.identity}:${toolKey}`;
    const sameContext = remoteProbeContext.current === contextKey;
    const explicitRetry = remoteProbeRetry !== lastRemoteRetry.current;
    lastRemoteRetry.current = remoteProbeRetry;
    if (!sameContext) {
      remoteProbeContext.current = contextKey;
      setRemoteStates({});
      setRemoteChecking(new Set(ids));
      setRemoteAgentError(null);
      setStates(Object.fromEntries(ids.map((toolId) => [toolId, { workspace: null, error: null, busy: false, activity: null, notice: null }])));
    } else if (explicitRetry) {
      setRemoteChecking(new Set(ids));
      setRemoteAgentError(null);
    }
    const applyResults = (results: RemoteCliProbe[]) => {
      if (!active) return;
      setRemoteAgentError(null);
      setRemoteStates(Object.fromEntries(results.map((result) => [result.toolId, result])));
      setStates((current) => {
        const next = { ...current };
        for (const result of results) next[result.toolId] = { workspace: remoteWorkspace(tools.find((item) => item.id === result.toolId) ?? tools[0], result, t('tools.workspace.remoteWritesReason')), error: result.detail ?? null, busy: current[result.toolId]?.busy ?? false, activity: current[result.toolId]?.activity ?? null, notice: current[result.toolId]?.notice ?? null };
        return next;
      });
      setRemoteChecking(new Set());
    };
    const applyError = (error: unknown, keepRows: boolean) => {
      if (!active) return;
      setRemoteAgentError(extractRemoteAgentFailure(error) ? error : null);
      if (!keepRows) {
        setRemoteStates(Object.fromEntries(ids.map((toolId) => [toolId, { targetId: remoteTargetId, toolId, executable: toolId, installed: false, version: null, detail: message(error) }])));
        setStates(Object.fromEntries(ids.map((toolId) => [toolId, { workspace: null, error: message(error), busy: false, activity: null, notice: null }])));
      }
      setRemoteChecking(new Set());
    };
    // Probe the complete list through one persistent Agent RPC. SWR reuses
    // same-host snapshots while silently revalidating in the background.
    void native.probeRemoteClis(remoteTargetId, ids, {
      fresh: explicitRetry,
      swr: !explicitRetry,
      onRevalidated: applyResults,
      onRevalidateError: error => applyError(error, true),
    }).then(applyResults).catch(error => applyError(error, false));
    return () => { active = false; };
  }, [visible, remoteTargetId, remoteReads.identity, remoteProbeRetry, toolKey, native]);

  async function launchTool(toolId: string, pickDirectory = false) {
    const previous = states[toolId];
    if (!previous || previous.busy || acting.current.has(toolId)) return;
    acting.current.add(toolId);
    requests.current.set(toolId, (requests.current.get(toolId) ?? 0) + 1);
    setChecking(old => { const next = new Set(old); next.delete(toolId); return next; });
    const tool = tools.find((item) => item.id === toolId);
    const toolName = tool?.name ?? toolId;
    const desktop = tool?.launchForm === 'desktop';
    let directory: string | null = null;
    let remoteProjectId: string | null = null;
    let request: LaunchRequest | null = null;
    setStates((old) => ({ ...old, [toolId]: { ...previous, busy: true, activity: 'launch', error: null, notice: null } }));
    try {
      if (!desktop && isRemoteTarget) {
        // The same steps as a local launch; only the folder dialog is drawn in-app for the host.
        const remembered = rememberedRemoteDir(remoteTargetId, toolId);
        let path = pickDirectory ? null : remembered ?? null;
        if (!path) {
          path = await remotePicker.pick(remoteTargetId, { initialPath: remembered || lastRemoteDir(remoteTargetId) });
          if (!path) {
            setStates((old) => ({ ...old, [toolId]: settle(previous, null) }));
            return;
          }
        }
        const project = await ensureRemoteProject(remoteTargetId, path, toolId);
        rememberRemoteDir(remoteTargetId, toolId, path);
        remoteProjectId = `remote:${project.id}`;
      } else if (!desktop) {
        const remembered = launchDirectories.get(toolId);
        directory = pickDirectory ? null : remembered ?? null;
        if (!directory) {
          const picked = await open({ directory: true, multiple: false, title: t('home.tools.pickDirectoryTitle'), defaultPath: remembered || lastLaunchDirectory || undefined });
          if (typeof picked !== 'string') {
            setStates((old) => ({ ...old, [toolId]: settle(previous, null) }));
            return;
          }
          directory = picked;
          launchDirectories.set(toolId, picked);
          lastLaunchDirectory = picked;
        }
      }
      const { settings, unread } = await launchSettingsReady();
      // Without the settings: no YOLO, the stored worktree preference is left to the backend, and it is said.
      if (unread) toasts?.showWarning(t('home.launcher.settingsUnread'));
      const remote = !!remoteProjectId;
      // `launchSettings` is what the row showed at the click.
      const modeOf = (from: typeof settings) => preferredLaunchMode(from, 'cli', preferredYoloAvailable(tool, from, { remote }));
      const environment = normalizeEnvironmentSelection(toolEnvs[toolId]);
      request = { toolId, projectId: remoteProjectId, sessionId: null, ...(remote ? { remoteIntent: { kind: 'new' as const } } : {}), mode: cappedLaunchMode(modeOf(launchSettings), modeOf(settings)), directory, worktreeIntent: unread && !desktop && !remote ? 'preference' : worktreeIntentForNewWorkbench(settings, { desktop, remote }), ...(environment ? { environment } : {}) };
      const result = await native.launchCli(request);
      const skippedKeys = extractSkippedProtectedKeys(result.envSummary);
      setToolSkippedKeys((prev) => ({ ...prev, [toolId]: skippedKeys }));
      const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
      markRecent(toolId);
      const opened = workbenchSessionId(result);
      if (opened) {
        if (skippedNotice) toasts?.showWarning(skippedNotice);
        onWorkbenchSession?.(opened);
        setStates((old) => ({ ...old, [toolId]: settle(previous, null) }));
        return;
      }
      if (skippedNotice) toasts?.showWarning(skippedNotice);
      const notice = lineNotice('ok', desktop ? t('home.tools.launchedDesktop', { name: toolName }) : t('home.tools.launchedCli', { name: toolName }), skippedNotice || undefined);
      setStates((old) => ({ ...old, [toolId]: settle(previous, notice) }));
      clearNoticeLater(toolId, notice);
    } catch (error) {
      if (request && await failedInWorkbench(desktop)) {
        onWorkbenchFailure?.({ detail: `${t('home.tools.launchFailed', { name: toolName })} ${message(error)}`, retry: { kind: 'launch', request } });
        setStates((old) => ({ ...old, [toolId]: settle(previous, null) }));
        return;
      }
      setStates((old) => ({ ...old, [toolId]: settle(previous, lineNotice('error', t('home.tools.launchFailed', { name: toolName }), message(error))) }));
    } finally {
      acting.current.delete(toolId);
    }
  }

  function clearRememberedDir(toolId: string) {
    if (isRemoteTarget) forgetRemoteDir(remoteTargetId, toolId);
    else launchDirectories.delete(toolId);
    setStates((old) => {
      const current = old[toolId];
      return current ? { ...old, [toolId]: { ...current } } : old;
    });
  }

  // Applying runs the CLI, which an update on this computer is replacing.
  const update = useCliUpdate();
  const updateBlocks = (toolId: string) => !isRemoteTarget && update?.tool === toolId ? t('tools.workspace.updateBlocks', { headline: update.headline }) : '';
  async function switchProfile(toolId: string, profileId: string) {
    if (!profileId || updateBlocks(toolId)) return;
    const previous = states[toolId];
    if (!previous?.workspace || previous.busy || acting.current.has(toolId)) return;
    acting.current.add(toolId);
    requests.current.set(toolId, (requests.current.get(toolId) ?? 0) + 1);
    setChecking(old => { const next = new Set(old); next.delete(toolId); return next; });
    const toolName = tools.find((item) => item.id === toolId)?.name ?? toolId;
    setStates((old) => ({ ...old, [toolId]: { ...previous, busy: true, activity: 'apply', error: null, notice: null } }));
    try {
      await native.applyRegisteredNativeProfile(toolId, profileId, 'global', undefined, false);
      const notice = lineNotice('ok', t('home.tools.applied', { name: toolName }));
      setStates((old) => {
        const current = old[toolId];
        if (!current?.workspace) return old;
        const version = current.workspace.profiles.find((item) => item.id === profileId)?.version ?? current.workspace.binding?.profileVersion ?? 0;
        const workspace = { ...current.workspace, binding: { scopeKey: 'global', tool: toolId, profileId, profileVersion: version, managed: {} } };
        rememberHome(toolId, workspace);
        return { ...old, [toolId]: { ...current, busy: false, activity: null, error: null, notice, workspace } };
      });
      clearNoticeLater(toolId, notice);
    } catch (error) {
      const detail = message(error);
      const profile = previous.workspace?.profiles.find((item) => item.id === profileId);
      // Takeover errors are recognized by their stable code first; the text checks stay
      // as the fallback for payloads without a code.
      if (profile && (errorCode(error) === 'native_takeover_required' || detail.includes('请确认接管') || detail.includes('外部修改'))) {
        try {
          const comparison = await native.compareRegisteredApplication(profileId, 'global', '');
          setConflict({ toolId, toolName, profileName: profile.name, comparison });
          setConflictError('');
          setStates((old) => ({ ...old, [toolId]: settle(previous, null) }));
          return;
        } catch (compareError) {
          const reason = message(compareError);
          const text = t('home.tools.compareFailed', { name: toolName, reason });
          setStates((old) => ({ ...old, [toolId]: settle(previous, { tone: 'error', text, title: text }) }));
          return;
        }
      }
      const text = t('home.tools.notSwitched', { name: toolName, detail });
      setStates((old) => ({ ...old, [toolId]: settle(previous, { tone: 'error', text, title: text }) }));
    } finally {
      acting.current.delete(toolId);
    }
  }

  async function useComparedFile() {
    if (!conflict || conflictBusy || updateBlocks(conflict.toolId)) return;
    const { toolId, toolName, comparison } = conflict;
    setConflictBusy(true);
    requests.current.set(toolId, (requests.current.get(toolId) ?? 0) + 1);
    const previous = states[toolId];
    setConflictError('');
    try {
      await native.applyComparedApplication(comparison, 'global', '');
      setConflict(null);
      const notice = lineNotice('ok', t('home.tools.applied', { name: toolName }));
      setStates((old) => {
        const current = old[toolId];
        if (!current?.workspace) return old;
        const version = current.workspace.profiles.find((item) => item.id === comparison.profile.id)?.version ?? comparison.profile.version;
        const workspace = { ...current.workspace, binding: { scopeKey: 'global', tool: toolId, profileId: comparison.profile.id, profileVersion: version, managed: {} } };
        rememberHome(toolId, workspace);
        return { ...old, [toolId]: { ...current, busy: false, activity: null, error: null, notice, workspace } };
      });
      clearNoticeLater(toolId, notice);
    } catch (error) {
      setConflictError(message(error));
      if (previous) setStates((old) => ({ ...old, [toolId]: settle(previous, null) }));
      // A stale comparison fails every retry; refresh it so the next attempt uses the current files.
      try { const fresh = await native.compareRegisteredApplication(comparison.profile.id, 'global', ''); setConflict((current) => current && current.comparison === comparison ? { ...current, comparison: fresh } : current); } catch { /* keep the error and the old view */ }
    } finally {
      setConflictBusy(false);
    }
  }

  if (!tools.length) return <div className={styles.empty}>{t('home.tools.empty')}</div>;
  const present = new Set(tools.map((item) => item.id));
  // Starred tools lead in the order they were starred; the daily-use list fills in after them.
  const pinned = favorites.flatMap((id) => tools.filter((item) => item.id === id));
  const unpinned = tools.filter((item) => !pinned.includes(item));
  const ranked = [...new Set([...recent, ...configured])].filter((id) => present.has(id) && !favorites.includes(id)).slice(0, commonToolLimit);
  const daily = tools.length <= commonToolLimit ? unpinned
    : ranked.length ? unpinned.filter((item) => ranked.includes(item.id))
    : pinned.length ? []
    : unpinned.slice(0, commonToolLimit);
  const common = [...pinned, ...daily];
  const others = unpinned.filter((item) => !daily.includes(item));
  // The heading only names the rows a folded list keeps visible; an expanded list names both bands,
  // so the common-tools title never covers the rows that came from the fold.
  const groups = othersOpen && others.length > 0
    ? [{ label: t('home.tools.groupCommon'), items: common }, { label: t('home.tools.groupOther'), items: others }]
    : [{ label: others.length > 0 ? t('home.tools.groupCommon') : '', items: common }];
  return <div className={styles.list} aria-label={t('home.managed.title')}><RemoteReadStatus state={remoteReads} /><RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale} /><RemoteAgentRecovery error={remoteAgentError} onRetry={() => setRemoteProbeRetry((value) => value + 1)} />
    {groups.flatMap((group, index) => [
      ...(group.label ? [<div key={`group:${group.label}`} className={index === 0 ? 'sr-only' : styles.groupLabel}>{group.label}</div>] : []),
      ...group.items.map((tool) => {
      const loaded = states[tool.id];
      const isRemote = remoteTargetId !== 'local';
      const remote = remoteStates[tool.id];
      const workspace = loaded?.workspace;
      const profiles = workspace?.profiles ?? [];
      const selected = profiles.find((item) => item.id === workspace?.binding?.profileId);
      const appliedCurrent = !!selected && workspace?.binding?.profileVersion === selected.version;
      const installed = isRemote ? remote?.installed === true : !!workspace?.probe.selectedPath;
      const failedProbe = !isRemote && !installed && workspace?.probe.installations.find(item => item.status === 'probe_failed');
      const failedCheck = !!(failedProbe || loaded?.error || remote?.detail);
      const writable = workspace?.probe.nativeWrites.state === 'supported';
      const launchMode = preferredLaunchMode(launchSettings, 'cli', preferredYoloAvailable(tool, launchSettings, { remote: isRemote }));
      const desktop = tool.launchForm === 'desktop';
      const rememberedDir = isRemote ? rememberedRemoteDir(remoteTargetId, tool.id) : launchDirectories.get(tool.id);
      const waits = updateBlocks(tool.id);
      const switchTitle = waits ? waits : !workspace ? undefined : !writable ? workspace.probe.nativeWrites.reason || t('home.tools.notWritable') : t('home.tools.switchHint');
      const launchTitle = !installed && workspace ? t('home.tools.launchRelaunch')
        : desktop ? t('home.tools.launchDesktop')
        : [rememberedDir ? t('home.tools.launchInDir', { dir: displayPath(rememberedDir) }) : '', launchMode === 'yolo' ? t('home.tools.launchYolo') : launchSettings?.cliMode === 'yolo' ? t('home.tools.launchYoloFallback') : ''].filter(Boolean).join(t('home.tools.titleSeparator')) || undefined;
      const line = isRemote && remote?.detail
        ? lineNotice('error', t('home.tools.probeFailedNotice', { name: tool.name }), remote.detail)
        : loaded?.error
        ? lineNotice('error', t('home.tools.probeFailedNotice', { name: tool.name }), loaded.error)
        : failedProbe
        ? lineNotice('error', t('home.tools.probeFailedNotice', { name: tool.name }), failedProbe.detail ?? '')
        : loaded?.activity === 'apply'
          ? lineNotice('pending', t('home.tools.applying', { name: tool.name }))
          : loaded?.notice ?? null;
      const statusState: 'ok' | 'warn' | 'error' | 'loading' | 'missing' = isRemote
        ? remoteChecking.has(tool.id) ? 'loading' : installed ? 'ok' : remote?.detail ? 'error' : remote ? 'missing' : 'loading'
        : checking.has(tool.id) && !installed ? 'loading' : loaded?.error ? 'error' : !workspace ? 'loading' : installed ? 'ok' : failedProbe ? 'warn' : 'missing';
      const version = statusState !== 'ok' ? null : isRemote ? remote?.version || null : workspace?.probe.installations.find((item) => item.path === workspace.probe.selectedPath)?.version ?? null;
      const status = version
        ? <span className={styles.version} data-status="managedTool.ok" title={t('home.tools.versionTitle', { version })}>{version}</span>
        : <StatusBadge dot={statusState !== 'missing' && statusState !== 'ok'} domain="managedTool" state={statusState} />;
      // Install guidance and the edit entry after a failure are recovery paths, so they stay on the row;
      // for a healthy tool the edit entry sits in the row menu.
      const recovery = (workspace && !installed) || !!loaded?.error || line?.tone === 'error';
      const configureLabel = workspace && !installed && !failedCheck ? t('home.tools.goInstall') : t('home.tools.editConfig');
      const openConfig = () => onOpenTool(tool.id, { resource: 'config' });
      const createProfile = !isRemote && installed && workspace && !loaded?.error && !profiles.length
        && tool.nativeConfig?.state !== 'unsupported' && tool.nativeConfig?.state !== 'planned'
        ? () => onOpenTool(tool.id, { create: true }) : null;
      const openLabel = t('home.tools.openNamed', { name: tool.name });
      const versionTitle = version ? `${openLabel} · ${t('home.tools.versionTitle', { version })}` : openLabel;
      const chooseDir = () => void launchTool(tool.id, true);
      const checkingNow = checking.has(tool.id) || remoteChecking.has(tool.id);
      const checkable = isRemote ? !!remote?.detail || !installed : !installed && (!!workspace || !!loaded?.error);
      const checkAgain = () => { if (isRemote) setRemoteProbeRetry((value) => value + 1); else recheck.current(tool.id); };
      const menuItems = [
        checkable && <button key="recheck" type="button" role="menuitem" disabled={checkingNow || !!loaded?.busy} onClick={checkAgain}><Icon name="refresh" size={14} /><span>{t('home.tools.recheck')}</span></button>,
        <button key="star" type="button" role="menuitem" onClick={() => toggleFavorite(tool.id)}><Icon name="star" size={14} /><span>{favorites.includes(tool.id) ? t('home.tools.unfavoriteTitle') : t('home.tools.favoriteTitle')}</span></button>,
        !desktop && <button key="dir" type="button" role="menuitem" disabled={!installed || !!loaded?.busy} onClick={chooseDir}><Icon name="folder" size={14} /><span>{t('home.tools.chooseOtherDir')}</span></button>,
        !desktop && rememberedDir && <button key="clear" type="button" role="menuitem" onClick={() => clearRememberedDir(tool.id)}><Icon name="close" size={14} /><span>{t('home.tools.clearRememberedDir')}</span></button>,
        createProfile && <button key="new" type="button" role="menuitem" onClick={createProfile}><Icon name="plus" size={14} /><span>{t('home.tools.newProfile')}</span></button>,
        !recovery && <button key="config" type="button" role="menuitem" onClick={openConfig}><Icon name="sliders" size={14} /><span>{t('home.tools.editConfigItem')}</span></button>,
      ].filter(Boolean);
      return <div className={styles.row} data-tool-row data-attention={!!line || undefined} data-missing={(!line && recovery) || undefined} key={tool.id}>
        <button type="button" className={styles.name} aria-label={openLabel} title={versionTitle} onClick={openConfig}>
          <ToolIcon toolId={tool.id} size={20} /><strong>{tool.name}</strong>
          {favorites.includes(tool.id) && <span className={styles.pinned} aria-hidden="true"><Icon name="star" size={12} /></span>}
        </button>
        <div className={styles.switch}>
          {loaded?.error ? null
            : !workspace ? (nativeAvailable ? <><span className="sr-only">{t('home.tools.loadingConfig')}</span><span className={styles.loadingBar} aria-hidden="true" /></> : <span className={styles.unset}>{t('home.tools.nativeOnly')}</span>)
            : profiles.length ? <ProfileMenu label={t('home.tools.switchProfileLabel', { name: tool.name })} profiles={profiles} selected={selected} appliedCurrent={appliedCurrent} disabled={!!loaded?.busy || !writable || !!waits} title={switchTitle} onSwitch={(profileId) => void switchProfile(tool.id, profileId)} />
            : !installed ? null
            : isRemote ? <span className={styles.unset} title={remote?.executable}>{remote?.executable}</span>
            : createProfile ? <button type="button" className={styles.create} onClick={createProfile}
                title={t('home.tools.newProfile')} aria-label={t('home.tools.createNamed', { name: tool.name })}>
                <Icon name="plus" size={13} /><span>{t('home.tools.newProfile')}</span>
              </button>
            : <span className={styles.unset} title={switchTitle}>{t('home.tools.unconfigured')}</span>}
        </div>
        <div className={styles.status}>{status}</div>
        <div className={styles.rowActions}>
          <button type="button" className={styles.favorite} aria-pressed={favorites.includes(tool.id)} aria-label={t('home.tools.favorite', { name: tool.name })} title={favorites.includes(tool.id) ? t('home.tools.unfavoriteTitle') : t('home.tools.favoriteTitle')} onClick={() => toggleFavorite(tool.id)}><Icon name="star" size={14} /></button>
          {!desktop && installed && <SessionEnvPicker compact variant="quiet" value={toolEnvs[tool.id] ?? emptyEnvironmentSelection()} onChange={(next) => { setToolEnvs((prev) => ({ ...prev, [tool.id]: next })); setToolSkippedKeys((prev) => ({ ...prev, [tool.id]: [] })); }} skippedProtectedKeys={toolSkippedKeys[tool.id]} disabled={!!loaded?.busy} />}
          {checkable ? <Button size="sm" className={styles.recheck} icon={<Icon name="refresh" size={14} />} disabled={checkingNow || loaded?.busy} onClick={checkAgain}>{checkingNow ? t('home.tools.statusChecking') : t('home.tools.recheck')}</Button>
            : <Button size="sm" icon={<Icon name="play" size={14} />} disabled={!installed || loaded?.busy} loading={loaded?.activity === 'launch'} title={launchTitle} onClick={() => void launchTool(tool.id)} onContextMenu={(event) => { event.preventDefault(); if (!installed || loaded?.busy) return; void launchTool(tool.id, true); }}>{loaded?.activity === 'launch' ? t('home.tools.launching') : t('home.tools.launch')}</Button>}
          {recovery && <Button size="sm" variant="ghost" className={styles.recovery} onClick={openConfig}>{configureLabel}</Button>}
          {menuItems.length > 0 && <RowMenu label={t('home.tools.rowMenu', { name: tool.name })}>{menuItems}</RowMenu>}
        </div>
        {line && <div className={styles.note} data-tone={line.tone} role={line.tone === 'error' ? 'alert' : 'status'} title={line.title}>{line.text}</div>}
      </div>;
      }),
    ])}
    {others.length > 0 && <div className={styles.more}><button type="button" aria-expanded={othersOpen} onClick={toggleOthers}><Icon name={othersOpen ? 'arrowUp' : 'more'} size={14} />{othersOpen ? t('home.tools.otherToolsLess') : t('home.tools.otherTools', { count: others.length })}</button></div>}
    <GuideDialog open={!!conflict} title={t('home.conflict.title')} hint={conflict ? t('home.conflict.hint', { tool: conflict.toolName, profile: conflict.profileName }) : undefined} onClose={() => { setConflict(null); setConflictError(''); }}>
      {conflict && <div aria-label={t('home.conflict.label')}>{conflict.comparison.files.map((file, index) => <ConflictCompare key={file.role} title={file.role} banner={index === 0 ? t('home.conflict.banner') : undefined} currentContent={file.current} nextContent={file.proposedText ?? ''} format={file.format} actions={false} onKeepCurrent={() => { setConflict(null); setConflictError(''); }} onUseNext={() => void useComparedFile()} />)}{conflictError && <p role="alert">{conflictError}</p>}{updateBlocks(conflict.toolId) && <p id="home-conflict-waits">{updateBlocks(conflict.toolId)}</p>}<div className="file-conflict-actions"><Button onClick={() => { setConflict(null); setConflictError(''); }}>{t('common.conflict.keepCurrent')}</Button><Button variant="primary" disabled={conflictBusy || !!updateBlocks(conflict.toolId)} aria-describedby={updateBlocks(conflict.toolId) ? 'home-conflict-waits' : undefined} onClick={() => void useComparedFile()}>{conflictBusy ? t('tools.workspace.applying') : t('common.conflict.useNext')}</Button></div></div>}
    </GuideDialog>
    {remotePicker.element}
  </div>;
}

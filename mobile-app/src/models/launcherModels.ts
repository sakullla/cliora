/**
 * Pure domain models for Mobile & Web Prompt-First Session Launcher and Unified Resume
 * (R4, R5, R6, R7, R8 — zero DOM / Tauri dependencies so Node 26 unit tests execute directly).
 */

import type {
  AcpInitialSettingSelector,
  AcpProtocolPreference,
  AcpSessionSnapshot,
} from '../../../src/types/acp.ts';
import type { HistorySession } from '../../../src/types/history.ts';
import type {
  RemoteAcpAttachment,
  RemoteAcpCatalogSelector,
  RemoteAcpConfigCatalogEntry,
  RemoteAcpInitialSetting,
  RemoteLaunchInteraction,
  RemoteLaunchMode,
  RemoteLaunchRequest,
  RemoteWorktreeBase,
} from '../../../src/types/mobileRemote.ts';
import type {
  BusinessWorkspace,
  WorkspaceLocation,
} from '../../../src/types/workspaces.ts';
import type { WorkbenchWorktree } from '../../../src/types/launch.ts';
import {
  ACP_CONFIG_CATALOG_LIMIT,
  ACP_INITIAL_SELECTORS,
  catalogSelectorsFromConfig,
} from '../../../src/features/sessions/acp/acpConfigCatalog.ts';
import type {
  CatalogAdapter,
  CatalogProject,
  LaunchCatalogPayload,
} from '../types/companion.ts';
import type { CapabilitySet, DraftStorageLike } from './companionModels.ts';

// ---------------------------------------------------------------------------
// 1. Per-host MRU persistence (R5)
// ---------------------------------------------------------------------------

export const LAUNCHER_MRU_STORAGE_PREFIX = 'cliora.mobile.launcher.mru';
export const MOBILE_ACP_CONFIG_CATALOG_PREFIX = 'cliora.mobile.acpConfigCatalog';

export type LauncherLocationKind = 'project' | 'workspace' | 'custom';

export type LauncherMruRecord = {
  targetId: string;
  locationKind: LauncherLocationKind;
  projectId: string | null;
  workspaceId: string | null;
  repositoryId: string | null;
  directory: string | null;
  toolId: string;
  interaction: RemoteLaunchInteraction;
  presetId: string | null;
  updatedAt: number;
};

function resolveStorage(storage?: DraftStorageLike | null): DraftStorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (
      typeof globalThis !== 'undefined' &&
      'localStorage' in globalThis &&
      globalThis.localStorage
    ) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function cleanText(value: unknown, maxLen = 1024): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

export function buildLauncherMruStorageKey(hostId: string | null | undefined): string {
  const hid = (hostId ?? '').trim() || 'default';
  return `${LAUNCHER_MRU_STORAGE_PREFIX}.${hid}`;
}

function parseLauncherRecord(parsed: unknown): LauncherMruRecord | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>;
  const locationKind: LauncherLocationKind =
    rec.locationKind === 'workspace' || rec.locationKind === 'custom' ? rec.locationKind : 'project';
  const rawDirectory = cleanText(rec.directory, 4096);
  return {
    targetId: cleanText(rec.targetId) ?? 'local',
    locationKind,
    projectId: cleanText(rec.projectId),
    workspaceId: cleanText(rec.workspaceId),
    repositoryId: cleanText(rec.repositoryId),
    directory: rawDirectory ? stripWindowsVerbatimPrefix(rawDirectory) || null : null,
    toolId: cleanText(rec.toolId) ?? '',
    interaction: rec.interaction === 'terminal' ? 'terminal' : 'acp',
    presetId: cleanText(rec.presetId),
    updatedAt:
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
  };
}

export function loadLauncherMru(
  hostId: string | null | undefined,
  storage?: DraftStorageLike | null,
): LauncherMruRecord | null {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(buildLauncherMruStorageKey(hostId));
    return raw ? parseLauncherRecord(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function saveLauncherMru(
  hostId: string | null | undefined,
  record: LauncherMruRecord,
  storage?: DraftStorageLike | null,
): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    const normalizedRecord: LauncherMruRecord = {
      ...record,
      directory: record.directory ? stripWindowsVerbatimPrefix(record.directory) || null : null,
    };
    store.setItem(buildLauncherMruStorageKey(hostId), JSON.stringify(normalizedRecord));
    return true;
  } catch {
    return false;
  }
}

export const LAUNCH_DRAFT_STORAGE_PREFIX = 'cliora.mobile.launcher.draft';

/** What was typed for a new session and, with it, what was picked. YOLO is never part of it. */
export type LaunchDraft = { text: string; choice: LauncherMruRecord | null };

const launchDraftKey = (hostId: string | null | undefined) =>
  `${LAUNCH_DRAFT_STORAGE_PREFIX}.${(hostId ?? '').trim() || 'default'}`;

export function loadLaunchDraft(
  hostId: string | null | undefined,
  storage?: DraftStorageLike | null,
): LaunchDraft {
  try {
    const parsed: unknown = JSON.parse(resolveStorage(storage)?.getItem(launchDraftKey(hostId)) ?? 'null');
    if (!parsed || typeof parsed !== 'object') return { text: '', choice: null };
    const { text, choice } = parsed as Record<string, unknown>;
    return { text: typeof text === 'string' ? text : '', choice: parseLauncherRecord(choice) };
  } catch {
    return { text: '', choice: null };
  }
}

/** Without text there is no draft, and what was picked is forgotten with it. */
export function saveLaunchDraft(
  hostId: string | null | undefined,
  draft: LaunchDraft,
  storage?: DraftStorageLike | null,
): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    if (draft.text.trim()) store.setItem(launchDraftKey(hostId), JSON.stringify(draft));
    else store.removeItem(launchDraftKey(hostId));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 2. Adapter capability normalization & location extraction (R5)
// ---------------------------------------------------------------------------

export type NormalizedCatalogAdapter = {
  id: string;
  name: string;
  installed: boolean;
  acpSupported: boolean;
  acpReason: string | null;
  yoloSupported: boolean;
  acpYoloSupported?: boolean;
  launchSupported: boolean;
  launchReason: string | null;
  remoteAcpRefusal: string | null;
  /** R16 read-only custom stdio ACP agent marker from desktop `LaunchCatalog`. */
  custom?: boolean;
};

export function supportsLaunchYolo(adapter: NormalizedCatalogAdapter | undefined, interaction: RemoteLaunchInteraction) {
  if (!adapter) return false;
  return interaction === 'acp' ? adapter.acpYoloSupported ?? adapter.yoloSupported : adapter.yoloSupported;
}

type RawDescriptorLike = {
  id?: unknown;
  name?: unknown;
  acp?: unknown;
  launch?: unknown;
  launchForm?: unknown;
  yoloAvailable?: unknown;
};

export function normalizeCatalogAdapters(
  adapters: readonly CatalogAdapter[] | null | undefined,
): NormalizedCatalogAdapter[] {
  if (!Array.isArray(adapters)) return [];
  const out: NormalizedCatalogAdapter[] = [];
  const seen = new Set<string>();

  for (const raw of adapters) {
    if (!raw || typeof raw !== 'object') continue;
    const desc = (raw.descriptor ?? null) as RawDescriptorLike | null;
    const id = cleanText(desc?.id ?? raw.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const name = cleanText(desc?.name ?? raw.name) ?? id;
    const installed = typeof raw.installed === 'boolean' ? raw.installed : true;

    const acpObj =
      (raw.acp && typeof raw.acp === 'object'
        ? (raw.acp as Record<string, unknown>)
        : desc?.acp && typeof desc.acp === 'object'
          ? (desc.acp as Record<string, unknown>)
          : null);

    let acpSupported = true;
    if (typeof raw.acpSupported === 'boolean') {
      acpSupported = raw.acpSupported;
    } else if (typeof raw.acp === 'boolean') {
      acpSupported = raw.acp;
    } else if (acpObj) {
      const state = cleanText(acpObj.state)?.toLowerCase();
      if (state === 'unsupported') {
        acpSupported = false;
      } else if ('entry' in acpObj && acpObj.entry == null) {
        acpSupported = false;
      }
    }

    const acpReason =
      cleanText(raw.acpReason) ??
      cleanText(acpObj?.reason) ??
      null;

    const remoteAcpRefusal = cleanText(acpObj?.remoteRefusal);

    const launchObj =
      (raw.launch && typeof raw.launch === 'object'
        ? (raw.launch as Record<string, unknown>)
        : desc?.launch && typeof desc.launch === 'object'
          ? (desc.launch as Record<string, unknown>)
          : null);
    const launchForm = cleanText(raw.launchForm ?? desc?.launchForm)?.toLowerCase();

    let launchSupported = true;
    if (typeof raw.launchSupported === 'boolean') {
      launchSupported = raw.launchSupported;
    } else if (launchForm === 'desktop') {
      launchSupported = false;
    } else if (cleanText(launchObj?.state)?.toLowerCase() === 'unsupported') {
      launchSupported = false;
    }

    const launchReason = cleanText(launchObj?.reason);

    let yoloSupported = false;
    if (typeof raw.yoloSupported === 'boolean') {
      yoloSupported = raw.yoloSupported;
    } else if (typeof raw.yoloAvailable === 'boolean') {
      yoloSupported = raw.yoloAvailable;
    } else if (typeof desc?.yoloAvailable === 'boolean') {
      yoloSupported = desc.yoloAvailable;
    }

    out.push({
      id,
      name,
      installed,
      acpSupported,
      acpReason,
      yoloSupported,
      acpYoloSupported: acpObj?.entry && typeof acpObj.entry === 'object'
        ? Boolean((acpObj.entry as Record<string, unknown>).yolo)
        : yoloSupported,
      launchSupported,
      launchReason,
      remoteAcpRefusal,
      custom: Boolean(raw.custom),
    });
  }

  return out;
}

export type NormalizedWorkspaceRepo = {
  key: string;
  workspaceId: string;
  workspaceName: string;
  repositoryId: string;
  repositoryName: string;
  directory: string;
  projectId: string | null;
  targetId: string | null;
  available: boolean;
  worktrees: WorkbenchWorktree[];
};

function normalizeWorktrees(
  worktrees: readonly WorkbenchWorktree[] | null | undefined,
): WorkbenchWorktree[] {
  if (!Array.isArray(worktrees)) return [];
  return worktrees.map((wt) => ({
    ...wt,
    path: typeof wt.path === 'string' ? stripWindowsVerbatimPrefix(wt.path) : wt.path,
  }));
}

function normalizeCatalogProject(project: CatalogProject): CatalogProject {
  const normalizedPath =
    typeof project.path === 'string' ? stripWindowsVerbatimPrefix(project.path) : project.path;
  return {
    ...project,
    path: normalizedPath,
    worktrees: Array.isArray(project.worktrees)
      ? normalizeWorktrees(project.worktrees)
      : project.worktrees,
  };
}

function matchesWorkspaceLocationTarget(loc: WorkspaceLocation, targetId: string): boolean {
  if (targetId === 'local') {
    return !loc.targetId;
  }
  return loc.targetId === targetId;
}

export function extractWorkspaceRepos(
  workspaces: readonly (BusinessWorkspace | Record<string, unknown>)[] | null | undefined,
  targetId: string,
): NormalizedWorkspaceRepo[] {
  if (!Array.isArray(workspaces)) return [];
  const out: NormalizedWorkspaceRepo[] = [];

  for (const rawWs of workspaces) {
    if (!rawWs || typeof rawWs !== 'object') continue;
    const ws = rawWs as Partial<BusinessWorkspace>;
    const workspaceId = cleanText(ws.id);
    const workspaceName = cleanText(ws.name);
    if (!workspaceId || !workspaceName || !Array.isArray(ws.repositories)) continue;

    for (const repo of ws.repositories) {
      if (!repo || typeof repo !== 'object') continue;
      const repositoryId = cleanText(repo.id);
      const repositoryName = cleanText(repo.name);
      if (!repositoryId || !repositoryName || !Array.isArray(repo.locations)) continue;

      const matching = repo.locations.filter(
        (loc) =>
          loc &&
          matchesWorkspaceLocationTarget(loc, targetId) &&
          Boolean(cleanText(loc.path, 4096)),
      );
      const chosen = matching.find((loc) => loc.available) ?? matching[0];
      if (!chosen || !chosen.path) continue;

      out.push({
        key: `${workspaceId}:${repositoryId}`,
        workspaceId,
        workspaceName,
        repositoryId,
        repositoryName,
        directory: stripWindowsVerbatimPrefix(chosen.path),
        projectId: cleanText(chosen.projectId),
        targetId: cleanText(chosen.targetId),
        available: Boolean(chosen.available),
        worktrees: normalizeWorktrees(chosen.worktrees),
      });
    }
  }

  return out;
}

export function extractTargetProjects(
  catalog: LaunchCatalogPayload | null | undefined,
  targetId: string,
): CatalogProject[] {
  if (!catalog) return [];
  if (targetId === 'local') {
    const localProjects = (catalog.projects ?? []).filter((p) => !p.isRemote);
    const hasWorkspaces = (catalog.workspaces ?? []).length > 0;
    const nonWorkspaceBacked = hasWorkspaces
      ? localProjects.filter((p) => !p.workspaceBacked)
      : localProjects;
    const chosen = nonWorkspaceBacked.length > 0 ? nonWorkspaceBacked : localProjects;
    return chosen.map(normalizeCatalogProject);
  }

  const out: CatalogProject[] = [];
  const seen = new Set<string>();
  const target = (catalog.remote_targets ?? []).find((t) => t.id === targetId);
  if (target?.projects && target.projects.length > 0) {
    for (const rp of target.projects) {
      const id = rp.remoteProjectKey ?? `remote:${rp.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: rp.name,
        path: typeof rp.path === 'string' ? stripWindowsVerbatimPrefix(rp.path) : rp.path,
        available: true,
        preferredTool: rp.preferredTool ?? null,
        lastOpened: rp.updatedAt,
        modelOverrides: {},
        selectedProfiles: {},
        appliedProfiles: {},
        reapplyProfiles: {},
        isRemote: true,
        targetId: rp.targetId,
        remoteProjectKey: id,
        worktrees: [],
      });
    }
  }

  for (const p of catalog.projects ?? []) {
    if (!p.isRemote || p.targetId !== targetId) continue;
    const key = p.remoteProjectKey ?? (p.id.startsWith('remote:') ? p.id : `remote:${p.id}`);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalizeCatalogProject({ ...p, id: key, remoteProjectKey: key }));
  }

  return out;
}

/** Where a new session starts: a registered project, a repository of a business project or any folder. */
export type LaunchPlace = {
  key: string;
  kind: 'project' | 'workspace';
  projectId: string | null;
  workspaceId: string | null;
  repositoryId: string | null;
  name: string;
  path: string;
  available: boolean;
  preferredTool: string | null;
  /** Unix seconds of the last use known here; 0 when never. */
  usedAt: number;
  /** Another place has the same name, so the path has to be readable in full. */
  duplicate: boolean;
  worktrees: WorkbenchWorktree[];
};

/** A session of this host, for the order of the places and the first suggestion. Seconds. */
export type RecentLaunchSession = {
  projectId: string | null;
  directory: string;
  toolId: string;
  updatedAt: number;
};

const toSeconds = (time: number | null | undefined) =>
  typeof time !== 'number' || !Number.isFinite(time) ? 0 : time > 1e11 ? time / 1000 : time;

const placePathKey = (path: string) =>
  stripWindowsVerbatimPrefix(path).replace(/\\/g, '/').replace(/\/+$/, '');

function sessionIsIn(place: Pick<LaunchPlace, 'projectId' | 'path'>, session: RecentLaunchSession): boolean {
  if (session.projectId && session.projectId === place.projectId) return true;
  return Boolean(place.path) && placePathKey(session.directory) === placePathKey(place.path);
}

/** Every place of a target, last used first. Places never used keep the order of the desktop. */
export function launchPlaces(
  catalog: LaunchCatalogPayload | null | undefined,
  targetId: string,
  recent: readonly RecentLaunchSession[] = [],
): LaunchPlace[] {
  return listPlaces(catalog, targetId, recent).sort((a, b) => b.usedAt - a.usedAt);
}

function listPlaces(
  catalog: LaunchCatalogPayload | null | undefined,
  targetId: string,
  recent: readonly RecentLaunchSession[],
): LaunchPlace[] {
  const out: LaunchPlace[] = extractTargetProjects(catalog, targetId).map((project) => ({
    key: `project:${project.id}`,
    kind: 'project',
    projectId: project.id,
    workspaceId: null,
    repositoryId: null,
    name: cleanText(project.name) ?? project.path ?? project.id,
    path: project.path ?? '',
    available: project.available !== false && Boolean(project.path),
    preferredTool: cleanText(project.preferredTool),
    usedAt: toSeconds(project.lastOpened),
    duplicate: false,
    worktrees: project.worktrees ?? [],
  }));
  const paths = new Set(out.map((place) => placePathKey(place.path)));
  for (const repo of extractWorkspaceRepos(catalog?.workspaces, targetId)) {
    if (paths.has(placePathKey(repo.directory))) continue;
    out.push({
      key: `workspace:${repo.key}`,
      kind: 'workspace',
      projectId: repo.projectId,
      workspaceId: repo.workspaceId,
      repositoryId: repo.repositoryId,
      name: repo.repositoryName,
      path: repo.directory,
      available: repo.available,
      preferredTool: null,
      usedAt: 0,
      duplicate: false,
      worktrees: repo.worktrees,
    });
  }
  const names = new Map<string, number>();
  for (const place of out) {
    const name = place.name.toLowerCase();
    names.set(name, (names.get(name) ?? 0) + 1);
    for (const session of recent) {
      if (session.updatedAt > place.usedAt && sessionIsIn(place, session)) place.usedAt = session.updatedAt;
    }
  }
  for (const place of out) place.duplicate = (names.get(place.name.toLowerCase()) ?? 0) > 1;
  return out;
}

export function filterLaunchPlaces(places: readonly LaunchPlace[], query: string): LaunchPlace[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return places.filter((place) => {
    const text = `${place.name} ${place.path}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** The tools that can start here: installed, launchable and able to run the chosen kind of session. */
export function usableLaunchTools(
  adapters: readonly NormalizedCatalogAdapter[],
  targetId: string,
  interaction: RemoteLaunchInteraction,
): NormalizedCatalogAdapter[] {
  return adapters.filter(
    (a) =>
      a.launchSupported &&
      (targetId !== 'local' || a.installed) &&
      (interaction === 'acp'
        ? a.acpSupported && (targetId === 'local' || !a.remoteAcpRefusal)
        : !a.custom),
  );
}

/**
 * Resolves preferred tool when switching to a registered project:
 * honors `project.preferredTool` when it exists in the adapter catalog and is usable on this host.
 */
export function resolvePreferredToolForProject(
  project: Pick<CatalogProject, 'preferredTool'> | null | undefined,
  adapters: readonly NormalizedCatalogAdapter[],
  currentToolId: string,
  targetId: string,
): string {
  const preferred = cleanText(project?.preferredTool);
  if (!preferred) return currentToolId;
  const match = adapters.find((a) => a.id === preferred);
  if (!match) return currentToolId;
  if (!match.launchSupported) return currentToolId;
  if (targetId === 'local' && !match.installed) return currentToolId;
  return match.id;
}

export type InitialLauncherContext = {
  targetId: string;
  locationKind: LauncherLocationKind;
  projectId: string;
  workspaceId: string;
  repositoryId: string;
  customDirectory: string;
  /** The folder of the last launch or of the draft when it cannot be used any more, else empty. */
  unavailable: string;
  toolId: string;
  interaction: RemoteLaunchInteraction;
  presetId: string;
};

export function resolveInitialLauncherContext(
  catalog: LaunchCatalogPayload | null | undefined,
  mru: LauncherMruRecord | null | undefined,
  /** Sessions of this host. With them, a missing record falls back to the place used last, else to the first. */
  recent?: readonly RecentLaunchSession[],
): InitialLauncherContext {
  const adapters = normalizeCatalogAdapters(catalog?.adapters);
  const enabledTargets = (catalog?.remote_targets ?? []).filter((t) => t.enabled !== false);

  let targetId = 'local';
  if (mru?.targetId && mru.targetId !== 'local') {
    if (enabledTargets.some((t) => t.id === mru.targetId)) {
      targetId = mru.targetId;
    }
  }

  // Only a place the person can also pick from the list is suggested.
  const places = recent ? launchPlaces(catalog, targetId, recent) : listPlaces(catalog, targetId, []);
  let place: LaunchPlace | undefined;
  let customDirectory = '';
  let unavailable = '';
  if (mru && mru.targetId === targetId) {
    const directory = mru.directory ? stripWindowsVerbatimPrefix(mru.directory) : '';
    if (mru.locationKind === 'custom') {
      customDirectory = directory;
    } else {
      const known = places.filter((item) =>
        mru.locationKind === 'workspace'
          ? item.kind === 'workspace' && item.workspaceId === mru.workspaceId
            && (!mru.repositoryId || item.repositoryId === mru.repositoryId)
          : item.kind === 'project' && item.projectId === mru.projectId);
      // The same folder may be listed as a project now and as a repository before, or the other way round.
      if (directory) {
        known.push(...places.filter((item) => placePathKey(item.path) === placePathKey(directory)));
      }
      place = known.find((item) => item.available);
      if (!place) unavailable = directory || known[0]?.path || '';
    }
  }

  if (!place && !customDirectory) {
    const lastSession = [...(recent ?? [])]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .find((session) => places.some((item) => item.available && sessionIsIn(item, session)));
    place =
      (lastSession && places.find((item) => item.available && sessionIsIn(item, lastSession))) ||
      places.find((item) => item.available);
    if (!place && targetId === 'local' && cleanText(catalog?.home_directory, 4096)) {
      customDirectory = stripWindowsVerbatimPrefix(catalog!.home_directory!);
    }
  }

  const locationKind: LauncherLocationKind = place?.kind ?? (customDirectory ? 'custom' : 'project');

  const interaction: RemoteLaunchInteraction = mru?.interaction === 'terminal' ? 'terminal' : 'acp';
  // A tool that was uninstalled or cannot run this kind of session is never suggested.
  const usable = usableLaunchTools(adapters, targetId, interaction);
  const lastTools = [...(recent ?? [])].sort((a, b) => b.updatedAt - a.updatedAt).map((s) => s.toolId);
  const toolId =
    [mru?.toolId, place?.preferredTool, ...lastTools].find((id) =>
      usable.some((a) => a.id === id),
    ) ??
    usable[0]?.id ??
    '';

  const presetId =
    mru?.presetId && (catalog?.presets ?? []).some((p) => p.id === mru.presetId)
      ? mru.presetId
      : '';

  return {
    targetId,
    locationKind,
    projectId: place?.kind === 'project' ? place.projectId ?? '' : '',
    workspaceId: place?.workspaceId ?? '',
    repositoryId: place?.repositoryId ?? '',
    customDirectory,
    unavailable,
    toolId,
    interaction,
    presetId,
  };
}

// ---------------------------------------------------------------------------
// 3. Per-host ACP Config Catalog persistence & merge (R6)
// ---------------------------------------------------------------------------

export function buildObservedCatalogStorageKey(hostId: string | null | undefined): string {
  const hid = (hostId ?? '').trim() || 'default';
  return `${MOBILE_ACP_CONFIG_CATALOG_PREFIX}.${hid}`;
}

function normalizeCatalogEntry(raw: unknown): RemoteAcpConfigCatalogEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const toolId = cleanText(obj.toolId);
  const protocol: AcpProtocolPreference | null =
    obj.protocol === 'auto' ? 'auto' : obj.protocol === 'v1' ? 'v1' : null;
  if (!toolId || !protocol || !Array.isArray(obj.selectors)) return null;

  const selectors: RemoteAcpCatalogSelector[] = [];
  for (const item of obj.selectors) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (!ACP_INITIAL_SELECTORS.includes(rec.selector as AcpInitialSettingSelector)) continue;
    const selector = rec.selector as AcpInitialSettingSelector;
    if (selectors.some((s) => s.selector === selector)) continue;
    if (!Array.isArray(rec.options)) continue;
    const options: Array<{ value: string; name: string }> = [];
    for (const opt of rec.options) {
      if (!opt || typeof opt !== 'object') continue;
      const o = opt as Record<string, unknown>;
      const value = cleanText(o.value, 512);
      if (!value || options.some((existing) => existing.value === value)) continue;
      options.push({ value, name: cleanText(o.name, 512) ?? value });
    }
    if (options.length === 0) continue;
    selectors.push({
      selector,
      configId: cleanText(rec.configId, 512),
      options,
    });
  }

  if (selectors.length === 0) return null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
  return { toolId, protocol, selectors, updatedAt };
}

export function extractCatalogEntryFromSnapshot(
  snapshot: Pick<AcpSessionSnapshot, 'toolId' | 'config' | 'connection'> | null | undefined,
  nowMs = Date.now(),
): RemoteAcpConfigCatalogEntry | null {
  if (!snapshot) return null;
  const toolId = cleanText(snapshot.toolId);
  if (!toolId) return null;
  const selectors = catalogSelectorsFromConfig(snapshot.config);
  if (selectors.length === 0) return null;
  const protocol: AcpProtocolPreference =
    snapshot.connection?.preference === 'auto' ? 'auto' : 'v1';
  return {
    toolId,
    protocol,
    selectors,
    updatedAt: nowMs,
  };
}

export function loadObservedAcpConfigCatalog(
  hostId: string | null | undefined,
  storage?: DraftStorageLike | null,
): RemoteAcpConfigCatalogEntry[] {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(buildObservedCatalogStorageKey(hostId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RemoteAcpConfigCatalogEntry[] = [];
    for (const item of parsed) {
      const entry = normalizeCatalogEntry(item);
      if (
        entry &&
        !out.some((k) => k.toolId === entry.toolId && k.protocol === entry.protocol)
      ) {
        out.push(entry);
      }
      if (out.length >= ACP_CONFIG_CATALOG_LIMIT) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordObservedAcpConfig(
  hostId: string | null | undefined,
  snapshot: Pick<AcpSessionSnapshot, 'toolId' | 'config' | 'connection'> | null | undefined,
  storage?: DraftStorageLike | null,
  nowMs = Date.now(),
): { changed: boolean; entries: RemoteAcpConfigCatalogEntry[] } {
  const existing = loadObservedAcpConfigCatalog(hostId, storage);
  const entry = extractCatalogEntryFromSnapshot(snapshot, nowMs);
  if (!entry) {
    return { changed: false, entries: existing };
  }
  const current = existing.find(
    (e) => e.toolId === entry.toolId && e.protocol === entry.protocol,
  );
  if (current && JSON.stringify(current.selectors) === JSON.stringify(entry.selectors)) {
    return { changed: false, entries: existing };
  }
  const next = [
    entry,
    ...existing.filter((e) => !(e.toolId === entry.toolId && e.protocol === entry.protocol)),
  ].slice(0, ACP_CONFIG_CATALOG_LIMIT);

  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(buildObservedCatalogStorageKey(hostId), JSON.stringify(next));
    } catch {
      // Ignore storage quota errors cleanly
    }
  }
  return { changed: true, entries: next };
}

/**
 * Merges desktop-provided `launch_catalog.acp_config_catalog` with live mobile-observed
 * session configs; for each `(toolId, protocol)` key, the entry with newer `updatedAt` wins.
 */
export function mergeAcpConfigCatalogs(
  desktopCatalog: readonly RemoteAcpConfigCatalogEntry[] | null | undefined,
  observedCatalog: readonly RemoteAcpConfigCatalogEntry[] | null | undefined,
): RemoteAcpConfigCatalogEntry[] {
  const byKey = new Map<string, RemoteAcpConfigCatalogEntry>();
  const ingest = (list: readonly RemoteAcpConfigCatalogEntry[] | null | undefined) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const entry = normalizeCatalogEntry(raw);
      if (!entry) continue;
      const key = `${entry.toolId}::${entry.protocol}`;
      const existing = byKey.get(key);
      if (!existing || entry.updatedAt >= existing.updatedAt) {
        byKey.set(key, entry);
      }
    }
  };
  ingest(desktopCatalog);
  ingest(observedCatalog);
  return Array.from(byKey.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, ACP_CONFIG_CATALOG_LIMIT);
}

export function findToolConfigCatalog(
  mergedCatalog: readonly RemoteAcpConfigCatalogEntry[],
  toolId: string | null | undefined,
  protocol: AcpProtocolPreference = 'v1',
): RemoteAcpConfigCatalogEntry | null {
  const tid = cleanText(toolId);
  if (!tid) return null;
  const exact = mergedCatalog.find((e) => e.toolId === tid && e.protocol === protocol);
  if (exact) return exact;
  const fallback = mergedCatalog.find((e) => e.toolId === tid);
  return fallback ?? null;
}

export function sanitizePreLaunchSettings(
  settings: readonly RemoteAcpInitialSetting[] | null | undefined,
  catalogEntry: RemoteAcpConfigCatalogEntry | null | undefined,
): RemoteAcpInitialSetting[] {
  if (!catalogEntry || !Array.isArray(settings) || settings.length === 0) return [];
  const out: RemoteAcpInitialSetting[] = [];
  for (const selector of ACP_INITIAL_SELECTORS) {
    const selMeta = catalogEntry.selectors.find((s) => s.selector === selector);
    if (!selMeta) continue;
    const chosen = settings.find((s) => s.selector === selector);
    const val = cleanText(chosen?.value, 512);
    if (!val) continue;
    out.push(
      selMeta.configId
        ? { selector, configId: selMeta.configId, value: val }
        : { selector, value: val },
    );
  }
  return out;
}

export function updatePreLaunchSetting(
  settings: readonly RemoteAcpInitialSetting[],
  selector: AcpInitialSettingSelector,
  value: string,
  configId: string | null,
): RemoteAcpInitialSetting[] {
  const rest = settings.filter((s) => s.selector !== selector);
  const trimmed = value.trim();
  if (!trimmed) {
    return ACP_INITIAL_SELECTORS.flatMap((key) => rest.filter((s) => s.selector === key));
  }
  const next: RemoteAcpInitialSetting = configId
    ? { selector, configId, value: trimmed }
    : { selector, value: trimmed };
  return ACP_INITIAL_SELECTORS.flatMap((key) =>
    key === selector ? [next] : rest.filter((s) => s.selector === key),
  );
}

// ---------------------------------------------------------------------------
// 4. Launch readiness & pre-flight guards (R4, R5, R6, R7, R8)
// ---------------------------------------------------------------------------

export type LaunchBlockerCode =
  | 'readonly'
  | 'offline'
  | 'yolo_locked'
  | 'yolo_unsupported'
  | 'tool_missing'
  | 'tool_not_installed'
  | 'tool_launch_unsupported'
  | 'acp_unsupported'
  | 'remote_acp_refused'
  | 'pty_attachments_unsupported'
  | 'location_missing'
  | 'worktree_create_remote_unsupported'
  | 'worktree_create_non_git'
  | 'resume_target_missing'
  | 'resume_native_id_missing'
  | 'remote_pty_followup_unsupported';

export type LaunchBlockerAction =
  | 'switch_to_pty'
  | 'switch_to_acp'
  | 'clear_attachments'
  | 'clear_followup'
  | 'switch_to_normal';

export type LaunchBlocker = {
  code: LaunchBlockerCode;
  detail?: string | null;
  action?: LaunchBlockerAction;
};

export type LaunchReadinessInput = {
  mode: 'new' | 'resume';
  capabilities: Pick<CapabilitySet, 'isReadOnly' | 'isConnected' | 'canLaunchNormal' | 'canLaunchYolo'>;
  targetId: string;
  interaction: RemoteLaunchInteraction;
  permMode: RemoteLaunchMode;
  adapter: NormalizedCatalogAdapter | null;
  toolId: string;
  hasLocation: boolean;
  attachmentCount: number;
  worktreeChoice: 'current' | 'existing' | 'create';
  isGitRepo: boolean;
  resumeSession: HistorySession | null;
  resumeIsRemote: boolean;
  resumeFollowUpPrompt: string;
};

export function evaluateLaunchReadiness(input: LaunchReadinessInput): {
  canSubmit: boolean;
  blockers: LaunchBlocker[];
} {
  const blockers: LaunchBlocker[] = [];

  if (input.capabilities.isReadOnly) {
    blockers.push({ code: 'readonly' });
  } else if (!input.capabilities.isConnected) {
    blockers.push({ code: 'offline' });
  }

  if (input.permMode === 'yolo') {
    if (!input.capabilities.canLaunchYolo) {
      blockers.push({ code: 'yolo_locked', action: 'switch_to_normal' });
    } else if (input.adapter && !supportsLaunchYolo(input.adapter, input.interaction)) {
      blockers.push({ code: 'yolo_unsupported', action: 'switch_to_normal' });
    }
  }

  if (input.mode === 'new') {
    if (!input.toolId.trim()) {
      blockers.push({ code: 'tool_missing' });
    } else if (input.adapter) {
      if (!input.adapter.launchSupported) {
        blockers.push({
          code: 'tool_launch_unsupported',
          detail: input.adapter.launchReason,
        });
      } else if (input.targetId === 'local' && !input.adapter.installed) {
        blockers.push({ code: 'tool_not_installed' });
      }

      if (input.interaction === 'acp') {
        if (!input.adapter.acpSupported) {
          blockers.push({
            code: 'acp_unsupported',
            detail: input.adapter.acpReason,
            action: input.adapter.launchSupported ? 'switch_to_pty' : undefined,
          });
        } else if (input.targetId !== 'local' && input.adapter.remoteAcpRefusal) {
          blockers.push({
            code: 'remote_acp_refused',
            detail: input.adapter.remoteAcpRefusal,
            action: input.adapter.launchSupported ? 'switch_to_pty' : undefined,
          });
        }
      }
    }

    if (input.interaction === 'terminal' && input.attachmentCount > 0) {
      blockers.push({
        code: 'pty_attachments_unsupported',
        action: input.adapter?.acpSupported !== false ? 'switch_to_acp' : 'clear_attachments',
      });
    }

    if (!input.hasLocation) {
      blockers.push({ code: 'location_missing' });
    }

    if (input.worktreeChoice === 'create') {
      if (input.targetId !== 'local') {
        blockers.push({ code: 'worktree_create_remote_unsupported' });
      } else if (!input.isGitRepo) {
        blockers.push({ code: 'worktree_create_non_git' });
      }
    }
  } else {
    if (!input.resumeSession) {
      blockers.push({ code: 'resume_target_missing' });
    } else if (!cleanText(input.resumeSession.nativeId)) {
      blockers.push({ code: 'resume_native_id_missing' });
    } else if (
      input.resumeIsRemote &&
      input.interaction === 'terminal' &&
      input.resumeFollowUpPrompt.trim().length > 0
    ) {
      blockers.push({
        code: 'remote_pty_followup_unsupported',
        action: input.adapter?.acpSupported !== false ? 'switch_to_acp' : 'clear_followup',
      });
    }
  }

  return {
    canSubmit: blockers.length === 0,
    blockers,
  };
}

// ---------------------------------------------------------------------------
// 5. Resume helpers, directory navigation & request builders (R5, R6, R7)
// ---------------------------------------------------------------------------

export function resolveRemoteTargetIdForHistory(
  session: Pick<HistorySession, 'projectId'> | null | undefined,
  catalog: LaunchCatalogPayload | null | undefined,
): string | null {
  const rawProjectId = cleanText(session?.projectId);
  if (!rawProjectId || !rawProjectId.startsWith('remote:')) return null;
  const bareId = rawProjectId.slice('remote:'.length);
  for (const target of catalog?.remote_targets ?? []) {
    if (
      target.projects?.some((rp) => rp.id === bareId || rp.remoteProjectKey === rawProjectId)
    ) {
      return target.id;
    }
  }
  const matchingProj = catalog?.projects?.find(
    (p) => p.isRemote && (p.id === bareId || p.remoteProjectKey === rawProjectId),
  );
  return matchingProj?.targetId ?? null;
}

export function isRemoteHistorySession(
  session: Pick<HistorySession, 'projectId'> | null | undefined,
): boolean {
  const pid = cleanText(session?.projectId);
  return Boolean(pid && pid.startsWith('remote:'));
}

/**
 * Matches backend `rpc_handler.rs::build_launch_envelope_with_workspace`:
 * Local/remote ACP resume and local PTY resume support an optional initial follow-up prompt,
 * while remote PTY history resume explicitly rejects it (R7).
 */
export function supportsResumeFollowUpPrompt(
  interaction: RemoteLaunchInteraction,
  isRemote: boolean,
): boolean {
  return !(interaction === 'terminal' && isRemote);
}

export function mergeHistorySessions(
  primary: readonly HistorySession[],
  fallback: readonly HistorySession[],
  pinned?: HistorySession | null,
): HistorySession[] {
  const out: HistorySession[] = [];
  const seen = new Set<string>();
  const add = (item: HistorySession | null | undefined) => {
    if (!item || !item.id) return;
    const key = item.id;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  if (pinned) add(pinned);
  for (const item of primary) add(item);
  for (const item of fallback) add(item);
  return out;
}

export function filterResumeHistory(
  items: readonly HistorySession[],
  query: string,
  toolFilter: string,
): HistorySession[] {
  const needle = query.trim().toLowerCase();
  const normalizedTool = toolFilter.trim().toLowerCase();
  return items.filter((item) => {
    if (
      normalizedTool &&
      normalizedTool !== 'all' &&
      item.toolId.toLowerCase() !== normalizedTool
    ) {
      return false;
    }
    if (!needle) return true;
    const hay = `${item.title ?? ''} ${item.toolId ?? ''} ${item.cwd ?? ''} ${item.model ?? ''} ${item.projectId ?? ''}`.toLowerCase();
    return hay.includes(needle);
  });
}

/**
 * Strips Windows verbatim prefixes (`\\?\UNC\server\share` -> `\\server\share`,
 * `\\?\C:\foo` -> `C:\foo`) so paths display cleanly and never leak verbatim prefixes
 * into downstream parent calculation or Git worktree / terminal launch payloads (R2).
 */
export function stripWindowsVerbatimPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('\\\\?\\UNC\\') || trimmed.startsWith('\\\\?\\unc\\')) {
    return `\\\\${trimmed.slice(8)}`;
  }
  if (trimmed.startsWith('\\\\?\\')) {
    return trimmed.slice(4);
  }
  return trimmed;
}

/**
 * Pure parent directory computation for the Custom Directory browser (".." navigation).
 * Supports POSIX (`/srv/project/cliora` -> `/srv/project` -> `/`), Windows (`C:\a\b` -> `C:\a`),
 * Windows verbatim prefixes (`\\?\C:\a\b`, `\\?\UNC\srv\share\a`), and mixed slashes (`C:\a/b\c`).
 */
export function computeParentDirectory(currentPath: string): string | null {
  const normalized = stripWindowsVerbatimPrefix(currentPath);
  if (!normalized || normalized === '/' || normalized === '~') return null;

  // Windows drive root check (e.g. "C:\", "C:/", "C:")
  if (/^[a-zA-Z]:[\\/]?$/.test(normalized)) return null;

  // Windows UNC share root check (e.g. "\\server\share" or "\\server\share\")
  if (/^\\\\[^\\/]+[\\/][^\\/]+[\\/]?$/.test(normalized)) return null;

  const isWindowsDrive = /^[a-zA-Z]:/.test(normalized);
  const isUnc = normalized.startsWith('\\\\');
  const isWin = isWindowsDrive || isUnc || normalized.includes('\\');
  const sep = isWin ? '\\' : '/';

  const unified = isWin ? normalized.replace(/\//g, '\\') : normalized;
  const withoutTrailing = unified.replace(/[\\/]+$/, '');
  if (!withoutTrailing) return null;

  if (/^[a-zA-Z]:$/.test(withoutTrailing)) return null;
  if (/^\\\\[^\\]+\\[^\\]+$/.test(withoutTrailing)) return null;

  const lastSep = withoutTrailing.lastIndexOf(sep);
  if (lastSep < 0) return null;
  if (lastSep === 0) return sep;
  const parent = withoutTrailing.slice(0, lastSep);
  if (/^[a-zA-Z]:$/.test(parent)) {
    return `${parent}${sep}`;
  }
  return parent;
}

export type NewSessionRequestDraft = {
  toolId: string;
  interaction: RemoteLaunchInteraction;
  targetId: string;
  locationKind: LauncherLocationKind;
  projectId: string | null;
  workspaceId: string | null;
  repositoryId: string | null;
  directory: string | null;
  worktreeChoice: 'current' | 'existing' | 'create';
  existingWorktreePath: string | null;
  worktreeBase: RemoteWorktreeBase | null;
  worktreeBranch: string;
  presetId: string | null;
  permMode: RemoteLaunchMode;
  initialPrompt: string;
  attachments: readonly RemoteAcpAttachment[];
  acpInitialSettings: readonly RemoteAcpInitialSetting[];
  catalogEntry: RemoteAcpConfigCatalogEntry | null;
};

export function buildNewSessionRequest(draft: NewSessionRequestDraft): RemoteLaunchRequest {
  const isLocal = draft.targetId === 'local';
  const isAcp = draft.interaction === 'acp';
  const trimmedPrompt = draft.initialPrompt.trim();
  const sanitizedSettings = isAcp
    ? sanitizePreLaunchSettings(draft.acpInitialSettings, draft.catalogEntry)
    : [];

  const req: RemoteLaunchRequest = {
    tool_id: draft.toolId,
    interaction: draft.interaction,
    project_id: draft.locationKind === 'project' ? draft.projectId || null : null,
    workspace_id: draft.locationKind === 'workspace' ? draft.workspaceId || null : null,
    repository_id: draft.locationKind === 'workspace' ? draft.repositoryId || null : null,
    directory: draft.directory ? stripWindowsVerbatimPrefix(draft.directory) || null : null,
    worktree_path:
      isLocal && draft.worktreeChoice === 'existing' && draft.existingWorktreePath
        ? stripWindowsVerbatimPrefix(draft.existingWorktreePath)
        : null,
    worktree_mode: isLocal && draft.worktreeChoice === 'create' ? 'create' : null,
    worktree_base:
      isLocal && draft.worktreeChoice === 'create' ? draft.worktreeBase ?? { kind: 'default' } : null,
    worktree_branch:
      isLocal && draft.worktreeChoice === 'create' && draft.worktreeBranch.trim()
        ? draft.worktreeBranch.trim()
        : null,
    target_id: isLocal ? null : draft.targetId,
    preset_id: isAcp && draft.presetId ? draft.presetId : null,
    mode: draft.permMode,
    initial_prompt: trimmedPrompt ? trimmedPrompt : null,
    resume_native_id: null,
  };

  if (isAcp && draft.attachments.length > 0) {
    req.initial_attachments = [...draft.attachments];
  }
  if (isAcp && sanitizedSettings.length > 0) {
    req.acp_initial_settings = sanitizedSettings;
  }

  return req;
}

export type ResumeSessionRequestDraft = {
  session: HistorySession;
  interaction: RemoteLaunchInteraction;
  presetId: string | null;
  permMode: RemoteLaunchMode;
  followUpPrompt: string;
  catalog: LaunchCatalogPayload | null;
};

export function buildResumeSessionRequest(draft: ResumeSessionRequestDraft): RemoteLaunchRequest {
  const isRemote = isRemoteHistorySession(draft.session);
  const allowFollowUp = supportsResumeFollowUpPrompt(draft.interaction, isRemote);
  const trimmedPrompt = allowFollowUp ? draft.followUpPrompt.trim() : '';

  return {
    tool_id: draft.session.toolId,
    interaction: draft.interaction,
    project_id: draft.session.projectId ?? null,
    workspace_id: null,
    repository_id: null,
    directory: draft.session.cwd ? stripWindowsVerbatimPrefix(draft.session.cwd) || null : null,
    worktree_path: null,
    worktree_mode: null,
    worktree_base: null,
    worktree_branch: null,
    target_id: resolveRemoteTargetIdForHistory(draft.session, draft.catalog),
    preset_id: draft.interaction === 'acp' && draft.presetId ? draft.presetId : null,
    mode: draft.permMode,
    initial_prompt: trimmedPrompt ? trimmedPrompt : null,
    resume_native_id: draft.session.nativeId ?? null,
  };
}

/**
 * Strips T2 extended fields for explicit user-confirmed basic fallback against an older desktop host.
 */
export function buildBasicCompatLaunchRequest(request: RemoteLaunchRequest): RemoteLaunchRequest {
  return {
    tool_id: request.tool_id,
    interaction: request.interaction,
    project_id: request.project_id ?? null,
    directory: request.directory ? stripWindowsVerbatimPrefix(request.directory) || null : null,
    worktree_path: request.worktree_path
      ? stripWindowsVerbatimPrefix(request.worktree_path) || null
      : null,
    target_id: request.target_id ?? null,
    preset_id: request.preset_id ?? null,
    mode: request.mode ?? 'normal',
    initial_prompt: request.initial_prompt ?? null,
    resume_native_id: request.resume_native_id ?? null,
  };
}

export function hasExtendedLaunchFields(request: RemoteLaunchRequest): boolean {
  return Boolean(
    request.worktree_mode === 'create' ||
      (request.initial_attachments && request.initial_attachments.length > 0) ||
      (request.acp_initial_settings && request.acp_initial_settings.length > 0) ||
      request.workspace_id,
  );
}

/** The connection failed, not the desktop. The native client reports a line lost in between as a retryable internal error. */
export function isConnectionFailure(error: { code: string; message: string; retryable?: boolean }): boolean {
  if (['rpc_timeout', 'host_offline', 'reconnecting'].includes(error.code)) return true;
  // The one retryable internal error of the desktop itself: it was busy and did nothing.
  return error.code === 'internal_error' && Boolean(error.retryable) && !/too many concurrent/i.test(error.message);
}

/**
 * Whether a failed launch may have started a session anyway: the request was sent and no answer came. There
 * is no request id to ask with, so the person has to look before starting again.
 */
export function launchOutcomeUnknown(error: { code: string; message: string; retryable?: boolean }): boolean {
  // The web client says this before it sends anything. The native client writes the state in capitals and says
  // it as well when a reconnect drops a request that was already sent, so there it proves nothing.
  if (/Not connected to desktop host \([a-z_]+\)/.test(error.message)) return false;
  return isConnectionFailure(error);
}

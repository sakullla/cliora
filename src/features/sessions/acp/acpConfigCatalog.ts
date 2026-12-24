import {
  ACP_LEGACY_MODEL_CONFIG,
  normalizeAcpInitialSettings,
  type AcpInitialSetting,
  type AcpInitialSettingSelector,
  type AcpProtocolPreference,
  type AcpSessionConfig,
} from '../../../types/acp.ts';

/**
 * Single source of truth for observed ACP session option selectors (R15).
 *
 * The backend SQLite `acp_config_catalog_v1` store is the sole authoritative
 * source shared by desktop launcher, presets, and mobile `LaunchCatalog`.
 * This module maintains a synchronous in-memory mirror for React rendering
 * (`useSyncExternalStore`), hydrates from SQLite via backend IPC, writes new
 * observations directly to SQLite, and performs a one-time silent migration
 * from legacy `localStorage` (`cliora:acp-config-catalog`) before removing
 * the legacy key. Custom local stdio agent IDs (`custom:<id>`) are supported
 * seamlessly alongside built-in CLI tool IDs.
 */

export const ACP_CONFIG_CATALOG_STORAGE_KEY = 'cliora:acp-config-catalog';
export const ACP_CONFIG_CATALOG_LIMIT = 32;
const MAX_CHOICES = 200;
const MAX_TEXT = 512;

/** The order the launcher shows the selectors in. */
export const ACP_INITIAL_SELECTORS: readonly AcpInitialSettingSelector[] = ['mode', 'model', 'thought_level'];

export type AcpCatalogChoice = { value: string; name: string };

/** One remembered selector: what the host addresses and the values the agent offered. */
export type AcpCatalogSelector = {
  selector: AcpInitialSettingSelector;
  /** The declared option id (or the legacy model selector); null for a v1 session mode. */
  configId: string | null;
  options: AcpCatalogChoice[];
};

export type AcpConfigCatalog = {
  toolId: string;
  protocol: AcpProtocolPreference;
  selectors: AcpCatalogSelector[];
  updatedAt: number;
};

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type AcpConfigCatalogBackend = {
  list: () => Promise<AcpConfigCatalog[]>;
  record: (toolId: string, protocol: AcpProtocolPreference, selectors: AcpCatalogSelector[]) => Promise<boolean>;
  importEntries: (entries: AcpConfigCatalog[]) => Promise<AcpConfigCatalog[]>;
};

let backendBridge: AcpConfigCatalogBackend | null = null;
let backendEntries: AcpConfigCatalog[] = [];
let backendHydrated = false;
let hydrationInFlight: Promise<AcpConfigCatalog[]> | null = null;

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_TEXT ? trimmed : null;
}

function choices(list: ReadonlyArray<{ value: string; name?: string | null }>): AcpCatalogChoice[] {
  const out: AcpCatalogChoice[] = [];
  for (const item of list) {
    const value = text(item.value);
    if (!value || out.some((choice) => choice.value === value)) continue;
    out.push({ value, name: text(item.name) ?? value });
    if (out.length >= MAX_CHOICES) break;
  }
  return out;
}

function isSelector(value: unknown): value is AcpInitialSettingSelector {
  return ACP_INITIAL_SELECTORS.includes(value as AcpInitialSettingSelector);
}

/**
 * The mode, model and thought level selectors a session's configuration declares,
 * read the way the session settings show them: declared configuration options
 * alone when there are any (a select of the protocol category), else the v1
 * session modes and the legacy model list. A boolean or an empty select is not
 * a choice; an undeclared category has no selector.
 */
export function catalogSelectorsFromConfig(config: AcpSessionConfig | null | undefined): AcpCatalogSelector[] {
  if (!config) return [];
  const found = new Map<AcpInitialSettingSelector, AcpCatalogSelector>();
  const options = (config.options ?? []).filter((option) => option.type === 'boolean' || option.options.length > 0);
  if (options.length > 0) {
    for (const option of options) {
      if (option.type !== 'select' || !isSelector(option.category) || found.has(option.category)) continue;
      const list = choices(option.options);
      if (list.length) found.set(option.category, { selector: option.category, configId: option.id, options: list });
    }
  } else {
    const modes = choices((config.modes?.availableModes ?? []).map((mode) => ({ value: mode.id, name: mode.name })));
    if (modes.length) found.set('mode', { selector: 'mode', configId: null, options: modes });
    const models = choices((config.models?.availableModels ?? []).map((model) => ({ value: model.modelId, name: model.name })));
    if (models.length) found.set('model', { selector: 'model', configId: ACP_LEGACY_MODEL_CONFIG, options: models });
  }
  return ACP_INITIAL_SELECTORS.flatMap((selector) => {
    const entry = found.get(selector);
    return entry ? [entry] : [];
  });
}

function parseEntry(value: unknown): AcpConfigCatalog | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const toolId = text(raw.toolId);
  const protocol = raw.protocol === 'auto' ? 'auto' : raw.protocol === 'v1' ? 'v1' : null;
  if (!toolId || !protocol || !Array.isArray(raw.selectors)) return null;
  const selectors: AcpCatalogSelector[] = [];
  for (const item of raw.selectors) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (!isSelector(entry.selector) || selectors.some((known) => known.selector === entry.selector)) continue;
    const list = Array.isArray(entry.options)
      ? choices(entry.options.filter((choice): choice is { value: string; name?: string } => !!choice && typeof choice === 'object' && typeof (choice as { value?: unknown }).value === 'string'))
      : [];
    if (!list.length) continue;
    selectors.push({ selector: entry.selector, configId: text(entry.configId), options: list });
  }
  if (!selectors.length) return null;
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  return { toolId, protocol, selectors, updatedAt };
}

function sanitizeEntries(parsed: unknown): AcpConfigCatalog[] {
  if (!Array.isArray(parsed)) return [];
  const out: AcpConfigCatalog[] = [];
  for (const item of parsed) {
    const entry = parseEntry(item);
    if (entry && !out.some((known) => known.toolId === entry.toolId && known.protocol === entry.protocol)) out.push(entry);
    if (out.length >= ACP_CONFIG_CATALOG_LIMIT) break;
  }
  return out;
}

function readLegacyStorage(storage: StorageLike | null): AcpConfigCatalog[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(ACP_CONFIG_CATALOG_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeEntries(JSON.parse(raw));
  } catch {
    return [];
  }
}

const listeners = new Set<() => void>();
let version = 0;

function notify() {
  version += 1;
  for (const listener of [...listeners]) listener();
}

/** Bind the authoritative SQLite backend IPC bridge (R15). */
export function setAcpConfigCatalogBackend(backend: AcpConfigCatalogBackend | null): void {
  backendBridge = backend;
  backendEntries = [];
  backendHydrated = false;
  hydrationInFlight = null;
}

/** Reset in-memory backend cache state (for unit tests). */
export function resetAcpConfigCatalogState(): void {
  backendBridge = null;
  backendEntries = [];
  backendHydrated = false;
  hydrationInFlight = null;
}

/**
 * Hydrate the in-memory catalog mirror from backend SQLite `acp_config_catalog_v1`.
 *
 * When legacy `localStorage` entries exist, silently migrates any missing entries
 * into SQLite via `importEntries` and clears the legacy `localStorage` key so
 * SQLite stays the sole authoritative store. Never throws on SQLite or storage failure.
 */
export async function hydrateAcpConfigCatalog(
  backend: AcpConfigCatalogBackend | null = backendBridge,
  storage: StorageLike | null = defaultStorage(),
): Promise<AcpConfigCatalog[]> {
  if (!backend) return backendEntries;
  if (hydrationInFlight && backend === backendBridge) return hydrationInFlight;

  let task: Promise<AcpConfigCatalog[]> | null = null;
  task = (async () => {
    try {
      const legacy = readLegacyStorage(storage);
      let authoritative: AcpConfigCatalog[];
      if (legacy.length > 0) {
        authoritative = sanitizeEntries(await backend.importEntries(legacy));
        try {
          storage?.removeItem(ACP_CONFIG_CATALOG_STORAGE_KEY);
        } catch {
          // Non-fatal: SQLite already owns the merged catalog.
        }
      } else {
        authoritative = sanitizeEntries(await backend.list());
        // Clean up any damaged/empty legacy key once backend read succeeds.
        try {
          if (storage?.getItem(ACP_CONFIG_CATALOG_STORAGE_KEY) != null) {
            storage.removeItem(ACP_CONFIG_CATALOG_STORAGE_KEY);
          }
        } catch {
          // Ignore storage cleanup errors.
        }
      }
      const changed = !backendHydrated || JSON.stringify(backendEntries) !== JSON.stringify(authoritative);
      backendEntries = authoritative;
      backendHydrated = true;
      if (changed) notify();
      return backendEntries;
    } catch {
      // Safe degradation: never block launcher opening on SQLite read failure.
      backendHydrated = true;
      return backendEntries;
    } finally {
      if (hydrationInFlight === task) hydrationInFlight = null;
    }
  })();

  if (backend === backendBridge) hydrationInFlight = task;
  return task;
}

/** Every remembered catalog, most recent first; a damaged store reads as empty. */
export function readAcpConfigCatalogs(storage?: StorageLike | null): AcpConfigCatalog[] {
  // Explicit storage override is used by deterministic pure unit tests.
  if (storage !== undefined) {
    return readLegacyStorage(storage);
  }
  if (backendBridge) {
    if (!backendHydrated && !hydrationInFlight) {
      void hydrateAcpConfigCatalog(backendBridge);
    }
    return backendEntries;
  }
  return readLegacyStorage(defaultStorage());
}

/** The catalog of one tool and protocol preference, or null when none was recorded. */
export function readAcpConfigCatalog(
  toolId: string,
  protocol: AcpProtocolPreference,
  storage?: StorageLike | null,
): AcpConfigCatalog | null {
  return readAcpConfigCatalogs(storage).find((entry) => entry.toolId === toolId && entry.protocol === protocol) ?? null;
}

/** Subscribe to catalog changes made through `recordAcpConfigCatalog` or SQLite hydration. */
export function subscribeAcpConfigCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A counter that changes whenever the catalog mirror updates. */
export function acpConfigCatalogVersion(): number {
  return version;
}

/**
 * Remember the selectors a session declared for its tool and protocol preference.
 * A configuration with none of the three selectors keeps an earlier catalog rather
 * than erasing it. In desktop/native mode (when backend IPC is bound and no explicit
 * test storage is passed), updates the SQLite authoritative store without writing
 * back to `localStorage`.
 */
export function recordAcpConfigCatalog(
  toolId: string,
  protocol: AcpProtocolPreference,
  config: AcpSessionConfig | null | undefined,
  storage?: StorageLike | null,
  now: number = Date.now(),
): boolean {
  const id = text(toolId);
  if (!id) return false;
  const selectors = catalogSelectorsFromConfig(config);
  if (!selectors.length) return false;

  // Backend SQLite authoritative path (never writes back to localStorage).
  if (storage === undefined && backendBridge) {
    const front = backendEntries[0];
    if (front && front.toolId === id && front.protocol === protocol && JSON.stringify(front.selectors) === JSON.stringify(selectors)) {
      return false;
    }
    backendEntries = [
      { toolId: id, protocol, selectors, updatedAt: now },
      ...backendEntries.filter((entry) => !(entry.toolId === id && entry.protocol === protocol)),
    ].slice(0, ACP_CONFIG_CATALOG_LIMIT);
    backendHydrated = true;
    notify();
    void backendBridge.record(id, protocol, selectors).catch(() => {
      // Non-fatal: backend also records on session snapshot/config updates.
    });
    return true;
  }

  const targetStorage = storage !== undefined ? storage : defaultStorage();
  if (!targetStorage) return false;
  const existing = readLegacyStorage(targetStorage);
  const front = existing[0];
  if (front && front.toolId === id && front.protocol === protocol && JSON.stringify(front.selectors) === JSON.stringify(selectors)) return false;
  const next = [
    { toolId: id, protocol, selectors, updatedAt: now },
    ...existing.filter((entry) => !(entry.toolId === id && entry.protocol === protocol)),
  ].slice(0, ACP_CONFIG_CATALOG_LIMIT);
  try {
    targetStorage.setItem(ACP_CONFIG_CATALOG_STORAGE_KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  notify();
  return true;
}

/**
 * The initial settings a launch sends: only those whose selector the current
 * catalog shows, addressed with the catalog's option id. What the launcher does
 * not show is never sent, so a preset made for another tool cannot change this
 * one behind the user's back.
 */
export function launchInitialSettings(settings: readonly AcpInitialSetting[] | null | undefined, catalog: AcpConfigCatalog | null): AcpInitialSetting[] {
  if (!catalog) return [];
  return ACP_INITIAL_SELECTORS.flatMap((selector) => {
    const setting = normalizeAcpInitialSettings(settings ?? []).find((item) => item.selector === selector);
    const entry = catalog.selectors.find((item) => item.selector === selector);
    if (!setting || !entry) return [];
    return [entry.configId ? { selector, configId: entry.configId, value: setting.value } : { selector, value: setting.value }];
  });
}

/** Replace (or, with an empty value, clear) the choice of one selector. */
export function withInitialSetting(
  settings: readonly AcpInitialSetting[],
  selector: AcpInitialSettingSelector,
  value: string,
  configId: string | null,
): AcpInitialSetting[] {
  const rest = settings.filter((item) => item.selector !== selector);
  const trimmed = value.trim();
  if (!trimmed) return ACP_INITIAL_SELECTORS.flatMap((key) => rest.filter((item) => item.selector === key));
  const next: AcpInitialSetting = configId ? { selector, configId, value: trimmed } : { selector, value: trimmed };
  return ACP_INITIAL_SELECTORS.flatMap((key) => key === selector ? [next] : rest.filter((item) => item.selector === key));
}

/**
 * The compact entry's label parts: the chosen value's name for each selector the
 * catalog shows, in selector order. Empty means everything stays at the agent's
 * default, which the entry shows as "Default".
 */
export function initialSettingsSummary(settings: readonly AcpInitialSetting[] | null | undefined, catalog: AcpConfigCatalog | null): string[] {
  return launchInitialSettings(settings, catalog).map((setting) => {
    const entry = catalog?.selectors.find((item) => item.selector === setting.selector);
    return entry?.options.find((choice) => choice.value === setting.value)?.name ?? setting.value;
  });
}

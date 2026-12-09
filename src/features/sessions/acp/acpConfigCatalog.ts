import {
  ACP_LEGACY_MODEL_CONFIG,
  normalizeAcpInitialSettings,
  type AcpInitialSetting,
  type AcpInitialSettingSelector,
  type AcpProtocolPreference,
  type AcpSessionConfig,
} from '../../../types/acp.ts';

/**
 * The option catalog behind the launcher's "Default" entry (ADR-3). A session's
 * choices only exist once it is ready, so the launcher remembers, per tool and
 * protocol preference, the mode, model and thought level selectors the agent
 * declared last time. The catalog is a local hint: it lives in localStorage on
 * this machine only, is never synced, and the host checks every value against
 * what the new session declares before applying it. Entries are kept most
 * recent first, at most `ACP_CONFIG_CATALOG_LIMIT` tools.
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

/** Every remembered catalog, most recent first; a damaged store reads as empty. */
export function readAcpConfigCatalogs(storage: StorageLike | null = defaultStorage()): AcpConfigCatalog[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(ACP_CONFIG_CATALOG_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const out: AcpConfigCatalog[] = [];
    for (const item of parsed) {
      const entry = parseEntry(item);
      if (entry && !out.some((known) => known.toolId === entry.toolId && known.protocol === entry.protocol)) out.push(entry);
      if (out.length >= ACP_CONFIG_CATALOG_LIMIT) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** The catalog of one tool and protocol preference, or null when none was recorded. */
export function readAcpConfigCatalog(toolId: string, protocol: AcpProtocolPreference, storage: StorageLike | null = defaultStorage()): AcpConfigCatalog | null {
  return readAcpConfigCatalogs(storage).find((entry) => entry.toolId === toolId && entry.protocol === protocol) ?? null;
}

const listeners = new Set<() => void>();
let version = 0;

/** Subscribe to catalog changes made through `recordAcpConfigCatalog` in this window. */
export function subscribeAcpConfigCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A counter that changes whenever this window records a catalog. */
export function acpConfigCatalogVersion(): number {
  return version;
}

/**
 * Remember the selectors a session declared for its tool and protocol preference.
 * A configuration with none of the three selectors keeps an earlier catalog rather
 * than erasing it. The entry moves to the front; the oldest beyond the limit is
 * dropped. Returns whether the store changed.
 */
export function recordAcpConfigCatalog(
  toolId: string,
  protocol: AcpProtocolPreference,
  config: AcpSessionConfig | null | undefined,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): boolean {
  const id = text(toolId);
  if (!storage || !id) return false;
  const selectors = catalogSelectorsFromConfig(config);
  if (!selectors.length) return false;
  const existing = readAcpConfigCatalogs(storage);
  const front = existing[0];
  if (front && front.toolId === id && front.protocol === protocol && JSON.stringify(front.selectors) === JSON.stringify(selectors)) return false;
  const next = [
    { toolId: id, protocol, selectors, updatedAt: now },
    ...existing.filter((entry) => !(entry.toolId === id && entry.protocol === protocol)),
  ].slice(0, ACP_CONFIG_CATALOG_LIMIT);
  try {
    storage.setItem(ACP_CONFIG_CATALOG_STORAGE_KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  version += 1;
  for (const listener of [...listeners]) listener();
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

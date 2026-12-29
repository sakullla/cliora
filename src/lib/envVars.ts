import type { EnvGroupSummary, EnvScope, InlineEnvOverride, LaunchEnvSummary, LaunchEnvironmentSelection } from '../types/envVars';

export const ENV_GROUPS_CHANGED = 'cliora:env-groups-changed';
export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_ENV_KEY_BYTES = 128;
export const MAX_ENV_ENTRIES = 200;

export function notifyEnvGroupsChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ENV_GROUPS_CHANGED));
  }
}

export function isValidEnvKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_ENV_KEY_BYTES && ENV_KEY_PATTERN.test(trimmed);
}

export type DotEnvParseError = {
  line: number;
  text: string;
  reason: 'syntax' | 'invalid_key';
};

export type DotEnvParseResult = {
  entries: Array<{ key: string; value: string }>;
  errors: DotEnvParseError[];
};

/**
 * Parse `.env` text pasted by the user into normalized `{ key, value }` pairs.
 * Supports blank lines, `#` comments, optional `export ` prefix, single/double quotes,
 * and standard double-quoted escapes (`\n`, `\r`, `\t`, `\"`, `\\`).
 * Later duplicate keys in the pasted text override earlier occurrences while preserving first order.
 */
export function parseDotEnvText(text: string): DotEnvParseResult {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const order: string[] = [];
  const values = new Map<string, string>();
  const errors: DotEnvParseError[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const withoutExport = trimmed.replace(/^export\s+/, '');
    const equals = withoutExport.indexOf('=');
    if (equals <= 0) {
      errors.push({ line: index + 1, text: trimmed, reason: 'syntax' });
      continue;
    }

    const key = withoutExport.slice(0, equals).trim();
    if (!isValidEnvKey(key)) {
      errors.push({ line: index + 1, text: trimmed, reason: 'invalid_key' });
      continue;
    }

    const rawValue = withoutExport.slice(equals + 1).trim();
    let value = rawValue;
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
      value = rawValue
        .slice(1, -1)
        .replace(/\\([nrt"\\])/g, (_, ch: string) => {
          if (ch === 'n') return '\n';
          if (ch === 'r') return '\r';
          if (ch === 't') return '\t';
          return ch;
        });
    } else if (rawValue.length >= 2 && rawValue.startsWith("'") && rawValue.endsWith("'")) {
      value = rawValue.slice(1, -1);
    } else {
      const comment = rawValue.search(/\s+#/);
      if (comment >= 0) value = rawValue.slice(0, comment).trimEnd();
    }

    if (!values.has(key)) order.push(key);
    values.set(key, value);
  }

  return {
    entries: order.map((key) => ({ key, value: values.get(key) ?? '' })),
    errors,
  };
}

export function emptyEnvironmentSelection(): LaunchEnvironmentSelection {
  return { groupIds: [], inlineOverrides: [] };
}

/**
 * Normalize a `LaunchEnvironmentSelection` for IPC payloads.
 * Returns `undefined` when nothing is configured so requests without user environment
 * stay identical to historical payloads.
 */
export function normalizeEnvironmentSelection(
  selection: LaunchEnvironmentSelection | null | undefined,
): LaunchEnvironmentSelection | undefined {
  if (!selection) return undefined;
  const groupIds: string[] = [];
  const seenGroups = new Set<string>();
  for (const raw of selection.groupIds ?? []) {
    const id = raw.trim();
    if (id && !seenGroups.has(id)) {
      seenGroups.add(id);
      groupIds.push(id);
    }
  }
  const inlineOverrides: InlineEnvOverride[] = [];
  for (const row of selection.inlineOverrides ?? []) {
    const key = row.key.trim();
    if (!key) continue;
    inlineOverrides.push({
      key,
      value: row.value ?? '',
      secret: Boolean(row.secret),
    });
  }
  if (groupIds.length === 0 && inlineOverrides.length === 0) {
    return selection.explicit ? { groupIds: [], inlineOverrides: [] } : undefined;
  }
  return { groupIds, inlineOverrides };
}

export function countEnvironmentSelection(
  selection: LaunchEnvironmentSelection | null | undefined,
): { groupCount: number; inlineCount: number; total: number } {
  const normalized = normalizeEnvironmentSelection(selection);
  const groupCount = normalized?.groupIds.length ?? 0;
  const inlineCount = normalized?.inlineOverrides.length ?? 0;
  return { groupCount, inlineCount, total: groupCount + inlineCount };
}

export type EnvScopeContext = {
  workspaceId?: string | null;
  repositoryId?: string | null;
};

/** Context relevance score: Repository (0) > Workspace (1) > Global (2) > Other (3). */
export function envScopePriority(scope: EnvScope, context?: EnvScopeContext | null): number {
  if (scope.kind === 'repository' && context?.repositoryId && scope.repositoryId === context.repositoryId) return 0;
  if (scope.kind === 'workspace' && context?.workspaceId && scope.workspaceId === context.workspaceId) return 1;
  if (scope.kind === 'global') return 2;
  return 3;
}

export function rankEnvGroupsForContext(
  groups: readonly EnvGroupSummary[],
  context?: EnvScopeContext | null,
): EnvGroupSummary[] {
  return [...groups].sort((a, b) => {
    const aa = Boolean(a.autoAttach);
    const ab = Boolean(b.autoAttach);
    if (aa !== ab) return aa ? -1 : 1;
    const pa = envScopePriority(a.scope, context);
    const pb = envScopePriority(b.scope, context);
    if (pa !== pb) return pa - pb;
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    if (a.lastUsed !== b.lastUsed) return b.lastUsed - a.lastUsed;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Returns default-attached group IDs applicable to `context`, ordered from
 * broadest to most specific (`global` -> `workspace` -> `repository`) so
 * narrower scopes override broader defaults deterministically.
 */
export function defaultEnvGroupIdsForContext(
  groups: readonly EnvGroupSummary[],
  context?: EnvScopeContext | null,
): string[] {
  const tierOf = (scope: EnvScope): number | null => {
    if (scope.kind === 'global') return 0;
    if (scope.kind === 'workspace' && context?.workspaceId && scope.workspaceId === context.workspaceId) return 1;
    if (scope.kind === 'repository' && context?.repositoryId && scope.repositoryId === context.repositoryId) return 2;
    return null;
  };
  return groups
    .filter((group) => Boolean(group.autoAttach))
    .map((group) => ({ group, tier: tierOf(group.scope) }))
    .filter((entry): entry is { group: EnvGroupSummary; tier: number } => entry.tier !== null)
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      const nameCmp = a.group.name.toLowerCase().localeCompare(b.group.name.toLowerCase());
      return nameCmp !== 0 ? nameCmp : a.group.id.localeCompare(b.group.id);
    })
    .map((entry) => entry.group.id);
}

export type MergedEnvKeyPreview = {
  key: string;
  source: string;
  isInline: boolean;
  secret: boolean;
  overriddenCount: number;
};

/**
 * Computes the non-secret merged key preview in exact backend precedence order:
 * selected library groups in order -> inline overrides.
 * Never returns plaintext secret values.
 */
export function buildMaskedEnvPreview(
  groups: readonly EnvGroupSummary[],
  selection: LaunchEnvironmentSelection | null | undefined,
): MergedEnvKeyPreview[] {
  if (!selection) return [];
  const byId = new Map(groups.map((group) => [group.id, group]));
  const order: string[] = [];
  const merged = new Map<string, MergedEnvKeyPreview>();

  for (const id of selection.groupIds) {
    const group = byId.get(id);
    if (!group) continue;
    // EnvGroupSummary carries group-level secretCount rather than per-key flags,
    // so only mark keys as secret when every entry in the group is known to be secret.
    const allSecret = group.entryCount > 0 && group.secretCount === group.entryCount;
    for (const key of group.keys) {
      const existing = merged.get(key);
      if (!existing) order.push(key);
      merged.set(key, {
        key,
        source: group.name,
        isInline: false,
        secret: allSecret,
        overriddenCount: existing ? existing.overriddenCount + 1 : 0,
      });
    }
  }

  for (const row of selection.inlineOverrides) {
    const key = row.key.trim();
    if (!key) continue;
    const existing = merged.get(key);
    if (!existing) order.push(key);
    merged.set(key, {
      key,
      source: 'inline',
      isInline: true,
      secret: Boolean(row.secret),
      overriddenCount: existing ? existing.overriddenCount + 1 : 0,
    });
  }

  return order.map((key) => merged.get(key)!);
}

/** Serialize an `EnvScope` into a stable string for `FilterSelect`. */
export function envScopeValue(scope: EnvScope): string {
  if (scope.kind === 'workspace') return `workspace:${scope.workspaceId}`;
  if (scope.kind === 'repository') return `repository:${scope.repositoryId}`;
  return 'global';
}

export function parseEnvScopeValue(value: string): EnvScope {
  if (value.startsWith('workspace:')) return { kind: 'workspace', workspaceId: value.slice('workspace:'.length) };
  if (value.startsWith('repository:')) return { kind: 'repository', repositoryId: value.slice('repository:'.length) };
  return { kind: 'global' };
}

/** Matches optimistic-lock conflict errors returned by `cliora-storage::env_vars`. */
export function isEnvGroupConflictError(error: unknown): boolean {
  const text = typeof error === 'string'
    ? error
    : (typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message)
      : '');
  return /已在其他窗口更改|已更新，请重新读取|版本|冲突|version|conflict/i.test(text);
}

/** Extracts deduplicated non-empty protected keys skipped by backend isolation enforcement. */
export function extractSkippedProtectedKeys(
  summary: LaunchEnvSummary | null | undefined,
): string[] {
  const raw = summary?.skippedProtectedKeys;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of raw) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      keys.push(trimmed);
    }
  }
  return keys;
}

/** Formats a localized non-blocking notice naming skipped protected environment keys. */
export function formatSkippedProtectedKeysNotice(
  summary: LaunchEnvSummary | null | undefined,
  t: (key: string, options: { keys: string }) => string,
): string {
  const keys = extractSkippedProtectedKeys(summary);
  if (keys.length === 0) return '';
  return t('library.envPicker.skippedProtectedNotice', { keys: keys.join(', ') });
}

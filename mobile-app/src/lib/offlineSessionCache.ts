/**
 * Independent, strictly desensitized offline read-only session snapshot cache (R9).
 *
 * - Isolated per `hostId` under `cliora.mobile.offlineSessions.v1.<hostId>` (completely decoupled
 *   from the existing overview cache so overview revocation invariants stay intact).
 * - Bounded by explicit session count, timeline tail length, and serialized byte budget (LRU).
 * - Strictly excludes secrets, credentials, auth tokens, secret notices, and media binaries.
 * - Controllable via a global toggle (`cliora.mobile.offlineCacheEnabled`, default true);
 *   disabling immediately wipes all cached snapshots.
 */

import type { DraftStorageLike } from '../models/companionModels.ts';
import type {
  AcpElicitationSchema,
  AcpPlanEntry,
  AcpPlanItem,
  AcpProfileBasis,
  AcpRuleBasis,
  AcpRuleCandidate,
} from '../../../src/types/acp.ts';
import type {
  AcpSessionSnapshot,
  AcpSessionSummary,
  WorkbenchSession,
} from '../types/companion.ts';

export const OFFLINE_CACHE_ENABLED_KEY = 'cliora.mobile.offlineCacheEnabled';
export const OFFLINE_CACHE_INDEX_KEY = 'cliora.mobile.offlineSessions.v1.index';
export const OFFLINE_CACHE_HOST_PREFIX = 'cliora.mobile.offlineSessions.v1.';

export const MAX_OFFLINE_ACP_SUMMARIES = 40;
export const MAX_OFFLINE_PTY_SESSIONS = 20;
export const MAX_OFFLINE_HYDRATED_SNAPSHOTS = 10;
export const MAX_OFFLINE_TIMELINE_TAIL = 80;
export const MAX_OFFLINE_HOST_BYTES = 256 * 1024;
const MAX_OFFLINE_ITEM_TEXT_CHARS = 8_000;

export type CachedAcpSnapshotEntry = {
  cachedAt: number;
  snapshot: AcpSessionSnapshot;
};

export type OfflineHostSessionCache = {
  version: 1;
  hostId: string;
  syncedAt: number;
  acpSummaries: AcpSessionSummary[];
  ptySessions: WorkbenchSession[];
  acpSnapshots: Record<string, CachedAcpSnapshotEntry>;
};

export type OfflineCacheStats = {
  hostCount: number;
  sessionCount: number;
  snapshotCount: number;
  totalBytes: number;
};

type Listener = () => void;
const listeners = new Set<Listener>();

function emitChange(): void {
  for (const listener of listeners) listener();
}

export function subscribeOfflineSessionCache(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function resolveStorage(storage?: DraftStorageLike | null): DraftStorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeHostKey(hostId: string | null | undefined): string {
  const trimmed = (hostId ?? '').trim();
  return trimmed || 'default';
}

function hostCacheKey(hostId: string): string {
  return `${OFFLINE_CACHE_HOST_PREFIX}${normalizeHostKey(hostId)}`;
}

// ---------------------------------------------------------------------------
// Strict desensitization (R9)
// ---------------------------------------------------------------------------

const SECRET_PLACEHOLDER_RE = /\{\{cliora-secret:[^}]*\}\}/gi;
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_TRUNCATED_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\r?\n[A-Za-z0-9+/=_-]{8,})*/g;
const PAIR_URI_RE = /cliora-pair:\/\/[^\s"'`<>]+/gi;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const BASIC_AUTH_RE = /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi;
const DATA_URI_BINARY_RE = /data:(?:image|audio|video|application\/octet-stream)[^;\s"')]*;base64,[A-Za-z0-9+/=]{32,}/gi;
const SENSITIVE_KV_RE =
  /(["']?\b[A-Za-z0-9_-]*(?:relay_?token|room_?token|auth_?token|access_?token|refresh_?token|api_?key|secret_?key|client_?secret|private_?key|password|passphrase)["']?)(\s*[:=]\s*)(?:(["'])[^"'\r\n]{4,}\3|[^\s"',;}\]]{4,})/gi;

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

/** Strips secret placeholders, private keys, pairing URIs, tokens, and inline media binaries. */
export function sanitizeTextForOfflineCache(raw: string | null | undefined, maxChars = MAX_OFFLINE_ITEM_TEXT_CHARS): string {
  if (typeof raw !== 'string' || !raw) return '';
  const scrubbed = raw
    .replace(PEM_PRIVATE_KEY_RE, '[redacted-private-key]')
    .replace(PEM_PRIVATE_KEY_TRUNCATED_RE, '[redacted-private-key]')
    .replace(SECRET_PLACEHOLDER_RE, '[secret]')
    .replace(PAIR_URI_RE, '[redacted-pairing-uri]')
    .replace(BEARER_TOKEN_RE, '$1[redacted]')
    .replace(BASIC_AUTH_RE, '$1[redacted]')
    .replace(DATA_URI_BINARY_RE, '[media-omitted-offline]')
    .replace(SENSITIVE_KV_RE, (_m, key: string, sep: string, quote?: string) =>
      quote ? `${key}${sep}${quote}[redacted]${quote}` : `${key}${sep}[redacted]`,
    );
  return truncateText(scrubbed, maxChars);
}

function sanitizePlanEntry(entry: AcpPlanEntry): AcpPlanEntry {
  return {
    ...entry,
    content: sanitizeTextForOfflineCache(entry.content, 512),
  };
}

function sanitizePlanEntries(
  entries: readonly AcpPlanEntry[] | null | undefined,
  maxEntries = 32,
): AcpPlanEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.slice(0, maxEntries).map(sanitizePlanEntry);
}

function sanitizePlanItem(plan: AcpPlanItem): AcpPlanItem {
  return {
    ...plan,
    entries: sanitizePlanEntries(plan.entries),
    markdown: plan.markdown != null ? sanitizeTextForOfflineCache(plan.markdown, 4_000) : null,
  };
}

function sanitizeRuleBasis(rule: AcpRuleBasis | undefined): AcpRuleBasis | undefined {
  if (!rule) return undefined;
  return {
    ...rule,
    commandPrefix:
      rule.commandPrefix != null ? sanitizeTextForOfflineCache(rule.commandPrefix, 256) : undefined,
    label: sanitizeTextForOfflineCache(rule.label, 256),
  };
}

function sanitizeRuleCandidate(
  candidate: AcpRuleCandidate | undefined,
): AcpRuleCandidate | undefined {
  if (!candidate) return undefined;
  return {
    ...candidate,
    commandPrefix:
      candidate.commandPrefix != null
        ? sanitizeTextForOfflineCache(candidate.commandPrefix, 256)
        : undefined,
    label: sanitizeTextForOfflineCache(candidate.label, 256),
  };
}

function sanitizeProfileBasis(
  profile: AcpProfileBasis | null | undefined,
): AcpProfileBasis | null | undefined {
  if (!profile) return profile;
  return {
    ...profile,
    target: profile.target != null ? sanitizeTextForOfflineCache(profile.target, 512) : undefined,
    summary: sanitizeTextForOfflineCache(profile.summary, 512),
  };
}

function sanitizeElicitationSchema(
  schema: AcpElicitationSchema | null | undefined,
): AcpElicitationSchema {
  if (!schema || !schema.properties || typeof schema.properties !== 'object') {
    return { type: 'object', properties: {} };
  }
  const properties: AcpElicitationSchema['properties'] = {};
  for (const [key, field] of Object.entries(schema.properties)) {
    if (!field || typeof field !== 'object') continue;
    const nextField = {
      ...field,
      title: field.title != null ? sanitizeTextForOfflineCache(field.title, 256) : undefined,
      description:
        field.description != null ? sanitizeTextForOfflineCache(field.description, 512) : undefined,
      default: undefined,
    };
    properties[key] = nextField;
  }
  return {
    type: schema.type ?? 'object',
    properties,
    required: Array.isArray(schema.required) ? [...schema.required] : undefined,
  };
}

function sanitizeTimelineItem(item: AcpSessionSnapshot['timeline'][number]): AcpSessionSnapshot['timeline'][number] {
  if (item.kind === 'message') {
    return {
      ...item,
      text: sanitizeTextForOfflineCache(item.text),
      attachments: Array.isArray(item.attachments)
        ? item.attachments.map((att) => ({
            ...att,
            name: sanitizeTextForOfflineCache(att.name, 256),
          }))
        : item.attachments,
    };
  }
  if (item.kind === 'tool') {
    const content = Array.isArray(item.content)
      ? item.content.map((part) => {
          if (part.type === 'text') {
            return { ...part, text: sanitizeTextForOfflineCache(part.text, 4_000) };
          }
          if (part.type === 'diff') {
            return {
              ...part,
              path: sanitizeTextForOfflineCache(part.path, 512),
              oldPath: part.oldPath != null ? sanitizeTextForOfflineCache(part.oldPath, 512) : null,
              oldText: part.oldText != null ? sanitizeTextForOfflineCache(part.oldText, 2_000) : null,
              newText: sanitizeTextForOfflineCache(part.newText, 2_000),
            };
          }
          if (part.type === 'image' || part.type === 'audio') {
            return { ...part, mediaId: null };
          }
          return part;
        })
      : [];
    return {
      ...item,
      title: sanitizeTextForOfflineCache(item.title, 512),
      rawInput: item.rawInput != null ? sanitizeTextForOfflineCache(item.rawInput, 2_000) : null,
      output: item.output
        ? { ...item.output, text: sanitizeTextForOfflineCache(item.output.text, 4_000) }
        : null,
      locations: Array.isArray(item.locations)
        ? item.locations.map((loc) => ({
            ...loc,
            path: sanitizeTextForOfflineCache(loc.path, 512),
          }))
        : [],
      content,
      permission: item.permission
        ? {
            ...item.permission,
            description: item.permission.description != null
              ? sanitizeTextForOfflineCache(item.permission.description, 1_000)
              : item.permission.description,
            subject: item.permission.subject != null
              ? sanitizeTextForOfflineCache(item.permission.subject, 1_000)
              : item.permission.subject,
            options: Array.isArray(item.permission.options)
              ? item.permission.options.map((opt) => ({
                  ...opt,
                  name: sanitizeTextForOfflineCache(opt.name, 256),
                }))
              : [],
            ruleCandidate: sanitizeRuleCandidate(item.permission.ruleCandidate),
          }
        : null,
      autoAllowed: sanitizeProfileBasis(item.autoAllowed),
    };
  }
  if (item.kind === 'access') {
    return {
      ...item,
      path: sanitizeTextForOfflineCache(item.path, 512),
      userPath: item.userPath != null ? sanitizeTextForOfflineCache(item.userPath, 512) : null,
      detail: item.detail != null ? sanitizeTextForOfflineCache(item.detail, 1_000) : null,
      diff: item.diff
        ? {
            ...item.diff,
            path: sanitizeTextForOfflineCache(item.diff.path, 512),
            oldText:
              item.diff.oldText != null
                ? sanitizeTextForOfflineCache(item.diff.oldText, 2_000)
                : null,
            newText: sanitizeTextForOfflineCache(item.diff.newText, 2_000),
          }
        : null,
    };
  }
  if (item.kind === 'elicitation') {
    return {
      ...item,
      message: sanitizeTextForOfflineCache(item.message, 1_000),
      detail: item.detail != null ? sanitizeTextForOfflineCache(item.detail, 1_000) : null,
      site: item.site != null ? sanitizeTextForOfflineCache(item.site, 256) : null,
      url: null,
      requestedSchema: sanitizeElicitationSchema(item.requestedSchema),
    };
  }
  if (item.kind === 'subagent') {
    return {
      ...item,
      title: item.title != null ? sanitizeTextForOfflineCache(item.title, 256) : null,
      description: item.description != null ? sanitizeTextForOfflineCache(item.description, 1_000) : null,
      summary: sanitizeTextForOfflineCache(item.summary, 2_000),
      cwd: item.cwd != null ? sanitizeTextForOfflineCache(item.cwd, 512) : null,
      workspace: item.workspace != null ? sanitizeTextForOfflineCache(item.workspace, 512) : item.workspace,
      plan: sanitizePlanEntries(item.plan),
      config: [],
    };
  }
  if (item.kind === 'notice') {
    return {
      ...item,
      text: sanitizeTextForOfflineCache(item.text, 2_000),
      rule: sanitizeRuleBasis(item.rule),
      profile: sanitizeProfileBasis(item.profile) ?? undefined,
    };
  }
  if (item.kind === 'plan') {
    return {
      ...item,
      ...sanitizePlanItem(item),
    };
  }
  if (item.kind === 'compaction') {
    return {
      ...item,
      summary: sanitizeTextForOfflineCache(item.summary, 4_000),
    };
  }
  return item;
}

/**
 * Produces a strictly desensitized, bounded read-only snapshot suitable for local offline caching:
 * - Tail-bounded timeline (<= 80 items)
 * - Zero media binaries (`media: []`)
 * - Zero diagnostics / auth errors / auth tokens
 * - Scrubbed secrets, tokens, private keys, and pairing links
 */
export function sanitizeSnapshotForOfflineCache(
  snapshot: AcpSessionSnapshot,
  maxTimelineItems = MAX_OFFLINE_TIMELINE_TAIL,
): AcpSessionSnapshot {
  const tail = Array.isArray(snapshot.timeline)
    ? snapshot.timeline.slice(-Math.max(1, maxTimelineItems)).map(sanitizeTimelineItem)
    : [];
  const terminals = Array.isArray(snapshot.terminals)
    ? snapshot.terminals.slice(-8).map((term) => ({
        ...term,
        command: sanitizeTextForOfflineCache(term.command, 1_000),
        cwd: sanitizeTextForOfflineCache(term.cwd, 512),
        output: sanitizeTextForOfflineCache(term.output, 2_000),
      }))
    : [];

  return {
    ...snapshot,
    directory: sanitizeTextForOfflineCache(snapshot.directory, 512),
    authError: null,
    timeline: tail,
    plan: sanitizePlanEntries(snapshot.plan),
    plans: Array.isArray(snapshot.plans) ? snapshot.plans.slice(-4).map(sanitizePlanItem) : [],
    grants: [],
    terminals,
    queue: { items: [], paused: Boolean(snapshot.queue?.paused), error: '' },
    suggestions: [],
    commands: [],
    media: [],
    diagnostics: [],
    background: snapshot.background
      ? {
          ...snapshot.background,
          items: Array.isArray(snapshot.background.items)
            ? snapshot.background.items.slice(0, 16).map((bg) => ({
                ...bg,
                title: sanitizeTextForOfflineCache(bg.title, 256),
              }))
            : [],
        }
      : { known: false, items: [] },
    connection: snapshot.connection
      ? {
          ...snapshot.connection,
          downgrade: snapshot.connection.downgrade
            ? {
                ...snapshot.connection.downgrade,
                message: sanitizeTextForOfflineCache(snapshot.connection.downgrade.message, 512),
              }
            : null,
        }
      : snapshot.connection,
    agent: snapshot.agent
      ? {
          ...snapshot.agent,
          authMethods: [],
          extensions: null,
        }
      : snapshot.agent,
    info: snapshot.info
      ? {
          ...snapshot.info,
          title: snapshot.info.title != null ? sanitizeTextForOfflineCache(snapshot.info.title, 256) : null,
        }
      : { title: null, updatedAt: null, usage: null },
    customTitle: snapshot.customTitle != null ? sanitizeTextForOfflineCache(snapshot.customTitle, 256) : null,
    transport: snapshot.transport
      ? {
          ...snapshot.transport,
          name: snapshot.transport.name != null ? sanitizeTextForOfflineCache(snapshot.transport.name, 256) : null,
          host: snapshot.transport.host != null ? sanitizeTextForOfflineCache(snapshot.transport.host, 256) : null,
          auth: 'none',
          error: null,
        }
      : snapshot.transport,
  };
}

export function sanitizeSummaryForOfflineCache(summary: AcpSessionSummary): AcpSessionSummary {
  return {
    ...summary,
    directory: sanitizeTextForOfflineCache(summary.directory, 512),
    title: summary.title != null ? sanitizeTextForOfflineCache(summary.title, 256) : null,
    custom_title: summary.custom_title != null ? sanitizeTextForOfflineCache(summary.custom_title, 256) : null,
    last_message_preview:
      summary.last_message_preview != null
        ? sanitizeTextForOfflineCache(summary.last_message_preview, 512)
        : null,
  };
}

function sanitizePtySession(session: WorkbenchSession): WorkbenchSession {
  return {
    ...session,
    directory: sanitizeTextForOfflineCache(session.directory, 512),
  };
}

// ---------------------------------------------------------------------------
// Preference & index helpers
// ---------------------------------------------------------------------------

export function isOfflineSessionCacheEnabled(storage?: DraftStorageLike | null): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(OFFLINE_CACHE_ENABLED_KEY) !== 'off';
  } catch {
    return false;
  }
}

export function setOfflineSessionCacheEnabled(
  enabled: boolean,
  storage?: DraftStorageLike | null,
): void {
  const store = resolveStorage(storage);
  if (store) {
    try {
      if (enabled) store.removeItem(OFFLINE_CACHE_ENABLED_KEY);
      else store.setItem(OFFLINE_CACHE_ENABLED_KEY, 'off');
    } catch {
      // ignore storage errors
    }
  }
  if (!enabled) {
    clearAllOfflineSessionCaches(storage);
    return;
  }
  emitChange();
}

function readHostIndex(store: DraftStorageLike): string[] {
  try {
    const parsed = JSON.parse(store.getItem(OFFLINE_CACHE_INDEX_KEY) ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0))];
  } catch {
    return [];
  }
}

function writeHostIndex(store: DraftStorageLike, hostIds: string[]): void {
  try {
    const unique = [...new Set(hostIds.filter(Boolean))];
    if (unique.length === 0) store.removeItem(OFFLINE_CACHE_INDEX_KEY);
    else store.setItem(OFFLINE_CACHE_INDEX_KEY, JSON.stringify(unique));
  } catch {
    // ignore storage errors
  }
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length * 2;
}

function trimToBudget(cache: OfflineHostSessionCache, maxBytes: number): { serialized: string; cache: OfflineHostSessionCache } {
  const next: OfflineHostSessionCache = {
    ...cache,
    acpSummaries: cache.acpSummaries.slice(0, MAX_OFFLINE_ACP_SUMMARIES),
    ptySessions: cache.ptySessions.slice(0, MAX_OFFLINE_PTY_SESSIONS),
    acpSnapshots: { ...cache.acpSnapshots },
  };

  // Enforce max hydrated snapshot count (LRU by cachedAt ascending)
  const snapshotEntries = Object.entries(next.acpSnapshots).sort(
    ([, a], [, b]) => b.cachedAt - a.cachedAt,
  );
  if (snapshotEntries.length > MAX_OFFLINE_HYDRATED_SNAPSHOTS) {
    next.acpSnapshots = Object.fromEntries(snapshotEntries.slice(0, MAX_OFFLINE_HYDRATED_SNAPSHOTS));
  }

  let serialized = JSON.stringify(next);
  if (byteLength(serialized) <= maxBytes) return { serialized, cache: next };

  // 1. Evict oldest hydrated snapshots while more than 1 remains
  const byOldest = Object.entries(next.acpSnapshots).sort(([, a], [, b]) => a.cachedAt - b.cachedAt);
  for (const [sid] of byOldest) {
    if (byteLength(serialized) <= maxBytes) break;
    if (Object.keys(next.acpSnapshots).length <= 1) break;
    delete next.acpSnapshots[sid];
    serialized = JSON.stringify(next);
  }

  // 2. If still over budget, trim timeline tail of remaining snapshots progressively
  for (const tailLimit of [40, 20, 10, 4]) {
    if (byteLength(serialized) <= maxBytes) break;
    for (const [sid, entry] of Object.entries(next.acpSnapshots)) {
      if (entry.snapshot.timeline.length > tailLimit) {
        next.acpSnapshots[sid] = {
          ...entry,
          snapshot: sanitizeSnapshotForOfflineCache(entry.snapshot, tailLimit),
        };
      }
    }
    serialized = JSON.stringify(next);
  }

  // 3. Drop remaining snapshot if still over budget
  if (byteLength(serialized) > maxBytes) {
    next.acpSnapshots = {};
    serialized = JSON.stringify(next);
  }

  // 4. Trim oldest summaries as last resort
  while (byteLength(serialized) > maxBytes && next.acpSummaries.length > 0) {
    next.acpSummaries.pop();
    serialized = JSON.stringify(next);
  }

  return { serialized, cache: next };
}

function readRawHostCache(store: DraftStorageLike, hostId: string): OfflineHostSessionCache | null {
  try {
    const raw = store.getItem(hostCacheKey(hostId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OfflineHostSessionCache> | null;
    if (!parsed || parsed.version !== 1 || typeof parsed.syncedAt !== 'number') return null;
    return {
      version: 1,
      hostId: normalizeHostKey(hostId),
      syncedAt: parsed.syncedAt,
      acpSummaries: Array.isArray(parsed.acpSummaries) ? parsed.acpSummaries : [],
      ptySessions: Array.isArray(parsed.ptySessions) ? parsed.ptySessions : [],
      acpSnapshots: parsed.acpSnapshots && typeof parsed.acpSnapshots === 'object' ? parsed.acpSnapshots : {},
    };
  } catch {
    return null;
  }
}

function writeHostCache(
  store: DraftStorageLike,
  cache: OfflineHostSessionCache,
  maxBytes = MAX_OFFLINE_HOST_BYTES,
): boolean {
  const hostKey = normalizeHostKey(cache.hostId);
  const { serialized } = trimToBudget(cache, maxBytes);
  try {
    store.setItem(hostCacheKey(hostKey), serialized);
    const index = readHostIndex(store);
    if (!index.includes(hostKey)) {
      index.push(hostKey);
      writeHostIndex(store, index);
    }
    emitChange();
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public read/write/clear API
// ---------------------------------------------------------------------------

/** Loads a host's offline session cache, or `null` when disabled or absent. */
export function loadOfflineHostCache(
  hostId: string | null | undefined,
  storage?: DraftStorageLike | null,
): OfflineHostSessionCache | null {
  const store = resolveStorage(storage);
  if (!store || !isOfflineSessionCacheEnabled(store)) return null;
  const hostKey = normalizeHostKey(hostId);
  return readRawHostCache(store, hostKey);
}

/** Saves the latest workbench session summaries for `hostId`, keeping hydrated snapshots for live sessions. */
export function saveOfflineWorkbenchSummary(
  hostId: string | null | undefined,
  payload: {
    acpSummaries: readonly AcpSessionSummary[];
    ptySessions: readonly WorkbenchSession[];
    syncedAt?: number;
  },
  storage?: DraftStorageLike | null,
  maxBytes = MAX_OFFLINE_HOST_BYTES,
): boolean {
  const store = resolveStorage(storage);
  if (!store || !isOfflineSessionCacheEnabled(store)) return false;
  const hostKey = normalizeHostKey(hostId);
  const existing = readRawHostCache(store, hostKey);

  const sortedSummaries = [...payload.acpSummaries]
    .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
    .slice(0, MAX_OFFLINE_ACP_SUMMARIES)
    .map(sanitizeSummaryForOfflineCache);

  const validIds = new Set(sortedSummaries.map((s) => s.id));
  const keptSnapshots: Record<string, CachedAcpSnapshotEntry> = {};
  if (existing) {
    for (const [sid, entry] of Object.entries(existing.acpSnapshots)) {
      if (validIds.has(sid)) keptSnapshots[sid] = entry;
    }
  }

  const next: OfflineHostSessionCache = {
    version: 1,
    hostId: hostKey,
    syncedAt: payload.syncedAt ?? Date.now(),
    acpSummaries: sortedSummaries,
    ptySessions: payload.ptySessions.slice(0, MAX_OFFLINE_PTY_SESSIONS).map(sanitizePtySession),
    acpSnapshots: keptSnapshots,
  };
  return writeHostCache(store, next, maxBytes);
}

/** Saves a desensitized read-only tail snapshot of an opened ACP conversation for offline review. */
export function saveOfflineAcpSnapshot(
  hostId: string | null | undefined,
  snapshot: AcpSessionSnapshot,
  storage?: DraftStorageLike | null,
  options?: { cachedAt?: number; maxBytes?: number },
): boolean {
  const store = resolveStorage(storage);
  if (!store || !isOfflineSessionCacheEnabled(store)) return false;
  const hostKey = normalizeHostKey(hostId);
  const existing = readRawHostCache(store, hostKey);
  const now = options?.cachedAt ?? Date.now();
  const sanitized = sanitizeSnapshotForOfflineCache(snapshot);

  const summary: AcpSessionSummary = sanitizeSummaryForOfflineCache({
    id: sanitized.id,
    tool_id: sanitized.toolId,
    project_id: sanitized.projectId ?? null,
    directory: sanitized.directory,
    state: sanitized.state,
    title: sanitized.info?.title ?? null,
    custom_title: sanitized.customTitle ?? null,
    archived: Boolean(sanitized.archived),
    pending_count: sanitized.pending?.length ?? 0,
    timeline_count: sanitized.timeline?.length ?? 0,
    updated_at: sanitized.info?.updatedAt
      ? Math.floor(Date.parse(sanitized.info.updatedAt) / 1000) || Math.floor(now / 1000)
      : Math.floor(now / 1000),
    seq: sanitized.seq,
    end_reason: sanitized.endReason || '',
    permission_profile: sanitized.permissionProfile ?? (sanitized.autoApprove ? 'auto_yolo' : 'manual'),
    permission_profile_locked: Boolean(sanitized.permissionProfileLocked),
    has_ssh_owner: sanitized.services?.kind === 'remote',
  });

  const existingSummaries = existing?.acpSummaries ?? [];
  const mergedSummaries = [
    summary,
    ...existingSummaries.filter((item) => item.id !== summary.id),
  ].slice(0, MAX_OFFLINE_ACP_SUMMARIES);

  const next: OfflineHostSessionCache = {
    version: 1,
    hostId: hostKey,
    syncedAt: Math.max(existing?.syncedAt ?? 0, now),
    acpSummaries: mergedSummaries,
    ptySessions: existing?.ptySessions ?? [],
    acpSnapshots: {
      ...(existing?.acpSnapshots ?? {}),
      [sanitized.id]: { cachedAt: now, snapshot: sanitized },
    },
  };
  return writeHostCache(store, next, options?.maxBytes ?? MAX_OFFLINE_HOST_BYTES);
}

/** Removes all cached offline session snapshots for a single host. Returns 1 if removed, 0 otherwise. */
export function clearHostOfflineSessionCache(
  hostId: string | null | undefined,
  storage?: DraftStorageLike | null,
): number {
  const store = resolveStorage(storage);
  if (!store) return 0;
  const hostKey = normalizeHostKey(hostId);
  const key = hostCacheKey(hostKey);
  let removed = 0;
  try {
    if (store.getItem(key) !== null) {
      store.removeItem(key);
      removed = 1;
    }
    const index = readHostIndex(store);
    const filtered = index.filter((id) => id !== hostKey);
    if (filtered.length !== index.length) {
      writeHostIndex(store, filtered);
    }
  } catch {
    // ignore storage errors
  }
  if (removed > 0) emitChange();
  return removed;
}

/** Clears offline session caches for every host stored in localStorage. */
export function clearAllOfflineSessionCaches(storage?: DraftStorageLike | null): number {
  const store = resolveStorage(storage);
  if (!store) return 0;
  let removed = 0;
  const knownIds = new Set(readHostIndex(store));

  // Also scan storage keys when supported so orphaned keys are never left behind.
  try {
    if (typeof store.length === 'number' && typeof store.key === 'function') {
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (k && k.startsWith(OFFLINE_CACHE_HOST_PREFIX) && k !== OFFLINE_CACHE_INDEX_KEY) {
          knownIds.add(k.slice(OFFLINE_CACHE_HOST_PREFIX.length));
        }
      }
    }
  } catch {
    // ignore
  }

  for (const hid of knownIds) {
    try {
      const k = hostCacheKey(hid);
      if (store.getItem(k) !== null) {
        store.removeItem(k);
        removed += 1;
      }
    } catch {
      // ignore
    }
  }
  writeHostIndex(store, []);
  emitChange();
  return removed;
}

export function getOfflineSessionCacheStats(storage?: DraftStorageLike | null): OfflineCacheStats {
  const store = resolveStorage(storage);
  if (!store) return { hostCount: 0, sessionCount: 0, snapshotCount: 0, totalBytes: 0 };
  const ids = readHostIndex(store);
  let hostCount = 0;
  let sessionCount = 0;
  let snapshotCount = 0;
  let totalBytes = 0;
  for (const hid of ids) {
    try {
      const raw = store.getItem(hostCacheKey(hid));
      if (!raw) continue;
      totalBytes += byteLength(raw);
      const parsed = readRawHostCache(store, hid);
      if (!parsed) continue;
      hostCount += 1;
      sessionCount += parsed.acpSummaries.length + parsed.ptySessions.length;
      snapshotCount += Object.keys(parsed.acpSnapshots).length;
    } catch {
      // ignore
    }
  }
  return { hostCount, sessionCount, snapshotCount, totalBytes };
}

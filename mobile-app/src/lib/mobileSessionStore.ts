import { useCallback, useSyncExternalStore } from 'react';
import { applyAcpEvent, applyAcpEvents, acpIsLive } from '../../../src/features/sessions/acpSession.ts';
import { preferRecentSnapshot } from '../models/companionModels.ts';
import { recordObservedAcpConfig } from '../models/launcherModels.ts';
import type { OfflineHostSessionCache } from './offlineSessionCache.ts';
import type {
  AcpEvent,
  AcpSessionSnapshot,
  AcpSessionSummary,
  AttentionItem,
  PtyGridState,
  PtyReplayPayload,
  RemoteAcpConfigCatalogEntry,
  RemoteSessionIndexEntry,
  SecretApprovalReadonlyNotice,
  SessionEndedInfo,
  WorkbenchSession,
  WorkbenchSnapshotPayload,
  WorkbenchSummaryPayload,
} from '../types/companion';

export type PtyLiveChunk = { seq: number; offset: number; dataBase64: string };
export type PtyReconnectReplayEntry = {
  seq: number;
  replay: PtyReplayPayload;
  fullReset?: boolean;
};

export type AcpHistoryPagination = {
  hasMoreHistory: boolean;
  oldestSeq: number | null;
  totalItems: number | null;
};

export type AcpHistoryPaginationInput = {
  hasMoreHistory?: boolean | null;
  oldestSeq?: number | null;
  totalItems?: number | null;
};

export type HostWorkbenchCache = {
  hostId: string;
  acpSessions: Record<string, AcpSessionSnapshot>;
  acpHydrated: Record<string, boolean>;
  /** Session IDs currently populated from the local offline read-only cache (must be replaced once online). */
  acpFromOfflineCache: Record<string, boolean>;
  acpHistory: Record<string, AcpHistoryPagination>;
  acpSummaries: Record<string, AcpSessionSummary>;
  /** When this phone last saw a session move, in milliseconds. */
  acpActivity: Record<string, number>;
  ptySessions: Record<string, WorkbenchSession>;
  ptyGrids: Record<string, PtyGridState>;
  ptyOutputs: Record<string, PtyLiveChunk[]>;
  ptyReplays: Record<string, PtyReconnectReplayEntry>;
  unattachedRemote: RemoteSessionIndexEntry[];
  endedSessions: Record<string, SessionEndedInfo>;
  attention: AttentionItem[];
  secretNotices: SecretApprovalReadonlyNotice[];
  lastSyncAt: number | null;
  /** Timestamp (ms) of the offline cache currently hydrated into this host, or null when live. */
  offlineCacheAt: number | null;
  synced: boolean;
};

type Listener = () => void;

const EMPTY_ACP_LIST: readonly AcpSessionSnapshot[] = Object.freeze([]);
const EMPTY_PTY_LIST: readonly WorkbenchSession[] = Object.freeze([]);
const EMPTY_PTY_CHUNKS: readonly PtyLiveChunk[] = Object.freeze([]);
const DEFAULT_HISTORY_PAGINATION: AcpHistoryPagination = Object.freeze({
  hasMoreHistory: false,
  oldestSeq: null,
  totalItems: null,
});
const MAX_PTY_CHUNKS_PER_SESSION = 200;
const MAX_BUFFERED_UNHYDRATED_EVENTS = 2_048;
/** Events remembered per open session, for a snapshot that was read before some of them. */
const MAX_RECENT_EVENTS = 1_024;
const MAX_RECENT_CHARS = 2_000_000;

/** Roughly the text one event keeps alive. A tool update carries its whole output. */
function eventChars(event: AcpEvent): number {
  if (event.kind === 'chunk' || event.kind === 'terminalOutput') return event.text?.length ?? 0;
  if (event.kind !== 'tool') return 256;
  const { content = [], output } = event.call ?? {};
  return content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : part.type === 'diff' ? (part.oldText?.length ?? 0) + part.newText.length : 64), output?.text.length ?? 0);
}

function normalizePagination(
  input: AcpHistoryPaginationInput | null | undefined,
  timelineLen: number,
): AcpHistoryPagination {
  if (!input) {
    return {
      hasMoreHistory: false,
      oldestSeq: null,
      totalItems: timelineLen,
    };
  }
  const oldestSeq =
    typeof input.oldestSeq === 'number' && Number.isFinite(input.oldestSeq) && input.oldestSeq > 0
      ? Math.floor(input.oldestSeq)
      : null;
  const hasMoreHistory = Boolean(input.hasMoreHistory) && oldestSeq !== null;
  const totalItems =
    typeof input.totalItems === 'number' && Number.isFinite(input.totalItems)
      ? Math.max(Math.floor(input.totalItems), timelineLen)
      : timelineLen;
  return {
    hasMoreHistory,
    oldestSeq: hasMoreHistory ? oldestSeq : null,
    totalItems,
  };
}

function mergeMissingById<T>(
  existing: readonly T[] | undefined,
  older: readonly T[] | undefined,
  getId: (item: T) => string,
): T[] {
  const cur = existing ? [...existing] : [];
  if (!older || older.length === 0) return cur;
  const seen = new Set(cur.map(getId));
  const extra: T[] = [];
  for (const item of older) {
    const id = getId(item);
    if (!seen.has(id)) {
      seen.add(id);
      extra.push(item);
    }
  }
  return extra.length > 0 ? [...extra, ...cur] : cur;
}

function makePendingSummaryPlaceholders(count: number): string[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => `pending-summary-${i}`);
}

function findLastValidSnapshotEventIndex(events: readonly AcpEvent[], sessionId: string): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev && ev.kind === 'snapshot' && ev.snapshot && ev.snapshot.id === sessionId) {
      return i;
    }
  }
  return -1;
}

function createEmptyHostCache(hostId: string): HostWorkbenchCache {
  return {
    hostId,
    acpSessions: {},
    acpHydrated: {},
    acpFromOfflineCache: {},
    acpHistory: {},
    acpSummaries: {},
    acpActivity: {},
    ptySessions: {},
    ptyGrids: {},
    ptyOutputs: {},
    ptyReplays: {},
    unattachedRemote: [],
    endedSessions: {},
    attention: [],
    secretNotices: [],
    lastSyncAt: null,
    offlineCacheAt: null,
    synced: false,
  };
}

function acpMetaSignature(snap: AcpSessionSnapshot): string {
  return [
    snap.id,
    snap.state,
    snap.toolId,
    snap.directory,
    snap.info?.title ?? '',
    snap.nativeSessionId ?? '',
    snap.customTitle ?? '',
    snap.archived ? '1' : '0',
    String(snap.pending?.length ?? 0),
    snap.endReason ?? '',
    snap.permissionProfile ?? '',
    snap.permissionProfileLocked ? '1' : '0',
    snap.autoApprove ? '1' : '0',
  ].join('\0');
}

export function computeAcpConfigFingerprint(snap: AcpSessionSnapshot): string | null {
  const cfg = snap.config;
  if (!cfg) return null;
  const parts: string[] = [snap.toolId, snap.connection?.version ? `v${snap.connection.version}` : 'v1'];
  if (cfg.modes) {
    parts.push(
      `m:${cfg.modes.currentModeId}:${(cfg.modes.availableModes ?? []).map((m) => m.id).join(',')}`,
    );
  }
  if (cfg.models) {
    parts.push(
      `M:${cfg.models.currentModelId}:${(cfg.models.availableModels ?? []).map((m) => m.modelId).join(',')}`,
    );
  }
  if (cfg.options?.length) {
    parts.push(
      `o:${cfg.options
        .map((o) => `${o.id}=${String(o.currentValue ?? '')}:${o.options?.length ?? 0}`)
        .join('|')}`,
    );
  }
  return parts.join(';');
}

export function acpSummaryToStubSnapshot(
  summary: AcpSessionSummary,
  existing?: AcpSessionSnapshot,
): AcpSessionSnapshot {
  if (existing) {
    const summaryIsAtLeastAsNew = summary.seq >= existing.seq;
    let nextPending = existing.pending;
    if (summaryIsAtLeastAsNew) {
      const targetCount = Math.max(0, summary.pending_count);
      if (targetCount === 0) {
        nextPending = [];
      } else if (existing.pending.length !== targetCount) {
        nextPending = makePendingSummaryPlaceholders(targetCount);
      }
    }
    return {
      ...existing,
      toolId: summary.tool_id || existing.toolId,
      projectId: summary.project_id ?? existing.projectId,
      directory: summary.directory || existing.directory,
      state: summaryIsAtLeastAsNew
        ? (summary.state as AcpSessionSnapshot['state'])
        : existing.state,
      pending: nextPending,
      info: {
        ...(existing.info ?? { updatedAt: null, usage: null }),
        title: summary.title ?? existing.info?.title ?? null,
        updatedAt: summary.updated_at ? new Date(summary.updated_at * 1000).toISOString() : existing.info?.updatedAt ?? null,
      },
      customTitle: summary.custom_title ?? existing.customTitle ?? null,
      archived: Boolean(summary.archived),
      endReason: summaryIsAtLeastAsNew
        ? ((summary.end_reason || existing.endReason) as AcpSessionSnapshot['endReason'])
        : existing.endReason,
      permissionProfile: summary.permission_profile ?? existing.permissionProfile,
      permissionProfileLocked: Boolean(summary.permission_profile_locked),
    };
  }

  return {
    id: summary.id,
    toolId: summary.tool_id,
    projectId: summary.project_id ?? null,
    directory: summary.directory,
    mode: 'normal',
    interaction: 'acp',
    state: summary.state as AcpSessionSnapshot['state'],
    nativeSessionId: null,
    resume: 'none',
    authError: null,
    timeline: [],
    plan: [],
    plans: [],
    pending: makePendingSummaryPlaceholders(summary.pending_count),
    grants: [],
    terminals: [],
    omittedTerminalIds: [],
    queue: { items: [], paused: false, error: '' },
    suggestions: [],
    autoApprove: summary.permission_profile === 'auto_yolo',
    autoApproveToggle: true,
    commands: [],
    config: { modes: null, options: [], models: null },
    info: {
      title: summary.title ?? null,
      updatedAt: summary.updated_at ? new Date(summary.updated_at * 1000).toISOString() : null,
      usage: null,
    },
    agent: {
      protocolVersion: 1,
      agentInfo: null,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false },
      loadSession: false,
      authMethods: [],
      systemPrompt: { append: false, override: false },
      logout: false,
    },
    connection: {
      preference: 'auto',
      requested: 1,
      version: 1,
      generation: 1,
      transport: 'stdio',
      target: summary.has_ssh_owner ? 'remote' : 'local',
      downgrade: null,
      limits: [],
    },
    foreground: {
      state: 'idle',
      stopReason: null,
      insertion: { state: 'none', messageId: null, idempotencyKey: null },
    },
    background: { known: false, items: [] },
    media: [],
    diagnostics: [],
    lastTurnReason: '',
    endReason: (summary.end_reason ?? '') as AcpSessionSnapshot['endReason'],
    services: { kind: summary.has_ssh_owner ? 'remote' : 'local', fs: true, terminal: true, files: true, reason: null },
    transport: {
      kind: 'stdio',
      target: summary.has_ssh_owner ? 'remote' : 'local',
      name: null,
      host: null,
      scheme: null,
      secure: null,
      auth: 'none',
      generation: 1,
      phase: 'ready',
      error: null,
    },
    seq: 0,
    customTitle: summary.custom_title ?? null,
    archived: Boolean(summary.archived),
    permissionProfile: summary.permission_profile,
    permissionProfileLocked: Boolean(summary.permission_profile_locked),
  };
}

type PendingAcpEvent = { hostId: string; sessionId: string; payload: AcpEvent };
type PendingPtyChunk = { hostId: string; sessionId: string; offset: number; dataBase64: string };

export class MobileSessionStore {
  private caches = new Map<string, HostWorkbenchCache>();
  private acpListSnapshots = new Map<string, readonly AcpSessionSnapshot[]>();
  private ptyListSnapshots = new Map<string, readonly WorkbenchSession[]>();
  private configFingerprints = new Map<string, string>();
  private observedCatalogListeners = new Set<(hostId: string, entries: RemoteAcpConfigCatalogEntry[]) => void>();

  private acpSessionListeners = new Map<string, Set<Listener>>();
  private acpHistoryListeners = new Map<string, Set<Listener>>();
  private acpListListeners = new Map<string, Set<Listener>>();
  private ptyOutputListeners = new Map<string, Set<Listener>>();
  private ptyReplayListeners = new Map<string, Set<Listener>>();
  private ptyListListeners = new Map<string, Set<Listener>>();

  private pendingAcpEvents: PendingAcpEvent[] = [];
  private pendingPtyChunks: PendingPtyChunk[] = [];
  private unhydratedBuffers = new Map<string, AcpEvent[]>();
  /** What each hydrated session heard since the snapshot at `since`, while all of it is kept. */
  private recentEvents = new Map<string, { events: AcpEvent[]; chars: number; since: number }>();
  private flushScheduled = false;
  private rafId: number | null = null;
  private fallbackTimerId: ReturnType<typeof setTimeout> | null = null;
  private ptyChunkSeq = 0;
  private ptyReplaySeq = 0;

  private sessionKey(hostId: string, sessionId: string): string {
    return `${hostId}\0${sessionId}`;
  }

  /** `since` is where the held conversation stands when nothing is remembered yet. */
  private rememberEvents(key: string, events: readonly AcpEvent[], since: number): void {
    const recent = this.recentEvents.get(key) ?? { events: [], chars: 0, since };
    this.recentEvents.set(key, recent);
    for (const event of events) {
      if (event.kind === 'snapshot') Object.assign(recent, { events: [], chars: 0, since: event.seq });
      else if (event.seq > recent.since) {
        recent.events.push(event);
        recent.chars += eventChars(event);
      }
    }
    if (recent.events.length <= MAX_RECENT_EVENTS && recent.chars <= MAX_RECENT_CHARS) return;
    // The older half goes at once, so a long stream does not shift the list for every event.
    for (const event of recent.events.splice(0, Math.ceil(recent.events.length / 2))) {
      recent.chars -= eventChars(event);
      recent.since = Math.max(recent.since, event.seq);
    }
  }

  /** The held conversation now starts from the snapshot at `seq`. */
  private startRecentEvents(key: string, seq: number): void {
    const events = (this.recentEvents.get(key)?.events ?? []).filter((event) => event.seq > seq);
    this.recentEvents.set(key, { events, chars: events.reduce((sum, event) => sum + eventChars(event), 0), since: seq });
  }

  /**
   * A snapshot older than what is held, brought up to date with the events heard since. The held
   * conversation may lack what went by while another one was open or the stream lagged; the
   * snapshot does not. Null when an event past it is no longer remembered.
   */
  private replayRecentEvents(
    hostId: string,
    existing: AcpSessionSnapshot | undefined,
    received: AcpSessionSnapshot,
  ): AcpSessionSnapshot | null {
    if (!existing || existing.seq <= received.seq) return null;
    const recent = this.recentEvents.get(this.sessionKey(hostId, received.id));
    if (!recent || recent.since > received.seq) return null;
    const newer = recent.events.filter((event) => event.seq > received.seq).sort((a, b) => a.seq - b.seq);
    const replayed = applyAcpEvents({ snapshot: received }, newer)?.snapshot;
    // Whatever else moved the held conversation forward is not known here.
    return replayed && replayed.seq >= existing.seq ? replayed : null;
  }

  private bufferUnhydratedEvents(hostId: string, sessionId: string, events: readonly AcpEvent[]): void {
    if (events.length === 0) return;
    const key = this.sessionKey(hostId, sessionId);
    const existing = this.unhydratedBuffers.get(key);
    const combined = existing ? [...existing, ...events] : [...events];
    this.unhydratedBuffers.set(
      key,
      combined.length > MAX_BUFFERED_UNHYDRATED_EVENTS
        ? combined.slice(-MAX_BUFFERED_UNHYDRATED_EVENTS)
        : combined,
    );
  }

  private replayAndClearUnhydratedBuffer(
    hostId: string,
    sessionId: string,
    baseSnap: AcpSessionSnapshot,
  ): AcpSessionSnapshot {
    const key = this.sessionKey(hostId, sessionId);
    const buffered = this.unhydratedBuffers.get(key);
    if (!buffered || buffered.length === 0) return baseSnap;
    this.unhydratedBuffers.delete(key);
    this.rememberEvents(key, buffered, baseSnap.seq);
    const newer = buffered
      .filter((ev) => typeof ev.seq === 'number' && ev.seq > baseSnap.seq)
      .sort((a, b) => a.seq - b.seq);
    if (newer.length === 0) return baseSnap;
    const replayed = applyAcpEvents({ snapshot: baseSnap }, newer);
    return replayed ? replayed.snapshot : baseSnap;
  }

  private clearUnhydratedBuffer(hostId: string, sessionId: string): void {
    this.unhydratedBuffers.delete(this.sessionKey(hostId, sessionId));
    this.recentEvents.delete(this.sessionKey(hostId, sessionId));
  }

  private clearHostUnhydratedBuffers(hostId: string): void {
    const prefix = `${hostId}\0`;
    for (const buffers of [this.unhydratedBuffers, this.recentEvents]) {
      for (const key of Array.from(buffers.keys())) if (key.startsWith(prefix)) buffers.delete(key);
    }
  }

  private getOrCreateCache(hostId: string): HostWorkbenchCache {
    let cache = this.caches.get(hostId);
    if (!cache) {
      cache = createEmptyHostCache(hostId);
      this.caches.set(hostId, cache);
    }
    return cache;
  }

  getHostCache(hostId: string | null | undefined): HostWorkbenchCache | null {
    if (!hostId) return null;
    return this.caches.get(hostId) ?? null;
  }

  hasHostCache(hostId: string | null | undefined): boolean {
    if (!hostId) return false;
    return Boolean(this.caches.get(hostId)?.synced);
  }

  getHostOfflineCacheAt(hostId: string | null | undefined): number | null {
    if (!hostId) return null;
    return this.caches.get(hostId)?.offlineCacheAt ?? null;
  }

  /**
   * Hydrates read-only sessions from a local offline cache when the host has no live synced state yet.
   * Never overwrites already live-synced data or higher-sequence snapshots.
   */
  hydrateFromOfflineCache(hostId: string, offline: OfflineHostSessionCache): boolean {
    this.flushNow();
    const existing = this.caches.get(hostId);
    // Never regress live synced data with an offline snapshot.
    if (existing && existing.synced && existing.offlineCacheAt === null) {
      return false;
    }
    if (
      existing &&
      existing.offlineCacheAt !== null &&
      existing.offlineCacheAt >= offline.syncedAt &&
      Object.keys(existing.acpSessions).length > 0
    ) {
      return false;
    }

    const cache = this.getOrCreateCache(hostId);
    const nextAcp: Record<string, AcpSessionSnapshot> = {};
    const nextHydrated: Record<string, boolean> = {};
    const nextFromOffline: Record<string, boolean> = {};
    const nextSummaries: Record<string, AcpSessionSummary> = {};
    const changedIds = new Set<string>(Object.keys(cache.acpSessions));

    for (const summary of offline.acpSummaries) {
      nextSummaries[summary.id] = summary;
      const cachedSnap = offline.acpSnapshots[summary.id]?.snapshot;
      if (cachedSnap) {
        nextAcp[summary.id] = cachedSnap;
        nextHydrated[summary.id] = true;
        nextFromOffline[summary.id] = true;
      } else {
        nextAcp[summary.id] = acpSummaryToStubSnapshot(summary, cache.acpSessions[summary.id]);
        nextHydrated[summary.id] = false;
        nextFromOffline[summary.id] = true;
      }
      changedIds.add(summary.id);
    }

    for (const [sid, entry] of Object.entries(offline.acpSnapshots)) {
      if (!(sid in nextAcp)) {
        nextAcp[sid] = entry.snapshot;
        nextHydrated[sid] = true;
        nextFromOffline[sid] = true;
        changedIds.add(sid);
      }
    }

    const nextPty: Record<string, WorkbenchSession> = {};
    for (const pty of offline.ptySessions) {
      nextPty[pty.id] = pty;
    }

    cache.acpSessions = nextAcp;
    cache.acpHydrated = nextHydrated;
    cache.acpFromOfflineCache = nextFromOffline;
    cache.acpSummaries = nextSummaries;
    cache.ptySessions = nextPty;
    cache.offlineCacheAt = offline.syncedAt;
    cache.lastSyncAt = offline.syncedAt;
    cache.synced = false;

    this.rebuildAcpList(hostId);
    this.rebuildPtyList(hostId);
    this.emitSet(this.acpListListeners.get(hostId));
    this.emitSet(this.ptyListListeners.get(hostId));
    for (const sid of changedIds) {
      this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, sid)));
    }
    return true;
  }

  /** Drops any host cache that is currently populated purely from offline storage. */
  clearOfflineOnlyHostCache(hostId?: string | null): void {
    const targets = hostId ? [hostId] : Array.from(this.caches.keys());
    for (const hid of targets) {
      const cache = this.caches.get(hid);
      if (cache && cache.offlineCacheAt !== null) {
        this.deleteHostCache(hid);
      }
    }
  }

  isSessionHydrated(hostId: string | null | undefined, sessionId: string): boolean {
    if (!hostId) return false;
    return Boolean(this.caches.get(hostId)?.acpHydrated[sessionId]);
  }

  /** True only when `sessionId` holds a live online-hydrated snapshot (never an unhydrated stub or offline replay). */
  isLiveHydratedSession(hostId: string | null | undefined, sessionId: string): boolean {
    if (!hostId) return false;
    const cache = this.caches.get(hostId);
    if (!cache || cache.offlineCacheAt !== null) return false;
    return Boolean(cache.acpHydrated[sessionId] && !cache.acpFromOfflineCache[sessionId]);
  }

  deleteHostCache(hostId: string): void {
    const prevCache = this.caches.get(hostId);
    const prevHistoryIds = prevCache ? Object.keys(prevCache.acpHistory) : [];
    this.caches.delete(hostId);
    this.acpListSnapshots.delete(hostId);
    this.ptyListSnapshots.delete(hostId);
    this.clearHostUnhydratedBuffers(hostId);
    for (const key of Array.from(this.configFingerprints.keys())) {
      if (key.startsWith(`${hostId}\0`)) {
        this.configFingerprints.delete(key);
      }
    }
    this.listsChanged();
    this.emitSet(this.acpListListeners.get(hostId));
    this.emitSet(this.ptyListListeners.get(hostId));
    for (const sid of prevHistoryIds) {
      this.emitSet(this.acpHistoryListeners.get(this.sessionKey(hostId, sid)));
    }
  }

  private setHistoryPagination(
    cache: HostWorkbenchCache,
    hostId: string,
    sessionId: string,
    next: AcpHistoryPagination,
  ): void {
    const prev = cache.acpHistory[sessionId];
    if (
      prev &&
      prev.hasMoreHistory === next.hasMoreHistory &&
      prev.oldestSeq === next.oldestSeq &&
      prev.totalItems === next.totalItems
    ) {
      return;
    }
    cache.acpHistory[sessionId] = next;
    this.emitSet(this.acpHistoryListeners.get(this.sessionKey(hostId, sessionId)));
  }

  subscribeObservedCatalog(
    listener: (hostId: string, entries: RemoteAcpConfigCatalogEntry[]) => void,
  ): () => void {
    this.observedCatalogListeners.add(listener);
    return () => {
      this.observedCatalogListeners.delete(listener);
    };
  }

  private maybeRecordObservedConfig(hostId: string, snap: AcpSessionSnapshot): void {
    const fp = computeAcpConfigFingerprint(snap);
    if (!fp) return;
    const key = this.sessionKey(hostId, snap.id);
    if (this.configFingerprints.get(key) === fp) return;
    this.configFingerprints.set(key, fp);
    const res = recordObservedAcpConfig(hostId, snap);
    if (res.changed) {
      for (const listener of this.observedCatalogListeners) {
        listener(hostId, res.entries);
      }
    }
  }

  /** Moves with every change of a session list, whichever computer it belongs to. */
  private listRevision = 0;
  private anyListListeners = new Set<Listener>();

  subscribeLists = (listener: Listener): (() => void) => {
    this.anyListListeners.add(listener);
    return () => { this.anyListListeners.delete(listener); };
  };

  getListRevision = (): number => this.listRevision;

  private listsChanged(): void {
    this.listRevision += 1;
    this.emitSet(this.anyListListeners);
  }

  private emitSet(set: Set<Listener> | undefined): void {
    if (!set || set.size === 0) return;
    for (const listener of set) {
      listener();
    }
  }

  private rebuildAcpList(hostId: string): void {
    const cache = this.caches.get(hostId);
    if (cache) this.acpListSnapshots.set(hostId, Object.values(cache.acpSessions));
    else this.acpListSnapshots.delete(hostId);
    this.listsChanged();
  }

  private rebuildPtyList(hostId: string): void {
    const cache = this.caches.get(hostId);
    if (cache) this.ptyListSnapshots.set(hostId, Object.values(cache.ptySessions));
    else this.ptyListSnapshots.delete(hostId);
    this.listsChanged();
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const run = () => {
      this.flushNow();
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      this.rafId = window.requestAnimationFrame(run);
      // Guard against backgrounded tabs where rAF is paused.
      this.fallbackTimerId = setTimeout(run, 32);
    } else {
      this.fallbackTimerId = setTimeout(run, 16);
    }
  }

  private foldAcpEventBatch(
    hostId: string,
    sessionId: string,
    events: readonly AcpEvent[],
  ): { changed: boolean; metaChanged: boolean } {
    if (events.length === 0) return { changed: false, metaChanged: false };
    const cache = this.getOrCreateCache(hostId);
    const existing = cache.acpSessions[sessionId];
    const isHydrated = Boolean(cache.acpHydrated[sessionId]);
    cache.acpActivity[sessionId] = Date.now();

    if (!isHydrated) {
      const lastSnapshotIdx = findLastValidSnapshotEventIndex(events, sessionId);
      if (lastSnapshotIdx === -1) {
        // Never fold live delta events onto an unhydrated summary stub (seq=0);
        // buffer them until the full snapshot arrives so preferRecentSnapshot cannot discard history.
        this.bufferUnhydratedEvents(hostId, sessionId, events);
        return { changed: false, metaChanged: false };
      }
      const slice = events.slice(lastSnapshotIdx) as AcpEvent[];
      const folded =
        slice.length === 1
          ? applyAcpEvent(undefined, slice[0])
          : applyAcpEvents(undefined, slice);
      if (!folded) return { changed: false, metaChanged: false };
      this.rememberEvents(this.sessionKey(hostId, sessionId), slice, 0);
      const nextSnap = this.replayAndClearUnhydratedBuffer(hostId, sessionId, folded.snapshot);
      cache.acpSessions[sessionId] = nextSnap;
      cache.acpHydrated[sessionId] = true;
      this.setHistoryPagination(cache, hostId, sessionId, {
        hasMoreHistory: false,
        oldestSeq: null,
        totalItems: nextSnap.timeline.length,
      });
      if (acpIsLive(nextSnap) && sessionId in cache.endedSessions) {
        delete cache.endedSessions[sessionId];
      }
      this.maybeRecordObservedConfig(hostId, nextSnap);
      return { changed: true, metaChanged: true };
    }

    this.rememberEvents(this.sessionKey(hostId, sessionId), events, existing?.seq ?? 0);
    const prevSig = existing ? acpMetaSignature(existing) : null;
    const folded =
      events.length === 1
        ? applyAcpEvent(existing ? { snapshot: existing } : undefined, events[0])
        : applyAcpEvents(existing ? { snapshot: existing } : undefined, events as AcpEvent[]);
    if (!folded || folded.snapshot === existing) {
      return { changed: false, metaChanged: false };
    }

    cache.acpSessions[sessionId] = folded.snapshot;
    const lastSnapshotIdx = findLastValidSnapshotEventIndex(events, sessionId);
    if (
      lastSnapshotIdx !== -1 &&
      (!existing || events[lastSnapshotIdx].seq >= existing.seq)
    ) {
      this.setHistoryPagination(cache, hostId, sessionId, {
        hasMoreHistory: false,
        oldestSeq: null,
        totalItems: folded.snapshot.timeline.length,
      });
    }
    if (acpIsLive(folded.snapshot) && sessionId in cache.endedSessions) {
      delete cache.endedSessions[sessionId];
    }
    this.maybeRecordObservedConfig(hostId, folded.snapshot);
    const nextSig = acpMetaSignature(folded.snapshot);
    return { changed: true, metaChanged: prevSig !== nextSig };
  }

  flushNow(): void {
    if (this.rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.fallbackTimerId !== null) {
      clearTimeout(this.fallbackTimerId);
      this.fallbackTimerId = null;
    }
    this.flushScheduled = false;

    const acpBatch = this.pendingAcpEvents;
    const ptyBatch = this.pendingPtyChunks;
    if (acpBatch.length === 0 && ptyBatch.length === 0) return;
    this.pendingAcpEvents = [];
    this.pendingPtyChunks = [];

    const dirtyAcpSessions = new Set<string>();
    const dirtyAcpMetaHosts = new Set<string>();

    const groupedAcp = new Map<string, { hostId: string; sessionId: string; events: AcpEvent[] }>();
    for (const item of acpBatch) {
      const key = this.sessionKey(item.hostId, item.sessionId);
      let entry = groupedAcp.get(key);
      if (!entry) {
        entry = { hostId: item.hostId, sessionId: item.sessionId, events: [] };
        groupedAcp.set(key, entry);
      }
      entry.events.push(item.payload);
    }

    for (const { hostId, sessionId, events } of groupedAcp.values()) {
      const res = this.foldAcpEventBatch(hostId, sessionId, events);
      if (!res.changed) continue;
      dirtyAcpSessions.add(this.sessionKey(hostId, sessionId));
      if (res.metaChanged) {
        dirtyAcpMetaHosts.add(hostId);
      }
    }

    const dirtyPtySessions = new Set<string>();
    for (const chunk of ptyBatch) {
      const cache = this.getOrCreateCache(chunk.hostId);
      this.ptyChunkSeq += 1;
      const prev = cache.ptyOutputs[chunk.sessionId] ?? [];
      cache.ptyOutputs[chunk.sessionId] = [
        ...prev.slice(-(MAX_PTY_CHUNKS_PER_SESSION - 1)),
        { seq: this.ptyChunkSeq, offset: chunk.offset, dataBase64: chunk.dataBase64 },
      ];
      dirtyPtySessions.add(this.sessionKey(chunk.hostId, chunk.sessionId));
    }

    for (const hostId of dirtyAcpMetaHosts) {
      this.rebuildAcpList(hostId);
      this.emitSet(this.acpListListeners.get(hostId));
    }
    for (const key of dirtyAcpSessions) {
      this.emitSet(this.acpSessionListeners.get(key));
    }
    for (const key of dirtyPtySessions) {
      this.emitSet(this.ptyOutputListeners.get(key));
    }
  }

  queueAcpEvent(hostId: string, sessionId: string, payload: AcpEvent): void {
    this.pendingAcpEvents.push({ hostId, sessionId, payload });
    this.scheduleFlush();
  }

  queuePtyOutput(hostId: string, sessionId: string, offset: number, dataBase64: string): void {
    this.pendingPtyChunks.push({ hostId, sessionId, offset, dataBase64 });
    this.scheduleFlush();
  }

  applyAcpDeltaEvents(hostId: string, sessionId: string, events: readonly AcpEvent[]): void {
    if (!events.length) return;
    this.flushNow();
    const res = this.foldAcpEventBatch(hostId, sessionId, events);
    if (!res.changed) return;
    if (res.metaChanged) {
      this.rebuildAcpList(hostId);
      this.emitSet(this.acpListListeners.get(hostId));
    }
    this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, sessionId)));
  }

  setAcpSnapshot(
    hostId: string,
    snapshot: AcpSessionSnapshot,
    pagination?: AcpHistoryPaginationInput | null,
  ): AcpSessionSnapshot {
    this.flushNow();
    let received = snapshot;
    const cache = this.getOrCreateCache(hostId);
    const existing = cache.acpSessions[received.id];
    const prevHistory = cache.acpHistory[received.id];
    const prevSig = existing ? acpMetaSignature(existing) : null;
    const wasOfflineCached = Boolean(cache.acpFromOfflineCache[received.id]);
    const wasHydrated = Boolean(cache.acpHydrated[received.id]) && !wasOfflineCached;
    if (wasHydrated) received = this.replayRecentEvents(hostId, existing, received) ?? received;
    const preferred = wasHydrated ? preferRecentSnapshot(existing, received) : received;

    let baseSnap = preferred;
    let nextPagination: AcpHistoryPagination;

    if (preferred === received) {
      const normalizedIncoming = normalizePagination(pagination, received.timeline.length);
      if (
        wasHydrated &&
        existing &&
        prevHistory &&
        normalizedIncoming.hasMoreHistory &&
        received.timeline.length > 0 &&
        existing.timeline.length > 0 &&
        (prevHistory.oldestSeq ?? 0) < (normalizedIncoming.oldestSeq ?? Number.POSITIVE_INFINITY)
      ) {
        const firstReceivedId = received.timeline[0].id;
        const overlapIdx = existing.timeline.findIndex((item) => item.id === firstReceivedId);
        if (overlapIdx > 0) {
          const receivedIds = new Set(received.timeline.map((item) => item.id));
          const preservedPrefix = existing.timeline
            .slice(0, overlapIdx)
            .filter((item) => !receivedIds.has(item.id));
          if (preservedPrefix.length > 0) {
            const mergedTimeline = [...preservedPrefix, ...received.timeline];
            baseSnap = {
              ...received,
              timeline: mergedTimeline,
              media: mergeMissingById(received.media, existing.media, (m) => m.id),
              terminals: mergeMissingById(
                received.terminals,
                existing.terminals,
                (term) => term.terminalId,
              ),
            };
            nextPagination = {
              hasMoreHistory: prevHistory.hasMoreHistory,
              oldestSeq: prevHistory.oldestSeq,
              totalItems: Math.max(normalizedIncoming.totalItems ?? 0, mergedTimeline.length),
            };
          } else {
            nextPagination = normalizedIncoming;
          }
        } else {
          nextPagination = normalizedIncoming;
        }
      } else {
        nextPagination = normalizedIncoming;
      }
    } else {
      nextPagination = prevHistory ?? {
        hasMoreHistory: false,
        oldestSeq: null,
        totalItems: preferred.timeline.length,
      };
    }

    const snap = this.replayAndClearUnhydratedBuffer(hostId, baseSnap.id, baseSnap);
    if (preferred === received) this.startRecentEvents(this.sessionKey(hostId, snap.id), snapshot.seq);
    if (nextPagination.totalItems != null && snap.timeline.length > nextPagination.totalItems) {
      nextPagination = { ...nextPagination, totalItems: snap.timeline.length };
    }
    cache.acpSessions[snap.id] = snap;
    cache.acpHydrated[snap.id] = true;
    delete cache.acpFromOfflineCache[snap.id];
    this.setHistoryPagination(cache, hostId, snap.id, nextPagination);
    if (!acpIsLive(snap)) {
      cache.endedSessions[snap.id] = {
        sessionId: snap.id,
        reason: snap.endReason || snap.state,
        exitCode: null,
        endedAt: Math.floor(Date.now() / 1000),
      };
    } else {
      delete cache.endedSessions[snap.id];
    }
    this.maybeRecordObservedConfig(hostId, snap);
    if (prevSig !== acpMetaSignature(snap) || !wasHydrated || prevHistory?.hasMoreHistory !== nextPagination.hasMoreHistory) {
      this.rebuildAcpList(hostId);
      this.emitSet(this.acpListListeners.get(hostId));
    }
    this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, snap.id)));
    return snap;
  }

  prependAcpHistoryPage(
    hostId: string,
    sessionId: string,
    olderSnapshot: AcpSessionSnapshot,
    pagination: AcpHistoryPaginationInput,
  ): AcpSessionSnapshot | null {
    this.flushNow();
    const cache = this.caches.get(hostId);
    const existing = cache?.acpSessions[sessionId];
    if (!cache || !existing) return null;

    const existingIds = new Set(existing.timeline.map((item) => item.id));
    const uniqueOlder: AcpSessionSnapshot['timeline'] = [];
    for (const item of olderSnapshot.timeline ?? []) {
      if (!existingIds.has(item.id)) {
        existingIds.add(item.id);
        uniqueOlder.push(item);
      }
    }

    const mergedTimeline =
      uniqueOlder.length > 0 ? [...uniqueOlder, ...existing.timeline] : existing.timeline;
    const mergedMedia = mergeMissingById(existing.media, olderSnapshot.media, (m) => m.id);
    const mergedTerminals = mergeMissingById(
      existing.terminals,
      olderSnapshot.terminals,
      (term) => term.terminalId,
    );

    const changed =
      uniqueOlder.length > 0 ||
      mergedMedia.length !== (existing.media?.length ?? 0) ||
      mergedTerminals.length !== (existing.terminals?.length ?? 0);

    const nextSnap: AcpSessionSnapshot = changed
      ? {
          ...existing,
          timeline: mergedTimeline,
          media: mergedMedia,
          terminals: mergedTerminals,
        }
      : existing;

    const prevPagination = cache.acpHistory[sessionId];
    let nextPagination = normalizePagination(pagination, mergedTimeline.length);
    if (
      prevPagination?.oldestSeq != null &&
      nextPagination.oldestSeq != null &&
      nextPagination.oldestSeq >= prevPagination.oldestSeq
    ) {
      // Guard against non-progressing cursors from legacy/unexpected responses.
      nextPagination = {
        hasMoreHistory: false,
        oldestSeq: null,
        totalItems: Math.max(nextPagination.totalItems ?? 0, mergedTimeline.length),
      };
    }

    if (changed) {
      cache.acpSessions[sessionId] = nextSnap;
    }
    this.setHistoryPagination(cache, hostId, sessionId, nextPagination);
    if (prevPagination?.hasMoreHistory && !nextPagination.hasMoreHistory) {
      this.rebuildAcpList(hostId);
      this.emitSet(this.acpListListeners.get(hostId));
    }
    if (changed) {
      this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, sessionId)));
    }
    return nextSnap;
  }

  updateAcpSessionMeta(
    hostId: string,
    sessionId: string,
    patch: { customTitle?: string | null; archived?: boolean },
  ): void {
    const cache = this.caches.get(hostId);
    const cur = cache?.acpSessions[sessionId];
    if (!cache || !cur) return;
    cache.acpSessions[sessionId] = {
      ...cur,
      customTitle: patch.customTitle !== undefined ? patch.customTitle : cur.customTitle,
      archived: patch.archived !== undefined ? patch.archived : cur.archived,
    };
    this.rebuildAcpList(hostId);
    this.emitSet(this.acpListListeners.get(hostId));
    this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, sessionId)));
  }

  updateAcpPermissionProfile(
    hostId: string,
    sessionId: string,
    profile: AcpSessionSnapshot['permissionProfile'],
    locked: boolean,
  ): void {
    const cache = this.caches.get(hostId);
    const cur = cache?.acpSessions[sessionId];
    if (!cache || !cur) return;
    cache.acpSessions[sessionId] = {
      ...cur,
      permissionProfile: profile,
      permissionProfileLocked: locked,
      autoApprove: profile === 'auto_yolo',
    };
    this.rebuildAcpList(hostId);
    this.emitSet(this.acpListListeners.get(hostId));
    this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, sessionId)));
  }

  removeAcpSession(hostId: string, sessionId: string): void {
    const cache = this.caches.get(hostId);
    if (!cache) return;
    const hadHistory = sessionId in cache.acpHistory;
    delete cache.acpSessions[sessionId];
    delete cache.acpHydrated[sessionId];
    delete cache.acpHistory[sessionId];
    delete cache.acpSummaries[sessionId];
    delete cache.acpActivity[sessionId];
    delete cache.endedSessions[sessionId];
    this.clearUnhydratedBuffer(hostId, sessionId);
    this.configFingerprints.delete(this.sessionKey(hostId, sessionId));
    this.rebuildAcpList(hostId);
    this.emitSet(this.acpListListeners.get(hostId));
    this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, sessionId)));
    if (hadHistory) {
      this.emitSet(this.acpHistoryListeners.get(this.sessionKey(hostId, sessionId)));
    }
  }

  applyWorkbenchSnapshot(hostId: string, snap: WorkbenchSnapshotPayload): void {
    this.flushNow();
    const cache = this.getOrCreateCache(hostId);
    const nextAcp: Record<string, AcpSessionSnapshot> = {};
    const nextHydrated: Record<string, boolean> = {};
    const changedIds = new Set<string>(Object.keys(cache.acpSessions));

    for (const s of snap.acp_sessions ?? []) {
      const existing = cache.acpSessions[s.id];
      const wasLiveHydrated = Boolean(cache.acpHydrated[s.id]) && !cache.acpFromOfflineCache[s.id];
      const merged = wasLiveHydrated
        ? this.replayRecentEvents(hostId, existing, s) ?? preferRecentSnapshot(existing, s)
        : s;
      const replayed = this.replayAndClearUnhydratedBuffer(hostId, s.id, merged);
      nextAcp[s.id] = replayed;
      nextHydrated[s.id] = true;
      if (merged !== existing) {
        this.setHistoryPagination(cache, hostId, s.id, {
          hasMoreHistory: false,
          oldestSeq: null,
          totalItems: replayed.timeline.length,
        });
      }
      changedIds.add(s.id);
      this.maybeRecordObservedConfig(hostId, replayed);
    }
    for (const sid of Object.keys(cache.acpHistory)) {
      if (!(sid in nextAcp)) {
        delete cache.acpHistory[sid];
        this.emitSet(this.acpHistoryListeners.get(this.sessionKey(hostId, sid)));
      }
    }
    this.clearHostUnhydratedBuffers(hostId);
    cache.acpSessions = nextAcp;
    cache.acpHydrated = nextHydrated;
    cache.acpFromOfflineCache = {};

    const nextPty: Record<string, WorkbenchSession> = {};
    for (const p of snap.pty_sessions ?? []) {
      nextPty[p.id] = p;
    }
    cache.ptySessions = nextPty;

    const nextGrids: Record<string, PtyGridState> = {};
    for (const g of snap.pty_grids ?? []) {
      nextGrids[g.session_id] = g;
    }
    cache.ptyGrids = nextGrids;
    cache.unattachedRemote = snap.unattached_remote_sessions ?? [];
    cache.attention = snap.attention ?? [];
    cache.secretNotices = snap.secret_notices ?? [];
    cache.lastSyncAt = Date.now();
    cache.offlineCacheAt = null;
    cache.synced = true;

    this.rebuildAcpList(hostId);
    this.rebuildPtyList(hostId);
    this.emitSet(this.acpListListeners.get(hostId));
    this.emitSet(this.ptyListListeners.get(hostId));
    for (const id of changedIds) {
      this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, id)));
    }
  }

  applyWorkbenchSummary(hostId: string, summary: WorkbenchSummaryPayload): { staleSessionIds: string[] } {
    this.flushNow();
    const cache = this.getOrCreateCache(hostId);
    const nextAcp: Record<string, AcpSessionSnapshot> = {};
    const nextHydrated: Record<string, boolean> = {};
    const nextSummaries: Record<string, AcpSessionSummary> = {};
    const staleSessionIds: string[] = [];
    const changedIds = new Set<string>(Object.keys(cache.acpSessions));

    for (const s of summary.acp_sessions ?? []) {
      nextSummaries[s.id] = s;
      const existing = cache.acpSessions[s.id];
      const wasOfflineCached = Boolean(cache.acpFromOfflineCache[s.id]);
      const wasHydrated = Boolean(cache.acpHydrated[s.id]) && !wasOfflineCached;
      const known = cache.acpSummaries[s.id];
      if (known && s.seq > known.seq) cache.acpActivity[s.id] = Date.now();
      // A desktop fills in the current time when the CLI reports none: that is not when the session was used.
      nextAcp[s.id] = acpSummaryToStubSnapshot(
        s.updated_at === summary.generated_at ? { ...s, updated_at: 0 } : s,
        existing,
      );
      const seqAdvanced = Boolean(wasHydrated && existing && s.seq > existing.seq);
      const pendingReplacedWithPlaceholders = Boolean(
        wasHydrated &&
          existing &&
          s.seq >= existing.seq &&
          s.pending_count > 0 &&
          existing.pending.length !== s.pending_count,
      );
      if (wasOfflineCached || seqAdvanced || pendingReplacedWithPlaceholders) {
        staleSessionIds.push(s.id);
        nextHydrated[s.id] = false;
      } else {
        nextHydrated[s.id] = wasHydrated;
      }
      changedIds.add(s.id);
    }

    const prefix = `${hostId}\0`;
    for (const key of Array.from(this.unhydratedBuffers.keys())) {
      if (key.startsWith(prefix)) {
        const sid = key.slice(prefix.length);
        if (!(sid in nextAcp)) {
          this.unhydratedBuffers.delete(key);
        }
      }
    }

    cache.acpSessions = nextAcp;
    cache.acpHydrated = nextHydrated;
    cache.acpFromOfflineCache = {};
    cache.acpSummaries = nextSummaries;
    for (const sid of Object.keys(cache.acpHistory)) {
      if (!(sid in nextAcp)) {
        delete cache.acpHistory[sid];
        this.emitSet(this.acpHistoryListeners.get(this.sessionKey(hostId, sid)));
      }
    }

    const nextPty: Record<string, WorkbenchSession> = {};
    for (const p of summary.pty_sessions ?? []) {
      nextPty[p.id] = p;
    }
    cache.ptySessions = nextPty;

    const nextGrids: Record<string, PtyGridState> = {};
    for (const g of summary.pty_grids ?? []) {
      nextGrids[g.session_id] = g;
    }
    cache.ptyGrids = nextGrids;
    cache.unattachedRemote = summary.unattached_remote_sessions ?? [];
    cache.attention = summary.attention ?? [];
    cache.secretNotices = summary.secret_notices ?? [];
    cache.lastSyncAt = Date.now();
    cache.offlineCacheAt = null;
    cache.synced = true;

    this.rebuildAcpList(hostId);
    this.rebuildPtyList(hostId);
    this.emitSet(this.acpListListeners.get(hostId));
    this.emitSet(this.ptyListListeners.get(hostId));
    for (const id of changedIds) {
      this.emitSet(this.acpSessionListeners.get(this.sessionKey(hostId, id)));
    }
    return { staleSessionIds };
  }

  upsertPtySession(hostId: string, session: WorkbenchSession): void {
    const cache = this.getOrCreateCache(hostId);
    cache.ptySessions[session.id] = session;
    this.rebuildPtyList(hostId);
    this.emitSet(this.ptyListListeners.get(hostId));
  }

  markPtyExited(hostId: string, sessionId: string, exitCode?: number | null): void {
    const cache = this.getOrCreateCache(hostId);
    const existing = cache.ptySessions[sessionId];
    if (existing) {
      cache.ptySessions[sessionId] = {
        ...existing,
        running: false,
        exitCode: exitCode ?? existing.exitCode,
      };
      this.rebuildPtyList(hostId);
      this.emitSet(this.ptyListListeners.get(hostId));
    }
    cache.endedSessions[sessionId] = {
      sessionId,
      reason: `pty_exited_${exitCode ?? 'unknown'}`,
      exitCode: exitCode ?? null,
      endedAt: Math.floor(Date.now() / 1000),
    };
  }

  setPtyGrid(hostId: string, grid: PtyGridState): void {
    const cache = this.getOrCreateCache(hostId);
    cache.ptyGrids[grid.session_id] = grid;
  }

  setPtyReconnectReplays(
    hostId: string,
    replays: readonly PtyReplayPayload[],
    options?: { fullReset?: boolean },
  ): void {
    if (!replays.length) return;
    this.flushNow();
    const cache = this.getOrCreateCache(hostId);
    const fullReset = Boolean(options?.fullReset);
    for (const replay of replays) {
      this.ptyReplaySeq += 1;
      cache.ptyGrids[replay.session_id] = {
        session_id: replay.session_id,
        cols: replay.cols,
        rows: replay.rows,
        owner: replay.owner,
      };
      cache.ptyReplays[replay.session_id] = {
        seq: this.ptyReplaySeq,
        replay,
        fullReset,
      };
      this.emitSet(this.ptyReplayListeners.get(this.sessionKey(hostId, replay.session_id)));
    }
  }

  setSessionEnded(hostId: string, info: SessionEndedInfo): void {
    const cache = this.getOrCreateCache(hostId);
    cache.endedSessions[info.sessionId] = info;
  }

  getAcpSession(hostId: string | null | undefined, sessionId: string | null | undefined): AcpSessionSnapshot | null {
    if (!hostId || !sessionId) return null;
    return this.caches.get(hostId)?.acpSessions[sessionId] ?? null;
  }

  getAcpActivity(hostId: string | null | undefined): Readonly<Record<string, number>> {
    return (hostId && this.caches.get(hostId)?.acpActivity) || {};
  }

  /** What the last summary of a computer said, for the marks of what was read. */
  getAcpSummaries(hostId: string): readonly AcpSessionSummary[] {
    return Object.values(this.caches.get(hostId)?.acpSummaries ?? {});
  }

  /** When the lists of a computer were last in step with it, in milliseconds. */
  getLastSyncAt(hostId: string): number | null {
    return this.caches.get(hostId)?.lastSyncAt ?? null;
  }

  /** The newest sequence known per session. A list entry that was never opened has none of its own. */
  getAcpVersions(hostId: string | null | undefined): Record<string, number> {
    const cache = hostId ? this.caches.get(hostId) : null;
    if (!cache) return {};
    return Object.fromEntries(Object.values(cache.acpSessions).map((session) => [
      session.id, Math.max(session.seq, cache.acpSummaries[session.id]?.seq ?? 0),
    ]));
  }

  getAcpHistoryPagination(
    hostId: string | null | undefined,
    sessionId: string | null | undefined,
  ): AcpHistoryPagination {
    if (!hostId || !sessionId) return DEFAULT_HISTORY_PAGINATION;
    return this.caches.get(hostId)?.acpHistory[sessionId] ?? DEFAULT_HISTORY_PAGINATION;
  }

  getAcpSessionList(hostId: string | null | undefined): readonly AcpSessionSnapshot[] {
    if (!hostId) return EMPTY_ACP_LIST;
    return this.acpListSnapshots.get(hostId) ?? EMPTY_ACP_LIST;
  }

  getPtySessionList(hostId: string | null | undefined): readonly WorkbenchSession[] {
    if (!hostId) return EMPTY_PTY_LIST;
    return this.ptyListSnapshots.get(hostId) ?? EMPTY_PTY_LIST;
  }

  getPtySession(hostId: string | null | undefined, sessionId: string | null | undefined): WorkbenchSession | null {
    if (!hostId || !sessionId) return null;
    return this.caches.get(hostId)?.ptySessions[sessionId] ?? null;
  }

  getPtyOutputChunks(hostId: string | null | undefined, sessionId: string | null | undefined): readonly PtyLiveChunk[] {
    if (!hostId || !sessionId) return EMPTY_PTY_CHUNKS;
    return this.caches.get(hostId)?.ptyOutputs[sessionId] ?? EMPTY_PTY_CHUNKS;
  }

  getPtyReconnectReplay(
    hostId: string | null | undefined,
    sessionId: string | null | undefined,
  ): PtyReconnectReplayEntry | null {
    if (!hostId || !sessionId) return null;
    return this.caches.get(hostId)?.ptyReplays[sessionId] ?? null;
  }

  subscribeAcpSession(hostId: string, sessionId: string, listener: Listener): () => void {
    const key = this.sessionKey(hostId, sessionId);
    let set = this.acpSessionListeners.get(key);
    if (!set) {
      set = new Set();
      this.acpSessionListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.acpSessionListeners.delete(key);
    };
  }

  subscribeAcpHistoryPagination(hostId: string, sessionId: string, listener: Listener): () => void {
    const key = this.sessionKey(hostId, sessionId);
    let set = this.acpHistoryListeners.get(key);
    if (!set) {
      set = new Set();
      this.acpHistoryListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.acpHistoryListeners.delete(key);
    };
  }

  subscribeAcpList(hostId: string, listener: Listener): () => void {
    let set = this.acpListListeners.get(hostId);
    if (!set) {
      set = new Set();
      this.acpListListeners.set(hostId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.acpListListeners.delete(hostId);
    };
  }

  subscribePtyList(hostId: string, listener: Listener): () => void {
    let set = this.ptyListListeners.get(hostId);
    if (!set) {
      set = new Set();
      this.ptyListListeners.set(hostId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.ptyListListeners.delete(hostId);
    };
  }

  subscribePtyOutput(hostId: string, sessionId: string, listener: Listener): () => void {
    const key = this.sessionKey(hostId, sessionId);
    let set = this.ptyOutputListeners.get(key);
    if (!set) {
      set = new Set();
      this.ptyOutputListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.ptyOutputListeners.delete(key);
    };
  }

  subscribePtyReplay(hostId: string, sessionId: string, listener: Listener): () => void {
    const key = this.sessionKey(hostId, sessionId);
    let set = this.ptyReplayListeners.get(key);
    if (!set) {
      set = new Set();
      this.ptyReplayListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.ptyReplayListeners.delete(key);
    };
  }
}

export const mobileSessionStore = new MobileSessionStore();

const NOOP_SUBSCRIBE = () => () => {};

export function useAcpSessionSnapshot(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): AcpSessionSnapshot | null {
  const subscribe = useCallback(
    (listener: Listener) =>
      hostId && sessionId
        ? mobileSessionStore.subscribeAcpSession(hostId, sessionId, listener)
        : NOOP_SUBSCRIBE(),
    [hostId, sessionId],
  );
  const getSnapshot = useCallback(
    () => mobileSessionStore.getAcpSession(hostId, sessionId),
    [hostId, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAcpHistoryPagination(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): AcpHistoryPagination {
  const subscribe = useCallback(
    (listener: Listener) =>
      hostId && sessionId
        ? mobileSessionStore.subscribeAcpHistoryPagination(hostId, sessionId, listener)
        : NOOP_SUBSCRIBE(),
    [hostId, sessionId],
  );
  const getSnapshot = useCallback(
    () => mobileSessionStore.getAcpHistoryPagination(hostId, sessionId),
    [hostId, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAcpSessionList(
  hostId: string | null | undefined,
): readonly AcpSessionSnapshot[] {
  const subscribe = useCallback(
    (listener: Listener) =>
      hostId ? mobileSessionStore.subscribeAcpList(hostId, listener) : NOOP_SUBSCRIBE(),
    [hostId],
  );
  const getSnapshot = useCallback(
    () => mobileSessionStore.getAcpSessionList(hostId),
    [hostId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Follows the session lists of every computer. The value only tells that one of them moved. */
export function useSessionListRevision(): number {
  return useSyncExternalStore(
    mobileSessionStore.subscribeLists, mobileSessionStore.getListRevision, mobileSessionStore.getListRevision,
  );
}

export function useHostOfflineCacheAt(hostId: string | null | undefined): number | null {
  const subscribe = useCallback(
    (listener: Listener) =>
      hostId ? mobileSessionStore.subscribeAcpList(hostId, listener) : NOOP_SUBSCRIBE(),
    [hostId],
  );
  const getSnapshot = useCallback(
    () => mobileSessionStore.getHostOfflineCacheAt(hostId),
    [hostId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePtySessionList(
  hostId: string | null | undefined,
): readonly WorkbenchSession[] {
  const subscribe = useCallback(
    (listener: Listener) =>
      hostId ? mobileSessionStore.subscribePtyList(hostId, listener) : NOOP_SUBSCRIBE(),
    [hostId],
  );
  const getSnapshot = useCallback(
    () => mobileSessionStore.getPtySessionList(hostId),
    [hostId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePtyLiveOutput(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): readonly PtyLiveChunk[] {
  const subscribe = useCallback(
    (listener: Listener) =>
      hostId && sessionId
        ? mobileSessionStore.subscribePtyOutput(hostId, sessionId, listener)
        : NOOP_SUBSCRIBE(),
    [hostId, sessionId],
  );
  const getSnapshot = useCallback(
    () => mobileSessionStore.getPtyOutputChunks(hostId, sessionId),
    [hostId, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePtyReconnectReplay(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): PtyReconnectReplayEntry | null {
  const subscribe = useCallback(
    (listener: Listener) =>
      hostId && sessionId
        ? mobileSessionStore.subscribePtyReplay(hostId, sessionId, listener)
        : NOOP_SUBSCRIBE(),
    [hostId, sessionId],
  );
  const getSnapshot = useCallback(
    () => mobileSessionStore.getPtyReconnectReplay(hostId, sessionId),
    [hostId, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

import type { RemoteFailure, RemoteOperationKind, RemoteOperationRequest, RemotePriority } from '../types/remote';

export type RemoteCacheDomain = string;

export const remoteCacheDomain = {
  directories: 'directories',
  cliProbes: 'cli_probes',
  toolStore: (toolId: string) => `tool_store:${toolId}`,
  resources: (toolId: string, kind: string) => `resources:${toolId}:${kind}`,
  libraryAndRules: 'library_and_rules',
  prompts: 'prompts',
  history: 'history',
} as const;

export type RemoteFreshness = { stale: boolean; at: number; revalidating?: boolean };

export type RemoteOperationOptions<T = unknown> = {
  expectedFiles?: Record<string, string>;
  captureVersions?: boolean;
  onVersions?: (versions: Record<string, string>) => void;
  signal?: AbortSignal;
  targetId?: string;
  timeoutMs?: number;
  /** Explicit per-request deadline ceiling. Upload requests opt into the
   * 600-second budget; every other operation keeps the 120-second clamp,
   * whatever timeoutMs it carries. */
  timeoutCeilingMs?: number;
  priority?: RemotePriority;
  targetRevision?: number;
  /** Full resource/scope identity; only read operations can share work. */
  shareKey?: string;
  /** Resource domains owned by this read for targeted post-write invalidation. */
  domains?: readonly RemoteCacheDomain[];
  /** Bypass settled freshness; overlapping refreshes still share work. */
  fresh?: boolean;
  /** Re-read IPC after a related native refresh without repeating remote work. */
  bypassCache?: boolean;
  cacheTtlMs?: number;
  /** Return an expired same-host/same-revision snapshot immediately while
   * silently revalidating in the background. */
  swr?: boolean;
  onRevalidated?: (value: T, versions: Record<string, string>) => void;
  onRevalidateError?: (error: unknown) => void;
  onFreshness?: (state: RemoteFreshness) => void;
};

export type RemoteOperationHandle<T> = {
  requestId: string;
  promise: Promise<T>;
  cancel: () => void;
};

type Transport = <T>(name: string, args: Record<string, unknown>) => Promise<T>;
type CacheEntry = {
  targetId: string;
  domains: string[];
  at: number;
  value: unknown;
  bytes: number;
  stale: boolean;
  versions: Record<string, string>;
};
type Flight = {
  request: RemoteOperationRequest;
  domains: string[];
  promise: Promise<unknown>;
  subscribers: number;
  settled: boolean;
  outcome?: { ok: true; value: unknown } | { ok: false; error: unknown };
  versions?: Record<string, string>;
  invalidated?: boolean;
};

export function remoteFailure(stage: string, request: RemoteOperationRequest): RemoteFailure {
  return {
    code: `remote_${stage}`, stage: 'subscription', reason: stage,
    message: stage === 'timeout' ? '远程操作超时' : stage === 'identity' ? '远程数据已失效，请刷新后重试' : '远程操作已取消',
    action: '需要时重新发起读取。', requestId: request.requestId, targetId: request.targetId,
    targetRevision: request.targetRevision ?? null, outcome: 'failed', retryable: false, exitCode: null,
  };
}

/** A draft freezes the versions the user saw. Other reads may update inventory
 * without rebasing that draft; closing/reloading it explicitly starts a new one. */
export class RemoteDraftVersions {
  private latest: Record<string, string> = {};
  private draft: Record<string, string> | null = null;
  private token: string | null = null;
  private action: Record<string, string> | null = null;
  observe(versions: Record<string, string>) {
    this.latest = { ...this.latest, ...versions };
    if (this.draft) this.draft = { ...versions, ...this.draft };
    if (this.action) this.action = { ...versions, ...this.action };
  }
  bind(token: string | null) {
    if (token === this.token) return;
    this.token = token;
    this.draft = token === null ? null : { ...this.latest };
  }
  beginAction() { if (this.action === null) this.action = { ...this.latest }; }
  rebaseAction() { this.action = null; }
  committed(versions: Record<string, string>) {
    this.observe(versions);
    if (this.draft) this.draft = { ...this.draft, ...versions };
    this.action = null;
  }
  expected() { return { ...(this.draft ?? this.action ?? this.latest) }; }
}

/** Each subscription has its own cancellation/deadline. The native operation
 * is cancelled only after its final reader leaves. Cached values are cloned
 * so editable drafts cannot mutate other subscribers or cached data. */
export class RemoteOperations {
  private readonly flights = new Map<string, Flight>();

  private readonly cache = new Map<string, CacheEntry>();
  private cacheBytes = 0;

  constructor(private readonly transport: Transport) {}

  /** Full-host (or global) invalidation for target config/credential/revision changes. */
  invalidate(targetId?: string) {
    for (const [key, entry] of this.cache) {
      if (!targetId || entry.targetId === targetId) { this.cacheBytes -= entry.bytes; this.cache.delete(key); }
    }
    for (const [key, flight] of this.flights) {
      if (!targetId || flight.request.targetId === targetId) {
        flight.invalidated = true;
        this.flights.delete(key);
      }
    }
  }

  /** Domain-scoped invalidation: evicts only matching resource domains on `targetId`. */
  invalidateDomains(targetId: string, domains: readonly RemoteCacheDomain[]) {
    if (!targetId || domains.length === 0) return;
    const affected = new Set(domains);
    for (const [key, entry] of this.cache) {
      if (entry.targetId === targetId && entry.domains.some(domain => affected.has(domain))) {
        this.cacheBytes -= entry.bytes;
        this.cache.delete(key);
      }
    }
    for (const [key, flight] of this.flights) {
      if (flight.request.targetId === targetId && flight.domains.some(domain => affected.has(domain))) {
        flight.invalidated = true;
        this.flights.delete(key);
      }
    }
  }

  invalidateDomain(targetId: string, domain: RemoteCacheDomain) {
    this.invalidateDomains(targetId, [domain]);
  }

  private remember(key: string, targetId: string, domains: string[], value: unknown, versions: Record<string, string>) {
    const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
    if (bytes > 8 * 1024 * 1024) return;
    const old = this.cache.get(key);
    if (old) this.cacheBytes -= old.bytes;
    this.cache.delete(key);
    this.cache.set(key, { targetId, domains: [...domains], at: Date.now(), value: structuredClone(value), bytes, stale: false, versions });
    this.cacheBytes += bytes;
    while (this.cache.size > 96 || this.cacheBytes > 24 * 1024 * 1024) {
      const first = this.cache.entries().next().value!;
      this.cache.delete(first[0]); this.cacheBytes -= first[1].bytes;
    }
  }

  private acquireFlight<T>(
    name: string,
    args: Record<string, unknown>,
    targetId: string,
    kind: RemoteOperationKind,
    key: string | undefined,
    deadline: number,
    deadlineCeiling: number | undefined,
    options: {
      targetRevision?: number;
      fresh: boolean;
      expectedFiles?: Record<string, string>;
      priority: RemotePriority;
      captureVersions?: boolean;
      cacheTtlMs: number;
      domains: string[];
      aborted: boolean;
    },
  ): Flight {
    let flight = key ? this.flights.get(key) : undefined;
    // Joining must never give a new subscriber less than its requested budget.
    if (flight && (flight.settled || flight.request.deadlineUnixMs < deadline)) flight = undefined;
    if (flight) {
      for (const domain of options.domains) {
        if (!flight.domains.includes(domain)) flight.domains.push(domain);
      }
      return flight;
    }
    const request: RemoteOperationRequest = {
      requestId: crypto.randomUUID(), cancelToken: crypto.randomUUID(), targetId,
      targetRevision: options.targetRevision ?? null, kind,
      refresh: options.fresh,
      expectedFiles: kind === 'write' ? structuredClone(options.expectedFiles ?? {}) : undefined,
      priority: options.priority,
      // Shared work has a hard cap; each subscriber still enforces its own
      // deadline below and the last departed reader cancels the process.
      deadlineUnixMs: key ? Date.now() + 120_000 : deadline,
      ...(deadlineCeiling === undefined ? {} : { deadlineCeilingMs: deadlineCeiling }),
    };
    const created: Flight = {
      request,
      domains: [...options.domains],
      promise: Promise.resolve(),
      subscribers: 0,
      settled: false,
    };
    created.promise = options.aborted
      ? Promise.reject(remoteFailure('cancelled', request))
      : this.transport<T>(name, { ...args, operation: request });
    created.promise = created.promise.then(async value => {
      if (options.captureVersions) {
        const versions = await this.transport<Record<string, string>>('get_remote_write_snapshot', { requestId: request.requestId });
        if (versions && typeof versions === 'object' && !Array.isArray(versions)) created.versions = versions;
      }
      if (created.invalidated) throw remoteFailure('identity', request);
      if (key && created.subscribers > 0 && options.cacheTtlMs > 0) {
        this.remember(key, targetId, created.domains, value, created.versions ?? {});
      }
      created.outcome = { ok: true, value };
      return value;
    }).catch(error => {
      const previous = key ? this.cache.get(key) : undefined;
      if (previous && !created.invalidated) previous.stale = true;
      created.outcome = { ok: false, error };
      throw error;
    }).finally(() => {
      created.settled = true;
      if (key && this.flights.get(key) === created) this.flights.delete(key);
    });
    if (key && !options.aborted) this.flights.set(key, created);
    return created;
  }

  start<T>(name: string, args: Record<string, unknown>, targetId: string, kind: RemoteOperationKind, options: RemoteOperationOptions<T> = {}): RemoteOperationHandle<T> {
    // The 120-second clamp is the default; only an explicit request ceiling
    // (uploads: 600 seconds) raises it, bounded by the same maximum the
    // backend admission enforces.
    const ceiling = Math.min(Math.max(options.timeoutCeilingMs ?? 120_000, 1), 600_000);
    const timeout = Math.max(1, Math.min(options.timeoutMs ?? 40_000, ceiling));
    const deadline = Date.now() + timeout;
    const deadlineCeiling = options.timeoutCeilingMs === undefined ? undefined : ceiling;
    const ttl = options.cacheTtlMs ?? 30_000;
    const domains = options.domains ? [...new Set(options.domains)] : [];
    const key = kind === 'read' && options.shareKey ? JSON.stringify([targetId, options.targetRevision, name, options.shareKey, args]) : undefined;
    const cached = key && !options.fresh && !options.bypassCache && !options.signal?.aborted ? this.cache.get(key) : undefined;
    if (cached && Date.now() - cached.at < ttl) {
      const request: RemoteOperationRequest = {
        requestId: crypto.randomUUID(), cancelToken: crypto.randomUUID(), targetId,
        targetRevision: options.targetRevision ?? null, kind, priority: options.priority ?? 'interactive', deadlineUnixMs: deadline,
        ...(deadlineCeiling === undefined ? {} : { deadlineCeilingMs: deadlineCeiling }),
      };
      let cancel = () => {};
      const promise = new Promise<T>((resolve, reject) => {
        let done = false;
        cancel = () => { if (!done) { done = true; options.signal?.removeEventListener('abort', cancel); reject(remoteFailure('cancelled', request)); } };
        options.signal?.addEventListener('abort', cancel, { once: true });
        queueMicrotask(() => {
          if (done) return;
          done = true;
          options.signal?.removeEventListener('abort', cancel);
          options.onVersions?.({ ...cached.versions });
          options.onFreshness?.({ stale: cached.stale, revalidating: false, at: cached.at });
          resolve(structuredClone(cached.value) as T);
        });
      });
      return { requestId: request.requestId, promise, cancel };
    }
    if (cached && (options.swr || options.onRevalidated)) {
      const request: RemoteOperationRequest = {
        requestId: crypto.randomUUID(), cancelToken: crypto.randomUUID(), targetId,
        targetRevision: options.targetRevision ?? null, kind, priority: options.priority ?? 'interactive', deadlineUnixMs: deadline,
        ...(deadlineCeiling === undefined ? {} : { deadlineCeilingMs: deadlineCeiling }),
      };
      const revalidation = this.acquireFlight<T>(name, args, targetId, kind, key, deadline, deadlineCeiling, {
        targetRevision: options.targetRevision,
        fresh: true,
        priority: options.priority ?? 'background',
        captureVersions: options.captureVersions,
        cacheTtlMs: ttl,
        domains,
        aborted: false,
      });
      revalidation.subscribers++;
      let revalidationReleased = false;
      let revalidationDone = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let resolveImmediate!: (value: T) => void;
      let rejectImmediate!: (reason: unknown) => void;
      const promise = new Promise<T>((resolve, reject) => {
        resolveImmediate = resolve;
        rejectImmediate = reject;
      });
      const releaseRevalidation = (stopIfLast: boolean) => {
        if (revalidationReleased) return false;
        revalidationReleased = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        revalidation.subscribers--;
        if (stopIfLast && !revalidation.settled && revalidation.subscribers === 0) {
          if (key && this.flights.get(key) === revalidation) this.flights.delete(key);
          void this.transport('cancel_remote_operation', {
            requestId: revalidation.request.requestId, cancelToken: revalidation.request.cancelToken,
          }).catch(() => { /* Original request still returns its native outcome. */ });
        }
        return true;
      };
      const onAbort = () => {
        if (!settled) {
          settled = true;
          releaseRevalidation(true);
          rejectImmediate(remoteFailure('cancelled', request));
          return;
        }
        releaseRevalidation(true);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (!releaseRevalidation(true)) return;
        revalidationDone = true;
        if (revalidation.invalidated) {
          if (!settled) {
            settled = true;
            rejectImmediate(remoteFailure('identity', revalidation.request));
            return;
          }
          options.onFreshness?.({ stale: cached.stale, revalidating: false, at: cached.at });
          return;
        }
        const previous = key ? this.cache.get(key) : undefined;
        if (previous) previous.stale = true;
        const timeoutError = remoteFailure('timeout', revalidation.request);
        if (!settled) {
          settled = true;
          options.onVersions?.({ ...cached.versions });
          options.onFreshness?.({ stale: true, revalidating: false, at: previous?.at ?? cached.at });
          resolveImmediate(structuredClone(cached.value) as T);
          options.onRevalidateError?.(timeoutError);
          return;
        }
        options.onFreshness?.({ stale: true, revalidating: false, at: previous?.at ?? cached.at });
        options.onRevalidateError?.(timeoutError);
      }, Math.max(0, deadline - Date.now()));
      revalidation.promise.then(
        value => {
          if (!releaseRevalidation(false)) return;
          revalidationDone = true;
          const versions = { ...revalidation.versions };
          const cloned = structuredClone(value) as T;
          if (!settled) {
            settled = true;
            options.onVersions?.(versions);
            options.onFreshness?.({ stale: false, revalidating: false, at: Date.now() });
            resolveImmediate(cloned);
            return;
          }
          options.onVersions?.(versions);
          options.onFreshness?.({ stale: false, revalidating: false, at: Date.now() });
          options.onRevalidated?.(cloned, versions);
        },
        error => {
          if (!releaseRevalidation(false)) return;
          revalidationDone = true;
          if (revalidation.invalidated) {
            if (!settled) {
              settled = true;
              rejectImmediate(error);
              return;
            }
            options.onFreshness?.({ stale: cached.stale, revalidating: false, at: cached.at });
            return;
          }
          const previous = key ? this.cache.get(key) : undefined;
          if (previous) previous.stale = true;
          if (!settled) {
            settled = true;
            options.onVersions?.({ ...cached.versions });
            options.onFreshness?.({ stale: true, revalidating: false, at: previous?.at ?? cached.at });
            resolveImmediate(structuredClone(cached.value) as T);
            options.onRevalidateError?.(error);
            return;
          }
          options.onFreshness?.({ stale: true, revalidating: false, at: previous?.at ?? cached.at });
          options.onRevalidateError?.(error);
        },
      );
      queueMicrotask(() => {
        if (settled || revalidationDone || revalidation.outcome) return;
        if (revalidation.invalidated) {
          settled = true;
          releaseRevalidation(true);
          rejectImmediate(remoteFailure('identity', revalidation.request));
          return;
        }
        settled = true;
        options.onVersions?.({ ...cached.versions });
        options.onFreshness?.({ stale: cached.stale, revalidating: true, at: cached.at });
        resolveImmediate(structuredClone(cached.value) as T);
      });
      return { requestId: request.requestId, promise, cancel: onAbort };
    }
    const subscribed = this.acquireFlight<T>(name, args, targetId, kind, key, deadline, deadlineCeiling, {
      targetRevision: options.targetRevision,
      fresh: options.fresh ?? false,
      expectedFiles: options.expectedFiles,
      priority: options.priority ?? 'interactive',
      captureVersions: options.captureVersions,
      cacheTtlMs: ttl,
      domains,
      aborted: !!options.signal?.aborted,
    });
    subscribed.subscribers++;
    let cancel = () => {};
    const promise = new Promise<T>((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        if (done) return false;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        subscribed.subscribers--;
        return true;
      };
      const stopNative = () => {
        if (!subscribed.settled && subscribed.subscribers === 0) {
          if (key && this.flights.get(key) === subscribed) this.flights.delete(key);
          void this.transport('cancel_remote_operation', {
            requestId: subscribed.request.requestId, cancelToken: subscribed.request.cancelToken,
          }).catch(() => { /* Original request still returns its native outcome. */ });
        }
      };
      const stop = (stage: string) => {
        if (kind === 'write') {
          // Wait for the native result to distinguish queued cancellation from
          // a dispatched write with unknown outcome. Cancellation is not undo.
          if (!done) void this.transport('cancel_remote_operation', {
            requestId: subscribed.request.requestId, cancelToken: subscribed.request.cancelToken,
          }).catch(() => {});
          return;
        }
        if (release()) { stopNative(); reject(remoteFailure(stage, subscribed.request)); }
      };
      const abort = () => stop('cancelled');
      cancel = abort;
      options.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop('timeout'), Math.max(0, deadline - Date.now()));
      subscribed.promise.then(
        value => { if (release()) { options.onVersions?.({ ...subscribed.versions }); options.onFreshness?.({ stale: false, revalidating: false, at: Date.now() }); resolve(structuredClone(value) as T); } },
        error => { if (release()) {
          const previous = key ? this.cache.get(key) : undefined;
          options.onFreshness?.({ stale: true, revalidating: false, at: previous?.at ?? 0 });
          reject(error);
        } },
      );
      if (options.signal?.aborted) abort();
    });
    return { requestId: subscribed.request.requestId, promise, cancel };
  }
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformWithOxc } from 'vite';

const source = readFileSync(new URL('../../src/lib/remoteOperations.ts', import.meta.url), 'utf8');
const javascript = (await transformWithOxc(source, 'remoteOperations.ts')).code;
const { RemoteOperations, RemoteDraftVersions, remoteCacheDomain } = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`);

function fixture() {
  const calls = [];
  let finish, fail;
  const result = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  const operations = new RemoteOperations(async (name, args) => {
    calls.push({ name, args });
    if (name === 'cancel_remote_operation') return true;
    return result;
  });
  return { calls, operations, finish, fail };
}

// The deadline cases share the same transport/module as the operation tests.

test("RemoteOperations caching, freshness revalidation, IPC identity, and shared subscriber cancellation", async () => {
  // reading a refreshed native snapshot replaces browser data without forcing another SSH refresh
  await (async() => {
  const requests = [];
  const operations = new RemoteOperations(async (_name, args) => {
    requests.push(args.operation);
    return { text: requests.length === 1 ? 'before' : 'after' };
  });
  const options = { shareKey: 'detail' };
  assert.equal((await operations.start('detail', {}, 'host', 'read', options).promise).text, 'before');
  assert.equal((await operations.start('detail', {}, 'host', 'read', { ...options, bypassCache: true }).promise).text, 'after');
  assert.equal((await operations.start('detail', {}, 'host', 'read', options).promise).text, 'after');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].refresh, false);
  })();

  // freshness follows the full cached resource across subscriptions and recovers only after revalidation
  await (async() => {
  let fail = false;
  let calls = 0;
  const operations = new RemoteOperations(async () => { calls++; if (fail) throw new Error('denied'); return ['nonempty']; });
  const states = [];
  const options = { shareKey: 'resource', targetRevision: 1, onFreshness: value => states.push(value) };
  await operations.start('read', { query: 'bad' }, 'host', 'read', options).promise;
  fail = true;
  await assert.rejects(operations.start('read', { query: 'bad' }, 'host', 'read', { ...options, fresh: true }).promise);
  await operations.start('read', { query: 'bad' }, 'host', 'read', options).promise;
  assert.equal(calls, 2);
  assert.equal(states.at(-1).stale, true);
  assert.ok(states.at(-1).at > 0);
  fail = false;
  await operations.start('read', { query: 'good' }, 'host', 'read', options).promise;
  assert.equal(states.at(-1).stale, false);
  await operations.start('read', { query: 'bad' }, 'host', 'read', options).promise;
  assert.equal(states.at(-1).stale, true);
  await operations.start('read', { query: 'bad' }, 'host', 'read', { ...options, fresh: true }).promise;
  await operations.start('read', { query: 'bad' }, 'host', 'read', options).promise;
  assert.equal(states.at(-1).stale, false);
  assert.equal(calls, 4);
  })();

  // IPC carries immutable identity, revision, kind, priority, and a total deadline
  await (async() => {
  const f = fixture();
  const before = Date.now();
  const handle = f.operations.start('read', {}, 'host', 'read', { timeoutMs: 5000, targetRevision: 7, priority: 'background' });
  const request = f.calls[0].args.operation;
  assert.equal(request.targetId, 'host');
  assert.equal(request.targetRevision, 7);
  assert.equal(request.kind, 'read');
  assert.equal(request.priority, 'background');
  assert.ok(request.deadlineUnixMs >= before + 5000 && request.deadlineUnixMs <= Date.now() + 5000);
  assert.notEqual(request.cancelToken, request.requestId);
  f.finish('ok');
  assert.equal(await handle.promise, 'ok');
  })();

  // one shared subscriber cancels without cancelling the remaining native read
  await (async() => {
  const f = fixture();
  const a = f.operations.start('read', { scope: 'global' }, 'host', 'read', { timeoutMs: 5000, shareKey: 'resource', targetRevision: 7 });
  // A shorter subscriber budget fits inside the existing flight deadline.
  const b = f.operations.start('read', { scope: 'global' }, 'host', 'read', { timeoutMs: 4000, shareKey: 'resource', targetRevision: 7 });
  assert.equal(f.calls.length, 1);
  a.cancel();
  await assert.rejects(a.promise, { reason: 'cancelled', outcome: 'failed' });
  assert.equal(f.calls.length, 1);
  f.finish('remaining');
  assert.equal(await b.promise, 'remaining');
  })();

  // the final subscriber releases its native request, once, with its token
  await (async() => {
  const f = fixture();
  const controller = new AbortController();
  const handle = f.operations.start('read', {}, 'host', 'read', { signal: controller.signal });
  controller.abort();
  handle.cancel();
  await assert.rejects(handle.promise, { reason: 'cancelled' });
  assert.equal(f.calls.filter(c => c.name === 'cancel_remote_operation').length, 1);
  assert.equal(f.calls[1].args.cancelToken, f.calls[0].args.operation.cancelToken);
  f.finish('late');
  })();

  // cancel before starting performs no remote work and a read timeout cancels the native wait
  await (async() => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort();
  const abandoned = f.operations.start('read', {}, 'host', 'read', { signal: controller.signal });
  await assert.rejects(abandoned.promise, { reason: 'cancelled' });
  assert.equal(f.calls.filter(c => c.name === 'read').length, 0);
  const timed = f.operations.start('read', {}, 'host', 'read', { timeoutMs: 15 });
  await assert.rejects(timed.promise, { reason: 'timeout' });
  assert.equal(f.calls.filter(c => c.name === 'cancel_remote_operation').length, 2);
  f.finish('late');
  })();

  // sharing isolates revisions/scopes and a new read after cancellation starts new work
  await (async() => {
  const f = fixture();
  const handles = [
    f.operations.start('read', { scope: 'global' }, 'host', 'read', { shareKey: 'same', targetRevision: 1 }),
    f.operations.start('read', { scope: 'project' }, 'host', 'read', { shareKey: 'same', targetRevision: 1 }),
    f.operations.start('read', { scope: 'global' }, 'host', 'read', { shareKey: 'same', targetRevision: 2 }),
  ];
  assert.equal(f.calls.length, 3);
  handles[0].cancel();
  await assert.rejects(handles[0].promise);
  const next = f.operations.start('read', { scope: 'global' }, 'host', 'read', { shareKey: 'same', targetRevision: 1 });
  assert.equal(f.calls.filter(c => c.name === 'read').length, 4);
  f.finish('ok');
  await Promise.all([handles[1].promise, handles[2].promise, next.promise]);
  })();

  // writes never share or replay and cancellation waits for the native unknown outcome
  await (async() => {
  const f = fixture();
  const a = f.operations.start('write', {}, 'host', 'write', { shareKey: 'ignored' });
  const b = f.operations.start('write', {}, 'host', 'write', { shareKey: 'ignored' });
  a.cancel();
  assert.equal(f.calls.filter(c => c.name === 'write').length, 2);
  const unknown = { code: 'remote_error', remote: { reason: 'cancelled', outcome: 'unknown', action: 'verify' } };
  f.fail(unknown);
  await assert.rejects(a.promise, error => error === unknown);
  await assert.rejects(b.promise, error => error === unknown);
  })();

  // nonempty cold/hot reads avoid transport, clone editable values, and merge refreshes
  await (async() => {
  let calls = 0;
  let finish;
  const operations = new RemoteOperations(async () => {
    calls++;
    return calls === 1 ? { entries: [{ name: 'real-row' }] } : new Promise(resolve => { finish = resolve; });
  });
  const read = options => operations.start('resource', { toolId: 'fixture', scope: 'project', projectPath: '/one' }, 'host', 'read', { shareKey: 'resource', targetRevision: 7, ...options }).promise;
  const first = await read();
  first.entries[0].name = 'unsaved draft';
  assert.equal((await read()).entries[0].name, 'real-row');
  assert.equal(calls, 1, 'hot load must do zero additional remote work');
  const a = read({ fresh: true });
  const b = read({ fresh: true });
  assert.equal(calls, 2, 'concurrent refreshes must add exactly one transport request');
  finish({ entries: [{ name: 'external edit' }] });
  assert.deepEqual(await a, await b);
  assert.equal((await read()).entries[0].name, 'external edit');
  assert.equal(calls, 2);
  })();
});

test("RemoteOperations retries, timeouts, deduplication, and revision isolation", async () => {
  // invalidation rejects a late old result and cannot refill a replacement identity
  await (async() => {
  let finishOld;
  let calls = 0;
  const operations = new RemoteOperations(async () => ++calls === 1 ? new Promise(resolve => { finishOld = resolve; }) : ['new-host-history']);
  const read = revision => operations.start('history', {}, 'same-id', 'read', { shareKey: 'history', targetRevision: revision }).promise;
  const old = read(1);
  const rejected = assert.rejects(old, { reason: 'identity' });
  operations.invalidate('same-id');
  assert.deepEqual(await read(2), ['new-host-history']);
  finishOld(['old-host-history']);
  await rejected;
  assert.deepEqual(await read(2), ['new-host-history']);
  assert.equal(calls, 2);
  })();

  // a failed refresh preserves no successful replacement and another host remains independently warm
  await (async() => {
  const calls = [];
  const operations = new RemoteOperations(async (name, args) => {
    calls.push(args.operation.targetId);
    if (args.operation.targetId === 'slow') throw new Error('offline');
    return [{ name }];
  });
  const read = host => operations.start('read', {}, host, 'read', { shareKey: 'rows' }).promise;
  await read('fast');
  await assert.rejects(read('slow'), /offline/);
  operations.invalidate('slow');
  assert.equal((await read('fast')).length, 1);
  await assert.rejects(read('slow'), /offline/);
  assert.deepEqual(calls, ['fast', 'slow', 'slow']);
  })();

  // settled cache is bounded and isolates tools, scopes, projects, and revisions
  await (async() => {
  let calls = 0;
  const operations = new RemoteOperations(async (_name, args) => { calls++; return [args]; });
  const read = (project, revision = 1, scope = 'project', toolId = 'one') => operations.start('store', { project, scope, toolId }, 'host', 'read', { shareKey: 'store', targetRevision: revision }).promise;
  await read('/first');
  await read('/first', 2);
  await read('/first', 1, 'global');
  await read('/first', 1, 'project', 'two');
  assert.equal(calls, 4);
  for (let i = 0; i < 100; i++) await read(`/project-${i}`);
  await read('/first');
  assert.equal(calls, 105, 'oldest entries must be evicted instead of growing without bound');
  })();

  // expired reads revalidate and a cancelled final subscriber never populates the settled cache
  await (async() => {
  const f = fixture();
  const first = f.operations.start('read', {}, 'host', 'read', { shareKey: 'rows', cacheTtlMs: 1 });
  first.cancel();
  await assert.rejects(first.promise, { reason: 'cancelled' });
  f.finish(['late']);
  await new Promise(resolve => setTimeout(resolve, 3));
  await f.operations.start('read', {}, 'host', 'read', { shareKey: 'rows', cacheTtlMs: 1 }).promise;
  await new Promise(resolve => setTimeout(resolve, 3));
  await f.operations.start('read', {}, 'host', 'read', { shareKey: 'rows', cacheTtlMs: 1 }).promise;
  assert.equal(f.calls.filter(call => call.name === 'read').length, 3);
  })();

  // an edited draft keeps its observed versions while inventory and another editor refresh
  (() => {
  const draft = new RemoteDraftVersions();
  const other = new RemoteDraftVersions();
  draft.observe({ '/config': 'old', '/store': 'old-store' });
  draft.bind('editor:one');
  other.observe({ '/config': 'external', '/store': 'new-store' });
  draft.observe({ '/config': 'external', '/store': 'new-store' });
  assert.deepEqual(draft.expected(), { '/config': 'old', '/store': 'old-store' });
  assert.equal(other.expected()['/config'], 'external');
  // An explicit close/reload/reopen creates a new draft with the new versions.
  draft.bind(null);
  draft.bind('editor:two');
  assert.deepEqual(draft.expected(), { '/config': 'external', '/store': 'new-store' });
  draft.committed({ '/config': 'confirmed' });
  assert.deepEqual(draft.expected(), { '/config': 'confirmed', '/store': 'new-store' });
  })();

  // action pre-save reads cannot silently rebase a failed submission
  (() => {
  const draft = new RemoteDraftVersions();
  draft.observe({ '/config': 'old' });
  draft.beginAction();
  draft.bind(null); // a busy-state React render must not thaw the action
  draft.observe({ '/config': 'external' });
  draft.beginAction();
  assert.equal(draft.expected()['/config'], 'old');
  draft.rebaseAction(); // explicit inventory reload before a new action
  draft.beginAction();
  assert.equal(draft.expected()['/config'], 'external');
  })();

  // shared and cached reads preserve corresponding version snapshots without subscriber mutation
  await (async() => {
  let calls = 0;
  const snapshots = new Map();
  const operations = new RemoteOperations(async (name, args) => {
    if (name === 'get_remote_write_snapshot') return snapshots.get(args.requestId);
    calls++;
    snapshots.set(args.operation.requestId, { '/config': 'observed' });
    return { value: 'original' };
  });
  const options = { targetRevision: 1, shareKey: 'resource', captureVersions: true };
  const first = [];
  await operations.start('read', {}, 'host', 'read', { ...options, onVersions: value => { first.push({ ...value }); value['/config'] = 'mutated'; } }).promise;
  const second = [];
  await operations.start('read', {}, 'host', 'read', { ...options, onVersions: value => second.push(value) }).promise;
  assert.equal(calls, 1);
  assert.deepEqual(first, [{ '/config': 'observed' }]);
  assert.deepEqual(second, [{ '/config': 'observed' }]);
  })();

  // writes freeze expected versions and publish only confirmed commit versions
  await (async() => {
  const expectedFiles = { '/config': 'before' };
  const observed = [];
  let request;
  let finish;
  const operations = new RemoteOperations(async (name, args) => {
    if (name === 'get_remote_write_snapshot') return { '/config': 'after' };
    request = args.operation;
    await new Promise(resolve => { finish = resolve; });
    return null;
  });
  const handle = operations.start('save', {}, 'host', 'write', { expectedFiles, captureVersions: true, onVersions: value => observed.push(value) });
  expectedFiles['/config'] = 'external';
  assert.deepEqual(request.expectedFiles, { '/config': 'before' });
  assert.deepEqual(observed, []);
  finish(); await handle.promise;
  assert.deepEqual(observed, [{ '/config': 'after' }]);
  })();

  // operation deadlines preserve short budgets and enforce default and upload ceilings
  await (async() => {
  for (const [timeoutMs, timeoutCeilingMs, expected, ceiling] of [
    [600_000, 600_000, 600_000, 600_000],
    [600_000, undefined, 120_000, undefined],
    [900_000, 900_000, 600_000, 600_000],
    [5_000, undefined, 5_000, undefined],
  ]) {
    let request;
    const operations = new RemoteOperations(async (_name, args) => { request = args.operation; return 'ok'; });
    const before = Date.now();
    const handle = operations.start('upload_session_files', {}, 'host', 'write', { timeoutMs, timeoutCeilingMs });
    assert.equal(await handle.promise, 'ok');
    assert.equal(request.deadlineCeilingMs, ceiling);
    assert.ok(request.deadlineUnixMs >= before + expected && request.deadlineUnixMs <= Date.now() + expected);
  }
  })();
});

test("RemoteOperations draft versions, cache domains, and cancellation edge cases", async () => {
  // the upload wrappers in native.ts request the dedicated 600-second budget
  (() => {
  const native = readFileSync(new URL('../../src/lib/native.ts', import.meta.url), 'utf8');
  const wrappers = native.match(/remoteCommand<string\[\]>\('upload_session_files'[\s\S]{0,240}/g) ?? [];
  assert.ok(wrappers.length >= 2, 'both upload wrappers found');
  for (const wrapper of wrappers) {
    assert.match(wrapper, /timeoutMs: 600_000/, 'the request deadline is 600 seconds');
    assert.match(wrapper, /timeoutCeilingMs: 600_000/, 'the explicit ceiling lifts the 120-second clamp');
  }
  })();

  // domain invalidation evicts only matching domains and in-flight reads on the target host
  await (async() => {
  let calls = 0;
  let releaseDirs;
  let releaseHistory;
  const operations = new RemoteOperations(async (name, args) => {
    calls++;
    if (name === 'slow_dirs') return new Promise(resolve => { releaseDirs = resolve; });
    if (name === 'slow_history') return new Promise(resolve => { releaseHistory = resolve; });
    return { name, args, call: calls };
  });

  const dirs = await operations.start('dirs', {}, 'host-a', 'read', {
    shareKey: 'dirs', targetRevision: 1, domains: [remoteCacheDomain.directories],
  }).promise;
  const codex = await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 1, domains: [remoteCacheDomain.toolStore('codex')],
  }).promise;
  const claude = await operations.start('store', { toolId: 'claude' }, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 1, domains: [remoteCacheDomain.toolStore('claude')],
  }).promise;
  const multiMcp = await operations.start('mcp', { toolIds: ['codex', 'claude'] }, 'host-a', 'read', {
    shareKey: 'mcp', targetRevision: 1,
    domains: [remoteCacheDomain.resources('codex', 'mcp'), remoteCacheDomain.resources('claude', 'mcp')],
  }).promise;
  const hostBCodex = await operations.start('store', { toolId: 'codex' }, 'host-b', 'read', {
    shareKey: 'store', targetRevision: 1, domains: [remoteCacheDomain.toolStore('codex')],
  }).promise;
  assert.equal(calls, 5);

  // Invalidate only codex tool store on host-a.
  operations.invalidateDomain('host-a', remoteCacheDomain.toolStore('codex'));
  assert.notEqual((await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 1, domains: [remoteCacheDomain.toolStore('codex')],
  }).promise).call, codex.call);
  // Unrelated domains on host-a and same domain on host-b stay warm.
  assert.equal((await operations.start('dirs', {}, 'host-a', 'read', {
    shareKey: 'dirs', targetRevision: 1, domains: [remoteCacheDomain.directories],
  }).promise).call, dirs.call);
  assert.equal((await operations.start('store', { toolId: 'claude' }, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 1, domains: [remoteCacheDomain.toolStore('claude')],
  }).promise).call, claude.call);
  assert.equal((await operations.start('store', { toolId: 'codex' }, 'host-b', 'read', {
    shareKey: 'store', targetRevision: 1, domains: [remoteCacheDomain.toolStore('codex')],
  }).promise).call, hostBCodex.call);
  assert.equal(calls, 6);

  // Multi-domain read is evicted when one of its member domains is invalidated.
  operations.invalidateDomains('host-a', [remoteCacheDomain.resources('codex', 'mcp')]);
  assert.notEqual((await operations.start('mcp', { toolIds: ['codex', 'claude'] }, 'host-a', 'read', {
    shareKey: 'mcp', targetRevision: 1,
    domains: [remoteCacheDomain.resources('codex', 'mcp'), remoteCacheDomain.resources('claude', 'mcp')],
  }).promise).call, multiMcp.call);
  assert.equal(calls, 7);

  // In-flight invalidation only rejects flights matching the invalidated domain.
  const inflightDirs = operations.start('slow_dirs', {}, 'host-a', 'read', {
    shareKey: 'slow_dirs', targetRevision: 1, domains: [remoteCacheDomain.directories],
  }).promise;
  const inflightHistory = operations.start('slow_history', {}, 'host-a', 'read', {
    shareKey: 'slow_history', targetRevision: 1, domains: [remoteCacheDomain.history],
  }).promise;
  const dirsRejected = assert.rejects(inflightDirs, { reason: 'identity' });
  operations.invalidateDomain('host-a', remoteCacheDomain.directories);
  releaseDirs({ stale: true });
  releaseHistory({ fresh: true });
  await dirsRejected;
  assert.deepEqual(await inflightHistory, { fresh: true });
  })();

  // SWR returns expired same-host snapshot immediately and revalidates in background with fresh CAS versions
  await (async() => {
  let calls = 0;
  let releaseRefresh;
  const snapshots = new Map();
  const operations = new RemoteOperations(async (name, args) => {
    if (name === 'get_remote_write_snapshot') return snapshots.get(args.requestId);
    calls++;
    if (calls === 1) {
      snapshots.set(args.operation.requestId, { '/config': 'v1' });
      return { value: 'v1' };
    }
    return new Promise(resolve => {
      releaseRefresh = () => {
        snapshots.set(args.operation.requestId, { '/config': 'v2' });
        resolve({ value: 'v2' });
      };
    });
  });

  const base = {
    shareKey: 'store',
    targetRevision: 1,
    cacheTtlMs: 2,
    captureVersions: true,
    domains: [remoteCacheDomain.toolStore('codex')],
  };
  const first = await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', base).promise;
  assert.deepEqual(first, { value: 'v1' });
  await new Promise(resolve => setTimeout(resolve, 6));

  const freshnessA = [];
  const versionsA = [];
  const revalidatedA = [];
  const revalidatedB = [];
  const swrA = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    ...base,
    swr: true,
    onFreshness: state => freshnessA.push(state),
    onVersions: versions => versionsA.push(versions),
    onRevalidated: (value, versions) => revalidatedA.push({ value, versions }),
  });
  const swrB = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    ...base,
    swr: true,
    onRevalidated: (value, versions) => revalidatedB.push({ value, versions }),
  });

  // Both callers get the expired snapshot immediately and share one background refresh.
  assert.deepEqual(await swrA.promise, { value: 'v1' });
  assert.deepEqual(await swrB.promise, { value: 'v1' });
  assert.equal(calls, 2, 'concurrent SWR readers must share one background revalidation');
  assert.equal(freshnessA[0].stale, false);
  assert.equal(freshnessA[0].revalidating, true);
  assert.ok(freshnessA[0].at > 0);
  assert.deepEqual(versionsA[0], { '/config': 'v1' });

  releaseRefresh();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(revalidatedA, [{ value: { value: 'v2' }, versions: { '/config': 'v2' } }]);
  assert.deepEqual(revalidatedB, [{ value: { value: 'v2' }, versions: { '/config': 'v2' } }]);
  assert.equal(freshnessA.at(-1).stale, false);
  assert.equal(freshnessA.at(-1).revalidating, false);
  assert.deepEqual(versionsA.at(-1), { '/config': 'v2' });
  })();

  // SWR isolates hosts/revisions, aborts cleanly, ignores invalidated refreshes, and marks stale on error
  await (async() => {
  let calls = 0;
  let holdNext = false;
  let release;
  let rejectRefresh;
  const operations = new RemoteOperations(async (name, args) => {
    if (name === 'cancel_remote_operation') return true;
    calls++;
    if (holdNext) {
      holdNext = false;
      return new Promise((resolve, reject) => { release = resolve; rejectRefresh = reject; });
    }
    return { host: args.operation.targetId, rev: args.operation.targetRevision, v: calls };
  });

  await operations.start('store', {}, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 1, cacheTtlMs: 2, domains: [remoteCacheDomain.toolStore('codex')],
  }).promise;
  await new Promise(resolve => setTimeout(resolve, 6));

  // Different host and different revision must NOT receive host-a:rev1 snapshot.
  const otherHost = await operations.start('store', {}, 'host-b', 'read', {
    shareKey: 'store', targetRevision: 1, cacheTtlMs: 2, swr: true,
  }).promise;
  assert.equal(otherHost.host, 'host-b');
  const newerRevision = await operations.start('store', {}, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 2, cacheTtlMs: 2, swr: true,
  }).promise;
  assert.equal(newerRevision.rev, 2);

  // SWR background failure marks stale without throwing to the already-resolved caller.
  holdNext = true;
  const states = [];
  const errors = [];
  const swr = operations.start('store', {}, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 1, cacheTtlMs: 2, swr: true,
    domains: [remoteCacheDomain.toolStore('codex')],
    onFreshness: state => states.push(state),
    onRevalidateError: err => errors.push(err),
  });
  assert.equal((await swr.promise).v, 1);
  rejectRefresh(new Error('offline'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(errors.length, 1);
  assert.equal(states.at(-1).stale, true);
  assert.equal(states.at(-1).revalidating, false);

  // Aborting after immediate snapshot cancels background refresh and suppresses callbacks.
  holdNext = true;
  const controller = new AbortController();
  const lateCallbacks = [];
  const abortedSwr = operations.start('store', {}, 'host-a', 'read', {
    shareKey: 'store', targetRevision: 1, cacheTtlMs: 2, swr: true,
    signal: controller.signal,
    domains: [remoteCacheDomain.toolStore('codex')],
    onRevalidated: value => lateCallbacks.push(value),
  });
  await abortedSwr.promise;
  controller.abort();
  release({ host: 'host-a', rev: 1, v: 99 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(lateCallbacks, []);
  })();

  // SWR timeout marks cache stale, clears revalidating, cancels native work, and reports timeout error
  await (async() => {
  const cancels = [];
  let releaseRefresh;
  let calls = 0;
  const operations = new RemoteOperations(async (name, args) => {
    if (name === 'cancel_remote_operation') {
      cancels.push(args);
      return true;
    }
    calls++;
    if (calls === 1) return { value: 'v1' };
    return new Promise(resolve => { releaseRefresh = resolve; });
  });

  const base = {
    shareKey: 'store',
    targetRevision: 1,
    cacheTtlMs: 2,
    domains: [remoteCacheDomain.toolStore('codex')],
  };
  await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', base).promise;
  await new Promise(resolve => setTimeout(resolve, 6));

  const freshness = [];
  const errors = [];
  const swr = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    ...base,
    swr: true,
    timeoutMs: 15,
    onFreshness: state => freshness.push(state),
    onRevalidateError: error => errors.push(error),
  });

  assert.deepEqual(await swr.promise, { value: 'v1' });
  assert.equal(freshness[0].stale, false);
  assert.equal(freshness[0].revalidating, true);

  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(cancels.length, 1, 'timed-out background flight must cancel native request');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, 'timeout');
  assert.equal(errors[0].code, 'remote_timeout');
  assert.equal(freshness.at(-1).stale, true);
  assert.equal(freshness.at(-1).revalidating, false);
  assert.ok(freshness.at(-1).at > 0);

  // Subsequent non-SWR warm-style read (with large TTL) observes the cache entry marked stale.
  const nextFreshness = [];
  await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    ...base,
    cacheTtlMs: 60_000,
    onFreshness: state => nextFreshness.push(state),
  }).promise;
  assert.equal(nextFreshness[0].stale, true);
  assert.equal(nextFreshness[0].revalidating, false);

  releaseRefresh?.({ value: 'late' });
  })();

  // SWR domain invalidation resets revalidating without emitting a revalidate error
  await (async() => {
  let releaseRefresh;
  let calls = 0;
  const operations = new RemoteOperations(async () => {
    calls++;
    if (calls === 1) return { value: 'v1' };
    return new Promise(resolve => { releaseRefresh = resolve; });
  });

  const base = {
    shareKey: 'store',
    targetRevision: 1,
    cacheTtlMs: 2,
    domains: [remoteCacheDomain.toolStore('codex')],
  };
  await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', base).promise;
  await new Promise(resolve => setTimeout(resolve, 6));

  const freshness = [];
  const errors = [];
  const swr = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    ...base,
    swr: true,
    onFreshness: state => freshness.push(state),
    onRevalidateError: error => errors.push(error),
  });
  await swr.promise;
  assert.equal(freshness.at(-1).revalidating, true);

  operations.invalidateDomain('host-a', remoteCacheDomain.toolStore('codex'));
  releaseRefresh({ value: 'v2' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(errors.length, 0);
  assert.equal(freshness.at(-1).revalidating, false);
  })();

  // SWR joining a settling flight never overwrites fresh data, CAS versions, or freshness with stale cache
  await (async() => {
  // 1) Joining a flight whose transport promise resolves right before SWR starts:
  //    must resolve directly with fresh data and never regress to stale snapshot / revalidating=true.
  {
    let calls = 0;
    let finishFlight;
    const operations = new RemoteOperations(() => {
      calls++;
      if (calls === 1) return Promise.resolve({ value: 'v1' });
      return new Promise(resolve => { finishFlight = () => resolve({ value: 'v2' }); });
    });
    const base = { shareKey: 'store', targetRevision: 1, cacheTtlMs: 2, domains: [remoteCacheDomain.toolStore('codex')] };
    await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', base).promise;
    await new Promise(resolve => setTimeout(resolve, 6));

    const leader = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', { ...base, fresh: true });
    finishFlight();

    const freshness = [];
    const revalidated = [];
    const swr = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
      ...base,
      swr: true,
      onFreshness: state => freshness.push(state),
      onRevalidated: value => revalidated.push(value),
    });

    const [leaderValue, swrValue] = await Promise.all([leader.promise, swr.promise]);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(calls, 2, 'SWR must join the settling flight instead of starting a third transport call');
    assert.deepEqual(leaderValue, { value: 'v2' });
    assert.deepEqual(swrValue, { value: 'v2' });
    assert.equal(freshness.at(-1).stale, false);
    assert.equal(freshness.at(-1).revalidating, false);
    assert.equal(freshness.some(state => state.revalidating), false, 'fresh settlement must not revert to revalidating');
    assert.deepEqual(revalidated, []);
  }

  // 2) Joining a captureVersions flight right as its snapshot fetch settles (cache is still expired v1):
  //    must enter the SWR branch, join the settling flight, and deliver fresh v2 + CAS versions without regressing to v1.
  {
    let calls = 0;
    let snapshotCalls = 0;
    let finishFlight;
    let finishSnapshot;
    const operations = new RemoteOperations((name) => {
      if (name === 'get_remote_write_snapshot') {
        snapshotCalls++;
        if (snapshotCalls === 1) return Promise.resolve({ '/config': 'v1' });
        return new Promise(resolve => { finishSnapshot = () => resolve({ '/config': 'v2' }); });
      }
      calls++;
      if (calls === 1) return Promise.resolve({ value: 'v1' });
      return new Promise(resolve => { finishFlight = () => resolve({ value: 'v2' }); });
    });

    const base = {
      shareKey: 'store',
      targetRevision: 1,
      cacheTtlMs: 2,
      captureVersions: true,
      domains: [remoteCacheDomain.toolStore('codex')],
    };
    await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', base).promise;
    await new Promise(resolve => setTimeout(resolve, 6));

    const leader = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', { ...base, fresh: true });
    finishFlight();
    // Wait until leader pauses on get_remote_write_snapshot (cache still holds expired v1).
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(snapshotCalls, 2);

    // Resolve the snapshot fetch in the same turn right before SWR joins the settling flight.
    finishSnapshot();

    let rendered = null;
    const freshness = [];
    const versions = [];
    const revalidated = [];
    const swr = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
      ...base,
      swr: true,
      onFreshness: state => freshness.push(state),
      onVersions: v => versions.push(v),
      onRevalidated: (value, v) => { rendered = value; revalidated.push({ value, versions: v }); },
    });

    const initial = await swr.promise;
    rendered = initial;
    await leader.promise;
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.equal(calls, 2, 'SWR must join the settling captureVersions flight');
    assert.equal(snapshotCalls, 2);
    assert.deepEqual(rendered, { value: 'v2' });
    assert.deepEqual(versions, [{ '/config': 'v2' }]);
    assert.equal(freshness.at(-1).stale, false);
    assert.equal(freshness.at(-1).revalidating, false);
    assert.equal(freshness.some(state => state.revalidating), false, 'stale microtask must not revert freshness to revalidating=true');
    assert.deepEqual(revalidated, []);
  }
  })();

  // SWR joining an immediately-failing flight delivers cached snapshot with stale=true and revalidating=false
  await (async() => {
  let calls = 0;
  let failFlight;
  const operations = new RemoteOperations(async () => {
    calls++;
    if (calls === 1) return { value: 'v1' };
    return new Promise((_, reject) => { failFlight = reject; });
  });

  const base = {
    shareKey: 'store',
    targetRevision: 1,
    cacheTtlMs: 2,
    domains: [remoteCacheDomain.toolStore('codex')],
  };
  await operations.start('store', { toolId: 'codex' }, 'host-a', 'read', base).promise;
  await new Promise(resolve => setTimeout(resolve, 6));

  const leader = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', { ...base, fresh: true });
  const leaderRejected = assert.rejects(leader.promise, /boom/);
  failFlight(new Error('boom'));

  const freshness = [];
  const errors = [];
  const swr = operations.start('store', { toolId: 'codex' }, 'host-a', 'read', {
    ...base,
    swr: true,
    onFreshness: state => freshness.push(state),
    onRevalidateError: error => errors.push(error),
  });

  const swrValue = await swr.promise;
  await leaderRejected;
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.deepEqual(swrValue, { value: 'v1' });
  assert.equal(errors.length, 1);
  assert.equal(freshness.at(-1).stale, true);
  assert.equal(freshness.at(-1).revalidating, false);
  })();
});

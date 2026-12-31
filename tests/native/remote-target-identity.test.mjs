import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformWithOxc } from 'vite';
import { feedbackUrl, programErrorUrl } from './helpers/feedback-module.mjs';

const transpilePath = async rel => (await transformWithOxc(readFileSync(new URL(rel, import.meta.url), 'utf8'), rel)).code;
const transpile = name => transpilePath(`../../src/lib/${name}.ts`);
const moduleUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;

async function loadNative() {
  const [nativeCode, remoteOpsCode, remotePathCode, secretCommandsCode] = await Promise.all([
    transpile('native'),
    transpile('remoteOperations'),
    transpilePath('../../src/features/remote/remotePath.ts'),
    transpile('secretCommands'),
  ]);
  const feedback = await feedbackUrl();
  const code = nativeCode.replace(/^import .+;$/gm, line => {
    if (line.includes('./remoteOperations')) return `const { RemoteOperations, remoteCacheDomain } = await import('${moduleUrl(remoteOpsCode)}');`;
    if (line.includes('../features/remote/remotePath')) return `const { detectRemotePathStyle, isAbsoluteRemotePath, isAnchoredRemotePath, isWindowsAbsolutePath, isWindowsDriveLike, normalizeRemotePath, parseRemoteOs, sameRemotePath } = await import('${moduleUrl(remotePathCode)}');`;
    if (line.includes('./feedback')) return `const { errorMessage, PROGRAM_ERROR_CODE } = await import('${feedback}');`;
    if (line.includes('./programError')) return `const { isProgramError, reportProgramError } = await import('${programErrorUrl}');`;
    if (line.includes('./orderedCommands')) return `const { afterPending, inOrder } = await import('${new URL('../../src/lib/orderedCommands.ts', import.meta.url)}');`;
    if (line.includes('./secretCommands')) return `const { prepareLocalSecretPrompt } = await import('${moduleUrl(secretCommandsCode)}');`;
    if (line.includes('@tauri-apps/api/core')) return 'const invoke = (...args) => globalThis.__targetIdentityInvoke(...args); const isTauri = () => true;';
    if (line.includes('./onboarding')) return 'const markOnboardingLaunched = () => {};';
    if (line.includes('../i18n')) return "const i18n = { language: 'zh', t: key => key }; const bindLanguagePersist = () => {};";
    if (line.includes('remote/writeReceipts')) return "const getWriteReceipts = () => globalThis.__writeReceipts ?? []; const getWriteFaults = () => globalThis.__writeFaults ?? []; const rememberWriteReceipt = () => {}; const unresolvedWrite = item => !['committed', 'rolled_back', 'prepare_failed', 'conflict_before_commit'].includes(item.outcome); const rememberWriteFault = (targetId, targetRevision) => globalThis.__writeFaults.push({ targetId, targetRevision }); const requestWriteRecovery = targetId => globalThis.window.dispatchEvent(new CustomEvent('cliora:remote-write-recovery', { detail: { targetId } }));";
    throw new Error(`Unexpected runtime dependency: ${line}`);
  });
  return import(moduleUrl(code));
}

test("remote secret forwarding, ordered settings IPC, and host-scoped history resume", async () => {
  // remote session launch forwards the literal reference without querying local secret metadata
  await (async() => {
  const initialPrompt = 'Use {{cliora-secret:00000000-0000-4000-a000-000000000001}}';
  const calls = [];
  globalThis.__targetIdentityInvoke = async (name, args) => {
    calls.push(name);
    if (name === 'list_remote_projects') return [{ id: 'fixture', targetId: 'remote-secret-fixture' }];
    assert.equal(name, 'launch_cli');
    assert.equal(args.request.initialPrompt, initialPrompt);
    return {};
  };
  try {
    const { native } = await loadNative();
    await native.launchCli({ toolId: 'codex', projectId: 'remote:fixture', initialPrompt });
    assert.deepEqual(calls, ['list_remote_projects', 'launch_cli']);
  } finally { delete globalThis.__targetIdentityInvoke; }
  })();

  // quick setting changes reach the native side one after another, so the last one stays
  await (async() => {
  const calls = [];
  let saved = { theme: 'system', language: 'zh' };
  // The native side answers on a thread pool: the first call takes longest.
  globalThis.__targetIdentityInvoke = async (name, args) => {
    calls.push(`${name} starts`);
    await new Promise(resolve => setTimeout(resolve, calls.length === 1 ? 25 : 1));
    if (name === 'set_theme') saved = { ...saved, theme: args.theme };
    if (name === 'set_language') saved = { ...saved, language: args.language };
    calls.push(`${name} ends`);
    return { preferences: saved };
  };
  try {
    const { native } = await loadNative();
    const answers = await Promise.all([native.setTheme('dark'), native.setTheme('light'), native.setLanguage('en'), native.getBootstrap()]);
    assert.deepEqual(answers.map(item => item.preferences), [
      { theme: 'dark', language: 'zh' }, { theme: 'light', language: 'zh' }, { theme: 'light', language: 'en' }, { theme: 'light', language: 'en' },
    ]);
    assert.deepEqual(calls, ['set_theme', 'set_theme', 'set_language', 'get_bootstrap'].flatMap(name => [`${name} starts`, `${name} ends`]));
  } finally { delete globalThis.__targetIdentityInvoke; }
  })();

  // a remote history resume and its command preview stay on the record host and never touch the local index
  await (async() => {
  const calls = [];
  globalThis.__targetIdentityInvoke = async (name, args) => { calls.push({ name, args }); return { status: 'session_started', sessionId: 'remote-session-1' }; };
  try {
    const { native } = await loadNative();
    const id = 'remote-native:host-a:codex:01992e52';
    const result = await native.resumeRemoteHistorySession('host-a', id, 'normal');
    assert.equal(result.sessionId, 'remote-session-1');
    assert.deepEqual(calls.filter(call => call.name === 'resume_remote_history_session').map(call => [call.args.targetId, call.args.id, call.args.mode]), [['host-a', id, 'normal']]);
    await native.copyRemoteHistoryResumeCommand('host-a', id, 'yolo');
    assert.deepEqual(calls.filter(call => call.name === 'copy_remote_history_resume_command').map(call => [call.args.targetId, call.args.id, call.args.mode]), [['host-a', id, 'yolo']]);
    // A remote record never falls through to the local resume commands.
    assert.deepEqual(calls.filter(call => ['resume_history_session', 'copy_history_resume_command', 'list_remote_projects'].includes(call.name)), []);
  } finally { delete globalThis.__targetIdentityInvoke; }
  })();

  // native error normalization supplies nonblank detail without losing remote advice or original messages
  await (async() => {
  const action = 'Check the remote directory permissions';
  const remote = { code: 'remote_remote_command', stage: 'remote_command', reason: 'remote_command', message: '', action, outcome: 'failed', retryable: false, exitCode: 46 };
  const originalInvoke = globalThis.__targetIdentityInvoke;
  const { native } = await loadNative();
  try {
    for (const [index, error, message] of [
      [0, { code: 'remote_error', message: '', remote }, 'common.nativeError.operationFailed'],
      [1, { code: 'remote_error', message: ' \n ', remote: { ...remote, message: 'Nested diagnostic' } }, 'Nested diagnostic'],
      [2, { code: 'remote_error', message: ' Original diagnostic \n', remote: { ...remote, message: 'Nested diagnostic' } }, ' Original diagnostic \n'],
      [3, { code: 'remote_error', message: '\t', remote: { ...remote, message: ' \n ' } }, 'common.nativeError.operationFailed'],
    ]) {
      globalThis.__targetIdentityInvoke = async () => { throw error; };
      await assert.rejects(native.getRemoteResourceStore(`error-normalization-${index}`, 'codex', 'skills'), actual => {
        assert.equal(actual.message, message);
        assert.equal(actual.code, 'remote_error');
        assert.equal(actual.action, action);
        assert.equal(actual.remote, error.remote);
        return true;
      });
    }
    globalThis.__targetIdentityInvoke = async () => { throw ' \n '; };
    await assert.rejects(native.getRemoteResourceStore('empty-string-error', 'codex', 'skills'), { message: 'common.nativeError.operationFailed' });
  } finally { globalThis.__targetIdentityInvoke = originalInvoke; }
  })();

  // a local unresolved write exposes recovery with the original receipt and makes no native submission
  await (async() => {
  const receipt = { id: 'receipt', targetId: 'local-blocked', targetRevision: 7, outcome: 'recovering', items: [] };
  const calls = [];
  const events = [];
  const oldWindow = globalThis.window;
  globalThis.window = new EventTarget();
  globalThis.window.addEventListener('cliora:remote-write', event => events.push(event.detail));
  globalThis.__writeReceipts = [receipt];
  globalThis.__targetIdentityInvoke = async name => { calls.push(name); return null; };
  try {
    const { native } = await loadNative();
    await assert.rejects(native.saveRemoteLibraryItem(receipt.targetId, { title: 'draft' }), error => error.remote.receipt === receipt);
    assert.deepEqual(calls, []);
    assert.equal(events.length, 1);
    assert.equal(events[0].targetId, receipt.targetId);
    assert.equal(events[0].error.remote.receipt.targetRevision, 7);
  } finally {
    globalThis.window = oldWindow; delete globalThis.__writeReceipts; delete globalThis.__targetIdentityInvoke;
  }
  })();

  // a receipt-less transaction failure preserves its captured host revision for fault-only discovery
  await (async() => {
  const calls = [];
  const events = [];
  const oldWindow = globalThis.window;
  globalThis.window = new EventTarget();
  globalThis.window.addEventListener('cliora:remote-write', event => events.push(event.detail));
  globalThis.__writeFaults = [];
  globalThis.__targetIdentityInvoke = async name => { calls.push(name); throw { message: 'durable journal guard', remote: { outcome: 'failed' } }; };
  try {
    const { native } = await loadNative();
    await assert.rejects(native.saveRemoteLibraryItem('remote-blocked', { title: 'draft' }, { targetRevision: 3 }));
    assert.deepEqual(calls, ['save_remote_library_item']);
    assert.deepEqual(globalThis.__writeFaults, [{ targetId: 'remote-blocked', targetRevision: 3 }]);
    assert.equal(events[0].targetId, 'remote-blocked');
    const recovery = [];
    globalThis.window.addEventListener('cliora:remote-write-recovery', event => recovery.push(event.detail));
    await assert.rejects(native.saveRemoteLibraryItem('remote-blocked', { title: 'retain draft' }, { targetRevision: 4 }));
    assert.deepEqual(calls, ['save_remote_library_item'], 'pending discovery also blocks blind replay');
    assert.deepEqual(recovery, [{ targetId: 'remote-blocked' }]);
    assert.equal(globalThis.__writeFaults[0].targetRevision, 3, 'a new view cannot claim the failed write revision');
  } finally {
    globalThis.window = oldWindow; delete globalThis.__writeFaults; delete globalThis.__targetIdentityInvoke;
  }
  })();
});

test("remote target identity, write recovery, and cache isolation", async () => {
  // a late target list cannot roll back saved identity, notify consumers, or invalidate their warm reads
  await (async() => {
  const old = { id: 'revision-race', name: 'before', host: 'old.invalid', port: 22, user: 'fixture', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1 };
  const saved = { ...old, name: 'after', host: 'new.invalid', updatedAt: 2 };
  let hold = false;
  let release;
  const calls = [];
  globalThis.__targetIdentityInvoke = async (name, args) => {
    calls.push({ name, args });
    if (name === 'list_remote_targets') return hold ? new Promise(resolve => { release = () => resolve([old]); }) : [old];
    if (name === 'save_remote_target') return saved;
    if (name === 'list_remote_directories') return { parent: args.parent, items: ['nonempty'], truncated: false };
    return null;
  };
  try {
    const { native, getRemoteIdentity, subscribeRemoteIdentity } = await loadNative();
    await native.listRemoteTargets();
    let notifications = 0;
    const stop = subscribeRemoteIdentity(() => notifications++);
    hold = true;
    const pendingList = native.listRemoteTargets();
    await native.saveRemoteTarget(saved, 'synthetic-password');
    const identity = getRemoteIdentity(old.id);
    assert.equal(identity, 'revision-race:2');
    await native.listRemoteDirectories(old.id, '/fixture');
    const readsBeforeLateList = calls.filter(call => call.name === 'list_remote_directories').length;
    release();
    const consumerTargets = await pendingList;
    assert.deepEqual(consumerTargets, [saved], 'the actual list consumer receives the latest connection, too');
    assert.equal(getRemoteIdentity(old.id), identity);
    assert.equal(notifications, 1, 'old observations must not emit an identity change');
    await native.listRemoteDirectories(consumerTargets[0].id, '/fixture');
    assert.equal(calls.filter(call => call.name === 'list_remote_directories').length, readsBeforeLateList);
    await native.listRemoteDirectories(consumerTargets[0].id, '/another-resource');
    assert.equal(calls.at(-1).args.operation.targetRevision, 2);
    stop();
  } finally {
    delete globalThis.__targetIdentityInvoke;
  }
  })();

  // name-only confirmed saves survive late equal-revision lists and subsequent relists without changing identity
  await (async() => {
  const old = { id: 'name-race', name: 'old name', host: 'same.invalid', port: 22, user: 'fixture', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 7 };
  let backend = old;
  let hold = false;
  let release;
  let reads = 0;
  globalThis.__targetIdentityInvoke = async (name, args) => {
    if (name === 'list_remote_targets') {
      const snapshot = structuredClone(backend);
      return hold ? new Promise(resolve => { release = () => resolve([snapshot]); }) : [snapshot];
    }
    if (name === 'save_remote_target') { backend = { ...args.target }; return structuredClone(backend); }
    if (name === 'list_remote_directories') { reads++; return { parent: args.parent, items: ['/fixture/child'], truncated: false }; }
    return null;
  };
  try {
    const { native, getRemoteIdentity, subscribeRemoteIdentity } = await loadNative();
    await native.listRemoteTargets();
    const identity = getRemoteIdentity(old.id);
    await native.listRemoteDirectories(old.id, '/fixture');
    let notifications = 0;
    const stop = subscribeRemoteIdentity(() => notifications++);
    hold = true;
    const pending = native.listRemoteTargets();
    const renamed = { ...old, name: 'renamed host' };
    assert.deepEqual(await native.saveRemoteTarget(renamed), renamed);
    release();
    assert.deepEqual(await pending, [renamed]);
    hold = false;
    assert.deepEqual(await native.listRemoteTargets(), [renamed]);
    assert.equal(getRemoteIdentity(old.id), identity);
    assert.equal(notifications, 0);
    await native.listRemoteDirectories(old.id, '/fixture');
    assert.equal(reads, 1, 'display labels do not invalidate connection-bound warm reads');
    stop();
  } finally { delete globalThis.__targetIdentityInvoke; }
  })();

  // remote writes invalidate only affected resource domains instead of wiping the whole host cache
  await (async() => {
  const counts = {};
  const count = name => { counts[name] = (counts[name] ?? 0) + 1; };
  globalThis.__targetIdentityInvoke = async (name, args) => {
    count(name);
    if (name === 'get_remote_write_snapshot') return { '$HOME/.codex/config.toml': 'sha1' };
    if (name === 'list_remote_directories') return { parent: args.parent, items: ['/srv/a'], truncated: false };
    if (name === 'get_remote_tool_store') return { profiles: [], common: null, currentFiles: { tool: args.toolId } };
    if (name === 'get_remote_resource_store') return { kind: args.kind, tool: args.toolId };
    if (name === 'list_remote_native_history') return [{ id: 'h1' }];
    if (name === 'list_remote_projects') return [{ id: 'p1', targetId: 'domain-host' }];
    return null;
  };
  try {
    const { native } = await loadNative();
    const id = 'domain-host';
    await native.listRemoteDirectories(id, '/srv');
    await native.getRemoteToolStore(id, 'codex');
    await native.getRemoteToolStore(id, 'claude');
    await native.getRemoteResourceStore(id, 'codex', 'mcp');
    await native.getRemoteResourceStore(id, 'codex', 'skills');
    await native.listRemoteNativeHistory(id);

    // Launching a remote session does not invalidate any read cache domain.
    await native.launchCli({ toolId: 'codex', projectId: 'remote:p1' });
    await native.listRemoteDirectories(id, '/srv');
    await native.getRemoteToolStore(id, 'codex');
    await native.listRemoteNativeHistory(id);
    assert.equal(counts.list_remote_directories, 1);
    assert.equal(counts.get_remote_tool_store, 2);
    assert.equal(counts.list_remote_native_history, 1);

    // Saving codex tool store invalidates codex store + codex mcp, leaving claude, codex skills, dirs, and history warm.
    await native.saveRemoteToolStore(id, 'codex', { profiles: [], common: null, currentFiles: {} });
    await native.getRemoteToolStore(id, 'codex');
    await native.getRemoteToolStore(id, 'claude');
    await native.getRemoteResourceStore(id, 'codex', 'mcp');
    await native.getRemoteResourceStore(id, 'codex', 'skills');
    await native.listRemoteDirectories(id, '/srv');
    await native.listRemoteNativeHistory(id);
    assert.equal(counts.get_remote_tool_store, 3, 'only codex tool store reloads');
    assert.equal(counts.get_remote_resource_store, 3, 'only codex mcp reloads while skills stays warm');
    assert.equal(counts.list_remote_directories, 1, 'directories remain warm');
    assert.equal(counts.list_remote_native_history, 1, 'history remains warm');
  } finally {
    delete globalThis.__targetIdentityInvoke;
  }
  })();

  // Windows directory listings, probe platform metadata, local agent IPC, and draft defaults work cleanly
  await (async() => {
  const calls = [];
  const winTarget = {
    id: 'win-host', name: 'Win', host: 'win.invalid', port: 22, user: 'alice',
    authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1,
  };
  globalThis.__targetIdentityInvoke = async (name, args) => {
    calls.push({ name, args });
    if (name === 'list_local_remote_agents') {
      return [{ version: '0.4.189', protocol: 1, target: 'x86_64-pc-windows-msvc', sha256: 'abc', sizeBytes: 1234, cachedPath: '/tmp/a', source: 'manual', verified: true }];
    }
    if (name === 'import_local_remote_agent') {
      return { version: '0.4.189', protocol: 1, target: 'x86_64-unknown-linux-musl', sha256: 'def', sizeBytes: 4567, cachedPath: '/tmp/b', source: 'manual', verified: true };
    }
    if (name === 'test_remote_target') {
      return { targetId: 'win-host', stage: 'ready', reachable: true, os: 'windows', pathSep: '\\', home: 'C:\\Users\\Alice', drives: ['C:\\', 'D:\\'], agentVersion: '0.4.189' };
    }
    if (name === 'list_remote_directories') {
      if (args.parent === '') return { parent: '', items: ['C:\\', 'D:\\'], truncated: false };
      if (args.parent === 'c:/Users/Alice/') return { parent: 'C:\\Users\\Alice', items: ['C:\\Users\\Alice\\Work'], truncated: false };
      return { parent: '/wrong/path', items: [], truncated: false };
    }
    if (name === 'begin_configuration_draft') return { sessionId: args.request.sessionId };
    if (name === 'get_remote_write_snapshot') return {};
    return null;
  };
  try {
    const { native, getRemoteHostPlatform, beginConfigurationDraft } = await loadNative();
    const agents = await native.listLocalRemoteAgents();
    assert.equal(agents.length, 1);
    assert.equal(agents[0].target, 'x86_64-pc-windows-msvc');
    const imported = await native.importLocalRemoteAgent('/tmp/agent.tar.gz');
    assert.equal(imported.target, 'x86_64-unknown-linux-musl');

    await native.testRemoteTarget({ ...winTarget, host: 'draft.invalid', updatedAt: 0 });
    assert.equal(getRemoteHostPlatform('win-host'), null, 'an unsaved probe cannot set the platform before listing');
    await native.testRemoteTarget(winTarget);
    const platform = getRemoteHostPlatform('win-host');
    assert.equal(platform.os, 'windows');
    assert.equal(platform.pathStyle, 'windows');
    assert.equal(platform.home, 'C:\\Users\\Alice');
    assert.deepEqual(platform.drives, ['C:\\', 'D:\\']);

    // Windows normalized parent and empty drive-list root are accepted; mismatched parent is still rejected.
    const drives = await native.listRemoteDirectories('win-host', '');
    assert.deepEqual(drives.items, ['C:\\', 'D:\\']);
    const listed = await native.listRemoteDirectories('win-host', 'c:/Users/Alice/');
    assert.equal(listed.parent, 'C:\\Users\\Alice');
    await assert.rejects(native.listRemoteDirectories('win-host', '/expected'), { code: 'remote_directory_response' });

    // beginConfigurationDraft respects default fresh: false unless caller opts in.
    await beginConfigurationDraft({ toolId: 'codex', scope: 'global', projectPath: null, sessionId: 's1', subject: 'current', profile: null, remoteTargetId: 'win-host' });
    const draftCall = calls.find(item => item.name === 'begin_configuration_draft');
    assert.equal(draftCall.args.operation.refresh, false);
  } finally {
    delete globalThis.__targetIdentityInvoke;
  }
  })();

  // reading 500 hosts notifies once, keeps an unchanged list and learns host results only from real operations
  await (async() => {
  const hosts = Array.from({ length: 500 }, (_, index) => ({ id: `scale-${index}`, name: `host ${index}`, host: '192.0.2.1', port: 22, user: 'dev', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 5 }));
  const calls = [];
  let failure = null;
  const originalInvoke = globalThis.__targetIdentityInvoke;
  globalThis.__targetIdentityInvoke = async (name) => {
    calls.push(name);
    if (name === 'list_remote_targets') return structuredClone(hosts);
    if (failure) throw failure;
    return name === 'list_remote_directories' ? { parent: '/', items: [], truncated: false } : { reachable: true };
  };
  try {
    const { native, subscribeRemoteIdentity, getRemoteHostResults, getRemoteHostPlatform } = await loadNative();
    // The module is shared with the tests above.
    const results = () => [...getRemoteHostResults()].filter(([id]) => id.startsWith('scale-'));
    let notified = 0;
    subscribeRemoteIdentity(() => { notified += 1; });
    const first = await native.listRemoteTargets();
    assert.equal(first.length, 500);
    assert.equal(notified, 1);
    assert.equal(await native.listRemoteTargets(), first, 'an unchanged list keeps its identity');
    assert.equal(notified, 1);
    hosts[7].name = 'renamed';
    const renamed = await native.listRemoteTargets();
    assert.notEqual(renamed, first);
    assert.equal(renamed[7].name, 'renamed');
    assert.equal(renamed[8], first[8]);
    assert.deepEqual(calls, ['list_remote_targets', 'list_remote_targets', 'list_remote_targets']);
    assert.deepEqual(results(), [], 'listing hosts checks none of them');

    await native.listRemoteDirectories('scale-1', '/');
    failure = { message: 'refused', remote: { reason: 'connect' } };
    await assert.rejects(native.listRemoteDirectories('scale-2', '/'));
    failure = { message: 'denied', remote: { reason: 'permission' } };
    await assert.rejects(native.listRemoteDirectories('scale-3', '/'));
    failure = { message: 'cancelled', remote: { reason: 'cancelled' } };
    await assert.rejects(native.testRemoteTarget(renamed[4]));
    // An unsaved draft says nothing about the saved host.
    failure = null;
    await native.testRemoteTarget({ ...renamed[5], host: '192.0.2.9', updatedAt: 0 });
    assert.equal(getRemoteHostPlatform('scale-5'), null, 'a draft cannot set its saved host platform');
    await native.testRemoteTarget({ ...renamed[5], host: '192.0.2.9', updatedAt: 3 });
    assert.equal(getRemoteHostPlatform('scale-5'), null, 'a superseded revision cannot set its saved host platform');
    assert.deepEqual(results(), [['scale-1', 'ok'], ['scale-2', 'failed']]);
    // A changed connection makes the old result meaningless, and so does deleting the host.
    hosts[1] = { ...hosts[1], host: '192.0.2.8', updatedAt: 6 };
    await native.listRemoteTargets();
    await native.deleteRemoteTarget('scale-2');
    assert.deepEqual(results(), []);
  } finally { globalThis.__targetIdentityInvoke = originalInvoke; }
  })();
});

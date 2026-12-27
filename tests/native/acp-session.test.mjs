import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acpCardAnswerable,
  acpIsLive,
  acpPendingCount,
  applyAcpEvent,
  applyAcpEvents,
  streamingMessageId,
} from '../../src/features/sessions/acpSession.ts';
import { FOLD_SLICE_EVENTS, createAcpStore } from '../../src/features/sessions/acpStore.ts';
import { acpInputStreaming } from '../../src/features/sessions/acp/acpView.ts';
import {
  EMPTY_QUEUE,
  acpQueueSending,
  beginAcpSend,
  composerAttachments,
  endAcpSend,
  queueCopyText,
  queueOf,
  queuePreview,
  queuedLabels,
  subscribeAcpSending,
} from '../../src/features/sessions/acp/acpQueue.ts';
import {
  bindAcpImages,
  expectAcpImages,
  imageFileName,
  migrateAcpImagesOnTimelineChange,
  readAcpImages,
  rekeyAcpImages,
  releaseAcpImages,
  subscribeAcpImages,
  userMessageIds,
} from '../../src/features/sessions/acp/acpImageCache.ts';
import { forceStopAvailable, runningAlternative, turnAction } from '../../src/lib/acpSendPolicy.ts';
import {
  ACP_CONFIG_CATALOG_LIMIT,
  ACP_CONFIG_CATALOG_STORAGE_KEY,
  catalogSelectorsFromConfig,
  hydrateAcpConfigCatalog,
  initialSettingsSummary,
  launchInitialSettings,
  readAcpConfigCatalog,
  readAcpConfigCatalogs,
  recordAcpConfigCatalog,
  resetAcpConfigCatalogState,
  setAcpConfigCatalogBackend,
  withInitialSetting,
} from '../../src/features/sessions/acp/acpConfigCatalog.ts';
import {
  mcpDefinitionHasCredentials,
  mcpDefinitionToServerDraft,
  normalizeDirectories,
  normalizeDirectoryKey,
  presetsStateEqual,
  presetToAdvancedState,
  sanitizeMcpServerForPreset,
  serverDraftToSpec,
  serverSpecToDraft,
  stateToPresetDraft,
  validateServerDraft,
} from '../../src/features/sessions/acpPresetModel.ts';

function snapshot(id = 'a1', overrides = {}) {
  return {
    id, toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', interaction: 'acp',
    state: 'ready', nativeSessionId: 'native-1', resume: 'none', authError: null, timeline: [], pending: [], grants: [], terminals: [], plan: [], commands: [],
    config: { modes: null, options: [], models: null }, info: { title: null, updatedAt: null, usage: null },
    agent: {
      protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [],
    },
    diagnostics: [], lastTurnReason: '', endReason: '', seq: 1, ...overrides,
  };
}

function chunk(sessionId, seq, messageId, text, extra = {}) {
  return { sessionId, seq, kind: 'chunk', messageId, role: 'agent', text, truncated: false, turnId: 'turn-1', subagent: null, ...extra };
}

function tool(id, overrides = {}) {
  return {
    id: `tool:${id}`, callId: id, title: id, toolKind: 'other', status: 'pending', content: [], locations: [], rawInput: null,
    turnId: 'turn-1', subagent: null, permission: null, ...overrides,
  };
}

function manualFrames() {
  let pending = null;
  let requested = 0;
  return {
    schedule(flush) {
      requested += 1;
      pending = flush;
      return () => { if (pending === flush) pending = null; };
    },
    frame() {
      const flush = pending;
      pending = null;
      flush?.();
    },
    get requested() { return requested; },
  };
}

test('acpSession applies snapshots, deduplicates stale seqs, merges tools/items in place, and isolates sessions', () => {
  const first = applyAcpEvent(undefined, { sessionId: 'a1', seq: 5, kind: 'snapshot', snapshot: snapshot('a1', { seq: 5 }) });
  const two = applyAcpEvents(first, [chunk('a1', 6, 'm1', 'he'), chunk('a1', 7, 'm1', 'llo')]);
  assert.equal(two.snapshot.timeline[0].text, 'hello');
  assert.equal(two.snapshot.seq, 7);
  // Duplicate and stale sequence numbers are ignored.
  assert.equal(applyAcpEvent(two, chunk('a1', 7, 'm1', 'dup')), two);
  assert.equal(applyAcpEvent(two, chunk('a1', 5, 'm1', 'stale')), two);

  // Tool updates and generic items preserve arrival order and merge in place.
  let state = applyAcpEvent(undefined, { sessionId: 'a1', seq: 1, kind: 'snapshot', snapshot: snapshot('a1') });
  state = applyAcpEvents(state, [
    chunk('a1', 2, 'reply-1', '先读文件。'),
    { sessionId: 'a1', seq: 3, kind: 'tool', call: tool('A', { title: '读取', toolKind: 'read', status: 'in_progress' }) },
    { sessionId: 'a1', seq: 4, kind: 'tool', call: tool('A', { title: '读取', toolKind: 'read', status: 'completed', content: [{ type: 'text', text: '内容', truncated: false }] }) },
    { sessionId: 'a1', seq: 5, kind: 'item', item: { kind: 'subagent', id: 'subagent:c1', sessionId: 'c1', parent: null, title: '排查', description: null, state: 'running', stopReason: null, summary: '', turnId: 'turn-1' } },
    { sessionId: 'a1', seq: 6, kind: 'item', item: { kind: 'subagent', id: 'subagent:c1', sessionId: 'c1', parent: null, title: '排查', description: null, state: 'idle', stopReason: 'end_turn', summary: '完成', turnId: 'turn-1' } },
  ]);
  assert.deepEqual(state.snapshot.timeline.map((i) => `${i.kind}:${i.id}`), ['message:reply-1', 'tool:tool:A', 'subagent:subagent:c1']);
  assert.equal(state.snapshot.timeline[1].status, 'completed');
  assert.equal(state.snapshot.timeline[2].state, 'idle');

  // Pending cards and liveness respect session closure and session isolation.
  const card = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }] };
  state = applyAcpEvents(state, [
    { sessionId: 'a1', seq: 7, kind: 'tool', call: tool('w', { title: '写入', permission: card }) },
    { sessionId: 'a1', seq: 8, kind: 'pending', pending: ['r1'] },
  ]);
  assert.equal(acpCardAnswerable(state.snapshot, 'r1'), true);
  assert.equal(acpPendingCount(state.snapshot), 1);
  assert.equal(acpIsLive(snapshot('a1', { state: 'running' })), true);
  assert.equal(acpIsLive(snapshot('a1', { state: 'closed' })), false);
  assert.equal(acpCardAnswerable(snapshot('a1', { state: 'closed', pending: ['r9'] }), 'r9'), false);
  assert.equal(applyAcpEvent(undefined, chunk('unknown', 2, 'm', 'x')), null);
});

test('acpStore batches per-frame events, isolates session subscribers, and filters orphaned pending badges', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('a1', { seq: 1, pending: ['ghost-1'] }));
  store.register(snapshot('a2', { seq: 1 }));
  let n1 = 0;
  let n2 = 0;
  let summaryHits = 0;
  store.subscribe('a1', () => { n1 += 1; });
  store.subscribe('a2', () => { n2 += 1; });
  store.subscribeSummaries(() => { summaryHits += 1; });

  assert.equal(store.summaries().get('a1')?.pendingCount, 0);
  const quietA2 = store.get('a2');
  store.push(chunk('a1', 2, 'm1', 'he'));
  store.push(chunk('a1', 3, 'm1', 'llo'));
  store.push(chunk('a1', 2, 'm1', 'late'));
  assert.equal(frames.requested, 1);
  assert.equal(n1, 0);
  frames.frame();
  assert.equal(n1, 1);
  assert.equal(n2, 0);
  assert.equal(store.get('a2'), quietA2);
  assert.equal(store.get('a1').snapshot.timeline[0].text, 'hello');
  assert.equal(summaryHits, 0);

  // Real pending card updates summary; settling clears it even if snapshot.pending still holds stale id.
  const elicitation = {
    kind: 'elicitation', id: 'el-1', mode: 'form', message: '请选择方案',
    requestedSchema: { type: 'object', properties: {} }, toolCallId: null, elicitationId: null,
    url: null, site: null, detail: null, decision: 'pending', requestId: 'ghost-1', turnId: 'turn-1', subagent: null,
  };
  store.push({ sessionId: 'a1', seq: 4, kind: 'item', item: elicitation });
  frames.frame();
  assert.equal(store.summaries().get('a1')?.pendingCount, 1);
  assert.equal(store.summaries().get('a1')?.attentionKind, 'question');
  store.push({ sessionId: 'a1', seq: 5, kind: 'item', item: { ...elicitation, decision: 'accepted', requestId: null } });
  frames.frame();
  assert.equal(store.summaries().get('a1')?.pendingCount, 0);

  // Retired session stays deleted and ignores subsequent events.
  store.retire('a2');
  store.push(chunk('a2', 2, 'm2', 'ignored'));
  frames.frame();
  assert.equal(store.get('a2'), undefined);
});

test('acpStream folds bursts of chunks, terminal output, and large tool inputs identically to serial replay', () => {
  const opened = snapshot('a1', {
    seq: 1, state: 'running',
    terminals: [{ terminalId: 'term-1', command: 'npm test', cwd: '/work', output: '> ', truncated: false, exitStatus: null, released: false, subagent: null }],
  });
  const line = (seq, text, extra = {}) => ({ sessionId: 'a1', seq, kind: 'terminalOutput', terminalId: 'term-1', text, dropped: 0, truncated: false, exitStatus: null, released: false, ...extra });
  const events = [
    chunk('a1', 2, 'm1', '流式'),
    chunk('a1', 3, 'm1', '输出'),
    line(4, 'first\n'),
    line(5, 'exit\n', { truncated: true, exitStatus: { exitCode: 1, signal: null }, released: true }),
    { sessionId: 'a1', seq: 6, kind: 'tool', call: tool('w', { status: 'in_progress', rawInput: '{"path":"a.ts","content":"part' }) },
    { sessionId: 'a1', seq: 7, kind: 'tool', call: tool('w', { status: 'completed', rawInput: '{"path":"a.ts","content":"done"}' }) },
  ];
  const batched = applyAcpEvents({ snapshot: opened }, events);
  let serial = { snapshot: opened };
  for (const event of events) serial = applyAcpEvent(serial, event) ?? serial;
  assert.deepEqual(batched.snapshot, serial.snapshot);
  assert.equal(streamingMessageId(batched.snapshot), 'm1');
  assert.equal(acpInputStreaming({ rawInput: '{"command":"npm run bu', status: 'pending' }), true);
  assert.equal(acpInputStreaming({ rawInput: '{"command":"npm run build"}', status: 'pending' }), false);

  // Burst larger than one fold slice drains completely without dropping events.
  let pending = null;
  const store = createAcpStore({ schedule: (flush) => { pending = flush; return () => { if (pending === flush) pending = null; }; } });
  store.register(snapshot('a1', { seq: 1, state: 'running' }));
  const total = FOLD_SLICE_EVENTS + 11;
  for (let i = 0; i < total; i += 1) store.push(chunk('a1', i + 2, 'live', `[${i}]`));
  let spins = 0;
  while (pending && spins < 50) {
    const fn = pending;
    pending = null;
    fn();
    spins += 1;
  }
  assert.equal(store.get('a1').snapshot.seq, total + 1);
  assert.ok(store.get('a1').snapshot.timeline[0].text.endsWith(`[${total - 1}]`));
});

test('acpQueue and acpImageCache guard direct sends, restore attachments, and migrate previews on rekey', () => {
  assert.equal(queueOf(undefined), EMPTY_QUEUE);
  let heard = 0;
  const stop = subscribeAcpSending('s-direct', () => { heard += 1; });
  assert.equal(beginAcpSend('s-direct'), true);
  assert.equal(beginAcpSend('s-direct'), false);
  assert.equal(acpQueueSending('s-direct'), true);
  endAcpSend('s-direct');
  assert.equal(acpQueueSending('s-direct'), false);
  assert.equal(heard, 2);
  stop();

  const labels = queuedLabels([
    { id: 'a', type: 'image', name: '图片 1', mimeType: 'image/png', dataBase64: 'AAAA', size: 3 },
    { id: 'b', type: 'file', name: 'notes.md', path: '/work/notes.md' },
  ]);
  const back = composerAttachments([
    { type: 'image', mimeType: 'image/png', dataBase64: 'AAAA' },
    { type: 'file', path: '/work/notes.md' },
  ], labels);
  assert.equal(back[0].name, '图片 1');
  assert.equal(back[1].path, '/work/notes.md');
  assert.equal(queuePreview('  第一行\n第二行  '), '第一行 第二行');
  assert.equal(queueCopyText([{ text: 'a\nb' }, { text: 'c' }]), 'a\nb\n\nc');
  assert.equal(imageFileName('image/png'), null);
  assert.equal(imageFileName('photo.jpg'), 'photo.jpg');
  assert.deepEqual([...userMessageIds([
    { kind: 'message', id: 'u1', role: 'user', text: 'a', truncated: false, turnId: 't1', subagent: null },
    { kind: 'message', id: 'u2', role: 'user', text: 'b', truncated: false, turnId: 't2', subagent: 'sub' },
  ])], ['u1']);

  const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const sessionId = 'img-rekey-consolidated';
  let imgNotified = 0;
  const stopImg = subscribeAcpImages(() => { imgNotified += 1; });
  const localUser = { kind: 'message', id: 'turn-1-user', role: 'user', text: '看图', truncated: false, turnId: 'turn-1', subagent: null, attachments: [{ type: 'image', name: 'image/png', delivery: null }] };
  expectAcpImages(sessionId, new Set(), [{ name: 'shot.png', mimeType: 'image/png', dataBase64: TINY_PNG }]);
  bindAcpImages(sessionId, [localUser]);
  const initial = readAcpImages(sessionId, 'turn-1-user');
  assert.equal(initial[0].name, 'shot.png');
  assert.equal(rekeyAcpImages(sessionId, 'turn-1-user', 'srv-msg-1'), true);
  assert.equal(migrateAcpImagesOnTimelineChange(sessionId, [{ ...localUser, id: 'srv-msg-1' }], [{ ...localUser, id: 'srv-msg-2' }]), true);
  assert.equal(readAcpImages(sessionId, 'srv-msg-2')[0].url, initial[0].url);
  assert.ok(imgNotified >= 2);
  releaseAcpImages(sessionId);
  stopImg();
});

test('acpSendPolicy follows negotiated steer capability, never silently interrupts, and enforces force-stop grace', () => {
  const running = (steer) => ({ state: 'running', pending: [], foreground: { actionTurnId: 'a' }, agent: { sessionCapabilities: { steer } } });
  assert.equal(runningAlternative(running(true), true), 'guide');
  assert.equal(runningAlternative(running(false), true), 'interrupt');
  assert.equal(runningAlternative(running(undefined), true), null);
  assert.deepEqual(turnAction(running(true), true, 'guide', 'a', false), { turnId: 'a', interrupt: false });
  assert.equal(turnAction(running(false), true, 'interrupt', 'a', false), null);
  assert.deepEqual(turnAction(running(false), true, 'interrupt', 'a', true), { turnId: 'a', interrupt: true });
  for (const change of [{ state: 'ready' }, { state: 'waiting_permission' }, { pending: ['approval'] }, { hasSshOwner: true }]) {
    assert.equal(runningAlternative({ ...running(true), ...change }, true), null);
  }
  assert.equal(forceStopAvailable(100, 5099, 5000), false);
  assert.equal(forceStopAvailable(100, 5100, 5000), true);
});

test('acpConfigCatalog orders selectors, enforces LRU bounds, migrates legacy localStorage to SQLite, and filters launch settings', async () => {
  const memoryStorage = () => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  };
  const select = (id, category, values) => ({
    id, name: id, description: null, category, type: 'select', currentValue: values[0],
    options: values.map((v) => ({ value: v, name: v.toUpperCase(), description: null, group: null })),
  });
  const optionsConfig = {
    modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask', description: null }] },
    models: { currentModelId: 'legacy', availableModels: [{ modelId: 'legacy', name: 'Legacy', description: null }] },
    options: [select('effort', 'thought_level', ['low', 'high']), select('pick', 'model', ['m1', 'm2']), select('agent-mode', 'mode', ['plan', 'build'])],
  };

  assert.deepEqual(catalogSelectorsFromConfig(optionsConfig).map((s) => s.selector), ['mode', 'model', 'thought_level']);
  const storage = memoryStorage();
  storage.setItem(ACP_CONFIG_CATALOG_STORAGE_KEY, '{broken');
  assert.deepEqual(readAcpConfigCatalogs(storage), []);

  for (let i = 0; i < ACP_CONFIG_CATALOG_LIMIT + 3; i += 1) {
    recordAcpConfigCatalog(`tool-${i}`, 'auto', optionsConfig, storage, 100 + i);
  }
  assert.equal(readAcpConfigCatalogs(storage).length, ACP_CONFIG_CATALOG_LIMIT);

  recordAcpConfigCatalog('codex', 'auto', { ...optionsConfig, options: optionsConfig.options.slice(0, 2) }, storage, 500);
  const catalog = readAcpConfigCatalog('codex', 'auto', storage);
  let settings = withInitialSetting(withInitialSetting([], 'thought_level', 'high', 'effort'), 'mode', 'plan', null);
  assert.deepEqual(launchInitialSettings(settings, catalog), [{ selector: 'thought_level', configId: 'effort', value: 'high' }]);
  assert.deepEqual(initialSettingsSummary(settings, catalog), ['HIGH']);

  // SQLite hydration migrates legacy entries once and clears localStorage.
  const legacy = memoryStorage();
  recordAcpConfigCatalog('custom:team-bot', 'auto', optionsConfig, legacy, 200);
  const sqliteStore = [{ toolId: 'claude', protocol: 'auto', selectors: [{ selector: 'model', configId: 'model', options: [{ value: 'sonnet', name: 'Sonnet' }] }], updatedAt: 500 }];
  const backend = {
    async list() { return [...sqliteStore]; },
    async record(toolId, protocol, selectors) { sqliteStore.unshift({ toolId, protocol, selectors, updatedAt: Date.now() }); return true; },
    async importEntries(entries) { sqliteStore.push(...entries); return [...sqliteStore]; },
  };
  setAcpConfigCatalogBackend(backend);
  try {
    const merged = await hydrateAcpConfigCatalog(backend, legacy);
    assert.equal(merged.length, 2);
    assert.equal(legacy.getItem(ACP_CONFIG_CATALOG_STORAGE_KEY), null);
    assert.ok(readAcpConfigCatalog('custom:team-bot', 'auto'));
  } finally {
    resetAcpConfigCatalogState();
  }
});

test('acpPresetModel normalizes paths, strips runtime MCP credentials, and validates drafts', () => {
  assert.equal(normalizeDirectoryKey('C:\\Work\\Docs\\'), 'c:/work/docs');
  assert.deepEqual(normalizeDirectories(['/work/docs', '/work/docs/', '/work/api']), ['/work/docs', '/work/api']);

  const sanitizedStdio = sanitizeMcpServerForPreset({ name: ' docs ', transport: 'stdio', command: ' mcp-docs ', args: ['--root', '/work'], environment: { API_TOKEN: 'secret' } });
  assert.equal('environment' in sanitizedStdio, false);
  const sanitizedHttp = sanitizeMcpServerForPreset({ name: 'gw', transport: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret' } });
  assert.equal('headers' in sanitizedHttp, false);

  const def = { name: 'github', transport: 'stdio', command: 'npx', args: ['-y', 'server-github'], url: '', env: { TOKEN: 'ghp_x' }, headers: {} };
  assert.equal(mcpDefinitionHasCredentials(def), true);
  const draft = mcpDefinitionToServerDraft(def);
  assert.deepEqual(serverSpecToDraft(serverDraftToSpec(draft)), draft);

  const state = {
    protocol: 'auto', additionalDirectories: ['/work/docs/', '/work/docs'],
    systemPromptText: '  只用中文  ', systemPromptMode: 'override',
    mcpServers: [{ name: 'docs', transport: 'stdio', command: 'mcp-docs', args: '--root /work', url: '' }],
    endpointId: 'ep-1',
  };
  const saved = { ...stateToPresetDraft(state, '审查'), id: 'p1', updatedAt: 1 };
  assert.equal(presetsStateEqual(state, saved), true);
  assert.equal(presetsStateEqual(presetToAdvancedState(saved), saved), true);

  assert.deepEqual(validateServerDraft({ name: '', transport: 'stdio', command: '', args: '', url: '' }, 'v1').map((i) => i.code), ['name_missing', 'command_missing']);
  assert.deepEqual(validateServerDraft({ name: 'bad', transport: 'http', command: '', args: '', url: 'ftp://x' }, 'v1').map((i) => i.code), ['url_invalid']);
  assert.deepEqual(validateServerDraft({ name: 'sse', transport: 'sse', command: '', args: '', url: 'https://x/sse' }, 'auto'), [{ code: 'sse_in_v2', severity: 'warning' }]);
});

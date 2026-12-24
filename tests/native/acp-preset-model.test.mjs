import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACP_PRESETS_STORAGE_KEY,
  defaultAdvancedState,
  localStorageAcpPresetStore,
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
  summarizeAdvancedConfig,
  summarizeLaunchOverview,
  uniqueDirectoryPush,
  validateServerDraft,
} from '../../src/features/sessions/acpPresetModel.ts';

test('directory normalization deduplicates slashes and Windows drive case', () => {
  assert.equal(normalizeDirectoryKey('  /work/docs/// '), '/work/docs');
  assert.equal(normalizeDirectoryKey('C:\\Work\\Docs\\'), 'c:/work/docs');
  assert.deepEqual(
    normalizeDirectories(['/work/docs', '/work/docs/', '  ', '/work/api']),
    ['/work/docs', '/work/api'],
  );
  assert.deepEqual(
    uniqueDirectoryPush(['C:\\Repo\\A'], 'c:/repo/a/'),
    ['C:\\Repo\\A'],
  );
  assert.deepEqual(
    uniqueDirectoryPush(['/work/a'], '  /work/b  '),
    ['/work/a', '/work/b'],
  );
});

test('MCP sanitization strips runtime credentials and preserves non-secret config', () => {
  const sanitizedStdio = sanitizeMcpServerForPreset({
    name: ' docs ',
    transport: 'stdio',
    command: ' mcp-docs ',
    args: [' --root ', '', '/work'],
    environment: { API_TOKEN: 'secret-value' },
  });
  assert.deepEqual(sanitizedStdio, {
    name: 'docs',
    transport: 'stdio',
    command: 'mcp-docs',
    args: ['--root', '/work'],
  });
  assert.equal('environment' in sanitizedStdio, false);

  const sanitizedHttp = sanitizeMcpServerForPreset({
    name: 'gateway',
    transport: 'http',
    url: ' https://mcp.example.com ',
    headers: { Authorization: 'Bearer secret' },
  });
  assert.deepEqual(sanitizedHttp, {
    name: 'gateway',
    transport: 'http',
    url: 'https://mcp.example.com',
  });
  assert.equal('headers' in sanitizedHttp, false);

  assert.equal(sanitizeMcpServerForPreset({ name: '  ', transport: 'stdio', command: 'x' }), null);
});

test('managed MCP library conversion omits env and headers and reports credential boundary', () => {
  const def = {
    name: 'github',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    url: '',
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_xxx' },
    headers: {},
  };
  assert.equal(mcpDefinitionHasCredentials(def), true);
  assert.equal(mcpDefinitionHasCredentials({ env: {}, headers: {} }), false);

  const draft = mcpDefinitionToServerDraft(def);
  assert.deepEqual(draft, {
    name: 'github',
    transport: 'stdio',
    command: 'npx',
    args: '-y @modelcontextprotocol/server-github',
    url: '',
  });

  const roundtrip = serverDraftToSpec(draft);
  assert.deepEqual(roundtrip, {
    name: 'github',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
  });
  assert.deepEqual(serverSpecToDraft(roundtrip), draft);
});

test('preset roundtrip and dirty comparison normalize whitespace and empty entries', () => {
  const state = {
    protocol: 'auto',
    additionalDirectories: ['/work/docs/', '/work/docs', '/work/specs'],
    systemPromptText: '  只用中文回答  ',
    systemPromptMode: 'override',
    mcpServers: [
      { name: 'docs', transport: 'stdio', command: 'mcp-docs', args: '--root   /work', url: '' },
      { name: '   ', transport: 'http', command: '', args: '', url: 'https://ignored.example' },
    ],
    endpointId: ' endpoint-1 ',
  };

  const draft = stateToPresetDraft(state, '  代码审查预设  ');
  assert.deepEqual(draft, {
    name: '代码审查预设',
    protocol: 'auto',
    additionalDirectories: ['/work/docs/', '/work/specs'],
    systemPrompt: { mode: 'override', text: '只用中文回答' },
    mcpServers: [{ name: 'docs', transport: 'stdio', command: 'mcp-docs', args: ['--root', '/work'] }],
    endpointId: 'endpoint-1',
    initialSettings: [],
  });

  const saved = { ...draft, id: 'preset-1', updatedAt: 1700000000000 };
  assert.equal(presetsStateEqual(state, saved), true);

  const hydrated = presetToAdvancedState(saved);
  assert.equal(presetsStateEqual(hydrated, saved), true);
  assert.equal(presetsStateEqual({ ...hydrated, protocol: 'v1' }, saved), false);
  assert.equal(presetsStateEqual({ ...hydrated, systemPromptMode: 'append' }, saved), false);
});

test('validateServerDraft catches missing fields, bad URLs, and SSE in auto/v2 mode', () => {
  assert.deepEqual(
    validateServerDraft({ name: '', transport: 'stdio', command: '', args: '', url: '' }, 'v1').map((i) => i.code),
    ['name_missing', 'command_missing'],
  );
  assert.deepEqual(
    validateServerDraft({ name: 'bad', transport: 'http', command: '', args: '', url: 'ftp://example.com' }, 'v1').map((i) => i.code),
    ['url_invalid'],
  );
  assert.deepEqual(
    validateServerDraft({ name: 'legacy', transport: 'sse', command: '', args: '', url: 'https://mcp.example.com/sse' }, 'auto'),
    [{ code: 'sse_in_v2', severity: 'warning' }],
  );
  assert.deepEqual(
    validateServerDraft({ name: 'ok', transport: 'stdio', command: 'mcp-bin', args: '--flag', url: '' }, 'auto'),
    [],
  );
});

test('summarizeAdvancedConfig counts non-default settings and produces ordered badges', () => {
  const empty = summarizeAdvancedConfig({
    acpOptions: true,
    defaultProtocol: 'v1',
    protocol: 'v1',
    additionalDirectories: [],
    systemPromptText: '   ',
    mcpServers: [],
    endpointId: '',
    worktreeOptions: false,
    hasCustomWorktree: false,
    resumeOption: false,
    resumeLatest: false,
  });
  assert.equal(empty.activeCount, 0);
  assert.deepEqual(empty.badges, []);

  const rich = summarizeAdvancedConfig({
    acpOptions: true,
    defaultProtocol: 'v1',
    protocol: 'auto',
    additionalDirectories: ['/a', '/b', '/a/'],
    systemPromptText: 'Stay concise.',
    mcpServers: [
      { name: 'docs', transport: 'stdio', command: 'mcp-docs', args: '', url: '' },
      { name: '', transport: 'stdio', command: '', args: '', url: '' },
    ],
    endpointId: '',
    worktreeOptions: true,
    hasCustomWorktree: true,
    resumeOption: false,
    resumeLatest: false,
  });
  assert.equal(rich.activeCount, 5);
  assert.deepEqual(rich.badges, [
    { kind: 'protocol' },
    { kind: 'dirs', count: 2 },
    { kind: 'prompt' },
    { kind: 'mcp', count: 1 },
    { kind: 'worktree' },
  ]);

  const withSettings = summarizeAdvancedConfig({
    acpOptions: true,
    defaultProtocol: 'v1',
    protocol: 'v1',
    additionalDirectories: [],
    systemPromptText: '',
    mcpServers: [],
    initialSettings: [
      { selector: 'model', configId: 'model', value: 'gpt-5-codex' },
      { selector: 'thought_level', configId: 'thought_level', value: 'high' },
      { selector: 'mode', value: '  ' },
    ],
    endpointId: '',
    worktreeOptions: false,
    hasCustomWorktree: false,
    resumeOption: false,
    resumeLatest: false,
  });
  assert.equal(withSettings.activeCount, 2);
  assert.deepEqual(withSettings.badges, [{ kind: 'settings', count: 2 }]);
});

test('summarizeLaunchOverview projects collapsed trigger badges and override count accurately', () => {
  const base = {
    endpointId: '',
    endpointName: '',
    interaction: 'terminal',
    savedInteraction: 'terminal',
    acpUsable: true,
    acpState: 'supported',
    acpManualDependency: null,
    launchMode: 'normal',
    isRemote: false,
    place: 'direct',
    resumeOption: false,
    resumeLatest: false,
    acpOptions: false,
    defaultProtocol: 'v1',
    protocol: 'v1',
    additionalDirectories: [],
    systemPromptText: '',
    mcpServers: [],
    worktreeOptions: false,
    hasCustomWorktree: false,
  };

  // Default terminal + direct folder: single neutral access badge, zero active overrides.
  const plainTerminal = summarizeLaunchOverview(base);
  assert.equal(plainTerminal.activeCount, 0);
  assert.deepEqual(plainTerminal.badges, [
    { kind: 'access_terminal', tone: 'neutral' },
  ]);

  // Default unverified ACP with manual dependency: surfaces ACP + unverified + dependency without counting as user overrides.
  const unverifiedAcp = summarizeLaunchOverview({
    ...base,
    interaction: 'acp',
    savedInteraction: 'acp',
    acpOptions: true,
    acpState: 'unverified',
    acpManualDependency: 'acp-bridge',
  });
  assert.equal(unverifiedAcp.activeCount, 0);
  assert.deepEqual(unverifiedAcp.badges, [
    { kind: 'access_acp', tone: 'accent' },
    { kind: 'acp_dependency', tone: 'warning', label: 'acp-bridge' },
  ]);

  // One-off ACP override + YOLO + worktree + extra dirs + prompt: reflects all effective choices cleanly.
  const customized = summarizeLaunchOverview({
    ...base,
    interaction: 'acp',
    savedInteraction: 'terminal',
    acpOptions: true,
    launchMode: 'yolo',
    place: 'worktree',
    worktreeOptions: true,
    hasCustomWorktree: false,
    additionalDirectories: ['/work/docs'],
    systemPromptText: 'Be brief',
    initialSettings: [
      { selector: 'model', configId: 'model', value: 'claude-opus-4-1' },
      { selector: 'thought_level', configId: 'thought_level', value: 'high' },
    ],
  });
  assert.equal(customized.activeCount, 7);
  assert.deepEqual(customized.badges, [
    { kind: 'access_acp', tone: 'accent' },
    { kind: 'mode_yolo', tone: 'warning' },
    { kind: 'place_worktree', tone: 'accent' },
    { kind: 'settings', tone: 'accent', count: 2 },
    { kind: 'dirs', tone: 'accent', count: 1 },
    { kind: 'prompt', tone: 'accent', count: undefined },
  ]);

  // Resume latest suppresses worktree badge and shows resume badge instead.
  const resumed = summarizeLaunchOverview({
    ...base,
    place: 'worktree',
    resumeOption: true,
    resumeLatest: true,
  });
  assert.equal(resumed.activeCount, 1);
  assert.deepEqual(resumed.badges, [
    { kind: 'access_terminal', tone: 'neutral' },
    { kind: 'resume', tone: 'accent' },
  ]);

  // Endpoint replaces local CLI badges.
  const endpoint = summarizeLaunchOverview({
    ...base,
    endpointId: 'ep-1',
    endpointName: 'Team Gateway',
    interaction: 'acp',
    launchMode: 'yolo',
  });
  assert.equal(endpoint.activeCount, 1);
  assert.deepEqual(endpoint.badges, [
    { kind: 'endpoint', tone: 'accent', label: 'Team Gateway' },
  ]);
});

test('localStorageAcpPresetStore performs CRUD and never persists credentials', async () => {
  const memory = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)); },
    removeItem: (key) => { memory.delete(key); },
    clear: () => { memory.clear(); },
  };
  try {
    assert.deepEqual(await localStorageAcpPresetStore.loadPresets(), []);
    await assert.rejects(() => localStorageAcpPresetStore.savePreset({
      ...stateToPresetDraft(defaultAdvancedState('v1'), '   '),
    }));

    const created = await localStorageAcpPresetStore.savePreset({
      name: 'Research',
      protocol: 'auto',
      additionalDirectories: ['/docs'],
      systemPrompt: { mode: 'append', text: 'Be thorough' },
      mcpServers: [{ name: 'web', transport: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret' } }],
      endpointId: null,
    });
    assert.ok(created.id);
    assert.equal(created.name, 'Research');
    assert.equal('headers' in created.mcpServers[0], false);
    assert.equal(memory.get(ACP_PRESETS_STORAGE_KEY).includes('Bearer secret'), false);

    const updated = await localStorageAcpPresetStore.savePreset({
      id: created.id,
      name: 'Research v2',
      protocol: 'v1',
      additionalDirectories: [],
      systemPrompt: null,
      mcpServers: [],
      endpointId: null,
    });
    assert.equal(updated.id, created.id);
    assert.equal(updated.name, 'Research v2');

    const listed = await localStorageAcpPresetStore.loadPresets();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'Research v2');

    await localStorageAcpPresetStore.deletePreset(created.id);
    assert.deepEqual(await localStorageAcpPresetStore.loadPresets(), []);
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
});

test('initial settings ride with a preset: saved, restored, compared, and absent on an older preset', async () => {
  assert.deepEqual(defaultAdvancedState('v1').initialSettings, []);
  const state = {
    ...defaultAdvancedState('auto'),
    initialSettings: [
      { selector: 'model', configId: 'model', value: ' opus ' },
      { selector: 'thought_level', configId: 'effort', value: 'high' },
      { selector: 'model', value: 'duplicate-is-dropped' },
      { selector: 'temperature', value: 'unknown-selector-is-dropped' },
      { selector: 'mode', value: '' },
    ],
  };
  const draft = stateToPresetDraft(state, 'Deep work');
  assert.deepEqual(draft.initialSettings, [
    { selector: 'model', configId: 'model', value: 'opus' },
    { selector: 'thought_level', configId: 'effort', value: 'high' },
  ]);
  const saved = { ...draft, id: 'preset-2', updatedAt: 1 };
  assert.equal(presetsStateEqual(state, saved), true);
  const hydrated = presetToAdvancedState(saved);
  assert.deepEqual(hydrated.initialSettings, draft.initialSettings, 'using the preset brings the choice back');
  assert.equal(presetsStateEqual({ ...hydrated, initialSettings: [] }, saved), false, 'clearing a choice makes the preset dirty');
  assert.equal(
    presetsStateEqual({ ...hydrated, initialSettings: [{ selector: 'model', configId: 'other-id', value: 'opus' }, hydrated.initialSettings[1]] }, saved),
    true,
    'the option id follows the catalog and is not a difference',
  );

  // A preset saved before the field existed reads with no choices.
  const older = { id: 'old', name: 'Old', protocol: 'v1', additionalDirectories: [], systemPrompt: null, mcpServers: [], endpointId: null, updatedAt: 1 };
  assert.deepEqual(presetToAdvancedState(older).initialSettings, []);
  assert.equal(presetsStateEqual(defaultAdvancedState('v1'), older), true);

  const memory = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)); },
    removeItem: (key) => { memory.delete(key); },
    clear: () => { memory.clear(); },
  };
  try {
    const stored = await localStorageAcpPresetStore.savePreset(draft);
    assert.deepEqual(stored.initialSettings, draft.initialSettings);
    memory.set(ACP_PRESETS_STORAGE_KEY, JSON.stringify([...JSON.parse(memory.get(ACP_PRESETS_STORAGE_KEY)), older]));
    const listed = await localStorageAcpPresetStore.loadPresets();
    assert.deepEqual(listed.find((item) => item.id === stored.id).initialSettings, draft.initialSettings);
    assert.deepEqual(listed.find((item) => item.id === 'old').initialSettings, []);
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
});

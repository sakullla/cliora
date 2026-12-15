import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCloneAcpRequest,
  buildCloneEndpointOptions,
  buildCloneTerminalRequest,
  initialSettingsFromConfig,
  insertAfterInArrangement,
  isEndpointSession,
  resolveCloneMode,
  resolveEndpointId,
} from '../../src/features/sessions/sessionClone.ts';

test('initialSettingsFromConfig reads declared config options first, then legacy v1 modes/models', () => {
  const fromOptions = initialSettingsFromConfig({
    modes: { currentModeId: 'legacy-mode', availableModes: [{ id: 'legacy-mode', name: 'Legacy', description: null }] },
    models: { currentModelId: 'legacy-model', availableModels: [{ modelId: 'legacy-model', name: 'Legacy Model', description: null }] },
    options: [
      { id: 'effort', name: 'Effort', description: null, category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High', description: null, group: null }] },
      { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5', description: null, group: null }] },
      { id: 'mode', name: 'Mode', description: null, category: 'mode', type: 'select', currentValue: 'code', options: [{ value: 'code', name: 'Code', description: null, group: null }] },
      { id: 'flag', name: 'Bool', description: null, category: 'mode', type: 'boolean', currentValue: true, options: [] },
    ],
  });
  assert.deepEqual(fromOptions, [
    { selector: 'mode', configId: 'mode', value: 'code' },
    { selector: 'model', configId: 'model', value: 'gpt-5' },
    { selector: 'thought_level', configId: 'effort', value: 'high' },
  ]);

  const fromLegacy = initialSettingsFromConfig({
    modes: { currentModeId: 'architect', availableModes: [{ id: 'architect', name: 'Architect', description: null }] },
    models: { currentModelId: 'claude-sonnet', availableModels: [{ modelId: 'claude-sonnet', name: 'Sonnet', description: null }] },
    options: [],
  });
  assert.deepEqual(fromLegacy, [
    { selector: 'mode', value: 'architect' },
    { selector: 'model', configId: '_model', value: 'claude-sonnet' },
  ]);
});

test('resolveEndpointId prefers transport.endpointId and falls back cleanly on unique saved matches', () => {
  const endpoints = [
    { id: 'ep-1', name: 'Dev', kind: 'http', url: 'http://127.0.0.1:4312', host: '127.0.0.1:4312', scheme: 'ws', secure: false, loopback: true, auth: 'none', credentialReference: null, http2PriorKnowledge: false },
    { id: 'ep-2', name: 'Prod', kind: 'websocket', url: 'wss://agent.example.com', host: 'agent.example.com', scheme: 'wss', secure: true, loopback: false, auth: 'bearer', credentialReference: 'ref-1', http2PriorKnowledge: false },
  ];
  assert.equal(resolveEndpointId({ transport: { target: 'endpoint', endpointId: 'ep-direct', kind: 'http', name: 'Dev', host: '127.0.0.1:4312', scheme: 'ws', secure: false, auth: 'none', generation: 1, phase: 'ready', error: null } }, endpoints), 'ep-direct');
  assert.equal(resolveEndpointId({ transport: { target: 'endpoint', kind: 'websocket', name: 'Prod', host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'bearer', generation: 1, phase: 'ready', error: null } }, endpoints), 'ep-2');
  assert.equal(resolveEndpointId({ transport: { target: 'local', kind: 'stdio', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null } }, endpoints), null);
  assert.equal(isEndpointSession({ toolId: 'endpoint' }, null), true);
  assert.equal(isEndpointSession({ toolId: 'codex' }, { transport: { target: 'endpoint', kind: 'http', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null } }), true);
});

test('resolveCloneMode honors live ACP autoApprove toggles and adapter YOLO capability', () => {
  const acpYoloTool = { launchForm: 'terminal', yoloAvailable: false, acp: { state: 'supported', entry: { yolo: { kind: 'client' } } } };
  const terminalYoloTool = { launchForm: 'terminal', yoloAvailable: true, acp: { state: 'supported', entry: { yolo: null } } };

  // Turned autoApprove ON mid-session -> inherits yolo.
  assert.equal(resolveCloneMode({ mode: 'normal' }, { mode: 'normal', autoApprove: true }, 'acp', acpYoloTool), 'yolo');
  // Turned autoApprove OFF mid-session -> inherits normal even if started as yolo.
  assert.equal(resolveCloneMode({ mode: 'yolo' }, { mode: 'yolo', autoApprove: false }, 'acp', acpYoloTool), 'normal');
  // Switching to terminal without terminal YOLO falls back to normal.
  assert.equal(resolveCloneMode({ mode: 'yolo' }, null, 'terminal', acpYoloTool), 'normal');
  // Terminal with YOLO support keeps yolo.
  assert.equal(resolveCloneMode({ mode: 'yolo' }, null, 'terminal', terminalYoloTool), 'yolo');
  // Endpoint always supports client-side YOLO.
  assert.equal(resolveCloneMode({ mode: 'normal' }, { mode: 'normal', autoApprove: true }, 'acp', null, true), 'yolo');
});

test('buildCloneTerminalRequest and buildCloneAcpRequest stay in the same directory and keep interaction explicit', () => {
  const localTerminal = buildCloneTerminalRequest({
    session: { toolId: 'codex', projectId: 'p1', directory: '/repo/app', mode: 'yolo' },
    tool: { launchForm: 'terminal', yoloAvailable: true },
    binding: { workspaceId: 'ws-1', repositoryId: 'repo-1' },
  });
  assert.deepEqual(localTerminal, {
    workspaceId: 'ws-1',
    repositoryId: 'repo-1',
    toolId: 'codex',
    projectId: 'p1',
    sessionId: null,
    mode: 'yolo',
    directory: '/repo/app',
    worktreeIntent: 'given',
    initialPrompt: null,
    resumeLatest: false,
    interaction: 'terminal',
  });

  const remoteTerminal = buildCloneTerminalRequest({
    session: { toolId: 'codex', projectId: 'remote:rp1', directory: '/srv/app', mode: 'normal' },
  });
  assert.deepEqual(remoteTerminal.remoteIntent, { kind: 'new' });
  assert.equal(remoteTerminal.interaction, 'terminal');
  assert.equal(remoteTerminal.worktreeIntent, 'given');

  const acpClone = buildCloneAcpRequest({
    session: { toolId: 'claude', projectId: 'p2', directory: '/repo/api', mode: 'normal' },
    snapshot: {
      mode: 'normal',
      autoApprove: true,
      connection: { preference: 'auto' },
      config: {
        modes: null,
        models: null,
        options: [
          { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'claude-opus', options: [{ value: 'claude-opus', name: 'Opus', description: null, group: null }] },
        ],
      },
    },
    tool: { launchForm: 'terminal', yoloAvailable: false, acp: { state: 'supported', entry: { yolo: { kind: 'client' } } } },
    inheritedEnvironment: {
      additionalDirectories: ['/repo/shared'],
      systemPrompt: { text: 'Be concise', mode: 'append' },
    },
  });
  assert.equal(acpClone.interaction, 'acp');
  assert.equal(acpClone.worktreeIntent, 'given');
  assert.equal(acpClone.protocol, 'auto');
  assert.equal(acpClone.mode, 'yolo');
  assert.deepEqual(acpClone.acpInitialSettings, [{ selector: 'model', configId: 'model', value: 'claude-opus' }]);
  assert.deepEqual(acpClone.additionalDirectories, ['/repo/shared']);
  assert.deepEqual(acpClone.systemPrompt, { text: 'Be concise', mode: 'append' });

  const endpointOpts = buildCloneEndpointOptions({
    session: { mode: 'normal' },
    snapshot: {
      mode: 'normal',
      autoApprove: true,
      connection: { preference: 'v1' },
      config: {
        modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan', description: null }] },
        models: null,
        options: [],
      },
    },
    inheritedEnvironment: { additionalDirectories: ['/extra'] },
  });
  assert.deepEqual(endpointOpts, {
    protocol: 'v1',
    mode: 'yolo',
    sessionEnvironment: {
      additionalDirectories: ['/extra'],
      initialSettings: [{ selector: 'mode', value: 'plan' }],
    },
  });
});

test('insertAfterInArrangement places cloned session immediately after source without auto-pinning', () => {
  assert.deepEqual(
    insertAfterInArrangement({ pinned: ['p1'], order: ['s1', 's2', 's3'] }, 's1', 's1-clone'),
    { pinned: ['p1'], order: ['s1', 's1-clone', 's2', 's3'] },
  );
  // Source is pinned -> clone goes to the top of unpinned order (right under pinned rows).
  assert.deepEqual(
    insertAfterInArrangement({ pinned: ['p1'], order: ['s1', 's2'] }, 'p1', 'p1-clone'),
    { pinned: ['p1'], order: ['p1-clone', 's1', 's2'] },
  );
  // Deduplicates if the new id was already appended by an earlier list refresh.
  assert.deepEqual(
    insertAfterInArrangement({ pinned: [], order: ['s1', 's2', 's1-clone'] }, 's1', 's1-clone'),
    { pinned: [], order: ['s1', 's1-clone', 's2'] },
  );
});

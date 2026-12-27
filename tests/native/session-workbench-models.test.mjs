import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isShellWindowTitle,
  promptName,
  railTaskTitle,
  recordTitleFor,
  stripPlaceSuffix,
} from '../../src/features/sessions/railTitle.ts';
import {
  partitionCollapsed,
  reviewEvidenceVerified,
  taskBucketFor,
  taskStateFor,
  taskStateHintKey,
  taskStateLabelKey,
} from '../../src/features/sessions/sessionTaskState.ts';
import {
  buildCloneAcpRequest,
  buildCloneTerminalRequest,
  initialSettingsFromConfig,
  isEndpointSession,
  resolveCloneMode,
  resolveEndpointId,
} from '../../src/features/sessions/sessionClone.ts';
import {
  attentionReasonFor,
  buildAttentionSnapshot,
  completedTurns,
} from '../../src/lib/attention.ts';
import { DEFAULT_NOTIFICATION_PREFERENCES, notificationPreferences } from '../../src/types/attention.ts';

test('railTitle filters shell titles, strips duplicate folder suffixes, and removes secret references from prompt names', () => {
  assert.equal(isShellWindowTitle('Windows PowerShell'), true);
  assert.equal(isShellWindowTitle('Fix the login flow'), false);
  assert.equal(stripPlaceSuffix('Review PR - cliora', ['cliora']), 'Review PR');
  assert.equal(stripPlaceSuffix('Review PR - other', ['cliora']), 'Review PR - other');
  assert.equal(stripPlaceSuffix('Fix login · acme-svc-orders', ['C:\\Projects\\acme-svc-orders']), 'Fix login');
  assert.equal(railTaskTitle('π - shop-api', 'Pi', ['/Users/me/shop-api']), '');
  assert.equal(railTaskTitle('π - 修复优惠券叠加 - shop-api', 'Pi', ['/Users/me/shop-api']), '修复优惠券叠加');
  assert.equal(railTaskTitle('Codex', 'Codex', []), '');
  assert.equal(promptName('{{cliora-secret:4f6a0c1e-0000-4000-8000-000000000000}}\n检查网关'), '检查网关');
  assert.equal(promptName('用 {{cliora-secret:4f6a0c1e-0000-4000-8000-000000000000}} 登录'), '用 登录');
  const session = { id: 'a', toolId: 'pi', directory: '/work/shop-api', startedAt: 100_000 };
  const record = { toolId: 'pi', cwd: '/work/shop-api/', title: '修复优惠券叠加', startedAt: 130_000, updatedAt: 140_000 };
  assert.equal(recordTitleFor(session, [session], [record]), '修复优惠券叠加');
});

test('sessionTaskState derives honest states from bell/approval/output/exit/remote signals and review evidence', () => {
  const running = { running: true };
  const ended = { running: false, exitCode: 0 };
  assert.equal(taskStateFor({ ...running, bell: true }), 'needsYou');
  assert.equal(taskStateLabelKey('needsYou', { ...running, bell: true, attention: 'approval' }), 'sessions.taskNeedsApproval');
  assert.equal(taskStateFor({ ...running, resting: true, outputActive: false }), 'unknown');
  assert.equal(taskStateFor({ ...running, outputActive: true }), 'working');
  assert.equal(taskStateFor(ended), 'ended');
  assert.equal(taskStateFor({ running: false, exitCode: 2 }), 'error');
  assert.equal(taskBucketFor('error', { unread: false }), 'ended');
  assert.equal(taskBucketFor('error', { unread: true }), 'attention');
  assert.equal(taskStateFor({ running: false, exitCode: 1, remoteUnconfirmed: true }), 'unknown');
  assert.equal(taskStateHintKey('unknown', { running: false, exitCode: 1, remoteUnconfirmed: true }), 'sessions.sshUnknownShort');
  assert.equal(taskStateFor({ ...ended, verified: true }), 'readyReview');
  assert.equal(reviewEvidenceVerified('r1|returned|1', 'r1|returned|1'), true);
  assert.equal(reviewEvidenceVerified('r1|returned|1', 'r1|returned|0'), false);
  const { active, collapsed } = partitionCollapsed([{ id: 'a' }, { id: 'b' }, { id: 'c' }], (r) => r.id, new Set(['b']));
  assert.deepEqual(active.map((r) => r.id), ['a', 'c']);
  assert.deepEqual(collapsed.map((r) => r.id), ['b']);
});

test('sessionClone extracts initial settings, resolves endpoints and YOLO mode, and builds terminal/ACP clone requests', () => {
  const fromLegacy = initialSettingsFromConfig({
    modes: { currentModeId: 'architect', availableModes: [{ id: 'architect', name: 'Architect', description: null }] },
    models: { currentModelId: 'claude-sonnet', availableModels: [{ modelId: 'claude-sonnet', name: 'Sonnet', description: null }] },
    options: [],
  });
  assert.deepEqual(fromLegacy, [
    { selector: 'mode', value: 'architect' },
    { selector: 'model', configId: '_model', value: 'claude-sonnet' },
  ]);

  const endpoints = [{ id: 'ep-2', name: 'Prod', kind: 'websocket', url: 'wss://agent.example.com', host: 'agent.example.com', scheme: 'wss', secure: true, loopback: false, auth: 'bearer', credentialReference: 'ref-1', http2PriorKnowledge: false }];
  assert.equal(resolveEndpointId({ transport: { target: 'endpoint', kind: 'websocket', name: 'Prod', host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'bearer', generation: 1, phase: 'ready', error: null } }, endpoints), 'ep-2');
  assert.equal(isEndpointSession({ toolId: 'endpoint' }, null), true);

  const acpYoloTool = { launchForm: 'terminal', yoloAvailable: false, acp: { state: 'supported', entry: { yolo: { kind: 'client' } } } };
  assert.equal(resolveCloneMode({ mode: 'normal' }, { mode: 'normal', autoApprove: true }, 'acp', acpYoloTool), 'yolo');
  assert.equal(resolveCloneMode({ mode: 'yolo' }, null, 'terminal', acpYoloTool), 'normal');

  const localTerminal = buildCloneTerminalRequest({
    session: { toolId: 'codex', projectId: 'p1', directory: '/repo/app', mode: 'yolo' },
    tool: { launchForm: 'terminal', yoloAvailable: true },
    binding: { workspaceId: 'ws-1', repositoryId: 'repo-1' },
  });
  assert.equal(localTerminal.interaction, 'terminal');
  assert.equal(localTerminal.worktreeIntent, 'given');
  assert.equal(localTerminal.directory, '/repo/app');

  const acpClone = buildCloneAcpRequest({
    session: { toolId: 'claude', projectId: 'p2', directory: '/repo/api', mode: 'normal' },
    snapshot: { mode: 'normal', config: { modes: null, models: null, options: [] }, transport: { target: 'local', kind: 'stdio', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null } },
    tool: acpYoloTool,
  });
  assert.equal(acpClone.interaction, 'acp');
  assert.equal(acpClone.directory, '/repo/api');
});

test('attention prioritizes task states, emits display-only snapshots without leaking transcripts, and tracks turn completions', () => {
  const row = (overrides = {}) => ({
    id: 's1', targetId: null, toolId: 'codex', toolName: 'Codex', title: '修复登录', place: 'cliora',
    running: true, task: 'working', attentionKind: null, unread: false, ...overrides,
  });
  assert.equal(attentionReasonFor(row({ task: 'needsYou', attentionKind: 'approval' })), 'approval');
  assert.equal(attentionReasonFor(row({ task: 'needsYou', attentionKind: 'question' })), 'answer');
  assert.equal(attentionReasonFor(row({ task: 'error', unread: true })), 'failure');
  assert.equal(attentionReasonFor(row({ task: 'error', unread: false })), null);

  const built = buildAttentionSnapshot([
    row({ task: 'needsYou', attentionKind: 'approval', targetId: 'host-a' }),
    row({ id: 's2', task: 'working' }),
    row({ id: 's3', task: 'ended', running: false }),
  ], { s1: 100 }, 500);
  assert.deepEqual(built.snapshot.sessions.map((s) => s.sessionId), ['s1', 's2']);
  assert.equal(built.snapshot.sessions[0].targetId, 'host-a');
  assert.deepEqual(Object.keys(built.snapshot.sessions[0]).sort(), [
    'place', 'reason', 'running', 'sessionId', 'sinceMs', 'targetId', 'title', 'toolId', 'toolName',
  ]);

  const { events } = completedTurns(
    [row({ id: 'done', task: 'unknown' }), row({ id: 'streaming', task: 'working' })],
    { done: 'working', streaming: 'working' },
    { done: true, streaming: true },
    42,
  );
  assert.deepEqual(events.map((e) => e.id), ['done']);
  assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.completed, false);
  assert.equal(notificationPreferences({ completed: true }).completed, true);
});

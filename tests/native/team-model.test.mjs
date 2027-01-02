import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { translationResources } from '../../src/i18n/catalog.ts';
import {
  computeCoordinationOverhead,
  createDraftMemberId,
  detectTaskCycle,
  filterAndSortTeamTasks,
  taskIssue,
  inferRolePresetId,
  suggestTeamMembers,
  TEAM_COMBOS,
  TEAM_ROLES,
  ORCHESTRATION_MODES,
  SKIP_TASK_MODES,
  teamOrchestrationMode,
  isTeamActive,
  isTeamRestartInterrupted,
  isMemberInterruptedResumable,
  canMemberResumeNative,
  resolveMemberDisplayState,
  memberSupportsModelOverride,
  partitionTeamsByLifecycle,
  splitMultilineList,
  utf8ByteLength,
  validateTeamDraft,
} from '../../src/features/team/teamModel.ts';
import {
  aggregateTeamChanges,
  collectTeamChangeTargets,
  createDirectoryChangesRuntime,
  evaluateKanbanTransition,
  filterActivityItems,
  groupTasksIntoKanban,
  isValidActivityTimestamp,
  KANBAN_COLUMNS,
  kanbanColumnForStatus,
  syncDirectoryChangeEntries,
  teamAttentionReason,
} from '../../src/features/team/workspace/workspaceModel.ts';
import {
  beginLocalCleanupRun,
  buildTeamCleanupCandidates,
  closeLocalCleanupScope,
  createLocalCleanupScope,
  EMPTY_WORKTREE_CLEANUP_STATE,
  executeWorktreeCleanupBatch,
  isOwnSoleRunningSession,
  planWorktreeCleanup,
  switchLocalCleanupScope,
} from '../../src/features/sessions/worktreeCleanup.ts';
import {
  buildBusinessRepositoryOptions,
  buildLocalWorkspaceOptions,
  buildRemoteWorkspaceOptions,
  findLocalWorkspaceValue,
  resolveLocalWorkspaceSelection,
} from '../../src/features/sessions/workspaceOptions.ts';

test('detectTaskCycle rejects direct, 2-node, and 3-node cycles while allowing DAGs', () => {
  assert.equal(
    detectTaskCycle([
      { key: 't1', dependsOn: [] },
      { key: 't2', dependsOn: ['t1'] },
      { key: 't3', dependsOn: ['t1', 't2'] },
    ]),
    null,
  );

  const selfCycle = detectTaskCycle([{ key: 't1', dependsOn: ['t1'] }]);
  assert.ok(selfCycle && selfCycle.includes('t1'));

  const pairCycle = detectTaskCycle([
    { key: 't1', dependsOn: ['t2'] },
    { key: 't2', dependsOn: ['t1'] },
  ]);
  assert.ok(pairCycle && pairCycle.length >= 2);

  const triCycle = detectTaskCycle([
    { key: 't1', dependsOn: ['t3'] },
    { key: 't2', dependsOn: ['t1'] },
    { key: 't3', dependsOn: ['t2'] },
  ]);
  assert.ok(triCycle && triCycle.includes('t1'));
});

test('a 20,000 task chain and a deep cycle use no recursive call stack', () => {
  const chain = Array.from({ length: 20_000 }, (_, index) => ({
    key: String(index), dependsOn: [String(index + 1)],
  }));
  assert.equal(detectTaskCycle(chain), null);
  chain.at(-1).dependsOn = ['19997'];
  assert.deepEqual(detectTaskCycle(chain), ['19997', '19998', '19999', '19997']);
});

test('validateTeamDraft catches missing fields, bad guardrails, and task cycles', () => {
  const emptyIssues = validateTeamDraft({ name: '   ', members: [] });
  assert.ok(emptyIssues.some((i) => i.kind === 'empty_name'));
  assert.ok(emptyIssues.some((i) => i.kind === 'no_members'));
  assert.ok(emptyIssues.some((i) => i.kind === 'empty_workspace'));
  assert.ok(emptyIssues.some((i) => i.kind === 'missing_goal'));

  const cyclicIssues = validateTeamDraft({
    name: 'Auth Refactor',
    maxConcurrency: 2,
    maxAutoRounds: 6,
    maxGateRetries: 2,
    costBudgetUsd: 5,
    members: [
      { name: 'Lead', isLead: true, toolId: 'cli-a', launchMode: 'acp' },
      { name: 'Worker', isLead: false, toolId: 'cli-b', launchMode: 'terminal' },
    ],
    tasks: [
      { clientKey: 'a', title: 'Task A', dependsOn: ['b'] },
      { clientKey: 'b', title: 'Task B', dependsOn: ['a'] },
    ],
  });
  assert.ok(cyclicIssues.some((i) => i.kind === 'task_cycle'));

  const validIssues = validateTeamDraft({
    name: 'Auth Refactor',
    workspaceDir: '/repo',
    maxConcurrency: 3,
    maxAutoRounds: 6,
    maxGateRetries: 2,
    costBudgetUsd: 10,
    members: [
      { name: 'Lead', isLead: true, toolId: 'cli-a', launchMode: 'acp' },
      { name: 'Worker', isLead: false, toolId: 'cli-b', launchMode: 'terminal' },
    ],
    tasks: [
      { clientKey: 't1', title: 'Plan', dependsOn: [] },
      { clientKey: 't2', title: 'Implement', dependsOn: ['t1'] },
    ],
  });
  assert.deepEqual(validIssues, []);
});

// Shared-root, worktree and glob matching now run in Rust for both the board
// and the scheduler (board_and_dispatch_share_glob_conflicts_without_rewriting_ready_tasks).
test('task drafts reject absolute, multiline, parent and excessive path declarations', () => {
  const check = (...ownedPaths) => taskIssue({ title: 'Task', ownedPaths }, []);
  assert.equal(check('./src/auth/*', 'src/authz/role.ts', 'src/*.d.ts'), null);
  for (const bad of ['/tmp/out', '\\\\host\\out', 'C:\\out', './D:out', 'a\0b', 'a\nb', 'a/ .. /b', 'a'.repeat(4097)]) {
    assert.equal(check(bad), 'invalid_task_paths', bad);
  }
  assert.equal(check(...Array.from({ length: 17 }, (_, i) => String(i) + 'a'.repeat(4000))), 'invalid_task_paths');
});

test('filterAndSortTeamTasks prioritizes waiting_human > verifying > in_progress > ready > completed', () => {
  const tasks = [
    { id: '1', title: 'Done', goal: '', status: 'completed', priority: 10, assignedMemberId: 'm1', claimedByMemberId: null, ownedPaths: [], createdAt: 1 },
    { id: '2', title: 'Ready', goal: '', status: 'ready', priority: 0, assignedMemberId: 'm1', claimedByMemberId: null, ownedPaths: ['src/a.ts'], createdAt: 2 },
    { id: '3', title: 'Needs human', goal: '', status: 'waiting_human', priority: 0, assignedMemberId: 'm2', claimedByMemberId: null, ownedPaths: [], createdAt: 3 },
    { id: '4', title: 'Verifying', goal: '', status: 'verifying', priority: 0, assignedMemberId: 'm1', claimedByMemberId: null, ownedPaths: [], createdAt: 4 },
  ];
  const ordered = filterAndSortTeamTasks(tasks);
  assert.deepEqual(ordered.map((t) => t.id), ['3', '4', '2', '1']);

  const filtered = filterAndSortTeamTasks(tasks, { memberId: 'm1', query: 'src/a.ts' });
  assert.deepEqual(filtered.map((t) => t.id), ['2']);
});

test('computeCoordinationOverhead and splitMultilineList read totals and lists', () => {
  const summary = computeCoordinationOverhead({
    team: { status: 'active', costBudgetUsd: 2.0, estimatedCostUsd: 2.5 },
    members: [],
    tasks: [],
    activeLeases: [],
    mailbox: [],
    metrics: {
      autoWakeCount: 5,
      mailboxCount: 9,
      retryCount: 2,
      totalTokens: 12000,
      estimatedCostUsd: 2.5,
      totalTasks: 4,
      readyTasks: 1,
      blockedTasks: 0,
      activeTasks: 1,
      waitingHumanTasks: 0,
      completedTasks: 2,
      failedTasks: 0,
      activeLeases: 1,
    },
  });
  assert.equal(summary.progressPct, 50);
  assert.equal(summary.budgetExceeded, true);
  assert.equal(isTeamActive({ status: 'active' }), true);
  assert.equal(isTeamActive({ status: 'disbanded' }), false);
  assert.deepEqual(splitMultilineList('src/a.ts, src/b.ts\nsrc/c.ts'), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
  assert.equal(utf8ByteLength('你好'), 6);
});

const text = (language) => (role) => {
  const words = translationResources[language].translation.sessions;
  return { name: words[`teamRole_${role}`], prompt: words[`teamRolePrompt_${role}`] };
};
const cli = (id, acp, extra = {}) => ({ id, name: id.toUpperCase(), launchForm: 'terminal', acp: { state: acp }, ...extra });

test('a combination is filled by what the CLIs can do, never with more permission than asking', () => {
  const tools = [cli('t', 'unsupported'), cli('a', 'supported'), cli('desk', 'supported', { launchForm: 'desktop' }), cli('b', 'supported'), cli('c', 'supported'), cli('old', 'supported', { launch: { state: 'unsupported' } })];
  const suggest = (combo, list, extra) => suggestTeamMembers(combo, list, { text: text('zh'), ...extra });
  const review = suggest('review', tools, { preferredToolId: 'b', ids: ['1', '2', '3'] });
  assert.deepEqual(review.map(({ id, name, role, toolId, isLead, sharedDirectory }) => [id, name, role, toolId, isLead, sharedDirectory]), [
    ['1', '规划', '规划', 'b', true, true], ['2', '实现', '实现', 'a', false, false], ['3', '复核', '复核', 'c', false, true],
  ]);
  assert.deepEqual(suggest('research', tools).map(({ name, sharedDirectory }) => [name, sharedDirectory]), [['规划', true], ['调研 1', true], ['调研 2', true]]);
  assert.deepEqual(suggest('split', tools).map(({ name, sharedDirectory }) => [name, sharedDirectory]), [['规划', true], ['前端', false], ['后端', false]]);
  // A terminal has to fetch its tasks, so it is only used where no CLI can hold a conversation.
  assert.deepEqual(suggest('review', [cli('t', 'unsupported'), cli('a', 'supported')], { preferredToolId: 't' }).map((item) => item.toolId), ['a', 'a', 'a']);
  const terminal = suggest('review', [cli('t', 'unsupported')], { worktrees: false });
  assert.deepEqual(terminal.map((item) => [item.toolId, item.launchMode, item.permissionProfile, item.sharedDirectory]), Array(3).fill(['t', 'terminal', 'manual', true]));
  assert.ok(review.every((item) => item.launchMode === 'acp' && item.permissionProfile === 'workspace_safe'));
  assert.deepEqual(suggest('review', []), []);
});

test('the roles are named in the language of the interface and recognized in every one', async () => {
  const { chooseReviewer } = await import('../../src/features/team/taskDraft.ts');
  for (const language of ['zh', 'en']) for (const role of TEAM_ROLES) {
    const { name, prompt } = text(language)(role);
    assert.equal(inferRolePresetId(name), role);
    assert.ok(prompt.length > 20 && utf8ByteLength(prompt) <= 4096 && utf8ByteLength(name) <= 64);
  }
  const members = suggestTeamMembers('review', [cli('a', 'supported')], { ids: ['p', 'w', 'r'], text: text('zh') });
  assert.equal(chooseReviewer(members, 'w'), 'r');
});

test('createDraftMemberId, inferRolePresetId, and Reviewer verification gate validation work accurately', () => {
  const id1 = createDraftMemberId();
  const id2 = createDraftMemberId();
  assert.ok(id1.length > 0 && id2.length > 0 && id1 !== id2);

  assert.equal(inferRolePresetId('Planner / Lead'), 'planner');
  assert.equal(inferRolePresetId('Worker'), 'worker');
  assert.equal(inferRolePresetId('Reviewer'), 'reviewer');
  assert.equal(inferRolePresetId('Security Auditor'), 'custom');

  const badReviewerIssues = validateTeamDraft({
    name: 'Review Team',
    members: [
      { id: 'm-lead', name: 'Lead', isLead: true, toolId: 'cli-a', launchMode: 'acp' },
      { id: 'm-rev', name: 'Reviewer', isLead: false, toolId: 'cli-b', launchMode: 'acp' },
    ],
    tasks: [
      {
        clientKey: 't1',
        title: 'Audit changes',
        verificationGate: { kind: 'reviewer', reviewerMemberId: 'missing-id' },
      },
    ],
  });
  assert.ok(badReviewerIssues.some((i) => i.kind === 'missing_reviewer_member'));

  const okReviewerIssues = validateTeamDraft({
    name: 'Review Team',
    workspaceDir: '/repo',
    members: [
      { id: 'm-lead', name: 'Lead', isLead: true, toolId: 'cli-a', launchMode: 'acp' },
      { id: 'm-rev', name: 'Reviewer', isLead: false, toolId: 'cli-b', launchMode: 'acp' },
    ],
    tasks: [
      {
        clientKey: 't1',
        title: 'Audit changes',
        verificationGate: { kind: 'reviewer', reviewerMemberId: 'm-rev', instructions: 'Verify edge cases' },
      },
    ],
  });
  assert.deepEqual(okReviewerIssues, []);
});

test('verification argv preserves quotes, paths, empty arguments and never drops a broken gate', async () => {
  const { editTask, formatCommand, parseGateCommand, taskInput } = await import('../../src/features/team/taskDraft.ts');
  assert.deepEqual(parseGateCommand('"C:\\Test Tools\\check.exe" "--name=one two" \'a b\' "" c\\ d'), [
    'C:\\Test Tools\\check.exe', '--name=one two', 'a b', '', 'c d',
  ]);
  for (const raw of [' ', 'cmd "bad', 'cmd \'bad', 'cmd\nanother', '"" arg', 'x\0y']) {
    assert.equal(parseGateCommand(raw), null);
    const input = taskInput({ ...editTask('t1'), title: 'check', gateKind: 'command', gateCommand: raw });
    assert.ok(validateTeamDraft({ name: 'team', tasks: [input] }).some((i) => i.kind === 'invalid_gate_command'));
  }
  const gate = { kind: 'command', command: 'C:\\Tools\\check.exe', args: ['hi "a"', "can't", '', 'two words', '\\\\local\\a', '中 文', 'a\tb'], cwd: 'src', timeoutSecs: 64 };
  assert.deepEqual(parseGateCommand(formatCommand(gate)), [gate.command, ...gate.args]);
  const edited = editTask('t1', { title: 'task', ownedPaths: ['lib/x.ts'], acceptanceCriteria: ['Keep A, B', 'C'], verificationGate: gate });
  assert.deepEqual(taskInput(edited).verificationGate, gate);
  assert.deepEqual(taskInput(edited).acceptanceCriteria, ['Keep A, B', 'C']);
  const imported = { title: 'Imported', ownedPaths: ['src/a,b.ts', 'lib/x.ts'], acceptanceCriteria: ['one\ncontinued', 'two'] };
  const rename = { ...editTask('id', imported), title: 'Renamed' };
  assert.deepEqual(taskInput(rename).ownedPaths, imported.ownedPaths);
  assert.deepEqual(taskInput(rename).acceptanceCriteria, imported.acceptanceCriteria);
  assert.deepEqual(taskInput({ ...rename, ownedPathsRaw: 'src/a,c.ts\nlib/y.ts' }).ownedPaths, ['src/a,c.ts', 'lib/y.ts']);
});

test('member, guardrail and reviewer validation cannot silently bypass workspace and cost limits', async () => {
  const { chooseReviewer } = await import('../../src/features/team/taskDraft.ts');
  const { invalidTeamLimit, taskIssue, wakeLimitReached, formatReportedUsd } = await import('../../src/features/team/teamModel.ts');
  const members = [
    { id: 'planner', isLead: true, name: 'Plan', toolId: 'tool-1' },
    { id: 'reviewer', role: 'Reviewer', name: 'Review', toolId: 'tool-2' },
  ];
  assert.equal(chooseReviewer(members, ''), 'reviewer');
  assert.equal(chooseReviewer(members, 'reviewer', 'reviewer'), 'planner');
  const task = { title: 'Task', assignedMemberId: 'reviewer', verificationGate: { kind: 'reviewer', reviewerMemberId: 'reviewer' } };
  assert.equal(taskIssue(task, members), 'missing_reviewer_member');
  assert.equal(taskIssue({ ...task, assignedMemberId: 'planner' }, members), null);
  for (const size of [1024, 1025]) {
    assert.equal(taskIssue({
      ...task, assignedMemberId: 'planner',
      verificationGate: { ...task.verificationGate, instructions: '🟢'.repeat(size) },
    }, members), size === 1024 ? null : 'invalid_task_size');
  }
  assert.equal(taskIssue({ title: 'Task', ownedPaths: ['src/../y'] }, members), 'invalid_task_paths');
  assert.equal(taskIssue({ title: '任'.repeat(81) }, members), 'invalid_task_size');
  for (const maxTotalWakes of [0, 1.2, -1, Number.NaN, 2 ** 32]) {
    assert.equal(invalidTeamLimit({ maxTotalWakes }), 'maxTotalWakes');
    assert.ok(validateTeamDraft({ name: 'team', members, config: { maxTotalWakes } })
      .some((item) => item.kind === 'invalid_guardrail' && item.field === 'maxTotalWakes'));
  }
  assert.equal(invalidTeamLimit({ maxTotalWakes: null, costBudgetUsd: 0.00002 }), null);
  assert.equal(wakeLimitReached({ config: { maxTotalWakes: 2 }, autoWakeCount: 2 }), true);
  assert.equal(wakeLimitReached({ config: {}, autoWakeCount: 203 }), false);
  assert.equal(formatReportedUsd(0), '—');
  assert.equal(formatReportedUsd(0.00002), '$0.00002');
});

test('duplicate, stale and foreign usage updates preserve absolute totals and leave task bodies intact', async () => {
  const { mergeTeamUsage } = await import('../../src/features/team/teamModel.ts');
  const initial = {
    team: { estimatedCostUsd: 2 }, metrics: { totalTokens: 90, estimatedCostUsd: 2 },
    members: [{ id: 'one', tokensUsed: 70, estimatedCostUsd: 1 }, { id: 'two', tokensUsed: 20, estimatedCostUsd: 1 }],
    tasks: [{ id: 'task' }], mailbox: [],
  };
  const current = { memberId: 'two', tokensUsed: 120, estimatedCostUsd: 1.1, teamCostUsd: 2.1 };
  const stale = { memberId: 'two', tokensUsed: 40, estimatedCostUsd: 1.03, teamCostUsd: 2.03 };
  const result = mergeTeamUsage(initial, [current, stale, { ...current, memberId: 'other', teamCostUsd: 50 }]);
  assert.equal(result.metrics.totalTokens, 190);
  assert.equal(result.team.estimatedCostUsd, 2.1);
  assert.equal(initial.members[1].tokensUsed, 20);
  assert.equal(result.tasks, initial.tasks);
  assert.equal(mergeTeamUsage(result, [current, stale]), result);
});

test('pair preset, orchestration modes, skip modes, lifecycle partition and stalled limit validation', async () => {
  const { invalidTeamLimit } = await import('../../src/features/team/teamModel.ts');
  assert.ok(TEAM_COMBOS.some((combo) => combo.id === 'pair'));
  assert.deepEqual(ORCHESTRATION_MODES, ['auto', 'semi_auto', 'manual']);
  assert.deepEqual(SKIP_TASK_MODES, ['bypass', 'cascade_cancel']);

  const tools = [cli('a', 'supported'), cli('b', 'supported')];
  const pair = suggestTeamMembers('pair', tools, { text: text('zh'), ids: ['m1', 'm2'] });
  assert.deepEqual(
    pair.map(({ id, name, isLead, toolId, sharedDirectory }) => [id, name, isLead, toolId, sharedDirectory]),
    [['m1', '实现', true, 'a', false], ['m2', '复核', false, 'b', true]],
  );
  const pairNoGit = suggestTeamMembers('pair', tools, { text: text('zh'), worktrees: false });
  assert.equal(pairNoGit[0].sharedDirectory, true);

  assert.equal(teamOrchestrationMode({ config: { orchestrationMode: 'semi_auto' } }), 'semi_auto');
  assert.equal(teamOrchestrationMode({ config: { orchestrationMode: 'manual' } }), 'manual');
  assert.equal(teamOrchestrationMode({ config: {} }), 'auto');
  assert.equal(teamOrchestrationMode(null), 'auto');

  assert.equal(invalidTeamLimit({ stalledTaskMinutes: 15 }), null);
  assert.equal(invalidTeamLimit({ stalledTaskMinutes: null }), null);
  for (const bad of [0, -5, 1.5, 1441]) {
    assert.equal(invalidTeamLimit({ stalledTaskMinutes: bad }), 'stalledTaskMinutes');
  }

  const { active, archived } = partitionTeamsByLifecycle([
    { id: 't1', status: 'completed', updatedAt: 10 },
    { id: 't2', status: 'active', updatedAt: 20 },
    { id: 't3', status: 'disbanded', updatedAt: 30 },
    { id: 't4', status: 'paused', updatedAt: 40 },
    { id: 't5', status: 'failed', updatedAt: 5 },
  ]);
  assert.deepEqual(active.map((t) => t.id), ['t4', 't2']);
  assert.deepEqual(archived.map((t) => t.id), ['t3', 't1', 't5']);
});

test('restart-interrupted member state is distinguished from not_started and protected by sessionsRead', () => {
  const fresh = { status: 'idle', sessionId: null, lastSessionId: null, nativeSessionId: null };
  const interruptedNative = { status: 'paused', sessionId: null, lastSessionId: 'old-s', nativeSessionId: 'nat-1' };
  const interruptedDegraded = { status: 'paused', sessionId: null, lastSessionId: 'old-s', nativeSessionId: null };
  const manualPaused = { status: 'paused', sessionId: null, lastSessionId: null, nativeSessionId: null };

  assert.equal(isTeamRestartInterrupted({ status: 'paused', config: { preRestartActive: true } }), true);
  assert.equal(isTeamRestartInterrupted({ status: 'paused', config: {} }), false);
  assert.equal(isTeamRestartInterrupted({ status: 'completed', config: { preRestartActive: true } }), false);
  assert.equal(teamAttentionReason({ status: 'paused', config: { preRestartActive: true } }, false), 'interrupted');

  assert.equal(isMemberInterruptedResumable(fresh, false), false);
  assert.equal(isMemberInterruptedResumable(interruptedNative, true), true);
  assert.equal(canMemberResumeNative(interruptedNative), true);
  assert.equal(canMemberResumeNative(interruptedDegraded), false);

  assert.equal(resolveMemberDisplayState({ member: fresh }), 'not_started');
  assert.equal(resolveMemberDisplayState({ member: interruptedNative, teamInterrupted: true }), 'interrupted_resumable');
  assert.equal(resolveMemberDisplayState({ member: interruptedDegraded, teamInterrupted: false }), 'interrupted_resumable');
  assert.equal(resolveMemberDisplayState({ member: manualPaused, teamInterrupted: false }), 'paused');

  // When sessionsRead is loading or failed, a bound member whose session isn't in sessionsById must never read as stopped/not_started.
  const bound = { status: 'idle', sessionId: 's-1', lastSessionId: 's-1', nativeSessionId: 'nat-1' };
  assert.equal(resolveMemberDisplayState({ member: bound, session: null, sessionsRead: 'loading' }), 'unknown');
  assert.equal(resolveMemberDisplayState({ member: bound, session: null, sessionsRead: 'failed' }), 'unknown');
  assert.equal(resolveMemberDisplayState({ member: bound, session: null, sessionsRead: 'known' }), 'stopped');
  assert.equal(
    resolveMemberDisplayState({ member: bound, session: { running: true }, sessionsRead: 'known', snapshot: { state: 'running', pending: [] } }),
    'busy',
  );
  assert.equal(
    resolveMemberDisplayState({ member: bound, session: { running: true }, sessionsRead: 'known', snapshot: { state: 'ready', pending: [{}] } }),
    'waiting_approval',
  );

  // Model override support check for ACP vs terminal adapters.
  assert.deepEqual(memberSupportsModelOverride({ projectModelOverride: false }, 'acp'), { supported: true, reason: 'acp_initial_setting' });
  assert.deepEqual(memberSupportsModelOverride({ projectModelOverride: true }, 'terminal'), { supported: true, reason: 'adapter_flag' });
  assert.deepEqual(memberSupportsModelOverride({ projectModelOverride: false }, 'terminal'), { supported: false, reason: 'terminal_unsupported' });
});

test('kanban groups tasks into four columns and enforces legal state transitions', () => {
  assert.deepEqual(KANBAN_COLUMNS, ['todo', 'in_progress', 'review', 'done']);
  const statuses = ['pending', 'blocked', 'ready', 'in_progress', 'verifying', 'waiting_human', 'failed', 'paused', 'completed', 'cancelled'];
  const columns = groupTasksIntoKanban(statuses.map((status) => ({ id: status, status })));
  assert.deepEqual(columns.todo.map((t) => t.id), ['pending', 'blocked', 'ready']);
  assert.deepEqual(columns.in_progress.map((t) => t.id), ['in_progress']);
  assert.deepEqual(columns.review.map((t) => t.id), ['verifying', 'waiting_human', 'failed', 'paused']);
  assert.deepEqual(columns.done.map((t) => t.id), ['completed', 'cancelled']);
  assert.equal(kanbanColumnForStatus('verifying'), 'review');

  const row = (status, extra = {}) => ({
    status,
    startedAt: null,
    claimedByMemberId: null,
    gateKind: null,
    openDependencies: 0,
    ...extra,
  });

  assert.deepEqual(evaluateKanbanTransition(row('ready'), 'in_progress'), { allowed: true, action: 'dispatch' });
  assert.deepEqual(evaluateKanbanTransition(row('blocked', { openDependencies: 1 }), 'in_progress'), { allowed: false, reason: 'blocked_dependencies' });
  assert.deepEqual(
    evaluateKanbanTransition(row('verifying', { startedAt: 10, claimedByMemberId: 'm1', gateKind: 'command' }), 'done'),
    { allowed: true, action: 'release' },
  );
  assert.deepEqual(
    evaluateKanbanTransition(row('verifying', { startedAt: 10, claimedByMemberId: 'm1', gateKind: null }), 'done'),
    { allowed: false, reason: 'no_gate_to_release' },
  );
  assert.deepEqual(evaluateKanbanTransition(row('failed'), 'todo'), { allowed: true, action: 'retry' });
  assert.deepEqual(evaluateKanbanTransition(row('paused'), 'todo'), { allowed: true, action: 'retry' });
  assert.deepEqual(evaluateKanbanTransition(row('ready'), 'done'), { allowed: true, action: 'skip' });
  assert.deepEqual(evaluateKanbanTransition(row('in_progress'), 'todo'), { allowed: false, reason: 'cannot_move_in_progress' });
  assert.deepEqual(evaluateKanbanTransition(row('ready'), 'todo'), { allowed: false, reason: 'same_column' });
  assert.deepEqual(evaluateKanbanTransition(row('ready'), 'in_progress', { readOnly: true }), { allowed: false, reason: 'read_only' });
});

test('multi-directory change aggregation deduplicates shared dirs and flags cross-worktree same-file conflicts', () => {
  const team = { workspaceDir: '/repo' };
  const members = [
    { id: 'lead', name: '规划', worktreePath: null, sharedDirectory: true },
    { id: 'rev', name: '复核', worktreePath: '/repo', sharedDirectory: true },
    { id: 'fe', name: '前端', worktreePath: '/repo/.wt/fe', sharedDirectory: false },
    { id: 'be', name: '后端', worktreePath: '/repo/.wt/be', sharedDirectory: false },
  ];

  const targets = collectTeamChangeTargets(team, members);
  assert.equal(targets.length, 3);
  assert.deepEqual(targets[0].memberIds, ['lead', 'rev']);

  const change = (path, additions, deletions) => ({
    path, oldPath: null, status: 'modify', staged: false, unstaged: true, additions, deletions,
  });
  const changesByDir = {
    '/repo': { available: true, reason: null, branch: 'main', truncated: false, files: [change('README.md', 3, 1)] },
    '/repo/.wt/fe': { available: true, reason: null, branch: 'team/fe', truncated: false, files: [change('src/shared.ts', 12, 2), change('src/ui.tsx', 20, 0)] },
    '/repo/.wt/be': { available: true, reason: null, branch: 'team/be', truncated: false, files: [change('src/shared.ts', 5, 1), change('src/api.ts', 8, 4)] },
  };

  const all = aggregateTeamChanges(team, members, changesByDir);
  assert.deepEqual(all.conflictPaths, ['src/shared.ts']);
  assert.equal(all.totalFiles, 5);
  assert.equal(all.totalAdditions, 48);
  assert.equal(all.totalDeletions, 8);
  // Conflicted rows appear first with the other conflicting member named.
  assert.equal(all.files[0].path, 'src/shared.ts');
  assert.equal(all.files[0].crossWorktreeConflict, true);
  const feShared = all.files.find((f) => f.path === 'src/shared.ts' && f.memberIds.includes('fe'));
  assert.deepEqual(feShared.conflictingMemberNames, ['后端']);
  // Shared directory README.md touched by lead+rev in the same dir is NOT a cross-worktree conflict.
  const readme = all.files.find((f) => f.path === 'README.md');
  assert.equal(readme.crossWorktreeConflict, false);

  // Per-member stats stay accurate even when viewing a filtered subset.
  const onlyFe = aggregateTeamChanges(team, members, changesByDir, { memberId: 'fe' });
  assert.equal(onlyFe.files.length, 2);
  assert.equal(onlyFe.files[0].crossWorktreeConflict, true);
  assert.deepEqual(onlyFe.files[0].conflictingMemberNames, ['后端']);
  assert.equal(onlyFe.byMember.be.changedFiles, 2);
  assert.equal(onlyFe.byMember.lead.changedFiles, 1);
});

test('high-SNR activity filtering collapses mechanical system prompts and validates timestamps', () => {
  const items = [
    { kind: 'message', at: 10, message: { id: 'm1', kind: 'handoff', fromMemberId: null, taskId: 't1' }, task: null },
    { kind: 'message', at: 20, message: { id: 'm2', kind: 'system', fromMemberId: null, taskId: null }, task: null },
    { kind: 'message', at: 30, message: { id: 'm3', kind: 'direct', fromMemberId: null, taskId: null }, task: null },
    { kind: 'message', at: 40, message: { id: 'm4', kind: 'gate_feedback', fromMemberId: null, taskId: 't1' }, task: null },
    { kind: 'task_completed', at: 50, task: { id: 't1', title: 'T1', status: 'completed' }, memberId: 'w', summary: 'done' },
  ];
  const compact = filterActivityItems(items, { showSystem: false });
  assert.equal(compact.hiddenSystemCount, 2);
  assert.deepEqual(compact.visible.map((i) => (i.kind === 'message' ? i.message.id : i.kind)), ['m3', 'm4', 'task_completed']);

  const expanded = filterActivityItems(items, { showSystem: true });
  assert.equal(expanded.hiddenSystemCount, 0);
  assert.equal(expanded.visible.length, 5);

  const userOnly = filterActivityItems(items, { kind: 'user' });
  assert.deepEqual(userOnly.visible.map((i) => i.message.id), ['m3']);

  assert.equal(isValidActivityTimestamp(1700000000000), true);
  for (const bad of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(isValidActivityTimestamp(bad), false);
  }
});

test('shared worktreeCleanup plans team worktrees, protects root, and enforces anti-race re-inspection', async () => {
  const team = { workspaceDir: '/repo' };
  const candidates = buildTeamCleanupCandidates(team, [
    { id: 'lead', name: '规划', sessionId: null, worktreePath: '/repo', sharedDirectory: true },
    { id: 'w1', name: '前端', sessionId: null, worktreePath: '/repo/.wt/w1', sharedDirectory: false },
    { id: 'w2', name: '后端', sessionId: 's2', worktreePath: '/repo/.wt/w2', sharedDirectory: false },
    { id: 'bad', name: '误配置', sessionId: null, worktreePath: '/repo', sharedDirectory: false },
  ]);
  assert.deepEqual(candidates.map((c) => c.id), ['w1', 'w2', 'bad']);

  const mkInspection = (worktreePath, extra = {}) => ({
    managed: true,
    worktreePath,
    mainCheckout: '/repo',
    branch: 'team/x',
    missing: false,
    otherRunningSessions: [],
    dirtyFiles: [],
    unmergedCommits: [],
    cleanAndMerged: true,
    detail: null,
    ...extra,
  });

  const plan = planWorktreeCleanup(candidates, {
    w1: mkInspection('/repo/.wt/w1', { dirtyFiles: ['src/a.ts'], cleanAndMerged: false }),
    w2: mkInspection('/repo/.wt/w2', { otherRunningSessions: ['s2'] }),
    bad: mkInspection('/repo'),
  });
  assert.equal(plan.find((p) => p.id === 'w1').requiresForceConfirm, true);
  assert.equal(plan.find((p) => p.id === 'w2').blockedReason, 'other_sessions_running');
  assert.equal(isOwnSoleRunningSession(plan.find((p) => p.id === 'w2')), true);
  assert.equal(plan.find((p) => p.id === 'bad').blockedReason, 'protected_worktree');

  // Unconfirmed dirty worktree is rejected before any IPC call.
  const reports = [];
  const cleaned = [];
  const unconfirmedRun = await executeWorktreeCleanupBatch({
    targets: [plan[0]],
    confirmed: new Set(),
    port: {
      inspect: async () => { throw new Error('must not inspect unconfirmed'); },
      remove: async () => { throw new Error('must not remove unconfirmed'); },
      closeSession: async () => {},
    },
    texts: { changed: 'changed', confirm: (name) => `confirm ${name}` },
    isAllowed: () => true,
    onReport: (item, outcome, detail) => reports.push([item.id, outcome, detail]),
  });
  assert.equal(unconfirmedRun.ok, false);
  assert.equal(unconfirmedRun.unconfirmed.id, 'w1');

  // Re-inspection drift (new dirty file added after consent) blocks deletion safely.
  let removeCalled = 0;
  await executeWorktreeCleanupBatch({
    targets: [plan[0]],
    confirmed: new Set(['w1']),
    port: {
      inspect: async () => mkInspection('/repo/.wt/w1', { dirtyFiles: ['src/a.ts', 'src/b.ts'], cleanAndMerged: false }),
      remove: async () => { removeCalled += 1; return { removed: true }; },
      closeSession: async () => {},
      onCleaned: (ids) => cleaned.push(...ids),
    },
    texts: { changed: 'changed', confirm: (name) => name },
    isAllowed: () => true,
    onReport: (item, outcome, detail) => reports.push([item.id, outcome, detail]),
  });
  assert.equal(removeCalled, 0);
  assert.deepEqual(reports, [['w1', 'failed', 'changed']]);

  // Matching inspection removes worktree and notifies onCleaned.
  reports.length = 0;
  await executeWorktreeCleanupBatch({
    targets: [plan[0]],
    confirmed: new Set(['w1']),
    port: {
      inspect: async () => mkInspection('/repo/.wt/w1', { dirtyFiles: ['src/a.ts'], cleanAndMerged: false }),
      remove: async (_path, confirm) => { assert.equal(confirm, true); return { removed: true }; },
      closeSession: async () => {},
      onCleaned: (ids) => cleaned.push(...ids),
    },
    texts: { changed: 'changed', confirm: (name) => name },
    isAllowed: () => true,
    onReport: (item, outcome, detail) => reports.push([item.id, outcome, detail]),
  });
  assert.deepEqual(reports, [['w1', 'removed', undefined]]);
  assert.deepEqual(cleaned, ['w1']);
});

test('shared workspaceOptions builds grouped local/remote options and resolves paths without launcherOpen gating', () => {
  const businessWorkspaces = [
    {
      id: 'ws-1',
      name: 'Core Platform',
      revision: 1,
      manifestPath: null,
      manifestRevision: null,
      error: null,
      repositories: [
        {
          id: 'r-normal',
          name: 'api',
          favorite: false,
          locations: [{ id: 'l1', hostId: 'local', path: '/work/api', projectId: 'p-api', targetId: null, available: true, kind: 'repository', reason: null, worktrees: [{ path: '/work/api', branch: 'main', name: 'api' }] }],
        },
        {
          id: 'r-fav',
          name: 'web',
          favorite: true,
          locations: [{
            id: 'l2', hostId: 'local', path: '/work/web', projectId: 'p-web', targetId: null, available: true, kind: 'repository', reason: null,
            worktrees: [
              { path: '/work/web', branch: 'main', name: 'web' },
              { path: '/work/web-wt', branch: 'feat/x', name: 'web-wt' },
            ],
          }],
        },
      ],
    },
  ];
  const bizOptions = buildBusinessRepositoryOptions(businessWorkspaces, { mainCheckout: 'main', worktreeKind: 'worktree' });
  // Favorite repo comes first with main checkout + attached worktree.
  assert.deepEqual(bizOptions.map((o) => [o.value, o.worktree]), [
    ['custom:/work/web', false],
    ['custom:/work/web-wt', true],
    ['custom:/work/api', false],
  ]);

  const availableProjects = [
    { id: 'p-web', name: 'web', path: '/work/web', workspaceBacked: true },
    { id: 'p-solo', name: 'solo', path: '/work/solo', workspaceBacked: false },
  ];
  const teamOptions = buildLocalWorkspaceOptions({
    businessRepositoryOptions: bizOptions,
    availableProjects,
    includeHome: false,
    customFolderPath: '/tmp/scratch',
  });
  assert.equal(teamOptions.some((o) => o.value === '__home'), false);
  assert.equal(teamOptions.some((o) => o.value === 'group:ws-1' && o.group), true);
  assert.equal(teamOptions.some((o) => o.value === 'project:p-web'), false);
  assert.equal(teamOptions.some((o) => o.value === 'project:p-solo'), true);
  assert.equal(teamOptions.some((o) => o.value === 'custom:/tmp/scratch'), true);

  assert.deepEqual(
    resolveLocalWorkspaceSelection('custom:/work/web-wt', { businessRepositoryOptions: bizOptions, availableProjects }),
    { directory: '/work/web-wt', projectId: 'p-web', workspaceSelection: bizOptions[1].selection },
  );
  assert.deepEqual(
    resolveLocalWorkspaceSelection('project:p-solo', { businessRepositoryOptions: bizOptions, availableProjects }),
    { directory: '/work/solo', projectId: 'p-solo', workspaceSelection: null },
  );
  assert.equal(
    findLocalWorkspaceValue('/work/web', 'p-web', { businessRepositoryOptions: bizOptions, availableProjects }),
    'custom:/work/web',
  );
  assert.equal(
    findLocalWorkspaceValue('/work/solo', null, { businessRepositoryOptions: bizOptions, availableProjects }),
    'project:p-solo',
  );

  const remoteOptions = buildRemoteWorkspaceOptions({
    targetName: 'prod',
    remoteHomePath: '/home/dev',
    availableRemoteProjects: [
      { id: 'rp1', name: 'gone-app', path: '/srv/gone' },
      { id: 'rp2', name: 'live-app', path: '/srv/live' },
    ],
    goneRemoteIds: new Set(['rp1']),
    customRemotePath: '/srv/custom',
    homeLabel: 'Home',
    goneNote: 'Missing',
  });
  assert.deepEqual(remoteOptions.map((o) => [o.value, !!o.disabled]), [
    ['__home', false],
    ['remote:rp2', false],
    ['remote:rp1', true],
    ['rpath:/srv/custom', false],
  ]);
});

test('syncDirectoryChangeEntries handles mid-flight target additions, reload races, removals, unmount, and sync throws', async () => {
  const runtime = createDirectoryChangesRuntime();
  const loadingHistory = [];
  const results = {};
  const callbacks = {
    onLoadingChange: (count) => loadingHistory.push(count),
    onDirectoryResult: (dir, value) => { results[dir] = value; },
  };
  const makeChanges = (file) => ({
    available: true,
    reason: null,
    branch: 'main',
    truncated: false,
    files: [{ path: file, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 0 }],
  });

  // 1. Mid-flight target addition (simulates new worktree or member status shift while /repo is in flight).
  const req1 = Promise.withResolvers();
  const req2 = Promise.withResolvers();
  const calls = [];
  const reader = (dir) => {
    calls.push(dir);
    return dir === '/repo' ? req1.promise : req2.promise;
  };
  const batch1 = syncDirectoryChangeEntries(runtime, [['/repo', 'busy', 0]], reader, callbacks);
  assert.equal(runtime.inFlight, 1);

  // Second effect run adds /repo/.wt/w1 with same stamp for /repo: must NOT duplicate /repo or drop req1.
  const batch2 = syncDirectoryChangeEntries(
    runtime,
    [['/repo', 'busy', 0], ['/repo/.wt/w1', 'busy', 0]],
    reader,
    callbacks,
  );
  assert.deepEqual(calls, ['/repo', '/repo/.wt/w1']);
  assert.equal(runtime.inFlight, 2);

  req1.resolve(makeChanges('src/root.ts'));
  req2.resolve(makeChanges('src/w1.ts'));
  await Promise.all([...batch1, ...batch2]);
  assert.equal(runtime.inFlight, 0);
  assert.equal(loadingHistory.at(-1), 0);
  assert.equal(results['/repo']?.files[0].path, 'src/root.ts');
  assert.equal(results['/repo/.wt/w1']?.files[0].path, 'src/w1.ts');

  // 2. Out-of-order response across reload/activitySignature shift: stale response is ignored, loading settles to 0.
  const staleReq = Promise.withResolvers();
  const freshReq = Promise.withResolvers();
  let callIdx = 0;
  const raceReader = () => (callIdx++ === 0 ? staleReq.promise : freshReq.promise);
  const pStale = syncDirectoryChangeEntries(runtime, [['/repo', 'sig1', 1]], raceReader, callbacks);
  runtime.seen.clear();
  const pFresh = syncDirectoryChangeEntries(runtime, [['/repo', 'sig1', 2]], raceReader, callbacks);
  assert.equal(runtime.inFlight, 2);

  freshReq.resolve(makeChanges('src/fresh.ts'));
  await Promise.all(pFresh);
  assert.equal(results['/repo']?.files[0].path, 'src/fresh.ts');
  assert.equal(runtime.inFlight, 1);

  staleReq.resolve(makeChanges('src/stale.ts'));
  await Promise.all(pStale);
  assert.equal(results['/repo']?.files[0].path, 'src/fresh.ts', 'stale response must never overwrite fresh result');
  assert.equal(runtime.inFlight, 0);
  assert.equal(loadingHistory.at(-1), 0);

  // 3. Removing a directory mid-flight discards late response and decrements inFlight cleanly.
  const removedReq = Promise.withResolvers();
  const pRemoved = syncDirectoryChangeEntries(runtime, [['/repo/.wt/gone', 'sig', 0]], () => removedReq.promise, callbacks);
  syncDirectoryChangeEntries(runtime, [], () => Promise.resolve(null), callbacks);
  removedReq.resolve(makeChanges('src/ghost.ts'));
  await Promise.all(pRemoved);
  assert.equal(results['/repo/.wt/gone'], undefined);
  assert.equal(runtime.inFlight, 0);

  // 4. Synchronous throw from custom reader is caught and never leaks loadingCount.
  const pThrow = syncDirectoryChangeEntries(
    runtime,
    [['/repo/.wt/err', 'sig', 0]],
    () => { throw new Error('sync boom'); },
    callbacks,
  );
  await Promise.all(pThrow);
  assert.equal(runtime.inFlight, 0);
  assert.equal(results['/repo/.wt/err'], null);

  // 5. Unmount suppresses post-unmount state callbacks.
  const unmountReq = Promise.withResolvers();
  const pUnmount = syncDirectoryChangeEntries(runtime, [['/repo/.wt/late', 'sig', 0]], () => unmountReq.promise, callbacks);
  const countBeforeUnmount = loadingHistory.length;
  runtime.mounted = false;
  unmountReq.resolve(makeChanges('src/late.ts'));
  await Promise.all(pUnmount);
  assert.equal(runtime.inFlight, 0);
  assert.equal(loadingHistory.length, countBeforeUnmount);
  assert.equal(results['/repo/.wt/late'], undefined);
});

test('useTeamWorkspace hooks wire revision into useTeamSnapshots and allow custom fetchChanges without nativeAvailable', () => {
  const src = readFileSync(new URL('../../src/features/team/workspace/useTeamWorkspace.ts', import.meta.url), 'utf8');
  assert.match(src, /const \[revision, setRevision\] = useState\(0\);/);
  assert.match(src, /useCallback\(\s*\(sessionId: string \| null \| undefined\) => \{\s*void revision;[\s\S]*?\},\s*\[readSnapshot, revision\],?\s*\)/);
  assert.match(src, /if \(!enabled \|\| \(!latestFetch\.current && !nativeAvailable\)\) return undefined;/);
  assert.doesNotMatch(src, /let alive = true;/, 'useTeamDirectoryChanges must not use per-effect alive flag');
  assert.match(src, /syncDirectoryChangeEntries\(runtimeRef\.current!/);
});

test('buildTeamCleanupCandidates filters all members sharing a cleaned normalized worktree path', () => {
  const team = { workspaceDir: '/repo' };
  const members = [
    { id: 'm1', name: 'Backend API', sessionId: null, worktreePath: '/repo/.wt/shared', sharedDirectory: false },
    { id: 'm2', name: 'API', sessionId: 's2', worktreePath: '/repo/.wt/SHARED/', sharedDirectory: false },
    { id: 'm3', name: 'Docs', sessionId: null, worktreePath: '/repo/.wt/docs', sharedDirectory: false },
  ];

  const initial = buildTeamCleanupCandidates(team, members);
  assert.equal(initial.length, 2);
  assert.equal(initial[0].id, 'm1');
  assert.equal(initial[0].label, 'Backend API · API', 'exact name dedup keeps substring member names');
  assert.equal(initial[0].sessionId, 's2');

  // After cleaning m1 (the representative id), m2 on the same normalized worktree path must NOT reappear.
  const afterM1Cleaned = buildTeamCleanupCandidates(team, members, new Set(['m1']));
  assert.deepEqual(afterM1Cleaned.map((c) => c.id), ['m3']);

  // Symmetric: if cleanedIds holds m2 instead, m1 must also be suppressed.
  const afterM2Cleaned = buildTeamCleanupCandidates(team, members, new Set(['m2']));
  assert.deepEqual(afterM2Cleaned.map((c) => c.id), ['m3']);
});

test('local worktree cleanup scope switching resets state and isolates in-flight runs across scopes and round-trips', async () => {
  const scope = createLocalCleanupScope('team-A');
  const snapshots = [];
  const onStateChange = (scopeKey, state) => snapshots.push({ scopeKey, state });

  const mkInspection = (worktreePath) => ({
    managed: true,
    worktreePath,
    mainCheckout: '/repo',
    branch: 'team/a',
    missing: false,
    otherRunningSessions: [],
    dirtyFiles: [],
    unmergedCommits: [],
    cleanAndMerged: true,
    detail: null,
  });

  const targetA1 = {
    id: 'mA1',
    label: 'A1',
    sessionId: null,
    worktreePath: '/repo/.wt/a1',
    branch: 'team/a1',
    inspection: mkInspection('/repo/.wt/a1'),
    requiresForceConfirm: false,
    blockedReason: null,
  };
  const targetA2 = {
    id: 'mA2',
    label: 'A2',
    sessionId: null,
    worktreePath: '/repo/.wt/a2',
    branch: 'team/a2',
    inspection: mkInspection('/repo/.wt/a2'),
    requiresForceConfirm: false,
    blockedReason: null,
  };

  // Start runA in team-A and pause inside remove(a1).
  const removeA1 = Promise.withResolvers();
  const cleanedEvents = [];
  let removeA2Called = 0;

  const runA = beginLocalCleanupRun(scope, onStateChange);
  assert.equal(runA.write({ running: true }), true);

  const runAPromise = (async () => {
    try {
      await executeWorktreeCleanupBatch({
        targets: [targetA1, targetA2],
        confirmed: new Set(),
        port: {
          inspect: async (path) => mkInspection(path),
          remove: async (path) => {
            if (path === targetA1.worktreePath) return removeA1.promise;
            removeA2Called += 1;
            return { removed: true };
          },
          closeSession: async () => {},
          onCleaned: (ids) => {
            if (runA.isActive()) cleanedEvents.push([...ids]);
          },
        },
        texts: { changed: 'changed', confirm: (name) => name },
        isAllowed: () => runA.isActive(),
        onReport: (item, outcome, detail = '') => {
          if (!runA.isActive()) return;
          runA.write({
            results: {
              ...runA.read().results,
              [item.id]: { label: item.label, path: item.worktreePath, outcome, detail },
            },
          });
        },
      });
    } finally {
      runA.write({ running: false });
    }
  })();

  // Wait a tick so runA reaches remove(a1).
  await Promise.resolve();
  await Promise.resolve();

  // Switch scope from team-A to team-B while runA is in flight.
  closeLocalCleanupScope(scope);
  const resetState = switchLocalCleanupScope(scope, 'team-B');
  assert.deepEqual(resetState, EMPTY_WORKTREE_CLEANUP_STATE);
  assert.equal(scope.state.running, false);

  // Start runB in team-B (so team-B is now running: true).
  const runB = beginLocalCleanupRun(scope, onStateChange);
  assert.equal(runB.write({ running: true }), true);
  assert.equal(scope.state.running, true);

  // Now resolve runA's in-flight remove(a1).
  removeA1.resolve({ removed: true });
  await runAPromise;

  // runA must NOT have touched team-B's running flag, results, onCleaned, or removed targetA2.
  assert.equal(removeA2Called, 0);
  assert.deepEqual(cleanedEvents, []);
  assert.equal(scope.scopeKey, 'team-B');
  assert.equal(scope.state.running, true, 'stale runA finally must not clear team-B running');
  assert.deepEqual(scope.state.results, {}, 'stale runA must not write results or skipped into team-B');

  // Even after switching back team-B -> team-A, monotonic runId keeps old runA inactive.
  closeLocalCleanupScope(scope);
  switchLocalCleanupScope(scope, 'team-A');
  assert.equal(runA.isActive(), false);
  assert.equal(runB.isActive(), false);
  assert.equal(runA.write({ error: 'stale' }), false);
  assert.deepEqual(scope.state, EMPTY_WORKTREE_CLEANUP_STATE);
});

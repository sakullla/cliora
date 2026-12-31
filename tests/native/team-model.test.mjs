import test from 'node:test';
import assert from 'node:assert/strict';
import { translationResources } from '../../src/i18n/catalog.ts';
import {
  computeCoordinationOverhead,
  createDraftMemberId,
  detectTaskCycle,
  filterAndSortTeamTasks,
  taskIssue,
  inferRolePresetId,
  suggestTeamMembers,
  TEAM_ROLES,
  isTeamActive,
  splitMultilineList,
  utf8ByteLength,
  validateTeamDraft,
} from '../../src/features/team/teamModel.ts';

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

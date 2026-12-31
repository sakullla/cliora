import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDefaultTeamMembers,
  computeCoordinationOverhead,
  createDraftMemberId,
  detectTaskCycle,
  filterAndSortTeamTasks,
  findTaskLeaseOverlaps,
  inferRolePresetId,
  isTeamActive,
  pathsOverlap,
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

test('validateTeamDraft catches missing fields, bad guardrails, and task cycles', () => {
  const emptyIssues = validateTeamDraft({ name: '   ', members: [] });
  assert.ok(emptyIssues.some((i) => i.kind === 'empty_name'));
  assert.ok(emptyIssues.some((i) => i.kind === 'no_members'));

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

test('pathsOverlap and findTaskLeaseOverlaps detect shared-root overlaps only', () => {
  assert.equal(pathsOverlap('src/auth', 'src/auth/login.ts'), true);
  assert.equal(pathsOverlap('src/auth/', './src/auth/*'), true);
  assert.equal(pathsOverlap('src/auth', 'src/authz/role.ts'), false);
  assert.equal(pathsOverlap('src/ui', 'src/api'), false);

  const members = [
    { id: 'm1', worktreePath: null, sharedDirectory: true },
    { id: 'm2', worktreePath: '/wt/m2', sharedDirectory: false },
  ];
  const activeLeases = [
    {
      id: 'lease-1',
      teamId: 'team-1',
      taskId: 'task-1',
      memberId: 'm1',
      worktreeRoot: '/repo',
      pathPattern: 'src/auth',
      accessMode: 'write',
      active: true,
      acquiredAt: 1,
      releasedAt: null,
    },
  ];
  const tasks = [
    {
      id: 'task-2',
      status: 'ready',
      assignedMemberId: 'm1',
      ownedPaths: ['src/auth/session.ts'],
    },
    {
      id: 'task-3',
      status: 'ready',
      assignedMemberId: 'm2',
      ownedPaths: ['src/auth/session.ts'],
    },
  ];

  // task-2 shares /repo with lease-1 -> conflict; task-3 uses isolated worktree /wt/m2 -> no conflict
  const overlaps = findTaskLeaseOverlaps(tasks, activeLeases, members, '/repo');
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].taskId, 'task-2');
  assert.equal(overlaps[0].conflictingLeaseId, 'lease-1');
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

test('computeCoordinationOverhead and buildDefaultTeamMembers work without hardcoded CLI IDs', () => {
  const members = buildDefaultTeamMembers(
    [
      { id: 'alpha-cli', name: 'Alpha', launchForm: 'terminal', acp: { state: 'supported' } },
      { id: 'beta-cli', name: 'Beta', launchForm: 'terminal', acp: { state: 'unsupported' } },
    ],
    'alpha-cli',
  );
  assert.equal(members.length, 2);
  assert.equal(members[0].toolId, 'alpha-cli');
  assert.equal(members[0].isLead, true);
  assert.equal(members[0].launchMode, 'acp');
  assert.equal(members[1].toolId, 'beta-cli');
  assert.equal(members[1].isLead, false);
  assert.equal(members[1].launchMode, 'terminal');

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

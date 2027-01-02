import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCloneTeamSeed, changeLaunch, draftMembers, dropOffer, finishLaunch, launchInput, leavesFilesAlone, looksSmall,
  newLaunchMemory, newTeamDraft, seedLaunch, takeOffer, teamNameOf,
} from '../../src/features/team/launch/launchDraft.ts';
import { inferRolePresetId, installedTools, suggestTeamMembers, utf8ByteLength, validateTeamDraft } from '../../src/features/team/teamModel.ts';

const member = { id: 'm', name: 'A', isLead: true, toolId: 'x', launchMode: 'acp', model: ' m1 ', rolePrompt: ' p ' };

test('a goal and a directory are a complete team, named after its first sentence', () => {
  const draft = newTeamDraft({ goal: 'Search finds short words. Export stays fast.', directory: '/repo', projectId: 'p' });
  const input = launchInput(draft, [member], 'New team');
  assert.deepEqual(validateTeamDraft(input), []);
  assert.deepEqual([input.name, input.projectId, input.workspaceDir, input.members[0].model, input.members[0].rolePrompt], ['Search finds short words', 'p', '/repo', 'm1', 'p']);
  // The project belongs to its own directory.
  assert.equal(launchInput({ ...draft, workspaceDir: '/other' }, [member], '').projectId, null);
  assert.equal(launchInput({ ...draft, name: ' Mine ' }, [member], '').name, 'Mine');
  assert.equal(launchInput({ ...draft, goal: '' }, [member], 'New team').name, 'New team');
  for (const [goal, name] of [['检索支持中文短词。导出不卡顿', '检索支持中文短词'], ['\n\n  Fix v1.2 import\nmore', 'Fix v1.2 import'], ['', ''],
    ['1. 检索支持中文短词\n2. 导出不卡顿', '检索支持中文短词'], ['1、检索', '检索'], ['（2）导出', '导出'], ['- Fix import', 'Fix import'], ['## Plan\nmore', 'Plan'], ['1.\nSearch', 'Search'],
    ['1.5 倍速播放', '1.5 倍速播放'], ['3 panes', '3 panes'], ['1.', '1']]) assert.equal(teamNameOf(goal), name, goal);
  const long = teamNameOf('🟢'.repeat(300));
  assert.ok(long.endsWith('…') && utf8ByteLength(long) <= 200);
});

test('an unfinished draft is never replaced, what is new is offered', () => {
  const memory = newLaunchMemory();
  seedLaunch(memory, { directory: '/a', toolId: 'x' });
  seedLaunch(memory, { directory: '/b', projectId: 'b' });
  assert.deepEqual([memory.draft.workspaceDir, memory.offers], ['/b', []]);
  changeLaunch(memory, { draft: { ...memory.draft, goal: 'Mine', name: 'N', touched: true } });
  seedLaunch(memory, { directory: '/b' });
  assert.deepEqual(memory.offers, []);
  seedLaunch(memory, { goal: 'From home', directory: '/c', projectId: 'c' });
  assert.deepEqual([memory.draft.goal, memory.draft.workspaceDir], ['Mine', '/b']);
  takeOffer(memory, memory.offers[0]);
  assert.deepEqual([memory.draft.goal, memory.draft.name, memory.draft.workspaceDir, memory.draft.project], ['From home', 'N', '/c', { id: 'c', directory: '/c' }]);
  // The goal that made room is offered in turn.
  assert.deepEqual(memory.offers, [{ goal: 'Mine', directory: '/b', projectId: 'b' }]);
  // While a team is being created nothing under it changes.
  const busy = newLaunchMemory();
  changeLaunch(busy, { action: { busy: true, error: '' } });
  seedLaunch(busy, { directory: '/z' });
  assert.deepEqual([busy.draft.workspaceDir, busy.action.busy, busy.offers[0]?.directory], ['', true, '/z']);
});

test('a goal that came while another was in the form is there after that one started', () => {
  const memory = newLaunchMemory();
  seedLaunch(memory, { goal: 'First', directory: '/a' });
  seedLaunch(memory, { goal: 'Second', directory: '/b' });
  seedLaunch(memory, { directory: '/elsewhere' });
  seedLaunch(memory, { goal: 'Third', directory: '/c' });
  seedLaunch(memory, { goal: 'Second', directory: '/b2' });
  finishLaunch(memory);
  assert.deepEqual([memory.draft.goal, memory.draft.workspaceDir, memory.draft.touched], ['Second', '/b2', true]);
  assert.deepEqual(memory.offers.map((item) => item.goal), ['Third']);
  // An emptied form takes what is new and keeps what waits.
  changeLaunch(memory, { draft: newTeamDraft() });
  seedLaunch(memory, { directory: '/d' });
  assert.deepEqual(memory.offers.map((item) => item.goal), ['Third']);
  dropOffer(memory, memory.offers[0]);
  finishLaunch(memory);
  assert.deepEqual([memory.draft.goal, memory.draft.touched, memory.offers], ['', false, []]);
});

test('a suggestion takes what is installed, whatever its name', () => {
  const cli = (id) => ({ id, name: id, launchForm: 'terminal', launch: { state: 'supported' }, acp: { state: 'supported' } });
  const tools = ['a', 'b', 'c'].map(cli);
  const text = (role) => ({ name: role, prompt: '' });
  const chosen = (missing, preferredToolId) => suggestTeamMembers('review', installedTools(tools, new Set(missing)), { preferredToolId, text }).map((item) => item.toolId);
  assert.deepEqual(chosen([]), ['a', 'b', 'c']);
  assert.deepEqual(chosen(['b'], 'b'), ['a', 'c', 'a']);
  // With none of them there the plan still shows who would be needed.
  assert.deepEqual(chosen(['a', 'b', 'c']), ['a', 'b', 'c']);
});

test('only what reads like one small change gets the hint', () => {
  for (const goal of ['修正首页的错别字', '把按钮文案改成“继续”', 'Fix a typo in the README', 'Rename the save button']) assert.equal(looksSmall(goal), true, goal);
  for (const goal of ['', '检索支持中文短词，导出时界面不卡顿', '重命名模块，并且更新所有调用方', 'Rename the module and update every caller', 'Rebuild sign-in', 'Fix typo\nAdd export', '重命名' + '很长'.repeat(50)]) assert.equal(looksSmall(goal), false, goal);
});

test('a role can be any word', () => {
  for (const role of ['constructor', 'toString', '__proto__', 'hasOwnProperty', '', null]) assert.equal(inferRolePresetId(role), 'custom', String(role));
  assert.equal(inferRolePresetId(' Review '), 'reviewer');
});

test('roles that only plan, look or check are named as such', () => {
  assert.deepEqual(['规划', 'Review', '调研', '实现', 'Frontend', 'Auditor'].map((role) => leavesFilesAlone({ role })), [true, true, true, false, false, false]);
});

test('pair preset builds a 2-member implementation + review draft', () => {
  const cli = (id) => ({ id, name: id, launchForm: 'terminal', launch: { state: 'supported' }, acp: { state: 'supported' }, projectModelOverride: false });
  const draft = newTeamDraft({ directory: '/repo', combo: 'pair' });
  const members = draftMembers(draft, [cli('a'), cli('b')], (role) => ({ name: role, prompt: `role:${role}` }), true);
  assert.equal(members.length, 2);
  assert.deepEqual(
    members.map(({ name, isLead, toolId, sharedDirectory }) => [name, isLead, toolId, sharedDirectory]),
    [['worker', true, 'a', false], ['reviewer', false, 'b', true]],
  );
});

test('buildCloneTeamSeed clones roster, limits, baseRef, and orchestrationMode without reusing old worktree paths', () => {
  const seed = buildCloneTeamSeed({
    team: {
      name: 'Auth Overhaul',
      workspaceDir: '/repo/auth',
      projectId: 'proj-auth',
      maxConcurrency: 2,
      maxAutoRounds: 8,
      maxGateRetries: 3,
      costBudgetUsd: 12.5,
      config: { maxTotalWakes: 40, leadOnlyPlanning: true, orchestrationMode: 'semi_auto', baseRef: 'release/v2' },
    },
    members: [
      { id: 'old-1', name: '实现', role: '实现', rolePrompt: 'Write code', isLead: true, toolId: 'codex', launchMode: 'acp', model: 'gpt-5', permissionProfile: 'workspace_safe', sharedDirectory: false, worktreePath: '/repo/auth/.wt/old-1' },
      { id: 'old-2', name: '复核', role: '复核', rolePrompt: 'Review code', isLead: false, toolId: 'claude', launchMode: 'terminal', model: 'sonnet', permissionProfile: 'manual', sharedDirectory: true, worktreePath: '/repo/auth' },
    ],
  });
  assert.equal(seed.goal, '');
  assert.equal(seed.directory, '/repo/auth');
  assert.equal(seed.baseRef, 'release/v2');
  assert.equal(seed.orchestrationMode, 'semi_auto');
  assert.equal(seed.leadOnlyPlanning, true);
  assert.equal(seed.sourceLabel, 'Auth Overhaul');
  assert.equal(seed.members.length, 2);
  assert.ok(seed.members.every((m) => m.worktreePath === null && m.id && m.id !== 'old-1' && m.id !== 'old-2'));

  const draft = newTeamDraft(seed);
  assert.equal(draft.touched, true);
  assert.equal(draft.orchestrationMode, 'semi_auto');
  assert.equal(draft.baseRef, 'release/v2');
  assert.equal(draft.limits.costBudgetUsd, '12.5');
  assert.equal(draft.limits.maxTotalWakes, '40');

  const input = launchInput({ ...draft, goal: 'Add OAuth PKCE' }, draft.members, 'Fallback', [
    { id: 'codex', projectModelOverride: false },
    { id: 'claude', projectModelOverride: true },
  ]);
  assert.deepEqual(validateTeamDraft(input), []);
  assert.equal(input.baseRef, 'release/v2');
  assert.equal(input.config.orchestrationMode, 'semi_auto');
  assert.equal(input.config.baseRef, 'release/v2');
  // ACP member keeps model; terminal member with projectModelOverride=true also keeps model.
  assert.deepEqual(input.members.map((m) => m.model), ['gpt-5', 'sonnet']);

  // Terminal member whose adapter does not support projectModelOverride drops model cleanly.
  const withoutTermModel = launchInput({ ...draft, goal: 'Add OAuth PKCE' }, draft.members, 'Fallback', [
    { id: 'codex', projectModelOverride: false },
    { id: 'claude', projectModelOverride: false },
  ]);
  assert.deepEqual(withoutTermModel.members.map((m) => m.model), ['gpt-5', null]);

  // Cloned roster can be offered alongside an already-touched draft and adopted via takeOffer.
  const memory = newLaunchMemory();
  seedLaunch(memory, { goal: 'Current draft', directory: '/other' });
  seedLaunch(memory, seed);
  assert.equal(memory.offers.length, 1);
  takeOffer(memory, memory.offers[0]);
  assert.equal(memory.draft.orchestrationMode, 'semi_auto');
  assert.equal(memory.draft.baseRef, 'release/v2');
  assert.equal(memory.draft.members.length, 2);
});

test('launchInput forwards initialAttachments and defaults orchestrationMode to auto', () => {
  const attachment = { id: 'att-1', kind: 'file', name: 'spec.md', path: '/repo/spec.md', mimeType: 'text/markdown', sizeBytes: 120 };
  const draft = newTeamDraft({
    goal: 'Implement spec',
    directory: '/repo',
    attachments: [attachment],
  });
  const input = launchInput(draft, [member], 'Fallback');
  assert.equal(input.config.orchestrationMode, 'auto');
  assert.deepEqual(input.initialAttachments, [attachment]);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  changeLaunch, dropOffer, finishLaunch, launchInput, leavesFilesAlone, looksSmall, newLaunchMemory, newTeamDraft, seedLaunch, takeOffer, teamNameOf,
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

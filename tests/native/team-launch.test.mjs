import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  changeLaunch, launchInput, leavesFilesAlone, looksSmall, newLaunchMemory, newTeamDraft, seedLaunch, takeOffer, teamNameOf,
} from '../../src/features/team/launch/launchDraft.ts';
import { utf8ByteLength, validateTeamDraft } from '../../src/features/team/teamModel.ts';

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
  for (const [goal, name] of [['检索支持中文短词。导出不卡顿', '检索支持中文短词'], ['\n\n  Fix v1.2 import\nmore', 'Fix v1.2 import'], ['', '']]) assert.equal(teamNameOf(goal), name);
  const long = teamNameOf('🟢'.repeat(300));
  assert.ok(long.endsWith('…') && utf8ByteLength(long) <= 200);
});

test('an unfinished draft is never replaced, what is new is offered', () => {
  const memory = newLaunchMemory();
  seedLaunch(memory, { directory: '/a', toolId: 'x' });
  seedLaunch(memory, { directory: '/b', projectId: 'b' });
  assert.deepEqual([memory.draft.workspaceDir, memory.offer], ['/b', null]);
  changeLaunch(memory, { draft: { ...memory.draft, goal: 'Mine', name: 'N', touched: true } });
  seedLaunch(memory, { directory: '/b' });
  assert.equal(memory.offer, null);
  seedLaunch(memory, { goal: 'From home', directory: '/c', projectId: 'c' });
  assert.deepEqual([memory.draft.goal, memory.draft.workspaceDir], ['Mine', '/b']);
  takeOffer(memory);
  assert.deepEqual([memory.draft.goal, memory.draft.name, memory.draft.workspaceDir, memory.draft.project, memory.offer], ['From home', 'N', '/c', { id: 'c', directory: '/c' }, null]);
  // While a team is being created nothing under it changes.
  const busy = newLaunchMemory();
  changeLaunch(busy, { action: { busy: true, error: '' } });
  seedLaunch(busy, { directory: '/z' });
  assert.deepEqual([busy.draft.workspaceDir, busy.action.busy, busy.offer?.directory], ['', true, '/z']);
});

test('only what reads like one small change gets the hint', () => {
  for (const goal of ['修正首页的错别字', '把按钮文案改成“继续”', 'Fix a typo in the README', 'Rename the save button']) assert.equal(looksSmall(goal), true, goal);
  for (const goal of ['', '检索支持中文短词，导出时界面不卡顿', '重命名模块，并且更新所有调用方', 'Rename the module and update every caller', 'Rebuild sign-in', 'Fix typo\nAdd export', '重命名' + '很长'.repeat(50)]) assert.equal(looksSmall(goal), false, goal);
});

test('roles that only plan, look or check are named as such', () => {
  assert.deepEqual(['规划', 'Review', '调研', '实现', 'Frontend', 'Auditor'].map((role) => leavesFilesAlone({ role })), [true, true, true, false, false, false]);
});

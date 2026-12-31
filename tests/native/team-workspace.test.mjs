import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translationResources } from '../../src/i18n/catalog.ts';
import { groupRailSessions } from '../../src/features/sessions/railGroups.ts';
import {
  canRelease, groupTasks, listQuery, messageExcerpt, messageLabel, newTeamViewMemory, readOverviewPages, teamWaits,
} from '../../src/features/team/workspace/workspaceModel.ts';

const task = (id, status, extra = {}) => ({ id, status, title: id, conflict: null, startedAt: null, claimedByMemberId: null, ...extra });

test('what waits for the user comes first, also a ready task whose paths are taken', () => {
  const rows = [
    task('a', 'waiting_human'), task('b', 'failed'), task('c', 'paused'), task('d', 'ready', { conflict: { conflictingTaskId: 'e' } }),
    task('f', 'verifying'), task('e', 'in_progress'), task('g', 'ready'), task('h', 'blocked'), task('i', 'pending'),
  ];
  const ids = Object.fromEntries(Object.entries(groupTasks(rows)).map(([name, tasks]) => [name, tasks.map((item) => item.id).join('')]));
  assert.deepEqual(ids, { attention: 'abcd', running: 'fe', next: 'ghi' });
});

test('a task that moves between two pages is listed once, with its newer state', async () => {
  const pages = {
    0: { tasks: [task('a', 'ready'), task('b', 'ready')], remaining: 3, metrics: 1 },
    2: { tasks: [task('b', 'in_progress'), task('c', 'ready')], remaining: 1, metrics: 2 },
    4: { tasks: [task('d', 'ready')], remaining: 0, metrics: 3 },
  };
  const offsets = [];
  const read = async (offset) => { offsets.push(offset); return { ...pages[offset], offset }; };
  const two = await readOverviewPages(read, 2);
  assert.deepEqual(two.tasks.map((item) => `${item.id}:${item.status}`), ['a:ready', 'b:in_progress', 'c:ready']);
  assert.deepEqual([two.remaining, two.metrics, two.offset], [1, 2, 0]);
  // Every reading starts at the first page and stops when nothing is left.
  assert.equal((await readOverviewPages(read, 9)).tasks.length, 4);
  assert.deepEqual(offsets, [0, 2, 0, 2, 4]);
});

test('a filter goes before the unfolded finished tasks', () => {
  const view = newTeamViewMemory().state;
  assert.equal(listQuery(view), null);
  const open = { ...view, finished: { status: 'completed', page: 2 } };
  assert.deepEqual(listQuery(open), { kind: 'completed', query: { view: 'tasks', page: 2, status: 'completed' } });
  assert.equal(listQuery({ ...open, search: '  ' }).kind, 'completed');
  const filtered = listQuery({ ...open, dependsOn: { id: 't', title: 'T', status: 'ready' }, filterPage: 1 });
  assert.equal(filtered.kind, 'filter');
  assert.deepEqual([filtered.query.dependsOn, filtered.query.page, filtered.query.status], ['t', 1, undefined]);
});

test('messages written by Cliora are named by their kind, those of people and agents are not', () => {
  const label = (kind, fromMemberId, taskId) => messageLabel({ kind, fromMemberId, taskId });
  assert.equal(label('gate_feedback', null, 't'), 'checkFailed');
  assert.equal(label('handoff', null, 't'), 'assign');
  assert.equal(label('handoff', null, null), 'plan');
  assert.equal(label('handoff', 'm', 't'), 'review');
  assert.equal(label('system', null, null), 'system');
  assert.equal(label('direct', null, 't'), null);
  assert.equal(label('broadcast', 'm', null), null);
});

test('a long message is cut by length or by lines, never inside a character', () => {
  assert.equal(messageExcerpt('short'), null);
  assert.equal(messageExcerpt('x'.repeat(320)), null);
  assert.equal(messageExcerpt('x'.repeat(321)), 'x'.repeat(320) + '…');
  assert.equal(messageExcerpt('1\n2\n3\n4\n5\n6'), null);
  assert.equal(messageExcerpt('1\n2\n3\n4\n5\n6\n7'), '1\n2\n3\n4\n5\n6…');
  assert.equal(messageExcerpt('x'.repeat(319) + '🟢🟢'), 'x'.repeat(319) + '…');
});

test('a result can be released only after it was handed in, and a finished team never waits', () => {
  const done = task('a', 'verifying', { startedAt: 1, claimedByMemberId: 'm' });
  assert.equal(canRelease(done, true), true);
  assert.equal(canRelease(done, false), false);
  assert.equal(canRelease({ ...done, startedAt: null }, true), false);
  assert.equal(canRelease({ ...done, status: 'in_progress' }, true), false);
  assert.equal(teamWaits({ status: 'active' }, true), 'limit');
  assert.equal(teamWaits({ status: 'waiting_human' }, false), 'stopped');
  assert.equal(teamWaits({ status: 'paused' }, false), null);
  assert.equal(teamWaits({ status: 'disbanded' }, true), null);
});

const row = (id, extra = {}) => ({
  session: { id, running: true }, task: 'unknown', bucket: 'active', groupKey: 'repo', groupLabel: 'Project', ...extra,
});
const team = (id, status, ...members) => ({ id, name: id, status, members: members.map(([name, sessionId]) => ({ id: name, name, sessionId, toolId: 'x', isLead: false, status: 'idle' })) });
const options = { narrow: false, selectedId: null, search: '', endedCollapsed: false, archivedCollapsed: false };

test('sessions of a team stand under it only, in the order of its members, before every other group', () => {
  const rows = [row('p'), row('s2'), row('s1'), row('c1'), row('s3', { archived: true })];
  const teams = [team('T', 'active', ['lead', 's1'], ['idle', null], ['worker', 's2'], ['old', 's3']), team('done', 'completed', ['x', null])];
  const result = groupRailSessions(rows, { ...options, teams, compareGroups: [{ id: 'cmp', candidates: [{ sessionId: 'c1' }, { sessionId: 's1' }] }] });
  assert.deepEqual(result.renderedIds, ['s1', 's2', 'c1', 'p', 's3']);
  assert.equal(result.teamGroups.length, 1);
  assert.deepEqual(result.teamGroups[0].entries.map(({ member, item }) => [member.name, item?.session.id ?? null]), [['lead', 's1'], ['idle', null], ['worker', 's2']]);
  assert.deepEqual(result.projectGroups.flatMap((group) => group.items.map((item) => item.session.id)), ['p']);
  // Folded: the selected session and the one that waits stay.
  const folded = groupRailSessions([row('s1', { task: 'needsYou' }), row('s2'), row('p')], { ...options, teams, selectedId: 'p', collapsedTeams: new Set(['T']) });
  assert.deepEqual(folded.renderedIds, ['s1', 'p']);
  assert.equal(folded.teamGroups[0].entries.length, 1);
  // A search lists what it found, not the members without a session.
  assert.deepEqual(groupRailSessions([row('p')], { ...options, teams, search: 'p' }).teamGroups, []);
  // A finished team is listed as long as one of its sessions is.
  assert.equal(groupRailSessions([row('z')], { ...options, teams: [team('done', 'disbanded', ['x', 'z'], ['y', null])] }).teamGroups[0].entries.length, 1);
});

test('the words of the team pages are those of the user', () => {
  const words = /\bDAG\b|Mailbox|Mission Control|门禁|租约|ownedPaths|CLI env|\bgates?\b|\bleases?\b/i;
  const found = [];
  for (const language of ['zh', 'en']) for (const [key, text] of Object.entries(translationResources[language].translation.sessions)) {
    if (!key.startsWith('team') || typeof text !== 'string') continue;
    if (words.test(text) || (language === 'zh' && /\bLead\b|Reviewer|Worker|Planner/.test(text)) || /\bLead\b/.test(text)) found.push(`${language} ${key}: ${text}`);
  }
  assert.deepEqual(found, []);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupRailSessions, matchesRailFilter } from '../../src/features/sessions/railGroups.ts';

const row = (id, extra = {}) => ({
  session: { id, running: true },
  task: 'unknown', bucket: 'active', groupKey: 'repo', groupLabel: 'Project', ...extra,
});
const ended = id => row(id, { session: { id, running: false, exitCode: 0 }, task: 'ended', bucket: 'ended' });
const comparison = (id, ...sessions) => ({ id, candidates: sessions.map(sessionId => ({ sessionId })) });
const options = { narrow: false, selectedId: null, search: '', endedCollapsed: false, archivedCollapsed: false };
const ids = entries => entries.map(entry => entry.session.id);

test('the rail, tab rotation and batch selection share one order through comparison, project, ended and archived groups', () => {
  const rows = [row('b'), ended('c1'), row('c2'), row('c3', { archived: true }), row('a', { pinned: true }), ended('d')];
  const result = groupRailSessions(rows, {
    ...options,
    compareGroups: [comparison('test', 'c2', 'c1', 'c3', null), comparison('old', 'c2', 'gone')],
  });
  assert.deepEqual(result.renderedIds, ['c1', 'c2', 'a', 'b', 'd', 'c3']);
  assert.deepEqual(ids(result.renderedRows), result.renderedIds);
  assert.deepEqual(ids(result.endedSessions), ['d']);
  assert.deepEqual(ids(result.archivedSessions), ['c3']);
  assert.equal(result.renderedCompareGroups.length, 1);
  assert.equal(result.projectGroups[0].count, 2);
});

test('unfinished comparisons without a session are one line after the sessions until opened, found or in front', () => {
  const candidate = (id, extra = {}) => ({ id, sessionId: 'gone-' + id, worktreePath: '/w/' + id, ...extra });
  const open = { id: 'open', title: 'Rate limit', adoptedCandidateId: null, candidates: [candidate('a'), candidate('b')] };
  const adopted = { ...open, id: 'adopted', title: 'Login', adoptedCandidateId: 'a', candidates: [candidate('c'), candidate('d')] };
  const done = { ...open, id: 'done', adoptedCandidateId: 'a', candidates: [candidate('a'), candidate('b', { cleanedUp: true }), { id: 'c', sessionId: null, worktreePath: null }] };
  const list = (closedComparisons, extra = {}) => {
    const result = groupRailSessions([row('x')], { ...options, compareGroups: [open, adopted, done], closedComparisons, ...extra });
    assert.deepEqual(result.renderedCompareGroups, []);
    return [result.closedComparisons.total, result.closedComparisons.collapsed, result.closedComparisons.visible.map((group) => group.id)];
  };
  const folded = { collapsed: true, openId: null };
  assert.deepEqual(list(folded), [2, true, []]);
  assert.deepEqual(list({ ...folded, openId: 'adopted' }), [2, true, ['adopted']]);
  assert.deepEqual(list({ collapsed: false, openId: null }), [2, false, ['open', 'adopted']]);
  assert.deepEqual(list(folded, { search: 'RATE' }), [2, false, ['open']]);
  assert.deepEqual(list(folded, { search: 'none' }), [2, false, []]);
  assert.deepEqual(list({ ...folded, openId: 'open' }, { filter: 'attention' }), [2, false, ['open']]);
  // One needs no line of its own, and another host lists none.
  assert.deepEqual(list(folded, { compareGroups: [open, done] }), [1, false, ['open']]);
  assert.deepEqual(list(undefined), [0, false, []]);
  // A search that hides the sessions of a comparison does not close them.
  assert.deepEqual(list(folded, { search: 'rate', sessionIds: ['x', 'gone-a'], compareGroups: [open] }), [0, false, []]);
});

test('a folded comparison keeps the selected row and all requests, search expands it temporarily', () => {
  const rows = [row('b'), ended('c1'), row('c2'), row('c3', { task: 'needsYou' })];
  const folded = { ...options, selectedId: 'c2', compareGroups: [comparison('x', 'c1', 'c2', 'c3')], collapsedCompareGroups: new Set(['x']) };
  assert.deepEqual(groupRailSessions(rows, folded).renderedIds, ['c2', 'c3', 'b']);
  assert.deepEqual(groupRailSessions(rows, { ...folded, search: 'test' }).renderedIds, ['c1', 'c2', 'c3', 'b']);
  assert.deepEqual(groupRailSessions(rows, { ...folded, filter: 'attention' }).renderedIds, ['c3']);
  assert.deepEqual(groupRailSessions(rows, folded).renderedIds, ['c2', 'c3', 'b']);
});

test('a waiting archived row stays reachable by the same filter as the inbox', () => {
  const waiting = row('w', { archived: true, task: 'needsYou', requestKinds: ['question'] });
  const rows = [waiting, row('x', { archived: true, task: 'working' })];
  assert.equal(matchesRailFilter(waiting, 'question'), true);
  assert.equal(matchesRailFilter(waiting, 'approval'), false);
  assert.deepEqual(groupRailSessions(rows, { ...options, archivedCollapsed: true, filter: 'attention' }).renderedIds, ['w']);
  assert.deepEqual(groupRailSessions(rows, { ...options, filter: 'working' }).renderedIds, []);
});

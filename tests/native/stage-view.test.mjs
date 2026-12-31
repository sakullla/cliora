import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveStageView, SESSIONS_VIEW, steppedSession } from '../../src/features/sessions/stageView.ts';

test('a view without its switch or its group gives way to the sessions', () => {
  const on = { teams: true, compareGroupIds: ['g1'] };
  const off = { teams: false, compareGroupIds: [] };
  const team = { kind: 'team', teamId: 't1' };
  const form = { kind: 'team-new' };
  const compare = { kind: 'compare', groupId: 'g1' };
  for (const view of [SESSIONS_VIEW, team, form, compare]) assert.equal(resolveStageView(view, on), view);
  for (const view of [SESSIONS_VIEW, team, form, compare]) assert.equal(resolveStageView(view, off), SESSIONS_VIEW);
  assert.equal(resolveStageView({ kind: 'compare', groupId: 'gone' }, on), SESSIONS_VIEW);
});

test('stepping wraps around, starts at an end without a selection and returns to a single session', () => {
  const ids = ['a', 'b', 'c'];
  assert.equal(steppedSession(ids, 'c', 1, true), 'a');
  assert.equal(steppedSession(ids, 'a', -1, false), 'c');
  assert.equal(steppedSession(ids, null, 1, true), 'a');
  assert.equal(steppedSession(ids, 'gone', -1, true), 'c');
  assert.equal(steppedSession(['a'], 'a', 1, true), null);
  assert.equal(steppedSession(['a'], 'a', 1, false), 'a');
  assert.equal(steppedSession([], 'a', 1, false), null);
});

test('only corrections of the selection bypass showSession', () => {
  const source = readFileSync(new URL('../../src/features/sessions/SessionWorkbench.tsx', import.meta.url), 'utf8');
  const direct = [...source.matchAll(/setSelectedId\((?!\(current\))([^\n]*)/g)].map((match) => match[1].trim());
  // The first is showSession itself. The others follow a host change, a restore, a closed pane or an
  // archived session, a click inside a visible pane, and an adopted candidate whose comparison stays open.
  assert.deepEqual(direct, [
    'id);',
    'preferredSessionId(targetId, sessionsForTarget(targetId)));',
    'snapshot.id);',
    'outcome.nextFocusedId);',
    'nextId);',
    'nextId);',
    'handoff.sessionId);',
    'id);',
  ]);
});

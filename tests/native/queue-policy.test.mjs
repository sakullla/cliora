import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forceStopAvailable, runningAlternative, turnAction } from '../../src/lib/acpSendPolicy.ts';

function running(steer) {
  return { state: 'running', pending: [], foreground: { actionTurnId: 'a' }, agent: { sessionCapabilities: { steer } } };
}

test('a single alternative follows the negotiated capability and never silently interrupts', () => {
  assert.equal(runningAlternative(running(true), true), 'guide');
  assert.equal(runningAlternative(running(false), true), 'interrupt');
  assert.equal(runningAlternative(running(undefined), true), null);
  assert.deepEqual(turnAction(running(true), true, 'guide', 'a', false), { turnId: 'a', interrupt: false });
  assert.equal(turnAction(running(false), true, 'guide', 'a', true), null);
  assert.equal(turnAction(running(false), true, 'interrupt', 'a', false), null);
  assert.deepEqual(turnAction(running(false), true, 'interrupt', 'a', true), { turnId: 'a', interrupt: true });
});

test('an obsolete selection, pending approval, older host, or lost control never accelerates a prompt', () => {
  for (const change of [{ state: 'ready' }, { state: 'stopping' }, { state: 'waiting_permission' },
    { pending: ['approval'] }, { foreground: {} }, { hasSshOwner: true }]) {
    assert.equal(runningAlternative({ ...running(true), ...change }, true), null);
  }
  assert.equal(turnAction(running(false), true, 'interrupt', 'old', true), null);
  assert.equal(turnAction(running(true), false, 'guide', 'a', false), null);
  assert.equal(turnAction(running(false), true, 'queue', 'a', true), null);
});

test('force stop only replaces stop after its grace period', () => {
  assert.equal(forceStopAvailable(null, 10000, 5000), false);
  assert.equal(forceStopAvailable(100, 5099, 5000), false);
  assert.equal(forceStopAvailable(100, 5100, 5000), true);
});

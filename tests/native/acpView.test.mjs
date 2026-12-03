import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acpHeaderLabelKey, acpRunPhase } from '../../src/features/sessions/acp/acpView.ts';

const header = (state, pending = [], timeline = [], extra = {}) => acpHeaderLabelKey(acpRunPhase({ state, pending, timeline, ...extra }));

test('the stage bar words a phase by its kind, never as the status line words it (R1)', () => {
  const approval = { kind: 'tool', id: 'tool:c1', permission: { requestId: 'r1', options: [] } };
  const form = { kind: 'elicitation', id: 'e1', decision: 'pending', requestId: 'q1', requestedSchema: { type: 'object', properties: {} } };
  assert.equal(header('running'), 'sessions.running');
  assert.equal(header('stopping'), 'sessions.running');
  assert.equal(header('waiting_permission', ['r1'], [approval]), 'sessions.acpStateWaiting');
  assert.equal(header('waiting_permission'), 'sessions.acpStateWaiting');
  assert.equal(header('running', ['q1'], [form]), 'sessions.acpStateWaiting');
  assert.equal(header('ready'), 'sessions.stateIdle');
  assert.equal(header('starting'), 'sessions.acpStateStarting');
  assert.equal(header('auth_required'), 'sessions.acpStateLogin');
  assert.equal(header('closed'), 'sessions.taskEnded');
  assert.equal(header('closed', [], [], { hasSshOwner: true, endReason: 'exited' }), 'sessions.taskEnded');
  assert.equal(header('failed'), 'sessions.acpStateFailed');

  // While a turn runs or waits, the two never say the same thing.
  for (const [state, pending, timeline] of [['running', [], []], ['stopping', [], []], ['waiting_permission', ['r1'], [approval]], ['running', ['q1'], [form]]]) {
    const phase = acpRunPhase({ state, pending, timeline });
    assert.notEqual(acpHeaderLabelKey(phase), phase.labelKey, state);
  }
});

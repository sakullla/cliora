import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idleCommandState, withScreenActivity } from '../../src/features/sessions/terminalCommandState.ts';
import { TerminalLiveOutput } from '../../src/features/sessions/terminalLiveOutput.ts';

function setup(t, stillMs) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const seen = [];
  const view = { shown: true, reminders: 0 };
  // The workbench counts a report of activity as unread while the session is out of view.
  const live = new TerminalLiveOutput((active) => { seen.push(active); if (active && !view.shown) view.reminders += 1; }, () => view.shown, stillMs);
  return { seen, view, live, wait: (ms) => t.mock.timers.tick(ms) };
}

test('one burst settles after the short quiet period, and so does a later unrelated one', (t) => {
  const { seen, live, wait } = setup(t);
  for (let round = 0; round < 2; round += 1) {
    live.output();
    wait(1499);
    assert.equal(seen.at(-1), true);
    wait(1);
    assert.equal(seen.at(-1), false);
    wait(20_000);
  }
  assert.deepEqual(seen, [true, false, true, false]);
});

test('output that keeps pausing stops flipping after two pauses and still ends', (t) => {
  const { seen, live, wait } = setup(t);
  for (let chunk = 0; chunk < 10; chunk += 1) { live.output(); wait(3000); }
  assert.deepEqual(seen, [true, false, true, false, true]);
  wait(1000);
  assert.deepEqual(seen, [true, false, true, false, true, false]);
});

test('longer pauses settle too, and a command boundary forgets them', (t) => {
  const { seen, live, wait } = setup(t);
  for (let chunk = 0; chunk < 10; chunk += 1) { live.output(); wait(6000); }
  assert.deepEqual(seen, [true, false, true, false, true, false, true]);
  live.boundary();
  live.output();
  wait(1500);
  assert.equal(seen.at(-1), false);
});

test('a submission is active at once and returns to the short quiet period', (t) => {
  const { seen, live, wait } = setup(t);
  for (let chunk = 0; chunk < 4; chunk += 1) { live.output(); wait(3000); }
  live.submit();
  assert.equal(seen.at(-1), true);
  wait(1500);
  assert.equal(seen.at(-1), false);
});

test('the echo of slow typing does not lengthen the quiet period', (t) => {
  const { seen, live, wait } = setup(t);
  for (let key = 0; key < 6; key += 1) { live.typing(); live.output(); wait(1500); assert.equal(seen.at(-1), false); wait(1000); }
});

test('a recognized screen replaces the silence rule until recognition is lost', (t) => {
  const { seen, live, wait } = setup(t);
  // A turn keeps moving something on the screen, if only its timer.
  live.screen(true, 'content');
  for (let step = 0; step < 60; step += 1) { wait(1000); live.screen(true, 'digits'); }
  assert.deepEqual(seen, [true]);
  live.screen(null);
  live.screen(true);
  // A silent tool draws nothing for minutes.
  wait(600_000);
  assert.deepEqual(seen, [true]);
  live.screen(false);
  live.output();
  assert.deepEqual(seen, [true, false]);
  live.screen(false);
  live.screen(true);
  live.screen(null);
  wait(1500);
  assert.deepEqual(seen, [true, false, true, false]);
});

test('a clock that moves every few seconds does not keep a doubtful working screen alive, a timer does', (t) => {
  const { seen, view, live, wait } = setup(t, 15_000);
  view.shown = false;
  live.screen(true, 'content');
  for (let step = 0; step < 40; step += 1) { wait(1000); live.screen(true, 'digits'); }
  assert.deepEqual(seen, [true]);
  view.reminders = 0;
  for (let step = 0; step < 4; step += 1) { wait(5000); live.screen(true, 'digits'); }
  assert.deepEqual([seen.at(-1), view.reminders], [false, 1]);
});

test('a doubtful working screen that stands still is not believed forever, and asks for the user', (t) => {
  const { seen, view, live, wait } = setup(t, 15_000);
  view.shown = false;
  live.screen(true, 'content');
  wait(14_999);
  assert.deepEqual([seen.at(-1), live.still], [true, false]);
  view.reminders = 0;
  wait(1);
  assert.deepEqual([seen.at(-1), live.still, view.reminders], [false, true, 1]);
  // Reading the same screen again is no news; a changed one is work again.
  live.screen(true);
  wait(60_000);
  assert.deepEqual([seen.at(-1), view.reminders], [false, 1]);
  live.screen(true, 'content');
  assert.deepEqual([seen.at(-1), live.still], [true, false]);
});

test('work that began in view reminds once when something new was drawn after the user left', (t) => {
  const { seen, view, live, wait } = setup(t);
  for (let chunk = 0; chunk < 6; chunk += 1) { live.output(); wait(2500); }
  view.shown = false;
  for (let chunk = 0; chunk < 6; chunk += 1) { live.output(); wait(2500); }
  wait(10_000);
  assert.equal(seen.at(-1), false);
  assert.equal(view.reminders, 1);
});

test('what the user saw is not reminded of after leaving', (t) => {
  const { view, live, wait } = setup(t);
  // The last output was drawn in view and only the quiet period ended later.
  live.submit();
  view.shown = false;
  wait(20_000);
  assert.equal(view.reminders, 0);
  // The program reported the end in view.
  view.shown = true;
  live.output();
  live.finished();
  view.shown = false;
  wait(20_000);
  assert.equal(view.reminders, 0);
  // Reminded once in the background, looked at, left again before the quiet period ended.
  live.output();
  live.finished();
  live.output();
  view.reminders = 0;
  view.shown = true;
  live.seen();
  view.shown = false;
  wait(20_000);
  assert.equal(view.reminders, 0);
});

test('a resting screen that changes out of view reminds, a repaint or a clock does not', (t) => {
  const { view, live, wait } = setup(t);
  live.screen(false, 'content');
  view.shown = false;
  live.screen(false);
  live.screen(false, 'digits');
  wait(20_000);
  assert.equal(view.reminders, 0);
  live.screen(false, 'content');
  assert.equal(view.reminders, 1);
});

test('a lost process ends activity without a reminder', (t) => {
  const { seen, view, live } = setup(t);
  view.shown = false;
  live.screen(true, 'content');
  view.reminders = 0;
  live.end();
  assert.deepEqual([seen.at(-1), view.reminders], [false, 0]);
});

test('a clock refreshed every five seconds lets an intermittent program become idle', (t) => {
  const { seen, live, wait } = setup(t);
  for (let chunk = 0; chunk < 5; chunk += 1) { live.output(); wait(6000); }
  assert.equal(seen.at(-1), true);
  for (let tick = 0; tick < 4; tick += 1) { live.tick(); wait(5000); }
  assert.equal(seen.at(-1), false);
  const settled = seen.length;
  for (let tick = 0; tick < 10; tick += 1) { live.tick(); wait(5000); }
  assert.equal(seen.length, settled);
  // A timer that counts every second is work.
  for (let tick = 0; tick < 5; tick += 1) { live.tick(); wait(1000); }
  assert.equal(seen.at(-1), true);
});

test('the end of the process stops activity once and leaves no timer behind', (t) => {
  const { seen, live, wait } = setup(t);
  live.output();
  live.end();
  live.end();
  wait(60_000);
  assert.deepEqual(seen, [true, false]);
});

test('a working screen outranks done and idle reports, never a request or an error', () => {
  const report = (state) => ({ ...idleCommandState, program: { state, app: 'agy', message: 'Result' } });
  for (const state of ['done', 'idle']) {
    assert.equal(withScreenActivity(report(state), true).program.state, 'working');
    assert.equal(withScreenActivity(report(state), true).program.message, undefined);
    for (const screen of [false, null]) assert.equal(withScreenActivity(report(state), screen).program.state, state);
  }
  for (const state of ['blocked', 'error', 'working']) assert.equal(withScreenActivity(report(state), true).program.state, state);
  assert.equal(withScreenActivity(idleCommandState, true), idleCommandState);
});

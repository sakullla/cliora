import assert from 'node:assert/strict';
import { test } from 'node:test';
import { antigravityTerminalActivity as agyActivity, antigravityTerminalSemantics as agySemantics } from '../../src/adapters/antigravity/terminalScreen.ts';
import { codexTerminalActivity as activity } from '../../src/adapters/codex/terminalActivity.ts';
import { codexTerminalSemantics as semantics } from '../../src/adapters/codex/terminalSemantics.ts';

test('Codex prompt and shortcut footer remain idle across welcome animation and completion redraws', () => {
  for (const title of ['', 'cliora', '⠋ previous task']) {
    assert.equal(activity({ title, lines: ['Worked for 9m 1s', '› Ask Codex to do anything', '', 'gpt-6 · cliora', '  ? for shortcuts'] }), false);
  }
});

test('an active turn stays active during a silent tool even though its composer is visible', () => {
  assert.equal(activity({ title: '', lines: ['• Working (esc to interrupt)', '› ', '? for shortcuts'] }), true);
  assert.equal(activity({ title: '⠋ project', lines: [] }), true);
});

test('custom titles and transcript prose are unknown instead of guessed as busy or idle', () => {
  for (const title of ['Working on the idle bug', 'Review complete', 'project', '']) {
    assert.equal(activity({ title, lines: ['The answer contains ? for shortcuts but no composer.'] }), null);
  }
  assert.equal(activity({ title: '✓ project', lines: [] }), false);
});
// The task state reads this evidence: it may claim an approval or a composer, never a finished turn.
const composer = ['Worked for 9m 1s', '\u203a Ask Codex to do anything', '', 'gpt-6 \u00b7 cliora', '  ? for shortcuts'];

test('Codex reports its composer as accepting input and claims no attention there', () => {
  const read = semantics({ title: '', lines: composer });
  assert.equal(read?.inputReady, true);
  assert.equal(read?.attention, null);
  // The screen identity changes with the screen, so stale evidence can be told apart.
  assert.notEqual(read?.screenKey, semantics({ title: '', lines: [...composer.slice(0, 1), 'done'] })?.screenKey);
});

test('a numbered approval menu under a question is an approval, not a free-text composer', () => {
  const screen = [
    'Would you like to run the following command?',
    '',
    '  $ rm -rf build',
    '',
    '\u203a 1. Yes, proceed (y)',
    '  2. Yes, and don\'t ask again',
    '  3. No, and tell Codex what to do differently (esc)',
    '  ? for shortcuts',
  ];
  const read = semantics({ title: '', lines: screen });
  assert.equal(read?.attention, 'approval');
  // A menu consumes keys: the same screen must not also look like a text composer.
  assert.equal(read?.inputReady, false);
});

test('an active turn accepts no input, and unnumbered prose is unknown rather than a menu', () => {
  const busy = semantics({ title: '', lines: ['\u2022 Working (esc to interrupt)', '\u203a ', '? for shortcuts'] });
  assert.equal(busy?.inputReady, false);
  assert.equal(busy?.attention, null);

  // A plan written by the model can be numbered; without a question it is not an approval.
  const plan = semantics({ title: 'project', lines: ['1. Yes, run the tests', '2. No, skip them'] });
  assert.equal(plan, null);
  // An approval-shaped list without the question line is not enough evidence either.
  assert.equal(semantics({ title: '', lines: ['1. Yes', '2. No'] }), null);
  assert.equal(semantics({ title: '', lines: [] }), null);
});

// Antigravity layouts below are invented around wording the CLI ships; none is a captured screen.
const agy = (...lines) => ({ title: '', lines });

test('Antigravity reads its status line at the bottom, also under a custom one', () => {
  assert.equal(agyActivity(agy('Running command... 18s', '> ', 'esc to cancel          Example Model')), true);
  assert.equal(agyActivity(agy('> ', 'esc to cancel', 'custom status', '', '')), true);
  assert.equal(agyActivity(agy('All done.', '│ > next task │', '? for shortcuts          Example Model')), false);
  assert.equal(agyActivity(agy('> 1. a draft', '? for shortcuts')), false);
  assert.equal(agySemantics(agy('> ', '? for shortcuts')), null);
});

test('Antigravity stays unknown for menus, uploads, prose, panels and background work', () => {
  for (const screen of [
    agy('Theme', '> 1. Dark', '  2. Light', 'esc to cancel'),
    agy('Pick one', '↑/↓ navigate · enter select', 'esc to cancel'),
    agy('enter confirm · esc to cancel'),
    agy('Uploading (esc to cancel)'),
    agy('esc to cancel', 'one', 'two', 'three'),
    agy('The footer reads "? for shortcuts".'),
    agy('> ', '? for shortcuts    2 subagents'),
    agy(),
  ]) {
    assert.equal(agyActivity(screen), null, screen.lines.join(' / '));
    assert.equal(agySemantics(screen), null, screen.lines.join(' / '));
  }
});

test('Antigravity approvals, trust and questions need a person and never read as working', () => {
  const approval = ['Run this command?', '  make example', '> 1. Yes, allow once', '  2. No, deny'];
  const url = ['Allow access to this URL?', '  https://example.com', 'Yes, allow once', 'No, deny'];
  const tool = ['Allow calling this tool?', 'Yes', 'No'];
  const cut = ['  Yes, allow once', '  No, deny'];
  const plan = ['> Approve', '  Request changes'];
  const trust = ['Do you trust the contents of this project?', '> Yes, I trust this folder', '  No, exit'];
  for (const lines of [approval, trust, url, tool, cut, plan]) for (const footer of ['', 'esc to cancel', '? for shortcuts']) {
    assert.equal(agyActivity(agy(...lines, footer)), null);
    assert.equal(agySemantics(agy(...lines, footer))?.attention, 'approval');
    assert.equal(agySemantics(agy(...lines, footer))?.inputReady, false);
  }
  const ask = agy('Question 1/2: Which color?', '> 1. Blue', '  2. Green', 'esc to cancel');
  assert.equal(agyActivity(ask), null);
  assert.equal(agySemantics(ask)?.attention, 'question');
  // Half a prompt is neither working nor a confirmed request.
  assert.equal(agyActivity(agy('Yes, allow once', 'esc to cancel')), null);
  assert.equal(agySemantics(agy('Yes, allow once', 'esc to cancel')), null);
});

test('a question with a cancel hint is never working, numbered or not', () => {
  for (const lines of [
    ['Question 1/2: Which color?', '  Blue', '  Green'],
    ['Question 2/2', '> Blue', '  Green'],
    ['Question 1/1: Name?', '  Write-in...', '> '],
    ['  Green', '> Write-in...'],
  ]) {
    assert.equal(agyActivity(agy(...lines, 'esc to cancel')), null, lines.join(' / '));
    assert.equal(agySemantics(agy(...lines, 'esc to cancel'))?.attention, 'question', lines.join(' / '));
  }
  // Traces that confirm nothing: rows of a long list whose selected row is out of view, for example.
  for (const lines of [
    Array.from({ length: 11 }, (_, index) => `  Option ${index + 5}`),
    Array.from({ length: 11 }, (_, index) => `  ${index + 5}. Option`),
    ['Which color?', '> '],
    ['> Approve'],
    ['Working...', '> Blue'],
    ['Question 1/2: Which color?', 'Thinking... 12s', '> '],
  ]) {
    assert.equal(agyActivity(agy(...lines, 'esc to cancel')), null, lines.join(' / '));
    assert.equal(agySemantics(agy(...lines, 'esc to cancel')), null, lines.join(' / '));
  }
});

test('a running timer separates the transcript from the current turn', () => {
  assert.equal(agyActivity(agy('> earlier prompt', '1. First', 'Shall we?', 'Thinking... 1m 12s', '> ', 'esc to cancel')), true);
  assert.equal(agyActivity(agy('Generating...', 'esc to cancel')), true);
});

test('the lowest status hint wins over the same words in a reply', () => {
  assert.equal(agyActivity(agy('esc to cancel', '> ', '? for shortcuts')), false);
  assert.equal(agyActivity(agy('? for shortcuts', '> ', 'esc to cancel')), true);
});

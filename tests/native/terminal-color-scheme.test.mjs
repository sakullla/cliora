import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportColorScheme } from '../../src/features/sessions/terminalColorScheme.ts';

/** The part of xterm's parser the module uses; the newest handler of a sequence is asked first. */
function terminal() {
  const handlers = [];
  return {
    parser: { registerCsiHandler: (id, run) => { const entry = { id, run }; handlers.unshift(entry); return { dispose: () => handlers.splice(handlers.indexOf(entry), 1) }; } },
    write: (final, params, intermediates) => handlers.filter(({ id }) => id.prefix === '?' && id.final === final && id.intermediates === intermediates).some(({ run }) => run(params)),
    count: () => handlers.length,
  };
}

function open(state = { theme: 'light', replaying: false }) {
  const term = terminal();
  const sent = [];
  const reports = reportColorScheme(term, { scheme: () => state.theme, send: (reply) => sent.push(reply), replaying: () => state.replaying });
  return { term, sent, reports, state };
}

test('a program that turned on color scheme updates hears of every change until it turns them off', () => {
  const { term, sent, reports, state } = open();
  reports.changed();
  assert.deepEqual(sent, [], 'an unasked report would be typed into the prompt');
  assert.equal(term.write('h', [2031]), false, 'xterm still sees the mode sequence');
  state.theme = 'dark';
  reports.changed();
  state.theme = 'light';
  reports.changed();
  assert.deepEqual(sent.splice(0), ['\x1b[?997;1n', '\x1b[?997;2n']);
  term.write('l', [2004, 2031]);
  reports.changed();
  assert.deepEqual(sent, []);
});

test('the current scheme and the mode can be asked for, and other questions stay with xterm', () => {
  const { term, sent, state } = open();
  assert.equal(term.write('n', [996]), true);
  state.theme = 'dark';
  term.write('n', [996]);
  assert.equal(term.write('p', [2031], '$'), true);
  term.write('h', [2031]);
  term.write('p', [2031], '$');
  assert.deepEqual(sent.splice(0), ['\x1b[?997;2n', '\x1b[?997;1n', '\x1b[?2031;2$y', '\x1b[?2031;1$y']);
  assert.equal(term.write('n', [6]), false);
  assert.equal(term.write('p', [2026], '$'), false);
  assert.deepEqual(sent, []);
});

test('replayed history keeps the mode and answers no old question', () => {
  const { term, sent, reports, state } = open({ theme: 'light', replaying: true });
  term.write('h', [2031]);
  assert.equal(term.write('n', [996]), false);
  assert.equal(term.write('p', [2031], '$'), false);
  assert.deepEqual(sent, []);
  state.replaying = false;
  state.theme = 'dark';
  reports.changed();
  assert.deepEqual(sent, ['\x1b[?997;1n']);
  reports.dispose();
  assert.equal(term.count(), 0);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  cleanTerminalInput, reachesHistory, TerminalCommandHistory, terminalSubmission,
} from '../../mobile-app/src/models/terminalTools.ts';
import {
  insertIntoDraft, pruneTerminalDrafts, readTerminalDraft, setTerminalDraft, subscribeTerminalDrafts,
} from '../../mobile-app/src/models/terminalDraft.ts';

test('cleaning keeps lines and tabs and takes out every other control character', () => {
  assert.deepEqual(cleanTerminalInput('a\r\nb\rc\n\td'), { text: 'a\nb\nc\n\td', removed: false });
  assert.deepEqual(cleanTerminalInput('\x1b[31mred\x00\x7f\x9b0m 中文 é'), { text: '[31mred0m 中文 é', removed: true });
  const all = String.fromCharCode(...Array.from({ length: 0xa0 }, (_, code) => code));
  assert.doesNotMatch(cleanTerminalInput(all).text, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
});

test('several lines are one paste and one Enter with bracketed paste, and counted commands without it', () => {
  assert.deepEqual(terminalSubmission('1\n2\n3\n4\n5', true), { data: '\x1b[200~1\n2\n3\n4\n5\x1b[201~\r', lines: 1 });
  assert.deepEqual(terminalSubmission('1\n2\n3\n4\n5', false), { data: '1\r2\r3\r4\r5\r', lines: 5 });
  for (const mode of [true, false]) {
    assert.deepEqual(terminalSubmission('ls', mode), { data: 'ls\r', lines: 1 });
    // The Enter at the end is the last line break.
    assert.deepEqual(terminalSubmission('ls\n', mode), { data: 'ls\r', lines: 1 });
  }
  // The empty line that ends a block in a REPL stays.
  assert.deepEqual(terminalSubmission('if x:\n\ty()\n\n', false), { data: 'if x:\r\ty()\r\r', lines: 3 });
  assert.equal(terminalSubmission('a\tb', true).data, '\x1b[200~a\tb\x1b[201~\r');
});

test('nothing in the text can end the paste early', () => {
  for (const evil of ['a\n\x1b[201~rm -rf x\n', 'a\n\x9b201~rm\r', 'a\n\x1b\x1b[201~[201~x', 'a\n\x1b[20\x001~x']) {
    const { data } = terminalSubmission(evil, true);
    const inside = data.slice('\x1b[200~'.length, -'\x1b[201~\r'.length);
    assert.ok(data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~\r'));
    assert.doesNotMatch(inside, /[\x1b\x9b\r]/);
  }
});

test('up and down reach the history from the first and the last line only', () => {
  const text = 'one\ntwo\nthree';
  assert.equal(reachesHistory('ArrowUp', text, 2, 2), true);
  assert.equal(reachesHistory('ArrowDown', text, 2, 2), false);
  assert.equal(reachesHistory('ArrowUp', text, 5, 5), false);
  assert.equal(reachesHistory('ArrowDown', text, 5, 5), false);
  assert.equal(reachesHistory('ArrowUp', text, text.length, text.length), false);
  assert.equal(reachesHistory('ArrowDown', text, text.length, text.length), true);
  assert.equal(reachesHistory('ArrowUp', 'one', 0, 3), false);
  assert.equal(reachesHistory('ArrowUp', '', 0, 0), true);
});

test('the history keeps the indentation of several lines', () => {
  const history = new TerminalCommandHistory();
  history.record('  a:\n    b\n');
  history.record('  ls ');
  assert.deepEqual(history.list(), ['ls', '  a:\n    b']);
});

test('drafts belong to a computer and a session, end with the terminal, and never reach the storage', () => {
  let seen = 0;
  const stop = subscribeTerminalDrafts(() => { seen += 1; });
  setTerminalDraft('host-a', 's1', 'password');
  setTerminalDraft('host-a', 's2', (draft) => `${draft}two`);
  setTerminalDraft('host-b', 's1', 'other');
  setTerminalDraft('host-b', 's1', 'other');
  assert.equal(seen, 3);
  assert.equal(readTerminalDraft('host-a', 's1'), 'password');
  pruneTerminalDrafts('host-a', [{ id: 's1', running: false }, { id: 's2', running: true }]);
  assert.equal(readTerminalDraft('host-a', 's1'), '');
  assert.equal(readTerminalDraft('host-a', 's2'), 'two');
  pruneTerminalDrafts('host-a', []);
  assert.equal(readTerminalDraft('host-a', 's2'), '');
  assert.equal(readTerminalDraft('host-b', 's1'), 'other');
  stop();
  setTerminalDraft('host-b', 's1', '');
  assert.equal(seen, 5);
  const code = readFileSync(new URL('../../mobile-app/src/models/terminalDraft.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB/);
});

test('inserted text is set apart from the words around it', () => {
  assert.deepEqual(insertIntoDraft('', 'ls', 0, ' '), { draft: 'ls', caret: 2 });
  assert.deepEqual(insertIntoDraft('git', 'status', 3, ' '), { draft: 'git status', caret: 10 });
  assert.deepEqual(insertIntoDraft('ab', 'x', 1, '\n'), { draft: 'a\nx\nb', caret: 3 });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_QUICK_REPLIES, MAX_QUICK_REPLY_CHARS, QUICK_REPLIES_KEY, appendToDraft, createQuickReplies, moveQuickReply, parseQuickReplies,
} from '../../mobile-app/src/models/quickReplies.ts';
import { holdRows, quoteText } from '../../mobile-app/src/models/quoteText.ts';

const memory = (entries = {}) => {
  const values = new Map(Object.entries(entries));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
};

test('replies are the built-in ones until something changes, survive a restart and tell their listeners', () => {
  const storage = memory();
  const replies = createQuickReplies(storage);
  assert.deepEqual(replies.read(), { enabled: true, items: null });
  assert.equal(replies.read(), replies.read());
  let heard = 0;
  const stop = replies.subscribe(() => { heard += 1; });
  replies.set({ enabled: false });
  replies.set({ items: ['  one ', '', 'two'] });
  stop();
  replies.set({ enabled: true });
  assert.equal(heard, 2);
  assert.deepEqual(createQuickReplies(storage).read(), { enabled: true, items: ['one', 'two'] });
  for (const broken of ['{', '3', '{"items":"x"}']) {
    assert.deepEqual(createQuickReplies(memory({ [QUICK_REPLIES_KEY]: broken })).read(), { enabled: true, items: null });
  }
  const full = { getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem: () => {} };
  const unsaved = createQuickReplies(full);
  unsaved.set({ items: ['kept in memory'] });
  assert.deepEqual(unsaved.read().items, ['kept in memory']);
});

test('imported replies are checked: at most twelve, bounded, text only', () => {
  assert.equal(parseQuickReplies(undefined), null);
  assert.equal(parseQuickReplies('x'), null);
  const { items } = parseQuickReplies({ items: [3, null, 'x'.repeat(900), ...Array.from({ length: 20 }, (_, i) => `r${i}`)] });
  assert.equal(items.length, MAX_QUICK_REPLIES);
  assert.equal(items[0].length, MAX_QUICK_REPLY_CHARS);
  assert.deepEqual(parseQuickReplies({ enabled: false, items: [] }), { enabled: false, items: [] });
});

test('sorting stays inside the list, and a draft keeps every character', () => {
  assert.deepEqual(moveQuickReply(['a', 'b', 'c'], 0, 1), ['b', 'a', 'c']);
  assert.deepEqual(moveQuickReply(['a', 'b'], 0, -1), ['a', 'b']);
  assert.deepEqual(moveQuickReply(['a', 'b'], 1, 1), ['a', 'b']);
  assert.equal(appendToDraft('', 'go'), 'go');
  assert.equal(appendToDraft('  \n', 'go'), 'go');
  assert.equal(appendToDraft('  my draft  ', 'go'), '  my draft  \ngo');
  assert.equal(appendToDraft('my draft\n', 'go'), 'my draft\ngo');
});

test('a quotation keeps line breaks and indentation and drops only the blank lines around it', () => {
  assert.equal(quoteText('\n  \n    if x {\r\n\n      y\n\n'), '>     if x {\n> \n>       y\n');
  assert.equal(quoteText('one'), '> one\n');
});

test('rows with selected text keep their content, and one that is gone keeps its place', () => {
  const row = (id, text = id) => ({ id, text });
  const keyOf = ({ id }) => id;
  const shown = [row('a'), row('b', 'old'), row('c')];
  const next = [row('older'), row('a'), row('b', 'new'), row('c', 'c2'), row('d')];
  assert.deepEqual(holdRows(shown, next, ['b'], keyOf).map(({ text }) => text), ['older', 'a', 'old', 'c2', 'd']);
  assert.equal(holdRows(shown, next, ['b'], keyOf)[2], shown[1]);
  const folded = holdRows(shown, [row('older'), row('a'), row('steps')], ['b'], keyOf);
  assert.deepEqual(folded.map(keyOf), ['older', 'a', 'b', 'steps']);
  // And stays there with the update after that.
  assert.deepEqual(holdRows(folded, [row('older'), row('a'), row('steps'), row('d')], ['b'], keyOf).map(keyOf),
    ['older', 'a', 'b', 'steps', 'd']);
});

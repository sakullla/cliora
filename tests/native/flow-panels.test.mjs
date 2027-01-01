import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryFilePath } from '../../src/features/memory/memoryDocument.ts';
import { holdDuplicates, importable, importItem, withPreview } from '../../src/features/tools/skillImportModel.ts';
import { maskedDifferences, maskPlainSecrets } from '../../src/features/prompts/plainSecrets.ts';
import { runQueue } from '../../src/lib/taskQueue.ts';

const settle = () => new Promise(resolve => setTimeout(resolve));

test('a queue keeps its limit, survives a failure, and stopping lets the running items finish', async () => {
  const gates = new Map();
  const skipped = [];
  const stop = { stopped: false };
  const queue = runQueue(['a', 'b', 'c', 'd', 'e'], 2, stop, item => new Promise((resolve, reject) => gates.set(item, { resolve, reject })), item => skipped.push(item));
  await settle();
  assert.deepEqual([...gates.keys()], ['a', 'b']);
  gates.get('a').reject(new Error('offline'));
  await settle();
  assert.deepEqual([...gates.keys()], ['a', 'b', 'c'], 'a failure frees its place');
  stop.stopped = true;
  let ended = false;
  void queue.then(() => { ended = true; });
  gates.get('b').resolve();
  await settle();
  assert.equal(ended, false, 'c is still running');
  assert.deepEqual(skipped, []);
  gates.get('c').resolve();
  await queue;
  assert.deepEqual(skipped, ['d', 'e']);
  await assert.rejects(runQueue([], 0, { stopped: false }, async () => {}, () => {}), RangeError);
});

const source = subpath => ({ source: 'org/repo', subpath, sourceKind: 'github', label: subpath });
const preview = (name, digest, existingDigest = null) => ({ name, source: 'org/repo', digest, fileCount: 1, compatibility: null, existingDigest, changedFiles: [], changes: [] });

test('only reviewed content is importable, and a second package of one name waits for its own preview', () => {
  const [first, second, unread] = [importItem(source('a/review')), importItem(source('b/review')), importItem(source('c'))];
  const items = holdDuplicates([withPreview(first, preview('review', 'a1')), withPreview(second, preview('review', 'b1')), unread]);
  assert.deepEqual(items.map(item => item.state), ['ready', 'duplicate', 'unread']);
  assert.deepEqual(importable(items).map(item => item.subpath), ['a/review']);
  // The first one is imported: the second still needs a preview against what is installed now.
  const later = holdDuplicates([{ ...items[0], state: 'imported' }, items[1], unread]);
  assert.equal(later[1].state, 'duplicate');
  const again = holdDuplicates([later[0], withPreview(later[1], preview('review', 'b1', 'a1')), unread]);
  assert.equal(again[1].state, 'ready');
  assert.equal(again[1].changed, true, 'the package it replaces is new to the reader');
});

test('reading again marks a preview only when the approved content differs', () => {
  const item = withPreview(importItem(source('a')), preview('a', '1', 'old'));
  assert.equal(item.changed, false);
  assert.equal(withPreview(item, preview('a', '1', 'old')).changed, false);
  assert.equal(withPreview(item, preview('a', '2', 'old')).changed, true);
  assert.equal(withPreview(item, preview('a', '1', 'other')).changed, true);
});

test('a memory path comes from the entry or its neighbours, never from a guessed extension', () => {
  const entries = [{ id: 'notes', path: '/home/x/notes/notes.txt' }];
  assert.deepEqual(memoryFilePath(entries, '/home/x/notes', 'notes'), { path: '/home/x/notes/notes.txt', exact: true });
  assert.deepEqual(memoryFilePath(entries, '/home/x/notes', 'fresh'), { path: '/home/x/notes/fresh.txt', exact: true });
  assert.deepEqual(memoryFilePath([{ id: 'a', path: 'C:\\m\\a.md' }], 'C:\\m', 'b'), { path: 'C:\\m\\b.md', exact: true });
  assert.deepEqual(memoryFilePath([], '/home/x/notes', 'fresh'), { path: '/home/x/notes', exact: false });
});

test('values that differ only behind the mask are counted, and a visible change does not hide them', () => {
  const file = (token, password, note = 'same') => `# Notes\n${note}\ntoken: ${token}\npassword: ${password}\n`;
  assert.equal(maskPlainSecrets(file('canary-a', 'x1')).text, maskPlainSecrets(file('canary-b', 'x1')).text);
  assert.equal(maskedDifferences(file('canary-a', 'x1'), file('canary-a', 'x1')), 0);
  assert.equal(maskedDifferences(file('canary-a', 'x1'), file('canary-b', 'x1')), 1);
  assert.equal(maskedDifferences(file('canary-a', 'x1'), file('canary-b', 'x2')), 2);
  assert.equal(maskedDifferences(file('canary-a', 'x1'), file('canary-b', 'x1', 'edited')), 1);
  assert.equal(maskedDifferences('Bearer canary-a1 Bearer canary-b1', 'Bearer canary-b1 Bearer canary-a1'), 2, 'swapped values');
  assert.equal(maskedDifferences('', '# New'), 0);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildNumberedDiffRows,
  expandNumberedSkipRow,
  formatUnifiedPatch,
} from '../../src/lib/textDiff.ts';
import {
  ACP_DRAFT_MAX_CHARS,
  ACP_DRAFT_MAX_ENTRIES,
  ACP_DRAFT_STORAGE_KEY,
  clearAcpDraft,
  readAcpDraft,
  remapAcpDraft,
  writeAcpDraft,
} from '../../src/features/sessions/acp/acpDraftStorage.ts';

test('buildNumberedDiffRows populates exact 1-based skip line bounds for leading, middle, and trailing unchanged blocks', () => {
  const before = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const after = [...before];
  after[10] = 'line 11 changed';
  after.splice(30, 0, 'inserted after 30');

  const result = buildNumberedDiffRows(before.join('\n'), after.join('\n'), { context: 2 });
  assert.equal(result.tooLarge, false);
  assert.equal(result.added, 2);
  assert.equal(result.removed, 1);

  const skips = result.rows.filter((row) => row.kind === 'skip');
  assert.equal(skips.length, 3);

  // Leading skip: lines 1..8 (8 lines before line 9..13 context around line 11)
  assert.deepEqual(skips[0], { kind: 'skip', count: 8, oldStart: 1, oldEnd: 8, newStart: 1, newEnd: 8 });
  // Middle skip: lines 14..28 (15 lines between hunk 1 ending at 13 and hunk 2 starting at 29)
  assert.deepEqual(skips[1], { kind: 'skip', count: 15, oldStart: 14, oldEnd: 28, newStart: 14, newEnd: 28 });
  // Trailing skip: old 33..40, new 34..41 (8 lines after hunk 2 ending at old 32 / new 33)
  assert.deepEqual(skips[2], { kind: 'skip', count: 8, oldStart: 33, oldEnd: 40, newStart: 34, newEnd: 41 });
});

test('expandNumberedSkipRow expands leading from bottom, trailing from top, middle from both ends, and fully clears when exhausted', () => {
  const before = Array.from({ length: 50 }, (_, i) => `L${i + 1}`);
  const leading = { kind: 'skip', count: 30, oldStart: 1, oldEnd: 30, newStart: 1, newEnd: 30 };

  const leadStep = expandNumberedSkipRow(leading, before, { expanded: 20, position: 'leading' });
  assert.equal(leadStep[0].kind, 'skip');
  assert.deepEqual(leadStep[0], { kind: 'skip', count: 10, oldStart: 1, oldEnd: 10, newStart: 1, newEnd: 10 });
  assert.equal(leadStep.length, 21);
  assert.deepEqual(leadStep[1], { kind: 'equal', text: 'L11', oldLine: 11, newLine: 11 });
  assert.deepEqual(leadStep[20], { kind: 'equal', text: 'L30', oldLine: 30, newLine: 30 });

  const trailing = { kind: 'skip', count: 25, oldStart: 26, oldEnd: 50, newStart: 27, newEnd: 51 };
  const trailStep = expandNumberedSkipRow(trailing, before, { expanded: 20, position: 'trailing' });
  assert.equal(trailStep.length, 21);
  assert.deepEqual(trailStep[0], { kind: 'equal', text: 'L26', oldLine: 26, newLine: 27 });
  assert.deepEqual(trailStep[19], { kind: 'equal', text: 'L45', oldLine: 45, newLine: 46 });
  assert.deepEqual(trailStep[20], { kind: 'skip', count: 5, oldStart: 46, oldEnd: 50, newStart: 47, newEnd: 51 });

  const middle = { kind: 'skip', count: 30, oldStart: 11, oldEnd: 40, newStart: 12, newEnd: 41 };
  const midStep = expandNumberedSkipRow(middle, before, { expanded: 20, position: 'middle' });
  assert.equal(midStep.length, 21);
  assert.deepEqual(midStep[0], { kind: 'equal', text: 'L11', oldLine: 11, newLine: 12 });
  assert.deepEqual(midStep[9], { kind: 'equal', text: 'L20', oldLine: 20, newLine: 21 });
  assert.deepEqual(midStep[10], { kind: 'skip', count: 10, oldStart: 21, oldEnd: 30, newStart: 22, newEnd: 31 });
  assert.deepEqual(midStep[11], { kind: 'equal', text: 'L31', oldLine: 31, newLine: 32 });
  assert.deepEqual(midStep[20], { kind: 'equal', text: 'L40', oldLine: 40, newLine: 41 });

  const full = expandNumberedSkipRow(middle, before, { expanded: 30, position: 'middle' });
  assert.equal(full.length, 30);
  assert.equal(full.some((row) => row.kind === 'skip'), false);
});

test('formatUnifiedPatch emits valid unified diff for modified, added, deleted, renamed, and unchanged files', () => {
  // Unchanged
  assert.equal(formatUnifiedPatch('src/a.ts', 'same\n', 'same\n'), '');

  // Added file
  const added = formatUnifiedPatch('./src\\new.ts', null, 'const a = 1;\nconst b = 2;\n');
  assert.equal(added, [
    '--- /dev/null',
    '+++ b/src/new.ts',
    '@@ -0,0 +1,2 @@',
    '+const a = 1;',
    '+const b = 2;',
    '',
  ].join('\n'));

  // Deleted file
  const deleted = formatUnifiedPatch('src/old.ts', 'alpha\nbeta\n', '');
  assert.equal(deleted, [
    '--- a/src/old.ts',
    '+++ b/src/old.ts',
    '@@ -1,2 +0,0 @@',
    '-alpha',
    '-beta',
    '',
  ].join('\n'));

  // Modified file with two separate hunks and rename oldPath
  const before = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`);
  const after = [...before];
  after[1] = 'row-2-edited';
  after[18] = 'row-19-edited';
  const patch = formatUnifiedPatch('src/renamed.ts', before.join('\n'), after.join('\n'), { context: 2, oldPath: 'src/original.ts' });
  assert.equal(patch, [
    '--- a/src/original.ts',
    '+++ b/src/renamed.ts',
    '@@ -1,4 +1,4 @@',
    ' row-1',
    '-row-2',
    '+row-2-edited',
    ' row-3',
    ' row-4',
    '@@ -17,4 +17,4 @@',
    ' row-17',
    ' row-18',
    '-row-19',
    '+row-19-edited',
    ' row-20',
    '',
  ].join('\n'));
});

test('acpDraftStorage persists bounded plain-text drafts, remaps/clears ids, and degrades safely without localStorage', () => {
  // Without window.localStorage in Node, memory fallback still works cleanly.
  writeAcpDraft('s1', 'hello draft');
  assert.equal(readAcpDraft('s1'), 'hello draft');
  remapAcpDraft('s1', 's2');
  assert.equal(readAcpDraft('s1'), '');
  assert.equal(readAcpDraft('s2'), 'hello draft');
  clearAcpDraft('s2');
  assert.equal(readAcpDraft('s2'), '');

  // Simulate window.localStorage to verify serialization, truncation, and LRU cap.
  const store = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
  };
  try {
    writeAcpDraft('long', 'x'.repeat(ACP_DRAFT_MAX_CHARS + 500));
    assert.equal(readAcpDraft('long').length, ACP_DRAFT_MAX_CHARS);
    clearAcpDraft('long');
    assert.equal(store.has(ACP_DRAFT_STORAGE_KEY), false);

    for (let i = 0; i < ACP_DRAFT_MAX_ENTRIES + 5; i += 1) {
      writeAcpDraft(`sess-${i}`, `draft-${i}`);
    }
    const raw = JSON.parse(store.get(ACP_DRAFT_STORAGE_KEY));
    assert.equal(Object.keys(raw).length, ACP_DRAFT_MAX_ENTRIES);
    assert.equal(readAcpDraft('sess-0'), '');
    assert.equal(readAcpDraft(`sess-${ACP_DRAFT_MAX_ENTRIES + 4}`), `draft-${ACP_DRAFT_MAX_ENTRIES + 4}`);
  } finally {
    globalThis.window = prevWindow;
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildNumberedDiffRows,
  buildSplitDiffRows,
} from '../../src/lib/textDiff.ts';
import {
  diffChangeLetter,
  untrackedWorktreePaths,
  worktreeChangesToEntries,
} from '../../src/features/sessions/acp/changedFilesModel.ts';
import {
  ACP_DIFF_SPLIT_MIN_WIDTH,
  ACP_DIFF_VIEW_MODE_STORAGE_KEY,
  buildSplitHunkRowMap,
  computeRowLimitForHunk,
  diffHunkRanges,
  extractDiffHunks,
  findSplitRowIndexForHunk,
  hunkContentHash,
  netDiffHunkRanges,
  readDiffViewMode,
  resolveEffectiveDiffViewMode,
  stepHunkIndex,
  writeDiffViewMode,
} from '../../src/features/sessions/acp/diffHunksModel.ts';

test('buildSplitDiffRows aligns skips/equals, pairs interleaved and grouped edits with word pieces, and pads unbalanced hunks', () => {
  const before = [
    'line 1',
    'line 2',
    'line 3',
    'line 4',
    'const value = 1;',
    'const extraOld = true;',
    'const kept = 42;',
    'tail 1',
    'tail 2',
    'tail 3',
    'tail 4',
  ].join('\n');
  const after = [
    'line 1',
    'line 2',
    'line 3',
    'line 4',
    'const value = 2;',
    'const kept = 42;',
    'tail 1',
    'tail 2',
    'tail 3',
    'tail 4',
  ].join('\n');

  const numbered = buildNumberedDiffRows(before, after, { context: 1 });
  const split = buildSplitDiffRows(numbered.rows);

  assert.equal(split[0].kind, 'skip');
  assert.equal(split[0].count, 3);
  assert.equal(split[0].oldStart, 1);
  assert.equal(split[0].newStart, 1);

  assert.equal(split[1].kind, 'pair');
  assert.equal(split[1].left?.kind, 'equal');
  assert.equal(split[1].right?.kind, 'equal');
  assert.equal(split[1].left?.oldLine, 4);
  assert.equal(split[1].right?.newLine, 4);

  assert.equal(split[2].kind, 'pair');
  assert.equal(split[2].left?.kind, 'delete');
  assert.equal(split[2].left?.oldLine, 5);
  assert.equal(split[2].left?.text, 'const value = 1;');
  assert.ok(Array.isArray(split[2].left?.pieces) && split[2].left.pieces.length > 0);
  assert.equal(split[2].right?.kind, 'insert');
  assert.equal(split[2].right?.newLine, 5);
  assert.equal(split[2].right?.text, 'const value = 2;');
  assert.ok(Array.isArray(split[2].right?.pieces) && split[2].right.pieces.length > 0);

  assert.equal(split[3].kind, 'pair');
  assert.equal(split[3].left?.kind, 'delete');
  assert.equal(split[3].left?.oldLine, 6);
  assert.equal(split[3].right, null);

  assert.equal(split[4].kind, 'pair');
  assert.equal(split[4].left?.oldLine, 7);
  assert.equal(split[4].right?.newLine, 6);

  const grouped = buildSplitDiffRows([
    { kind: 'delete', text: 'old-1', oldLine: 1, newLine: null },
    { kind: 'insert', text: 'new-1', oldLine: null, newLine: 1 },
    { kind: 'insert', text: 'new-2', oldLine: null, newLine: 2 },
  ]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, 'pair');
  assert.equal(grouped[0].left?.text, 'old-1');
  assert.equal(grouped[0].right?.text, 'new-1');
  assert.equal(grouped[1].kind, 'pair');
  assert.equal(grouped[1].left, null);
  assert.equal(grouped[1].right?.text, 'new-2');

  const addedOnly = buildSplitDiffRows(buildNumberedDiffRows(null, 'a\nb\n').rows);
  assert.equal(addedOnly.length, 2);
  assert.equal(addedOnly[0].kind, 'pair');
  assert.equal(addedOnly[0].left, null);
  assert.equal(addedOnly[0].right?.newLine, 1);
  assert.equal(addedOnly[1].left, null);
  assert.equal(addedOnly[1].right?.newLine, 2);
});

test('diff view mode persists to localStorage and falls back from Split to Unified below 560px', () => {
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
    writeDiffViewMode('split');
    assert.equal(store.get(ACP_DIFF_VIEW_MODE_STORAGE_KEY), 'split');
    assert.equal(readDiffViewMode(), 'split');

    assert.deepEqual(resolveEffectiveDiffViewMode('split', ACP_DIFF_SPLIT_MIN_WIDTH - 1), {
      mode: 'unified',
      autoFallback: true,
    });
    assert.deepEqual(resolveEffectiveDiffViewMode('split', ACP_DIFF_SPLIT_MIN_WIDTH), {
      mode: 'split',
      autoFallback: false,
    });
    assert.deepEqual(resolveEffectiveDiffViewMode('unified', 320), {
      mode: 'unified',
      autoFallback: false,
    });

    writeDiffViewMode('unified');
    assert.equal(readDiffViewMode(), 'unified');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('worktreeChangesToEntries, diffChangeLetter, and untrackedWorktreePaths map Git worktree diffs cleanly', () => {
  const rawChanges = [
    {
      path: 'src/new.ts',
      oldPath: null,
      status: 'untracked',
      staged: false,
      unstaged: true,
      additions: null,
      deletions: null,
    },
    {
      path: 'assets/logo.png',
      oldPath: null,
      status: 'modify',
      staged: true,
      unstaged: false,
      additions: null,
      deletions: null,
    },
  ];
  const entries = worktreeChangesToEntries(
    rawChanges,
    {
      'src/new.ts': {
        path: 'src/new.ts',
        oldPath: null,
        change: 'add',
        oldText: null,
        newText: 'export const a = 1;\nexport const b = 2;\n',
        isBinary: false,
        truncated: false,
      },
      'assets/logo.png': {
        path: 'assets/logo.png',
        oldPath: null,
        change: 'binary',
        oldText: null,
        newText: '',
        isBinary: true,
        truncated: false,
      },
    },
  );

  assert.equal(entries.length, 2);
  assert.equal(entries[0].change, 'add');
  assert.equal(entries[0].hasDiff, true);
  assert.equal(entries[0].added, 2);
  assert.equal(entries[0].removed, 0);
  assert.equal(entries[0].stepId, 'worktree');
  assert.equal(entries[1].change, 'binary');
  assert.equal(entries[1].isBinary, true);

  const untracked = untrackedWorktreePaths(rawChanges);
  assert.equal(untracked.has('src/new.ts'), true);
  assert.equal(untracked.has('assets/logo.png'), false);

  assert.equal(diffChangeLetter('add', true), '?');
  assert.equal(diffChangeLetter('add', false), 'A');
  assert.equal(diffChangeLetter('modify'), 'M');
  assert.equal(diffChangeLetter('delete'), 'D');
  assert.equal(diffChangeLetter('rename'), 'R');
  assert.equal(diffChangeLetter('copy'), 'C');
  assert.equal(diffChangeLetter('binary'), 'B');
  assert.equal(diffChangeLetter('patch'), 'P');
});

test('diffHunksModel extracts contiguous hunks, maps them to Split rows, and computes expanded row limits', () => {
  assert.deepEqual(extractDiffHunks([]), []);
  assert.deepEqual(extractDiffHunks([
    { kind: 'skip', count: 5, oldStart: 1, oldEnd: 5, newStart: 1, newEnd: 5 },
    { kind: 'equal', text: 'same', oldLine: 6, newLine: 6 },
  ]), []);

  const beforeLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const afterLines = [...beforeLines];
  afterLines.splice(3, 3, 'replaced-4-6');
  afterLines.splice(15, 0, 'inserted-a', 'inserted-b');
  afterLines.splice(27, 1);

  const numbered = buildNumberedDiffRows(beforeLines.join('\n'), afterLines.join('\n'), { context: 1 });
  const hunks = extractDiffHunks(numbered.rows);
  assert.equal(hunks.length, 3);

  assert.equal(hunks[0].index, 0);
  assert.equal(hunks[0].removed, 3);
  assert.equal(hunks[0].added, 1);
  assert.equal(hunks[0].firstLine, 4);
  assert.equal(hunks[0].endRowIndex - hunks[0].startRowIndex + 1, 4);

  assert.equal(hunks[1].index, 1);
  assert.equal(hunks[1].removed, 0);
  assert.equal(hunks[1].added, 2);
  assert.equal(hunks[1].firstLine, 16);

  assert.equal(hunks[2].index, 2);
  assert.equal(hunks[2].removed, 1);
  assert.equal(hunks[2].added, 0);
  assert.equal(hunks[2].firstLine, 28);

  const splitRows = buildSplitDiffRows(numbered.rows);
  const splitMap = buildSplitHunkRowMap(splitRows);
  for (const hunk of hunks) {
    const splitIndex = findSplitRowIndexForHunk(splitRows, numbered.rows, hunk);
    assert.ok(splitIndex >= 0, `hunk ${hunk.index} should map into splitRows`);
    assert.equal(splitMap.startByRow.get(splitIndex), hunk.index);
    assert.equal(splitMap.hunkByRow.get(splitIndex), hunk.index);
  }

  const hunk0SplitStart = findSplitRowIndexForHunk(splitRows, numbered.rows, hunks[0]);
  assert.equal(splitMap.hunkByRow.get(hunk0SplitStart), 0);
  assert.equal(splitMap.hunkByRow.get(hunk0SplitStart + 1), 0);
  assert.equal(splitMap.hunkByRow.get(hunk0SplitStart + 2), 0);
  assert.equal(splitMap.endByRow.get(hunk0SplitStart + 2), 0);

  const prefixRows = numbered.rows.slice(0, hunks[1].startRowIndex);
  const prefixSplit = buildSplitDiffRows(prefixRows);
  assert.equal(findSplitRowIndexForHunk(prefixSplit, numbered.rows, hunks[0]), hunk0SplitStart);
  assert.equal(findSplitRowIndexForHunk(prefixSplit, numbered.rows, hunks[1]), -1);
  assert.equal(findSplitRowIndexForHunk(prefixSplit, numbered.rows, hunks[2]), -1);

  const newFileDiff = buildNumberedDiffRows(null, 'a\nb\nc\n');
  const newFileHunks = extractDiffHunks(newFileDiff.rows);
  assert.equal(newFileHunks.length, 1);
  assert.deepEqual(newFileHunks[0], {
    index: 0,
    startRowIndex: 0,
    endRowIndex: 2,
    firstLine: 1,
    added: 3,
    removed: 0,
  });

  assert.equal(computeRowLimitForHunk({ startRowIndex: 0 }, 400, 400), 400);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 399 }, 400, 400), 400);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 400 }, 400, 400), 800);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 805 }, 400, 400), 1200);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 120 }, 1200, 400), 1200);

  assert.equal(stepHunkIndex(0, 0, 1), -1);
  assert.equal(stepHunkIndex(0, 1, 1), 0);
  assert.equal(stepHunkIndex(0, 1, -1), 0);
  assert.equal(stepHunkIndex(0, 3, 1), 1);
  assert.equal(stepHunkIndex(2, 3, 1), 0);
  assert.equal(stepHunkIndex(0, 3, -1), 2);
});

/** Apply a hunk the way the host's `splice_hunk` does (line terminators kept). */
function spliceLikeHost(base, current, hunk) {
  const lines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const baseLines = lines(base);
  const currentLines = lines(current);
  return [
    ...currentLines.slice(0, hunk.newStart - 1),
    ...baseLines.slice(hunk.oldStart - 1, hunk.oldStart - 1 + hunk.oldCount),
    ...currentLines.slice(hunk.newStart - 1 + hunk.newCount),
  ].join('');
}

test('net-diff hunk ranges use splitLines numbering for first, middle, last and pure insert/delete hunks', () => {
  const base = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n';
  const current = 'one\n2\n3\n4\n5\nsix\n6b\n7\n8\n9\n10\n12\n';
  const ranges = netDiffHunkRanges(base, current);
  assert.deepEqual(ranges.map(({ oldStart, oldCount, newStart, newCount }) => ({ oldStart, oldCount, newStart, newCount })), [
    { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 },
    { oldStart: 6, oldCount: 1, newStart: 6, newCount: 2 },
    { oldStart: 11, oldCount: 1, newStart: 12, newCount: 0 },
  ]);
  assert.equal(spliceLikeHost(base, current, ranges[0]), '1\n2\n3\n4\n5\nsix\n6b\n7\n8\n9\n10\n12\n');
  assert.equal(spliceLikeHost(base, current, ranges[1]), 'one\n2\n3\n4\n5\n6\n7\n8\n9\n10\n12\n');
  assert.equal(spliceLikeHost(base, current, ranges[2]), 'one\n2\n3\n4\n5\nsix\n6b\n7\n8\n9\n10\n11\n12\n');

  assert.deepEqual(netDiffHunkRanges(null, 'a\nb\n').map((range) => [range.oldStart, range.oldCount, range.newStart, range.newCount]), [[1, 0, 1, 2]]);
  const crlf = netDiffHunkRanges('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n');
  assert.deepEqual(crlf.map((range) => [range.oldStart, range.oldCount, range.newStart, range.newCount]), [[2, 1, 2, 1]]);
  assert.equal(crlf[0].hash, hunkContentHash(['b\r'], ['B\r']));
  assert.equal(spliceLikeHost('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n', crlf[0]), 'a\r\nb\r\nc\r\n');

  const diff = buildNumberedDiffRows(base, current, { context: 0 });
  assert.deepEqual(diffHunkRanges(diff.rows, extractDiffHunks(diff.rows)).map((range) => range.newStart), [1, 6, 12]);
});

test('hunk content hash identifies the change itself, not its position', () => {
  const first = netDiffHunkRanges('a\nb\nc\n', 'a\nB\nc\n')[0];
  const moved = netDiffHunkRanges('x\ny\na\nb\nc\n', 'x\ny\na\nB\nc\n')[0];
  assert.equal(first.hash, moved.hash);
  assert.notEqual(first.newStart, moved.newStart);
  const other = netDiffHunkRanges('a\nb\nc\n', 'a\nBB\nc\n')[0];
  assert.notEqual(first.hash, other.hash);
  assert.notEqual(hunkContentHash(['x'], []), hunkContentHash([], ['x']));
  assert.match(first.hash, /^[0-9a-f]{16}$/);
});

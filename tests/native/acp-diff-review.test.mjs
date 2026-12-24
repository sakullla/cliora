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
import {
  ACP_DIFF_COMMENTS_MAX,
  ACP_DIFF_COMMENTS_MAX_SESSIONS,
  ACP_DIFF_COMMENTS_STORAGE_KEY,
  ACP_DIFF_COMMENT_BODY_MAX,
  ACP_DIFF_COMMENT_EXCERPT_MAX,
  addDiffComment,
  clearDiffComments,
  commentsForPath,
  commentsToSend,
  countCommentsByPath,
  formatDiffReviewComments,
  markDiffCommentsSent,
  reviewReceipt,
  mergeReviewDraft,
  reconcileReviewQueue,
  reconcileDiffComments,
  relocateDiffComment,
  hasStaleReview,
  resolveDiffLine,
  readDiffComments,
  reloadDiffCommentsFromStorage,
  remapDiffComments,
  removeDiffComment,
  sanitizeCommentExcerpt,
  updateDiffComment,
} from '../../src/features/sessions/acp/diffCommentsModel.ts';

test('diff anchors follow a unique line, isolate sides and block changed, ambiguous or removed notes', () => {
  const id = 'test-reanchor';
  const target = { path: 'src/a.ts', side: 'new', line: 1, lineKind: 'add', codeExcerpt: 'return answer;', body: 'check' };
  addDiffComment(id, target);
  const firstDraft = formatDiffReviewComments(readDiffComments(id), '/demo');
  const refresh = source => reconcileDiffComments(id, '/demo/src/a.ts', '/demo', target.codeExcerpt, source);
  refresh('first\r\nreturn answer;');
  assert.equal(readDiffComments(id)[0].line, 2);
  assert.equal(hasStaleReview(id, firstDraft, '/demo'), true);
  assert.equal(hasStaleReview(id, 'before ' + firstDraft, '/demo'), true);
  const draft = formatDiffReviewComments(readDiffComments(id), '/demo');
  assert.equal(hasStaleReview(id, draft, '/demo'), false);
  assert.equal(resolveDiffLine({ ...target, side: 'old' }, null, target.codeExcerpt), null);
  for (const source of ['changed;', 'return answer;\nreturn answer;', '']) {
    refresh(source);
    assert.equal(readDiffComments(id)[0].stale, true);
    assert.equal(hasStaleReview(id, draft, '/demo'), true);
    assert.equal(hasStaleReview(id, firstDraft, '/demo'), true);
    assert.equal(hasStaleReview(id, 'unrelated', '/demo'), false);
    assert.deepEqual(commentsToSend(readDiffComments(id)), []);
    assert.equal(readDiffComments(id)[0].codeExcerpt, target.codeExcerpt);
  }
  refresh('return answer;');
  assert.equal(commentsToSend(readDiffComments(id))[0].line, 1);
  refresh('const x = 1;');
  const note = readDiffComments(id)[0];
  const destination = { ...target, codeExcerpt: 'const x = 1;' };
  assert.equal(relocateDiffComment(id, note, destination, null, 'const x = 1;\nconst x = 1;'), false);
  assert.equal(relocateDiffComment(id, note, destination, null, 'const x = 1;'), true);
  assert.equal(relocateDiffComment(id, note, destination, null, 'const x = 1;'), false);
  assert.equal(commentsToSend(readDiffComments(id))[0].id, note.id);
  assert.equal(readDiffComments(id)[0].codeExcerpt, destination.codeExcerpt);
  clearDiffComments(id);
});

test('shortening a review replaces its old text and never consumes a verification request', () => {
  const shorter = '## Diff Review (1 comment)\n先测试';
  const old = shorter + '再提交';
  const draft = mergeReviewDraft('前言\n\n' + old, '仅验证', 'verify', old);
  assert.equal(draft, '前言\n\n' + old + '\n\n仅验证');
  assert.equal(mergeReviewDraft(draft, shorter, 'review', old), '前言\n\n' + shorter + '\n\n仅验证');
  assert.equal(mergeReviewDraft('仅验证', shorter, 'review'), '仅验证\n\n' + shorter);
  assert.equal(mergeReviewDraft(old + '（手改）', shorter, 'review', old), null);
});
import {
  ACP_DIFF_KEPT_MAX_PER_SESSION,
  ACP_DIFF_KEPT_MAX_SESSIONS,
  ACP_DIFF_KEPT_STORAGE_KEY,
  clearDiffKept,
  isDiffHunkKept,
  keepDiffHunks,
  keptHunkHashes,
  reloadDiffKeptFromStorage,
  unkeepDiffHunk,
} from '../../src/features/sessions/acp/diffKeptModel.ts';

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

test('diff comments store isolates sessions, enforces bounds, supports CRUD/remap, and matches normalized paths', () => {
  const sA = 'test-diff-comments-a';
  const sB = 'test-diff-comments-b';
  const sC = 'test-diff-comments-c';
  clearDiffComments(sA);
  clearDiffComments(sB);
  clearDiffComments(sC);

  try {
    // Reject invalid inputs
    assert.equal(addDiffComment(sA, {
      path: 'src/a.ts',
      side: 'new',
      line: 0,
      lineKind: 'add',
      codeExcerpt: 'x',
      body: 'valid',
    }), null);
    assert.equal(addDiffComment(sA, {
      path: 'src/a.ts',
      side: 'new',
      line: 5,
      lineKind: 'add',
      codeExcerpt: 'x',
      body: '   \n  ',
    }), null);

    // Add comment with control chars and oversized excerpt/body
    const created = addDiffComment(sA, {
      path: '/repo/src/a.ts',
      side: 'new',
      line: 12,
      lineKind: 'add',
      codeExcerpt: `const s = "\u001b[31mhi\nnext"; ${'a'.repeat(300)}`,
      body: `Fix this\r\n${'b'.repeat(ACP_DIFF_COMMENT_BODY_MAX + 100)}`,
    });
    assert.ok(created);
    assert.equal(created.codeExcerpt.length, ACP_DIFF_COMMENT_EXCERPT_MAX);
    assert.equal(created.codeExcerpt.includes('\u001b'), false);
    assert.equal(created.codeExcerpt.includes('\n'), false);
    assert.equal(created.body.length, ACP_DIFF_COMMENT_BODY_MAX);

    // Session isolation
    assert.equal(commentsForPath([created], 'src/a.ts', '/repo').length, 1);
    assert.equal(countCommentsByPath([created], '/repo').get('src/a.ts'), 1);

    // Update and reject empty update
    assert.equal(updateDiffComment(sA, created.id, '   '), null);
    const updated = updateDiffComment(sA, created.id, 'Updated review note');
    assert.equal(updated?.body, 'Updated review note');

    // Enforce per-session 64-comment cap
    for (let i = 1; i < ACP_DIFF_COMMENTS_MAX; i += 1) {
      const item = addDiffComment(sA, {
        path: 'src/b.ts',
        side: 'old',
        line: i,
        lineKind: 'delete',
        codeExcerpt: `old ${i}`,
        body: `note ${i}`,
      });
      assert.ok(item, `comment ${i} should succeed`);
    }
    const overflow = addDiffComment(sA, {
      path: 'src/b.ts',
      side: 'new',
      line: 999,
      lineKind: 'add',
      codeExcerpt: 'overflow',
      body: 'should be blocked',
    });
    assert.equal(overflow, null);

    // Remove one frees capacity
    assert.equal(removeDiffComment(sA, created.id), true);
    assert.equal(removeDiffComment(sA, 'missing-id'), false);
    assert.ok(addDiffComment(sA, {
      path: 'src/c.ts',
      side: 'new',
      line: 1,
      lineKind: 'context',
      codeExcerpt: 'ok',
      body: 'fits now',
    }));

    // Remap moves comments to new session id
    assert.ok(addDiffComment(sB, {
      path: 'src/x.ts',
      side: 'new',
      line: 3,
      lineKind: 'add',
      codeExcerpt: 'hello',
      body: 'migrate me',
    }));
    remapDiffComments(sB, sC);
    assert.equal(readDiffComments(sB).length, 0);
    assert.equal(readDiffComments(sC).length, 1);
    assert.equal(readDiffComments(sC)[0].body, 'migrate me');
  } finally {
    clearDiffComments(sA);
    clearDiffComments(sB);
    clearDiffComments(sC);
  }
});

test('formatDiffReviewComments writes file:line, the code excerpt and the note, and keeps {{cliora-secret:<uuid>}} verbatim', () => {
  const secretToken = '{{cliora-secret:550e8400-e29b-41d4-a716-446655440000}}';
  const markdown = formatDiffReviewComments([
    {
      id: 'c1',
      path: '/workspace/project/src/auth.ts',
      side: 'new',
      line: 18,
      lineKind: 'add',
      codeExcerpt: `const header = \`Bearer ${secretToken}\`;`,
      body: `Please rotate ${secretToken} via the secret store instead of logging it.\nKeep retry logic intact.`,
      createdAt: 1,
    },
    {
      id: 'c2',
      path: '/workspace/project/src/legacy.ts',
      side: 'old',
      line: 42,
      lineKind: 'delete',
      codeExcerpt: 'export const fallback = true;',
      body: 'Confirm no callers depend on this export.',
      createdAt: 2,
    },
  ], '/workspace/project');

  assert.match(markdown, /^## Diff Review \(2 comments\)/);
  assert.ok(markdown.includes('1. `src/auth.ts:18` (added)'));
  assert.ok(markdown.includes('2. `src/legacy.ts:42` (deleted)'));
  assert.ok(markdown.includes(`> \`\`+ const header = \`Bearer ${secretToken}\`;\`\``));
  assert.ok(markdown.includes(`   Please rotate ${secretToken} via the secret store instead of logging it.`));
  assert.ok(markdown.includes('   Keep retry logic intact.'));
  assert.ok(markdown.includes('> `- export const fallback = true;`'));

  const trailingTick = formatDiffReviewComments([
    { id: 'c3', path: 'src/t.ts', side: 'new', line: 3, lineKind: 'add', codeExcerpt: 'return `ok`', body: 'Check template literal.', createdAt: 3 },
  ]);
  assert.ok(trailingTick.includes('> `` + return `ok` ``'));
  assert.ok(trailingTick.startsWith('## Diff Review (1 comment)'));
  assert.equal(formatDiffReviewComments([]), '');
  assert.equal(sanitizeCommentExcerpt(`token=${secretToken}\u0007`), `token=${secretToken}\u2407`);
});

test('send all marks comments as sent; later sends cover only new or edited comments', () => {
  const sid = 'test-diff-comments-sent';
  clearDiffComments(sid);
  try {
    const first = addDiffComment(sid, { path: 'src/a.ts', side: 'new', line: 2, lineKind: 'add', codeExcerpt: 'a', body: 'first' });
    const second = addDiffComment(sid, { path: 'src/a.ts', side: 'new', line: 3, lineKind: 'add', codeExcerpt: 'b', body: 'second' });
    assert.ok(first && second);
    assert.equal(first.sentAt, null);
    assert.deepEqual(commentsToSend(readDiffComments(sid)).map((item) => item.id), [first.id, second.id]);

    assert.equal(markDiffCommentsSent(sid, [first.id, second.id], 1000), 2);
    assert.ok(readDiffComments(sid).every((item) => item.sentAt === 1000));
    // An acknowledged batch is never re-submitted by a second click.
    assert.equal(commentsToSend(readDiffComments(sid)).length, 0);

    const third = addDiffComment(sid, { path: 'src/b.ts', side: 'old', line: 9, lineKind: 'context', codeExcerpt: 'c', body: 'third' });
    assert.deepEqual(commentsToSend(readDiffComments(sid)).map((item) => item.id), [third.id]);

    // Editing a sent comment makes it unsent again.
    updateDiffComment(sid, first.id, 'first, revised');
    assert.deepEqual(commentsToSend(readDiffComments(sid)).map((item) => item.id).sort(), [first.id, third.id].sort());
    assert.equal(markDiffCommentsSent(sid, ['missing'], 2000), 0);
  } finally {
    clearDiffComments(sid);
  }
});

test('diff comments persist to localStorage, hydrate safely without ID collisions, enforce 40-session LRU, and remove on clear', () => {
  const store = new Map();
  let removeCalls = 0;
  const makeStorage = () => ({
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { removeCalls += 1; store.delete(key); },
  });

  const prevWindow = globalThis.window;
  const secretToken = '{{cliora-secret:550e8400-e29b-41d4-a716-446655440000}}';
  globalThis.window = { localStorage: makeStorage() };

  try {
    reloadDiffCommentsFromStorage();

    // Seed pre-existing persisted comments including high sequence ID, oversized fields, invalid entry, and secret placeholder
    store.set(ACP_DIFF_COMMENTS_STORAGE_KEY, JSON.stringify({
      'sess-hydrate': [
        {
          id: 'diff-comment-500',
          path: 'src/auth.ts',
          side: 'new',
          line: 14,
          lineKind: 'add',
          codeExcerpt: `const key = "${secretToken}"; ${'x'.repeat(300)}`,
          body: `Keep ${secretToken} masked.\r\n${'y'.repeat(ACP_DIFF_COMMENT_BODY_MAX + 50)}`,
          createdAt: 123456,
        },
        { id: 'bad-empty-body', path: 'src/auth.ts', side: 'new', line: 15, lineKind: 'add', codeExcerpt: 'x', body: '   ' },
        { id: 'bad-line', path: 'src/auth.ts', side: 'new', line: 0, lineKind: 'add', codeExcerpt: 'x', body: 'nope' },
      ],
    }));

    // Simulate reload with a fresh Storage handle referencing the same backing store
    globalThis.window = { localStorage: makeStorage() };
    const restored = readDiffComments('sess-hydrate');
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, 'diff-comment-500');
    assert.equal(restored[0].codeExcerpt.length, ACP_DIFF_COMMENT_EXCERPT_MAX);
    assert.ok(restored[0].codeExcerpt.includes(secretToken));
    assert.equal(restored[0].body.length, ACP_DIFF_COMMENT_BODY_MAX);
    assert.ok(restored[0].body.includes(secretToken));
    // Stable reference for useSyncExternalStore
    assert.equal(Object.is(restored, readDiffComments('sess-hydrate')), true);

    // Next comment ID must advance past diff-comment-500 without collision
    const nextComment = addDiffComment('sess-hydrate', {
      path: 'src/auth.ts',
      side: 'new',
      line: 20,
      lineKind: 'add',
      codeExcerpt: 'return true;',
      body: 'Second note after reload',
    });
    assert.ok(nextComment);
    assert.notEqual(nextComment.id, 'diff-comment-500');
    assert.equal(nextComment.id, 'diff-comment-501');

    // Persisted payload contains both comments under the dedicated key
    const savedAfterAdd = JSON.parse(store.get(ACP_DIFF_COMMENTS_STORAGE_KEY));
    assert.equal(savedAfterAdd['sess-hydrate'].length, 2);

    // Clearing the session when empty removes the localStorage key completely
    clearDiffComments('sess-hydrate');
    assert.equal(readDiffComments('sess-hydrate').length, 0);
    assert.equal(store.has(ACP_DIFF_COMMENTS_STORAGE_KEY), false);
    assert.ok(removeCalls >= 1);

    // Enforce 40-session LRU bound; touching session-0 refreshes its recency
    for (let i = 0; i < ACP_DIFF_COMMENTS_MAX_SESSIONS; i += 1) {
      assert.ok(addDiffComment(`lru-${i}`, {
        path: 'src/file.ts',
        side: 'new',
        line: i + 1,
        lineKind: 'add',
        codeExcerpt: `line ${i}`,
        body: `note ${i}`,
      }));
    }
    const touchedId = readDiffComments('lru-0')[0].id;
    assert.ok(updateDiffComment('lru-0', touchedId, 'refreshed note 0'));

    // Adding 2 more sessions evicts lru-1 and lru-2 while retaining refreshed lru-0
    assert.ok(addDiffComment('lru-extra-1', {
      path: 'src/file.ts',
      side: 'new',
      line: 100,
      lineKind: 'add',
      codeExcerpt: 'extra 1',
      body: 'extra note 1',
    }));
    assert.ok(addDiffComment('lru-extra-2', {
      path: 'src/file.ts',
      side: 'new',
      line: 101,
      lineKind: 'add',
      codeExcerpt: 'extra 2',
      body: 'extra note 2',
    }));

    const persistedLru = JSON.parse(store.get(ACP_DIFF_COMMENTS_STORAGE_KEY));
    assert.equal(Object.keys(persistedLru).length, ACP_DIFF_COMMENTS_MAX_SESSIONS);
    assert.ok(Object.hasOwn(persistedLru, 'lru-0'));
    assert.equal(Object.hasOwn(persistedLru, 'lru-1'), false);
    assert.equal(Object.hasOwn(persistedLru, 'lru-2'), false);
    assert.ok(Object.hasOwn(persistedLru, 'lru-extra-2'));

    // Clear all remaining sessions to clean up storage
    for (const id of Object.keys(persistedLru)) clearDiffComments(id);
    assert.equal(store.has(ACP_DIFF_COMMENTS_STORAGE_KEY), false);

    // Corrupted JSON in storage degrades cleanly without throwing
    store.set(ACP_DIFF_COMMENTS_STORAGE_KEY, '{corrupt-json');
    reloadDiffCommentsFromStorage();
    assert.equal(readDiffComments('lru-0').length, 0);
  } finally {
    globalThis.window = prevWindow;
  }
});

test('diff comments silently fall back to in-memory state when localStorage throws quota or access errors', () => {
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); },
    },
  };

  try {
    const sid = 'sess-storage-blocked';
    const created = addDiffComment(sid, {
      path: 'src/app.ts',
      side: 'new',
      line: 7,
      lineKind: 'add',
      codeExcerpt: 'const ok = true;',
      body: 'Still works in memory',
    });
    assert.ok(created);
    const snap1 = readDiffComments(sid);
    const snap2 = readDiffComments(sid);
    assert.equal(snap1.length, 1);
    assert.equal(snap1[0].body, 'Still works in memory');
    assert.equal(Object.is(snap1, snap2), true);

    assert.ok(updateDiffComment(sid, created.id, 'Updated in memory'));
    assert.equal(readDiffComments(sid)[0].body, 'Updated in memory');

    assert.equal(removeDiffComment(sid, created.id), true);
    assert.equal(readDiffComments(sid).length, 0);
  } finally {
    clearDiffComments('sess-storage-blocked');
    globalThis.window = prevWindow;
  }
});


test('kept hunk marks persist per session, cap at 256 per session and 40 sessions LRU, and survive reload', () => {
  const store = new Map();
  const makeStorage = () => ({
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  });
  const prevWindow = globalThis.window;
  globalThis.window = { localStorage: makeStorage() };
  try {
    reloadDiffKeptFromStorage();
    assert.equal(keepDiffHunks('s1', [{ path: 'src/a.ts', hash: 'h1' }, { path: 'src/a.ts', hash: 'h2' }]), 2);
    assert.equal(keepDiffHunks('s1', [{ path: 'src/a.ts', hash: 'h1' }]), 0, 'a repeated mark is not counted twice');
    assert.equal(isDiffHunkKept('s1', 'src/a.ts', 'h1'), true);
    assert.equal(isDiffHunkKept('s1', 'src/b.ts', 'h1'), false, 'marks are per path');
    assert.equal(isDiffHunkKept('s2', 'src/a.ts', 'h1'), false, 'marks are per session');
    assert.deepEqual([...keptHunkHashes('s1', 'src/a.ts')].sort(), ['h1', 'h2']);

    // Reload from a fresh handle on the same backing store.
    globalThis.window = { localStorage: makeStorage() };
    reloadDiffKeptFromStorage();
    assert.equal(isDiffHunkKept('s1', 'src/a.ts', 'h2'), true);
    assert.ok(store.get(ACP_DIFF_KEPT_STORAGE_KEY).includes('s1'));

    assert.equal(unkeepDiffHunk('s1', 'src/a.ts', 'h2'), true);
    assert.equal(isDiffHunkKept('s1', 'src/a.ts', 'h2'), false);

    // Per-session cap: the oldest marks go first.
    keepDiffHunks('cap', Array.from({ length: ACP_DIFF_KEPT_MAX_PER_SESSION + 5 }, (_, index) => ({ path: 'f', hash: `k${index}` })));
    assert.equal(keptHunkHashes('cap', 'f').size, ACP_DIFF_KEPT_MAX_PER_SESSION);
    assert.equal(isDiffHunkKept('cap', 'f', 'k0'), false);
    assert.equal(isDiffHunkKept('cap', 'f', `k${ACP_DIFF_KEPT_MAX_PER_SESSION + 4}`), true);

    // Session LRU: touching s1 keeps it while older sessions are evicted.
    for (let index = 0; index < ACP_DIFF_KEPT_MAX_SESSIONS; index += 1) {
      keepDiffHunks(`lru-${index}`, [{ path: 'p', hash: 'h' }]);
      if (index === 10) keepDiffHunks('s1', [{ path: 'src/a.ts', hash: 'h3' }]);
    }
    const persisted = JSON.parse(store.get(ACP_DIFF_KEPT_STORAGE_KEY));
    assert.equal(Object.keys(persisted).length, ACP_DIFF_KEPT_MAX_SESSIONS);
    assert.equal(isDiffHunkKept('s1', 'src/a.ts', 'h1'), true, 'a recently used session survives');
    assert.equal(isDiffHunkKept('cap', 'f', `k${ACP_DIFF_KEPT_MAX_PER_SESSION + 4}`), false, 'the least recently used session is evicted');

    clearDiffKept('s1');
    assert.equal(isDiffHunkKept('s1', 'src/a.ts', 'h1'), false);

    // Malformed storage is ignored instead of breaking the view.
    store.set(ACP_DIFF_KEPT_STORAGE_KEY, '{not json');
    reloadDiffKeptFromStorage();
    assert.equal(isDiffHunkKept('lru-1', 'p', 'h'), false);
  } finally {
    globalThis.window = prevWindow;
    reloadDiffKeptFromStorage();
  }
});

test('draft, queue removal and retry receipts never mark an edited comment or historical copy as delivered', () => {
  const id = 'receipt';
  const note = addDiffComment(id, { path: 'a.ts', side: 'new', line: 2, lineKind: 'add', codeExcerpt: 'a', body: 'first' });
  const text = formatDiffReviewComments([note]);
  const old = { kind: 'message', id: 'old', role: 'user', text };
  const snapshot = { timeline: [old], queue: { items: [] } };
  const receive = reviewReceipt(id, text, snapshot);
  receive('draft');
  assert.equal(readDiffComments(id)[0].sentAt, null);
  receive('queued');
  assert.equal(commentsToSend(readDiffComments(id)).length, 0);
  reconcileReviewQueue(id, snapshot);
  assert.equal(readDiffComments(id)[0].delivery, 'unknown');
  const provisional = { ...snapshot, timeline: [old, { ...old, id: 'new' }] };
  // A user row can appear before file approval. Even a write attempt isn't confirmation.
  for (const state of ['none', 'sent', 'failed', 'unknown']) {
    reconcileReviewQueue(id, { ...provisional, foreground: { insertion: { state, messageId: 'new' } } });
    assert.equal(readDiffComments(id)[0].delivery, 'unknown');
    reconcileReviewQueue(id, { ...snapshot, queue: { items: [{ text }] } });
    assert.equal(readDiffComments(id)[0].delivery, 'queued');
    assert.equal(readDiffComments(id)[0].sentAt, null);
  }
  reconcileReviewQueue(id, { ...provisional, foreground: { insertion: { state: 'confirmed', messageId: 'old' } } });
  assert.equal(readDiffComments(id)[0].delivery, 'unknown');
  reconcileReviewQueue(id, { ...provisional, foreground: { insertion: { state: 'confirmed', messageId: 'new' } } });
  assert.equal(readDiffComments(id)[0].delivery, 'sent');
  updateDiffComment(id, note.id, 'revised');
  receive('sent');
  assert.equal(readDiffComments(id)[0].sentAt, null);
  const revised = formatDiffReviewComments(readDiffComments(id));
  reviewReceipt(id, revised, provisional)('queued');
  reconcileReviewQueue(id, {
    ...snapshot,
    timeline: [...provisional.timeline, { ...old, id: 'steered', text: revised, steerConfirmed: true }],
  });
  assert.equal(readDiffComments(id)[0].delivery, 'sent', 'successful native steer has its own receipt');
  clearDiffComments(id);
});

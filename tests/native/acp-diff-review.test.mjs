import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildNumberedDiffRows,
  buildSplitDiffRows,
} from '../../src/lib/textDiff.ts';
import {
  ACP_DIFF_COMMENTS_MAX,
  ACP_DIFF_COMMENTS_MAX_SESSIONS,
  ACP_DIFF_COMMENTS_STORAGE_KEY,
  ACP_DIFF_COMMENT_BODY_MAX,
  ACP_DIFF_COMMENT_EXCERPT_MAX,
  ACP_DIFF_SPLIT_MIN_WIDTH,
  ACP_DIFF_VIEW_MODE_STORAGE_KEY,
  addDiffComment,
  clearDiffComments,
  commentsForPath,
  countCommentsByPath,
  findCheckpointForFile,
  formatDiffReviewComments,
  readDiffComments,
  readDiffViewMode,
  reloadDiffCommentsFromStorage,
  remapDiffComments,
  removeDiffComment,
  resolveCheckpointForFile,
  resolveEffectiveDiffViewMode,
  sanitizeCommentExcerpt,
  updateDiffComment,
  worktreeChangesToEntries,
  writeDiffViewMode,
} from '../../src/features/sessions/acp/diffCommentsModel.ts';
import {
  buildSplitHunkRowMap,
  computeRowLimitForHunk,
  diffHunkRanges,
  extractDiffHunks,
  findSplitRowIndexForHunk,
  hunkContentHash,
  netDiffHunkRanges,
  stepHunkIndex,
} from '../../src/features/sessions/acp/diffHunksModel.ts';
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

  // Leading skip preserved
  assert.equal(split[0].kind, 'skip');
  assert.equal(split[0].count, 3);
  assert.equal(split[0].oldStart, 1);
  assert.equal(split[0].newStart, 1);

  // Equal context row aligned on both sides
  assert.equal(split[1].kind, 'pair');
  assert.equal(split[1].left?.kind, 'equal');
  assert.equal(split[1].right?.kind, 'equal');
  assert.equal(split[1].left?.oldLine, 4);
  assert.equal(split[1].right?.newLine, 4);

  // First modified line paired left/right with word-level pieces intact
  assert.equal(split[2].kind, 'pair');
  assert.equal(split[2].left?.kind, 'delete');
  assert.equal(split[2].left?.oldLine, 5);
  assert.equal(split[2].left?.text, 'const value = 1;');
  assert.ok(Array.isArray(split[2].left?.pieces) && split[2].left.pieces.length > 0);
  assert.equal(split[2].right?.kind, 'insert');
  assert.equal(split[2].right?.newLine, 5);
  assert.equal(split[2].right?.text, 'const value = 2;');
  assert.ok(Array.isArray(split[2].right?.pieces) && split[2].right.pieces.length > 0);

  // Extra deleted line padded with empty right cell
  assert.equal(split[3].kind, 'pair');
  assert.equal(split[3].left?.kind, 'delete');
  assert.equal(split[3].left?.oldLine, 6);
  assert.equal(split[3].right, null);

  // Following equal row realigned
  assert.equal(split[4].kind, 'pair');
  assert.equal(split[4].left?.oldLine, 7);
  assert.equal(split[4].right?.newLine, 6);

  // Grouped deletes followed by more inserts than deletes -> pads left with null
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

  // New file (pure inserts) -> left is null on every row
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

test('formatDiffReviewComments produces structured Markdown and strictly preserves {{cliora-secret:<uuid>}} verbatim', () => {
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
  assert.ok(markdown.includes('1. `src/auth.ts` (L18, added)'));
  assert.ok(markdown.includes('2. `src/legacy.ts` (L42, deleted)'));
  // Backticks in codeExcerpt are safely double-fenced and secret placeholder is verbatim
  assert.ok(markdown.includes(`> \`\`+ const header = \`Bearer ${secretToken}\`;\`\``));
  assert.ok(markdown.includes(`   Please rotate ${secretToken} via the secret store instead of logging it.`));
  assert.ok(markdown.includes('   Keep retry logic intact.'));
  assert.ok(markdown.includes('> `- export const fallback = true;`'));

  // Excerpt ending with backtick gets CommonMark pad spaces inside double-backtick fence
  const trailingTick = formatDiffReviewComments([
    {
      id: 'c3',
      path: 'src/t.ts',
      side: 'new',
      line: 3,
      lineKind: 'add',
      codeExcerpt: 'return `ok`',
      body: 'Check template literal.',
      createdAt: 3,
    },
  ]);
  assert.ok(trailingTick.includes('> `` + return `ok` ``'));

  // Empty comment list returns empty string
  assert.equal(formatDiffReviewComments([]), '');

  // Excerpt sanitizer keeps secret placeholder intact while stripping control chars
  assert.equal(
    sanitizeCommentExcerpt(`token=${secretToken}\u0007`),
    `token=${secretToken}\u2407`,
  );
});

test('worktreeChangesToEntries and findCheckpointForFile map worktree changes and match file checkpoints', () => {
  const entries = worktreeChangesToEntries(
    [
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
    ],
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

  const checkpoints = {
    available: true,
    reason: null,
    items: [
      { turnId: 'turn-1', promptPreview: 'first', createdAtMs: 100, changedFiles: 1, paths: ['src/a.ts'] },
      {
        turnId: 'turn-2',
        promptPreview: 'second',
        createdAtMs: 200,
        changedFiles: 2,
        paths: ['packages/other/src/b.ts', 'packages/app/src/b.ts'],
      },
    ],
  };

  assert.equal(findCheckpointForFile(checkpoints, '/repo/src/a.ts', '/repo')?.turnId, 'turn-1');
  assert.equal(findCheckpointForFile(checkpoints, 'src/b.ts', '/repo/packages/app')?.turnId, 'turn-2');
  // Unlisted path falls back to latest checkpoint so previewRevert can compute accurately
  assert.equal(findCheckpointForFile(checkpoints, 'src/other.ts', '/repo')?.turnId, 'turn-2');
  // Unavailable checkpoints always return null
  assert.equal(findCheckpointForFile({ available: false, reason: 'not_git_repo', items: [] }, 'src/a.ts', '/repo'), null);

  // resolveCheckpointForFile preserves matched repo-relative paths and strips leading ./
  const monorepoMatch = resolveCheckpointForFile(checkpoints, 'src/b.ts', '/repo/packages/app');
  assert.equal(monorepoMatch?.checkpoint.turnId, 'turn-2');
  assert.equal(monorepoMatch?.revertPath, 'packages/app/src/b.ts');

  const dotSlashMonorepoMatch = resolveCheckpointForFile(checkpoints, './src/b.ts', '/repo/packages/app');
  assert.equal(dotSlashMonorepoMatch?.checkpoint.turnId, 'turn-2');
  assert.equal(dotSlashMonorepoMatch?.revertPath, 'packages/app/src/b.ts');

  const otherSubdirMatch = resolveCheckpointForFile(checkpoints, 'src/b.ts', '/repo/packages/other');
  assert.equal(otherSubdirMatch?.revertPath, 'packages/other/src/b.ts');

  const dotSlashExactMatch = resolveCheckpointForFile(checkpoints, '././src/a.ts', '/repo');
  assert.equal(dotSlashExactMatch?.checkpoint.turnId, 'turn-1');
  assert.equal(dotSlashExactMatch?.revertPath, 'src/a.ts');

  const fallbackStripped = resolveCheckpointForFile(checkpoints, './src/unlisted.ts', '/repo');
  assert.equal(fallbackStripped?.checkpoint.turnId, 'turn-2');
  assert.equal(fallbackStripped?.revertPath, 'src/unlisted.ts');

  // Strict prefix matching: never falsely match deeper/sibling paths sharing a basename
  const strictCheckpoints = {
    available: true,
    reason: null,
    items: [
      {
        turnId: 'turn-1',
        promptPreview: 'earlier',
        createdAtMs: 100,
        changedFiles: 3,
        paths: ['src/index.ts', 'packages/app/sub/index.ts', 'packages/other/src/b.ts'],
      },
      {
        turnId: 'turn-2',
        promptPreview: 'latest',
        createdAtMs: 200,
        changedFiles: 1,
        paths: ['README.md'],
      },
    ],
  };

  // Root /repo/index.ts in /repo must NOT match src/index.ts in turn-1 (falls back to latest turn-2 with absolute path)
  const rootIndex = resolveCheckpointForFile(strictCheckpoints, '/repo/index.ts', '/repo');
  assert.equal(rootIndex?.checkpoint.turnId, 'turn-2');
  assert.equal(rootIndex?.revertPath, '/repo/index.ts');

  // Monorepo /repo/packages/app/index.ts must NOT match packages/app/sub/index.ts in turn-1
  const monorepoIndex = resolveCheckpointForFile(strictCheckpoints, '/repo/packages/app/index.ts', '/repo/packages/app');
  assert.equal(monorepoIndex?.checkpoint.turnId, 'turn-2');
  assert.equal(monorepoIndex?.revertPath, '/repo/packages/app/index.ts');

  // Monorepo sibling src/b.ts in /repo/packages/app must NOT match packages/other/src/b.ts
  const siblingReject = resolveCheckpointForFile(strictCheckpoints, 'src/b.ts', '/repo/packages/app');
  assert.equal(siblingReject?.checkpoint.turnId, 'turn-2');
  assert.equal(siblingReject?.revertPath, 'src/b.ts');

  // Unmatched absolute path and file:// URL in subdirectory session preserve decoded absolute path
  const absUnlisted = resolveCheckpointForFile(checkpoints, '/repo/packages/app/src/unlisted.ts', '/repo/packages/app');
  assert.equal(absUnlisted?.checkpoint.turnId, 'turn-2');
  assert.equal(absUnlisted?.revertPath, '/repo/packages/app/src/unlisted.ts');

  const fileUrlUnlisted = resolveCheckpointForFile(checkpoints, 'file:///repo/packages/app/src/unlisted.ts', '/repo/packages/app');
  assert.equal(fileUrlUnlisted?.checkpoint.turnId, 'turn-2');
  assert.equal(fileUrlUnlisted?.revertPath, '/repo/packages/app/src/unlisted.ts');

  assert.equal(resolveCheckpointForFile({ available: false, reason: 'not_git_repo', items: [] }, './src/a.ts', '/repo'), null);
});

test('diffHunksModel extracts contiguous hunks, maps them to Split rows, and computes expanded row limits', () => {
  assert.deepEqual(extractDiffHunks([]), []);
  assert.deepEqual(extractDiffHunks([
    { kind: 'skip', count: 5, oldStart: 1, oldEnd: 5, newStart: 1, newEnd: 5 },
    { kind: 'equal', text: 'same', oldLine: 6, newLine: 6 },
  ]), []);

  // Multi-hunk file with unbalanced delete/insert counts and intervening skip blocks
  const beforeLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const afterLines = [...beforeLines];
  // Hunk 0: delete 3 lines (4,5,6) and insert 1 line -> 4 unified rows, 3 split rows
  afterLines.splice(3, 3, 'replaced-4-6');
  // Hunk 1: pure insertion near line 18 (index 15 after -2 shift)
  afterLines.splice(15, 0, 'inserted-a', 'inserted-b');
  // Hunk 2: pure deletion near the end (line 28 original -> index 27)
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

  // Full Split view mapping agrees with buildSplitHunkRowMap on every hunk
  const splitRows = buildSplitDiffRows(numbered.rows);
  const splitMap = buildSplitHunkRowMap(splitRows);
  for (const hunk of hunks) {
    const splitIndex = findSplitRowIndexForHunk(splitRows, numbered.rows, hunk);
    assert.ok(splitIndex >= 0, `hunk ${hunk.index} should map into splitRows`);
    assert.equal(splitMap.startByRow.get(splitIndex), hunk.index);
    assert.equal(splitMap.hunkByRow.get(splitIndex), hunk.index);
  }
  // Hunk 0 had 3 deletes + 1 insert = 3 split rows (compressed from 4 unified rows)
  const hunk0SplitStart = findSplitRowIndexForHunk(splitRows, numbered.rows, hunks[0]);
  assert.equal(splitMap.hunkByRow.get(hunk0SplitStart), 0);
  assert.equal(splitMap.hunkByRow.get(hunk0SplitStart + 1), 0);
  assert.equal(splitMap.hunkByRow.get(hunk0SplitStart + 2), 0);
  assert.equal(splitMap.endByRow.get(hunk0SplitStart + 2), 0);

  // Truncated prefix slice: hunks beyond shown prefix return -1
  const prefixRows = numbered.rows.slice(0, hunks[1].startRowIndex);
  const prefixSplit = buildSplitDiffRows(prefixRows);
  assert.equal(findSplitRowIndexForHunk(prefixSplit, numbered.rows, hunks[0]), hunk0SplitStart);
  assert.equal(findSplitRowIndexForHunk(prefixSplit, numbered.rows, hunks[1]), -1);
  assert.equal(findSplitRowIndexForHunk(prefixSplit, numbered.rows, hunks[2]), -1);

  // New file (pure inserts) yields a single hunk starting at row 0, line 1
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

  // Row limit expansion past ROW_LIMIT (400)
  assert.equal(computeRowLimitForHunk({ startRowIndex: 0 }, 400, 400), 400);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 399 }, 400, 400), 400);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 400 }, 400, 400), 800);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 805 }, 400, 400), 1200);
  assert.equal(computeRowLimitForHunk({ startRowIndex: 120 }, 1200, 400), 1200);

  // Wrap-around index stepping
  assert.equal(stepHunkIndex(0, 0, 1), -1);
  assert.equal(stepHunkIndex(0, 1, 1), 0);
  assert.equal(stepHunkIndex(0, 1, -1), 0);
  assert.equal(stepHunkIndex(0, 3, 1), 1);
  assert.equal(stepHunkIndex(2, 3, 1), 0);
  assert.equal(stepHunkIndex(0, 3, -1), 2);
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
  // Reverting any one hunk leaves the other two in place.
  assert.equal(spliceLikeHost(base, current, ranges[0]), '1\n2\n3\n4\n5\nsix\n6b\n7\n8\n9\n10\n12\n');
  assert.equal(spliceLikeHost(base, current, ranges[1]), 'one\n2\n3\n4\n5\n6\n7\n8\n9\n10\n12\n');
  assert.equal(spliceLikeHost(base, current, ranges[2]), 'one\n2\n3\n4\n5\nsix\n6b\n7\n8\n9\n10\n11\n12\n');

  // A new file is one insertion hunk starting at line 1; CRLF lines keep their \r in the key.
  assert.deepEqual(netDiffHunkRanges(null, 'a\nb\n').map((range) => [range.oldStart, range.oldCount, range.newStart, range.newCount]), [[1, 0, 1, 2]]);
  const crlf = netDiffHunkRanges('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n');
  assert.deepEqual(crlf.map((range) => [range.oldStart, range.oldCount, range.newStart, range.newCount]), [[2, 1, 2, 1]]);
  assert.equal(crlf[0].hash, hunkContentHash(['b\r'], ['B\r']));
  assert.equal(spliceLikeHost('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n', crlf[0]), 'a\r\nb\r\nc\r\n');

  // Ranges stay right when an expanded skip leaves equal rows between hunks.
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
  // Removed vs added lines are not interchangeable.
  assert.notEqual(hunkContentHash(['x'], []), hunkContentHash([], ['x']));
  assert.match(first.hash, /^[0-9a-f]{16}$/);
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

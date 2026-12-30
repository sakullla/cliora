import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDiffComment,
  clearDiffCommentsByPrefix,
  readDiffComments,
  reloadDiffCommentsFromStorage,
} from '../../src/features/sessions/acp/diffCommentsModel.ts';
import {
  buildSessionDraftStorageKey,
  clearSessionDraft,
  groupAttention,
  loadSessionDraft,
  MOBILE_DRAFT_INDEX_KEY,
  MOBILE_DRAFT_MAX_SESSIONS,
  MOBILE_DRAFT_MAX_TOTAL_CHARS,
  purgeHostSessionDrafts,
  saveSessionDraft,
} from '../../mobile-app/src/models/companionModels.ts';
import {
  composerDraft,
  MOBILE_DRAFT_STATE_PREFIX,
  purgeHostComposerDrafts,
} from '../../mobile-app/src/models/composerDraft.ts';
import {
  buildHomeList,
  findNextPendingRow,
} from '../../mobile-app/src/models/homeModel.ts';
import {
  clearSessionNoteDrafts,
  clearUnsavedNote,
  hasUnsavedNote,
  MOBILE_NOTE_DRAFTS_MAX_CHARS,
  MOBILE_NOTE_DRAFTS_MAX_ENTRIES,
  MOBILE_NOTE_DRAFTS_STORAGE_KEY,
  purgeHostNoteDrafts,
  readUnsavedNote,
  reloadNoteDraftsFromStorage,
  saveUnsavedNote,
  unsavedNotePaths,
} from '../../mobile-app/src/components/changes/useNoteDraft.ts';
import {
  LAUNCH_DRAFT_STORAGE_PREFIX,
  LAUNCHER_MRU_STORAGE_PREFIX,
  MOBILE_ACP_CONFIG_CATALOG_PREFIX,
} from '../../mobile-app/src/models/launcherModels.ts';
import { pushOwner, setPushOwner } from '../../mobile-app/src/lib/notificationPreferences.ts';
import { purgeHostLocalData } from '../../mobile-app/src/lib/hostLocalCleanup.ts';
import {
  clampTerminalFontSize,
  extractSafeHttpLinks,
  loadTerminalFontSize,
  sanitizeSafeHttpUrl,
  saveTerminalFontSize,
  searchTerminalBuffer,
  terminalLogicalLine,
  terminalColumn,
  stepSearchIndex,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_FONT_SIZE_STORAGE_KEY,
  TerminalCommandHistory,
} from '../../mobile-app/src/models/terminalTools.ts';

function createMemoryStorage() {
  const data = new Map();
  return {
    data,
    get length() {
      return data.size;
    },
    key(index) {
      return [...data.keys()][index] ?? null;
    },
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(String(key), String(value));
    },
    removeItem(key) {
      data.delete(String(key));
    },
    clear() {
      data.clear();
    },
  };
}

function withMockLocalStorage(fn) {
  const storage = createMemoryStorage();
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  try {
    reloadDiffCommentsFromStorage();
    reloadNoteDraftsFromStorage();
    return fn(storage);
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', prevDescriptor);
    } else {
      delete globalThis.localStorage;
    }
    reloadDiffCommentsFromStorage();
    reloadNoteDraftsFromStorage();
  }
}

// ---------------------------------------------------------------------------
// R5: Cross-session & cross-host continuous approval flow
// ---------------------------------------------------------------------------

test('R5: findNextPendingRow prioritizes active computer, skips current/failure/secrets, and spans hosts', () => {
  const makeSession = (id, extra = {}) => ({
    id,
    toolId: 'codex',
    directory: `/srv/${id}`,
    state: 'ready',
    pending: [],
    timeline: [],
    seq: 1,
    info: { title: `Session ${id}`, updatedAt: null },
    ...extra,
  });
  const makeAttention = (id, kind, extra = {}) => ({
    item_id: `${kind}:${id}`,
    kind,
    session_id: id,
    session_kind: 'acp',
    host_label: 'local',
    target_id: null,
    title: `Session ${id}`,
    project_name: 'proj',
    tool_id: 'codex',
    summary: '',
    pending_count: 1,
    updated_at: 100,
    ...extra,
  });

  const list = buildHomeList({
    sessions: [
      makeSession('s1', { state: 'waiting_permission', pending: ['p1'] }),
      makeSession('s2'),
      makeSession('s3'),
    ],
    terminals: [],
    attention: groupAttention([
      makeAttention('s1', 'approval'),
      makeAttention('s2', 'answer'),
      makeAttention('s3', 'failure'),
      {
        ...makeAttention('sec', 'secret_desktop_only'),
        session_kind: 'secret_prompt',
        secret_aliases: ['OPENAI_API_KEY'],
        expires_at: 999,
      },
    ]),
    otherHosts: groupAttention([
      makeAttention('s1', 'approval'), // same session ID on another host must NOT be skipped
      makeAttention('r2', 'failure'),
    ]).map((item) => ({ hostId: 'host-b', hostName: 'Studio Mac', item })),
    live: true,
  });

  // Currently in host-a/s1: next must be host-a/s2 (same host first), total actionable remaining = 2 (s2 + host-b/s1).
  // Failures (s3, host-b/r2) and Prompt Secrets (sec) are excluded.
  const first = findNextPendingRow(list.needsYou, 'host-a', 's1');
  assert.ok(first);
  assert.equal(first.row.sessionId, 's2');
  assert.equal(first.row.otherHost, null);
  assert.equal(first.remainingCount, 2);

  // Move to host-a/s2 after s1 is settled: next must cross to host-b/s1.
  const afterS1Done = list.needsYou.filter((r) => !(r.sessionId === 's1' && !r.otherHost));
  const second = findNextPendingRow(afterS1Done, 'host-a', 's2');
  assert.ok(second);
  assert.equal(second.row.sessionId, 's1');
  assert.deepEqual(second.row.otherHost, { hostId: 'host-b', hostName: 'Studio Mac' });
  assert.equal(second.remainingCount, 1);

  // When on host-b/s1 (the last actionable item), returns null.
  const third = findNextPendingRow(
    afterS1Done.filter((r) => !(r.sessionId === 's2' && !r.otherHost)),
    'host-b',
    's1',
  );
  assert.equal(third, null);
});

test('R5: findNextPendingRow returns null when only Prompt Secrets or failures remain', () => {
  const list = buildHomeList({
    sessions: [],
    terminals: [],
    attention: groupAttention([
      {
        item_id: 'sec-1',
        kind: 'secret_desktop_only',
        session_id: 's1',
        session_kind: 'secret_prompt',
        host_label: 'local',
        target_id: null,
        title: 'Prompt Secrets',
        project_name: null,
        tool_id: null,
        summary: 'API_KEY',
        pending_count: 1,
        updated_at: 100,
        expires_at: 200,
        secret_aliases: ['API_KEY'],
      },
      {
        item_id: 'fail-1',
        kind: 'failure',
        session_id: 's2',
        session_kind: 'acp',
        host_label: 'local',
        target_id: null,
        title: 'Failed turn',
        project_name: 'p',
        tool_id: 'codex',
        summary: '',
        pending_count: 1,
        updated_at: 99,
      },
    ]),
    otherHosts: [],
    live: true,
  });

  assert.equal(list.secrets.length, 1);
  assert.equal(findNextPendingRow(list.needsYou, 'host-a', 'other'), null);
});

// ---------------------------------------------------------------------------
// R6: Bounded draft LRU, unsaved diff notes persistence, and per-host cleanup
// ---------------------------------------------------------------------------

test('R6: session drafts enforce LRU session count and byte budget and isolate hosts', () => {
  const store = createMemoryStorage();

  // Fill beyond MOBILE_DRAFT_MAX_SESSIONS (50)
  for (let i = 0; i < MOBILE_DRAFT_MAX_SESSIONS + 5; i += 1) {
    saveSessionDraft('host-a', `sess-${i}`, `draft-${i}`, store);
  }
  // Oldest 5 entries (0..4) evicted, newest 50 (5..54) retained
  assert.equal(loadSessionDraft('host-a', 'sess-0', store), '');
  assert.equal(loadSessionDraft('host-a', 'sess-4', store), '');
  assert.equal(loadSessionDraft('host-a', 'sess-5', store), 'draft-5');
  assert.equal(loadSessionDraft('host-a', `sess-${MOBILE_DRAFT_MAX_SESSIONS + 4}`, store), `draft-${MOBILE_DRAFT_MAX_SESSIONS + 4}`);

  // Touching sess-5 refreshes its recency so sess-6 is evicted next
  saveSessionDraft('host-a', 'sess-5', 'draft-5-updated', store);
  saveSessionDraft('host-a', 'sess-fresh', 'fresh', store);
  assert.equal(loadSessionDraft('host-a', 'sess-5', store), 'draft-5-updated');
  assert.equal(loadSessionDraft('host-a', 'sess-6', store), '');

  // Total char cap (200 KiB): saving large drafts evicts older entries
  const bigStore = createMemoryStorage();
  const chunk = 'x'.repeat(80 * 1024);
  saveSessionDraft('host-a', 'big-1', chunk, bigStore);
  saveSessionDraft('host-a', 'big-2', chunk, bigStore);
  saveSessionDraft('host-a', 'big-3', chunk, bigStore);
  assert.equal(loadSessionDraft('host-a', 'big-1', bigStore), '');
  assert.equal(loadSessionDraft('host-a', 'big-2', bigStore), chunk);
  assert.equal(loadSessionDraft('host-a', 'big-3', bigStore), chunk);
  assert.ok(bigStore.getItem(MOBILE_DRAFT_INDEX_KEY));

  // Clearing removes both storage entry and index entry
  clearSessionDraft('host-a', 'big-2', bigStore);
  clearSessionDraft('host-a', 'big-3', bigStore);
  assert.equal(bigStore.getItem(MOBILE_DRAFT_INDEX_KEY), null);
  assert.ok(MOBILE_DRAFT_MAX_TOTAL_CHARS >= 200 * 1024);
});

test('R6: unsaved diff notes persist across reload, enforce LRU bounds, and clear cleanly', () => {
  withMockLocalStorage((storage) => {
    const line = { side: 'new', line: 42, lineKind: 'add', codeExcerpt: 'const ok = true;' };
    saveUnsavedNote('host-a::sess-1', 'src/app.ts', {
      target: { line },
      text: 'Please guard null input',
      saved: '',
    });
    assert.equal(hasUnsavedNote('host-a::sess-1', 'src/app.ts'), true);
    assert.deepEqual(unsavedNotePaths('host-a::sess-1'), ['src/app.ts']);
    assert.ok(storage.getItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY));

    // Simulate full page reload
    reloadNoteDraftsFromStorage();
    const restored = readUnsavedNote('host-a::sess-1', 'src/app.ts');
    assert.ok(restored);
    assert.equal(restored.text, 'Please guard null input');
    assert.deepEqual(restored.target, { line });

    // Saving unchanged text or clearing drops it from storage
    clearUnsavedNote('host-a::sess-1', 'src/app.ts');
    assert.equal(hasUnsavedNote('host-a::sess-1', 'src/app.ts'), false);
    assert.equal(storage.getItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY), null);

    // LRU cap: write MOBILE_NOTE_DRAFTS_MAX_ENTRIES + 4 entries
    for (let i = 0; i < MOBILE_NOTE_DRAFTS_MAX_ENTRIES + 4; i += 1) {
      saveUnsavedNote('host-a::sess-lru', `file-${i}.ts`, {
        target: { line: { ...line, line: i + 1 } },
        text: `note ${i}`,
        saved: '',
      });
    }
    reloadNoteDraftsFromStorage();
    assert.equal(hasUnsavedNote('host-a::sess-lru', 'file-0.ts'), false);
    assert.equal(hasUnsavedNote('host-a::sess-lru', 'file-3.ts'), false);
    assert.equal(hasUnsavedNote('host-a::sess-lru', 'file-4.ts'), true);
    assert.equal(hasUnsavedNote('host-a::sess-lru', `file-${MOBILE_NOTE_DRAFTS_MAX_ENTRIES + 3}.ts`), true);

    // Clear one session leaves other sessions untouched
    saveUnsavedNote('host-a::sess-other', 'keep.ts', {
      target: { id: 'diff-comment-9' },
      text: 'Keep me',
      saved: 'Old',
    });
    assert.ok(clearSessionNoteDrafts('host-a::sess-lru') > 0);
    assert.equal(hasUnsavedNote('host-a::sess-other', 'keep.ts'), true);
    assert.equal(purgeHostNoteDrafts('host-a'), 1);
    assert.equal(storage.getItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY), null);

    // Corrupted JSON in storage never throws
    storage.setItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY, '{not-valid-json');
    reloadNoteDraftsFromStorage();
    assert.equal(hasUnsavedNote('host-a::sess-1', 'src/app.ts'), false);
  });
});

test('R6: unsaved diff notes preserve long >240 char codeExcerpt on reload and count it toward 64 KiB budget', () => {
  withMockLocalStorage(() => {
    const longCode = `const payload = "${'a'.repeat(420)}";`;
    assert.ok(longCode.length > 240);
    const longLine = { side: 'new', line: 77, lineKind: 'add', codeExcerpt: longCode };
    saveUnsavedNote('host-a::sess-long', 'src/long.ts', {
      target: { line: longLine },
      text: 'Split this long literal',
      saved: '',
    });

    // Simulate reload: DiffPage matches openRow via exact codeExcerpt equality
    reloadNoteDraftsFromStorage();
    const restored = readUnsavedNote('host-a::sess-long', 'src/long.ts');
    assert.ok(restored);
    assert.ok('line' in restored.target);
    assert.equal(restored.target.line.codeExcerpt, longCode);

    // Character budget includes codeExcerpt length so large lines evict older entries
    const halfCapLine = 'x'.repeat(Math.floor(MOBILE_NOTE_DRAFTS_MAX_CHARS * 0.6));
    saveUnsavedNote('host-a::sess-budget', 'a.ts', {
      target: { line: { side: 'new', line: 1, lineKind: 'add', codeExcerpt: halfCapLine } },
      text: 'n1',
      saved: '',
    });
    saveUnsavedNote('host-a::sess-budget', 'b.ts', {
      target: { line: { side: 'new', line: 2, lineKind: 'add', codeExcerpt: halfCapLine } },
      text: 'n2',
      saved: '',
    });
    reloadNoteDraftsFromStorage();
    assert.equal(hasUnsavedNote('host-a::sess-long', 'src/long.ts'), false);
    assert.equal(hasUnsavedNote('host-a::sess-budget', 'a.ts'), false);
    const latest = readUnsavedNote('host-a::sess-budget', 'b.ts');
    assert.ok(latest && 'line' in latest.target);
    assert.equal(latest.target.line.codeExcerpt, halfCapLine);
  });
});

test('R6: purgeHostLocalData removes all drafts, notes, comments, launcher & notif prefs for one host only', () => {
  withMockLocalStorage((storage) => {
    // 1. Composer drafts (both in-memory store, indexed text, legacy unindexed text, and draftState)
    const draftA = composerDraft('host-a', 's1');
    draftA.setDraftText('Secret plan for host A');
    draftA.setQueueText('Queued follow-up');
    const draftB = composerDraft('host-b', 's1');
    draftB.setDraftText('Keep host B draft');

    // Legacy unindexed draft key for host-a
    storage.setItem(buildSessionDraftStorageKey('host-a', 'legacy-sess'), 'legacy text');

    // 2. Unsaved diff notes + saved diff comments
    const line = { side: 'new', line: 10, lineKind: 'add', codeExcerpt: 'return x;' };
    saveUnsavedNote('host-a::s1', 'src/a.ts', { target: { line }, text: 'Unsaved A', saved: '' });
    saveUnsavedNote('host-b::s1', 'src/b.ts', { target: { line }, text: 'Unsaved B', saved: '' });

    addDiffComment('host-a::s1', {
      path: 'src/a.ts',
      side: 'new',
      line: 10,
      lineKind: 'add',
      codeExcerpt: 'return x;',
      body: 'Saved comment A',
    });
    addDiffComment('host-b::s1', {
      path: 'src/b.ts',
      side: 'new',
      line: 10,
      lineKind: 'add',
      codeExcerpt: 'return x;',
      body: 'Saved comment B',
    });

    // 3. Launcher keys + notification prefs + browser-global pushOwner + unrelated overview cache key
    storage.setItem(`${LAUNCH_DRAFT_STORAGE_PREFIX}.host-a`, '{"text":"hi"}');
    storage.setItem(`${LAUNCHER_MRU_STORAGE_PREFIX}.host-a`, '{"toolId":"codex"}');
    storage.setItem(`${MOBILE_ACP_CONFIG_CATALOG_PREFIX}.host-a`, '[]');
    storage.setItem(`${LAUNCH_DRAFT_STORAGE_PREFIX}.host-b`, '{"text":"keep"}');
    storage.setItem('cliora.mobile.notifications.' + JSON.stringify(['host-a', 'approval']), 'off');
    storage.setItem('cliora.mobile.notifications.' + JSON.stringify(['host-b', 'approval']), 'off');
    storage.setItem('cliora.mobile.overview.host-a', '{"cached":true}');
    const waitingOwner = { hostId: 'host-a', hostName: 'Host A', endpoint: null };
    setPushOwner(waitingOwner);

    storage.setItem('cliora.mobile.readState.v1.host-a', '{}');
    storage.setItem('cliora.mobile.readState.v1.host-b', '{}');
    storage.setItem('cliora.mobile.lastLaunchHost', 'host-a');

    const result = purgeHostLocalData('host-a');
    assert.equal(result.readState, 1);
    assert.equal(storage.getItem('cliora.mobile.readState.v1.host-a'), null);
    assert.equal(storage.getItem('cliora.mobile.readState.v1.host-b'), '{}');
    assert.equal(storage.getItem('cliora.mobile.lastLaunchHost'), null);
    assert.ok(result.composerDrafts >= 2);
    assert.equal(result.unsavedDiffNotes, 1);
    assert.equal(result.savedDiffCommentSessions, 1);
    assert.equal(result.launcherKeys, 3);
    assert.equal(result.notificationKeys, 1);

    // Verify host-a is completely cleaned (both storage and memory)
    assert.equal(loadSessionDraft('host-a', 's1'), '');
    assert.equal(loadSessionDraft('host-a', 'legacy-sess'), '');
    assert.equal(storage.getItem(MOBILE_DRAFT_STATE_PREFIX + JSON.stringify(['host-a', 's1'])), null);
    assert.equal(composerDraft('host-a', 's1').read().text, '');
    assert.equal(hasUnsavedNote('host-a::s1', 'src/a.ts'), false);
    assert.equal(readDiffComments('host-a::s1').length, 0);
    assert.equal(storage.getItem(`${LAUNCH_DRAFT_STORAGE_PREFIX}.host-a`), null);
    assert.equal(storage.getItem('cliora.mobile.notifications.' + JSON.stringify(['host-a', 'approval'])), null);

    // Browser-global pushOwner must remain untouched (both silenced waiting-to-resume and active endpoint)
    assert.deepEqual(pushOwner(), waitingOwner);
    const activeOwner = {
      hostId: 'host-a',
      hostName: 'Host A',
      endpoint: 'https://push.example/sub-a',
      confirmed: true,
    };
    setPushOwner(activeOwner);
    purgeHostLocalData('host-a');
    assert.deepEqual(pushOwner(), activeOwner);

    // Verify host-b and overview cache are untouched
    assert.equal(loadSessionDraft('host-b', 's1'), 'Keep host B draft');
    assert.equal(composerDraft('host-b', 's1').read().text, 'Keep host B draft');
    assert.equal(hasUnsavedNote('host-b::s1', 'src/b.ts'), true);
    assert.equal(readDiffComments('host-b::s1').length, 1);
    assert.equal(storage.getItem(`${LAUNCH_DRAFT_STORAGE_PREFIX}.host-b`), '{"text":"keep"}');
    assert.equal(storage.getItem('cliora.mobile.notifications.' + JSON.stringify(['host-b', 'approval'])), 'off');
    assert.equal(storage.getItem('cliora.mobile.overview.host-a'), '{"cached":true}');

    // Direct helper sanity check
    assert.equal(purgeHostSessionDrafts('host-b'), 1);
    assert.equal(purgeHostComposerDrafts('host-b'), 0);
    assert.equal(clearDiffCommentsByPrefix('host-b::'), 1);
  });
});

// ---------------------------------------------------------------------------
// R7: Terminal font size, scrollback search, safe links & session history
// ---------------------------------------------------------------------------

test('R7: terminal font size persists and clamps cleanly to [11, 20]', () => {
  const store = createMemoryStorage();
  assert.equal(loadTerminalFontSize(store), TERMINAL_FONT_SIZE_DEFAULT);

  assert.equal(saveTerminalFontSize(16, store), 16);
  assert.equal(store.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY), '16');
  assert.equal(loadTerminalFontSize(store), 16);

  assert.equal(saveTerminalFontSize(99, store), TERMINAL_FONT_SIZE_MAX);
  assert.equal(loadTerminalFontSize(store), TERMINAL_FONT_SIZE_MAX);

  assert.equal(saveTerminalFontSize(3, store), TERMINAL_FONT_SIZE_MIN);
  assert.equal(loadTerminalFontSize(store), TERMINAL_FONT_SIZE_MIN);

  store.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, 'not-a-number');
  assert.equal(loadTerminalFontSize(store), TERMINAL_FONT_SIZE_DEFAULT);
  assert.equal(clampTerminalFontSize(Number.NaN), TERMINAL_FONT_SIZE_DEFAULT);
});

test('R7: searchTerminalBuffer scans large scrollback, matches case-insensitively, and wraps cleanly', () => {
  const lines = Array.from({ length: 5000 }, (_, i) => {
    if (i === 12) return 'ERROR: connection refused on port 8080 (error code 502)';
    if (i === 4980) return 'Recovered after Error retry';
    return `log line ${i}`;
  });
  const fakeBuffer = {
    length: lines.length,
    getLine: (y) => (y >= 0 && y < lines.length ? { translateToString: () => lines[y] } : undefined),
  };

  assert.deepEqual(searchTerminalBuffer(fakeBuffer, '   '), []);

  const matches = searchTerminalBuffer(fakeBuffer, 'error');
  assert.deepEqual(matches, [
    { line: 12, col: 0, length: 5 },
    { line: 12, col: 40, length: 5 },
    { line: 4980, col: 16, length: 5 },
  ]);

  const sensitive = searchTerminalBuffer(fakeBuffer, 'Error', { caseSensitive: true });
  assert.deepEqual(sensitive, [{ line: 4980, col: 16, length: 5 }]);

  const capped = searchTerminalBuffer(fakeBuffer, 'log line', { maxMatches: 5 });
  assert.equal(capped.length, 5);

  assert.equal(stepSearchIndex(0, 3, -1), 2);
  assert.equal(stepSearchIndex(2, 3, 1), 0);
  assert.equal(stepSearchIndex(0, 0, 1), 0);
});

test('terminal search maps wide cells, accents and case expansion across physical rows only at soft wraps', () => {
  const line = (cells, wrapped = false) => ({
    isWrapped: wrapped, length: cells.length,
    translateToString: () => cells.filter(Boolean).join(''),
    getCell: i => ({ getChars: () => cells[i] ?? '', getWidth: () => cells[i + 1] === null ? 2 : 1 }),
  });
  const lines = [line(['中', null, 'e\u0301', 'A', 'B']), line(['C', '文', null, 'D', 'E'], true), line(['İ', 'F'])];
  const buffer = { length: lines.length, getLine: i => lines[i] };
  assert.equal(terminalLogicalLine(buffer, 1), '中e\u0301ABC文DE');
  assert.equal(terminalColumn(lines[0], 1), 2);
  assert.deepEqual(searchTerminalBuffer(buffer, 'ABC文'), [{ line: 0, col: 3, length: 5 }]);
  assert.deepEqual(searchTerminalBuffer(buffer, 'e\u0301'), [{ line: 0, col: 2, length: 1 }]);
  assert.deepEqual(searchTerminalBuffer(buffer, '文'), [{ line: 1, col: 1, length: 2 }]);
  assert.deepEqual(searchTerminalBuffer(buffer, 'f'), [{ line: 2, col: 1, length: 1 }]);
  assert.deepEqual(searchTerminalBuffer(buffer, 'Eİ'), []);
});

test('R7: extractSafeHttpLinks and sanitizeSafeHttpUrl allow only http/https and block dangerous schemes', () => {
  const line = 'Open (https://example.com/docs/Page_(v2)), or http://127.0.0.1:3000/test?a=1&b=2. Ignore javascript:alert(1) data:text/html,hi file:///etc/passwd javascript:https://evil.test';
  const links = extractSafeHttpLinks(line);
  assert.deepEqual(
    links.map((item) => item.url),
    [
      'https://example.com/docs/Page_(v2)',
      'http://127.0.0.1:3000/test?a=1&b=2',
    ],
  );
  // Verify exact column slices
  for (const link of links) {
    assert.equal(line.slice(link.startCol, link.endCol), link.url);
  }

  for (const dangerous of [
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'ftp://example.com/file',
    'https://',
    'https://example.com/\nnewline',
    '',
    null,
  ]) {
    assert.equal(sanitizeSafeHttpUrl(dangerous), null, `must reject ${String(dangerous)}`);
  }
  assert.equal(sanitizeSafeHttpUrl('https://cliora.dev/app'), 'https://cliora.dev/app');
});

test('R7: TerminalCommandHistory keeps bounded deduplicated session history in memory only', () => {
  withMockLocalStorage((storage) => {
    const history = new TerminalCommandHistory(3);
    history.record('   ');
    assert.deepEqual(history.list(), []);

    history.record('git status');
    history.record('npm test');
    history.record('ls -la');
    assert.deepEqual(history.list(), ['ls -la', 'npm test', 'git status']);

    // Deduplicates and promotes to newest
    history.record('git status');
    assert.deepEqual(history.list(), ['git status', 'ls -la', 'npm test']);

    // Enforces capacity bound
    history.record('cargo check');
    assert.deepEqual(history.list(), ['cargo check', 'git status', 'ls -la']);

    // Navigate prev/next and restore stashed live draft
    assert.equal(history.navigate('prev', 'partial cmd'), 'cargo check');
    assert.equal(history.navigate('prev', 'cargo check'), 'git status');
    assert.equal(history.navigate('prev', 'git status'), 'ls -la');
    assert.equal(history.navigate('prev', 'ls -la'), 'ls -la');
    assert.equal(history.navigate('next', 'ls -la'), 'git status');
    assert.equal(history.navigate('next', 'git status'), 'cargo check');
    assert.equal(history.navigate('next', 'cargo check'), 'partial cmd');
    assert.equal(history.navigate('next', 'partial cmd'), null);

    // Clear removes all entries and never writes anything to localStorage
    history.clear();
    assert.deepEqual(history.list(), []);
    assert.equal(storage.length, 0);
  });
});

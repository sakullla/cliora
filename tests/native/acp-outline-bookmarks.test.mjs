import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  TURN_SCROLL_OPTIONS,
  bookmarkedTurns,
  extractTurnOutline,
} from '../../src/features/sessions/acp/turnOutlineModel.ts';
import {
  ACP_BOOKMARKS_MAX_PER_SESSION,
  ACP_BOOKMARKS_MAX_SESSIONS,
  ACP_BOOKMARKS_STORAGE_KEY,
  bookmarkJumpDelta,
  bookmarksInTimeline,
  clearBookmarks,
  cycleBookmark,
  isBookmarked,
  readBookmarks,
  reloadBookmarksFromStorage,
  remapBookmarks,
  toggleBookmark,
} from '../../src/features/sessions/acp/bookmarksModel.ts';

const user = (id, text, turnId, extra = {}) => ({ kind: 'message', id, role: 'user', text, truncated: false, turnId, subagent: null, ...extra });
const agent = (id, text, turnId) => ({ kind: 'message', id, role: 'agent', text, truncated: false, turnId, subagent: null });
const edit = (id, path, oldText, newText, turnId, status = 'completed') => ({
  kind: 'tool', id, callId: id, title: 'edit', toolKind: 'edit', status, turnId, subagent: null, permission: null,
  content: [{ type: 'diff', path, oldText, newText }], locations: [{ path }], rawInput: null, capabilities: [],
});
const turnEnd = (id, reason, turnId) => ({ kind: 'turn', id, reason, turnId });

function makeStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    raw: map,
  };
}

function withStorage(run) {
  const prev = globalThis.window;
  globalThis.window = { localStorage: makeStorage() };
  reloadBookmarksFromStorage();
  try {
    run(globalThis.window.localStorage);
  } finally {
    globalThis.window = prev;
  }
}

test('the outline has one row per main prompt with its summary, state and line changes', () => {
  const turns = extractTurnOutline({
    state: 'running',
    pending: [],
    lastTurnReason: '',
    timeline: [
      agent('pre', 'startup chatter', ''),
      user('u1', '\n  修复登录\n第二行', 't1'),
      edit('e1', 'C:/w/a.ts', 'a\n', 'a\nb\nc\n', 't1'),
      agent('a1', 'done', 't1'),
      turnEnd('end1', 'end_turn', 't1'),
      user('u2', '', 't2', { attachments: [{ type: 'image', name: 'image/png' }] }),
      turnEnd('end2', 'failed', 't2'),
      user('child', 'subagent prompt', 't3', { subagent: 'child-1' }),
      user('u3', '继续', 't3'),
    ],
  });
  assert.equal(turns.length, 3);
  assert.deepEqual(turns.map((turn) => [turn.index, turn.itemId, turn.status]), [[1, 'u1', 'done'], [2, 'u2', 'failed'], [3, 'u3', 'running']]);
  assert.equal(turns[0].prompt, '修复登录');
  assert.equal(turns[0].changedFilesCount, 1);
  assert.equal(turns[0].addedLines, 2);
  assert.equal(turns[1].prompt, 'image/png');
  assert.equal(turns[1].attachmentCount, 1);
  // A subagent's own prompt stays inside the turn that started it.
  assert.ok(turns[1].itemIds.includes('child'));
  assert.ok(!turns.some((turn) => turn.itemIds.includes('pre')));
});

test('a cancelled turn and the last turn waiting for an answer read their state', () => {
  const turns = extractTurnOutline({
    state: 'waiting_permission',
    pending: [],
    lastTurnReason: '',
    timeline: [user('u1', 'a', 't1'), turnEnd('x', 'cancelled', 't1'), user('u2', 'b', 't2')],
  });
  assert.deepEqual(turns.map((turn) => turn.status), ['cancelled', 'waiting']);
});

test('only-bookmarks keeps the turns holding a bookmark and points at the first one in each', () => {
  const turns = extractTurnOutline({
    state: 'ready', pending: [], lastTurnReason: '',
    timeline: [user('u1', 'a', 't1'), agent('a1', 'x', 't1'), agent('a2', 'y', 't1'), user('u2', 'b', 't2'), agent('a3', 'z', 't2')],
  });
  assert.deepEqual(bookmarkedTurns(turns, new Set()), []);
  const marked = bookmarkedTurns(turns, new Set(['a2', 'a1']));
  assert.equal(marked.length, 1);
  assert.equal(marked[0].itemId, 'u1');
  assert.equal(marked[0].bookmarkItemId, 'a1');
  assert.equal(marked[0].bookmarkCount, 2);
});

test('outline clicks, bookmark jumps and Alt+Up/Down share one way of bringing a turn into view', () => {
  assert.deepEqual({ ...TURN_SCROLL_OPTIONS }, { focus: false, align: 'start' });
  const timeline = readFileSync(new URL('../../src/features/sessions/acp/AcpTimeline.tsx', import.meta.url), 'utf8');
  const conversation = readFileSync(new URL('../../src/features/sessions/AcpConversation.tsx', import.meta.url), 'utf8');
  assert.match(timeline, /scrollToItem\(userTurns\[next\]\.id, TURN_SCROLL_OPTIONS\)/);
  assert.match(conversation, /scrollToItem\(itemId, TURN_SCROLL_OPTIONS\)/);
  assert.match(conversation, /onLocateTurn=\{locateTurnFromInspector\}/);
});

test('bookmarks toggle, persist per session, keep 200 per session and 40 sessions, and remap or clear with the session', () => {
  withStorage((storage) => {
    assert.equal(toggleBookmark('s1', 'm1'), true);
    assert.equal(isBookmarked('s1', 'm1'), true);
    assert.equal(toggleBookmark('s1', 'm1'), false);
    assert.equal(isBookmarked('s1', 'm1'), false);
    assert.equal(storage.getItem(ACP_BOOKMARKS_STORAGE_KEY), null, 'an empty store leaves no key behind');

    for (let index = 0; index < ACP_BOOKMARKS_MAX_PER_SESSION + 5; index += 1) toggleBookmark('s1', `m${index}`);
    const kept = readBookmarks('s1');
    assert.equal(kept.length, ACP_BOOKMARKS_MAX_PER_SESSION);
    assert.equal(kept[0], 'm5', 'the oldest bookmarks go first');

    for (let index = 0; index < ACP_BOOKMARKS_MAX_SESSIONS + 3; index += 1) toggleBookmark(`other-${index}`, 'x');
    assert.deepEqual(readBookmarks('s1'), [], 'the least recently used session is dropped');
    assert.equal(Object.keys(JSON.parse(storage.getItem(ACP_BOOKMARKS_STORAGE_KEY))).length, ACP_BOOKMARKS_MAX_SESSIONS);

    // A reload reads back what was stored, ignoring junk.
    storage.setItem(ACP_BOOKMARKS_STORAGE_KEY, JSON.stringify({ a: ['m1', 'm1', 3, ' '], b: 'nope', '': ['z'] }));
    reloadBookmarksFromStorage();
    assert.deepEqual(readBookmarks('a'), ['m1']);
    assert.deepEqual(readBookmarks('b'), []);

    toggleBookmark('restored-old', 'k1');
    toggleBookmark('restored-new', 'k2');
    remapBookmarks('restored-old', 'restored-new');
    assert.deepEqual(readBookmarks('restored-old'), []);
    assert.deepEqual(readBookmarks('restored-new'), ['k2', 'k1']);
    clearBookmarks('restored-new');
    assert.deepEqual(readBookmarks('restored-new'), []);
  });
});

test('bookmarks survive a storage that refuses writes', () => {
  const prev = globalThis.window;
  globalThis.window = { localStorage: { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('denied'); } } };
  try {
    reloadBookmarksFromStorage();
    assert.equal(toggleBookmark('q', 'm'), true);
    assert.equal(isBookmarked('q', 'm'), true);
  } finally {
    globalThis.window = prev;
  }
});

test('jumps walk the bookmarks in timeline order and wrap around both ends', () => {
  const timeline = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const ordered = bookmarksInTimeline(timeline, ['d', 'b', 'gone']);
  assert.deepEqual(ordered, ['b', 'd']);
  assert.equal(cycleBookmark(ordered, null, 1), 'b');
  assert.equal(cycleBookmark(ordered, null, -1), 'd');
  assert.equal(cycleBookmark(ordered, 'b', 1), 'd');
  assert.equal(cycleBookmark(ordered, 'd', 1), 'b');
  assert.equal(cycleBookmark(ordered, 'b', -1), 'd');
  assert.equal(cycleBookmark(ordered, 'gone', 1), 'b');
  assert.equal(cycleBookmark([], null, 1), null);
});

test('Alt+B goes forward, Alt+Shift+B back; other chords and IME composition are left alone', () => {
  const key = (extra) => ({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: 'b', code: 'KeyB', isComposing: false, ...extra });
  assert.equal(bookmarkJumpDelta(key()), 1);
  assert.equal(bookmarkJumpDelta(key({ shiftKey: true, key: 'B' })), -1);
  // Option+B on macOS reports a dead key; the physical key still counts.
  assert.equal(bookmarkJumpDelta(key({ key: '∫' })), 1);
  assert.equal(bookmarkJumpDelta(key({ ctrlKey: true })), null);
  assert.equal(bookmarkJumpDelta(key({ altKey: false })), null);
  assert.equal(bookmarkJumpDelta(key({ isComposing: true })), null);
  assert.equal(bookmarkJumpDelta(key({ key: 'n', code: 'KeyN' })), null);
});

test('bookmarks stay out of exports and sync, and the shortcut is listed', () => {
  for (const rel of ['src/features/sessions/acp/acpExport.ts', 'src/lib/native.ts']) {
    assert.doesNotMatch(readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8'), /bookmark/i, rel);
  }
  const shortcuts = readFileSync(new URL('../../src/features/sessions/WorkbenchShortcuts.tsx', import.meta.url), 'utf8');
  assert.match(shortcuts, /\[altLabel, 'B'\], \[altLabel, 'Shift', 'B'\]\], label: t\('sessions\.kbAcpBookmarkJump'\)/);
  const workbench = readFileSync(new URL('../../src/features/sessions/SessionWorkbench.tsx', import.meta.url), 'utf8');
  assert.match(workbench, /remapBookmarks\(oldId, newId\)/);
  assert.match(workbench, /clearBookmarks\(id\)/);
});

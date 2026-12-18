import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as turnOutlineModel from '../../src/features/sessions/acp/turnOutlineModel.ts';
import {
  TURN_SCROLL_OPTIONS,
  extractTurnOutline,
} from '../../src/features/sessions/acp/turnOutlineModel.ts';

const user = (id, text, turnId, extra = {}) => ({ kind: 'message', id, role: 'user', text, truncated: false, turnId, subagent: null, ...extra });
const agent = (id, text, turnId) => ({ kind: 'message', id, role: 'agent', text, truncated: false, turnId, subagent: null });
const edit = (id, path, oldText, newText, turnId, status = 'completed') => ({
  kind: 'tool', id, callId: id, title: 'edit', toolKind: 'edit', status, turnId, subagent: null, permission: null,
  content: [{ type: 'diff', path, oldText, newText }], locations: [{ path }], rawInput: null, capabilities: [],
});
const turnEnd = (id, reason, turnId) => ({ kind: 'turn', id, reason, turnId });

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

test('outline clicks and Alt+Up/Down share one way of bringing a turn into view', () => {
  assert.deepEqual({ ...TURN_SCROLL_OPTIONS }, { focus: false, align: 'start' });
  const timeline = readFileSync(new URL('../../src/features/sessions/acp/AcpTimeline.tsx', import.meta.url), 'utf8');
  const conversation = readFileSync(new URL('../../src/features/sessions/AcpConversation.tsx', import.meta.url), 'utf8');
  assert.match(timeline, /scrollToItem\(userTurns\[next\]\.id, TURN_SCROLL_OPTIONS\)/);
  assert.match(conversation, /scrollToItem\(itemId, TURN_SCROLL_OPTIONS\)/);
  assert.match(conversation, /onLocateTurn=\{locateTurnFromInspector\}/);
});

test('R6: message bookmark UI, outline filter, Alt+B shortcuts, and exports are completely removed', () => {
  assert.equal('bookmarkedTurns' in turnOutlineModel, false, 'turnOutlineModel should no longer export bookmarkedTurns');

  const message = readFileSync(new URL('../../src/features/sessions/acp/AcpMessage.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(message, /bookmarksModel|useMessageBookmarked|toggleBookmark|data-acp-bookmark|data-bookmarked/);

  const inspector = readFileSync(new URL('../../src/features/sessions/acp/AcpInspector.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(inspector, /bookmarksModel|useSessionBookmarks|bookmarkedTurns|data-acp-outline-bookmarks|onlyBookmarks/);

  const conversation = readFileSync(new URL('../../src/features/sessions/AcpConversation.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(conversation, /bookmarksModel|bookmarkJumpDelta|jumpBookmark/);

  const shortcuts = readFileSync(new URL('../../src/features/sessions/WorkbenchShortcuts.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(shortcuts, /kbAcpBookmarkJump|Bookmark/);

  for (const rel of ['src/features/sessions/acp/acpExport.ts', 'src/lib/native.ts']) {
    assert.doesNotMatch(readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8'), /bookmark/i, rel);
  }
});

test('R6: leftover legacy bookmark keys in localStorage are silently ignored by turn outline extraction', () => {
  const prev = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key) => (key === 'cliora:acp-bookmarks' ? JSON.stringify({ s1: ['u1', 'a1'] }) : null),
      setItem: () => { throw new Error('should not write bookmarks'); },
      removeItem: () => { throw new Error('should not remove bookmarks'); },
    },
  };
  try {
    const turns = extractTurnOutline({
      state: 'ready',
      pending: [],
      lastTurnReason: '',
      timeline: [user('u1', 'check legacy storage', 't1'), agent('a1', 'ok', 't1')],
    });
    assert.equal(turns.length, 1);
    assert.equal(turns[0].itemId, 'u1');
  } finally {
    globalThis.window = prev;
  }
});

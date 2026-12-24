import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  REWIND_REASON_KEYS,
  defaultRewindMode,
  resolveRewindMode,
  rewindCodePart,
  rewindConversationPart,
  rewindOffered,
  rewindOptions,
  rewindPossible,
  rewindTouchesCode,
  rewindTouchesConversation,
  rewindableMessage,
} from '../../src/features/sessions/acp/rewindModel.ts';
import { translationResources } from '../../src/i18n/catalog.ts';

const checkpoints = (turnIds) => ({
  available: true,
  reason: null,
  items: turnIds.map((turnId) => ({ turnId, promptPreview: '', createdAtMs: 0, changedFiles: 0, paths: [] })),
});
const prompt = (extra = {}) => ({ id: 'm1', role: 'user', subagent: null, protocolBound: true, turnId: 'turn-1', ...extra });

/** The three options as `mode:available` (with the reason when not). */
function matrix({ target = 'local', list = checkpoints(['turn-1']), loading = false, fork = true, nativeSessionId = 'native-1', message = prompt() } = {}) {
  const options = rewindOptions(
    rewindCodePart({ turnId: message.turnId, target, checkpoints: list, loading }),
    rewindConversationPart({ fork, nativeSessionId, message }),
  );
  return Object.fromEntries(options.map((option) => [option.mode, option.available ? true : option.reason]));
}

test('a local Git turn with a checkpoint in a fork-capable conversation offers all three choices', () => {
  assert.deepEqual(matrix(), { both: true, code: true, conversation: true });
});

test('SSH, endpoint and turns outside the checkpoint window offer only the conversation', () => {
  assert.deepEqual(matrix({ target: 'remote', list: null }), { both: 'remote', code: 'remote', conversation: true });
  assert.deepEqual(matrix({ target: 'endpoint', list: null }), { both: 'endpoint', code: 'endpoint', conversation: true });
  // The host's own refusal reads the same when the target was not known up front.
  assert.deepEqual(matrix({ target: null, list: { available: false, reason: 'ssh_unsupported', items: [] } }).code, 'remote');
  assert.deepEqual(matrix({ target: null, list: { available: false, reason: 'endpoint_unsupported', items: [] } }).code, 'endpoint');
  // Older than the 40 kept checkpoints: the turn is simply not listed.
  assert.deepEqual(matrix({ list: checkpoints(['turn-2', 'turn-3']) }), { both: 'outside_window', code: 'outside_window', conversation: true });
});

test('without fork only the code can go back, and each conversation refusal has its reason', () => {
  assert.deepEqual(matrix({ fork: false }), { both: 'no_fork', code: true, conversation: 'no_fork' });
  assert.deepEqual(matrix({ nativeSessionId: null }), { both: 'no_native', code: true, conversation: 'no_native' });
  // A prompt whose id the agent never named cannot be a fork point.
  assert.deepEqual(matrix({ message: prompt({ protocolBound: false }) }), { both: 'not_forkable', code: true, conversation: 'not_forkable' });
});

test('non-Git folders, a missing Git and a list still loading or unreadable keep the code disabled', () => {
  assert.equal(matrix({ list: { available: false, reason: 'not_git_repo', items: [] } }).code, 'not_git');
  assert.equal(matrix({ list: { available: false, reason: 'git_missing', items: [] } }).code, 'git_missing');
  assert.equal(matrix({ list: null, loading: true }).code, 'loading');
  assert.equal(matrix({ list: null }).code, 'unknown');
  // "Both" reports the code's reason first when neither part can run.
  assert.deepEqual(matrix({ target: 'remote', list: null, fork: false }), { both: 'remote', code: 'remote', conversation: 'no_fork' });
});

test('the dialog starts on the first available choice and keeps a still-available one', () => {
  const all = rewindOptions({ available: true, reason: null }, { available: true, reason: null });
  assert.equal(defaultRewindMode(all), 'both');
  assert.equal(resolveRewindMode(all, 'code'), 'code');
  const conversationOnly = rewindOptions({ available: false, reason: 'remote' }, { available: true, reason: null });
  assert.equal(defaultRewindMode(conversationOnly), 'conversation');
  assert.equal(resolveRewindMode(conversationOnly, 'both'), 'conversation');
  const none = rewindOptions({ available: false, reason: 'remote' }, { available: false, reason: 'no_fork' });
  assert.equal(defaultRewindMode(none), null);
  assert.equal(rewindTouchesCode('both') && rewindTouchesCode('code') && !rewindTouchesCode('conversation'), true);
  assert.equal(rewindTouchesConversation('both') && rewindTouchesConversation('conversation') && !rewindTouchesConversation('code'), true);
});

/** Whether one prompt shows the entry, decided from both of its parts. */
function offered({ target = 'local', list = checkpoints(['turn-1']), loading = false, fork = true, nativeSessionId = 'native-1', message = prompt() } = {}) {
  return rewindOffered(
    rewindCodePart({ turnId: message.turnId, target, checkpoints: list, loading }),
    rewindConversationPart({ fork, nativeSessionId, message }),
  );
}

test('a prompt shows the entry only when its code or its conversation can go back', () => {
  assert.equal(offered(), true);
  assert.equal(offered({ fork: false }), true, 'code only');
  assert.equal(offered({ target: 'remote', list: null }), true, 'conversation only');
  // Non-Git folder (or no Git) and an agent that cannot fork: nothing to offer.
  assert.equal(offered({ list: { available: false, reason: 'not_git_repo', items: [] }, fork: false }), false);
  assert.equal(offered({ list: { available: false, reason: 'git_missing', items: [] }, fork: false }), false);
  // SSH with a fork-capable agent, on a prompt the agent never named.
  assert.equal(offered({ target: 'remote', list: null, message: prompt({ protocolBound: false }) }), false);
  assert.equal(offered({ target: 'endpoint', list: null, message: prompt({ protocolBound: false }) }), false);
  // Older than the kept checkpoints and no fork.
  assert.equal(offered({ list: checkpoints(['turn-2']), fork: false }), false);
  assert.equal(offered({ list: checkpoints(['turn-2']), fork: false, message: prompt({ turnId: 'turn-2' }) }), true);
  // A list not read yet counts as unavailable: no entry until it is known…
  assert.equal(offered({ list: null, fork: false }), false);
  assert.equal(offered({ list: null, loading: true, fork: false }), false);
  // …unless the conversation can go back on its own.
  assert.equal(offered({ list: null }), true);
});

test('a conversation may have the entry at all only when it is local or can fork', () => {
  assert.equal(rewindPossible({ target: 'local', fork: false, nativeSessionId: null }), true);
  assert.equal(rewindPossible({ target: 'remote', fork: true, nativeSessionId: 'n' }), true);
  assert.equal(rewindPossible({ target: 'remote', fork: false, nativeSessionId: 'n' }), false);
  assert.equal(rewindPossible({ target: 'endpoint', fork: true, nativeSessionId: null }), false);
  assert.equal(rewindableMessage({ role: 'user', subagent: null, turnId: 't' }), true);
  assert.equal(rewindableMessage({ role: 'user', subagent: 'child', turnId: 't' }), false);
  assert.equal(rewindableMessage({ role: 'agent', subagent: null, turnId: 't' }), false);
  assert.equal(rewindableMessage({ role: 'user', subagent: null, turnId: '' }), false);
});

test('every refusal reason is worded in both languages', () => {
  for (const key of Object.values(REWIND_REASON_KEYS)) {
    const name = key.replace(/^sessions\./, '');
    assert.equal(typeof translationResources.zh.translation.sessions[name], 'string', `zh ${key}`);
    assert.equal(typeof translationResources.en.translation.sessions[name], 'string', `en ${key}`);
  }
});

test('the conversation reverts the code before it forks, fills the draft and never sends', () => {
  const src = readFileSync(new URL('../../src/features/sessions/AcpConversation.tsx', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async function executeRewind'), src.indexOf('const executeRewindRef'));
  assert.ok(body.length > 0);
  assert.ok(body.indexOf('revertCheckpoint(') < body.indexOf('handleForkSession('), 'code goes back first');
  assert.match(body, /handleForkSession\(snap\.nativeSessionId, message\.id, \{ prefillDraft: original \}\)/);
  assert.doesNotMatch(body, /initialPrompt|submitText|onSend\(/, 'a rewind never sends the prompt');
  // A fork that fails after the code went back hands back the undo it left.
  assert.match(body, /acpRewindForkFailed[\s\S]*undoId,\n\s*codeDone,/);
});

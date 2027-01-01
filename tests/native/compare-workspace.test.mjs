import assert from 'node:assert/strict';
import test from 'node:test';
import { planRejectedWorktreeCleanup } from '../../src/features/sessions/compare/compareGroupModel.ts';
import {
  changeCompareView, followupTargets, latestCommand, latestReply, newCompareViewMemory, sendFollowup, toggleFollowupTarget, writeFollowup,
} from '../../src/features/sessions/compare/compareWorkspaceModel.ts';

const all = ['a', 'b', 'c'].map((id) => ({ id, label: id }));
const ok = (sent) => ({ sent, queued: 0, failed: [] });
const failure = (id, uncertain = false) => ({ id, label: id, reason: 'busy', uncertain });
const explain = (error) => error.message;
const send = (memory, deliver, unsent) => sendFollowup(memory, unsent?.ids ?? followupTargets(memory.view.state, all), deliver, explain, unsent);

test('a follow-up is sent once while the page is left, and what is typed meanwhile stays', async () => {
  const memory = newCompareViewMemory();
  const answer = Promise.withResolvers();
  const calls = [];
  const deliver = (ids, text) => { calls.push([ids, text]); return answer.promise; };
  writeFollowup(memory, '  first ');
  const running = send(memory, deliver);
  await send(memory, deliver);
  assert.deepEqual(calls, [[['a', 'b', 'c'], 'first']]);
  writeFollowup(memory, '  first and more');
  answer.resolve(ok(3));
  await running;
  assert.equal(memory.view.state.text, 'and more');
  assert.equal(memory.view.followup.busy, false);

  // A text that was rewritten is not cut.
  writeFollowup(memory, 'second');
  const next = send(memory, async () => { writeFollowup(memory, 'third'); return ok(3); });
  await next;
  assert.equal(memory.view.state.text, 'third');
});

test('a sent message is only cut off where it is still there as it was sent', async () => {
  const after = async (sent, ...typed) => {
    const memory = newCompareViewMemory();
    writeFollowup(memory, sent);
    await send(memory, async () => { for (const text of typed) writeFollowup(memory, text); return ok(3); });
    assert.equal(memory.sending, null);
    return memory.view.state.text;
  };
  for (const text of ['testing other modules', 'test-suite', 'test.ts is missing', 'tests', 'test_a']) assert.equal(await after('test', text), text);
  assert.equal(await after('补充测试', '补充测试用例说明'), '补充测试用例说明');
  // Rewritten on the way to the same beginning: it is another message.
  assert.equal(await after('test', 'te', 'test other modules'), 'test other modules');
  assert.equal(await after('test', ''), '');
  assert.equal(await after('test', 'test, then lint'), ', then lint');
  assert.equal(await after('test', 'test\nlint'), 'lint');
});

test('only what certainly failed is sent again, and the choice of the user comes back after it', async () => {
  const memory = newCompareViewMemory();
  toggleFollowupTarget(memory, 'c', false);
  writeFollowup(memory, 'check');
  await send(memory, async () => ({ sent: 0, queued: 0, failed: [failure('a'), failure('b', true)] }));
  assert.equal(memory.view.state.text, 'check');
  assert.deepEqual(followupTargets(memory.view.state, all), ['a']);
  await send(memory, async (ids) => { assert.deepEqual(ids, ['a']); return ok(1); });
  assert.equal(memory.view.state.text, '');
  assert.deepEqual(followupTargets(memory.view.state, all), ['a', 'b']);

  // With the next message already begun, the failed one waits beside it.
  writeFollowup(memory, 'one');
  await send(memory, async () => { writeFollowup(memory, 'two'); return { sent: 1, queued: 0, failed: [failure('b')] }; });
  assert.equal(memory.view.state.text, 'two');
  assert.deepEqual(followupTargets(memory.view.state, all), ['a', 'b']);
  const [unsent] = memory.view.followup.unsent;
  assert.deepEqual([unsent.text, unsent.ids], ['one', ['b']]);
  await send(memory, async (ids, text) => { assert.deepEqual([ids, text], [['b'], 'one']); return ok(1); }, unsent);
  assert.deepEqual([memory.view.followup.unsent, memory.view.state.text], [[], 'two']);

  await send(memory, async () => { throw new Error('offline'); });
  assert.deepEqual([memory.view.state.text, memory.view.followup.error, memory.view.followup.busy], ['two', 'offline', false]);
  await send(memory, async () => ok(0));
  assert.equal(memory.view.state.text, 'two');
});

test('each change is announced to the page that is open now', () => {
  const memory = newCompareViewMemory();
  let heard = 0;
  memory.listeners.add(() => { heard += 1; });
  const before = memory.view;
  changeCompareView(memory, { state: { promptOpen: true } });
  assert.equal(heard, 1);
  assert.notEqual(memory.view, before);
  assert.equal(memory.view.cleanup, before.cleanup);
});

const message = (id, extra = {}) => ({ kind: 'message', id, role: 'agent', text: id, truncated: false, turnId: 't', subagent: null, ...extra });
const tool = (id, extra = {}) => ({ kind: 'tool', id, callId: id, title: id, toolKind: 'execute', status: 'completed', content: [], locations: [], rawInput: null, ...extra });
const text = (value) => ({ type: 'text', text: value, truncated: false });

test('the last reply is the one of the conversation itself', () => {
  assert.equal(latestReply([message('one'), message('two'), message('child', { subagent: 's' }), message('other', { sender: 'x' }), message('thought', { role: 'thought' }), message('user', { role: 'user' }), message('blank', { text: ' ' })]).id, 'two');
  assert.equal(latestReply([message('user', { role: 'user' })]), null);
});

test('the last command is shown only with an exit code it reported', () => {
  const command = (timeline, terminals = []) => latestCommand({ timeline, terminals });
  assert.deepEqual(command([tool('npm test', { content: [text('Exit code: 2')] })]), { text: 'npm test', exitCode: 2 });
  assert.deepEqual(command([tool('npm test', { content: [text('Exit code: 0')] }), message('done')]), { text: 'npm test', exitCode: 0 });
  // Neither a status, nor words, nor an older command stand for a code.
  for (const last of [tool('x', { status: 'failed' }), tool('x', { content: [text('All 12 tests passed')] }), tool('x', { status: 'in_progress' })]) {
    assert.equal(command([tool('npm test', { content: [text('Exit code: 0')] }), last]), null);
  }
  const inTerminal = tool('npm test', { content: [{ type: 'terminal', terminalId: 't1' }] });
  const terminal = (exitStatus) => [{ terminalId: 't1', command: 'npm test', output: 'Exit code: 0', exitStatus }];
  assert.deepEqual(command([inTerminal], terminal({ exitCode: 1, signal: null })), { text: 'npm test', exitCode: 1 });
  assert.equal(command([inTerminal], terminal(null)), null);
  assert.equal(command([inTerminal], terminal({ exitCode: null, signal: 'SIGKILL' })), null);
  assert.equal(command([inTerminal]), null);
  assert.equal(command([message('done')]), null);
});

test('a worktree that holds the adopted one is never planned for removal', () => {
  const inspection = (worktreePath) => ({ managed: true, worktreePath, mainCheckout: '/repo', branch: 'b', missing: false, otherRunningSessions: [], dirtyFiles: [], unmergedCommits: [], cleanAndMerged: true, detail: null });
  for (const [path, blocked] of [['/w/a', 'adopted_worktree'], ['/w/A/', 'adopted_worktree'], ['/w', 'adopted_worktree'], ['/w/ab', null], ['/w/b', null]]) {
    const group = { id: 'g', candidates: [{ id: 'a', label: 'a', worktreePath: '/w/a' }, { id: 'b', label: 'b', worktreePath: path }] };
    const [item] = planRejectedWorktreeCleanup(group, 'a', { b: inspection(path) });
    assert.equal(item.blockedReason, blocked, path);
  }
});

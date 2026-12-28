import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectPendingEntries, describePermission, dropRequestMarks, followingRequest, permissionChoices, reconcileBatch, requestMarks, tapTooSoon,
} from '../../mobile-app/src/models/approvalModel.ts';

const tool = (requestId, extra = {}, permission = {}) => ({
  kind: 'tool', id: `t-${requestId}`, callId: requestId, title: 'Edit a.ts', toolKind: 'edit', status: 'pending', content: [],
  locations: [], rawInput: null, output: null, capabilities: [], turnId: '1', subagent: null, ...extra,
  permission: { requestId, turnId: '1', options: [], ...permission },
});

test('only open requests are listed, and those without loaded content are counted', () => {
  const timeline = [tool('a'), tool('b'), tool('q', {}, { userQuestion: true }), tool('old')];
  const { entries, missing } = collectPendingEntries({ pending: ['a', 'b', 'q', 'far'], timeline });
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.requestId]), [['permission', 'a'], ['permission', 'b'], ['question', 'q']]);
  assert.equal(missing, 1);
});

const marked = (pending, timeline, marks, generation = 1) =>
  collectPendingEntries({ pending, timeline, connection: { generation } }, marks.read());

test('an answered request stays away until it is closed, and a later one with its id is a new request', () => {
  const marks = requestMarks('host', 'reuse');
  const first = tool('0');
  const [asked] = marked(['0'], [first], marks).entries;
  const finish = marks.begin([asked]);
  assert.equal(marked(['0'], [first], marks).entries[0].sending, true);
  finish([asked.key]);
  marks.keepOpen(['0']);
  assert.deepEqual(marked(['0'], [first], marks), { entries: [], missing: 0 });
  // The content can go before the id does.
  assert.deepEqual(marked(['0'], [], marks), { entries: [], missing: 0 });
  // Only the number of open requests is known for a moment: that closes nothing.
  marks.keepOpen(['pending-summary-0']);
  assert.equal(marked(['0'], [first], marks).entries.length, 0);

  // Another tool call, or the same one after a new connection, even when the gap between them was not seen.
  const second = { ...tool('0'), id: 't-second' };
  const { entries } = marked(['0'], [first, second], marks);
  assert.deepEqual(entries.map((entry) => entry.tool.id), ['t-second']);
  assert.equal(marked(['0'], [first], marks, 2).entries.length, 1);
  marks.keepOpen([]);
  assert.equal(marked(['0'], [first], marks).entries.length, 1);
});

test('a receipt that comes after the request was closed leaves no mark, and a failed answer can be repeated', () => {
  const marks = requestMarks('host', 'late');
  const timeline = [tool('0')];
  const [asked] = marked(['0'], timeline, marks).entries;
  const late = marks.begin([asked]);
  marks.keepOpen([]);
  late([asked.key]);
  assert.equal(marks.read().size, 0);
  marks.begin([asked])([]);
  assert.equal(marked(['0'], timeline, marks).entries[0].sending, false);
  marks.begin([asked]);
  assert.equal(requestMarks('other host', 'late').read().size, 0);
  assert.equal(requestMarks('host', 'late').read().size, 1);
});

test('the request on screen stays; when it goes, the next one in order follows', () => {
  assert.equal(followingRequest(['a', 'b', 'c'], 'b', ['new', 'b', 'c']), 'b');
  assert.equal(followingRequest(['a', 'b', 'c'], 'b', ['a', 'c']), 'c');
  assert.equal(followingRequest(['a', 'b'], 'b', ['a']), 'a');
  assert.equal(followingRequest(['a'], 'a', []), null);
});

test('taps are ignored for 300 ms', () => {
  assert.equal(tapTooSoon(1000, 1299), true);
  assert.equal(tapTooSoon(1000, 1300), false);
});

test('a change without content is reported as missing, a command that was cut as cut', () => {
  assert.equal(describePermission(tool('a'), '/srv').diffMissing, true);
  const change = { type: 'diff', path: '/srv/a.ts', oldText: '', newText: 'x' };
  assert.equal(describePermission(tool('a', { content: [change] }), '/srv').diffMissing, false);
  assert.equal(describePermission(tool('a', { toolKind: 'read' }), '/srv').diffMissing, false);
  const run = (rawInput) => describePermission(tool('a', { toolKind: 'execute', title: 'Run', rawInput }, { subject: 'npm test' }), '/srv');
  assert.equal(run('{"command":"npm test"}').commandCut, false);
  assert.equal(run('{"command":"npm te').commandCut, true);
});

test('an input or a text that was cut is told, a complete one of any kind is not', () => {
  const other = (extra) => describePermission(tool('a', { toolKind: 'other', title: 'send', ...extra }), '/srv').contentCut;
  assert.equal(other({ rawInput: '{"body":"long te…' }), true);
  assert.equal(other({ rawInput: '{"body":"ends with …"}' }), false);
  assert.equal(other({ rawInput: '["a","b"]' }), false);
  assert.equal(other({ content: [{ type: 'text', text: 'Plan', truncated: true }] }), true);
  assert.equal(other({ content: [{ type: 'text', text: 'Plan', truncated: false }] }), false);
  const run = { toolKind: 'execute', title: 'Run', rawInput: '"npm test"' };
  assert.equal(describePermission(tool('a', run, { subject: 'npm test' }), '/srv').commandCut, false);
});

test('a lasting option is never the main button', () => {
  const always = { optionId: '1', name: 'Always', kind: 'allow_always' };
  const once = { optionId: '2', name: 'Once', kind: 'allow_once' };
  const choices = permissionChoices([always, once]);
  assert.equal(choices.allow, once);
  assert.deepEqual(choices.others, [{ option: always, persistent: true }]);
  assert.equal(permissionChoices([always]).allow, null);
});

test('an item the computer did not report on counts as failed', () => {
  const items = ['a', 'b', 'c'].map((requestId) => ({ requestId, key: requestId, title: requestId, optionId: '1' }));
  const result = reconcileBatch(items, [{ request_id: 'a', status: 'settled' }, { request_id: 'b', status: 'already_settled' }]);
  assert.deepEqual([result.settled, result.elsewhere, result.failed].map((group) => group.map((item) => item.requestId)), [['a'], ['b'], ['c']]);
});

test('marks go with their conversation or host and nothing else', () => {
  const mark = (host, session) => requestMarks(host, session).begin([{ key: session, requestId: session }]);
  for (const [host, session] of [['h1', 'a'], ['h1', 'b'], ['h2', 'a']]) mark(host, session);
  dropRequestMarks('h1', new Set(['b']));
  assert.deepEqual([['h1', 'a'], ['h1', 'b'], ['h2', 'a']].map(([host, session]) => requestMarks(host, session).read().size), [0, 1, 1]);
  dropRequestMarks('h1');
  assert.equal(requestMarks('h1', 'b').read().size, 0);
  assert.equal(requestMarks('h2', 'a').read().size, 1);
});

test('a text does not hide that there are other arguments, unless they say the same', () => {
  const text = (rawInput) => describePermission(tool('x', {
    title: 'Plan', toolKind: 'other', rawInput, content: [{ type: 'text', text: 'Do it', truncated: false }],
  }), '/srv');
  assert.deepEqual([text('{"to":"all"}').inputHidden, text('{"to":"all"}').contentCut], [true, false]);
  assert.deepEqual([text('{"plan":"Do it"}').inputHidden, text(null).inputHidden], [false, false]);
  assert.deepEqual([text('{"to":"al…').inputHidden, text('{"to":"al…').contentCut], [true, true]);
  assert.deepEqual(text('{"to":"all"}').input, []);
});

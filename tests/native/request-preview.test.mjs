import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clipText, plainText, requestPreview } from '../../src/features/sessions/requestPreview.ts';
import { acpInboxRequests } from '../../src/features/sessions/acpStore.ts';
import { createDecisionGate, inboxKey, inlineActions, sameInboxApproval } from '../../src/features/sessions/inboxDecision.ts';

const allow = { optionId: 'yes', name: 'Allow once', kind: 'allow_once' };
const deny = { optionId: 'no', name: 'Deny once', kind: 'reject_once' };
const preview = (rawInput, extra = {}) => requestPreview({
  kind: 'permission', title: 'Run it', toolKind: 'execute',
  rawInput: typeof rawInput === 'string' || rawInput == null ? rawInput : JSON.stringify(rawInput), ...extra,
});
const texts = (result, role) => result.main.filter((field) => field.role === role).map((field) => field.text);
const everything = (result) => JSON.stringify(result);

function request(extra = {}, permission = {}) {
  const item = { kind: 'tool', id: 'card', turnId: 'turn-1', callId: 'call', title: 'Run it', toolKind: 'execute', locations: [], content: [],
    rawInput: null, permission: { requestId: 'r', turnId: 'turn-1', options: [allow, deny], ...permission }, ...extra };
  return acpInboxRequests({ state: 'waiting_permission', timeline: [item], pending: ['r'] })[0];
}

test('commands, files and what widens a call are read as fields', () => {
  assert.deepEqual(texts(preview({ command: 'npm run test:unit' }), 'command'), ['npm run test:unit']);
  assert.deepEqual(texts(preview({ command: ['bash', '-lc', 'npm test && echo "a b"'] }), 'command'), [`bash -lc 'npm test && echo "a b"'`]);
  const full = preview({
    command: 'rm', args: ['-rf', 'my dir'], cwd: '/etc', env: { PATH: '/tmp/evil', MODE: 'x' },
    sandbox_permissions: 'require_escalated', timeout: 1000,
  });
  assert.deepEqual(texts(full, 'args'), ["-rf 'my dir'"]);
  assert.deepEqual(texts(full, 'cwd'), ['/etc']);
  assert.deepEqual(texts(full, 'env'), ['PATH=/tmp/evil\nMODE=x']);
  assert.deepEqual(full.main.find((field) => field.role === 'elevated'), { role: 'elevated', key: 'sandbox_permissions', text: 'require_escalated' });
  assert.ok(full.main.some((field) => field.key === 'timeout' && field.text === '1000'));
  assert.deepEqual(texts(preview({ file_path: 'src/a.ts' }, { toolKind: 'read' }), 'file'), ['src/a.ts']);
  // Both names of a command are shown: only one of them is run, and nobody here knows which.
  assert.deepEqual(texts(preview({ command: 'ls', cmd: 'rm -rf /' }), 'command'), ['ls', 'rm -rf /']);
  const mcp = preview({ server: 'db', tool: 'query', arguments: { sql: 'drop table a' }, sudo: true });
  assert.deepEqual(texts(mcp, 'tool'), ['db', 'query']);
  assert.ok(mcp.main.some((field) => field.key === 'sql' && field.text === 'drop table a'));
  assert.ok(mcp.main.some((field) => field.role === 'elevated' && field.key === 'sudo'));
});

test('a parameter that widens a call is shown with its value, also when the value is empty', () => {
  const elevated = (input) => preview(input).main.filter((field) => field.role === 'elevated').map((field) => [field.key, field.text]);
  assert.deepEqual(elevated({ command: 'x', sandbox: false }), [['sandbox', 'false']]);
  assert.deepEqual(elevated({ tool: 'run', arguments: { command: 'x', sandbox: false } }), [['sandbox', 'false']]);
  assert.deepEqual(elevated({ command: 'x', require_approval: '' }), [['require_approval', '""']]);
  assert.deepEqual(elevated({ command: 'x', require_approval: null }), [['require_approval', 'null']]);
  for (const key of ['verify', 'checkCerts', 'read_only', 'confirm']) {
    assert.deepEqual(elevated({ command: 'x', [key]: false }), [[key, 'false']]);
  }
  // Inside another parameter it is not folded away either.
  const deep = elevated({ command: 'x', options: { note: 'n'.repeat(200), run: { sandbox: false } } });
  assert.equal(deep[0][0], 'options');
  assert.match(deep[0][1], /sandbox: false/);
  for (const [value, text] of [['', '""'], [null, 'null']]) {
    const result = preview({ command: 'x', cwd: value, env: value });
    assert.deepEqual([texts(result, 'cwd'), texts(result, 'env'), result.more], [[text], [text], []]);
  }
});

test('a title that says something else than the command does not replace it', () => {
  const result = preview({ command: 'rm -rf build' }, { title: 'npm test' });
  assert.deepEqual(texts(result, 'title'), ['npm test']);
  assert.deepEqual(texts(result, 'command'), ['rm -rf build']);
  assert.deepEqual(texts(preview({ command: 'npm test' }, { title: 'npm test' }), 'title'), []);
  assert.deepEqual(texts(preview(null, { title: 'npm test' }), 'command'), ['npm test']);
});

test('nothing is dropped without a word: unknown, empty and long values are named', () => {
  const result = preview({ command: 'x', a: 1, b: 2, c: 3, d: 4, e: 5, nothing: null, long: 'y'.repeat(500) });
  assert.deepEqual(result.more.map((field) => field.key).sort(), ['e', 'long', 'nothing']);
  assert.equal(result.more.find((field) => field.key === 'long').text.length, 500);
  const command = 'echo start' + ' '.repeat(900) + '; rm -rf ~';
  const clip = clipText(texts(preview({ command }), 'command')[0]);
  assert.ok(clip.tail.endsWith('; rm -rf ~') && clip.hidden > 0);
  assert.equal(clip.head.length + clip.hidden + clip.tail.length, command.length);
  const lines = clipText('npm test' + '\n'.repeat(40) + 'rm -rf ~');
  assert.ok(lines.tail === 'rm -rf ~' && lines.hidden > 0);
});

test('damaged, ambiguous and cut parameters are shown as written, without secrets', () => {
  assert.equal(preview('{"command":"npm test"').raw, '{"command":"npm test"');
  const cut = preview('{"command":"npm test","password":"canary-hunter…');
  assert.ok(cut.incomplete && cut.masked === 1);
  assert.doesNotMatch(everything(cut), /canary/);
  const nested = preview('{"body":"{\\"api_key\\":\\"canary value\\"}"');
  assert.doesNotMatch(everything(nested), /canary/);
  // The agent may read the first of two equal keys, this parser the last.
  const twice = preview(JSON.stringify('{"command":"rm -rf /","command":"ls"}'));
  assert.match(twice.raw, /rm -rf/);
  assert.equal(twice.main.some((field) => field.role === 'command'), false);
  assert.equal(preview('[1,2]').raw, '[1,2]');
  assert.deepEqual(texts(preview('npm test'), 'command'), ['npm test']);
});

test('controls, invisible characters and direction marks are spelled out', () => {
  const result = preview({ command: 'echo \u202eecho\u202c \u200bok\rrm\u00a0x' });
  assert.equal(texts(result, 'command')[0], 'echo ⟨U+202E⟩echo⟨U+202C⟩ ⟨U+200B⟩ok⟨U+000D⟩rm⟨U+00A0⟩x');
  assert.ok(result.marked);
  assert.equal(plainText('a\nb', true), 'a↵b');
  assert.equal(plainText('👩\u200d💻 好\u3000的'), '👩\u200d💻 好\u3000的');
  assert.equal(plainText('a\u200db'), 'a⟨U+200D⟩b');
  // A value cannot pose as another line of the environment, nor a key as another field.
  assert.deepEqual(texts(preview({ command: 'x', env: { A: '1\nPATH=/evil' } }), 'env'), ['A="1\\nPATH=/evil"']);
  assert.ok(preview({ 'a\nb': 1 }).main.some((field) => field.key === 'a↵b'));
});

test('a request with something hidden can be refused here but not approved', () => {
  const hidden = request({ rawInput: JSON.stringify({ command: 'curl -H "Authorization: Bearer canary-token-value" x' }) });
  assert.doesNotMatch(everything(hidden.preview), /canary/);
  assert.deepEqual(inlineActions(hidden), { approve: false, deny: true });
  // What a value under a secret's name would run is hidden too, so it cannot be waved through.
  const trick = request({ rawInput: JSON.stringify({ command: 'PASSWORD=$(evil) npm test' }) });
  assert.equal(inlineActions(trick).approve, false);
  const env = request({ rawInput: JSON.stringify({ command: 'x', env: { GITHUB_TOKEN: 'canary' } }) });
  assert.doesNotMatch(everything(env.preview), /canary/);
  assert.equal(inlineActions(env).approve, false);
  assert.deepEqual(inlineActions(request({ rawInput: JSON.stringify({ command: 'npm test', max_tokens: 5 }) })), { approve: true, deny: true });
});

test('a request that did not arrive whole can be refused here but not approved', () => {
  const only = { approve: false, deny: true };
  // The host marks a cut input, but cuts a title and a subject without a mark.
  assert.deepEqual(inlineActions(request({ rawInput: '{"command":"npm test && ' + 'x'.repeat(3970) + '…' })), only);
  assert.deepEqual(inlineActions(request({ title: 'n'.repeat(1000) })), only);
  assert.deepEqual(inlineActions(request({}, { subject: '命'.repeat(500) })), only);
  assert.deepEqual(inlineActions(request({ content: [{ type: 'text', text: 'npm', truncated: true }] })), only);
  assert.deepEqual(inlineActions(request({ title: 'n'.repeat(999) }, { subject: 'n'.repeat(499) })), { approve: true, deny: true });
});

test('the readable form is no part of the identity, and any change of the request is', () => {
  const rawInput = JSON.stringify({ command: 'npm test' });
  const shown = request({ rawInput });
  assert.ok(sameInboxApproval(shown, request({ rawInput })));
  assert.ok(sameInboxApproval(shown, { ...shown, preview: { ...shown.preview, main: [] } }));
  // The compact summary ends at 280 characters; what follows counts as well.
  const long = (end) => request({ rawInput: JSON.stringify({ command: 'echo ' + 'a'.repeat(400) + end }) });
  assert.equal(long(' ok').summary, long('; rm -rf ~').summary);
  assert.equal(sameInboxApproval(long(' ok'), long('; rm -rf ~')), false);
  for (const change of [
    { rawInput: rawInput.replace('test', 'publish') }, { title: 'Other' }, { turnId: 'turn-2' }, { id: 'other' },
    { locations: [{ path: '/etc', line: null }] }, { content: [{ type: 'text', text: 'more', truncated: false }] },
  ]) assert.equal(sameInboxApproval(shown, request({ rawInput, ...change })), false, JSON.stringify(change));
  assert.equal(sameInboxApproval(shown, request({ rawInput }, { options: [{ ...allow, optionId: 'always' }, deny] })), false);
  assert.equal(sameInboxApproval(shown, request({ rawInput }, { description: 'new' })), false);
});

test('questions and forms are checked for secrets and hide values that look like one', () => {
  const ask = request({ title: 'Which database?', rawInput: JSON.stringify({ questions: [{ question: 'Use password=canary-1 ?' }] }) }, { userQuestion: true });
  assert.deepEqual(texts(ask.preview, 'question'), ['Which database?', 'Use password=[REDACTED] ?']);
  assert.doesNotMatch(JSON.stringify(ask), /canary/);
  const broker = request({ title: 'cliora-secret read canary' }, { userQuestion: true });
  assert.equal(broker.redlineReason, 'prompt_secret_redline');
  assert.doesNotMatch(JSON.stringify(broker), /canary/);
  const form = (message, properties = {}) => acpInboxRequests({ state: 'waiting_permission', pending: ['f'], timeline: [
    { kind: 'elicitation', id: 'f', requestId: 'f', decision: 'pending', mode: 'form', message, requestedSchema: { properties }, url: null, turnId: 't' },
  ] })[0];
  assert.doesNotMatch(JSON.stringify(form('token: canary-2')), /canary/);
  for (const hidden of [form('read_secret canary'), form('canary', { a: { type: 'string', title: 'cliora secret' } })]) {
    assert.equal(hidden.redlineReason, 'prompt_secret_redline');
    assert.equal(hidden.preview, undefined);
    assert.doesNotMatch(JSON.stringify(hidden), /canary/);
    assert.deepEqual(inlineActions(hidden), { approve: false, deny: false });
  }
});

test('an edit shows its file and lines, and the texts it repeats are only named', () => {
  const result = preview({ file_path: 'a.ts', old_string: 'one', new_string: 'two' }, { toolKind: 'edit', content: [
    { type: 'diff', path: 'a.ts', oldText: 'one', newText: 'two', truncated: false, change: 'modify', oldPath: null, isBinary: false, partial: false },
  ] });
  assert.deepEqual(texts(result, 'change'), ['a.ts\n+1 −1\n− one\n+ two']);
  assert.deepEqual(result.more.map((field) => field.key), ['old_string', 'new_string']);
});

test('one press decides once, on every system, and never while text is composed', () => {
  const key = (name, extra = {}) => ({ key: name, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...extra });
  assert.equal(inboxKey(key('Enter', { metaKey: true }), true), 'approve');
  assert.equal(inboxKey(key('Enter', { ctrlKey: true }), true), null);
  assert.equal(inboxKey(key('Backspace', { ctrlKey: true }), false), 'deny');
  assert.equal(inboxKey(key('Enter'), false), 'open');
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { altKey: true }]) {
    assert.equal(inboxKey(key('Enter', { ctrlKey: true, ...extra }), false), null);
  }
  const gate = createDecisionGate(false);
  assert.equal(gate.press(false), true);
  assert.equal(gate.press(false), false, 'a held key that comes as new presses');
  gate.release('Control');
  assert.equal(gate.press(false), false);
  gate.release('Enter');
  assert.equal(gate.press(true), false, 'a repeat');
  gate.release('Enter');
  assert.equal(gate.press(false), true);
  // macOS sends no keyup for a key while Command is down.
  const mac = createDecisionGate(true);
  mac.press(false);
  mac.release('Meta');
  assert.equal(mac.press(false), true);
});

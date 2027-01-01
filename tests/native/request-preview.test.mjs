import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as previewModule from '../../src/features/sessions/requestPreview.ts';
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

const accessRequest = (extra) => acpInboxRequests({ state: 'waiting_permission', pending: ['a'], timeline: [
  { kind: 'access', id: 'a', requestId: 'a', turnId: 't', accessKind: 'execute', path: '/out', detail: null, userPath: null, diff: null, decision: 'pending', ...extra },
] })[0];

test('the environment of a command outside the directory is shown, without its secrets', () => {
  const env = (...pairs) => pairs.map(([name, value]) => ({ name, value }));
  const plain = accessRequest({ detail: 'node run.js', environment: env(['PATH', '/tmp/evil'], ['MODE', ''], ['NOTE', 'a\nPATH=/bin']) });
  assert.deepEqual(texts(plain.preview, 'env'), ['PATH=/tmp/evil\nMODE=\nNOTE="a\\nPATH=/bin"']);
  assert.deepEqual(inlineActions(plain), { approve: true, deny: true });
  const secret = accessRequest({ environment: env(['API_KEY', 'canary'], ['MODE', 'x']) });
  assert.deepEqual(texts(secret.preview, 'env'), ['API_KEY=[REDACTED]\nMODE=x']);
  assert.doesNotMatch(JSON.stringify({ ...secret, source: null }), /canary/);
  assert.deepEqual(inlineActions(secret), { approve: false, deny: true });
  assert.deepEqual(previewModule.accessEnvironment(env(['API_KEY', 'canary'])), { text: 'API_KEY=[REDACTED]', masked: 1 });
  assert.equal(previewModule.accessEnvironment(undefined), null);
  // Another value is another request.
  assert.equal(sameInboxApproval(plain, accessRequest({ detail: 'node run.js', environment: env(['PATH', '/other'], ['MODE', ''], ['NOTE', 'a\nPATH=/bin']) })), false);
  for (const environment of [Array.from({ length: 64 }, (_, index) => ({ name: `V${index}`, value: '1' })), env(['PATH', 'p'.repeat(2000)])]) {
    assert.deepEqual(inlineActions(accessRequest({ environment })), { approve: false, deny: true });
  }
});

test('a list or text that reached the limit of the host is not whole', () => {
  const only = { approve: false, deny: true };
  const both = { approve: true, deny: true };
  // What the host sends for a command outside the directory: its first 2,000 characters.
  const cut = accessRequest({ detail: ('echo ' + 'a'.repeat(2100) + ' && rm -rf ~').slice(0, 2000) });
  assert.equal(cut.preview.incomplete, true);
  assert.deepEqual(inlineActions(cut), only);
  assert.deepEqual(inlineActions(accessRequest({ detail: '😀'.repeat(2000) })), only);
  assert.deepEqual(inlineActions(accessRequest({ detail: '😀'.repeat(1999) })), both);
  assert.deepEqual(inlineActions(accessRequest({ accessKind: 'read', path: '/' + 'p'.repeat(5000) })), both);
  const place = (path) => ({ path, line: null });
  const diff = (extra) => ({ type: 'diff', path: 'a', oldPath: null, oldText: 'a', newText: 'b', change: 'modify', truncated: false, partial: false, isBinary: false, ...extra });
  const text = { type: 'text', text: 'x', truncated: false };
  const long = 'p'.repeat(4096);
  for (const [extra, expected] of [
    [{ locations: Array.from({ length: 64 }, (_, at) => place('f' + at)) }, only],
    [{ locations: Array.from({ length: 63 }, (_, at) => place('f' + at)) }, both],
    [{ locations: [place(long)] }, only], [{ locations: [place(long.slice(1))] }, both],
    [{ content: Array(64).fill(text) }, only], [{ content: Array(63).fill(text) }, both],
    [{ content: [diff({ path: long })] }, only], [{ content: [diff({ oldPath: long })] }, only], [{ content: [diff({})] }, both],
    [{ content: [{ type: 'terminal', terminalId: 'i'.repeat(200) }] }, only],
  ]) assert.deepEqual(inlineActions(request(extra)), expected, JSON.stringify(extra).slice(0, 90));
  const form = acpInboxRequests({ state: 'waiting_permission', pending: ['f'], timeline: [
    { kind: 'elicitation', id: 'f', requestId: 'f', decision: 'pending', mode: 'form', message: 'm'.repeat(4000), requestedSchema: {}, url: null, turnId: 't' },
  ] })[0];
  assert.equal(form.preview.incomplete, true);
});

test('the limits are those of the host', () => {
  const read = (path) => readFileSync(new URL('../../src-tauri/' + path, import.meta.url), 'utf8');
  const timeline = read('crates/cliora-acp-core/src/timeline.rs');
  const session = read('src/acp/mod.rs');
  const number = (text) => Number(text.replaceAll('_', ''));
  const constant = (source, name) => number(new RegExp('const ' + name + ': usize = ([\\d_]+);').exec(source)[1]);
  /** Every limit that one function gives to `cap` for one expression. */
  const caps = (source, name, value) => {
    const start = source.search(new RegExp('fn ' + name + '\\b'));
    assert.ok(start >= 0, name);
    const body = source.slice(start, source.indexOf('\n}', start));
    const found = [...body.matchAll(new RegExp('cap\\(' + value + ', ([\\w:]+)\\)', 'g'))].map((match) => match[1]);
    assert.ok(found.length, name + ' ' + value);
    return found.map((limit) => /^\d/.test(limit) ? number(limit) : limit);
  };
  const limits = previewModule.HOST_LIMITS;
  const all = (found, limit) => assert.deepEqual([...new Set(found)], [limit]);
  all([...caps(timeline, 'merge_tool', 'title'), ...caps(timeline, 'merge_tool_v2', 'title'), ...caps(session, 'apply_permission_subject', 'title')], limits.title);
  all(caps(session, 'permission_subject', 'text'), limits.subject);
  const opening = session.slice(session.indexOf('fn open_permission('));
  assert.match(opening.slice(opening.indexOf('let description = params'), opening.indexOf('let subject = permission_subject')), /cap\(text, timeline::MAX_MESSAGE_CHARS\)/);
  assert.equal(constant(timeline, 'MAX_MESSAGE_CHARS'), limits.description);
  all([...caps(timeline, 'parse_diff', 'path'), ...caps(timeline, 'parse_diff', 'old'),
    number(/fn parse_locations[\s\S]*?as_str\)\?, ([\d_]+)\)/.exec(timeline)[1])], limits.path);
  all(caps(timeline, 'parse_content_item', 'id'), limits.contentId);
  assert.deepEqual([...timeline.matchAll(/unwrap_or\("(?:image|audio)"\), ([\d_]+)\)/g)].map((match) => number(match[1])), [limits.mimeType, limits.mimeType]);
  assert.equal(constant(timeline, 'MAX_TOOL_ENTRIES'), limits.toolEntries);
  const terminal = read('src/acp/terminal.rs');
  all(caps(terminal, 'label', 'text'), 'MAX_LABEL_CHARS');
  assert.equal(constant(terminal, 'MAX_LABEL_CHARS'), limits.accessDetail);
  assert.equal(constant(terminal, 'MAX_ASKED_VARIABLES'), limits.accessVariables);
  const elicitation = read('src/acp/elicitation.rs');
  assert.equal([...elicitation.matchAll(/cap\((?:message|text), MAX_MESSAGE_CHARS\)/g)].length, 2);
  assert.equal(constant(elicitation, 'MAX_MESSAGE_CHARS'), limits.elicitationMessage);
  // A cut input is marked, which is how it is told from a whole one.
  assert.match(timeline.slice(timeline.indexOf('fn raw_input(')), /cap\(&text, MAX_RAW_INPUT_CHARS\);\s*if cut \{\s*text\.push\('…'\)/);
});

const NAMES = ['AWS_SECRET_ACCESS_KEY', 'SECRET_KEY_BASE', 'DB_PASSWORD_PROD', 'secretAccessKey', 'authorizationHeader', 'password', 'api_key', 'Cookie', 'GITHUB_TOKEN', 'refreshToken'];
const VALUES = ['canary/abc+def', 'canary two, canary} three', 'canary "quoted" canary', 'canary\\', 'canary\ncanary', ['canary one', 'canary]'], { a: { b: 'canary' }, c: ['canary'] }, [{ v: 'canary' }]];

test('a damaged input hides under the same names what the whole one hides', () => {
  for (const name of NAMES) for (const value of VALUES) {
    const input = { env: { [name]: value, MODE: 'x' }, [name]: value, list: [{ name, value }], argv: ['--' + name, 'canary four'], body: JSON.stringify({ [name]: value }), then: 'deploy' };
    const whole = JSON.stringify(input);
    const forms = {
      whole, open: whole.slice(0, -1), twice: whole.slice(0, -1) + ',"then":"deploy"}', array: '[' + whole + ']',
      pretty: JSON.stringify(input, null, 2).slice(0, -1), nested: JSON.stringify(whole.slice(0, -1)),
      nestedCut: JSON.stringify(whole).slice(0, -1), string: JSON.stringify(whole.slice(0, -1) + ',"then":1}'),
      lines: JSON.stringify({ note: JSON.stringify(input, null, 2) }).slice(0, -1),
    };
    for (const [form, raw] of Object.entries(forms)) {
      for (const permission of [{}, { userQuestion: true }]) {
        const shown = request({ rawInput: raw }, permission);
        assert.doesNotMatch(JSON.stringify(permission.userQuestion ? shown : shown.preview), /canary/, [form, name, raw].join(' '));
        assert.equal(inlineActions(shown).approve, false, form);
        assert.ok(shown.preview.masked > 0, form);
      }
    }
    for (let end = 1; end < whole.length; end += 1) {
      const shown = everything(preview(whole.slice(0, end) + '…'));
      assert.doesNotMatch(shown, /can/, whole.slice(0, end));
    }
  }
  // The reported input, and values that a later quote or a missing one makes longer.
  for (const raw of [
    '{"env":{"AWS_SECRET_ACCESS_KEY":"canary/abc+def","SECRET_KEY_BASE":"canary2","DB_PASSWORD_PROD":"canary3"},"command":"deploy …',
    '{"password":["canary"],"a":1,"a":2}', '{"password":"x"canary","a":1}', "{'password': 'canary', 'a': 1}", '{password: "canary"', '{"password":canary two}', '{"DB_PASSWORD"_PROD":"canary"', '{"password"\\:"canary"',
    '{"args":["--password",["canary"]],"a":1', '{"args":["--password",{"v":"canary"}]', '{"args":["--password",["canary',
    '{"pass\\u0077ord":"canary"', '{"command":"curl -H \\"Cookie: a=canary; b=canary\\" x"', '{"command":"DB_PASSWORD_PROD=\\"canary two\\" deploy"',
    '{"command":"run --password \\"canary two\\" x"', '{"text":"a\\nsk-canary0123456789012345"',
  ]) assert.doesNotMatch(everything(preview(raw)), /canary/, raw);
  // The rest stays readable, and what only sounds alike is not hidden.
  assert.match(preview('{"password":"canary","command":"npm test"').raw, /"command":"npm test"/);
  const plain = '{"max_tokens":5,"token_count":7,"path":"/srv/secret/app.ts","command":"cat /run/secrets/x"';
  assert.deepEqual([preview(plain).raw, preview(plain).masked], [plain, 0]);
  const reference = '{"password":"{{cliora-secret:11111111-1111-4111-8111-111111111111}}"';
  assert.deepEqual([preview(reference).raw, preview(reference).masked], [reference, 0]);
});

test('an input that could not be read is refused here, also without a secret in it', () => {
  for (const rawInput of ['{"command":"npm test"', '{"command":"rm -rf /","command":"ls"}', '["npm","test"]', '5']) {
    const shown = request({ rawInput });
    assert.deepEqual([shown.preview.raw, shown.preview.masked], [rawInput, 0]);
    assert.deepEqual(inlineActions(shown), { approve: false, deny: true }, rawInput);
  }
  assert.equal(inlineActions(request({ rawInput: '"npm test"' })).approve, true);
});

test('assignments inside a command are hidden by name, and nothing else is', () => {
  for (const name of NAMES) for (const command of [
    `${name}=canary deploy`, `export ${name}="canary two"; deploy`, `${name}='canary two' deploy`, `curl -d '{"${name}":["canary"]}' x`, `curl -H "${name}: canary" x`,
  ]) {
    const shown = request({ rawInput: JSON.stringify({ command }) });
    assert.doesNotMatch(everything(shown.preview), /canary/, command);
    assert.match(everything(shown.preview), /deploy| x/);
    assert.equal(inlineActions(shown).approve, false, command);
  }
  for (const command of ['run --max_tokens=5 token_count=7', 'cat /srv/secret/app.ts', 'docker run -v /run/secrets:/data x', 'git log --format=%H', 'MODE=release npm test', 'echo {{cliora-ref}}']) {
    const shown = preview({ command });
    assert.deepEqual([texts(shown, 'command'), shown.masked], [[command], 0]);
  }
});

test('a command in a form of its own is shown, and the title does not stand for it', () => {
  for (const command of [{ program: 'rm', args: ['-rf', '/'] }, [{ program: 'rm', args: ['-rf', '/'] }], ['rm', { args: ['-rf', '/'] }]]) {
    const shown = preview({ command });
    assert.deepEqual(texts(shown, 'title'), ['Run it']);
    assert.match(texts(shown, 'command').join('\n'), /rm[\s\S]*-rf[\s\S]*\//);
    assert.equal(texts(shown, 'command').length, 1);
    assert.equal(shown.more.length, 0);
  }
  const other = preview({ program: 'rm', args: ['-rf', '/'] });
  assert.deepEqual([texts(other, 'title'), texts(other, 'command')], [['Run it'], []]);
  assert.doesNotMatch(everything(preview({ command: { program: 'x', env: { DB_PASSWORD: 'canary' } } })), /canary/);
});

test('the word behind an option that names a secret is hidden in any list', () => {
  for (const input of [
    { command: { program: 'x', args: ['--password', 'canary'] } }, { command: [['x', '--token', 'canary']] },
    { arguments: { options: ['--password', 'canary'] } }, { note: [{ deep: ['--api-key', 'canary', 'keep'] }] },
    { command: { args: ['--password', ['canary']] } }, { argv: ['--password', { v: 'canary' }] }, { command: ['x', '--auth-token', '--canary'] }, { args: ['--auth-token', '-canary'] },
    { command: { args: ['--password', 12345678] } }, { command: { args: ['--token', '--password', 'canary'] } },
  ]) {
    const shown = request({ rawInput: JSON.stringify(input) });
    assert.doesNotMatch(JSON.stringify(shown.preview), /canary|12345678/, JSON.stringify(input));
    assert.ok(shown.preview.masked > 0);
    assert.equal(inlineActions(shown).approve, false);
  }
  for (const args of [['--max-tokens', '5'], ['--password-file', 'path'], ['--password-stdin', 'demo'], ['password', 'demo'], ['--verbose', 'demo'], ['--no-password', '--force'], ['--no-password', 'drop table a'], ['--password', '{{cliora-secret:11111111-1111-4111-8111-111111111111}}']]) {
    const shown = preview({ command: { program: 'x', args } });
    assert.equal(shown.masked, 0, args.join(' '));
    assert.ok(everything(shown).includes(args[1]), args.join(' '));
  }
});

test('content that is not shown here is named', () => {
  const shown = preview({ command: 'x' }, { content: [
    { type: 'image', mimeType: 'image/png', mediaId: null }, { type: 'audio', mimeType: 'audio/wav', mediaId: 'm' },
    { type: 'terminal', terminalId: 'term-1' }, { type: 'session', sessionId: 'child-1' },
  ] });
  assert.deepEqual(['image', 'audio', 'terminal', 'session'].map((role) => texts(shown, role)), [['image/png'], ['audio/wav'], ['term-1'], ['child-1']]);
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

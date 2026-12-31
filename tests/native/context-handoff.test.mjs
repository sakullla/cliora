import assert from 'node:assert/strict';
import test from 'node:test';
import {
  contextExcerpt, contextTail, redactContextText, safeTruncatePreservingSecrets, terminalHandoffExcerpt, truncateUtf8Text,
} from '../../src/lib/contextText.ts';
import { buildAcpConversationSummary, buildBranchDraftFromMessage } from '../../src/features/sessions/acp/acpSummary.ts';
import { formatAcpMarkdown, sanitizeExportToolInput } from '../../src/features/sessions/acp/acpExport.ts';

const reference = '{{cliora-secret:11111111-1111-4111-8111-111111111111}}';
const message = (role, turnId, text) => ({ kind: 'message', role, id: role + turnId, turnId, text });
const credentials = [
  'API_KEY=hidden-canary', 'api_key: "hidden-canary text"', '{"access_token":"hidden-canary"}',
  'Authorization: Basic hidden-canary', 'Bearer hidden-canary', 'cookie: key=hidden-canary; two=hidden-canary',
  'https://user:hidden-canary@example.test/file', 'run --token hidden-canary',
  '密码：hidden-canary，路径 /src/app.ts', '连接口令是"hidden-canary here"', '短密钥=hidden-canary',
  '-----BEGIN OPENSSH PRIVATE KEY-----\nhidden-canary\n-----END OPENSSH PRIVATE KEY-----',
].join('\n');

test('credential-shaped content stays out of transferable context, including message text and terminal metadata', () => {
  const raw = credentials + '\nA ' + reference + ' kept\nTOKEN=' + reference;
  const clean = redactContextText(raw);
  assert.ok(!clean.includes('hidden-canary'), clean);
  assert.equal(clean.split(reference).length, 3);
  const snapshot = { id: 's', timeline: [message('user', '1', raw), message('agent', '1', raw)] };
  for (const text of [
    buildAcpConversationSummary(snapshot),
    formatAcpMarkdown(snapshot, { toolName: 'Example', includeTools: true, includeThinking: false }),
    sanitizeExportToolInput(raw),
  ]) {
    assert.ok(text.includes(reference), text);
    assert.ok(!text.includes('hidden-canary'), text);
  }
  const terminal = terminalHandoffExcerpt('old\n'.repeat(70) + 'x'.repeat(6000)
    + '\x1b]52;c;hidden-canary\x07\x1bPpayload-hidden-canary\x1b\\\n\x1b[32mprogress\rpassed\x1b[0m'
    + '\nAPI_KEY=hidden-canary\nLatest outcome 🧪\x1b]0;hidden-canary');
  assert.ok(terminal.length <= 3500);
  assert.ok(terminal.startsWith('…'));
  assert.ok(terminal.includes('passed'));
  assert.ok(terminal.endsWith('Latest outcome 🧪'));
  assert.doesNotMatch(terminal, /old|hidden-canary|progress|\x1b/);
});

test('a longer variable name hides its value, and names that only sound alike do not', () => {
  for (const name of ['AWS_SECRET_ACCESS_KEY', 'SECRET_KEY_BASE', 'DB_PASSWORD_PROD', 'secretAccessKey', 'authorizationHeader']) {
    for (const text of [name + '=hidden-canary', name + ': "hidden-canary two"', '{"' + name + '":"hidden-canary"}']) {
      const clean = redactContextText(text);
      assert.doesNotMatch(clean, /canary/, text);
      assert.equal(redactContextText(clean), clean);
    }
    assert.equal(redactContextText(name + '=' + reference), name + '=' + reference);
  }
  for (const text of ['max_tokens=5 token_count: 7', 'open /srv/secret/app.ts', 'PASSWORD_MIN_LENGTH=8', 'SECRET_FILE=/run/x', 'secretary: Ann', 'password-reset: done']) {
    assert.equal(redactContextText(text), text);
  }
});

test('both ends of a bounded handoff keep unicode and secret references whole', () => {
  const text = '🌍'.repeat(22) + reference + '🍥'.repeat(7) + reference + 'test';
  for (let n = 0; n <= text.length; n++) {
    for (const value of [contextTail(text, n), contextExcerpt(text, n), safeTruncatePreservingSecrets(text, n)]) {
      assert.ok(value.length <= n, n);
      assert.ok(value.isWellFormed(), n);
      assert.doesNotMatch(value.split(reference).join(''), /[{}]|\d|cliora-secret/);
    }
  }
});

test('UTF-8 budgets preserve valid prefix and tail boundaries including multi-byte text and references', () => {
  const raw = '🌍中文' + reference + '\ufeff🍥' + reference + 'test';
  for (let n = 0; n <= Buffer.byteLength(raw); n++) {
    for (const keepTail of [false, true]) {
      const { content, byteLength, truncated } = truncateUtf8Text(raw, n, keepTail);
      assert.ok(content.isWellFormed());
      assert.ok(keepTail ? raw.endsWith(content) : raw.startsWith(content));
      assert.equal(byteLength, Buffer.byteLength(content));
      assert.ok(byteLength <= n);
      assert.equal(truncated, content !== raw);
      assert.doesNotMatch(content.split(reference).join(''), /[{}]|\d|cliora-secret/);
    }
  }
});

test('short summaries keep the goal, newest question, last conclusion and file even with 10,000 old turns', () => {
  const timeline = [message('user', '0', 'Initial acceptance goal')];
  let oldReads = 0;
  for (let i = 1; i <= 10000; i++) {
    const old = message('user', String(i), '');
    Object.defineProperty(old, 'text', { get() { oldReads++; return 'irrelevant'.repeat(400); } });
    timeline.push(old);
  }
  timeline.push(
    message('user', 'final', 'Verify the latest outcome'),
    message('agent', 'final', 'Analysis '.repeat(500) + 'Final answer and next step'),
    { kind: 'tool', id: 'write', callId: 'write', title: 'Update', toolKind: 'edit', locations: [{ path: '/repo/main.ts' }], content: [], status: 'completed' },
    { kind: 'turn', turnId: 'final', reason: 'limit', id: 'stop' },
  );
  const snapshot = { directory: '/repo', timeline };
  const summary = buildAcpConversationSummary(snapshot, { maxChars: 1500 });
  assert.ok(summary.length <= 1500);
  for (const expected of ['Initial acceptance goal', 'Verify the latest outcome', 'Final answer and next step', 'limit', 'main.ts']) {
    assert.ok(summary.includes(expected), summary);
  }
  assert.ok(oldReads <= 10, 'Avoid touching bodies of dropped messages: ' + oldReads);
  assert.equal(summary.split('Initial acceptance goal').length, 2);
  assert.ok(!buildAcpConversationSummary(snapshot, { upToTurnId: 'gone' }).includes('Final answer'));
  const draft = buildBranchDraftFromMessage(snapshot, 'userfinal', { maxChars: 720 });
  assert.ok(draft.found && draft.hasPriorContext && draft.draft.length <= 720);
  assert.doesNotMatch(draft.contextSummary, /Final answer|Verify the latest|main.ts/);
  assert.ok(draft.draft.endsWith('Verify the latest outcome'));
});

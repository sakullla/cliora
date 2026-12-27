import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as mcp from '../../src/lib/mcp.ts';

test("MCP form parses and serializes stdio/http/sse definitions cleanly", () => {
  // paste import accepts mcpServers, servers, name maps, snippets and bare servers
  (() => {
  const wrapped = mcp.parseMcpServerJson(JSON.stringify({ mcpServers: { fs: { command: 'npx', args: ['-y', 'pkg'] }, other: { url: 'https://x.test/mcp' } } }));
  assert.equal(wrapped.name, 'fs');
  assert.equal(wrapped.total, 2);
  assert.deepEqual(wrapped.args, ['-y', 'pkg']);

  const vscode = mcp.parseMcpServerJson(JSON.stringify({ servers: { remote: { type: 'http', url: 'https://x.test/mcp', headers: { Authorization: 'Bearer ${T}' } } } }));
  assert.equal(vscode.transport, 'http');
  assert.equal(vscode.name, 'remote');
  assert.deepEqual(vscode.headers, { Authorization: 'Bearer ${T}' });

  const map = mcp.parseMcpServerJson(JSON.stringify({ devtools: { command: 'npx', args: ['chrome-devtools-mcp@latest'] } }));
  assert.equal(map.name, 'devtools');
  assert.equal(map.total, 1);

  const snippet = mcp.parseMcpServerJson('"filesystem": { "command": "npx", "env": { "ROOT": "/tmp", "PORT": 3000 } },');
  assert.equal(snippet.name, 'filesystem');
  assert.deepEqual(snippet.env, { ROOT: '/tmp' });
  assert.deepEqual(snippet.invalid, ['envInvalid']);

  const stdioBare = mcp.parseMcpServerJson(JSON.stringify({ command: 'npx', args: ['-y', 'pkg'], env: { ROOT: '/tmp' } }));
  assert.equal(stdioBare.name, '');
  assert.equal(stdioBare.command, 'npx');
  assert.deepEqual(stdioBare.args, ['-y', 'pkg']);

  const bare = mcp.parseMcpServerJson(JSON.stringify({ url: 'https://x.test/sse', type: 'sse' }));
  assert.equal(bare.name, '');
  assert.equal(bare.transport, 'sse');

  assert.equal(mcp.parseMcpServerJson('not json'), null);
  assert.equal(mcp.parseMcpServerJson(JSON.stringify({ mcpServers: { broken: { args: [] } } })), null);
  assert.equal(mcp.parseMcpServerJson('[]'), null);
  })();

  // collection paste keeps every server, including entries needing field validation
  (() => {
  const parsed = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: {
    first: { command: 'npx', args: ['first'] },
    second: { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer token' } },
    broken: { args: [] },
  } }));
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed.map(item => item.name), ['first', 'second', 'broken']);
  assert.equal(parsed[1].transport, 'http');
  assert.equal(mcp.mcpDraftIssues(parsed[2]).command, 'commandEmpty');
  assert.deepEqual(mcp.parseMcpServerCollection('not json'), []);
  })();

  // a config pasted with typographic quotes and dashed flags still imports
  (() => {
  const pasted = `{
”type“: ”stdio“,
”command“: ”npx“,
”args“: [
”—registry=https://registry.example.test/“,
”-y“,
”@example/server“,
”–stdio“
],
”env“: {
”DB_HOST“: ”db.example.test“,
”DB_PASSWORD“: ”fixture-secret“
}
}`;
  const [server] = mcp.parseMcpServerCollection(pasted);
  assert.equal(server.command, 'npx');
  assert.deepEqual(server.args, ['--registry=https://registry.example.test/', '-y', '@example/server', '--stdio']);
  assert.deepEqual(server.env, { DB_HOST: 'db.example.test', DB_PASSWORD: 'fixture-secret' });
  // Valid JSON is never rewritten: a literal em dash inside a real string stays as typed.
  const [literal] = mcp.parseMcpServerCollection(JSON.stringify({ command: 'npx', args: ['—note'] }));
  assert.deepEqual(literal.args, ['—note']);
  })();

  // collection paste diagnoses invalid entries instead of silently dropping data
  (() => {
  const parsed = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: {
    scalar: 'not-a-server',
    badArgs: { command: 'npx', args: ['-y', 42, null] },
    badEnv: { command: 'npx', env: { VALID: 'yes', INVALID: null } },
    badHeaders: { url: 'https://example.test/mcp', headers: ['Authorization'] },
  } }));
  assert.equal(parsed.length, 4);
  assert.deepEqual(parsed.map(item => item.name), ['scalar', 'badArgs', 'badEnv', 'badHeaders']);
  assert.deepEqual(parsed[0].invalid, ['serverInvalid']);
  assert.deepEqual(parsed[1].invalid, ['argsInvalid']);
  assert.deepEqual(parsed[1].args, ['-y']);
  assert.deepEqual(parsed[2].invalid, ['envInvalid']);
  assert.deepEqual(parsed[2].env, { VALID: 'yes' });
  assert.deepEqual(parsed[3].invalid, ['headersInvalid']);
  assert.equal(mcp.parseMcpServerJson(JSON.stringify({ command: 'npx', args: [false] })).invalid.includes('argsInvalid'), true);
  })();

  // collection paste rejects every non-string env and header value without coercion
  (() => {
  const parsed = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: {
    local: { command: 'npx', env: { VALID: 'yes', NUMBER: 3000, BOOLEAN: false, NULL: null, ARRAY: ['x'], OBJECT: { value: 'x' } } },
    remote: { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer token', NUMBER: 2, BOOLEAN: true, NULL: null, ARRAY: ['x'], OBJECT: { value: 'x' } } },
  } }));
  assert.deepEqual(parsed[0].env, { VALID: 'yes' });
  assert.deepEqual(parsed[0].invalid, ['envInvalid']);
  assert.deepEqual(parsed[1].headers, { Authorization: 'Bearer token' });
  assert.deepEqual(parsed[1].invalid, ['headersInvalid']);
  })();

  // bare maps preserve every entry name and diagnostic without a bare-server feature
  (() => {
  const allInvalid = mcp.parseMcpServerCollection(JSON.stringify({ text: 'not-a-server', number: 42, nil: null, bool: false }));
  assert.equal(allInvalid.length, 4);
  assert.deepEqual(allInvalid.map(item => item.name), ['text', 'number', 'nil', 'bool']);
  assert.deepEqual(allInvalid.map(item => item.total), [4, 4, 4, 4]);
  assert.ok(allInvalid.every(item => item.invalid.includes('serverInvalid')));

  const mixed = mcp.parseMcpServerCollection(JSON.stringify({ valid: { command: 'npx' }, broken: 'not-a-server', count: 3 }));
  assert.equal(mixed.length, 3);
  assert.deepEqual(mixed.map(item => item.name), ['valid', 'broken', 'count']);
  assert.deepEqual(mixed[0].invalid, []);
  assert.deepEqual(mixed[1].invalid, ['serverInvalid']);
  assert.deepEqual(mixed[2].invalid, ['serverInvalid']);
  })();

  // server-like fields do not turn maps with unsupported keys into bare servers
  (() => {
  const nonObjects = mcp.parseMcpServerCollection(JSON.stringify({ command: 'not-a-server', other: 42 }));
  assert.equal(nonObjects.length, 2);
  assert.deepEqual(nonObjects.map(item => item.name), ['command', 'other']);
  assert.deepEqual(nonObjects.map(item => item.total), [2, 2]);
  assert.ok(nonObjects.every(item => item.invalid.includes('serverInvalid')));

  const mixed = mcp.parseMcpServerCollection(JSON.stringify({ valid: { command: 'npx' }, url: 'not-a-server' }));
  assert.equal(mixed.length, 2);
  assert.deepEqual(mixed.map(item => item.name), ['valid', 'url']);
  assert.deepEqual(mixed[0].invalid, []);
  assert.equal(mixed[0].command, 'npx');
  assert.deepEqual(mixed[1].invalid, ['serverInvalid']);
  })();

  // draft issues mirror the backend validation
  (() => {
  const base = { name: 'filesystem', transport: 'stdio', command: 'npx', url: '' };
  assert.deepEqual(mcp.mcpDraftIssues(base), {});
  assert.equal(mcp.mcpDraftIssues({ ...base, name: '' }).name, 'nameEmpty');
  assert.equal(mcp.mcpDraftIssues({ ...base, name: 'has space' }).name, 'nameInvalid');
  assert.equal(mcp.mcpDraftIssues({ ...base, name: '中文' }).name, 'nameInvalid');
  assert.equal(mcp.mcpDraftIssues({ ...base, name: 'a'.repeat(81) }).name, 'nameInvalid');
  assert.equal(mcp.mcpDraftIssues({ ...base, name: 'a'.repeat(80) }).name, undefined);
  assert.equal(mcp.mcpDraftIssues({ ...base, command: '  ' }).command, 'commandEmpty');
  assert.equal(mcp.mcpDraftIssues({ ...base, transport: 'http' }).url, 'urlEmpty');
  assert.equal(mcp.mcpDraftIssues({ ...base, transport: 'http', url: 'ftp://x.test' }).url, 'urlInvalid');
  assert.equal(mcp.mcpDraftIssues({ ...base, transport: 'http', url: 'example.com/mcp' }).url, 'urlInvalid');
  assert.deepEqual(mcp.mcpDraftIssues({ ...base, transport: 'http', command: '', url: 'http://127.0.0.1:3845/mcp' }), {});
  })();

  // command preview quotes arguments with spaces and drops empty rows
  (() => {
  assert.equal(mcp.mcpCommandLine('npx', ['-y', '', 'C:/Program Files/app']), 'npx -y "C:/Program Files/app"');
  assert.equal(mcp.mcpCommandLine('', []), '');
  assert.equal(mcp.mcpSummary({ transport: 'http', command: 'ignored', args: [], url: ' https://x.test/mcp ' }), 'https://x.test/mcp');
  })();

  // secret masking only applies to literal values under sensitive keys
  (() => {
  assert.equal(mcp.isSensitiveKey('GITHUB_TOKEN'), true);
  assert.equal(mcp.isSensitiveKey('Authorization'), true);
  assert.equal(mcp.isSensitiveKey('ROOT'), false);
  assert.equal(mcp.isValueReference('${GITHUB_TOKEN}'), true);
  assert.equal(mcp.isValueReference('Bearer ${API_TOKEN}'), true);
  assert.equal(mcp.isValueReference('$API_TOKEN'), true);
  assert.equal(mcp.isValueReference('ghp_literal'), false);
  })();

  // cc-switch copies, records, config.json and ccswitch:// links import every server
  (() => {
  // "Copy as JSON" in cc-switch: an mcpServers block whose specs may carry type and cwd.
  const copied = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: {
    fetch: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'], env: {} },
    docs: { type: 'sse', url: 'https://docs.test/sse', headers: { Authorization: 'Bearer t' } },
    local: { type: 'stdio', command: 'node', args: ['server.js'], cwd: 'C:/work/mcp' },
    blankCwd: { type: 'stdio', command: 'npx', cwd: '' },
  } }));
  assert.deepEqual(copied.map(item => [item.name, item.transport, item.cwd, item.invalid]), [
    ['fetch', 'stdio', '', []], ['docs', 'sse', '', []], ['local', 'stdio', 'C:/work/mcp', []], ['blankCwd', 'stdio', '', []],
  ]);

  // Its stored records: the spec sits under `server`, the record key is the server name.
  const record = (id, server) => ({ id, name: `${id} display`, server, apps: { claude: true, codex: false }, description: 'from cc-switch', tags: [] });
  const map = mcp.parseMcpServerCollection(JSON.stringify({ fetch: record('fetch', { command: 'uvx', args: ['mcp-server-fetch'] }), remote: record('remote', { type: 'http', url: 'https://x.test/mcp' }) }));
  assert.deepEqual(map.map(item => [item.name, item.transport, item.command || item.url, item.invalid]), [['fetch', 'stdio', 'uvx', []], ['remote', 'http', 'https://x.test/mcp', []]]);
  const single = mcp.parseMcpServerCollection(JSON.stringify(record('memory', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] })));
  assert.equal(single.length, 1);
  assert.equal(single[0].name, 'memory');
  assert.deepEqual(single[0].args, ['-y', '@modelcontextprotocol/server-memory']);
  const config = mcp.parseMcpServerCollection(JSON.stringify({ version: 2, providers: {}, mcp: { servers: { time: record('time', { command: 'uvx', args: ['mcp-server-time'] }) } } }));
  assert.deepEqual(config.map(item => [item.name, item.command]), [['time', 'uvx']]);
  const broken = mcp.parseMcpServerCollection(JSON.stringify({ servers: { bad: { id: 'bad', server: { command: 'npx', args: [1] }, apps: {} } } }));
  assert.deepEqual(broken[0].invalid, ['argsInvalid']);

  // Deep links carry base64 mcpServers JSON, including an unescaped '+' and non-ASCII text.
  const body = JSON.stringify({ mcpServers: { 'mcp-fetch': { command: 'uvx', args: ['mcp-server-fetch', '说明'] } } });
  const base64 = Buffer.from(body, 'utf8').toString('base64');
  const link = `ccswitch://v1/import?resource=mcp&apps=claude,codex&config=${encodeURIComponent(base64)}`;
  const linked = mcp.parseMcpServerCollection(link);
  assert.deepEqual(linked.map(item => [item.name, item.command, item.args]), [['mcp-fetch', 'uvx', ['mcp-server-fetch', '说明']]]);
  assert.equal(mcp.parseMcpServerCollection(`ccswitch://v1/import?resource=mcp&config=${base64}`)[0].name, 'mcp-fetch');
  assert.deepEqual(mcp.parseMcpServerCollection(`ccswitch://v1/import?resource=provider&app=claude&name=x&config=${base64}`), []);
  assert.deepEqual(mcp.parseMcpServerCollection('ccswitch://v1/import?resource=mcp&config=%%%'), []);
  })();

  // stdio cwd is kept as a real field and clears when blank
  (() => {
  const [local] = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: { local: { command: 'node', args: ['server.js'], cwd: '  C:/work/mcp  ' } } }));
  assert.equal(local.cwd, 'C:/work/mcp');
  assert.deepEqual(local.invalid, []);
  const [blank] = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: { blank: { command: 'node', cwd: '   ' } } }));
  assert.equal(blank.cwd, '');
  assert.deepEqual(blank.invalid, []);

  const draft = mcp.applyParsedServer(mcp.blankMcpDraft(), local).draft;
  assert.equal(draft.cwd, 'C:/work/mcp');
  assert.equal(mcp.mcpDraftOf({ ...draft, id: 'x', version: 3 }).cwd, 'C:/work/mcp');
  assert.equal(mcp.blankMcpDraft().cwd, '');
  // Older definitions saved before cwd existed read back as unspecified.
  assert.equal(mcp.mcpDraftOf({ id: 'old', name: 'old', transport: 'stdio', command: 'npx', args: [], url: '', env: {}, headers: {}, inLibrary: true, version: 1 }).cwd, '');
  // A remote draft has no working directory; the saved value drops it.
  assert.equal(mcp.mcpCwdOf({ transport: 'http', cwd: '/tmp' }), '');
  assert.equal(mcp.mcpCwdOf({ transport: 'stdio', cwd: ' /tmp ' }), '/tmp');
  })();
});

test("MCP form validates fields, env/header pairs, and transport edge cases", () => {
  // cwd that cannot be stored stays a diagnostic instead of being dropped
  (() => {
  const parsed = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: {
    number: { command: 'node', cwd: 7 },
    remote: { url: 'https://x.test/mcp', cwd: '/tmp' },
  } }));
  assert.deepEqual(parsed.map(item => item.invalid), [['cwdInvalid'], ['cwdInvalid']]);
  assert.equal(parsed[0].command, 'node');
  assert.equal(parsed[1].url, 'https://x.test/mcp');
  })();

  // Streamable HTTP and legacy SSE stay distinct through parsing, drafts and summaries
  (() => {
  const parsed = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: {
    typeHttp: { type: 'http', url: 'https://x.test/mcp' },
    streamable: { type: 'streamable-http', url: 'https://x.test/mcp' },
    camel: { transport: 'streamableHttp', url: 'https://x.test/mcp' },
    sseType: { type: 'sse', url: 'https://x.test/sse' },
    sseTransport: { transport: 'SSE', serverUrl: 'https://x.test/sse' },
    urlOnly: { url: 'https://x.test/mcp' },
  } }));
  assert.deepEqual(parsed.map(item => item.transport), ['http', 'http', 'http', 'sse', 'sse', 'http']);
  assert.ok(parsed.every(item => item.invalid.length === 0));
  assert.equal(parsed[4].url, 'https://x.test/sse');
  assert.equal(mcp.isRemoteMcp('sse'), true);
  assert.equal(mcp.isRemoteMcp('http'), true);
  assert.equal(mcp.isRemoteMcp('stdio'), false);
  assert.deepEqual(['stdio', 'http', 'sse'].map(mcp.mcpTransportBadge), ['stdio', 'HTTP', 'SSE']);
  assert.equal(mcp.mcpSummary({ transport: 'sse', command: 'ignored', args: [], url: ' https://x.test/sse ' }), 'https://x.test/sse');
  const base = { name: 'docs', command: '', url: '' };
  assert.equal(mcp.mcpDraftIssues({ ...base, transport: 'sse' }).url, 'urlEmpty');
  assert.equal(mcp.mcpDraftIssues({ ...base, transport: 'sse', url: 'ftp://x.test' }).url, 'urlInvalid');
  assert.deepEqual(mcp.mcpDraftIssues({ ...base, transport: 'sse', url: 'https://x.test/sse' }), {});
  assert.equal(mcp.parseMcpServerJson(JSON.stringify({ type: 'sse', url: 'https://x.test/sse' })).transport, 'sse');
  assert.equal(mcp.parseMcpServerJson(JSON.stringify({ type: 'sse', command: 'npx' })), null);
  })();

  // unknown transports and unrepresentable fields are diagnosed with their names
  (() => {
  const parsed = mcp.parseMcpServerCollection(JSON.stringify({ mcpServers: {
    websocket: { type: 'websocket', url: 'wss://x.test/mcp' },
    typed: { type: 5, command: 'npx' },
    extra: { command: 'npx', timeout: 30, autoApprove: ['read'] },
    constructor: { command: 'npx', type: 'constructor' },
    fine: { command: 'npx', type: 'stdio' },
  } }));
  assert.deepEqual(parsed.map(item => item.invalid), [['transportUnknown'], ['transportUnknown'], ['fieldUnknown'], ['transportUnknown'], []]);
  assert.equal(parsed[0].unknownTransport, 'websocket');
  assert.deepEqual(parsed[2].unknownFields, ['timeout', 'autoApprove']);
  assert.equal(parsed[2].command, 'npx');
  // The unknown spelling is never guessed into a protocol.
  assert.equal(parsed[0].transport, 'http');
  const keys = [];
  const texts = mcp.mcpParseIssueTexts((key, options) => { keys.push([key, options]); return key; }, parsed[2]);
  assert.deepEqual(texts, ['tools.mcp.parseIssue.fieldUnknown']);
  assert.deepEqual(keys[0][1].fields, 'timeout, autoApprove');
  })();

  // cc-switch records without a name keep every field and wait for a default name
  (() => {
  const record = { server: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'], cwd: '/srv/fetch', env: { REGION: 'eu' } }, apps: { claude: true } };
  const [single] = mcp.parseMcpServerCollection(JSON.stringify(record));
  assert.equal(single.name, '');
  assert.deepEqual([single.command, single.args, single.cwd, single.env, single.invalid], ['uvx', ['mcp-server-fetch'], '/srv/fetch', { REGION: 'eu' }, []]);

  const link = `ccswitch://v1/import?resource=mcp&config=${encodeURIComponent(Buffer.from(JSON.stringify({ mcpServers: { '': { command: 'npx', args: ['pkg'] } } })).toString('base64'))}`;
  const [linked] = mcp.parseMcpServerCollection(link);
  assert.equal(linked.name, '');
  assert.equal(linked.command, 'npx');

  // Invalid siblings still surface even though the name is missing.
  const [broken] = mcp.parseMcpServerCollection(JSON.stringify({ server: { command: 'npx', args: [1], env: { N: 2 } }, apps: {} }));
  assert.equal(broken.name, '');
  assert.deepEqual(broken.invalid, ['argsInvalid', 'envInvalid']);
  })();

  // default names are valid, ascii, and avoid every taken name
  (() => {
  assert.equal(mcp.mcpDefaultName([]), 'mcp-server');
  assert.equal(mcp.mcpDefaultName(['mcp-server']), 'mcp-server-2');
  assert.equal(mcp.mcpDefaultName(new Set(['mcp-server', 'mcp-server-2', 'mcp-server-4'])), 'mcp-server-3');
  const taken = [];
  for (let index = 0; index < 5; index += 1) taken.push(mcp.mcpDefaultName(taken));
  assert.deepEqual(taken, ['mcp-server', 'mcp-server-2', 'mcp-server-3', 'mcp-server-4', 'mcp-server-5']);
  assert.ok(taken.every(name => mcp.MCP_NAME_PATTERN.test(name)));
  assert.deepEqual(mcp.mcpDraftIssues({ name: mcp.mcpDefaultName([]), transport: 'stdio', command: 'npx', url: '' }), {});
  })();

  // text shown for a server masks credentials in arguments and addresses, one argument for one
  (() => {
  const mask = mcp.MASKED_VALUE;
  const cases = [
    [['--api-key=synthetic-1'], [`--api-key=${mask}`]],
    [['--api-key', 'synthetic-1', '--verbose'], ['--api-key', mask, '--verbose']],
    [['--accessToken', '-synthetic-2'], ['--accessToken', mask]],
    [['-e', 'GITHUB_TOKEN=synthetic-3', 'image'], ['-e', `GITHUB_TOKEN=${mask}`, 'image']],
    [['--password=two words "quoted"'], [`--password=${mask}`]],
    [['--header', 'Authorization: Bearer synthetic-4'], ['--header', `Authorization: ${mask}`]],
    [['--header=X-Api-Key:synthetic-5'], [`--header=X-Api-Key:${mask}`]],
    [['--url=https://user:synthetic-6@x.test/mcp?token=synthetic-7&team=a'], [`--url=https://${mask}@x.test/mcp?token=${mask}&team=a`]],
    [['-c', "curl -H 'Authorization: Bearer synthetic-8' --secret synthetic-9 https://x.test/?api_key=synthetic-10"], ['-c', `curl -H 'Authorization: ${mask}' --secret ${mask} https://x.test/?api_key=${mask}`]],
    [['{"apiKey":"synthetic-11","port":3000}'], [`{"apiKey":"${mask}","port":3000}`]],
  ];
  for (const [args, shown] of cases) {
    const before = [...args];
    assert.deepEqual(mcp.maskMcpArgs(args), shown);
    assert.deepEqual(args, before, 'the arguments themselves are never changed');
    assert.doesNotMatch(mcp.mcpSummary({ transport: 'stdio', command: 'npx', args, url: null }), /synthetic/);
  }
  assert.equal(mcp.maskMcpUrl('https://x.test/mcp?api%5Fkey=synthetic#access_token=synthetic'), `https://x.test/mcp?api%5Fkey=${mask}#access_token=${mask}`);
  assert.equal(mcp.maskMcpUrl('https://x.test/go?next=https%3A%2F%2Fy.test%2F%3Ftoken%3Dsynthetic'), `https://x.test/go?next=${mask}`);
  assert.equal(mcp.maskMcpUrl('https://synthetic@x.test/mcp'), `https://${mask}@x.test/mcp`);
  assert.doesNotMatch(mcp.mcpSummary({ transport: 'stdio', command: 'npx -y pkg --token synthetic', args: [], url: null }), /synthetic/);
  })();

  // credentials without a plain name beside them are masked as well
  (() => {
  const mask = mcp.MASKED_VALUE;
  const cases = [
    [['-H', 'Cookie: session=synthetic-1; theme=synthetic-2'], ['-H', `Cookie: ${mask}`]],
    [['-c', "curl -H 'Cookie: a=synthetic-1; b=synthetic-2' -u demo:synthetic-3 https://x.test"], ['-c', `curl -H 'Cookie: ${mask}' -u demo:${mask} https://x.test`]],
    [['-u', 'demo:synthetic-1'], ['-u', `demo:${mask}`]],
    [['--user', 'demo:synthetic-1'], ['--user', `demo:${mask}`]],
    [['--user=demo:synthetic-1'], [`--user=demo:${mask}`]],
    [['-udemo:synthetic-1'], [`-udemo:${mask}`]],
    [['--cookie', 'a=synthetic-1', '--session', 'synthetic-2', '--jwt=synthetic-3'], ['--cookie', mask, '--session', mask, `--jwt=${mask}`]],
    [['demo:synthetic-1@db.x.test:5432/app'], [`${mask}@db.x.test:5432/app`]],
    [['--dsn=demo:synthetic-1@db'], [`--dsn=${mask}@db`]],
    [['${TOKEN:-synthetic-1}', '--key=${KEY:-synthetic-2}', 'run ${OTHER:-synthetic-3} now'], [`\${TOKEN:-${mask}}`, `--key=\${KEY:-${mask}}`, `run \${OTHER:-${mask}} now`]],
    [['{\\"token\\":\\"synthetic-1\\",\\"port\\":3000}'], [`{\\"token\\":\\"${mask}\\",\\"port\\":3000}`]],
    [['{"password":"synthetic \\"quoted\\" synthetic","port":3000}'], [`{"password":"${mask}","port":3000}`]],
    [['sk-synthetic-0001', 'ghp_synthetic0002', 'xoxb-synthetic-0003', 'model=sk-synthetic-0004'], [mask, mask, mask, `model=${mask}`]],
    [['--token', '--synthetic-1', '--verbose'], ['--token', mask, '--verbose']],
    [['--token', '--api-key', 'synthetic-1'], ['--token', mask, mask]],
    [['-c', 'run --token --api-key synthetic-1 --port 3000'], ['-c', `run --token ${mask} ${mask} --port 3000`]],
  ];
  for (const [args, shown] of cases) {
    assert.deepEqual(mcp.maskMcpArgs(args), shown);
    assert.doesNotMatch(mcp.mcpSummary({ transport: 'stdio', command: 'npx', args, url: null }), /synthetic/);
    assert.doesNotMatch(mcp.maskMcpCommand(args.join(' ')), /synthetic/, args.join(' '));
  }
  assert.equal(mcp.maskMcpUrl('https://x.test/callback?code=synthetic&page=2'), `https://x.test/callback?code=${mask}&page=2`);
  assert.equal(mcp.maskMcpUrl('https://x.test/sk-synthetic-0001/mcp'), `https://x.test/${mask}/mcp`);
  for (const [key, value, secret] of [['Cookie', 'a=synthetic', true], ['API_KEY', '${KEY:-synthetic}', true], ['API_KEY', '${KEY}', false], ['Authorization', 'Bearer ${T}', false], ['ROOT', '/tmp', false]]) assert.equal(mcp.isSecretEntry(key, value), secret, `${key}=${value}`);
  })();

  // a huge or deeply nested argument is shown by its beginning and costs little
  (() => {
  const pieces = ['a'.repeat(64_000), 'a='.repeat(10_000), 'a:'.repeat(10_000), '${a:-'.repeat(10_000), '"'.repeat(64_000), '\\'.repeat(64_000), '-'.repeat(64_000), 'a@'.repeat(30_000), 'a:b=a:b@'.repeat(8_000), ' '.repeat(64_000), '?a='.repeat(20_000), 'eyJ'.repeat(20_000), `--token=${'synthetic'.repeat(8_000)}`, `https://demo:${'synthetic'.repeat(8_000)}@x.test`, `x ${'y '.repeat(20_000)}--token synthetic`];
  let nested = 'https://x.test/?token=synthetic';
  for (let depth = 0; depth < 12; depth++) nested = `https://x.test/?next=${encodeURIComponent(nested)}`;
  const started = performance.now();
  for (const piece of [...pieces, nested]) for (const shown of [mcp.maskMcpArgs([piece])[0], mcp.maskMcpArgs(['--name', piece])[1], mcp.maskMcpCommand(piece), mcp.maskMcpUrl(piece)]) {
    if (piece.length > 4_096) assert.ok(shown.length < 200 && shown.endsWith(mcp.MASKED_VALUE), `${piece.slice(0, 20)}: ${shown.length} characters`);
    assert.doesNotMatch(shown, /synthetic/);
  }
  // Without a name nothing of it is shown: it could be the beginning of a key.
  for (const piece of ['synthetic'.repeat(8_000), `"${'synthetic'.repeat(8_000)}"`, `${'synthetic'.repeat(12)} ${'synthetic'.repeat(8_000)}`, `${'synthetic'.repeat(12)}\n`.repeat(400)]) assert.doesNotMatch(mcp.maskMcpArgs([piece])[0], /synth/);
  assert.equal(mcp.maskMcpArgs([`--data=${'synthetic'.repeat(8_000)}`])[0], `--data=${mcp.MASKED_VALUE}`);
  assert.ok(mcp.maskMcpArgs([`run --verbose ${'y '.repeat(20_000)}`])[0].startsWith('run --verbose y'));
  // About 50 ms in all; the old version needed seconds for the first piece alone and overflowed on the second.
  assert.ok(performance.now() - started < 3_000);
  })();

  // text that holds no credential of its own is shown as it is
  (() => {
  for (const args of [
    ['-y', 'chrome-devtools-mcp@latest', '--port=3000', '--keyboard', 'us', '--max-tokens', '4096'],
    ['--api-key', '${API_KEY}', '--token=$TOKEN', '--header', 'Authorization: Bearer ${TOKEN}', '--secret={{cliora-secret:0190aaaa-0000-7000-8000-000000000001}}'],
    ['--verbose', 'C:\\Program Files\\key\\app', '/srv/secret/dir', 'https://x.test:8080/a?team=b&page=2'],
    ['-e', 'ROOT=/tmp', 'note: plain text', 'redis://localhost:6379/0'],
    ['--token-limit', '5', '--auth-mode', 'none', '--sort-key=name', '--primary-key', 'id', '--key-file', '/srv/demo.pem'],
    ['--no-auth', '--verbose', '--password-stdin', 'demo', '-k', '-t', 'demo', '-p', '8080:80'],
    ['--user', '1000:1000', '-u', 'demo', '-u', 'C:\\demo\\run.py', 'npm:demo-package@1.2.3', 'demo-image:tag@sha256:0123', '@demo/server@latest'],
    ['${PORT:-3000}', '${ROOT:-/srv/demo}', '${env:API_KEY}', '--api-key', '${input:api-key}', 'git@example.test:demo/repo'],
    ['localhost:3000/@x', '127.0.0.1:3000/@x', 'watch:dev@x', '--map', '8080:80@tcp', '--map=8080:80@udp'],
    ['--max-tokens=4096', 'MAX_TOKENS=4096', '--tokens-per-minute', '5', '--pass-through', '--auth0-domain', 'demo.test', '--compass', 'north', '--auth-mode', 'basic', '--verbose'],
  ]) assert.deepEqual(mcp.maskMcpArgs(args), args);
  })();

  // an environment value or a header stays hidden for every name that was hidden before
  (() => {
  // The rule before the arguments were read by words, kept here for comparison.
  const before = (key, value) => ['key', 'token', 'secret', 'authorization', 'password'].some(word => key.toLowerCase().includes(word)) && !!value && !(/\$\{[^}]+\}|^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value.trim()));
  const words = ['PASSWORD', 'PASSWORDS', 'KEY', 'KEYS', 'TOKEN', 'TOKENS', 'SECRET', 'SECRETS', 'AUTHORIZATION', 'MONKEY', 'PRIMARYKEY'];
  const names = ['PGPASSWORD', 'DBPASSWORD', 'MYSQLPASSWORD', 'SMTPPASSWORD', 'API_KEYS', 'OPENAI_API_KEYS', 'API_KEY2', 'TOKEN2', 'SECRET1', 'TOKENS', 'PASSWORDS', 'AUTHTOKENS',
    'TOKEN_LIMIT', 'MAX_TOKENS', 'KEY_FILE', 'NO_TOKEN', 'SORT_KEY', 'PASSWORD_STDIN', 'X-Api-Key', 'Proxy-Authorization', 'apiKeyValue', 'keyboard',
    ...words.flatMap(word => ['', 'DB', 'DEMO_', 'NO_', 'SORT_', 'x-'].flatMap(head => ['', '1', '_2', 'X', '_FILE', '_LIMIT', '-Mode'].flatMap(tail => [`${head}${word}${tail}`, `${head}${word}${tail}`.toLowerCase()])))];
  const values = ['synthetic', 'Bearer synthetic', '%SYNTHETIC%', '{{cliora-secret:0190aaaa-0000-7000-8000-000000000001}}', ' ', '', '${VAR}', '$VAR', 'Bearer ${VAR}', '${VAR:-synthetic}'];
  for (const name of names) {
    assert.equal(before(name, 'synthetic'), true, `${name} is an example of the old rule`);
    for (const value of values) if (before(name, value)) assert.equal(mcp.isSecretEntry(name, value), true, `${name}=${value}`);
  }
  for (const name of ['Cookie', 'Set-Cookie', 'PWD', 'DB_PWD', 'MYSQL_PWD', 'DB_PASS', 'PASSPHRASE', 'AUTH_MODE', 'JWT', 'SESSION']) assert.equal(mcp.isSecretEntry(name, 'synthetic'), true, name);
  for (const name of ['ROOT', 'REGION', 'PORT', 'COMPASS', 'AUTHOR']) assert.equal(mcp.isSecretEntry(name, 'synthetic'), false, name);
  assert.equal(mcp.isSecretEntry('PGPASSWORD', '${PGPASSWORD}'), false);
  })();

  // glued, plural and numbered names and a header in pieces are masked in arguments
  (() => {
  const mask = mcp.MASKED_VALUE;
  const names = ['PGPASSWORD', 'DBPASSWORD', 'MYSQLPASSWORD', 'SMTPPASSWORD', 'API_KEYS', 'OPENAI_API_KEYS', 'API_KEY2', 'TOKEN2', 'SECRET1', 'TOKENS', 'PASSWORDS', 'AUTHTOKENS', 'DBPASSWD', 'MYSQL_PWD', 'API_KEY_2'];
  for (const name of names) {
    assert.deepEqual(mcp.maskMcpArgs(['-e', `${name}=synthetic`, `--${name.toLowerCase()}`, 'synthetic']), ['-e', `${name}=${mask}`, `--${name.toLowerCase()}`, mask], name);
    assert.equal(mcp.maskMcpCommand(`${name}=synthetic psql -h localhost`), `${name}=${mask} psql -h localhost`);
  }
  for (const [args, shown] of [
    [['--pass', 'synthetic', '--pw=synthetic', '--otp', 'synthetic', '--pin', 'synthetic', '--db-pass', 'synthetic'], ['--pass', mask, `--pw=${mask}`, '--otp', mask, '--pin', mask, '--db-pass', mask]],
    [['--authorization', 'Bearer', 'synthetic', '--verbose'], ['--authorization', mask, mask, '--verbose']],
    [['--authorization', 'Digest', 'synthetic'], ['--authorization', mask, mask]],
    [['-H', 'Authorization:', 'synthetic', '--verbose'], ['-H', 'Authorization:', mask, '--verbose']],
    [['-H', 'Authorization:', 'Bearer', 'synthetic', '--verbose'], ['-H', 'Authorization:', mask, mask, '--verbose']],
    [['-H', 'Authorization: Bearer', 'synthetic', 'run'], ['-H', `Authorization: ${mask}`, mask, 'run']],
    [['--header=X-Api-Key:', 'synthetic', 'run'], ['--header=X-Api-Key:', mask, 'run']],
    [['-H', 'Cookie:', 'a=synthetic;', 'b=synthetic', 'run'], ['-H', 'Cookie:', mask, mask, 'run']],
    // Too close to `user:password@host` to be shown.
    [['demo:3000@x', 'test:synthetic@x', 'demo.test:3000/@x'], [`${mask}@x`, `${mask}@x`, `${mask}@x`]],
  ]) assert.deepEqual(mcp.maskMcpArgs(args), shown);
  })();

  // a plain word after a scheme or a sentence stays readable, and a value there does not
  (() => {
  const mask = mcp.MASKED_VALUE;
  for (const [args, shown] of [
    [['server', 'basic', 'run'], ['server', 'basic', 'run']],
    [['--auth', 'basic', 'run'], ['--auth', mask, 'run']],
    [['--prompt', 'the token:', 'is'], ['--prompt', 'the token:', 'is']],
    [['server', 'basic', 'synthetic', 'run'], ['server', 'basic', mask, 'run']],
    [['--auth', 'basic', 'synthetic'], ['--auth', mask, mask]],
    [['Enter the password:', 'synthetic'], ['Enter the password:', mask]],
    // Named by a flag or a header of its own, every word is hidden.
    [['--token', 'run', '--password', 'is'], ['--token', mask, '--password', mask]],
    [['-H', 'Authorization:', 'run'], ['-H', 'Authorization:', mask]],
  ]) assert.deepEqual(mcp.maskMcpArgs(args), shown);
  })();
});

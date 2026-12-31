// Run with a freshly built Cliora executable. The child speaks to a temporary
// synthetic broker only. No installed agent, model, database, or CLI setup.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv.length !== 3) throw new Error('Usage: node scripts/verify-team-helpers.mjs <cliora-executable>');
const bin = resolve(process.argv[2]);
const dir = await mkdtemp(join(tmpdir(), 'cliora-team-'));
const address = process.platform === 'win32' ? '\\\\.\\pipe\\cliora-test-' + randomUUID() : join(dir, 't.sock');
const token = randomUUID();
const requests = [];
const broker = createServer((stream) => {
  stream.setTimeout(5000, () => stream.destroy());
  const lines = createInterface({ input: stream });
  lines.once('line', (line) => {
    const { version, token: provided, operation } = JSON.parse(line);
    requests.push(operation);
    const result = version === 1 && provided === token
      ? { ok: true, code: 'ok', message: '', data: { received: operation.op, title: '交接 🟢' } }
      : { ok: false, code: 'unauthorized', message: 'Expired grant' };
    stream.end(JSON.stringify(result) + '\n');
  });
});

async function checkHelper(args, lead, test, expectedCode = 0, grant = token, leadOnly = false) {
  const child = spawn(bin, args, {
    cwd: dir,
    env: {
      ...process.env, HOME: dir, USERPROFILE: dir, XDG_DATA_HOME: dir,
      CLIORA_TEAM_SOCKET: address, CLIORA_TEAM_TOKEN: grant, CLIORA_TEAM_LEAD: lead ? '1' : '0',
      CLIORA_TEAM_LEAD_ONLY_PLANNING: leadOnly ? '1' : '0',
    },
    stdio: 'pipe',
    timeout: 15000,
    windowsHide: true,
  });
  const stopped = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function read() {
    const { done, value } = await lines.next();
    assert.ok(!done, 'Helper stopped before sending a response');
    assert.ok(!value.includes(grant), 'Grant in helper response');
    return JSON.parse(value);
  }
  try {
    await test(read, (request) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n'));
    child.stdin.end();
    const [code, signal] = await stopped;
    assert.equal(signal, null, 'Helper did not stop on EOF');
    assert.equal(code, expectedCode);
    assert.ok(!stderr.includes(grant), 'Grant in helper diagnostics');
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await stopped;
  }
}

async function checkMcp(lead, protocolVersion, leadOnly = false) {
  await checkHelper(['--cliora-internal-team-mcp-v1'], lead, async (read, send) => {
    const modern = protocolVersion === '2026-07-28';
    const clientInfo = { name: 'local-check', version: '1' };
    const metadata = {
      'io.modelcontextprotocol/protocolVersion': protocolVersion,
      'io.modelcontextprotocol/clientInfo': clientInfo,
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    let id = 0;
    async function call(method, params) {
      send({ id: ++id, method, params: modern ? { ...params, _meta: metadata } : params });
      const response = await read();
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    }
    if (modern) {
      const info = await call('server/discover', {});
      assert.ok(info.supportedVersions.includes(protocolVersion));
      assert.ok(info.capabilities.tools);
    } else {
      const init = await call('initialize', { protocolVersion, capabilities: {}, clientInfo });
      assert.equal(init.protocolVersion, protocolVersion);
      send({ method: 'notifications/initialized' });
    }
    const { tools } = await call('tools/list', {});
    const names = tools.map((tool) => tool.name);
    assert.equal(names.length, lead ? 9 : leadOnly ? 7 : 8);
    assert.equal(names.includes('update_task'), lead);
    assert.equal(names.includes('create_tasks'), lead || !leadOnly);
    assert.ok(tools.every((tool) => !tool.inputSchema.$schema && !tool.outputSchema));
    const claim = tools.find((tool) => tool.name === 'claim_task').inputSchema;
    assert.deepEqual(claim.required, ['taskId']);
    assert.equal(claim.additionalProperties, false);
    const page = await call('tools/call', lead
      ? { name: 'team_status', arguments: { offset: 8 } }
      : { name: 'team_status' });
    assert.ok(!page.isError);
    assert.equal(requests.at(-1).op, 'team_status');
    assert.equal(requests.at(-1).offset, lead ? 8 : 0);
    const name = lead ? 'update_task' : 'task_context';
    const args = lead ? { taskId: 'task-1', expectedUpdatedAt: 123, priority: 2 } : { taskId: 'task-1' };
    const result = await call('tools/call', { name, arguments: args });
    assert.ok(!result.isError);
    const data = result.structuredContent ?? JSON.parse(result.content[0].text);
    assert.deepEqual(data, { received: name, title: '交接 🟢' });
    assert.deepEqual(JSON.parse(result.content[0].text), data);
    if (modern) assert.deepEqual(result.structuredContent, data);
    assert.equal(requests.at(-1).op, name);
    assert.equal(lead ? requests.at(-1).patch.expectedUpdatedAt : requests.at(-1).taskId, lead ? 123 : 'task-1');
    const write = lead ? 'create_tasks' : 'send_message';
    const requestId = randomUUID();
    const action = lead ? { tasks: [{ title: 'Test' }] } : { toMemberId: 'lead', body: 'Test', inboxOnly: true };
    const receipt = await call('tools/call', { name: write, arguments: { ...action, requestId } });
    assert.ok(!receipt.isError);
    assert.equal(requests.at(-1).op, write);
    assert.equal(requests.at(-1).requestId, requestId);
    if (!lead) assert.equal(requests.at(-1).inboxOnly, true);
    console.log(protocolVersion, lead ? 'Lead' : leadOnly ? 'Restricted' : 'Worker', names.length, 'tools,', Buffer.byteLength(JSON.stringify(tools)), 'bytes');
  }, 0, token, leadOnly);
}

try {
  broker.listen(address);
  await once(broker, 'listening');
  const cli = '--cliora-internal-team-cli-v1';
  await checkHelper([cli, 'list-ready', '--offset', '8'], false, async (read) => {
    assert.deepEqual((await read()).data, { received: 'list_ready_tasks', title: '交接 🟢' });
    assert.equal(requests.at(-1).offset, 8);
  });
  await checkHelper([cli, 'status'], false, async (read) => {
    assert.equal((await read()).code, 'unauthorized');
  }, 1, randomUUID());
  await checkHelper([cli, 'status', '--offset', '8'], false, async (read) => {
    assert.equal((await read()).data.received, 'team_status');
    assert.equal(requests.at(-1).offset, 8);
  });
  await checkHelper([cli, 'send', '--inbox-only', '--request-id', 'first-try', '--to', 'lead', '--body', 'Test'], false, async (read) => {
    assert.equal((await read()).data.received, 'send_message');
    assert.equal(requests.at(-1).requestId, 'first-try');
    assert.equal(requests.at(-1).inboxOnly, true);
  });
  for (const protocol of ['2025-03-26', '2025-11-25', '2026-07-28']) {
    await checkMcp(false, protocol);
    await checkMcp(true, protocol, true);
    await checkMcp(false, protocol, true);
  }
  assert.equal(requests.length, 31);
  console.log('CLI forwarding, rejected grant, MCP negotiation, role tools, EOF shutdown passed.');
} finally {
  await new Promise((done) => broker.close(done));
  const residuals = await readdir(dir);
  await rm(dir, { recursive: true, force: true });
  assert.deepEqual(residuals, [], 'Helper left files in its temporary home');
}

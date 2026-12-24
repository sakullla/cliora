// The Pi ACP bridge, tested as the thing that actually runs.
//
// `pi-acp` 0.0.35 answers an `input`/`editor` extension UI request with
// `{id, cancelled: true}`. Cliora therefore runs a privately patched copy. This
// suite applies the repository's patch manifest to the recorded 0.0.35 bundle,
// starts the patched code as a real ACP agent, and drives it from a client:
//
//   patched bridge (real code)  ⇄  fake `pi` speaking the Pi RPC subprotocol
//
// The assertions are about what Pi receives (`extension_ui_response`), what the
// client is asked (`elicitation/create`, `session/request_permission`) and which
// `session/update` frames come back. The last case runs the unpatched bundle to
// show the fixture is not vacuous: there the text is cancelled and no form is
// ever asked.
//
// The ACP transport is a minimal agent-side shim (`tests/fixtures/pi-acp/
// harness/agent-sdk`) because this repository does not depend on
// `@agentclientprotocol/sdk`; it implements exactly the calls the bridge makes.
// Nothing here claims a real Pi, a real model or a real terminal was used.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = join(root, 'tests/fixtures/pi-acp');
const manifestPath = join(root, 'src-tauri/src/adapters/pi/bridge/patch.json');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
// The fixture's own bundle lives where `patch.json` says: `dist/` is a build
// output directory in this repository, so the bundle is kept under `bundle/`.
const upstream = readFileSync(join(fixtures, '0.0.35', manifest.upstream.path));

/** Apply the recorded anchors, exactly like the Rust launcher does. */
function patch(text) {
  let out = text;
  for (const anchor of manifest.patches) {
    const count = out.split(anchor.find).length - 1;
    assert.equal(count, 1, `锚点 ${anchor.name} 在 0.0.35 中必须恰好出现一次`);
    out = out.replace(anchor.find, anchor.replace);
  }
  return out;
}

let workspaceRoot;
let workspace;
let emptyPath;

/** A directory shaped like an ACP agent install: the entry plus its imports. */
function materialize(entry, name) {
  const dir = join(workspaceRoot, name);
  mkdirSync(join(dir, 'node_modules/@agentclientprotocol'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/cross-spawn'), { recursive: true });
  writeFileSync(join(dir, 'pi-acp-bridge.mjs'), entry);
  cpSync(join(fixtures, 'harness/agent-sdk'), join(dir, 'node_modules/@agentclientprotocol/sdk'), { recursive: true });
  cpSync(join(fixtures, 'harness/cross-spawn'), join(dir, 'node_modules/cross-spawn'), { recursive: true });
  return join(dir, 'pi-acp-bridge.mjs');
}

/** A fake `pi` the bridge starts through `PI_ACP_PI_COMMAND`. */
function makeFakePi(dir) {
  const script = join(dir, 'fake-pi.mjs');
  cpSync(join(fixtures, 'harness/fake-pi.mjs'), script);
  if (process.platform === 'win32') {
    const shim = join(dir, 'pi.cmd');
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return shim;
  }
  const shim = join(dir, 'pi');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(shim, 0o755);
  return shim;
}

/** One ACP client session against the bridge. */
class Client {
  constructor(child, answer) {
    this.child = child;
    this.answer = answer;
    this.pending = new Map();
    this.nextId = 1;
    this.requests = [];
    this.updates = [];
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line));
      }
    });
  }

  receive(message) {
    if (message.method && message.id !== undefined) {
      this.requests.push({ method: message.method, params: message.params });
      void this.reply(message);
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'session/update') this.updates.push(message.params);
  }

  async reply(message) {
    try {
      const result = await this.answer(message.method, message.params, this.requests.length - 1);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
    } catch (error) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error.message) } })}\n`);
    }
  }

  request(method, params) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return promise;
  }
}

/**
 * Run one prompt against a bridge and return everything an assertion needs.
 * `events` is the fake Pi's script: `{emit}` writes a RPC event, `{waitResponse}`
 * blocks until the client's answer comes back.
 */
async function run(entry, { events = [], answer }) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bridge-run-'));
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const scriptPath = join(dir, 'script.json');
  const logPath = join(dir, 'pi.log');
  // `quietStartup` skips the bridge's startup banner, which runs `pi --version`
  // and an `npm view` network query. The test stays offline and deterministic.
  mkdirSync(join(dir, '.pi/agent'), { recursive: true });
  writeFileSync(join(dir, '.pi/agent/settings.json'), JSON.stringify({ quietStartup: true }));
  writeFileSync(scriptPath, JSON.stringify({ events }));
  const child = spawn(process.execPath, [entry], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      // An empty PATH: the patched bridge must use the fake Pi we point at, and
      // the startup banner's `pi --version`/`npm view` probes find nothing.
      PATH: emptyPath,
      PI_CODING_AGENT_DIR: join(dir, '.pi/agent'),
      PI_ACP_PI_COMMAND: makeFakePi(dir),
      FAKE_PI_SCRIPT: scriptPath,
      FAKE_PI_LOG: logPath,
      NO_COLOR: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const client = new Client(child, answer);
  try {
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'test', version: '0' } });
    const session = await client.request('session/new', { cwd, mcpServers: [] });
    const prompt = await client.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'go' }] });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const log = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return {
      sessionId: session.sessionId,
      prompt,
      requests: client.requests,
      updates: client.updates,
      responses: log.filter((item) => item.direction === 'response').map((item) => item.message),
      received: log.filter((item) => item.direction === 'in').map((item) => item.message),
      stderr,
    };
  } finally {
    await stop(child);
    // Windows releases a directory a moment after the last process using it exits.
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
}

/**
 * Stops the bridge and everything it started, and waits until the bridge has exited.
 * Windows refuses to remove a directory a live process still works in, and ending a
 * process there leaves its children running: the fake Pi (under cmd.exe) would keep
 * the run directory. The whole tree is ended instead.
 */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.stdin.end();
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill();
  }
  await exited;
}

const textRequest = (id, method, extra = {}) => ({ type: 'extension_ui_request', id, method, title: 'Question', ...extra });

before(() => {
  // Only the repository copy moved; a real npm package keeps `dist/index.js`,
  // and the Rust launcher reads it through `install_path`.
  assert.equal(manifest.upstream.install_path, 'dist/index.js', '真实安装路径必须保持 dist/index.js');
  assert.equal(sha256(upstream), manifest.upstream.sha256, '记录的 0.0.35 摘要必须与夹具一致');
  const patched = patch(upstream.toString('utf8'));
  assert.equal(sha256(patched), manifest.patched.sha256, '补丁后摘要必须与清单一致');
  // 0.0.35 exposes no sub-session event, so the patch must not carry any
  // subagent routing or a synthesised tool call id.
  for (const invented of ['parentToolCallId', 'pi-nested', 'nestedChildren', 'routeNestedEvent', 'subagent_update']) {
    assert.equal(patched.includes(invented), false, `补丁不得包含 ${invented}`);
  }
  assert.equal(patched.split('pi-ui-').length - 1, 1, '只有上游自己的权限标记使用 pi-ui-');
  workspaceRoot = mkdtempSync(join(tmpdir(), 'pi-bridge-'));
  workspace = { patched: materialize(patched, 'patched'), original: materialize(upstream.toString('utf8'), 'original') };
  emptyPath = mkdtempSync(join(tmpdir(), 'pi-bridge-path-'));
});

after(() => {
  for (const dir of [workspaceRoot, emptyPath]) if (dir) rmSync(dir, { recursive: true, force: true });
});

const accept = (value) => () => ({ action: 'accept', content: { value } });

describe('Pi 私有桥的自由文本与选择', () => {
  it('把 input 转成标准表单并把文本送回 Pi', async () => {
    const result = await run(workspace.patched, {
      events: [
        { emit: textRequest('in-1', 'input', { placeholder: 'type here' }) },
        { waitResponse: true },
      ],
      answer: accept('Ada Lovelace'),
    });
    const form = result.requests.find((item) => item.method === 'elicitation/create');
    assert.ok(form, `客户端应收到表单：${JSON.stringify(result.requests)}`);
    assert.equal(form.params.mode, 'form');
    assert.equal(form.params.sessionId, result.sessionId);
    // The form must not hang off a tool call it did not create: there is no
    // real tool call for `pi-ui-<id>` in this conversation.
    assert.equal('toolCallId' in form.params, false, '表单不得编造 toolCallId');
    assert.deepEqual(form.params.requestedSchema.required, ['value']);
    assert.equal(form.params.requestedSchema.properties.value.type, 'string');
    assert.equal(form.params.requestedSchema.properties.value.description, 'type here');
    // Pi received the text, not a cancellation.
    assert.deepEqual(result.responses[0], { type: 'extension_ui_response', id: 'in-1', value: 'Ada Lovelace' });
    assert.equal(result.prompt.stopReason, 'end_turn');
  });

  it('把 editor 的 prefill 作为表单默认值，编辑结果原样送回', async () => {
    const result = await run(workspace.patched, {
      events: [
        { emit: textRequest('ed-1', 'editor', { prefill: 'line one\nline two' }) },
        { waitResponse: true },
      ],
      answer: accept('line one\nline two\nline three'),
    });
    const form = result.requests.find((item) => item.method === 'elicitation/create');
    assert.equal(form.params.requestedSchema.properties.value.default, 'line one\nline two');
    // The prefill travels only as the field default. It is not echoed into the
    // message, where a long draft would be truncated or flattened.
    assert.equal(form.params.message.includes('prefill'), false);
    assert.equal(form.params.message.includes('line one'), false);
    assert.deepEqual(result.responses[0], { type: 'extension_ui_response', id: 'ed-1', value: 'line one\nline two\nline three' });
  });

  it('用户拒绝或取消时回答 cancelled，不发送空文本', async () => {
    for (const action of ['decline', 'cancel']) {
      const result = await run(workspace.patched, {
        events: [
          { emit: textRequest(`in-${action}`, 'input') },
          { waitResponse: true },
        ],
        answer: () => ({ action }),
      });
      assert.ok(result.requests.some((item) => item.method === 'elicitation/create'), action);
      assert.deepEqual(result.responses[0], { type: 'extension_ui_response', id: `in-${action}`, cancelled: true }, action);
    }
  });

  it('select 沿用原始选项值，confirm 回答 confirmed', async () => {
    const select = await run(workspace.patched, {
      events: [
        { emit: textRequest('sel-1', 'select', { options: ['Allow', 'Block', 'Ask'] }) },
        { waitResponse: true },
      ],
      answer: () => ({ outcome: { outcome: 'selected', optionId: 'choice-1' } }),
    });
    const permission = select.requests.find((item) => item.method === 'session/request_permission');
    assert.ok(permission, 'select 应使用权限交互');
    assert.deepEqual(permission.params.options.map((option) => option.name), ['Allow', 'Block', 'Ask']);
    assert.equal(select.requests.some((item) => item.method === 'elicitation/create'), false, 'select 不能变成自由文本表单');
    assert.deepEqual(select.responses[0], { type: 'extension_ui_response', id: 'sel-1', value: 'Block' });

    for (const [optionId, confirmed] of [['yes', true], ['no', false]]) {
      const confirm = await run(workspace.patched, {
        events: [
          { emit: textRequest('cf-1', 'confirm', { message: 'Clear session?' }) },
          { waitResponse: true },
        ],
        answer: () => ({ outcome: { outcome: 'selected', optionId } }),
      });
      assert.deepEqual(confirm.responses[0], { type: 'extension_ui_response', id: 'cf-1', confirmed }, optionId);
    }

    const cancelled = await run(workspace.patched, {
      events: [
        { emit: textRequest('cf-2', 'confirm') },
        { waitResponse: true },
      ],
      answer: () => ({ outcome: { outcome: 'cancelled' } }),
    });
    assert.deepEqual(cancelled.responses[0], { type: 'extension_ui_response', id: 'cf-2', cancelled: true });
  });

  it('选择“其他”后的后续输入在同一条桥流程里完成，不循环重问', async () => {
    const result = await run(workspace.patched, {
      events: [
        { emit: textRequest('sel-2', 'select', { options: ['First', 'Other'] }) },
        { waitResponse: true },
        { emit: textRequest('in-2', 'input', { title: 'Custom value' }) },
        { waitResponse: true },
      ],
      answer: (method, params) => (method === 'elicitation/create' ? { action: 'accept', content: { value: 'custom' } } : { outcome: { outcome: 'selected', optionId: 'choice-1' } }),
    });
    // Exactly one permission and one form: the follow-up input does not loop
    // back into another menu.
    assert.equal(result.requests.filter((item) => item.method === 'session/request_permission').length, 1);
    assert.equal(result.requests.filter((item) => item.method === 'elicitation/create').length, 1);
    assert.deepEqual(result.responses.map((item) => item.value ?? item.cancelled), ['Other', 'custom']);
  });
});

describe('Pi 上游没有子代理事件', () => {
  it('parentToolCallId 不创建子代理，工具帧留在父会话', async () => {
    // `parentToolCallId` is not part of 0.0.35. Even if a Pi build ever sends
    // it, the bridge must keep the tool call where Pi reported it: a nested
    // tool is not a subagent, and inventing one would move frames out of the
    // parent's observable timeline.
    const result = await run(workspace.patched, {
      events: [
        { emit: { type: 'tool_execution_start', toolCallId: 'outer-1', toolName: 'bash', args: { command: 'ls' } } },
        { emit: { type: 'tool_execution_start', toolCallId: 'inner-1', parentToolCallId: 'outer-1', toolName: 'read', args: { path: 'a.txt' } } },
        { emit: { type: 'tool_execution_update', toolCallId: 'inner-1', parentToolCallId: 'outer-1', toolName: 'read', partialResult: 'half' } },
        { emit: { type: 'tool_execution_end', toolCallId: 'inner-1', parentToolCallId: 'outer-1', toolName: 'read', result: 'content', isError: false } },
        { emit: { type: 'tool_execution_end', toolCallId: 'outer-1', toolName: 'bash', result: 'ok', isError: false } },
      ],
      answer: () => assert.fail('没有 UI 请求'),
    });
    assert.equal(result.updates.some((item) => item.update.sessionUpdate === 'subagent_update'), false, '不得创建子代理');
    assert.equal(result.updates.some((item) => item.sessionId !== result.sessionId), false, '不得把帧移出父会话');
    const tools = result.updates.filter((item) => item.update.sessionUpdate.startsWith('tool_call'));
    assert.deepEqual(tools.map((item) => item.update.toolCallId), ['outer-1', 'inner-1', 'inner-1', 'inner-1', 'outer-1']);
    assert.ok(tools.every((item) => item.sessionId === result.sessionId));
  });

  it('伪造的子会话事件不会被转发成 subagent', async () => {
    // There is no sub-session event upstream; an unknown event type must be
    // ignored rather than turned into a child scope from its payload text.
    const result = await run(workspace.patched, {
      events: [
        { emit: { type: 'subagent_update', sessionId: 'pi-nested-outer-1', title: 'fake child', state: 'running' } },
        { emit: { type: 'session_message', sessionId: 'pi-nested-outer-1', text: 'hello from a made-up child' } },
        { emit: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'parent only' } } },
      ],
      answer: () => assert.fail('没有 UI 请求'),
    });
    assert.equal(result.updates.some((item) => item.update.sessionUpdate === 'subagent_update'), false);
    assert.equal(result.updates.some((item) => item.update.sessionUpdate === 'session_message'), false);
    assert.ok(result.updates.every((item) => item.sessionId === result.sessionId));
    assert.ok(result.updates.some((item) => item.update.sessionUpdate === 'agent_message_chunk' && item.update.content.text === 'parent only'));
  });

  it('普通工具调用仍原样出现在父会话', async () => {
    const result = await run(workspace.patched, {
      events: [
        { emit: { type: 'tool_execution_start', toolCallId: 'plain-1', toolName: 'read', args: { path: 'a' } } },
        { emit: { type: 'tool_execution_end', toolCallId: 'plain-1', toolName: 'read', result: 'ok', isError: false } },
      ],
      answer: () => assert.fail('没有 UI 请求'),
    });
    assert.equal(result.updates.some((item) => item.update.sessionUpdate === 'subagent_update'), false);
    const tools = result.updates.filter((item) => item.update.sessionUpdate.startsWith('tool_call'));
    assert.deepEqual(tools.map((item) => item.sessionId), [result.sessionId, result.sessionId]);
    assert.deepEqual(tools.map((item) => item.update.status), ['in_progress', 'completed']);
  });
});

describe('未打补丁的 0.0.35', () => {
  it('仍然取消自由文本并拒绝把它当作表单', async () => {
    const result = await run(workspace.original, {
      events: [
        { emit: textRequest('in-raw', 'input', { placeholder: 'x' }) },
        { waitResponse: true },
      ],
      answer: () => assert.fail('上游桥不应请求表单'),
    });
    assert.equal(result.requests.some((item) => item.method === 'elicitation/create'), false);
    assert.deepEqual(result.responses[0], { type: 'extension_ui_response', id: 'in-raw', cancelled: true });
  });
});

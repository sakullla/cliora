import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAcpEvent, applyAcpEvents, streamingMessageId } from '../../src/features/sessions/acpSession.ts';
import { FOLD_SLICE_EVENTS, createAcpStore } from '../../src/features/sessions/acpStore.ts';
import { acpInputStreaming } from '../../src/features/sessions/acp/acpView.ts';

/**
 * 流式输出 (R24): the fixed synthetic load of the workbench measurement, at the fold. A
 * stream of chunks, a terminal's output and one tool call whose large write parameter is
 * patched in fragments must arrive whole, in order, once, and as what they are.
 */

function snapshot(id, overrides = {}) {
  return {
    id, toolId: 'codex', projectId: null, directory: '/work', mode: 'normal', interaction: 'acp',
    state: 'running', nativeSessionId: 'native-1', resume: 'none', authError: null, timeline: [], pending: [], grants: [], terminals: [],
    plan: [], commands: [],
    config: { modes: null, options: [], models: null }, info: { title: null, updatedAt: null, usage: null },
    agent: {
      protocolVersion: 1, agentInfo: null, promptCapability: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [],
    },
    diagnostics: [], lastTurnReason: '', endReason: '', seq: 1, ...overrides,
  };
}

function chunk(sessionId, seq, messageId, text, turnId = 'turn-1') {
  return { sessionId, seq, kind: 'chunk', messageId, role: 'agent', text, truncated: false, turnId, subagent: null };
}

function call(id, seq, status, rawInput, turnId = 'turn-write') {
  return {
    sessionId: 'a1', seq, kind: 'tool',
    call: {
      kind: 'tool', id, callId: id.slice('tool:'.length), title: '写入 src/features/module/Widget.tsx', toolKind: 'edit',
      status, content: [], locations: [], rawInput, capabilities: [], turnId, subagent: null, permission: null,
    },
  };
}

/** The measurement's write parameter: one JSON object, patched as the agent writes it. */
function writeInput(rounds) {
  const rows = Array.from({ length: 44 }, (_, index) => `  { id: ${index}, label: '行 ${index}', spacing: 'var(--space-1)' }`);
  return JSON.stringify({ path: `src/features/module-${rounds + 1}/Widget.tsx`, mode: 'overwrite', content: `export const rows = [\n${rows.join(',\n')},\n];\n` });
}

function base() {
  return { snapshot: snapshot('a1', { seq: 1 }) };
}

test('consecutive chunks of one message fold as one append, and a late one is dropped', () => {
  const events = [
    chunk('a1', 2, 'm1', '流式'),
    chunk('a1', 3, 'm1', '输出'),
    chunk('a1', 2, 'm1', '迟到'),
    call('tool:w', 4, 'in_progress', '{"a"'),
    chunk('a1', 5, 'm1', '，继续'),
    chunk('a1', 6, 'm2', '第二段'),
  ];
  const batched = applyAcpEvents(base(), events);
  let serial = base();
  for (const event of events) serial = applyAcpEvent(serial, event) ?? serial;
  assert.deepEqual(batched.snapshot, serial.snapshot, '批处理与逐条折叠得到同一状态');
  assert.deepEqual(batched.snapshot.timeline.map((item) => item.id), ['m1', 'tool:w', 'm2']);
  assert.equal(batched.snapshot.timeline[0].text, '流式输出，继续', '按顺序合并，迟到的重复片段不再追加');
  assert.equal(batched.snapshot.seq, 6);
});

test('a burst of terminal output folds as one append, and every update that is not only text ends the run', () => {
  const opened = snapshot('a1', { seq: 1, terminals: [{ terminalId: 'term-1', command: 'npm test', cwd: '/work', output: '> ', truncated: false, exitStatus: null, released: false, subagent: null }] });
  const line = (seq, text, extra = {}) => ({ sessionId: 'a1', seq, kind: 'terminalOutput', terminalId: 'term-1', text, dropped: 0, truncated: false, exitStatus: null, released: false, ...extra });
  const events = [
    line(2, 'first\n'),
    line(3, 'second\n'),
    line(4, 'backlog\n'.repeat(200)),
    // Updates that mean more than an append, each ending the run around it.
    line(5, 'tail\n', { dropped: 4 }),
    line(6, 'more\n'),
    line(7, 'exit\n', { truncated: true, exitStatus: { exitCode: 1, signal: null } }),
    line(8, 'quiet\n'),
    line(9, '', { released: true }),
    line(10, 'after release\n'),
    // Another terminal's output is not the same run.
    { ...line(11, 'other\n'), terminalId: 'term-2' },
    // A stale update neither joins nor lands.
    line(4, 'stale\n'),
    line(12, 'last\n'),
  ];
  const batched = applyAcpEvents({ snapshot: opened }, events);
  let serial = { snapshot: opened };
  for (const event of events) serial = applyAcpEvent(serial, event) ?? serial;
  assert.deepEqual(batched.snapshot, serial.snapshot, '批处理与逐条折叠得到同一状态');
  const terminal = batched.snapshot.terminals.find((entry) => entry.terminalId === 'term-1');
  assert.equal(terminal.truncated, true);
  assert.deepEqual(terminal.exitStatus, { exitCode: 1, signal: null });
  assert.equal(terminal.released, true);
  // The unknown-terminal run still advances the sequence once, and delivers nothing.
  const unknown = applyAcpEvents({ snapshot: snapshot('a1', { seq: 1 }) }, [line(2, 'a'), line(3, 'b'), line(4, 'c')]);
  assert.equal(unknown.snapshot.seq, 4);
  assert.deepEqual(unknown.snapshot.terminals, []);
});

test('the streaming message is the one the events reported, not the last row', () => {
  const batched = applyAcpEvents(base(), [
    chunk('a1', 2, 'm1', '第一段'),
    chunk('a1', 3, 'm1', '还在写'),
    // Another turn's tool call arrives after the reply and is placed below it.
    call('tool:w', 4, 'in_progress', '{"path":'),
  ]);
  assert.equal(streamingMessageId(batched.snapshot), 'm1', '回复仍是流式，即使其下已排了一次工具调用');
  assert.deepEqual(batched.snapshot.timeline.map((item) => item.id), ['m1', 'tool:w']);
  // A snapshot replaces the conversation whole: no chunk of this view is still arriving.
  const replaced = applyAcpEvent(batched, { sessionId: 'a1', seq: 9, kind: 'snapshot', snapshot: snapshot('a1', { seq: 9 }) });
  assert.equal(streamingMessageId(replaced.snapshot), null);
});

test('a turn that settles by a status alone stops the reply streaming', () => {
  const streaming = applyAcpEvents(base(), [chunk('a1', 2, 'm1', '已完成')]);
  assert.equal(streamingMessageId(streaming.snapshot), 'm1');
  const status = (seq, state) => ({
    sessionId: 'a1', seq, kind: 'status',
    status: { state, foreground: { state: 'unknown', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } }, background: { known: false, items: [] }, pending: [], lastTurnReason: 'end_turn', endReason: '' },
  });
  // The host ends the turn with a status event, not a snapshot: the typing indicator goes.
  const settled = applyAcpEvent(streaming, status(3, 'ready'));
  assert.equal(settled.snapshot.state, 'ready');
  assert.equal(streamingMessageId(settled.snapshot), null);
  // A later turn does not bring the old reply back as streaming.
  const next = applyAcpEvent(settled, status(4, 'running'));
  assert.equal(streamingMessageId(next.snapshot), null);
});

test('a large write parameter stays a tool call: whole, once, and never message text', () => {
  const input = writeInput(600);
  const fragments = 40;
  const step = Math.ceil(input.length / fragments);
  const events = [];
  let seq = 2;
  for (let round = 0; round < fragments + 1; round += 1) {
    events.push(chunk('a1', seq++, 'live', `第 ${round} 段回答。〔r${round}〕`));
    // The host patches the same call's raw input as the agent writes it.
    const end = round === fragments ? input.length : Math.min(input.length, (round + 1) * step);
    events.push(call('tool:write', seq++, 'in_progress', input.slice(0, end)));
  }
  events.push(call('tool:write', seq++, 'completed', input));
  events.push({ sessionId: 'a1', seq: seq++, kind: 'terminalOutput', terminalId: 'term-1', text: '', dropped: 0, truncated: false, exitStatus: null, released: false });
  const conversation = applyAcpEvents(base(), events);
  const timeline = conversation.snapshot.timeline;
  assert.equal(timeline.filter((item) => item.kind === 'tool').length, 1, '同一工具调用原地更新，只占一处');
  const written = timeline.find((item) => item.kind === 'tool');
  assert.equal(written.rawInput, input, '写入参数逐字完整');
  assert.equal(written.status, 'completed');
  assert.equal(timeline.filter((item) => item.kind === 'message').length, 1);
  const reply = timeline.find((item) => item.kind === 'message').text;
  assert.equal(reply, Array.from({ length: fragments + 1 }, (_, round) => `第 ${round} 段回答。〔r${round}〕`).join(''), '正文按到达顺序完整');
  // The whole conversation holds the parameter exactly once, and none of it is body text.
  assert.equal(timeline.filter((item) => (item.rawInput ?? '').includes('"mode":"overwrite"')).length, 1, '写入参数只出现一次');
  assert.equal(reply.includes('overwrite') || reply.includes('Widget.tsx'), false, '参数不会被当作正文');
  // Whether the input is still arriving decides what the row draws.
  assert.equal(acpInputStreaming({ rawInput: input.slice(0, Math.floor(input.length / 2)), status: 'in_progress' }), true, '半截参数仍在到达');
  // A whole JSON value has arrived: a call still running (or waiting for approval) is
  // not "receiving input" any more.
  assert.equal(acpInputStreaming({ rawInput: input, status: 'in_progress' }), false);
  assert.equal(acpInputStreaming({ rawInput: '{"command":"npm run build"}', status: 'pending' }), false);
  assert.equal(acpInputStreaming({ rawInput: '{"command":"npm run bu', status: 'pending' }), true);
  assert.equal(acpInputStreaming({ rawInput: input, status: 'completed' }), false);
  assert.equal(acpInputStreaming({ rawInput: null, status: 'in_progress' }), false);
});

test('a burst larger than one fold slice folds whole, in order, and drops nothing', () => {
  let pending = null;
  const store = createAcpStore({ schedule: (flush) => { pending = flush; return () => { if (pending === flush) pending = null; }; } });
  store.register(snapshot('a1', { seq: 1 }));
  // Far more events than one fold slice holds. Whether a frame folds one slice or more is
  // the frame's 8ms budget, so this asserts what the reader can see: at every frame the
  // conversation is a whole-piece prefix of the stream, and the end holds it all once.
  const total = FOLD_SLICE_EVENTS * 3 + 7;
  const piece = (index) => `〔${index}〕`.padEnd(4096, '·');
  const whole = Array.from({ length: total }, (_, index) => piece(index)).join('');
  for (let index = 0; index < total; index += 1) store.push(chunk('a1', index + 2, 'live', piece(index)));
  assert.equal(store.get('a1').snapshot.seq, 1, '帧到来前不应用');
  const replyOf = () => store.get('a1').snapshot.timeline.find((item) => item.kind === 'message')?.text ?? '';
  const frames = [];
  for (let frame = 0; frame < 20; frame += 1) {
    store.flush();
    const reply = replyOf();
    frames.push(reply.length);
    assert.equal(reply, whole.slice(0, reply.length), '每帧结束时缓冲的前缀逐字一致：不缺、不重、不乱序');
    assert.equal(reply.length % 4096, 0, '上一帧停在完整片段之后');
    if (reply.length === whole.length) break;
  }
  assert.ok(frames.length < 20, '突发可以被折叠完');
  for (let index = 1; index < frames.length; index += 1) assert.ok(frames[index] > frames[index - 1], '每帧只增不减');
  assert.equal(replyOf(), whole, '最终内容逐字完整且只出现一次');
  assert.equal(store.get('a1').snapshot.seq, total + 1);
  assert.equal(pending, null, '全部折叠后不再排帧');
});

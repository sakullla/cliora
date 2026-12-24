import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acpCardAnswerable,
  acpIsLive,
  acpNeedsLogin,
  acpOpenAccesses,
  acpOpenElicitations,
  acpProtocolLoginMethods,
  acpPendingCount,
  acpResumeKey,
  acpRow,
  acpStateKey,
  acpTerminal,
  acpTurnActive,
  acpTurnKey,
  applyAcpEvent,
  applyAcpEvents,
} from '../../src/features/sessions/acpSession.ts';
import { launchInteraction, preferredYoloAvailable } from '../../src/types/native.ts';

function snapshot(overrides = {}) {
  return {
    id: 'a1', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', interaction: 'acp',
    state: 'ready', nativeSessionId: 'native-1', resume: 'none', authError: null, timeline: [], pending: [], grants: [], terminals: [], plan: [], commands: [],
    config: { modes: null, options: [], models: null }, info: { title: null, updatedAt: null, usage: null },
    agent: {
      protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [],
    },
    diagnostics: [], lastTurnReason: '', endReason: '', seq: 1, ...overrides,
  };
}

function chunk(seq, messageId, text, extra = {}) {
  return { sessionId: 'a1', seq, kind: 'chunk', messageId, role: 'agent', text, truncated: false, turnId: 'turn-1', subagent: null, ...extra };
}

function tool(id, overrides = {}) {
  return {
    id: `tool:${id}`, callId: id, title: id, toolKind: 'other', status: 'pending', content: [], locations: [], rawInput: null,
    turnId: 'turn-1', subagent: null, permission: null, ...overrides,
  };
}

function start(overrides = {}) {
  return applyAcpEvent(undefined, { sessionId: 'a1', seq: overrides.seq ?? 1, kind: 'snapshot', snapshot: snapshot(overrides) });
}

const ids = (state) => state.snapshot.timeline.map((item) => `${item.kind}:${item.id}`);

test('a snapshot replaces the whole conversation and a chunk appends to exactly one message', () => {
  const first = start({ seq: 5 });
  assert.equal(first.snapshot.seq, 5);
  const one = applyAcpEvent(first, chunk(6, 'm1', 'he'));
  const two = applyAcpEvent(one, chunk(7, 'm1', 'llo'));
  assert.equal(two.snapshot.timeline.length, 1);
  assert.equal(two.snapshot.timeline[0].kind, 'message');
  assert.equal(two.snapshot.timeline[0].text, 'hello');
  assert.equal(two.snapshot.timeline[0].turnId, 'turn-1');
  assert.equal(two.snapshot.seq, 7);
  // A later snapshot is the truth: it replaces whatever the view folded.
  const replaced = applyAcpEvent(two, { sessionId: 'a1', seq: 8, kind: 'snapshot', snapshot: snapshot({ seq: 8 }) });
  assert.deepEqual(replaced.snapshot.timeline, []);
});

test('an event already applied, or older than the snapshot, is not replayed', () => {
  const state = start({ seq: 5 });
  const once = applyAcpEvent(state, chunk(6, 'm1', 'x'));
  const twice = applyAcpEvent(once, chunk(6, 'm1', 'x'));
  assert.equal(twice, once);
  assert.equal(twice.snapshot.timeline[0].text, 'x');
  const stale = applyAcpEvent(twice, chunk(5, 'm1', 'y'));
  assert.equal(stale.snapshot.timeline[0].text, 'x');
  // Every kind obeys the same rule.
  for (const event of [
    { kind: 'tool', call: tool('c1') },
    { kind: 'item', item: { kind: 'notice', id: 'n1', level: 'info', code: '', text: 'x', turnId: '' } },
    { kind: 'plan', entries: [{ content: 'x', priority: 'low', status: 'pending' }] },
    { kind: 'commands', commands: [{ name: 'x', description: '', hint: null }] },
    { kind: 'config', config: { modes: { currentModeId: 'x', availableModes: [] }, options: [], models: null } },
    { kind: 'info', info: { title: 'x', updatedAt: null, usage: null } },
    { kind: 'pending', pending: ['r1'] },
    { kind: 'terminal', terminal: { terminalId: 't9', command: 'x', cwd: 'C:/work', output: '', truncated: false, exitStatus: null, released: false, subagent: null } },
  ]) {
    assert.equal(applyAcpEvent(once, { sessionId: 'a1', seq: 6, ...event }), once, `${event.kind} 的重复序号必须忽略`);
  }
});

test('replies and tools keep their arrival order and a tool update merges in place', () => {
  let state = start();
  state = applyAcpEvents(state, [
    chunk(2, 'reply-1', '先读文件。'),
    { sessionId: 'a1', seq: 3, kind: 'tool', call: tool('A', { title: '读取', toolKind: 'read', status: 'in_progress' }) },
    chunk(4, 'reply-2', '接着改。'),
    { sessionId: 'a1', seq: 5, kind: 'tool', call: tool('A', { title: '读取', toolKind: 'read', status: 'completed', content: [{ type: 'text', text: '内容', truncated: false }] }) },
    { sessionId: 'a1', seq: 6, kind: 'tool', call: tool('B', { toolKind: 'edit' }) },
  ]);
  assert.deepEqual(ids(state), ['message:reply-1', 'tool:tool:A', 'message:reply-2', 'tool:tool:B']);
  const merged = state.snapshot.timeline[1];
  assert.equal(merged.status, 'completed');
  assert.equal(merged.toolKind, 'read');
  assert.deepEqual(merged.content, [{ type: 'text', text: '内容', truncated: false }]);
  // A chunk for a message that already stands merges where it stands.
  state = applyAcpEvent(state, chunk(7, 'reply-1', '（补充）'));
  assert.deepEqual(ids(state), ['message:reply-1', 'tool:tool:A', 'message:reply-2', 'tool:tool:B']);
  assert.equal(state.snapshot.timeline[0].text, '先读文件。（补充）');
});

test('a generic item is inserted once and replaced in place', () => {
  let state = start();
  state = applyAcpEvent(state, chunk(2, 'm1', 'a'));
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 3, kind: 'item', item: { kind: 'subagent', id: 'subagent:c1', sessionId: 'c1', parent: null, title: '排查', description: null, state: 'running', stopReason: null, summary: '', turnId: 'turn-1' } });
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 4, kind: 'item', item: { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' } });
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 5, kind: 'item', item: { kind: 'subagent', id: 'subagent:c1', sessionId: 'c1', parent: null, title: '排查', description: null, state: 'idle', stopReason: 'end_turn', summary: '完成', turnId: 'turn-1' } });
  assert.deepEqual(ids(state), ['message:m1', 'subagent:subagent:c1', 'turn:turn-1-end']);
  assert.equal(state.snapshot.timeline[1].state, 'idle');
  // A malformed item is not filed anywhere.
  assert.equal(applyAcpEvent(state, { sessionId: 'a1', seq: 6, kind: 'item', item: { kind: 'notice' } }), state);
});

test('plan, commands, config and info replace their own field', () => {
  let state = start();
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 2, kind: 'plan', entries: [{ content: '读', priority: 'high', status: 'completed' }, { content: '改', priority: 'medium', status: 'in_progress' }] });
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 3, kind: 'plan', entries: [{ content: '只剩一步', priority: 'low', status: 'pending' }] });
  assert.deepEqual(state.snapshot.plan.map((entry) => entry.content), ['只剩一步']);
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 4, kind: 'plan', entries: [] });
  assert.deepEqual(state.snapshot.plan, []);
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 5, kind: 'commands', commands: [{ name: 'review', description: '审查', hint: null }] });
  assert.equal(state.snapshot.commands[0].name, 'review');
  const config = { modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: '编码', description: null }] }, options: [], models: null };
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 6, kind: 'config', config });
  assert.equal(state.snapshot.config.modes.currentModeId, 'code');
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 7, kind: 'info', info: { title: '修复登录', updatedAt: null, usage: { used: 10, size: 100, cost: null } } });
  assert.equal(state.snapshot.info.title, '修复登录');
  assert.equal(state.snapshot.info.usage.used, 10);
  assert.equal(state.snapshot.timeline.length, 0, '这些字段都不进入时间线');
});

test('pending decides which cards are answerable and what asks for attention', () => {
  const card = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }] };
  let state = start({ state: 'running' });
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 2, kind: 'tool', call: tool('w', { title: '写入 a.ts', permission: card }) });
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 3, kind: 'pending', pending: ['r1'] });
  assert.equal(acpCardAnswerable(state.snapshot, 'r1'), true);
  assert.equal(acpPendingCount(state.snapshot), 1);
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 4, kind: 'pending', pending: [] });
  assert.equal(acpCardAnswerable(state.snapshot, 'r1'), false, '撤回后的卡不可再回答');
  assert.equal(acpPendingCount(state.snapshot), 0);
  // A closed conversation asks nothing even if a stale id lingers.
  const closed = start({ state: 'closed', pending: ['r9'] });
  assert.equal(acpPendingCount(closed.snapshot), 0);
  assert.equal(acpCardAnswerable(closed.snapshot, 'r9'), false);
});

test('two conversations never share a message, a card or a notice', () => {
  let a = applyAcpEvent(undefined, { sessionId: 'a1', seq: 1, kind: 'snapshot', snapshot: snapshot({ id: 'a1', seq: 1 }) });
  let b = applyAcpEvent(undefined, { sessionId: 'a2', seq: 1, kind: 'snapshot', snapshot: snapshot({ id: 'a2', seq: 1 }) });
  a = applyAcpEvent(a, chunk(2, 'm-a', 'alpha'));
  b = applyAcpEvent(b, { ...chunk(2, 'm-b', 'beta'), sessionId: 'a2' });
  assert.deepEqual(a.snapshot.timeline.map((item) => item.text), ['alpha']);
  assert.deepEqual(b.snapshot.timeline.map((item) => item.text), ['beta']);
});

test('a batch folds in order and an unknown session is not invented', () => {
  const folded = applyAcpEvents(undefined, [
    { sessionId: 'a1', seq: 1, kind: 'snapshot', snapshot: snapshot({ seq: 1 }) },
    chunk(2, 'm1', 'a'),
    chunk(3, 'm1', 'b'),
  ]);
  assert.equal(folded.snapshot.timeline[0].text, 'ab');
  assert.equal(applyAcpEvent(undefined, { ...chunk(2, 'm', 'x'), sessionId: 'a9' }), null);
  assert.equal(applyAcpEvent(undefined, { sessionId: 'a1', seq: 1, kind: 'snapshot', snapshot: snapshot({ id: 'a2' }) }), null);
});

test('the rail row, liveness and the wording tables describe only what the host reported', () => {
  assert.equal(acpIsLive(snapshot({ state: 'running' })), true);
  assert.equal(acpIsLive(snapshot({ state: 'waiting_permission' })), true);
  assert.equal(acpIsLive(snapshot({ state: 'stopping' })), true);
  assert.equal(acpIsLive(snapshot({ state: 'closed' })), false);
  assert.equal(acpIsLive(snapshot({ state: 'failed' })), false);

  assert.equal(acpTurnActive(snapshot({ state: 'stopping' })), true);
  assert.equal(acpTurnActive(snapshot({ state: 'waiting_permission' })), false);
  assert.equal(acpTurnActive(snapshot({ state: 'ready' })), false);

  const live = acpRow(snapshot({ state: 'running' }));
  assert.deepEqual({ id: live.id, toolId: live.toolId, directory: live.directory, running: live.running, exitCode: live.exitCode }, { id: 'a1', toolId: 'codex', directory: 'C:/work', running: true, exitCode: null });
  assert.equal(acpRow(snapshot({ state: 'closed' })).running, false);
  assert.equal(acpRow(snapshot({ state: 'closed' })).exitCode, null);
  const hosted = { projectId: 'remote:folder', hasSshOwner: true, state: 'closed' };
  assert.equal(acpRow(snapshot({ ...hosted, endReason: 'exited' })).connectionState, 'disconnected');
  assert.equal(acpRow(snapshot({ ...hosted, endReason: 'closed' })).connectionState, 'remote_ended');

  assert.equal(acpTurnKey(''), null);
  assert.equal(acpTurnKey('end_turn'), 'sessions.acpTurnEnd');
  assert.equal(acpTurnKey('limit'), 'sessions.acpTurnLimit');
  assert.equal(acpTurnKey('refusal'), 'sessions.acpTurnRefusal');
  assert.equal(acpTurnKey('cancelled'), 'sessions.acpTurnCancelled');
  assert.equal(acpTurnKey('disconnected'), 'sessions.acpTurnDisconnected');
  assert.equal(acpTurnKey('failed'), 'sessions.acpTurnFailed');
  assert.equal(acpTurnKey('unknown'), 'sessions.acpTurnUnknown');
  assert.equal(acpStateKey('waiting_permission'), 'sessions.acpStateWaiting');
  assert.equal(acpResumeKey('none'), null);
  assert.equal(acpResumeKey('loaded'), 'sessions.acpResumeLoaded');
  assert.equal(acpResumeKey('failed'), 'sessions.acpResumeFailed');
  assert.equal(acpResumeKey('unsupported'), 'sessions.acpResumeUnsupported');
});

function terminal(id, overrides = {}) {
  return { terminalId: id, command: 'npm test', cwd: 'C:/work', output: '', truncated: false, exitStatus: null, released: false, subagent: null, ...overrides };
}

function output(seq, terminalId, text, extra = {}) {
  return { sessionId: 'a1', seq, kind: 'terminalOutput', terminalId, text, dropped: 0, truncated: false, exitStatus: null, released: false, ...extra };
}

test('terminal output appends in order, drops exactly what the host dropped and reports exit and release', () => {
  let state = start();
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 2, kind: 'terminal', terminal: terminal('t1') });
  state = applyAcpEvent(state, output(3, 't1', 'hello '));
  state = applyAcpEvent(state, output(4, 't1', 'world'));
  assert.equal(acpTerminal(state.snapshot, 't1').output, 'hello world');
  // The host kept a bounded tail: the view drops the same head after appending.
  state = applyAcpEvent(state, output(5, 't1', '中文!', { dropped: 6, truncated: true }));
  assert.equal(acpTerminal(state.snapshot, 't1').output, 'world中文!');
  assert.equal(acpTerminal(state.snapshot, 't1').truncated, true);
  // A repeated sequence number is not appended twice.
  assert.equal(applyAcpEvent(state, output(5, 't1', '中文!', { dropped: 6, truncated: true })), state);
  state = applyAcpEvent(state, output(6, 't1', '', { exitStatus: { exitCode: 0, signal: null }, truncated: true }));
  assert.deepEqual(acpTerminal(state.snapshot, 't1').exitStatus, { exitCode: 0, signal: null });
  state = applyAcpEvent(state, output(7, 't1', '', { truncated: true, released: true }));
  const released = acpTerminal(state.snapshot, 't1');
  assert.equal(released.released, true);
  assert.deepEqual(released.exitStatus, { exitCode: 0, signal: null }, '释放不抹掉退出码');
  assert.equal(released.output, 'world中文!', '释放后输出仍可读');
  // Output for a terminal the view never saw waits for the next snapshot.
  state = applyAcpEvent(state, output(8, 'ghost', 'x'));
  assert.equal(acpTerminal(state.snapshot, 'ghost'), null);
  assert.equal(state.snapshot.seq, 8);
  // Terminals never enter the timeline.
  assert.equal(state.snapshot.timeline.length, 0);
});

test('an approval card is open only while its request id is pending', () => {
  const access = { kind: 'access', id: 'access-1', accessKind: 'read', path: 'C:/other/a.txt', detail: null, decision: 'pending', requestId: 'access-1-request', diff: null, turnId: 'turn-1', subagent: null };
  let state = start({ state: 'running' });
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 2, kind: 'item', item: access });
  assert.deepEqual(acpOpenAccesses(state.snapshot), [], '没有进入 pending 的卡不可回答');
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 3, kind: 'pending', pending: ['access-1-request'] });
  assert.deepEqual(acpOpenAccesses(state.snapshot).map((item) => item.id), ['access-1']);
  assert.equal(acpPendingCount(state.snapshot), 1, '审批卡计入等你处理');
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 4, kind: 'item', item: { ...access, decision: 'allowed_session', requestId: null } });
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 5, kind: 'pending', pending: [] });
  assert.deepEqual(acpOpenAccesses(state.snapshot), []);
  assert.deepEqual(ids(state), ['access:access-1'], '审批记录原位更新，不重复');
  assert.equal(state.snapshot.timeline[0].decision, 'allowed_session');
});

test('every launch entry point reads YOLO from the interaction the launch will actually get', () => {
  // The terminal has no YOLO arguments, the ACP entry declares the client form.
  const tool = { id: 'cline', launchForm: 'terminal', yoloAvailable: false, acp: { state: 'supported', entry: { executable: 'cline', args: ['--acp'], origin: 'native', yolo: { kind: 'client' } } } };
  const acp = { interaction: 'acp', interactionError: null };
  const terminal = { interaction: 'terminal', interactionError: null };
  assert.equal(launchInteraction(tool, acp), 'acp');
  assert.equal(preferredYoloAvailable(tool, acp), true, '新的本地会话按 ACP 入口的 YOLO 声明');
  assert.equal(preferredYoloAvailable(tool, terminal), false, '终端启动按终端 YOLO 参数');
  // A PTY resume keeps its transport. A new SSH session follows the preference.
  assert.equal(launchInteraction(tool, acp, { resume: true }), 'terminal');
  assert.equal(preferredYoloAvailable(tool, acp, { resume: true }), false);
  assert.equal(preferredYoloAvailable(tool, acp, { remote: true }), true);
  // An unreadable stored preference, a desktop app and a missing tool fall back to the terminal.
  assert.equal(launchInteraction(tool, { interaction: 'acp', interactionError: 'bad' }), 'terminal');
  assert.equal(launchInteraction({ ...tool, launchForm: 'desktop' }, acp), 'terminal');
  assert.equal(preferredYoloAvailable(undefined, acp), false);
  // An ACP entry without a YOLO declaration keeps YOLO off even when the terminal has it.
  const undeclared = { ...tool, yoloAvailable: true, acp: { state: 'supported', entry: { executable: 'cline', args: [], origin: 'native' } } };
  assert.equal(preferredYoloAvailable(undeclared, acp), false);
  assert.equal(preferredYoloAvailable(undeclared, acp, { resume: true }), true);
});

test('an elicitation form is an item in place and counts as pending only while open', () => {
  const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
  const form = (decision, requestId) => ({
    kind: 'elicitation', id: 'elicitation-3', message: '怎么称呼你？', requestedSchema: schema, toolCallId: null,
    decision, requestId, turnId: 'turn-1', subagent: null,
  });
  const begun = applyAcpEvent(start({ state: 'running' }), chunk(2, 'm1', '先问一下'));
  const asked = applyAcpEvents(begun, [
    { sessionId: 'a1', seq: 3, kind: 'item', item: form('pending', 'elicitation-3-request') },
    { sessionId: 'a1', seq: 4, kind: 'pending', pending: ['elicitation-3-request'] },
  ]);
  assert.deepEqual(ids(asked), ['message:m1', 'elicitation:elicitation-3']);
  assert.equal(acpPendingCount(asked.snapshot), 1);
  assert.deepEqual(acpOpenElicitations(asked.snapshot).map((item) => item.id), ['elicitation-3']);
  assert.equal(acpCardAnswerable(asked.snapshot, 'elicitation-3-request'), true);
  // Answered (or withdrawn): replaced in place, no longer open or answerable.
  const answered = applyAcpEvents(asked, [
    { sessionId: 'a1', seq: 5, kind: 'item', item: form('withdrawn', null) },
    { sessionId: 'a1', seq: 6, kind: 'pending', pending: [] },
  ]);
  assert.deepEqual(ids(answered), ['message:m1', 'elicitation:elicitation-3']);
  assert.equal(answered.snapshot.timeline[1].decision, 'withdrawn');
  assert.deepEqual(acpOpenElicitations(answered.snapshot), []);
  assert.equal(acpCardAnswerable(answered.snapshot, 'elicitation-3-request'), false);
  // A replayed older event never reopens it.
  const replayed = applyAcpEvent(answered, { sessionId: 'a1', seq: 3, kind: 'item', item: form('pending', 'elicitation-3-request') });
  assert.equal(replayed.snapshot.timeline[1].decision, 'withdrawn');
});

test('a session waiting for a login offers only protocol methods and reads as waiting', () => {
  const waiting = start({
    state: 'auth_required', nativeSessionId: null, authError: 'Authentication required',
    agent: { ...snapshot().agent, authMethods: [
      { id: 'login', name: '浏览器登录', description: null, type: 'agent' },
      { id: 'tty', name: '终端登录', description: null, type: 'terminal' },
    ] },
  });
  assert.equal(acpNeedsLogin(waiting.snapshot), true);
  assert.equal(acpIsLive(waiting.snapshot), true);
  assert.equal(acpTurnActive(waiting.snapshot), false);
  assert.deepEqual(acpProtocolLoginMethods(waiting.snapshot).map((method) => method.id), ['login']);
  assert.equal(acpStateKey('auth_required'), 'sessions.acpStateLogin');
  const ready = applyAcpEvent(waiting, { sessionId: 'a1', seq: 2, kind: 'snapshot', snapshot: snapshot({ seq: 2 }) });
  assert.equal(acpNeedsLogin(ready.snapshot), false);
  assert.equal(ready.snapshot.authError, null);
});

test('a resume without replay is worded apart from a replayed load', () => {
  assert.equal(acpResumeKey('resumed'), 'sessions.acpResumeResumed');
  assert.equal(acpResumeKey('loaded'), 'sessions.acpResumeLoaded');
  assert.equal(acpResumeKey('none'), null);
});

test('a user message keeps its attachment labels and a chunk-created message has none', () => {
  const labels = [{ type: 'file', name: 'src/main.rs', delivery: 'embedded' }, { type: 'image', name: 'image/png', delivery: null }];
  const sent = applyAcpEvent(start(), {
    sessionId: 'a1', seq: 2, kind: 'item',
    item: { kind: 'message', id: 'turn-2-user', role: 'user', text: '看看', truncated: false, turnId: 'turn-2', subagent: null, attachments: labels },
  });
  assert.deepEqual(sent.snapshot.timeline[0].attachments, labels);
  const replied = applyAcpEvent(sent, chunk(3, 'm9', '好的'));
  assert.equal(replied.snapshot.timeline[1].attachments, undefined);
});

/** The fold before the id index: a linear search per event and a copy per event. */
function referenceFold(current, event) {
  if (event.kind === 'snapshot') return { snapshot: event.snapshot };
  if (!current || event.seq <= current.snapshot.seq) return current;
  const snapshot = current.snapshot;
  const timeline = snapshot.timeline;
  const base = { ...snapshot, seq: event.seq };
  const upsert = (item) => {
    const index = timeline.findIndex((entry) => entry.id === item.id);
    if (index < 0) return [...timeline, item];
    const next = [...timeline];
    next[index] = item;
    return next;
  };
  if (event.kind === 'chunk') {
    const index = timeline.findIndex((entry) => entry.id === event.messageId);
    if (index < 0) {
      return { snapshot: { ...base, timeline: [...timeline, {
        kind: 'message', id: event.messageId, role: event.role, text: event.text, truncated: !!event.truncated, turnId: event.turnId, subagent: event.subagent ?? null,
      }] } };
    }
    const found = timeline[index];
    if (found.kind !== 'message') return { snapshot: { ...base, timeline } };
    const next = [...timeline];
    next[index] = { ...found, text: found.text + event.text, truncated: found.truncated || !!event.truncated };
    return { snapshot: { ...base, timeline: next } };
  }
  if (event.kind === 'tool') return { snapshot: { ...base, timeline: upsert({ kind: 'tool', ...event.call }) } };
  if (event.kind === 'item') return { snapshot: { ...base, timeline: upsert(event.item) } };
  return current;
}

/** A deterministic stream mixing chunks, tools, items, repeated and late sequence
 *  numbers, and a snapshot that trims the timeline part way. */
function stream(seed, count) {
  let state = seed;
  const random = (n) => { state = (state * 1103515245 + 12345) % 2147483648; return state % n; };
  const events = [];
  let seq = 1;
  for (let i = 0; i < count; i += 1) {
    const roll = random(20);
    const at = roll === 0 ? Math.max(1, seq - random(4)) : ++seq;
    if (roll === 1) {
      const kept = [{ kind: 'message', id: `m${random(6)}`, role: 'agent', text: '保留', truncated: false, turnId: 'turn-1', subagent: null }];
      events.push({ sessionId: 'a1', seq: at, kind: 'snapshot', snapshot: snapshot({ seq: at, timeline: kept }) });
    } else if (roll < 12) {
      events.push(chunk(at, `m${random(6)}`, `t${i}`, { truncated: random(9) === 0 }));
    } else if (roll < 17) {
      events.push({ sessionId: 'a1', seq: at, kind: 'tool', call: tool(`c${random(5)}`, { status: random(2) ? 'completed' : 'in_progress', title: `第${i}步` }) });
    } else {
      // An item that reuses a message id cannot take a chunk, exactly as before.
      events.push({ sessionId: 'a1', seq: at, kind: 'item', item: { kind: 'notice', id: random(3) ? `n${random(3)}` : 'm5', level: 'info', code: '', text: `n${i}`, turnId: 'turn-1' } });
    }
  }
  return events;
}

test('the indexed fold matches the linear fold for chunks, tools, items, repeats and trims', () => {
  for (const seed of [1, 7, 42, 2024, 99991]) {
    const events = stream(seed, 400);
    let expected = start();
    let actual = start();
    for (const event of events) {
      expected = referenceFold(expected, event);
      actual = applyAcpEvent(actual, event) ?? actual;
      assert.deepEqual(actual.snapshot, expected.snapshot, `seed ${seed} seq ${event.seq} ${event.kind}`);
    }
  }
});

test('one batch folds exactly like the same events one by one, and leaves its input untouched', () => {
  for (const seed of [3, 11, 77, 512]) {
    const events = stream(seed, 300);
    const initial = applyAcpEvents(start(), [chunk(2, 'm0', '起点'), { sessionId: 'a1', seq: 3, kind: 'tool', call: tool('c0') }]);
    const before = JSON.stringify(initial);
    let oneByOne = initial;
    for (const event of events) oneByOne = applyAcpEvent(oneByOne, event) ?? oneByOne;
    // Split into frames of different sizes, as the store would.
    let batched = initial;
    for (let at = 0; at < events.length; at += 1 + (at % 13)) batched = applyAcpEvents(batched, events.slice(at, at + 1 + (at % 13)));
    const whole = applyAcpEvents(initial, events);
    assert.deepEqual(batched.snapshot, oneByOne.snapshot, `seed ${seed} 分帧`);
    assert.deepEqual(whole.snapshot, oneByOne.snapshot, `seed ${seed} 一帧`);
    assert.equal(JSON.stringify(initial), before, '批处理不改动传入的会话');
  }
  // A batch of only repeated events changes nothing.
  const state = applyAcpEvent(start(), chunk(2, 'm1', 'x'));
  assert.equal(applyAcpEvents(state, [chunk(2, 'm1', 'x'), chunk(1, 'm1', 'y')]), state);
});

test('timelines derived from one base keep their own positions', () => {
  const base = applyAcpEvents(start(), [chunk(2, 'm1', 'a'), chunk(3, 'm2', 'b')]);
  const left = applyAcpEvent(base, chunk(4, 'x', 'L'));
  const right = applyAcpEvent(base, chunk(4, 'y', 'R'));
  const leftAgain = applyAcpEvent(left, chunk(5, 'y', 'L2'));
  const rightAgain = applyAcpEvent(right, chunk(5, 'x', 'R2'));
  const rightMore = applyAcpEvent(rightAgain, chunk(6, 'y', '+'));
  const replaced = applyAcpEvent(base, chunk(4, 'm1', '!'));
  const grown = applyAcpEvent(replaced, chunk(5, 'z', 'Z'));
  assert.deepEqual(ids(base), ['message:m1', 'message:m2']);
  assert.deepEqual(ids(leftAgain), ['message:m1', 'message:m2', 'message:x', 'message:y']);
  assert.deepEqual(ids(rightMore), ['message:m1', 'message:m2', 'message:y', 'message:x']);
  assert.equal(rightMore.snapshot.timeline[2].text, 'R+');
  assert.deepEqual(ids(grown), ['message:m1', 'message:m2', 'message:z']);
  assert.equal(grown.snapshot.timeline[0].text, 'a!');
  // The base itself still reads its own two messages.
  assert.equal(applyAcpEvent(base, chunk(9, 'm2', '?')).snapshot.timeline[1].text, 'b?');
  assert.equal(applyAcpEvent(base, chunk(9, 'x', '?')).snapshot.timeline.length, 3);
});

test('a snapshot rebuilds the positions from its own timeline', () => {
  let state = applyAcpEvents(start(), [chunk(2, 'm1', 'a'), chunk(3, 'm2', 'b'), chunk(4, 'm3', 'c')]);
  // The host trimmed the head: m3 now stands first, m1 is gone.
  const trimmed = [
    { kind: 'message', id: 'm3', role: 'agent', text: 'c', truncated: false, turnId: 'turn-1', subagent: null },
    { kind: 'message', id: 'm2', role: 'agent', text: 'b', truncated: false, turnId: 'turn-1', subagent: null },
  ];
  state = applyAcpEvent(state, { sessionId: 'a1', seq: 5, kind: 'snapshot', snapshot: snapshot({ seq: 5, timeline: trimmed }) });
  state = applyAcpEvents(state, [chunk(6, 'm3', '3'), chunk(7, 'm2', '2'), chunk(8, 'm1', '1')]);
  assert.deepEqual(state.snapshot.timeline.map((item) => `${item.id}=${item.text}`), ['m3=c3', 'm2=b2', 'm1=1']);
  assert.equal(trimmed[0].text, 'c', '快照中的条目不被就地修改');
  assert.equal(trimmed.length, 2, '快照中的时间线不被就地追加');
});

test('a status event replaces only the run state and keeps the history and terminals as they are', () => {
  const timeline = [{ kind: 'message', id: 'm1', role: 'agent', text: '长对话', truncated: false, turnId: 't1', subagent: null }];
  const terminals = [{ terminalId: 'term-1', command: 'npm test', cwd: 'C:/work', output: 'ok', truncated: false, exitStatus: null, released: false }];
  const start = applyAcpEvent(undefined, { sessionId: 'a1', seq: 1, kind: 'snapshot', snapshot: snapshot({ timeline, terminals, state: 'running' }) });
  const background = { known: true, items: [{ kind: 'terminal', id: 'term-1', title: 'npm test', state: 'running', session: null }] };
  const foreground = { state: 'running', stopReason: null, insertion: { state: 'confirmed', messageId: 'u1' } };
  const next = applyAcpEvent(start, {
    sessionId: 'a1', seq: 2, kind: 'status',
    status: { state: 'waiting_permission', foreground, background, pending: ['7'], lastTurnReason: '', endReason: '' },
  });
  assert.equal(next.snapshot.seq, 2);
  assert.equal(next.snapshot.state, 'waiting_permission');
  assert.deepEqual(next.snapshot.background, background);
  assert.deepEqual(next.snapshot.foreground, foreground);
  assert.deepEqual(next.snapshot.pending, ['7']);
  // The history and terminals are the same objects: nothing that renders them changes.
  assert.equal(next.snapshot.timeline, start.snapshot.timeline);
  assert.equal(next.snapshot.terminals, start.snapshot.terminals);
  // A malformed status leaves the conversation as it was, and an older one is ignored.
  assert.equal(applyAcpEvent(next, { sessionId: 'a1', seq: 3, kind: 'status', status: { state: 'ready' } }).snapshot.state, 'waiting_permission');
  assert.equal(applyAcpEvent(next, { sessionId: 'a1', seq: 2, kind: 'status', status: { state: 'ready', foreground, background, pending: [], lastTurnReason: '', endReason: '' } }), next);
});

test('a rekey event renames an item id in place and keeps subsequent updates addressable', () => {
  const sent = applyAcpEvent(start(), {
    sessionId: 'a1', seq: 2, kind: 'item',
    item: { kind: 'message', id: 'turn-1-user', role: 'user', text: '测试', truncated: false, turnId: 'turn-1', subagent: null },
  });
  const renamed = applyAcpEvent(sent, { sessionId: 'a1', seq: 3, kind: 'rekey', from: 'turn-1-user', to: 'srv-msg-9' });
  assert.equal(renamed.snapshot.seq, 3);
  assert.equal(renamed.snapshot.timeline.length, 1);
  assert.equal(renamed.snapshot.timeline[0].id, 'srv-msg-9');
  assert.equal(renamed.snapshot.timeline[0].text, '测试');
  // Subsequent update targeting the new id updates the item in place rather than appending.
  const updated = applyAcpEvent(renamed, {
    sessionId: 'a1', seq: 4, kind: 'item',
    item: { kind: 'message', id: 'srv-msg-9', role: 'user', text: '测试（已确认）', truncated: false, turnId: 'turn-1', subagent: null },
  });
  assert.equal(updated.snapshot.timeline.length, 1);
  assert.equal(updated.snapshot.timeline[0].text, '测试（已确认）');
});

test('createChangedFilesExtractor reuses its result across streaming message chunks', async () => {
  const { createChangedFilesExtractor } = await import('../../src/features/sessions/acp/changedFilesModel.ts');
  const extract = createChangedFilesExtractor();
  const editTool = {
    kind: 'tool',
    id: 'tool-edit-1',
    callId: 'c1',
    title: '编辑 src/app.ts',
    toolKind: 'edit',
    status: 'completed',
    locations: [{ path: 'src/app.ts' }],
    content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\nconst b = 3;\n' }],
    turnId: 't1',
    subagent: null,
  };
  const reply1 = { kind: 'message', id: 'm1', role: 'agent', text: '正在', truncated: false, turnId: 't1', subagent: null };
  const reply2 = { kind: 'message', id: 'm1', role: 'agent', text: '正在输出更多文字', truncated: false, turnId: 't1', subagent: null };
  const first = extract([editTool, reply1]);
  assert.equal(first.length, 1);
  assert.equal(first[0].added, 2);
  assert.equal(first[0].removed, 1);
  const second = extract([editTool, reply2]);
  assert.equal(second, first, '流式文本增量未改变工具条目时应直接复用缓存结果引用');
  const editTool2 = { ...editTool, id: 'tool-edit-2', callId: 'c2', content: [{ type: 'diff', path: 'src/b.ts', oldText: '', newText: 'x\n' }] };
  const third = extract([editTool, reply2, editTool2]);
  assert.notEqual(third, first);
  assert.equal(third.length, 2);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAcpEvent } from '../../src/features/sessions/acpSession.ts';
import { createAcpStore, frameScheduler } from '../../src/features/sessions/acpStore.ts';
import { createAcpTerminalRegistry, hasAcpRenderCache, readTimelineAnchor, readViewMemory, writeHighlight, writeTimelineAnchor, writeViewMemory } from '../../src/features/sessions/acp/acpRenderCache.ts';

function snapshot(id, overrides = {}) {
  return {
    id, toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', interaction: 'acp',
    state: 'ready', nativeSessionId: 'native-1', resume: 'none', authError: null, timeline: [], pending: [], grants: [], terminals: [], plan: [], commands: [],
    config: { modes: null, options: [], models: null }, info: { title: null, updatedAt: null, usage: null },
    agent: {
      protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [],
    },
    diagnostics: [], lastTurnReason: '', endReason: '', seq: 1, ...overrides,
  };
}

function chunk(sessionId, seq, messageId, text) {
  return { sessionId, seq, kind: 'chunk', messageId, role: 'agent', text, truncated: false, turnId: 'turn-1', subagent: null };
}

/** A scheduler the test drives: `frame()` runs the flush the store asked for. */
function manualFrames() {
  let pending = null;
  let requested = 0;
  return {
    schedule(flush) {
      requested += 1;
      pending = flush;
      return () => { if (pending === flush) pending = null; };
    },
    frame() {
      const flush = pending;
      pending = null;
      flush?.();
    },
    get requested() { return requested; },
  };
}

function counter(store, id) {
  const calls = { count: 0 };
  store.subscribe(id, () => { calls.count += 1; });
  return calls;
}

test('events of one frame are folded together, once, exactly as one by one', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('a1', { seq: 1 }));
  const seen = counter(store, 'a1');
  const events = [
    chunk('a1', 2, 'm1', 'he'),
    chunk('a1', 3, 'm1', 'llo'),
    { sessionId: 'a1', seq: 4, kind: 'tool', call: { id: 'tool:c1', callId: 'c1', title: '读', toolKind: 'read', status: 'pending', content: [], locations: [], rawInput: null, turnId: 'turn-1', subagent: null, permission: null } },
    chunk('a1', 3, 'm1', 'llo'),
    chunk('a1', 2, 'm1', 'late'),
    { sessionId: 'a1', seq: 5, kind: 'item', item: { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' } },
    chunk('a1', 6, 'm2', '好'),
  ];
  for (const event of events) store.push(event);
  assert.equal(frames.requested, 1, '一帧只排一次');
  assert.equal(store.get('a1').snapshot.seq, 1, '帧到来前不应用');
  assert.equal(seen.count, 0);
  frames.frame();
  assert.equal(seen.count, 1, '一帧只通知一次');
  let expected = applyAcpEvent(undefined, { sessionId: 'a1', seq: 1, kind: 'snapshot', snapshot: snapshot('a1', { seq: 1 }) });
  for (const event of events) expected = applyAcpEvent(expected, event) ?? expected;
  assert.deepEqual(store.get('a1').snapshot, expected.snapshot);
  assert.deepEqual(store.get('a1').snapshot.timeline.map((item) => item.id), ['m1', 'tool:c1', 'turn-1-end', 'm2']);
  assert.equal(store.get('a1').snapshot.timeline[0].text, 'hello');
});

test('only the subscribers of an updated session are notified', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('a1'));
  store.register(snapshot('a2'));
  const one = counter(store, 'a1');
  const two = counter(store, 'a2');
  let summaries = 0;
  store.subscribeSummaries(() => { summaries += 1; });
  const before = store.summaries();
  const quiet = store.get('a2');
  store.push(chunk('a1', 2, 'm1', 'x'));
  store.push(chunk('a1', 3, 'm1', 'y'));
  frames.frame();
  assert.equal(one.count, 1);
  assert.equal(two.count, 0, '未更新的会话不通知');
  assert.equal(store.get('a2'), quiet, '未更新的会话对象不变');
  assert.equal(summaries, 0, '流式输出不改变摘要');
  assert.equal(store.summaries(), before, '摘要引用不变');
  // A repeated event changes nothing and notifies no one.
  store.push(chunk('a1', 3, 'm1', 'y'));
  frames.frame();
  assert.equal(one.count, 1);
  // A state or title change reaches the summary subscribers.
  store.push({ sessionId: 'a2', seq: 2, kind: 'info', info: { title: '修复登录', updatedAt: null, usage: null } });
  store.push({
    sessionId: 'a2',
    seq: 3,
    kind: 'tool',
    call: {
      id: 'tool:c1',
      callId: 'c1',
      title: 'Run tests',
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      rawInput: null,
      capabilities: [],
      turnId: 'turn-1',
      subagent: null,
      permission: { requestId: 'r1', turnId: 'turn-1', options: [] },
    },
  });
  store.push({ sessionId: 'a2', seq: 4, kind: 'pending', pending: ['r1'] });
  frames.frame();
  assert.equal(two.count, 1);
  assert.equal(one.count, 1);
  assert.equal(summaries, 1);
  assert.notEqual(store.summaries(), before);
  assert.deepEqual(store.summaries().get('a2'), {
    id: 'a2', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', state: 'ready', pendingCount: 1, attentionKind: 'approval', title: '修复登录',
    hasSshOwner: undefined, endReason: '',
    // The summary carries the one phase every surface words the same way (R21).
    phase: { phase: 'idle', labelKey: 'sessions.stateIdle', action: 'send' },
    // Whether the conversation approves without asking, and may switch it (ADR-9).
    autoApprove: false, autoApproveToggle: false,
  });
  assert.equal(store.summaries().get('a1'), before.get('a1'), '其他会话的摘要对象沿用');
});

test('acpSummary filters orphaned pending ids and notifies subscribers when timeline pending cards open, change kind, or settle (R8)', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('a1', { state: 'ready', pending: ['ghost-1'], timeline: [] }));
  assert.equal(store.summaries().get('a1')?.pendingCount, 0);
  assert.equal(store.summaries().get('a1')?.attentionKind, null);

  let summaryNotifications = 0;
  store.subscribeSummaries(() => { summaryNotifications += 1; });

  // Adding an unrelated orphan pending id while ready keeps summary unchanged (no ghost badge).
  store.push({ sessionId: 'a1', seq: 2, kind: 'pending', pending: ['ghost-1', 'ghost-2'] });
  frames.frame();
  assert.equal(summaryNotifications, 0);
  assert.equal(store.summaries().get('a1')?.pendingCount, 0);
  assert.equal(store.summaries().get('a1')?.attentionKind, null);

  // When a real pending elicitation arrives matching a pending id, summary updates immediately.
  const elicitation = {
    kind: 'elicitation',
    id: 'el-1',
    mode: 'form',
    message: '请选择方案',
    requestedSchema: { type: 'object', properties: {} },
    toolCallId: null,
    elicitationId: null,
    url: null,
    site: null,
    detail: null,
    decision: 'pending',
    requestId: 'ghost-2',
    turnId: 'turn-1',
    subagent: null,
  };
  store.push({ sessionId: 'a1', seq: 3, kind: 'item', item: elicitation });
  frames.frame();
  assert.equal(summaryNotifications, 1);
  assert.equal(store.summaries().get('a1')?.pendingCount, 1);
  assert.equal(store.summaries().get('a1')?.attentionKind, 'question');

  // Settling the card in the timeline clears pendingCount & attentionKind even if snapshot.pending still holds a stale id.
  store.push({ sessionId: 'a1', seq: 4, kind: 'item', item: { ...elicitation, decision: 'accepted', requestId: null } });
  frames.frame();
  assert.equal(summaryNotifications, 2);
  assert.equal(store.summaries().get('a1')?.pendingCount, 0);
  assert.equal(store.summaries().get('a1')?.attentionKind, null);
});

test('a register applies the earlier buffered events first and keeps a newer conversation', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('a1', { seq: 1 }));
  store.push(chunk('a1', 5, 'm1', '新'));
  // An older read arrives after the events: the folded newer state stays.
  store.register(snapshot('a1', { seq: 3 }));
  assert.equal(store.get('a1').snapshot.seq, 5);
  assert.equal(store.get('a1').snapshot.timeline[0].text, '新');
  frames.frame();
  assert.equal(store.get('a1').snapshot.seq, 5, '缓冲区已在注册时清空');
  store.register(snapshot('a1', { seq: 9 }));
  assert.equal(store.get('a1').snapshot.seq, 9);
  assert.deepEqual(store.get('a1').snapshot.timeline, []);
});

test('an unknown session is known only through a snapshot', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.push(chunk('a9', 2, 'm', 'x'));
  assert.equal(store.known('a9'), false);
  frames.frame();
  assert.equal(store.has('a9'), false, '片段不凭空建立会话');
  store.push({ sessionId: 'a9', seq: 3, kind: 'snapshot', snapshot: snapshot('a9', { seq: 3 }) });
  assert.equal(store.known('a9'), true, '缓冲区中的快照算作已知');
  assert.equal(store.has('a9'), false);
  frames.frame();
  assert.equal(store.has('a9'), true);
  assert.equal(store.summaries().get('a9').id, 'a9');
});

test('a retired session is deleted and never comes back', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('a1'));
  store.register(snapshot('a2'));
  const one = counter(store, 'a1');
  let summaries = 0;
  store.subscribeSummaries(() => { summaries += 1; });
  store.push(chunk('a1', 2, 'm1', '缓冲中'));
  store.retire('a1');
  assert.equal(store.get('a1'), undefined);
  assert.equal(store.has('a1'), false);
  assert.equal(store.summaries().has('a1'), false);
  assert.equal(store.retired('a1'), true);
  assert.equal(one.count, 1, '订阅者得知会话已删除');
  assert.equal(summaries, 1);
  frames.frame();
  assert.equal(store.get('a1'), undefined, '缓冲的事件随会话一起丢弃');
  // A late list read, a late snapshot event or chunk does not put it back.
  store.register(snapshot('a1', { seq: 9 }));
  store.push({ sessionId: 'a1', seq: 10, kind: 'snapshot', snapshot: snapshot('a1', { seq: 10 }) });
  frames.frame();
  assert.equal(store.has('a1'), false);
  assert.deepEqual([...store.summaries().keys()], ['a2']);
  // Retiring what was never held only marks it.
  const quiet = store.summaries();
  store.retire('a7');
  assert.equal(store.summaries(), quiet);
});

test('a session whose events cannot be applied keeps its state and does not hold back the others', () => {
  const frames = manualFrames();
  const reports = [];
  const store = createAcpStore({ schedule: frames.schedule, onFoldError: (id, error) => reports.push([id, String(error?.message ?? error)]) });
  for (const id of ['a1', 'a2', 'a3']) store.register(snapshot(id));
  const one = counter(store, 'a1');
  const two = counter(store, 'a2');
  const three = counter(store, 'a3');
  const broken = store.get('a2');
  store.push(chunk('a1', 2, 'm1', '第一'));
  // A malformed event: reading it throws while it is applied.
  store.push({ sessionId: 'a2', get seq() { throw new Error('坏事件'); }, kind: 'chunk' });
  store.push(chunk('a3', 2, 'm1', '第三'));
  frames.frame();
  assert.equal(store.get('a1').snapshot.timeline[0].text, '第一');
  assert.equal(store.get('a3').snapshot.timeline[0].text, '第三', '同一帧中排在后面的会话照常应用');
  assert.equal(one.count, 1);
  assert.equal(three.count, 1, '其他会话照常收到通知');
  assert.equal(two.count, 0);
  assert.equal(store.get('a2'), broken, '出错的会话保持原状态');
  assert.deepEqual(reports, [['a2', '坏事件']], '错误被报告而不是吞掉');
  assert.equal(store.foldFailures(), 1);
  // Its next valid event applies normally.
  store.push(chunk('a2', 2, 'm1', '恢复'));
  frames.frame();
  assert.equal(store.get('a2').snapshot.timeline[0].text, '恢复');
  assert.equal(two.count, 1);
  assert.equal(store.foldFailures(), 1);
});

test('retiring a session drops its view cache with it', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('c1'));
  store.register(snapshot('c2'));
  for (const id of ['c1', 'c2']) {
    writeViewMemory(id, 'process:p1', true);
    writeHighlight(id, 'let a = 1;', 'ts', [{ text: 'let a = 1;', className: '' }]);
    writeTimelineAnchor(id, { following: false, key: 'u1', offset: 12 });
  }
  store.retire('c1');
  assert.equal(hasAcpRenderCache('c1'), false);
  assert.equal(readViewMemory('c1', 'process:p1'), undefined);
  assert.equal(readTimelineAnchor('c1'), null);
  assert.equal(readViewMemory('c2', 'process:p1'), true, '其他会话的缓存保留');
  assert.deepEqual(readTimelineAnchor('c2'), { following: false, key: 'u1', offset: 12 });
});

test('the default scheduler flushes without a frame', async () => {
  const store = createAcpStore();
  store.register(snapshot('a1'));
  store.push(chunk('a1', 2, 'm1', 'x'));
  // Node has no animation frames: the fallback timer drains the buffer.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(store.get('a1').snapshot.timeline[0].text, 'x');
  store.dispose();
});

test('out-of-order buffered events sort by seq so an earlier ready status is not dropped by a higher seq info event', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  store.register(snapshot('a1', { seq: 1, state: 'running' }));
  // Higher-seq info arrives before lower-seq status(ready) within the same frame.
  store.push({ sessionId: 'a1', seq: 4, kind: 'info', info: { title: '任务标题', updatedAt: null, usage: null } });
  store.push({
    sessionId: 'a1',
    seq: 3,
    kind: 'status',
    status: {
      state: 'ready',
      foreground: { state: 'idle', stopReason: 'end_turn', insertion: { state: 'confirmed', messageId: 'm1', idempotencyKey: null } },
      background: { known: false, items: [] },
      pending: [],
      lastTurnReason: 'end_turn',
      endReason: '',
    },
  });
  frames.frame();
  assert.equal(store.get('a1').snapshot.state, 'ready');
  assert.equal(store.get('a1').snapshot.info.title, '任务标题');
  assert.equal(store.get('a1').snapshot.seq, 4);
});

test('status updates propagate stoppingSince into snapshot and clear it when leaving stopping (ADR-12)', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule });
  const fg = { state: 'unknown', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } };
  const bg = { known: false, items: [] };
  store.register(snapshot('a1', { seq: 1, state: 'running', stoppingSince: null }));

  store.push({
    sessionId: 'a1',
    seq: 2,
    kind: 'status',
    status: { state: 'stopping', foreground: fg, background: bg, pending: [], lastTurnReason: '', endReason: '', stoppingSince: 1_700_000_000_000 },
  });
  frames.frame();
  assert.equal(store.get('a1').snapshot.state, 'stopping');
  assert.equal(store.get('a1').snapshot.stoppingSince, 1_700_000_000_000);

  // Repeated stopping status keeps the timestamp continuous.
  store.push({
    sessionId: 'a1',
    seq: 3,
    kind: 'status',
    status: { state: 'stopping', foreground: fg, background: bg, pending: [], lastTurnReason: '', endReason: '', stoppingSince: 1_700_000_000_000 },
  });
  frames.frame();
  assert.equal(store.get('a1').snapshot.stoppingSince, 1_700_000_000_000);

  // Leaving stopping clears stoppingSince back to null.
  store.push({
    sessionId: 'a1',
    seq: 4,
    kind: 'status',
    status: { state: 'ready', foreground: fg, background: bg, pending: [], lastTurnReason: 'cancelled', endReason: '', stoppingSince: null },
  });
  frames.frame();
  assert.equal(store.get('a1').snapshot.state, 'ready');
  assert.equal(store.get('a1').snapshot.stoppingSince, null);
});

test('createAcpTerminalRegistry preserves notifications across StrictMode double-sync and advances version under rolling buffer cap (R4)', () => {
  const t1Initial = { terminalId: 'term-1', command: 'npm test', output: 'AAAA', truncated: false, exitStatus: null, released: false };
  const t2Initial = { terminalId: 'term-2', command: 'cargo check', output: 'ok', truncated: false, exitStatus: null, released: false };
  const registry = createAcpTerminalRegistry([t1Initial, t2Initial]);

  let t1Notifies = 0;
  let t2Notifies = 0;
  const unsub1 = registry.subscribe('term-1', () => { t1Notifies += 1; });
  const unsub2 = registry.subscribe('term-2', () => { t2Notifies += 1; });

  const v1Initial = registry.versionOf('term-1');
  const v2Initial = registry.versionOf('term-2');
  assert.ok(v1Initial > 0 && v2Initial > 0);

  // Simulate React StrictMode double render before commit: sync() runs twice with the same new array.
  const t1Next = { ...t1Initial, output: 'AAAABBBB' };
  const nextList = [t1Next, t2Initial];
  assert.deepEqual(registry.sync(nextList), ['term-1']);
  assert.deepEqual(registry.sync(nextList), []);
  // Neither subscriber fires until effect flush().
  assert.equal(t1Notifies, 0);
  assert.equal(t2Notifies, 0);
  registry.flush();
  assert.equal(t1Notifies, 1, 'StrictMode double-sync must still notify changed terminal on flush');
  assert.equal(t2Notifies, 0, 'Untouched terminal subscriber must not be notified');
  const v1AfterAppend = registry.versionOf('term-1');
  assert.ok(v1AfterAppend > v1Initial);
  assert.equal(registry.versionOf('term-2'), v2Initial);

  // Simulate rolling tail retention cap where dropped head bytes equal appended tail bytes
  // so term.output.length stays identical while content changes.
  const t1Rolled = { ...t1Next, output: 'BBBBCCCC', truncated: true };
  assert.equal(t1Rolled.output.length, t1Next.output.length);
  registry.sync([t1Rolled, t2Initial]);
  registry.flush();
  assert.equal(t1Notifies, 2);
  assert.equal(t2Notifies, 0);
  const v1AfterRoll = registry.versionOf('term-1');
  assert.ok(v1AfterRoll > v1AfterAppend, 'versionOf must advance even when output.length is unchanged');

  // Second rolling chunk with identical length AND already-truncated flag still advances version.
  const t1Rolled2 = { ...t1Rolled, output: 'CCCCDDDD', truncated: true };
  assert.equal(t1Rolled2.output.length, t1Rolled.output.length);
  registry.sync([t1Rolled2, t2Initial]);
  registry.flush();
  assert.equal(t1Notifies, 3);
  assert.ok(registry.versionOf('term-1') > v1AfterRoll);
  assert.equal(registry.get('term-1')?.output, 'CCCCDDDD');

  // Removing term-1 notifies subscriber and resets version to 0.
  registry.sync([t2Initial]);
  registry.flush();
  assert.equal(t1Notifies, 4);
  assert.equal(registry.versionOf('term-1'), 0);
  assert.equal(registry.get('term-1'), undefined);

  // Flushing again with no changes is a no-op.
  registry.flush();
  assert.equal(t1Notifies, 4);
  assert.equal(t2Notifies, 0);
  unsub1();
  unsub2();
});

test('the seqs a window holds leave out a conversation whose events were lost, until it is read again', () => {
  const frames = manualFrames();
  const store = createAcpStore({ schedule: frames.schedule, onFoldError() {} });
  store.register(snapshot('a1', { seq: 4 }));
  store.register(snapshot('a2', { seq: 7 }));
  assert.deepEqual(store.held(), { a1: 4, a2: 7 });
  const broken = { sessionId: 'a1', seq: 5, get kind() { throw new Error('unreadable'); } };
  store.push(broken);
  frames.frame();
  store.push(chunk('a1', 6, 'm1', 'later'));
  frames.frame();
  assert.deepEqual(store.held(), { a2: 7 });
  store.register(snapshot('a1', { seq: 6 }));
  assert.deepEqual(store.held(), { a1: 6, a2: 7 });
  store.retire('a2');
  assert.deepEqual(store.held(), { a1: 6 });
});

test('an expensive frame leaves the same time free before the next one', async (t) => {
  const saved = { document: globalThis.document, frame: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  t.after(() => Object.assign(globalThis, { document: saved.document, requestAnimationFrame: saved.frame, cancelAnimationFrame: saved.cancel }));
  Object.assign(globalThis, { document: { hidden: false }, requestAnimationFrame: (run) => setTimeout(run, 1), cancelAnimationFrame: clearTimeout });
  const flushed = (work) => new Promise((resolve) => {
    frameScheduler(() => { const until = performance.now() + work; while (performance.now() < until); resolve(performance.now()); });
  });
  const expensive = await flushed(100);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setImmediate(resolve));
  const cheap = await flushed(0);
  assert.ok(cheap - expensive >= 90, `${cheap - expensive} ms`);
});

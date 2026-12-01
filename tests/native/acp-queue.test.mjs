import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18next from 'i18next';
import {
  acpQueueSending, beginAcpSend, clearAcpQueue, dispatchAcpHead, endAcpSend, enqueueAcpPrompt, failAcpEntry, moveAcpEntry, nextQueueAction, pauseAcpQueue,
  queueCopyText, queuePreview, readAcpQueue, readAcpQueueSchedule, resumeAcpQueue, sendAcpEntryNext, stepAcpQueue, subscribeAcpQueue,
  editAcpEntry, takeAcpEntry, trackAcpQueue, turnEndsAfter, updateAcpEntry,
} from '../../src/features/sessions/acp/acpQueue.ts';
import {
  bindAcpImages, expectAcpImages, imageFileName, migrateAcpImagesOnTimelineChange, readAcpImages,
  rekeyAcpImages, releaseAcpImages, subscribeAcpImages, userMessageIds,
} from '../../src/features/sessions/acp/acpImageCache.ts';
import { createAcpStore } from '../../src/features/sessions/acpStore.ts';
import { translationResources } from '../../src/i18n/catalog.ts';

const queued = (...flags) => flags.map((immediate) => (immediate ? { immediate: true } : {}));
const base = { paused: false, turnEnd: null, idle: true, inFlight: false, login: false, live: true };

test('a normal turn end sends the head; the next waits for its own turn', () => {
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false, false), turnEnd: 'end_turn' }), { kind: 'send' });
  // The turn end is seen before the session settles: it waits until idle.
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: 'end_turn', idle: false }), { kind: 'none' });
  // A paused queue keeps waiting.
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: 'end_turn', paused: true }), { kind: 'none' });
  assert.deepEqual(nextQueueAction({ ...base, items: [], turnEnd: 'end_turn' }), { kind: 'none' });
});

test('a cancelled turn sends only the prompt that asked to be sent now', () => {
  assert.deepEqual(nextQueueAction({ ...base, items: queued(true, false), turnEnd: 'cancelled' }), { kind: 'send' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(true), turnEnd: 'cancelled', paused: true }), { kind: 'send' });
  // A plain stop never sends the queue on its own: it stays (paused, so it is not stuck).
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false, false), turnEnd: 'cancelled' }), { kind: 'pause', reason: 'cancelled' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: 'cancelled', paused: true }), { kind: 'none' });
});

test('failed, refused, limited, disconnected and unknown turn ends pause the queue', () => {
  for (const reason of ['failed', 'refusal', 'limit', 'disconnected', 'unknown']) {
    assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: reason }), { kind: 'pause', reason }, reason);
    assert.deepEqual(nextQueueAction({ ...base, items: queued(true), turnEnd: reason }), { kind: 'pause', reason }, `${reason} (now)`);
    assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: reason, paused: true }), { kind: 'none' }, `${reason} (paused)`);
  }
});

test('a login never sends: it pauses the queue, and continuing is up to the person', () => {
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), login: true, idle: false }), { kind: 'pause', reason: 'login' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), login: true, turnEnd: 'end_turn' }), { kind: 'pause', reason: 'login' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), login: true, paused: true }), { kind: 'none' });
  // Logged in again: still paused, nothing goes out until "continue".
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), paused: true }), { kind: 'none' });
});

test('a pausing turn end applies even while a sent prompt is still in flight', () => {
  for (const reason of ['failed', 'refusal', 'limit', 'disconnected', 'unknown']) {
    assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: reason, inFlight: true }), { kind: 'pause', reason }, reason);
  }
  // A plain stop pauses too; the stop a "send now" asked for waits for the send to settle.
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: 'cancelled', inFlight: true }), { kind: 'pause', reason: 'cancelled' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(true), turnEnd: 'cancelled', inFlight: true }), { kind: 'none' });
});

test('one prompt in flight at a time, and none while a turn runs or the session ended', () => {
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), turnEnd: 'end_turn', inFlight: true }), { kind: 'none' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), inFlight: true }), { kind: 'none' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), idle: false }), { kind: 'none' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), live: false, turnEnd: 'end_turn' }), { kind: 'none' });
});

test('idle and not paused, the head goes out at once: a queue is never left waiting for nothing', () => {
  // "Continue sending" on an idle session, or a session that settled without a turn end.
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false) }), { kind: 'send' });
  assert.deepEqual(nextQueueAction({ ...base, items: queued(false), paused: true }), { kind: 'none' });
  // "Send now" on a paused, idle queue sends that prompt.
  assert.deepEqual(nextQueueAction({ ...base, items: queued(true), paused: true }), { kind: 'send' });
});

test('the queue store is per session: order, send now, edit, failure, pause, resume and close', () => {
  const id = 'queue-store-1';
  const other = 'queue-store-2';
  let notified = 0;
  const stop = subscribeAcpQueue(id, () => { notified += 1; });
  const first = enqueueAcpPrompt(id, { text: '第一条', attachments: [] });
  const second = enqueueAcpPrompt(id, { text: '第二条', attachments: [{ id: 'f', type: 'file', name: 'a.ts', path: 'a.ts' }] });
  enqueueAcpPrompt(other, { text: '别的会话', attachments: [] });
  assert.deepEqual(readAcpQueue(id).items.map((item) => item.text), ['第一条', '第二条']);
  assert.equal(readAcpQueue(other).items.length, 1);
  assert.equal(notified, 2);

  // Send now moves the entry to the front as the only "now" prompt.
  sendAcpEntryNext(id, second.id);
  assert.deepEqual(readAcpQueue(id).items.map((item) => [item.text, !!item.immediate]), [['第二条', true], ['第一条', false]]);
  const now = enqueueAcpPrompt(id, { text: '更急', attachments: [] }, true);
  assert.deepEqual(readAcpQueue(id).items.map((item) => [item.text, !!item.immediate]), [['更急', true], ['第二条', false], ['第一条', false]]);

  // Pausing drops the "now" mark; resuming clears the pause and its reason.
  pauseAcpQueue(id);
  assert.equal(readAcpQueue(id).paused, true);
  assert.equal(readAcpQueue(id).items.some((item) => item.immediate), false);
  const taken = takeAcpEntry(id, now.id);
  assert.equal(taken?.text, '更急');
  failAcpEntry(id, taken, 'agent 拒绝');
  assert.deepEqual(readAcpQueue(id), { items: readAcpQueue(id).items, paused: true, error: 'agent 拒绝' });
  assert.equal(readAcpQueue(id).items[0].text, '更急');
  resumeAcpQueue(id);
  assert.equal(readAcpQueue(id).paused, false);
  assert.equal(readAcpQueue(id).error, '');

  // Emptied, the queue starts over: no leftover pause for the next prompt.
  pauseAcpQueue(id);
  for (const item of readAcpQueue(id).items) takeAcpEntry(id, item.id);
  enqueueAcpPrompt(id, { text: '新的', attachments: [] });
  assert.equal(readAcpQueue(id).paused, false);
  assert.equal(takeAcpEntry(id, first.id), null);

  clearAcpQueue(id);
  assert.equal(readAcpQueue(id).items.length, 0);
  assert.equal(readAcpQueue(other).items.length, 1);
  clearAcpQueue(other);
  stop();
});

test('the queue is ordered by hand: one entry moves one place, the ends stay put, and the head is what goes next', () => {
  const id = 'queue-order';
  const a = enqueueAcpPrompt(id, { text: 'A', attachments: [] });
  const b = enqueueAcpPrompt(id, { text: 'B', attachments: [] });
  const c = enqueueAcpPrompt(id, { text: 'C', attachments: [] });
  const order = () => readAcpQueue(id).items.map((item) => item.text);
  assert.deepEqual(order(), ['A', 'B', 'C']);

  // Down one, then up one: back where it was. Neither end moves anywhere.
  moveAcpEntry(id, a.id, 1);
  assert.deepEqual(order(), ['B', 'A', 'C']);
  moveAcpEntry(id, a.id, -1);
  assert.deepEqual(order(), ['A', 'B', 'C']);
  moveAcpEntry(id, a.id, -1);
  moveAcpEntry(id, c.id, 1);
  moveAcpEntry(id, 'no-such-entry', 1);
  assert.deepEqual(order(), ['A', 'B', 'C']);

  // Moving a later entry to the head changes what the next turn sends.
  moveAcpEntry(id, c.id, -1);
  moveAcpEntry(id, c.id, -1);
  assert.deepEqual(order(), ['C', 'A', 'B']);
  assert.deepEqual(nextQueueAction({ ...base, items: readAcpQueue(id).items, turnEnd: 'end_turn' }), { kind: 'send' });
  assert.deepEqual(readAcpQueue(id).items.map((item) => item.text), ['C', 'A', 'B']);
  assert.equal(takeAcpEntry(id, c.id)?.text, 'C');
  assert.deepEqual(order(), ['A', 'B']);

  // Reordering never marks a prompt "now": only "send now" does, and it keeps its own entry.
  moveAcpEntry(id, b.id, -1);
  assert.deepEqual(order(), ['B', 'A']);
  assert.equal(readAcpQueue(id).items.some((item) => item.immediate), false);
  sendAcpEntryNext(id, a.id);
  assert.deepEqual(readAcpQueue(id).items.map((item) => [item.text, !!item.immediate]), [['A', true], ['B', false]]);
  // The marked prompt keeps its mark whichever way the entries around it move; a
  // normal turn end still sends the head, and the mark does not jump to another entry.
  moveAcpEntry(id, b.id, 1);
  moveAcpEntry(id, a.id, 1);
  assert.deepEqual(readAcpQueue(id).items.map((item) => [item.text, !!item.immediate]), [['B', false], ['A', true]]);
  assert.deepEqual(nextQueueAction({ ...base, items: readAcpQueue(id).items, turnEnd: 'end_turn' }), { kind: 'send' });
  assert.deepEqual(readAcpQueue(id).items.filter((item) => item.immediate).map((item) => item.text), ['A']);
  clearAcpQueue(id);
  assert.equal(b.text, 'B');
});

/* The scheduler (stepAcpQueue) keeps what it handled and what is in flight in the store:
   a view only reports what the session shows, so one mounted later judges by the record. */
const end = (turn, reason) => ({ id: `${turn}-end`, reason });
const ready = (turns) => ({ turns, turnBusy: false, canSend: true, login: false, live: true });
const running = (turns) => ({ turns, turnBusy: true, canSend: true, login: false, live: true });

/** Hands the head to a host that answers only when the returned release is called. */
function heldDispatch(id, turns) {
  let release;
  const sent = [];
  const done = dispatchAcpHead(id, turns, (entry) => {
    sent.push(entry.text);
    return new Promise((resolve, reject) => { release = (error) => (error ? reject(new Error(error)) : resolve()); });
  }, (error) => error.message);
  return { sent, done, release: (error) => { release(error); return done; } };
}

test('turn ends after a handled one; a trimmed handled end leaves every remaining end newer', () => {
  const turns = [end('t1', 'end_turn'), end('t2', 'failed'), end('t3', 'end_turn')];
  assert.deepEqual(turnEndsAfter(turns, null).map((turn) => turn.id), ['t1-end', 't2-end', 't3-end']);
  assert.deepEqual(turnEndsAfter(turns, 't2-end').map((turn) => turn.id), ['t3-end']);
  assert.deepEqual(turnEndsAfter(turns, 't3-end'), []);
  assert.deepEqual(turnEndsAfter(turns.slice(2), 't1-end').map((turn) => turn.id), ['t3-end']);
});

test('a failed turn end that arrives while the head is still being sent pauses the queue; nothing else goes out', async () => {
  for (const reason of ['failed', 'refusal', 'limit', 'disconnected', 'unknown']) {
    const id = `sched-inflight-${reason}`;
    const turns = [];
    trackAcpQueue(id, turns);
    enqueueAcpPrompt(id, { text: 'A', attachments: [] });
    enqueueAcpPrompt(id, { text: 'B', attachments: [] });
    // Turn 1 (running when A and B were queued) ends normally: A goes out.
    turns.push(end('t1', 'end_turn'));
    assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'send' });
    const send = heldDispatch(id, [...turns]);
    assert.deepEqual(send.sent, ['A']);
    assert.equal(acpQueueSending(id), true);
    // A's turn runs and ends with `reason` before the host answered the send.
    turns.push(end('t2', reason));
    assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'pause', reason }, reason);
    assert.equal(readAcpQueue(id).paused, true);
    // The host answers: the queue stays paused and B is not sent.
    assert.equal(await send.release(), true);
    assert.equal(acpQueueSending(id), false);
    assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'none' });
    assert.deepEqual(readAcpQueue(id).items.map((item) => item.text), ['B']);
    assert.equal(readAcpQueue(id).paused, true);
    clearAcpQueue(id);
  }
});

test('a normal turn end that arrives while the head is being sent is handled once: the next prompt goes out once', async () => {
  const id = 'sched-inflight-end';
  const turns = [];
  trackAcpQueue(id, turns);
  for (const text of ['A', 'B', 'C']) enqueueAcpPrompt(id, { text, attachments: [] });
  turns.push(end('t1', 'end_turn'));
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'send' });
  const first = heldDispatch(id, [...turns]);
  // A second step meanwhile (another render) never sends again.
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'none' });
  assert.equal(beginAcpSend(id, turns), false);
  turns.push(end('t2', 'end_turn'));
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'none' });
  assert.equal(readAcpQueueSchedule(id).handledTurnId, 't2-end');
  await first.release();
  // A's turn ended normally: B goes out, exactly once.
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'send' });
  const second = heldDispatch(id, [...turns]);
  assert.deepEqual(second.sent, ['B']);
  await second.release();
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'none' });
  assert.deepEqual(stepAcpQueue(id, running(turns)), { kind: 'none' });
  assert.deepEqual(readAcpQueue(id).items.map((item) => item.text), ['C']);
  clearAcpQueue(id);
});

test('a refused send puts the head back paused and frees the session for the next send', async () => {
  const id = 'sched-refused';
  trackAcpQueue(id, []);
  enqueueAcpPrompt(id, { text: 'A', attachments: [] });
  assert.deepEqual(stepAcpQueue(id, ready([])), { kind: 'send' });
  const send = heldDispatch(id, []);
  assert.equal(await send.release('额度已用完'), false);
  assert.deepEqual(readAcpQueue(id), { items: readAcpQueue(id).items, paused: true, error: '额度已用完' });
  assert.equal(readAcpQueue(id).items[0].text, 'A');
  assert.deepEqual(readAcpQueueSchedule(id).inFlight, null);
  assert.equal(beginAcpSend(id, []), true);
  endAcpSend(id, false);
  clearAcpQueue(id);
});

test('a turn end that arrived while no view was mounted is acted on when one mounts again, and only once', () => {
  const id = 'sched-remount';
  const turns = [end('t0', 'end_turn')];
  // First seen: the turn end it already had is history.
  trackAcpQueue(id, turns);
  enqueueAcpPrompt(id, { text: 'A', attachments: [] });
  assert.deepEqual(stepAcpQueue(id, running(turns)), { kind: 'none' });
  // Unmounted: turn 1 fails meanwhile. Mounted again: the record, not the timeline as
  // it is now, decides what is new.
  turns.push(end('t1', 'failed'));
  assert.equal(trackAcpQueue(id, turns).handledTurnId, 't0-end');
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'pause', reason: 'failed' });
  assert.equal(readAcpQueue(id).paused, true);
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'none' });
  // "Continue sending" on the idle session: mounted again, the old failure is not
  // applied a second time, so the head goes out.
  resumeAcpQueue(id);
  trackAcpQueue(id, turns);
  assert.deepEqual(stepAcpQueue(id, ready(turns)), { kind: 'send' });
  clearAcpQueue(id);
  assert.equal(readAcpQueueSchedule(id), null);
});

test('an ended session first seen has nothing to schedule; a closed one leaves no record behind', () => {
  const id = 'sched-ended';
  assert.deepEqual(stepAcpQueue(id, { ...ready([end('t1', 'failed')]), live: false }), { kind: 'none' });
  assert.equal(readAcpQueueSchedule(id), null);
  trackAcpQueue(id, []);
  assert.equal(beginAcpSend(id, []), true);
  let notified = 0;
  const stop = subscribeAcpQueue(id, () => { notified += 1; });
  clearAcpQueue(id);
  // The answer to a send of a closed session changes nothing.
  endAcpSend(id, true);
  assert.equal(readAcpQueueSchedule(id), null);
  assert.equal(notified, 0);
  stop();
});

test('queue previews are one line, and "copy all" separates prompts by a blank line', () => {
  assert.equal(queuePreview('  第一行\n第二行  '), '第一行 第二行');
  assert.equal(queuePreview('x'.repeat(200), 10), `${'x'.repeat(9)}…`);
  assert.equal(queueCopyText([{ text: 'a\nb' }, { text: 'c' }]), 'a\nb\n\nc');
});

test('a pasted picture has no name of its own; a file name is kept', () => {
  assert.equal(imageFileName('image/png'), null);
  assert.equal(imageFileName('image'), null);
  assert.equal(imageFileName(''), null);
  assert.equal(imageFileName('photo.jpg'), 'photo.jpg');
  const ids = userMessageIds([
    { kind: 'message', id: 'u1', role: 'user', text: 'a', truncated: false, turnId: 't1', subagent: null },
    { kind: 'message', id: 'u2', role: 'user', text: 'b', truncated: false, turnId: 't2', subagent: 'sub' },
    { kind: 'message', id: 'm1', role: 'agent', text: 'c', truncated: false, turnId: 't1', subagent: null },
  ]);
  assert.deepEqual([...ids], ['u1']);
});

test('English process counts use singular and plural forms; Chinese reads the same', async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'en', fallbackLng: 'zh', resources: translationResources, interpolation: { escapeValue: false } });
  assert.equal(i18n.t('sessions.acpProcessSummary', { count: 1 }), 'Work · 1 step');
  assert.equal(i18n.t('sessions.acpProcessSummary', { count: 3 }), 'Work · 3 steps');
  assert.equal(i18n.t('sessions.acpProcessFiles', { count: 1 }), '1 file changed');
  assert.equal(i18n.t('sessions.acpProcessFiles', { count: 2 }), '2 files changed');
  assert.equal(i18n.t('sessions.acpProcessEarlier', { count: 1 }), '1 earlier step');
  assert.equal(i18n.t('sessions.acpQueueAttachments', { count: 1 }), '1 attachment');
  await i18n.changeLanguage('zh');
  assert.equal(i18n.t('sessions.acpProcessSummary', { count: 1 }), '工作过程 · 1 步');
  assert.equal(i18n.t('sessions.acpProcessFiles', { count: 2 }), '改动 2 个文件');
});

test('an entry edited in place keeps its place and attachments, and the queue waits at it until it is saved', async () => {
  const id = 'edit-in-place';
  clearAcpQueue(id);
  const picture = { id: 'img', type: 'image', name: 'shot.png', mimeType: 'image/png', dataBase64: 'AA==' };
  const first = enqueueAcpPrompt(id, { text: '甲', attachments: [picture] });
  const second = enqueueAcpPrompt(id, { text: '乙', attachments: [] });
  editAcpEntry(id, first.id);
  assert.equal(readAcpQueue(id).items[0].editing, true);
  // Opening another closes the first without changing it.
  editAcpEntry(id, second.id);
  assert.deepEqual(readAcpQueue(id).items.map((item) => [item.text, !!item.editing]), [['甲', false], ['乙', true]]);
  editAcpEntry(id, first.id);
  // A head being edited is neither sent nor skipped.
  assert.deepEqual(nextQueueAction({ ...base, items: readAcpQueue(id).items, turnEnd: 'end_turn' }), { kind: 'none' });
  assert.equal(await dispatchAcpHead(id, [], async () => { throw new Error('must not send'); }, String), false);
  assert.equal(readAcpQueue(id).items.length, 2);
  // A pausing end still pauses while the head is edited.
  assert.deepEqual(nextQueueAction({ ...base, items: readAcpQueue(id).items, turnEnd: 'failed' }), { kind: 'pause', reason: 'failed' });
  // Saving keeps the place, the id and the attachments; the head can go out again.
  updateAcpEntry(id, first.id, '甲（改）');
  const items = readAcpQueue(id).items;
  assert.deepEqual(items.map((item) => item.text), ['甲（改）', '乙']);
  assert.equal(items[0].id, first.id);
  assert.deepEqual(items[0].attachments, [picture]);
  assert.equal(items[0].editing, undefined);
  assert.deepEqual(nextQueueAction({ ...base, items, turnEnd: 'end_turn' }), { kind: 'send' });
  // Taking an entry out (into the input) closes its editor.
  editAcpEntry(id, second.id);
  assert.equal(takeAcpEntry(id, second.id)?.editing, undefined);
  clearAcpQueue(id);
});

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeStoreSnapshot(id, seq, timeline, extra = {}) {
  return {
    id,
    toolId: 'codex',
    projectId: null,
    directory: '/work/repo',
    mode: 'normal',
    interaction: 'acp',
    state: 'running',
    nativeSessionId: 'native-1',
    resume: 'none',
    authError: null,
    timeline,
    pending: [],
    grants: [],
    terminals: [],
    omittedTerminalIds: [],
    plans: [],
    plan: [],
    commands: [],
    config: { modes: null, options: [], models: null },
    info: { title: null, updatedAt: null, usage: null },
    agent: {
      protocolVersion: 2,
      agentInfo: null,
      promptCapabilities: { image: true, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false },
      loadSession: false,
      authMethods: [],
      systemPrompt: { append: false, override: false },
      logout: false,
    },
    connection: { preference: 'auto', requested: 2, version: 2, generation: 1, transport: 'stdio', target: 'local', downgrade: null, limits: [] },
    foreground: { state: 'running', stopReason: null, insertion: { state: 'sent', messageId: null, idempotencyKey: null } },
    background: { known: false, items: [] },
    media: [],
    diagnostics: [],
    lastTurnReason: '',
    endReason: '',
    seq,
    services: { kind: 'local', fs: false, terminal: false, files: true, reason: null },
    transport: { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
    ...extra,
  };
}

test('acpImageCache migrates cached previews on explicit rekey and timeline rekey', () => {
  const sessionId = 'img-rekey-direct';
  let notified = 0;
  const stop = subscribeAcpImages(() => { notified += 1; });

  const localUser = {
    kind: 'message',
    id: 'turn-1-user',
    role: 'user',
    text: '看图 [图片 1]',
    truncated: false,
    turnId: 'turn-1',
    subagent: null,
    attachments: [{ type: 'image', name: 'image/png', delivery: null }],
  };
  expectAcpImages(sessionId, new Set(), [{ name: 'shot.png', mimeType: 'image/png', dataBase64: TINY_PNG }]);
  bindAcpImages(sessionId, [localUser]);
  const initial = readAcpImages(sessionId, 'turn-1-user');
  assert.equal(initial.length, 1);
  assert.equal(initial[0].name, 'shot.png');

  assert.equal(rekeyAcpImages(sessionId, 'turn-1-user', 'srv-msg-1'), true);
  assert.equal(readAcpImages(sessionId, 'turn-1-user').length, 0);
  assert.equal(readAcpImages(sessionId, 'srv-msg-1')[0].url, initial[0].url);
  assert.ok(notified >= 2);

  // Timeline-based migration matches by turnId when confirmedMessageId is absent.
  const prev = [{ ...localUser, id: 'srv-msg-1' }];
  const next = [{ ...localUser, id: 'srv-msg-2' }];
  assert.equal(migrateAcpImagesOnTimelineChange(sessionId, prev, next), true);
  assert.equal(readAcpImages(sessionId, 'srv-msg-1').length, 0);
  assert.equal(readAcpImages(sessionId, 'srv-msg-2')[0].url, initial[0].url);

  releaseAcpImages(sessionId);
  assert.equal(readAcpImages(sessionId, 'srv-msg-2').length, 0);
  stop();
});

test('acpStore migrates cached user images when ACP v2 snapshot rekeys turn-N-user and releases on retire', () => {
  const sessionId = 'img-rekey-store';
  const store = createAcpStore({ schedule: (flush) => { flush(); return () => {}; } });
  const provisional = {
    kind: 'message',
    id: 'turn-1-user',
    role: 'user',
    text: '分析 [图片 1]',
    truncated: false,
    turnId: 'turn-1',
    subagent: null,
    attachments: [{ type: 'image', name: 'image/png', delivery: null }],
  };
  const confirmed = { ...provisional, id: 'msg-v2-confirmed' };

  store.register(makeStoreSnapshot(sessionId, 1, [provisional]));
  expectAcpImages(sessionId, new Set(), [{ name: 'diagram.png', mimeType: 'image/png', dataBase64: TINY_PNG }]);
  bindAcpImages(sessionId, store.get(sessionId).snapshot.timeline);
  const originalUrl = readAcpImages(sessionId, 'turn-1-user')[0]?.url;
  assert.ok(originalUrl);

  // Snapshot event arrives with the confirmed server messageId: cache migrates automatically.
  store.push({
    sessionId,
    seq: 2,
    kind: 'snapshot',
    snapshot: makeStoreSnapshot(sessionId, 2, [confirmed], {
      foreground: { state: 'running', stopReason: null, insertion: { state: 'confirmed', messageId: 'msg-v2-confirmed', idempotencyKey: null } },
    }),
  });
  store.flush();
  assert.equal(readAcpImages(sessionId, 'turn-1-user').length, 0);
  assert.equal(readAcpImages(sessionId, 'msg-v2-confirmed')[0]?.url, originalUrl);

  // Registering a newer snapshot that rekeys again also migrates cleanly.
  store.register(makeStoreSnapshot(sessionId, 3, [{ ...confirmed, id: 'msg-v2-final' }]));
  assert.equal(readAcpImages(sessionId, 'msg-v2-final')[0]?.url, originalUrl);

  // Retiring the session revokes and forgets cached images.
  store.retire(sessionId);
  assert.equal(readAcpImages(sessionId, 'msg-v2-final').length, 0);
  store.dispose();
});

test('trimmed earlier turn cached image never hijacks a later turn confirmedMessageId or mismatched turnId', () => {
  const sessionId = 'img-rekey-trimmed';
  const store = createAcpStore({ schedule: (flush) => { flush(); return () => {}; } });
  const turn1User = {
    kind: 'message',
    id: 'turn-1-user',
    role: 'user',
    text: '第一轮图 [图片 1]',
    truncated: false,
    turnId: 'turn-1',
    subagent: null,
    attachments: [{ type: 'image', name: 'image/png', delivery: null }],
  };
  const turn2User = {
    kind: 'message',
    id: 'turn-2-user',
    role: 'user',
    text: '第二轮图 [图片 1]',
    truncated: false,
    turnId: 'turn-2',
    subagent: null,
    attachments: [{ type: 'image', name: 'image/png', delivery: null }],
  };

  // Turn 1 binds its cached image, then gets trimmed from the timeline.
  store.register(makeStoreSnapshot(sessionId, 1, [turn1User]));
  expectAcpImages(sessionId, new Set(), [{ name: 'old-turn.png', mimeType: 'image/png', dataBase64: TINY_PNG }]);
  bindAcpImages(sessionId, store.get(sessionId).snapshot.timeline);
  const oldUrl = readAcpImages(sessionId, 'turn-1-user')[0]?.url;
  assert.ok(oldUrl);

  // Snapshot seq 2: Turn 1 was trimmed; Turn 2 provisional user message arrives and binds its own image.
  store.register(makeStoreSnapshot(sessionId, 2, [turn2User]));
  expectAcpImages(sessionId, new Set(), [{ name: 'new-turn.png', mimeType: 'image/png', dataBase64: TINY_PNG }]);
  bindAcpImages(sessionId, store.get(sessionId).snapshot.timeline);
  const newUrl = readAcpImages(sessionId, 'turn-2-user')[0]?.url;
  assert.ok(newUrl);
  assert.notEqual(newUrl, oldUrl);

  // Snapshot seq 3: Turn 2 is rekeyed to msg-srv-2 with confirmedMessageId.
  // Stale turn-1-user (absent from previousTimeline) MUST NOT hijack msg-srv-2!
  const turn2Confirmed = { ...turn2User, id: 'msg-srv-2' };
  store.push({
    sessionId,
    seq: 3,
    kind: 'snapshot',
    snapshot: makeStoreSnapshot(sessionId, 3, [turn2Confirmed], {
      foreground: { state: 'running', stopReason: null, insertion: { state: 'confirmed', messageId: 'msg-srv-2', idempotencyKey: null } },
    }),
  });
  store.flush();
  assert.equal(readAcpImages(sessionId, 'msg-srv-2')[0]?.url, newUrl);
  assert.equal(readAcpImages(sessionId, 'msg-srv-2')[0]?.name, 'new-turn.png');
  assert.equal(readAcpImages(sessionId, 'turn-2-user').length, 0);

  // Mismatched non-empty turnId must never match even with identical text and image attachments.
  const turn3Other = { ...turn2Confirmed, id: 'msg-srv-3', turnId: 'turn-3' };
  assert.equal(migrateAcpImagesOnTimelineChange(sessionId, [turn2Confirmed], [turn3Other], 'msg-srv-3'), false);
  assert.equal(readAcpImages(sessionId, 'msg-srv-3').length, 0);
  assert.equal(readAcpImages(sessionId, 'msg-srv-2')[0]?.url, newUrl);

  store.retire(sessionId);
  store.dispose();
});

test('new R4-R6 i18n plural keys resolve cleanly in English and Chinese', async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'en', fallbackLng: 'zh', resources: translationResources, interpolation: { escapeValue: false } });
  assert.equal(i18n.t('sessions.acpChangedFilesSummary', { count: 1 }), '1 file changed');
  assert.equal(i18n.t('sessions.acpChangedFilesSummary', { count: 4 }), '4 files changed');
  assert.equal(i18n.t('sessions.acpDiffDrawerStepCount', { count: 1 }), '1 edit');
  assert.equal(i18n.t('sessions.acpDiffDrawerStepCount', { count: 3 }), '3 edits');
  assert.equal(i18n.t('sessions.acpSubagentSteps', { count: 1 }), '1 step');
  assert.equal(i18n.t('sessions.acpSubagentSteps', { count: 5 }), '5 steps');
  assert.equal(i18n.t('sessions.acpProcessFailedHint', { count: 1 }), '1 failed step (expand to view)');
  assert.equal(i18n.t('sessions.acpProcessFailedHint', { count: 2 }), '2 failed steps (expand to view)');
  await i18n.changeLanguage('zh');
  assert.equal(i18n.t('sessions.acpChangedFilesSummary', { count: 3 }), '改动 3 个文件');
  assert.equal(i18n.t('sessions.acpSubagentSteps', { count: 2 }), '2 步');
});

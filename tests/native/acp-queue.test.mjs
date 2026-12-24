import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18next from 'i18next';
import {
  EMPTY_QUEUE, acpQueueSending, beginAcpSend, composerAttachments, endAcpSend, queueCopyText, queueOf, queuePreview, queuedLabels, subscribeAcpSending,
} from '../../src/features/sessions/acp/acpQueue.ts';
import {
  bindAcpImages, expectAcpImages, imageFileName, migrateAcpImagesOnTimelineChange, readAcpImages,
  rekeyAcpImages, releaseAcpImages, subscribeAcpImages, userMessageIds,
} from '../../src/features/sessions/acp/acpImageCache.ts';
import { createAcpStore } from '../../src/features/sessions/acpStore.ts';
import { translationResources } from '../../src/i18n/catalog.ts';


// The scheduling rules live with the session host (src-tauri/src/acp/queue.rs and, over
// SSH, remote-agent/src/acp_owner.py) and are tested there. The view reads the queue from
// the snapshot and only guards its own direct sends.
test('the view reads the queue from the snapshot; a snapshot without one has none', () => {
  assert.equal(queueOf(undefined), EMPTY_QUEUE);
  assert.equal(queueOf({}), EMPTY_QUEUE);
  const queue = { items: [{ id: 'q1', text: 'later', attachments: [] }], paused: true, error: '' };
  assert.equal(queueOf({ queue }), queue);
});

test('a direct send holds the session until the host answers, in every view', () => {
  let heard = 0;
  const stop = subscribeAcpSending('s-direct', () => { heard += 1; });
  assert.equal(beginAcpSend('s-direct'), true);
  assert.equal(acpQueueSending('s-direct'), true);
  assert.equal(beginAcpSend('s-direct'), false);
  assert.equal(beginAcpSend('s-other'), true);
  endAcpSend('s-direct');
  endAcpSend('s-other');
  assert.equal(acpQueueSending('s-direct'), false);
  assert.equal(heard, 2);
  stop();
});

test('a prompt taken out of the queue goes back into the input with its attachments and names', () => {
  const labels = queuedLabels([
    { id: 'a', type: 'image', name: '图片 1', mimeType: 'image/png', dataBase64: 'AAAA', size: 3 },
    { id: 'b', type: 'file', name: 'notes.md', path: '/work/notes.md' },
  ]);
  assert.deepEqual(labels, [{ kind: 'image', name: '图片 1' }, { kind: 'file', name: 'notes.md' }]);
  const back = composerAttachments([
    { type: 'image', mimeType: 'image/png', dataBase64: 'AAAA' },
    { type: 'file', path: '/work/notes.md' },
  ], labels);
  assert.equal(back[0].type, 'image');
  assert.equal(back[0].name, '图片 1');
  assert.equal(back[0].index, 1);
  assert.equal(back[0].dataBase64, 'AAAA');
  assert.equal(back[1].type, 'file');
  assert.equal(back[1].path, '/work/notes.md');
  assert.notEqual(back[0].id, back[1].id);
  // Restored unnamed queued images receive sequential 1-based indices.
  const unnamed = composerAttachments([
    { type: 'image', mimeType: 'image/png', dataBase64: 'AAAA' },
    { type: 'image', mimeType: 'image/png', dataBase64: 'BBBB' },
  ], []);
  assert.equal(unnamed[0].index, 1);
  assert.equal(unnamed[1].index, 2);
  // Without labels a file is named after its path.
  assert.equal(composerAttachments([{ type: 'file', path: 'C:\\work\\a.ts' }], [])[0].name, 'a.ts');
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

test('trimming a turn revokes its images and preserves later v2 rekeys', async () => {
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
  assert.equal(readAcpImages(sessionId, 'turn-1-user').length, 0);
  await assert.rejects(fetch(oldUrl));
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
  assert.equal(readAcpImages(sessionId, 'msg-srv-2').length, 0);
  await assert.rejects(fetch(newUrl));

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

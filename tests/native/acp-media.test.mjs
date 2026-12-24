import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  carriesInboundImage,
  createAcpMediaStore,
  decodeMedia,
  inboundMediaOf,
  mediaFailure,
  mediaFailureMessage,
} from '../../src/features/sessions/acp/acpMediaModel.ts';

// R25: 用户与工具图片可靠显示。这些用例驱动界面同一个媒体仓库：每次按 mediaId 只读一次、
// 成功后的 URL 不因快照/增量/切换提前回收、关闭会话才回收，且失败一定给出可说的原因。

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** A URL host that hands out stable fake URLs and remembers what was given back. */
function urlHost() {
  let next = 0;
  const revoked = [];
  const created = [];
  return {
    revoked,
    created,
    create(mimeType, bytes) {
      const url = `blob:fixture/${++next}`;
      created.push({ url, mimeType, length: bytes.length });
      return url;
    },
    revoke(url) { revoked.push(url); },
  };
}

/** Reads answered by a list of payloads, counted per (session, media). */
function reader(answers) {
  const reads = [];
  return {
    reads,
    read(sessionId, mediaId) {
      reads.push([sessionId, mediaId]);
      const answer = answers[`${sessionId}/${mediaId}`] ?? answers[mediaId];
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(answer ?? { mimeType: 'image/png', dataBase64: PNG });
    },
  };
}

function media(id, overrides = {}) {
  return {
    id,
    kind: 'image',
    mimeType: 'image/png',
    size: 68,
    messageId: null,
    toolCallId: null,
    source: 'tool',
    available: true,
    reason: null,
    ...overrides,
  };
}

const settled = async (store, sessionId, mediaId) => {
  store.request(sessionId, mediaId);
  for (let index = 0; index < 50 && store.read(sessionId, mediaId)?.status === 'loading'; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return store.read(sessionId, mediaId);
};

test('a picture with no record at all is a stated missing original, not a pass', () => {
  assert.deepEqual(mediaFailure(null), { code: 'missing' });
});

test('every reason a record cannot be shown maps to one code and one sentence', () => {
  assert.equal(mediaFailure(undefined).code, 'missing');
  assert.equal(mediaFailure(media('m1', { available: false, reason: 'oversize' })).code, 'oversize');
  assert.equal(mediaFailure(media('m1', { available: false, reason: 'unsupported' })).code, 'unsupported');
  assert.equal(mediaFailure(media('m1', { available: false, reason: 'undecodable' })).code, 'undecodable');
  assert.equal(mediaFailure(media('m1', { available: false, reason: 'empty' })).code, 'empty');
  // A host that says "not available" without saying why is still explained, not blank.
  assert.equal(mediaFailure(media('m1', { available: false, reason: null })).code, 'not-reported');
  assert.equal(mediaFailure(media('m1', { available: false, reason: 'something-new' })).code, 'not-reported');
  // Held bytes are read, so they are not a failure.
  assert.equal(mediaFailure(media('m1')), null);

  const key = (failure) => {
    const message = mediaFailureMessage(failure);
    assert.ok(message.key.startsWith('sessions.acpImage'), message.key);
    return message.key;
  };
  assert.equal(key({ code: 'missing' }), 'sessions.acpImageReasonNotProvided');
  assert.equal(key({ code: 'not-reported' }), 'sessions.acpImageReasonNotProvided');
  assert.equal(key({ code: 'oversize' }), 'sessions.acpImageReasonOversize');
  assert.equal(key({ code: 'unsupported' }), 'sessions.acpImageReasonUnsupported');
  assert.equal(key({ code: 'undecodable' }), 'sessions.acpImageReasonUndecodable');
  assert.equal(key({ code: 'empty' }), 'sessions.acpImageReasonEmpty');
  assert.equal(key({ code: 'load' }), 'sessions.acpImageReasonLoad');
  // A read failure keeps the host's words as an argument, not as a path of our own.
  assert.deepEqual(mediaFailureMessage({ code: 'load', detail: '读取失败' }), {
    key: 'sessions.acpImageReasonLoadDetail',
    options: { reason: '读取失败' },
  });
});

test('base64 that is not base64 decodes to nothing instead of a broken picture', () => {
  assert.equal(decodeMedia('%%%not-base64%%%'), null);
  const bytes = decodeMedia(PNG);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length, atob(PNG).length);
});

test('a picture is read once, kept while the session lives, and only closed with it', async () => {
  const host = urlHost();
  const source = reader({});
  const store = createAcpMediaStore(source.read, host);

  const view = await settled(store, 'a1', 'm1');
  assert.equal(view.status, 'ready');
  assert.equal(view.url, 'blob:fixture/1');
  assert.deepEqual(host.created, [{ url: 'blob:fixture/1', mimeType: 'image/png', length: atob(PNG).length }]);
  assert.deepEqual(source.reads, [['a1', 'm1']]);

  // A snapshot, an increment or a session switch asks again: the same URL, no new read.
  store.request('a1', 'm1');
  store.request('a1', 'm1');
  assert.deepEqual(source.reads, [['a1', 'm1']]);
  assert.equal(store.read('a1', 'm1').url, 'blob:fixture/1');
  assert.equal(host.revoked.length, 0);

  // A record is per conversation: the same id in another session is its own read.
  const other = await settled(store, 'a2', 'm1');
  assert.equal(other.url, 'blob:fixture/2');
  assert.deepEqual(source.reads, [['a1', 'm1'], ['a2', 'm1']]);

  store.release('a1');
  assert.deepEqual(host.revoked, ['blob:fixture/1']);
  assert.equal(store.read('a1', 'm1'), null);
  assert.equal(store.held('a1'), 0);
  // The other conversation's picture was not pulled out from under it.
  assert.equal(store.read('a2', 'm1').url, 'blob:fixture/2');
  assert.equal(store.held('a2'), 1);
  // Closing twice does not give the same URL back twice.
  store.release('a1');
  assert.deepEqual(host.revoked, ['blob:fixture/1']);
});

test('one read at a time: asking twice while the bytes are in flight reads once', async () => {
  let release;
  const reads = [];
  const store = createAcpMediaStore((sessionId, mediaId) => {
    reads.push([sessionId, mediaId]);
    return new Promise((resolve) => { release = () => resolve({ mimeType: 'image/png', dataBase64: PNG }); });
  }, urlHost());
  store.request('a1', 'm1');
  store.request('a1', 'm1');
  assert.equal(store.read('a1', 'm1').status, 'loading');
  assert.deepEqual(reads, [['a1', 'm1']]);
  release();
  for (let index = 0; index < 50 && store.read('a1', 'm1').status === 'loading'; index += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.read('a1', 'm1').status, 'ready');
  assert.equal(reads.length, 1);
});

test('a read that fails says why, keeps the host’s words and holds no URL', async () => {
  const host = urlHost();
  const source = reader({ m1: new Error('该媒体原始数据未随会话提供') });
  const store = createAcpMediaStore(source.read, host);
  const view = await settled(store, 'a1', 'm1');
  assert.deepEqual(view, { status: 'failed', failure: { code: 'load', detail: '该媒体原始数据未随会话提供' } });
  assert.equal(host.created.length, 0);
  // Nothing is retried by itself: a failed read stays a stated reason for the session,
  // so a thumbnail that re-mounts does not hammer the host or lose the explanation.
  store.request('a1', 'm1');
  assert.equal(store.read('a1', 'm1').failure.code, 'load');
  assert.deepEqual(source.reads, [['a1', 'm1']]);
});

test('bytes that decode into nothing become a diagnostic placeholder, not a blank frame', async () => {
  const host = urlHost();
  const store = createAcpMediaStore(reader({ m1: { mimeType: 'image/png', dataBase64: '%%%' } }).read, host);
  const view = await settled(store, 'a1', 'm1');
  assert.deepEqual(view, { status: 'failed', failure: { code: 'undecodable' } });
  assert.equal(host.created.length, 0);
});

test('a picture the browser then refused is given back and its reason kept', async () => {
  const host = urlHost();
  const store = createAcpMediaStore(reader({}).read, host);
  await settled(store, 'a1', 'm1');
  store.fail('a1', 'm1', { code: 'undecodable' });
  assert.deepEqual(host.revoked, ['blob:fixture/1']);
  assert.deepEqual(store.read('a1', 'm1'), { status: 'failed', failure: { code: 'undecodable' } });
});

test('an inbound picture is bound to the reply it arrived with, by message id alone', () => {
  const media = (id, overrides = {}) => ({
    id, kind: 'image', mimeType: 'image/png', size: 68, messageId: null, toolCallId: null,
    source: 'inbound', available: true, reason: null, ...overrides,
  });
  const records = [
    media('m-reply-1', { messageId: 'reply-1' }),
    media('m-reply-2', { messageId: 'reply-2' }),
    // Bound to the same message, but sent by the person or returned by a tool: not inbound.
    media('m-user', { source: 'user', messageId: 'reply-1' }),
    media('m-tool', { source: 'tool', messageId: 'reply-1', toolCallId: 't1' }),
    // No message: a record that cannot be placed is never guessed onto a reply.
    media('m-unbound', { messageId: null }),
  ];
  assert.deepEqual(inboundMediaOf(records, 'reply-1').map((record) => record.id), ['m-reply-1']);
  assert.deepEqual(inboundMediaOf(records, 'reply-2').map((record) => record.id), ['m-reply-2']);
  assert.deepEqual(inboundMediaOf(records, 'reply-3'), []);
  assert.deepEqual(inboundMediaOf(null, 'reply-1'), []);
  assert.deepEqual(inboundMediaOf(undefined, 'reply-1'), []);
  assert.deepEqual(inboundMediaOf(records, ''), []);
  assert.equal(carriesInboundImage(records, 'reply-1'), true);
  assert.equal(carriesInboundImage([records[2]], 'reply-1'), false, '用户自己的图片不算入站');
  assert.equal(carriesInboundImage([records[3]], 'reply-1'), false, '工具返回的图片不算入站');
  assert.equal(carriesInboundImage(records, 'reply-9'), false);
  assert.equal(carriesInboundImage([], 'reply-1'), false);
  // An inbound recording is named in the reply's text, not drawn as a picture cell, and
  // nothing in the view plays it by itself.
  const audio = media('m-audio', { kind: 'audio', mimeType: 'audio/wav', messageId: 'reply-1' });
  assert.deepEqual(inboundMediaOf([audio], 'reply-1').map((record) => record.kind), ['audio']);
  assert.equal(carriesInboundImage([audio], 'reply-1'), false);
});

test('a picture the agent sent back is read by its id, explained when it cannot be, and given back on close', async () => {
  const host = urlHost();
  const source = reader({});
  const store = createAcpMediaStore(source.read, host);
  const records = [{ id: 'm-reply', kind: 'image', mimeType: 'image/png', size: 68, messageId: 'reply-1', toolCallId: null, source: 'inbound', available: true, reason: null }];
  const [held] = inboundMediaOf(records, 'reply-1');
  assert.equal(mediaFailure(held), null, '字节可用的入站图片是要读的记录，不是失败');
  const view = await settled(store, 'a1', held.id);
  assert.equal(view.status, 'ready');
  assert.deepEqual(source.reads, [['a1', 'm-reply']]);
  // A record the host could not keep says why, in the same words; the view states the
  // reason it already knows instead of asking for bytes that are not there.
  const [gone] = inboundMediaOf([{ ...records[0], id: 'm-gone', messageId: 'reply-2', available: false, reason: 'oversize' }], 'reply-2');
  assert.equal(mediaFailure(gone).code, 'oversize');
  assert.equal(mediaFailureMessage(mediaFailure(gone)).key, 'sessions.acpImageReasonOversize');
  assert.deepEqual(source.reads, [['a1', 'm-reply']]);
  // Closing the conversation gives back exactly the URL it bound.
  store.release('a1');
  assert.deepEqual(host.revoked, ['blob:fixture/1']);
  assert.equal(store.held('a1'), 0);
});

test('host eviction revokes ready media and suppresses a pending read', async () => {
  const host = urlHost();
  let release;
  const blob = { mimeType: 'image/png', dataBase64: PNG };
  const store = createAcpMediaStore((_, id) => id === 'pending'
    ? new Promise((resolve) => { release = () => resolve(blob); })
    : Promise.resolve(blob), host);
  await settled(store, 'a1', 'old');
  await settled(store, 'a1', 'kept');
  store.request('a1', 'pending');
  store.retain('a1', [{ id: 'kept', available: true }]);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(host.revoked, ['blob:fixture/1']);
  assert.equal(host.created.length, 2);
  assert.equal(store.read('a1', 'old'), null);
  assert.equal(store.read('a1', 'pending'), null);
  assert.equal(store.read('a1', 'kept').url, 'blob:fixture/2');
  assert.equal(store.held('a1'), 1);
});

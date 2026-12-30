import assert from 'node:assert/strict';
import test from 'node:test';
import {
  admitFiles, forOtherComputer, markRefused, refusedFiles, removeFile, retryFile, startUploads, uploadProblem,
} from '../../mobile-app/src/models/draftFiles.ts';

const CHUNK = 256 * 1024;
const draft = (...sizes) => {
  let files = admitFiles(sizes.map((size, i) => new File([new Uint8Array(size).fill(i + 1)], `f${i}.log`)), 0).added;
  return { read: () => files, write: (change) => { files = change(files); } };
};
/** A computer that follows the rules of mobile_remote/attachments.rs. `before` may refuse or delay a chunk. */
const computer = (before = async () => {}) => {
  const held = new Map();
  const log = [];
  return {
    held, log,
    async upload(chunk, hostId) {
      log.push({ id: chunk.upload_id, offset: chunk.offset, hostId });
      await before(log.length, chunk);
      const data = Buffer.from(chunk.data_base64, 'base64');
      assert.ok(data.length <= CHUNK);
      const have = held.get(chunk.upload_id) ?? Buffer.alloc(0);
      if (chunk.offset <= have.length && (have.length || chunk.offset === 0)) {
        held.set(chunk.upload_id, Buffer.concat([have, data.subarray(have.length - chunk.offset)]));
      }
      const received = held.get(chunk.upload_id)?.length ?? 0;
      return { upload_id: chunk.upload_id, received_bytes: received, total_bytes: chunk.total_bytes, complete: received === chunk.total_bytes };
    },
    async discard(id) { log.push({ discard: id }); held.delete(id); },
  };
};
const until = async (check) => {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((go) => setTimeout(go, 2));
  }
  assert.fail('did not happen');
};
const states = (store) => store.read().map(({ state }) => state);

test('files that do not fit are named, the others are taken', () => {
  const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.bin');
  const { added, refused } = admitFiles([big, new File([], 'none.txt'), new File(['a'], 'a\u202etxt.exe'), new File(['b'], 'b.txt')], 7);
  assert.deepEqual(refused, [
    { name: 'big.bin', problem: 'too_large' }, { name: 'none.txt', problem: 'empty' }, { name: 'b.txt', problem: 'too_many' },
  ]);
  assert.equal(added[0].name, 'atxt.exe');
  assert.match(added[0].id, /^[A-Za-z0-9_-]{8,64}$/);
});

test('chunks go one after another, one file after another, and starting twice sends nothing twice', async () => {
  const store = draft(CHUNK * 2 + 5, 10);
  const host = computer();
  startUploads(store, 'h', host);
  startUploads(store, 'h', host);
  await until(() => states(store).every((state) => state === 'ready'));
  const [a, b] = store.read();
  assert.deepEqual(host.log.map(({ id, offset }) => [id, offset]), [[a.id, 0], [a.id, CHUNK], [a.id, CHUNK * 2], [b.id, 0]]);
  assert.equal(host.held.get(a.id).length, CHUNK * 2 + 5);
  assert.ok(host.held.get(a.id).every((byte) => byte === 1));
});

test('one lost answer is repeated, a lost line fails the file alone, and the retry goes on from there', async () => {
  let line = true;
  const store = draft(CHUNK * 3, 10);
  const id = store.read()[0].id;
  const host = computer(async (count, chunk) => {
    if (count === 1) throw { code: 'rpc_timeout', message: 'timed out', retryable: true };
    if (!line && chunk.upload_id === id) throw { code: 'host_offline', message: 'offline', retryable: true };
    if (count === 3) line = false;
  });
  startUploads(store, 'h', host);
  await until(() => states(store).join() === 'failed,ready');
  assert.equal(store.read()[0].problem, 'connection');
  assert.equal(store.read()[0].received, CHUNK * 2);
  line = true;
  const from = host.log.length;
  retryFile(store, id, 'h', host);
  await until(() => states(store).join() === 'ready,ready');
  assert.deepEqual(host.log.slice(from).map(({ id: sent, offset }) => [sent, offset]), [[id, CHUNK * 2]]);
});

test('a computer that forgot the beginning gets the file from the start', async () => {
  const store = draft(CHUNK * 2);
  const host = computer(async (count, chunk) => { if (count === 2) host.held.delete(chunk.upload_id); });
  startUploads(store, 'h', host);
  await until(() => states(store)[0] === 'ready');
  assert.deepEqual(host.log.map(({ offset }) => offset), [0, CHUNK, 0, CHUNK]);
});

test('different content needs a new upload, and a computer that takes nothing does not hang', async () => {
  const store = draft(10);
  const first = store.read()[0].id;
  let refuse = true;
  const host = computer(async () => { if (refuse) throw { code: 'conflict', message: 'attachment_content_mismatch: x' }; });
  startUploads(store, 'h', host);
  await until(() => states(store)[0] === 'failed');
  refuse = false;
  retryFile(store, first, 'h', host);
  await until(() => states(store)[0] === 'ready');
  assert.notEqual(store.read()[0].id, first);

  const stuck = draft(10);
  startUploads(stuck, 'h', { upload: async () => ({ received_bytes: 0, complete: false }), discard: async () => {} });
  await until(() => states(stuck)[0] === 'failed');
});

test('a removed file is deleted on the computer after the chunk that was on its way', async () => {
  let go;
  const store = draft(CHUNK * 2, 10);
  const [a, b] = store.read().map(({ id }) => id);
  const host = computer((count) => (count === 1 ? new Promise((next) => { go = next; }) : Promise.resolve()));
  startUploads(store, 'h', host);
  await until(() => go);
  removeFile(store, a, 'h', host);
  assert.equal(host.log.length, 1);
  go();
  await until(() => states(store).join() === 'ready');
  assert.deepEqual(host.log.map((entry) => entry.discard ?? entry.id), [a, a, b]);
  removeFile(store, b, 'h', host);
  await until(() => host.held.size === 0);
});

test('a file for another computer starts anew under another id', () => {
  const [file] = draft(10).read();
  const moved = forOtherComputer({ ...file, state: 'ready', received: 10 });
  assert.notEqual(moved.id, file.id);
  assert.deepEqual([moved.state, moved.received, moved.blob], ['waiting', 0, file.blob]);
});

const uploaded = async (host, ...sizes) => {
  const store = draft(...sizes);
  startUploads(store, 'h', host);
  await until(() => states(store).every((state) => state === 'ready'));
  return store;
};

test('only the file that is gone fails; its retry drops the old upload before the new one comes', async () => {
  const host = computer();
  const store = await uploaded(host, 10, CHUNK + 5, 10);
  const ids = store.read().map(({ id }) => id);
  host.held.delete(ids[1]);
  await markRefused(store, 'attachment_not_found', 'h', host);
  assert.deepEqual(states(store), ['ready', 'failed', 'ready']);
  assert.equal(store.read()[1].problem, 'attachment_not_found');
  assert.equal(host.held.has(ids[1]), false, 'asking creates nothing');
  const from = host.log.length;
  retryFile(store, ids[1], 'h', host);
  await until(() => states(store).join() === 'ready,ready,ready');
  const anew = store.read()[1].id;
  assert.deepEqual(host.log.slice(from).map((entry) => entry.discard ?? entry.id), [ids[1], anew, anew]);
  assert.deepEqual([...host.held.keys()].sort(), [ids[0], anew, ids[2]].sort());
});

test('a refusal that no file explains asks for all of them, a lost line for none', async () => {
  let offline = false;
  const host = computer(async () => { if (offline) throw { code: 'host_offline', message: 'offline', retryable: true }; });
  const store = await uploaded(host, 10, 1);
  offline = true;
  await markRefused(store, 'attachment_not_found', 'h', host);
  assert.deepEqual(states(store), ['ready', 'ready']);
  offline = false;
  await markRefused(store, 'attachment_not_found', 'h', host);
  assert.deepEqual(states(store), ['ready', 'failed'], 'one byte cannot be asked for');
  await markRefused(store, 'attachment_not_found', 'h', host);
  assert.deepEqual(states(store), ['failed', 'failed']);
});

test('files of a start without an answer are the used ones, not those added since', async () => {
  const host = computer();
  const store = await uploaded(host, 10, 10);
  store.write(([a, b]) => [{ ...a, offered: true }, b]);
  const [used] = store.read().map(({ id }) => id);
  await markRefused(store, 'attachment_already_sent', 'h', host);
  assert.deepEqual(states(store), ['failed', 'ready']);
  retryFile(store, used, 'h', host);
  await until(() => states(store).join() === 'ready,ready');
  await markRefused(store, 'attachment_already_sent', 'h', host);
  assert.deepEqual(states(store), ['failed', 'failed'], 'the new upload was offered to nobody');
});

test('every refusal has a reason of its own', () => {
  assert.equal(uploadProblem({ code: 'invalid_request', message: 'attachment_quota_exceeded: 满' }), 'attachment_quota_exceeded');
  assert.equal(uploadProblem({ code: 'forbidden_readonly', message: 'read-only' }), 'forbidden');
  assert.equal(uploadProblem({ code: 'reconnecting', message: 'x', retryable: true }), 'connection');
  assert.equal(uploadProblem({ code: 'internal_error', message: 'x' }), 'failed');
  assert.equal(refusedFiles({ code: 'not_found', message: 'attachment_not_found: x' }), 'attachment_not_found');
  assert.equal(refusedFiles({ code: 'invalid_request', message: 'attachment_limit: x' }), null);
  assert.equal(refusedFiles({ code: 'not_found', message: 'session' }), null);
});

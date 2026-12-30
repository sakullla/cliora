/**
 * Files of a draft. Each one is uploaded in chunks as soon as it was added, and the message names it by its upload
 * id. The bytes stay on the phone until the message was sent, so a broken upload goes on where the computer stopped
 * receiving, and a draft can move to another computer.
 */

import {
  ATTACHMENT_CHUNK_BYTES,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  attachmentErrorCode,
  normalizeCommandError,
  remoteRpc,
  type AttachmentErrorCode,
} from '../lib/mobileClient.ts';
import { bytesToHex, encodeBase64, randomBytes } from '../lib/webEngine/encoding.ts';
import type { AttachmentUploadChunk, AttachmentUploadPayload } from '../types/companion';
import { isConnectionFailure } from './launcherModels.ts';

export type FileProblem = 'empty' | 'too_large' | 'too_many' | 'read_failed' | 'connection' | 'forbidden' | 'failed'
  | AttachmentErrorCode;

export type DraftFile = {
  /** The upload id. It belongs to one computer. */
  id: string;
  name: string;
  mimeType: string;
  size: number;
  blob: Blob;
  /** Bytes that the computer has confirmed. */
  received: number;
  state: 'waiting' | 'uploading' | 'ready' | 'failed';
  problem: FileProblem | null;
  /** Part of a start without an answer: the computer may have used it. */
  offered?: boolean;
};

/** Where the files of one draft are kept. */
export type DraftFileStore = {
  read(): readonly DraftFile[];
  write(change: (files: DraftFile[]) => DraftFile[]): void;
};

export type UploadTransport = {
  upload(chunk: AttachmentUploadChunk, hostId: string | null): Promise<AttachmentUploadPayload>;
  discard(uploadId: string, hostId: string | null): Promise<unknown>;
};

const remote: UploadTransport = {
  upload: (chunk, hostId) => remoteRpc.acpAttachmentUpload(chunk, hostId),
  discard: (uploadId, hostId) => remoteRpc.acpAttachmentDiscard(uploadId, hostId),
};

/** `crypto.randomUUID` is missing on plain HTTP in the local network. */
export const newUploadId = () => `up-${bytesToHex(randomBytes(16))}`;

/** Control and direction-changing characters would make a name look like another one. */
const shownName = (name: string) =>
  name.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim() || 'file';

/** Takes the files that fit. The others are named with their reason and change nothing. */
export function admitFiles(files: readonly File[], present: number) {
  const added: DraftFile[] = [];
  const refused: Array<{ name: string; problem: FileProblem }> = [];
  for (const file of files) {
    const name = shownName(file.name);
    const problem: FileProblem | null = !file.size ? 'empty'
      : file.size > MAX_ATTACHMENT_FILE_BYTES ? 'too_large'
        : present + added.length >= MAX_MESSAGE_ATTACHMENTS ? 'too_many' : null;
    if (problem) refused.push({ name, problem });
    else {
      added.push({
        id: newUploadId(), name, mimeType: file.type || 'application/octet-stream', size: file.size, blob: file,
        received: 0, state: 'waiting', problem: null,
      });
    }
  }
  return { added, refused };
}

export function uploadProblem(error: unknown): FileProblem {
  const known = attachmentErrorCode(error);
  if (known) return known;
  const failure = normalizeCommandError(error);
  if (isConnectionFailure(failure) || failure.code === 'timeout' || /^Not connected/i.test(failure.message)) return 'connection';
  return failure.code.startsWith('forbidden') ? 'forbidden' : 'failed';
}

/** After these the computer has nothing to continue from under the same id. */
const START_OVER = new Set<FileProblem>([
  'attachment_content_mismatch', 'attachment_not_found', 'attachment_already_sent', 'attachment_incomplete',
  'attachment_unavailable', 'attachment_invalid',
]);

const ask = (file: DraftFile, offset: number, data: string): AttachmentUploadChunk => ({
  upload_id: file.id, name: file.name, mime_type: file.mimeType, total_bytes: file.size, offset, data_base64: data,
});

const running = new Map<string, Promise<void>>();
/** One file after another per computer: approvals and messages share the line. */
const lines = new Map<string, Promise<void>>();

/** Uploads what is waiting. Calling it again is harmless. */
export function startUploads(store: DraftFileStore, hostId: string | null, transport: UploadTransport = remote): void {
  const line = hostId ?? '';
  for (const { id, state } of store.read()) {
    if (state !== 'waiting' || running.has(id)) continue;
    const work = (lines.get(line) ?? Promise.resolve())
      .then(() => upload(store, id, hostId, transport))
      .finally(() => {
        running.delete(id);
        if (lines.get(line) === work) lines.delete(line);
      });
    running.set(id, work);
    lines.set(line, work);
  }
}

async function upload(store: DraftFileStore, id: string, hostId: string | null, transport: UploadTransport) {
  const find = () => store.read().find((file) => file.id === id);
  const patch = (change: Partial<DraftFile>) =>
    store.write((files) => files.map((file) => (file.id === id ? { ...file, ...change } : file)));
  let asked = false;
  let stalled = 0;
  let repeated = false;
  for (let file = find(); file && file.state !== 'ready' && file.state !== 'failed'; file = find()) {
    if (file.state === 'waiting') patch({ state: 'uploading', problem: null });
    const offset = file.received;
    let data: string;
    try {
      data = encodeBase64(new Uint8Array(await file.blob.slice(offset, offset + ATTACHMENT_CHUNK_BYTES).arrayBuffer()));
    } catch {
      patch({ state: 'failed', problem: 'read_failed' });
      break;
    }
    if (!find()) break;
    try {
      asked = true;
      const answer = await transport.upload(ask(file, offset, data), hostId);
      repeated = false;
      stalled = answer.received_bytes > offset ? 0 : stalled + 1;
      if (answer.complete) patch({ state: 'ready', received: file.size });
      else if (stalled > 2) patch({ state: 'failed', problem: 'failed' });
      else patch({ received: answer.received_bytes });
    } catch (error) {
      const code = normalizeCommandError(error).code;
      // The same bytes at the same place are accepted twice, so one lost answer is no failure yet.
      if (!repeated && (code === 'rpc_timeout' || code === 'timeout')) {
        repeated = true;
        continue;
      }
      patch({ state: 'failed', problem: uploadProblem(error) });
    }
  }
  if (asked && !find()) await transport.discard(id, hostId).catch(() => {});
}

/** Tries one file again. It goes on where the computer stopped receiving, if that is possible. */
export function retryFile(store: DraftFileStore, id: string, hostId: string | null, transport: UploadTransport = remote) {
  const file = store.read().find((item) => item.id === id);
  if (file?.state !== 'failed') return;
  const anew = file.problem !== null && START_OVER.has(file.problem);
  if (anew) {
    // What is left of the old upload would count against the space of this phone. It goes before the new one comes.
    const line = hostId ?? '';
    lines.set(line, (lines.get(line) ?? Promise.resolve())
      .then(() => transport.discard(id, hostId)).then(() => {}, () => {}));
  }
  store.write((files) => files.map((item) => (item.id !== id ? item : {
    ...item, ...(anew && { id: newUploadId(), received: 0, offered: false }), state: 'waiting', problem: null,
  })));
  startUploads(store, hostId, transport);
}

/** Cancels an upload or takes a file out of the draft. The computer deletes what it has. */
export function removeFile(store: DraftFileStore, id: string, hostId: string | null, transport: UploadTransport = remote) {
  const file = store.read().find((item) => item.id === id);
  if (!file) return;
  store.write((files) => files.filter((item) => item.id !== id));
  // An upload that is running notices it after its chunk and cleans up then: earlier, the chunk could arrive later.
  if ((!running.has(id) || file.state === 'waiting') && (file.received > 0 || file.state === 'failed')) void transport.discard(id, hostId).catch(() => {});
}

/** The same file for another computer, which knows nothing of the upload. */
export const forOtherComputer = (file: DraftFile): DraftFile =>
  ({ ...file, id: newUploadId(), received: 0, offered: false, state: 'waiting', problem: null });

/** The computer refused a message because of one of its files. Null for any other reason. */
export function refusedFiles(error: unknown): AttachmentErrorCode | null {
  const code = attachmentErrorCode(error);
  return code && START_OVER.has(code) ? code : null;
}

/**
 * Marks the files that made the computer refuse a message. It does not name them, so each one is asked for with its
 * last byte again: for an upload that is gone this creates nothing, and for one that is there it changes nothing.
 */
export async function markRefused(
  store: DraftFileStore, problem: AttachmentErrorCode, hostId: string | null, transport: UploadTransport = remote,
): Promise<void> {
  const ready = store.read().filter((file) => file.state === 'ready');
  const found = new Map<string, FileProblem>();
  let unanswered = false;
  if (problem === 'attachment_already_sent') {
    for (const file of ready) if (file.offered) found.set(file.id, problem);
  } else {
    // At offset 0 a single byte would be a new upload.
    await Promise.all(ready.filter((file) => file.size > 1).map(async (file) => {
      try {
        const last = new Uint8Array(await file.blob.slice(file.size - 1).arrayBuffer());
        const answer = await transport.upload(ask(file, file.size - 1, encodeBase64(last)), hostId);
        if (!answer.complete) found.set(file.id, answer.received_bytes ? 'attachment_incomplete' : 'attachment_not_found');
      } catch (error) {
        const known = attachmentErrorCode(error);
        if (known) found.set(file.id, START_OVER.has(known) ? known : problem);
        else unanswered = true;
      }
    }));
  }
  if (!found.size) {
    // The next try asks again.
    if (unanswered) return;
    // None admits to it: only new uploads get further.
    const tiny = problem === 'attachment_already_sent' ? [] : ready.filter((file) => file.size <= 1);
    for (const file of tiny.length ? tiny : ready) found.set(file.id, problem);
  }
  store.write((files) => files.map((file) => (file.state === 'ready' && found.has(file.id)
    ? { ...file, state: 'failed', problem: found.get(file.id)! } : file)));
}
